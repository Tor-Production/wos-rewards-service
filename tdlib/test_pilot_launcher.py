"""Exercise the actual scheduled PowerShell wrapper using a disposable, offline TDLib client."""

from contextlib import ExitStack
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import venv

from isolated_pilot import LauncherStopped, watch_launcher
import listener
from test_client_review import CLOSED, NativeUpdates


def run_offline_listener():
    profile = Path.cwd() / "profile"
    deadline = time.monotonic() + 30

    class OfflineNative(NativeUpdates):
        def td_send(self, client_id, raw):
            method = json.loads(raw)["@type"]
            if method == "close":
                # Keep the old lock briefly after the launcher exits, as a real TDLib close can.
                time.sleep(0.7)
                (profile / f"closed-{os.getpid()}").touch()
                self.events.append(CLOSED)
                return
            super().td_send(client_id, raw)
            if method == "openChat":
                (profile / f"ready-{os.getpid()}").write_text(str(os.getppid()), encoding="ascii")

        def td_receive(self, timeout):
            if time.monotonic() > deadline:
                raise RuntimeError("offline test exceeded its lifetime")
            if not self.events:
                time.sleep(timeout)
            return super().td_receive(timeout)

    def authorized(client, directory, *, interactive):
        if directory != profile or interactive:
            raise AssertionError("expected the disposable unattended profile")
        client.auth_state = "authorizationStateReady"

    with (patch.dict(sys.modules, tdjson=OfflineNative([])),
          patch.object(listener, "profile_directory", return_value=profile),
          patch.object(listener.Client, "authorize", authorized),
          patch("stage_key.isolated_pilot_key", return_value="x"*43)):
        try:
            listener.main()
        except LauncherStopped:
            pass


class LauncherTests(unittest.TestCase):
    def test_direct_cli_has_no_launcher_dependency(self):
        with watch_launcher(None) as check:
            self.assertIsNone(check)

    @unittest.skipUnless(os.name == "nt", "Windows Task Scheduler launcher")
    def test_stopping_then_immediately_restarting_powershell_releases_both_clients(self):
        import _winapi

        def wait_for(predicate):
            deadline = time.monotonic() + 10
            while not predicate() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(predicate())

        with tempfile.TemporaryDirectory() as folder, ExitStack() as cleanup:
            root = Path(folder)
            profile = root / "profile"
            (profile / "database").mkdir(parents=True)
            (profile / "app.dpapi").touch()
            (root / "scripts").mkdir()
            (root / "tdlib").mkdir()
            tdlib = Path(__file__).resolve().parent
            runner = root / "scripts" / "run-tdlib-pilot.ps1"
            shutil.copyfile(tdlib.parent / "scripts" / runner.name, runner)
            (root / "tdlib" / "listener.py").write_text(
                f"import sys\nsys.path.insert(0, {str(tdlib)!r})\n"
                "from test_pilot_launcher import run_offline_listener\nrun_offline_listener()\n",
                encoding="utf-8",
            )
            venv.EnvBuilder(with_pip=False).create(root / ".wrangler" / "tdlib-venv")
            powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            start = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            handles = []
            seen = set()
            for count in (1, 2):
                with (root / f"wrapper-{count}.log").open("wb") as diagnostics, subprocess.Popen(
                    [str(powershell), "-NoProfile", "-NonInteractive", "-File", str(runner), "-StartedAt", start],
                    cwd=root, stdin=subprocess.DEVNULL, stdout=diagnostics, stderr=diagnostics,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                ) as launcher:
                    try:
                        wait_for(lambda: len(list(profile.glob("ready-*"))) == count or launcher.poll() is not None)
                        if launcher.poll() is not None:
                            logs = (root / f"wrapper-{count}.log").read_bytes()
                            output = root / ".wrangler" / "tdlib-pilot-listener.log"
                            if output.exists():
                                logs += output.read_bytes()
                            self.fail(f"Disposable wrapper exited before ready ({launcher.returncode}): {logs[-1600:]!r}")
                        ready, = set(profile.glob("ready-*")) - seen
                        seen.add(ready)
                        # CPython's Windows venv may launch a second, base-interpreter process.
                        for pid in {int(ready.name[6:]), int(ready.read_text(encoding="ascii"))}:
                            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
                            cleanup.callback(_winapi.CloseHandle, handle)
                            handles.append(handle)
                    finally:
                        if launcher.poll() is None:
                            launcher.terminate()
                        launcher.wait(timeout=5)
                # Start the second scheduled action immediately, before the old client finishes closing.
            wait_for(lambda: len(list(profile.glob("closed-*"))) == 2)
            for handle in handles:
                self.assertEqual(_winapi.WaitForSingleObject(handle, 5_000), _winapi.WAIT_OBJECT_0)
            with listener.profile_lock(profile):
                pass
