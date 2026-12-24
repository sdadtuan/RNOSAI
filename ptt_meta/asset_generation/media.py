"""Import checks: magic bytes, size, decompression bomb, AI provenance marks."""

from __future__ import annotations

from io import BytesIO

from PIL import Image

from ptt_meta.asset_generation.errors import AssetError

IMAGE_MAX = 15 * 1024 * 1024
VIDEO_MAX = 25 * 1024 * 1024
MAX_PIXELS = 40_000_000
AI_MARKS = (b"trainedAlgorithmicMedia", b"compositeWithTrainedAlgorithmicMedia")


def sniff(data: bytes) -> str:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    raise AssetError("media_magic_invalid")


def declares_ai(data: bytes) -> bool:
    if any(mark in data for mark in AI_MARKS):
        return True
    return b"c2pa" in data.lower() and b"trainedAlgorithmic" in data


def inspect_upload(data: bytes, claimed_mime: str | None = None) -> dict[str, object]:
    del claimed_mime
    mime = sniff(data)
    if mime.startswith("image/"):
        if len(data) > IMAGE_MAX:
            raise AssetError("media_too_large")
        Image.MAX_IMAGE_PIXELS = MAX_PIXELS
        try:
            with Image.open(BytesIO(data)) as image:
                image.load()
                width, height = image.size
        except Exception as exc:
            raise AssetError("media_unreadable") from exc
        if width * height > MAX_PIXELS:
            raise AssetError("media_bomb")
        return {"mime": mime, "width": width, "height": height, "bytes": len(data)}
    if len(data) > VIDEO_MAX:
        raise AssetError("media_too_large")
    return {"mime": mime, "width": None, "height": None, "bytes": len(data)}
