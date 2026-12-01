"""Offline regression checks for the Windows staging listener."""

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from delivery import FRESH_FOR, MAX_RETRY_AT, Outbox, PilotError, RetryDelivery, candidate, post_candidate, retry_delay
from listener import Client, joined_channel, listen, startup_buffer
from windows_profile import app_parameters, protect

CHAT = -1000000012345
NOW = 1_800_000_000
ANNOUNCEMENT = "✅ New Gift Code\n━━━━━━━━━━\n🎁 Code\n├ Code: TeST_42-m\n└ Status: VALID"


def message(message_id=100, date=NOW, text=ANNOUNCEMENT, **fields):
    return {"@type": "message", "chat_id": CHAT, "id": message_id, "date": date,
            "is_channel_post": True, "can_be_saved": True,
            "content": {"@type": "messageText", "text": {"@type": "formattedText", "text": text}}, **fields}


def parse(msg):
    return candidate(msg, CHAT, baseline_id=40, baseline_time=NOW)


class DeliveryTests(unittest.TestCase):
    def test_emits_minimal_payload_and_preserves_code_case(self):
        payload = parse(message())
        self.assertEqual(payload, {"chat_id": str(CHAT), "message_id": "100",
                                   "code": "TeST_42-m", "published_at": "2027-01-15T08:00:00Z"})

    def test_rejects_unrelated_or_non_original_channel_posts(self):
        for changes in ({"chat_id": CHAT - 1}, {"id": 40}, {"date": NOW - 1},
                        {"is_channel_post": False}, {"can_be_saved": False},
                        {"forward_info": {"@type": "messageForwardInfo"}}, {"edit_date": NOW},
                        {"sending_state": {"@type": "messageSendingStatePending"}},
                        {"scheduling_state": {"@type": "messageSchedulingStateSendAtDate"}},
                        {"content": {"@type": "messagePhoto"}}, {"id": 2**53}):
            with self.subTest(changes=changes):
                self.assertIsNone(parse(message(**changes)))

    def test_announcements_with_header_and_divider_on_one_line(self):
        text = "✅ New Gift Code ━━━━━━━━━━ \n🎁 Code \n├ Code: Sample_42 \n└ Status: VALID"
        self.assertEqual(parse(message(text=text))["code"], "Sample_42")
        for invalid in (text.replace("━━━━━━━━━━", "━━"), text.replace("VALID", "EXPIRED"),
                        text.replace("New Gift Code", "Reposted Code"), text.replace("Sample_42", "two codes")):
            with self.subTest(invalid=invalid):
                self.assertIsNone(parse(message(text=invalid)))

    def test_strict_announcement_format(self):
        for text in (ANNOUNCEMENT.replace("VALID", "INVALID"), ANNOUNCEMENT + "\nmore",
                     ANNOUNCEMENT.replace("TeST_42-m", "x" * 65),
                     ANNOUNCEMENT.replace("━━━━━━━━━━", "━━"), "├ Code: abc"):
            with self.subTest(text=text):
                self.assertIsNone(parse(message(text=text)))

    def test_stage_acknowledgement_and_redirect(self):
        connection = Mock()
        response = connection.getresponse.return_value
        response.status = 202
        response.length = None
        response.getheader.return_value = "application/json; charset=utf-8"
        response.read.return_value = b'{"status":"duplicate"}'
        self.assertEqual(post_candidate(parse(message()), "synthetic", connection_factory=lambda: connection), "duplicate")
        self.assertEqual(connection.request.call_args.args[:2], ("POST", "/tdlib-code"))
        for status in (200, 302, 401, 403, 404):
            response.status = status
            with self.assertRaises(PilotError):
                post_candidate(parse(message()), "synthetic", connection_factory=lambda: connection)
        response.status = 202
        for body in (b"{}", b"not json", b'{"status":"duplicate"}' + b" " * 500):
            response.read.return_value = body
            with self.assertRaises(PilotError):
                post_candidate(parse(message()), "synthetic", connection_factory=lambda: connection)

    def test_durable_retry_and_resume(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.db"
            first = Outbox(path, 1, CHAT, 40, NOW)
            first.observe(message(60))
            first.observe(message(60))
            first.observe(message(39))
            first.observe(message(61, NOW-1))
            sent = Mock(side_effect=RetryDelivery(100))
            self.assertEqual(first.try_one("fixture", NOW, sent), "retry")
            first.db.close()
            resumed = Outbox(path, 1, CHAT, 99, NOW+100)
            self.assertEqual(resumed.baseline_id, 40)
            self.assertIsNone(resumed.try_one("fixture", NOW+99, sent))
            sent.side_effect = None
            sent.return_value = "duplicate"
            self.assertEqual(resumed.try_one("fixture", NOW+100, sent), "duplicate")
            resumed.observe(message(60))
            self.assertIsNone(resumed.try_one("fixture", NOW+101, sent))
            self.assertEqual(sent.call_count, 2)
            resumed.db.close()

    def test_expiry_does_not_block_fresh_events_or_leak_older_account_work(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.db"
            box = Outbox(path, 1, CHAT, 40, NOW)
            box.observe(message(41))
            box.observe(message(42, NOW+FRESH_FOR))
            sent = Mock(side_effect=RetryDelivery(FRESH_FOR + 1000))
            self.assertEqual(box.try_one("fixture", NOW, sent), "retry")
            self.assertEqual(box.try_one("fixture", NOW+FRESH_FOR, sent), "expired")
            sent.side_effect = None
            sent.return_value = "accepted"
            second = Outbox(path, 2, CHAT, 0, NOW)
            self.assertIsNone(second.try_one("fixture", NOW+FRESH_FOR, sent))
            self.assertIsNone(box.try_one("fixture", NOW+FRESH_FOR, sent))
            self.assertEqual(sent.call_count, 1)
            self.assertEqual(box.try_one("fixture", NOW+FRESH_FOR+1000, sent), "accepted")
            self.assertEqual(sent.call_args.args[0]["message_id"], "42")
            second.db.close()
            box.db.close()

    def test_legacy_event_honors_endpoint_cooldown_after_restart_and_channel_switch(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.db"
            first = Outbox(path, 1, CHAT, 0, NOW)
            first.observe(message())
            # Earlier clients stored retry_at only on the event, even after expiring it.
            with first.db:
                first.db.execute("DROP INDEX events_retry_at")
                first.db.execute("UPDATE events SET delivered=2,retry_at=?", (NOW+FRESH_FOR+300,))
            first.db.close()
            switched = Outbox(path, 2, CHAT-4, 0, NOW+FRESH_FOR)
            switched.observe(message(200, NOW+FRESH_FOR+10, chat_id=CHAT-4))
            send = Mock(return_value="accepted")
            self.assertIsNone(switched.try_one("fixture", NOW+FRESH_FOR+299, send))
            send.assert_not_called()
            self.assertEqual(switched.try_one("fixture", NOW+FRESH_FOR+300, send), "accepted")
            switched.db.close()

    def test_unrepresentable_or_unreadable_retry_after_persists_indefinite_pause(self):
        for header in ("1" + "0"*5000, "date unknown", ""):
            with self.subTest(header=header[:20]):
                self.assertEqual(retry_delay(header), MAX_RETRY_AT)
        self.assertEqual(retry_delay("0"*100+"12"), 12)
        self.assertEqual(retry_delay(" 12\t"), 12)
        box = Outbox(":memory:", 1, CHAT, 0, NOW)
        box.observe(message())
        send = Mock(side_effect=RetryDelivery(MAX_RETRY_AT))
        self.assertEqual(box.try_one("fixture", NOW, send), "paused")
        self.assertEqual(box.try_one("fixture", NOW+FRESH_FOR, send), "expired")
        box.observe(message(200, NOW+FRESH_FOR))
        self.assertIsNone(box.try_one("fixture", NOW+FRESH_FOR+1, send))
        self.assertEqual(send.call_count, 1)
        box.db.close()

    def test_rate_limit_honors_server_delay_and_auth_errors_retain_event(self):
        response = Mock(status=429)
        response.getheader.return_value = "900"
        conn = Mock()
        conn.getresponse.return_value = response
        with self.assertRaises(RetryDelivery) as caught:
            post_candidate(parse(message()), "synthetic", connection_factory=lambda: conn)
        self.assertEqual(caught.exception.delay, 900)
        box = Outbox(":memory:", 1, CHAT, 0, NOW)
        box.observe(message())
        with self.assertRaises(PilotError):
            box.try_one("fixture", NOW, Mock(side_effect=PilotError("Unauthorized")))
        sent = Mock(return_value="accepted")
        self.assertEqual(box.try_one("fixture", NOW, sent), "accepted")
        box.db.close()


class ClientTests(unittest.TestCase):
    def test_pre_ready_buffer_replays_only_eligible_events_above_durable_baseline(self):
        with patch("listener.time.time", return_value=NOW):
            events, observe = startup_buffer(CHAT)
        observe(message(45, NOW-1))  # previously accepted input window, strictly before fresh arm
        observe(message(46, NOW))
        observe(message(46, NOW))
        observe(message(47, NOW, chat_id=CHAT-1))
        self.assertEqual(list(events), ["45", "46"])
        self.assertNotIn("text", repr(events))
        for resumed, floor, baseline_time, eligible in ((False, 46, NOW+1, 0), (True, 44, NOW-1, 2)):
            with self.subTest(resumed=resumed):
                box = Outbox(":memory:", 1, CHAT, floor, baseline_time)
                for event in events.values():
                    box.enqueue(event)
                self.assertEqual(box.db.execute("SELECT COUNT(*) FROM events").fetchone()[0], eligible)
                box.db.close()

    def test_native_emissions_for_received_and_own_confirmed_posts(self):
        td = Mock()
        td.td_create_client_id.return_value = 13
        client = Client(td)
        self.assertEqual(json.loads(td.td_send.call_args.args[1]),
                         {"@type": "getOption", "name": "version"})
        client.on_message = Mock()
        for kind in ("updateNewMessage", "updateMessageSendSucceeded", "updateMessageContent"):
            td.td_receive.return_value = json.dumps({"@client_id": 13, "@type": kind, "message": message()}).encode()
            client.receive(0)
        td.td_receive.return_value = json.dumps(
            {"@client_id": 99, "@type": "updateNewMessage", "message": message()}).encode()
        client.receive(0)
        self.assertEqual(client.on_message.call_count, 2)

    def test_listener_opens_selected_channel_and_delivers_update_during_open(self):
        client = Mock(auth_state="authorizationStateReady")
        chat = {"id": CHAT, "type": {"@type": "chatTypeSupergroup", "is_channel": True, "supergroup_id": 73}}
        with patch("listener.time.time", return_value=NOW):
            buffered, client.on_message = startup_buffer(CHAT)

        def call(method, **params):
            if method == "openChat":
                self.assertEqual(params, {"chat_id": CHAT})
                client.on_message(message())
                return {"@type": "ok"}
            return {
                "getMe": {"id": 1, "type": {"@type": "userTypeRegular"}},
                "getChats": {"chat_ids": [CHAT]}, "getChat": chat,
                "getSupergroup": {"status": {"@type": "chatMemberStatusMember"}},
            }[method]

        client.call.side_effect = call
        ticks = iter(("authorizationStateReady", "authorizationStateClosed"))
        client.receive.side_effect = lambda timeout: setattr(client, "auth_state", next(ticks))
        send = Mock(return_value="accepted")
        try_one = Outbox.try_one
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            Outbox(path / "outbox.sqlite3", 1, CHAT, 40, NOW-1).db.close()
            with (patch.dict(os.environ, TDLIB_INGEST_SECRET="x"*40),
                  patch("listener.time.time", return_value=NOW), patch("builtins.print"),
                  patch.object(Outbox, "try_one", lambda box, token, now: try_one(box, token, now, send))):
                with self.assertRaisesRegex(PilotError, "authorization changed"):
                    listen(client, path, CHAT, buffered)
        self.assertEqual(send.call_count, 1)
        self.assertEqual(send.call_args.args[0]["message_id"], "100")

    def test_broadcast_membership(self):
        client = Mock()
        chat = {"type": {"@type": "chatTypeSupergroup", "is_channel": True, "supergroup_id": 99}}
        client.call.return_value = {"status": {"@type": "chatMemberStatusCreator", "is_member": True}}
        self.assertTrue(joined_channel(client, chat))
        client.call.return_value = {"status": {"@type": "chatMemberStatusLeft"}}
        self.assertFalse(joined_channel(client, chat))
        self.assertFalse(joined_channel(client, {"type": {"@type": "chatTypePrivate"}}))

    @unittest.skipUnless(os.name == "nt", "Windows Data Protection API")
    def test_reconfigure_app_keeps_dpapi_protected_session_key(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory)
            with patch("getpass.getpass", side_effect=["123", "a"*32, "456", "b"*32]):
                first = app_parameters(profile)
                second = app_parameters(profile, reconfigure=True)
            self.assertEqual(first["database_encryption_key"], second["database_encryption_key"])
            self.assertEqual(app_parameters(profile)["api_id"], 456)
            protected = (profile / "app.dpapi").read_bytes()
            self.assertNotIn(second["database_encryption_key"].encode(), protected)
            self.assertEqual(json.loads(protect(protected, decrypt=True)), second)
