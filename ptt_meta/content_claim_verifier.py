"""Content Agent E3 claim verifier (TC.5, FR-17.22, FR-A.6b). Code only: no LLM, no Meta call.

Every number, percent, price, date, area and known project name in a caption or a script must match a kb_claim of
the same client that is approved and valid on the planned post date. A fact with no source, or a different value,
is BLOCK. A fact that matches a claim whose source expired or was revoked before the planned post is NEEDS_EDIT.
A match is PASS. NEEDS_EDIT is written to claim_verdict only; status stays draft.

Vietnamese number writing: 1.250.000 is 1250000, 2,5 is 2.5, 2,5 tỷ is 2500000000, 12% is 12 percent.
"""
from __future__ import annotations

import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any, Iterable, Mapping, Sequence

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.brand_kb import EXPIRED, REVOKED

VERIFIER_FLAG = "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED"
PASS = "PASS"
NEEDS_EDIT = "NEEDS_EDIT"
BLOCK = "BLOCK"
PROJECT_TYPES = frozenset({"du_an", "project", "ten_du_an", "dự án", "du an"})

_DATE_ISO = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
_DATE_VN = re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b")
_PERCENT = re.compile(r"(?<![\w.])(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?|\d+(?:\.\d+)?)\s*%")
_AREA = re.compile(
    r"(?<![\w.])(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?|\d+(?:\.\d+)?)\s*(m2|m²|ha)\b",
    re.IGNORECASE,
)
_MONEY = re.compile(
    r"(?<![\w.])(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?|\d+(?:\.\d+)?)\s*(tỷ|ty|triệu|trieu|nghìn|nghin|đồng|dong|vnd|đ)\b",
    re.IGNORECASE,
)
_NUMBER = re.compile(r"(?<![\w.])(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+,\d+|\d+\.\d+|\d+)(?![\w])")
_SCALE = {"tỷ": Decimal("1000000000"), "ty": Decimal("1000000000"), "triệu": Decimal("1000000"),
          "trieu": Decimal("1000000"), "nghìn": Decimal("1000"), "nghin": Decimal("1000")}


class VerifierError(Exception):
    def __init__(self, code: str, detail: str | None = None) -> None:
        super().__init__(code if detail is None else f"{code}: {detail}")
        self.code = code
        self.detail = detail


class VerifierDisabled(VerifierError):
    def __init__(self) -> None:
        super().__init__("content_claim_verifier_disabled")


def verifier_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(VERIFIER_FLAG, environ)


def require_verifier() -> None:
    if not verifier_enabled():
        raise VerifierDisabled()


def parse_vi_number(token: str) -> Decimal:
    """Parse one Vietnamese-written number. Raises InvalidOperation when the token is not a number."""
    text = token.strip()
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+(?:,\d+)?", text):
        return Decimal(text.replace(".", "").replace(",", "."))
    if "," in text and "." not in text:
        return Decimal(text.replace(",", "."))
    return Decimal(text)


def extract_facts(text: str) -> list[dict[str, Any]]:
    """Numbers, percents, prices, dates and areas found in text. Project names are matched separately."""
    source = text or ""
    facts: list[dict[str, Any]] = []
    taken: list[tuple[int, int]] = []

    def overlaps(start: int, end: int) -> bool:
        return any(start < other_end and end > other_start for other_start, other_end in taken)

    def add(start: int, end: int, fact: dict[str, Any]) -> None:
        if overlaps(start, end):
            return
        taken.append((start, end))
        facts.append(fact)

    for match in _DATE_ISO.finditer(source):
        add(match.start(), match.end(), {"kind": "date", "value": match.group(0), "raw": match.group(0)})
    for match in _DATE_VN.finditer(source):
        day, month, year = int(match.group(1)), int(match.group(2)), int(match.group(3))
        try:
            iso = date(year, month, day).isoformat()
        except ValueError:
            iso = match.group(0)
        add(match.start(), match.end(), {"kind": "date", "value": iso, "raw": match.group(0)})
    for match in _PERCENT.finditer(source):
        add(match.start(), match.end(), {"kind": "percent", "value": str(parse_vi_number(match.group(1))),
                                         "unit": "%", "raw": match.group(0)})
    for match in _AREA.finditer(source):
        unit = "m2" if match.group(2).lower() in {"m2", "m²"} else "ha"
        add(match.start(), match.end(), {"kind": "area", "value": str(parse_vi_number(match.group(1))),
                                         "unit": unit, "raw": match.group(0)})
    for match in _MONEY.finditer(source):
        unit = match.group(2).lower()
        number = parse_vi_number(match.group(1))
        scale = _SCALE.get(unit, Decimal(1))
        add(match.start(), match.end(), {"kind": "money", "value": str(number * scale), "unit": unit, "raw": match.group(0)})
    for match in _NUMBER.finditer(source):
        try:
            value = parse_vi_number(match.group(1))
        except (InvalidOperation, ValueError):
            continue
        add(match.start(), match.end(), {"kind": "number", "value": str(value), "raw": match.group(0)})
    return facts


def _as_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value or "")[:10]
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def _claim_number(claim: Mapping[str, Any]) -> Decimal | None:
    raw = claim.get("value")
    if raw is None:
        return None
    try:
        return Decimal(str(raw))
    except (InvalidOperation, ValueError):
        return None


def _unit_ok(fact: Mapping[str, Any], claim: Mapping[str, Any]) -> bool:
    kind = fact["kind"]
    unit = str(claim.get("unit") or "").strip().lower()
    currency = str(claim.get("currency") or "").strip().lower()
    if kind == "percent":
        return unit in {"", "%", "percent", "pct"} or "%" in str(claim.get("text") or "")
    if kind == "area":
        wanted = str(fact.get("unit") or "")
        return unit in {"", wanted, "m²"} or (wanted == "m2" and unit in {"m2", "m²"})
    if kind == "money":
        return currency in {"", "vnd", "đ", "dong"} or unit in {"", "vnd", "đ", "đồng"}
    return True


def _matches_value(fact: Mapping[str, Any], claim: Mapping[str, Any]) -> bool:
    if fact["kind"] == "date":
        blob = f"{claim.get('text') or ''} {claim.get('valid_to') or ''}"
        return str(fact["value"]) in blob or str(fact.get("raw") or "") in blob
    number = _claim_number(claim)
    if number is None:
        return False
    try:
        wanted = Decimal(str(fact["value"]))
    except (InvalidOperation, ValueError):
        return False
    return number == wanted and _unit_ok(fact, claim)


def _reason(code: str, message: str, **extra: Any) -> dict[str, Any]:
    return {"code": code, "message": message, **extra}


def verify_text(
    text: str,
    *,
    claims: Sequence[Mapping[str, Any]],
    stale_claims: Sequence[Mapping[str, Any]] = (),
    claims_used: Sequence[Any] = (),
    planned_on: date | None = None,
) -> dict[str, Any]:
    """Compare extracted facts with valid claims. stale_claims are the same client's claims that are no longer valid."""
    reasons: list[dict[str, Any]] = []
    verdict = PASS
    valid_ids = {str(claim.get("claim_id")) for claim in claims}
    stale_ids = {str(claim.get("claim_id")) for claim in stale_claims}

    for used in claims_used:
        claim_id = used.get("kb_claim_id") if isinstance(used, dict) else used
        claim_id = str(claim_id or "")
        if not claim_id:
            continue
        if claim_id in valid_ids:
            continue
        if claim_id in stale_ids:
            verdict = NEEDS_EDIT if verdict != BLOCK else BLOCK
            reasons.append(_reason("claim_expired", "Claim đã hết hạn hoặc nguồn đã bị thu hồi trước giờ đăng.",
                                   kb_claim_id=claim_id))
        else:
            verdict = BLOCK
            reasons.append(_reason("claim_unknown", "Claim không thuộc KB đã duyệt của khách này.", kb_claim_id=claim_id))

    folded = (text or "").casefold()
    for claim in list(claims) + list(stale_claims):
        if str(claim.get("type") or "").casefold() not in PROJECT_TYPES:
            continue
        name = str(claim.get("text") or "").strip()
        if len(name) < 2 or name.casefold() not in folded:
            continue
        if str(claim.get("claim_id")) in valid_ids:
            continue
        verdict = NEEDS_EDIT if verdict != BLOCK else BLOCK
        reasons.append(_reason("project_expired", "Tên dự án lấy từ nguồn đã hết hạn hoặc bị thu hồi.",
                               kb_claim_id=claim.get("claim_id"), raw=name))

    for fact in extract_facts(text or ""):
        if any(_matches_value(fact, claim) for claim in claims):
            continue
        if any(_matches_value(fact, claim) for claim in stale_claims):
            if verdict != BLOCK:
                verdict = NEEDS_EDIT
            reasons.append(_reason("value_expired", "Số liệu khớp một claim đã hết hạn trước ngày đăng dự kiến.",
                                   raw=fact.get("raw"), kind=fact["kind"]))
            continue
        verdict = BLOCK
        reasons.append(_reason("value_unsourced", "Số liệu không có trong KB hoặc khác KB.",
                               raw=fact.get("raw"), kind=fact["kind"]))

    if planned_on is not None:
        for claim in claims:
            valid_to = _as_date(claim.get("valid_to"))
            if valid_to is not None and valid_to < planned_on and any(
                str(item.get("kb_claim_id") if isinstance(item, dict) else item) == str(claim.get("claim_id"))
                for item in claims_used
            ):
                if verdict != BLOCK:
                    verdict = NEEDS_EDIT
                reasons.append(_reason("claim_expires_before_post", "Claim hết hạn trước ngày đăng dự kiến.",
                                       kb_claim_id=claim.get("claim_id")))

    if verdict == PASS and not reasons:
        reasons.append(_reason("matched", "Mọi số liệu và claim đều khớp KB còn hiệu lực."))
    return {"verdict": verdict, "reasons": reasons, "facts": extract_facts(text or "")}


def load_claim_sets(cur: Any, *, tenant_id: str, client_id: str, as_of: date) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Valid claims, and claims of this client that exist but are not valid on as_of (expired, revoked, or out of date)."""
    from ptt_meta.brand_kb import get_kb_claims

    # get_kb_claims uses its own cursor on the connection; callers pass a connection-backed cursor.
    conn = cur.connection
    valid = get_kb_claims(conn, client_id=client_id, as_of=as_of, tenant_id=tenant_id)
    cur.execute(
        """
        SELECT c.id::text, c.claim_type, c.value_num, c.valid_to, c.text, c.unit, c.currency, s.status
        FROM kb_claims c
        JOIN kb_sources s ON s.id = c.kb_source_id
        WHERE c.client_id = %s::uuid AND c.tenant_id = %s::uuid AND s.tenant_id = %s::uuid
        """,
        (client_id, tenant_id, tenant_id),
    )
    valid_ids = {row["claim_id"] for row in valid}
    stale = []
    for row in cur.fetchall():
        if row[0] in valid_ids:
            continue
        stale.append({
            "claim_id": row[0], "type": row[1], "value": None if row[2] is None else float(row[2]),
            "valid_to": row[3].isoformat(), "text": row[4], "unit": row[5], "currency": row[6], "status": row[7],
        })
    return valid, stale


def mark_expired_source_posts(conn: Any) -> dict[str, Any]:
    """FR-17.23: unpublished posts that used a claim of an expired or revoked source go to NEEDS_EDIT.

    E3 has no publish path, so every post is unpublished. The published list stays empty until E7.
    Status is not changed. Does nothing when the content tables are absent.
    """
    with conn.cursor() as cur:
        cur.execute("SELECT to_regclass('public.content_items')")
        if cur.fetchone()[0] is None:
            return {"needs_edit": 0, "published": []}
        cur.execute("SELECT DISTINCT tenant_id::text FROM kb_sources WHERE status IN (%s, %s)", (EXPIRED, REVOKED))
        tenants = [row[0] for row in cur.fetchall()]
        changed = 0
        for tenant in tenants:
            cur.execute("SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                        (tenant,))
            cur.execute(
                """
                UPDATE content_items i
                SET claim_verdict = %s,
                    claim_check = jsonb_build_object(
                        'reason', 'kb_source_expired',
                        'message', 'Nguồn KB đã hết hạn hoặc bị thu hồi; bài chưa đăng cần sửa.'
                    ),
                    claim_checked_at = NOW(),
                    updated_at = NOW()
                WHERE i.tenant_id = %s::uuid
                  AND EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(COALESCE(i.claims_used, '[]'::jsonb)) AS used
                    JOIN kb_claims c ON c.id::text = COALESCE(used->>'kb_claim_id', trim(both '"' from used::text))
                    JOIN kb_sources s ON s.id = c.kb_source_id
                    WHERE c.tenant_id = i.tenant_id AND c.client_id = i.client_id
                      AND s.tenant_id = i.tenant_id AND s.status IN (%s, %s)
                  )
                """,
                (NEEDS_EDIT, tenant, EXPIRED, REVOKED),
            )
            changed += cur.rowcount
            cur.execute(
                """
                UPDATE content_variants v
                SET claim_verdict = %s,
                    claim_check = jsonb_build_object(
                        'reason', 'kb_source_expired',
                        'message', 'Nguồn KB đã hết hạn hoặc bị thu hồi; biến thể chưa đăng cần sửa.'
                    ),
                    claim_checked_at = NOW(),
                    updated_at = NOW()
                FROM content_items i
                WHERE v.tenant_id = %s::uuid AND i.tenant_id = v.tenant_id AND i.id = v.content_item_id
                  AND EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(COALESCE(v.claims_used, '[]'::jsonb)) AS used
                    JOIN kb_claims c ON c.id::text = COALESCE(used->>'kb_claim_id', trim(both '"' from used::text))
                    JOIN kb_sources s ON s.id = c.kb_source_id
                    WHERE c.tenant_id = i.tenant_id AND c.client_id = i.client_id
                      AND s.status IN (%s, %s)
                  )
                """,
                (NEEDS_EDIT, tenant, EXPIRED, REVOKED),
            )
            changed += cur.rowcount
    return {"needs_edit": changed, "published": []}


def ids_from_claims_used(claims_used: Iterable[Any]) -> list[str]:
    found = []
    for item in claims_used:
        if isinstance(item, dict):
            found.append(str(item.get("kb_claim_id") or ""))
        else:
            found.append(str(item))
    return [item for item in found if item]
