"""Create jobs, import media, crop, select, review, and sign URLs. Generation itself runs in the worker."""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable, Mapping

from ptt_meta.asset_generation.caps import parse_cap, reserve_cost
from ptt_meta.asset_generation.errors import AssetError
from ptt_meta.asset_generation.flags import require_asset_generation
from ptt_meta.asset_generation.hashing import prompt_hash, sha256_bytes
from ptt_meta.asset_generation.image_ops import crop_ratio, detect_c2pa, digital_source_type, ratio_label, stamp_label, write_ai_source
from ptt_meta.asset_generation.media import declares_ai, inspect_upload, sniff
from ptt_meta.asset_generation.providers import load_profiles
from ptt_meta.asset_generation.routing import choose_profile
from ptt_meta.asset_generation.sign import sign_asset
from ptt_meta.asset_generation.store import FilesystemAssetStore
from ptt_meta.policy_params import load_asset_caps, load_content_policy

# E8 may publish only a selected asset that has passed the compliance gate.

CHECKLIST = ("hands_face_ok", "text_ok", "logo_ok", "figures_ok", "identifiable_real_person")


def require_bool(body: Mapping[str, Any], name: str) -> bool:
    if name not in body or not isinstance(body.get(name), bool):
        raise AssetError("declaration_invalid")
    return bool(body.get(name))


class ContentAssets:
    def __init__(self, connect: Callable[[], Any], store: FilesystemAssetStore | None = None,
                 video_probe: Callable[[bytes], dict[str, Any] | None] | None = None,
                 environ: Mapping[str, str] | None = None) -> None:
        self._connect = connect
        self._store = store
        self._video = video_probe
        self._environ = environ

    def store(self) -> FilesystemAssetStore:
        if self._store is None:
            self._store = FilesystemAssetStore(environ=self._environ)
        return self._store

    def _scope(self, cur: Any, tenant: str, client: str) -> None:
        cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
        cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
        cur.execute("SELECT 1 FROM clients WHERE id = %s::uuid AND tenant_id = %s::uuid", (client, tenant))
        if cur.fetchone() is None:
            raise AssetError("client_not_found")

    def _item(self, cur: Any, tenant: str, client: str, item_id: str) -> None:
        cur.execute(
            "SELECT 1 FROM content_items WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid",
            (tenant, client, item_id),
        )
        if cur.fetchone() is None:
            raise AssetError("item_not_found")

    def _variant(self, cur: Any, tenant: str, client: str, item_id: str, variant_id: Any) -> None:
        if variant_id in (None, ""):
            return
        cur.execute(
            """
            SELECT 1 FROM content_variants v
            JOIN content_items i ON i.tenant_id = v.tenant_id AND i.id = v.content_item_id
            WHERE v.tenant_id = %s::uuid AND i.client_id = %s::uuid
              AND v.content_item_id = %s::uuid AND v.id = %s::uuid
            """,
            (tenant, client, item_id, str(variant_id)),
        )
        if cur.fetchone() is None:
            raise AssetError("variant_not_found")

    def create_job(self, tenant: str, client: str, item_id: str, body: Mapping[str, Any], actor: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        kind = str(body.get("job_kind") or "")
        prompt = str(body.get("prompt") or "")
        key = str(body.get("idempotency_key") or "").strip()
        if kind not in {"still_image", "image_edit", "short_video", "text_overlay"} or not key:
            raise AssetError("job_invalid")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._item(cur, tenant, client, item_id)
                self._variant(cur, tenant, client, item_id, body.get("variant_id"))
                policy = load_content_policy(cur, tenant, client)
                profiles = load_profiles(self._environ)
                profile = choose_profile(policy.get("asset_generation.routing"), tenant, kind, profiles)
                if profile.get("adapter") == "import":
                    raise AssetError("provider_kind_unsupported")
                if kind in {"short_video", "image_edit", "text_overlay"} and kind not in set(profile.get("kinds") or []):
                    raise AssetError("provider_kind_unsupported")
                if body.get("negative_prompt") and not profile.get("accepts_negative_prompt") and profile.get("adapter") == "commercial":
                    raise AssetError("negative_prompt_unsupported")
                inputs = body.get("input_assets") or []
                if inputs and kind != "image_edit":
                    raise AssetError("input_asset_invalid")
                if kind == "image_edit":
                    if not isinstance(inputs, list) or not inputs:
                        raise AssetError("input_assets_required")
                    for asset_id in inputs:
                        cur.execute(
                            """
                            SELECT 1 FROM content_assets
                            WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND content_item_id = %s::uuid AND id = %s::uuid
                            """,
                            (tenant, client, item_id, str(asset_id)),
                        )
                        if cur.fetchone() is None:
                            raise AssetError("input_asset_invalid")
                caps = load_asset_caps(cur, tenant)
                if parse_cap(caps.get("asset_generation.tenant_daily_cap_usd")) is None or parse_cap(
                    caps.get("asset_generation.tenant_monthly_cap_usd")
                ) is None:
                    raise AssetError("asset_cap_unset")
                job_id = str(uuid.uuid4())
                cur.execute(
                    """
                    INSERT INTO asset_generation_jobs (
                      id, tenant_id, client_id, content_item_id, variant_id, job_kind, provider_profile,
                      status, idempotency_key, created_by, input_assets
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'queued', %s, %s, %s::jsonb)
                    ON CONFLICT (tenant_id, client_id, idempotency_key) DO NOTHING
                    RETURNING id::text
                    """,
                    (job_id, tenant, client, item_id, body.get("variant_id"), kind, profile["id"], key, actor,
                     json.dumps(list(body.get("input_assets") or []))),
                )
                row = cur.fetchone()
                if row is None:
                    cur.execute(
                        """
                        SELECT id::text, status FROM asset_generation_jobs
                        WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND idempotency_key = %s
                        """,
                        (tenant, client, key),
                    )
                    existing = cur.fetchone()
                    conn.commit()
                    return {"id": existing[0], "status": existing[1]}
                days = int(policy.get("asset_generation.prompt_retention_days") or 90)
                cur.execute(
                    """
                    INSERT INTO asset_prompts (
                      tenant_id, client_id, job_id, prompt, negative_prompt, prompt_hash, negative_prompt_hash, expires_at
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (tenant, client, job_id, prompt, body.get("negative_prompt"), prompt_hash(prompt),
                     prompt_hash(str(body.get("negative_prompt") or "")),
                     datetime.now(timezone.utc) + timedelta(days=days)),
                )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": job_id, "status": "queued"}

    def get_job(self, tenant: str, client: str, job_id: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                cur.execute(
                    """
                    SELECT id::text, status, job_kind, error_code, vendor_job_id
                    FROM asset_generation_jobs
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid
                    """,
                    (tenant, client, job_id),
                )
                row = cur.fetchone()
        finally:
            conn.close()
        if row is None:
            raise AssetError("job_not_found")
        return {"id": row[0], "status": row[1], "job_kind": row[2], "error_code": row[3]}

    def import_asset(self, tenant: str, client: str, item_id: str, body: Mapping[str, Any], actor: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        import base64
        raw = base64.b64decode(str(body.get("file_b64") or ""), validate=False)
        info = inspect_upload(raw, str(body.get("mime") or ""))
        origin = str(body.get("origin") or "")
        if origin not in {"real", "designer"}:
            raise AssetError("origin_invalid")
        has_person = require_bool(body, "has_real_person")
        real_estate = require_bool(body, "real_estate_project")
        designer_3d = require_bool(body, "designer_3d")
        if declares_ai(raw) and origin in {"real", "designer"}:
            raise AssetError("ai_metadata_refused")
        talent = str(body.get("talent_release") or "").strip() or None
        params = {
            "photorealistic": origin == "real",
            "has_real_person": has_person,
            "identifiable_real_person": False,
            "real_estate_project": real_estate,
            "designer_3d": designer_3d,
        }
        ext = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4"}[str(info["mime"])]
        ratio = None
        if info["width"] and info["height"]:
            ratio = ratio_label(int(info["width"]), int(info["height"]))
        if str(info["mime"]).startswith("video/") and self._video is not None:
            probed = self._video(raw) or {}
            ratio = probed.get("aspect_ratio")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._item(cur, tenant, client, item_id)
                self._variant(cur, tenant, client, item_id, body.get("variant_id"))
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return self._save_asset(
            tenant, client, item_id, body.get("variant_id"), raw, str(info["mime"]), ratio,
            info.get("width"), info.get("height"), origin, actor, "import", "import@1", None, None, None,
            params, talent, [], detect_c2pa(raw), bool(digital_source_type(raw)), None,
        )

    def crop(self, tenant: str, client: str, asset_id: str, body: Mapping[str, Any], actor: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        source = self._asset_row(tenant, client, asset_id)
        if not str(source["mime"]).startswith("image/"):
            raise AssetError("crop_image_only")
        data = self.store().read(source["storage_ref"])
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                policy = load_content_policy(cur, tenant, client)
        finally:
            conn.close()
        try:
            policy_upscale = float(policy.get("asset_generation.max_upscale") or 1)
        except (TypeError, ValueError):
            policy_upscale = 1.0
        ratio = str(body.get("aspect_ratio") or "")
        jpeg = str(body.get("channel") or "") in {"ig", "instagram"}
        cropped, width, height, label = crop_ratio(
            data, ratio, str(body.get("anchor") or "center"), policy_upscale, jpeg=jpeg,
        )
        origin = source["origin"]
        params_now = source["params"]
        labeled = origin != "real" and self._needs_label(tenant, client, source)
        if labeled:
            label_text = str(policy.get("ai_disclosure.real_estate_ai_label_text") or "ảnh minh họa")
            cropped = stamp_label(cropped, label_text, jpeg=jpeg)
        written = False
        if origin in {"ai_generated", "ai_edited"}:
            cropped, written = write_ai_source(cropped, origin == "ai_edited")
        elif digital_source_type(cropped):
            written = True
        mime = sniff(cropped)
        params = dict(params_now)
        params["c2pa_source_present"] = detect_c2pa(data)
        return self._save_asset(
            tenant, client, source["content_item_id"], source["variant_id"], cropped,
            mime, label, width, height, origin, actor,
            "crop", "crop@1", None, None, None, params, source["talent_release"], [asset_id],
            False, written, asset_id,
        )

    def _needs_label(self, tenant: str, client: str, source: Mapping[str, Any]) -> bool:
        from ptt_meta.content_compliance import illustration_visual, project_context
        origin = str(source.get("origin") or "")
        params = source.get("params") or {}
        if not illustration_visual(origin, params):
            return False
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                housing, project_claim = project_context(
                    cur, tenant, client, source["content_item_id"], source.get("variant_id"),
                )
        finally:
            conn.close()
        return housing or project_claim or bool(params.get("real_estate_project"))

    def set_selected(self, tenant: str, client: str, asset_id: str, selected: bool) -> dict[str, Any]:
        require_asset_generation(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                cur.execute(
                    """
                    UPDATE content_assets SET selected = %s
                    WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid
                    RETURNING id::text
                    """,
                    (selected, tenant, client, asset_id),
                )
                row = cur.fetchone()
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        if row is None:
            raise AssetError("asset_not_found")
        return {"id": asset_id, "selected": selected}

    def review(self, tenant: str, client: str, asset_id: str, body: Mapping[str, Any], actor: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        source = self._asset_row(tenant, client, asset_id)
        if not source.get("content_sha256"):
            raise AssetError("asset_hash_missing")
        flags = {name: require_bool(body, name) for name in CHECKLIST}
        identifiable = flags["identifiable_real_person"]
        passed = all(flags[name] for name in CHECKLIST if name != "identifiable_real_person") and not identifiable
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                cur.execute(
                    """
                    INSERT INTO asset_reviews (
                      tenant_id, client_id, asset_id, content_sha256, reviewed_by,
                      hands_face_ok, text_ok, logo_ok, figures_ok, identifiable_real_person, passed
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (tenant, client, asset_id, source["content_sha256"], actor,
                     flags["hands_face_ok"], flags["text_ok"], flags["logo_ok"], flags["figures_ok"],
                     identifiable, passed),
                )
                if identifiable:
                    cur.execute(
                        """
                        WITH RECURSIVE family AS (
                          SELECT id, source_asset_id FROM content_assets
                           WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid
                          UNION
                          SELECT a.id, a.source_asset_id
                            FROM content_assets a
                            JOIN family f ON a.tenant_id = %s::uuid AND a.client_id = %s::uuid
                             AND (a.id = f.source_asset_id OR a.source_asset_id = f.id)
                        )
                        UPDATE asset_provenance
                           SET params = COALESCE(params, '{}'::jsonb) || '{"identifiable_real_person": true}'::jsonb
                         WHERE tenant_id = %s::uuid AND asset_id IN (SELECT id FROM family)
                        """,
                        (tenant, client, asset_id, tenant, client, tenant),
                    )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"asset_id": asset_id, "passed": passed}

    def list_assets(self, tenant: str, client: str, item_id: str) -> list[dict[str, Any]]:
        require_asset_generation(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._item(cur, tenant, client, item_id)
                cur.execute(
                    """
                    SELECT a.id::text, a.aspect_ratio, a.mime, a.origin, a.selected, a.width, a.height,
                           a.content_sha256, a.variant_id::text, p.adapter, p.model_or_workflow, p.prompt_hash,
                           p.seed, p.talent_release, p.params, p.c2pa_present, p.iptc_written
                    FROM content_assets a
                    LEFT JOIN asset_provenance p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id
                    WHERE a.tenant_id = %s::uuid AND a.client_id = %s::uuid AND a.content_item_id = %s::uuid
                    ORDER BY a.created_at
                    """,
                    (tenant, client, item_id),
                )
                rows = []
                for row in cur.fetchall():
                    params = row[14] or {}
                    if isinstance(params, str):
                        params = json.loads(params)
                    rows.append({
                        "id": row[0], "aspect_ratio": row[1], "mime": row[2], "origin": row[3],
                        "selected": row[4], "width": row[5], "height": row[6], "content_sha256": row[7],
                        "variant_id": row[8],
                        "provenance": {
                            "adapter": row[9], "model_or_workflow": row[10], "prompt_hash": row[11],
                            "seed": row[12], "talent_release": row[13], "params": params,
                            "c2pa_present": row[15], "iptc_written": row[16],
                        },
                    })
                return rows
        finally:
            conn.close()

    def preview(self, tenant: str, client: str, asset_id: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        row = self._asset_row(tenant, client, asset_id)
        data = self.store().read(row["storage_ref"])
        import base64
        return {"id": asset_id, "mime": row["mime"], "file_b64": base64.b64encode(data).decode("ascii")}

    def signed_url(self, tenant: str, client: str, asset_id: str) -> dict[str, Any]:
        require_asset_generation(self._environ)
        row = self._asset_row(tenant, client, asset_id)
        if not row["selected"]:
            raise AssetError("asset_not_selected")
        try:
            signed = sign_asset(tenant, client, asset_id, environ=self._environ)
        except ValueError as exc:
            raise AssetError("asset_signing_key_unset") from exc
        return {"asset_id": asset_id, "exp": signed["exp"], "sig": signed["sig"]}

    def _asset_row(self, tenant: str, client: str, asset_id: str) -> dict[str, Any]:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                cur.execute(
                    """
                    SELECT a.id::text, a.content_item_id::text, a.variant_id::text, a.mime, a.origin, a.storage_ref,
                           a.selected, a.content_sha256, p.params, p.talent_release
                    FROM content_assets a
                    LEFT JOIN asset_provenance p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id
                    WHERE a.tenant_id = %s::uuid AND a.client_id = %s::uuid AND a.id = %s::uuid
                    """,
                    (tenant, client, asset_id),
                )
                row = cur.fetchone()
        finally:
            conn.close()
        if row is None:
            raise AssetError("asset_not_found")
        params = row[8] or {}
        if isinstance(params, str):
            params = json.loads(params)
        return {
            "id": row[0], "content_item_id": row[1], "variant_id": row[2], "mime": row[3], "origin": row[4],
            "storage_ref": row[5], "selected": row[6], "content_sha256": row[7], "params": params,
            "talent_release": row[9],
        }

    def _save_asset(self, tenant: str, client: str, item_id: str, variant_id: Any, data: bytes, mime: str,
                    ratio: str | None, width: Any, height: Any, origin: str, actor: str, adapter: str,
                    model: str, workflow_hash: str | None, prompt_digest: str | None, seed: int | None,
                    params: Mapping[str, Any], talent: str | None, inputs: list[str], c2pa: bool,
                    iptc: bool, source_id: str | None) -> dict[str, Any]:
        ext = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4"}.get(mime, "jpg")
        key = self.store().key_for(tenant, client, ext)
        self.store().write(key, data)
        asset_id = str(uuid.uuid4())
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client)
                self._item(cur, tenant, client, item_id)
                cur.execute(
                    """
                    INSERT INTO content_assets (
                      id, tenant_id, client_id, content_item_id, variant_id, aspect_ratio, mime, bytes,
                      storage_ref, origin, created_by, selected, source_asset_id, width, height, content_sha256
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, false, %s, %s, %s, %s)
                    """,
                    (asset_id, tenant, client, item_id, variant_id, ratio, mime, len(data), key, origin, actor,
                     source_id, width, height, sha256_bytes(data)),
                )
                cur.execute(
                    """
                    INSERT INTO asset_provenance (
                      tenant_id, asset_id, adapter, model_or_workflow, workflow_hash, prompt_hash, seed,
                      params, input_assets, c2pa_present, iptc_written, talent_release
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s, %s, %s)
                    """,
                    (tenant, asset_id, adapter, model, workflow_hash, prompt_digest, seed,
                     json.dumps(dict(params)), json.dumps(inputs), c2pa, iptc, talent),
                )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"id": asset_id, "selected": False, "aspect_ratio": ratio, "mime": mime}
