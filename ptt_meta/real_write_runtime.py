"""S2-3: what cr_api and the worker use in real-write mode (campaign_write.real_write_mode).

- real_write_gate: WriteQuotaGate on GraphWriteTransport. Its tier is the ad account's access_tier
  (real_write_pilot.access_tier, limited by default) and its quota ledger counts, from the database, every item the
  executor has sent or was about to send (RealQuotaSource), plus what only this process knows (reads, Meta's usage
  headers);
- GraphReader for AC-9, verify and rollback;
- daily_performance_metrics: the MetricsProvider of cr_verify, before / after around executed_at.
"""
from __future__ import annotations

import logging
import math
from dataclasses import replace
from datetime import date, datetime, timedelta
from typing import Any, Callable, Mapping

from ptt_meta.write_gateway import WRITE_POINTS, QuotaLedger, WriteQuotaGate

logger = logging.getLogger(__name__)

# Item states of an execution that went to (or were about to go to) Meta; "waiting" is a send Meta refused.
SENT_STATES = ("dispatching", "applied", "failed", "unknown", "waiting")
REAL_QUOTA_SQL = """
SELECT r.status, r.executed_at,
       r.meta_response -> 'execution' ->> 'finished_at' AS finished_at,
       r.meta_response -> 'execution' ->> 'started_at' AS started_at,
       e.entry ->> 'attempts' AS attempts
FROM campaign_write_requests r
CROSS JOIN LATERAL jsonb_each(
    CASE WHEN jsonb_typeof(r.meta_response -> 'execution' -> 'items') = 'object'
         THEN r.meta_response -> 'execution' -> 'items' ELSE '{}'::jsonb END) AS e(object_id, entry)
WHERE r.tenant_id = %(tenant_id)s::uuid AND r.external_account_id = ANY(%(accounts)s)
  AND e.entry ->> 'state' = ANY(%(states)s)
"""


def _moment(value: Any) -> datetime | None:
    from ptt_meta.cr_api_runtime import _moment as parse

    return parse(value)


def _attempts(value: Any) -> int:
    try:
        return max(0, int(str(value)))
    except (TypeError, ValueError):
        return 0


def quota_points(rows: list[Mapping[str, Any]], now: datetime, window: timedelta) -> list[tuple[datetime, int]]:
    """WRITE_POINTS per attempt of every sent item still in the window. An execution still running counts at `now`;
    a finished one at its latest stamp (finished_at / executed_at / started_at), never before the send itself."""
    spent = []
    for row in rows:
        attempts = _attempts(row.get("attempts"))
        if attempts < 1:
            continue
        if row.get("status") == "EXECUTING":
            stamp = now
        else:
            stamps = [s for s in (_moment(row.get("finished_at")), _moment(row.get("executed_at")),
                                  _moment(row.get("started_at"))) if s is not None]
            stamp = max(stamps) if stamps else now
        if now - stamp < window:
            spent.append((stamp, WRITE_POINTS * attempts))
    return spent


class RealQuotaSource:
    """Points spent on (tenant, ad account) in the window, from the executions stored in the database (legacy RLS +
    tenant filter, each read its own transaction)."""

    def __init__(self, repo: Any) -> None:
        self.repo = repo

    def __call__(self, key: tuple[str, str], now: datetime, window: timedelta) -> list[tuple[datetime, int]]:
        from ptt_meta.change_requests import _InMemoryUnit
        from ptt_meta.cr_server_inputs import _dict_rows, legacy_rls
        from ptt_meta.real_write_pilot import account_candidates

        tenant, account = key
        accounts = account_candidates(account)
        with self.repo.unit(tenant) as unit:
            if isinstance(unit, _InMemoryUnit):
                rows = []
                for (owner, _), row in unit.store.rows.items():
                    if owner != unit.tenant or str(row.get("external_account_id") or "") not in accounts:
                        continue
                    execution = (row.get("meta_response") or {}).get("execution") or {}
                    items = execution.get("items") if isinstance(execution.get("items"), Mapping) else {}
                    for entry in items.values():
                        if isinstance(entry, Mapping) and entry.get("state") in SENT_STATES:
                            rows.append({"status": row.get("status"), "executed_at": row.get("executed_at"),
                                         "finished_at": execution.get("finished_at"),
                                         "started_at": execution.get("started_at"), "attempts": entry.get("attempts")})
            else:
                legacy_rls(unit.cur, unit.tenant)
                unit.cur.execute(REAL_QUOTA_SQL, {"tenant_id": unit.tenant, "accounts": accounts,
                                                  "states": list(SENT_STATES)})
                rows = _dict_rows(unit.cur)
        return quota_points(rows, now, window)


class RealQuotaLedger(QuotaLedger):
    """Writes: the database (RealQuotaSource) holds every item before it is sent, stamped no earlier than the send, so
    it holds this process's writes too; the larger of the two only avoids counting them twice. Reads and the usage
    Meta reports (calibrate) exist only here and are always added. A failed read is an exhausted window."""

    def __init__(self, source: Callable[[tuple[str, str], datetime, timedelta], list[tuple[datetime, int]]]) -> None:
        super().__init__()
        self._source = source
        self.extra: dict[tuple[str, str], list[tuple[datetime, int]]] = {}

    def spend(self, key: tuple[str, str], points: int, now: datetime) -> None:
        if points == WRITE_POINTS:
            super().spend(key, points, now)
        else:
            self.extra.setdefault(key, []).append((now, points))

    def calibrate(self, key: tuple[str, str], snapshot: Any, limit: int | None, now: datetime) -> None:
        if snapshot.util_pct is not None and limit:
            target = math.ceil(limit * min(snapshot.util_pct, 100.0) / 100.0)
            current = self.used(key, now)
            if target > current:
                self.extra.setdefault(key, []).append((now, target - current))
        if snapshot.regain_seconds:
            self.block(key, now + timedelta(seconds=snapshot.regain_seconds))

    def _live(self, key: tuple[str, str], now: datetime) -> list[tuple[datetime, int]]:
        from ptt_meta.cr_api_runtime import UNREADABLE_POINTS

        own = super()._live(key, now)
        extra = [(t, p) for t, p in self.extra.get(key, []) if now - t < self.window]
        self.extra[key] = extra
        try:
            shared = self._source(key, now, self.window)
        except Exception as exc:
            logger.warning("real quota read failed: %s", exc.__class__.__name__)
            return [*own, *extra, (now, UNREADABLE_POINTS)]
        writes = shared if sum(p for _, p in shared) >= sum(p for _, p in own) else own
        return [*writes, *extra]


class RealWriteQuotaGate(WriteQuotaGate):
    """WriteQuotaGate whose tier is read per ad account (limited unless the settings say full)."""

    def __init__(self, *, tier_reader: Callable[[str, str], str], **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._tier_reader = tier_reader

    def tier_for(self, tenant_id: str, ad_account_id: str) -> str:
        from ptt_meta.real_write_pilot import TIER_FULL, TIER_LIMITED

        try:
            tier = self._tier_reader(tenant_id, ad_account_id)
        except Exception as exc:
            logger.warning("access tier read failed: %s", exc.__class__.__name__)
            return TIER_LIMITED
        return TIER_FULL if tier == TIER_FULL else TIER_LIMITED

    def precheck_slot(self, tenant_id: str, ad_account_id: str, object_id: str | None, *, points: int = WRITE_POINTS,
                      access_tier: str | None = None) -> Any:
        return super().precheck_slot(tenant_id, ad_account_id, object_id, points=points,
                                     access_tier=access_tier or self.tier_for(tenant_id, ad_account_id))

    def write(self, req: Any, *, attempts: int = 0) -> Any:
        if req.access_tier is None:
            req = replace(req, access_tier=self.tier_for(req.tenant_id, req.ad_account_id))
        return super().write(req, attempts=attempts)


def db_tier_reader(repo: Any) -> Callable[[str, str], str]:
    def read(tenant_id: str, ad_account_id: str) -> str:
        from ptt_meta.real_write_pilot import access_tier

        with repo.unit(str(tenant_id).strip().lower()) as unit:
            return access_tier(unit, ad_account_id)

    return read


def real_write_gate(environ: Mapping[str, str], *, kill_switch_store: Any, breaker_store: Any, repo: Any,
                    clock: Callable[[], datetime] | None = None, persist_calls: bool = True,
                    transport: Any = None) -> RealWriteQuotaGate:
    from ptt_meta.graph_write_transport import GraphWriteTransport
    from ptt_meta.real_write_pilot import TIER_LIMITED
    from ptt_meta.workflow_port import utc_now

    tick = clock or utc_now
    env = dict(environ)
    gate = RealWriteQuotaGate(transport=transport or GraphWriteTransport(repo, environ=env, clock=tick),
                              tier_reader=db_tier_reader(repo), clock=tick, environ=env,
                              default_access_tier=TIER_LIMITED, kill_switch_store=kill_switch_store,
                              breaker_store=breaker_store, persist_calls=persist_calls)
    gate.ledger = RealQuotaLedger(RealQuotaSource(repo))
    return gate


# --- metrics from daily_performance ---------------------------------------------------------------------------------

LEVEL_COLUMN: Mapping[str, str] = {"campaign": "external_campaign_id", "adset": "external_adset_id",
                                   "ad": "external_ad_id"}
PERFORMANCE_SQL = """
SELECT performance_date, COALESCE(SUM(spend), 0)::float8, COALESCE(SUM(impressions), 0)::bigint,
       COALESCE(SUM(clicks), 0)::bigint, COALESCE(SUM(conversions), 0)::bigint, COALESCE(SUM(leads_crm), 0)::bigint
FROM daily_performance
WHERE tenant_id = %(tenant_id)s AND client_id::text = %(client_id)s AND external_account_id = ANY(%(accounts)s)
  AND insight_level = %(level)s AND {column} = %(object_id)s
  AND performance_date >= %(since)s AND performance_date <= %(until)s
GROUP BY performance_date
"""


def checkpoint_days(executed_at: datetime, hours: int, zone: Any) -> tuple[list[date], list[date]]:
    """(before, after): the whole local days between executed_at and executed_at + hours, and as many days right
    before the day of executed_at."""
    end = executed_at + timedelta(hours=int(hours))
    first = executed_at.astimezone(zone).date() + timedelta(days=1)
    after = []
    day = first
    while datetime.combine(day + timedelta(days=1), datetime.min.time(), tzinfo=zone) <= end:
        after.append(day)
        day += timedelta(days=1)
    start = executed_at.astimezone(zone).date()
    before = [start - timedelta(days=i) for i in range(len(after), 0, -1)]
    return before, after


def _totals(rows: Mapping[date, tuple[float, int, int, int, int]], days: list[date]) -> dict[str, Any] | None:
    if not days or any(d not in rows for d in days):
        return None
    spend = sum(rows[d][0] for d in days)
    impressions = sum(rows[d][1] for d in days)
    clicks = sum(rows[d][2] for d in days)
    conversions = sum(rows[d][3] for d in days)
    leads = sum(rows[d][4] for d in days)
    out: dict[str, Any] = {"spend": spend, "impressions": impressions, "clicks": clicks, "conversions": conversions,
                           "leads_crm": leads, "results": conversions, "results_per_day": conversions / len(days),
                           "days": len(days)}
    if impressions > 0:
        out["ctr"] = clicks * 100.0 / impressions
    if conversions > 0:
        out["cpa"] = spend / conversions
    return out


def daily_performance_metrics(repo: Any) -> Callable[[Mapping[str, Any], int], Mapping[str, Any] | None]:
    """cr_verify.MetricsProvider: the CR's object (its level column) on its client and ad account, whole days only.
    A day missing on either side, an unknown level or zone, or a read error -> None (insufficient data)."""

    def provider(row: Mapping[str, Any], hours: int) -> Mapping[str, Any] | None:
        try:
            return _metrics(repo, row, hours)
        except Exception as exc:
            logger.warning("daily_performance read failed: %s", exc.__class__.__name__)
            return None

    return provider


def _metrics(repo: Any, row: Mapping[str, Any], hours: int) -> Mapping[str, Any] | None:
    from zoneinfo import ZoneInfo

    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls
    from ptt_meta.real_write_pilot import _as_utc, account_candidates

    executed = _as_utc(row.get("executed_at"))
    level = str(row.get("object_level") or "")
    column = LEVEL_COLUMN.get(level)
    object_id = str(row.get("external_object_id") or "")
    tenant = str(row.get("tenant_id") or "")
    if executed is None or column is None or not object_id or not tenant:
        return None
    try:
        zone = ZoneInfo(str(row.get("account_timezone") or ""))
    except Exception:
        return None
    before, after = checkpoint_days(executed, hours, zone)
    if not after:
        return None
    params = {"tenant_id": tenant, "client_id": str(row.get("client_id") or ""),
              "accounts": account_candidates(row.get("external_account_id")), "level": level,
              "object_id": object_id, "since": before[0], "until": after[-1]}
    campaign = str(row.get("external_campaign_id") or "")
    with repo.unit(tenant) as unit:
        if isinstance(unit, _InMemoryUnit):
            return None
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(PERFORMANCE_SQL.format(column=column), params)
        rows = {r[0]: (float(r[1]), int(r[2]), int(r[3]), int(r[4]), int(r[5])) for r in unit.cur.fetchall()}
        campaign_rows: dict[date, tuple[float, int, int, int, int]] = {}
        if campaign and level != "campaign":
            unit.cur.execute(PERFORMANCE_SQL.format(column="external_campaign_id"),
                             {**params, "level": "campaign", "object_id": campaign})
            campaign_rows = {r[0]: (float(r[1]), int(r[2]), int(r[3]), int(r[4]), int(r[5]))
                             for r in unit.cur.fetchall()}
    sides = {}
    for name, days in (("before", before), ("after", after)):
        totals = _totals(rows, days)
        if totals is None:
            return None
        whole = _totals(campaign_rows, days) if campaign_rows else (totals if level == "campaign" else None)
        if whole is not None:
            totals["campaign_results"] = whole["results"]
        sides[name] = totals
    return sides
