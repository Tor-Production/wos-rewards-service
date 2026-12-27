"""Build the source-only archive uploaded to the hosted staging listener."""

import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "tdlib"
# Only source and pinned dependencies belong in a retained host deployment.
MODULES = ("hosted.py", "listener.py", "delivery.py", "isolated_pilot.py", "auth_ui.py")


def package(destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    hosted_requirements = (SOURCE / "requirements-hosted.txt").read_text(encoding="utf-8")
    base_requirements = (SOURCE / "requirements.txt").read_bytes()
    with ZipFile(destination, "w", compression=ZIP_DEFLATED) as archive:
        for name in MODULES:
            archive.write(SOURCE / name, name)
        archive.writestr("requirements-base.txt", base_requirements)
        archive.writestr("requirements.txt", hosted_requirements.replace("-r requirements.txt", "-r requirements-base.txt"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, nargs="?", default=ROOT / ".wrangler" / "tdlib-hosted.zip")
    package(parser.parse_args().destination)
