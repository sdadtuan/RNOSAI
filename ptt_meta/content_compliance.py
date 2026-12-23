"""Content Agent E4 compliance checker (TC.4). Code only: no LLM, no Meta, no network.

Placement is inferred, not stored:
- format story -> story
- format reel + fb_page -> fb_reels; reel + ig -> ig_reels
- otherwise fb_page -> fb_feed; ig -> ig_feed

Verdicts are PASS, NEEDS_EDIT, BLOCK. Status stays draft. ai_disclosure_required can be turned on and is never
turned off here. approval_level is only raised.
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from datetime import date, datetime
from typing import Any, Callable, Mapping, Protocol
from urllib.parse import urlparse

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_claim_verifier import BLOCK, NEEDS_EDIT, PASS, load_claim_sets, verify_text
from ptt_meta.policy_params import policy_param
from ptt_meta.preflight import TrustedConfig, _industry, _terms

FLAG = "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"
RULESET = "content-e4"
_URL = re.compile(r"https://[^\s<>\"]+", re.IGNORECASE)
_LEVEL = {None: 0, "CA1": 1, "CA2": 2, "CA3": 3}
_RANK = {PASS: 0, NEEDS_EDIT: 1, BLOCK: 2}


class ComplianceError(Exception):
    def __init__(self, code: str, detail: str | None = None) -> None:
        super().__init__(code if detail is None else f"{code}: {detail}")
        self.code = code
        self.detail = detail


class ComplianceDisabled(ComplianceError):
    def __init__(self) -> None:
        super().__init__("content_compliance_disabled")


class ImageTextReader(Protocol):
    def read_text(self, asset: Mapping[str, Any]) -> str | None:
        """Return on-image text, or None when the image cannot be read."""


class DistortionDetector(Protocol):
    def distorted(self, asset: Mapping[str, Any]) -> bool | None:
        """True when the image is distorted, False when it is not, None when unread."""


class LandingChecker(Protocol):
    def check(self, url: str) -> Mapping[str, Any]:
        """Return {ok: bool, reason: str}. Tests inject a fake. This module never opens a socket."""


def compliance_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(FLAG, environ)


def require_compliance() -> None:
    if not compliance_enabled():
        raise ComplianceDisabled()


def infer_placement(channel: str | None, fmt: str | None) -> str:
    if fmt == "story":
        return "story"
    if fmt == "reel":
        return "ig_reels" if channel == "ig" else "fb_reels"
    return "ig_feed" if channel == "ig" else "fb_feed"


def _nfc(text: str) -> str:
    return unicodedata.normalize("NFC", text or "").casefold()


def _worse(left: str, right: str) -> str:
    return left if _RANK[left] >= _RANK[right] else right


def _map_preflight(verdict: str) -> str:
    if verdict == "WARN":
        return NEEDS_EDIT
    if verdict == "BLOCK":
        return BLOCK
    return PASS


def content_fingerprint(item: Mapping[str, Any], assets: list[Mapping[str, Any]]) -> str:
    payload = {
        "caption": item.get("caption") or "",
        "script": item.get("script") or "",
        "hashtags": item.get("hashtags") or [],
        "cta": item.get("cta") or "",
        "assets": [
            {
                "id": asset.get("id"),
                "aspect_ratio": asset.get("aspect_ratio"),
                "mime": asset.get("mime"),
                "bytes": asset.get("bytes"),
                "origin": asset.get("origin"),
                "params": asset.get("params") or {},
                "talent_release": asset.get("talent_release"),
            }
            for asset in assets
        ],
    }
    packed = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(packed.encode("utf-8")).hexdigest()


def _result(code: str, verdict: str, reason: str, **extra: Any) -> dict[str, Any]:
    row = {"code": code, "verdict": verdict, "reason": reason}
    row.update(extra)
    return row


def _urls(item: Mapping[str, Any]) -> list[str]:
    blob = " ".join(str(item.get(key) or "") for key in ("caption", "cta", "script"))
    return _URL.findall(blob)


def _params(asset: Mapping[str, Any]) -> dict[str, Any]:
    raw = asset.get("params") or {}
    if isinstance(raw, str):
        raw = json.loads(raw or "{}")
    return dict(raw)


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


class ContentCompliance:
    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        ocr: ImageTextReader | None = None,
        distortion: DistortionDetector | None = None,
        landing: LandingChecker | None = None,
        trusted: TrustedConfig | None = None,
    ) -> None:
        self._connect = connect
        self._ocr = ocr
        self._distortion = distortion
        self._landing = landing
        self._trusted = trusted

    def check_item(self, tenant_id: str, client_id: str, item_id: str) -> dict[str, Any]:
        require_compliance()
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant_id, client_id)
                item = self._load_item(cur, tenant_id, client_id, item_id)
                assets = self._load_assets(cur, tenant_id, item_id, None)
                results, verdict, level = self._evaluate(cur, tenant_id, client_id, item, assets)
                fingerprint = content_fingerprint(item, assets)
                cur.execute(
                    """
                    INSERT INTO content_compliance_checks (
                        tenant_id, content_item_id, variant_id, ruleset_version, results, verdict
                    ) VALUES (%s::uuid, %s::uuid, NULL, %s, %s::jsonb, %s)
                    """,
                    (tenant_id, item_id, RULESET, json.dumps({"fingerprint": fingerprint, "rules": results},
                                                             ensure_ascii=False), verdict),
                )
                self._raise_level(cur, tenant_id, item_id, item.get("approval_level"), level)
                if item.get("ai_disclosure_required"):
                    cur.execute(
                        """
                        UPDATE content_items SET ai_disclosure_required = true
                        WHERE tenant_id = %s::uuid AND id = %s::uuid AND ai_disclosure_required = false
                        """,
                        (tenant_id, item_id),
                    )
                    for variant_id in item.get("disclosure_variants") or []:
                        cur.execute(
                            """
                            UPDATE content_variants SET ai_disclosure_required = true
                            WHERE tenant_id = %s::uuid AND id = %s::uuid AND ai_disclosure_required = false
                            """,
                            (tenant_id, variant_id),
                        )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return self.latest(tenant_id, client_id, item_id)

    def latest(self, tenant_id: str, client_id: str, item_id: str) -> dict[str, Any]:
        require_compliance()
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant_id, client_id)
                item = self._load_item(cur, tenant_id, client_id, item_id)
                assets = self._load_assets(cur, tenant_id, item_id, None)
                cur.execute(
                    """
                    SELECT verdict, results, ruleset_version, checked_at
                    FROM content_compliance_checks
                    WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid AND variant_id IS NULL
                    ORDER BY checked_at DESC
                    LIMIT 1
                    """,
                    (tenant_id, item_id),
                )
                row = cur.fetchone()
            conn.commit()
        finally:
            conn.close()
        current = content_fingerprint(item, assets)
        stored = None if row is None else (row[1] or {}).get("fingerprint")
        return {
            "id": item_id,
            "status": item["status"],
            "ai_disclosure_required": bool(item["ai_disclosure_required"]),
            "approval_level": item["approval_level"],
            "placement": infer_placement(item.get("channel"), item.get("format")),
            "verdict": None if row is None else row[0],
            "results": None if row is None else row[1],
            "ruleset_version": None if row is None else row[2],
            "checked_at": None if row is None or row[3] is None else row[3].isoformat(),
            "stale": row is None or stored != current,
            "schedule_allowed": bool(row is not None and stored == current and row[0] == PASS and compliance_enabled()),
        }

    def history(self, tenant_id: str, client_id: str, item_id: str) -> list[dict[str, Any]]:
        require_compliance()
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant_id, client_id)
                self._load_item(cur, tenant_id, client_id, item_id)
                cur.execute(
                    """
                    SELECT verdict, results, ruleset_version, checked_at
                    FROM content_compliance_checks
                    WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
                    ORDER BY checked_at DESC
                    """,
                    (tenant_id, item_id),
                )
                rows = cur.fetchall()
            conn.commit()
        finally:
            conn.close()
        return [
            {"verdict": row[0], "results": row[1], "ruleset_version": row[2],
             "checked_at": None if row[3] is None else row[3].isoformat()}
            for row in rows
        ]

    def _scope(self, cur: Any, tenant: str, client: str) -> None:
        cur.execute(
            """
            SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true),
                   set_config('app.client_id', %s, true)
            """,
            (tenant, client),
        )

    def _load_item(self, cur: Any, tenant: str, client: str, item_id: str) -> dict[str, Any]:
        cur.execute(
            """
            SELECT i.id::text, i.client_id::text, i.format, i.caption, i.script, i.claims_used, i.status,
                   i.ai_disclosure_required, i.approval_level, i.channel, i.hashtags, i.cta, i.claim_verdict,
                   i.claim_checked_at, i.updated_at, c.campaign_ref, c.planned_at
            FROM content_items i
            LEFT JOIN content_calendar c ON c.tenant_id = i.tenant_id AND c.id = i.calendar_id
            WHERE i.tenant_id = %s::uuid AND i.client_id = %s::uuid AND i.id = %s::uuid
            """,
            (tenant, client, item_id),
        )
        row = cur.fetchone()
        if row is None:
            raise ComplianceError("item_not_found")
        return {
            "id": row[0], "client_id": row[1], "format": row[2], "caption": row[3], "script": row[4],
            "claims_used": row[5] or [], "status": row[6], "ai_disclosure_required": row[7],
            "approval_level": row[8], "channel": row[9], "hashtags": row[10] or [], "cta": row[11],
            "claim_verdict": row[12], "claim_checked_at": row[13], "updated_at": row[14],
            "campaign_ref": row[15], "planned_at": row[16],
        }

    def _load_assets(self, cur: Any, tenant: str, item_id: str, variant_id: str | None) -> list[dict[str, Any]]:
        cur.execute(
            """
            SELECT a.id::text, a.aspect_ratio, a.mime, a.bytes, a.origin, a.storage_ref,
                   p.params, p.talent_release, a.variant_id::text
            FROM content_assets a
            LEFT JOIN asset_provenance p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id
            WHERE a.tenant_id = %s::uuid AND a.content_item_id = %s::uuid
              AND (%s::uuid IS NULL OR a.variant_id = %s::uuid)
            ORDER BY a.id
            """,
            (tenant, item_id, variant_id, variant_id),
        )
        assets = []
        for row in cur.fetchall():
            params = row[6] or {}
            if isinstance(params, str):
                params = json.loads(params or "{}")
            assets.append({
                "id": row[0], "aspect_ratio": row[1], "mime": row[2], "bytes": row[3], "origin": row[4],
                "storage_ref": row[5], "params": params, "talent_release": row[7], "variant_id": row[8],
            })
        return assets

    def _evaluate(self, cur: Any, tenant: str, client: str, item: dict[str, Any],
                  assets: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], str, str | None]:
        results: list[dict[str, Any]] = []
        verdict = PASS
        level = item.get("approval_level")
        text = " ".join(part for part in (item.get("caption"), item.get("cta"), item.get("script")) if part)
        trusted = self._trusted if self._trusted is not None else self._load_trusted(cur, tenant, client)

        if not trusted.loaded or not trusted.industry or trusted.dictionary is None:
            results.append(_result("FR-10.10", NEEDS_EDIT, "Chưa có từ điển hoặc ngành đã duyệt; không coi là đạt."))
            verdict = _worse(verdict, NEEDS_EDIT)
        else:
            checked = _terms({"text": text}, trusted)
            mapped = _map_preflight(str(checked.get("verdict")))
            results.append(_result("FR-10.10", mapped, str(checked.get("reason") or "")))
            verdict = _worse(verdict, mapped)
            industry = _industry({"text": text}, trusted)
            mapped = _map_preflight(str(industry.get("verdict")))
            results.append(_result("FR-10.11", mapped, str(industry.get("reason") or "")))
            verdict = _worse(verdict, mapped)

        urls = _urls(item)
        if not urls:
            results.append(_result("FR-10.13", PASS, "Bài không có URL landing; luật này không áp dụng."))
        elif self._landing is None:
            results.append(_result("FR-10.13", NEEDS_EDIT, "Có URL landing nhưng chưa có bộ kiểm landing."))
            verdict = _worse(verdict, NEEDS_EDIT)
        else:
            for url in urls:
                if urlparse(url).scheme != "https":
                    results.append(_result("FR-10.13", BLOCK, "Landing phải là HTTPS.", url=url))
                    verdict = BLOCK
                    continue
                probe = self._landing.check(url)
                if not probe.get("ok"):
                    results.append(_result("FR-10.13", BLOCK, str(probe.get("reason") or "Landing không đạt."), url=url))
                    verdict = BLOCK
                else:
                    results.append(_result("FR-10.13", PASS, "Landing đạt.", url=url))

        if item.get("campaign_ref"):
            results.append(_result("FR-10.12", NEEDS_EDIT, "Bài gắn chiến dịch quảng cáo; SAC và địa lý cần targeting của chiến dịch."))
            verdict = _worse(verdict, NEEDS_EDIT)
        else:
            results.append(_result("FR-10.12", PASS, "Bài organic; không chặn vì thiếu targeting quảng cáo."))

        claim_verdict = item.get("claim_verdict")
        stale_claim = item.get("claim_checked_at") is None or (
            item.get("updated_at") is not None and item["claim_checked_at"] < item["updated_at"]
        )
        if not claim_verdict or stale_claim:
            planned = item.get("planned_at")
            as_of = planned.date() if isinstance(planned, datetime) else (planned or date.today())
            valid, stale = load_claim_sets(cur, tenant_id=tenant, client_id=client, as_of=as_of)
            checked = verify_text(text, claims=valid, stale_claims=stale, claims_used=item.get("claims_used") or [],
                                  planned_on=as_of if isinstance(as_of, date) else None)
            claim_verdict = checked["verdict"]
            cur.execute(
                """
                UPDATE content_items
                SET claim_verdict = %s, claim_check = %s::jsonb, claim_checked_at = NOW()
                WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (claim_verdict, json.dumps(checked, ensure_ascii=False), tenant, item["id"]),
            )
        if claim_verdict == BLOCK:
            results.append(_result("FR-17.22", BLOCK, "Verifier claim đang BLOCK."))
            verdict = BLOCK
        elif claim_verdict == NEEDS_EDIT:
            results.append(_result("FR-17.22", NEEDS_EDIT, "Verifier claim đang NEEDS_EDIT."))
            verdict = _worse(verdict, NEEDS_EDIT)
        else:
            results.append(_result("FR-17.22", PASS, "Claim khớp KB còn hiệu lực."))

        housing = "HOUSING" in {str(value).upper() for value in (trusted.sac_categories or [])}
        label = str(policy_param("ai_disclosure.real_estate_ai_label_text").value or "ảnh minh họa")
        auto_flag = bool(policy_param("ai_disclosure.auto_flag").value)
        disclosure = bool(item.get("ai_disclosure_required"))
        real_estate_asset = False
        disclosure_variants: list[str] = []
        label_position = str(policy_param("ai_disclosure.real_estate_ai_label_position").value or "bottom_left")
        label_size = str(policy_param("ai_disclosure.real_estate_ai_label_size").value or "readable")
        image_assets = [asset for asset in assets if str(asset.get("mime") or "").startswith("image/")]
        if image_assets and self._ocr is None:
            results.append(_result("FR-17.13", NEEDS_EDIT, "Chưa có bộ đọc chữ trên hình."))
            verdict = _worse(verdict, NEEDS_EDIT)
        elif image_assets:
            unread = [asset["id"] for asset in image_assets if self._ocr.read_text(asset) is None]
            if unread:
                results.append(_result("FR-17.13", NEEDS_EDIT, "Không đọc được chữ trên hình.", asset_ids=unread))
                verdict = _worse(verdict, NEEDS_EDIT)
            else:
                results.append(_result("FR-17.13", PASS, "Đã đọc chữ trên hình."))
        else:
            results.append(_result("FR-17.13", PASS, "Bài không có hình; luật chữ trên hình không áp dụng."))
        for asset in assets:
            params = _params(asset)
            origin = asset.get("origin")
            photoreal = params.get("photorealistic")
            needs_flag = origin in {"ai_generated", "ai_edited"} and (
                photoreal is None or _truthy(photoreal) or str(asset.get("mime") or "").startswith("audio/")
            )
            if auto_flag and needs_flag:
                disclosure = True
                if asset.get("variant_id"):
                    disclosure_variants.append(str(asset["variant_id"]))
            if origin == "real" and _truthy(params.get("has_real_person")) and not str(asset.get("talent_release") or "").strip():
                results.append(_result("FR-17.17", BLOCK, "Ảnh người thật thiếu xác nhận quyền hình ảnh.", asset_id=asset["id"]))
                verdict = BLOCK
            if origin in {"ai_generated", "ai_edited"} and _truthy(params.get("identifiable_real_person")):
                results.append(_result("FR-17.17", BLOCK, "Ảnh AI giống một người thật có thể nhận diện.", asset_id=asset["id"]))
                verdict = BLOCK
            project = housing or _truthy(params.get("real_estate_project"))
            visual = origin in {"ai_generated", "ai_edited"} or (origin == "designer" and _truthy(params.get("designer_3d")))
            if project and visual:
                real_estate_asset = True
                on_image = None if self._ocr is None else self._ocr.read_text(asset)
                caption_ok = _nfc(label) in _nfc(item.get("caption") or "")
                if on_image is None:
                    results.append(_result("FR-17.30", NEEDS_EDIT, "Chưa đọc được chữ trên hình để kiểm nhãn ảnh minh họa.",
                                           asset_id=asset["id"], position=label_position, size=label_size))
                    verdict = _worse(verdict, NEEDS_EDIT)
                elif _nfc(label) not in _nfc(on_image) or not caption_ok:
                    results.append(_result("FR-17.30", BLOCK, "Thiếu chữ ảnh minh họa trên hình hoặc trong caption.",
                                           asset_id=asset["id"], position=label_position, size=label_size))
                    verdict = BLOCK
                else:
                    results.append(_result("FR-17.30", PASS, "Đã có chữ ảnh minh họa trên hình và trong caption.",
                                           asset_id=asset["id"], position=label_position, size=label_size))
            if str(asset.get("mime") or "").startswith("image/") and self._distortion is None:
                results.append(_result("FR-17.14", NEEDS_EDIT, "Chưa có bộ phát hiện hình méo.", asset_id=asset["id"]))
                verdict = _worse(verdict, NEEDS_EDIT)
            elif str(asset.get("mime") or "").startswith("image/") and self._distortion is not None:
                found = self._distortion.distorted(asset)
                if found is None:
                    results.append(_result("FR-17.14", NEEDS_EDIT, "Không đọc được hình để kiểm méo.", asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
                elif found:
                    results.append(_result("FR-17.14", NEEDS_EDIT, "Hình bị méo.", asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
            placement = infer_placement(item.get("channel"), item.get("format"))
            ratio = str(asset.get("aspect_ratio") or "")
            mime = str(asset.get("mime") or "")
            size = asset.get("bytes")
            if placement == "ig_feed" and mime.startswith("image/"):
                if ratio == "9:16":
                    results.append(_result("FR-17.9", NEEDS_EDIT, "Ảnh 9:16 không dùng cho IG feed.", asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
                elif ratio not in {"1:1", "4:5"}:
                    results.append(_result("FR-17.9", NEEDS_EDIT, "Tỷ lệ ảnh IG feed phải là 1:1 hoặc 4:5.", asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
                elif mime not in {"image/jpeg", "image/jpg"}:
                    results.append(_result("FR-17.9", NEEDS_EDIT, "Ảnh IG feed phải là JPEG.", asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
                elif size is not None and int(size) > 8 * 1024 * 1024:
                    results.append(_result("FR-17.9", NEEDS_EDIT, "Ảnh IG feed vượt 8 MB.", asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
                else:
                    results.append(_result("FR-17.9", PASS, "Tỷ lệ ảnh phù hợp vị trí đăng.", asset_id=asset["id"]))
            if placement in {"fb_reels", "ig_reels"} and mime.startswith("video/") and ratio != "9:16":
                results.append(_result("AC-36", BLOCK, "Video Reels sai tỷ lệ.", asset_id=asset["id"]))
                verdict = BLOCK

        if disclosure and not item.get("ai_disclosure_required"):
            item["ai_disclosure_required"] = True
        item["disclosure_variants"] = disclosure_variants
        if disclosure:
            results.append(_result("FR-17.27", PASS, "Cờ khai báo AI đang bật. E4 không tự tắt cờ."))
        else:
            results.append(_result("FR-17.27", PASS, "Không có asset cần khai báo AI."))

        banned = self._brand_terms(cur, tenant, client)
        if banned is None:
            results.append(_result("FR-17.18", NEEDS_EDIT, "Không đọc được từ cấm của Brand Kit khách này."))
            verdict = _worse(verdict, NEEDS_EDIT)
        else:
            hit = next((term for term in banned if term and _nfc(term) in _nfc(text)), None)
            if hit:
                results.append(_result("FR-17.18", BLOCK, "Nội dung chứa từ cấm của Brand Kit.", term=hit))
                verdict = BLOCK
            else:
                results.append(_result("FR-17.18", PASS, "Không có từ cấm của Brand Kit khách này."))

        share = policy_param("ai_disclosure.account_label_warn_share").value
        if share is None:
            results.append(_result("FR-17.31", PASS, "Cảnh báo nhãn tài khoản AI đang tắt."))
        else:
            results.append(_result("FR-17.31", NEEDS_EDIT, "Tỷ lệ bài có người AI cần được xem trước khi lên lịch."))
            verdict = _worse(verdict, NEEDS_EDIT)

        if real_estate_asset:
            minimum = str(policy_param("ai_disclosure.real_estate_ai_min_level").value or "CA2")
            if _LEVEL.get(minimum, 2) > _LEVEL.get(level, 0):
                level = minimum
        if housing and _LEVEL["CA3"] > _LEVEL.get(level, 0):
            level = "CA3"
        return results, verdict, level

    def _load_trusted(self, cur: Any, tenant: str, client: str) -> TrustedConfig:
        cur.execute(
            """
            SELECT industry FROM meta_client_preflight_config
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND status = 'đã duyệt'
            ORDER BY created_at DESC LIMIT 1
            """,
            (tenant, client),
        )
        config = cur.fetchone()
        industry = None if config is None else config[0]
        dictionary = None
        if industry:
            cur.execute(
                """
                SELECT term, severity FROM meta_preflight_dictionaries
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND industry = %s
                """,
                (tenant, client, industry),
            )
            dictionary = [{"term": row[0], "severity": row[1]} for row in cur.fetchall()]
        cur.execute(
            """
            SELECT sac_categories FROM meta_client_context
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY created_at DESC LIMIT 1
            """,
            (tenant, client),
        )
        client_row = cur.fetchone()
        categories: list[str] = []
        if client_row is not None:
            raw = client_row[0]
            if isinstance(raw, str):
                raw = json.loads(raw or "[]")
            categories = [str(item) for item in (raw or [])]
        return TrustedConfig(
            loaded=config is not None,
            dictionary=dictionary if dictionary is not None else [],
            industry=industry,
            sac_categories=categories,
            client_loaded=client_row is not None,
            # The ads loader leaves this unset, which makes _industry WARN. Content maps WARN to NEEDS_EDIT,
            # so an approved industry with no separate restricted list can still be judged.
            restricted_industries=[] if industry else None,
        )

    def _brand_terms(self, cur: Any, tenant: str, client: str) -> list[str] | None:
        cur.execute(
            """
            SELECT banned_terms_ref FROM brand_kits
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY version DESC LIMIT 1
            """,
            (tenant, client),
        )
        row = cur.fetchone()
        if row is None or not str(row[0] or "").strip():
            return []
        raw = str(row[0]).strip()
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, list):
            return [str(item) for item in parsed]
        if parsed is not None:
            return None
        terms = [part.strip() for part in raw.split(",") if part.strip()]
        return terms or None

    def _raise_level(self, cur: Any, tenant: str, item_id: str, current: str | None, wanted: str | None) -> None:
        if _LEVEL.get(wanted, 0) <= _LEVEL.get(current, 0):
            return
        cur.execute(
            "UPDATE content_items SET approval_level = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (wanted, tenant, item_id),
        )


def content_compliance_gate(conn: Any, *, tenant_id: str, client_id: str, item_id: str) -> dict[str, Any]:
    """Single schedule gate. Refuses when compliance is off, missing, stale, BLOCK, or NEEDS_EDIT."""
    if not compliance_enabled():
        return {"allowed": False, "reason": "content_compliance_disabled"}
    # The gate reads on the caller's connection and does not close it.
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true),
                   set_config('app.client_id', %s, true)
            """,
            (tenant_id, client_id),
        )
        cur.execute(
            """
            SELECT i.status, i.caption, i.script, i.hashtags, i.cta, i.client_id::text
            FROM content_items i
            WHERE i.tenant_id = %s::uuid AND i.id = %s::uuid
            """,
            (tenant_id, item_id),
        )
        row = cur.fetchone()
        if row is None or row[5] != client_id:
            return {"allowed": False, "reason": "item_not_found"}
        cur.execute(
            """
            SELECT a.id::text, a.aspect_ratio, a.mime, a.bytes, a.origin, p.params, p.talent_release
            FROM content_assets a
            LEFT JOIN asset_provenance p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id
            WHERE a.tenant_id = %s::uuid AND a.content_item_id = %s::uuid
            ORDER BY a.id
            """,
            (tenant_id, item_id),
        )
        assets = []
        for asset in cur.fetchall():
            params = asset[5] or {}
            if isinstance(params, str):
                params = json.loads(params or "{}")
            assets.append({
                "id": asset[0], "aspect_ratio": asset[1], "mime": asset[2], "bytes": asset[3],
                "origin": asset[4], "params": params, "talent_release": asset[6],
            })
        item = {"caption": row[1], "script": row[2], "hashtags": row[3] or [], "cta": row[4]}
        cur.execute(
            """
            SELECT verdict, results FROM content_compliance_checks
            WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid AND variant_id IS NULL
            ORDER BY checked_at DESC LIMIT 1
            """,
            (tenant_id, item_id),
        )
        check = cur.fetchone()
    if check is None:
        return {"allowed": False, "reason": "compliance_missing"}
    fingerprint = content_fingerprint(item, assets)
    stored = (check[1] or {}).get("fingerprint")
    if stored != fingerprint:
        return {"allowed": False, "reason": "compliance_stale"}
    if check[0] != PASS:
        return {"allowed": False, "reason": "compliance_not_pass", "verdict": check[0]}
    return {"allowed": True, "reason": "pass"}
