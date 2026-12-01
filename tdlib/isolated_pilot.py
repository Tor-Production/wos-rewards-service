"""A single post and a fixed 48-hour window on the dedicated staging Worker."""

from contextlib import closing
from datetime import UTC, datetime
import http.client
import math
import re
import sqlite3
import time

from delivery import PilotError, post_candidate

CHANNEL = -1002321668147
HOST = "wos-rewards-tdlib-pilot-staging.chute-risk9361.workers.dev"
WINDOW_SECONDS = 48 * 60 * 60
EARLY_START_SECONDS = 10 * 60


class PilotExpired(PilotError):
    pass


class IsolatedPilot:
    def __init__(self, profile, utc_start):
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", utc_start):
            raise PilotError("Supply the pilot's UTC start in YYYY-MM-DDTHH:MM:SSZ format.")
        self.started = int(datetime.strptime(utc_start, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC).timestamp())
        self.deadline = self.started + WINDOW_SECONDS
        self.path = profile / "isolated-pilot.sqlite3"

    def prepare(self):
        now = time.time()
        if self.started - now > EARLY_START_SECONDS:
            raise PilotError("Start the listener at most ten minutes before the pilot's UTC start.")
        if now >= self.deadline and not self.path.exists():
            raise PilotExpired("The 48-hour pilot window has ended.")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS pilot_window (
                id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL,
                account INTEGER, acknowledged INTEGER NOT NULL DEFAULT 0)""")
            if now < self.deadline:
                db.execute("INSERT OR IGNORE INTO pilot_window(id,started) VALUES(1,?)", (self.started,))
            row = db.execute("SELECT started,acknowledged FROM pilot_window WHERE id=1").fetchone()
            if row is None:
                raise PilotExpired("The 48-hour pilot window has ended.")
            started, acknowledged = row
            if started != self.started:
                raise PilotError("This local pilot already has a different fixed UTC start.")
        if acknowledged:
            return False
        self.check_time(allow_early=True)
        # Fix the publication floor before TDLib can deliver updates during sign-in.
        # A late first start skips historical posts, including the partial startup second.
        self.baseline_time = max(self.started, math.ceil(now))
        return True

    def check_time(self, *, allow_early=False):
        now = time.time()
        earliest = self.started - EARLY_START_SECONDS if allow_early else self.started
        if now < earliest:
            raise PilotError("The Windows clock precedes the pilot's UTC start.")
        if now >= self.deadline:
            raise PilotExpired("The 48-hour pilot window has ended.")

    def bind(self, outbox):
        with outbox.db:
            row = outbox.db.execute("""UPDATE pilot_window SET account=?
                WHERE id=1 AND started=? AND acknowledged=0 AND (account IS NULL OR account=?)""",
                (outbox.user_id, self.started, outbox.user_id))
            if row.rowcount != 1 or outbox.chat_id != CHANNEL:
                raise PilotError("The pilot requires its original account, channel and active window.")
            # Keep the first observed candidate pinned, including across a lost HTTP reply.
            outbox.db.execute("""CREATE TRIGGER IF NOT EXISTS pilot_first_post BEFORE INSERT ON events
                WHEN EXISTS(SELECT 1 FROM events) BEGIN SELECT RAISE(IGNORE); END""")
            # Persist the receipt in the same transaction that acknowledges the outbox row.
            outbox.db.execute("""CREATE TRIGGER IF NOT EXISTS pilot_ack AFTER UPDATE OF delivered ON events
                WHEN NEW.delivered=1 BEGIN UPDATE pilot_window SET acknowledged=1 WHERE id=1; END""")

    def send(self, payload, token):
        self.check_time()
        return post_candidate(payload, token, connection_factory=lambda: http.client.HTTPSConnection(HOST, timeout=8))
