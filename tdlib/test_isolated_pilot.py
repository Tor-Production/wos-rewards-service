"""Offline coverage for the bounded single-post pilot and its separate credentials."""

from contextlib import closing
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

from delivery import Outbox, PilotError, RetryDelivery, STAGE_HOST
from isolated_pilot import CHANNEL, HOST, WINDOW_SECONDS, IsolatedPilot, PilotExpired
from listener import Client, listen, startup_buffer
from stage_key import isolated_pilot_key, staging_key
from test_client_review import NativeUpdates
from test_listener import NOW, message
from test_login import replay, state


def utc_stamp(timestamp):
    return datetime.fromtimestamp(timestamp, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


class IsolatedPilotTests(unittest.TestCase):
    def test_expired_first_invocation_does_not_claim_the_local_window(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW):
            profile = Path(folder)
            expired = IsolatedPilot(profile, utc_stamp(NOW - WINDOW_SECONDS))
            with self.assertRaises(PilotExpired):
                expired.prepare()
            self.assertFalse(expired.path.exists())
            self.assertTrue(IsolatedPilot(profile, utc_stamp(NOW)).prepare())

    def test_live_update_during_first_lookup_survives_the_new_chat_snapshot(self):
        for initial, floor in ((NOW - 3, NOW), (NOW + 4.25, NOW + 5)):
            with self.subTest(initial=initial), tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=initial) as clock:
                profile = Path(folder)
                pilot = IsolatedPilot(profile, utc_stamp(NOW))
                self.assertTrue(pilot.prepare())
                buffered, observe = startup_buffer(CHANNEL, not_before=pilot.started)
                live = message(22, floor, chat_id=CHANNEL)
                prior = message(21, floor - 1, chat_id=CHANNEL)
                native = NativeUpdates([])
                client = Client(native, pilot=pilot)
                client.auth_state = "authorizationStateReady"
                client.on_message = observe
                td_send = native.td_send

                def lookup(client_id, raw):
                    kind = json.loads(raw)["@type"]
                    if kind == "getMe":
                        clock.return_value = floor + 1
                        for post in (prior, live):
                            native.events.append({"@type": "updateNewMessage", "message": post})
                    td_send(client_id, raw)
                    if kind == "getChat":
                        native.events[-1]["last_message"] = live

                native.td_send = lookup
                # The next empty receive will flush the outbox, or fail the test if
                # the listener silently discards the update and tries to loop again.
                idle = iter([None])
                td_receive = native.td_receive
                native.td_receive = lambda timeout: next(idle) if timeout == 0.5 else td_receive(timeout)
                with (patch("builtins.print"), patch("stage_key.isolated_pilot_key", return_value="i"*43),
                      patch.object(pilot, "send", return_value="accepted") as send):
                    listen(client, profile, CHANNEL, buffered, pilot=pilot)
                send.assert_called_once()
                self.assertEqual(send.call_args.args[0]["message_id"], "22")

    def test_restarts_keep_the_original_window_and_reject_clock_regression(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW):
            profile = Path(folder)
            pilot = IsolatedPilot(profile, utc_stamp(NOW))
            self.assertTrue(pilot.prepare())
            with self.assertRaisesRegex(PilotError, "different fixed UTC start"):
                IsolatedPilot(profile, utc_stamp(NOW-1)).prepare()
            with patch("time.time", return_value=NOW-1), self.assertRaises(PilotError):
                pilot.check_time()
            with patch("time.time", return_value=NOW+WINDOW_SECONDS), self.assertRaises(PilotExpired):
                IsolatedPilot(profile, utc_stamp(NOW)).prepare()

    def test_lost_ack_pins_same_first_post_even_after_restart_and_earlier_message_arrives(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW):
            profile = Path(folder)
            pilot = IsolatedPilot(profile, utc_stamp(NOW-1))
            self.assertTrue(pilot.prepare())
            outbox = Outbox(pilot.path, 1, CHANNEL, 10, NOW)
            pilot.bind(outbox)
            outbox.observe(message(22, chat_id=CHANNEL))
            self.assertEqual(outbox.try_one("fake", NOW, Mock(side_effect=RetryDelivery(30))), "retry")
            outbox.db.close()

            self.assertTrue(pilot.prepare())
            outbox = Outbox(pilot.path, 1, CHANNEL, 30, NOW+30)
            pilot.bind(outbox)
            outbox.observe(message(20, chat_id=CHANNEL))
            outbox.observe(message(23, chat_id=CHANNEL))
            send = Mock(return_value="duplicate")
            self.assertIsNone(outbox.try_one("fake", NOW+29, send))
            self.assertEqual(outbox.try_one("fake", NOW+30, send), "duplicate")
            self.assertEqual(send.call_args.args[0]["message_id"], "22")
            self.assertEqual(outbox.db.execute("SELECT COUNT(*) FROM events").fetchone(), (1,))
            outbox.db.close()
            self.assertFalse(pilot.prepare())
            self.assertFalse((profile / "outbox.sqlite3").exists())

    def test_prearm_receives_updates_and_only_sends_the_first_in_window(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW-120) as clock:
            profile = Path(folder)
            pilot = IsolatedPilot(profile, utc_stamp(NOW))
            self.assertTrue(pilot.prepare())
            def event(msg_id, timestamp):
                return {"@type": "updateNewMessage", "message": message(msg_id, timestamp, chat_id=CHANNEL)}
            native = NativeUpdates([event(21, NOW-120)])
            client = Client(native, pilot=pilot)
            client.auth_state = "authorizationStateReady"
            receive = native.td_receive
            def cross_start(timeout):
                if timeout == 0.5 and not native.events:
                    with closing(sqlite3.connect(pilot.path)) as db:
                        self.assertEqual(db.execute("SELECT COUNT(*) FROM events").fetchone(), (0,))
                        self.assertEqual(db.execute("SELECT started FROM baselines").fetchone(), (NOW,))
                    clock.return_value = NOW
                    native.events.append(event(22, NOW))
                return receive(timeout)
            native.td_receive = cross_start
            with (patch("time.sleep", side_effect=AssertionError("must keep receiving TDLib updates")),
                  patch("builtins.print") as output, patch("stage_key.isolated_pilot_key", return_value="i"*43),
                  patch.object(pilot, "send", return_value="accepted") as send):
                listen(client, profile, CHANNEL, {}, pilot=pilot)
            self.assertEqual(send.call_count, 1)
            self.assertEqual(send.call_args.args[0]["message_id"], "22")
            self.assertIn("Pilot ready", output.call_args_list[0].args[0])
            self.assertIn(utc_stamp(NOW), output.call_args_list[0].args[0])
            self.assertIn(utc_stamp(NOW+WINDOW_SECONDS), output.call_args_list[0].args[0])
            self.assertTrue(output.call_args_list[0].kwargs["flush"])
            self.assertFalse(pilot.prepare())

    def test_prearm_limit_and_sender_rejects_outside_window(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW-601) as clock:
            pilot = IsolatedPilot(Path(folder), utc_stamp(NOW))
            with self.assertRaisesRegex(PilotError, "ten minutes"):
                pilot.prepare()
            self.assertFalse(pilot.path.exists())
            clock.return_value = NOW-600
            self.assertTrue(pilot.prepare())
            with patch("http.client.HTTPSConnection") as connect, self.assertRaises(PilotError):
                pilot.send({}, "fixture")
            connect.assert_not_called()

    def test_sleep_across_deadline_blocks_dispatch_and_discards_late_native_update(self):
        with tempfile.TemporaryDirectory() as folder:
            pilot = IsolatedPilot(Path(folder), utc_stamp(NOW))
            native = NativeUpdates([])
            client = Client(native, pilot=pilot)
            client.on_message = Mock()
            native.events.clear()
            native.events.append({"@type": "updateNewMessage", "message": message(chat_id=CHANNEL)})
            with patch("time.time", side_effect=[NOW, NOW+WINDOW_SECONDS]), self.assertRaises(PilotExpired):
                client.receive(0.5)
            client.on_message.assert_not_called()
            with patch("time.time", return_value=NOW+WINDOW_SECONDS), patch("http.client.HTTPSConnection") as connect:
                with self.assertRaises(PilotExpired):
                    pilot.send({}, "fixture")
                connect.assert_not_called()

    def test_pending_post_cannot_be_sent_after_switching_account(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW):
            pilot = IsolatedPilot(Path(folder), utc_stamp(NOW))
            self.assertTrue(pilot.prepare())
            original = Outbox(pilot.path, 1, CHANNEL, 0, NOW)
            pilot.bind(original)
            original.observe(message(chat_id=CHANNEL))
            original.db.close()
            switched = Outbox(pilot.path, 2, CHANNEL, 0, NOW)
            try:
                with self.assertRaisesRegex(PilotError, "original account"):
                    pilot.bind(switched)
            finally:
                switched.db.close()

    def test_worker_origin_and_unattended_login_are_fixed(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW):
            pilot = IsolatedPilot(Path(folder), utc_stamp(NOW))
            with patch("http.client.HTTPSConnection") as connect:
                response = connect.return_value.getresponse.return_value
                response.status, response.length = 202, None
                response.getheader.return_value = "application/json"
                response.read.return_value = b'{"status":"accepted"}'
                self.assertEqual(pilot.send({}, "fixture"), "accepted")
                connect.assert_called_once_with(HOST, timeout=8)
                self.assertNotEqual(HOST, STAGE_HOST)
        _, client = replay(state("WaitPhoneNumber"))
        with patch("getpass.getpass") as hidden, patch("listener.login_method") as prompt:
            with self.assertRaisesRegex(PilotError, "requires sign-in"):
                client.authorize(None, interactive=False)
            hidden.assert_not_called()
            prompt.assert_not_called()

    def test_listener_exits_on_first_real_ack_and_never_uses_ordinary_staging_key(self):
        with tempfile.TemporaryDirectory() as folder, patch("time.time", return_value=NOW):
            profile = Path(folder)
            pilot = IsolatedPilot(profile, utc_stamp(NOW-1))
            self.assertTrue(pilot.prepare())
            updates = [{"@type": "updateNewMessage", "message": message(i, NOW+1, chat_id=CHANNEL)} for i in (42, 43)]
            client = Client(NativeUpdates(updates), pilot=pilot)
            client.auth_state = "authorizationStateReady"
            with (patch("time.sleep"), patch("builtins.print"),
                  patch.dict(os.environ, TDLIB_INGEST_SECRET="regular-key-fake"),
                  patch("stage_key.staging_key") as regular, patch("stage_key.isolated_pilot_key", return_value="i"*43) as key,
                  patch.object(pilot, "send", return_value="accepted") as send):
                listen(client, profile, CHANNEL, {}, pilot=pilot)
            regular.assert_not_called()
            key.assert_called_once_with(profile, create=False)
            self.assertEqual(send.call_count, 1)
            self.assertEqual(send.call_args.args[0]["message_id"], "42")
            self.assertFalse(pilot.prepare())

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_separate_key_requires_provisioning_and_survives_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder)
            ordinary = staging_key(profile)
            with self.assertRaisesRegex(PilotError, "has not been provisioned"):
                isolated_pilot_key(profile, create=False)
            isolated = isolated_pilot_key(profile)
            self.assertNotEqual(isolated, ordinary)
            self.assertEqual(isolated_pilot_key(profile, create=False), isolated)
            self.assertNotIn(isolated.encode(), (profile / "isolated-pilot-key.dpapi").read_bytes())
