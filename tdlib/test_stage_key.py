import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from delivery import PilotError
from stage_key import SECRET_NAME, attach_key, staging_key


class StageKeyTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_key_is_persistent_encrypted_and_never_echoed(self):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()) as output:
            profile = Path(folder)
            key = staging_key(profile)
            self.assertEqual(key, staging_key(profile))
            self.assertNotIn(key.encode("ascii"), (profile / "staging-key.dpapi").read_bytes())
            self.assertEqual(output.getvalue(), "")

    def test_existing_secret_or_changed_upload_cannot_be_replaced(self):
        version = uuid4()
        latest = [{"id": str(version), "metadata": {"created_on": "2026-11-01"}}]
        for expected, active, bindings in (
            (uuid4(), [], []),
            (version, [{"name": SECRET_NAME}], []),
            (version, [], [{"name": SECRET_NAME}]),
        ):
            replies = [json.dumps(latest), json.dumps(active), json.dumps({"resources": {"bindings": bindings}})]
            with self.subTest(expected=expected), patch("stage_key.wrangler", side_effect=replies) as cli:
                with self.assertRaises(PilotError):
                    attach_key(None, expected)
                self.assertTrue(all(call.kwargs.get("input_value") is None for call in cli.call_args_list))

    def test_secret_goes_only_to_stdin_of_versioned_staging_upload(self):
        version, uploaded = uuid4(), uuid4()
        replies = [
            json.dumps([{"id": str(version), "metadata": {"created_on": "2026-11-01"}}]), "[]",
            json.dumps({"resources": {"bindings": []}}), f"Success! Created version {uploaded}",
        ]
        with patch("stage_key.wrangler", side_effect=replies) as cli, patch("stage_key.staging_key", return_value="fixture"):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                attach_key(None, version)
            self.assertEqual(cli.call_args.args, (["versions", "secret", "put", SECRET_NAME],))
            self.assertEqual(cli.call_args.kwargs, {"input_value": "fixture\n"})
            self.assertIn(str(uploaded), output.getvalue())
            self.assertNotIn("fixture", output.getvalue())
