"""GĐ3 D9 (FR-9.11, FR-1.4): progress towards 500 Marketing API calls in 15 days before applying for Full access.

Read-only count of meta_api_calls rows in the sliding window (now - 15 days, now], now = server clock. Reads and
writes both count (the spec says "Marketing API calls"). Limits of the data:
- gateway.read_graph writes a row only when the account carries a tenant_id; write_gateway only with
  persist_calls=True; calls made outside these two (legacy graph_insights path with the gateway flag off, Zalo,
  scripts) are not in the table, so the count is a lower bound;
- Full access is granted per Meta app; this counts per tenant (optionally per ad account).
One tenant at a time: app.tenant_id + app.meta_tenant_rls = 'on' (transaction-local) and the tenant filter in SQL.
No Meta call, no API route.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

FULL_ACCESS_CALLS = 500
FULL_ACCESS_WINDOW_DAYS = 15

TENANT_RLS_SQL = "SELECT set_config('app.tenant_id', %(tenant_id)s, true), set_config('app.meta_tenant_rls', 'on', true)"
COUNT_SQL = """
SELECT ad_account_id, COUNT(*)::int, MIN(created_at)
FROM meta_api_calls
WHERE tenant_id = %(tenant_id)s::uuid AND created_at > %(start)s AND created_at <= %(now)s
  AND (%(ad_account_id)s::text IS NULL OR ad_account_id = %(ad_account_id)s::text)
GROUP BY ad_account_id
"""


@dataclass(frozen=True)
class FullAccessProgress:
    tenant_id: str
    ad_account_id: str | None  # None: every ad account of the tenant
    count: int
    threshold: int
    missing: int
    eligible: bool
    window_start: datetime
    window_end: datetime
    earliest_leaves_at: datetime | None  # when the oldest counted call drops out of the window

    def as_dict(self) -> dict[str, Any]:
        return {"tenant_id": self.tenant_id, "ad_account_id": self.ad_account_id, "count": self.count,
                "threshold": self.threshold, "missing": self.missing, "eligible": self.eligible,
                "window_start": self.window_start.isoformat(), "window_end": self.window_end.isoformat(),
                "earliest_leaves_at": self.earliest_leaves_at.isoformat() if self.earliest_leaves_at else None}


def _utc(moment: datetime) -> datetime:
    return moment.replace(tzinfo=timezone.utc) if moment.tzinfo is None else moment.astimezone(timezone.utc)


def window(now: datetime, days: int = FULL_ACCESS_WINDOW_DAYS) -> tuple[datetime, datetime]:
    end = _utc(now)
    return end - timedelta(days=days), end


def progress(tenant_id: str, count: int, earliest: datetime | None, *, now: datetime,
             ad_account_id: str | None = None, threshold: int = FULL_ACCESS_CALLS,
             days: int = FULL_ACCESS_WINDOW_DAYS) -> FullAccessProgress:
    start, end = window(now, days)
    leaves = _utc(earliest) + timedelta(days=days) if earliest is not None and count else None
    return FullAccessProgress(tenant_id, ad_account_id, count, threshold, max(threshold - count, 0),
                              count >= threshold, start, end, leaves)


def progress_from_calls(tenant_id: str, calls: Iterable[tuple[str, str, datetime]], *, now: datetime,
                        ad_account_id: str | None = None) -> FullAccessProgress:
    """Same rule over (tenant_id, ad_account_id, created_at) tuples, for callers without a database."""
    start, end = window(now)
    times = [_utc(at) for tenant, account, at in calls
             if tenant == tenant_id and (ad_account_id is None or account == ad_account_id)
             and start < _utc(at) <= end]
    return progress(tenant_id, len(times), min(times) if times else None, now=now, ad_account_id=ad_account_id)


def full_access_progress(conn: Any, tenant_id: str, *, now: datetime, ad_account_id: str | None = None,
                         by_ad_account: bool = False) -> FullAccessProgress | list[FullAccessProgress]:
    """Tenant total (or one ad account); by_ad_account=True gives one entry per ad account, highest count first."""
    tenant = str(tenant_id or "").strip()
    if not tenant:
        raise ValueError("tenant_required")
    start, end = window(now)
    with conn.cursor() as cur:
        cur.execute(TENANT_RLS_SQL, {"tenant_id": tenant})
        cur.execute(COUNT_SQL, {"tenant_id": tenant, "start": start, "now": end, "ad_account_id": ad_account_id})
        rows = [(str(r[0]), int(r[1]), r[2]) for r in cur.fetchall()]
    conn.commit()
    if by_ad_account:
        found = [progress(tenant, n, first, now=end, ad_account_id=account) for account, n, first in rows]
        return sorted(found, key=lambda p: (-p.count, p.ad_account_id or ""))
    total = sum(n for _, n, _ in rows)
    firsts = [first for _, _, first in rows if first is not None]
    return progress(tenant, total, min(firsts) if firsts else None, now=end, ad_account_id=ad_account_id)
