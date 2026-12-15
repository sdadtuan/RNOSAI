#!/usr/bin/env python3
"""Count Meta channel rows that still store a raw access_token in JSONB.

Prints one line, raw_meta_access_token_rows=<count>. Does not print tokens,
row ids, client ids, or the database URL. Read-only.
"""
from __future__ import annotations

import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from ptt_meta.token_vault import count_raw_meta_access_tokens, format_raw_token_count


def main() -> int:
    try:
        from ptt_jobs.db import pg_connection

        with pg_connection() as conn:
            with conn.cursor() as cur:
                count = count_raw_meta_access_tokens(cur)
    except Exception:
        print("raw_meta_access_token_rows=unavailable")
        return 0
    print(format_raw_token_count(count))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
