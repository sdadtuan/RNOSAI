"""Server-side provider profiles. Tenant policy may only name a profile id."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Mapping

from ptt_meta.asset_generation.errors import AssetError

_SECRET = re.compile(r"^PTT_META_ASSET_[A-Z0-9_]+$")
ADAPTERS = {"comfyui", "commercial", "import"}
KINDS = {"still_image", "image_edit", "short_video", "text_overlay"}


def load_profiles(environ: Mapping[str, str] | None = None) -> dict[str, dict[str, Any]]:
    source = os.environ if environ is None else environ
    path = (source.get("PTT_META_ASSET_PROVIDERS_FILE") or "").strip()
    if not path:
        return {}
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    profiles = {}
    for row in raw.get("profiles") or []:
        pid = str(row.get("id") or "").strip()
        adapter = str(row.get("adapter") or "").strip()
        if not pid or adapter not in ADAPTERS:
            raise AssetError("provider_profile_invalid")
        secret = row.get("secret_env")
        if secret and not _SECRET.fullmatch(str(secret)):
            raise AssetError("provider_secret_name_invalid")
        kinds = row.get("kinds") or []
        if any(kind not in KINDS for kind in kinds):
            raise AssetError("provider_profile_invalid")
        profiles[pid] = dict(row)
    return profiles
