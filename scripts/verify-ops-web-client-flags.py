#!/usr/bin/env python3
"""Verify a production ops-web build baked required NEXT_PUBLIC flags.

Next.js inlines NEXT_PUBLIC_* at build time. If .env.production.local is stale
or missing, modules default off in the client bundle even when VPS .env has
them on. The 2026-11-20 8c67c289 deploy hit this for NEXT_PUBLIC_MARKET_RESEARCH.

Usage:
  python scripts/verify-ops-web-client-flags.py --root services/ops-web
  python scripts/verify-ops-web-client-flags.py --root /path/to/release
"""
from __future__ import annotations

import argparse
import os
import sys

# Client-gated modules that must stay ON in production (fail-closed if absent).
REQUIRED_ON = ("NEXT_PUBLIC_MARKET_RESEARCH",)


def iter_js(root: str):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in {"node_modules", "cache"}]
        for fn in filenames:
            if fn.endswith(".js"):
                yield os.path.join(dirpath, fn)


def scan(root: str) -> dict[str, int]:
    counts = {name: 0 for name in REQUIRED_ON}
    for path in iter_js(root):
        try:
            data = open(path, "rb").read()
        except OSError:
            continue
        for name in REQUIRED_ON:
            counts[name] += data.count(name.encode())
    return counts


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--root", required=True, help="ops-web app or staged release root")
    args = p.parse_args()
    root = os.path.abspath(args.root)
    static_dir = os.path.join(root, ".next", "static")
    if not os.path.isdir(static_dir):
        print(f"ERROR: missing {static_dir}", file=sys.stderr)
        return 2

    counts = scan(static_dir)
    # When the flag is present at build and equals 1, Next inlines it and the
    # identifier disappears from the client bundle (Nov 18 VPS release).
    # When the flag is missing, the bundle keeps a runtime check defaulting to "0".
    failed = False
    for name, n in counts.items():
        if n == 0:
            print(f"OK  {name}: inlined (name absent from client bundle, treated as baked ON)")
        else:
            print(f"FAIL {name}: still referenced {n} time(s) in .next/static — not baked ON")
            failed = True
    if failed:
        print(
            "Rebuild after running scripts/prepare-ops-web-prod-flags.ps1 "
            "so deploy/ops-web-client-flags.env is applied.",
            file=sys.stderr,
        )
        return 1
    print("ops-web client flags OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
