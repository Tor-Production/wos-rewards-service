"""Run from a private Windows terminal. All credentials are entered there."""

import argparse
from contextlib import contextmanager
from datetime import UTC, datetime
import getpass
import json
import os
import re
import sqlite3
import sys
import time

from auth_ui import QrWindow, account_password, login_method
from delivery import FRESH_FOR, Outbox, PilotError, candidate
from isolated_pilot import CHANNEL, IsolatedPilot, LauncherStopped, PilotExpired, watch_launcher

def profile_directory():
    from windows_profile import profile_directory as windows_directory
    return windows_directory()


def encode(value):
    return json.dumps(value, ensure_ascii=True).encode("ascii")


class InvalidAccountPassword(PilotError):
    """Only this specific native response permits a fresh interactive attempt."""


class TelegramRateLimit(PilotError):
    def __init__(self, method, detail):
        super().__init__(f"Telegram тимчасово обмежив {method} (429). Спробуй пізніше.")
        # Only retain the wait duration. The rest of a native error may contain private data.
        wait = re.search(r"(?:retry after |FLOOD_WAIT_)([0-9]{1,10})(?![0-9])", str(detail), re.I)
        self.seconds = max(60, int(wait[1])) if wait else 3600


class Client:
    def __init__(self, td, *, pilot=None):
        self.td = td
        self.pilot = pilot
        td.td_execute(encode({"@type": "setLogStream", "log_stream": {"@type": "logStreamEmpty"}}))
        td.td_execute(encode({"@type": "setLogVerbosityLevel", "new_verbosity_level": 0}))
        self.client_id = td.td_create_client_id()
        self.counter = 0
        self.auth_state = None
        self.auth_details = {}
        self.on_message = None
        self.watched_chat = None
        self.watched_supergroup = None
        # Creating an ID alone does not start the native client or its authorization updates.
        td.td_send(self.client_id, encode({"@type": "getOption", "name": "version"}))

    def receive(self, timeout):
        if self.pilot:
            self.pilot.check_time(allow_early=True)
        raw = self.td.td_receive(timeout)
        if self.pilot:
            self.pilot.check_time(allow_early=True)
        if not raw:
            return {}
        event = json.loads(raw)
        if event.get("@client_id") != self.client_id:
            return {}
        kind = event.get("@type")
        if kind == "updateAuthorizationState":
            self.auth_details = event["authorization_state"]
            self.auth_state = self.auth_details["@type"]
        elif kind == "updateChatHasProtectedContent" and event["chat_id"] == self.watched_chat:
            if event["has_protected_content"]:
                raise PilotError("The selected channel now protects its content. Delivery stopped.")
        elif kind == "updateSupergroup":
            group = event["supergroup"]
            if group["id"] == self.watched_supergroup and not is_joined(group["status"]):
                raise PilotError("The account left the selected channel. Delivery stopped.")
        elif self.on_message and kind in ("updateNewMessage", "updateMessageSendSucceeded"):
            self.on_message(event["message"])
        return event

    def call(self, method, **params):
        self.counter += 1
        request_id = str(self.counter)
        self.td.td_send(self.client_id, encode({"@type": method, "@extra": request_id, **params}))
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            response = self.receive(1)
            if response.get("@extra") == request_id:
                if response["@type"] == "error":
                    # TDLib's message text can include user-supplied values.
                    if (method == "checkAuthenticationPassword" and response.get("code") == 400
                            and response.get("message") == "PASSWORD_HASH_INVALID"):
                        raise InvalidAccountPassword("Telegram не прийняв хмарний пароль.")
                    if response.get("code") == 429:
                        raise TelegramRateLimit(method, response.get("message"))
                    raise PilotError(f"{method} failed (TDLib {response.get('code')}).")
                return response
        raise PilotError(f"{method} timed out.")

    def request_qr(self):
        try:
            window = QrWindow()
        except PilotError as error:
            print(error)
            return None
        try:
            print("У Telegram на телефоні перевір запасний акаунт. "
                  "Налаштування → Пристрої → Підключити пристрій. "
                  "Відскануй QR у приватному вікні. Ctrl+C скасовує вхід.")
            self.call("requestQrCodeAuthentication", other_user_ids=[])
        except BaseException:
            window.close()
            raise
        return window

    def authorize(self, profile, *, interactive=True):
        from windows_profile import app_parameters
        qr = None
        switched_from_password = False
        try:
            while self.auth_state != "authorizationStateReady":
                if self.auth_state is None:
                    if qr:
                        qr.pump()
                        self.receive(0.15)
                    else:
                        self.receive(1)
                    continue
                state, self.auth_state = self.auth_state, None
                details, self.auth_details = self.auth_details, {}
                if not interactive and state != "authorizationStateWaitTdlibParameters":
                    raise PilotError("The pilot session requires sign-in in a private interactive terminal.")
                if qr and state != "authorizationStateWaitOtherDeviceConfirmation":
                    qr.close()
                    qr = None
                if state == "authorizationStateWaitTdlibParameters":
                    self.call("setTdlibParameters", **app_parameters(profile, interactive=interactive),
                              database_directory=str(profile / "database"),
                              files_directory=str(profile / "files"), use_test_dc=False,
                              use_file_database=False, use_chat_info_database=True,
                              use_message_database=False, use_secret_chats=False,
                              system_language_code="en", device_model="WoS staging on Windows",
                              system_version="Windows", application_version="1.0")
                elif state == "authorizationStateWaitPhoneNumber":
                    if login_method() == "qr":
                        qr = self.request_qr()
                        if qr:
                            continue
                    self.call("setAuthenticationPhoneNumber",
                              phone_number=getpass.getpass("Spare account phone (+country code, hidden): ").strip())
                elif state == "authorizationStateWaitOtherDeviceConfirmation":
                    if not qr:
                        qr = QrWindow()
                    qr.show(details.get("link"))
                elif state == "authorizationStateWaitCode":
                    self.call("checkAuthenticationCode", code=getpass.getpass("Telegram login code (hidden): ").strip())
                elif state == "authorizationStateWaitPassword":
                    password = account_password(details, allow_account_switch=not switched_from_password)
                    if password is None:
                        switched_from_password = True
                        qr = self.request_qr()
                        if not qr:
                            self.auth_state, self.auth_details = state, details
                        continue
                    try:
                        self.call("checkAuthenticationPassword", password=password)
                    except InvalidAccountPassword as error:
                        print(error, "Повтори лише якщо знаєш пароль, або скасуй через Ctrl+C.")
                        if self.auth_state is None:
                            self.auth_state, self.auth_details = state, details
                elif state == "authorizationStateWaitEmailAddress":
                    self.call("setAuthenticationEmailAddress", email_address=getpass.getpass("Telegram login email (hidden): ").strip())
                elif state == "authorizationStateWaitEmailCode":
                    self.call("checkAuthenticationEmailCode", code={
                        "@type": "emailAddressAuthenticationCode", "code": getpass.getpass("Telegram email code (hidden): ").strip(),
                    })
                elif state == "authorizationStateWaitRegistration":
                    raise PilotError("This number has no existing Telegram account. Use the signed-in spare account.")
                else:
                    raise PilotError(f"Telegram requires an unsupported login step ({state}).")
        finally:
            if qr:
                qr.close()

    def close(self):
        self.pilot = None
        self.on_message = None
        self.watched_chat = self.watched_supergroup = None
        if self.auth_state == "authorizationStateClosed":
            return
        self.td.td_send(self.client_id, encode({"@type": "close"}))
        deadline = time.monotonic() + 5
        while self.auth_state != "authorizationStateClosed" and time.monotonic() < deadline:
            self.receive(0.25)


def is_joined(status):
    if status["@type"] in ("chatMemberStatusMember", "chatMemberStatusAdministrator"):
        return True
    return status["@type"] in ("chatMemberStatusCreator", "chatMemberStatusRestricted") and status.get("is_member") is True


def joined_channel(client, chat):
    kind = chat.get("type") or {}
    if kind.get("@type") != "chatTypeSupergroup" or kind.get("is_channel") is not True:
        return False
    return is_joined(client.call("getSupergroup", supergroup_id=kind["supergroup_id"])["status"])


def main_chat_ids(client):
    # getChat is an offline lookup. A fresh TDLib process must first load the chat list.
    return client.call("getChats", chat_list={"@type": "chatListMain"}, limit=100)["chat_ids"]


def show_channels(client):
    channels = []
    for chat_id in main_chat_ids(client):
        chat = client.call("getChat", chat_id=chat_id)
        if joined_channel(client, chat):
            title = "".join(char for char in chat.get("title", "") if char.isprintable())[:100]
            channels.append((chat_id, title))
    print("Joined channels in the 100 most recent main-list chats:")
    for chat_id, title in channels:
        print(f"{chat_id}  {title}")
    if not channels:
        print("No channels found. Join or open the test channel on your phone and try again.")


def listen(client, profile, chat_id, buffered, *, pilot=None):
    client.watched_chat = chat_id
    user = client.call("getMe")
    main_chat_ids(client)
    chat = client.call("getChat", chat_id=chat_id)
    client.watched_supergroup = (chat.get("type") or {}).get("supergroup_id")
    if (user.get("type", {}).get("@type") != "userTypeRegular" or not joined_channel(client, chat)
            or chat.get("has_protected_content") is True):
        raise PilotError("Select a joined broadcast channel with sharing enabled using a regular spare account.")
    if pilot:
        from stage_key import isolated_pilot_key
        token = isolated_pilot_key(profile, create=False)
    else:
        from stage_key import staging_key
        token = os.environ.get("TDLIB_INGEST_SECRET") or staging_key(profile)
    if not token or not re.fullmatch(r"[!-~]{32,256}", token):
        raise PilotError("Invalid staging ingest credential.")
    if pilot:
        # The latest chat snapshot can already contain a live, buffered native update.
        # Only native updates enter this outbox; the fixed publication floor excludes history.
        path, latest_id, baseline_time = pilot.path, 0, pilot.baseline_time
    else:
        last = chat.get("last_message") or {}
        latest_id = 0 if last.get("sending_state") or last.get("scheduling_state") else last.get("id", 0)
        path, baseline_time = profile / "outbox.sqlite3", int(time.time()) + 1
    outbox = Outbox(path, user["id"], chat_id, latest_id, baseline_time)
    try:
        if pilot:
            pilot.bind(outbox)
        # TDLib provides the full channel update stream only while that chat is open.
        # The operator selected this chat explicitly; the client closes at the end of the pilot.
        client.call("openChat", chat_id=chat_id)
        for event in buffered.values():
            outbox.enqueue(event)
        buffered.clear()
        client.on_message = outbox.observe
        if pilot:
            if client.auth_state != "authorizationStateReady":
                raise PilotError("Telegram authorization changed; listener stopped.")
            if outbox.baseline_time > max(pilot.started, int(time.time()) + 1):
                raise PilotError("Check the system clock. It precedes the saved pilot baseline.")
            start = datetime.fromtimestamp(pilot.started, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            end = datetime.fromtimestamp(pilot.deadline, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            print(f"Pilot ready for channel {chat_id}. UTC start {start}, deadline {end}.", flush=True)
        else:
            wait = outbox.baseline_time - time.time()
            if wait > 1:
                raise PilotError("Check the system clock. It precedes the saved pilot baseline.")
            if wait > 0:
                time.sleep(wait)
            print(f"Listening to channel {chat_id}. Publish a new test post after this line. Ctrl+C stops.", flush=True)
        while client.auth_state == "authorizationStateReady":
            # Apply any queued access changes before flushing a previously observed post.
            event = client.receive(0.5)
            while event and client.auth_state == "authorizationStateReady":
                event = client.receive(0)
            if client.auth_state != "authorizationStateReady":
                break
            now = int(time.time())
            if pilot:
                pilot.check_time(allow_early=True)
                if now < pilot.started:
                    continue
                result = outbox.try_one(token, now, pilot.send)
            else:
                result = outbox.try_one(token, now)
            if result:
                print(f"Staging delivery: {result}.", flush=True)
                if pilot and result in ("accepted", "duplicate"):
                    return
        raise PilotError("Telegram authorization changed; listener stopped.")
    finally:
        client.on_message = None
        outbox.db.close()


def startup_buffer(chat_id, *, not_before=0):
    # Native updates can arrive while login and the chat-membership queries are being answered.
    # Keep only eligible fields for the requested chat until the verified account's outbox opens.
    buffered = {}
    oldest = max(not_before, int(time.time()) - FRESH_FOR)

    def observe(message):
        event = candidate(message, chat_id, baseline_id=0, baseline_time=oldest)
        if event:
            buffered.setdefault(event["message_id"], event)

    return buffered, observe


@contextmanager
def profile_lock(profile, *, check_launcher=None):
    import msvcrt
    with (profile / "instance.lock").open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        # A just-stopped scheduled run may still be closing its TDLib connection.
        deadline = time.monotonic() + 20
        while True:
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if not check_launcher or time.monotonic() >= deadline:
                    raise PilotError("Another local TDLib client is using this profile.") from None
                check_launcher()
                time.sleep(0.1)
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def main():
    from windows_profile import app_parameters
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("configure", help="update application credentials without changing the session key")
    commands.add_parser("channels", help="sign in privately and list joined channel IDs")
    listen_command = commands.add_parser("listen", help="deliver new matching announcements to staging")
    listen_command.add_argument("--chat-id", required=True, type=int)
    pilot_command = commands.add_parser("pilot", help="run the fixed 48-hour public-channel pilot")
    pilot_command.add_argument("--started-at", required=True, help="UTC start configured in the isolated Worker")
    pilot_command.add_argument("--parent-pid", type=int, help="stop when this Windows launcher exits")
    args = parser.parse_args()
    if args.command != "pilot" and (not sys.stdin.isatty() or not sys.stdout.isatty()):
        raise PilotError("Use an interactive private Windows terminal for account operations.")
    if args.command == "listen" and not -(2**53) < args.chat_id < 0:
        raise PilotError("A negative numeric TDLib channel ID is required.")
    profile = profile_directory()
    try:
        import tdjson
    except ImportError:
        raise PilotError("Install the Windows dependencies from tdlib/requirements.txt.") from None
    with (watch_launcher(getattr(args, "parent_pid", None)) as check_launcher,
          profile_lock(profile, check_launcher=check_launcher)):
        if args.command == "configure":
            app_parameters(profile, reconfigure=True)
            print("Application settings saved for this Windows user.")
            return
        pilot = IsolatedPilot(profile, args.started_at, check_launcher=check_launcher) if args.command == "pilot" else None
        if pilot:
            if not pilot.prepare():
                print("The isolated pilot already acknowledged its post.", flush=True)
                return
            if not (profile / "app.dpapi").is_file() or not (profile / "database").is_dir():
                raise PilotError("The pilot requires the previously signed-in Windows profile.")
        client = Client(tdjson, pilot=pilot)
        try:
            if args.command in ("listen", "pilot"):
                chat_id = CHANNEL if pilot else args.chat_id
                buffered, client.on_message = startup_buffer(chat_id, not_before=pilot.started if pilot else 0)
            client.authorize(profile, interactive=not pilot)
            if args.command == "channels":
                show_channels(client)
            else:
                listen(client, profile, chat_id, buffered, pilot=pilot)
        finally:
            client.close()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("Local listener stopped.")
    except LauncherStopped:
        # The task's output pipe belonged to the launcher that just exited.
        pass
    except PilotExpired as error:
        print(error, flush=True)
    except PilotError as error:
        sys.exit(str(error))
    except (OSError, ValueError, sqlite3.Error):
        sys.exit("Local client failed. Check access to the Windows profile and rerun in a private terminal.")
