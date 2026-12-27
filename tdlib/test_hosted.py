import base64
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

import hosted
from delivery import PilotError, candidate
from listener import TelegramRateLimit
from test_client_review import CLOSED, LEFT, PROTECTED, NativeUpdates

NOW = 1_800_000_000
CHANNEL = hosted.CHANNEL


def post(mid, date, code):
    return {
        "@type": "message", "id": mid, "chat_id": CHANNEL, "date": date,
        "is_channel_post": True, "can_be_saved": True,
        "content": {"@type": "messageText", "text": {"text":
            "✅ New Gift Code\n━━━━━━━━━━\n🎁 Code\n├ Code: " + code + "\n└ Status: VALID"}},
    }


class FakeTelegram:
    def __init__(self, pages, account=1):
        self.pages = iter(pages)
        self.auth_state = "authorizationStateReady"
        self.connection_epoch = 1
        self.online = True
        self.turns = 0
        self.account = account
        self.on_message = None

    def call(self, method, **kwargs):
        if method == "getChatHistory":
            anchor, result = next(self.pages)
            if kwargs["from_message_id"] != anchor:
                raise AssertionError("unexpected history cursor")
            return {"messages": result}
        if method == "getMe":
            return {"id": self.account, "type": {"@type": "userTypeRegular"}}
        if method == "searchPublicChat":
            return {"id": CHANNEL, "has_protected_content": False,
                    "type": {"@type": "chatTypeSupergroup", "is_channel": True, "supergroup_id": 42}}
        if method == "getSupergroup":
            return {"status": {"@type": "chatMemberStatusMember"}}
        if method != "openChat":
            raise AssertionError(method)
        return {"@type": "ok"}

    def receive(self, timeout):
        if not timeout:
            return {}
        self.turns += 1
        if self.turns >= 5:
            self.auth_state = "authorizationStateClosed"
        return {}


class HostedTests(unittest.TestCase):
    def test_two_historical_codes_delivered_in_id_order_once_across_restart(self):
        old = post(40, NOW - 101, "OUTSIDE")
        one, two = post(41, NOW - 100, "January"), post(43, NOW, "FEB")
        ignored = post(42, NOW - 50, "ignored")
        ignored["content"] = {"@type": "messagePhoto"}
        buffered = {"43": candidate(two, CHANNEL, baseline_id=0, baseline_time=0)}
        with tempfile.TemporaryDirectory() as tmp:
            profile = Path(tmp)
            send = Mock(return_value="accepted")
            with (patch("hosted.time.time", return_value=NOW), patch("hosted.deliver", send),
                  patch("builtins.print")):
                for client, buffer in [
                    (FakeTelegram([(0, [two]), (43, [two, ignored, one]), (41, [one, old])]), buffered),
                    (FakeTelegram([(0, [two])]), {}),
                ]:
                    with self.assertRaisesRegex(PilotError, "authorization changed"):
                        hosted.listen(client, profile, buffer, NOW-100, "mock")
                self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["January", "FEB"])
                with self.assertRaisesRegex(PilotError, "different Telegram account"):
                    hosted.listen(FakeTelegram([], account=2), profile, {}, NOW, "mock")
                with self.assertRaisesRegex(PilotError, "authorization changed"):
                    hosted.listen(FakeTelegram([(0, [two])]), profile, {}, NOW, "mock")
            self.assertEqual(send.call_count, 2)

    def test_interrupted_history_scan_does_not_advance_cursor(self):
        newest, oldest = post(60, NOW, "Latest"), post(51, NOW, "Earlier")
        with tempfile.TemporaryDirectory() as tmp:
            profile = Path(tmp)
            send = Mock(return_value="accepted")
            with (patch("hosted.time.time", return_value=NOW), patch("hosted.deliver", send),
                  patch("builtins.print")):
                with self.assertRaisesRegex(PilotError, "authorization changed"):
                    hosted.listen(FakeTelegram([(0, [newest]), (60, [newest])]), profile, {}, NOW, "mock")
                send.assert_not_called()
                with self.assertRaisesRegex(PilotError, "authorization changed"):
                    hosted.listen(FakeTelegram([(0, [newest, oldest, post(50, NOW-1, "Old")])]),
                                  profile, {}, NOW, "mock")
            self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["Earlier", "Latest"])

    def test_empty_continuation_cannot_skip_earlier_posts_after_restart(self):
        recent, earlier, old = post(53, NOW, "Recent"), post(51, NOW, "Earlier"), post(49, NOW-1, "Old")
        with (tempfile.TemporaryDirectory() as tmp, patch("hosted.time.time", return_value=NOW),
              patch("hosted.deliver", return_value="accepted") as send, patch("builtins.print")):
            profile = Path(tmp)
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(FakeTelegram([(0, [recent]), (53, [])]), profile, {}, NOW, "mock")
            with contextlib.closing(sqlite3.connect(profile/"outbox.sqlite3")) as db:
                self.assertEqual(db.execute("SELECT message FROM scan_cursor").fetchone(), (0,))
            send.assert_not_called()
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(FakeTelegram([(0, [recent, earlier, old])]), profile, {}, NOW, "mock")
            self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["Earlier", "Recent"])

    def test_stuck_boundary_does_not_prevent_hourly_check_for_missed_posts(self):
        boundary, missed = post(53, NOW, "Boundary"), post(55, NOW, "Missed")
        client = FakeTelegram([(0, [boundary]), (53, [boundary]), (53, []),
                               (0, [missed, boundary]), (53, []), (53, [])])
        ticks = [0, 0, 60, 3600, 3660]
        with (tempfile.TemporaryDirectory() as tmp, patch("hosted.time.time", return_value=NOW),
              patch("hosted.time.monotonic", side_effect=lambda: ticks[client.turns]),
              patch("hosted.deliver", return_value="accepted") as send, patch("builtins.print")):
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(client, Path(tmp), {}, NOW, "mock")
            self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["Boundary", "Missed"])

    def test_access_revoked_immediately_after_history_response_blocks_delivery(self):
        class HistoryUpdates(NativeUpdates):
            def td_send(self, client_id, raw):
                request = json.loads(raw)
                if request["@type"] == "searchPublicChat":
                    self.events.append({"@type": "chat", "@extra": request["@extra"], "id": CHANNEL,
                                        "has_protected_content": False, "type": {"@type": "chatTypeSupergroup",
                                        "is_channel": True, "supergroup_id": 73}})
                elif request["@type"] == "getChatHistory":
                    self.events.append({"@type": "messages", "@extra": request["@extra"],
                                        "messages": [post(53, NOW, "New"), post(49, NOW-1, "Old")]})
                    self.events.extend([revocation, CLOSED])
                else:
                    super().td_send(client_id, raw)

        for revocation in (CLOSED, {**PROTECTED, "chat_id": CHANNEL}, LEFT):
            with (self.subTest(update=revocation["@type"]), tempfile.TemporaryDirectory() as tmp,
                  patch("hosted.time.time", return_value=NOW), patch("hosted.deliver") as send,
                  patch("builtins.print")):
                client = hosted.HostedClient(HistoryUpdates([]))
                client.watched_chat = CHANNEL
                client.auth_state = "authorizationStateReady"
                with self.assertRaisesRegex(PilotError, "authorization changed|protects its content|left the selected"):
                    hosted.listen(client, Path(tmp), {}, NOW, "mock")
                send.assert_not_called()
                with contextlib.closing(sqlite3.connect(Path(tmp)/"outbox.sqlite3")) as db:
                    self.assertEqual(db.execute("SELECT delivered FROM events").fetchone(), (0,))

    def test_initial_catchup_without_ready_connection_notification(self):
        client = FakeTelegram([(0, [post(40, NOW, "First"), post(39, NOW-1, "Old")])])
        client.online = False
        client.connection_epoch = 0
        with (tempfile.TemporaryDirectory() as tmp, patch("hosted.time.time", return_value=NOW),
              patch("hosted.deliver", return_value="accepted") as send, patch("builtins.print")):
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(client, Path(tmp), {}, NOW, "mock")
        self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["First"])

    def test_partial_history_retries_at_boundary_and_delivers_older_post_first(self):
        newest, oldest, before_start = post(53, NOW, "Newer"), post(51, NOW, "Earlier"), post(49, NOW-1, "Old")
        client = FakeTelegram([(0, [newest]), (53, [newest]), (53, [newest, oldest, before_start]),
                               (0, [newest])])
        with (tempfile.TemporaryDirectory() as tmp, patch("hosted.time.time", return_value=NOW),
              patch("hosted.time.monotonic", side_effect=lambda: client.turns * 61),
              patch("hosted.deliver", return_value="accepted") as send, patch("builtins.print") as log):
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(client, Path(tmp), {}, NOW, "mock")
            self.assertTrue(any("history reconciled" in str(call) for call in log.call_args_list))
            self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["Earlier", "Newer"])

    def test_stalled_history_releases_only_known_posts_and_preserves_cursor(self):
        newest, oldest, before_start = post(53, NOW, "Newer"), post(51, NOW, "Earlier"), post(49, NOW-1, "Old")
        # Initial inclusive page, then the same known boundary without progress on later attempts.
        client = FakeTelegram([(0, [newest, oldest]), (51, [oldest]), (51, [oldest]), (51, []), (51, [oldest])])
        with (tempfile.TemporaryDirectory() as tmp, patch("hosted.time.time", return_value=NOW),
              patch("hosted.time.monotonic", side_effect=lambda: client.turns * 61),
              patch("hosted.deliver", return_value="accepted") as send, patch("builtins.print")):
            profile = Path(tmp)
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(client, profile, {}, NOW, "mock")
            with contextlib.closing(sqlite3.connect(profile/"outbox.sqlite3")) as db:
                self.assertEqual(db.execute("SELECT message FROM scan_cursor").fetchone(), (0,))
            self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["Earlier", "Newer"])
            missing = post(50, NOW, "Recovered")
            client = FakeTelegram([(0, [newest, oldest, missing, before_start])])
            with self.assertRaisesRegex(PilotError, "authorization changed"):
                hosted.listen(client, profile, {}, NOW, "mock")
            self.assertEqual([call.args[0]["code"] for call in send.call_args_list], ["Earlier", "Newer", "Recovered"])

    def test_explicit_replay_date_and_rate_limit(self):
        self.assertEqual(hosted.first_date(None, NOW), NOW)
        self.assertEqual(hosted.first_date("1970-01-01T00:00:02Z", NOW), NOW-hosted.FRESH_FOR+1)
        with self.assertRaises(PilotError):
            hosted.first_date("2099-01-01T00:00:00Z", NOW)
        self.assertEqual(TelegramRateLimit("getChatHistory", "FLOOD_WAIT_7000").seconds, 7000)
        self.assertEqual(TelegramRateLimit("getMe", "redacted").seconds, 3600)

    def test_credentials_and_qr_hide_private_values(self):
        variables = dict(zip(hosted.SECRET_NAMES, ["123", "ab"*16, base64.b64encode(b"x"*32).decode(), "k"*40]))
        link = "tg://login?token=ThisIsAnExampleOnly"
        with tempfile.TemporaryDirectory() as tmp:
            profile = Path(tmp)
            path = profile / "login.png"
            with patch.dict(os.environ, variables, clear=True):
                params, bearer = hosted.credentials(profile)
                self.assertEqual(params["api_id"], 123)
                self.assertEqual(bearer, "k"*40)
                with patch.dict(os.environ, TDLIB_API_HASH="private-invalid-value"):
                    with self.assertRaises(PilotError) as context:
                        hosted.credentials(profile)
                    self.assertNotIn("private-invalid-value", str(context.exception))
            hosted.write_qr(path, link)
            png = path.read_bytes()
            self.assertTrue(png.startswith(b"\x89PNG"))
            self.assertNotIn(link.encode(), png)
            with self.assertRaises(PilotError):
                hosted.write_qr(path, "https://example.invalid/")
            self.assertEqual(path.read_bytes(), png)

    def test_native_login_removes_private_qr_on_ready(self):
        class Authentication:
            def __init__(self):
                self.auth_state = "authorizationStateWaitTdlibParameters"
                self.auth_details = {}

            def call(self, method, **params):
                if method == "setTdlibParameters":
                    self.auth_state = "authorizationStateWaitPhoneNumber"
                elif method == "requestQrCodeAuthentication":
                    self.auth_state = "authorizationStateWaitOtherDeviceConfirmation"
                    self.auth_details = {"link": "tg://login?token=ThisIsAnExampleOnly"}
                else:
                    raise AssertionError(method)

            def receive(self, timeout):
                if not (profile/"login.png").exists():
                    raise AssertionError("missing private QR")
                self.auth_state = "authorizationStateReady"

        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()) as log:
            profile = Path(tmp)
            hosted.authorize(Authentication(), profile, {})
            self.assertFalse((profile/"login.png").exists())
            self.assertNotIn("ThisIsAnExampleOnly", log.getvalue())
            self.assertIn("Telegram authorization is ready.", log.getvalue())

    @unittest.skipUnless(os.name == "posix", "POSIX lock and private file permissions")
    def test_files_and_process_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = Path(tmp)/"profile"
            old_mask = os.umask(0o077)
            try:
                with hosted.profile_lock(profile):
                    self.assertEqual(profile.stat().st_mode & 0o777, 0o700)
                    with self.assertRaisesRegex(PilotError, "already owns"):
                        with hosted.profile_lock(profile):
                            self.fail("concurrent owner")
                    path = profile/"credentials.json"
                    path.write_text(json.dumps({"test": True}))
                    path.chmod(0o644)
                    self.assertEqual(json.loads(hosted.private_file(path)), {"test": True})
                    self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            finally:
                os.umask(old_mask)
