"""ComfyUI adapter. Pattern follows the CP binder, without importing CP modules."""

from __future__ import annotations

import json
import time
from copy import deepcopy
from pathlib import Path
from typing import Any, Callable, Mapping, Optional
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

from ptt_meta.asset_generation.errors import AssetError, BeforeSendError
from ptt_meta.asset_generation.hashing import workflow_hash

Transport = Callable[[str, str, Optional[bytes], float], tuple[int, bytes]]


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
        self.timeout = float(profile.get("timeout_s") or 20)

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
        deadline = time.time() + self.timeout
        while time.time() < deadline:
            status, raw = self.transport(
                "GET", f"{self._gateway()}/history/{quote(vendor_job_id)}", None, self.timeout,
            )
            if status >= 400:
                raise AssetError("vendor_failed")
            body = json.loads(raw.decode("utf-8") or "{}")
            record = body.get(vendor_job_id) or body
            outputs = record.get("outputs") or {}
            for node in outputs.values():
                images = node.get("images") or []
                if images:
                    image = images[0]
                    query = urlencode({
                        "filename": image.get("filename"),
                        "subfolder": image.get("subfolder") or "",
                        "type": image.get("type") or "output",
                    })
                    view_status, data = self.transport("GET", f"{self._gateway()}/view?{query}", None, self.timeout)
                    if view_status >= 400 or not data:
                        raise AssetError("vendor_failed")
                    return {"bytes": data, "mime": "image/png"}
            time.sleep(0.01)
        raise AssetError("vendor_timeout")
