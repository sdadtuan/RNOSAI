"""Content Agent E10: PB-15 boost proposals. Spend stays on the ads CR path.

D11 cannot create a creative from an existing published post without changing ads,
so a confirmed proposal stays CR_PENDING_MANUAL. E10 never sets ACTIVE.
"""
from __future__ import annotations

import json
import math
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

from ptt_meta.content_breaker import evaluate_cb12
from ptt_meta.content_claim_verifier import load_claim_sets
from ptt_meta.content_compliance import content_compliance_gate
from ptt_meta.content_insights import PROPOSE_CAP, VIEW_CAP, ContentInsights, insights_enabled, require_insights
from ptt_meta.content_publish import PublishError
from ptt_meta.content_ranking import ContentRanking
from ptt_meta.kill_switches import K0_ACTIVE_SQL, k0_env_engaged
from ptt_meta.sac_audit import required_sac_decision
from ptt_meta.sac_policy import load_policy

OPEN_STATUSES = ("PROPOSED", "CONFIRMED", "CR_CREATED", "CR_PENDING_MANUAL")
MANUAL_NOTE = "cần tạo CR nháp thủ công"
AI_NOTE = "cần kiểm khi tạo ad thật"
SAC_VALUES = {"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES", "ISSUES_ELECTIONS_POLITICS"}


def _now(clock: Any) -> datetime:
    if clock is None:
        return datetime.now(timezone.utc)
    value = clock() if callable(clock) else clock
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        return None
    return number


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    if value <= 0:
        return None
    return value


def pb15_enabled(policy: Mapping[str, Any]) -> bool:
    raw = policy.get("PB-15")
    if isinstance(raw, Mapping):
        return bool(raw.get("enabled"))
    return False


class ContentBoost:
    def __init__(self, insights: ContentInsights) -> None:
        self._insights = insights
        self._ranking = ContentRanking(insights)

    def list_proposals(
        self, tenant: str, actor: str, query: Mapping[str, str], *, client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._insights._environ)
        client_id = str(query.get("client_id") or "")
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._require_view(cur, tenant, actor)
                if client_id:
                    client_id = self._insights._client(cur, tenant, client_id, client_scope)
                    self._insights._publish._scope(cur, tenant, client_id)
                    cur.execute(
                        """
                        SELECT p.*, j.channel, j.permalink, left(i.caption, 160) AS caption_excerpt
                          FROM content_boost_proposals p
                          JOIN publish_jobs j ON j.tenant_id = p.tenant_id AND j.id = p.job_id
                          JOIN content_items i ON i.tenant_id = j.tenant_id AND i.id = j.content_item_id
                         WHERE p.tenant_id = %s::uuid AND p.client_id = %s::uuid
                         ORDER BY p.proposed_at DESC
                        """,
                        (tenant, client_id),
                    )
                else:
                    if client_scope != "*":
                        allowed = [str(item) for item in (client_scope or [])]
                        if not allowed:
                            conn.commit()
                            return {"proposals": []}
                        self._insights._publish._scope(cur, tenant, None)
                        cur.execute(
                            """
                            SELECT p.*, j.channel, j.permalink, left(i.caption, 160) AS caption_excerpt
                              FROM content_boost_proposals p
                              JOIN publish_jobs j ON j.tenant_id = p.tenant_id AND j.id = p.job_id
                              JOIN content_items i ON i.tenant_id = j.tenant_id AND i.id = j.content_item_id
                             WHERE p.tenant_id = %s::uuid AND p.client_id = ANY(%s::uuid[])
                             ORDER BY p.proposed_at DESC
                            """,
                            (tenant, allowed),
                        )
                    else:
                        self._insights._publish._scope(cur, tenant, None)
                        cur.execute(
                            """
                            SELECT p.*, j.channel, j.permalink, left(i.caption, 160) AS caption_excerpt
                              FROM content_boost_proposals p
                              JOIN publish_jobs j ON j.tenant_id = p.tenant_id AND j.id = p.job_id
                              JOIN content_items i ON i.tenant_id = j.tenant_id AND i.id = j.content_item_id
                             WHERE p.tenant_id = %s::uuid
                             ORDER BY p.proposed_at DESC
                            """,
                            (tenant,),
                        )
                rows = [self._public(cur, row) for row in cur.fetchall()]
            conn.commit()
        finally:
            conn.close()
        return {"proposals": rows, "manual_note": MANUAL_NOTE}

    def propose_for_client(self, tenant: str, client_id: str) -> dict[str, Any]:
        if not insights_enabled(self._insights._environ):
            return {"created": 0, "reason": "content_insights_disabled"}
        ranking = self._ranking.rank_for_worker(tenant, client_id)
        created = 0
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._publish._scope(cur, tenant, client_id)
                policy = self._insights.policy(cur, tenant, client_id)
                if not pb15_enabled(policy):
                    conn.commit()
                    return {"created": 0, "reason": "pb15_disabled"}
                ttl = int(policy.get("content.boost_proposal_ttl_hours") or 72)
                cur.execute(
                    """
                    UPDATE content_boost_proposals
                       SET status = 'EXPIRED', updated_at = %s
                     WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                       AND status = 'PROPOSED' AND proposed_at < %s
                    """,
                    (_now(self._insights._clock), tenant, client_id,
                     _now(self._insights._clock) - timedelta(hours=ttl)),
                )
            conn.commit()
        finally:
            conn.close()
        for post in ranking.get("posts") or []:
            if not post.get("eligible_for_boost"):
                continue
            if self._try_propose(tenant, client_id, post):
                created += 1
        return {"created": created}

    def confirm(
        self, tenant: str, actor: str, proposal_id: str, payload: Mapping[str, Any], *, client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._insights._environ)
        account = str(payload.get("ad_account_id") or "").strip()
        budget = payload.get("daily_budget")
        duration = payload.get("duration_days")
        budget_n = _finite_number(budget)
        duration_n = _positive_int(duration)
        if not account or budget_n is None or duration_n is None:
            raise PublishError("boost_confirm_incomplete", 400)
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._require_propose(cur, tenant, actor)
                self._insights._publish._scope(cur, tenant, None)
                located = self._lock_proposal(cur, tenant, proposal_id)
                if located is None:
                    raise PublishError("not_found", 404)
                proposal = located
                client_id = str(proposal["client_id"])
                if not self._insights._publish._scope_allows(client_scope, client_id):
                    raise PublishError("not_found", 404)
                if proposal["status"] in ("CR_PENDING_MANUAL", "CR_CREATED", "CONFIRMED"):
                    conn.commit()
                    return self._public_dict(proposal)
                if proposal["status"] != "PROPOSED":
                    raise PublishError("proposal_not_open", 409)
                self._insights._publish._scope(cur, tenant, client_id)
                reason = self._confirm_block_reason(cur, tenant, client_id, proposal, account, budget_n, duration_n)
                if reason == "proposal_expired":
                    self._mark_expired(cur, tenant, proposal_id)
                    conn.commit()
                    raise PublishError("proposal_expired", 409)
                if reason:
                    status = "BLOCKED" if reason.startswith("kill_") or reason.startswith("breaker_") or reason == "kill_state_unknown" or reason == "breaker_state_unknown" else proposal["status"]
                    if status == "BLOCKED":
                        cur.execute(
                            """
                            UPDATE content_boost_proposals
                               SET status = 'BLOCKED', blocked_reason = %s, updated_at = %s
                             WHERE tenant_id = %s::uuid AND id = %s::uuid
                            """,
                            (reason, _now(self._insights._clock), tenant, proposal_id),
                        )
                        conn.commit()
                        proposal["status"] = "BLOCKED"
                        proposal["blocked_reason"] = reason
                        return self._public_dict(proposal)
                    raise PublishError(reason, 400 if reason in (
                        "ad_account_not_in_client", "boost_cap_unset", "boost_cap_exceeded",
                        "ca3_required", "conditions_changed",
                    ) else 409)
                countries = payload.get("targeted_countries") or ["VN"]
                if isinstance(countries, str):
                    countries = [countries]
                decision_id = self._write_sac(cur, conn, tenant, client_id, proposal_id, actor, list(countries))
                currency = str(self._account_currency(cur, tenant, client_id, account) or "").strip() or None
                cur.execute(
                    """
                    UPDATE content_boost_proposals
                       SET status = 'CR_PENDING_MANUAL',
                           ad_account_id = %s, daily_budget = %s, duration_days = %s, currency = %s,
                           confirmed_by = %s, confirmed_at = %s, sac_decision_id = %s::uuid,
                           blocked_reason = %s, measurement_method = 'before_after', confidence = 'thấp',
                           updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (
                        account, budget_n, duration_n, currency, actor, _now(self._insights._clock),
                        decision_id, MANUAL_NOTE, _now(self._insights._clock), tenant, proposal_id,
                    ),
                )
                cur.execute(
                    "SELECT * FROM content_boost_proposals WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, proposal_id),
                )
                stored = dict(zip([d[0] for d in cur.description], cur.fetchone()))
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        finally:
            conn.close()
        return self._public_dict(stored)

    def reject(
        self, tenant: str, actor: str, proposal_id: str, payload: Mapping[str, Any], *, client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._insights._environ)
        reason = str(payload.get("reason") or "").strip()
        if not reason:
            raise PublishError("reason_required", 400)
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._require_propose(cur, tenant, actor)
                self._insights._publish._scope(cur, tenant, None)
                located = self._lock_proposal(cur, tenant, proposal_id)
                if located is None:
                    raise PublishError("not_found", 404)
                proposal = located
                if not self._insights._publish._scope_allows(client_scope, str(proposal["client_id"])):
                    raise PublishError("not_found", 404)
                if proposal["status"] != "PROPOSED":
                    raise PublishError("proposal_not_open", 409)
                cur.execute(
                    """
                    UPDATE content_boost_proposals
                       SET status = 'REJECTED', blocked_reason = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (reason, _now(self._insights._clock), tenant, proposal_id),
                )
                proposal["status"] = "REJECTED"
                proposal["blocked_reason"] = reason
            conn.commit()
        finally:
            conn.close()
        return self._public_dict(proposal)

    def cancel(
        self, tenant: str, actor: str, proposal_id: str, payload: Mapping[str, Any], *, client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._insights._environ)
        reason = str(payload.get("reason") or "").strip()
        if not reason:
            raise PublishError("reason_required", 400)
        created = payload.get("manual_campaign_created")
        if created is True or created is None or created == "":
            raise PublishError("manual_campaign_unknown", 409)
        if created is not False:
            raise PublishError("manual_campaign_unknown", 409)
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._require_propose(cur, tenant, actor)
                self._insights._publish._scope(cur, tenant, None)
                proposal = self._lock_proposal(cur, tenant, proposal_id)
                if proposal is None:
                    raise PublishError("not_found", 404)
                if not self._insights._publish._scope_allows(client_scope, str(proposal["client_id"])):
                    raise PublishError("not_found", 404)
                if proposal.get("cr_id"):
                    raise PublishError("cr_exists", 409)
                if proposal["status"] != "CR_PENDING_MANUAL":
                    raise PublishError("proposal_not_open", 409)
                now = _now(self._insights._clock)
                cur.execute(
                    """
                    UPDATE content_boost_proposals
                       SET status = 'CANCELLED', cancelled_by = %s, cancelled_at = %s,
                           cancel_reason = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (actor, now, reason, now, tenant, proposal_id),
                )
                self._insights._publish._audit(
                    cur, tenant, actor, "content_boost_cancel", proposal_id,
                    {"reason": reason, "status": "CANCELLED"},
                )
                proposal["status"] = "CANCELLED"
                proposal["cancelled_by"] = actor
                proposal["cancelled_at"] = now
                proposal["cancel_reason"] = reason
            conn.commit()
        except PublishError:
            conn.rollback()
            raise
        finally:
            conn.close()
        return self._public_dict(proposal)

    def _lock_proposal(self, cur: Any, tenant: str, proposal_id: str) -> dict[str, Any] | None:
        cur.execute(
            """
            SELECT client_id::text FROM content_boost_proposals
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (tenant, proposal_id),
        )
        found = cur.fetchone()
        if found is None:
            return None
        cur.execute(
            "SELECT pg_advisory_xact_lock(hashtext(%s))",
            (f"content-boost:{tenant}:{found[0]}",),
        )
        cur.execute(
            """
            SELECT * FROM content_boost_proposals
             WHERE tenant_id = %s::uuid AND id = %s::uuid
             FOR UPDATE
            """,
            (tenant, proposal_id),
        )
        row = cur.fetchone()
        if row is None:
            return None
        return dict(zip([d[0] for d in cur.description], row))

    def _mark_expired(self, cur: Any, tenant: str, proposal_id: str) -> None:
        cur.execute(
            """
            UPDATE content_boost_proposals
               SET status = 'EXPIRED', updated_at = %s
             WHERE tenant_id = %s::uuid AND id = %s::uuid AND status = 'PROPOSED'
            """,
            (_now(self._insights._clock), tenant, proposal_id),
        )

    def _try_propose(self, tenant: str, client_id: str, post: Mapping[str, Any]) -> bool:
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._publish._scope(cur, tenant, client_id)
                gate = self._proposal_gate(cur, tenant, client_id, post)
                if gate:
                    conn.commit()
                    return False
                requires_ca3 = self._client_has_sac(cur, tenant, client_id)
                cur.execute(
                    "SELECT ai_disclosure_required FROM publish_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, post["job_id"]),
                )
                ai_row = cur.fetchone()
                key = f"boost:{post['job_id']}:{uuid.uuid4()}"
                cur.execute(
                    """
                    INSERT INTO content_boost_proposals (
                        id, tenant_id, client_id, job_id, target_id, meta_object_id, pillar_id, objective,
                        rank_metric, rank_value, client_median, percentile, sample_size, status,
                        requires_ca3, ai_disclosure_required, idempotency_key, proposed_at
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s::uuid, %s,
                        %s, %s, %s, %s, %s, 'PROPOSED',
                        %s, %s, %s, %s
                    )
                    """,
                    (
                        str(uuid.uuid4()), tenant, client_id, post["job_id"], post["target_id"],
                        post["meta_object_id"], post.get("pillar_id"), post.get("objective"),
                        post.get("rank_metric"), post.get("rank_value"), post.get("client_median"),
                        post.get("percentile"), post.get("sample_size"), requires_ca3,
                        bool(ai_row and ai_row[0]), key, _now(self._insights._clock),
                    ),
                )
                created = cur.rowcount == 1
            conn.commit()
            return created
        except Exception:
            conn.rollback()
            return False
        finally:
            conn.close()

    def _proposal_gate(
        self, cur: Any, tenant: str, client_id: str, post: Mapping[str, Any], *, exclude_id: str | None = None,
    ) -> str | None:
        cur.execute(
            """
            SELECT j.state, j.content_item_id::text, j.variant_id::text, t.status
              FROM publish_jobs j
              JOIN publish_targets t ON t.tenant_id = j.tenant_id AND t.id = j.target_id
             WHERE j.tenant_id = %s::uuid AND j.id = %s::uuid
            """,
            (tenant, post["job_id"]),
        )
        row = cur.fetchone()
        if not row or row[0] != "PUBLISHED" or row[3] != "connected":
            return "channel_unhealthy"
        breaker = evaluate_cb12(cur, tenant, str(post["target_id"]), self._insights._environ)
        if breaker.blocked:
            return breaker.reason or "cb12_open"
        cur.execute(
            """
            SELECT 1 FROM content_post_requests
             WHERE tenant_id = %s::uuid AND job_id = %s::uuid
               AND action = 'post_delete' AND status = 'DONE'
            """,
            (tenant, post["job_id"]),
        )
        if cur.fetchone():
            return "post_deleted"
        cur.execute(
            """
            SELECT metrics FROM content_insights
             WHERE tenant_id = %s::uuid AND job_id = %s::uuid AND scope = 'post'
             ORDER BY date DESC LIMIT 1
            """,
            (tenant, post["job_id"]),
        )
        insight = cur.fetchone()
        metrics = insight[0] if insight else None
        if isinstance(metrics, str):
            metrics = json.loads(metrics)
        if isinstance(metrics, Mapping) and metrics.get("_unreadable"):
            return "post_unreadable"
        conn = cur.connection
        gate = content_compliance_gate(
            conn, tenant_id=tenant, client_id=client_id, item_id=row[1], variant_id=row[2],
        )
        if not gate.get("allowed"):
            return str(gate.get("reason") or "compliance_not_pass")
        cur.execute(
            "SELECT claims_used FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, row[1]),
        )
        claims_raw = cur.fetchone()
        claims = claims_raw[0] if claims_raw else []
        if isinstance(claims, str):
            claims = json.loads(claims or "[]")
        used_ids = []
        for item in claims or []:
            if isinstance(item, Mapping):
                used_ids.append(str(item.get("claim_id") or item.get("id") or ""))
            else:
                used_ids.append(str(item))
        used_ids = [item for item in used_ids if item]
        if used_ids:
            valid, stale = load_claim_sets(
                cur, tenant_id=tenant, client_id=client_id, as_of=_now(self._insights._clock).date(),
            )
            valid_ids = {str(item.get("claim_id")) for item in valid}
            if any(claim_id not in valid_ids for claim_id in used_ids):
                return "claim_expired"
        if exclude_id is None:
            policy = self._insights.policy(cur, tenant, client_id)
            ttl = int(policy.get("content.boost_proposal_ttl_hours") or 72)
            cur.execute(
                """
                SELECT updated_at FROM content_boost_proposals
                 WHERE tenant_id = %s::uuid AND job_id = %s::uuid AND status = 'REJECTED'
                 ORDER BY updated_at DESC LIMIT 1
                """,
                (tenant, post["job_id"]),
            )
            rejected = cur.fetchone()
            if rejected and rejected[0] is not None:
                rejected_at = rejected[0]
                if rejected_at.tzinfo is None:
                    rejected_at = rejected_at.replace(tzinfo=timezone.utc)
                if _now(self._insights._clock) < rejected_at + timedelta(hours=ttl):
                    return "rejected_cooldown"
        cur.execute(
            """
            SELECT 1 FROM content_boost_proposals
             WHERE tenant_id = %s::uuid AND job_id = %s::uuid AND status = ANY(%s)
               AND (%s::uuid IS NULL OR id <> %s::uuid)
            """,
            (tenant, post["job_id"], list(OPEN_STATUSES), exclude_id, exclude_id),
        )
        if cur.fetchone():
            return "proposal_open"
        return None

    def _confirm_block_reason(
        self, cur: Any, tenant: str, client_id: str, proposal: Mapping[str, Any],
        account: str, budget: float, duration: int,
    ) -> str | None:
        post = {
            "job_id": str(proposal["job_id"]),
            "target_id": str(proposal["target_id"]),
        }
        policy = self._insights.policy(cur, tenant, client_id)
        if not pb15_enabled(policy):
            return "conditions_changed"
        ttl = int(policy.get("content.boost_proposal_ttl_hours") or 72)
        proposed_at = proposal.get("proposed_at")
        if proposed_at is not None:
            if getattr(proposed_at, "tzinfo", None) is None:
                proposed_at = proposed_at.replace(tzinfo=timezone.utc)
            if _now(self._insights._clock) >= proposed_at + timedelta(hours=ttl):
                return "proposal_expired"
        gate = self._proposal_gate(cur, tenant, client_id, post, exclude_id=str(proposal["id"]))
        if gate:
            return "conditions_changed"
        requires_ca3 = self._client_has_sac(cur, tenant, client_id)
        if requires_ca3 and not self._ca3_approved(cur, tenant, client_id, str(proposal["job_id"])):
            return "ca3_required"
        if not self._account_belongs(cur, tenant, client_id, account):
            return "ad_account_not_in_client"
        daily_cap = policy.get("content.boost_max_daily_budget")
        monthly_cap = policy.get("content.boost_max_monthly_budget")
        if daily_cap is None or monthly_cap is None:
            return "boost_cap_unset"
        currency_reason = self._currency_block(cur, tenant, client_id, account, policy)
        if currency_reason:
            return currency_reason
        planned = budget * duration
        if budget > float(daily_cap) or planned > float(monthly_cap):
            return "boost_cap_exceeded"
        day_start = _now(self._insights._clock).replace(hour=0, minute=0, second=0, microsecond=0)
        month_start = day_start.replace(day=1)
        cur.execute(
            """
            SELECT COALESCE(SUM(daily_budget * duration_days), 0)
              FROM content_boost_proposals
             WHERE tenant_id = %s::uuid AND client_id = %s::uuid
               AND status IN ('CONFIRMED', 'CR_CREATED', 'CR_PENDING_MANUAL')
               AND confirmed_at >= %s
            """,
            (tenant, client_id, day_start),
        )
        day_used = float(cur.fetchone()[0] or 0)
        cur.execute(
            """
            SELECT COALESCE(SUM(daily_budget * duration_days), 0)
              FROM content_boost_proposals
             WHERE tenant_id = %s::uuid AND client_id = %s::uuid
               AND status IN ('CONFIRMED', 'CR_CREATED', 'CR_PENDING_MANUAL')
               AND confirmed_at >= %s
            """,
            (tenant, client_id, month_start),
        )
        month_used = float(cur.fetchone()[0] or 0)
        if day_used + planned > float(daily_cap) or month_used + planned > float(monthly_cap):
            return "boost_cap_exceeded"
        kill = self._ads_kill_reason(cur, tenant, client_id)
        if kill:
            return kill
        breaker = self._ads_breaker_reason(cur, tenant, account)
        if breaker:
            return breaker
        return None

    def _proposal_gate_for_confirm(self, cur: Any, tenant: str, client_id: str, post: Mapping[str, Any]) -> str | None:
        cur.execute(
            """
            SELECT j.state, j.content_item_id::text, j.variant_id::text, t.status
              FROM publish_jobs j
              JOIN publish_targets t ON t.tenant_id = j.tenant_id AND t.id = j.target_id
             WHERE j.tenant_id = %s::uuid AND j.id = %s::uuid
            """,
            (tenant, post["job_id"]),
        )
        row = cur.fetchone()
        if not row or row[0] != "PUBLISHED" or row[3] != "connected":
            return "channel_unhealthy"
        breaker = evaluate_cb12(cur, tenant, str(post["target_id"]), self._insights._environ)
        if breaker.blocked:
            return breaker.reason or "cb12_open"
        conn = cur.connection
        gate = content_compliance_gate(
            conn, tenant_id=tenant, client_id=client_id, item_id=row[1], variant_id=row[2],
        )
        if not gate.get("allowed"):
            return str(gate.get("reason") or "compliance_not_pass")
        return None

    def _ads_kill_reason(self, cur: Any, tenant: str, client_id: str) -> str | None:
        if k0_env_engaged(self._insights._environ):
            return "kill_switch_active:K0"
        try:
            cur.execute(K0_ACTIVE_SQL)
            row = cur.fetchone()
            if row and bool(row[0]):
                return "kill_switch_active:K0"
            cur.execute(
                """
                SELECT level, scope_id FROM meta_kill_switches
                 WHERE tenant_id = %s::uuid AND active AND level IN ('K1', 'K2')
                """,
                (tenant,),
            )
            for level, scope_id in cur.fetchall():
                if level == "K1":
                    return "kill_switch_active:K1"
                if level == "K2" and str(scope_id or "").lower() == client_id.lower():
                    return "kill_switch_active:K2"
        except Exception:
            return "kill_state_unknown"
        return None

    def _ads_breaker_reason(self, cur: Any, tenant: str, account: str) -> str | None:
        try:
            cur.execute(
                """
                SELECT breaker_code, state, scope, scope_id
                  FROM meta_circuit_breakers
                 WHERE tenant_id = %s::uuid AND breaker_code IN ('CB-08', 'CB-10')
                   AND state IN ('open', 'half_open')
                """,
                (tenant,),
            )
            rows = cur.fetchall()
        except Exception:
            return "breaker_state_unknown"
        for code, _state, scope, scope_id in rows:
            if scope in ("tenant", None) or not scope_id or str(scope_id) == account:
                return f"breaker_open:{code}"
        return None

    def _account_belongs(self, cur: Any, tenant: str, client_id: str, account: str) -> bool:
        cur.execute(
            """
            SELECT 1
              FROM client_channel_accounts a
              JOIN clients c ON c.id = a.client_id
             WHERE c.tenant_id = %s::uuid AND a.client_id = %s::uuid
               AND a.channel = 'meta' AND a.external_account_id = %s AND a.status = 'active'
             LIMIT 1
            """,
            (tenant, client_id, account),
        )
        return cur.fetchone() is not None

    def _account_currency(self, cur: Any, tenant: str, client_id: str, account: str) -> str | None:
        cur.execute(
            """
            SELECT a.currency
              FROM client_channel_accounts a
              JOIN clients c ON c.id = a.client_id
             WHERE c.tenant_id = %s::uuid AND a.client_id = %s::uuid
               AND a.channel = 'meta' AND a.external_account_id = %s
             LIMIT 1
            """,
            (tenant, client_id, account),
        )
        row = cur.fetchone()
        return None if not row else row[0]

    def _client_has_sac(self, cur: Any, tenant: str, client_id: str) -> bool:
        cur.execute(
            """
            SELECT sac_categories FROM meta_client_context
             WHERE tenant_id = %s::uuid AND client_id = %s::uuid
             ORDER BY created_at DESC LIMIT 1
            """,
            (tenant, client_id),
        )
        row = cur.fetchone()
        if not row:
            return False
        cats = row[0] if isinstance(row[0], list) else json.loads(row[0] or "[]")
        return bool({str(item).upper() for item in cats} & SAC_VALUES)

    def _currency_block(
        self, cur: Any, tenant: str, client_id: str, account: str, policy: Mapping[str, Any],
    ) -> str | None:
        account_currency = str(self._account_currency(cur, tenant, client_id, account) or "").strip()
        cap_currency = str(policy.get("content.boost_budget_currency") or "").strip()
        if not account_currency or not cap_currency:
            return "currency_unset"
        if account_currency != cap_currency:
            return "currency_mismatch"
        cur.execute(
            """
            SELECT DISTINCT currency FROM content_boost_proposals
             WHERE tenant_id = %s::uuid AND client_id = %s::uuid
               AND status IN ('CONFIRMED', 'CR_CREATED', 'CR_PENDING_MANUAL')
            """,
            (tenant, client_id),
        )
        for (currency,) in cur.fetchall():
            if not currency or str(currency) != str(cap_currency):
                return "currency_mismatch"
        return None

    def _ca3_approved(self, cur: Any, tenant: str, client_id: str, job_id: str) -> bool:
        cur.execute(
            """
            SELECT content_item_id::text, variant_id::text, target_id::text, planned_at
              FROM publish_jobs
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (tenant, job_id),
        )
        row = cur.fetchone()
        if not row:
            return False
        try:
            checked = self._insights._publish.recheck(
                cur.connection, cur, tenant, client_id, row[0], row[1], row[2],
                planned_at=row[3], require_future=False,
            )
        except PublishError:
            return False
        cycle = checked.get("cycle") or {}
        return cycle.get("level") == "CA3" and cycle.get("state") == "APPROVED"

    def _write_sac(
        self, cur: Any, conn: Any, tenant: str, client_id: str, proposal_id: str, actor: str, countries: list[str],
    ) -> str:
        cur.execute(
            """
            SELECT sac_categories, advertiser_country FROM meta_client_context
             WHERE tenant_id = %s::uuid AND client_id = %s::uuid
             ORDER BY created_at DESC LIMIT 1
            """,
            (tenant, client_id),
        )
        row = cur.fetchone()
        cats = []
        advertiser = None
        if row:
            cats = row[0] if isinstance(row[0], list) else json.loads(row[0] or "[]")
            advertiser = row[1]
        policy = load_policy(conn)
        decision = required_sac_decision(
            {"advertiser_country": advertiser, "sac_categories": cats},
            {"countries": countries},
            policy,
        )
        restricted = {str(item).upper() for item in (policy.get("restricted_countries") or [])}
        matched = sorted({str(item).upper() for item in countries} & restricted)
        required = decision.get("required") or []
        category = required[0] if required else None
        decision_id = str(uuid.uuid4())
        cur.execute(
            """
            INSERT INTO sac_decisions (
                id, tenant_id, client_id, campaign_ref, draft_id, category, rule,
                targeted_countries, matched_countries, advertiser_country, list_version,
                decided_by, decided_at
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s, NULL, %s, %s,
                %s::jsonb, %s::jsonb, %s, %s, %s, %s
            )
            """,
            (
                decision_id, tenant, client_id, proposal_id, category, decision.get("rule") or "missing",
                json.dumps([str(item).upper() for item in countries]), json.dumps(matched),
                advertiser, policy.get("version"), actor, _now(self._insights._clock),
            ),
        )
        return decision_id

    def _public(self, cur: Any, row: Any) -> dict[str, Any]:
        return self._public_dict(dict(zip([d[0] for d in cur.description], row)))

    def _public_dict(self, data: Mapping[str, Any]) -> dict[str, Any]:
        out = {}
        for key, value in data.items():
            if hasattr(value, "isoformat"):
                out[key] = value.isoformat()
            elif key.endswith("_id") or key in ("id", "job_id", "target_id", "pillar_id", "cr_id", "sac_decision_id"):
                out[key] = None if value is None else str(value)
            else:
                out[key] = float(value) if hasattr(value, "as_tuple") else value
        out["manual_note"] = MANUAL_NOTE if out.get("status") == "CR_PENDING_MANUAL" else None
        out["ai_disclosure_note"] = AI_NOTE if out.get("ai_disclosure_required") else None
        return out
