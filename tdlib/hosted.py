"""Headless TDLib listener for the dedicated continuous staging receiver."""

import base64
from contextlib import contextmanager
from datetime import UTC, datetime
import http.client
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import sys
import tempfile
import time
from typing import NamedTuple

from delivery import FRESH_FOR, Outbox, PilotError, post_candidate
from isolated_pilot import CHANNEL
from listener import Client, InvalidAccountPassword, TelegramRateLimit, joined_channel, startup_buffer

HOST = "wos-rewards-tdlib-live-staging.chute-risk9361.workers.dev"
PROFILE = Path("/data/wos-tdlib")
SECRET_NAMES = ("TDLIB_API_ID", "TDLIB_API_HASH", "TDLIB_DATABASE_KEY", "TDLIB_INGEST_SECRET")


def private_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "r", encoding="utf-8") as handle:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_size > 16_384:
            raise PilotError("The hosted credential file must be a small regular file owned by the listener.")
        os.fchmod(fd, 0o600)
        return handle.read(16_384)


def credentials(profile):
    source = {}
    path = profile / "credentials.json"
    if path.exists():
        source = json.loads(private_file(path))
        if not isinstance(source, dict):
            raise PilotError("Invalid hosted credential file.")
    values = [os.environ.get(name) or source.get(name) for name in SECRET_NAMES]
    if not all(isinstance(v, str) for v in values):
        raise PilotError("The hosted credentials are incomplete.")
    api_id, api_hash, key, bearer = values
    if (not re.fullmatch(r"[1-9][0-9]{0,9}", api_id) or int(api_id) >= 2**31
            or not re.fullmatch(r"[0-9a-fA-F]{32}", api_hash)
            or not re.fullmatch(r"[A-Za-z0-9+/]{43}=", key)
            or len(base64.b64decode(key, validate=True)) != 32
            or not re.fullmatch(r"[!-~]{32,256}", bearer)):
        raise PilotError("Invalid hosted credentials.")
    return dict(api_id=int(api_id), api_hash=api_hash, database_encryption_key=key), bearer


def wait_credentials(profile):
    waiting = False
    while True:
        try:
            return credentials(profile)
        except (OSError, ValueError, PilotError):
            # The host can boot before the file is uploaded, or see a partial upload.
            if not waiting:
                print("Waiting for valid private hosted credentials.", flush=True)
                waiting = True
            time.sleep(3)


@contextmanager
def profile_lock(profile):
    import fcntl
    os.umask(0o077)
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    if profile.is_symlink() or profile.stat().st_uid != os.geteuid():
        raise PilotError("A private data directory owned by the listener is required.")
    profile.chmod(0o700)
    with (profile / "instance.lock").open("ab") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise PilotError("Another listener already owns the hosted session.") from None
        yield


def write_qr(path, link):
    if not isinstance(link, str) or not re.fullmatch(r"tg://login\?token=[a-zA-Z0-9_-]{8,480}={0,2}", link):
        raise PilotError("Telegram supplied an invalid device-pairing link.")
    import qrcode
    from qrcode.image.pure import PyPNGImage
    qr = qrcode.make(link, image_factory=PyPNGImage)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            qr.save(handle)
            handle.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


class HostedClient(Client):
    def __init__(self, td):
        self.online = False
        self.connection_epoch = 0
        super().__init__(td)

    def receive(self, timeout):
        event = super().receive(timeout)
        if event.get("@type") == "updateConnectionState":
            ready = event["state"]["@type"] == "connectionStateReady"
            if ready and not self.online:
                self.connection_epoch += 1
            self.online = ready
        return event


def authorize(client, profile, params):
    qr = profile / "login.png"
    password_path = profile / "login-password"
    qr.unlink(missing_ok=True)
    waiting_password = False
    try:
        while client.auth_state != "authorizationStateReady":
            state, details = client.auth_state, client.auth_details
            if state is None:
                if waiting_password and password_path.exists():
                    password = private_file(password_path).rstrip("\r\n")
                    password_path.unlink()
                    try:
                        client.call("checkAuthenticationPassword", password=password)
                        waiting_password = False
                    except InvalidAccountPassword:
                        print("Telegram declined the private two-step password.", flush=True)
                    finally:
                        del password
                client.receive(0.5)
                continue
            client.auth_state, client.auth_details = None, {}
            if state != "authorizationStateWaitOtherDeviceConfirmation":
                qr.unlink(missing_ok=True)
            waiting_password = state == "authorizationStateWaitPassword"
            if state == "authorizationStateWaitTdlibParameters":
                client.call("setTdlibParameters", **params,
                            database_directory=str(profile / "database"), files_directory=str(profile / "files"),
                            use_test_dc=False, use_file_database=False, use_chat_info_database=True,
                            use_message_database=False, use_secret_chats=False,
                            system_language_code="en", device_model="WoS staging listener",
                            system_version="Linux", application_version="1.0")
            elif state == "authorizationStateWaitPhoneNumber":
                client.call("requestQrCodeAuthentication", other_user_ids=[])
            elif state == "authorizationStateWaitOtherDeviceConfirmation":
                first = not qr.exists()
                write_qr(qr, details.get("link"))
                if first:
                    print("Telegram pairing is ready in the private login.png file.", flush=True)
            elif waiting_password:
                print("Telegram requires a two-step password via the private login-password file.", flush=True)
            else:
                raise PilotError("This Telegram authorization step requires operator attention.")
    finally:
        qr.unlink(missing_ok=True)
        password_path.unlink(missing_ok=True)
    print("Telegram authorization is ready.", flush=True)


def source(client):
    user = client.call("getMe")
    chat = client.call("searchPublicChat", username="wosrewards")
    client.watched_supergroup = (chat.get("type") or {}).get("supergroup_id")
    if (chat.get("id") != CHANNEL or user.get("type", {}).get("@type") != "userTypeRegular"
            or chat.get("has_protected_content") is not False or not joined_channel(client, chat)):
        raise PilotError("The signed-in account must be a member of the configured public channel with sharing enabled.")
    return user["id"]


def first_date(configured, now):
    if not configured:
        return now
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", configured):
        raise PilotError("TDLIB_START_AT must be a UTC timestamp.")
    start = int(datetime.strptime(configured, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC).timestamp())
    if start > now:
        raise PilotError("TDLIB_START_AT must be in the past.")
    return max(start, now - FRESH_FOR + 1)


class PartialHistory(NamedTuple):
    anchor: int
    newest: int


def reconcile(client, box, now, partial=None):
    # A live event can arrive during this scan. The independent cursor advances only after
    # all intervening eligible posts have been durably inserted, including after a crash.
    previous = box.db.execute("SELECT message FROM scan_cursor WHERE id=1").fetchone()[0]
    cutoff = max(box.baseline_time, now - FRESH_FOR + 1)
    newest = partial.newest if partial else previous
    anchor = partial.anchor if partial else 0
    while True:
        messages = client.call("getChatHistory", chat_id=CHANNEL, from_message_id=anchor, offset=0,
                               limit=50, only_local=False)["messages"]
        if not messages:
            # A continuation is inclusive. Even the requested message is missing here,
            # so this response cannot prove that we reached the previous scan.
            if anchor:
                return PartialHistory(anchor, newest)
            break
        reached_floor = False
        last_id = anchor
        for message in messages:
            mid, date = message["id"], message["date"]
            if (message.get("chat_id") != CHANNEL or type(mid) is not int or not 0 < mid < 2**53
                    or type(date) is not int or (last_id and mid > last_id)):
                raise PilotError("Telegram returned an unexpected channel history page.")
            last_id = mid
            if mid <= previous or date < cutoff:
                reached_floor = True
                break
            newest = max(newest, mid)
            box.observe(message)
        if reached_floor:
            break
        if last_id == anchor:
            # An inclusive, partial page doesn't prove that all older posts were read.
            # Save this in-process boundary; leave the durable cursor untouched.
            return PartialHistory(anchor, newest)
        anchor = last_id
    with box.db:
        box.db.execute("UPDATE scan_cursor SET message=? WHERE id=1", (newest,))
    return None


def deliver(payload, token):
    return post_candidate(payload, token, connection_factory=lambda: http.client.HTTPSConnection(HOST, timeout=8))


def drain_updates(client, timeout):
    while client.auth_state == "authorizationStateReady" and client.receive(timeout):
        timeout = 0


def listen(client, profile, buffered, floor, token):
    user = source(client)
    box = Outbox(profile / "outbox.sqlite3", user, CHANNEL, 0, floor)
    try:
        with box.db:
            box.db.execute("""CREATE TABLE IF NOT EXISTS scan_cursor (
                id INTEGER PRIMARY KEY, account INTEGER NOT NULL, message INTEGER NOT NULL)""")
            box.db.execute("INSERT OR IGNORE INTO scan_cursor VALUES (1,?,0)", (user,))
            if box.db.execute("SELECT account FROM scan_cursor WHERE id=1").fetchone()[0] != user:
                raise PilotError("The hosted profile belongs to a different Telegram account.")
        for event in buffered.values():
            box.enqueue(event)
        buffered.clear()
        client.on_message = box.observe
        client.call("openChat", chat_id=CHANNEL)
        print("The configured Telegram channel is open.", flush=True)
        checked_epoch = None
        retry_boundary_at = 0
        next_head_scan = 0
        partial = None
        can_deliver = False
        reported_ready = False
        while client.auth_state == "authorizationStateReady":
            drain_updates(client, 0.5)
            if client.auth_state != "authorizationStateReady":
                break
            # Connection-state events are presentation hints. Actual calls below verify access.
            # Retrying a stuck or deleted boundary must not postpone checks for newer posts.
            now = time.monotonic()
            from_head = checked_epoch != client.connection_epoch or now >= next_head_scan
            if from_head or (partial and now >= retry_boundary_at):
                checked_epoch = client.connection_epoch
                if source(client) != user:
                    raise PilotError("Telegram account changed; listener stopped.")
                before = partial
                if from_head:
                    next_head_scan = now + 3600
                partial = reconcile(client, box, int(time.time()), None if from_head else before)
                # The final RPC returns before updates queued immediately behind its reply.
                drain_updates(client, 0)
                if client.auth_state != "authorizationStateReady" or checked_epoch != client.connection_epoch:
                    continue
                if partial:
                    if before is None:
                        print("Telegram history returned an incomplete page; retrying that boundary.", flush=True)
                    # Give older history a chance to arrive first. If the *same* verified
                    # boundary remains stuck, release the known queue in message order.
                    previously_allowed = can_deliver and before is not None
                    can_deliver = previously_allowed or (before is not None and partial.anchor == before.anchor)
                    if can_deliver and not previously_allowed:
                        print("History is still incomplete; delivering verified queued posts.", flush=True)
                    retry_boundary_at = time.monotonic() + 60
                else:
                    can_deliver = True
                    # A partial scan began at an old head. Look for newer missed messages next.
                    if not from_head:
                        next_head_scan = 0
                if partial is None and not reported_ready:
                    print("Hosted listener ready; channel history reconciled.", flush=True)
                    if sys.platform.startswith("linux"):
                        import resource
                        peak_kib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
                        print(f"Peak listener memory through startup and catch-up: {peak_kib / 1024:.1f} MiB.", flush=True)
                    reported_ready = True
            if not can_deliver or client.auth_state != "authorizationStateReady":
                continue
            result = box.try_one(token, int(time.time()), deliver)
            if result:
                print(f"Staging delivery: {result}.", flush=True)
        raise PilotError("Telegram authorization changed; listener stopped.")
    finally:
        client.on_message = None
        box.db.close()


def run(profile=PROFILE):
    import tdjson
    with profile_lock(profile):
        params, token = wait_credentials(profile)
        cooldown = profile / "telegram-retry-at"
        if cooldown.exists():
            retry_at = int(cooldown.read_text(encoding="ascii"))
            while retry_at > time.time():
                time.sleep(min(30, retry_at - time.time()))
            cooldown.unlink()
        floor = first_date(os.environ.get("TDLIB_START_AT"), int(time.time()))
        client = HostedClient(tdjson)
        client.watched_chat = CHANNEL
        buffered, client.on_message = startup_buffer(CHANNEL)
        try:
            authorize(client, profile, params)
            listen(client, profile, buffered, floor, token)
        except TelegramRateLimit as error:
            cooldown.write_text(str(int(time.time()) + error.seconds + 1), encoding="ascii")
            raise
        finally:
            client.close()


if __name__ == "__main__":
    # Cloud host termination should flush/close the native DB before it restarts the process.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        run()
    except PilotError as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, sqlite3.Error, ImportError) as error:
        # Paths, native messages and input values may contain private data.
        sys.exit(f"Hosted listener stopped ({type(error).__name__}).")
