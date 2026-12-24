"""Crop, label and metadata for still images. Pillow is not trusted to keep metadata by itself."""

from __future__ import annotations

import re
import struct
import zlib
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageCms, ImageDraw, ImageFont, ImageOps

from ptt_meta.asset_generation.errors import AssetError

RATIOS = {"1:1": (1080, 1080), "4:5": (1080, 1350), "9:16": (1080, 1920)}
FONT = Path(__file__).resolve().parents[2] / "assets" / "fonts" / "BeVietnamPro-Regular.ttf"
AI_FULL = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
AI_EDIT = "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia"
_XMP_GPS = re.compile(
    rb"(?:\s+[A-Za-z0-9]+:GPS[A-Za-z0-9]*=(?:\"[^\"]*\"|'[^']*'))"
    rb"|(?:<[A-Za-z0-9]+:GPS[A-Za-z0-9]*\b[^>]*>.*?</[A-Za-z0-9]+:GPS[A-Za-z0-9]*>)"
    rb"|(?:<[A-Za-z0-9]+:GPS[A-Za-z0-9]*\b[^>]*/>)",
    re.DOTALL,
)


def has_c2pa(data: bytes) -> bool:
    return detect_c2pa(data)


def detect_c2pa(data: bytes) -> bool:
    if data.startswith(b"\xff\xd8"):
        for kind, payload in _jpeg_segments(data):
            if kind == 0xEB and (b"jumb" in payload or b"c2pa" in payload.lower() or b"jumd" in payload):
                return True
        xmp = _jpeg_app(data, b"http://ns.adobe.com/xap/1.0/\x00")
        return bool(xmp and (b"c2pa" in xmp.lower() or b"contentcredentials" in xmp.lower()))
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        for kind, payload in _png_chunks(data):
            if kind == b"caBX":
                return True
            if kind in {b"iTXt", b"tEXt", b"zTXt"} and (b"c2pa" in payload.lower() or b"contentcredentials" in payload.lower()):
                return True
        return False
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return b"C2PA" in data or b"c2pa" in _webp_chunk(data, b"XMP ")
    return False


def digital_source_type(data: bytes) -> str | None:
    blob = data
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        blob = b"".join(payload for kind, payload in _png_chunks(data) if kind in {b"iTXt", b"tEXt", b"zTXt"})
    if AI_EDIT.encode() in blob:
        return AI_EDIT
    if AI_FULL.encode() in blob:
        return AI_FULL
    return None


def _icc_space(icc: bytes | None) -> bytes:
    if isinstance(icc, (bytes, bytearray)) and len(icc) >= 20:
        return bytes(icc[16:20])
    return b""


_NON_RGB_MODES = {"CMYK", "YCbCr", "LAB", "HSV"}


def _scale_to_gray8(image: Image.Image) -> Image.Image:
    raw = image.tobytes()
    if image.mode.startswith("I;16"):
        step = 2
        big_endian = image.mode == "I;16B"
        samples = []
        for index in range(0, len(raw), step):
            pair = raw[index:index + 2]
            value = int.from_bytes(pair, "big" if big_endian else "little")
            samples.append(value // 257)
        return Image.frombytes("L", image.size, bytes(samples))
    samples = []
    pixels = image.load()
    width, height = image.size
    for y in range(height):
        for x in range(width):
            value = int(pixels[x, y])
            samples.append(0 if value < 0 else 255 if value > 65535 else value // 257)
    return Image.frombytes("L", image.size, bytes(samples))


def _open(data: bytes) -> Image.Image:
    image = Image.open(BytesIO(data))
    image = ImageOps.exif_transpose(image)
    icc = image.info.get("icc_profile")
    space = _icc_space(icc if isinstance(icc, (bytes, bytearray)) else None)
    if image.mode in _NON_RGB_MODES or (space and space != b"RGB " and image.mode not in {"RGBA", "LA", "RGBa"}):
        converted = None
        if isinstance(icc, (bytes, bytearray)) and icc and image.mode in {"RGB", "CMYK", "L"}:
            try:
                source = ImageCms.ImageCmsProfile(BytesIO(bytes(icc)))
                converted = ImageCms.profileToProfile(image, source, ImageCms.createProfile("sRGB"), outputMode="RGB")
            except Exception:
                converted = None
        image = converted if converted is not None else image.convert("RGB")
        image.info.pop("icc_profile", None)
        return image
    if image.mode == "P":
        image = image.convert("RGBA" if "transparency" in image.info else "RGB")
    elif image.mode in {"I", "I;16", "I;16L", "I;16B", "I;16N"} or image.mode.startswith("I;16"):
        image = _scale_to_gray8(image)
    if space and space != b"RGB ":
        image.info.pop("icc_profile", None)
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
    if anchor not in {"center", "top", "bottom", "left", "right"}:
        raise AssetError("anchor_unknown")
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
    if digital_source_type(data) and _xmp_source_ok(data, digital_source_type(data) or marker):
        return data, True
    packet = _xmp_packet(marker)
    if data.startswith(b"\xff\xd8\xff"):
        written = _jpeg_upsert_xmp(data, packet)
    elif data.startswith(b"\x89PNG\r\n\x1a\n"):
        written = _png_upsert_xmp(data, packet)
    elif len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        existing = _webp_chunk(data, b"XMP ")
        written = _webp_upsert_xmp(data, _merge_source_type(existing, marker) if existing else packet)
    else:
        raise AssetError("iptc_format_unsupported")
    if not _xmp_source_ok(written, marker):
        raise AssetError("iptc_unreadable")
    return written, True


def metadata_snapshot(data: bytes) -> dict[str, bytes | None]:
    image = Image.open(BytesIO(data))
    return {
        "exif": image.info.get("exif"),
        "icc": image.info.get("icc_profile"),
        "xmp": image.info.get("xmp") or _jpeg_app(data, b"http://ns.adobe.com/xap/1.0/\x00") or _png_xmp(data),
        "iptc": _jpeg_app(data, b"Photoshop 3.0"),
    }


def _encode(image: Image.Image, source: bytes, jpeg: bool) -> bytes:
    snap = metadata_snapshot(source)
    exif = _clean_exif(snap["exif"]) if isinstance(snap["exif"], (bytes, bytearray)) else None
    icc = snap["icc"] if isinstance(snap["icc"], (bytes, bytearray)) else None
    if _icc_space(icc) and _icc_space(icc) != b"RGB ":
        icc = None
    out = BytesIO()
    save_kw: dict[str, object] = {}
    if exif:
        save_kw["exif"] = exif
    if icc:
        save_kw["icc_profile"] = icc
    source_png = source.startswith(b"\x89PNG\r\n\x1a\n")
    source_webp = len(source) >= 12 and source[:4] == b"RIFF" and source[8:12] == b"WEBP"
    if jpeg or (not source_png and not source_webp):
        image.convert("RGB").save(out, format="JPEG", quality=85, **save_kw)
        encoded = out.getvalue()
        if len(encoded) > 8 * 1024 * 1024:
            out = BytesIO()
            image.convert("RGB").save(out, format="JPEG", quality=70, **save_kw)
            encoded = out.getvalue()
        return _restore_jpeg_metadata(encoded, source, exif, icc)
    if source_webp:
        image.save(out, format="WEBP", **save_kw)
        encoded = out.getvalue()
        xmp = snap["xmp"]
        if isinstance(xmp, (bytes, bytearray)) and xmp:
            encoded = _webp_upsert_xmp(encoded, _strip_xmp_gps(bytes(xmp)))
        return encoded
    image.save(out, format="PNG")
    encoded = out.getvalue()
    if exif:
        encoded = _png_set_exif(encoded, exif)
    if icc:
        encoded = _png_set_icc(encoded, icc)
    xmp = snap["xmp"]
    if isinstance(xmp, (bytes, bytearray)) and xmp:
        encoded = _png_upsert_xmp(encoded, _strip_xmp_gps(bytes(xmp)))
    return encoded


def _clean_exif(exif: bytes) -> bytes:
    try:
        parsed = Image.Exif()
        parsed.load(exif)
        parsed.pop(0x8825, None)
        if 0x0112 in parsed:
            parsed[0x0112] = 1
        return parsed.tobytes()
    except Exception:
        return exif


def _strip_xmp_gps(packet: bytes) -> bytes:
    return _XMP_GPS.sub(b"", packet)


def _xmp_packet(marker: str) -> bytes:
    return (
        b'<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF '
        b'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        b'<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" '
        b'Iptc4xmpExt:DigitalSourceType="' + marker.encode("ascii") + b'"/></rdf:RDF></x:xmpmeta>'
        b'<?xpacket end="w"?>'
    )


def _merge_source_type(existing: bytes, marker: str) -> bytes:
    packet = _strip_xmp_gps(existing)
    if marker.encode() in packet:
        return packet
    if b"Iptc4xmpExt:DigitalSourceType=" in packet:
        return re.sub(
            rb'Iptc4xmpExt:DigitalSourceType="[^"]*"',
            b'Iptc4xmpExt:DigitalSourceType="' + marker.encode("ascii") + b'"',
            packet,
            count=1,
        )
    insert = b' Iptc4xmpExt:DigitalSourceType="' + marker.encode("ascii") + b'"'
    xmlns = b' xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"'
    if b"<rdf:Description" in packet:
        if b"xmlns:Iptc4xmpExt=" not in packet:
            packet = packet.replace(b"<rdf:Description", b"<rdf:Description" + xmlns, 1)
        return packet.replace(b"<rdf:Description", b"<rdf:Description" + insert, 1)
    if b"<rdf:RDF" in packet and b"xmlns:Iptc4xmpExt=" not in packet:
        packet = packet.replace(b"<rdf:RDF", b"<rdf:RDF" + xmlns, 1)
    return _xmp_packet(marker) if b"Iptc4xmpExt:DigitalSourceType=" not in packet else packet


def _xmp_source_ok(data: bytes, marker: str) -> bool:
    import xml.etree.ElementTree as ET
    packet = _source_xmp_packet(data)
    if not packet:
        return False
    text = packet.decode("utf-8", "replace")
    start = text.find("<")
    if start < 0:
        return False
    try:
        root = ET.fromstring(text[start:])
    except ET.ParseError:
        return False
    for element in root.iter():
        for key, value in element.attrib.items():
            if key.endswith("DigitalSourceType") and value == marker:
                return True
        if element.tag.endswith("DigitalSourceType") and (element.text or "") == marker:
            return True
    return False


def _jpeg_segments(data: bytes) -> list[tuple[int, bytes]]:
    found: list[tuple[int, bytes]] = []
    if not data.startswith(b"\xff\xd8"):
        return found
    i = 2
    while i + 4 <= len(data) and data[i] == 0xFF:
        kind = data[i + 1]
        if kind in (0xDA, 0xD9):
            break
        size = int.from_bytes(data[i + 2:i + 4], "big")
        found.append((kind, data[i + 4:i + 2 + size]))
        i += 2 + size
    return found


def _jpeg_app(data: bytes, marker: bytes) -> bytes | None:
    for kind, payload in _jpeg_segments(data):
        if 0xE0 <= kind <= 0xEF and marker in payload:
            return payload
    return None


def _jpeg_upsert_xmp(data: bytes, packet: bytes) -> bytes:
    existing = _jpeg_app(data, b"http://ns.adobe.com/xap/1.0/\x00")
    marker = AI_EDIT if AI_EDIT.encode() in packet else AI_FULL
    merged = _merge_source_type(existing[len(b"http://ns.adobe.com/xap/1.0/\x00"):], marker) if existing else packet
    header = b"http://ns.adobe.com/xap/1.0/\x00" + merged
    segment = b"\xff\xe1" + (len(header) + 2).to_bytes(2, "big") + header
    body = bytearray(data[:2])
    inserted = False
    for kind, payload in _jpeg_segments(data):
        if kind == 0xE1 and payload.startswith(b"http://ns.adobe.com/xap/1.0/\x00"):
            if not inserted:
                body += segment
                inserted = True
            continue
        body += b"\xff" + bytes([kind]) + (len(payload) + 2).to_bytes(2, "big") + payload
    if not inserted:
        body += segment
    # append scan
    i = 2
    while i + 4 <= len(data) and data[i] == 0xFF and data[i + 1] not in (0xDA, 0xD9):
        size = int.from_bytes(data[i + 2:i + 4], "big")
        i += 2 + size
    body += data[i:]
    return bytes(body)


def _source_xmp_packet(source: bytes) -> bytes | None:
    if source.startswith(b"\xff\xd8"):
        xmp = _jpeg_app(source, b"http://ns.adobe.com/xap/1.0/\x00")
        if not xmp:
            return None
        return xmp[len(b"http://ns.adobe.com/xap/1.0/\x00"):] if xmp.startswith(b"http://ns.adobe.com/xap/1.0/\x00") else xmp
    if source.startswith(b"\x89PNG\r\n\x1a\n"):
        raw = _png_xmp(source)
        if not raw:
            return None
        return raw.split(b"\x00", 5)[-1] if raw.count(b"\x00") >= 5 else raw
    if len(source) >= 12 and source[:4] == b"RIFF" and source[8:12] == b"WEBP":
        packet = _webp_chunk(source, b"XMP ")
        return packet or None
    return None


def _restore_jpeg_metadata(encoded: bytes, source: bytes, exif: bytes | None, icc: bytes | None) -> bytes:
    if not encoded.startswith(b"\xff\xd8"):
        return encoded
    kept = bytearray(encoded[:2])
    if exif:
        payload = exif if exif.startswith(b"Exif\x00\x00") else b"Exif\x00\x00" + exif
        kept += b"\xff\xe1" + (len(payload) + 2).to_bytes(2, "big") + payload
    if source.startswith(b"\xff\xd8") and icc:
        icc_chunks = [payload for kind, payload in _jpeg_segments(source) if kind == 0xE2 and payload.startswith(b"ICC_PROFILE")]
        if icc_chunks and _icc_space(icc) in {b"", b"RGB "}:
            for payload in icc_chunks:
                kept += b"\xff\xe2" + (len(payload) + 2).to_bytes(2, "big") + payload
        elif icc:
            payload = b"ICC_PROFILE\x00\x01\x01" + icc
            kept += b"\xff\xe2" + (len(payload) + 2).to_bytes(2, "big") + payload
    packet = _source_xmp_packet(source)
    if packet:
        cleaned = b"http://ns.adobe.com/xap/1.0/\x00" + _strip_xmp_gps(packet)
        kept += b"\xff\xe1" + (len(cleaned) + 2).to_bytes(2, "big") + cleaned
    iptc = _jpeg_app(source, b"Photoshop 3.0") if source.startswith(b"\xff\xd8") else None
    if iptc and b"GPS" not in iptc:
        kept += b"\xff\xed" + (len(iptc) + 2).to_bytes(2, "big") + iptc
    i = 2
    while i + 4 <= len(encoded) and encoded[i] == 0xFF and 0xE0 <= encoded[i + 1] <= 0xEF:
        size = int.from_bytes(encoded[i + 2:i + 4], "big")
        i += 2 + size
    kept += encoded[i:]
    return bytes(kept)


def _png_chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    chunks: list[tuple[bytes, bytes]] = []
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return chunks
    i = 8
    while i + 12 <= len(data):
        size = struct.unpack(">I", data[i:i + 4])[0]
        kind = data[i + 4:i + 8]
        payload = data[i + 8:i + 8 + size]
        chunks.append((kind, payload))
        i += 12 + size
        if kind == b"IEND":
            break
    return chunks


def _png_pack(chunks: list[tuple[bytes, bytes]]) -> bytes:
    out = bytearray(b"\x89PNG\r\n\x1a\n")
    for kind, payload in chunks:
        out += struct.pack(">I", len(payload)) + kind + payload
        out += struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)
    return bytes(out)


def _png_xmp(data: bytes) -> bytes | None:
    for kind, payload in _png_chunks(data):
        if kind == b"iTXt" and payload.startswith(b"XML:com.adobe.xmp\x00"):
            return payload
    return None


def _png_upsert_xmp(data: bytes, packet: bytes) -> bytes:
    existing = _png_xmp(data)
    marker = AI_EDIT if AI_EDIT.encode() in packet else AI_FULL
    if existing:
        text = existing.split(b"\x00", 5)[-1] if existing.count(b"\x00") >= 5 else existing
        merged = _merge_source_type(text, marker) if AI_FULL.encode() in packet or AI_EDIT.encode() in packet else _strip_xmp_gps(text)
        if b"DigitalSourceType" not in packet and b"xpacket" in packet:
            merged = _strip_xmp_gps(packet)
    else:
        merged = packet
    itxt = b"XML:com.adobe.xmp\x00\x00\x00\x00\x00" + merged
    chunks = []
    written = False
    for kind, payload in _png_chunks(data):
        if kind == b"iTXt" and payload.startswith(b"XML:com.adobe.xmp\x00"):
            if not written:
                chunks.append((b"iTXt", itxt))
                written = True
            continue
        if kind == b"IEND" and not written:
            chunks.append((b"iTXt", itxt))
            written = True
        chunks.append((kind, payload))
    return _png_pack(chunks)


def _png_set_exif(data: bytes, exif: bytes) -> bytes:
    raw = exif[6:] if exif.startswith(b"Exif\x00\x00") else exif
    chunks = [(kind, payload) for kind, payload in _png_chunks(data) if kind != b"eXIf"]
    out = []
    placed = False
    for kind, payload in chunks:
        if kind == b"IEND" and not placed:
            out.append((b"eXIf", raw))
            placed = True
        out.append((kind, payload))
    return _png_pack(out)


def _png_set_icc(data: bytes, icc: bytes) -> bytes:
    compressed = zlib.compress(icc)
    payload = b"ICC Profile\x00\x00" + compressed
    chunks = [(kind, body) for kind, body in _png_chunks(data) if kind != b"iCCP"]
    out = []
    placed = False
    for kind, body in chunks:
        if kind == b"IDAT" and not placed:
            out.append((b"iCCP", payload))
            placed = True
        out.append((kind, body))
    return _png_pack(out)


def _webp_chunk(data: bytes, fourcc: bytes) -> bytes:
    i = 12
    while i + 8 <= len(data):
        kind = data[i:i + 4]
        size = struct.unpack("<I", data[i + 4:i + 8])[0]
        payload = data[i + 8:i + 8 + size]
        if kind == fourcc:
            return payload
        i += 8 + size + (size & 1)
    return b""


def _webp_upsert_xmp(data: bytes, packet: bytes) -> bytes:
    if not (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"):
        raise AssetError("iptc_format_unsupported")
    chunks: list[tuple[bytes, bytes]] = []
    i = 12
    replaced = False
    while i + 8 <= len(data):
        kind = data[i:i + 4]
        size = struct.unpack("<I", data[i + 4:i + 8])[0]
        payload = data[i + 8:i + 8 + size]
        if kind == b"XMP ":
            if not replaced:
                chunks.append((b"XMP ", packet))
                replaced = True
        else:
            chunks.append((kind, payload))
        i += 8 + size + (size & 1)
    if not replaced:
        chunks.append((b"XMP ", packet))
    body = bytearray(b"WEBP")
    for kind, payload in chunks:
        body += kind + struct.pack("<I", len(payload)) + payload
        if len(payload) & 1:
            body += b"\x00"
    return b"RIFF" + struct.pack("<I", len(body)) + bytes(body)
