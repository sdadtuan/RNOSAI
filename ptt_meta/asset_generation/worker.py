"""One asset-generation pass. Flag off: exit without claiming a job.

    python -m ptt_meta.asset_generation.worker --once
"""

from __future__ import annotations

import argparse
import base64
import json
import logging
import os
import secrets
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable

from ptt_meta.asset_generation.caps import cap_timezone, notify_cap_reached, period_bounds, reserve_cost
from ptt_meta.asset_generation.comfy import ComfyAdapter
from ptt_meta.asset_generation.commercial import CommercialAdapter
from ptt_meta.asset_generation.errors import AssetError, BeforeSendError, PollPending, PollTransient
from ptt_meta.asset_generation.flags import asset_generation_enabled
from ptt_meta.asset_generation.hashing import prompt_hash
from ptt_meta.asset_generation.image_ops import detect_c2pa, digital_source_type, ratio_label, write_ai_source
from ptt_meta.asset_generation.media import inspect_upload
from ptt_meta.asset_generation.providers import load_profiles
from ptt_meta.asset_generation.routing import choose_profile
from ptt_meta.asset_generation.service import ContentAssets
from ptt_meta.policy_params import load_content_policy
from ptt_meta.workflow_worker import list_active_tenants

log = logging.getLogger("ptt_meta.asset_generation")
LEASE = timedelta(minutes=5)


def run_once(connect: Callable[[], Any], *, adapters: dict[str, Any] | None = None,
             environ: dict[str, str] | None = None) -> int:
    env = dict(os.environ if environ is None else environ)
    from ptt_meta.feature_flag_runtime import env_decision, install_flag_reader, pg_flag_reader, set_runtime_tenant

    decision = env_decision(env.get("PTT_META_AGENT_ASSET_GENERATION_ENABLED"))
    if decision == "locked_off" or (environ is not None and decision != "on"):
        return 0
    done = 0
    reader_conn = None
    tenants = []
    try:
        try:
            reader_conn = connect()
            install_flag_reader(pg_flag_reader(reader_conn))
            tenants = list_active_tenants(connect)
        except Exception:
            log.exception("asset worker could not list tenants")
            return 0
        for tenant in tenants:
            try:
                set_runtime_tenant(tenant)
                if not asset_generation_enabled(env):
                    continue
                _purge_tenant(connect, tenant)
                done += _tenant_pass(connect, tenant, adapters or {}, env)
            except Exception:
                log.exception("asset worker tenant pass failed")
    finally:
        set_runtime_tenant(None)
        install_flag_reader(None)
        if reader_conn is not None:
            try:
                reader_conn.close()
            except Exception:
                pass
    return done


def _purge_tenant(connect: Callable[[], Any], tenant: str) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute("SELECT ptt_content_purge_expired_prompts()")
        conn.commit()
    except Exception:
        conn.rollback()
        log.exception("asset prompt purge failed")
    finally:
        conn.close()


def _tenant_pass(connect: Callable[[], Any], tenant: str, adapters: dict[str, Any], env: dict[str, str]) -> int:
    conn = connect()
    job_id = ""
    job: tuple[Any, ...] | None = None
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                SELECT id::text, status, vendor_job_id, submitted_at
                FROM asset_generation_jobs
                WHERE tenant_id = %s::uuid
                  AND (
                    status = 'queued'
                    OR (status IN ('leased', 'submitted') AND (lease_until IS NULL OR lease_until < NOW()))
                  )
                ORDER BY COALESCE(updated_at, created_at), created_at
                FOR UPDATE SKIP LOCKED
                LIMIT 1
                """,
                (tenant,),
            )
            row = cur.fetchone()
            if row is None:
                conn.commit()
                return 0
            job_id, previous, vendor_id, submitted_at = row
            if submitted_at is not None and not vendor_id and previous != "queued":
                cur.execute(
                    """
                    UPDATE asset_generation_jobs
                       SET status = 'failed_unknown', error_code = 'failed_unknown', updated_at = NOW()
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                       AND status IN ('leased', 'submitted')
                    """,
                    (tenant, job_id),
                )
                conn.commit()
                return 1
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = 'leased', lease_until = %s, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                RETURNING client_id::text, content_item_id::text, variant_id::text, job_kind, provider_profile,
                          vendor_job_id, status, created_by, seed, workflow_hash, model_or_workflow, submitted_at
                """,
                (datetime.now(timezone.utc) + LEASE, tenant, job_id),
            )
            job = cur.fetchone()
        conn.commit()
    except Exception:
        conn.rollback()
        log.exception("asset worker could not claim a job")
        return 0
    finally:
        conn.close()
    if job is None:
        return 0
    try:
        _run_job(connect, tenant, job_id, job, adapters, env)
    except Exception:
        log.exception("asset job failed")
        if _already_sent(connect, tenant, job_id):
            _release_poll(connect, tenant, job_id)
        else:
            _fail(connect, tenant, job_id, "worker_failed", "failed", refund=True)
    return 1


def _run_job(connect: Callable[[], Any], tenant: str, job_id: str, job: tuple[Any, ...],
             adapters: dict[str, Any], env: dict[str, str]) -> None:
    client, item_id, variant_id, kind, profile_id, vendor_id, _status, actor, seed, workflow_digest, model_name, submitted_at = job
    profile: dict[str, Any] = {}
    prompt = ""
    negative = ""
    cost = Decimal("0")
    adapter: Any = None
    inputs: list[str] = []
    zone = "Asia/Ho_Chi_Minh"
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            if not asset_generation_enabled(env):
                raise AssetError("asset_generation_disabled")
            cur.execute("SELECT 1 FROM clients WHERE id = %s::uuid AND tenant_id = %s::uuid", (client, tenant))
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
            if kind not in set(profile.get("kinds") or []) and not vendor_id:
                raise BeforeSendError("provider_kind_unsupported")
            cur.execute(
                "SELECT prompt, negative_prompt FROM asset_prompts WHERE tenant_id = %s::uuid AND job_id = %s::uuid",
                (tenant, job_id),
            )
            prompt_row = cur.fetchone()
            prompt = "" if prompt_row is None else (prompt_row[0] or "")
            negative = "" if prompt_row is None else (prompt_row[1] or "")
            adapter = adapters.get(str(profile.get("adapter"))) or _adapter(profile, env)
            if not vendor_id:
                _assert_supported(adapter, profile, kind, negative)
                cost = Decimal(str(adapter.estimate_cost({})))
                zone = reserve_cost(cur, tenant, client, cost)
                cur.execute(
                    """
                    UPDATE asset_generation_jobs
                       SET reserved_cost = %s, reserved_at = COALESCE(reserved_at, NOW())
                     WHERE tenant_id = %s::uuid AND id = %s::uuid AND status = 'leased'
                    """,
                    (cost, tenant, job_id),
                )
            else:
                cost = Decimal(str(adapter.estimate_cost({})))
        conn.commit()
    except AssetError as exc:
        conn.rollback()
        if vendor_id or submitted_at is not None:
            _poll_setup_failed(connect, tenant, job_id, submitted_at, profile, env)
            return
        if exc.code == "asset_cap_reached":
            _notify(connect, tenant, exc.detail or "daily")
        status = "blocked" if exc.code.startswith("asset_cap") else "failed"
        _fail(connect, tenant, job_id, exc.code, status, refund=True)
        return
    except Exception:
        conn.rollback()
        log.exception("asset job setup failed")
        if vendor_id or submitted_at is not None:
            _poll_setup_failed(connect, tenant, job_id, submitted_at, profile, env)
            return
        _fail(connect, tenant, job_id, "worker_failed", "failed", refund=True)
        return
    finally:
        conn.close()

    if vendor_id:
        _poll_existing(connect, tenant, job_id, job, adapter, profile, prompt, cost, kind, env)
        return

    seed = int(seed) if seed is not None else secrets.randbelow(2**31 - 1)
    inputs = _job_inputs(connect, tenant, job_id)
    sent = False
    try:
        submitted = _submit(connect, tenant, job_id, adapter, profile, prompt, negative, seed, inputs, kind, client)
        sent = True
        vendor = submitted.get("vendor_job_id")
        if vendor:
            _persist_vendor(connect, tenant, job_id, str(vendor), seed, submitted)
            _finish_fetch(connect, tenant, job_id, client, item_id, variant_id, kind, actor, adapter, profile,
                          prompt, negative, seed, submitted, cost, env)
            return
        _store_result(connect, tenant, job_id, client, item_id, variant_id, kind, actor, profile, submitted,
                      prompt, seed, cost, env, inputs)
    except (PollPending, PollTransient):
        _release_poll(connect, tenant, job_id)
    except BeforeSendError as exc:
        if sent:
            _fail(connect, tenant, job_id, "failed_unknown", "failed_unknown", refund=False)
            return
        _fallback_or_fail(connect, tenant, job_id, client, item_id, variant_id, kind, actor, prompt, negative,
                          seed, adapters, env, exc)
    except AssetError as exc:
        attempted = sent or _intent_marked(connect, tenant, job_id)
        _fail(connect, tenant, job_id, exc.code if attempted and exc.code == "vendor_failed" else (
            "failed_unknown" if attempted else exc.code
        ), "failed_unknown" if attempted and exc.code != "vendor_failed" else ("failed" if not attempted or exc.code == "vendor_failed" else "failed_unknown"),
              refund=not attempted)
    except Exception:
        attempted = sent or _intent_marked(connect, tenant, job_id)
        _fail(connect, tenant, job_id, "failed_unknown" if attempted else "worker_failed",
              "failed_unknown" if attempted else "failed", refund=not attempted)


def _assert_supported(adapter: Any, profile: dict[str, Any], kind: str, negative: str) -> None:
    kinds = set(profile.get("kinds") or [])
    if kind not in kinds:
        raise BeforeSendError("provider_kind_unsupported")
    supported = getattr(adapter, "supports_" + kind, None)
    if kind != "still_image" and supported is not True:
        if profile.get("adapter") in {"comfyui", "commercial"} or supported is False:
            raise BeforeSendError("provider_kind_unsupported")
    if negative and profile.get("adapter") == "commercial" and not profile.get("accepts_negative_prompt") and not getattr(
        adapter, "accepts_negative_prompt", False
    ):
        raise BeforeSendError("negative_prompt_unsupported")


def _submit(connect: Callable[[], Any], tenant: str, job_id: str, adapter: Any, profile: dict[str, Any],
            prompt: str, negative: str, seed: int, inputs: list[str], kind: str, client: str) -> dict[str, Any]:
    del kind, profile
    payload: dict[str, Any] = {"id": job_id, "prompt": prompt, "seed": seed}
    if negative:
        payload["negative_prompt"] = negative
    if inputs:
        payload["input_assets"] = inputs
        payload["input_b64"] = _input_b64(connect, tenant, client, inputs[0])
        payload["input_bytes"] = base64.b64decode(payload["input_b64"])
    _mark_intent(connect, tenant, job_id, seed)
    try:
        return adapter.submit(payload)
    except BeforeSendError:
        _clear_intent(connect, tenant, job_id)
        raise


def _mark_intent(connect: Callable[[], Any], tenant: str, job_id: str, seed: int) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET submitted_at = NOW(), seed = %s, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND status = 'leased'
                """,
                (seed, tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()


def _clear_intent(connect: Callable[[], Any], tenant: str, job_id: str) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET submitted_at = NULL, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND vendor_job_id IS NULL AND status = 'leased'
                """,
                (tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()


def _fallback_or_fail(connect: Callable[[], Any], tenant: str, job_id: str, client: str, item_id: str,
                      variant_id: Any, kind: str, actor: str, prompt: str, negative: str, seed: int,
                      adapters: dict[str, Any], env: dict[str, str], primary: BeforeSendError) -> None:
    _clear_intent(connect, tenant, job_id)
    try:
        conn = connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                routing = load_content_policy(cur, tenant, client).get("asset_generation.routing")
                fallback = dict(choose_profile(routing, tenant, kind, load_profiles(env), failed_before_send=True))
                adapter = adapters.get(str(fallback.get("adapter"))) or _adapter(fallback, env)
                _assert_supported(adapter, fallback, kind, negative)
                cost = Decimal(str(adapter.estimate_cost({})))
                reserve_cost(cur, tenant, client, cost, ignore_job=job_id)
                cur.execute(
                    """
                    UPDATE asset_generation_jobs
                       SET reserved_cost = %s, reserved_at = NOW(), provider_profile = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid AND status = 'leased'
                    """,
                    (cost, fallback.get("id"), tenant, job_id),
                )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        inputs = _job_inputs(connect, tenant, job_id)
        submitted = _submit(connect, tenant, job_id, adapter, fallback, prompt, negative, seed, inputs, kind, client)
        vendor = submitted.get("vendor_job_id")
        if vendor:
            _persist_vendor(connect, tenant, job_id, str(vendor), seed, submitted)
            _finish_fetch(connect, tenant, job_id, client, item_id, variant_id, kind, actor, adapter, fallback,
                          prompt, negative, seed, submitted, cost, env, inputs)
            return
        _store_result(connect, tenant, job_id, client, item_id, variant_id, kind, actor, fallback, submitted,
                      prompt, seed, cost, env, inputs)
    except (PollPending, PollTransient):
        _release_poll(connect, tenant, job_id)
    except AssetError as exc:
        sent = _intent_marked(connect, tenant, job_id)
        if not sent:
            if exc.code == "asset_cap_reached":
                _notify(connect, tenant, exc.detail or "daily")
                _fail(connect, tenant, job_id, exc.code, "blocked", refund=True)
                return
            code = primary.code if exc.code == "provider_route_missing" else exc.code
            status = "blocked" if code.startswith("asset_cap") else "failed"
            _fail(connect, tenant, job_id, code, status, refund=True)
            return
        _fail(connect, tenant, job_id, exc.code if exc.code == "vendor_failed" else "failed_unknown",
              "failed" if exc.code == "vendor_failed" else "failed_unknown", refund=False)
    except Exception:
        if _intent_marked(connect, tenant, job_id):
            _fail(connect, tenant, job_id, "failed_unknown", "failed_unknown", refund=False)
        else:
            _fail(connect, tenant, job_id, "worker_failed", "failed", refund=True)


def _poll_existing(connect: Callable[[], Any], tenant: str, job_id: str, job: tuple[Any, ...], adapter: Any,
                   profile: dict[str, Any], prompt: str, cost: Decimal, kind: str, env: dict[str, str]) -> None:
    client, item_id, variant_id, _kind, _profile, vendor_id, _status, actor, seed, workflow_digest, model_name, submitted_at = job
    submitted = {
        "vendor_job_id": vendor_id,
        "workflow_hash": workflow_digest,
        "model_or_workflow": model_name or profile.get("model") or "comfy@1",
    }
    expired = _poll_expired(submitted_at, profile, env)
    try:
        _finish_fetch(connect, tenant, job_id, client, item_id, variant_id, kind, actor, adapter, profile,
                      prompt, "", int(seed or 0), submitted, cost, env)
    except (PollPending, PollTransient):
        if expired:
            _fail(connect, tenant, job_id, "failed_unknown", "failed_unknown", refund=False)
        else:
            _release_poll(connect, tenant, job_id)
    except AssetError as exc:
        _fail(connect, tenant, job_id, exc.code if exc.code == "vendor_failed" else "failed_unknown",
              "failed" if exc.code == "vendor_failed" else "failed_unknown", refund=False)
    except Exception:
        _fail(connect, tenant, job_id, "failed_unknown", "failed_unknown", refund=False)


def _finish_fetch(connect: Callable[[], Any], tenant: str, job_id: str, client: str, item_id: str, variant_id: Any,
                  kind: str, actor: str, adapter: Any, profile: dict[str, Any], prompt: str, negative: str,
                  seed: int, submitted: dict[str, Any], cost: Decimal, env: dict[str, str],
                  inputs: list[str] | None = None) -> None:
    del negative
    result = adapter.fetch(str(submitted.get("vendor_job_id")))
    result = dict(result)
    result.setdefault("workflow_hash", submitted.get("workflow_hash"))
    result.setdefault("model_or_workflow", submitted.get("model_or_workflow"))
    _store_result(connect, tenant, job_id, client, item_id, variant_id, kind, actor, profile, result,
                  prompt, seed, cost, env, inputs or [])


def _store_result(connect: Callable[[], Any], tenant: str, job_id: str, client: str, item_id: str, variant_id: Any,
                  kind: str, actor: str, profile: dict[str, Any], result: dict[str, Any], prompt: str, seed: int,
                  cost: Decimal, env: dict[str, str], inputs: list[str]) -> None:
    if not _still_open(connect, tenant, job_id):
        return
    data = result["bytes"]
    info = inspect_upload(data)
    mime = str(info["mime"])
    if kind == "short_video" and not mime.startswith("video/"):
        raise AssetError("media_kind_mismatch")
    if kind != "short_video" and not mime.startswith("image/"):
        raise AssetError("media_kind_mismatch")
    width, height = info.get("width"), info.get("height")
    ratio = ratio_label(int(width), int(height)) if width and height else None
    iptc = False
    rewritten = False
    if kind != "short_video":
        before = data
        data, iptc = write_ai_source(data, kind == "image_edit")
        rewritten = data != before
        iptc = bool(digital_source_type(data))
        info = inspect_upload(data)
        mime = str(info["mime"])
    c2pa = False if rewritten else detect_c2pa(data)
    assets = ContentAssets(connect, environ=env)
    assets._save_asset(
        tenant, client, item_id, variant_id, data, mime, ratio, width, height,
        "ai_edited" if kind == "image_edit" else "ai_generated", actor or "worker",
        str(profile.get("adapter")), result.get("model_or_workflow") or str(profile.get("model") or "model@1"),
        result.get("workflow_hash"), prompt_hash(prompt), seed,
        {"photorealistic": True, "has_real_person": False, "identifiable_real_person": False,
         "real_estate_project": False, "designer_3d": False, "c2pa_source_present": detect_c2pa(data)},
        None, inputs, c2pa, iptc, None,
    )
    _succeed(connect, tenant, job_id, client, item_id, profile, cost, kind)


def _intent_marked(connect: Callable[[], Any], tenant: str, job_id: str) -> bool:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                "SELECT submitted_at IS NOT NULL FROM asset_generation_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (tenant, job_id),
            )
            row = cur.fetchone()
            return bool(row and row[0])
    finally:
        conn.close()


def _job_inputs(connect: Callable[[], Any], tenant: str, job_id: str) -> list[str]:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                "SELECT input_assets FROM asset_generation_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (tenant, job_id),
            )
            row = cur.fetchone()
    finally:
        conn.close()
    raw = row[0] if row else []
    if isinstance(raw, str):
        raw = json.loads(raw or "[]")
    return [str(item) for item in (raw or [])]


def _input_b64(connect: Callable[[], Any], tenant: str, client: str, asset_id: str) -> str:
    assets = ContentAssets(connect)
    row = assets._asset_row(tenant, client, asset_id)
    return base64.b64encode(assets.store().read(row["storage_ref"])).decode("ascii")


def _still_open(connect: Callable[[], Any], tenant: str, job_id: str) -> bool:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                "SELECT status FROM asset_generation_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (tenant, job_id),
            )
            row = cur.fetchone()
            return bool(row and row[0] in {"leased", "submitted"})
    finally:
        conn.close()


def _adapter(profile: dict[str, Any], env: dict[str, str]) -> Any:
    if profile.get("adapter") == "comfyui":
        return ComfyAdapter(profile)
    if profile.get("adapter") == "commercial":
        return CommercialAdapter(profile, environ=env)
    raise AssetError("provider_kind_unsupported")


def _persist_vendor(connect: Callable[[], Any], tenant: str, job_id: str, vendor: str, seed: int,
                    submitted: dict[str, Any]) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = 'submitted', vendor_job_id = %s, seed = %s, workflow_hash = %s,
                       model_or_workflow = %s, lease_until = %s, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND status IN ('leased', 'submitted')
                """,
                (vendor, seed, submitted.get("workflow_hash"), submitted.get("model_or_workflow"),
                 datetime.now(timezone.utc) + LEASE, tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()


def _release_poll(connect: Callable[[], Any], tenant: str, job_id: str) -> None:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = 'submitted', lease_until = NOW(), updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND status IN ('leased', 'submitted')
                """,
                (tenant, job_id),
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
                UPDATE asset_generation_jobs
                   SET status = 'succeeded', reserved_cost = 0, error_code = NULL, updated_at = NOW()
                 WHERE tenant_id = %s::uuid AND id = %s::uuid AND status IN ('leased', 'submitted')
                RETURNING id
                """,
                (tenant, job_id),
            )
            if cur.fetchone() is None:
                conn.rollback()
                return
            cur.execute(
                "SELECT reserved_at FROM asset_generation_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid",
                (tenant, job_id),
            )
            reserved = cur.fetchone()
            cur.execute(
                """
                INSERT INTO content_generation_costs (
                  tenant_id, content_item_id, kind, adapter, units, cost_estimate, currency, created_at
                ) VALUES (%s, %s, %s, %s, 1, %s, 'USD', COALESCE(%s, NOW()))
                """,
                (tenant, item_id, "video" if kind == "short_video" else "image", profile.get("adapter"), cost,
                 reserved[0] if reserved else None),
            )
        conn.commit()
    finally:
        conn.close()
    del client


def _already_sent(connect: Callable[[], Any], tenant: str, job_id: str) -> bool:
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                SELECT submitted_at IS NOT NULL OR vendor_job_id IS NOT NULL
                FROM asset_generation_jobs WHERE tenant_id = %s::uuid AND id = %s::uuid
                """,
                (tenant, job_id),
            )
            row = cur.fetchone()
            return bool(row and row[0])
    finally:
        conn.close()


def _positive_seconds(value: Any, default: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if number <= 0 or number != number:
        return default
    return number


def _poll_expired(submitted_at: Any, profile: dict[str, Any], env: dict[str, str]) -> bool:
    if submitted_at is None:
        return False
    raw = profile.get("poll_timeout_s")
    if raw in (None, ""):
        raw = env.get("PTT_META_ASSET_POLL_TIMEOUT_S")
    timeout_s = _positive_seconds(raw, 600.0)
    started = submitted_at if getattr(submitted_at, "tzinfo", None) else submitted_at.replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc) - started > timedelta(seconds=timeout_s)


def _poll_setup_failed(connect: Callable[[], Any], tenant: str, job_id: str, submitted_at: Any,
                       profile: dict[str, Any], env: dict[str, str]) -> None:
    if _poll_expired(submitted_at, profile, env):
        _fail(connect, tenant, job_id, "failed_unknown", "failed_unknown", refund=False)
        return
    _release_poll(connect, tenant, job_id)


def _fail(connect: Callable[[], Any], tenant: str, job_id: str, code: str, status: str, *, refund: bool) -> None:
    if refund and _already_sent(connect, tenant, job_id):
        refund = False
    conn = connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
            cur.execute(
                """
                UPDATE asset_generation_jobs
                   SET status = %s, error_code = %s, updated_at = NOW(),
                       reserved_cost = CASE WHEN %s THEN 0 ELSE reserved_cost END
                 WHERE tenant_id = %s::uuid AND id = %s::uuid
                   AND status IN ('queued', 'leased', 'submitted')
                """,
                (status, code[:80], refund, tenant, job_id),
            )
        conn.commit()
    finally:
        conn.close()


def _notify(connect: Callable[[], Any], tenant: str, detail: str) -> None:
    try:
        conn = connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                zone = cap_timezone(cur, tenant)
        finally:
            conn.close()
        _day_start, _month_start, day, month = period_bounds(zone)
        period = month if detail == "monthly" else day
        notify_cap_reached(connect, tenant, period, "monthly" if detail == "monthly" else "daily")
    except Exception:
        log.exception("asset cap notice failed")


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
