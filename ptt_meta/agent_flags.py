"""Feature flags for the Meta Ads AI Agent.

Every flag defaults OFF. Nothing in GĐ0–GĐ1 may change existing behaviour
unless the matching flag is on. This module only reads flags; B0 does not
branch any existing Meta code on them.

NestJS reads the same names in services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Any, Mapping

_TRUTHY = {"1", "true", "yes", "on"}
_NAME_RE = re.compile(r"^PTT_META_AGENT_[A-Z0-9_]+_ENABLED$")


@dataclass(frozen=True)
class AgentFlag:
    """A declared agent flag. `batch` is the batch that may wire behaviour."""

    name: str
    batch: str


def is_agent_flag_name(name: str) -> bool:
    return _NAME_RE.fullmatch(name) is not None


def _declared(name: str, batch: str) -> AgentFlag:
    if not is_agent_flag_name(name):
        raise ValueError(f"invalid agent flag name: {name}")
    if not re.fullmatch(r"(?:B|C|D)\d+|TC\d+|T4\.\d+", batch):
        raise ValueError(f"invalid batch id for {name}: {batch}")
    return AgentFlag(name=name, batch=batch)


# Declared in B0. No caller in existing Meta code reads these yet.
# Descriptions live in docs/meta-agent-flags.md.
CATALOG: tuple[AgentFlag, ...] = (
    _declared("PTT_META_AGENT_ACCOUNT_CURRENCY_ENABLED", "B1"),
    _declared("PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED", "B2"),
    _declared("PTT_META_AGENT_TENANT_RLS_ENABLED", "B3"),
    _declared("PTT_META_AGENT_AUDIT_LOG_ENABLED", "B4"),
    _declared("PTT_META_AGENT_TENANT_RBAC_ENABLED", "B4"),
    _declared("PTT_META_AGENT_GATEWAY_ENABLED", "B5"),
    _declared("PTT_META_AGENT_AD_LEVEL_INSIGHTS_ENABLED", "B6"),
    _declared("PTT_META_AGENT_ALERT_DISPATCH_ENABLED", "B7"),
    _declared("PTT_META_AGENT_ZALO_ENABLED", "B7"),
    _declared("PTT_META_AGENT_HOT_SYNC_ENABLED", "B8"),
    _declared("PTT_META_AGENT_DIGEST_ENABLED", "B9"),
    _declared("PTT_META_AGENT_AUDIT_RULES_ENABLED", "B10"),
    _declared("PTT_META_AGENT_LEARNING_SYNC_ENABLED", "B10"),
    _declared("PTT_META_AGENT_ACCOUNT_HEALTH_ENABLED", "B11"),
    _declared("PTT_META_AGENT_SEASONALITY_ENABLED", "B12"),
    _declared("PTT_META_AGENT_HANDOFF_ENABLED", "B12"),
    _declared("PTT_META_AGENT_SIGNAL_QUALITY_ENABLED", "B13"),
    _declared("PTT_META_AGENT_DECISION_LOG_ENABLED", "B14"),
    _declared("PTT_META_AGENT_BRAND_KB_ENABLED", "B15"),
    _declared("PTT_META_AGENT_SAC_AUDIT_ENABLED", "B16"),
    # GĐ2 names only. C0 does not branch any behaviour on these.
    _declared("PTT_META_AGENT_RECOMMENDATIONS_ENABLED", "C1"),
    _declared("PTT_META_AGENT_PACING_FORECAST_ENABLED", "C3"),
    _declared("PTT_META_AGENT_POLICY_SIM_ENABLED", "C4"),
    _declared("PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED", "C7"),
    _declared("PTT_META_AGENT_PREFLIGHT_ENABLED", "C8"),
    _declared("PTT_META_AGENT_AUDIT_FULL_ENABLED", "C9"),
    _declared("PTT_META_AGENT_AGENT_LOOP_ENABLED", "C10"),
    _declared("PTT_META_AGENT_SHADOW_ENABLED", "C10"),
    _declared("PTT_META_AGENT_TRUST_SCORE_ENABLED", "C11"),
    _declared("PTT_META_AGENT_BACKTEST_ENABLED", "C12"),
    _declared("PTT_META_AGENT_CLIENT_MEMORY_ENABLED", "C13"),
    _declared("PTT_META_AGENT_AGENT_ROLES_ENABLED", "C14"),
    _declared("PTT_META_AGENT_LLM_ENABLED", "C15"),
    _declared("PTT_META_AGENT_CHAT_ENABLED", "C16"),
    _declared("PTT_META_AGENT_NARRATIVE_REPORT_ENABLED", "C17"),
    _declared("PTT_META_AGENT_UTM_CAPTURE_ENABLED", "C18"),
    _declared("PTT_META_AGENT_PROJECT_DIM_ENABLED", "C18"),
    # GĐ3 names only (D0). Nothing reads these yet; the batch is the planned wiring batch.
    # D11-D12 (M10 drafts, audiences, experiments, bandit) belong to GĐ3b and stay closed
    # until the pilot gate. Batches follow the GĐ3 plan, section 6.1.
    _declared("PTT_META_AGENT_CR_CORE_ENABLED", "D2"),
    _declared("PTT_META_AGENT_KILL_SWITCH_ENABLED", "D3"),
    _declared("PTT_META_AGENT_BREAKERS_ENABLED", "D4"),
    _declared("PTT_META_AGENT_WRITE_GATEWAY_ENABLED", "D4"),
    _declared("PTT_META_AGENT_POLICY_LIVE_ENABLED", "D5"),
    _declared("PTT_META_AGENT_CR_APPROVAL_ENABLED", "D6"),
    _declared("PTT_META_AGENT_EXECUTOR_ENABLED", "D7"),
    _declared("PTT_META_AGENT_ROLLBACK_ENABLED", "D8"),
    _declared("PTT_META_AGENT_TOKEN_ROTATION_ENABLED", "D9"),
    _declared("PTT_META_AGENT_L2_AUTO_ENABLED", "D10"),
    _declared("PTT_META_AGENT_L3_PLAYBOOKS_ENABLED", "D10"),
    _declared("PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED", "D11"),
    _declared("PTT_META_AGENT_AUDIENCES_ENABLED", "D12"),
    _declared("PTT_META_AGENT_EXPERIMENTS_ENABLED", "D12"),
    _declared("PTT_META_AGENT_BANDIT_ENABLED", "D12"),
)

# ops-web page flag for GĐ3, read at build time by Next. Listed here so the
# 16-name GĐ3 set is checked in one place; flag_enabled() still only reads CATALOG.
GD3_UI_FLAGS: tuple[str, ...] = ("NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED",)

# Emergency stop. Not an _ENABLED flag: when set, every Meta write is refused,
# whatever the other flags say. Default 0. The write gateway (D4) reads it.
KILL_K0 = "PTT_META_AGENT_KILL_K0"

# S2-1 dry-run wiring of ptt_meta/cr_api.py (write gate on MetaWriteMock, reader from the database). Not one of the
# 16 GĐ3 names, so it stays out of CATALOG and flag_enabled() never sees it. Default 0. It only takes effect together
# with PTT_META_CAMPAIGN_WRITE_STUB=1 (ptt_meta/cr_api_runtime.py).
GD3_STUB_RUNTIME = "PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED"

# S2-2 background pass over the change-request life cycle (python -m ptt_meta.gd3_worker --once). Out of CATALOG for
# the same reason. Default 0; the worker also needs the runtime stub above.
GD3_WORKER = "PTT_META_AGENT_GD3_WORKER_ENABLED"

# S2-3 real Meta writes for the L1 pilot (ptt_meta/campaign_write.real_write_mode). Out of CATALOG for the same
# reason. Default 0; it also needs PTT_META_CAMPAIGN_WRITE_PILOT=1, PTT_META_CAMPAIGN_WRITE_STUB=0, K0 not engaged
# and a non-empty PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS.
GD3_REAL_WRITE = "PTT_META_AGENT_GD3_REAL_WRITE_ENABLED"

# Content Agent (GĐC1–GĐC3), names only (E0). Nothing reads these yet; the batch is the spec v2.6 task (TC.1–TC.14)
# that will wire it. Kept out of CATALOG so flag_enabled() and the ads catalog checks are unchanged; read them with
# content_flag_enabled().
CONTENT_CATALOG: tuple[AgentFlag, ...] = (
    _declared("PTT_META_AGENT_CONTENT_PLANNING_ENABLED", "TC1"),
    _declared("PTT_META_AGENT_CONTENT_GENERATION_ENABLED", "TC2"),
    _declared("PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED", "TC5"),
    _declared("PTT_META_AGENT_ASSET_GENERATION_ENABLED", "TC3"),
    _declared("PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED", "TC4"),
    _declared("PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED", "TC4"),
    _declared("PTT_META_AGENT_CONTENT_APPROVAL_ENABLED", "TC6"),
    _declared("PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED", "TC7"),
    _declared("PTT_META_AGENT_CONTENT_PUBLISH_ENABLED", "TC8"),
    _declared("PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED", "TC8"),
    _declared("PTT_META_AGENT_CONTENT_KILL_K6_ENABLED", "TC9"),
    _declared("PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED", "TC10"),
    _declared("PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED", "TC14"),
    _declared("PTT_META_AGENT_CONTENT_ENGAGEMENT_ENABLED", "TC11"),
    _declared("PTT_META_AGENT_CONTENT_AUTO_REPLY_ENABLED", "TC12"),
)

# ops-web page flag for the Content Agent, read at build time by Next. No page reads it yet.
CONTENT_UI_FLAGS: tuple[str, ...] = ("NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED",)

# Live Anthropic transport for Content Agent E3 only. Out of CONTENT_CATALOG so the 15 server
# names stay unchanged. Default OFF. Other llm_gateway callers keep default_transport.
CONTENT_LLM_LIVE = "PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED"

# One default-off flag per vendor. Effective only while PTT_META_AGENT_LLM_ENABLED is on.
LLM_PROVIDER_FLAGS = (
    "PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED",
    "PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED",
    "PTT_META_AGENT_LLM_PROVIDER_GEMINI_ENABLED",
    "PTT_META_AGENT_LLM_PROVIDER_XAI_ENABLED",
)

# GĐ4 CRM flags. Kept out of CATALOG so ads catalog checks (batches B/C/D only) stay unchanged.
GD4_CATALOG: tuple[AgentFlag, ...] = (
    _declared("PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED", "T4.1"),
    _declared("PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED", "T4.3"),
    _declared("PTT_META_AGENT_CRM_CPQL_ENABLED", "T4.4"),
    _declared("PTT_META_AGENT_CRM_RULE_SCORE_ENABLED", "T4.4"),
    _declared("PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED", "T4.5"),
    _declared("PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", "T4.6"),
)

_BY_NAME = {flag.name: flag for flag in CATALOG}
_CONTENT_BY_NAME = {flag.name: flag for flag in CONTENT_CATALOG}
_GD4_BY_NAME = {flag.name: flag for flag in GD4_CATALOG}


def _env_on(raw: str | None) -> bool:
    return raw is not None and raw.strip().lower() in _TRUTHY


def _runtime_or_env(name: str, environ: Mapping[str, str] | None, env_on: bool) -> bool:
    """Env-only unless a process DB reader is installed. Unset env + no reader stays OFF."""
    try:
        from ptt_meta.feature_flag_runtime import current_flag_reader, effective_flag_runtime, env_decision
    except Exception:
        return env_on
    source = os.environ if environ is None else environ
    raw = source.get(name) if source is not None else None
    decision = env_decision(raw)
    if decision == "locked_off":
        return False
    if decision == "on":
        return True
    if current_flag_reader() is None:
        return env_on
    return effective_flag_runtime(name, source).enabled


def flag_enabled(name: str, environ: Mapping[str, str] | None = None) -> bool:
    """Return True only for a catalog flag set to 1/true/yes/on.

    Missing names, unknown names, and any other value are OFF. Reading a flag
    does not mutate the environment.

    When a process DB reader is installed (workers), unset env may take the DB value.
    Without a reader the result is unchanged from the original env-only check.
    """
    if name not in _BY_NAME:
        return False
    source = os.environ if environ is None else environ
    raw = source.get(name)
    env_on = _env_on(raw)
    return _runtime_or_env(name, environ, env_on)


def catalog_flags() -> tuple[AgentFlag, ...]:
    return CATALOG


def gd3_flag_names() -> tuple[str, ...]:
    """The 16 GĐ3 names: 15 server flags (batch D*) and the ops-web page flag."""
    return tuple(flag.name for flag in CATALOG if flag.batch.startswith("D")) + GD3_UI_FLAGS


def content_flag_enabled(name: str, environ: Mapping[str, str] | None = None) -> bool:
    """Return True only for a CONTENT_CATALOG flag set to 1/true/yes/on.

    Missing names, ads catalog names, the ops-web page flag and any other value are OFF.
    """
    if name not in _CONTENT_BY_NAME:
        return False
    source = os.environ if environ is None else environ
    raw = source.get(name)
    env_on = raw is not None and raw.strip().lower() in _TRUTHY
    return _runtime_or_env(name, environ, env_on)


def content_flag_names() -> tuple[str, ...]:
    """The 16 Content Agent names: 15 server flags (batch TC*) and the ops-web page flag."""
    return tuple(flag.name for flag in CONTENT_CATALOG) + CONTENT_UI_FLAGS


def content_llm_live_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """True only when the Content live-transport flag is 1/true/yes/on. Default OFF."""
    source = os.environ if environ is None else environ
    raw = source.get(CONTENT_LLM_LIVE)
    env_on = raw is not None and raw.strip().lower() in _TRUTHY
    return _runtime_or_env(CONTENT_LLM_LIVE, environ, env_on)


def gd4_flag_enabled(name: str, environ: Mapping[str, str] | None = None) -> bool:
    """Return True only for a GD4_CATALOG flag set to 1/true/yes/on. Default OFF."""
    if name not in _GD4_BY_NAME:
        return False
    source = os.environ if environ is None else environ
    raw = source.get(name)
    env_on = raw is not None and raw.strip().lower() in _TRUTHY
    return _runtime_or_env(name, environ, env_on)


def gd4_flag_names() -> tuple[str, ...]:
    return tuple(flag.name for flag in GD4_CATALOG)


def crm_value_split_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return gd4_flag_enabled("PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED", environ)


def crm_attribution_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return gd4_flag_enabled("PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED", environ)


def crm_cpql_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return gd4_flag_enabled("PTT_META_AGENT_CRM_CPQL_ENABLED", environ)


def crm_rule_score_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return gd4_flag_enabled("PTT_META_AGENT_CRM_RULE_SCORE_ENABLED", environ)


def crm_revenue_sync_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return gd4_flag_enabled("PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED", environ)


def crm_kpi_recommend_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return gd4_flag_enabled("PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", environ)


def k0_blocks_writes(environ: Mapping[str, str] | None = None) -> bool:
    """True when K0 is engaged or the K0 state cannot be read. Fail-closed."""
    try:
        return bool(kill_k0_engaged(environ))
    except Exception:
        return True


def kill_k0_engaged(environ: Mapping[str, str] | None = None) -> bool:
    """True when PTT_META_AGENT_KILL_K0 is 1/true/yes/on. Missing or any other value is not engaged."""
    source = os.environ if environ is None else environ
    raw = source.get(KILL_K0)
    return raw is not None and raw.strip().lower() in _TRUTHY


def gd3_stub_runtime_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """True when PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED is 1/true/yes/on. Missing or any other value is off."""
    source = os.environ if environ is None else environ
    raw = source.get(GD3_STUB_RUNTIME)
    env_on = raw is not None and raw.strip().lower() in _TRUTHY
    return _runtime_or_env(GD3_STUB_RUNTIME, environ, env_on)


def gd3_worker_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """True when PTT_META_AGENT_GD3_WORKER_ENABLED is 1/true/yes/on. Missing or any other value is off."""
    source = os.environ if environ is None else environ
    raw = source.get(GD3_WORKER)
    env_on = raw is not None and raw.strip().lower() in _TRUTHY
    return _runtime_or_env(GD3_WORKER, environ, env_on)


def gd3_real_write_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """True when PTT_META_AGENT_GD3_REAL_WRITE_ENABLED is 1/true/yes/on. Missing or any other value is off."""
    source = os.environ if environ is None else environ
    raw = source.get(GD3_REAL_WRITE)
    env_on = raw is not None and raw.strip().lower() in _TRUTHY
    return _runtime_or_env(GD3_REAL_WRITE, environ, env_on)


def flag_enabled_effective(
    name: str,
    environ: Mapping[str, str] | None = None,
    *,
    tenant_id: str | None = None,
    reader: Any = None,
) -> bool:
    """Effective ads/content/GĐ4/runtime flag. No reader and unset env is OFF."""
    from ptt_meta.feature_flag_runtime import effective_flag_runtime

    known = (
        name in _BY_NAME
        or name in _CONTENT_BY_NAME
        or name in _GD4_BY_NAME
        or name in {GD3_STUB_RUNTIME, GD3_WORKER, GD3_REAL_WRITE, CONTENT_LLM_LIVE}
        or name in LLM_PROVIDER_FLAGS
    )
    if not known:
        return False
    return effective_flag_runtime(name, environ, tenant_id=tenant_id, reader=reader).enabled
