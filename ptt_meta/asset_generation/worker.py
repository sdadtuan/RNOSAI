"""One asset-generation pass. Flag off: exit without claiming a job.

    python -m ptt_meta.asset_generation.worker --once
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable

from ptt_meta.asset_generation.caps import notify_cap_reached, period_bounds, reserve_cost
from ptt_meta.asset_generation.comfy import ComfyAdapter
from ptt_meta.asset_generation.commercial import CommercialAdapter
from ptt_meta.asset_generation.errors import AssetError, BeforeSendError
from ptt_meta.asset_generation.flags import asset_generation_enabled
from ptt_meta.asset_generation.hashing import prompt_hash
from ptt_meta.asset_generation.image_ops import has_c2pa, ratio_label, write_ai_source
from ptt_meta.asset_generation.media import inspect_upload
from ptt_meta.asset_generation.providers import load_profiles
from ptt_meta.asset_generation.routing import choose_profile
from ptt_meta.asset_generation.service import ContentAssets
from ptt_meta.policy_params import load_content_policy
from ptt_meta.workflow_worker import list_active_tenants


def run_once(connect: Callable[[], Any], *, adapters: dict[str, Any] | None = None,
             environ: dict[str, str] | None = None) -> int:
    env = dict(os.environ if environ is None else environ)
    if not asset_generation_enabled(env):
        return 0
    done = 0
    for tenant in list_active_tenants(connect):
        done += _tenant_pass(connect, tenant, adapters or {}, env)
    return done


def _tenant_pass(connect: Callable[[], Any], tenant: str, adapters: dict[str, Any], env: dict[str, str]) -> int:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                SELECT id::text FROM asset_generation_jobs
                WHERE tenant_id = %s::uuid
                  AND (status = 'queued' OR (status IN ('leased', 'submitted') AND lease_until < NOW()))
                ORDER BY created_at
                FOR UPDATE SKIP LOCKED
                LIMIT 1
                """,
                (tenant,),
            )
            row = cur.fetchone()
            if row is None:
                conn.commit()
                return 0
            job_id = row[0]
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = 'leased', lease_until = %s, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                RETURNING client_id::text, content_item_id::text, variant_id::text, job_kind, provider_profile,
                          vendor_job_id, status, created_by
                """,
                (datetime.now(timezone.utc) + timedelta(minutes=5), tenant, job_id),
            )
            job = cur.fetchone()
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    _run_job(connect, tenant, job_id, job, adapters, env)
    return 1


def _run_job(connect: Callable[[], Any], tenant: str, job_id: str, job: tuple[Any, ...],
             adapters: dict[str, Any], env: dict[str, str]) -> None:
    client, item_id, variant_id, kind, profile_id, vendor_id, _status, actor = job
    profile: dict[str, Any] = {}
    prompt = ""
    cost = Decimal("0")
    adapter: Any = None
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            if not asset_generation_enabled(env):
                raise AssetError("asset_generation_disabled")
            cur.execute(
                "SELECT 1 FROM clients WHERE id = %s::uuid AND tenant_id = %s::uuid",
                (client, tenant),
            )
            if cur.fetchone() is None:
                raise AssetError("client_not_found")
            cur.execute(
                "SELECT 1 FROM content_items WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid",
                (tenant, client, item_id),
            )
            if cur.fetchone() is None:
                raise AssetError("item_not_found")
            policy = load_content_policy(cur, tenant, client)
            profiles = load_profiles(env)
            profile = dict(profiles.get(profile_id) or choose_profile(
                policy.get("asset_generation.routing"), tenant, kind, profiles,
            ))
            cur.execute(
                "SELECT prompt FROM asset_prompts WHERE tenant_id = %s::uuid AND job_id = %s::uuid",
                (tenant, job_id),
            )
            prompt_row = cur.fetchone()
            prompt = "" if prompt_row is None else (prompt_row[0] or "")
            adapter = adapters.get(str(profile.get("adapter"))) or _adapter(profile, env)
            cost = Decimal(str(adapter.estimate_cost({})))
            if vendor_id and profile.get("adapter") != "comfyui":
                raise AssetError("failed_unknown")
            if not vendor_id:
                reserve_cost(cur, tenant, client, cost)
                cur.execute(
                    "UPDATE asset_generation_jobs SET reserved_cost = %s WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (cost, tenant, job_id),
                )
        conn.commit()
    except AssetError as exc:
        conn.rollback()
        if exc.code == "asset_cap_reached":
            _day, _month, day, month = period_bounds("Asia/Ho_Chi_Minh")
            notify_cap_reached(connect, tenant, day)
            del month
        status = "blocked" if exc.code.startswith("asset_cap") else ("failed_unknown" if exc.code == "failed_unknown" else "failed")
        _fail(connect, tenant, job_id, exc.code, status)
        return
    finally:
        conn.close()

    seed = secrets.randbelow(2**31 - 1)
    sent = bool(vendor_id)
    try:
        if vendor_id and profile.get("adapter") == "comfyui":
            result = adapter.fetch(vendor_id)
            submitted = {"workflow_hash": None, "model_or_workflow": profile.get("model") or "comfy@1"}
        else:
            try:
                submitted = adapter.submit({"id": job_id, "prompt": prompt, "seed": seed})
            except BeforeSendError:
                policy_routing = None
                conn = connect()
                try:
                    with conn.cursor() as cur:
                        cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                        policy_routing = load_content_policy(cur, tenant, client).get("asset_generation.routing")
                finally:
                    conn.close()
                fallback = choose_profile(policy_routing, tenant, kind, load_profiles(env), failed_before_send=True)
                profile = dict(fallback)
                adapter = adapters.get(str(profile.get("adapter"))) or _adapter(profile, env)
                submitted = adapter.submit({"id": job_id, "prompt": prompt, "seed": seed})
            sent = True
            vendor = submitted.get("vendor_job_id")
            if vendor:
                _mark_submitted(connect, tenant, job_id, vendor)
                result = adapter.fetch(vendor)
            else:
                result = submitted
        data = result["bytes"]
        mime = str(result.get("mime") or "image/png")
        width = height = None
        ratio = None
        iptc = False
        rewritten = False
        if kind != "short_video":
            before = data
            data, iptc = write_ai_source(data, kind == "image_edit")
            rewritten = data != before
            try:
                info = inspect_upload(data)
                mime = str(info["mime"])
                width, height = info.get("width"), info.get("height")
                if width and height:
                    ratio = ratio_label(int(width), int(height))
            except AssetError:
                pass
        c2pa = False if rewritten else has_c2pa(data)
        assets = ContentAssets(connect, environ=env)
        assets._save_asset(
            tenant, client, item_id, variant_id, data, mime, ratio, width, height,
            "ai_edited" if kind == "image_edit" else "ai_generated", actor or "worker",
            str(profile.get("adapter")), submitted.get("model_or_workflow") or str(profile.get("model") or "model@1"),
            submitted.get("workflow_hash"), prompt_hash(prompt), seed,
            {"photorealistic": True, "has_real_person": False, "identifiable_real_person": False,
             "real_estate_project": False, "designer_3d": False, "c2pa_source_present": has_c2pa(data)},
            None, [], c2pa, iptc, None,
        )
        _succeed(connect, tenant, job_id, client, item_id, profile, cost, kind)
    except BeforeSendError as exc:
        _fail(connect, tenant, job_id, "failed_unknown" if sent else exc.code, "failed_unknown" if sent else "failed")
    except AssetError as exc:
        unknown = sent or exc.code in {"vendor_send_unknown", "failed_unknown"}
        _fail(connect, tenant, job_id, "failed_unknown" if unknown else exc.code, "failed_unknown" if unknown else "failed")
    except Exception:
        _fail(connect, tenant, job_id, "failed_unknown" if sent else "worker_failed",
              "failed_unknown" if sent else "failed")


def _adapter(profile: dict[str, Any], env: dict[str, str]) -> Any:
    if profile.get("adapter") == "comfyui":
        return ComfyAdapter(profile)
    if profile.get("adapter") == "commercial":
        return CommercialAdapter(profile, environ=env)
    raise AssetError("provider_kind_unsupported")


def _mark_submitted(connect: Callable[[], Any], tenant: str, job_id: str, vendor: str) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = 'submitted', vendor_job_id = %s, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (vendor, tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()


def _succeed(connect: Callable[[], Any], tenant: str, job_id: str, client: str, item_id: str,
             profile: dict[str, Any], cost: Decimal, kind: str) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                INSERT INTO content_generation_costs (tenant_id, content_item_id, kind, adapter, units, cost_estimate, currency)
                VALUES (%s, %s, %s, %s, 1, %s, 'USD')
                """,
                (tenant, item_id, "video" if kind == "short_video" else "image", profile.get("adapter"), cost),
            )
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = 'succeeded', reserved_cost = 0, error_code = NULL, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()
    del client


def _fail(connect: Callable[[], Any], tenant: str, job_id: str, code: str, status: str) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = %s, error_code = %s, updated_at = NOW(),
                       reserved_cost = CASE WHEN vendor_job_id IS NULL AND %s = 'failed' THEN 0 ELSE reserved_cost END
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (status, code[:80], status, tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.parse_args()
    import psycopg2

    url = (os.environ.get("PTT_META_GD3_API_DATABASE_URL") or os.environ.get("DATABASE_URL") or "").strip()
    if not url:
        raise SystemExit("database url unset")

    def connect() -> Any:
        return psycopg2.connect(url)

    print(json.dumps({"done": run_once(connect)}))


if __name__ == "__main__":
    main()
