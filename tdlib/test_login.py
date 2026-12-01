import contextlib
import io
import json
import unittest
from unittest.mock import Mock, patch

from auth_ui import QrWindow
from delivery import PilotError
from listener import Client


def state(name, **details):
    return {"@type": "updateAuthorizationState", "authorization_state": {"@type": "authorizationState" + name, **details}}


def answer(seq, kind="ok", **details):
    return {"@type": kind, "@extra": str(seq), **details}


def replay(*events):
    native = Mock()
    native.td_create_client_id.return_value = 3
    native.td_receive.side_effect = [json.dumps({"@client_id": 3, **e}).encode() for e in events]
    return native, Client(native)


def requests(native):
    return [json.loads(call.args[1]) for call in native.td_send.call_args_list][1:]


class LoginTests(unittest.TestCase):
    def test_qr_rotations_render_privately_and_telegram_can_still_require_password(self):
        links = ["tg://login?token=synthetic_A", "tg://login?token=synthetic_B"]
        native, client = replay(state("WaitPhoneNumber"), answer(1),
                                *(state("WaitOtherDeviceConfirmation", link=link) for link in links),
                                state("WaitPassword", password_hint="test hint", has_recovery_email_address=True),
                                answer(2), state("Ready"))
        with (patch("builtins.input", return_value=""), patch("listener.QrWindow") as window,
              patch("getpass.getpass", return_value="fixture password"),
              contextlib.redirect_stdout(io.StringIO()) as output):
            client.authorize(None)
        log = output.getvalue()
        self.assertIn("test hint", log)
        self.assertIn("пошта відновлення", log)
        for value in links + ["fixture password"]:
            self.assertNotIn(value, log)
        self.assertEqual([call.args[0] for call in window.return_value.show.call_args_list], links)
        window.return_value.close.assert_called_once()
        self.assertEqual([r["@type"] for r in requests(native)], ["requestQrCodeAuthentication", "checkAuthenticationPassword"])
        self.assertEqual(requests(native)[0]["other_user_ids"], [])

    def test_phone_code_login_does_not_ask_for_a_password(self):
        for qr_unavailable in (False, True):
            native, client = replay(state("WaitPhoneNumber"), answer(1), state("WaitCode"), answer(2), state("Ready"))
            with (self.subTest(qr_unavailable=qr_unavailable),
                  patch("builtins.input", return_value="" if qr_unavailable else "2"),
                  patch("listener.QrWindow", side_effect=PilotError("QR unavailable.")),
                  patch("getpass.getpass", side_effect=["fixture-number", "fixture-code"]) as hidden,
                  contextlib.redirect_stdout(io.StringIO()) as output):
                client.authorize(None)
                self.assertEqual(hidden.call_count, 2)
                self.assertEqual([r["@type"] for r in requests(native)], ["setAuthenticationPhoneNumber", "checkAuthenticationCode"])
                for value in ("fixture-number", "fixture-code", "хмарний пароль"):
                    self.assertNotIn(value, output.getvalue())

    def test_incorrect_password_can_be_reentered_manually_but_rate_limit_stops(self):
        native, client = replay(state("WaitPassword", password_hint="a\x1b\nb", has_recovery_email_address=False),
                                answer(1, "error", code=400, message="PASSWORD_HASH_INVALID"),
                                answer(2, "error", code=429, message="private error text"))
        with (patch("builtins.input", return_value=""), patch("getpass.getpass", side_effect=["first", "second"]) as hidden,
              contextlib.redirect_stdout(io.StringIO()) as output):
            with self.assertRaisesRegex(PilotError, "429"):
                client.authorize(None)
        self.assertEqual(hidden.call_count, 2)
        self.assertEqual([r["@type"] for r in requests(native)], ["checkAuthenticationPassword"]*2)
        log = output.getvalue()
        for value in ("first", "second", "private error text", "\x1b"):
            self.assertNotIn(value, log)
        self.assertIn("Підказка Telegram: ab", log)

    def test_resumed_password_state_allows_one_explicit_qr_account_selection(self):
        native, client = replay(state("WaitPassword", password_hint="first-account"),
                                answer(1), state("WaitOtherDeviceConfirmation", link="tg://login?token=test"),
                                state("WaitPassword", password_hint="chosen-account"), answer(2), state("Ready"))
        with (patch("builtins.input", side_effect=["2"]) as choice, patch("listener.QrWindow") as window,
              patch("getpass.getpass", return_value="fixture-password") as hidden, patch("builtins.print")):
            client.authorize(None)
        choice.assert_called_once()
        hidden.assert_called_once()
        window.return_value.close.assert_called_once()
        self.assertEqual([r["@type"] for r in requests(native)], ["requestQrCodeAuthentication", "checkAuthenticationPassword"])

    def test_closing_qr_cancels_without_submitting_account_secrets(self):
        native, client = replay(state("WaitPhoneNumber"), answer(1), state("WaitOtherDeviceConfirmation", link="tg://login?token=test"))
        with (patch("builtins.input", return_value=""), patch("listener.QrWindow") as window,
              patch("getpass.getpass") as hidden, patch("builtins.print")):
            window.return_value.show.side_effect = KeyboardInterrupt
            with self.assertRaises(KeyboardInterrupt):
                client.authorize(None)
        hidden.assert_not_called()
        window.return_value.close.assert_called_once()
        self.assertEqual([r["@type"] for r in requests(native)], ["requestQrCodeAuthentication"])

    def test_unknown_qr_format_is_never_rendered_or_echoed(self):
        window = QrWindow.__new__(QrWindow)
        with self.assertRaises(PilotError) as error:
            window.show("https://example.invalid/fixture-secret")
        self.assertNotIn("fixture-secret", str(error.exception))
