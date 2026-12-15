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
from typing import Mapping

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
    if not re.fullmatch(r"(?:B|C)\d+", batch):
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
)

_BY_NAME = {flag.name: flag for flag in CATALOG}


def flag_enabled(name: str, environ: Mapping[str, str] | None = None) -> bool:
    """Return True only for a catalog flag set to 1/true/yes/on.

    Missing names, unknown names, and any other value are OFF. Reading a flag
    does not mutate the environment.
    """
    if name not in _BY_NAME:
        return False
    source = os.environ if environ is None else environ
    raw = source.get(name)
    if raw is None:
        return False
    return raw.strip().lower() in _TRUTHY


def catalog_flags() -> tuple[AgentFlag, ...]:
    return CATALOG
