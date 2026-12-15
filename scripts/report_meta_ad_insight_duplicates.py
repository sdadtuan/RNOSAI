#!/usr/bin/env python3
"""Print the potential duplicate-group count for the B6 unique index. Counts only."""
from __future__ import annotations

import sys

from ptt_meta.insights_sync import DUPLICATE_GROUP_SQL, format_duplicate_group_count


def main() -> int:
    try:
        from ptt_jobs.db import pg_connection

        with pg_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(DUPLICATE_GROUP_SQL)
                count = int(cur.fetchone()[0])
    except Exception:
        print(format_duplicate_group_count(None))
        return 0
    print(format_duplicate_group_count(count))
    return 0


if __name__ == "__main__":
    sys.exit(main())
