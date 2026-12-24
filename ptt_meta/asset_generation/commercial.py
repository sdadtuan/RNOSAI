"""Configurable commercial HTTP adapter. Tests inject the transport. No vendor compatibility is claimed."""

from __future__ import annotations

import json
import os
from typing import Any, Callable, Mapping, Optional
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from ptt_meta.asset_generation.errors import AssetError, BeforeSendError

Transport = Callable[[str, str, Optional[bytes], dict[str, str], float], tuple[int, bytes, str]]


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        raise AssetError("redirect_blocked")


def _default_transport(method: str, url: str, body: bytes | None, headers: dict[str, str],
                       timeout: float) -> tuple[int, bytes, str]:
    opener = build_opener(_NoRedirect)
    req = Request(url, data=body, method=method)
    for key, value in headers.items():
        req.add_header(key, value)
    with opener.open(req, timeout=timeout) as res:
        return res.status, res.read(), res.geturl()


class CommercialAdapter:
    adapter = "commercial"

    def __init__(self, profile: Mapping[str, Any], transport: Transport | None = None,
                 environ: Mapping[str, str] | None = None) -> None:
        self.profile = dict(profile)
        self.transport = transport or _default_transport
        self.environ = os.environ if environ is None else environ
        self.timeout = float(profile.get("timeout_s") or 20)
        self.max_bytes = int(profile.get("max_response_bytes") or 8 * 1024 * 1024)

    def capabilities(self) -> set[str]:
        return set(self.profile.get("kinds") or [])

    def estimate_cost(self, job: Mapping[str, Any]) -> str:
        del job
        cost = self.profile.get("unit_cost_usd")
        if cost is None or str(cost).strip() == "":
            raise BeforeSendError("provider_cost_unset")
        return str(cost)

    def _ready(self) -> tuple[str, str, str]:
        endpoint = str(self.profile.get("endpoint") or "").strip()
        model = str(self.profile.get("model") or "").strip()
        secret_name = str(self.profile.get("secret_env") or "").strip()
        secret = (self.environ.get(secret_name) or "").strip() if secret_name else ""
        if not endpoint or not model or not secret or self.profile.get("unit_cost_usd") in (None, ""):
            raise BeforeSendError("provider_config_incomplete")
        parsed = urlparse(endpoint)
        if parsed.scheme != "https":
            raise BeforeSendError("provider_https_required")
        return endpoint, model, secret

    def submit(self, job: Mapping[str, Any]) -> dict[str, Any]:
        endpoint, model, secret = self._ready()
        if job.get("negative_prompt") and not self.profile.get("accepts_negative_prompt"):
            raise BeforeSendError("negative_prompt_unsupported")
        if job.get("input_bytes") and "image_edit" not in set(self.profile.get("kinds") or []):
            raise BeforeSendError("image_edit_unsupported")
        body = {"model": model, "prompt": job.get("prompt") or ""}
        if job.get("negative_prompt"):
            body["negative_prompt"] = job.get("negative_prompt")
        if job.get("input_b64"):
            body["input_b64"] = job.get("input_b64")
        payload = json.dumps(body).encode("utf-8")
        headers = {"content-type": "application/json", "authorization": f"Bearer {secret}"}
        try:
            status, raw, final = self.transport("POST", endpoint, payload, headers, self.timeout)
        except AssetError:
            raise
        except Exception as exc:
            raise AssetError("vendor_send_unknown") from exc
        if final.rstrip("/") != endpoint.rstrip("/"):
            raise AssetError("redirect_blocked")
        if len(raw) > self.max_bytes:
            raise AssetError("response_too_large")
        if status >= 400:
            raise AssetError("vendor_failed")
        body = json.loads(raw.decode("utf-8") or "{}")
        if body.get("b64"):
            import base64
            data = base64.b64decode(body["b64"])
            return {"bytes": data, "mime": _mime(data), "model_or_workflow": model}
        url = str(body.get("url") or "")
        if not url:
            raise AssetError("vendor_failed")
        host = urlparse(url).hostname or ""
        allowed = {str(item).lower() for item in (self.profile.get("allow_hosts") or [])}
        if urlparse(url).scheme != "https" or host.lower() not in allowed:
            raise AssetError("download_host_blocked")
        status, data, final = self.transport("GET", url, None, {}, self.timeout)
        if urlparse(final).hostname != host:
            raise AssetError("redirect_blocked")
        if len(data) > self.max_bytes:
            raise AssetError("response_too_large")
        if status >= 400 or not data:
            raise AssetError("vendor_failed")
        return {"bytes": data, "mime": _mime(data), "model_or_workflow": model}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        del vendor_job_id
        raise AssetError("vendor_result_unknown")


def _mime(data: bytes) -> str:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    raise AssetError("media_magic_invalid")
