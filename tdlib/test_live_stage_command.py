import contextlib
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
    def test_redeploy_and_lookup_failure_never_provision_credentials(self):
        for result in (CompletedProcess([], 0, "[]", ""), CompletedProcess([], 1, "", "timeout")):
            with patch.object(stage, "wrangler", return_value=result) as cli:
                with patch.object(stage, "local_key") as key, self.assertRaises(stage.PilotError):
                    stage.deploy(Path("."))
                key.assert_not_called()
                self.assertEqual(cli.call_count, 1)

    def test_new_deployment_transfers_only_the_continuous_secret_in_a_temporary_file(self):
        fixture = "synthetic-stage-key"
        secret_files = []
        def cli(*args):
            if args == ("versions", "list", "--json"):
                return CompletedProcess([], 1, "", "Worker does not exist [code: 10007]")
            self.assertEqual(args[:2], ("deploy", "--secrets-file"))
            self.assertNotIn(fixture, args)
            path = Path(args[2])
            secret_files.append(path)
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_TEMPORARY", 0))
            with os.fdopen(fd, encoding="ascii") as src:
                self.assertEqual(json.load(src), {"TDLIB_INGEST_SECRET": fixture})
            return CompletedProcess([], 0, "", "")
        with tempfile.TemporaryDirectory() as temp, contextlib.redirect_stdout(io.StringIO()) as out:
            with patch.object(stage, "wrangler", side_effect=cli), patch.object(stage, "local_key", return_value=fixture) as key:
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
        completed = dict(accepted_events=1, unique_codes=1, mock_successes=1, recent=[receipt], oldest_pending=[])
        for data in (empty, pending, completed):
            with patch.object(stage, "local_key", return_value="fixture") as key:
                with patch.object(stage.http.client, "HTTPSConnection") as connection:
                    conn = connection.return_value
                    response = conn.getresponse.return_value
                    response.status = 200
                    response.getheader.return_value = "application/json; charset=utf-8"
                    response.read.return_value = json.dumps({**data, "untrusted": "omit"}).encode("ascii")
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        stage.status(Path("."))
                key.assert_called_once_with(Path("continuous-key.dpapi"), create=False)
                conn.request.assert_called_once_with("GET", "/tdlib-status", headers={"Authorization": "Bearer fixture"})
                self.assertEqual(json.loads(output.getvalue()), data)
