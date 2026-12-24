"""Content Agent E6: CA1–CA3 approval. No auto-approve path. The CA1 automatic flag is not read.

One open cycle per (content_item_id, variant_id), including a NULL variant. Decisions lock
the cycle, recheck rights from the database, fingerprint, compliance, crisis and deadline
in the same transaction. Expiry is checked at decision time. NEEDS_EDIT and BLOCK cannot
be submitted, approved, or exported.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.audit_log import (
    GENESIS_HASH,
    audit_log_enabled,
    canonical_record,
    chain_hash,
)
from ptt_meta.business_time import (
    BusinessTimeError,
    add_business_hours,
    business_hours_between,
    calendar_configured,
    earliest_publish_at,
    normalize_weekly_hours,
    valid_timezone,
)
from ptt_meta.content_claim_verifier import extract_facts
from ptt_meta.content_compliance import (
    PASS,
    RULESET,
    ContentCompliance,
    compliance_enabled,
    content_compliance_gate,
    content_fingerprint,
)
from ptt_meta.outbox_store import insert_outbox
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, load_content_policy

APPROVAL_FLAG = "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED"
LEVEL_RANK = {"CA1": 1, "CA2": 2, "CA3": 3}
SAC_FOUR = ("HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES", "ISSUES_ELECTIONS_POLITICS")
PRICE_TYPES = {
    "gia", "price", "lai", "lai_suat", "interest", "khuyen_mai", "khuyenmai", "promo",
    "promotion", "uu_dai", "offer", "discount",
}
KNOWN_CLAIM_TYPES = PRICE_TYPES | {
    "du_an", "project", "ten_du_an", "dien_tich", "area", "ngay", "date", "tien_do",
    "phap_ly", "legal", "thong_so", "spec", "so", "number",
}
OPEN_STATES = ("DRAFT", "PENDING_INTERNAL", "ESCALATED", "PENDING_CLIENT", "APPROVED")
PROMO_WORDS = re.compile(
    r"(giá|gia\b|lãi suất|lai suat|khuyến mãi|khuyen mai|ưu đãi|uu dai|giảm giá|giam gia|%)",
    re.IGNORECASE,
)
SLA_KEYS = (
    "content_approval.ca3.internal_sla_business_hours",
    "content_approval.ca3.client_sla_business_hours",
    "content_approval.ca3.total_sla_business_hours",
    "content_approval.ca3.reminder_pcts",
    "content_approval.min_lead_business_hours",
    "content_approval.min_lead_business_hours_delegated",
    "content_approval.approval_ttl_hours",
)
CLIENT_OVERRIDABLE = {"content_approval.backup_approver_ids"}

Clock = Callable[[], datetime]
AuditWriter = Callable[..., None]
Signer = Callable[[str, str, str], Mapping[str, Any]]


class ApprovalError(Exception):
    def __init__(self, code: str, status: int = 400, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


def approval_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(APPROVAL_FLAG, environ)


def require_approval(environ: Mapping[str, str] | None = None) -> None:
    if not approval_enabled(environ):
        raise ApprovalError("content_approval_disabled", 404)


def _now(clock: Clock | None) -> datetime:
    moment = clock() if clock else datetime.now(timezone.utc)
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def _higher(left: str | None, right: str | None) -> str:
    if LEVEL_RANK.get(right or "", 0) > LEVEL_RANK.get(left or "", 0):
        return right or "CA1"
    return left or "CA1"


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _params(asset: Mapping[str, Any]) -> dict[str, Any]:
    raw = asset.get("params") or {}
    if isinstance(raw, str):
        raw = json.loads(raw or "{}")
    return dict(raw)


def _text_of(item: Mapping[str, Any]) -> str:
    tags = item.get("hashtags") or []
    if isinstance(tags, str):
        tags = json.loads(tags or "[]")
    parts = [item.get("caption"), item.get("script"), item.get("cta"), " ".join(str(tag) for tag in tags)]
    return " ".join(str(part) for part in parts if part)


def compute_level(
    *,
    stored_level: str | None = None,
    claims: list[Mapping[str, Any]] | None = None,
    text: str = "",
    assets: list[Mapping[str, Any]] | None = None,
    ai_disclosure_required: bool = False,
    sac_categories: list[Any] | None = None,
    sac_terms: Any = None,
    manual_sac: bool = False,
    restricted_industries: Any = None,
    industry: str | None = None,
    crisis_active: bool = False,
    real_estate_project: bool = False,
) -> dict[str, Any]:
    """Highest of the stored level and the E6 rules. Crisis raises the effective level only."""
    reasons: list[str] = []
    level = stored_level if stored_level in LEVEL_RANK else "CA1"
    claim_rows = list(claims or [])
    unknown_claim = False
    price_claim = False
    for claim in claim_rows:
        kind = str(claim.get("claim_type") or "").strip().lower()
        if not kind or kind not in KNOWN_CLAIM_TYPES:
            unknown_claim = True
        if kind in PRICE_TYPES:
            price_claim = True
    facts = extract_facts(text or "")
    if any(fact.get("kind") in {"money", "percent"} for fact in facts) or PROMO_WORDS.search(text or ""):
        price_claim = True
    if price_claim:
        level = _higher(level, "CA2")
        reasons.append("price_or_promo_claim")
    if unknown_claim:
        level = _higher(level, "CA2")
        reasons.append("claim_type_unknown")
    photoreal = False
    real_person = False
    real_estate_ai = False
    for asset in assets or []:
        params = _params(asset)
        origin = str(asset.get("origin") or "")
        if _truthy(params.get("has_real_person")):
            real_person = True
        ai = origin in {"ai_generated", "ai_edited"}
        if ai and (params.get("photorealistic") is None or _truthy(params.get("photorealistic"))):
            photoreal = True
        project = real_estate_project or _truthy(params.get("real_estate_project"))
        visual = ai or (origin == "designer" and _truthy(params.get("designer_3d")))
        if project and visual:
            real_estate_ai = True
    if ai_disclosure_required:
        photoreal = True
    if real_person:
        level = _higher(level, "CA2")
        reasons.append("real_person")
    if photoreal:
        level = _higher(level, "CA2")
        reasons.append("photoreal_ai")
    if real_estate_ai:
        level = _higher(level, "CA2")
        reasons.append("real_estate_ai")
    sac_values = {str(value).strip().upper() for value in (sac_categories or []) if str(value).strip()}
    if sac_values & set(SAC_FOUR):
        level = _higher(level, "CA3")
        reasons.append("sac_category")
    if manual_sac:
        level = _higher(level, "CA3")
        reasons.append("manual_sac")
    if isinstance(sac_terms, list):
        haystack = (text or "").lower()
        if any(str(term).strip() and str(term).strip().lower() in haystack for term in sac_terms):
            level = _higher(level, "CA3")
            reasons.append("sac_dictionary")
    if isinstance(restricted_industries, list) and industry:
        names = {str(item).strip().lower() for item in restricted_industries}
        if str(industry).strip().lower() in names:
            level = _higher(level, "CA3")
            reasons.append("restricted_industry")
    if crisis_active:
        level = _higher(level, "CA3")
        reasons.append("crisis_mode")
    if not reasons and level == "CA1":
        reasons.append("ca1_default")
    return {"level": level, "reasons": reasons}


def _positive_number(value: Any, *, allow_null: bool = False) -> float | None:
    if value is None and allow_null:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApprovalError("policy_invalid")
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise ApprovalError("policy_invalid")
    return number


def validate_approval_policy(values: Mapping[str, Any]) -> dict[str, Any]:
    internal = _positive_number(values.get("content_approval.ca3.internal_sla_business_hours"))
    client = _positive_number(values.get("content_approval.ca3.client_sla_business_hours"))
    total = _positive_number(values.get("content_approval.ca3.total_sla_business_hours"))
    lead = _positive_number(values.get("content_approval.min_lead_business_hours"))
    delegated = _positive_number(values.get("content_approval.min_lead_business_hours_delegated"))
    ttl = _positive_number(values.get("content_approval.approval_ttl_hours"), allow_null=True)
    if total is None or total > 48 or internal is None or client is None or internal > total or client > total:
        raise ApprovalError("policy_invalid")
    pcts = values.get("content_approval.ca3.reminder_pcts")
    if not isinstance(pcts, list) or not pcts:
        raise ApprovalError("policy_invalid")
    cleaned = []
    for item in pcts:
        number = _positive_number(item)
        if number is None or number >= 100:
            raise ApprovalError("policy_invalid")
        cleaned.append(number)
    backups = values.get("content_approval.backup_approver_ids")
    if backups is None:
        backups = []
    if not isinstance(backups, list) or any(not str(item).strip() for item in backups):
        raise ApprovalError("policy_invalid")
    return {
        "internal": internal,
        "client": client,
        "total": total,
        "lead": lead,
        "lead_delegated": delegated,
        "ttl": ttl,
        "reminder_pcts": cleaned,
        "backup_approver_ids": [str(item) for item in backups],
        "sac_terms": values.get("content_approval.sac_terms"),
        "dedup": values.get("content_approval.ca1_dedup.max_similarity"),
    }


def load_approval_policy(cur: Any, tenant_id: str, client_id: str) -> dict[str, Any]:
    """Platform then tenant. Client scope may set backup_approver_ids only."""
    merged = load_content_policy(cur, tenant_id, client_id)
    base = {row.key: row.value for row in CONTENT_POLICY_DEFAULTS}
    # Reload without applying client overrides of SLA keys.
    cur.execute("SELECT to_regclass('public.meta_policies')")
    if cur.fetchone()[0] is not None:
        from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL, _content_policy_keys
        cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})
        cur.execute(
            """
            SELECT scope, scope_id, version, document
            FROM meta_policies
            WHERE tenant_id = %s::uuid AND active = TRUE
              AND scope IN ('platform', 'tenant', 'client')
            ORDER BY version
            """,
            (tenant_id,),
        )
        chosen: dict[str, tuple[int, dict[str, Any]]] = {}
        for scope, scope_id, version, document in cur.fetchall():
            sid = str(scope_id or "").strip().lower()
            if scope == "tenant" and sid not in ("", tenant_id.lower()):
                continue
            if scope == "client" and sid != client_id.lower():
                continue
            if isinstance(document, str):
                document = json.loads(document or "{}")
            current = chosen.get(scope)
            if current is None or int(version) >= current[0]:
                chosen[scope] = (int(version), document or {})
        for scope in ("platform", "tenant"):
            packed = chosen.get(scope)
            if packed is None:
                continue
            for key, value in _content_policy_keys(packed[1]).items():
                if key.startswith("content_approval."):
                    base[key] = value
        client_doc = chosen.get("client")
        if client_doc is not None:
            for key, value in _content_policy_keys(client_doc[1]).items():
                if key in CLIENT_OVERRIDABLE:
                    base[key] = value
    else:
        for key, value in merged.items():
            if key.startswith("content_approval.") and key not in CLIENT_OVERRIDABLE:
                base[key] = value
    return base


def text_shingle_jaccard(left: str, right: str, size: int = 3) -> float:
    def shingles(text: str) -> set[str]:
        words = re.findall(r"\w+", (text or "").lower())
        if len(words) < size:
            return {" ".join(words)} if words else set()
        return {" ".join(words[index:index + size]) for index in range(len(words) - size + 1)}

    a, b = shingles(left), shingles(right)
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def template_hash(item: Mapping[str, Any]) -> str:
    payload = {
        "caption": item.get("caption") or "",
        "script": item.get("script") or "",
        "hashtags": item.get("hashtags") or [],
        "cta": item.get("cta") or "",
        "claims_used": item.get("claims_used") or [],
        "format": item.get("format"),
        "channel": item.get("channel"),
    }
    packed = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(packed.encode("utf-8")).hexdigest()


class ContentApproval:
    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        clock: Clock | None = None,
        compliance: ContentCompliance | None = None,
        audit_writer: AuditWriter | None = None,
        signer: Signer | None = None,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self._connect = connect
        self._clock = clock
        self._compliance = compliance
        self._audit_writer = audit_writer
        self._signer = signer
        self._environ = environ

    def _checker(self) -> ContentCompliance:
        if self._compliance is not None:
            return self._compliance
        return ContentCompliance(self._connect)

    def _scope(self, cur: Any, tenant: str, client: str | None) -> None:
        cur.execute(
            """
            SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true),
                   set_config('app.client_id', %s, true)
            """,
            (tenant, client or ""),
        )

    def _caps(self, cur: Any, tenant: str, user_ref: str) -> set[str]:
        cur.execute(
            """
            SELECT t.caps
            FROM tenant_role_assignments a
            JOIN tenant_role_templates t ON t.role_code = a.role_code
            WHERE a.tenant_id = %s::uuid AND a.user_ref = %s
            """,
            (tenant, user_ref),
        )
        caps: set[str] = set()
        for (raw,) in cur.fetchall():
            values = raw if isinstance(raw, list) else json.loads(raw or "[]")
            caps.update(str(item) for item in values)
        return caps

    def _require_cap(self, cur: Any, tenant: str, user_ref: str, cap: str) -> set[str]:
        caps = self._caps(cur, tenant, user_ref)
        if cap not in caps:
            raise ApprovalError("forbidden", 403)
        return caps

    def _portal_approver(self, cur: Any, user_id: str, client_id: str) -> None:
        cur.execute(
            """
            SELECT 1 FROM portal_client_users
            WHERE id = %s::uuid AND client_id = %s::uuid AND role = 'approver' AND active IS TRUE
            """,
            (user_id, client_id),
        )
        if cur.fetchone() is None:
            raise ApprovalError("not_found", 404)

    def _event(self, cur: Any, tenant: str, client: str, approval_id: str, event_type: str,
               actor: str | None, kind: str, payload: Mapping[str, Any] | None = None) -> None:
        cur.execute(
            """
            INSERT INTO content_approval_events
                (tenant_id, client_id, approval_id, event_type, actor_id, actor_kind, payload)
            VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s::jsonb)
            """,
            (tenant, client, approval_id, event_type, actor, kind, json.dumps(payload or {}, default=str)),
        )

    def _audit(self, cur: Any, tenant: str, actor: str, action: str, object_ref: str,
               after: Mapping[str, Any] | None = None, *, required: bool = False) -> None:
        if self._audit_writer is not None:
            self._audit_writer(cur, tenant, actor, action, object_ref, after)
            return
        if not audit_log_enabled():
            if required:
                raise ApprovalError("audit_required", 409)
            return
        cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (tenant,))
        cur.execute(
            """
            SELECT seq, hash FROM meta_agent_audit_log
            WHERE tenant_id = %s::uuid ORDER BY seq DESC LIMIT 1
            """,
            (tenant,),
        )
        last = cur.fetchone()
        prev = str(last[1]) if last else GENESIS_HASH
        seq = int(last[0]) + 1 if last else 1
        created = _now(self._clock).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        row = {
            "seq": seq, "tenant_id": tenant, "actor": actor, "action": action, "object_ref": object_ref,
            "before": None, "after": dict(after or {}), "request_id": None, "created_at": created, "prev_hash": prev,
        }
        digest = chain_hash(prev, canonical_record(row))
        cur.execute(
            """
            INSERT INTO meta_agent_audit_log (
                id, tenant_id, seq, actor, action, object_ref, before_state, after_state,
                request_id, prev_hash, hash, created_at
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, NULL, %s::jsonb, NULL, %s, %s, %s
            )
            """,
            (str(uuid.uuid4()), tenant, seq, actor, action, object_ref,
             json.dumps(after or {}, default=str), prev, digest, created),
        )

    def _notify(self, conn: Any, tenant: str, approval_id: str, step: str, mark: str,
                recipient: str, text: str) -> None:
        if not approval_enabled(self._environ):
            return
        insert_outbox(
            conn,
            tenant_id=tenant,
            alert_id=str(uuid.uuid4()),
            channel="in_app",
            recipient=recipient,
            text=text,
            dedupe_key=f"content-approval:{approval_id}:{step}:{mark}",
            group_key=f"content-approval:{approval_id}:{step}:{mark}",
        )

    def _crisis_active(self, cur: Any, tenant: str, client: str) -> bool:
        cur.execute(
            """
            SELECT action FROM content_crisis_events
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY created_at DESC, id DESC LIMIT 1
            """,
            (tenant, client),
        )
        row = cur.fetchone()
        return bool(row and row[0] == "enable")

    def _calendar(self, cur: Any, tenant: str) -> dict[str, Any] | None:
        cur.execute(
            """
            SELECT id::text, timezone, weekly_hours, configured_at, configured_by, confirmed_years
            FROM business_calendars WHERE tenant_id = %s::uuid
            """,
            (tenant,),
        )
        row = cur.fetchone()
        if row is None:
            return None
        holidays = []
        cur.execute(
            "SELECT holiday_date, label FROM business_holidays WHERE tenant_id = %s::uuid AND calendar_id = %s::uuid",
            (tenant, row[0]),
        )
        holidays = [{"date": item[0].isoformat(), "label": item[1]} for item in cur.fetchall()]
        years = row[5] if isinstance(row[5], list) else json.loads(row[5] or "[]")
        return {
            "id": row[0], "timezone": row[1], "weekly_hours": row[2], "configured_at": row[3],
            "configured_by": row[4], "confirmed_years": years, "holidays": holidays,
        }

    def _require_calendar(self, cur: Any, tenant: str) -> dict[str, Any]:
        calendar = self._calendar(cur, tenant)
        if not calendar_configured(calendar):
            raise ApprovalError("business_calendar_unconfigured", 409)
        return calendar or {}

    def _biz(self, calendar: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "timezone_name": calendar["timezone"],
            "weekly_hours": calendar["weekly_hours"],
            "holidays": [item["date"] for item in calendar.get("holidays") or []],
            "confirmed_years": calendar.get("confirmed_years") or [],
        }

    def _add_hours(self, start: datetime, hours: float, calendar: Mapping[str, Any]) -> datetime:
        try:
            return add_business_hours(start, hours, **self._biz(calendar))
        except BusinessTimeError as exc:
            raise ApprovalError(exc.code, 409, **exc.extra) from exc

    def _hours_between(self, start: datetime, end: datetime, calendar: Mapping[str, Any]) -> float:
        try:
            return business_hours_between(start, end, **self._biz(calendar))
        except BusinessTimeError as exc:
            raise ApprovalError(exc.code, 409, **exc.extra) from exc

    def _load_subject(self, cur: Any, tenant: str, client: str, item_id: str,
                      variant_id: str | None) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        checker = self._checker()
        try:
            item = checker._load_item(cur, tenant, client, item_id)
        except Exception as exc:
            raise ApprovalError("item_not_found", 404) from exc
        cur.execute(
            """
            SELECT created_by, is_template, template_id::text, caption, script, hashtags, cta, claims_used,
                   format, channel
            FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (tenant, item_id),
        )
        extra = cur.fetchone()
        item["created_by"] = extra[0] if extra else None
        item["is_template"] = bool(extra[1]) if extra else False
        item["template_id"] = extra[2] if extra else None
        shared = checker._load_assets(cur, tenant, item_id, shared_only=True)
        subject = item
        assets = shared
        if variant_id:
            variants = checker._load_variants(cur, tenant, item_id)
            match = next((row for row in variants if row["id"] == variant_id), None)
            if match is None:
                raise ApprovalError("variant_not_found", 404)
            own = checker._load_assets(cur, tenant, item_id, variant_id=variant_id)
            subject = checker._variant_subject(item, match)
            subject["created_by"] = item.get("created_by")
            subject["is_template"] = item.get("is_template")
            subject["template_id"] = item.get("template_id")
            assets = shared + own
        policy = load_content_policy(cur, tenant, client)
        trusted = checker._trusted if checker._trusted is not None else checker._load_trusted(cur, tenant, client)
        mark = checker._subject_inputs(cur, tenant, client, subject, assets, trusted, policy)
        fingerprint = content_fingerprint(subject, assets, mark)
        subject["fingerprint"] = fingerprint
        subject["assets"] = assets
        return subject, assets, {"trusted": trusted, "policy": policy, "mark": mark}

    def _claims(self, cur: Any, tenant: str, client: str, claim_ids: list[Any]) -> list[dict[str, Any]]:
        ids = [str(item) for item in claim_ids if str(item)]
        if not ids:
            return []
        cur.execute(
            """
            SELECT id::text, claim_type, valid_to, re_project_id
            FROM kb_claims
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = ANY(%s::uuid[])
            """,
            (tenant, client, ids),
        )
        return [
            {"id": row[0], "claim_type": row[1], "valid_to": row[2], "re_project_id": row[3]}
            for row in cur.fetchall()
        ]

    def _client_context(self, cur: Any, tenant: str, client: str) -> list[Any]:
        cur.execute(
            "SELECT sac_categories FROM meta_client_context WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
            (tenant, client),
        )
        row = cur.fetchone()
        if row is None:
            raise ApprovalError("client_context_missing", 409)
        raw = row[0]
        if isinstance(raw, str):
            raw = json.loads(raw or "[]")
        return list(raw or [])

    def _industry(self, cur: Any, tenant: str, client: str) -> tuple[str | None, Any]:
        checker = self._checker()
        trusted = checker._trusted if checker._trusted is not None else checker._load_trusted(cur, tenant, client)
        policy = load_content_policy(cur, tenant, client)
        restricted = trusted.restricted_industries
        if restricted is None:
            restricted = policy.get("content_compliance.restricted_industries")
        return trusted.industry, restricted

    def _effective_level(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any],
                         assets: list[Mapping[str, Any]], policy: Mapping[str, Any],
                         manual_sac: bool = False) -> dict[str, Any]:
        claims = self._claims(cur, tenant, client, list(subject.get("claims_used") or []))
        industry, restricted = self._industry(cur, tenant, client)
        sac = self._client_context(cur, tenant, client)
        project = any(row.get("re_project_id") for row in claims)
        return compute_level(
            stored_level=subject.get("approval_level"),
            claims=claims,
            text=_text_of(subject),
            assets=assets,
            ai_disclosure_required=bool(subject.get("ai_disclosure_required")),
            sac_categories=sac,
            sac_terms=policy.get("content_approval.sac_terms"),
            manual_sac=manual_sac or bool(subject.get("manual_sac")),
            restricted_industries=restricted,
            industry=industry,
            crisis_active=self._crisis_active(cur, tenant, client),
            real_estate_project=project,
        )

    def _effective_level_without_crisis(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any],
                                        assets: list[Mapping[str, Any]], policy: Mapping[str, Any],
                                        manual_sac: bool = False) -> dict[str, Any]:
        claims = self._claims(cur, tenant, client, list(subject.get("claims_used") or []))
        industry, restricted = self._industry(cur, tenant, client)
        sac = self._client_context(cur, tenant, client)
        project = any(row.get("re_project_id") for row in claims)
        return compute_level(
            stored_level=subject.get("approval_level"),
            claims=claims,
            text=_text_of(subject),
            assets=assets,
            ai_disclosure_required=bool(subject.get("ai_disclosure_required")),
            sac_categories=sac,
            sac_terms=policy.get("content_approval.sac_terms"),
            manual_sac=manual_sac,
            restricted_industries=restricted,
            industry=industry,
            crisis_active=False,
            real_estate_project=project,
        )

    def _raise_stored(self, cur: Any, tenant: str, item_id: str, wanted: str) -> None:
        cur.execute(
            "SELECT approval_level FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, item_id),
        )
        row = cur.fetchone()
        current = row[0] if row else None
        if LEVEL_RANK.get(wanted, 0) > LEVEL_RANK.get(current or "", 0):
            cur.execute(
                "UPDATE content_items SET approval_level = %s, updated_at = NOW() WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (wanted, tenant, item_id),
            )

    def _checklist_ok(self, assets: list[Mapping[str, Any]]) -> bool:
        for asset in assets:
            if asset.get("origin") in {"ai_generated", "ai_edited"} and asset.get("review_passed") is not True:
                return False
            params = _params(asset)
            if _truthy(params.get("has_real_person")) and not str(asset.get("talent_release") or "").strip():
                return False
        return True

    def _gate_version(self, conn: Any, tenant: str, client: str, item_id: str, variant_id: str | None) -> None:
        if not compliance_enabled(self._environ):
            raise ApprovalError("content_compliance_disabled", 409)
        gate = content_compliance_gate(
            conn, tenant_id=tenant, client_id=client, item_id=item_id, variant_id=variant_id,
        )
        if not gate.get("allowed"):
            reason = str(gate.get("reason") or "compliance_not_pass")
            extra = {key: gate[key] for key in ("verdict", "variant_id") if key in gate}
            raise ApprovalError(reason, 409, **extra)

    def _open_cycle(self, cur: Any, tenant: str, item_id: str, variant_id: str | None) -> dict[str, Any] | None:
        if variant_id:
            cur.execute(
                """
                SELECT id::text FROM content_approvals
                WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid AND variant_id = %s::uuid
                  AND state = ANY(%s)
                """,
                (tenant, item_id, variant_id, list(OPEN_STATES)),
            )
        else:
            cur.execute(
                """
                SELECT id::text FROM content_approvals
                WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid AND variant_id IS NULL
                  AND state = ANY(%s)
                """,
                (tenant, item_id, list(OPEN_STATES)),
            )
        row = cur.fetchone()
        if row is None:
            return None
        return self._lock(cur, tenant, row[0])

    def _lock(self, cur: Any, tenant: str, approval_id: str) -> dict[str, Any]:
        cur.execute(
            """
            SELECT id::text, client_id::text, content_item_id::text, variant_id::text, level, state, stage,
                   fingerprint, submitted_by, editor_approver_id, am_approver_id, internal_approver_id,
                   client_approver_id, submitted_at, stage_due_at, total_due_at, reminders_sent,
                   calendar_snapshot, policy_snapshot, expedite_requested, expedite_confirmed_by,
                   expedite_fingerprint, approval_expires_at, approved_at, content_snapshot, level_reasons,
                   escalated_to, delegation_id::text, client_visible_at, reason, rejection_side
            FROM content_approvals
            WHERE tenant_id = %s::uuid AND id = %s::uuid
            FOR UPDATE
            """,
            (tenant, approval_id),
        )
        row = cur.fetchone()
        if row is None:
            raise ApprovalError("not_found", 404)
        keys = (
            "id", "client_id", "content_item_id", "variant_id", "level", "state", "stage", "fingerprint",
            "submitted_by", "editor_approver_id", "am_approver_id", "internal_approver_id", "client_approver_id",
            "submitted_at", "stage_due_at", "total_due_at", "reminders_sent", "calendar_snapshot",
            "policy_snapshot", "expedite_requested", "expedite_confirmed_by", "expedite_fingerprint",
            "approval_expires_at", "approved_at", "content_snapshot", "level_reasons", "escalated_to",
            "delegation_id", "client_visible_at", "reason", "rejection_side",
        )
        packed = dict(zip(keys, row))
        for key in ("reminders_sent", "calendar_snapshot", "policy_snapshot", "content_snapshot", "level_reasons"):
            if isinstance(packed.get(key), str):
                packed[key] = json.loads(packed[key] or "null")
        return packed

    def _invalidate(self, cur: Any, tenant: str, cycle: Mapping[str, Any], reason: str, actor: str | None) -> None:
        if cycle["state"] not in OPEN_STATES:
            return
        cur.execute(
            """
            UPDATE content_approvals
               SET state = 'DRAFT', stage = NULL, editor_approver_id = NULL, am_approver_id = NULL,
                   internal_approver_id = NULL, client_approver_id = NULL, client_visible_at = NULL,
                   approved_at = NULL, approval_expires_at = NULL, decision = NULL, invalidated_reason = %s,
                   expedite_confirmed_by = NULL, expedite_confirmed_at = NULL, expedite_fingerprint = NULL,
                   updated_at = NOW()
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (reason, tenant, cycle["id"]),
        )
        self._event(cur, tenant, cycle["client_id"], cycle["id"], "invalidated", actor, "system", {"reason": reason})

    def _refresh(self, cur: Any, conn: Any, tenant: str, cycle: dict[str, Any]) -> dict[str, Any]:
        subject, assets, ctx = self._load_subject(
            cur, tenant, cycle["client_id"], cycle["content_item_id"], cycle.get("variant_id"),
        )
        current = subject["fingerprint"]
        stale = current != cycle.get("fingerprint")
        if cycle["state"] in OPEN_STATES and cycle["state"] != "DRAFT" and stale:
            self._invalidate(cur, tenant, cycle, "fingerprint_changed", None)
            cycle = self._lock(cur, tenant, cycle["id"])
        elif cycle["state"] in {"PENDING_INTERNAL", "ESCALATED", "PENDING_CLIENT", "APPROVED"}:
            try:
                self._gate_version(conn, tenant, cycle["client_id"], cycle["content_item_id"], cycle.get("variant_id"))
            except ApprovalError as exc:
                if exc.code != "content_compliance_disabled":
                    self._invalidate(cur, tenant, cycle, exc.code, None)
                    cycle = self._lock(cur, tenant, cycle["id"])
        now = _now(self._clock)
        if cycle["state"] == "APPROVED" and cycle.get("approval_expires_at") and now >= cycle["approval_expires_at"]:
            self._invalidate(cur, tenant, cycle, "approval_expired", None)
            cycle = self._lock(cur, tenant, cycle["id"])
        cycle["fingerprint_now"] = current
        cycle["subject"] = subject
        cycle["assets"] = assets
        cycle["policy"] = ctx["policy"]
        return cycle

    def _expire_if_due(self, cur: Any, tenant: str, cycle: dict[str, Any]) -> dict[str, Any]:
        now = _now(self._clock)
        due = cycle.get("total_due_at")
        if cycle["state"] in {"PENDING_INTERNAL", "ESCALATED", "PENDING_CLIENT"} and due and now >= due:
            cur.execute(
                """
                UPDATE content_approvals SET state = 'EXPIRED', updated_at = NOW()
                WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (tenant, cycle["id"]),
            )
            self._event(cur, tenant, cycle["client_id"], cycle["id"], "expired", None, "system", {})
            cycle = self._lock(cur, tenant, cycle["id"])
        return cycle

    def _view(self, cycle: Mapping[str, Any], *, portal: bool = False) -> dict[str, Any]:
        snapshot = cycle.get("content_snapshot") or {}
        body = {
            "id": cycle["id"],
            "client_id": cycle["client_id"],
            "content_item_id": cycle["content_item_id"],
            "variant_id": cycle.get("variant_id"),
            "level": cycle["level"],
            "state": cycle["state"],
            "stage": cycle.get("stage"),
            "fingerprint": cycle.get("fingerprint"),
            "stage_due_at": None if not cycle.get("stage_due_at") else cycle["stage_due_at"].isoformat(),
            "total_due_at": None if not cycle.get("total_due_at") else cycle["total_due_at"].isoformat(),
            "expedited": bool(cycle.get("expedite_confirmed_by")),
            "level_reasons": cycle.get("level_reasons") or [],
        }
        if portal:
            body["caption"] = snapshot.get("caption")
            body["hashtags"] = snapshot.get("hashtags") or []
            body["cta"] = snapshot.get("cta")
            body["assets"] = [
                {"id": asset.get("id"), "mime": asset.get("mime"), "sha256": asset.get("content_sha256")}
                for asset in snapshot.get("assets") or []
            ]
            body["responsibilities"] = ["giá", "pháp lý dự án", "tiến độ", "ưu đãi"]
            return body
        body.update({
            "submitted_by": cycle.get("submitted_by"),
            "editor_approver_id": cycle.get("editor_approver_id"),
            "am_approver_id": cycle.get("am_approver_id"),
            "internal_approver_id": cycle.get("internal_approver_id"),
            "reason": cycle.get("reason"),
            "rejection_side": cycle.get("rejection_side"),
            "snapshot": snapshot,
        })
        return body

    def _delegation_ok(self, cur: Any, tenant: str, client: str, approver: str, subject: Mapping[str, Any],
                       claims: list[Mapping[str, Any]], now: datetime) -> str | None:
        template_id = subject.get("template_id")
        if not template_id:
            return None
        cur.execute(
            """
            SELECT content_hash, invalidated_at FROM content_template_approvals
            WHERE tenant_id = %s::uuid AND template_id = %s::uuid AND invalidated_at IS NULL
            """,
            (tenant, template_id),
        )
        approved = cur.fetchone()
        if approved is None:
            return None
        cur.execute(
            """
            SELECT caption, script, hashtags, cta, claims_used, format, channel
            FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid AND is_template
            """,
            (tenant, template_id),
        )
        template = cur.fetchone()
        if template is None:
            return None
        current_hash = template_hash({
            "caption": template[0], "script": template[1], "hashtags": template[2], "cta": template[3],
            "claims_used": template[4], "format": template[5], "channel": template[6],
        })
        if current_hash != approved[0]:
            cur.execute(
                """
                UPDATE content_template_approvals SET invalidated_at = NOW()
                WHERE tenant_id = %s::uuid AND template_id = %s::uuid AND invalidated_at IS NULL
                """,
                (tenant, template_id),
            )
            return None
        claim_ids = {str(row["id"]) for row in claims}
        text = _text_of(subject)
        facts = extract_facts(text)
        cur.execute(
            """
            SELECT id::text, delegate_user_ids, template_ids, kb_claim_ids, evidence_sha256, template_hashes,
                   valid_from, valid_to, status
            FROM client_delegations
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND status = 'active'
            """,
            (tenant, client),
        )
        for row in cur.fetchall():
            delegates = row[1] if isinstance(row[1], list) else json.loads(row[1] or "[]")
            templates = [str(item) for item in (row[2] if isinstance(row[2], list) else json.loads(row[2] or "[]"))]
            allowed_claims = {str(item) for item in (row[3] if isinstance(row[3], list) else json.loads(row[3] or "[]"))}
            hashes = row[5] if isinstance(row[5], dict) else json.loads(row[5] or "{}")
            if not str(row[4] or "").strip():
                continue
            if approver not in {str(item) for item in delegates}:
                continue
            if not (row[6] <= now <= row[7]):
                continue
            if str(template_id) not in templates:
                continue
            if hashes.get(str(template_id)) != current_hash:
                continue
            if not claim_ids or not claim_ids <= allowed_claims:
                continue
            if (any(fact.get("kind") in {"money", "percent"} for fact in facts) or PROMO_WORDS.search(text)) and not claim_ids:
                continue
            return row[0]
        return None

    def _has_client_approver(self, cur: Any, client: str) -> bool:
        cur.execute(
            "SELECT 1 FROM portal_client_users WHERE client_id = %s::uuid AND role = 'approver' AND active IS TRUE LIMIT 1",
            (client,),
        )
        return cur.fetchone() is not None

    def _active_delegation(self, cur: Any, tenant: str, client: str, now: datetime) -> bool:
        cur.execute(
            """
            SELECT 1 FROM client_delegations
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND status = 'active'
              AND valid_from <= %s AND valid_to >= %s AND evidence_sha256 IS NOT NULL
            LIMIT 1
            """,
            (tenant, client, now, now),
        )
        return cur.fetchone() is not None

    def _shadow(self, cur: Any, tenant: str, client: str, cycle: Mapping[str, Any], subject: Mapping[str, Any],
                level_info: Mapping[str, Any], policy: Mapping[str, Any]) -> dict[str, Any]:
        checks: dict[str, Any] = {}
        template_ok = False
        if subject.get("template_id"):
            cur.execute(
                """
                SELECT content_hash FROM content_template_approvals
                WHERE tenant_id = %s::uuid AND template_id = %s::uuid AND invalidated_at IS NULL
                """,
                (tenant, subject["template_id"]),
            )
            row = cur.fetchone()
            template_ok = row is not None
        checks["compliance_and_template"] = {"pass": template_ok, "reason": None if template_ok else "template_unapproved"}
        price = "price_or_promo_claim" in level_info.get("reasons", []) or "claim_type_unknown" in level_info.get("reasons", [])
        checks["no_price_claim"] = {"pass": not price, "reason": "price_or_promo_claim" if price else None}
        visual = any(reason in level_info.get("reasons", []) for reason in ("real_person", "photoreal_ai"))
        checks["no_real_person_or_photoreal"] = {"pass": not visual, "reason": "visual" if visual else None}
        sac = any(reason in level_info.get("reasons", []) for reason in ("sac_category", "sac_dictionary", "manual_sac", "restricted_industry"))
        checks["no_sac_or_restricted"] = {"pass": not sac, "reason": "sac_or_restricted" if sac else None}
        threshold = policy.get("content_approval.ca1_dedup.max_similarity")
        nearest = None
        similarity = None
        if threshold is None or isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
            checks["dedup"] = {"pass": False, "reason": "dedup_threshold_unset"}
        else:
            cur.execute(
                """
                SELECT id::text, caption FROM content_items
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id <> %s::uuid
                  AND created_at >= %s
                """,
                (tenant, client, subject.get("id") if not cycle.get("variant_id") else cycle["content_item_id"],
                 _now(self._clock) - timedelta(days=14)),
            )
            best = 0.0
            for item_id, caption in cur.fetchall():
                score = text_shingle_jaccard(str(subject.get("caption") or ""), str(caption or ""))
                if score >= best:
                    best = score
                    nearest = item_id
            similarity = best
            checks["dedup"] = {"pass": best <= float(threshold), "reason": None if best <= float(threshold) else "too_similar"}
        checks["trust_score"] = {"pass": False, "reason": "not_evaluated"}
        would = all(item.get("pass") for key, item in checks.items() if key != "trust_score") and checks["trust_score"]["reason"] == "not_evaluated"
        # Shadow never treats an unevaluated trust score as a pass for would_auto of a real auto path.
        # would_auto records whether every evaluated shadow condition passed. Trust stays not_evaluated.
        would = all(checks[key]["pass"] for key in ("compliance_and_template", "no_price_claim", "no_real_person_or_photoreal", "no_sac_or_restricted", "dedup"))
        cur.execute(
            """
            INSERT INTO content_auto_approvals
                (tenant_id, content_item_id, checks, ruleset_version, nearest_content_id, similarity,
                 client_id, variant_id, approval_id, mode, would_auto)
            VALUES (%s::uuid, %s::uuid, %s::jsonb, %s, %s::uuid, %s, %s::uuid, %s::uuid, %s::uuid, 'shadow', %s)
            """,
            (tenant, cycle["content_item_id"], json.dumps(checks), RULESET, nearest, similarity,
             client, cycle.get("variant_id"), cycle["id"], would),
        )
        return {"would_auto": would, "checks": checks, "mode": "shadow"}

    def submit(self, tenant: str, client: str, actor: str, item_id: str, *, variant_id: str | None = None,
               manual_sac: bool = False, expedite: bool = False, expedite_reason: str | None = None) -> dict[str, Any]:
        require_approval(self._environ)
        if not compliance_enabled(self._environ):
            raise ApprovalError("content_compliance_disabled", 409)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content_calendar:manage")
                self._client_context(cur, tenant, client)
                subject, assets, ctx = self._load_subject(cur, tenant, client, item_id, variant_id)
                self._gate_version(conn, tenant, client, item_id, variant_id)
                if not self._checklist_ok(assets):
                    raise ApprovalError("checklist_incomplete", 409)
                planned = subject.get("planned_at")
                now = _now(self._clock)
                if planned is None or planned <= now:
                    raise ApprovalError("planned_at_required", 409)
                policy_raw = load_approval_policy(cur, tenant, client)
                policy = validate_approval_policy(policy_raw)
                level_info = self._effective_level(cur, tenant, client, subject, assets, policy_raw, manual_sac)
                level = level_info["level"]
                if level in {"CA2", "CA3"} and not str(subject.get("created_by") or "").strip():
                    raise ApprovalError("creator_unknown", 409)
                stored_info = self._effective_level_without_crisis(
                    cur, tenant, client, subject, assets, policy_raw, manual_sac,
                )
                if LEVEL_RANK[stored_info["level"]] > LEVEL_RANK.get(subject.get("approval_level") or "", 0):
                    self._raise_stored(cur, tenant, item_id, stored_info["level"])
                cycle = self._open_cycle(cur, tenant, item_id, variant_id)
                if cycle and cycle["state"] not in {"DRAFT", "REJECTED", "EXPIRED"}:
                    if cycle["state"] != "DRAFT":
                        raise ApprovalError("cycle_open", 409)
                calendar_snap = None
                policy_snap = {
                    "internal": policy["internal"], "client": policy["client"], "total": policy["total"],
                    "lead": policy["lead"], "ttl": policy["ttl"], "reminder_pcts": policy["reminder_pcts"],
                    "backup_approver_ids": policy["backup_approver_ids"],
                }
                stage_due = None
                total_due = None
                if level == "CA3":
                    calendar = self._require_calendar(cur, tenant)
                    calendar_snap = calendar
                    if not self._has_client_approver(cur, client) and not self._active_delegation(cur, tenant, client, now):
                        raise ApprovalError("client_approver_missing", 409)
                    expedited = bool(cycle and cycle.get("expedite_confirmed_by") and cycle.get("expedite_fingerprint") == subject["fingerprint"])
                    if expedite and not expedited:
                        raise ApprovalError("expedite_unconfirmed", 409)
                    if expedited:
                        if planned <= now:
                            raise ApprovalError("planned_at_passed", 409)
                        remaining = self._hours_between(now, planned, calendar)
                        if remaining <= 0:
                            raise ApprovalError("no_business_hours_before_publish", 409)
                        total_due = planned
                        internal_share = remaining * (float(policy["internal"]) / float(policy["total"]))
                        stage_due = self._add_hours(now, internal_share, calendar)
                        if stage_due > planned:
                            stage_due = planned
                    else:
                        earliest = earliest_publish_at(now, float(policy["lead"]), **self._biz(calendar))
                        if planned < earliest:
                            raise ApprovalError("lead_time_short", 409, earliest_valid_at=earliest.isoformat())
                        stage_due = self._add_hours(now, float(policy["internal"]), calendar)
                        total_due = self._add_hours(now, float(policy["total"]), calendar)
                snapshot = {
                    "caption": subject.get("caption"), "script": subject.get("script"),
                    "hashtags": subject.get("hashtags") or [], "cta": subject.get("cta"),
                    "claims_used": subject.get("claims_used") or [], "channel": subject.get("channel"),
                    "format": subject.get("format"), "planned_at": None if planned is None else planned.isoformat(),
                    "assets": [
                        {"id": asset.get("id"), "mime": asset.get("mime"), "content_sha256": asset.get("content_sha256"),
                         "storage_ref": asset.get("storage_ref")}
                        for asset in assets
                    ],
                    "ai_disclosure_required": bool(subject.get("ai_disclosure_required")),
                }
                if cycle and cycle["state"] == "DRAFT":
                    cur.execute(
                        """
                        UPDATE content_approvals
                           SET level = %s, state = 'PENDING_INTERNAL', stage = 'internal', fingerprint = %s,
                               content_snapshot = %s::jsonb, submitted_by = %s, submitted_at = %s,
                               stage_due_at = %s, total_due_at = %s, calendar_snapshot = %s::jsonb,
                               policy_snapshot = %s::jsonb, level_reasons = %s::jsonb, reminders_sent = '[]'::jsonb,
                               editor_approver_id = NULL, am_approver_id = NULL, internal_approver_id = NULL,
                               client_approver_id = NULL, client_visible_at = NULL, decision = NULL,
                               invalidated_reason = NULL, updated_at = NOW()
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        """,
                        (level, subject["fingerprint"], json.dumps(snapshot, default=str), actor, now,
                         stage_due, total_due, json.dumps(calendar_snap, default=str) if calendar_snap else None,
                         json.dumps(policy_snap), json.dumps(level_info["reasons"]), tenant, cycle["id"]),
                    )
                    approval_id = cycle["id"]
                else:
                    approval_id = str(uuid.uuid4())
                    cur.execute(
                        """
                        INSERT INTO content_approvals (
                            id, tenant_id, client_id, content_item_id, variant_id, level, state, stage,
                            fingerprint, content_snapshot, submitted_by, submitted_at, stage_due_at, total_due_at,
                            calendar_snapshot, policy_snapshot, level_reasons
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, 'PENDING_INTERNAL', 'internal',
                            %s, %s::jsonb, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb
                        )
                        """,
                        (approval_id, tenant, client, item_id, variant_id, level, subject["fingerprint"],
                         json.dumps(snapshot, default=str), actor, now, stage_due, total_due,
                         json.dumps(calendar_snap, default=str) if calendar_snap else None,
                         json.dumps(policy_snap), json.dumps(level_info["reasons"])),
                    )
                self._event(cur, tenant, client, approval_id, "submitted", actor, "staff", {"level": level})
                shadow = None
                locked = self._lock(cur, tenant, approval_id)
                if level == "CA1":
                    shadow = self._shadow(cur, tenant, client, locked, subject, level_info, policy_raw)
                self._audit(cur, tenant, actor, "content_approval.submit", approval_id, {"level": level})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        view = self.detail(tenant, client, actor, approval_id)
        if shadow is not None:
            view["shadow"] = shadow
        return view

    def detail(self, tenant: str, client: str, actor: str, approval_id: str) -> dict[str, Any]:
        require_approval(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                caps = self._caps(cur, tenant, actor)
                if not caps:
                    raise ApprovalError("forbidden", 403)
                cycle = self._lock(cur, tenant, approval_id)
                if cycle["client_id"] != client:
                    raise ApprovalError("not_found", 404)
                cycle = self._refresh(cur, conn, tenant, cycle)
                cycle = self._expire_if_due(cur, tenant, cycle)
                cur.execute(
                    """
                    SELECT event_type, actor_id, payload, created_at
                    FROM content_approval_events
                    WHERE tenant_id = %s::uuid AND approval_id = %s::uuid
                    ORDER BY created_at
                    """,
                    (tenant, approval_id),
                )
                history = [
                    {"event_type": row[0], "actor_id": row[1], "payload": row[2],
                     "created_at": row[3].isoformat()}
                    for row in cur.fetchall()
                ]
                shadow = None
                cur.execute(
                    """
                    SELECT would_auto, checks FROM content_auto_approvals
                    WHERE tenant_id = %s::uuid AND approval_id = %s::uuid AND mode = 'shadow'
                    ORDER BY decided_at DESC LIMIT 1
                    """,
                    (tenant, approval_id),
                )
                row = cur.fetchone()
                if row:
                    shadow = {"would_auto": row[0], "checks": row[1], "mode": "shadow"}
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        view = self._view(cycle)
        view["history"] = history
        view["shadow"] = shadow
        view["crisis_active"] = False
        return view

    def queue(self, tenant: str, actor: str, *, client_id: str | None = None, level: str | None = None) -> list[dict[str, Any]]:
        require_approval(self._environ)
        conn = self._connect()
        rows_out: list[dict[str, Any]] = []
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client_id)
                if not self._caps(cur, tenant, actor):
                    raise ApprovalError("forbidden", 403)
                cur.execute(
                    """
                    SELECT id::text, client_id::text FROM content_approvals
                    WHERE tenant_id = %s::uuid
                      AND (%s::text IS NULL OR client_id = %s::uuid)
                      AND (%s::text IS NULL OR level = %s)
                      AND state = ANY(%s)
                    ORDER BY total_due_at NULLS LAST, submitted_at
                    """,
                    (tenant, client_id, client_id, level, level, list(OPEN_STATES)),
                )
                found = cur.fetchall()
                for approval_id, row_client in found:
                    cycle = self._lock(cur, tenant, approval_id)
                    cycle = self._refresh(cur, conn, tenant, cycle)
                    cycle = self._expire_if_due(cur, tenant, cycle)
                    view = self._view(cycle)
                    if cycle.get("submitted_at") and cycle.get("total_due_at") and cycle.get("calendar_snapshot"):
                        try:
                            used = self._hours_between(cycle["submitted_at"], _now(self._clock), cycle["calendar_snapshot"])
                            span = self._hours_between(cycle["submitted_at"], cycle["total_due_at"], cycle["calendar_snapshot"])
                            view["sla_used_pct"] = 0 if span <= 0 else round(100.0 * used / span, 1)
                        except ApprovalError:
                            view["sla_used_pct"] = None
                    rows_out.append(view)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return rows_out

    def decide(self, tenant: str, client: str, actor: str, approval_id: str, *, decision: str,
               cycle_id: str, fingerprint: str, reason: str | None = None, kind: str = "staff") -> dict[str, Any]:
        require_approval(self._environ)
        if not compliance_enabled(self._environ):
            raise ApprovalError("content_compliance_disabled", 409)
        if cycle_id != approval_id:
            raise ApprovalError("cycle_mismatch", 409)
        if decision not in {"approved", "rejected"}:
            raise ApprovalError("decision_invalid")
        if decision == "rejected" and not str(reason or "").strip():
            raise ApprovalError("reason_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                if kind == "client":
                    self._portal_approver(cur, actor, client)
                cycle = self._lock(cur, tenant, approval_id)
                if cycle["client_id"] != client:
                    raise ApprovalError("not_found", 404)
                if kind == "client" and (cycle["state"] != "PENDING_CLIENT" or cycle.get("client_visible_at") is None):
                    raise ApprovalError("not_found", 404)
                cycle = self._refresh(cur, conn, tenant, cycle)
                cycle = self._expire_if_due(cur, tenant, cycle)
                if cycle["state"] == "EXPIRED":
                    raise ApprovalError("expired", 409)
                if cycle.get("fingerprint") != fingerprint or cycle.get("fingerprint_now") != fingerprint:
                    raise ApprovalError("fingerprint_mismatch", 409)
                if cycle["state"] == "DRAFT":
                    raise ApprovalError("approval_invalidated", 409)
                self._gate_version(conn, tenant, client, cycle["content_item_id"], cycle.get("variant_id"))
                if self._crisis_active(cur, tenant, client) and cycle["level"] != "CA3":
                    # Effective level is CA3 during crisis; an open lower cycle was invalidated on enable.
                    pass
                subject = cycle["subject"]
                creator = str(subject.get("created_by") or "")
                now = _now(self._clock)
                if kind == "staff":
                    caps = self._caps(cur, tenant, actor)
                    self._apply_staff_decision(cur, tenant, client, actor, caps, cycle, subject, creator, decision, reason, now)
                else:
                    self._apply_client_decision(cur, tenant, client, actor, cycle, decision, reason, now)
                updated = self._lock(cur, tenant, approval_id)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        if kind == "client":
            return self.portal_detail(tenant, client, actor, approval_id)
        return self.detail(tenant, client, actor, approval_id)

    def _approval_expiry(self, cycle: Mapping[str, Any], subject: Mapping[str, Any], now: datetime) -> datetime | None:
        policy = cycle.get("policy_snapshot") or {}
        ttl = policy.get("ttl")
        planned = subject.get("planned_at")
        if ttl:
            return now + timedelta(hours=float(ttl))
        return planned

    def _apply_staff_decision(self, cur: Any, tenant: str, client: str, actor: str, caps: set[str],
                              cycle: dict[str, Any], subject: Mapping[str, Any], creator: str,
                              decision: str, reason: str | None, now: datetime) -> None:
        level = cycle["level"]
        if self._crisis_active(cur, tenant, client):
            level = "CA3"
        if level == "CA1":
            if "content:approve_ca1" not in caps:
                raise ApprovalError("forbidden", 403)
            if cycle["state"] not in {"PENDING_INTERNAL", "ESCALATED"}:
                if cycle["state"] == "APPROVED" and decision == "approved":
                    return
                raise ApprovalError("state_invalid", 409)
            if decision == "rejected":
                self._reject(cur, tenant, cycle, actor, "internal", reason or "")
            else:
                self._approve(cur, tenant, cycle, subject, actor, now, "internal")
            self._record_shadow_outcome(cur, tenant, cycle, decision, subject)
            return
        if creator and actor == creator:
            raise ApprovalError("creator_cannot_approve", 403)
        if level == "CA2":
            if cycle["state"] not in {"PENDING_INTERNAL", "ESCALATED"}:
                if cycle["state"] == "APPROVED" and decision == "approved":
                    return
                raise ApprovalError("state_invalid", 409)
            if decision == "rejected":
                if "content:approve_ca2_editor" not in caps and "content:approve_ca2_am" not in caps:
                    raise ApprovalError("forbidden", 403)
                self._reject(cur, tenant, cycle, actor, "internal", reason or "")
                return
            signed_editor = cycle.get("editor_approver_id")
            signed_am = cycle.get("am_approver_id")
            if actor in {signed_editor, signed_am}:
                return
            took = False
            if "content:approve_ca2_editor" in caps and not signed_editor:
                cur.execute(
                    "UPDATE content_approvals SET editor_approver_id = %s, updated_at = NOW() WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (actor, tenant, cycle["id"]),
                )
                signed_editor = actor
                took = True
            elif "content:approve_ca2_am" in caps and not signed_am:
                cur.execute(
                    "UPDATE content_approvals SET am_approver_id = %s, updated_at = NOW() WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (actor, tenant, cycle["id"]),
                )
                signed_am = actor
                took = True
            if not took:
                raise ApprovalError("forbidden", 403)
            self._event(cur, tenant, client, cycle["id"], "ca2_signed", actor, "staff", {})
            if signed_editor and signed_am and signed_editor != signed_am:
                self._approve(cur, tenant, cycle, subject, actor, now, "internal")
            return
        # CA3 internal
        if "content:approve_ca3" not in caps:
            raise ApprovalError("forbidden", 403)
        if cycle["state"] not in {"PENDING_INTERNAL", "ESCALATED"}:
            if cycle.get("internal_approver_id") == actor and decision == "approved":
                return
            raise ApprovalError("state_invalid", 409)
        if cycle["state"] == "ESCALATED" and cycle.get("escalated_to") and cycle.get("escalated_to") != actor:
            if "content:approve_ca3" not in caps:
                raise ApprovalError("forbidden", 403)
        if decision == "rejected":
            self._reject(cur, tenant, cycle, actor, "internal", reason or "")
            return
        claims = self._claims(cur, tenant, client, list(subject.get("claims_used") or []))
        delegation_id = self._delegation_ok(cur, tenant, client, actor, subject, claims, now)
        if delegation_id:
            cur.execute(
                """
                UPDATE content_approvals
                   SET internal_approver_id = %s, delegation_id = %s::uuid, stage = 'delegated',
                       updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (actor, delegation_id, tenant, cycle["id"]),
            )
            self._approve(cur, tenant, cycle, subject, actor, now, "delegated")
            return
        policy = cycle.get("policy_snapshot") or {}
        calendar = cycle.get("calendar_snapshot") or self._require_calendar(cur, tenant)
        if cycle.get("expedite_confirmed_by"):
            client_due = cycle.get("total_due_at")
        else:
            client_due = self._add_hours(now, float(policy.get("client") or 24), calendar)
            total_due = cycle.get("total_due_at")
            if total_due and client_due > total_due:
                client_due = total_due
        cur.execute(
            """
            UPDATE content_approvals
               SET state = 'PENDING_CLIENT', stage = 'client', internal_approver_id = %s,
                   client_visible_at = %s, stage_due_at = %s, updated_at = NOW()
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (actor, now, client_due, tenant, cycle["id"]),
        )
        self._event(cur, tenant, client, cycle["id"], "internal_approved", actor, "staff", {})

    def _apply_client_decision(self, cur: Any, tenant: str, client: str, actor: str, cycle: dict[str, Any],
                               decision: str, reason: str | None, now: datetime) -> None:
        if decision == "rejected":
            self._reject(cur, tenant, cycle, actor, "client", reason or "")
            return
        if cycle.get("client_approver_id") == actor and cycle["state"] == "APPROVED":
            return
        # Recheck delegation revocation does not apply: client is signing.
        cur.execute(
            "UPDATE content_approvals SET client_approver_id = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (actor, tenant, cycle["id"]),
        )
        self._approve(cur, tenant, cycle, cycle["subject"], actor, now, "client")

    def _approve(self, cur: Any, tenant: str, cycle: Mapping[str, Any], subject: Mapping[str, Any],
                 actor: str, now: datetime, stage: str) -> None:
        expires = self._approval_expiry(cycle, subject, now)
        cur.execute(
            """
            UPDATE content_approvals
               SET state = 'APPROVED', stage = %s, decision = 'approved', approved_at = %s,
                   approval_expires_at = %s, updated_at = NOW()
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (stage, now, expires, tenant, cycle["id"]),
        )
        self._event(cur, tenant, cycle["client_id"], cycle["id"], "approved", actor, "staff" if stage != "client" else "client", {"stage": stage})

    def _reject(self, cur: Any, tenant: str, cycle: Mapping[str, Any], actor: str, side: str, reason: str) -> None:
        cur.execute(
            """
            UPDATE content_approvals
               SET state = 'REJECTED', decision = 'rejected', reason = %s, rejection_side = %s, updated_at = NOW()
             WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (reason, side, tenant, cycle["id"]),
        )
        self._event(cur, tenant, cycle["client_id"], cycle["id"], "rejected", actor, "client" if side == "client" else "staff", {"side": side})

    def _record_shadow_outcome(self, cur: Any, tenant: str, cycle: Mapping[str, Any], decision: str,
                               subject: Mapping[str, Any]) -> None:
        snapshot = cycle.get("content_snapshot") or {}
        if decision == "rejected":
            outcome = "rejected"
        elif (snapshot.get("caption") or "") == (subject.get("caption") or ""):
            outcome = "approved_verbatim"
        else:
            outcome = "edited"
        cur.execute(
            """
            UPDATE content_auto_approvals SET human_outcome = %s
            WHERE tenant_id = %s::uuid AND approval_id = %s::uuid AND mode = 'shadow'
            """,
            (outcome, tenant, cycle["id"]),
        )

    def raise_level(self, tenant: str, client: str, actor: str, item_id: str, level: str, reason: str) -> dict[str, Any]:
        require_approval(self._environ)
        if level not in LEVEL_RANK or not str(reason or "").strip():
            raise ApprovalError("reason_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content_calendar:manage")
                cur.execute(
                    "SELECT approval_level FROM content_items WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid",
                    (tenant, client, item_id),
                )
                row = cur.fetchone()
                if row is None:
                    raise ApprovalError("item_not_found", 404)
                if LEVEL_RANK[level] < LEVEL_RANK.get(row[0] or "CA1", 1) or (
                    row[0] and LEVEL_RANK[level] < LEVEL_RANK[row[0]]
                ):
                    raise ApprovalError("level_cannot_lower", 409)
                if LEVEL_RANK[level] <= LEVEL_RANK.get(row[0] or "", 0):
                    raise ApprovalError("level_cannot_lower", 409)
                self._raise_stored(cur, tenant, item_id, level)
                self._audit(cur, tenant, actor, "content_approval.raise_level", item_id, {"level": level, "reason": reason})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": item_id, "approval_level": level}

    def request_expedite(self, tenant: str, client: str, actor: str, item_id: str, reason: str,
                         variant_id: str | None = None) -> dict[str, Any]:
        require_approval(self._environ)
        if not str(reason or "").strip():
            raise ApprovalError("reason_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content_calendar:manage")
                subject, _assets, _ctx = self._load_subject(cur, tenant, client, item_id, variant_id)
                cycle = self._open_cycle(cur, tenant, item_id, variant_id)
                if cycle is None:
                    approval_id = str(uuid.uuid4())
                    cur.execute(
                        """
                        INSERT INTO content_approvals (
                            id, tenant_id, client_id, content_item_id, variant_id, level, state,
                            fingerprint, expedite_requested, expedite_reason, submitted_by
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s::uuid, 'CA3', 'DRAFT',
                            %s, true, %s, %s
                        )
                        """,
                        (approval_id, tenant, client, item_id, variant_id, subject["fingerprint"], reason, actor),
                    )
                else:
                    approval_id = cycle["id"]
                    cur.execute(
                        """
                        UPDATE content_approvals
                           SET expedite_requested = true, expedite_reason = %s, submitted_by = COALESCE(submitted_by, %s),
                               fingerprint = %s, updated_at = NOW()
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        """,
                        (reason, actor, subject["fingerprint"], tenant, approval_id),
                    )
                self._event(cur, tenant, client, approval_id, "expedite_requested", actor, "staff", {})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": approval_id, "expedite_requested": True}

    def confirm_expedite(self, tenant: str, client: str, actor: str, approval_id: str, reason: str) -> dict[str, Any]:
        require_approval(self._environ)
        if not compliance_enabled(self._environ):
            raise ApprovalError("content_compliance_disabled", 409)
        text = str(reason or "").strip()
        if len(text) < 10:
            raise ApprovalError("reason_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content:expedite_ca3")
                cycle = self._lock(cur, tenant, approval_id)
                cycle = self._refresh(cur, conn, tenant, cycle)
                subject = cycle["subject"]
                creator = str(subject.get("created_by") or "")
                submitter = str(cycle.get("submitted_by") or "")
                if actor in {creator, submitter}:
                    raise ApprovalError("expedite_actor_forbidden", 403)
                self._gate_version(conn, tenant, cycle["client_id"], cycle["content_item_id"], cycle.get("variant_id"))
                if not self._checklist_ok(cycle["assets"]):
                    raise ApprovalError("checklist_incomplete", 409)
                if subject.get("ai_disclosure_required") and not subject.get("ai_disclosure_required"):
                    raise ApprovalError("ai_disclosure_missing", 409)
                planned = subject.get("planned_at")
                now = _now(self._clock)
                if planned is None or planned <= now:
                    raise ApprovalError("planned_at_passed", 409)
                calendar = self._require_calendar(cur, tenant)
                if self._hours_between(now, planned, calendar) <= 0:
                    raise ApprovalError("no_business_hours_before_publish", 409)
                self._audit(cur, tenant, actor, "content_approval.expedite", approval_id, {"reason": text}, required=True)
                cur.execute(
                    """
                    UPDATE content_approvals
                       SET expedite_confirmed_by = %s, expedite_confirmed_at = %s, expedite_confirm_reason = %s,
                           expedite_fingerprint = %s, updated_at = NOW()
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (actor, now, text, subject["fingerprint"], tenant, approval_id),
                )
                self._event(cur, tenant, client, approval_id, "expedite_confirmed", actor, "staff", {})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": approval_id, "expedited": True}

    def export_package(self, tenant: str, client: str, actor: str, approval_id: str) -> dict[str, Any]:
        require_approval(self._environ)
        if not compliance_enabled(self._environ):
            raise ApprovalError("content_compliance_disabled", 409)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content_calendar:manage")
                cycle = self._lock(cur, tenant, approval_id)
                cycle = self._refresh(cur, conn, tenant, cycle)
                if self._crisis_active(cur, tenant, client):
                    raise ApprovalError("crisis_mode_active", 409)
                if cycle["state"] != "APPROVED":
                    raise ApprovalError("not_approved", 409)
                self._gate_version(conn, tenant, client, cycle["content_item_id"], cycle.get("variant_id"))
                subject = cycle["subject"]
                assets = []
                for asset in cycle["assets"]:
                    link = None
                    if self._signer is not None:
                        link = dict(self._signer(tenant, client, asset["id"]))
                    assets.append({
                        "id": asset.get("id"),
                        "mime": asset.get("mime"),
                        "sha256": asset.get("content_sha256"),
                        "download": link,
                    })
                package = {
                    "caption": subject.get("caption"),
                    "hashtags": subject.get("hashtags") or [],
                    "cta": subject.get("cta"),
                    "script": subject.get("script"),
                    "channel": subject.get("channel"),
                    "format": subject.get("format"),
                    "planned_at": None if subject.get("planned_at") is None else subject["planned_at"].isoformat(),
                    "level": cycle["level"],
                    "approval_id": cycle["id"],
                    "assets": assets,
                    "ai_disclosure": "Bật nhãn AI content khi đăng" if subject.get("ai_disclosure_required") else None,
                    "illustration_note": "ảnh minh họa" if "real_estate_ai" in (cycle.get("level_reasons") or []) else None,
                }
                cur.execute(
                    "UPDATE content_approvals SET exported_at = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (_now(self._clock), tenant, approval_id),
                )
                self._event(cur, tenant, client, approval_id, "exported", actor, "staff", {})
                self._audit(cur, tenant, actor, "content_approval.export", approval_id, {"approval_id": approval_id})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return package

    def save_calendar(self, tenant: str, actor: str, *, timezone_name: str, weekly_hours: Any,
                      confirmed_years: Any = None) -> dict[str, Any]:
        require_approval(self._environ)
        tz = valid_timezone(timezone_name)
        windows = normalize_weekly_hours(weekly_hours)
        stored = {key: [[start.strftime("%H:%M"), end.strftime("%H:%M")] for start, end in slots] for key, slots in windows.items() if slots}
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_cap(cur, tenant, actor, "content_calendar_hours:manage")
                years = confirmed_years if isinstance(confirmed_years, list) else []
                cur.execute("SELECT id::text FROM business_calendars WHERE tenant_id = %s::uuid", (tenant,))
                row = cur.fetchone()
                now = _now(self._clock)
                if row is None:
                    cur.execute(
                        """
                        INSERT INTO business_calendars
                            (tenant_id, timezone, weekly_hours, configured_at, configured_by, confirmed_years)
                        VALUES (%s::uuid, %s, %s::jsonb, %s, %s, %s::jsonb)
                        """,
                        (tenant, tz, json.dumps(stored), now, actor, json.dumps(years)),
                    )
                else:
                    cur.execute(
                        """
                        UPDATE business_calendars
                           SET timezone = %s, weekly_hours = %s::jsonb, configured_at = %s, configured_by = %s,
                               confirmed_years = %s::jsonb, updated_at = NOW()
                         WHERE tenant_id = %s::uuid
                        """,
                        (tz, json.dumps(stored), now, actor, json.dumps(years), tenant),
                    )
                self._audit(cur, tenant, actor, "content_approval.calendar", tenant, {"timezone": tz})
            conn.commit()
        except BusinessTimeError as exc:
            conn.rollback()
            raise ApprovalError(exc.code, 400) from exc
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return self.get_calendar(tenant, actor)

    def get_calendar(self, tenant: str, actor: str) -> dict[str, Any]:
        require_approval(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_cap(cur, tenant, actor, "content_calendar_hours:manage")
                calendar = self._calendar(cur, tenant)
            conn.commit()
        finally:
            conn.close()
        if not calendar_configured(calendar):
            return {"configured": False, "message": "Chưa cấu hình giờ làm việc", "owner": "admin_tenant"}
        return {"configured": True, **(calendar or {})}

    def add_holiday(self, tenant: str, actor: str, holiday_date: str, label: str) -> dict[str, Any]:
        require_approval(self._environ)
        if not str(label or "").strip():
            raise ApprovalError("label_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_cap(cur, tenant, actor, "content_calendar_hours:manage")
                calendar = self._calendar(cur, tenant)
                if calendar is None:
                    raise ApprovalError("business_calendar_unconfigured", 409)
                cur.execute(
                    """
                    INSERT INTO business_holidays (tenant_id, calendar_id, holiday_date, label)
                    VALUES (%s::uuid, %s::uuid, %s::date, %s)
                    ON CONFLICT (calendar_id, holiday_date) DO UPDATE SET label = EXCLUDED.label
                    """,
                    (tenant, calendar["id"], holiday_date, label),
                )
                self._audit(cur, tenant, actor, "content_approval.holiday", holiday_date, {"label": label})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"date": holiday_date, "label": label}

    def delete_holiday(self, tenant: str, actor: str, holiday_date: str) -> dict[str, Any]:
        require_approval(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_cap(cur, tenant, actor, "content_calendar_hours:manage")
                cur.execute(
                    "DELETE FROM business_holidays WHERE tenant_id = %s::uuid AND holiday_date = %s::date",
                    (tenant, holiday_date),
                )
                self._audit(cur, tenant, actor, "content_approval.holiday_delete", holiday_date, {})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"deleted": holiday_date}

    def save_delegation(self, tenant: str, actor: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        require_approval(self._environ)
        required = ("client_id", "delegate_user_ids", "template_ids", "kb_claim_ids", "evidence_ref",
                    "evidence_sha256", "signed_by_name", "signed_at", "valid_from", "valid_to", "template_hashes")
        for key in required:
            if payload.get(key) in (None, "", []):
                raise ApprovalError("delegation_incomplete")
        if not re.fullmatch(r"[0-9a-fA-F]{64}", str(payload.get("evidence_sha256"))):
            raise ApprovalError("evidence_sha256_invalid")
        conn = self._connect()
        row_id = str(uuid.uuid4())
        try:
            with conn.cursor() as cur:
                client = str(payload["client_id"])
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content_delegation:manage")
                cur.execute(
                    """
                    INSERT INTO client_delegations (
                        id, tenant_id, client_id, delegate_user_ids, template_ids, kb_claim_ids,
                        evidence_ref, evidence_sha256, template_hashes, signed_by_name, signed_at,
                        valid_from, valid_to, status
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::jsonb, %s::jsonb, %s::jsonb,
                        %s, %s, %s::jsonb, %s, %s, %s, %s, 'active'
                    )
                    """,
                    (row_id, tenant, client, json.dumps(payload["delegate_user_ids"]),
                     json.dumps(payload["template_ids"]), json.dumps(payload["kb_claim_ids"]),
                     payload["evidence_ref"], payload["evidence_sha256"], json.dumps(payload["template_hashes"]),
                     payload["signed_by_name"], payload["signed_at"], payload["valid_from"], payload["valid_to"]),
                )
                self._audit(cur, tenant, actor, "content_approval.delegation", row_id, {"client_id": client})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": row_id, "status": "active"}

    def revoke_delegation(self, tenant: str, actor: str, delegation_id: str, reason: str) -> dict[str, Any]:
        require_approval(self._environ)
        if not str(reason or "").strip():
            raise ApprovalError("reason_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_cap(cur, tenant, actor, "content_delegation:manage")
                cur.execute(
                    """
                    UPDATE client_delegations
                       SET status = 'revoked', revoked_by = %s, revoked_at = %s, revoke_reason = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid AND status = 'active'
                    """,
                    (actor, _now(self._clock), reason, tenant, delegation_id),
                )
                if cur.rowcount != 1:
                    raise ApprovalError("not_found", 404)
                self._audit(cur, tenant, actor, "content_approval.delegation_revoke", delegation_id, {"reason": reason})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": delegation_id, "status": "revoked"}

    def enable_crisis(self, tenant: str, client: str, actor: str, reason: str) -> dict[str, Any]:
        require_approval(self._environ)
        if not str(reason or "").strip():
            raise ApprovalError("reason_required")
        conn = self._connect()
        exported: list[dict[str, Any]] = []
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content:crisis_mode")
                cur.execute(
                    """
                    INSERT INTO content_crisis_events (tenant_id, client_id, action, reason, actor_id)
                    VALUES (%s::uuid, %s::uuid, 'enable', %s, %s)
                    """,
                    (tenant, client, reason, actor),
                )
                cur.execute(
                    """
                    SELECT id::text FROM content_approvals
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND state = ANY(%s)
                    """,
                    (tenant, client, list(OPEN_STATES)),
                )
                for (approval_id,) in cur.fetchall():
                    cycle = self._lock(cur, tenant, approval_id)
                    if cycle["state"] != "DRAFT":
                        self._invalidate(cur, tenant, cycle, "crisis_mode", actor)
                cur.execute(
                    """
                    SELECT id::text, content_item_id::text, exported_at
                    FROM content_approvals
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND exported_at IS NOT NULL
                    """,
                    (tenant, client),
                )
                exported = [
                    {"approval_id": row[0], "content_item_id": row[1], "exported_at": row[2].isoformat()}
                    for row in cur.fetchall()
                ]
                self._audit(cur, tenant, actor, "content_approval.crisis_enable", client, {"reason": reason})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"client_id": client, "crisis_active": True, "exported_before": exported}

    def reopen_crisis(self, tenant: str, client: str, actor: str, reason: str) -> dict[str, Any]:
        require_approval(self._environ)
        if not str(reason or "").strip():
            raise ApprovalError("reason_required")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content:approve_ca3")
                if not self._crisis_active(cur, tenant, client):
                    raise ApprovalError("crisis_mode_inactive", 409)
                cur.execute(
                    """
                    INSERT INTO content_crisis_events (tenant_id, client_id, action, reason, actor_id)
                    VALUES (%s::uuid, %s::uuid, 'reopen', %s, %s)
                    """,
                    (tenant, client, reason, actor),
                )
                self._audit(cur, tenant, actor, "content_approval.crisis_reopen", client, {"reason": reason})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"client_id": client, "crisis_active": False}

    def approve_template(self, tenant: str, client: str, actor: str, template_id: str) -> dict[str, Any]:
        require_approval(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._require_cap(cur, tenant, actor, "content:approve_ca3")
                cur.execute(
                    """
                    SELECT created_by, caption, script, hashtags, cta, claims_used, format, channel, is_template
                    FROM content_items
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid
                    """,
                    (tenant, client, template_id),
                )
                row = cur.fetchone()
                if row is None or not row[8]:
                    raise ApprovalError("not_found", 404)
                if str(row[0] or "") == actor:
                    raise ApprovalError("creator_cannot_approve", 403)
                digest = template_hash({
                    "caption": row[1], "script": row[2], "hashtags": row[3], "cta": row[4],
                    "claims_used": row[5], "format": row[6], "channel": row[7],
                })
                cur.execute(
                    """
                    UPDATE content_template_approvals SET invalidated_at = NOW()
                    WHERE tenant_id = %s::uuid AND template_id = %s::uuid AND invalidated_at IS NULL
                    """,
                    (tenant, template_id),
                )
                cur.execute(
                    """
                    INSERT INTO content_template_approvals
                        (tenant_id, client_id, template_id, content_hash, approved_by)
                    VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s)
                    """,
                    (tenant, client, template_id, digest, actor),
                )
                self._audit(cur, tenant, actor, "content_approval.template", template_id, {"hash": digest})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"template_id": template_id, "approved": True}

    def portal_list(self, tenant: str, client: str, actor: str) -> list[dict[str, Any]]:
        require_approval(self._environ)
        conn = self._connect()
        out = []
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._portal_approver(cur, actor, client)
                cur.execute(
                    """
                    SELECT id::text FROM content_approvals
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                      AND client_visible_at IS NOT NULL
                      AND state IN ('PENDING_CLIENT', 'APPROVED', 'REJECTED', 'EXPIRED')
                    ORDER BY client_visible_at DESC
                    """,
                    (tenant, client),
                )
                ids = [row[0] for row in cur.fetchall()]
                for approval_id in ids:
                    cycle = self._lock(cur, tenant, approval_id)
                    if cycle.get("client_visible_at") is None:
                        continue
                    if cycle["state"] == "APPROVED" and cycle.get("stage") == "delegated":
                        continue
                    if cycle["state"] == "REJECTED" and cycle.get("rejection_side") == "internal":
                        continue
                    cycle = self._refresh(cur, conn, tenant, cycle)
                    if cycle["state"] == "DRAFT":
                        continue
                    out.append(self._view(cycle, portal=True))
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return out

    def portal_detail(self, tenant: str, client: str, actor: str, approval_id: str) -> dict[str, Any]:
        require_approval(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._portal_approver(cur, actor, client)
                cycle = self._lock(cur, tenant, approval_id)
                if cycle["client_id"] != client or cycle.get("client_visible_at") is None:
                    raise ApprovalError("not_found", 404)
                if cycle["state"] in {"DRAFT", "PENDING_INTERNAL", "ESCALATED"}:
                    raise ApprovalError("not_found", 404)
                if cycle["state"] == "REJECTED" and cycle.get("rejection_side") == "internal":
                    raise ApprovalError("not_found", 404)
                if cycle["state"] == "APPROVED" and cycle.get("stage") == "delegated" and not cycle.get("client_approver_id"):
                    raise ApprovalError("not_found", 404)
                cycle = self._refresh(cur, conn, tenant, cycle)
                if cycle.get("client_visible_at") is None or cycle["state"] == "DRAFT":
                    raise ApprovalError("not_found", 404)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return self._view(cycle, portal=True)

    def worker_tenant(self, tenant: str) -> dict[str, Any]:
        if not approval_enabled(self._environ):
            return {"ran": False, "reason": "content_approval_disabled"}
        conn = self._connect()
        actions = []
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                cur.execute(
                    """
                    SELECT id::text, client_id::text FROM content_approvals
                    WHERE tenant_id = %s::uuid AND state IN ('PENDING_INTERNAL', 'ESCALATED', 'PENDING_CLIENT')
                    """,
                    (tenant,),
                )
                rows = cur.fetchall()
                now = _now(self._clock)
                for approval_id, client in rows:
                    self._scope(cur, tenant, client)
                    cycle = self._lock(cur, tenant, approval_id)
                    cycle = self._refresh(cur, conn, tenant, cycle)
                    if cycle["state"] not in {"PENDING_INTERNAL", "ESCALATED", "PENDING_CLIENT"}:
                        continue
                    calendar = cycle.get("calendar_snapshot")
                    if not calendar:
                        continue
                    start = cycle.get("submitted_at")
                    due = cycle.get("stage_due_at")
                    total = cycle.get("total_due_at")
                    if total and now >= total:
                        cur.execute(
                            "UPDATE content_approvals SET state = 'EXPIRED', updated_at = NOW() WHERE tenant_id = %s::uuid AND id = %s::uuid",
                            (tenant, approval_id),
                        )
                        self._event(cur, tenant, client, approval_id, "expired", None, "worker", {})
                        actions.append(("expired", approval_id))
                        continue
                    if not start or not due:
                        continue
                    span = self._hours_between(start if cycle["state"] != "PENDING_CLIENT" else (cycle.get("client_visible_at") or start), due, calendar)
                    used = self._hours_between(start if cycle["state"] != "PENDING_CLIENT" else (cycle.get("client_visible_at") or start), now, calendar)
                    sent = list(cycle.get("reminders_sent") or [])
                    step = "client" if cycle["state"] == "PENDING_CLIENT" else "internal"
                    pcts = (cycle.get("policy_snapshot") or {}).get("reminder_pcts") or [50, 80]
                    if span > 0:
                        for pct in pcts:
                            mark = f"{step}:{int(pct)}"
                            if used + 1e-9 >= span * (float(pct) / 100.0) and mark not in sent:
                                sent.append(mark)
                                actions.append(("remind", approval_id, mark))
                    if cycle["state"] in {"PENDING_INTERNAL", "ESCALATED"} and now >= due and cycle["state"] != "ESCALATED":
                        backup = self._pick_backup(cur, tenant, cycle)
                        cur.execute(
                            """
                            UPDATE content_approvals
                               SET state = 'ESCALATED', escalated_to = %s, updated_at = NOW()
                             WHERE tenant_id = %s::uuid AND id = %s::uuid
                            """,
                            (backup, tenant, approval_id),
                        )
                        self._event(cur, tenant, client, approval_id, "escalated", None, "worker", {"backup": backup})
                        actions.append(("escalated", approval_id))
                    if cycle["state"] == "PENDING_CLIENT" and due and now >= due:
                        mark = "client:overdue"
                        if mark not in sent:
                            sent.append(mark)
                            actions.append(("client_overdue", approval_id))
                    cur.execute(
                        "UPDATE content_approvals SET reminders_sent = %s::jsonb WHERE tenant_id = %s::uuid AND id = %s::uuid",
                        (json.dumps(sent), tenant, approval_id),
                    )
            conn.commit()
            # Notifications after commit, still no external send.
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                for action in actions:
                    if action[0] == "remind":
                        self._notify(conn, tenant, action[1], action[2].split(":")[0], action[2], "approver", "Nhắc duyệt nội dung.")
                    elif action[0] == "escalated":
                        self._notify(conn, tenant, action[1], "internal", "escalated", "admin_tenant", "Chu kỳ duyệt nội dung đã chuyển cấp.")
                    elif action[0] == "client_overdue":
                        self._notify(conn, tenant, action[1], "client", "overdue", "account_manager", "Khách chưa duyệt nội dung đúng hạn.")
                    elif action[0] == "expired":
                        self._notify(conn, tenant, action[1], "total", "expired", "editor", "Chu kỳ duyệt nội dung đã hết hạn.")
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"ran": True, "actions": len(actions)}

    def _pick_backup(self, cur: Any, tenant: str, cycle: Mapping[str, Any]) -> str | None:
        policy = cycle.get("policy_snapshot") or {}
        backups = policy.get("backup_approver_ids") or []
        # policy snapshot at submit may omit backups; read live tenant/client policy
        live = load_approval_policy(cur, tenant, cycle["client_id"])
        backups = live.get("content_approval.backup_approver_ids") or backups
        creator = None
        cur.execute(
            "SELECT created_by FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, cycle["content_item_id"]),
        )
        row = cur.fetchone()
        creator = str(row[0] or "") if row else ""
        for user_ref in backups:
            if str(user_ref) == creator:
                continue
            if "content:approve_ca3" in self._caps(cur, tenant, str(user_ref)):
                return str(user_ref)
        return None
