"""Build reproducible unpacked-extension ZIPs using Python's standard library."""

import argparse
import hashlib
import io
import json
import re
import sys
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SLUG = r"[a-z0-9]+(?:-[a-z0-9]+)*"
COMPONENT = r"(?:0|[1-9][0-9]{0,4})"
VERSION = rf"{COMPONENT}(?:\.{COMPONENT}){{0,3}}"
ASSET = r"(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.(?:css|html|js|json|mjs|png|svg|webp)"


def parse_tag(tag):
    match = re.fullmatch(rf"({SLUG})-v({VERSION})", tag)
    if not match:
        raise ValueError("expected a tag like tab-shelf-v1.0.0")
    return match.groups()


def read_file(path):
    if path.resolve() != path or not path.is_file():
        raise ValueError(f"expected a regular file without symlinks: {path.name}")
    return path.read_bytes()


def build(root, slug, expected_version=None):
    if not re.fullmatch(SLUG, slug):
        raise ValueError("invalid extension directory name")
    allowlist = root / "scripts" / "packages" / f"{slug}.txt"
    names = read_file(allowlist).decode("utf-8").splitlines()
    if "manifest.json" not in names or len(names) != len(set(names)):
        raise ValueError(f"{slug}: include manifest.json and list each file once")
    for name in names:
        if not re.fullmatch(ASSET, name):
            raise ValueError(f"{slug}: invalid package path {name!r}")

    folder = root / "extensions" / slug
    files = {name: read_file(folder / name) for name in sorted(names)}
    manifest = json.loads(files["manifest.json"])
    version = manifest["version"]
    if manifest.get("manifest_version") != 3:
        raise ValueError(f"{slug}: expected Manifest V3")
    action = manifest.get("action", {})
    action_icons = action.get("default_icon", {})
    required_assets = [
        manifest.get("background", {}).get("service_worker"),
        manifest.get("options_page"),
        manifest.get("options_ui", {}).get("page"),
        action.get("default_popup"),
        *manifest.get("icons", {}).values(),
        *([action_icons] if isinstance(action_icons, str) else action_icons.values()),
    ]
    for name in required_assets:
        if name is not None and name not in files:
            raise ValueError(f"{slug}: manifest references a file outside the package: {name!r}")
    if not isinstance(version, str) or not re.fullmatch(VERSION, version):
        raise ValueError(f"{slug}: invalid Chrome version number")
    parts = [int(n) for n in version.split(".")]
    if max(parts) > 65535 or not any(parts):
        raise ValueError(f"{slug}: invalid Chrome version number")
    if expected_version is not None and expected_version != version:
        raise ValueError(f"{slug}: manifest {version} does not match tag version {expected_version}")

    # A fixed timestamp, sorted names and stored bytes keep ZIPs identical across platforms.
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_STORED) as package:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            package.writestr(info, data)

    output = root / "dist"
    output.mkdir(exist_ok=True)
    archive = output / f"{slug}-{version}.zip"
    data = buffer.getvalue()
    archive.write_bytes(data)
    digest = hashlib.sha256(data).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("slug", nargs="?", help="extension directory name")
    target.add_argument("--tag", help="require the manifest version to match this release tag")
    target.add_argument("--all", action="store_true", help="build every listed extension")
    args = parser.parse_args()
    if args.all:
        targets = [(p.stem, None) for p in sorted((ROOT / "scripts" / "packages").glob("*.txt"))]
        if not targets:
            parser.error("no extension packages registered")
    elif args.tag:
        targets = [parse_tag(args.tag)]
    else:
        targets = [(args.slug, None)]
    for slug, version in targets:
        print(build(ROOT, slug, version).relative_to(ROOT))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError) as error:
        sys.exit(f"package: {error}")
