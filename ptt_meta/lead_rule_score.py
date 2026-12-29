"""Rule-score Nest/website leads with the same Python scorer as Lead Ads. No AI API."""
from __future__ import annotations

import hashlib
import json
import logging
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_meta.agent_flags import crm_rule_score_enabled, k0_blocks_writes
from ptt_meta.crm_kpi_common import parse_meta, utcnow
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

logger = logging.getLogger(__name__)
RULE_JOB_MARK = "1"


def _input_hash(lead: dict[str, Any], meta: dict[str, Any]) -> str:
    payload = {
        "source": str(lead.get("source") or ""),
        "phone": str(lead.get("phone") or ""),
        "email": str(lead.get("email") or ""),
        "need": str(lead.get("need") or meta.get("need") or ""),
        "product_interest": str(lead.get("product_interest") or meta.get("product_interest") or ""),
        "region": str(lead.get("region") or meta.get("region") or ""),
        "full_name": str(lead.get("full_name") or ""),
        "activity_count": int(lead.get("activity_count") or 0),
    }
    blob = json.dumps(payload, sort_keys=True, ensure_ascii=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _score_inputs(lead: dict[str, Any], meta: dict[str, Any]) -> dict[str, Any]:
    return {
        "source": str(lead.get("source") or "other"),
        "phone": str(lead.get("phone") or ""),
        "email": str(lead.get("email") or ""),
        "need": str(lead.get("need") or meta.get("need") or ""),
        "product_interest": str(lead.get("product_interest") or meta.get("product_interest") or ""),
        "region": str(lead.get("region") or meta.get("region") or ""),
        "full_name": str(lead.get("full_name") or ""),
        "meta": meta,
        "activity_count": int(lead.get("activity_count") or 0),
    }


def score_one_lead(lead: dict[str, Any], *, config_conn: Any = None) -> dict[str, Any]:
    from crm_lead_scoring import score_lead
    from crm_lead_store import classify_level

    meta = parse_meta(lead.get("meta_json"))
    inputs = _score_inputs(lead, meta)
    result = score_lead(config_conn, **inputs)
    score = int(result["score"])
    level = classify_level(score, status=str(lead.get("status") or ""), conn=config_conn)
    return {
        "lead_score": score,
        "lead_level": level,
        "score_breakdown": result.get("breakdown"),
        "score_raw_total": result.get("raw_total"),
        "score_updated_at": utcnow().isoformat(),
        "score_rule_job": RULE_JOB_MARK,
        "score_input_hash": _input_hash(lead, meta),
    }


def _should_write(meta: dict[str, Any], new_hash: str) -> bool:
    existing = meta.get("lead_score")
    if existing in (None, ""):
        return True
    if str(meta.get("score_rule_job") or "") != RULE_JOB_MARK:
        return False
    return str(meta.get("score_input_hash") or "") != new_hash


def run_rule_score(
    *,
    tenant_id: str,
    lead_id: int | None = None,
    client_id: str | None = None,
    backfill: bool = False,
    limit: int = 200,
) -> dict[str, Any]:
    if k0_blocks_writes():
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_rule_score_enabled():
        return {"ok": True, "skipped": True, "reason": "crm_rule_score_disabled"}
    tenant = str(tenant_id or "").strip()
    if not tenant:
        return {"ok": False, "error": "tenant_required"}
    counts = {"examined": 0, "written": 0, "skipped_existing": 0, "missing_lead": 0}
    config_conn = None
    try:
        from ptt_crm.lead_ingest_config import open_ingest_rules_conn

        config_conn = open_ingest_rules_conn()
    except Exception:
        config_conn = None
    try:
        with tenant_context(tenant):
            with pg_connection() as conn:
                apply_connection_scope(conn)
                with conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                    clauses = ["c.tenant_id = %s::uuid", "COALESCE(l.is_duplicate, FALSE) = FALSE"]
                    params: list[Any] = [tenant]
                    if lead_id:
                        clauses.append("l.sqlite_lead_id = %s")
                        params.append(int(lead_id))
                    if client_id:
                        clauses.append("l.agency_client_id = %s::uuid")
                        params.append(client_id)
                    if backfill:
                        clauses.append("COALESCE(l.meta_json->>'lead_score', '') = ''")
                    cur.execute(
                        f"""
                        SELECT l.sqlite_lead_id, l.full_name, l.phone, l.email, l.source, l.status,
                               l.meta_json, l.agency_client_id::text
                          FROM crm_leads l
                          JOIN clients c ON c.id = l.agency_client_id
                         WHERE {' AND '.join(clauses)}
                         ORDER BY l.sqlite_lead_id
                         LIMIT %s
                        """,
                        [*params, max(1, int(limit))],
                    )
                    cols = [d[0] for d in cur.description]
                    rows = [dict(zip(cols, row)) for row in cur.fetchall()]
                    if lead_id and not rows:
                        counts["missing_lead"] = 1
                    for lead in rows:
                        counts["examined"] += 1
                        meta = parse_meta(lead.get("meta_json"))
                        scored = score_one_lead(lead, config_conn=config_conn)
                        if not _should_write(meta, scored["score_input_hash"]):
                            counts["skipped_existing"] += 1
                            continue
                        cur.execute(
                            """
                            UPDATE crm_leads
                               SET meta_json = COALESCE(meta_json, '{}'::jsonb) || %s::jsonb
                             WHERE sqlite_lead_id = %s
                               AND (
                                 COALESCE(meta_json->>'lead_score', '') = ''
                                 OR (
                                   meta_json->>'score_rule_job' = %s
                                   AND COALESCE(meta_json->>'score_input_hash', '') IS DISTINCT FROM %s
                                 )
                               )
                            """,
                            (json.dumps(scored, default=str), lead["sqlite_lead_id"], RULE_JOB_MARK, scored["score_input_hash"]),
                        )
                        if cur.rowcount:
                            counts["written"] += 1
                        else:
                            counts["skipped_existing"] += 1
                conn.commit()
    finally:
        if config_conn is not None:
            try:
                config_conn.close()
            except Exception:
                pass
    logger.info("rule_score tenant=%s written=%s examined=%s", tenant, counts["written"], counts["examined"])
    return {"ok": True, "tenant_id": tenant, "backfill": backfill, **counts}
