"""Recommendation rows for GĐ2. Nothing is written to Meta.

"Chấp nhận" records feedback and a manual Ads Manager task. It does not
create a change request. Q-N2 is still open. Sample-size thresholds stay
null, so confidence stays "thấp". A before/after method also carries the
weak-signal label.
"""
from __future__ import annotations

import hashlib
import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit
from ptt_meta.pg_rows import budget_value
from ptt_meta.policy_params import policy_param

FLAG = "PTT_META_AGENT_RECOMMENDATIONS_ENABLED"
WEAK_LABEL = "chỉ báo yếu"
CONFIDENCE_LOW = "thấp"
OPEN = "chờ duyệt"
EXPIRED = "hết hạn"
ACCEPTED = "accepted_manual"
REJECTED = "từ chối"
POSTPONED = "hoãn"
DECISIONS = {"accept", "edit_accept", "reject", "postpone"}
DECIDED = {ACCEPTED, REJECTED, POSTPONED, EXPIRED}
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
RISK_UNCONFIGURED = "chua_cau_hinh"


def recommendations_enabled() -> bool:
    return flag_enabled(FLAG)


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _digest(*parts: Any) -> str:
    return hashlib.sha256(_canonical(list(parts)).encode("utf-8")).hexdigest()


def confidence_for(measurement_method: str) -> tuple[str, str | None]:
    """Code assigns confidence. Null sample size never yields a higher level."""
    sample = policy_param("confidence.sample_thresholds")
    if measurement_method == "before_after" or sample.value is None:
        label = WEAK_LABEL if measurement_method == "before_after" else None
        return CONFIDENCE_LOW, label
    return CONFIDENCE_LOW, None


def expires_at(now: datetime) -> datetime:
    hours = policy_param("recommendation.expires_hours").value
    if not isinstance(hours, int):
        hours = 24
    return now + timedelta(hours=hours)


@dataclass
class Recommendation:
    tenant_id: str
    client_id: str
    ad_account_id: str
    type: str
    object_id: str
    action: dict[str, Any]
    reason: str
    evidence: dict[str, Any]
    expected_impact: dict[str, Any]
    confidence: str
    measurement_method: str
    risk_level: str
    playbook_code: str
    status: str
    expires_at: datetime
    idempotency_key: str
    data_fingerprint: str
    weak_label: str | None
    id: str = field(default_factory=lambda: str(uuid.uuid4()))


@dataclass
class Feedback:
    tenant_id: str
    recommendation_id: str
    decision: str
    reason_code: str | None
    comment: str
    decided_by: str
    manual_task: dict[str, Any] | None
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))


class RecommendationStore:
    """In-memory store. SQL persistence uses the C1 migration."""

    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], Recommendation] = {}
        self.feedback: list[Feedback] = []
        self.write_requests: list[dict[str, Any]] = []

    def get(self, tenant_id: str, key: str) -> Recommendation | None:
        return self.rows.get((tenant_id, key))

    def by_id(self, tenant_id: str, rec_id: str) -> Recommendation | None:
        for row in self.rows.values():
            if row.tenant_id == tenant_id and row.id == rec_id:
                return row
        return None

    def put(self, row: Recommendation) -> None:
        self.rows[(row.tenant_id, row.idempotency_key)] = row

    def list_for(self, tenant_id: str) -> list[Recommendation]:
        return [row for row in self.rows.values() if row.tenant_id == tenant_id]


class RecommendationError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _require_enabled() -> None:
    if not recommendations_enabled():
        raise RecommendationError("recommendations_disabled")


def build_budget_recommendation(
    source: dict[str, Any],
    *,
    tenant_id: str,
    ad_account_id: str,
    now: datetime | None = None,
    current_daily_budget: Any = None,
) -> Recommendation:
    """Map one budget_recommend dict into a recommendation. Does not write Meta.

    action.old is the campaign's current daily budget from a stored server-side source (the latest structure
    snapshot, see pg_rows.load_snapshot_daily_budget), never the average daily spend of `source`: that spend stays
    in evidence.numbers. Without a trusted budget action.old is None (the ops-web summary shows "Chưa chốt")."""
    moment = now or datetime.now(timezone.utc)
    method = "before_after"
    confidence, label = confidence_for(method)
    evidence = {
        "query": "daily_performance channel=meta",
        "numbers": {
            "current_daily_spend_vnd": source.get("current_daily_spend_vnd"),
            "suggested_daily_budget_vnd": source.get("suggested_daily_budget_vnd"),
            "change_pct": source.get("change_pct"),
        },
        "date_from": source.get("date_from"),
        "date_to": source.get("date_to"),
        "min_data": "chưa cấu hình" if policy_param("recommendation.min_data").value is None else "đã cấu hình",
    }
    action = {
        "old": budget_value(current_daily_budget),
        "new": source.get("suggested_daily_budget_vnd"),
        "children": [],
    }
    client_id = str(source.get("client_id") or "")
    if not _UUID.fullmatch(client_id):
        raise RecommendationError("client_id_type")
    fingerprint = _digest(evidence["numbers"], evidence["date_from"], evidence["date_to"])
    key = _digest(tenant_id, "budget", str(source.get("external_campaign_id") or ""), action, fingerprint)
    return Recommendation(
        tenant_id=tenant_id,
        client_id=client_id,
        ad_account_id=ad_account_id,
        type=str(source.get("recommendation_type") or "budget"),
        object_id=str(source.get("external_campaign_id") or ""),
        action=action,
        reason=str(source.get("rationale") or ""),
        evidence=evidence,
        expected_impact={"low": None, "high": None},
        confidence=confidence,
        measurement_method=method,
        risk_level=RISK_UNCONFIGURED,
        playbook_code="FR-6.1",
        status=OPEN,
        expires_at=expires_at(moment),
        idempotency_key=key,
        data_fingerprint=fingerprint,
        weak_label=label,
    )


def save_recommendation(store: RecommendationStore, row: Recommendation) -> Recommendation:
    _require_enabled()
    existing = store.get(row.tenant_id, row.idempotency_key)
    if existing is not None:
        return existing
    store.put(row)
    record_audit(
        AuditEvent(
            action="recommendation.create",
            actor="system",
            object_ref=row.object_id,
            tenant_id=row.tenant_id,
            after={"id": row.id, "type": row.type, "status": row.status},
        )
    )
    return row


# meta_entity_snapshots keeps the legacy RLS policy: app.meta_tenant_rls = 'on' plus the tenant filter in SQL.
SNAPSHOT_TENANT_RLS_SQL = "SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)"


def snapshot_budget_lookup(conn: Any, tenant_id: str) -> Callable[[str], int | None]:
    """budget_lookup reading pg_rows.load_snapshot_daily_budget in this tenant only (None without a positive
    whole-number daily_budget, e.g. CBO off or a lifetime budget)."""
    from ptt_meta.pg_rows import load_snapshot_daily_budget

    def lookup(external_campaign_id: str) -> int | None:
        with conn.cursor() as cur:
            cur.execute(SNAPSHOT_TENANT_RLS_SQL, (tenant_id,))
        return load_snapshot_daily_budget(conn, tenant_id, external_campaign_id)

    return lookup


def publish_budget_source(
    payload: dict[str, Any],
    store: RecommendationStore | None = None,
    *,
    tenant_id: str = "",
    ad_account_id: str = "act_000001",
    budget_lookup: Callable[[str], Any] | None = None,
    conn: Any = None,
) -> None:
    """Ingest budget rows only when the flag is on. Does not change `payload`. `budget_lookup(external_campaign_id)`
    returns the current daily budget from a stored source of this tenant; without one, an open Postgres `conn`
    gives snapshot_budget_lookup (latest structure snapshot of this tenant)."""
    if not recommendations_enabled() or store is None:
        return
    if budget_lookup is None and conn is not None and tenant_id:
        budget_lookup = snapshot_budget_lookup(conn, tenant_id)
    for source in payload.get("recommendations") or []:
        if not isinstance(source, dict):
            continue
        campaign = str(source.get("external_campaign_id") or "")
        budget = budget_lookup(campaign) if budget_lookup is not None and campaign else None
        row = build_budget_recommendation(source, tenant_id=tenant_id, ad_account_id=ad_account_id,
                                          current_daily_budget=budget)
        save_recommendation(store, row)


def refresh_status(row: Recommendation, now: datetime, fingerprint: str | None = None) -> Recommendation:
    if row.status in DECIDED:
        return row
    if now >= row.expires_at or (fingerprint is not None and fingerprint != row.data_fingerprint):
        row.status = EXPIRED
    return row


def decide_feedback(
    store: RecommendationStore,
    *,
    tenant_id: str,
    recommendation_id: str,
    decision: str,
    decided_by: str,
    reason_code: str | None = None,
    comment: str = "",
    now: datetime | None = None,
) -> Feedback:
    _require_enabled()
    if decision not in DECISIONS:
        raise RecommendationError("decision_unknown")
    row = store.by_id(tenant_id, recommendation_id)
    if row is None:
        raise RecommendationError("not_found")
    moment = now or datetime.now(timezone.utc)
    refresh_status(row, moment)
    if row.status in DECIDED:
        raise RecommendationError("already_decided")
    if decision == "reject" and not (reason_code or "").strip():
        raise RecommendationError("reason_required")
    manual: dict[str, Any] | None = None
    if decision in {"accept", "edit_accept"}:
        row.status = ACCEPTED
        manual = {
            "kind": "manual_ads_manager",
            "waiting_on": "Q-N2",
            "summary": "Người phụ trách tự làm trên Ads Manager",
            "object_id": row.object_id,
            "action": row.action,
        }
    elif decision == "reject":
        row.status = REJECTED
    else:
        row.status = POSTPONED
    item = Feedback(
        tenant_id=tenant_id,
        recommendation_id=row.id,
        decision=decision,
        reason_code=reason_code,
        comment=comment,
        decided_by=decided_by,
        manual_task=manual,
        created_at=moment,
    )
    store.feedback.append(item)
    record_audit(
        AuditEvent(
            action="recommendation.feedback",
            actor=decided_by,
            object_ref=row.id,
            tenant_id=tenant_id,
            after={"decision": decision, "status": row.status, "waiting_on": "Q-N2" if manual else None},
        )
    )
    return item


def acceptance_kpi(store: RecommendationStore, tenant_id: str) -> list[dict[str, Any]]:
    """Acceptance includes edit-then-accept. Groups are week, type, client, playbook."""
    _require_enabled()
    buckets: dict[tuple[str, str, str, str], list[str]] = {}
    feedback_by_rec = {item.recommendation_id: item for item in store.feedback if item.tenant_id == tenant_id}
    for row in store.list_for(tenant_id):
        item = feedback_by_rec.get(row.id)
        if item is None or item.decision == "postpone":
            continue
        week = item.created_at.strftime("%G-W%V")
        key = (str(week), row.type, row.client_id, row.playbook_code)
        buckets.setdefault(key, []).append(item.decision)
    out: list[dict[str, Any]] = []
    for (week, rec_type, client_id, playbook), decisions in sorted(buckets.items()):
        accepted = sum(1 for decision in decisions if decision in {"accept", "edit_accept"})
        out.append(
            {
                "week": week,
                "type": rec_type,
                "client_id": client_id,
                "playbook_code": playbook,
                "accepted": accepted,
                "decided": len(decisions),
                "rate": accepted / len(decisions),
            }
        )
    return out


def _playbook_row(
    proposal: dict[str, Any],
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    now: datetime,
) -> Recommendation:
    if not _UUID.fullmatch(client_id):
        raise RecommendationError("client_id_type")
    playbook = str(proposal.get("playbook_code") or "")
    risk = "R2" if playbook == "PB-02" else RISK_UNCONFIGURED
    confidence, label = confidence_for("threshold")
    evidence = dict(proposal.get("evidence") or {})
    evidence["min_data"] = "chưa cấu hình" if policy_param("recommendation.min_data").value is None else "đã cấu hình"
    action = {"old": "active", "new": "pause", "children": []}
    fingerprint = _digest(proposal.get("object_id"), playbook, evidence)
    return Recommendation(
        tenant_id=tenant_id,
        client_id=client_id,
        ad_account_id=ad_account_id,
        type=str(proposal.get("type") or playbook),
        object_id=str(proposal.get("object_id") or ""),
        action=action,
        reason=playbook,
        evidence=evidence,
        expected_impact={"low": None, "high": None},
        confidence=confidence,
        measurement_method="threshold",
        risk_level=risk,
        playbook_code=playbook,
        status=OPEN,
        expires_at=expires_at(now),
        idempotency_key=_digest(tenant_id, playbook, proposal.get("object_id"), action, fingerprint),
        data_fingerprint=fingerprint,
        weak_label=label,
    )


def publish_pause_and_fatigue(
    *,
    store: RecommendationStore | None,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    adsets: list[dict[str, Any]],
    ads: list[dict[str, Any]],
    now: datetime | None = None,
    pins: set[str] | None = None,
    audience_rules: dict[str, Any] | None = None,
) -> list[Recommendation]:
    """Persist PB-02 and PB-03 only when the recommendations flag is on."""
    if not recommendations_enabled() or store is None:
        return []
    from ptt_meta.rec_fatigue import propose_fatigue_pauses
    from ptt_meta.rec_pause import propose_pauses

    moment = now or datetime.now(timezone.utc)
    saved: list[Recommendation] = []
    proposals = propose_pauses(adsets, tenant_id=tenant_id, pins=pins) + propose_fatigue_pauses(
        ads, tenant_id=tenant_id, pins=pins, audience_rules=audience_rules
    )
    for proposal in proposals:
        saved.append(
            save_recommendation(
                store,
                _playbook_row(
                    proposal,
                    tenant_id=tenant_id,
                    client_id=client_id,
                    ad_account_id=ad_account_id,
                    now=moment,
                ),
            )
        )
    return saved


def publish_allocation(
    *,
    store: RecommendationStore | None,
    tenant_id: str,
    objects: list[dict[str, Any]],
    now: datetime | None = None,
    pins: set[str] | None = None,
    hard_caps: dict[str, Any] | None = None,
) -> list[Recommendation]:
    """Persist PB-04 only when the recommendations flag is on. No change request."""
    if not recommendations_enabled() or store is None:
        return []
    from ptt_meta.rec_allocation import propose_allocation

    moment = now or datetime.now(timezone.utc)
    saved: list[Recommendation] = []
    for proposal in propose_allocation(objects, tenant_id=tenant_id, pins=pins, hard_caps=hard_caps):
        saved.append(save_recommendation(store, _allocation_row(proposal, tenant_id=tenant_id, now=moment)))
    return saved


def _allocation_row(proposal: dict[str, Any], *, tenant_id: str, now: datetime) -> Recommendation:
    client_id = str(proposal.get("client_id") or "")
    if not _UUID.fullmatch(client_id):
        raise RecommendationError("client_id_type")
    confidence, label = confidence_for("threshold")
    evidence = dict(proposal.get("evidence") or {})
    evidence["metric_branch"] = proposal.get("metric_branch")
    evidence["min_data"] = "chưa cấu hình" if policy_param("recommendation.min_data").value is None else "đã cấu hình"
    action = {
        "old": proposal.get("total_before"),
        "new": proposal.get("total_after"),
        "children": list(proposal.get("changes") or []),
    }
    fingerprint = _digest(proposal.get("object_id"), "PB-04", action)
    return Recommendation(
        tenant_id=tenant_id,
        client_id=client_id,
        ad_account_id=str(proposal.get("ad_account_id") or ""),
        type="allocate_budget",
        object_id=str(proposal.get("object_id") or ""),
        action=action,
        reason="PB-04",
        evidence=evidence,
        expected_impact={"low": None, "high": None},
        confidence=confidence,
        measurement_method="threshold",
        risk_level=str(proposal.get("risk_level") or RISK_UNCONFIGURED),
        playbook_code="PB-04",
        status=OPEN,
        expires_at=expires_at(now),
        idempotency_key=_digest(tenant_id, "PB-04", proposal.get("object_id"), action, fingerprint),
        data_fingerprint=fingerprint,
        weak_label=label,
    )
