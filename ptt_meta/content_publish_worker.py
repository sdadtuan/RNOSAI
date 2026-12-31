"""One Content Agent E8 publish worker pass. Idempotent. Does not open a real Graph transport.

PTT_META_AGENT_CONTENT_PUBLISH_ENABLED off means the worker does not run.
PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED does not open a network path in E8.

python -m ptt_meta.content_publish_worker --once
"""
from __future__ import annotations

import argparse
import os
from typing import Any, Callable

from ptt_meta.content_publish import ContentPublish, publish_enabled
from ptt_meta.content_publish_queue import PublishQueue

LOCK_KEY = 81726008


def _real_connect() -> Any:
    import psycopg2

    from ptt_jobs.config import database_url
    from ptt_meta.tenant_scope import apply_connection_scope

    conn = psycopg2.connect(database_url())
    apply_connection_scope(conn)
    return conn


def run_once(connect: Callable[[], Any] | None = None, *, clock: Any = None,
             environ: dict[str, str] | None = None, transport: Any = None,
             decrypt: Any = None, media_url: Any = None) -> dict[str, Any]:
    env = environ if environ is not None else os.environ
    from ptt_meta.feature_flag_runtime import (
        env_decision,
        install_flag_reader,
        pg_flag_reader,
        set_runtime_tenant,
    )

    decision = env_decision(env.get("PTT_META_AGENT_CONTENT_PUBLISH_ENABLED"))
    if decision == "locked_off" or (environ is not None and decision != "on"):
        return {"ran": False, "reason": "content_publish_disabled"}
    if decision == "on" and not publish_enabled(env):
        return {"ran": False, "reason": "content_publish_disabled"}
    factory = connect or _real_connect
    try:
        conn = factory()
    except Exception:
        if decision != "on":
            return {"ran": False, "reason": "content_publish_disabled"}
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
        service = ContentPublish(factory, clock=clock, environ=env, decrypt=decrypt, media_url=media_url)
        queue = PublishQueue(service, transport=transport)
        for tenant in tenants:
            try:
                set_runtime_tenant(tenant)
                if not publish_enabled(env):
                    continue
                queue.process_tenant(tenant)
                ran += 1
            except Exception as exc:  # one tenant must not stop the others
                errors.append((tenant, type(exc).__name__))
        if decision != "on" and ran == 0 and not errors:
            return {"ran": False, "reason": "content_publish_disabled"}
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
    parser = argparse.ArgumentParser(description="Content Agent E8 publish worker")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    if not args.once:
        parser.error("pass --once")
    result = run_once()
    print(result)
    if not result.get("ran") and result.get("reason") == "content_publish_disabled":
        return 0
    if result.get("errors"):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
