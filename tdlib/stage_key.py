"""Keep the pilot's dedicated Worker bearer private to the local Windows user."""

import argparse
import json
import os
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


def staging_key(profile):
    return local_key(profile / "staging-key.dpapi", create=True)


def isolated_pilot_key(profile, *, create=True):
    return local_key(profile / "isolated-pilot-key.dpapi", create=create)


def local_key(path, *, create):
    if not path.exists():
        if not create:
            raise PilotError("The isolated pilot credential has not been provisioned.")
        # Windows rename publishes the whole file atomically and refuses to overwrite.
        with NamedTemporaryFile(dir=path.parent, suffix=".dpapi.tmp", delete=False) as file:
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


def wrangler(args):
    root = Path(__file__).resolve().parents[1]
    cli = root / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    process = subprocess.run(
        ["node", str(cli), *args, "--config", str(root / "wrangler.jsonc"), "--env", "staging"],
        cwd=root, stdin=subprocess.DEVNULL, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
        env={**os.environ, "WRANGLER_LOG_SANITIZE": "true", "WRANGLER_LOG": "log"},
    )
    if process.returncode:
        raise PilotError("Wrangler failed. Check staging authentication and version metadata.")
    return process.stdout


def upload_pilot(profile, channel_id):
    if not re.fullmatch(r"-[1-9][0-9]{0,15}", channel_id) or abs(int(channel_id)) >= 2**53:
        raise PilotError("A negative numeric TDLib channel ID is required.")
    active = json.loads(wrangler(["secret", "list", "--format", "json"]))
    versions = json.loads(wrangler(["versions", "list", "--json"]))
    latest = max(versions, key=lambda v: v["metadata"]["created_on"])
    version = json.loads(wrangler(["versions", "view", latest["id"], "--json"]))
    bindings = version["resources"]["bindings"]
    if any(entry["name"] == SECRET_NAME for entry in active + bindings):
        raise PilotError("The staging binding already exists. Reuse the configured credential.")
    key = os.environ.get(SECRET_NAME) or staging_key(profile)
    if not re.fullmatch(r"[!-~]{32,256}", key):
        raise PilotError("Invalid staging ingest credential.")
    # On Windows the user-profile file is delete-on-close, including on process exit.
    # The pinned Wrangler opens it with sharing compatible with our held file handle.
    with NamedTemporaryFile(mode="w", encoding="ascii", suffix=".json", dir=profile) as file:
        json.dump({SECRET_NAME: key}, file)
        file.flush()
        result = wrangler([
            "versions", "upload", "--var", "DISCORD_DELIVERY_ENABLED:false",
            "--var", "TDLIB_SOURCE_ENABLED:true", "--var", f"TDLIB_CHANNEL_ID:{channel_id}",
            "--secrets-file", file.name,
        ])
    match = re.search(r"Worker Version ID:\s*([0-9a-f-]{36})", result, re.IGNORECASE)
    if not match:
        raise PilotError("Inspect staging versions to identify the upload before retrying.")
    print("Staging version with credential:", UUID(match[1]))
    print("Inspect this version before routing staging traffic to it.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upload-for", metavar="CHAT_ID",
                        help="upload this checkout, a channel ID and its first staging credential together")
    args = parser.parse_args()
    try:
        profile = profile_directory()
        if args.upload_for is not None:
            upload_pilot(profile, args.upload_for)
        else:
            staging_key(profile)
            print("Local staging credential is ready.")
    except (PilotError, OSError, ValueError, KeyError) as error:
        sys.exit(str(error) if isinstance(error, PilotError) else "Could not prepare the staging credential.")
