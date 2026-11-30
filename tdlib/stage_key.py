"""Keep the pilot's dedicated Worker bearer private to the local Windows user."""

import argparse
import json
from pathlib import Path
import re
import secrets
import subprocess
import sys
from tempfile import NamedTemporaryFile
from uuid import UUID

from delivery import PilotError
from windows_profile import profile_directory, protect


SECRET_NAME = "TDLIB_INGEST_SECRET"
STAGING_WORKER = "wos-rewards-service-staging"


def staging_key(profile):
    path = profile / "staging-key.dpapi"
    if not path.exists():
        # Windows rename publishes the whole file atomically and refuses to overwrite.
        with NamedTemporaryFile(dir=profile, suffix=".dpapi.tmp", delete=False) as file:
            temporary = Path(file.name)
            file.write(protect(secrets.token_urlsafe(32).encode("ascii")))
        try:
            temporary.rename(path)
        except FileExistsError:
            pass
        finally:
            temporary.unlink(missing_ok=True)
    key = protect(path.read_bytes(), decrypt=True).decode("ascii")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        raise PilotError("Could not read the existing local staging credential.")
    return key


def wrangler(args, *, input_value=None):
    root = Path(__file__).resolve().parents[1]
    cli = root / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    process = subprocess.run(
        ["node", str(cli), *args, "--env", "staging", "--name", STAGING_WORKER],
        cwd=root, input=input_value, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
    )
    if process.returncode:
        raise PilotError("Wrangler failed. Check staging authentication and version metadata.")
    return process.stdout


def attach_key(profile, expected_version):
    versions = json.loads(wrangler(["versions", "list", "--json"]))
    if not versions or max(versions, key=lambda v: v["metadata"]["created_on"])["id"] != str(expected_version):
        raise PilotError("The reviewed upload must still be the latest staging version.")
    active = json.loads(wrangler(["secret", "list", "--format", "json"]))
    version = json.loads(wrangler(["versions", "view", str(expected_version), "--json"]))
    bindings = version["resources"]["bindings"]
    if any(entry["name"] == SECRET_NAME for entry in active + bindings):
        raise PilotError("The staging binding already exists. Reuse the configured credential.")
    result = wrangler(["versions", "secret", "put", SECRET_NAME],
                      input_value=staging_key(profile) + "\n")
    match = re.search(r"Created version ([0-9a-f-]{36})", result, re.IGNORECASE)
    if not match:
        raise PilotError("Inspect staging versions to identify the upload before retrying.")
    print("Staging version with credential:", UUID(match[1]))
    print("Inspect this version before routing staging traffic to it.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--attach-to", type=UUID, metavar="STAGING_VERSION",
                        help="attach to a reviewed, uploaded version; leaves traffic unchanged")
    args = parser.parse_args()
    try:
        profile = profile_directory()
        if args.attach_to:
            attach_key(profile, args.attach_to)
        else:
            staging_key(profile)
            print("Local staging credential is ready.")
    except (PilotError, OSError, ValueError, KeyError) as error:
        sys.exit(str(error) if isinstance(error, PilotError) else "Could not prepare the staging credential.")
