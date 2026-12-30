"""Content Agent E4 compliance checker (TC.4). Code only: no LLM, no Meta, no network.

Placement is inferred, not stored:
- format carousel -> carousel
- format story -> story
- format reel + fb_page -> fb_reels; reel + ig -> ig_reels
- otherwise fb_page -> fb_feed; ig -> ig_feed

E3 stores a variant CTA inside content_variants.caption. Variants have no CTA or hashtag column.
Compliance scans the variant caption and script, the parent CTA, and the parent hashtags.

Verdicts are PASS, NEEDS_EDIT, BLOCK. Status stays draft. ai_disclosure_required can be turned on and is never
turned off here. approval_level is only raised.
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
import uuid
from datetime import date, datetime
from typing import Any, Callable, Mapping, Protocol
from urllib.parse import urlparse

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_claim_verifier import BLOCK, NEEDS_EDIT, PASS, ids_from_claims_used, load_claim_sets, verify_text
from ptt_meta.policy_params import load_content_policy, policy_param
from ptt_meta.preflight import TrustedConfig, _geo, _host_allowed, _internal_host, _sac, _terms

FLAG = "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"
RULESET = "content-e5.1"
_URL = re.compile(r"https?://[^\s<>\"]+", re.IGNORECASE)
_LEVEL = {None: 0, "CA1": 1, "CA2": 2, "CA3": 3}
_RANK = {PASS: 0, NEEDS_EDIT: 1, BLOCK: 2}
_PUNCT = ".,;:!?)]}\"'"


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
    if fmt == "carousel":
        return "carousel"
    if fmt == "story":
        return "story"
    if fmt == "reel":
        return "ig_reels" if channel == "ig" else "fb_reels"
    return "ig_feed" if channel == "ig" else "fb_feed"


def _nfc(text: str) -> str:
    return unicodedata.normalize("NFC", text or "").casefold()


def _industry_key(value: Any) -> str:
    return " ".join(unicodedata.normalize("NFC", str(value or "")).split()).casefold()


def _worse(left: str, right: str) -> str:
    return left if _RANK[left] >= _RANK[right] else right


def _map_preflight(verdict: str) -> str:
    if verdict == "WARN":
        return NEEDS_EDIT
    if verdict == "BLOCK":
        return BLOCK
    return PASS


def _jsonable(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    return value


def illustration_visual(origin: str, params: Mapping[str, Any]) -> bool:
    return origin in {"ai_generated", "ai_edited"} or (origin == "designer" and _truthy(params.get("designer_3d")))


def project_context(cur: Any, tenant: str, client: str, item_id: str, variant_id: str | None) -> tuple[bool, bool]:
    cur.execute(
        "SELECT sac_categories FROM meta_client_context WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
        (tenant, client),
    )
    row = cur.fetchone()
    categories = row[0] if row else []
    if isinstance(categories, str):
        categories = json.loads(categories or "[]")
    housing = "HOUSING" in {str(value).upper() for value in (categories or [])}
    cur.execute(
        "SELECT claims_used FROM content_items WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid",
        (tenant, client, item_id),
    )
    item = cur.fetchone()
    claims = list(item[0] or []) if item else []
    if variant_id:
        cur.execute(
            """
            SELECT caption, claims_used FROM content_variants
            WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (tenant, variant_id),
        )
        variant = cur.fetchone()
        if variant:
            variant_claims = list(variant[1] or [])
            claims = claims + variant_claims if not str(variant[0] or "").strip() else variant_claims
    ids = []
    for raw in ids_from_claims_used(claims):
        try:
            ids.append(str(uuid.UUID(str(raw))))
        except ValueError:
            continue
    project = False
    if ids:
        cur.execute(
            """
            SELECT 1 FROM kb_claims
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = ANY(%s::uuid[])
              AND re_project_id IS NOT NULL
            LIMIT 1
            """,
            (tenant, client, ids),
        )
        project = cur.fetchone() is not None
    return housing, project


def _fingerprint_asset(asset: Mapping[str, Any]) -> dict[str, Any]:
    row = {
        "id": asset.get("id"),
        "aspect_ratio": asset.get("aspect_ratio"),
        "mime": asset.get("mime"),
        "bytes": asset.get("bytes"),
        "origin": asset.get("origin"),
        "storage_ref": asset.get("storage_ref"),
        "params": asset.get("params") or {},
        "talent_release": asset.get("talent_release"),
        "content_sha256": asset.get("content_sha256"),
        "review_passed": asset.get("review_passed"),
        "selected": asset.get("selected", True),
    }
    from ptt_meta.content_image_checks import image_check_real_enabled

    if image_check_real_enabled():
        row["review_text_ok"] = asset.get("review_text_ok")
    return row


def content_fingerprint(item: Mapping[str, Any], assets: list[Mapping[str, Any]],
                        trusted: Mapping[str, Any] | None = None, *,
                        ruleset: str | None = None) -> str:
    payload = {
        "ruleset_version": RULESET if ruleset is None else ruleset,
        "caption": item.get("caption") or "",
        "script": item.get("script") or "",
        "hashtags": item.get("hashtags") or [],
        "cta": item.get("cta") or "",
        "claims_used": item.get("claims_used") or [],
        "claim_verdict": item.get("claim_verdict"),
        "channel": item.get("channel"),
        "format": item.get("format"),
        "placement": infer_placement(item.get("channel"), item.get("format")),
        "planned_at": _jsonable(item.get("planned_at")),
        "campaign_ref": item.get("campaign_ref"),
        "adset_ref": item.get("adset_ref"),
        "trusted": trusted or {},
        "assets": [
            _fingerprint_asset(asset)
            for asset in assets
        ],
    }
    packed = json.dumps(_jsonable(payload), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(packed.encode("utf-8")).hexdigest()


def _result(code: str, verdict: str, reason: str, **extra: Any) -> dict[str, Any]:
    row = {"code": code, "verdict": verdict, "reason": reason}
    row.update(extra)
    return row


def _hashtag_text(item: Mapping[str, Any]) -> str:
    tags = item.get("hashtags") or []
    if isinstance(tags, str):
        tags = json.loads(tags or "[]")
    return " ".join(str(tag) for tag in tags)


def _scan_text(item: Mapping[str, Any]) -> str:
    parts = [item.get("caption"), item.get("cta"), item.get("script"), _hashtag_text(item)]
    return " ".join(str(part) for part in parts if part)


def _urls(item: Mapping[str, Any]) -> list[str]:
    found = []
    for raw in _URL.findall(_scan_text(item)):
        found.append(raw.rstrip(_PUNCT))
    return found


def _params(asset: Mapping[str, Any]) -> dict[str, Any]:
    raw = asset.get("params") or {}
    if isinstance(raw, str):
        raw = json.loads(raw or "{}")
    return dict(raw)


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _as_of(planned: Any) -> date:
    if isinstance(planned, datetime):
        return planned.date()
    if isinstance(planned, date):
        return planned
    return date.today()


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
                variants = self._load_variants(cur, tenant_id, item_id)
                shared = self._load_assets(cur, tenant_id, item_id, shared_only=True)
                policy = load_content_policy(cur, tenant_id, client_id)
                trusted = self._trusted if self._trusted is not None else self._load_trusted(cur, tenant_id, client_id)
                parent_assets_required = not variants
                mark = self._subject_inputs(cur, tenant_id, client_id, item, shared, trusted, policy)
                results, verdict, level = self._evaluate(
                    cur, tenant_id, client_id, item, shared, trusted, policy, mark,
                    assets_required=parent_assets_required or item.get("format") == "post",
                )
                mark = self._subject_inputs(cur, tenant_id, client_id, item, shared, trusted, policy)
                ruleset = self._ruleset_for(shared)
                fingerprint = content_fingerprint(item, shared, mark, ruleset=ruleset)
                self._store(cur, tenant_id, item_id, None, fingerprint, results, verdict, ruleset)
                current_level = self._higher_level(item.get("approval_level"), level)
                self._raise_level(cur, tenant_id, item_id, item.get("approval_level"), current_level)
                if item.get("ai_disclosure_required"):
                    cur.execute(
                        """
                        UPDATE content_items SET ai_disclosure_required = true
                        WHERE tenant_id = %s::uuid AND id = %s::uuid AND ai_disclosure_required = false
                        """,
                        (tenant_id, item_id),
                    )
                for variant in variants:
                    own = self._load_assets(cur, tenant_id, item_id, variant_id=variant["id"])
                    assets = shared + own
                    subject = self._variant_subject(item, variant)
                    v_mark = self._subject_inputs(cur, tenant_id, client_id, subject, assets, trusted, policy)
                    v_results, v_verdict, v_level = self._evaluate(
                        cur, tenant_id, client_id, subject, assets, trusted, policy, v_mark, assets_required=True,
                    )
                    v_mark = self._subject_inputs(cur, tenant_id, client_id, subject, assets, trusted, policy)
                    v_ruleset = self._ruleset_for(assets)
                    v_print = content_fingerprint(subject, assets, v_mark, ruleset=v_ruleset)
                    self._store(cur, tenant_id, item_id, variant["id"], v_print, v_results, v_verdict, v_ruleset)
                    current_level = self._higher_level(current_level, v_level)
                    self._raise_level(cur, tenant_id, item_id, item.get("approval_level"), current_level)
                    if subject.get("ai_disclosure_required"):
                        cur.execute(
                            """
                            UPDATE content_variants SET ai_disclosure_required = true
                            WHERE tenant_id = %s::uuid AND id = %s::uuid AND ai_disclosure_required = false
                            """,
                            (tenant_id, variant["id"]),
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
                variants = self._load_variants(cur, tenant_id, item_id)
                shared = self._load_assets(cur, tenant_id, item_id, shared_only=True)
                policy = load_content_policy(cur, tenant_id, client_id)
                trusted = self._trusted if self._trusted is not None else self._load_trusted(cur, tenant_id, client_id)
                parent = self._latest_row(cur, tenant_id, item_id, None)
                mark = self._subject_inputs(cur, tenant_id, client_id, item, shared, trusted, policy)
                parent_view = self._view(cur, tenant_id, client_id, item, shared, mark, parent)
                variant_views = []
                for variant in variants:
                    own = self._load_assets(cur, tenant_id, item_id, variant_id=variant["id"])
                    subject = self._variant_subject(item, variant)
                    row = self._latest_row(cur, tenant_id, item_id, variant["id"])
                    v_mark = self._subject_inputs(cur, tenant_id, client_id, subject, shared + own, trusted, policy)
                    view = self._view(cur, tenant_id, client_id, subject, shared + own, v_mark, row)
                    view["variant_id"] = variant["id"]
                    view["ai_disclosure_required"] = bool(variant.get("ai_disclosure_required"))
                    variant_views.append(view)
            conn.commit()
        finally:
            conn.close()
        allowed = parent_view["schedule_allowed"] and all(view["schedule_allowed"] for view in variant_views)
        return {
            "id": item_id,
            "status": item["status"],
            "ai_disclosure_required": bool(item["ai_disclosure_required"]),
            "approval_level": item["approval_level"],
            "placement": infer_placement(item.get("channel"), item.get("format")),
            "verdict": parent_view["verdict"],
            "results": parent_view["results"],
            "ruleset_version": parent_view["ruleset_version"],
            "checked_at": parent_view["checked_at"],
            "stale": parent_view["stale"] or any(view["stale"] for view in variant_views),
            "schedule_allowed": allowed,
            "variants": variant_views,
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
                    SELECT verdict, results, ruleset_version, checked_at, variant_id::text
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
             "checked_at": None if row[3] is None else row[3].isoformat(), "variant_id": row[4]}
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
                   i.claim_checked_at, i.updated_at, c.campaign_ref, c.planned_at, c.adset_ref, i.brief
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
            "campaign_ref": row[15], "planned_at": row[16], "adset_ref": row[17], "brief": row[18],
            "claim_table": "content_items",
        }

    def _load_variants(self, cur: Any, tenant: str, item_id: str) -> list[dict[str, Any]]:
        cur.execute(
            """
            SELECT id::text, caption, script, claims_used, claim_verdict, claim_checked_at, updated_at,
                   ai_disclosure_required, status
            FROM content_variants
            WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
            ORDER BY id
            """,
            (tenant, item_id),
        )
        rows = []
        for row in cur.fetchall():
            rows.append({
                "id": row[0], "caption": row[1], "script": row[2], "claims_used": row[3] or [],
                "claim_verdict": row[4], "claim_checked_at": row[5], "updated_at": row[6],
                "ai_disclosure_required": row[7], "status": row[8],
            })
        return rows

    def _variant_subject(self, item: Mapping[str, Any], variant: Mapping[str, Any]) -> dict[str, Any]:
        subject = dict(item)
        subject["id"] = variant["id"]
        borrowed_caption = not str(variant.get("caption") or "").strip()
        borrowed_script = not str(variant.get("script") or "").strip()
        subject["caption"] = item.get("caption") if borrowed_caption else variant.get("caption")
        subject["script"] = item.get("script") if borrowed_script else variant.get("script")
        variant_claims = list(variant.get("claims_used") or [])
        if borrowed_caption or borrowed_script:
            subject["claims_used"] = list(item.get("claims_used") or []) + variant_claims
        else:
            subject["claims_used"] = variant_claims
        subject["claim_verdict"] = variant.get("claim_verdict")
        subject["claim_checked_at"] = variant.get("claim_checked_at")
        subject["updated_at"] = variant.get("updated_at")
        subject["ai_disclosure_required"] = bool(variant.get("ai_disclosure_required"))
        subject["claim_table"] = "content_variants"
        return subject

    def _load_assets(self, cur: Any, tenant: str, item_id: str, *, shared_only: bool = False,
                     variant_id: str | None = None) -> list[dict[str, Any]]:
        if shared_only:
            clause = "AND a.variant_id IS NULL"
            args: tuple[Any, ...] = (tenant, item_id)
        else:
            clause = "AND a.variant_id = %s::uuid"
            args = (tenant, item_id, variant_id)
        cur.execute(
            """
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'content_assets' AND column_name = 'selected'
            """
        )
        has_selected = cur.fetchone() is not None
        selected_sql = "AND a.selected IS TRUE" if has_selected else ""
        sha_sql = "a.content_sha256" if has_selected else "NULL"
        cur.execute(
            f"""
            SELECT a.id::text, a.aspect_ratio, a.mime, a.bytes, a.origin, a.storage_ref,
                   p.params, p.talent_release, a.variant_id::text, {sha_sql}
            FROM content_assets a
            LEFT JOIN asset_provenance p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id
            WHERE a.tenant_id = %s::uuid AND a.content_item_id = %s::uuid
              {clause}
              {selected_sql}
            ORDER BY a.id
            """,
            args,
        )
        assets = []
        rows = cur.fetchall()
        cur.execute(
            "SELECT client_id::text FROM content_items WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, item_id),
        )
        item_client = cur.fetchone()
        client_id = None if item_client is None else item_client[0]
        cur.execute("SELECT to_regclass('public.asset_reviews')")
        review_table = cur.fetchone()[0] is not None
        for row in rows:
            params = row[6] or {}
            if isinstance(params, str):
                params = json.loads(params or "{}")
            review_passed = None
            review_text_ok = None
            if review_table and row[4] in {"ai_generated", "ai_edited"} and row[9]:
                cur.execute(
                    """
                    SELECT passed, text_ok FROM asset_reviews
                    WHERE tenant_id = %s::uuid AND asset_id = %s::uuid AND content_sha256 = %s
                    ORDER BY reviewed_at DESC LIMIT 1
                    """,
                    (tenant, row[0], row[9]),
                )
                found = cur.fetchone()
                review_passed = bool(found and found[0])
                review_text_ok = None if found is None else bool(found[1])
            elif review_table and row[9]:
                cur.execute(
                    """
                    SELECT text_ok FROM asset_reviews
                    WHERE tenant_id = %s::uuid AND asset_id = %s::uuid AND content_sha256 = %s
                    ORDER BY reviewed_at DESC LIMIT 1
                    """,
                    (tenant, row[0], row[9]),
                )
                found = cur.fetchone()
                review_text_ok = None if found is None else bool(found[0])
            assets.append({
                "id": row[0], "aspect_ratio": row[1], "mime": row[2], "bytes": row[3], "origin": row[4],
                "storage_ref": row[5], "params": params, "talent_release": row[7], "variant_id": row[8],
                "content_sha256": row[9], "review_passed": review_passed, "review_text_ok": review_text_ok,
                "selected": True, "tenant_id": tenant, "client_id": client_id,
            })
        return assets

    def _store(self, cur: Any, tenant: str, item_id: str, variant_id: str | None, fingerprint: str,
               results: list[dict[str, Any]], verdict: str, ruleset: str | None = None) -> None:
        cur.execute(
            """
            INSERT INTO content_compliance_checks (
                tenant_id, content_item_id, variant_id, ruleset_version, results, verdict
            ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s::jsonb, %s)
            """,
            (tenant, item_id, variant_id, RULESET if ruleset is None else ruleset,
             json.dumps({"fingerprint": fingerprint, "rules": results}, ensure_ascii=False), verdict),
        )

    def _latest_row(self, cur: Any, tenant: str, item_id: str, variant_id: str | None) -> Any:
        cur.execute(
            """
            SELECT verdict, results, ruleset_version, checked_at
            FROM content_compliance_checks
            WHERE tenant_id = %s::uuid AND content_item_id = %s::uuid
              AND variant_id IS NOT DISTINCT FROM %s::uuid
            ORDER BY checked_at DESC
            LIMIT 1
            """,
            (tenant, item_id, variant_id),
        )
        return cur.fetchone()

    def _view(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any], assets: list[dict[str, Any]],
              mark: Mapping[str, Any], row: Any) -> dict[str, Any]:
        ruleset = self._ruleset_for(assets)
        current = content_fingerprint(subject, assets, mark, ruleset=ruleset)
        stored = None if row is None else (row[1] or {}).get("fingerprint")
        ruleset_ok = row is not None and row[2] == ruleset
        claim_ok = self._claims_still_pass(cur, tenant, client, subject)
        image_ok = self._image_claims_still_pass(cur, tenant, client, subject, assets, None if row is None else row[1])
        stale = row is None or stored != current or not ruleset_ok or not claim_ok or not image_ok
        return {
            "verdict": None if row is None else row[0],
            "results": None if row is None else row[1],
            "ruleset_version": None if row is None else row[2],
            "checked_at": None if row is None or row[3] is None else row[3].isoformat(),
            "stale": stale,
            "schedule_allowed": bool(row is not None and not stale and row[0] == PASS and compliance_enabled()),
        }

    def _verify_claims(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any]) -> dict[str, Any]:
        planned = _as_of(subject.get("planned_at"))
        valid, stale = load_claim_sets(cur, tenant_id=tenant, client_id=client, as_of=planned)
        return verify_text(_scan_text(subject), claims=valid, stale_claims=stale,
                           claims_used=subject.get("claims_used") or [], planned_on=planned)

    def _claims_still_pass(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any]) -> bool:
        return self._verify_claims(cur, tenant, client, subject)["verdict"] == PASS

    def _ruleset_for(self, assets: list[Mapping[str, Any]]) -> str:
        from ptt_meta.content_image_checks import active_ruleset

        return active_ruleset(assets)

    def _image_evidence(self, stored: Any) -> list[dict[str, Any]] | None:
        if not isinstance(stored, dict):
            return None
        rules = stored.get("rules")
        if not isinstance(rules, list):
            return None
        for row in rules:
            if isinstance(row, dict) and row.get("code") == "FR-17.13" and "image_checks" in row:
                evidence = row.get("image_checks")
                if not isinstance(evidence, list):
                    return None
                return [item for item in evidence if isinstance(item, dict)]
        return None

    def _image_claims_still_pass(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any],
                                 assets: list[dict[str, Any]], stored: Any) -> bool:
        from ptt_meta.content_image_checks import claim_verifier_enabled, image_check_real_enabled

        images = [asset for asset in assets if str(asset.get("mime") or "").startswith("image/")]
        videos = [asset for asset in assets if str(asset.get("mime") or "").startswith("video/")]
        if not image_check_real_enabled():
            return True
        if videos:
            return False
        if not images:
            return True
        if not claim_verifier_enabled():
            return False
        evidence = self._image_evidence(stored)
        if evidence is None or len(evidence) != len(images):
            return False
        by_id = {str(item.get("asset_id")): item for item in evidence}
        planned = _as_of(subject.get("planned_at"))
        valid, stale = load_claim_sets(cur, tenant_id=tenant, client_id=client, as_of=planned)
        for asset in images:
            row = by_id.get(str(asset.get("id")))
            if row is None:
                return False
            text = row.get("ocr_text")
            digest = row.get("content_sha256")
            if not isinstance(text, str) or not isinstance(digest, str):
                return False
            if digest != str(asset.get("content_sha256") or ""):
                return False
            checked = verify_text(text, claims=valid, stale_claims=stale,
                                  claims_used=subject.get("claims_used") or [], planned_on=planned)
            if checked.get("verdict") != PASS:
                return False
        return True

    def _evaluate(self, cur: Any, tenant: str, client: str, item: dict[str, Any], assets: list[dict[str, Any]],
                  trusted: TrustedConfig, policy: Mapping[str, Any], mark: Mapping[str, Any],
                  *, assets_required: bool) -> tuple[list[dict[str, Any]], str, str | None]:
        del mark
        results: list[dict[str, Any]] = []
        verdict = PASS
        level = item.get("approval_level")
        text = _scan_text(item)

        if not trusted.loaded or not trusted.industry or trusted.dictionary is None:
            results.append(_result("FR-10.10", NEEDS_EDIT, "Chưa có từ điển hoặc ngành đã duyệt; không coi là đạt."))
            verdict = _worse(verdict, NEEDS_EDIT)
        else:
            checked = _terms({"text": text}, trusted)
            mapped = _map_preflight(str(checked.get("verdict")))
            results.append(_result("FR-10.10", mapped, str(checked.get("reason") or "")))
            verdict = _worse(verdict, mapped)
            industry_row, industry_level = self._industry_rule(trusted, policy)
            results.append(industry_row)
            verdict = _worse(verdict, industry_row["verdict"])
            if industry_level and _LEVEL.get(industry_level, 0) > _LEVEL.get(level, 0):
                level = industry_level

        landing_rows, landing_verdict = self._landing_rules(item, trusted)
        results.extend(landing_rows)
        verdict = _worse(verdict, landing_verdict)

        campaign_row = self._campaign_rule(cur, tenant, client, item, trusted)
        results.append(campaign_row)
        verdict = _worse(verdict, campaign_row["verdict"])

        claim_row = self._claim_rule(cur, tenant, client, item, text)
        results.append(claim_row)
        verdict = _worse(verdict, claim_row["verdict"])

        housing = "HOUSING" in {str(value).upper() for value in (trusted.sac_categories or [])}
        project_claim = self._re_project(cur, tenant, client, item.get("claims_used") or [])
        label = str(policy.get("ai_disclosure.real_estate_ai_label_text") or policy_param(
            "ai_disclosure.real_estate_ai_label_text").value or "ảnh minh họa")
        auto_flag = bool(policy.get("ai_disclosure.auto_flag", True))
        disclosure = bool(item.get("ai_disclosure_required"))
        real_estate_asset = False
        label_position = str(policy.get("ai_disclosure.real_estate_ai_label_position") or "bottom_left")
        label_size = str(policy.get("ai_disclosure.real_estate_ai_label_size") or "readable")
        image_assets = [asset for asset in assets if str(asset.get("mime") or "").startswith("image/")]
        video_assets = [asset for asset in assets if str(asset.get("mime") or "").startswith("video/")]
        image_checks: list[dict[str, Any]] = []
        ocr_cache: dict[str, str | None] = {}
        from ptt_meta.content_image_checks import (
            CHECKER_VERSION,
            SafeAssetReader,
            claim_verifier_enabled,
            image_check_real_enabled,
            ocr_text_max,
        )
        real_images = image_check_real_enabled()
        if real_images and video_assets:
            results.append(_result("FR-17.13", NEEDS_EDIT, "Video chưa được OCR khung hình.",
                                   asset_ids=[asset["id"] for asset in video_assets]))
            verdict = _worse(verdict, NEEDS_EDIT)
        if image_assets and self._ocr is None:
            results.append(_result("FR-17.13", NEEDS_EDIT, "Chưa có bộ đọc chữ trên hình."))
            verdict = _worse(verdict, NEEDS_EDIT)
        elif image_assets:
            unread = []
            low_conf = []
            over_limit = []
            file_bad = []
            reader = SafeAssetReader() if real_images else None
            for asset in image_assets:
                if real_images and reader is not None:
                    try:
                        reader.read_bytes(asset)
                    except Exception:
                        file_bad.append(asset["id"])
                        ocr_cache[asset["id"]] = None
                        image_checks.append({
                            "asset_id": asset["id"], "content_sha256": asset.get("content_sha256"),
                            "ocr_text": None, "checker": CHECKER_VERSION, "unread": True,
                        })
                        continue
                on_image = self._ocr.read_text(asset)
                ocr_cache[asset["id"]] = on_image
                detail = getattr(self._ocr, "last_detail", None)
                stored_text = on_image
                too_long = False
                low = False
                if isinstance(detail, dict):
                    too_long = bool(detail.get("over_limit"))
                    low = bool(detail.get("low_confidence"))
                    if isinstance(detail.get("text"), str):
                        stored_text = detail.get("text")
                if on_image is None:
                    unread.append(asset["id"])
                elif real_images:
                    try:
                        limit = ocr_text_max()
                    except Exception:
                        limit = 0
                    if stored_text is not None and limit and len(stored_text) > limit:
                        too_long = True
                    if too_long:
                        over_limit.append(asset["id"])
                    if low:
                        low_conf.append(asset["id"])
                image_checks.append({
                    "asset_id": asset["id"],
                    "content_sha256": asset.get("content_sha256"),
                    "ocr_text": None if stored_text is None else stored_text,
                    "checker": CHECKER_VERSION if real_images else None,
                    "unread": on_image is None,
                    "low_confidence": low,
                    "over_limit": too_long,
                })
            if unread or file_bad:
                results.append(_result("FR-17.13", NEEDS_EDIT, "Không đọc được chữ trên hình.",
                                       asset_ids=unread + file_bad, image_checks=image_checks))
                verdict = _worse(verdict, NEEDS_EDIT)
            elif over_limit:
                results.append(_result("FR-17.13", NEEDS_EDIT, "Chữ OCR vượt giới hạn lưu.",
                                       asset_ids=over_limit, image_checks=image_checks))
                verdict = _worse(verdict, NEEDS_EDIT)
            elif low_conf:
                results.append(_result("FR-17.13", NEEDS_EDIT, "Độ tin cậy OCR thấp; cần người duyệt xem lại.",
                                       asset_ids=low_conf, image_checks=image_checks))
                verdict = _worse(verdict, NEEDS_EDIT)
            else:
                extra = {"image_checks": image_checks} if real_images else {}
                results.append(_result("FR-17.13", PASS, "Đã đọc chữ trên hình.", **extra))
        else:
            results.append(_result("FR-17.13", PASS, "Bài không có hình; luật chữ trên hình không áp dụng."))

        placement = infer_placement(item.get("channel"), item.get("format"))
        fmt = item.get("format")
        if assets_required and fmt in {"photo", "carousel", "reel", "story"} and not assets:
            results.append(_result("FR-17.9", NEEDS_EDIT, "Định dạng này cần asset."))
            verdict = _worse(verdict, NEEDS_EDIT)
        if placement == "carousel" and len(assets) > 20:
            results.append(_result("FR-17.9", NEEDS_EDIT, "Carousel tối đa 20 mục."))
            verdict = _worse(verdict, NEEDS_EDIT)

        for asset in assets:
            params = _params(asset)
            origin = asset.get("origin")
            photoreal = params.get("photorealistic")
            needs_flag = origin in {"ai_generated", "ai_edited"} and (
                photoreal is None or _truthy(photoreal) or str(asset.get("mime") or "").startswith("audio/")
            )
            if auto_flag and needs_flag:
                disclosure = True
            if _truthy(params.get("has_real_person")) and not str(asset.get("talent_release") or "").strip():
                results.append(_result("FR-17.17", BLOCK, "Ảnh người thật thiếu xác nhận quyền hình ảnh.", asset_id=asset["id"]))
                verdict = BLOCK
            if origin in {"ai_generated", "ai_edited"} and _truthy(params.get("identifiable_real_person")):
                results.append(_result("FR-17.17", BLOCK, "Ảnh AI giống một người thật có thể nhận diện.", asset_id=asset["id"]))
                verdict = BLOCK
            project = housing or project_claim or _truthy(params.get("real_estate_project"))
            visual = origin in {"ai_generated", "ai_edited"} or (origin == "designer" and _truthy(params.get("designer_3d")))
            if project and visual:
                real_estate_asset = True
                if asset["id"] in ocr_cache:
                    on_image = ocr_cache[asset["id"]]
                else:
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
            if asset.get("origin") in {"ai_generated", "ai_edited"} and asset.get("review_passed") is False:
                results.append(_result("FR-17.14", NEEDS_EDIT, "Asset AI chưa có checklist duyệt đạt cho đúng file.",
                                       asset_id=asset["id"]))
                verdict = _worse(verdict, NEEDS_EDIT)
            elif real_images and asset.get("origin") in {"ai_generated", "ai_edited"} and asset.get("review_passed") is not True:
                results.append(_result("FR-17.14", NEEDS_EDIT, "Asset AI chưa có checklist duyệt đạt cho đúng file.",
                                       asset_id=asset["id"]))
                verdict = _worse(verdict, NEEDS_EDIT)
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
            format_row = self._format_rule(placement, asset, item.get("channel"))
            if format_row is not None:
                results.append(format_row)
                verdict = _worse(verdict, format_row["verdict"])

        if disclosure and not item.get("ai_disclosure_required"):
            item["ai_disclosure_required"] = True
        if disclosure:
            results.append(_result("FR-17.27", PASS, "Cờ khai báo AI đang bật. E4 không tự tắt cờ."))
        else:
            results.append(_result("FR-17.27", PASS, "Không có asset cần khai báo AI."))

        if real_images and image_assets:
            image_rows, image_verdict = self._image_text_rules(
                cur, tenant, client, item, image_assets, trusted, ocr_cache, label,
            )
            results.extend(image_rows)
            verdict = _worse(verdict, image_verdict)

        brand_row = self._brand_rule(cur, tenant, client, text, trusted)
        results.append(brand_row)
        verdict = _worse(verdict, brand_row["verdict"])

        share_row = self._share_rule(cur, tenant, client, policy)
        results.append(share_row)
        verdict = _worse(verdict, share_row["verdict"])

        if real_estate_asset:
            minimum = str(policy.get("ai_disclosure.real_estate_ai_min_level") or "CA2")
            if _LEVEL.get(minimum, 2) > _LEVEL.get(level, 0):
                level = minimum
        if housing and _LEVEL["CA3"] > _LEVEL.get(level, 0):
            level = "CA3"
        return results, verdict, level

    def _industry_rule(self, trusted: TrustedConfig, policy: Mapping[str, Any]) -> tuple[dict[str, Any], str | None]:
        restricted = trusted.restricted_industries
        if restricted is None:
            restricted = policy.get("content_compliance.restricted_industries")
        if restricted is None:
            return _result("FR-10.11", NEEDS_EDIT, "Danh sách ngành hạn chế chưa cấu hình."), None
        if not isinstance(restricted, list):
            return _result("FR-10.11", NEEDS_EDIT, "Danh sách ngành hạn chế không đọc được."), None
        industry = _industry_key(trusted.industry)
        names = {_industry_key(item) for item in restricted}
        if industry and industry in names:
            return _result("FR-10.11", PASS, "Ngành hạn chế; cần duyệt CA3."), "CA3"
        return _result("FR-10.11", PASS, "Ngành không nằm trong danh sách hạn chế."), None

    def _landing_rules(self, item: Mapping[str, Any], trusted: TrustedConfig) -> tuple[list[dict[str, Any]], str]:
        urls = _urls(item)
        if not urls:
            return [_result("FR-10.13", PASS, "Bài không có URL landing; luật này không áp dụng.")], PASS
        rows = []
        verdict = PASS
        domains = trusted.allowed_domains
        for url in urls:
            try:
                parsed = urlparse(url)
                scheme = parsed.scheme
                host = parsed.hostname
            except ValueError:
                rows.append(_result("FR-10.13", BLOCK, "URL landing không đọc được.", url=url))
                verdict = BLOCK
                continue
            if scheme.lower() != "https":
                rows.append(_result("FR-10.13", BLOCK, "Landing phải là HTTPS.", url=url))
                verdict = BLOCK
                continue
            if _internal_host(host):
                rows.append(_result("FR-10.13", BLOCK, "Chặn địa chỉ nội bộ.", url=url))
                verdict = BLOCK
                continue
            if not domains:
                rows.append(_result("FR-10.13", BLOCK, "Khách chưa khai danh sách tên miền.", url=url))
                verdict = BLOCK
                continue
            if not _host_allowed(host, list(domains)):
                rows.append(_result("FR-10.13", BLOCK, "Tên miền landing chưa được khách khai.", url=url))
                verdict = BLOCK
                continue
            if self._landing is None:
                rows.append(_result("FR-10.13", NEEDS_EDIT, "Có URL landing nhưng chưa có bộ kiểm landing.", url=url))
                verdict = _worse(verdict, NEEDS_EDIT)
                continue
            probe = self._landing.check(url)
            if not probe.get("ok"):
                rows.append(_result("FR-10.13", BLOCK, str(probe.get("reason") or "Landing không đạt."), url=url))
                verdict = BLOCK
            else:
                rows.append(_result("FR-10.13", PASS, "Landing đạt.", url=url))
        return rows, verdict

    def _campaign_rule(self, cur: Any, tenant: str, client: str, item: Mapping[str, Any],
                       trusted: TrustedConfig) -> dict[str, Any]:
        if not item.get("campaign_ref"):
            return _result("FR-10.12", PASS, "Bài organic; không chặn vì thiếu targeting quảng cáo.")
        draft = self._campaign_draft(cur, tenant, client, item)
        if draft is None:
            return _result("FR-10.12", NEEDS_EDIT, "Thiếu dữ liệu chiến dịch đã lưu cho campaign_ref.")
        sac_verdict, sac_reason = self._campaign_part(_sac(draft, trusted))
        geo_verdict, geo_reason = self._campaign_part(_geo(draft, trusted))
        mapped = _worse(sac_verdict, geo_verdict)
        reasons = [reason for reason in (sac_reason, geo_reason) if reason]
        if mapped == PASS:
            return _result("FR-10.12", PASS, "Chiến dịch đạt luật SAC và địa lý.")
        return _result("FR-10.12", mapped, "; ".join(reasons) or "Chiến dịch chưa đạt.")

    def _campaign_part(self, checked: Mapping[str, Any]) -> tuple[str, str | None]:
        raw = str(checked.get("verdict") or "")
        reason = str(checked.get("reason") or "")
        if raw == "PASS":
            return PASS, None
        mapped = _map_preflight(raw)
        missing = any(token in reason for token in ("thiếu", "không đọc", "chưa khai", "chưa đủ căn cứ"))
        if mapped == BLOCK and missing:
            return NEEDS_EDIT, "Thiếu dữ liệu chiến dịch đã lưu cho campaign_ref."
        return mapped, reason or "Chiến dịch chưa đạt."

    def _campaign_source(self, cur: Any, tenant: str, client: str, item: Mapping[str, Any]) -> dict[str, Any]:
        ref = str(item.get("campaign_ref") or "")
        adset = None if not item.get("adset_ref") else str(item.get("adset_ref"))
        mapped = False
        data = None
        if ref:
            cur.execute("SELECT to_regclass('public.hub_campaign_map')")
            if cur.fetchone()[0] is not None:
                cur.execute(
                    """
                    SELECT 1 FROM hub_campaign_map
                    WHERE client_id = %s::uuid AND external_campaign_id = %s AND active IS TRUE
                    """,
                    (client, ref),
                )
                mapped = cur.fetchone() is not None
            if mapped:
                data = self._campaign_draft(cur, tenant, client, item)
        return {
            "campaign_ref": ref or None,
            "adset_ref": adset,
            "mapped": mapped,
            "data": data if data is not None else "missing",
        }

    def _campaign_draft(self, cur: Any, tenant: str, client: str, item: Mapping[str, Any]) -> dict[str, Any] | None:
        ref = str(item.get("campaign_ref") or "")
        cur.execute("SELECT to_regclass('public.hub_campaign_map'), to_regclass('public.meta_entity_snapshots')")
        tables = cur.fetchone()
        if tables[0] is None or tables[1] is None:
            return None
        cur.execute(
            """
            SELECT 1 FROM hub_campaign_map
            WHERE client_id = %s::uuid AND external_campaign_id = %s AND active IS TRUE
            """,
            (client, ref),
        )
        if cur.fetchone() is None:
            return None
        ids = [ref]
        adset = str(item.get("adset_ref") or "")
        if adset and self._adset_belongs(cur, tenant, adset, ref):
            ids.append(adset)
        cur.execute(
            """
            SELECT body FROM meta_entity_snapshots
            WHERE tenant_id = %s::uuid AND external_id = ANY(%s::text[])
            ORDER BY captured_at DESC
            """,
            (tenant, ids),
        )
        for row in cur.fetchall():
            draft = self._draft_from_body(row[0])
            if draft is not None:
                return draft
        return None

    def _draft_from_body(self, body: Any) -> dict[str, Any] | None:
        if isinstance(body, str):
            body = json.loads(body or "{}")
        body = body or {}
        if "special_ad_categories" not in body:
            return None
        countries = body.get("target_countries")
        if not isinstance(countries, list):
            geo = body.get("geo_locations") if isinstance(body.get("geo_locations"), dict) else {}
            countries = geo.get("countries")
        if not isinstance(countries, list) or not countries:
            return None
        return {
            "special_ad_categories": body.get("special_ad_categories") or [],
            "special_ad_category_country": body.get("special_ad_category_country"),
            "target_countries": countries,
        }

    def _adset_belongs(self, cur: Any, tenant: str, adset: str, campaign: str) -> bool:
        cur.execute("SELECT to_regclass('public.meta_entity_snapshots')")
        if cur.fetchone()[0] is not None:
            cur.execute(
                """
                SELECT body FROM meta_entity_snapshots
                WHERE tenant_id = %s::uuid AND external_id = %s
                ORDER BY captured_at DESC
                LIMIT 1
                """,
                (tenant, adset),
            )
            row = cur.fetchone()
            if row is not None:
                body = row[0] or {}
                if isinstance(body, str):
                    body = json.loads(body or "{}")
                parent = body.get("parent_campaign_id") or body.get("campaign_id")
                if parent:
                    return str(parent) == campaign
        cur.execute(
            """
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'meta_entities' AND column_name = 'parent_campaign_id'
            """
        )
        if cur.fetchone() is None:
            return False
        cur.execute(
            """
            SELECT parent_campaign_id FROM meta_entities
            WHERE tenant_id = %s::uuid AND external_id = %s
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (tenant, adset),
        )
        found = cur.fetchone()
        return bool(found and str(found[0] or "") == campaign)

    def _claim_rule(self, cur: Any, tenant: str, client: str, item: dict[str, Any], text: str) -> dict[str, Any]:
        del text
        checked = self._verify_claims(cur, tenant, client, item)
        claim_verdict = checked["verdict"]
        table = "content_variants" if item.get("claim_table") == "content_variants" else "content_items"
        cur.execute(
            f"""
            UPDATE {table}
            SET claim_verdict = %s, claim_check = %s::jsonb, claim_checked_at = NOW()
            WHERE tenant_id = %s::uuid AND id = %s::uuid
            """,
            (claim_verdict, json.dumps(checked, ensure_ascii=False), tenant, item["id"]),
        )
        item["claim_verdict"] = claim_verdict
        if claim_verdict == BLOCK:
            return _result("FR-17.22", BLOCK, "Verifier claim đang BLOCK.")
        if claim_verdict == NEEDS_EDIT:
            return _result("FR-17.22", NEEDS_EDIT, "Verifier claim đang NEEDS_EDIT.")
        return _result("FR-17.22", PASS, "Claim khớp KB còn hiệu lực.")

    def _re_project(self, cur: Any, tenant: str, client: str, claims_used: list[Any]) -> bool:
        ids = []
        for raw in ids_from_claims_used(claims_used):
            try:
                ids.append(str(uuid.UUID(str(raw))))
            except ValueError:
                continue
        if not ids:
            return False
        cur.execute(
            """
            SELECT 1 FROM kb_claims
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = ANY(%s::uuid[])
              AND re_project_id IS NOT NULL
            LIMIT 1
            """,
            (tenant, client, ids),
        )
        return cur.fetchone() is not None

    def _format_rule(self, placement: str, asset: Mapping[str, Any], channel: str | None = None) -> dict[str, Any] | None:
        ratio = str(asset.get("aspect_ratio") or "")
        mime = str(asset.get("mime") or "")
        size = asset.get("bytes")
        asset_id = asset.get("id")
        image = mime.startswith("image/")
        video = mime.startswith("video/")
        if not ratio and (image or video) and placement in {
            "fb_feed", "ig_feed", "carousel", "fb_reels", "ig_reels", "story",
        }:
            return _result("FR-17.9", NEEDS_EDIT, "Asset thiếu tỷ lệ.", asset_id=asset_id)
        if placement == "ig_feed" and image:
            if ratio == "9:16":
                return _result("FR-17.9", NEEDS_EDIT, "Ảnh 9:16 không dùng cho IG feed.", asset_id=asset_id)
            if ratio not in {"1:1", "4:5"}:
                return _result("FR-17.9", NEEDS_EDIT, "Tỷ lệ ảnh IG feed phải là 1:1 hoặc 4:5.", asset_id=asset_id)
            if mime not in {"image/jpeg", "image/jpg"}:
                return _result("FR-17.9", NEEDS_EDIT, "Ảnh IG feed phải là JPEG.", asset_id=asset_id)
            if size is not None and int(size) > 8 * 1024 * 1024:
                return _result("FR-17.9", NEEDS_EDIT, "Ảnh IG feed vượt 8 MB.", asset_id=asset_id)
            return _result("FR-17.9", PASS, "Tỷ lệ ảnh phù hợp vị trí đăng.", asset_id=asset_id)
        if placement in {"fb_feed", "carousel"} and image:
            if ratio not in {"1:1", "4:5"}:
                return _result("FR-17.9", NEEDS_EDIT, "Ảnh vị trí này phải là 1:1 hoặc 4:5.", asset_id=asset_id)
            if placement == "carousel" and channel == "ig":
                if mime not in {"image/jpeg", "image/jpg"}:
                    return _result("FR-17.9", NEEDS_EDIT, "Ảnh carousel Instagram phải là JPEG.", asset_id=asset_id)
                if size is not None and int(size) > 8 * 1024 * 1024:
                    return _result("FR-17.9", NEEDS_EDIT, "Ảnh carousel Instagram vượt 8 MB.", asset_id=asset_id)
            return _result("FR-17.9", PASS, "Tỷ lệ ảnh phù hợp vị trí đăng.", asset_id=asset_id)
        if placement in {"fb_reels", "ig_reels"} and video and ratio != "9:16":
            return _result("AC-36", BLOCK, "Video Reels sai tỷ lệ.", asset_id=asset_id)
        if placement in {"fb_reels", "ig_reels"} and image and ratio != "9:16":
            return _result("FR-17.9", NEEDS_EDIT, "Ảnh Reels phải là 9:16.", asset_id=asset_id)
        if placement == "story" and (image or video) and ratio != "9:16":
            return _result("FR-17.9", NEEDS_EDIT, "Stories phải là 9:16.", asset_id=asset_id)
        return None

    def _image_text_rules(self, cur: Any, tenant: str, client: str, item: Mapping[str, Any],
                          image_assets: list[dict[str, Any]], trusted: TrustedConfig,
                          ocr_cache: Mapping[str, str | None], label: str) -> tuple[list[dict[str, Any]], str]:
        from ptt_meta.content_image_checks import claim_verifier_enabled

        rows: list[dict[str, Any]] = []
        verdict = PASS
        planned = _as_of(item.get("planned_at"))
        valid, stale = load_claim_sets(cur, tenant_id=tenant, client_id=client, as_of=planned)
        verifier_on = claim_verifier_enabled()
        for asset in image_assets:
            text = ocr_cache.get(asset["id"])
            if text is None:
                continue
            params = _params(asset)
            expects_text = _truthy(params.get("has_text") or params.get("text_on_image") or params.get("requires_text"))
            if expects_text and text == "":
                rows.append(_result("FR-17.13", NEEDS_EDIT,
                                    "Ảnh được đánh dấu phải có chữ nhưng OCR không thấy chữ.",
                                    asset_id=asset["id"]))
                verdict = _worse(verdict, NEEDS_EDIT)
            if text:
                if asset.get("review_text_ok") is not True:
                    rows.append(_result("FR-17.16", NEEDS_EDIT,
                                        "Chưa có bằng chứng người duyệt kiểm chính tả cho đúng hash ảnh.",
                                        asset_id=asset["id"]))
                    verdict = _worse(verdict, NEEDS_EDIT)
                if trusted.loaded and trusted.dictionary is not None:
                    checked = _terms({"text": text}, trusted)
                    mapped = _map_preflight(str(checked.get("verdict")))
                    if mapped != PASS:
                        rows.append(_result("FR-10.10", mapped, "Chữ trên hình chứa từ trong từ điển pre-flight.",
                                            asset_id=asset["id"]))
                        verdict = _worse(verdict, mapped)
                brand = self._brand_rule(cur, tenant, client, text, trusted)
                if brand["verdict"] != PASS:
                    rows.append(_result("FR-17.18", brand["verdict"], "Chữ trên hình chứa từ cấm của Brand Kit.",
                                        asset_id=asset["id"], term=brand.get("term")))
                    verdict = _worse(verdict, brand["verdict"])
            if not verifier_on:
                rows.append(_result("FR-17.22", NEEDS_EDIT, "Cờ đối chiếu claim đang tắt; chữ trên ảnh chưa được kiểm.",
                                    asset_id=asset["id"]))
                verdict = _worse(verdict, NEEDS_EDIT)
            else:
                checked = verify_text(text, claims=valid, stale_claims=stale,
                                      claims_used=item.get("claims_used") or [], planned_on=planned)
                claim_verdict = str(checked.get("verdict") or NEEDS_EDIT)
                if claim_verdict != PASS:
                    rows.append(_result("FR-17.22", claim_verdict, "Claim trên ảnh không khớp KB còn hiệu lực.",
                                        asset_id=asset["id"]))
                    verdict = _worse(verdict, claim_verdict)
                else:
                    rows.append(_result("FR-17.22", PASS, "Claim trên ảnh khớp KB còn hiệu lực.", asset_id=asset["id"]))
        del label
        return rows, verdict

    def _brand_rule(self, cur: Any, tenant: str, client: str, text: str, trusted: TrustedConfig) -> dict[str, Any]:
        cur.execute(
            """
            SELECT count(*) FROM brand_kits
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            """,
            (tenant, client),
        )
        total = int(cur.fetchone()[0])
        if total == 0:
            return _result("FR-17.18", PASS, "Khách chưa có Brand Kit; luật từ cấm Brand Kit không áp dụng.")
        cur.execute(
            """
            SELECT id::text, version, banned_terms_ref FROM brand_kits
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND approved_at IS NOT NULL
            ORDER BY version DESC LIMIT 1
            """,
            (tenant, client),
        )
        kit = cur.fetchone()
        if kit is None:
            return _result("FR-17.18", NEEDS_EDIT, "Brand Kit chưa có bản đã duyệt.")
        ref = str(kit[2] or "").strip()
        industry = ref or (trusted.industry or "")
        if not industry:
            return _result("FR-17.18", NEEDS_EDIT, "Không đọc được từ điển Brand Kit của khách này.")
        cur.execute(
            """
            SELECT term, severity FROM meta_preflight_dictionaries
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND industry = %s
            """,
            (tenant, client, industry),
        )
        rows = cur.fetchall()
        if ref and not rows:
            return _result("FR-17.18", NEEDS_EDIT, "banned_terms_ref không trỏ tới từ điển của khách này.")
        worst = PASS
        hit = None
        for term, severity in rows:
            if term and _nfc(str(term)) in _nfc(text):
                mapped = BLOCK if str(severity) == "BLOCK" else NEEDS_EDIT
                if _RANK[mapped] > _RANK[worst]:
                    worst = mapped
                    hit = str(term)
        if hit and worst == BLOCK:
            return _result("FR-17.18", BLOCK, "Nội dung chứa từ cấm của Brand Kit.", term=hit)
        if hit:
            return _result("FR-17.18", NEEDS_EDIT, "Nội dung chứa từ cảnh báo của Brand Kit.", term=hit)
        return _result("FR-17.18", PASS, "Không có từ cấm của Brand Kit khách này.")

    def _share_rule(self, cur: Any, tenant: str, client: str, policy: Mapping[str, Any]) -> dict[str, Any]:
        share = policy.get("ai_disclosure.account_label_warn_share")
        if share is None:
            return _result("FR-17.31", PASS, "Cảnh báo nhãn tài khoản AI đang tắt.")
        cur.execute(
            """
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'content_assets' AND column_name = 'selected'
            """
        )
        selected_sql = "AND a.selected IS TRUE" if cur.fetchone() is not None else ""
        cur.execute(
            f"""
            SELECT i.id::text,
                   EXISTS (
                     SELECT 1 FROM content_assets a
                     JOIN asset_provenance p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id
                     WHERE a.tenant_id = i.tenant_id AND a.content_item_id = i.id
                       {selected_sql}
                       AND a.origin IN ('ai_generated', 'ai_edited')
                       AND (
                         COALESCE(p.params->>'has_real_person', '') IN ('true', '1', 'yes')
                         OR COALESCE(p.params->>'identifiable_real_person', '') IN ('true', '1', 'yes')
                       )
                   )
            FROM content_items i
            WHERE i.tenant_id = %s::uuid AND i.client_id = %s::uuid AND i.is_template = false
            """,
            (tenant, client),
        )
        rows = cur.fetchall()
        total = len(rows)
        flagged = sum(1 for row in rows if row[1])
        ratio = 0 if total == 0 else flagged / total
        if ratio > float(share):
            return _result("FR-17.31", NEEDS_EDIT, "Tỷ lệ bài có người AI vượt ngưỡng cảnh báo.", ratio=ratio)
        return _result("FR-17.31", PASS, "Tỷ lệ bài có người AI không vượt ngưỡng.", ratio=ratio)

    def _load_trusted(self, cur: Any, tenant: str, client: str) -> TrustedConfig:
        cur.execute(
            """
            SELECT industry, allowed_domains, allowed_locations FROM meta_client_preflight_config
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND status = 'đã duyệt'
            ORDER BY created_at DESC LIMIT 1
            """,
            (tenant, client),
        )
        config = cur.fetchone()
        industry = None if config is None else config[0]
        domains = None if config is None else _as_list(config[1])
        locations = None if config is None else _as_list(config[2])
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
            SELECT sac_categories, advertiser_country FROM meta_client_context
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY created_at DESC LIMIT 1
            """,
            (tenant, client),
        )
        client_row = cur.fetchone()
        categories: list[str] = []
        advertiser = None
        if client_row is not None:
            raw = client_row[0]
            if isinstance(raw, str):
                raw = json.loads(raw or "[]")
            categories = [str(item) for item in (raw or [])]
            advertiser = client_row[1]
        policy = load_content_policy(cur, tenant, client)
        restricted = policy.get("content_compliance.restricted_industries")
        return TrustedConfig(
            loaded=config is not None,
            dictionary=dictionary if dictionary is not None else [],
            industry=industry,
            sac_categories=categories,
            advertiser_country=advertiser,
            allowed_domains=domains,
            allowed_locations=locations,
            client_loaded=client_row is not None,
            restricted_industries=restricted if isinstance(restricted, list) else None,
        )

    def _trusted_mark(self, cur: Any, tenant: str, client: str, trusted: TrustedConfig,
                      policy: Mapping[str, Any]) -> dict[str, Any]:
        cur.execute(
            "SELECT count(*) FROM brand_kits WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
            (tenant, client),
        )
        kit_count = int(cur.fetchone()[0])
        cur.execute(
            """
            SELECT id::text, version, banned_terms_ref FROM brand_kits
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND approved_at IS NOT NULL
            ORDER BY version DESC LIMIT 1
            """,
            (tenant, client),
        )
        kit = cur.fetchone()
        if kit_count == 0:
            brand_state = "none"
        elif kit is None:
            brand_state = "unapproved"
        else:
            brand_state = "approved"
        dictionary = []
        if trusted.industry:
            cur.execute(
                """
                SELECT term, severity FROM meta_preflight_dictionaries
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND industry = %s
                ORDER BY term, severity
                """,
                (tenant, client, trusted.industry),
            )
            dictionary = [{"term": row[0], "severity": row[1]} for row in cur.fetchall()]
        elif trusted.dictionary:
            dictionary = list(trusted.dictionary)
        brand_dictionary: list[dict[str, Any]] = []
        if kit is not None:
            industry = str(kit[2] or "").strip() or (trusted.industry or "")
            if industry:
                cur.execute(
                    """
                    SELECT term, severity FROM meta_preflight_dictionaries
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND industry = %s
                    ORDER BY term, severity
                    """,
                    (tenant, client, industry),
                )
                brand_dictionary = [{"term": row[0], "severity": row[1]} for row in cur.fetchall()]
        restricted = trusted.restricted_industries
        if restricted is None:
            restricted = policy.get("content_compliance.restricted_industries")
        share = policy.get("ai_disclosure.account_label_warn_share")
        share_over = None
        if share is not None:
            share_over = self._share_rule(cur, tenant, client, policy)["verdict"] != PASS
        return {
            "loaded": trusted.loaded,
            "client_loaded": trusted.client_loaded,
            "industry": trusted.industry,
            "dictionary": dictionary,
            "brand_dictionary": brand_dictionary,
            "allowed_domains": trusted.allowed_domains,
            "allowed_locations": trusted.allowed_locations,
            "advertiser_country": trusted.advertiser_country,
            "sac_categories": trusted.sac_categories,
            "restricted_industries": restricted,
            "brand_state": brand_state,
            "brand_kit": None if kit is None else {"id": kit[0], "version": kit[1], "banned_terms_ref": kit[2]},
            "share_over": share_over,
            "policy": {key: policy.get(key) for key in sorted(policy)},
        }

    def _subject_inputs(self, cur: Any, tenant: str, client: str, subject: Mapping[str, Any],
                        assets: list[dict[str, Any]], trusted: TrustedConfig,
                        policy: Mapping[str, Any]) -> dict[str, Any]:
        del assets
        mark = self._trusted_mark(cur, tenant, client, trusted, policy)
        mark["re_project"] = self._re_project(cur, tenant, client, list(subject.get("claims_used") or []))
        mark["campaign"] = self._campaign_source(cur, tenant, client, subject)
        return mark

    def _higher_level(self, left: str | None, right: str | None) -> str | None:
        return left if _LEVEL.get(left, 0) >= _LEVEL.get(right, 0) else right

    def _raise_level(self, cur: Any, tenant: str, item_id: str, current: str | None, wanted: str | None) -> None:
        if _LEVEL.get(wanted, 0) <= _LEVEL.get(current, 0):
            return
        cur.execute(
            "UPDATE content_items SET approval_level = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (wanted, tenant, item_id),
        )


def _as_list(value: Any) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, str):
        value = json.loads(value or "null")
    if value is None:
        return None
    if isinstance(value, list):
        return [str(item) for item in value]
    return None


def content_compliance_gate(conn: Any, *, tenant_id: str, client_id: str, item_id: str,
                            variant_id: str | None = None, require_image_files: bool = False) -> dict[str, Any]:
    """Single schedule gate. Refuses when compliance is off, missing, stale, BLOCK, or NEEDS_EDIT."""
    if not compliance_enabled():
        return {"allowed": False, "reason": "content_compliance_disabled"}
    from ptt_meta.content_image_checks import build_content_compliance, file_hash_matches, image_check_real_enabled

    checker = build_content_compliance(lambda: conn)
    with conn.cursor() as cur:
        checker._scope(cur, tenant_id, client_id)
        try:
            item = checker._load_item(cur, tenant_id, client_id, item_id)
        except ComplianceError:
            return {"allowed": False, "reason": "item_not_found"}
        variants = checker._load_variants(cur, tenant_id, item_id)
        shared = checker._load_assets(cur, tenant_id, item_id, shared_only=True)
        policy = load_content_policy(cur, tenant_id, client_id)
        trusted = checker._load_trusted(cur, tenant_id, client_id)
        targets: list[tuple[str | None, dict[str, Any], list[dict[str, Any]]]] = []
        if variant_id:
            match = next((row for row in variants if row["id"] == variant_id), None)
            if match is None:
                return {"allowed": False, "reason": "variant_not_found"}
            own = checker._load_assets(cur, tenant_id, item_id, variant_id=variant_id)
            targets.append((variant_id, checker._variant_subject(item, match), shared + own))
        else:
            targets.append((None, item, shared))
            for variant in variants:
                own = checker._load_assets(cur, tenant_id, item_id, variant_id=variant["id"])
                targets.append((variant["id"], checker._variant_subject(item, variant), shared + own))
        for current_variant, subject, assets in targets:
            check = checker._latest_row(cur, tenant_id, item_id, current_variant)
            if check is None:
                return {"allowed": False, "reason": "compliance_missing", "variant_id": current_variant}
            mark = checker._subject_inputs(cur, tenant_id, client_id, subject, assets, trusted, policy)
            ruleset = checker._ruleset_for(assets)
            if check[2] != ruleset or (check[1] or {}).get("fingerprint") != content_fingerprint(
                    subject, assets, mark, ruleset=ruleset):
                return {"allowed": False, "reason": "compliance_stale", "variant_id": current_variant}
            if not checker._claims_still_pass(cur, tenant_id, client_id, subject):
                return {"allowed": False, "reason": "claim_no_longer_valid", "variant_id": current_variant}
            if not checker._image_claims_still_pass(cur, tenant_id, client_id, subject, assets, check[1]):
                return {"allowed": False, "reason": "claim_no_longer_valid", "variant_id": current_variant}
            if check[0] != PASS:
                return {"allowed": False, "reason": "compliance_not_pass", "verdict": check[0], "variant_id": current_variant}
            real_publish = require_image_files or content_flag_enabled(
                "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
            )
            if real_publish:
                images = [asset for asset in assets if str(asset.get("mime") or "").startswith(("image/", "video/"))]
                if images and not image_check_real_enabled():
                    return {"allowed": False, "reason": "image_check_2b_required", "variant_id": current_variant}
                evidence = checker._image_evidence(check[1])
                if any(str(asset.get("mime") or "").startswith("image/") for asset in assets):
                    if not evidence:
                        return {"allowed": False, "reason": "image_check_2b_required", "variant_id": current_variant}
                for asset in assets:
                    mime = str(asset.get("mime") or "")
                    if mime.startswith("video/"):
                        return {"allowed": False, "reason": "video_frames_unchecked", "variant_id": current_variant}
                    if mime.startswith("image/") and not file_hash_matches(asset):
                        return {"allowed": False, "reason": "image_file_changed", "variant_id": current_variant}
    return {"allowed": True, "reason": "pass"}
