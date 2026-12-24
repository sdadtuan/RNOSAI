"""One Content Agent E6 approval worker pass. Idempotent. Does not auto-approve.

PTT_META_AGENT_CONTENT_APPROVAL_ENABLED off means the worker does not run.

python -m ptt_meta.content_approval_worker --once
"""
from __future__ import annotations

import argparse
import os
from typing import Any, Callable

from ptt_meta.content_approval import ContentApproval, approval_enabled

LOCK_KEY = 81726006


def run_once(connect: Callable[[], Any], *, clock: Any = None, environ: dict[str, str] | None = None) -> dict[str, Any]:
    env = environ if environ is not None else os.environ
    if not approval_enabled(env):
        return {"ran": False, "reason": "content_approval_disabled"}
    conn = connect()
    locked = False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_try_advisory_lock(%s)", (LOCK_KEY,))
            locked = bool(cur.fetchone()[0])
        conn.commit()
        if not locked:
            return {"ran": False, "reason": "worker_busy"}
        with conn.cursor() as cur:
            cur.execute("SELECT id::text FROM tenants WHERE status = 'active' ORDER BY id")
            tenants = [row[0] for row in cur.fetchall()]
        conn.commit()
    finally:
        conn.close()
    service = ContentApproval(connect, clock=clock, environ=env)
    errors: list[tuple[str, str]] = []
    ran = 0
    for tenant in tenants:
        try:
            service.worker_tenant(tenant)
            ran += 1
        except Exception as exc:  # one tenant must not stop the others
            errors.append((tenant, type(exc).__name__))
    unlock = connect()
    try:
        with unlock.cursor() as cur:
            cur.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
        unlock.commit()
    finally:
        unlock.close()
    return {"ran": True, "tenants": ran, "errors": errors}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Content Agent E6 approval worker")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    if not args.once:
        parser.error("pass --once")
    from ptt_jobs.db import pg_connection

    result = run_once(pg_connection)
    print(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
