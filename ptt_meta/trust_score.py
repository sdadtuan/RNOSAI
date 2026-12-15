"""Daily trust score. It is a record for people to read, not a level change.

Weights are not in the spec, so the composite score stays null.
Component (b) is a weak indicator. Null thresholds mean the account is not
eligible to rise. The live level stays L1. No Meta write and no change request.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from uuid import uuid4

from ptt_meta.account_locale import account_timezone_name
from ptt_meta.agent_flags import flag_enabled
from ptt_meta.agent_loop import NO_ACTION
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

DEFAULT_SCORE_ZONE = "Asia/Ho_Chi_Minh"

FLAG = "PTT_META_AGENT_TRUST_SCORE_ENABLED"
UNSET_REASON = "chưa có ngưỡng, không đủ điều kiện nâng"


def trust_score_enabled() -> bool:
    return flag_enabled(FLAG)


def compute_trust_score(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    action_type: str,
    now: datetime | None = None,
    zone_name: str | None = None,
) -> dict[str, Any]:
    empty = {"ok": False, "skipped": True, "raises_level": False, "cr_ids": [], "write_requests": []}
    if not str(tenant_id or "").strip() or not str(client_id or "").strip():
        return {**empty, "reason": "tenant_required"}
    if not trust_score_enabled():
        return {**empty, "ok": True, "reason": "trust_score_disabled"}
    if conn is None:
        return {**empty, "reason": "no_connection"}
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    window_days = policy_param("trust_score.window_days").value
    if window_days is None:
        return {**empty, "ok": True, "reason": UNSET_REASON, "score": None, "eligible": False}
    since = moment - timedelta(days=float(window_days))
    zone_name = zone_name or _account_zone(conn, client_id, ad_account_id) or DEFAULT_SCORE_ZONE
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        acceptance_rate, n_acceptance, n_accepted = _acceptance(
            conn, tenant_id, client_id, ad_account_id, action_type, since
        )
        shadow_rate, n_shadow, n_shadow_no_action = _shadow_agreement(
            conn, tenant_id, client_id, ad_account_id, action_type, since
        )
    tolerance = policy_param("trust_score.worsen_tolerance_pct").value
    # No 72-hour verification series and no seasonal coefficient are in the spec,
    # so this rate stays null. A null tolerance keeps it null as well.
    improve_rate = None
    n_improvement = 0
    rollback_rate = None
    n_rollback = 0
    min_decisions = policy_param("trust_score.min_decisions").value
    min_accept = policy_param("trust_score.min_acceptance_rate").value
    min_improve = policy_param("trust_score.min_improvement_72h_rate").value
    worsen_lock = policy_param("write_lock.worsen_threshold_pct").value
    thresholds_missing = min_accept is None or min_improve is None or tolerance is None
    enough = min_decisions is not None and n_acceptance >= int(min_decisions)
    eligible = False
    if thresholds_missing or not enough:
        reason = UNSET_REASON
    else:
        reason = "đủ ngưỡng nhưng GĐ2 không nâng mức"
    cb11_marked = False
    cb11_reason = "chưa có ngưỡng" if worsen_lock is None else "chưa có hai lần xấu liên tiếp"
    row = {
        "id": str(uuid4()),
        "tenant_id": tenant_id,
        "client_id": client_id,
        "ad_account_id": ad_account_id,
        "action_type": action_type,
        "score_date": local_score_date(moment, zone_name),
        "acceptance_rate": acceptance_rate,
        "improve_72h_rate": improve_rate,
        "rollback_rate": rollback_rate,
        "n_acceptance": n_acceptance,
        "n_improvement": n_improvement,
        "n_rollback": n_rollback,
        "n_decisions": n_acceptance,
        "shadow_agreement_rate": shadow_rate,
        "n_shadow": n_shadow,
        "n_shadow_no_action": n_shadow_no_action,
        "score": None,
        "weak_indicator": True,
        "eligible": eligible,
        "reason": reason,
        "cb11_marked": cb11_marked,
        "cb11_reason": cb11_reason,
        "raises_level": False,
        "accepted": n_accepted,
    }
    _save(conn, row)
    return {
        "ok": True,
        "skipped": False,
        "raises_level": False,
        "cr_ids": [],
        "write_requests": [],
        "score": None,
        "eligible": False,
        "reason": reason,
        "weak_indicator": True,
        "cb11_marked": False,
        "row": row,
    }


def _acceptance(
    conn: Any,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    action_type: str,
    since: datetime,
) -> tuple[float | None, int, int]:
    with conn.cursor() as cur:
        cur.execute("SELECT to_regclass('public.meta_recommendation_feedback')")
        if cur.fetchone()[0] is None:
            return None, 0, 0
        cur.execute(
            """
            SELECT f.decision
            FROM meta_recommendation_feedback f
            JOIN meta_recommendations r
              ON r.tenant_id = f.tenant_id AND r.id = f.recommendation_id
            WHERE f.tenant_id = %s::uuid
              AND r.client_id = %s::uuid
              AND r.ad_account_id = %s
              AND (r.playbook_code = %s OR r.type = %s)
              AND f.created_at >= %s
            """,
            (tenant_id, client_id, ad_account_id, action_type, action_type, since),
        )
        decisions = [str(row[0]) for row in cur.fetchall()]
    if not decisions:
        return None, 0, 0
    accepted = sum(1 for item in decisions if item in {"accept", "edit_accept"})
    return accepted / len(decisions), len(decisions), accepted


def _shadow_agreement(
    conn: Any,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    action_type: str,
    since: datetime,
) -> tuple[float | None, int, int]:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT action, playbook_code, agreement
            FROM meta_shadow_actions
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND ad_account_id = %s
              AND proposed_at >= %s
              AND (playbook_code = %s OR action = %s)
            """,
            (tenant_id, client_id, ad_account_id, since, action_type, action_type),
        )
        rows = cur.fetchall()
    real = [row for row in rows if str(row[0]) != NO_ACTION and row[2] is not None]
    quiet = [row for row in rows if str(row[0]) == NO_ACTION and row[2] is True]
    if not real:
        return None, 0, len(quiet)
    agreed = sum(1 for row in real if row[2] is True)
    return agreed / len(real), len(real), len(quiet)


def local_score_date(moment: datetime, zone_name: str | None = None) -> date:
    """Civil date in the account zone. The default matches pacing, UTC+7."""
    name = zone_name or DEFAULT_SCORE_ZONE
    try:
        zone = ZoneInfo(name)
    except ZoneInfoNotFoundError:
        zone = ZoneInfo(DEFAULT_SCORE_ZONE)
    aware = moment if moment.tzinfo is not None else moment.replace(tzinfo=timezone.utc)
    return aware.astimezone(zone).date()


def _account_zone(conn: Any, client_id: str, ad_account_id: str) -> str | None:
    """Account IANA zone when the cache has one. Otherwise the caller uses the default."""
    own_tx = not getattr(conn, "autocommit", True)
    try:
        with conn.cursor() as cur:
            if own_tx:
                cur.execute("SAVEPOINT trust_zone_lookup")
            cur.execute("SELECT to_regclass('public.client_channel_accounts')")
            if cur.fetchone()[0] is None:
                if own_tx:
                    cur.execute("RELEASE SAVEPOINT trust_zone_lookup")
                return None
            cur.execute(
                """
                SELECT timezone_name
                FROM client_channel_accounts
                WHERE client_id = %s::uuid AND external_account_id = %s AND channel = 'meta'
                ORDER BY updated_at DESC
                LIMIT 1
                """,
                (client_id, ad_account_id),
            )
            row = cur.fetchone()
            if own_tx:
                cur.execute("RELEASE SAVEPOINT trust_zone_lookup")
    except Exception:
        if own_tx:
            with conn.cursor() as cur:
                cur.execute("ROLLBACK TO SAVEPOINT trust_zone_lookup")
        return None
    if not row:
        return None
    return account_timezone_name({"timezone_name": row[0]})


def _save(conn: Any, row: dict[str, Any]) -> None:
    with tenant_context(str(row["tenant_id"])):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_trust_scores (
                    id, tenant_id, client_id, ad_account_id, action_type, score_date,
                    acceptance_rate, improve_72h_rate, rollback_rate,
                    n_acceptance, n_improvement, n_rollback, n_decisions,
                    shadow_agreement_rate, n_shadow, n_shadow_no_action,
                    score, weak_indicator, eligible, reason, cb11_marked, cb11_reason
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, %s, %s, %s,
                    %s, %s, %s,
                    %s, %s, %s, %s,
                    %s, %s, %s,
                    %s, %s, %s, %s, %s, %s
                )
                ON CONFLICT (tenant_id, ad_account_id, action_type, score_date) DO UPDATE SET
                    acceptance_rate = EXCLUDED.acceptance_rate,
                    improve_72h_rate = EXCLUDED.improve_72h_rate,
                    rollback_rate = EXCLUDED.rollback_rate,
                    n_acceptance = EXCLUDED.n_acceptance,
                    n_improvement = EXCLUDED.n_improvement,
                    n_rollback = EXCLUDED.n_rollback,
                    n_decisions = EXCLUDED.n_decisions,
                    shadow_agreement_rate = EXCLUDED.shadow_agreement_rate,
                    n_shadow = EXCLUDED.n_shadow,
                    n_shadow_no_action = EXCLUDED.n_shadow_no_action,
                    score = EXCLUDED.score,
                    weak_indicator = EXCLUDED.weak_indicator,
                    eligible = EXCLUDED.eligible,
                    reason = EXCLUDED.reason,
                    cb11_marked = EXCLUDED.cb11_marked,
                    cb11_reason = EXCLUDED.cb11_reason
                """,
                (
                    row["id"],
                    row["tenant_id"],
                    row["client_id"],
                    row["ad_account_id"],
                    row["action_type"],
                    row["score_date"],
                    row["acceptance_rate"],
                    row["improve_72h_rate"],
                    row["rollback_rate"],
                    row["n_acceptance"],
                    row["n_improvement"],
                    row["n_rollback"],
                    row["n_decisions"],
                    row["shadow_agreement_rate"],
                    row["n_shadow"],
                    row["n_shadow_no_action"],
                    row["score"],
                    row["weak_indicator"],
                    row["eligible"],
                    row["reason"],
                    row["cb11_marked"],
                    row["cb11_reason"],
                ),
            )
