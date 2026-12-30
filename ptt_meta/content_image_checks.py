"""Content Agent 2B: local image reads, Tesseract OCR and Pillow distortion checks.

No cloud OCR, no URL download, no paid detector. Tenant and client come from the
authenticated database object, never from asset params. OCR text, image bytes and
storage paths are not written to logs.
"""
from __future__ import annotations

import hashlib
import logging
import os
import re
import shutil
import subprocess
import tempfile
import unicodedata
from io import BytesIO
from pathlib import Path
from typing import Any, Callable, Mapping
from urllib.parse import urlparse

from PIL import Image, ImageOps

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.asset_generation.errors import AssetError
from ptt_meta.asset_generation.media import IMAGE_MAX, MAX_PIXELS, sniff
from ptt_meta.asset_generation.store import FilesystemAssetStore
from ptt_meta.content_claim_verifier import (
    _AREA,
    _DATE_ISO,
    _DATE_VN,
    _MONEY,
    _NUMBER,
    _PERCENT,
)

logger = logging.getLogger(__name__)

IMAGE_CHECK_FLAG = "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED"
COMPLIANCE_FLAG = "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"
CLAIM_FLAG = "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED"
RULESET_2B = "content-2b.1"
CHECKER_VERSION = "content-2b.1"
OCR_LANGS = ("vie", "eng")
DEFAULT_TIMEOUT_SEC = 15
DEFAULT_FACT_CONF = 70
DEFAULT_OVERALL_CONF = 60
DEFAULT_TEXT_MAX = 4000
RATIO_TOLERANCE = 0.02
_KEY_PREFIX = re.compile(
    r"^tenant/[0-9a-f-]{36}/client/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|jpeg|png|webp|mp4)$"
)
_FACT_PATTERNS = (_MONEY, _PERCENT, _DATE_ISO, _DATE_VN, _AREA, _NUMBER)


class ImageCheckConfigError(ValueError):
    """Raised when a 2B numeric setting cannot be parsed. Callers fail closed."""


def image_check_real_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return (
        content_flag_enabled(IMAGE_CHECK_FLAG, environ)
        and content_flag_enabled(COMPLIANCE_FLAG, environ)
    )


def claim_verifier_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(CLAIM_FLAG, environ)


def _source(environ: Mapping[str, str] | None) -> Mapping[str, str]:
    return os.environ if environ is None else environ


def _int_setting(environ: Mapping[str, str] | None, name: str, default: int, *, lo: int, hi: int) -> int:
    raw = str(_source(environ).get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ImageCheckConfigError(name) from exc
    if value < lo or value > hi:
        raise ImageCheckConfigError(name)
    return value


def ocr_timeout_sec(environ: Mapping[str, str] | None = None) -> int:
    return _int_setting(environ, "PTT_META_CONTENT_IMAGE_OCR_TIMEOUT_SEC", DEFAULT_TIMEOUT_SEC, lo=1, hi=120)


def ocr_fact_conf(environ: Mapping[str, str] | None = None) -> int:
    return _int_setting(environ, "PTT_META_CONTENT_IMAGE_OCR_MIN_FACT_CONF", DEFAULT_FACT_CONF, lo=0, hi=100)


def ocr_overall_conf(environ: Mapping[str, str] | None = None) -> int:
    return _int_setting(environ, "PTT_META_CONTENT_IMAGE_OCR_MIN_OVERALL_CONF", DEFAULT_OVERALL_CONF, lo=0, hi=100)


def ocr_text_max(environ: Mapping[str, str] | None = None) -> int:
    return _int_setting(environ, "PTT_META_CONTENT_IMAGE_OCR_TEXT_MAX", DEFAULT_TEXT_MAX, lo=1, hi=20000)


def nfc(text: str) -> str:
    return unicodedata.normalize("NFC", text or "")


def active_ruleset(assets: list[Mapping[str, Any]], environ: Mapping[str, str] | None = None) -> str:
    from ptt_meta.content_compliance import RULESET

    if not image_check_real_enabled(environ):
        return RULESET
    for asset in assets:
        mime = str(asset.get("mime") or "")
        if mime.startswith("image/") or mime.startswith("video/"):
            return RULESET_2B
    return RULESET


def _looks_like_url(value: str) -> bool:
    parsed = urlparse(value)
    return bool(parsed.scheme) or value.startswith("//")


class SafeAssetReader:
    """Read one stored image for a known tenant/client. Fail closed."""

    def __init__(self, store: FilesystemAssetStore | None = None, environ: Mapping[str, str] | None = None) -> None:
        self._environ = environ
        self._store = store

    def store(self) -> FilesystemAssetStore:
        if self._store is not None:
            return self._store
        return FilesystemAssetStore(environ=self._environ)

    def read_bytes(self, asset: Mapping[str, Any]) -> bytes:
        tenant = str(asset.get("tenant_id") or "").strip().lower()
        client = str(asset.get("client_id") or "").strip().lower()
        key = str(asset.get("storage_ref") or "").strip()
        digest = str(asset.get("content_sha256") or "").strip().lower()
        if not tenant or not client:
            raise AssetError("asset_scope_missing")
        if not digest:
            raise AssetError("asset_hash_missing")
        if not key or _looks_like_url(key) or key.startswith("/") or ".." in key or "\\" in key:
            raise AssetError("asset_key_invalid")
        prefix = f"tenant/{tenant}/client/{client}/"
        if not key.startswith(prefix) or not _KEY_PREFIX.fullmatch(key):
            raise AssetError("asset_key_invalid")
        store = self.store()
        root = store.root.resolve()
        raw_path = store.root / key
        if raw_path.is_symlink():
            raise AssetError("asset_key_invalid")
        for parent in raw_path.parents:
            if parent == store.root or parent == root:
                break
            if parent.is_symlink():
                raise AssetError("asset_key_invalid")
        path = store.path_for(key)
        expected = (root / "tenant" / tenant / "client" / client).resolve()
        if expected not in path.parents:
            raise AssetError("asset_key_invalid")
        if not path.is_file() or path.is_symlink():
            raise AssetError("asset_file_missing")
        size = path.stat().st_size
        if size > IMAGE_MAX:
            raise AssetError("media_too_large")
        data = path.read_bytes()
        if len(data) > IMAGE_MAX:
            raise AssetError("media_too_large")
        actual = hashlib.sha256(data).hexdigest()
        if actual != digest:
            raise AssetError("asset_hash_mismatch")
        try:
            mime = sniff(data)
        except AssetError:
            raise AssetError("media_magic_invalid")
        stored_mime = str(asset.get("mime") or "").strip().lower()
        if stored_mime in {"image/jpg"}:
            stored_mime = "image/jpeg"
        if mime != stored_mime:
            raise AssetError("media_mime_mismatch")
        return data


def inspect_still(data: bytes) -> dict[str, Any]:
    """Open headers first, then decode. Animated files are unread unless every frame is checked."""
    previous_limit = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    try:
        try:
            with Image.open(BytesIO(data)) as image:
                width, height = image.size
                frames = int(getattr(image, "n_frames", 1) or 1)
                fmt = (image.format or "").upper()
        except Exception as exc:
            raise AssetError("media_unreadable") from exc
        if width <= 0 or height <= 0 or width * height > MAX_PIXELS:
            raise AssetError("media_bomb")
        if frames > 1:
            raise AssetError("media_animated")
        try:
            with Image.open(BytesIO(data)) as image:
                image.load()
                oriented = ImageOps.exif_transpose(image) or image
                if oriented.mode in {"RGBA", "LA"} or (oriented.mode == "P" and "transparency" in oriented.info):
                    rgba = oriented.convert("RGBA")
                    background = Image.new("RGB", rgba.size, (255, 255, 255))
                    background.paste(rgba, mask=rgba.split()[-1])
                    prepared = background
                else:
                    prepared = oriented.convert("RGB")
                prepared.load()
                out_w, out_h = prepared.size
        except AssetError:
            raise
        except Exception as exc:
            raise AssetError("media_unreadable") from exc
        if out_w * out_h > MAX_PIXELS:
            raise AssetError("media_bomb")
        return {"image": prepared, "width": out_w, "height": out_h, "format": fmt, "frames": frames}
    finally:
        Image.MAX_IMAGE_PIXELS = previous_limit


def parse_tsv(payload: str) -> tuple[str, list[dict[str, Any]], float | None]:
    lines = [line for line in (payload or "").splitlines() if line.strip()]
    if not lines:
        raise ValueError("tsv_empty")
    header = lines[0].split("\t")
    needed = {"level", "conf", "text"}
    if not needed.issubset(set(header)):
        raise ValueError("tsv_header")
    index = {name: header.index(name) for name in header}
    words: list[dict[str, Any]] = []
    for line in lines[1:]:
        cols = line.split("\t")
        if len(cols) < len(header):
            raise ValueError("tsv_row")
        try:
            level = int(float(cols[index["level"]]))
            conf = float(cols[index["conf"]])
        except ValueError as exc:
            raise ValueError("tsv_row") from exc
        text = nfc(cols[index["text"]] if index["text"] < len(cols) else "")
        if level != 5 or not text.strip() or conf < 0:
            continue
        words.append({"text": text, "conf": conf})
    joined = nfc(" ".join(word["text"] for word in words)).strip()
    overall = None if not words else sum(word["conf"] for word in words) / len(words)
    return joined, words, overall


def confidence_needs_edit(text: str, words: list[dict[str, Any]], overall: float | None,
                          *, fact_min: int, overall_min: int, labels: tuple[str, ...] = ()) -> bool:
    if text and overall is not None and overall < overall_min:
        return True
    lowered = [(nfc(word["text"]), float(word["conf"])) for word in words]
    haystack = nfc(text)
    for pattern in _FACT_PATTERNS:
        for match in pattern.finditer(haystack):
            token = match.group(0)
            hits = [conf for word, conf in lowered if token in word or word in token]
            if hits and min(hits) < fact_min:
                return True
            if not hits and any(ch.isdigit() for ch in token):
                return True
    for label in labels:
        needle = nfc(label)
        if needle and needle in haystack:
            hits = [conf for word, conf in lowered if word in needle or needle in word]
            if hits and min(hits) < fact_min:
                return True
    return False


class TesseractImageTextReader:
    """Local Tesseract vie+eng. Missing binary or language data fails closed."""

    def __init__(
        self,
        *,
        reader: SafeAssetReader | None = None,
        environ: Mapping[str, str] | None = None,
        runner: Callable[..., Any] | None = None,
        binary: str | None = None,
    ) -> None:
        self._environ = environ
        self._reader = reader or SafeAssetReader(environ=environ)
        self._runner = runner
        self._binary = binary
        self._cache: dict[tuple[str, str, str, str], dict[str, Any] | None] = {}
        self.last_detail: dict[str, Any] | None = None

    def _bin(self) -> str | None:
        if self._binary:
            return self._binary
        configured = str(_source(self._environ).get("PTT_META_CONTENT_TESSERACT_BIN") or "").strip()
        if configured:
            return configured
        return shutil.which("tesseract")

    def available(self) -> bool:
        binary = self._bin()
        if not binary:
            return False
        try:
            listed = self._run([binary, "--list-langs"], timeout=10)
        except Exception:
            return False
        if listed.returncode != 0:
            return False
        langs = {line.strip() for line in (listed.stdout or "").splitlines() if line.strip() and " " not in line.strip()}
        return all(lang in langs for lang in OCR_LANGS)

    def _run(self, args: list[str], timeout: int) -> Any:
        if self._runner is not None:
            return self._runner(args, timeout=timeout)
        proc = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            shell=False,
        )
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            raise
        result = subprocess.CompletedProcess(args, proc.returncode, stdout.decode("utf-8", "replace"),
                                             stderr.decode("utf-8", "replace"))
        return result

    def read_detail(self, asset: Mapping[str, Any]) -> dict[str, Any] | None:
        key = (
            str(asset.get("tenant_id") or ""),
            str(asset.get("client_id") or ""),
            str(asset.get("id") or ""),
            str(asset.get("content_sha256") or ""),
        )
        if key in self._cache:
            self.last_detail = self._cache[key]
            return self.last_detail
        detail = self._read_uncached(asset)
        self._cache[key] = detail
        self.last_detail = detail
        return detail

    def read_text(self, asset: Mapping[str, Any]) -> str | None:
        detail = self.read_detail(asset)
        if detail is None:
            return None
        return str(detail.get("text") or "")

    def _read_uncached(self, asset: Mapping[str, Any]) -> dict[str, Any] | None:
        try:
            timeout = ocr_timeout_sec(self._environ)
            fact_min = ocr_fact_conf(self._environ)
            overall_min = ocr_overall_conf(self._environ)
            text_max = ocr_text_max(self._environ)
        except ImageCheckConfigError:
            logger.info("image ocr config invalid")
            return None
        if not self.available():
            logger.info("image ocr unavailable")
            return None
        try:
            data = self._reader.read_bytes(asset)
            prepared = inspect_still(data)
        except AssetError:
            logger.info("image ocr unread")
            return None
        binary = self._bin()
        if not binary:
            return None
        tmp_name = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as handle:
                tmp_name = handle.name
                prepared["image"].save(handle, format="PNG")
            try:
                ran = self._run([binary, tmp_name, "stdout", "-l", "vie+eng", "--psm", "6", "tsv"], timeout=timeout)
            except subprocess.TimeoutExpired:
                logger.info("image ocr timeout")
                return None
            if ran.returncode != 0:
                logger.info("image ocr exit")
                return None
            try:
                text, words, overall = parse_tsv(ran.stdout or "")
            except ValueError:
                logger.info("image ocr tsv")
                return None
        finally:
            if tmp_name:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
        if len(text) > text_max:
            return {"text": text[:text_max], "words": words, "overall": overall, "over_limit": True,
                    "low_confidence": True, "fact_min": fact_min, "overall_min": overall_min}
        low = confidence_needs_edit(text, words, overall, fact_min=fact_min, overall_min=overall_min,
                                    labels=("ảnh minh họa",))
        return {"text": text, "words": words, "overall": overall, "over_limit": False,
                "low_confidence": low, "fact_min": fact_min, "overall_min": overall_min}


class PillowDistortionDetector:
    """Compare decoded pixel ratio with stored aspect_ratio. Crop is not stretch."""

    def __init__(self, reader: SafeAssetReader | None = None, environ: Mapping[str, str] | None = None) -> None:
        self._reader = reader or SafeAssetReader(environ=environ)
        self.last_reason: str | None = None

    def distorted(self, asset: Mapping[str, Any]) -> bool | None:
        self.last_reason = None
        ratio = str(asset.get("aspect_ratio") or "").strip()
        expected = {"1:1": 1.0, "4:5": 4 / 5, "9:16": 9 / 16}.get(ratio)
        if expected is None:
            self.last_reason = "ratio_metadata"
            return None
        try:
            data = self._reader.read_bytes(asset)
            prepared = inspect_still(data)
        except AssetError as exc:
            self.last_reason = str(exc)
            return None
        width = float(prepared["width"])
        height = float(prepared["height"])
        if height <= 0:
            self.last_reason = "media_unreadable"
            return None
        actual = width / height
        if abs(actual - expected) / expected > RATIO_TOLERANCE:
            self.last_reason = "distorted"
            return True
        self.last_reason = "ok"
        return False


def distortion_detector(environ: Mapping[str, str] | None = None) -> PillowDistortionDetector | None:
    name = str(_source(environ).get("PTT_META_CONTENT_DISTORTION_ADAPTER") or "pillow").strip().lower()
    if name in {"", "pillow"}:
        return PillowDistortionDetector(environ=environ)
    logger.info("image distortion adapter unknown")
    return None


def build_content_compliance(
    connect: Callable[[], Any],
    *,
    ocr: Any = None,
    distortion: Any = None,
    landing: Any = None,
    trusted: Any = None,
    environ: Mapping[str, str] | None = None,
) -> Any:
    from ptt_meta.content_compliance import ContentCompliance

    chosen_ocr = ocr
    chosen_distortion = distortion
    if image_check_real_enabled(environ):
        if chosen_ocr is None:
            chosen_ocr = TesseractImageTextReader(environ=environ)
        if chosen_distortion is None:
            chosen_distortion = distortion_detector(environ)
    return ContentCompliance(
        connect, ocr=chosen_ocr, distortion=chosen_distortion, landing=landing, trusted=trusted,
    )


def file_hash_matches(asset: Mapping[str, Any], environ: Mapping[str, str] | None = None) -> bool:
    try:
        SafeAssetReader(environ=environ).read_bytes(asset)
        return True
    except AssetError:
        return False
