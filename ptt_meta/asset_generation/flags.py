from __future__ import annotations

from typing import Mapping

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.asset_generation import FLAG
from ptt_meta.asset_generation.errors import AssetDisabled


def asset_generation_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(FLAG, environ)


def require_asset_generation(environ: Mapping[str, str] | None = None) -> None:
    if not asset_generation_enabled(environ):
        raise AssetDisabled()
