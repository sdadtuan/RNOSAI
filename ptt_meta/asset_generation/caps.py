"""Fail-closed spend caps. Client policy cannot raise them."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any
from zoneinfo import ZoneInfo

from ptt_meta.asset_generation.errors import AssetError
from ptt_meta.outbox_store import insert_outbox
from ptt_meta.policy_params import load_asset_caps, load_content_policy


def parse_cap(value: Any) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    if amount < 0:
        return None
    return amount


def period_bounds(timezone_name: str, now: datetime | None = None) -> tuple[datetime, datetime, str, str]:
    zone = ZoneInfo(timezone_name or "Asia/Ho_Chi_Minh")
    current = (now or datetime.now(zone)).astimezone(zone)
    day = current.strftime("%Y-%m-%d")
    month = current.strftime("%Y-%m")
    day_start = current.replace(hour=0, minute=0, second=0, microsecond=0)
    month_start = current.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return day_start, month_start, day, month


def reserve_cost(cur: Any, tenant_id: str, client_id: str, amount: Decimal) -> None:
    cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"asset_cap:{tenant_id}",))
    caps = load_asset_caps(cur, tenant_id)
    daily = parse_cap(caps.get("asset_generation.tenant_daily_cap_usd"))
    monthly = parse_cap(caps.get("asset_generation.tenant_monthly_cap_usd"))
    if daily is None or monthly is None:
        raise AssetError("asset_cap_unset")
    if daily == 0 or monthly == 0:
        raise AssetError("asset_cap_reached")
    policy = load_content_policy(cur, tenant_id, client_id)
    day_start, month_start, day, month = period_bounds(str(policy.get("asset_generation.cap_timezone") or "Asia/Ho_Chi_Minh"))
    spent_day = _spent(cur, tenant_id, day_start)
    spent_month = _spent(cur, tenant_id, month_start)
    if spent_day + amount > daily or spent_month + amount > monthly:
        raise AssetError("asset_cap_reached")


def _spent(cur: Any, tenant_id: str, since: datetime) -> Decimal:
    cur.execute(
        """
        SELECT COALESCE(SUM(cost_estimate), 0) FROM content_generation_costs
        WHERE tenant_id = %s::uuid AND kind IN ('image', 'video') AND created_at >= %s
        """,
        (tenant_id, since),
    )
    recorded = Decimal(str(cur.fetchone()[0] or 0))
    cur.execute(
        """
        SELECT COALESCE(SUM(reserved_cost), 0) FROM asset_generation_jobs
        WHERE tenant_id = %s::uuid AND created_at >= %s
          AND status IN ('queued', 'leased', 'submitted', 'failed_unknown')
        """,
        (tenant_id, since),
    )
    reserved = Decimal(str(cur.fetchone()[0] or 0))
    return recorded + reserved


def notify_cap_reached(connect: Any, tenant_id: str, period: str) -> None:
    """Commit one in-app notice per admin for this tenant and period. No admin still leaves the job blocked."""
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT set_config('app.meta_tenant_rls', 'on', true), set_config('app.tenant_id', %s, true)",
                (tenant_id,),
            )
            cur.execute(
                """
                SELECT user_ref FROM tenant_role_assignments
                WHERE tenant_id = %s::uuid AND role_code = 'admin_tenant'
                """,
                (tenant_id,),
            )
            admins = [row[0] for row in cur.fetchall()]
            for admin in admins:
                insert_outbox(
                    conn,
                    tenant_id=tenant_id,
                    alert_id=None,  # type: ignore[arg-type]
                    channel="in_app_ops",
                    recipient=str(admin),
                    text="Trần chi phí sinh ảnh/video đã chạm. Sinh AI đã dừng.",
                    dedupe_key=f"asset-cap:{tenant_id}:{period}:{admin}",
                    group_key=f"asset-cap:{tenant_id}:{period}",
                )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
