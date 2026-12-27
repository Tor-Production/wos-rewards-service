"""Provision the continuous staging receiver once, or read its authenticated receipts."""

import argparse
from datetime import datetime
import hashlib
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
from stage_key import SECRET_NAME, local_key
from windows_profile import profile_directory

WORKER = "wos-rewards-tdlib-live-staging"
HOST = WORKER + ".chute-risk9361.workers.dev"
KEY_FILE = "continuous-key.dpapi"
# SHA-256 of the account ID verified against the existing staging Worker.
ACCOUNT_FINGERPRINT = "3806055bd166b697e612ebfee24a87b734503d1e828daab9b148331d46c00186"


def wrangler(*args, account_id=None):
    env = {**os.environ, "WRANGLER_LOG_SANITIZE": "true", "WRANGLER_LOG": "log",
           "CLOUDFLARE_API_BASE_URL": "https://api.cloudflare.com/client/v4"}
    env.pop("CLOUDFLARE_ENV", None)
    command = ["node", str(ROOT / "node_modules/wrangler/bin/wrangler.js"), *args,
               "--config", str(ROOT / "wrangler.tdlib-live.jsonc")]
    if account_id:
        env["CLOUDFLARE_ACCOUNT_ID"] = account_id
        command.extend(["--name", WORKER])
    return subprocess.run(
        command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, encoding="utf-8", errors="replace",
    )


def staging_account():
    identity = wrangler("whoami", "--json")
    if identity.returncode == 0:
        data = json.loads(identity.stdout)
        selected = os.environ.get("CLOUDFLARE_ACCOUNT_ID") or os.environ.get("CF_ACCOUNT_ID")
        for account in data["accounts"]:
            account_id = account["id"]
            if (data["loggedIn"] is True and (not selected or selected == account_id)
                    and re.fullmatch(r"[a-f0-9]{32}", account_id)
                    and hashlib.sha256(account_id.encode("ascii")).hexdigest() == ACCOUNT_FINGERPRINT):
                return account_id
    raise PilotError("Could not verify the continuous staging Cloudflare account.")


def deploy(profile):
    account_id = staging_account()
    previous = wrangler("versions", "list", "--json", account_id=account_id)
    if previous.returncode == 0:
        raise PilotError("The continuous staging Worker already exists. Use status to inspect it.")
    if "[code: 10007]" not in previous.stdout + previous.stderr:
        raise PilotError("Could not confirm that the continuous staging Worker is new.")
    token = local_key(profile / KEY_FILE, create=True)
    with NamedTemporaryFile(mode="w", encoding="ascii", suffix=".json", dir=profile) as secret:
        json.dump({SECRET_NAME: token}, secret)
        secret.flush()
        result = wrangler("deploy", "--secrets-file", secret.name, account_id=account_id)
    if result.returncode:
        codes = re.findall(r"\[code:\s*(\d+)\]", result.stdout + result.stderr)
        raise PilotError("Continuous staging deployment failed. Wrangler error codes: "
                         + (", ".join(dict.fromkeys(codes)) or "unavailable"))
    version = re.search(r"Current Version ID:\s*([a-f0-9-]{36})", result.stdout, re.I)
    print("Continuous staging version:", version[1] if version else "see Wrangler deployments list")


def pending_receipts(items, *, bridge=False):
    if not isinstance(items, list) or len(items) > 20:
        raise PilotError("Invalid pending receipt list.")
    receipts = []
    for item in items:
        if not isinstance(item, dict):
            raise PilotError("Invalid pending staging receipt.")
        message_id, code = item.get("original_message_id"), item.get("code")
        if (not isinstance(message_id, str) or not re.fullmatch(r"[1-9][0-9]{0,15}", message_id)
                or int(message_id) > 2**53 - 1
                or not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", code)):
            raise PilotError("Invalid pending staging receipt.")
        receipt = {"original_message_id": message_id, "code": code}
        if bridge:
            activation = item.get("activation")
            if not isinstance(activation, str) or not re.fullmatch(
                    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", activation):
                raise PilotError("Invalid staging bridge activation.")
            try:
                datetime.fromisoformat(activation)
            except ValueError:
                raise PilotError("Invalid staging bridge activation.") from None
            receipt["activation"] = activation
        receipts.append(receipt)
    return receipts


def status(profile):
    token = local_key(profile / KEY_FILE, create=False)
    conn = http.client.HTTPSConnection(HOST, timeout=12)
    try:
        conn.request("GET", "/tdlib-status", headers={"Authorization": "Bearer " + token})
        response = conn.getresponse()
        if response.status != 200:
            raise PilotError(f"Continuous staging status returned HTTP {response.status}.")
        if response.getheader("Content-Type", "").split(";")[0] != "application/json":
            raise PilotError("Unexpected staging response content type.")
        body = response.read(16385)
        if len(body) > 16384:
            raise PilotError("Unexpected staging response size.")
        data = json.loads(body)
    finally:
        conn.close()

    counts = {name: data[name] for name in ("accepted_events", "unique_codes", "mock_successes")}
    # Older Workers have no bridge ledger. Never report unknown counters as zero.
    states = ("pending", "accepted", "duplicate", "rejected")
    if any("bridge_" + state in data for state in states):
        counts.update({"bridge_" + state: data.get("bridge_" + state) for state in states})
    if any(type(value) is not int or value < 0 for value in counts.values()):
        raise PilotError("Invalid staging totals.")
    if not isinstance(data["recent"], list) or len(data["recent"]) > 20:
        raise PilotError("Invalid staging receipt list.")
    recent = []
    for row in data["recent"]:
        fields = ("message_id", "original_message_id", "code", "published_at", "accepted_at", "completed_at")
        receipt = {key: row[key] for key in fields}
        if "bridge_status" in row:
            if row["bridge_status"] is not None and row["bridge_status"] not in states:
                raise PilotError("Invalid staging bridge status.")
            receipt["bridge_status"] = row["bridge_status"]
        if (any(not re.fullmatch(r"[1-9][0-9]{0,15}", str(receipt[k]))
                for k in ("message_id", "original_message_id"))
                or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", receipt["code"])
                or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z", receipt["published_at"])
                or type(receipt["accepted_at"]) is not int
                or (receipt["completed_at"] is not None and type(receipt["completed_at"]) is not int)):
            raise PilotError("Invalid staging receipt.")
        recent.append(receipt)
    report = {**counts, "recent": recent, "oldest_pending": pending_receipts(data["oldest_pending"])}
    if "oldest_bridge_pending" in data:
        report["oldest_bridge_pending"] = pending_receipts(data["oldest_bridge_pending"], bridge=True)
    print(json.dumps(report))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("deploy", "status"))
    args = parser.parse_args()
    try:
        (deploy if args.action == "deploy" else status)(profile_directory())
    except (PilotError, KeyError, TypeError, ValueError, OSError, http.client.HTTPException) as error:
        sys.exit(str(error) if isinstance(error, PilotError) else "Continuous staging operation failed.")
