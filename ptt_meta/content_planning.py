"""Content Agent E2 (TC.1): content pillars, content calendar and pillar templates.

Spec v2.6 FR-17.1 (pillars), FR-17.2 (calendar, proposal, calendar approver), FR-17.7 (templates), FR-18.12 (only
Facebook Page and Instagram), on the E1 tables content_pillars, content_calendar, content_items and the E2 columns
(migration docs/specs/2026-12-22-meta-agent-content-e2-planning.sql).

Rules:
- Every call runs behind PTT_META_AGENT_CONTENT_PLANNING_ENABLED (default OFF). With the flag off nothing is read or
  written: reads raise PlanningDisabled, writes raise PlanningDisabled, and no connection is opened.
- Every statement runs in one transaction with app.tenant_id set for that transaction only, plus a tenant_id filter in
  SQL. The content tables use the strict E1 policy, so without the tenant a session sees nothing.
- Channels: the API says facebook_page / instagram; the tables store fb_page / ig (E1 CHECK). Anything else is refused.
- Pillar weights: the tables store target_share (0..1); callers pass weight_pct (0..100). The active pillars of one
  client may not add up to more than 100 %.
- A proposed slot is never approved by the proposal: status 'proposed', approved_by / approved_at empty. Only
  approve_calendar, called with the user ref of the approver, moves a slot to 'approved'.
- campaign_ref is read-only: it must be a campaign of this tenant's meta_entities mapped to this client.
- Posting frequency is a parameter of the proposal, never a constant here (QC-08).
"""
from __future__ import annotations

import json
import re
import uuid
from contextlib import contextmanager
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable, Iterator, Mapping, Sequence
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit

PLANNING_FLAG = "PTT_META_AGENT_CONTENT_PLANNING_ENABLED"

CHANNEL_TO_DB = {"facebook_page": "fb_page", "instagram": "ig"}
CHANNEL_FROM_DB = {db: api for api, db in CHANNEL_TO_DB.items()}
OBJECTIVES = ("awareness", "engagement", "lead", "sales")
FORMATS = ("post", "photo", "carousel", "reel", "story")
SLOT_STATUSES = ("proposed", "planned", "approved")
DEFAULT_TIMEZONE = "Asia/Ho_Chi_Minh"
MAX_RANGE_DAYS = 92
MAX_POSTS_PER_WEEK = 21

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_HHMM = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


class PlanningError(Exception):
    """A refused planning call. `code` is stable and safe to show; `detail` names the field or value."""

    def __init__(self, code: str, detail: str | None = None) -> None:
        super().__init__(code if detail is None else f"{code}: {detail}")
        self.code = code
        self.detail = detail


class PlanningDisabled(PlanningError):
    def __init__(self) -> None:
        super().__init__("content_planning_disabled")


def planning_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(PLANNING_FLAG, environ)


# --- validation --------------------------------------------------------------------------------------------------------


def _require_enabled() -> None:
    if not planning_enabled():
        raise PlanningDisabled()


def _uuid(name: str, value: Any) -> str:
    text = str(value or "").strip()
    if not _UUID.match(text):
        raise PlanningError("invalid_id", name)
    return text.lower()


def _text(name: str, value: Any, *, max_len: int = 200, required: bool = True) -> str | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        if required:
            raise PlanningError("required", name)
        return None
    if not isinstance(value, str):
        raise PlanningError("invalid_text", name)
    text = value.strip()
    if len(text) > max_len:
        raise PlanningError("too_long", name)
    return text


def _choice(name: str, value: Any, allowed: Sequence[str]) -> str:
    if value not in allowed:
        raise PlanningError("invalid_value", name)
    return str(value)


def channel_to_db(value: Any) -> str:
    """API channel name -> stored value. Refuses every channel outside facebook_page / instagram (FR-18.12)."""
    if value not in CHANNEL_TO_DB:
        raise PlanningError("channel_not_supported", str(value))
    return CHANNEL_TO_DB[str(value)]


def weight_to_share(value: Any) -> Decimal:
    """weight_pct (0..100, at most 2 decimals) -> target_share (0..1, 4 decimals)."""
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal, str)):
        raise PlanningError("invalid_weight", "weight_pct")
    try:
        pct = Decimal(str(value))
    except Exception as exc:  # noqa: BLE001 - any parse failure is the same refusal
        raise PlanningError("invalid_weight", "weight_pct") from exc
    if not pct.is_finite() or pct < 0 or pct > 100 or pct != pct.quantize(Decimal("0.01")):
        raise PlanningError("invalid_weight", "weight_pct")
    return (pct / Decimal(100)).quantize(Decimal("0.0001"))


def share_to_weight(share: Any) -> float | None:
    return None if share is None else float(Decimal(share) * 100)


def _zone(name: Any) -> ZoneInfo:
    tz = _text("timezone", name if name is not None else DEFAULT_TIMEZONE, max_len=64)
    try:
        return ZoneInfo(str(tz))
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise PlanningError("invalid_timezone", str(tz)) from exc


def _instant(name: str, value: Any) -> datetime:
    """An ISO timestamp with an offset (or a datetime with tzinfo) -> aware UTC datetime."""
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError as exc:
            raise PlanningError("invalid_datetime", name) from exc
    else:
        raise PlanningError("invalid_datetime", name)
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise PlanningError("datetime_needs_offset", name)
    return parsed.astimezone(timezone.utc)


def _day(name: str, value: Any) -> date:
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError as exc:
        raise PlanningError("invalid_date", name) from exc


def _int(name: str, value: Any, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < low or value > high:
        raise PlanningError("invalid_value", name)
    return value


# --- proposal (pure) ---------------------------------------------------------------------------------------------------


def build_proposal(
    *,
    date_from: date,
    date_to: date,
    timezone_name: str,
    channels: Sequence[str],
    posts_per_week: Mapping[str, int],
    post_times: Sequence[str],
    weekdays: Sequence[int],
    pillars: Sequence[Mapping[str, Any]],
    seasonality: Sequence[Mapping[str, Any]] = (),
    campaign_ref: str | None = None,
) -> list[dict[str, Any]]:
    """Slots for the calendar proposal. Pure: no I/O, no clock. Every slot has status 'proposed'.

    - Days: every day in [date_from, date_to] whose ISO weekday (1 = Monday) is in `weekdays`.
    - Count per channel: posts_per_week[channel] slots in every 7-day block counted from date_from. Blocks after the
      first start on the weekday after the previous block ended. When a block has more days than slots, the slots are
      spread evenly over its days; when it has fewer, the extra slots share days at the next post time.
    - Pillars: the pillar of slot n (counted per channel) is the active pillar with the largest
      deficit = target share x (n + 1) - slots already given, ties broken by name. Pillars without a weight share
      what the weighted ones leave, equally. With no weights at all, pillars rotate.
    - Seasonality: a slot carries the labels of the seasonality rows covering its local date.
    """
    zone = _zone(timezone_name)
    if date_to < date_from:
        raise PlanningError("invalid_range", "date_to before date_from")
    if (date_to - date_from).days + 1 > MAX_RANGE_DAYS:
        raise PlanningError("range_too_long", str(MAX_RANGE_DAYS))
    if not channels:
        raise PlanningError("required", "channels")
    db_channels = [channel_to_db(c) for c in channels]
    if len(set(db_channels)) != len(db_channels):
        raise PlanningError("invalid_value", "channels")
    times = [_parse_hhmm(t) for t in post_times]
    if not times:
        raise PlanningError("required", "post_times")
    days_allowed = sorted({_int("weekdays", d, 1, 7) for d in weekdays})
    if not days_allowed:
        raise PlanningError("required", "weekdays")
    counts = {}
    for api in channels:
        if api not in posts_per_week:
            raise PlanningError("required", f"posts_per_week.{api}")
        counts[api] = _int(f"posts_per_week.{api}", posts_per_week[api], 0, MAX_POSTS_PER_WEEK)

    slots: list[dict[str, Any]] = []
    for api, db_channel in zip(channels, db_channels):
        per_channel = 0
        block_start = date_from
        while block_start <= date_to:
            block_end = min(block_start + timedelta(days=6), date_to)
            days = [block_start + timedelta(days=i) for i in range((block_end - block_start).days + 1)]
            days = [d for d in days if d.isoweekday() in days_allowed]
            n = counts[api]
            if days and n:
                for k in range(n):
                    day = days[(k * len(days)) // n] if n <= len(days) else days[k % len(days)]
                    lap = 0 if n <= len(days) else k // len(days)
                    hh, mm = times[lap % len(times)]
                    local = datetime.combine(day, time(hh, mm), tzinfo=zone)
                    pillar = _pick_pillar(pillars, per_channel)
                    slots.append({
                        "channel": api,
                        "planned_at": local.astimezone(timezone.utc),
                        "planned_local": local.isoformat(),
                        "timezone": str(timezone_name or DEFAULT_TIMEZONE),
                        "pillar_id": pillar["id"] if pillar else None,
                        "pillar_name": pillar["name"] if pillar else None,
                        "objective": pillar["objective"] if pillar else None,
                        "campaign_ref": campaign_ref,
                        "seasonality": _labels(seasonality, day),
                        "status": "proposed",
                    })
                    per_channel += 1
            block_start = block_end + timedelta(days=1)
    slots.sort(key=lambda s: (s["planned_at"], s["channel"]))
    return slots


def _parse_hhmm(value: Any) -> tuple[int, int]:
    match = _HHMM.match(str(value))
    if not match:
        raise PlanningError("invalid_time", str(value))
    return int(match.group(1)), int(match.group(2))


def _shares(pillars: Sequence[Mapping[str, Any]]) -> list[tuple[Mapping[str, Any], Decimal]]:
    ordered = sorted(pillars, key=lambda p: (str(p["name"]), str(p["id"])))
    if not ordered:
        return []
    weighted = [p for p in ordered if p.get("target_share") is not None]
    total = sum((Decimal(p["target_share"]) for p in weighted), Decimal(0))
    rest = max(Decimal(0), Decimal(1) - total)
    unweighted = [p for p in ordered if p.get("target_share") is None]
    out = []
    for p in ordered:
        if p.get("target_share") is not None:
            out.append((p, Decimal(p["target_share"]) if total <= 1 else Decimal(p["target_share"]) / total))
        else:
            out.append((p, rest / len(unweighted) if rest > 0 else Decimal(1) / len(ordered)))
    return out


def _pick_pillar(pillars: Sequence[Mapping[str, Any]], index: int) -> Mapping[str, Any] | None:
    shares = _shares(pillars)
    if not shares:
        return None
    given = {str(p["id"]): 0 for p, _ in shares}
    chosen = shares[0][0]
    for n in range(index + 1):
        best = None
        for p, share in shares:
            deficit = share * (n + 1) - given[str(p["id"])]
            if best is None or deficit > best[0]:
                best = (deficit, p)
        chosen = best[1]  # type: ignore[index]
        given[str(chosen["id"])] += 1
    return chosen


def _labels(seasonality: Sequence[Mapping[str, Any]], day: date) -> list[str]:
    return [str(row["label"]) for row in seasonality if row["date_from"] <= day <= row["date_to"]]


# --- repository --------------------------------------------------------------------------------------------------------


class ContentPlanning:
    """Planning on Postgres. `connect` opens a fresh connection as the application role (never BYPASSRLS)."""

    def __init__(self, connect: Callable[[], Any], *, audit_sink: AuditSink | None = None) -> None:
        self._connect = connect
        self._audit_sink = audit_sink

    @contextmanager
    def _tx(self, tenant_id: str) -> Iterator[Any]:
        tenant = _uuid("tenant_id", tenant_id)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                # meta_tenant_rls on as well, so the legacy policies (clients, meta_entities) also hide other tenants.
                cur.execute("SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                            (tenant,))
                yield cur, tenant
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _audit(self, action: str, actor: str, tenant: str, object_ref: str, after: Mapping[str, Any]) -> None:
        record_audit(AuditEvent(action=action, actor=actor, object_ref=object_ref, tenant_id=tenant,
                                after=dict(after)), self._audit_sink)

    # client scope ---------------------------------------------------------------------------------------------------

    @staticmethod
    def _client(cur: Any, tenant: str, client_id: Any) -> str:
        client = _uuid("client_id", client_id)
        cur.execute("SELECT 1 FROM public.clients WHERE id = %s::uuid AND tenant_id = %s::uuid", (client, tenant))
        if cur.fetchone() is None:
            raise PlanningError("client_not_found")
        return client

    # pillars --------------------------------------------------------------------------------------------------------

    def list_pillars(self, tenant_id: str, client_id: str, *, include_archived: bool = False) -> list[dict[str, Any]]:
        _require_enabled()
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            cur.execute(
                "SELECT id, name, objective, target_share, voice_notes, examples, status, updated_at "
                "FROM content_pillars WHERE tenant_id = %s::uuid AND client_id = %s::uuid "
                "AND (%s OR status = 'active') ORDER BY name",
                (tenant, client, include_archived),
            )
            return [_pillar(row) for row in cur.fetchall()]

    def create_pillar(self, tenant_id: str, client_id: str, data: Mapping[str, Any], *, actor: str) -> dict[str, Any]:
        _require_enabled()
        name = _text("name", data.get("name"), max_len=120)
        objective = _choice("objective", data.get("objective"), OBJECTIVES)
        share = weight_to_share(data["weight_pct"]) if data.get("weight_pct") is not None else None
        voice = _text("voice_notes", data.get("voice_notes"), max_len=2000, required=False)
        examples = _examples(data.get("examples"))
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            self._lock_client_pillars(cur, tenant, client)
            self._check_weight_sum(cur, tenant, client, share, exclude=None)
            cur.execute("SELECT 1 FROM content_pillars WHERE client_id = %s::uuid AND name = %s", (client, name))
            if cur.fetchone() is not None:
                raise PlanningError("pillar_name_taken", str(name))
            pillar_id = str(uuid.uuid4())
            cur.execute(
                "INSERT INTO content_pillars (id, tenant_id, client_id, name, objective, target_share, voice_notes, "
                "examples, created_by) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s::jsonb, %s)",
                (pillar_id, tenant, client, name, objective, share, voice, json.dumps(examples), actor),
            )
            row = self._pillar(cur, tenant, client, pillar_id)
        self._audit("content_pillar_created", actor, tenant, f"content_pillar:{pillar_id}", row)
        return row

    def update_pillar(self, tenant_id: str, client_id: str, pillar_id: str, data: Mapping[str, Any], *,
                      actor: str) -> dict[str, Any]:
        _require_enabled()
        pid = _uuid("pillar_id", pillar_id)
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            self._lock_client_pillars(cur, tenant, client)
            before = self._pillar(cur, tenant, client, pid, lock=True)
            name = _text("name", data["name"], max_len=120) if "name" in data else before["name"]
            objective = _choice("objective", data["objective"], OBJECTIVES) if "objective" in data else before["objective"]
            status = _choice("status", data["status"], ("active", "archived")) if "status" in data else before["status"]
            if "weight_pct" in data:
                share = weight_to_share(data["weight_pct"]) if data["weight_pct"] is not None else None
            else:
                # Rename and archive keep the stored share. Do not send it back through weight_to_share.
                share = None if before["weight_pct"] is None else (
                    Decimal(str(before["weight_pct"])) / Decimal(100)).quantize(Decimal("0.0001"))
            voice = _text("voice_notes", data["voice_notes"], max_len=2000, required=False) \
                if "voice_notes" in data else before["voice_notes"]
            examples = _examples(data["examples"]) if "examples" in data else before["examples"]
            if status == "active":
                self._check_weight_sum(cur, tenant, client, share, exclude=pid)
            if name != before["name"]:
                cur.execute("SELECT 1 FROM content_pillars WHERE client_id = %s::uuid AND name = %s AND id <> %s::uuid",
                            (client, name, pid))
                if cur.fetchone() is not None:
                    raise PlanningError("pillar_name_taken", str(name))
            cur.execute(
                "UPDATE content_pillars SET name = %s, objective = %s, target_share = %s, voice_notes = %s, "
                "examples = %s::jsonb, status = %s, updated_at = NOW() "
                "WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid",
                (name, objective, share, voice, json.dumps(examples), status, tenant, client, pid),
            )
            row = self._pillar(cur, tenant, client, pid)
        self._audit("content_pillar_updated", actor, tenant, f"content_pillar:{pid}", row)
        return row

    def archive_pillar(self, tenant_id: str, client_id: str, pillar_id: str, *, actor: str) -> dict[str, Any]:
        """Pillars are archived, not deleted: calendar slots and templates keep pointing at them."""
        return self.update_pillar(tenant_id, client_id, pillar_id, {"status": "archived"}, actor=actor)

    @staticmethod
    def _lock_client_pillars(cur: Any, tenant: str, client: str) -> None:
        cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"content_pillars:{tenant}:{client}",))

    @staticmethod
    def _check_weight_sum(cur: Any, tenant: str, client: str, share: Decimal | None, *, exclude: str | None) -> None:
        cur.execute(
            "SELECT COALESCE(SUM(target_share), 0) FROM content_pillars WHERE tenant_id = %s::uuid "
            "AND client_id = %s::uuid AND status = 'active' AND (%s::uuid IS NULL OR id <> %s::uuid)",
            (tenant, client, exclude, exclude),
        )
        others = Decimal(cur.fetchone()[0])
        total = others + (share or Decimal(0))
        if total > 1:
            raise PlanningError("pillar_weight_sum_over_100", f"{float(total * 100):g}")

    @staticmethod
    def _pillar(cur: Any, tenant: str, client: str, pillar_id: str, *, lock: bool = False) -> dict[str, Any]:
        cur.execute(
            "SELECT id, name, objective, target_share, voice_notes, examples, status, updated_at FROM content_pillars "
            "WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid" + (" FOR UPDATE" if lock else ""),
            (tenant, client, pillar_id),
        )
        row = cur.fetchone()
        if row is None:
            raise PlanningError("pillar_not_found")
        return _pillar(row)

    def _active_pillar(self, cur: Any, tenant: str, client: str, pillar_id: Any) -> dict[str, Any] | None:
        if pillar_id is None:
            return None
        pillar = self._pillar(cur, tenant, client, _uuid("pillar_id", pillar_id))
        if pillar["status"] != "active":
            raise PlanningError("pillar_archived")
        return pillar

    # campaigns (read-only) ------------------------------------------------------------------------------------------

    def list_campaigns(self, tenant_id: str, client_id: str) -> list[dict[str, Any]]:
        _require_enabled()
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            cur.execute(_CAMPAIGNS_SQL + " ORDER BY m.external_campaign_name, m.external_campaign_id",
                        {"tenant": tenant, "client": client, "ref": None})
            return [{"campaign_ref": r[0], "name": r[1], "active": r[2]} for r in cur.fetchall()]

    @staticmethod
    def _campaign(cur: Any, tenant: str, client: str, campaign_ref: Any) -> str | None:
        if campaign_ref is None or campaign_ref == "":
            return None
        ref = _text("campaign_ref", campaign_ref, max_len=64)
        cur.execute(_CAMPAIGNS_SQL + " AND e.external_id = %(ref)s", {"tenant": tenant, "client": client, "ref": ref})
        if cur.fetchone() is None:
            raise PlanningError("campaign_not_found")
        return ref

    def _seasonality(self, cur: Any, tenant: str, client: str, date_from: date, date_to: date) -> list[dict[str, Any]]:
        cur.execute(
            "SELECT date_from, date_to, label FROM meta_seasonality_calendar WHERE tenant_id = %s::uuid "
            "AND (client_id IS NULL OR client_id = %s::uuid) AND date_from <= %s AND date_to >= %s ORDER BY date_from",
            (tenant, client, date_to, date_from),
        )
        return [{"date_from": r[0], "date_to": r[1], "label": r[2]} for r in cur.fetchall()]

    # calendar -------------------------------------------------------------------------------------------------------

    def list_calendar(self, tenant_id: str, client_id: str, *, date_from: Any = None, date_to: Any = None,
                      channel: Any = None, status: Any = None) -> list[dict[str, Any]]:
        _require_enabled()
        db_channel = channel_to_db(channel) if channel is not None else None
        if status is not None:
            _choice("status", status, SLOT_STATUSES)
        start = _instant("date_from", date_from) if date_from is not None else None
        end = _instant("date_to", date_to) if date_to is not None else None
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            cur.execute(
                _SLOT_SQL + " AND (%s::text IS NULL OR c.channel = %s) AND (%s::text IS NULL OR c.status = %s) "
                "AND (%s::timestamptz IS NULL OR c.planned_at >= %s) AND (%s::timestamptz IS NULL OR c.planned_at < %s) "
                "ORDER BY c.planned_at, c.channel",
                (tenant, client, db_channel, db_channel, status, status, start, start, end, end),
            )
            slots = []
            from ptt_meta.content_ca1_auto import ca1_auto_enabled

            show_auto = ca1_auto_enabled()
            for row in cur.fetchall():
                slot = _slot(row)
                slot["auto_approved"] = False
                if show_auto:
                    cur.execute(
                        """
                        SELECT 1 FROM content_items i
                          JOIN content_approvals a
                            ON a.tenant_id = i.tenant_id AND a.content_item_id = i.id
                         WHERE i.tenant_id = %s::uuid AND i.calendar_id = %s::uuid
                           AND a.approver_role = 'system_ca1_auto' AND a.state = 'APPROVED'
                         LIMIT 1
                        """,
                        (tenant, slot["id"]),
                    )
                    slot["auto_approved"] = cur.fetchone() is not None
                slots.append(slot)
            return slots

    def create_slot(self, tenant_id: str, client_id: str, data: Mapping[str, Any], *, actor: str) -> dict[str, Any]:
        _require_enabled()
        db_channel = channel_to_db(data.get("channel"))
        planned = _instant("planned_at", data.get("planned_at"))
        tz = str(_zone(data.get("timezone")))
        objective = _choice("objective", data["objective"], OBJECTIVES) if data.get("objective") is not None else None
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            pillar = self._active_pillar(cur, tenant, client, data.get("pillar_id"))
            campaign = self._campaign(cur, tenant, client, data.get("campaign_ref"))
            slot_id = str(uuid.uuid4())
            cur.execute(
                "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, timezone, pillar_id, "
                "objective, campaign_ref, status, created_by) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, "
                "%s::uuid, %s, %s, 'planned', %s)",
                (slot_id, tenant, client, db_channel, planned, tz, pillar["id"] if pillar else None,
                 objective or (pillar["objective"] if pillar else None), campaign, actor),
            )
            row = self._slot(cur, tenant, client, slot_id)
        self._audit("content_calendar_slot_created", actor, tenant, f"content_calendar:{slot_id}", row)
        return row

    def update_slot(self, tenant_id: str, client_id: str, slot_id: str, data: Mapping[str, Any], *,
                    actor: str) -> dict[str, Any]:
        _require_enabled()
        sid = _uuid("slot_id", slot_id)
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            before = self._slot(cur, tenant, client, sid, lock=True)
            if before["status"] == "approved":
                raise PlanningError("slot_approved", "an approved slot is not edited")
            channel = channel_to_db(data["channel"]) if "channel" in data else CHANNEL_TO_DB[before["channel"]]
            planned = _instant("planned_at", data["planned_at"]) if "planned_at" in data else before["planned_at"]
            tz = str(_zone(data["timezone"])) if "timezone" in data else before["timezone"]
            pillar_id = data["pillar_id"] if "pillar_id" in data else before["pillar_id"]
            pillar = self._active_pillar(cur, tenant, client, pillar_id)
            objective = _choice("objective", data["objective"], OBJECTIVES) if data.get("objective") is not None \
                else before["objective"]
            campaign = self._campaign(cur, tenant, client, data["campaign_ref"]) if "campaign_ref" in data \
                else before["campaign_ref"]
            cur.execute(
                "UPDATE content_calendar SET channel = %s, planned_at = %s, timezone = %s, pillar_id = %s::uuid, "
                "objective = %s, campaign_ref = %s, updated_at = NOW() "
                "WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid",
                (channel, planned, tz, pillar["id"] if pillar else None, objective, campaign, tenant, client, sid),
            )
            row = self._slot(cur, tenant, client, sid)
        self._audit("content_calendar_slot_updated", actor, tenant, f"content_calendar:{sid}", row)
        return row

    def delete_slot(self, tenant_id: str, client_id: str, slot_id: str, *, actor: str) -> None:
        _require_enabled()
        sid = _uuid("slot_id", slot_id)
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            before = self._slot(cur, tenant, client, sid, lock=True)
            if before["status"] == "approved":
                raise PlanningError("slot_approved", "an approved slot is not deleted")
            cur.execute("SELECT 1 FROM content_items WHERE tenant_id = %s::uuid AND calendar_id = %s::uuid LIMIT 1",
                        (tenant, sid))
            if cur.fetchone() is not None:
                raise PlanningError("slot_has_content")
            cur.execute("DELETE FROM content_calendar WHERE tenant_id = %s::uuid AND client_id = %s::uuid "
                        "AND id = %s::uuid", (tenant, client, sid))
        self._audit("content_calendar_slot_deleted", actor, tenant, f"content_calendar:{sid}", {"deleted": True})

    def propose_calendar(self, tenant_id: str, client_id: str, params: Mapping[str, Any], *,
                         actor: str) -> dict[str, Any]:
        """Write the proposed slots with status 'proposed'. Never approves. Refuses when the range already has slots
        for the client on any chosen channel, unless replace_proposed is true, which deletes only unapproved
        'proposed' slots in the range first."""
        _require_enabled()
        date_from = _day("date_from", params.get("date_from"))
        date_to = _day("date_to", params.get("date_to"))
        tz_name = str(params.get("timezone") or DEFAULT_TIMEZONE)
        zone = _zone(tz_name)
        channels = list(params.get("channels") or [])
        for channel in channels:
            channel_to_db(channel)
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                        (f"content_calendar_propose:{tenant}:{client}",))
            campaign = self._campaign(cur, tenant, client, params.get("campaign_ref"))
            cur.execute(
                "SELECT id, name, objective, target_share FROM content_pillars WHERE tenant_id = %s::uuid "
                "AND client_id = %s::uuid AND status = 'active'", (tenant, client))
            pillars = [{"id": str(r[0]), "name": r[1], "objective": r[2], "target_share": r[3]} for r in cur.fetchall()]
            if not pillars:
                raise PlanningError("no_active_pillar")
            seasonality = self._seasonality(cur, tenant, client, date_from, date_to)
            slots = build_proposal(
                date_from=date_from, date_to=date_to, timezone_name=tz_name, channels=channels,
                posts_per_week=params.get("posts_per_week") or {}, post_times=params.get("post_times") or [],
                weekdays=params.get("weekdays") or [], pillars=pillars, seasonality=seasonality, campaign_ref=campaign,
            )
            range_start = datetime.combine(date_from, time(0, 0), tzinfo=zone)
            range_end = datetime.combine(date_to + timedelta(days=1), time(0, 0), tzinfo=zone)
            db_channels = [CHANNEL_TO_DB[c] for c in channels]
            replaced = 0
            if params.get("replace_proposed") is True:
                cur.execute(
                    "DELETE FROM content_calendar c WHERE c.tenant_id = %s::uuid AND c.client_id = %s::uuid "
                    "AND c.status = 'proposed' AND c.channel = ANY(%s) AND c.planned_at >= %s AND c.planned_at < %s "
                    "AND NOT EXISTS (SELECT 1 FROM content_items i WHERE i.calendar_id = c.id)",
                    (tenant, client, db_channels, range_start, range_end),
                )
                replaced = cur.rowcount
            cur.execute(
                "SELECT count(*) FROM content_calendar WHERE tenant_id = %s::uuid AND client_id = %s::uuid "
                "AND channel = ANY(%s) AND planned_at >= %s AND planned_at < %s",
                (tenant, client, db_channels, range_start, range_end),
            )
            # Without replace, any remaining slot in the range refuses the proposal.
            if cur.fetchone()[0] and params.get("replace_proposed") is not True:
                raise PlanningError("calendar_range_not_empty")
            cur.execute(
                "SELECT channel, planned_at FROM content_calendar WHERE tenant_id = %s::uuid AND client_id = %s::uuid "
                "AND channel = ANY(%s) AND planned_at >= %s AND planned_at < %s",
                (tenant, client, db_channels, range_start, range_end),
            )
            taken = {(row[0], row[1].astimezone(timezone.utc)) for row in cur.fetchall()}
            ids = []
            for slot in slots:
                key = (CHANNEL_TO_DB[slot["channel"]], slot["planned_at"].astimezone(timezone.utc))
                if key in taken:
                    continue
                taken.add(key)
                slot_id = str(uuid.uuid4())
                ids.append(slot_id)
                cur.execute(
                    "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, timezone, pillar_id, "
                    "objective, campaign_ref, status, created_by) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, "
                    "%s::uuid, %s, %s, 'proposed', %s)",
                    (slot_id, tenant, client, CHANNEL_TO_DB[slot["channel"]], slot["planned_at"], tz_name,
                     slot["pillar_id"], slot["objective"], campaign, actor),
                )
            cur.execute(_SLOT_SQL + " AND c.id = ANY(%s::uuid[]) ORDER BY c.planned_at, c.channel",
                        (tenant, client, ids))
            written = [_slot(row) for row in cur.fetchall()]
        labels = {(s["channel"], _iso(s["planned_at"])): s["seasonality"] for s in slots}
        for row in written:
            row["seasonality"] = labels.get((row["channel"], row["planned_at"]), [])
        result = {"slots": written, "count": len(written), "replaced": replaced,
                  "status": "proposed", "approved": 0}
        self._audit("content_calendar_proposed", actor, tenant, f"client:{client}",
                    {"count": len(written), "replaced": replaced, "date_from": str(date_from), "date_to": str(date_to)})
        return result

    def approve_calendar(self, tenant_id: str, client_id: str, slot_ids: Sequence[Any], *, approver: str) -> list[dict]:
        """Approve slots: status 'approved', approved_by = the approver's user ref, approved_at = now. All or nothing.
        A slot already approved is left as it is. `approver` comes from the authenticated session, never the body."""
        _require_enabled()
        who = _text("approver", approver, max_len=200)
        ids = [_uuid("slot_ids", s) for s in slot_ids]
        if not ids or len(set(ids)) != len(ids):
            raise PlanningError("invalid_value", "slot_ids")
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            cur.execute(
                "SELECT id::text, status FROM content_calendar WHERE tenant_id = %s::uuid AND client_id = %s::uuid "
                "AND id = ANY(%s::uuid[]) FOR UPDATE", (tenant, client, ids))
            found = dict(cur.fetchall())
            if len(found) != len(ids):
                raise PlanningError("slot_not_found")
            pending = [sid for sid in ids if found[sid] != "approved"]
            if pending:
                cur.execute(
                    "UPDATE content_calendar SET status = 'approved', approved_by = %s, approved_at = NOW(), "
                    "updated_at = NOW() WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = ANY(%s::uuid[])",
                    (who, tenant, client, pending),
                )
            cur.execute(_SLOT_SQL + " AND c.id = ANY(%s::uuid[]) ORDER BY c.planned_at, c.channel",
                        (tenant, client, ids))
            rows = [_slot(row) for row in cur.fetchall()]
        for sid in pending:
            self._audit("content_calendar_slot_approved", str(who), tenant, f"content_calendar:{sid}",
                        {"status": "approved", "approved_by": who})
        return rows

    @staticmethod
    def _slot(cur: Any, tenant: str, client: str, slot_id: str, *, lock: bool = False) -> dict[str, Any]:
        cur.execute(_SLOT_SQL + " AND c.id = %s::uuid" + (" FOR UPDATE OF c" if lock else ""), (tenant, client, slot_id))
        row = cur.fetchone()
        if row is None:
            raise PlanningError("slot_not_found")
        return _slot(row)

    # templates ------------------------------------------------------------------------------------------------------

    def list_templates(self, tenant_id: str, client_id: str, *, pillar_id: Any = None,
                       channel: Any = None) -> list[dict[str, Any]]:
        _require_enabled()
        pillar = _uuid("pillar_id", pillar_id) if pillar_id is not None else None
        db_channel = channel_to_db(channel) if channel is not None else None
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            cur.execute(
                _TEMPLATE_SQL + " AND (%s::uuid IS NULL OR i.pillar_id = %s::uuid) "
                "AND (%s::text IS NULL OR i.channel = %s) ORDER BY i.created_at",
                (tenant, client, pillar, pillar, db_channel, db_channel),
            )
            return [_template(row) for row in cur.fetchall()]

    def create_template(self, tenant_id: str, client_id: str, data: Mapping[str, Any], *, actor: str) -> dict[str, Any]:
        _require_enabled()
        db_channel = channel_to_db(data.get("channel"))
        fmt = _choice("format", data.get("format"), FORMATS)
        caption = _text("caption", data.get("caption"), max_len=5000, required=False)
        script = _text("script", data.get("script"), max_len=20000, required=False)
        if data.get("pillar_id") is None:
            raise PlanningError("required", "pillar_id")
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            pillar = self._active_pillar(cur, tenant, client, data.get("pillar_id"))
            template_id = str(uuid.uuid4())
            cur.execute(
                "INSERT INTO content_items (id, tenant_id, client_id, pillar_id, is_template, channel, format, caption, "
                "script, status, created_by) VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, true, %s, %s, %s, %s, "
                "'draft', %s)",
                (template_id, tenant, client, pillar["id"], db_channel, fmt, caption, script, actor),  # type: ignore[index]
            )
            row = self._template(cur, tenant, client, template_id)
        self._audit("content_template_created", actor, tenant, f"content_item:{template_id}", row)
        return row

    def update_template(self, tenant_id: str, client_id: str, template_id: str, data: Mapping[str, Any], *,
                        actor: str) -> dict[str, Any]:
        _require_enabled()
        tid = _uuid("template_id", template_id)
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            before = self._template(cur, tenant, client, tid, lock=True)
            if before["status"] != "draft":
                raise PlanningError("template_archived")
            if "channel" in data:
                channel = channel_to_db(data["channel"])
            elif before["channel"]:
                channel = channel_to_db(before["channel"])
            else:
                raise PlanningError("required", "channel")
            fmt = _choice("format", data["format"], FORMATS) if "format" in data else before["format"]
            caption = _text("caption", data["caption"], max_len=5000, required=False) if "caption" in data \
                else before["caption"]
            script = _text("script", data["script"], max_len=20000, required=False) if "script" in data \
                else before["script"]
            pillar_id = before["pillar_id"]
            if "pillar_id" in data:
                pillar_id = self._active_pillar(cur, tenant, client, data["pillar_id"])["id"]  # type: ignore[index]
            cur.execute(
                "UPDATE content_items SET channel = %s, format = %s, caption = %s, script = %s, pillar_id = %s::uuid, "
                "updated_at = NOW() WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid "
                "AND is_template",
                (channel, fmt, caption, script, pillar_id, tenant, client, tid),
            )
            row = self._template(cur, tenant, client, tid)
        self._audit("content_template_updated", actor, tenant, f"content_item:{tid}", row)
        return row

    def archive_template(self, tenant_id: str, client_id: str, template_id: str, *, actor: str) -> dict[str, Any]:
        """Templates are archived (status 'archived'), not deleted: posts made from them keep pointing at them."""
        _require_enabled()
        tid = _uuid("template_id", template_id)
        with self._tx(tenant_id) as (cur, tenant):
            client = self._client(cur, tenant, client_id)
            self._template(cur, tenant, client, tid, lock=True)
            cur.execute("UPDATE content_items SET status = 'archived', updated_at = NOW() WHERE tenant_id = %s::uuid "
                        "AND client_id = %s::uuid AND id = %s::uuid AND is_template", (tenant, client, tid))
            row = self._template(cur, tenant, client, tid)
        self._audit("content_template_archived", actor, tenant, f"content_item:{tid}", row)
        return row

    @staticmethod
    def _template(cur: Any, tenant: str, client: str, template_id: str, *, lock: bool = False) -> dict[str, Any]:
        cur.execute(_TEMPLATE_SQL + " AND i.id = %s::uuid" + (" FOR UPDATE OF i" if lock else ""),
                    (tenant, client, template_id))
        row = cur.fetchone()
        if row is None:
            raise PlanningError("template_not_found")
        return _template(row)


# A campaign belongs to the client when meta_entities of this tenant has it as a campaign and hub_campaign_map maps it
# to the client. Both are read-only here. The entity policy is the legacy switch, so the tenant filter is in SQL too.
_CAMPAIGNS_SQL = """
SELECT e.external_id, m.external_campaign_name, m.active
FROM meta_entities e
JOIN public.clients c ON c.id = %(client)s::uuid AND c.tenant_id = %(tenant)s::uuid
JOIN hub_campaign_map m ON m.client_id = c.id AND m.external_campaign_id = e.external_id
WHERE e.tenant_id = %(tenant)s::uuid AND e.entity_type = 'campaign' AND (%(ref)s::text IS NULL OR e.external_id = %(ref)s)
"""

_SLOT_SQL = """
SELECT c.id, c.channel, c.planned_at, c.timezone, c.pillar_id, p.name, c.objective, c.campaign_ref, c.status,
       c.approved_by, c.approved_at, c.created_by
FROM content_calendar c LEFT JOIN content_pillars p ON p.tenant_id = c.tenant_id AND p.id = c.pillar_id
WHERE c.tenant_id = %s::uuid AND c.client_id = %s::uuid
"""

_TEMPLATE_SQL = """
SELECT i.id, i.pillar_id, p.name, i.channel, i.format, i.caption, i.script, i.status, i.updated_at
FROM content_items i LEFT JOIN content_pillars p ON p.tenant_id = i.tenant_id AND p.id = i.pillar_id
WHERE i.tenant_id = %s::uuid AND i.client_id = %s::uuid AND i.is_template
"""


def _examples(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > 20:
        raise PlanningError("invalid_value", "examples")
    return [str(_text("examples", item, max_len=500)) for item in value]


def _iso(value: Any) -> Any:
    return value.astimezone(timezone.utc).isoformat() if isinstance(value, datetime) else value


def _pillar(row: Sequence[Any]) -> dict[str, Any]:
    return {"id": str(row[0]), "name": row[1], "objective": row[2], "weight_pct": share_to_weight(row[3]),
            "voice_notes": row[4], "examples": row[5] if isinstance(row[5], list) else json.loads(row[5] or "[]"),
            "status": row[6], "updated_at": _iso(row[7])}


def _slot(row: Sequence[Any]) -> dict[str, Any]:
    return {"id": str(row[0]), "channel": CHANNEL_FROM_DB.get(row[1], row[1]), "planned_at": _iso(row[2]),
            "timezone": row[3], "pillar_id": str(row[4]) if row[4] else None, "pillar_name": row[5],
            "objective": row[6], "campaign_ref": row[7], "status": row[8], "approved_by": row[9],
            "approved_at": _iso(row[10]), "created_by": row[11]}


def _template(row: Sequence[Any]) -> dict[str, Any]:
    return {"id": str(row[0]), "pillar_id": str(row[1]) if row[1] else None, "pillar_name": row[2],
            "channel": CHANNEL_FROM_DB.get(row[3], row[3]) if row[3] else None, "format": row[4], "caption": row[5],
            "script": row[6], "status": row[7], "updated_at": _iso(row[8]), "is_template": True}
