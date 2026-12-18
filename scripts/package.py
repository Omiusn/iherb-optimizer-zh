#!/usr/bin/env python3
"""Package the unpacked extension into a versioned zip in dist/."""
import json
import os
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT = os.path.join(ROOT, "extension")
DIST = os.path.join(ROOT, "dist")


def main():
    with open(os.path.join(EXT, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    version = manifest["version"]
    os.makedirs(DIST, exist_ok=True)
    out = os.path.join(DIST, f"iherb_optimizer_zh_{version}.zip")
    files = []
    for dp, _dn, fn in os.walk(EXT):
        for name in fn:
            files.append(os.path.join(dp, name))
    files.sort()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for path in files:
            arc = os.path.relpath(path, EXT).replace(os.sep, "/")
            z.write(path, arc)
    print(f"built {out} ({len(files)} files)")
    print(f"size: {os.path.getsize(out)} bytes")


if __name__ == "__main__":
    sys.exit(main())
