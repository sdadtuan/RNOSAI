"""GĐ3 D12 B3: audiences behind PTT_META_AGENT_AUDIENCES_ENABLED (default OFF).

Three kinds, each one ChangeRequest that needs people (risk from the D5 matrix, never from the caller):
- rule-based audience: action create_audience_rule (R1);
- lookalike: action create_lookalike (R1); refused for a client with Special Ad Categories or an unknown SAC
  setting (FR-10.19, fail closed). A lookalike built from a CRM-list audience is filed as customer_list_upload so it
  is R3 and never automatic (choice recorded in the D12 report);
- CRM customer list: action customer_list_upload (R3, NEVER_AUTO, two people). It needs a consent record written by
  an admin on the server (who, when, reference); without it nothing is created.
Refresh files a new CR of the same kind. change_type comes from change_requests.GD3_FLAGGED_CHANGE_TYPES.

PII: the list is read from an injected source or a CSV under PTT_META_AUDIENCE_LIST_ROOT (D11 path rules, no network),
normalised and hashed with SHA-256 in memory (email: trim + lowercase; phone: digits only, a leading 0 replaced by the
country code; names: trim + lowercase + no punctuation; lowercase hex). Only the row count, a sha256 of the hashed
list and the source reference are stored; validation errors carry the row index and error type only. Nothing raw or
hashed is stored, returned, logged or audited. The executor re-reads and re-hashes the list, refuses it if the sha256
changed, and sends it once through WriteQuotaGate to the in-process fake (MetaAudienceMock) with an ads_management
token (a read-only token holds the CR). No model, no network.
"""
from __future__ import annotations

import csv
import hashlib
import io
import os
import re
import stat
import unicodedata
import uuid
from datetime import datetime
from pathlib import PurePosixPath
from typing import Any, Iterable, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.change_requests import ChangeItem, ChangeRequestError
from ptt_meta.gd3_ledger import AUDIENCE_KEY, append, records

FLAG = "PTT_META_AGENT_AUDIENCES_ENABLED"
ROOT_ENV = "PTT_META_AUDIENCE_LIST_ROOT"
MAX_BYTES_ENV = "PTT_META_AUDIENCE_LIST_MAX_BYTES"
COUNTRY_ENV = "PTT_META_AUDIENCE_PHONE_COUNTRY_CODE"
DEFAULT_COUNTRY_CODE = "84"
DEFAULT_MAX_BYTES = 5 * 1024 * 1024
MAX_ROWS = 100_000
ACTOR = "system:audiences"

ACTION_BY_TYPE = {"rule": "create_audience_rule", "lookalike": "create_lookalike", "crm_list": "customer_list_upload"}
ACTIONS = frozenset(ACTION_BY_TYPE.values())
LIST_COLUMNS = ("email", "phone", "first_name", "last_name")
RULE_EVENTS = ("website_visitors", "page_engagement", "lead_form_opened", "video_viewers")
SPEC_FIELDS = frozenset({"idempotency_key", "client_id", "ad_account_id", "type", "name", "rule", "lookalike",
                         "source_ref", "consent_id"})

E_DISABLED = "audiences_disabled"
E_INVALID = "audience_invalid"
E_LIST_INVALID = "audience_list_invalid"
E_CONSENT = "audience_consent_missing"
E_SAC = "audience_lookalike_sac_restricted"
E_SOURCE_AUDIENCE = "audience_source_not_found"
E_LIST_CHANGED = "audience_list_changed"
E_TRANSPORT = "write_transport_not_allowed"

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_SCHEME = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.\-]*:")
_NAMESPACE = uuid.UUID("6d2c9a8e-3f0b-4c1e-9b7a-d12a0d1e0c01")


class AudienceError(Exception):
    def __init__(self, code: str, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.extra = extra


def audiences_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def _require(environ: Mapping[str, str] | None) -> None:
    if not audiences_enabled(environ):
        raise AudienceError(E_DISABLED)


def _audit(action: str, tenant: str, actor: str, ref: str, after: Mapping[str, Any], sink: AuditSink | None) -> None:
    record_audit(AuditEvent(action=action, actor=actor, object_ref=ref, tenant_id=tenant, after=dict(after)), sink)


# --- normalisation and hashing (in memory only) ---------------------------------------------------------------------


def normalize_email(value: str) -> str | None:
    text = value.strip().lower()
    return text if _EMAIL.fullmatch(text) else None


def normalize_phone(value: str, country_code: str = DEFAULT_COUNTRY_CODE) -> str | None:
    text = value.strip()
    digits = re.sub(r"\D", "", text)
    if not digits:
        return None
    if text.startswith("+"):
        out = digits
    elif digits.startswith("00"):
        out = digits[2:]
    elif digits.startswith("0"):
        out = country_code + digits[1:]
    elif digits.startswith(country_code):
        out = digits
    else:
        out = country_code + digits
    return out if 8 <= len(out) <= 15 else None


def normalize_name(value: str) -> str | None:
    text = "".join(ch for ch in value.strip().lower() if not unicodedata.category(ch).startswith("P"))
    text = " ".join(text.split())
    return text or None


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def hash_rows(rows: Iterable[Mapping[str, Any]], country_code: str = DEFAULT_COUNTRY_CODE) -> tuple[list[dict[str, str]], list[dict[str, Any]]]:
    """(hashed rows, errors). An error is {"row": index, "error": type}; no value ever goes into it."""
    hashed: list[dict[str, str]] = []
    errors: list[dict[str, Any]] = []
    for index, row in enumerate(rows):
        if not isinstance(row, Mapping):
            errors.append({"row": index, "error": "row_invalid"})
            continue
        out: dict[str, str] = {}
        bad = False
        for column, normalize in (("email", normalize_email), ("phone", None), ("first_name", normalize_name),
                                  ("last_name", normalize_name)):
            raw = row.get(column)
            if raw is None or (isinstance(raw, str) and not raw.strip()):
                continue
            if not isinstance(raw, str):
                errors.append({"row": index, "error": f"{column}_invalid"})
                bad = True
                continue
            value = normalize_phone(raw, country_code) if column == "phone" else normalize(raw)  # type: ignore[misc]
            if value is None:
                errors.append({"row": index, "error": f"{column}_invalid"})
                bad = True
                continue
            out[column] = sha256_hex(value)
        if not bad and "email" not in out and "phone" not in out:
            errors.append({"row": index, "error": "row_no_identifier"})
            bad = True
        if not bad:
            hashed.append(out)
    return hashed, errors


def list_digest(hashed: Sequence[Mapping[str, str]]) -> str:
    lines = sorted("|".join(row.get(c, "") for c in LIST_COLUMNS) for row in hashed)
    return sha256_hex("\n".join(lines))


def country_code(environ: Mapping[str, str] | None = None) -> str:
    env = os.environ if environ is None else environ
    raw = str(env.get(COUNTRY_ENV) or "").strip().lstrip("+")
    return raw if raw.isdigit() and 1 <= len(raw) <= 3 else DEFAULT_COUNTRY_CODE


# --- list sources ---------------------------------------------------------------------------------------------------


class MemoryListSource:
    """Injected internal source (tests, internal jobs): {source_ref: [row, ...]}."""

    def __init__(self, lists: Mapping[str, Sequence[Mapping[str, Any]]]) -> None:
        self._lists = {str(k): list(v) for k, v in lists.items()}

    def read(self, source_ref: str) -> list[Mapping[str, Any]]:
        if source_ref not in self._lists:
            raise AudienceError("audience_source_missing")
        return list(self._lists[source_ref])


class FileListSource:
    """A CSV (UTF-8, header row with email / phone / first_name / last_name) under PTT_META_AUDIENCE_LIST_ROOT:
    realpath inside the root, no '..', no URL, regular file, no symlink at the end, size limit."""

    def __init__(self, environ: Mapping[str, str] | None = None) -> None:
        self._env = os.environ if environ is None else environ

    def read(self, source_ref: str) -> list[Mapping[str, Any]]:
        text = str(source_ref or "").strip()
        if not text or "\x00" in text or _SCHEME.match(text) or ".." in PurePosixPath(text.replace("\\", "/")).parts:
            raise AudienceError("audience_path_invalid")
        root = str(self._env.get(ROOT_ENV) or "").strip()
        root_real = os.path.realpath(root) if root else ""
        if not root_real or not os.path.isdir(root_real):
            raise AudienceError("audience_list_root_missing")
        real = os.path.realpath(text if os.path.isabs(text) else os.path.join(root_real, text))
        if os.path.commonpath([real, root_real]) != root_real or real == root_real:
            raise AudienceError("audience_path_outside_root")
        try:
            info = os.stat(real)
        except OSError:
            raise AudienceError("audience_source_missing") from None
        if not stat.S_ISREG(info.st_mode):
            raise AudienceError("audience_path_invalid")
        raw_limit = str(self._env.get(MAX_BYTES_ENV) or "").strip()
        limit = int(raw_limit) if raw_limit.isdigit() and int(raw_limit) > 0 else DEFAULT_MAX_BYTES
        if info.st_size > limit:
            raise AudienceError("audience_list_too_large")
        fd = os.open(real, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(fd, "rb") as handle:
            content = handle.read(limit + 1)
        if len(content) > limit:
            raise AudienceError("audience_list_too_large")
        try:
            reader = csv.DictReader(io.StringIO(content.decode("utf-8-sig")))
            header = [str(h or "").strip().lower() for h in (reader.fieldnames or [])]
        except (UnicodeDecodeError, csv.Error):
            raise AudienceError("audience_list_format_invalid") from None
        if not header or set(header) - set(LIST_COLUMNS) or not ({"email", "phone"} & set(header)):
            raise AudienceError("audience_list_format_invalid")
        reader.fieldnames = header
        try:
            return [dict(row) for row in reader]
        except csv.Error:
            raise AudienceError("audience_list_format_invalid") from None


def _read_hashed(source: Any, source_ref: str, environ: Mapping[str, str] | None) -> tuple[list[dict[str, str]], str]:
    rows = source.read(source_ref)
    if len(rows) > MAX_ROWS:
        raise AudienceError("audience_list_too_large")
    hashed, errors = hash_rows(rows, country_code(environ))
    del rows
    if errors:
        raise AudienceError(E_LIST_INVALID, errors=errors[:200], error_count=len(errors))
    if not hashed:
        raise AudienceError(E_LIST_INVALID, errors=[], error_count=0)
    return hashed, list_digest(hashed)


# --- ledger state ---------------------------------------------------------------------------------------------------


def fold(recs: Sequence[Mapping[str, Any]]) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """(audiences by id, consents by id)."""
    audiences: dict[str, dict[str, Any]] = {}
    consents: dict[str, dict[str, Any]] = {}
    for r in recs:
        obj, kind, data = str(r.get("object_id")), r.get("kind"), dict(r.get("data") or {})
        if kind == "consent":
            consents[obj] = {"id": obj, "client_id": r.get("client_id"), "reference": data.get("reference"),
                             "recorded_by": r.get("actor_id"), "recorded_at": r.get("at")}
        elif kind == "requested":
            audiences[obj] = {**data, "id": obj, "client_id": r.get("client_id"), "requested_by": r.get("actor_id"),
                              "requested_at": r.get("at"), "crs": [data.get("cr_id")], "meta_audience_id": None}
        elif obj in audiences and kind == "refresh_requested":
            audiences[obj]["crs"].append(data.get("cr_id"))
            if data.get("list"):
                audiences[obj]["list"] = data["list"]
        elif obj in audiences and kind == "created":
            audiences[obj]["meta_audience_id"] = data.get("meta_audience_id")
            audiences[obj]["created_at"] = r.get("at")
    return audiences, consents


def list_audiences(unit: Any, *, client_ids: Sequence[str] | None = None) -> list[dict[str, Any]]:
    audiences, _ = fold(records(unit, AUDIENCE_KEY))
    allowed = None if client_ids is None else {c.lower() for c in client_ids}
    return [a for a in audiences.values() if allowed is None or str(a.get("client_id") or "").lower() in allowed]


def get_audience(unit: Any, audience_id: str) -> dict[str, Any] | None:
    audiences, _ = fold(records(unit, AUDIENCE_KEY, object_id=audience_id))
    return audiences.get(audience_id)


def record_consent(unit: Any, *, client_id: str, ad_account_id: str, reference: str, actor: str, now: datetime,
                   environ: Mapping[str, str] | None = None, request_id: str | None = None,
                   audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """Consent reference for customer-list uploads of one client, written by an admin (actor and time are the
    server's). The reference is a document number, never customer data."""
    _require(environ)
    if not isinstance(reference, str) or not reference.strip() or len(reference) > 200:
        raise AudienceError("reference_required")
    consent_id = f"consent:{uuid.uuid4()}"
    append(unit, AUDIENCE_KEY, object_id=consent_id, kind="consent", actor_id=actor, at=now, client_id=client_id,
           scope="client", scope_id=client_id, data={"reference": reference.strip(), "ad_account_id": ad_account_id})
    _audit("audience.consent_recorded", unit.tenant, actor, consent_id, {"request_id": request_id}, audit_sink)
    return {"consent_id": consent_id, "client_id": client_id, "recorded_by": actor, "recorded_at": now.isoformat()}


# --- create / refresh -----------------------------------------------------------------------------------------------


def _validate(spec: Mapping[str, Any], *, refresh: bool) -> list[str]:
    errors = [f"unknown:{k}" for k in sorted(set(spec) - SPEC_FIELDS)]
    key = spec.get("idempotency_key")
    if not isinstance(key, str) or not key.strip() or len(key) > 200:
        errors.append("idempotency_key")
    if refresh:
        return errors
    kind = spec.get("type")
    if kind not in ACTION_BY_TYPE:
        errors.append("type")
    for field_name in ("client_id", "ad_account_id", "name"):
        if not isinstance(spec.get(field_name), str) or not spec[field_name].strip() or len(spec[field_name]) > 200:
            errors.append(field_name)
    if kind == "rule":
        rule = spec.get("rule")
        if not isinstance(rule, Mapping) or rule.get("event") not in RULE_EVENTS or set(rule) - {"event", "retention_days"}:
            errors.append("rule")
        else:
            days = rule.get("retention_days")
            if isinstance(days, bool) or not isinstance(days, int) or not 1 <= days <= 180:
                errors.append("rule.retention_days")
    if kind == "lookalike":
        spec_l = spec.get("lookalike")
        if not isinstance(spec_l, Mapping) or set(spec_l) - {"source_audience_id", "country", "ratio"}:
            errors.append("lookalike")
        else:
            if not isinstance(spec_l.get("source_audience_id"), str):
                errors.append("lookalike.source_audience_id")
            if not isinstance(spec_l.get("country"), str) or not re.fullmatch(r"[A-Z]{2}", spec_l["country"]):
                errors.append("lookalike.country")
            ratio = spec_l.get("ratio")
            if isinstance(ratio, bool) or not isinstance(ratio, (int, float)) or not 0.01 <= ratio <= 0.10:
                errors.append("lookalike.ratio")
    if kind == "crm_list":
        for field_name in ("source_ref", "consent_id"):
            if not isinstance(spec.get(field_name), str) or not spec[field_name].strip():
                errors.append(field_name)
    return errors


def _sac_restricted(trusted: Any) -> bool:
    if trusted is None or not getattr(trusted, "loaded", False):
        return True
    categories = [str(c).upper() for c in (getattr(trusted, "sac_categories", None) or [])]
    return any(c not in ("", "NONE") for c in categories)


def create_audience_request(
    repo: Any,
    data: Any = None,
    *,
    tenant_id: str,
    actor: str,
    spec: Mapping[str, Any],
    source: Any = None,
    refresh_of: str | None = None,
    request_id: str | None = None,
    facts: Any = None,
    stores: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> dict[str, Any]:
    """One audience ChangeRequest (new or refresh) and its create-stage policy. Never calls a transport."""
    from ptt_meta.change_requests import create_change_request
    from ptt_meta.cr_approvals import server_now
    from ptt_meta.cr_server_inputs import lock_cr_row, run_policy_check_server
    from ptt_meta.draft_campaigns import data_for

    _require(environ)
    moment = server_now(now)
    errors = _validate(spec, refresh=refresh_of is not None)
    if errors:
        raise AudienceError(E_INVALID, fields=errors)
    tenant = str(tenant_id).lower()
    key = str(spec["idempotency_key"]).strip()
    store = data_for(repo, data)
    with repo.unit(tenant) as unit:
        if refresh_of is not None:
            base = get_audience(unit, refresh_of)
            if base is None:
                raise AudienceError("not_found")
            given = {**{k: base.get(k) for k in ("type", "name", "rule", "lookalike")},
                     "client_id": base["client_id"], "ad_account_id": base["ad_account_id"],
                     "source_ref": spec.get("source_ref") or (base.get("list") or {}).get("source_ref"),
                     "consent_id": spec.get("consent_id") or (base.get("list") or {}).get("consent_id")}
            audience_id = refresh_of
        else:
            given = dict(spec)
            audience_id = str(uuid.uuid5(_NAMESPACE, f"{tenant}:{key}"))
        client = str(given["client_id"]).lower()
        account_id = str(given["ad_account_id"]).strip()
        kind = str(given["type"])
        account = store.account(unit, client, account_id)
        if account is None:
            raise AudienceError("ad_account_not_in_client")
        action = ACTION_BY_TYPE[kind]
        detail: dict[str, Any] = {"id": audience_id, "type": kind, "name": str(given.get("name") or "").strip(),
                                  "ad_account_id": account_id}
        if kind == "rule":
            detail["rule"] = dict(given["rule"])
        consent = None
        if kind == "lookalike":
            look = dict(given["lookalike"])
            origin = get_audience(unit, str(look["source_audience_id"]))
            if origin is None or str(origin.get("client_id")) != client:
                raise AudienceError(E_SOURCE_AUDIENCE)
            detail["lookalike"] = look
            if origin.get("type") == "crm_list" or origin.get("from_crm_list"):
                action = ACTION_BY_TYPE["crm_list"]
                detail["from_crm_list"] = True
        if kind == "crm_list":
            _, consents = fold(records(unit, AUDIENCE_KEY))
            consent = consents.get(str(given.get("consent_id") or ""))
            if consent is None or str(consent.get("client_id")) != client:
                raise AudienceError(E_CONSENT)
    if kind == "lookalike" and _sac_restricted(store.trusted(tenant, client)):
        raise AudienceError(E_SAC)
    if kind == "crm_list":
        assert consent is not None
        list_source = source if source is not None else FileListSource(environ)
        hashed, digest = _read_hashed(list_source, str(given["source_ref"]), environ)
        detail["list"] = {"row_count": len(hashed), "list_sha256": digest, "source_ref": str(given["source_ref"]),
                          "consent_id": consent["id"], "consent_recorded_by": consent["recorded_by"],
                          "consent_recorded_at": consent["recorded_at"], "country_code": country_code(environ),
                          "columns": [c for c in LIST_COLUMNS if any(c in row for row in hashed)]}
        del hashed
    item = ChangeItem("audience", f"aud:{audience_id}", None, {"type": kind, "name": detail["name"]})
    try:
        created = create_change_request(
            repo, tenant_id=tenant, client_id=client, submitted_by=actor, source="human", idempotency_key=key,
            items=[item], action=action, diff={"audience": detail, "refresh_of": refresh_of}, object_level="audience",
            external_object_id=item.object_id, ad_account_id=account_id, currency=account.get("currency"),
            account_timezone=account.get("timezone_name"), environ=environ, audit_sink=audit_sink)
    except ChangeRequestError as exc:
        raise AudienceError(exc.code) from None
    cr = created.change_request.id
    if created.created:
        with repo.unit(tenant) as unit:
            ledger = {k: v for k, v in detail.items() if k != "id"}
            append(unit, AUDIENCE_KEY, object_id=audience_id, kind="refresh_requested" if refresh_of else "requested",
                   actor_id=actor, at=moment, client_id=client, scope="account", scope_id=account_id,
                   data={**ledger, "cr_id": cr, "action": action})
            row = lock_cr_row(unit, cr) or {}
            given_facts = dict(facts(row, []) if callable(facts) else (facts or {}))
        run_policy_check_server(repo, tenant_id=tenant, cr_id=cr, fresh_facts=given_facts, stores=stores,
                                actor_id=actor, environ=environ, now=moment)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr) or {}
    out = {"audience_id": audience_id, "cr_id": cr, "status": row.get("status"), "risk_level": row.get("risk_level"),
           "action": action, "type": kind, "created": created.created}
    if "list" in detail:
        out.update(row_count=detail["list"]["row_count"], list_sha256=detail["list"]["list_sha256"])
    _audit("audience.refresh_requested" if refresh_of else "audience.requested", tenant, actor, audience_id,
           {"request_id": request_id, "cr_id": cr, "action": action, "status": out["status"],
            "row_count": out.get("row_count"), "list_sha256": out.get("list_sha256")}, audit_sink)
    return out


# --- execution ------------------------------------------------------------------------------------------------------


def is_audience_cr(row: Mapping[str, Any]) -> bool:
    diff = row.get("diff") if isinstance(row.get("diff"), Mapping) else {}
    return str(row.get("action") or "") in ACTIONS and isinstance(diff.get("audience"), Mapping)


def _token(store: Any, unit: Any, row: Mapping[str, Any], environ: Mapping[str, str] | None) -> str:
    from ptt_meta.token_vault import WriteTokenError, resolve_meta_write_token

    account = store.account(unit, str(row.get("client_id") or ""), str(row.get("external_account_id") or ""),
                            with_token=True)
    if account is None:
        raise AudienceError("ad_account_not_in_client")
    try:
        return resolve_meta_write_token(dict(account), purpose="audience_create", actor=ACTOR, environ=environ)
    except WriteTokenError as exc:
        raise AudienceError(exc.code) from None


def execute_audience_change_request(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    gate: Any,
    source: Any = None,
    data: Any = None,
    fresh_facts: Any = None,
    kill_switch_store: Any = None,
    breaker_store: Any = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> Any:
    """SCHEDULED -> QUEUED -> pre_execute -> token -> EXECUTING -> one create through the gate -> SUCCESS / FAILED.
    A finished CR returns its stored outcome."""
    from ptt_meta import executor as ex
    from ptt_meta.change_requests import transition_in_unit
    from ptt_meta.cr_server_inputs import cr_items, lock_cr_row, merge_meta_response
    from ptt_meta.draft_campaigns import data_for
    from ptt_meta.workflow_port import as_utc
    from ptt_meta.write_gateway import PRIORITY_APPROVED, WriteRequest

    ex.require_executor(environ)
    _require(environ)
    transport = getattr(gate, "transport", None)
    if not getattr(transport, "audience_fake", False):
        raise AudienceError(E_TRANSPORT)
    store = data_for(repo, data)
    tenant, cr = str(tenant_id).lower(), str(cr_id).lower()
    moment = ex._server_now(now)
    stores = {"kill_switch_store": kill_switch_store if kill_switch_store is not None else gate.kill_switch_store,
              "breaker_store": breaker_store if breaker_store is not None else gate.breaker_store}
    states: list[str] = []
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ex.ExecutorError("not_found")
        if not is_audience_cr(row):
            raise AudienceError("not_an_audience_cr")
        status = row["status"]
        if status in ex._REPLAY_STATES or status not in ("SCHEDULED", "QUEUED", "ON_HOLD"):
            return ex._stored(row, replayed=status in ex._REPLAY_STATES)
        cycle = int(ex._execution(row).get("cycle") or 0) + 1
        if status == "SCHEDULED":
            after = row.get("execute_after")
            if after is not None and as_utc("execute_after", after) > moment:
                return ex.ExecutionResult(cr, status, "not_due", retry_at=as_utc("execute_after", after))
            key, cycle = ex._unused_key(unit, cr, f"exec:{cr}:queued", cycle)
            transition_in_unit(unit, cr_id=cr, from_state="SCHEDULED", to_state="QUEUED", idempotency_key=key,
                               actor_id=ex.EXECUTOR_ACTOR, reason="execute_after_reached")
            states.append("QUEUED")
            status = "QUEUED"
        from_state = status
        items = cr_items(unit, cr)
        check = ex._pre_execute(unit, row, items, gate=gate, facts=ex._facts(fresh_facts, row, items), stores=stores,
                                environ=environ, moment=moment)
        reason = None if check.proceed else check.decision_code
        token = None
        if reason is None:
            try:
                token = _token(store, unit, row, environ)
            except AudienceError as exc:
                reason = exc.code
        if reason is not None:
            if from_state == "QUEUED":
                ex._hold(unit, row, cr, from_state="QUEUED", cycle=cycle, moment=moment, reason=reason,
                         detail={"reason_codes": list(check.reason_codes), "evaluation_id": check.evaluation_id})
            ex._audit("change_request.on_hold", tenant, cr, {"status": from_state}, {"status": "ON_HOLD", "reason": reason},
                      audit_sink)
            return ex.ExecutionResult(cr, "ON_HOLD", "on_hold", tuple(states) + ("ON_HOLD",), reason=reason,
                                      evaluation_id=check.evaluation_id, decision_code=check.decision_code)
        key, cycle = ex._unused_key(unit, cr, f"exec:{cr}:executing", cycle)
        if from_state == "ON_HOLD":
            transition_in_unit(unit, cr_id=cr, from_state="ON_HOLD", to_state="QUEUED", idempotency_key=key + ":q",
                               actor_id=ex.HOLD_ACTOR, reason=check.decision_code)
            states.append("QUEUED")
        transition_in_unit(unit, cr_id=cr, from_state="QUEUED", to_state="EXECUTING", idempotency_key=key,
                           actor_id=ex.EXECUTOR_ACTOR, reason=check.decision_code)
        states.append("EXECUTING")
        detail = dict((row.get("diff") or {}).get("audience") or {})
        origin_meta = None
        if detail.get("type") == "lookalike":
            origin = get_audience(unit, str((detail.get("lookalike") or {}).get("source_audience_id")))
            origin_meta = (origin or {}).get("meta_audience_id")
        ex._merge_execution(unit, cr, row, cycle=cycle, started_at=moment.isoformat(),
                            evaluation_id=check.evaluation_id, decision_code=check.decision_code)
    error: str | None = None
    payload: dict[str, Any] = {"type": detail.get("type"), "name": detail.get("name")}
    if detail.get("type") == "rule":
        payload["rule"] = detail.get("rule")
    elif detail.get("type") == "lookalike":
        if not origin_meta:
            error = E_SOURCE_AUDIENCE
        payload.update(origin_audience_id=origin_meta, **{k: v for k, v in (detail.get("lookalike") or {}).items()
                                                          if k != "source_audience_id"})
    else:
        listed = dict(detail.get("list") or {})
        try:
            hashed, digest = _read_hashed(source if source is not None else FileListSource(environ),
                                          str(listed.get("source_ref")), environ)
            if digest != listed.get("list_sha256"):
                error = E_LIST_CHANGED
            else:
                payload.update(schema=list(listed.get("columns") or []), row_count=len(hashed), data=hashed)
            del hashed
        except AudienceError as exc:
            error = exc.code
    meta_id = None
    if error is None:
        transport.bind_token(token or "")
        token = None
        outcome = gate.write(WriteRequest(
            tenant_id=tenant, ad_account_id=str(row.get("external_account_id") or ""), object_id=f"audience:{detail.get('id')}",
            field="create_audience", value=payload, meta_call_key=f"audience:{cr}:{cycle}", priority=PRIORITY_APPROVED,
            source=str(row.get("source") or "human"), action=str(row.get("action")), client_id=str(row.get("client_id")),
            cr_id=cr))
        payload.clear()
        if outcome.ok:
            meta_id = str((getattr(outcome.result, "body", None) or {}).get("id") or "") or None
            if meta_id is None:
                error = "audience_id_missing"
        else:
            error = str(outcome.error or outcome.status)
    payload.clear()
    target = "SUCCESS" if error is None else "FAILED"
    with repo.unit(tenant) as unit:
        current = lock_cr_row(unit, cr) or row
        key, _ = ex._unused_key(unit, cr, f"exec:{cr}:{target.lower()}", cycle)
        transition_in_unit(unit, cr_id=cr, from_state="EXECUTING", to_state=target, idempotency_key=key,
                           actor_id=ex.EXECUTOR_ACTOR, reason=error or "audience_created")
        if target == "SUCCESS":
            ex._set_execution(unit, cr, executed_at=moment)
            append(unit, AUDIENCE_KEY, object_id=str(detail.get("id")), kind="created", actor_id=ex.EXECUTOR_ACTOR,
                   at=moment, client_id=str(row.get("client_id")), scope="account",
                   scope_id=str(row.get("external_account_id")), data={"meta_audience_id": meta_id, "cr_id": cr})
        else:
            ex._set_execution(unit, cr, error=error)
        merge_meta_response(unit, cr, {"audience": {"meta_audience_id": meta_id,
                                                    "row_count": (detail.get("list") or {}).get("row_count")}})
        ex._merge_execution(unit, cr, current, outcome=target.lower(), outcome_reason=error or "audience_created",
                            finished_at=moment.isoformat())
        ex._audit("change_request.executed", tenant, cr, {"status": "EXECUTING"},
                  {"status": target, "reason": error or "audience_created", "meta_audience_id": meta_id}, audit_sink)
    states.append(target)
    return ex.ExecutionResult(cr, target, target.lower(), tuple(states), reason=error)
