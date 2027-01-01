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


def _real_connect() -> Any:
    import psycopg2

    from ptt_jobs.config import database_url
    from ptt_meta.tenant_scope import apply_connection_scope

    conn = psycopg2.connect(database_url())
    apply_connection_scope(conn)
    return conn


def run_once(connect: Callable[[], Any] | None = None, *, clock: Any = None,
             environ: dict[str, str] | None = None) -> dict[str, Any]:
    env = environ if environ is not None else os.environ
    from ptt_meta.feature_flag_runtime import env_decision, install_flag_reader, pg_flag_reader, set_runtime_tenant

    decision = env_decision(env.get("PTT_META_AGENT_CONTENT_APPROVAL_ENABLED"))
    # An explicit environ that does not turn the flag on stays fail-closed and opens no connection,
    # matching the previous unit tests. Process env (environ is None) may read the DB when unset.
    if decision == "locked_off" or (environ is not None and decision != "on"):
        return {"ran": False, "reason": "content_approval_disabled"}
    factory = connect or _real_connect
    try:
        conn = factory()
    except Exception:
        if env_decision(env.get("PTT_META_AGENT_CONTENT_APPROVAL_ENABLED")) != "on":
            return {"ran": False, "reason": "content_approval_disabled"}
        raise
    install_flag_reader(pg_flag_reader(conn))
    locked = False
    tenants: list[str] = []
    errors: list[tuple[str, str]] = []
    ran = 0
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
        service = ContentApproval(factory, clock=clock, environ=env)
        for tenant in tenants:
            try:
                set_runtime_tenant(tenant)
                if not approval_enabled(env):
                    continue
                service.worker_tenant(tenant)
                ran += 1
            except Exception as exc:  # one tenant must not stop the others
                errors.append((tenant, type(exc).__name__))
    finally:
        set_runtime_tenant(None)
        install_flag_reader(None)
        if locked:
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
                conn.commit()
            except Exception:
                pass
        conn.close()
    return {"ran": True, "tenants": ran, "errors": errors}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Content Agent E6 approval worker")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    if not args.once:
        parser.error("pass --once")
    result = run_once()
    print(result)
    if not result.get("ran") and result.get("reason") == "content_approval_disabled":
        return 0
    if result.get("errors"):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
