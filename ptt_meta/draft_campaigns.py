"""GĐ3 D11: draft campaigns (campaign -> ad set -> ad, always PAUSED) and creative upload, behind
PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED (default OFF). Spec v2.6 FR-10.1, 10.3, 10.4, 10.15, AC-19.

Flow:
1. create_draft_request: refuse any non-PAUSED status in the request (draft_gateway.find_non_paused); validate the
   template, names, budget (positive, under the resolved new-campaign threshold when one is set), targeting and the
   creative (belongs to the client of the caller's tenant, status approved); the ad account must belong to that
   client. special_ad_categories are always sent and decided by the FR-10.22 rule, never by the requester.
2. Pre-flight (run_preflight with load_trusted, save_check into meta_preflight_checks): not run / unreadable / BLOCK
   -> E_PREFLIGHT_BLOCK with the rule_ids, no CR, no transport. WARN -> the CR needs a person.
3. One ChangeRequest (action create_draft, change_type create_campaign, three items with placeholder ids), then the
   D5 policy at the create stage. Approval is D6; kill switch D3 and breakers D4 apply as for any CR.
4. execute_draft_change_request (reached from executor.execute_change_request when the flag is on): flags, K0-K5,
   breaker, quota and token are checked again; creative -> campaign -> ad set -> ad through DraftGateway (status
   scan, WriteQuotaGate, read back), each with its own meta_call_key; ids go to meta_response.draft (merge only);
   the ad is linked in meta_ad_creative_links (link_source campaign_write). A failure part-way leaves what was created
   PAUSED and the CR PARTIAL / FAILED with the ids; a timeout / 5xx is unknown and never retried. Nothing is deleted,
   archived or activated (activation is a separate R3 CR, FR-10.9).

creative_submissions and meta_ad_creative_links have no tenant_id and no RLS: every query joins clients and filters
clients.tenant_id on the caller's tenant (with the strict legacy RLS set on the transaction). No LLM, no network.
"""
from __future__ import annotations

import hashlib
import os
import re
import stat
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import PurePosixPath
from typing import Any, Callable, Mapping, Sequence

from ptt_meta.ads_ops import build_create_campaign_payload, get_launch_template, validate_launch_payload
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.change_requests import ChangeItem, ChangeRequestError, create_change_request
from ptt_meta.draft_gateway import (
    E_DRAFT_DISABLED,
    E_STATUS_NOT_PAUSED,
    PAUSED,
    DraftGateway,
    draft_campaigns_enabled,
    find_non_paused,
)

ACTION = "create_draft"
CHANGE_TYPE = "create_campaign"
STEPS = ("creative", "campaign", "adset", "ad")
OBJECT_STEPS = ("campaign", "adset", "ad")
ROOT_ENV = "PTT_META_CREATIVE_UPLOAD_ROOT"
MAX_BYTES_ENV = "PTT_META_CREATIVE_UPLOAD_MAX_BYTES"
# Proposal: a safe read limit until a size limit is approved (Meta's own image limit is larger).
DEFAULT_MAX_BYTES = 8 * 1024 * 1024
DRAFT_ACTOR = "system:draft_executor"
SAC_COUNTRY_CATEGORIES = frozenset({"HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES"})
SPEC_FIELDS = frozenset({
    "idempotency_key", "client_id", "external_account_id", "template_id", "campaign_name", "adset_name", "ad_name",
    "daily_budget", "creative_submission_id", "countries", "age_min", "age_max", "landing_url", "primary_text",
    "headline", "keywords", "landing_probe", "status",
})
# The landing probe carries its HTTP code as http_status: any "status" key in a request must be "PAUSED".
E_PREFLIGHT_BLOCK = "E_PREFLIGHT_BLOCK"
E_REMOTE_URL = "creative_remote_url_unsupported"

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_COUNTRY = re.compile(r"^[A-Z]{2}$")
_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_MAGIC = ((b"\xff\xd8\xff", "jpeg"), (b"\x89PNG\r\n\x1a\n", "png"))


class DraftError(Exception):
    def __init__(self, code: str, detail: Any = None) -> None:
        super().__init__(code)
        self.code = code
        self.detail = detail


def _uuid(name: str, value: Any) -> str:
    text = str(value or "").strip()
    if not _UUID.fullmatch(text):
        raise DraftError(f"{name}_invalid")
    return text.lower()


def _audit(action: str, actor: str, tenant: str, ref: str, after: Mapping[str, Any], sink: AuditSink | None) -> None:
    record_audit(AuditEvent(action=action, actor=actor, object_ref=ref, tenant_id=tenant, after=dict(after)), sink)


# --- B1: the draft structure -------------------------------------------------------------------------------------


def validate_spec(spec: Mapping[str, Any], *, require_key: bool = True) -> list[str]:
    errors = [f"{k}_not_allowed" for k in sorted(set(spec) - SPEC_FIELDS)]
    if require_key and not str(spec.get("idempotency_key") or "").strip():
        errors.append("idempotency_key_required")
    if get_launch_template(str(spec.get("template_id") or "")) is None:
        errors.append("template_unknown")
    budget = spec.get("daily_budget")
    if isinstance(budget, bool) or not isinstance(budget, int) or budget <= 0:
        errors.append("daily_budget_invalid")
    for name in ("campaign_name", "adset_name", "ad_name"):
        if len(str(spec.get(name) or "")) > 400:
            errors.append(f"{name}_too_long")
    countries = spec.get("countries")
    if not isinstance(countries, list) or not countries or len(countries) > 25 or \
            not all(isinstance(c, str) and _COUNTRY.fullmatch(c) for c in countries):
        errors.append("targeting_countries_invalid")
    ages = [spec.get("age_min"), spec.get("age_max")]
    for name, value in zip(("age_min", "age_max"), ages):
        if value is not None and (isinstance(value, bool) or not isinstance(value, int) or not 13 <= value <= 65):
            errors.append(f"targeting_{name}_invalid")
    if all(isinstance(v, int) and not isinstance(v, bool) for v in ages) and ages[0] > ages[1]:
        errors.append("targeting_age_range_invalid")
    for name in ("landing_url", "primary_text", "headline"):
        if spec.get(name) is not None and not isinstance(spec.get(name), str):
            errors.append(f"{name}_invalid")
    if spec.get("keywords") is not None and not (isinstance(spec["keywords"], list)
                                                 and all(isinstance(k, str) for k in spec["keywords"])):
        errors.append("keywords_invalid")
    if spec.get("landing_probe") is not None and not isinstance(spec["landing_probe"], Mapping):
        errors.append("landing_probe_invalid")
    for name in ("client_id", "creative_submission_id"):
        if not _UUID.fullmatch(str(spec.get(name) or "")):
            errors.append(f"{name}_invalid")
    if budget is not None and not errors:
        payload = build_create_campaign_payload(
            client_id=str(spec.get("client_id") or ""), external_account_id=str(spec.get("external_account_id") or ""),
            template_id=str(spec.get("template_id") or ""), campaign_name=str(spec.get("campaign_name") or ""),
            adset_name=str(spec.get("adset_name") or ""), ad_name=str(spec.get("ad_name") or ""),
            daily_budget_vnd=int(budget), creative_submission_id=str(spec.get("creative_submission_id") or ""))
        errors.extend(validate_launch_payload(payload))
    return errors


def decide_sac(trusted: Any, countries: Sequence[str]) -> dict[str, Any]:
    """FR-10.22 decides the categories from the trusted client context; the requester never chooses them."""
    from ptt_meta.sac_audit import required_sac_decision
    from ptt_meta.sac_policy import default_policy

    if trusted is None or not getattr(trusted, "client_loaded", False):
        return {"status": "manual", "rule": "client_context_missing", "categories": []}
    decision = required_sac_decision(
        {"sac_categories": trusted.sac_categories or [], "advertiser_country": trusted.advertiser_country},
        {"countries": list(countries)}, default_policy())
    required = [str(c).upper() for c in decision.get("required") or []]
    categories = [] if required in ([], ["NONE"]) else required
    out = {"status": decision["status"], "rule": decision["rule"], "categories": categories}
    if set(categories) & SAC_COUNTRY_CATEGORIES:
        out["country"] = list(countries)
    return out


def build_draft_structure(spec: Mapping[str, Any], *, currency: str | None, sac: Mapping[str, Any]) -> dict[str, Any]:
    """campaign -> ad set -> ad from LAUNCH_TEMPLATES; status PAUSED at every level is set here, whatever the caller
    sent (and checked again by the gateway)."""
    template = get_launch_template(str(spec["template_id"]))
    assert template is not None
    targeting: dict[str, Any] = {"geo_locations": {"countries": list(spec["countries"])}}
    if spec.get("age_min") is not None:
        targeting["age_min"] = int(spec["age_min"])
    if spec.get("age_max") is not None:
        targeting["age_max"] = int(spec["age_max"])
    campaign: dict[str, Any] = {"name": str(spec["campaign_name"]), "objective": template["objective"],
                                "status": PAUSED, "special_ad_categories": list(sac.get("categories") or [])}
    if sac.get("country"):
        campaign["special_ad_category_country"] = list(sac["country"])
    return {
        "template_id": template["id"],
        "currency": currency,
        "campaign": campaign,
        "adset": {"name": str(spec["adset_name"]), "optimization_goal": template["optimization_goal"],
                  "billing_event": template["billing_event"], "daily_budget": int(spec["daily_budget"]),
                  "targeting": targeting, "status": PAUSED},
        "ad": {"name": str(spec["ad_name"]), "status": PAUSED,
               "creative": {"creative_submission_id": str(spec["creative_submission_id"]).lower(),
                            "landing_url": spec.get("landing_url"), "primary_text": spec.get("primary_text"),
                            "headline": spec.get("headline")}},
    }


def placeholder(key: str, level: str) -> str:
    return f"draft-{hashlib.sha256(key.encode('utf-8')).hexdigest()[:24]}-{level}"


# --- data: Postgres (strict tenant RLS + explicit tenant filter) or memory ----------------------------------------

ACCOUNT_SQL = """
SELECT a.id::text AS id, a.tenant_id::text AS tenant_id, a.client_id::text AS client_id, a.external_account_id,
       a.currency, a.timezone_name, a.status{token_columns}
FROM client_channel_accounts a
JOIN clients c ON c.id = a.client_id AND c.tenant_id = a.tenant_id
WHERE a.tenant_id = %(tenant_id)s::uuid AND c.tenant_id = %(tenant_id)s::uuid AND a.client_id = %(client_id)s::uuid
  AND a.channel = 'meta' AND a.external_account_id = %(account)s AND a.status = 'active'
LIMIT 1
"""
TOKEN_COLUMNS = ", a.token_scopes, a.access_token_encrypted, a.credential_ref, a.meta, a.token_status"
CREATIVE_SQL = """
SELECT s.id::text AS id, s.client_id::text AS client_id, s.status, s.title, s.asset_url, s.asset_type
FROM creative_submissions s
JOIN clients c ON c.id = s.client_id
WHERE c.tenant_id = %(tenant_id)s::uuid AND s.client_id = %(client_id)s::uuid AND s.id = %(id)s::uuid
"""
ACTIVE_LINK_SQL = """
SELECT l.id::text, l.creative_submission_id::text, l.external_creative_id
FROM meta_ad_creative_links l
JOIN clients c ON c.id = l.client_id
WHERE c.tenant_id = %(tenant_id)s::uuid AND l.client_id = %(client_id)s::uuid AND l.external_ad_id = %(ad_id)s
  AND l.is_active IS TRUE
"""
INSERT_LINK_SQL = """
INSERT INTO meta_ad_creative_links (client_id, creative_submission_id, external_ad_id, external_adset_id,
                                    external_campaign_id, external_creative_id, link_source, is_active, linked_by, note)
SELECT c.id, s.id, %(ad_id)s, %(adset_id)s, %(campaign_id)s, %(creative_ext_id)s, 'campaign_write', TRUE,
       %(actor)s, %(note)s
FROM clients c
JOIN creative_submissions s ON s.client_id = c.id
WHERE c.id = %(client_id)s::uuid AND c.tenant_id = %(tenant_id)s::uuid AND s.id = %(creative_id)s::uuid
  AND s.status = 'approved'
ON CONFLICT (client_id, external_ad_id) WHERE is_active IS TRUE DO NOTHING
RETURNING id::text
"""
LINKS_SQL = """
SELECT l.id::text, l.client_id::text, l.creative_submission_id::text, l.external_ad_id, l.external_adset_id,
       l.external_campaign_id, l.external_creative_id, l.link_source, l.is_active
FROM meta_ad_creative_links l
JOIN clients c ON c.id = l.client_id
WHERE c.tenant_id = %(tenant_id)s::uuid AND l.client_id = %(client_id)s::uuid
ORDER BY l.created_at, l.id
"""


def _rows(cur: Any) -> list[dict[str, Any]]:
    names = [c[0] for c in cur.description]
    return [dict(zip(names, r)) for r in cur.fetchall()]


class PgDraftData:
    """SQL on the CR unit's tenant transaction (strict legacy RLS on); pre-flight uses its own connection."""

    def __init__(self, connect: Callable[[], Any]) -> None:
        self.connect = connect

    @staticmethod
    def _cur(unit: Any) -> Any:
        from ptt_meta.cr_server_inputs import legacy_rls

        legacy_rls(unit.cur, unit.tenant)
        return unit.cur

    def account(self, unit: Any, client_id: str, account: str, *, with_token: bool = False) -> dict[str, Any] | None:
        cur = self._cur(unit)
        cur.execute(ACCOUNT_SQL.format(token_columns=TOKEN_COLUMNS if with_token else ""),
                    {"tenant_id": unit.tenant, "client_id": client_id, "account": account})
        rows = _rows(cur)
        return rows[0] if rows else None

    def creative(self, unit: Any, client_id: str, creative_id: str) -> dict[str, Any] | None:
        cur = self._cur(unit)
        cur.execute(CREATIVE_SQL, {"tenant_id": unit.tenant, "client_id": client_id, "id": creative_id})
        rows = _rows(cur)
        return rows[0] if rows else None

    def trusted(self, tenant_id: str, client_id: str) -> Any:
        from ptt_meta.preflight import load_trusted
        from ptt_meta.tenant_scope import tenant_context

        conn = self.connect()
        try:
            with tenant_context(tenant_id):
                found = load_trusted(conn, {"client_id": client_id})
            conn.rollback()
            return found
        finally:
            conn.close()

    def save_check(self, tenant_id: str, draft: Mapping[str, Any], result: Mapping[str, Any]) -> None:
        from ptt_meta.preflight import save_check
        from ptt_meta.tenant_scope import tenant_context

        conn = self.connect()
        try:
            with tenant_context(tenant_id):
                save_check(conn, dict(draft), dict(result))
            conn.commit()
        finally:
            conn.close()

    def link(self, unit: Any, **kw: Any) -> dict[str, Any]:
        """One active link per (client_id, external_ad_id) is enforced by idx_meta_ad_creative_links_active_ad: a
        concurrent insert loses ON CONFLICT and the re-read compares the creative. Never updates an existing link."""
        cur = self._cur(unit)
        params = {"tenant_id": unit.tenant, **kw}
        cur.execute(ACTIVE_LINK_SQL, params)
        found = _rows(cur)
        if not found:
            cur.execute(INSERT_LINK_SQL, params)
            inserted = cur.fetchone()
            if inserted is not None:
                return {"id": inserted[0], "created": True}
            cur.execute(ACTIVE_LINK_SQL, params)
            found = _rows(cur)
            if not found:
                raise DraftError("creative_not_found")
        row = found[0]
        if row["creative_submission_id"] != kw["creative_id"]:
            raise DraftError("creative_link_conflict", {"link_id": row["id"]})
        return {"id": row["id"], "created": False}

    def links(self, unit: Any, client_id: str) -> list[dict[str, Any]]:
        cur = self._cur(unit)
        cur.execute(LINKS_SQL, {"tenant_id": unit.tenant, "client_id": client_id})
        return _rows(cur)


@dataclass
class MemoryDraftData:
    """Same contract as PgDraftData for the tests without a database."""

    accounts: dict[tuple[str, str, str], dict[str, Any]] = field(default_factory=dict)
    creatives: dict[tuple[str, str, str], dict[str, Any]] = field(default_factory=dict)
    trusted_configs: dict[tuple[str, str], Any] = field(default_factory=dict)
    checks: list[dict[str, Any]] = field(default_factory=list)
    link_rows: list[dict[str, Any]] = field(default_factory=list)

    def account(self, unit: Any, client_id: str, account: str, *, with_token: bool = False) -> dict[str, Any] | None:
        row = self.accounts.get((unit.tenant, client_id, account))
        if row is None:
            return None
        hidden = ("token_scopes", "access_token_encrypted", "credential_ref", "meta", "token_status")
        return dict(row) if with_token else {k: v for k, v in row.items() if k not in hidden}

    def creative(self, unit: Any, client_id: str, creative_id: str) -> dict[str, Any] | None:
        row = self.creatives.get((unit.tenant, client_id, creative_id))
        return dict(row) if row else None

    def trusted(self, tenant_id: str, client_id: str) -> Any:
        from ptt_meta.preflight import TrustedConfig

        return self.trusted_configs.get((tenant_id, client_id), TrustedConfig(loaded=False))

    def save_check(self, tenant_id: str, draft: Mapping[str, Any], result: Mapping[str, Any]) -> None:
        if result.get("ran"):
            self.checks.append({"tenant_id": tenant_id, "client_id": draft.get("client_id"),
                                "object_ref": draft.get("object_ref"), "verdict": result.get("verdict")})

    def link(self, unit: Any, **kw: Any) -> dict[str, Any]:
        active = [r for r in self.link_rows if r["tenant_id"] == unit.tenant and r["client_id"] == kw["client_id"]
                  and r["external_ad_id"] == kw["ad_id"] and r["is_active"]]
        if active:
            if active[0]["creative_submission_id"] != kw["creative_id"]:
                raise DraftError("creative_link_conflict", {"link_id": active[0]["id"]})
            return {"id": active[0]["id"], "created": False}
        creative = self.creatives.get((unit.tenant, kw["client_id"], kw["creative_id"]))
        if creative is None or creative.get("status") != "approved":
            raise DraftError("creative_not_found")
        row = {"id": str(uuid.uuid4()), "tenant_id": unit.tenant, "client_id": kw["client_id"],
               "creative_submission_id": kw["creative_id"], "external_ad_id": kw["ad_id"],
               "external_adset_id": kw["adset_id"], "external_campaign_id": kw["campaign_id"],
               "external_creative_id": kw["creative_ext_id"], "link_source": "campaign_write", "is_active": True}
        self.link_rows.append(row)
        return {"id": row["id"], "created": True}

    def links(self, unit: Any, client_id: str) -> list[dict[str, Any]]:
        return [dict(r) for r in self.link_rows if r["tenant_id"] == unit.tenant and r["client_id"] == client_id]


def data_for(repo: Any, data: Any = None) -> Any:
    if data is not None:
        return data
    connect = getattr(repo, "_connect", None)
    if connect is None:
        raise DraftError("draft_data_required")
    return PgDraftData(connect)


# --- B6: creative file (no network) ------------------------------------------------------------------------------


@dataclass(frozen=True)
class CreativeFile:
    sha256: str
    size: int
    format: str
    content: bytes = field(repr=False)


def _max_bytes(environ: Mapping[str, str]) -> int:
    raw = str(environ.get(MAX_BYTES_ENV) or "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    return DEFAULT_MAX_BYTES


def read_creative_file(asset_url: Any, environ: Mapping[str, str] | None = None) -> CreativeFile:
    """Only a regular file under PTT_META_CREATIVE_UPLOAD_ROOT (realpath; no '..', no absolute path or symlink that
    leaves the root); http(s) URLs are not fetched (no SSRF); JPEG / PNG by magic bytes; size limit; sha256."""
    env = os.environ if environ is None else environ
    text = str(asset_url or "").strip()
    if not text:
        raise DraftError("creative_asset_missing")
    if "\x00" in text:
        raise DraftError("creative_path_invalid")
    if _SCHEME.match(text):
        scheme = text.split(":", 1)[0].lower()
        raise DraftError(E_REMOTE_URL if scheme in ("http", "https") else "creative_path_invalid")
    root = str(env.get(ROOT_ENV) or "").strip()
    if not root:
        raise DraftError("creative_upload_root_missing")
    root_real = os.path.realpath(root)
    if not os.path.isdir(root_real):
        raise DraftError("creative_upload_root_missing")
    if ".." in PurePosixPath(text.replace("\\", "/")).parts:
        raise DraftError("creative_path_invalid")
    candidate = text if os.path.isabs(text) else os.path.join(root_real, text)
    real = os.path.realpath(candidate)
    if os.path.commonpath([real, root_real]) != root_real or real == root_real:
        raise DraftError("creative_path_outside_root")
    try:
        info = os.stat(real)
    except OSError:
        raise DraftError("creative_file_missing") from None
    if not stat.S_ISREG(info.st_mode):
        raise DraftError("creative_not_regular_file")
    limit = _max_bytes(env)
    if info.st_size > limit:
        raise DraftError("creative_too_large")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(real, flags)
    with os.fdopen(fd, "rb") as handle:
        content = handle.read(limit + 1)
    if len(content) > limit:
        raise DraftError("creative_too_large")
    fmt = next((name for magic, name in _MAGIC if content.startswith(magic)), None)
    if fmt is None:
        raise DraftError("creative_format_unsupported")
    return CreativeFile(hashlib.sha256(content).hexdigest(), len(content), fmt, content)


def _approved_creative(data: Any, unit: Any, client_id: str, creative_id: str) -> dict[str, Any]:
    row = data.creative(unit, client_id, creative_id)
    if row is None:
        raise DraftError("creative_not_found")
    if str(row.get("status")) != "approved":
        raise DraftError("creative_not_approved")
    return row


def validate_creative_upload(repo: Any, data: Any = None, *, tenant_id: str, client_id: str,
                             creative_submission_id: str, environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """POST /creatives/upload: checks only (tenant, approved, file under the root, magic bytes, size, sha256). The
    upload to Meta happens in the executor through the gateway; the API never writes to Meta."""
    if not draft_campaigns_enabled(environ):
        raise DraftError(E_DRAFT_DISABLED)
    tenant = _uuid("tenant_id", tenant_id)
    client = _uuid("client_id", client_id)
    creative_id = _uuid("creative_submission_id", creative_submission_id)
    source = data_for(repo, data)
    with repo.unit(tenant) as unit:
        row = _approved_creative(source, unit, client, creative_id)
    found = read_creative_file(row.get("asset_url"), environ)
    return {"creative_submission_id": creative_id, "client_id": client, "sha256": found.sha256, "size": found.size,
            "format": found.format}


# --- B3: pre-flight ------------------------------------------------------------------------------------------------


def preflight_summary(result: Mapping[str, Any] | None) -> dict[str, Any]:
    result = result or {}
    checks = [{"rule_id": c.get("rule_id"), "verdict": c.get("verdict")}
              for c in result.get("checks") or [] if isinstance(c, Mapping)]
    return {"ran": bool(result.get("ran")), "verdict": result.get("verdict"),
            "ruleset_version": result.get("ruleset_version"), "checks": checks,
            "needs_approval": result.get("verdict") == "WARN"}


def blocked_rules(summary: Mapping[str, Any]) -> list[str]:
    if not summary.get("ran"):
        return ["PREFLIGHT_NOT_RUN"]
    if summary.get("verdict") not in ("PASS", "WARN", "BLOCK"):
        return ["PREFLIGHT_UNREADABLE"]
    return [str(c["rule_id"]) for c in summary.get("checks") or [] if c.get("verdict") == "BLOCK"]


def stored_preflight(row: Mapping[str, Any]) -> dict[str, Any] | None:
    """The server-side pre-flight of a create_draft CR (meta_response.preflight, written at creation)."""
    if str(row.get("action") or "") != ACTION:
        return None
    meta = row.get("meta_response") if isinstance(row.get("meta_response"), Mapping) else {}
    value = meta.get("preflight")
    return dict(value) if isinstance(value, Mapping) else {"ran": False}


def _preflight_draft(spec: Mapping[str, Any], structure: Mapping[str, Any], key: str) -> dict[str, Any]:
    campaign = structure["campaign"]
    draft = {
        "client_id": str(spec["client_id"]).lower(),
        "object_ref": f"draft:{key}",
        "text": " ".join(str(spec.get(k) or "") for k in ("primary_text", "headline")).strip(),
        "special_ad_categories": list(campaign.get("special_ad_categories") or []),
        "target_countries": list(spec.get("countries") or []),
        "landing_url": spec.get("landing_url"),
        "keywords": list(spec.get("keywords") or []),
    }
    if campaign.get("special_ad_category_country"):
        draft["special_ad_category_country"] = campaign["special_ad_category_country"]
    if spec.get("landing_probe") is not None:
        given = dict(spec["landing_probe"])
        given["status"] = given.pop("http_status", None)
        draft["landing_probe"] = given
    return draft


# --- B1-B4: create the request ------------------------------------------------------------------------------------


@dataclass(frozen=True)
class DraftCreateResult:
    ok: bool
    error: str | None = None
    cr_id: str | None = None
    status: str | None = None
    created: bool = False
    preflight: Mapping[str, Any] = field(default_factory=dict)
    rule_ids: tuple[str, ...] = ()
    fields: tuple[str, ...] = ()
    errors: tuple[str, ...] = ()
    decision_code: str | None = None

    def body(self) -> dict[str, Any]:
        out: dict[str, Any] = {"ok": self.ok}
        for name in ("error", "cr_id", "status", "decision_code"):
            if getattr(self, name) is not None:
                out[name] = getattr(self, name)
        if self.preflight:
            out["preflight"] = dict(self.preflight)
        if self.rule_ids:
            out["rule_ids"] = list(self.rule_ids)
        if self.fields:
            out["fields"] = list(self.fields)
        if self.errors:
            out["errors"] = list(self.errors)
        if self.ok and self.cr_id:
            out["created"] = self.created
        return out


def refuse_status(spec: Mapping[str, Any], *, tenant_id: str, actor: str, request_id: str | None,
                  audit_sink: AuditSink | None = None, prefix: str = "draft") -> DraftCreateResult | None:
    fields = find_non_paused(spec)
    if not fields:
        return None
    _audit(f"{prefix}.refused", actor, tenant_id, str(spec.get("idempotency_key") or "draft"),
           {"error": E_STATUS_NOT_PAUSED, "fields": fields, "request_id": request_id}, audit_sink)
    return DraftCreateResult(False, E_STATUS_NOT_PAUSED, fields=tuple(fields))


def _budget_cap(params: Any, budget: int, currency: str | None) -> str | None:
    raw = params.get("new_campaign.daily_budget_r4_threshold") if params is not None else None
    value = raw.get("value") if isinstance(raw, Mapping) else raw
    if value is None:
        return None
    cap_currency = raw.get("currency") if isinstance(raw, Mapping) else None
    if not cap_currency or not currency or cap_currency != currency:
        return "draft_budget_currency_mismatch"
    try:
        cap = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return "draft_budget_cap_invalid"
    return "draft_budget_over_cap" if Decimal(budget) > cap else None


def create_draft_request(
    repo: Any,
    data: Any = None,
    *,
    tenant_id: str,
    actor: str,
    spec: Mapping[str, Any],
    request_id: str | None = None,
    facts: Callable[[Mapping[str, Any], Sequence[Any]], Mapping[str, Any]] | Mapping[str, Any] | None = None,
    stores: Mapping[str, Any] | None = None,
    preflight_only: bool = False,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> DraftCreateResult:
    """Request -> pre-flight -> one create_draft ChangeRequest -> create-stage policy. Never calls a transport."""
    from ptt_meta.cr_server_inputs import lock_cr_row, merge_meta_response, run_policy_check_server
    from ptt_meta.policy_params import resolve_policy_params
    from ptt_meta.preflight import run_preflight

    if not draft_campaigns_enabled(environ):
        raise DraftError(E_DRAFT_DISABLED)
    tenant = _uuid("tenant_id", tenant_id)
    refused = refuse_status(spec, tenant_id=tenant, actor=actor, request_id=request_id, audit_sink=audit_sink)
    if refused is not None:
        return refused
    errors = validate_spec(spec, require_key=not preflight_only)
    if errors:
        return DraftCreateResult(False, "draft_invalid", errors=tuple(errors))
    source = data_for(repo, data)
    client = str(spec["client_id"]).lower()
    account_id = str(spec["external_account_id"]).strip()
    creative_id = str(spec["creative_submission_id"]).lower()
    key = str(spec.get("idempotency_key") or f"preflight:{uuid.uuid4().hex}").strip()
    with repo.unit(tenant) as unit:
        account = source.account(unit, client, account_id)
        if account is None:
            return DraftCreateResult(False, "ad_account_not_in_client")
        try:
            _approved_creative(source, unit, client, creative_id)
        except DraftError as exc:
            return DraftCreateResult(False, exc.code)
        params = resolve_policy_params(tenant_id=tenant, client_id=client, ad_account_id=account_id,
                                       playbook_code=None, documents=list(unit.active_policies()), environ=environ)
        existing = None if preflight_only else unit.find_by_key(key)
    trusted = source.trusted(tenant, client)
    sac = decide_sac(trusted, spec["countries"])
    structure = build_draft_structure(spec, currency=account.get("currency"), sac=sac)
    over = _budget_cap(params, int(spec["daily_budget"]), account.get("currency"))
    if over is not None:
        return DraftCreateResult(False, over)
    items = [ChangeItem("campaign", placeholder(key, "campaign"), None, structure["campaign"]),
             ChangeItem("adset", placeholder(key, "adset"), None, structure["adset"]),
             ChangeItem("ad", placeholder(key, "ad"), None, structure["ad"])]
    diff = {"draft": structure, "creative_submission_id": creative_id, "template_id": structure["template_id"],
            "sac_rule": sac.get("rule")}

    def make_cr() -> Any:
        return create_change_request(
            repo, tenant_id=tenant, client_id=client, submitted_by=actor, source="human", idempotency_key=key,
            items=items, action=ACTION, diff=diff, object_level="campaign", external_object_id=items[0].object_id,
            ad_account_id=account_id, currency=account.get("currency"), account_timezone=account.get("timezone_name"),
            environ=environ, audit_sink=audit_sink)

    if existing is not None:
        try:
            replay = make_cr()
        except ChangeRequestError as exc:
            return DraftCreateResult(False, exc.code)
        with repo.unit(tenant) as unit:
            row = lock_cr_row(unit, replay.change_request.id) or {}
        return DraftCreateResult(True, cr_id=replay.change_request.id, status=row.get("status"), created=False,
                                 preflight=stored_preflight(row) or {})
    pdraft = _preflight_draft(spec, structure, key)
    result = run_preflight(pdraft, trusted=trusted, now=now)
    summary = preflight_summary(result)
    source.save_check(tenant, pdraft, result)
    blocked = blocked_rules(summary)
    if blocked:
        _audit("draft.preflight_block", actor, tenant, f"draft:{key}",
               {"error": E_PREFLIGHT_BLOCK, "rule_ids": blocked, "request_id": request_id,
                "ruleset_version": summary.get("ruleset_version")}, audit_sink)
        return DraftCreateResult(False, E_PREFLIGHT_BLOCK, preflight=summary, rule_ids=tuple(blocked))
    if preflight_only:
        return DraftCreateResult(True, preflight=summary)
    try:
        created = make_cr()
    except ChangeRequestError as exc:
        return DraftCreateResult(False, exc.code)
    cr = created.change_request.id
    if not created.created:
        with repo.unit(tenant) as unit:
            row = lock_cr_row(unit, cr) or {}
        return DraftCreateResult(True, cr_id=cr, status=row.get("status"), preflight=stored_preflight(row) or {})
    with repo.unit(tenant) as unit:
        merge_meta_response(unit, cr, {"preflight": summary, "draft_request": {"request_id": request_id}})
        row = lock_cr_row(unit, cr) or {}
        given = dict(facts(row, []) if callable(facts) else (facts or {}))
    given["preflight"] = summary
    evaluation = run_policy_check_server(repo, tenant_id=tenant, cr_id=cr, fresh_facts=given, stores=stores,
                                         actor_id=actor, environ=environ, now=now)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr) or {}
    _audit("draft.created", actor, tenant, cr, {"status": row.get("status"), "request_id": request_id,
                                                "preflight": summary.get("verdict")}, audit_sink)
    return DraftCreateResult(True, cr_id=cr, status=row.get("status"), created=True, preflight=summary,
                             decision_code=getattr(evaluation, "decision_code", None))


def get_draft(repo: Any, *, tenant_id: str, cr_id: str) -> dict[str, Any] | None:
    from ptt_meta.cr_server_inputs import cr_items, lock_cr_row

    tenant = _uuid("tenant_id", tenant_id)
    cr = _uuid("cr_id", cr_id)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None or row.get("action") != ACTION:
            return None
        items = cr_items(unit, cr)
    meta = row.get("meta_response") if isinstance(row.get("meta_response"), Mapping) else {}
    execution = meta.get("execution") if isinstance(meta.get("execution"), Mapping) else {}
    diff = row.get("diff") if isinstance(row.get("diff"), Mapping) else {}
    return {
        "id": row["id"], "status": row["status"], "client_id": row.get("client_id"),
        "external_account_id": row.get("external_account_id"), "risk_level": row.get("risk_level"),
        "currency": row.get("currency"), "draft": diff.get("draft"), "preflight": meta.get("preflight"),
        "created": meta.get("draft"),
        "steps": {k: {"state": v.get("state"), "error": v.get("error"), "object_id": v.get("object_id")}
                  for k, v in (execution.get("items") or {}).items()},
        "items": [{"object_id": i.get("object_id"), "status": i.get("status")} for i in items],
        "created_at": row["created_at"].isoformat() if hasattr(row.get("created_at"), "isoformat") else row.get("created_at"),
    }


# --- B4/B5: execution ----------------------------------------------------------------------------------------------


def is_draft_cr(repo: Any, tenant_id: str, cr_id: str) -> bool:
    from ptt_meta.cr_server_inputs import lock_cr_row

    with repo.unit(tenant_id) as unit:
        row = lock_cr_row(unit, cr_id)
    return row is not None and str(row.get("action") or "") == ACTION


def _facts_for(provider: Any, row: Mapping[str, Any], items: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    from ptt_meta.executor import _facts

    out = dict(_facts(provider, row, items))
    out["preflight"] = stored_preflight(row)
    return out


def _token_for(data: Any, unit: Any, row: Mapping[str, Any], environ: Mapping[str, str] | None) -> str:
    """resolve_meta_write_token on the CR's ad account (must belong to the CR's client in this tenant)."""
    from ptt_meta.token_vault import WriteTokenError, resolve_meta_write_token

    account = data.account(unit, str(row.get("client_id") or ""), str(row.get("external_account_id") or ""),
                           with_token=True)
    if account is None:
        raise DraftError("ad_account_not_in_client")
    try:
        return resolve_meta_write_token(dict(account), purpose="draft_create", actor=DRAFT_ACTOR, environ=environ)
    except WriteTokenError as exc:
        raise DraftError(exc.code) from None


def execute_draft_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    gate: Any,
    draft_data: Any = None,
    fresh_facts: Any = None,
    kill_switch_store: Any = None,
    breaker_store: Any = None,
    worker_id: str | None = None,
    lease: timedelta | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> Any:
    from ptt_meta import executor as ex
    from ptt_meta.change_requests import transition_in_unit
    from ptt_meta.cr_server_inputs import cr_items, lock_cr_row
    from ptt_meta.workflow_port import as_utc

    ex.require_executor(environ)
    if not draft_campaigns_enabled(environ):
        raise DraftError(E_DRAFT_DISABLED)
    gateway = DraftGateway(gate, environ=environ, audit_sink=audit_sink)
    source = data_for(repo, draft_data)
    tenant = _uuid("tenant_id", tenant_id)
    cr = _uuid("cr_id", cr_id)
    worker = (worker_id or "").strip() or f"draft:{uuid.uuid4().hex}"
    lease = lease or ex.DEFAULT_LEASE
    moment = ex._server_now(now)
    stores = {"kill_switch_store": kill_switch_store if kill_switch_store is not None else gate.kill_switch_store,
              "breaker_store": breaker_store if breaker_store is not None else gate.breaker_store}
    states: list[str] = []
    token: str | None = None
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ex.ExecutorError("not_found")
        if str(row.get("action") or "") != ACTION:
            raise DraftError("not_a_draft")
        status = row["status"]
        if status in ex._REPLAY_STATES:
            return ex._stored(row, replayed=True)
        ex._pg_account_lock(unit, row)
        execution = ex._execution(row)
        cycle = int(execution.get("cycle") or 0) + 1
        if status == "ON_HOLD":
            since = ex._held_since(unit, cr)
            if since is not None and moment - as_utc("held_since", since) >= ex.HOLD_MAX_DURATION:
                key, _ = ex._unused_key(unit, cr, f"hold:{cr}:expired", cycle)
                transition_in_unit(unit, cr_id=cr, from_state="ON_HOLD", to_state="EXPIRED", idempotency_key=key,
                                   actor_id=ex.HOLD_ACTOR, reason="on_hold_expired")
                ex.cancel_timers_in_unit(unit, cr)
                ex._merge_execution(unit, cr, row, outcome="expired", outcome_reason="on_hold_expired",
                                    finished_at=moment.isoformat())
                return ex.ExecutionResult(cr, "EXPIRED", "expired", ("EXPIRED",), reason="on_hold_expired")
            items = cr_items(unit, cr)
            check = ex._pre_execute(unit, row, items, gate=gate, facts=_facts_for(fresh_facts, row, items),
                                    stores=stores, environ=environ, moment=moment)
            if not check.proceed:
                ex._merge_execution(unit, cr, row, hold={"reason": check.decision_code, "at": moment.isoformat(),
                                                         "evaluation_id": check.evaluation_id,
                                                         "reason_codes": list(check.reason_codes)})
                return ex.ExecutionResult(cr, "ON_HOLD", "on_hold", (), reason=check.decision_code,
                                          evaluation_id=check.evaluation_id, decision_code=check.decision_code)
            key, _ = ex._unused_key(unit, cr, f"hold:{cr}:scheduled", cycle)
            transition_in_unit(unit, cr_id=cr, from_state="ON_HOLD", to_state="SCHEDULED", idempotency_key=key,
                               actor_id=ex.HOLD_ACTOR, reason=check.decision_code)
            states.append("SCHEDULED")
            row = lock_cr_row(unit, cr) or row
            status = "SCHEDULED"
        if status not in ("SCHEDULED", "QUEUED", "EXECUTING"):
            return ex._stored(row, replayed=False)
        if status == "SCHEDULED":
            after = row.get("execute_after")
            if after is not None and as_utc("execute_after", after) > moment:
                return ex.ExecutionResult(cr, status, "not_due", tuple(states), retry_at=as_utc("execute_after", after))
            key, cycle = ex._unused_key(unit, cr, f"exec:{cr}:queued", cycle)
            transition_in_unit(unit, cr_id=cr, from_state="SCHEDULED", to_state="QUEUED", idempotency_key=key,
                               actor_id=ex.EXECUTOR_ACTOR, reason="execute_after_reached")
            ex._merge_execution(unit, cr, row, cycle=cycle, queued_at=moment.isoformat())
            states.append("QUEUED")
            status = "QUEUED"
    if status == "QUEUED":
        claimed, token = _claim(repo, source, tenant, cr, gate=gate, fresh_facts=fresh_facts, stores=stores,
                                worker=worker, lease=lease, environ=environ, moment=moment, audit_sink=audit_sink)
        states.extend(claimed.states)
        if claimed.status != "EXECUTING":
            return ex.ExecutionResult(claimed.cr_id, claimed.status, claimed.outcome, tuple(states), claimed.items,
                                      claimed.reason, evaluation_id=claimed.evaluation_id,
                                      decision_code=claimed.decision_code)
    result = _run(repo, source, gateway, tenant, cr, token=token, worker=worker, lease=lease, environ=environ,
                  moment=moment, audit_sink=audit_sink)
    return ex.ExecutionResult(result.cr_id, result.status, result.outcome, tuple(states) + result.states, result.items,
                              result.reason, result.retry_at, verify_required=result.verify_required,
                              replayed=result.replayed)


def _claim(repo: Any, data: Any, tenant: str, cr: str, *, gate: Any, fresh_facts: Any, stores: Mapping[str, Any],
           worker: str, lease: timedelta, environ: Mapping[str, str] | None, moment: datetime,
           audit_sink: AuditSink | None) -> tuple[Any, str | None]:
    from ptt_meta import executor as ex
    from ptt_meta.change_requests import transition_in_unit
    from ptt_meta.cr_server_inputs import cr_items, lock_cr_row, merge_meta_response

    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ex.ExecutorError("not_found")
        if row["status"] != "QUEUED":
            return ex._stored(row, replayed=False), None
        ex._pg_account_lock(unit, row)
        items = cr_items(unit, cr)
        execution = ex._execution(row)
        cycle = int(execution.get("cycle") or 1)
        check = ex._pre_execute(unit, row, items, gate=gate, facts=_facts_for(fresh_facts, row, items), stores=stores,
                                environ=environ, moment=moment)
        reason = None if check.proceed else check.decision_code
        token = None
        if reason is None:
            try:
                token = _token_for(data, unit, row, environ)
            except DraftError as exc:
                reason = exc.code
        if reason is not None:
            ex._hold(unit, row, cr, from_state="QUEUED", cycle=cycle, moment=moment, reason=reason,
                     detail={"reason_codes": list(check.reason_codes), "evaluation_id": check.evaluation_id},
                     blackout_end=ex._blackout_end(check.result, row, moment))
            ex._audit("change_request.on_hold", tenant, cr, {"status": "QUEUED"}, {"status": "ON_HOLD", "reason": reason},
                      audit_sink)
            return ex.ExecutionResult(cr, "ON_HOLD", "on_hold", ("ON_HOLD",), reason=reason,
                                      evaluation_id=check.evaluation_id, decision_code=check.decision_code), None
        key, cycle = ex._unused_key(unit, cr, f"exec:{cr}:executing", cycle)
        transition_in_unit(unit, cr_id=cr, from_state="QUEUED", to_state="EXECUTING", idempotency_key=key,
                           actor_id=ex.EXECUTOR_ACTOR, reason=check.decision_code)
        plan = {step: {"field": f"create_{step}", "meta_call_key": f"draft:{cr}:{step}:{cycle}", "state": "planned",
                       "attempts": 0} for step in STEPS}
        for item in items:
            ex._set_item_status(unit, cr, str(item["object_id"]), ex.ITEM_PENDING)
        current = ex._execution(row)
        current.update({"cycle": cycle, "owner": worker, "lease_until": (moment + lease).isoformat(),
                        "started_at": moment.isoformat(), "evaluation_id": check.evaluation_id,
                        "decision_code": check.decision_code, "items": plan})
        for stale in ("waiting", "hold", "outcome", "outcome_reason", "verify_required", "finished_at"):
            current.pop(stale, None)
        merge_meta_response(unit, cr, {"execution": current})
        ex._audit("change_request.executing", tenant, cr, {"status": "QUEUED"},
                  {"status": "EXECUTING", "cycle": cycle, "meta_call_keys": [plan[s]["meta_call_key"] for s in STEPS]},
                  audit_sink)
        return ex.ExecutionResult(cr, "EXECUTING", "executing", ("EXECUTING",), evaluation_id=check.evaluation_id,
                                  decision_code=check.decision_code), token


def _payload(step: str, draft: Mapping[str, Any], ids: Mapping[str, str], creative: Mapping[str, Any] | None,
             file: CreativeFile | None) -> dict[str, Any]:
    if step == "creative":
        assert creative is not None and file is not None
        return {"name": str(creative.get("title") or "creative"), "file_sha256": file.sha256,
                "file_format": file.format, "file_size": file.size, "file_bytes": file.content}
    body = dict(draft[step])
    body["status"] = PAUSED
    if step == "adset":
        body["campaign_id"] = ids["campaign"]
    if step == "ad":
        body["adset_id"] = ids["adset"]
        spec = dict(body.get("creative") or {})
        body["creative"] = {"creative_id": ids["creative"], "link_url": spec.get("landing_url"),
                            "message": spec.get("primary_text"), "title": spec.get("headline")}
    return body


def _record(repo: Any, tenant: str, cr: str, step: str, entry: Mapping[str, Any], item_status: str | None) -> None:
    from ptt_meta import executor as ex
    from ptt_meta.cr_server_inputs import lock_cr_row

    with repo.unit(tenant) as unit:
        current = lock_cr_row(unit, cr) or {}
        ex._merge_execution(unit, cr, current, items={step: dict(entry)})
        if item_status is not None and step in OBJECT_STEPS:
            ex._set_item_status(unit, cr, _placeholder_of(current, step), item_status)


def _placeholder_of(row: Mapping[str, Any], step: str) -> str:
    return str(row.get("external_object_id") or "").removesuffix("-campaign") + f"-{step}"


def _run(repo: Any, data: Any, gateway: DraftGateway, tenant: str, cr: str, *, token: str | None, worker: str,
         lease: timedelta, environ: Mapping[str, str] | None, moment: datetime, audit_sink: AuditSink | None) -> Any:
    from ptt_meta import executor as ex
    from ptt_meta.cr_server_inputs import lock_cr_row

    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ex.ExecutorError("not_found")
        if row["status"] != "EXECUTING":
            return ex._stored(row, replayed=row["status"] in ex._REPLAY_STATES)
        execution = ex._execution(row)
        if not ex._lease_ok(execution, worker, moment):
            return ex.ExecutionResult(cr, "EXECUTING", "busy")
        ex._pg_account_lock(unit, row)
        ex._merge_execution(unit, cr, row, owner=worker, lease_until=(moment + lease).isoformat())
        diff = row.get("diff") if isinstance(row.get("diff"), Mapping) else {}
        creative_row = None
        stop: tuple[str, str] | None = None
        if token is None:
            try:
                token = _token_for(data, unit, row, environ)
            except DraftError as exc:
                stop = ("failed", exc.code)
        if stop is None:
            try:
                creative_row = _approved_creative(data, unit, str(row["client_id"]),
                                                  str(diff.get("creative_submission_id") or ""))
            except DraftError as exc:
                stop = ("failed", exc.code)
    plan = dict(execution.get("items") or {})
    ids = {s: str(plan[s].get("object_id")) for s in STEPS if (plan.get(s) or {}).get("state") == ex.ITEM_APPLIED}
    draft = dict(diff.get("draft") or {})
    request_id = ((row.get("meta_response") or {}).get("draft_request") or {}).get("request_id")
    retry_at: datetime | None = None
    if stop is None:
        assert token is not None
        gateway.bind_token(token)
        token = None
        for step in STEPS:
            entry = dict(plan.get(step) or {})
            if entry.get("state") == ex.ITEM_APPLIED:
                continue
            file = None
            if step == "creative":
                try:
                    file = read_creative_file((creative_row or {}).get("asset_url"), environ)
                except DraftError as exc:
                    plan[step] = {**entry, "state": ex.ITEM_FAILED, "error": exc.code}
                    _record(repo, tenant, cr, step, plan[step], None)
                    stop = ("failed", exc.code)
                    break
            attempts = int(entry.get("attempts") or 0) + 1
            _record(repo, tenant, cr, step, {**entry, "state": "dispatching", "attempts": attempts}, None)
            result = gateway.create(
                tenant_id=tenant, ad_account_id=str(row.get("external_account_id") or ""),
                client_id=str(row.get("client_id") or ""), level=step,
                payload=_payload(step, draft, ids, creative_row, file), meta_call_key=str(entry["meta_call_key"]),
                actor=ex.EXECUTOR_ACTOR, request_id=request_id, cr_id=cr, campaign_id=ids.get("campaign"),
                source=str(row.get("source") or "human"))
            record = result.record()
            if result.ok:
                state = ex.ITEM_APPLIED
                ids[step] = str(result.extra.get("creative_id") or result.object_id) if step == "creative" \
                    else str(result.object_id)
                record["object_id"] = ids[step]
            elif result.status == "unknown":
                state = ex.ITEM_UNKNOWN
            elif result.error in ex._WAIT_ERRORS:
                state = "waiting"
            else:
                state = ex.ITEM_FAILED
            plan[step] = {**entry, **record, "attempts": attempts, "state": state}
            item_status = state if state in (ex.ITEM_APPLIED, ex.ITEM_FAILED, ex.ITEM_UNKNOWN) else None
            _record(repo, tenant, cr, step, plan[step], item_status)
            if result.ok:
                continue
            stop = ("wait" if state == "waiting" else state, str(result.error or state))
            break
    link: dict[str, Any] | None = None
    if stop is None:
        try:
            with repo.unit(tenant) as unit:
                link = data.link(unit, client_id=str(row["client_id"]), creative_id=str(diff["creative_submission_id"]),
                                 ad_id=ids["ad"], adset_id=ids["adset"], campaign_id=ids["campaign"],
                                 creative_ext_id=ids["creative"], actor=DRAFT_ACTOR, note=f"cr:{cr}")
        except DraftError as exc:
            stop = ("failed", exc.code)
    return _finish(repo, tenant, cr, plan, ids, link, stop=stop, retry_at=retry_at, moment=moment,
                   audit_sink=audit_sink)


def _finish(repo: Any, tenant: str, cr: str, plan: dict[str, Any], ids: Mapping[str, str],
            link: Mapping[str, Any] | None, *, stop: tuple[str, str] | None, retry_at: datetime | None,
            moment: datetime, audit_sink: AuditSink | None) -> Any:
    from ptt_meta import executor as ex
    from ptt_meta.change_requests import TERMINAL_STATES
    from ptt_meta.change_requests import transition_in_unit
    from ptt_meta.cr_server_inputs import lock_cr_row, merge_meta_response

    with repo.unit(tenant) as unit:
        current = lock_cr_row(unit, cr)
        if current is None:
            raise ex.ExecutorError("not_found")
        if current["status"] != "EXECUTING":
            return ex._stored(current, replayed=current["status"] in ex._REPLAY_STATES)
        cycle = int(ex._execution(current).get("cycle") or 1)
        items = ex._item_results(plan, STEPS)
        if stop is not None and stop[0] == "wait":
            ex._merge_execution(unit, cr, current, owner=None, lease_until=None,
                                waiting={"reason": stop[1], "retry_at": retry_at.isoformat() if retry_at else None})
            return ex.ExecutionResult(cr, "EXECUTING", "waiting", (), items, stop[1], retry_at)
        applied = [s for s in STEPS if (plan.get(s) or {}).get("state") == ex.ITEM_APPLIED]
        unknown = [s for s in STEPS if (plan.get(s) or {}).get("state") == ex.ITEM_UNKNOWN]
        if stop is None:
            target, reason = "SUCCESS", "draft_created_paused"
        elif applied or unknown:
            target, reason = "PARTIAL", stop[1]
        else:
            target, reason = "FAILED", stop[1]
        for step in STEPS:
            if (plan.get(step) or {}).get("state") not in ex.ITEM_FINAL:
                plan[step] = {**dict(plan.get(step) or {}), "state": ex.ITEM_SKIPPED}
                if step in OBJECT_STEPS:
                    ex._set_item_status(unit, cr, _placeholder_of(current, step), ex.ITEM_SKIPPED)
        key, _ = ex._unused_key(unit, cr, f"exec:{cr}:{target.lower()}", cycle)
        transition_in_unit(unit, cr_id=cr, from_state="EXECUTING", to_state=target, idempotency_key=key,
                           actor_id=ex.EXECUTOR_ACTOR, reason=reason)
        if applied:
            ex._set_execution(unit, cr, executed_at=moment)
        if target == "FAILED":
            ex._set_execution(unit, cr, error=reason)
        if target in TERMINAL_STATES:
            ex.cancel_timers_in_unit(unit, cr)
        created = {f"{s}_id": ids[s] for s in STEPS if s in ids}
        created["image_hash"] = (plan.get("creative") or {}).get("image_hash")
        created["status"] = PAUSED
        if link is not None:
            created["link_id"] = link.get("id")
        merge_meta_response(unit, cr, {"draft": created})
        ex._merge_execution(unit, cr, current, items=plan, outcome=target.lower(), outcome_reason=reason,
                            verify_required=bool(unknown), finished_at=moment.isoformat(), owner=None,
                            lease_until=None)
        ex._audit("change_request.executed", tenant, cr, {"status": "EXECUTING"},
                  {"status": target, "reason": reason, "applied": applied, "unknown": unknown,
                   "verify_required": bool(unknown), "created": created}, audit_sink)
        return ex.ExecutionResult(cr, target, target.lower(), (target,), ex._item_results(plan, STEPS), reason,
                                  verify_required=bool(unknown))


# --- B6: creative_upload flag-on path ----------------------------------------------------------------------------


def upload_creative(repo: Any, data: Any = None, *, tenant_id: str, client_id: str, creative_submission_id: str,
                    external_account_id: str, gate: Any, actor: str, request_id: str | None = None,
                    environ: Mapping[str, str] | None = None, audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """Upload one approved creative through DraftGateway (kill switch, breaker, quota, write token). The ad account
    must belong to the client; the key is the file sha256 so a second call replays instead of uploading twice."""
    if not draft_campaigns_enabled(environ):
        raise DraftError(E_DRAFT_DISABLED)
    gateway = DraftGateway(gate, environ=environ, audit_sink=audit_sink)
    tenant = _uuid("tenant_id", tenant_id)
    client = _uuid("client_id", client_id)
    creative_id = _uuid("creative_submission_id", creative_submission_id)
    source = data_for(repo, data)
    with repo.unit(tenant) as unit:
        row = _approved_creative(source, unit, client, creative_id)
        token = _token_for(source, unit, {"client_id": client, "external_account_id": external_account_id}, environ)
    found = read_creative_file(row.get("asset_url"), environ)
    gateway.bind_token(token)
    del token
    result = gateway.create(tenant_id=tenant, ad_account_id=external_account_id, client_id=client, level="creative",
                            payload=_payload("creative", {}, {}, row, found),
                            meta_call_key=f"creative:{client}:{creative_id}:{found.sha256}", actor=actor,
                            request_id=request_id)
    _audit("draft.creative_upload", actor, tenant, creative_id,
           {"ok": result.ok, "error": result.error, "sha256": found.sha256, "request_id": request_id}, audit_sink)
    if not result.ok:
        return {"ok": False, "error": result.error, "creative_submission_id": creative_id}
    return {"ok": True, "creative_submission_id": creative_id, "client_id": client, "sha256": found.sha256,
            "image_hash": result.extra.get("image_hash"), "external_creative_id": result.extra.get("creative_id"),
            "replayed": result.replayed}


ERROR_CODES = (
    E_DRAFT_DISABLED, E_STATUS_NOT_PAUSED, E_PREFLIGHT_BLOCK, E_REMOTE_URL, "draft_invalid", "ad_account_not_in_client",
    "creative_not_found", "creative_not_approved", "creative_link_conflict", "creative_upload_root_missing",
    "creative_path_invalid", "creative_path_outside_root", "creative_not_regular_file", "creative_too_large",
    "creative_format_unsupported", "creative_file_missing", "creative_asset_missing", "draft_budget_over_cap",
    "draft_budget_currency_mismatch", "draft_data_required", "not_a_draft",
)
