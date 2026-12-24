"""Crop, label and metadata for still images. Pillow is not trusted to keep metadata by itself."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps

from ptt_meta.asset_generation.errors import AssetError

RATIOS = {"1:1": (1080, 1080), "4:5": (1080, 1350), "9:16": (1080, 1920)}
FONT = Path(__file__).resolve().parents[2] / "assets" / "fonts" / "BeVietnamPro-Regular.ttf"
AI_FULL = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
AI_EDIT = "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia"


def has_c2pa(data: bytes) -> bool:
    lowered = data.lower()
    return b"c2pa" in lowered or b"jumb" in lowered


def _open(data: bytes) -> Image.Image:
    image = Image.open(BytesIO(data))
    image = ImageOps.exif_transpose(image)
    return image


def ratio_label(width: int, height: int) -> str | None:
    for name, (want_w, want_h) in RATIOS.items():
        if width * want_h == height * want_w:
            return name
    return None


def crop_ratio(data: bytes, ratio: str, anchor: str = "center", max_upscale: float = 1.0,
               jpeg: bool = False) -> tuple[bytes, int, int, str]:
    if ratio not in RATIOS:
        raise AssetError("ratio_unknown")
    target_w, target_h = RATIOS[ratio]
    image = _open(data)
    src_w, src_h = image.size
    scale = max(target_w / src_w, target_h / src_h)
    if scale > max_upscale + 1e-9:
        raise AssetError("source_too_small")
    new_w = max(1, int(round(src_w * scale)))
    new_h = max(1, int(round(src_h * scale)))
    image = image.resize((new_w, new_h), Image.Resampling.LANCZOS)
    left = 0 if anchor == "left" else new_w - target_w if anchor == "right" else (new_w - target_w) // 2
    top = 0 if anchor == "top" else new_h - target_h if anchor == "bottom" else (new_h - target_h) // 2
    left = max(0, min(left, new_w - target_w))
    top = max(0, min(top, new_h - target_h))
    cropped = image.crop((left, top, left + target_w, top + target_h))
    return _encode(cropped, data, jpeg), target_w, target_h, ratio


def stamp_label(data: bytes, text: str, jpeg: bool = False) -> bytes:
    if not FONT.is_file():
        raise AssetError("label_font_missing")
    image = _open(data).convert("RGB")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(str(FONT), 36)
    bbox = draw.textbbox((0, 0), text, font=font)
    height = bbox[3] - bbox[1]
    draw.text((24, image.size[1] - height - 28), text, fill=(255, 255, 255), font=font,
              stroke_width=2, stroke_fill=(0, 0, 0))
    return _encode(image, data, jpeg)


def write_ai_source(data: bytes, edited: bool) -> tuple[bytes, bool]:
    marker = AI_EDIT if edited else AI_FULL
    if AI_FULL.encode() in data or AI_EDIT.encode() in data:
        return data, False
    packet = (
        b'<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF '
        b'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        b'<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" '
        b'Iptc4xmpExt:DigitalSourceType="' + marker.encode("ascii") + b'"/></rdf:RDF></x:xmpmeta>'
        b'<?xpacket end="w"?>'
    )
    if data.startswith(b"\xff\xd8\xff"):
        return _jpeg_insert_xmp(data, packet), True
    return data, False


def metadata_snapshot(data: bytes) -> dict[str, bytes | None]:
    image = Image.open(BytesIO(data))
    return {
        "exif": image.info.get("exif"),
        "icc": image.info.get("icc_profile"),
        "xmp": image.info.get("xmp") or _jpeg_app(data, b"http://ns.adobe.com/xap/1.0/\x00"),
        "iptc": _jpeg_app(data, b"Photoshop 3.0"),
    }


def _encode(image: Image.Image, source: bytes, jpeg: bool) -> bytes:
    out = BytesIO()
    snap = metadata_snapshot(source)
    exif = _strip_gps(snap["exif"]) if isinstance(snap["exif"], (bytes, bytearray)) else None
    save_kw: dict[str, object] = {}
    if exif:
        save_kw["exif"] = exif
    if snap["icc"]:
        save_kw["icc_profile"] = snap["icc"]
    if jpeg or image.mode == "RGB":
        image.convert("RGB").save(out, format="JPEG", quality=85, **save_kw)
        encoded = out.getvalue()
        if len(encoded) > 8 * 1024 * 1024:
            out = BytesIO()
            image.convert("RGB").save(out, format="JPEG", quality=70, **save_kw)
            encoded = out.getvalue()
        return _restore_jpeg_apps(encoded, source)
    image.save(out, format="PNG")
    return out.getvalue()


def _strip_gps(exif: bytes) -> bytes:
    try:
        parsed = Image.Exif()
        parsed.load(exif)
        parsed.pop(0x8825, None)
        return parsed.tobytes()
    except Exception:
        return exif


def _jpeg_app(data: bytes, marker: bytes) -> bytes | None:
    if not data.startswith(b"\xff\xd8"):
        return None
    i = 2
    while i + 4 <= len(data) and data[i] == 0xFF:
        kind = data[i + 1]
        if kind in (0xDA, 0xD9):
            break
        size = int.from_bytes(data[i + 2:i + 4], "big")
        payload = data[i + 4:i + 2 + size]
        if marker in payload:
            return payload
        i += 2 + size
    return None


def _jpeg_insert_xmp(data: bytes, packet: bytes) -> bytes:
    header = b"http://ns.adobe.com/xap/1.0/\x00" + packet
    segment = b"\xff\xe1" + (len(header) + 2).to_bytes(2, "big") + header
    return data[:2] + segment + data[2:]


def _restore_jpeg_apps(encoded: bytes, source: bytes) -> bytes:
    if not encoded.startswith(b"\xff\xd8") or not source.startswith(b"\xff\xd8"):
        return encoded
    kept = bytearray(encoded[:2])
    for marker in (b"http://ns.adobe.com/xap/1.0/\x00", b"Photoshop 3.0"):
        payload = _jpeg_app(source, marker)
        if payload and b"GPS" not in payload:
            kept += b"\xff\xe1" if marker.startswith(b"http") else b"\xff\xed"
            kept += (len(payload) + 2).to_bytes(2, "big") + payload
    # Keep the encoded image body after its own APPn segments.
    # Skip only APPn on the re-encoded file. DQT, SOF and DHT must stay.
    i = 2
    while i + 4 <= len(encoded) and encoded[i] == 0xFF and 0xE0 <= encoded[i + 1] <= 0xEF:
        size = int.from_bytes(encoded[i + 2:i + 4], "big")
        i += 2 + size
    kept += encoded[i:]
    return bytes(kept)
