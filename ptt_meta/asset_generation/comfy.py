"""ComfyUI adapter. Pattern follows the CP binder, without importing CP modules."""

from __future__ import annotations

import json
import time
from copy import deepcopy
from pathlib import Path
from typing import Any, Callable, Mapping, Optional
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

from ptt_meta.asset_generation.errors import AssetError, BeforeSendError, PollPending, PollTransient
from ptt_meta.asset_generation.hashing import workflow_hash

Transport = Callable[[str, str, Optional[bytes], float], tuple[int, bytes]]


def _seconds(value: Any, default: float, *, allow_zero: bool = False) -> float:
    if value is None or value == "":
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if number != number or number < 0 or (number == 0 and not allow_zero):
        return default
    return number


def _default_transport(method: str, url: str, body: bytes | None, timeout: float) -> tuple[int, bytes]:
    req = Request(url, data=body, method=method)
    if body is not None:
        req.add_header("content-type", "application/json")
    with urlopen(req, timeout=timeout) as res:  # noqa: S310 - endpoint comes from the server profile
        return res.status, res.read()


class ComfyAdapter:
    adapter = "comfyui"

    def __init__(self, profile: Mapping[str, Any], transport: Transport | None = None,
                 workflow_dir: Path | None = None) -> None:
        self.profile = dict(profile)
        self.transport = transport or _default_transport
        self.workflow_dir = workflow_dir or Path(__file__).resolve().parent / "workflows"
        self.timeout = _seconds(profile.get("timeout_s"), 20.0)
        self.poll_interval = _seconds(profile.get("poll_interval_s"), 1.5, allow_zero=True)
        self.poll_slice = _seconds(profile.get("poll_slice_s"), self.timeout, allow_zero=True)

    def capabilities(self) -> set[str]:
        return set(self.profile.get("kinds") or [])

    def estimate_cost(self, job: Mapping[str, Any]) -> str:
        del job
        cost = self.profile.get("unit_cost_usd")
        if cost is None or str(cost).strip() == "":
            raise BeforeSendError("provider_cost_unset")
        return str(cost)

    def _gateway(self) -> str:
        endpoint = str(self.profile.get("endpoint") or "").strip().rstrip("/")
        if not endpoint:
            raise BeforeSendError("comfy_gateway_unset")
        return endpoint

    def load_workflow(self) -> dict[str, Any]:
        name = str(self.profile.get("workflow") or "sample-still")
        path = self.workflow_dir / f"{name}.json"
        if not path.is_file():
            raise BeforeSendError("workflow_missing")
        return json.loads(path.read_text(encoding="utf-8"))

    def bind(self, template: Mapping[str, Any], values: Mapping[str, Any]) -> dict[str, Any]:
        bindings = template.get("bindings") or {}
        for key in values:
            if key not in bindings:
                raise AssetError("unsafe_binding")
        bound = deepcopy(template["workflow"])
        for key, value in values.items():
            spec = bindings[key]
            node = bound.get(str(spec["node"]))
            if not node:
                raise AssetError("unsafe_binding")
            node["inputs"][str(spec["input"])] = value
        return bound

    def submit(self, job: Mapping[str, Any]) -> dict[str, Any]:
        template = self.load_workflow()
        digest = workflow_hash(template["workflow"])
        values = {"prompt": job.get("prompt") or "", "seed": int(job["seed"])}
        bindings = template.get("bindings") or {}
        negative = job.get("negative_prompt")
        if negative:
            if "negative_prompt" not in bindings:
                raise BeforeSendError("negative_prompt_unsupported")
            values["negative_prompt"] = negative
        if job.get("input_bytes"):
            raise BeforeSendError("image_edit_unsupported")
        extra = set(job.get("bind") or {}) - set(values)
        if extra:
            raise AssetError("unsafe_binding")
        bound = self.bind(template, values)
        payload = json.dumps({"prompt": bound, "client_id": f"e5-{job.get('id')}"}).encode("utf-8")
        gateway = self._gateway()
        try:
            status, raw = self.transport("POST", gateway + "/prompt", payload, self.timeout)
        except (AssetError, BeforeSendError):
            raise
        except Exception as exc:
            raise AssetError("vendor_send_unknown") from exc
        if status >= 400:
            raise AssetError("vendor_failed")
        body = json.loads(raw.decode("utf-8") or "{}")
        prompt_id = str(body.get("prompt_id") or "").strip()
        if not prompt_id:
            raise AssetError("vendor_failed")
        return {"vendor_job_id": prompt_id, "workflow_hash": digest,
                "model_or_workflow": f"{template.get('name')}@{template.get('version')}"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        deadline = time.time() + self.poll_slice
        while True:
            try:
                status, raw = self.transport(
                    "GET", f"{self._gateway()}/history/{quote(vendor_job_id)}", None, self.timeout,
                )
            except (AssetError, BeforeSendError, PollPending, PollTransient):
                raise
            except Exception as exc:
                raise PollTransient() from exc
            if status >= 400:
                raise AssetError("vendor_failed")
            try:
                body = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeError, json.JSONDecodeError) as exc:
                raise PollTransient() from exc
            record = body.get(vendor_job_id) or body
            state = record.get("status") or {}
            if str(state.get("status_str") or "").lower() == "error" or record.get("error"):
                raise AssetError("vendor_failed")
            outputs = record.get("outputs") or {}
            for node in outputs.values():
                videos = node.get("gifs") or node.get("videos") or []
                images = node.get("images") or []
                chosen = (videos or images or [None])[0]
                if chosen:
                    query = urlencode({
                        "filename": chosen.get("filename"),
                        "subfolder": chosen.get("subfolder") or "",
                        "type": chosen.get("type") or "output",
                    })
                    try:
                        view_status, data = self.transport("GET", f"{self._gateway()}/view?{query}", None, self.timeout)
                    except (AssetError, BeforeSendError, PollPending, PollTransient):
                        raise
                    except Exception as exc:
                        raise PollTransient() from exc
                    if view_status >= 400 or not data:
                        raise AssetError("vendor_failed")
                    limit = 25 * 1024 * 1024 if videos else 8 * 1024 * 1024
                    if len(data) > limit:
                        raise AssetError("response_too_large")
                    mime = "video/mp4" if data[4:8] == b"ftyp" else (
                        "image/jpeg" if data.startswith(b"\xff\xd8\xff") else
                        "image/png" if data.startswith(b"\x89PNG") else
                        "image/webp" if data[:4] == b"RIFF" else "application/octet-stream"
                    )
                    return {"bytes": data, "mime": mime}
            if time.time() >= deadline:
                raise PollPending()
            time.sleep(max(0.0, self.poll_interval))
