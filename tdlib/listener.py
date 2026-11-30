"""Run from a private Windows terminal. All credentials are entered there."""

import argparse
from contextlib import contextmanager
import getpass
import json
import os
import re
import sqlite3
import sys
import time

from delivery import FRESH_FOR, Outbox, PilotError, candidate
from windows_profile import app_parameters, profile_directory


def encode(value):
    return json.dumps(value, ensure_ascii=True).encode("ascii")


class Client:
    def __init__(self, td):
        self.td = td
        td.td_execute(encode({"@type": "setLogStream", "log_stream": {"@type": "logStreamEmpty"}}))
        td.td_execute(encode({"@type": "setLogVerbosityLevel", "new_verbosity_level": 0}))
        self.client_id = td.td_create_client_id()
        self.counter = 0
        self.auth_state = None
        self.on_message = None
        # Creating an ID alone does not start the native client or its authorization updates.
        td.td_send(self.client_id, encode({"@type": "getOption", "name": "version"}))

    def receive(self, timeout):
        raw = self.td.td_receive(timeout)
        if not raw:
            return {}
        event = json.loads(raw)
        if event.get("@client_id") != self.client_id:
            return {}
        if event.get("@type") == "updateAuthorizationState":
            self.auth_state = event["authorization_state"]["@type"]
        if (self.on_message and event.get("@type") in
                ("updateNewMessage", "updateMessageSendSucceeded")):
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
                    raise PilotError(f"{method} failed (TDLib {response.get('code')}).")
                return response
        raise PilotError(f"{method} timed out.")

    def authorize(self, profile):
        while self.auth_state != "authorizationStateReady":
            if self.auth_state is None:
                self.receive(1)
                continue
            state, self.auth_state = self.auth_state, None
            if state == "authorizationStateWaitTdlibParameters":
                self.call("setTdlibParameters", **app_parameters(profile),
                          database_directory=str(profile / "database"),
                          files_directory=str(profile / "files"), use_test_dc=False,
                          use_file_database=False, use_chat_info_database=True,
                          use_message_database=False, use_secret_chats=False,
                          system_language_code="en", device_model="WoS staging on Windows",
                          system_version="Windows", application_version="1.0")
            elif state == "authorizationStateWaitPhoneNumber":
                self.call("setAuthenticationPhoneNumber",
                          phone_number=getpass.getpass("Spare account phone (+country code, hidden): ").strip())
            elif state == "authorizationStateWaitCode":
                self.call("checkAuthenticationCode", code=getpass.getpass("Telegram login code (hidden): ").strip())
            elif state == "authorizationStateWaitPassword":
                self.call("checkAuthenticationPassword", password=getpass.getpass("Telegram 2FA password (hidden): "))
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

    def close(self):
        self.on_message = None
        self.td.td_send(self.client_id, encode({"@type": "close"}))
        deadline = time.monotonic() + 5
        while self.auth_state != "authorizationStateClosed" and time.monotonic() < deadline:
            self.receive(0.25)


def joined_channel(client, chat):
    kind = chat.get("type") or {}
    if kind.get("@type") != "chatTypeSupergroup" or kind.get("is_channel") is not True:
        return False
    status = client.call("getSupergroup", supergroup_id=kind["supergroup_id"])["status"]
    if status["@type"] in ("chatMemberStatusMember", "chatMemberStatusAdministrator"):
        return True
    return status["@type"] in ("chatMemberStatusCreator", "chatMemberStatusRestricted") and status.get("is_member") is True


def show_channels(client):
    channels = []
    for chat_id in client.call("getChats", chat_list={"@type": "chatListMain"}, limit=100)["chat_ids"]:
        chat = client.call("getChat", chat_id=chat_id)
        if joined_channel(client, chat):
            title = "".join(char for char in chat.get("title", "") if char.isprintable())[:100]
            channels.append((chat_id, title))
    print("Joined channels in the 100 most recent main-list chats:")
    for chat_id, title in channels:
        print(f"{chat_id}  {title}")
    if not channels:
        print("No channels found. Join or open the test channel on your phone and try again.")


def listen(client, profile, chat_id, buffered):
    user = client.call("getMe")
    chat = client.call("getChat", chat_id=chat_id)
    if (user.get("type", {}).get("@type") != "userTypeRegular" or not joined_channel(client, chat)
            or chat.get("has_protected_content") is True):
        raise PilotError("Select a joined broadcast channel with sharing enabled using a regular spare account.")
    token = os.environ.get("TDLIB_INGEST_SECRET")
    if not token:
        from stage_key import staging_key
        token = staging_key(profile)
    if not token or not re.fullmatch(r"[!-~]{32,256}", token):
        raise PilotError("Invalid staging ingest credential.")
    last = chat.get("last_message") or {}
    latest_id = 0 if last.get("sending_state") or last.get("scheduling_state") else last.get("id", 0)
    # Use the first complete second after setup because Telegram timestamps have second resolution.
    outbox = Outbox(profile / "outbox.sqlite3", user["id"], chat_id, latest_id, int(time.time()) + 1)
    try:
        # TDLib provides the full channel update stream only while that chat is open.
        # The operator selected this chat explicitly; the client closes at the end of the pilot.
        client.call("openChat", chat_id=chat_id)
        for event in buffered.values():
            outbox.enqueue(event)
        buffered.clear()
        client.on_message = outbox.observe
        wait = outbox.baseline_time - time.time()
        if wait > 1:
            raise PilotError("Check the system clock. It precedes the saved pilot baseline.")
        if wait > 0:
            time.sleep(wait)
        print(f"Listening to channel {chat_id}. Publish a new test post after this line. Ctrl+C stops.", flush=True)
        while client.auth_state == "authorizationStateReady":
            client.receive(0.5)
            result = outbox.try_one(token, int(time.time()))
            if result:
                print(f"Staging delivery: {result}.", flush=True)
        raise PilotError("Telegram authorization changed; listener stopped.")
    finally:
        client.on_message = None
        outbox.db.close()


def startup_buffer(chat_id):
    # Native updates can arrive while login and the chat-membership queries are being answered.
    # Keep only eligible fields for the requested chat until the verified account's outbox opens.
    buffered = {}
    oldest = int(time.time()) - FRESH_FOR

    def observe(message):
        event = candidate(message, chat_id, baseline_id=0, baseline_time=oldest)
        if event:
            buffered.setdefault(event["message_id"], event)

    return buffered, observe


@contextmanager
def profile_lock(profile):
    import msvcrt
    with (profile / "instance.lock").open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise PilotError("Another local TDLib client is using this profile.") from None
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("configure", help="update application credentials without changing the session key")
    commands.add_parser("channels", help="sign in privately and list joined channel IDs")
    listen_command = commands.add_parser("listen", help="deliver new matching announcements to staging")
    listen_command.add_argument("--chat-id", required=True, type=int)
    args = parser.parse_args()
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise PilotError("Use an interactive private Windows terminal for account operations.")
    if args.command == "listen" and not -(2**53) < args.chat_id < 0:
        raise PilotError("A negative numeric TDLib channel ID is required.")
    profile = profile_directory()
    try:
        import tdjson
    except ImportError:
        raise PilotError("Install the Windows dependencies from tdlib/requirements.txt.") from None
    with profile_lock(profile):
        if args.command == "configure":
            app_parameters(profile, reconfigure=True)
            print("Application settings saved for this Windows user.")
            return
        client = Client(tdjson)
        try:
            if args.command == "listen":
                buffered, client.on_message = startup_buffer(args.chat_id)
            client.authorize(profile)
            if args.command == "channels":
                show_channels(client)
            else:
                listen(client, profile, args.chat_id, buffered)
        finally:
            client.close()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("Local listener stopped.")
    except PilotError as error:
        sys.exit(str(error))
    except (OSError, ValueError, sqlite3.Error):
        sys.exit("Local client failed. Check access to the Windows profile and rerun in a private terminal.")
