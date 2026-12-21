"""GĐ3 D7 part A: policy inputs built on the server from the ChangeRequest row and its items (review D6 #1),
the server clock for the create and pre_execute stages (Q3, review D6 #3) and the only way D7 writes
meta_response (merge, never overwrite; review D6 #2).

Nothing here trusts an action, params or time sent by a caller:
- build_policy_action derives the policy action from campaign_write_requests.action, the stored old/new values
  (after an applied Edit & Approve), currency, playbook code and source.
- build_policy_context takes identity from the CR, time from server_policy_context, fresh facts from a server-side
  provider (never a user body) minus identity/time/store keys, and the stores the executor attaches.
- server_params always resolves params from unit.active_policies().

Value formats read here (A0 survey): campaign_write_requests.old_value / new_value hold {"value": X} for scalars
(change_requests._json_value) or the dict as given; change_request_items.old_value / new_value hold the raw value;
precondition is free-form (D2 recommendations store action.old, a scalar; direct callers pass e.g.
{"daily_budget": 100000}). unwrap() reads {"<field>": X}, {"value": X} and scalars.
No LLM, no network.
"""
from __future__ import annotations

import logging
from datetime import datetime
from typing import Any, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.autonomy_grant import GRANT_CTX_KEY
from ptt_meta.change_requests import (
    ChangeRequestError,
    _InMemoryUnit,
    _require_uuid,
    canonical_json,
    cr_core_enabled,
    refuse_expired_rollback,
    run_policy_check,
)
from ptt_meta.experiments import CTX_KEY as EXPERIMENT_CTX_KEY
from ptt_meta.experiments import attach_lock as attach_experiment_lock

EXECUTOR_FLAG = "PTT_META_AGENT_EXECUTOR_ENABLED"

logger = logging.getLogger(__name__)

BUDGET_FIELDS = frozenset({"daily_budget", "lifetime_budget"})
WRITE_FIELDS = frozenset({"daily_budget", "lifetime_budget", "status", "name", "url_tags"})

# Stored CR action -> Meta field the executor writes (proposal; lifetime_budget / url_tags have no change_type yet).
FIELD_BY_ACTION: Mapping[str, str] = {
    "set_daily_budget": "daily_budget", "increase_budget": "daily_budget", "decrease_budget": "daily_budget",
    "daily_budget": "daily_budget", "budget": "daily_budget", "lifetime_budget": "lifetime_budget",
    "pause": "status", "resume": "status", "pause_campaign": "status", "pause_adset": "status", "pause_ad": "status",
    "pause_review": "status", "status": "status", "rename": "name", "name": "name", "url_tags": "url_tags",
}
# Budget actions whose direction comes from old/new (proposal: unknown or equal direction counts as an increase).
GENERIC_BUDGET_ACTIONS = frozenset({"set_daily_budget", "daily_budget", "budget", "lifetime_budget"})
_FIXED_CODES: Mapping[str, str] = {
    "increase_budget": "budget_increase", "decrease_budget": "budget_decrease", "pause_review": "pause_adset",
    "pause_adset": "pause_adset", "pause_ad": "pause_ad", "pause_campaign": "pause_campaign_protective",
    "pause": "pause_campaign_protective", "rename": "rename", "name": "rename", "url_tags": "url_tags",
    "resume": "activate",
}
_PAUSE_BY_LEVEL: Mapping[str, str] = {"adset": "pause_adset", "ad": "pause_ad", "campaign": "pause_campaign_protective"}
# Recommendation values seen in D2 ('active' / 'pause') and Meta values (proposal).
_STATUS_VALUES: Mapping[str, str] = {"pause": "PAUSED", "paused": "PAUSED", "active": "ACTIVE", "resume": "ACTIVE",
                                     "activate": "ACTIVE"}

IDENTITY_KEYS = frozenset({"tenant_id", "client_id", "source", "ad_account_id", "object_id", "object_ids",
                           "campaign_id", "playbook_code"})
STORE_KEYS = ("kill_switch_store", "breaker_store", "write_gate")
# Keys a fact provider may never set: identity comes from the CR, stores from the executor, time from the server,
# the autonomy grant (D10) from the promotion ledger, the experiment lock (D12) from the experiment ledger.
FORBIDDEN_FACT_KEYS = IDENTITY_KEYS | frozenset(STORE_KEYS) | frozenset({"policy_store", "environ", "stage",
                                                                         GRANT_CTX_KEY, EXPERIMENT_CTX_KEY})

ERROR_CODES = ("executor_disabled", "write_field_unknown")


class ExecutorDisabled(ChangeRequestError):
    def __init__(self, missing: Sequence[str] = ()) -> None:
        super().__init__("executor_disabled", f"flags off: {', '.join(missing) or EXECUTOR_FLAG}")
        self.missing = tuple(missing)


def executor_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(EXECUTOR_FLAG, environ)


# --- values -----------------------------------------------------------------------------------------------------


def unwrap(value: Any, field: str | None = None) -> Any:
    """{"<field>": X} -> X, {"value": X} -> X, anything else as stored."""
    if isinstance(value, Mapping):
        if field is not None and field in value:
            return value[field]
        if set(value) == {"value"}:
            return value["value"]
    return value


def normalize_value(field: str, value: Any) -> Any:
    """Value in the form Meta takes: budgets as int when integral, status PAUSED / ACTIVE (proposal for D2's
    'pause' / 'active'), text unchanged."""
    if field in BUDGET_FIELDS:
        if isinstance(value, bool):
            return value
        if isinstance(value, float) and value.is_integer():
            return int(value)
        return value
    if field == "status" and isinstance(value, str):
        text = value.strip()
        return _STATUS_VALUES.get(text.lower(), text.upper())
    return value


def write_field(cr_row: Mapping[str, Any]) -> str:
    """Field to write: diff.field when it names a D7 field (proposal), else FIELD_BY_ACTION[action]."""
    diff = cr_row.get("diff")
    if isinstance(diff, Mapping) and diff.get("field") in WRITE_FIELDS:
        return str(diff["field"])
    field = FIELD_BY_ACTION.get(str(cr_row.get("action") or ""))
    if field is None:
        raise ChangeRequestError("write_field_unknown", f"no write field for action {cr_row.get('action')!r}")
    return field


def item_target(cr_row: Mapping[str, Any], item: Mapping[str, Any], field: str,
                edits: Mapping[str, Any] | None = None, *, single: bool = True) -> Any:
    """Target value of one item: the edited value when an Edit & Approve is being applied, else the stored one."""
    raw = item.get("new_value")
    if edits:
        edited = dict(edits.get("items") or {})
        if item.get("object_id") in edited:
            raw = edited[item["object_id"]]
        elif "new_value" in edits and single:
            raw = edits["new_value"]
    if raw is None and single:
        raw = cr_row.get("new_value")
    return normalize_value(field, unwrap(raw, field))


def item_expected(cr_row: Mapping[str, Any], item: Mapping[str, Any], field: str, *, single: bool) -> tuple[Any, str | None]:
    """Value Meta must still hold before the write (optimistic concurrency, 3.8). A one-item CR uses its precondition
    when set, otherwise the item's old_value (proposal). Returns (value, source); source None means unknown."""
    precondition = cr_row.get("precondition")
    if single and precondition is not None:
        value = unwrap(precondition, field)
        if not isinstance(value, Mapping):
            return normalize_value(field, value), "precondition"
    old = item.get("old_value")
    if old is not None:
        value = unwrap(old, field)
        if not isinstance(value, Mapping):
            return normalize_value(field, value), "old_value"
    return None, None


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


# --- policy action / context / params ----------------------------------------------------------------------------


def build_policy_action(cr_row: Mapping[str, Any], items: Sequence[Mapping[str, Any]], *,
                        edits: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Policy action derived from the CR row and its items only (the first item drives code and pct)."""
    action_name = str(cr_row.get("action") or "")
    try:
        field = write_field(cr_row)
    except ChangeRequestError:
        field = None
    first = dict(items[0]) if items else {}
    single = len(items) <= 1
    old = new = None
    if field is not None:
        old, _ = item_expected(cr_row, first, field, single=single)
        if old is None:
            old = normalize_value(field, unwrap(cr_row.get("old_value"), field))
        new = item_target(cr_row, first, field, edits, single=single)
    code = _FIXED_CODES.get(action_name)
    if action_name in GENERIC_BUDGET_ACTIONS:
        o, n = _number(old), _number(new)
        code = "budget_decrease" if o is not None and n is not None and n < o else "budget_increase"
    elif action_name == "status" or (code is None and field == "status"):
        code = "activate" if new == "ACTIVE" else _PAUSE_BY_LEVEL.get(str(cr_row.get("object_level") or ""), "pause_adset")
    action: dict[str, Any] = {"code": code or action_name, "object_id": cr_row.get("external_object_id")}
    o, n = _number(old), _number(new)
    if field in BUDGET_FIELDS and o is not None and n is not None and o > 0:
        action["pct"] = round(abs(n - o) * 100.0 / o, 4)
    if cr_row.get("currency"):
        action["currency"] = cr_row["currency"]
    diff = cr_row.get("diff") if isinstance(cr_row.get("diff"), Mapping) else {}
    playbook = diff.get("playbook_code")
    if playbook:
        action["playbook_code"] = str(playbook)
    if code == "activate" and diff.get("daily_budget") is not None:
        action["daily_budget"] = diff["daily_budget"]
    if action_name == "create_draft" and isinstance(diff.get("draft"), Mapping):
        action["draft"] = diff["draft"]
        adset = diff["draft"].get("adset")
        if isinstance(adset, Mapping) and adset.get("daily_budget") is not None:
            action["daily_budget"] = adset["daily_budget"]
    if str(cr_row.get("source") or "") == "rollback":
        action["rollback"] = True
    return action


def build_policy_context(
    cr_row: Mapping[str, Any],
    items: Sequence[Mapping[str, Any]],
    *,
    fresh_facts: Mapping[str, Any] | None = None,
    stores: Mapping[str, Any] | None = None,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """(ctx, audit). Fresh facts come from a server-side provider; identity, time and store keys in them are dropped
    and listed in audit['dropped_fact_keys']."""
    from ptt_meta.cr_approvals import server_policy_context

    facts = dict(fresh_facts or {})
    dropped = sorted(key for key in facts if key in FORBIDDEN_FACT_KEYS)
    base = {key: value for key, value in facts.items() if key not in FORBIDDEN_FACT_KEYS}
    ctx, audit = server_policy_context(base, cr_row=cr_row, now=now)
    if cr_row.get("external_object_id"):
        ctx["object_id"] = cr_row["external_object_id"]
    if cr_row.get("external_campaign_id"):
        ctx["campaign_id"] = cr_row["external_campaign_id"]
    object_ids = [str(i.get("object_id")) for i in items if i.get("object_id")]
    if object_ids:
        ctx["object_ids"] = object_ids
    diff = cr_row.get("diff") if isinstance(cr_row.get("diff"), Mapping) else {}
    if diff.get("playbook_code"):
        ctx["playbook_code"] = str(diff["playbook_code"])
    for key in STORE_KEYS:
        if stores and stores.get(key) is not None:
            ctx[key] = stores[key]
    if environ is not None:
        ctx["environ"] = environ
    audit["dropped_fact_keys"] = dropped
    return ctx, audit


def server_params(unit: Any, cr_row: Mapping[str, Any], action: Mapping[str, Any],
                  environ: Mapping[str, str] | None) -> Any:
    """Params from the tenant's active policy documents (unit.active_policies()), never from a caller."""
    from ptt_meta.policy_params import resolve_policy_params

    return resolve_policy_params(
        tenant_id=str(cr_row["tenant_id"]), client_id=cr_row.get("client_id"),
        ad_account_id=cr_row.get("external_account_id"), playbook_code=action.get("playbook_code"),
        documents=list(unit.active_policies()), environ=environ,
    )


def caller_action_audit(caller: Mapping[str, Any] | None, server: Mapping[str, Any]) -> dict[str, Any] | None:
    """Audit entry when a caller's action differs from the server-built one (it never decides the outcome)."""
    if caller is None:
        return None
    given = dict(caller)
    if canonical_json(given) == canonical_json(dict(server)):
        return None
    return {"caller_action_ignored": given, "server_action": dict(server)}


def conditions_clearly_worse(cr_row: Mapping[str, Any], fresh_facts: Mapping[str, Any] | None = None) -> bool:
    """Server-side hook for spec 3.8 "conditions clearly worse" (lets the agent recreate an identical CR inside the
    24-hour window). The spec defines no measure and no threshold, so this stays False until a rule is approved."""
    return False


# --- rows on a unit (memory or Postgres) --------------------------------------------------------------------------

CR_ROW_COLUMNS = """id::text, tenant_id::text, client_id::text, status, submitted_by, risk_level, account_timezone,
       source, recommendation_id::text, object_level, external_object_id, external_account_id, external_campaign_id,
       action, change_type, old_value, new_value, precondition, diff, currency, execute_after, expires_at,
       meta_response, policy_version, executed_at, execution_error, verification_status, parent_cr_id::text,
       undo_until, created_at"""
LOCK_CR_ROW_SQL = f"""SELECT {CR_ROW_COLUMNS} FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s FOR UPDATE"""
ITEM_ROWS_SQL = """
SELECT id::text, object_id, old_value, new_value, status FROM change_request_items
WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s
ORDER BY created_at, id
"""
MERGE_META_RESPONSE_SQL = """
UPDATE campaign_write_requests
SET meta_response = COALESCE(meta_response, '{}'::jsonb) || %(patch)s::jsonb, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
RETURNING id
"""
# Keys merge_cr_meta_response never takes: D6 Edit & Approve markers and the D3 kill switch latch have their own writers.
PROTECTED_META_KEYS = frozenset({"cr_edits", "kill_switch_halt"})
_SECRET_MARKERS = ("token", "secret", "password", "authorization", "appsecret")


def _dict_rows(cur: Any) -> list[dict[str, Any]]:
    names = [column[0] for column in cur.description]
    return [dict(zip(names, row)) for row in cur.fetchall()]


def legacy_rls(cur: Any, tenant_id: str) -> None:
    from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

    cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": tenant_id})


def lock_cr_row(unit: Any, cr_id: str) -> dict[str, Any] | None:
    """The CR row, locked FOR UPDATE (Postgres, after STRICT_LEGACY_RLS_SQL) or copied (memory)."""
    if isinstance(unit, _InMemoryUnit):
        row = unit.store.rows.get((unit.tenant, cr_id))
        return dict(row) if row else None
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(LOCK_CR_ROW_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id})
    rows = _dict_rows(unit.cur)
    return rows[0] if rows else None


# --- S2-1b: ad account currency / timezone of a DRAFT, from the tenant's own account row ------------------------

LOCALE_COLUMNS = ("currency", "account_timezone")
FILL_LOCALE_SQL = """
UPDATE campaign_write_requests
SET currency = CASE WHEN COALESCE(currency, '') = '' THEN COALESCE(%(currency)s, currency) ELSE currency END,
    account_timezone = CASE WHEN COALESCE(account_timezone, '') = ''
                            THEN COALESCE(%(account_timezone)s, account_timezone) ELSE account_timezone END,
    updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s AND status = 'DRAFT'
"""
_LOCALE_SAVEPOINT = "s2_1b_account_locale"


def _locale_account(unit: Any, client_id: str, account: str) -> dict[str, Any] | None:
    """The active Meta account row of the CR's client (draft_campaigns.ACCOUNT_SQL, no token columns). A read error
    is rolled back to a savepoint so the CR transaction goes on; it counts as no account."""
    if isinstance(unit, _InMemoryUnit):
        found = unit.store.accounts.get((unit.tenant, client_id, account))
        if not found or found.get("channel", "meta") != "meta" or found.get("status", "active") != "active":
            return None
        return dict(found)
    from ptt_meta.draft_campaigns import ACCOUNT_SQL

    cur = unit.cur
    cur.execute(f"SAVEPOINT {_LOCALE_SAVEPOINT}")
    try:
        legacy_rls(cur, unit.tenant)
        cur.execute(ACCOUNT_SQL.format(token_columns=""),
                    {"tenant_id": unit.tenant, "client_id": client_id, "account": account})
        rows = _dict_rows(cur)
    except Exception as exc:
        cur.execute(f"ROLLBACK TO SAVEPOINT {_LOCALE_SAVEPOINT}")
        logger.warning("account locale read failed: %s", exc.__class__.__name__)
        return None
    cur.execute(f"RELEASE SAVEPOINT {_LOCALE_SAVEPOINT}")
    return rows[0] if rows else None


def fill_account_locale(unit: Any, row: Mapping[str, Any]) -> dict[str, Any]:
    """A DRAFT without currency or account_timezone takes them from its ad account (client_channel_accounts of the
    same tenant and client), normalised by account_locale. Only empty columns are written, never a value already on
    the CR. No account, an invalid value or a read error leaves the CR as it is, so the policy still fails closed on
    CURRENCY; nothing is guessed. Returns the row the policy should read."""
    from ptt_meta.account_locale import account_currency_code, account_timezone_name

    out = dict(row)
    missing = [name for name in LOCALE_COLUMNS if not str(row.get(name) or "").strip()]
    client, account = str(row.get("client_id") or ""), str(row.get("external_account_id") or "")
    if row.get("status") != "DRAFT" or not missing or not client or not account:
        return out
    found = _locale_account(unit, client, account)
    if found is None:
        return out
    values = {"currency": account_currency_code(found), "account_timezone": account_timezone_name(found)}
    fill = {name: values[name] for name in missing if values[name]}
    if not fill:
        return out
    if isinstance(unit, _InMemoryUnit):
        stored = unit.store.rows[(unit.tenant, str(row["id"]))]
        stored.update(fill)
    else:
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(FILL_LOCALE_SQL, {"tenant_id": unit.tenant, "cr_id": str(row["id"]),
                                           "currency": fill.get("currency"),
                                           "account_timezone": fill.get("account_timezone")})
    out.update(fill)
    return out


def cr_items(unit: Any, cr_id: str) -> list[dict[str, Any]]:
    if isinstance(unit, _InMemoryUnit):
        return [dict(i) for i in unit.store.items if i["tenant_id"] == unit.tenant and i["cr_id"] == cr_id]
    unit.cur.execute(ITEM_ROWS_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id})
    return _dict_rows(unit.cur)


def scrub(value: Any) -> Any:
    """Drop keys that look like credentials, recursively (Meta answers stored in meta_response)."""
    if isinstance(value, Mapping):
        return {str(k): scrub(v) for k, v in value.items()
                if not any(marker in str(k).lower() for marker in _SECRET_MARKERS)}
    if isinstance(value, (list, tuple)):
        return [scrub(v) for v in value]
    return value


def _patch(patch: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(patch, Mapping) or not patch:
        raise ValueError("patch must be a non-empty mapping")
    protected = sorted(set(patch) & PROTECTED_META_KEYS)
    if protected:
        raise ValueError(f"merge_cr_meta_response does not write {protected}")
    return scrub(dict(patch))


def merge_cr_meta_response(cur: Any, *, tenant_id: str, cr_id: str, patch: Mapping[str, Any]) -> None:
    """meta_response = COALESCE(meta_response, '{}') || patch on the caller's transaction (legacy RLS set first).
    Top-level keys in `patch` replace the same keys; every other key (cr_edits, kill_switch_halt, ...) is kept."""
    body = _patch(patch)
    legacy_rls(cur, tenant_id)
    cur.execute(MERGE_META_RESPONSE_SQL, {"tenant_id": tenant_id, "cr_id": cr_id, "patch": canonical_json(body)})
    if cur.fetchone() is None:
        raise ChangeRequestError("not_found")


def merge_meta_response(unit: Any, cr_id: str, patch: Mapping[str, Any]) -> None:
    """merge_cr_meta_response on a unit; the in-memory version is the same top-level dict merge."""
    if isinstance(unit, _InMemoryUnit):
        body = _patch(patch)
        row = unit.store.rows.get((unit.tenant, cr_id))
        if row is None:
            raise ChangeRequestError("not_found")
        merged = dict(row.get("meta_response") or {})
        merged.update(body)
        row["meta_response"] = merged
        return
    merge_cr_meta_response(unit.cur, tenant_id=unit.tenant, cr_id=cr_id, patch=patch)


# --- create stage on the server clock (A2) ----------------------------------------------------------------------


def run_policy_check_server(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    fresh_facts: Mapping[str, Any] | None = None,
    stores: Mapping[str, Any] | None = None,
    actor_id: str | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
) -> Any:
    """run_policy_check (create stage) with server inputs: action from the CR, params from the tenant's policies,
    time = server now in the CR's account_timezone. Only with the D7 flag on; run_policy_check itself is unchanged
    (D5 callers may still pass local_time)."""
    from ptt_meta.cr_approvals import server_now

    if not executor_enabled(environ) or not cr_core_enabled(environ):
        raise ExecutorDisabled([name for name, on in ((EXECUTOR_FLAG, executor_enabled(environ)),
                                                      ("PTT_META_AGENT_CR_CORE_ENABLED", cr_core_enabled(environ)))
                                if not on])
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    moment = server_now(now)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ChangeRequestError("not_found")
        refuse_expired_rollback(row, stage="create", actor_id=actor_id)
        row = fill_account_locale(unit, row)
        items = cr_items(unit, cr)
        action = build_policy_action(row, items)
        ctx, _ = build_policy_context(row, items, fresh_facts=fresh_facts, stores=stores, now=moment)
        params = server_params(unit, row, action, environ)
        attach_experiment_lock(unit, row, items, ctx, environ)
    from ptt_meta.autonomy_promotion import AutonomyHook

    return run_policy_check(repo, tenant_id=tenant, cr_id=cr, action=action, context=ctx, actor_id=actor_id,
                            params=params, environ=environ, now=moment,
                            autonomy=AutonomyHook(environ=environ, now=moment))
