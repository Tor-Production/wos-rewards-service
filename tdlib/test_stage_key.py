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
from stage_key import SECRET_NAME, staging_key, upload_pilot, wrangler


class StageKeyTests(unittest.TestCase):
    def test_wrangler_uses_the_configured_staging_name_once(self):
        with patch("stage_key.subprocess.run") as run:
            run.return_value.returncode = 0
            wrangler(["secret", "list"])
        args = run.call_args.args[0]
        self.assertEqual(args[-2:], ["--env", "staging"])
        self.assertEqual(Path(args[args.index("--config") + 1]), Path(__file__).resolve().parents[1] / "wrangler.jsonc")
        self.assertNotIn("--name", args)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_key_is_persistent_encrypted_and_never_echoed(self):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()) as output:
            profile = Path(folder)
            key = staging_key(profile)
            self.assertEqual(key, staging_key(profile))
            self.assertNotIn(key.encode("ascii"), (profile / "staging-key.dpapi").read_bytes())
            self.assertEqual(output.getvalue(), "")

    def test_preexisting_binding_is_never_rotated(self):
        latest = [{"id": str(uuid4()), "metadata": {"created_on": "2026-11-01"}}]
        for active, bindings in (
            ([{"name": SECRET_NAME}], []),
            ([], [{"name": SECRET_NAME}]),
        ):
            replies = [json.dumps(active), json.dumps(latest), json.dumps({"resources": {"bindings": bindings}})]
            with self.subTest(active=active), patch("stage_key.wrangler", side_effect=replies) as cli:
                with self.assertRaises(PilotError):
                    upload_pilot(None, "-100123")
                self.assertTrue(all("upload" not in call.args[0] for call in cli.call_args_list))

    def test_malformed_channel_cannot_provision(self):
        with patch("stage_key.wrangler") as cli:
            for chat in ("1", "-0", "-9999999999999999999", "-12;3"):
                with self.assertRaises(PilotError):
                    upload_pilot(None, chat)
            cli.assert_not_called()

    def test_code_channel_and_secret_share_one_upload_even_when_latest_changes(self):
        previously_latest, uploaded = str(uuid4()), str(uuid4())
        fixture = "synthetic-environment-credential-for-test"
        for upload_fails in (False, True):
            with self.subTest(upload_fails=upload_fails), tempfile.TemporaryDirectory() as folder:
                profile = Path(folder)
                secrets_files = []
                def fake_cli(args):
                    if args[:2] == ["secret", "list"]:
                        return "[]"
                    if args[:2] == ["versions", "list"]:
                        return json.dumps([{"id": previously_latest, "metadata": {"created_on": "2026-11-01"}}])
                    if args[:3] == ["versions", "view", previously_latest]:
                        # Another actor may upload a different version after this read.
                        return json.dumps({"resources": {"bindings": []}})
                    self.assertEqual(args[:2], ["versions", "upload"])
                    self.assertIn("TDLIB_CHANNEL_ID:-100123", args)
                    self.assertIn("TDLIB_SOURCE_ENABLED:true", args)
                    self.assertIn("DISCORD_DELIVERY_ENABLED:false", args)
                    self.assertNotIn(fixture, " ".join(args))
                    path = Path(args[args.index("--secrets-file") + 1])
                    self.assertEqual(path.parent, profile)
                    secrets_files.append(path)
                    # Match the file sharing mode of Node's fs.readFileSync on Windows.
                    fd = os.open(path, os.O_RDONLY | getattr(os, "O_TEMPORARY", 0))
                    with os.fdopen(fd, encoding="ascii") as stream:
                        self.assertEqual(json.load(stream), {SECRET_NAME: fixture})
                    if upload_fails:
                        raise PilotError("simulated upload failure")
                    return f"Worker Version ID: {uploaded}"

                with patch("stage_key.wrangler", side_effect=fake_cli), patch.dict(os.environ, {SECRET_NAME: fixture}):
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        if upload_fails:
                            with self.assertRaises(PilotError):
                                upload_pilot(profile, "-100123")
                        else:
                            upload_pilot(profile, "-100123")
                            self.assertIn(uploaded, output.getvalue())
                        self.assertNotIn(fixture, output.getvalue())
                self.assertEqual(len(secrets_files), 1)
                self.assertFalse(secrets_files[0].exists())
