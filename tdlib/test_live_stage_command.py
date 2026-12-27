import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
from subprocess import CompletedProcess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import tdlib_live_stage as stage


class LiveStageCommandTests(unittest.TestCase):
    def test_wrong_cloudflare_account_stops_before_worker_lookup_or_key_access(self):
        expected, other = "a"*32, "b"*32
        for available in ([other], [other, expected]):
            data = {"loggedIn": True, "accounts": [{"id": account} for account in available]}
            whoami = CompletedProcess([], 0, json.dumps(data), "")
            with (self.subTest(available=available), patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID=other),
                  patch.object(stage, "ACCOUNT_FINGERPRINT", hashlib.sha256(expected.encode()).hexdigest()),
                  patch.object(stage.subprocess, "run", return_value=whoami) as cli,
                  patch.object(stage, "local_key") as key, self.assertRaisesRegex(stage.PilotError, "account")):
                stage.deploy(Path("."))
            self.assertEqual(cli.call_count, 1)
            self.assertIn("whoami", cli.call_args.args[0])
            key.assert_not_called()

    @patch.object(stage, "staging_account", return_value="a"*32)
    def test_redeploy_and_lookup_failure_never_provision_credentials(self, _account):
        for result in (CompletedProcess([], 0, "[]", ""), CompletedProcess([], 1, "", "timeout")):
            with patch.object(stage, "wrangler", return_value=result) as cli:
                with patch.object(stage, "local_key") as key, self.assertRaises(stage.PilotError):
                    stage.deploy(Path("."))
                key.assert_not_called()
                self.assertEqual(cli.call_count, 1)

    def test_new_deployment_transfers_only_the_continuous_secret_in_a_temporary_file(self):
        fixture = "synthetic-stage-key"
        secret_files = []
        account = "a"*32

        def cli(command, **options):
            if command[2] == "whoami":
                data = {"loggedIn": True, "accounts": [{"id": "b"*32}, {"id": account}]}
                return CompletedProcess([], 0, json.dumps(data), "")
            self.assertEqual(options["env"]["CLOUDFLARE_ACCOUNT_ID"], account)
            self.assertIn(stage.WORKER, command)
            if command[2:5] == ["versions", "list", "--json"]:
                return CompletedProcess([], 1, "", "Worker does not exist [code: 10007]")
            self.assertEqual(command[2:4], ["deploy", "--secrets-file"])
            self.assertNotIn(fixture, command)
            path = Path(command[4])
            secret_files.append(path)
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_TEMPORARY", 0))
            with os.fdopen(fd, encoding="ascii") as src:
                self.assertEqual(json.load(src), {"TDLIB_INGEST_SECRET": fixture})
            return CompletedProcess([], 0, "", "")
        with tempfile.TemporaryDirectory() as temp, contextlib.redirect_stdout(io.StringIO()) as out:
            with (patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="", CF_ACCOUNT_ID=""),
                  patch.object(stage.subprocess, "run", side_effect=cli),
                  patch.object(stage, "ACCOUNT_FINGERPRINT", hashlib.sha256(account.encode()).hexdigest()),
                  patch.object(stage, "local_key", return_value=fixture) as key):
                stage.deploy(Path(temp))
            key.assert_called_once_with(Path(temp) / "continuous-key.dpapi", create=True)
            self.assertEqual(len(secret_files), 1)
            self.assertFalse(secret_files[0].exists())
        self.assertNotIn(fixture, out.getvalue())

    def test_status_reads_only_authenticated_project_receipts_without_creating_a_key(self):
        receipt = dict(message_id="3", original_message_id="3", code="Example",
                       published_at="2026-12-02T05:00:00Z", accepted_at=1, completed_at=2)
        empty = dict(accepted_events=0, unique_codes=0, mock_successes=0, recent=[], oldest_pending=[])
        pending = dict(accepted_events=1, unique_codes=1, mock_successes=0,
                       recent=[dict(receipt, completed_at=None)],
                       oldest_pending=[{"original_message_id": "3", "code": "Example"}])
        completed = dict(accepted_events=1, unique_codes=1, mock_successes=1,
                         recent=[dict(receipt, published_at="2026-12-02T05:00:00.123456789Z")], oldest_pending=[])
        forwarded = dict(completed, bridge_pending=0, bridge_accepted=1, bridge_duplicate=0, bridge_rejected=0,
                         recent=[dict(receipt, bridge_status="accepted")])
        isolated = dict(forwarded, bridge_accepted=0, recent=[dict(receipt, bridge_status=None)])
        handoff = dict(original_message_id="1", code="Earlier", activation="2026-12-02T04:00:00Z")
        backlog = dict(forwarded, accepted_events=2, unique_codes=2, mock_successes=2,
                       bridge_pending=1, oldest_bridge_pending=[handoff])
        for data in (empty, pending, completed, forwarded, isolated, backlog):
            with patch.object(stage, "local_key", return_value="fixture") as key:
                with patch.object(stage.http.client, "HTTPSConnection") as connection:
                    conn = connection.return_value
                    response = conn.getresponse.return_value
                    response.status = 200
                    response.getheader.return_value = "application/json; charset=utf-8"
                    payload = {**data, "untrusted": "omit"}
                    if "oldest_bridge_pending" in payload:
                        payload["oldest_bridge_pending"] = [dict(handoff, untrusted="omit")]
                    response.read.return_value = json.dumps(payload).encode("ascii")
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        stage.status(Path("."))
                key.assert_called_once_with(Path("continuous-key.dpapi"), create=False)
                conn.request.assert_called_once_with("GET", "/tdlib-status", headers={"Authorization": "Bearer fixture"})
                self.assertEqual(json.loads(output.getvalue()), data)

    def test_status_rejects_untrusted_or_incomplete_bridge_fields(self):
        valid = dict(accepted_events=0, unique_codes=0, mock_successes=0, recent=[], oldest_pending=[])
        receipt = dict(message_id="3", original_message_id="3", code="Example",
                       published_at="2026-12-02T05:00:00Z", accepted_at=1, completed_at=2)
        handoff = dict(original_message_id="1", code="Earlier", activation="2026-12-02T04:00:00Z")
        invalid_lists = [None, [handoff] * 21, [None], [{}], [dict(handoff, original_message_id="01")],
                         [dict(handoff, original_message_id="9007199254740992")], [dict(handoff, code="a b")],
                         [dict(handoff, activation=None)], [dict(handoff, activation="2026-12-02T04:00:00+00:00")],
                         [dict(handoff, activation="2026-02-29T04:00:00Z")]]
        for invalid in (dict(bridge_pending=1), dict(recent=[dict(receipt, bridge_status="invalid")]),
                        *(dict(oldest_bridge_pending=items) for items in invalid_lists)):
            with (patch.object(stage, "local_key", return_value="fixture"),
                  patch.object(stage.http.client, "HTTPSConnection") as connection,
                  contextlib.redirect_stdout(io.StringIO()) as output):
                response = connection.return_value.getresponse.return_value
                response.status = 200
                response.getheader.return_value = "application/json"
                response.read.return_value = json.dumps({**valid, **invalid}).encode("ascii")
                with self.assertRaises(stage.PilotError):
                    stage.status(Path("."))
                self.assertEqual(output.getvalue(), "")
