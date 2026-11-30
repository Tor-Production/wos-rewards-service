"""Delivery stops as soon as the chosen channel or Telegram session revokes access."""

from collections import deque
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from delivery import Outbox, PilotError
from listener import Client, listen
from test_listener import CHAT, NOW, message


class NativeUpdates:
    """Replay ordered, client-attributed TDLib responses without a live account."""

    def __init__(self, after_open, during_open=()):
        self.events = deque()
        self.after_open = after_open
        self.during_open = during_open
        self.chats_loaded = False

    def td_execute(self, request):
        pass

    def td_create_client_id(self):
        return 7

    def td_send(self, client_id, raw):
        request = json.loads(raw)
        if request["@type"] == "getChats":
            self.chats_loaded = True
        responses = {
            "getOption": {"@type": "optionValueString", "value": "1.8.71"},
            "getMe": {"@type": "user", "id": 1, "type": {"@type": "userTypeRegular"}},
            "getChats": {"@type": "chats", "chat_ids": [CHAT]},
            "getChat": {"@type": "chat", "type": {"@type": "chatTypeSupergroup", "is_channel": True, "supergroup_id": 73}},
            "getSupergroup": {"@type": "supergroup", "status": {"@type": "chatMemberStatusMember"}},
            "openChat": {"@type": "ok"},
        }
        if not self.chats_loaded:
            responses["getChat"] = {"@type": "error", "code": 400, "message": "Chat not found"}
        if request["@type"] == "openChat":
            self.events.extend(self.during_open)
        self.events.append({**responses[request["@type"]], "@extra": request.get("@extra")})
        if request["@type"] == "openChat":
            self.events.extend(self.after_open)

    def td_receive(self, timeout):
        if not self.events:
            return None
        return json.dumps({"@client_id": 7, **self.events.popleft()}).encode()


CLOSED = {"@type": "updateAuthorizationState", "authorization_state": {"@type": "authorizationStateClosed"}}
PROTECTED = {"@type": "updateChatHasProtectedContent", "chat_id": CHAT, "has_protected_content": True}
LEFT = {"@type": "updateSupergroup", "supergroup": {"id": 73, "status": {"@type": "chatMemberStatusLeft"}}}


class AccessChangeTests(unittest.TestCase):
    def test_durable_pending_event_stops_on_session_or_channel_revocation(self):
        for event, during_open in ((CLOSED, False), (PROTECTED, False), (LEFT, False), (PROTECTED, True)):
            with self.subTest(event=event["@type"], during_open=during_open), tempfile.TemporaryDirectory() as directory:
                profile = Path(directory)
                path = profile / "outbox.sqlite3"
                original = Outbox(path, 1, CHAT, 0, NOW - 1)
                original.observe(message())
                original.db.close()
                unrelated = {"@type": "updateChatAction", "chat_id": CHAT - 1}
                native = NativeUpdates([CLOSED] if during_open else [unrelated, event, CLOSED],
                                       [event] if during_open else [])
                client = Client(native)
                client.auth_state = "authorizationStateReady"
                with (patch.dict(os.environ, TDLIB_INGEST_SECRET="a"*40),
                      patch("listener.time.time", return_value=NOW), patch("builtins.print"),
                      patch.object(Outbox, "try_one", return_value=None) as send):
                    with self.assertRaisesRegex(PilotError, "authorization changed|protects its content|left the selected channel"):
                        listen(client, profile, CHAT, {})
                    send.assert_not_called()
                resumed = Outbox(path, 1, CHAT, 0, NOW)
                self.assertEqual(resumed.db.execute("SELECT delivered FROM events").fetchone(), (0,))
                resumed.db.close()

    def test_guard_is_limited_to_the_selected_channel(self):
        native = NativeUpdates([])
        client = Client(native)
        client.watched_chat = CHAT
        client.watched_supergroup = 73
        native.events.extend([
            {**PROTECTED, "chat_id": CHAT - 1},
            {**LEFT, "supergroup": {**LEFT["supergroup"], "id": 72}},
            {**PROTECTED, "has_protected_content": False},
            {**LEFT, "supergroup": {"id": 73, "status": {"@type": "chatMemberStatusAdministrator"}}},
        ])
        while native.events:
            client.receive(0)
