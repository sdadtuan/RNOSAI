"""Per-tenant budget-recommendation publish job (review D10 A2). A plain function for tests / internal CLI: not wired to
ptt-worker, systemd or any timer, no Meta call, no model.

Each active tenant gets one publish_budget_recommendations_from_fetch run inside its own tenant_context, so
action.old comes from that tenant's latest structure snapshot. A failure in one tenant is recorded and the next
tenant still runs. Rows are saved into the store the caller passes (RecommendationStore in memory, or
PostgresRecommendationStore via run_budget_recommendations_to_postgres since D14), and save_recommendation keeps one
row per idempotency key, so a re-run does not duplicate. The read-only GET path (fetch_budget_recommendations(store=None)) is unchanged.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Iterable

from ptt_meta.recommendations import recommendations_enabled


@dataclass
class BudgetPublishRun:
    skipped: str | None = None
    tenants: list[str] = field(default_factory=list)
    published: dict[str, int] = field(default_factory=dict)
    errors: list[tuple[str, str]] = field(default_factory=list)


def run_budget_recommendations_per_tenant(
    store_for: Callable[[str], Any],
    *,
    connect: Callable[[], Any] | None = None,
    tenants: Iterable[str] | None = None,
    client_id: str | None = None,
    window_days: int = 7,
) -> BudgetPublishRun:
    """`store_for(tenant_id)` returns the store of that tenant. `tenants` overrides the active-tenants query."""
    from ptt_meta.budget_recommend import publish_budget_recommendations_from_fetch

    out = BudgetPublishRun()
    if not recommendations_enabled():
        out.skipped = "recommendations_disabled"
        return out
    if tenants is None:
        if connect is None:
            raise ValueError("connect_or_tenants_required")
        from ptt_meta.workflow_worker import list_active_tenants

        tenants = list_active_tenants(connect)
    for tenant in [str(t).strip() for t in tenants if str(t or "").strip()]:
        out.tenants.append(tenant)
        try:
            store = store_for(tenant)
            before = len(store.list_for(tenant))
            publish_budget_recommendations_from_fetch(store, tenant, client_id=client_id, window_days=window_days)
            out.published[tenant] = len(store.list_for(tenant)) - before
        except Exception as exc:  # one tenant never stops the others
            out.errors.append((tenant, exc.__class__.__name__))
    return out


def run_budget_recommendations_to_postgres(
    connect: Callable[[], Any],
    *,
    tenants: Iterable[str] | None = None,
    client_id: str | None = None,
    window_days: int = 7,
) -> BudgetPublishRun:
    """D14 A6: the same per-tenant run, saving into meta_recommendations through PostgresRecommendationStore (one
    store per tenant). Still a plain function: not wired to any worker or timer; the read-only GET is unchanged."""
    from ptt_meta.recommendation_pg_store import pg_store_for

    return run_budget_recommendations_per_tenant(pg_store_for(connect), connect=connect, tenants=tenants,
                                                 client_id=client_id, window_days=window_days)
