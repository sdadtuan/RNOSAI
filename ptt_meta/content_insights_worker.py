"""One Content Agent E10 insights worker pass. Does not run inside the publish worker.

python -m ptt_meta.content_insights_worker --once
"""
from __future__ import annotations

import argparse
import os
from typing import Any, Callable

from ptt_meta.content_boost import ContentBoost
from ptt_meta.content_insights import ContentInsights, insights_enabled
from ptt_meta.content_ranking import ContentRanking

LOCK_KEY = 81726010


def _real_connect() -> Any:
    import psycopg2

    from ptt_jobs.config import database_url
    from ptt_meta.tenant_scope import apply_connection_scope

    conn = psycopg2.connect(database_url())
    apply_connection_scope(conn)
    return conn


def run_once(connect: Callable[[], Any] | None = None, *, clock: Any = None,
             environ: dict[str, str] | None = None, transport: Any = None,
             decrypt: Any = None) -> dict[str, Any]:
    env = environ if environ is not None else os.environ
    from ptt_meta.feature_flag_runtime import env_decision, install_flag_reader, pg_flag_reader, set_runtime_tenant

    decision = env_decision(env.get("PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED"))
    if decision == "locked_off" or (environ is not None and decision != "on"):
        return {"ran": False, "reason": "content_insights_disabled"}
    factory = connect or _real_connect
    try:
        conn = factory()
    except Exception:
        if env_decision(env.get("PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED")) != "on":
            return {"ran": False, "reason": "content_insights_disabled"}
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
        insights = ContentInsights(factory, clock=clock, environ=env, decrypt=decrypt, transport=transport)
        ranking = ContentRanking(insights)
        boost = ContentBoost(insights)
        for tenant in tenants:
            try:
                set_runtime_tenant(tenant)
                if not insights_enabled(env):
                    continue
                insights.refresh_tenant(tenant)
                scan = factory()
                try:
                    with scan.cursor() as cur:
                        cur.execute(
                            "SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                            (tenant,),
                        )
                        cur.execute(
                            "SELECT DISTINCT client_id::text FROM publish_jobs WHERE tenant_id = %s::uuid AND state = 'PUBLISHED'",
                            (tenant,),
                        )
                        clients = [row[0] for row in cur.fetchall()]
                    scan.commit()
                finally:
                    scan.close()
                for client_id in clients:
                    ranking.rank_for_worker(tenant, client_id)
                    boost.propose_for_client(tenant, client_id)
                ran += 1
            except Exception as exc:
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
    parser = argparse.ArgumentParser(description="Content Agent E10 insights worker")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    if not args.once:
        parser.error("pass --once")
    result = run_once()
    print(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
