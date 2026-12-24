"""Filesystem asset store. Missing PTT_META_ASSET_STORAGE_DIR is a hard failure. No default path."""

from __future__ import annotations

import os
import re
import uuid
from pathlib import Path
from typing import Mapping

from ptt_meta.asset_generation.errors import AssetError

_KEY = re.compile(
    r"^tenant/[0-9a-f-]{36}/client/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|jpeg|png|webp|mp4)$"
)


class FilesystemAssetStore:
    def __init__(self, root: str | None = None, environ: Mapping[str, str] | None = None) -> None:
        source = os.environ if environ is None else environ
        chosen = root if root is not None else (source.get("PTT_META_ASSET_STORAGE_DIR") or "").strip()
        if not chosen:
            raise AssetError("asset_storage_unset")
        self.root = Path(chosen)

    def key_for(self, tenant_id: str, client_id: str, ext: str) -> str:
        safe = ext.lower().lstrip(".")
        if safe == "jpeg":
            safe = "jpg"
        return f"tenant/{tenant_id.lower()}/client/{client_id.lower()}/{uuid.uuid4()}.{safe}"

    def path_for(self, key: str) -> Path:
        if not _KEY.fullmatch(key) or ".." in key:
            raise AssetError("asset_key_invalid")
        path = (self.root / key).resolve()
        root = self.root.resolve()
        if root not in path.parents and path != root:
            raise AssetError("asset_key_invalid")
        return path

    def write(self, key: str, data: bytes) -> None:
        path = self.path_for(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(path)

    def read(self, key: str) -> bytes:
        path = self.path_for(key)
        if not path.is_file():
            raise AssetError("asset_file_missing")
        return path.read_bytes()
