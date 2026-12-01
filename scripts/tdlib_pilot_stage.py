"""Deploy or inspect the isolated, single-window staging Worker from the signed-in Windows PC."""

import argparse
from datetime import UTC, datetime
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tdlib"))
from delivery import PilotError
from isolated_pilot import HOST, IsolatedPilot
from stage_key import SECRET_NAME, isolated_pilot_key
from windows_profile import profile_directory


def wrangler(config, *args):
    env = {**os.environ, "WRANGLER_LOG_SANITIZE": "true", "WRANGLER_LOG": "log"}
    env.pop("CLOUDFLARE_ENV", None)
    return subprocess.run(
        ["node", str(ROOT / "node_modules/wrangler/bin/wrangler.js"), *args,
         "--config", str(config), "--name", HOST.split(".", 1)[0]],
        cwd=ROOT, env=env, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, encoding="utf-8", errors="replace",
    )


def deploy(profile, started_at):
    window = IsolatedPilot(profile, started_at)
    if datetime.now(UTC).timestamp() >= window.deadline:
        raise PilotError("That pilot window has already ended.")
    config = ROOT / "wrangler.tdlib-pilot.jsonc"
    previous = wrangler(config, "versions", "list", "--json")
    if previous.returncode == 0:
        raise PilotError("The pilot Worker already exists. Use status to inspect its original window.")
    if "[code: 10007]" not in previous.stdout + previous.stderr:
        raise PilotError("Could not verify that this is the first pilot deployment.")
    key = isolated_pilot_key(profile)
    with NamedTemporaryFile(mode="w", encoding="ascii", suffix=".json", dir=profile) as stream:
        json.dump({SECRET_NAME: key}, stream)
        stream.flush()
        process = wrangler(config, "deploy", "--var", f"PILOT_START_UNIX:{window.started}",
                           "--secrets-file", stream.name)
    if process.returncode:
        codes = sorted(set(re.findall(r"\[code:\s*(\d+)\]", process.stdout + process.stderr)))
        raise PilotError("Pilot deployment failed. Wrangler error codes: " + (", ".join(codes) or "unavailable"))
    version = re.search(r"Current Version ID:\s*([\da-f-]{36})", process.stdout, re.I)
    print("Dedicated pilot version:", version[1] if version else "see Wrangler deployments list")
    print("Window starts:", started_at)


def status(profile):
    token = isolated_pilot_key(profile, create=False)
    conn = http.client.HTTPSConnection(HOST, timeout=10)
    try:
        conn.request("GET", "/pilot-status", headers={"Authorization": "Bearer " + token})
        response = conn.getresponse()
        if response.status != 200:
            raise PilotError(f"Pilot status endpoint returned HTTP {response.status}.")
        if response.getheader("Content-Type", "").split(";")[0] != "application/json":
            raise PilotError("Unexpected pilot status content type.")
        raw = response.read(4097)
        if len(raw) > 4096:
            raise PilotError("Unexpected pilot status size.")
        data = json.loads(raw)
        if not isinstance(data, dict) or data.get("state") not in {
            "disabled", "scheduled", "waiting", "accepted", "completed", "expired", "dispatch_failed",
        }:
            raise PilotError("Invalid pilot status response.")
        report = {"state": data["state"]}
        for field in ("starts_at", "ends_at", "accepted_at", "queued_at", "completed_at",
                      "accepted_events", "mock_successes"):
            value = data[field]
            if value is not None and type(value) is not int:
                raise PilotError("Invalid pilot counter or timestamp.")
            report[field] = value
        # Earlier pilot deployments do not include the dispatch-failure timestamp.
        failed_at = data.get("dispatch_failed_at")
        if (failed_at is not None and type(failed_at) is not int) or (
            data["state"] == "dispatch_failed" and failed_at is None
        ):
            raise PilotError("Invalid pilot dispatch-failure timestamp.")
        report["dispatch_failed_at"] = failed_at
        message_id = data.get("message_id")
        if message_id is not None and not re.fullmatch(r"[1-9][0-9]{0,15}", str(message_id)):
            raise PilotError("Invalid pilot message ID.")
        print(json.dumps({**report, "message_id": message_id}))
    finally:
        conn.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("deploy").add_argument("--started-at", required=True)
    commands.add_parser("status")
    args = parser.parse_args()
    try:
        profile = profile_directory()
        if args.action == "deploy":
            deploy(profile, args.started_at)
        else:
            status(profile)
    except (PilotError, KeyError, ValueError, OSError, http.client.HTTPException) as exc:
        sys.exit(str(exc) if isinstance(exc, PilotError) else "Isolated pilot operation failed.")
