"""Durable delivery of new Telegram announcements to the project's staging-only endpoint."""

import http.client
import json
import math
import re
import sqlite3
import time
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

STAGE_HOST = "wos-rewards-service-staging.chute-risk9361.workers.dev"
FRESH_FOR = 48 * 60 * 60
MAX_RETRY_AT = 2**63 - 1  # SQLite INTEGER horizon, equivalent to an indefinite pause.
ANNOUNCEMENT = re.compile(
    r"✅ New Gift Code[ \n]━{3,32}\n🎁 Code\n├ Code: ([A-Za-z0-9_-]{1,64})\n└ Status: VALID"
)


class PilotError(Exception):
    """A diagnostic that is safe to display without response bodies or credentials."""


class RejectedDelivery(PilotError):
    def __init__(self, status):
        super().__init__(f"Staging returned HTTP {status}. Event retained; delivery paused.")
        self.status = status


class RetryDelivery(PilotError):
    def __init__(self, delay=0, *, received_at=None):
        super().__init__("Staging is temporarily unavailable.")
        self.delay = delay
        self.received_at = received_at


def candidate(message, chat_id, *, baseline_id, baseline_time):
    """Return only the code and its source identity; never share the Telegram post."""
    if (message.get("@type") != "message" or message.get("chat_id") != chat_id
            or message.get("is_channel_post") is not True or message.get("can_be_saved") is not True
            or any(message.get(field) for field in (
                "edit_date", "forward_info", "import_info", "sending_state", "scheduling_state"
            ))):
        return None
    msg_id, timestamp = message.get("id"), message.get("date")
    if (type(msg_id) is not int or not baseline_id < msg_id < 2**53
            or type(timestamp) is not int or not baseline_time <= timestamp <= 2**31 - 1):
        return None
    content = message.get("content") or {}
    if content.get("@type") != "messageText":
        return None
    text = (content.get("text") or {}).get("text")
    if not isinstance(text, str) or len(text) > 512:
        return None
    match = ANNOUNCEMENT.fullmatch("\n".join(line.strip() for line in text.splitlines()))
    if not match:
        return None
    return {
        "chat_id": str(chat_id), "message_id": str(msg_id), "code": match[1],
        "published_at": datetime.fromtimestamp(timestamp, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def staging_connection():
    return http.client.HTTPSConnection(STAGE_HOST, timeout=8)


def retry_delay(value):
    if value is None:
        return 0
    value = value.strip(" \t")
    if re.fullmatch(r"[0-9]+", value):
        digits = value.lstrip("0") or "0"
        return min(int(digits), MAX_RETRY_AT) if len(digits) <= 19 else MAX_RETRY_AT
    try:
        return max(0, int((parsedate_to_datetime(value) - datetime.now(UTC)).total_seconds()) + 1)
    except (ValueError, TypeError, OverflowError):
        # An unreadable restriction cannot give us a safe automatic retry time.
        return MAX_RETRY_AT


def post_candidate(payload, token, *, connection_factory=staging_connection):
    # A fixed origin/path and no redirects prevent disclosing the staging credential.
    connection = connection_factory()
    try:
        connection.request("POST", "/tdlib-code", json.dumps(payload).encode("ascii"), headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + token,
        })
        response = connection.getresponse()
        if response.status in (408, 429) or 500 <= response.status < 600:
            raise RetryDelivery(retry_delay(response.getheader("Retry-After")),
                                received_at=math.ceil(time.time()))
        if response.status != 202:
            raise RejectedDelivery(response.status)
        if response.getheader("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            raise PilotError("Staging returned an unexpected acknowledgement. Event retained.")
        if response.length is not None and response.length > 512:
            raise PilotError("Staging returned an unexpected acknowledgement. Event retained.")
        # With a bounded Content-Length, read() reports a truncated body as IncompleteRead.
        # read(n) may return a short body silently, which would stop the whole listener.
        raw = response.read() if response.length is not None else response.read(513)
        try:
            body = json.loads(raw) if len(raw) <= 512 else None
        except (ValueError, UnicodeError):
            body = None
        if body not in ({"status": "accepted"}, {"status": "duplicate"}):
            raise PilotError("Staging returned an unexpected acknowledgement. Event retained.")
        return body["status"]
    except (OSError, http.client.HTTPException):
        raise RetryDelivery() from None
    finally:
        connection.close()


class Outbox:
    """A durable baseline and pending submissions for one Telegram account/channel pair."""

    def __init__(self, path, user_id, chat_id, latest_id, now):
        self.db = sqlite3.connect(path)
        self.user_id, self.chat_id = user_id, chat_id
        with self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS baselines (
                user INTEGER, chat INTEGER, floor INTEGER NOT NULL, started INTEGER NOT NULL,
                PRIMARY KEY (user, chat))""")
            self.db.execute("""CREATE TABLE IF NOT EXISTS events (
                user INTEGER, chat INTEGER, message INTEGER, payload TEXT NOT NULL,
                delivered INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user, chat, message))""")
            self.db.execute("CREATE INDEX IF NOT EXISTS events_retry_at ON events(retry_at)")
            self.db.execute("INSERT OR IGNORE INTO baselines VALUES (?,?,?,?)",
                            (user_id, chat_id, latest_id, now))
        self.baseline_id, self.baseline_time = self.db.execute(
            "SELECT floor, started FROM baselines WHERE user=? AND chat=?", (user_id, chat_id)
        ).fetchone()

    def observe(self, message):
        event = candidate(message, self.chat_id, baseline_id=self.baseline_id,
                          baseline_time=self.baseline_time)
        if event:
            self.enqueue(event)

    def enqueue(self, event):
        message_id = int(event["message_id"])
        timestamp = datetime.fromisoformat(event["published_at"]).timestamp()
        if (event["chat_id"] != str(self.chat_id) or message_id <= self.baseline_id
                or timestamp < self.baseline_time):
            return
        with self.db:
            self.db.execute(
                "INSERT OR IGNORE INTO events(user,chat,message,payload) VALUES (?,?,?,?)",
                (self.user_id, self.chat_id, message_id, json.dumps(event)),
            )

    def _expire(self, key):
        with self.db:
            self.db.execute("UPDATE events SET delivered=2 WHERE user=? AND chat=? AND message=?", key)
        return "expired"

    def try_one(self, token, now, send=post_candidate):
        row = self.db.execute(
            """SELECT message, payload FROM events
               WHERE user=? AND chat=? AND delivered=0 ORDER BY message LIMIT 1""",
            (self.user_id, self.chat_id),
        ).fetchone()
        if not row:
            return None
        message_id, encoded = row
        key = self.user_id, self.chat_id, message_id
        event = json.loads(encoded)
        expires_at = datetime.fromisoformat(event["published_at"]).timestamp() + FRESH_FOR
        if expires_at <= now:
            return self._expire(key)
        # All queues target one staging endpoint. A retry time on an old or expired item
        # still governs this endpoint, including records saved by earlier client versions.
        retry_at = self.db.execute("SELECT MAX(retry_at) FROM events").fetchone()[0]
        if retry_at == MAX_RETRY_AT or retry_at > now:
            return None
        try:
            status = send(event, token)
        except RejectedDelivery as exc:
            # Intake rejects stale posts with HTTP 400. The window can close in transit.
            if exc.status == 400 and expires_at <= time.time():
                return self._expire(key)
            raise
        except RetryDelivery as exc:
            retry_at = min(MAX_RETRY_AT, max(now, exc.received_at or now) + max(30, exc.delay))
            with self.db:
                self.db.execute("UPDATE events SET retry_at=? WHERE user=? AND chat=? AND message=?",
                                (retry_at, *key))
            return "paused" if retry_at == MAX_RETRY_AT else "retry"
        with self.db:
            self.db.execute("UPDATE events SET delivered=1 WHERE user=? AND chat=? AND message=?", key)
        return status
