import contextlib
from datetime import UTC, datetime, timedelta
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
import tdlib_pilot_stage as stage


class PilotStageCommandTests(unittest.TestCase):
    def setUp(self):
        self.start = (datetime.now(UTC) + timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def test_status_reads_earlier_and_failed_dispatch_receipts(self):
        old = dict(state="waiting", starts_at=1, ends_at=172801, accepted_at=None,
                   queued_at=None, completed_at=None, accepted_events=0, mock_successes=0)
        failed = dict(old, state="dispatch_failed", accepted_at=10, accepted_events=1,
                      message_id="2097152", dispatch_failed_at=3610)
        for receipt in (old, failed):
            with self.subTest(state=receipt["state"]), patch.object(stage, "isolated_pilot_key", return_value="fixture"):
                with patch.object(stage.http.client, "HTTPSConnection") as conn:
                    response = conn.return_value.getresponse.return_value
                    response.status = 200
                    response.getheader.return_value = "application/json"
                    response.read.return_value = json.dumps(receipt).encode("ascii")
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        stage.status(Path("."))
                reported = json.loads(output.getvalue())
                self.assertEqual(reported["state"], receipt["state"])
                self.assertEqual(reported["dispatch_failed_at"], receipt.get("dispatch_failed_at"))
                self.assertEqual(reported["mock_successes"], 0)

    def test_existing_worker_or_unconfirmed_lookup_cannot_receive_a_new_secret(self):
        for response in (CompletedProcess([], 0, "[]", ""), CompletedProcess([], 1, "", "timeout")):
            with self.subTest(response=response), patch.object(stage, "wrangler", return_value=response) as cli:
                with patch.object(stage, "isolated_pilot_key") as key, self.assertRaises(stage.PilotError):
                    stage.deploy(Path("."), self.start)
                key.assert_not_called()
                self.assertEqual(cli.call_count, 1)

    def test_first_upload_uses_dedicated_config_and_deletes_key_file(self):
        fixture = "isolated-synthetic-test-credential"
        seen = []
        def cli(config, *args):
            self.assertEqual(config.name, "wrangler.tdlib-pilot.jsonc")
            self.assertNotIn(fixture, args)
            if args == ("versions", "list", "--json"):
                return CompletedProcess([], 1, "", "missing [code: 10007]")
            self.assertEqual(args[0], "deploy")
            path = Path(args[args.index("--secrets-file") + 1])
            seen.append(path)
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_TEMPORARY", 0))
            with os.fdopen(fd, encoding="ascii") as source:
                self.assertEqual(json.load(source), {"TDLIB_INGEST_SECRET": fixture})
            return CompletedProcess([], 0, "Current Version ID: 12345678-1234-1234-1234-123456789abc", "")
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()) as output:
            with patch.object(stage, "wrangler", side_effect=cli), patch.object(stage, "isolated_pilot_key", return_value=fixture):
                stage.deploy(Path(folder), self.start)
        self.assertEqual(len(seen), 1)
        self.assertFalse(seen[0].exists())
        self.assertNotIn(fixture, output.getvalue())
