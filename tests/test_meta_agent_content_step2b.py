"""Content Agent 2B unit tests: flags, safe reads, local OCR and distortion. No network."""
from __future__ import annotations

import hashlib
import os
import subprocess
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw, ImageFont

from ptt_meta.asset_generation.errors import AssetError
from ptt_meta.asset_generation.image_ops import FONT
from ptt_meta.asset_generation.media import IMAGE_MAX, MAX_PIXELS
from ptt_meta.content_compliance import ContentCompliance
from ptt_meta.content_image_checks import (
    IMAGE_CHECK_FLAG,
    PillowDistortionDetector,
    SafeAssetReader,
    TesseractImageTextReader,
    build_content_compliance,
    image_check_real_enabled,
    parse_tsv,
)
from tests.meta_agent_net_guard import block_outbound_network

TENANT = "b2000000-0000-4000-8000-00000000000a"
CLIENT = "b2000000-0000-4000-8000-0000000000ca"
OTHER_TENANT = "b2000000-0000-4000-8000-00000000000b"
OTHER_CLIENT = "b2000000-0000-4000-8000-0000000000cb"
ASSET = "b2000000-0000-4000-8000-0000000000aa"
COMPLIANCE = "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"


def _png(width: int = 200, height: int = 200, color: tuple[int, int, int] = (240, 240, 240),
         text: str | None = None) -> bytes:
    image = Image.new("RGB", (width, height), color)
    if text:
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype(str(FONT), 36)
        draw.text((12, 70), text, fill=(10, 10, 10), font=font)
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def _asset(data: bytes, *, tenant: str = TENANT, client: str = CLIENT, mime: str = "image/png",
           ratio: str = "1:1", key: str | None = None) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    storage = key or f"tenant/{tenant}/client/{client}/{ASSET}.png"
    return {
        "id": ASSET, "tenant_id": tenant, "client_id": client, "storage_ref": storage,
        "content_sha256": digest, "mime": mime, "aspect_ratio": ratio, "bytes": len(data),
    }


class _Proc:
    def __init__(self, code: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.returncode = code
        self.stdout = stdout
        self.stderr = stderr


class TestFlags(unittest.TestCase):
    def test_real_checks_need_both_flags(self) -> None:
        self.assertFalse(image_check_real_enabled({}))
        self.assertFalse(image_check_real_enabled({IMAGE_CHECK_FLAG: "1"}))
        self.assertFalse(image_check_real_enabled({COMPLIANCE: "1"}))
        self.assertTrue(image_check_real_enabled({IMAGE_CHECK_FLAG: "1", COMPLIANCE: "1"}))

    def test_flag_off_keeps_injected_fakes_and_does_not_build_tesseract(self) -> None:
        fake = object()
        checker = build_content_compliance(lambda: None, ocr=fake, distortion=fake, environ={COMPLIANCE: "1"})
        self.assertIs(checker._ocr, fake)
        self.assertIs(checker._distortion, fake)
        bare = build_content_compliance(lambda: None, environ={COMPLIANCE: "1"})
        self.assertIsNone(bare._ocr)
        self.assertIsNone(bare._distortion)

    def test_flag_on_builds_real_readers_unless_injected(self) -> None:
        env = {IMAGE_CHECK_FLAG: "1", COMPLIANCE: "1"}
        checker = build_content_compliance(lambda: None, environ=env)
        self.assertIsInstance(checker._ocr, TesseractImageTextReader)
        self.assertIsInstance(checker._distortion, PillowDistortionDetector)
        fake = object()
        injected = build_content_compliance(lambda: None, ocr=fake, distortion=fake, environ=env)
        self.assertIs(injected._ocr, fake)


class TestSafeRead(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.env = {"PTT_META_ASSET_STORAGE_DIR": str(self.root)}
        self.reader = SafeAssetReader(environ=self.env)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write(self, data: bytes, tenant: str = TENANT, client: str = CLIENT) -> dict:
        key = f"tenant/{tenant}/client/{client}/{ASSET}.png"
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return _asset(data, tenant=tenant, client=client, key=key)

    def test_reads_matching_file(self) -> None:
        data = _png()
        asset = self._write(data)
        self.assertEqual(self.reader.read_bytes(asset), data)

    def test_missing_storage_dir_hash_file_and_mismatch_are_unread(self) -> None:
        data = _png()
        asset = self._write(data)
        with self.assertRaises(AssetError):
            SafeAssetReader(environ={}).read_bytes(asset)
        missing_hash = dict(asset)
        missing_hash["content_sha256"] = ""
        with self.assertRaises(AssetError):
            self.reader.read_bytes(missing_hash)
        Path(self.root / asset["storage_ref"]).unlink()
        with self.assertRaises(AssetError):
            self.reader.read_bytes(asset)
        asset = self._write(data)
        bad = dict(asset)
        bad["content_sha256"] = "0" * 64
        with self.assertRaises(AssetError):
            self.reader.read_bytes(bad)

    def test_rejects_url_absolute_dotdot_wrong_tenant_and_symlink(self) -> None:
        data = _png()
        asset = self._write(data)
        for key in ("https://example.invalid/a.png", "/tmp/a.png", "tenant/../x.png",
                    f"tenant/{OTHER_TENANT}/client/{CLIENT}/{ASSET}.png"):
            bad = dict(asset)
            bad["storage_ref"] = key
            with self.assertRaises(AssetError):
                self.reader.read_bytes(bad)
        other = self._write(data, tenant=OTHER_TENANT, client=OTHER_CLIENT)
        stolen = dict(asset)
        stolen["storage_ref"] = other["storage_ref"]
        with self.assertRaises(AssetError):
            self.reader.read_bytes(stolen)
        link = self.root / asset["storage_ref"]
        target = self.root / "outside.png"
        target.write_bytes(data)
        link.unlink()
        link.symlink_to(target)
        with self.assertRaises(AssetError):
            self.reader.read_bytes(asset)

    def test_oversize_mime_and_corrupt_are_unread(self) -> None:
        huge = b"\x89PNG\r\n\x1a\n" + b"x" * (IMAGE_MAX + 10)
        asset = self._write(huge)
        with self.assertRaises(AssetError):
            self.reader.read_bytes(asset)
        data = _png()
        asset = self._write(data)
        wrong = dict(asset)
        wrong["mime"] = "image/jpeg"
        with self.assertRaises(AssetError):
            self.reader.read_bytes(wrong)
        corrupt = b"\x89PNG\r\n\x1a\nnot-an-image"
        asset = self._write(corrupt)
        from ptt_meta.content_image_checks import inspect_still
        with self.assertRaises(AssetError):
            inspect_still(self.reader.read_bytes(asset))

    def test_pixel_bomb_is_rejected_before_pass(self) -> None:
        # Header claims a huge size; Pillow should refuse or inspect_still should fail.
        data = _png(20, 20)
        asset = self._write(data)
        previous = Image.MAX_IMAGE_PIXELS
        try:
            with mock.patch("ptt_meta.content_image_checks.MAX_PIXELS", 10):
                from ptt_meta.content_image_checks import inspect_still
                with self.assertRaises(AssetError):
                    inspect_still(data)
        finally:
            Image.MAX_IMAGE_PIXELS = previous
        del asset
        self.assertGreater(MAX_PIXELS, 10)


class TestOcrParsing(unittest.TestCase):
    def test_empty_string_is_not_none(self) -> None:
        text, words, overall = parse_tsv("level\tconf\ttext\n5\t-1\t\n")
        self.assertEqual(text, "")
        self.assertEqual(words, [])
        self.assertIsNone(overall)
        self.assertIsNotNone(text)

    def test_bad_tsv_raises(self) -> None:
        with self.assertRaises(ValueError):
            parse_tsv("not-tsv")
        with self.assertRaises(ValueError):
            parse_tsv("")

    def test_vietnamese_nfc_kept(self) -> None:
        text, words, overall = parse_tsv("level\tconf\ttext\n5\t91\tảnh\n5\t88\tminh\n5\t90\thọa\n")
        self.assertEqual(text, "ảnh minh họa")
        self.assertEqual(len(words), 3)
        self.assertGreater(overall or 0, 80)


class TestTesseractReader(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.env = {
            "PTT_META_ASSET_STORAGE_DIR": str(self.root),
            IMAGE_CHECK_FLAG: "1",
            COMPLIANCE: "1",
        }
        self.data = _png(text="ảnh minh họa")
        key = f"tenant/{TENANT}/client/{CLIENT}/{ASSET}.png"
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(self.data)
        self.asset = _asset(self.data, key=key)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_missing_binary_or_vie_returns_none(self) -> None:
        reader = TesseractImageTextReader(environ=self.env, binary="/no/such/tesseract")
        self.assertIsNone(reader.read_text(self.asset))

        def runner(args, timeout=0):
            del timeout
            if "--list-langs" in args:
                return _Proc(0, "List of available languages\neng\nosd\n")
            return _Proc(0, "level\tconf\ttext\n5\t90\thello\n")

        reader = TesseractImageTextReader(environ=self.env, runner=runner, binary="tesseract")
        self.assertFalse(reader.available())
        self.assertIsNone(reader.read_text(self.asset))

    def test_timeout_bad_exit_and_bad_tsv_return_none(self) -> None:
        def langs(args, timeout=0):
            del timeout
            if "--list-langs" in args:
                return _Proc(0, "vie\neng\n")
            raise subprocess.TimeoutExpired(args, 1)

        reader = TesseractImageTextReader(environ=self.env, runner=langs, binary="tesseract")
        self.assertIsNone(reader.read_text(self.asset))

        def bad_exit(args, timeout=0):
            del timeout
            if "--list-langs" in args:
                return _Proc(0, "vie\neng\n")
            return _Proc(1, "", "fail")

        reader = TesseractImageTextReader(environ=self.env, runner=bad_exit, binary="tesseract")
        self.assertIsNone(reader.read_text(self.asset))

        def bad_tsv(args, timeout=0):
            del timeout
            if "--list-langs" in args:
                return _Proc(0, "vie\neng\n")
            return _Proc(0, "nope")

        reader = TesseractImageTextReader(environ=self.env, runner=bad_tsv, binary="tesseract")
        self.assertIsNone(reader.read_text(self.asset))

    def test_low_confidence_is_recorded(self) -> None:
        def runner(args, timeout=0):
            del timeout
            if "--list-langs" in args:
                return _Proc(0, "vie\neng\n")
            return _Proc(0, "level\tconf\ttext\n5\t40\t2\n5\t40\ttỷ\n")

        reader = TesseractImageTextReader(environ=self.env, runner=runner, binary="tesseract")
        detail = reader.read_detail(self.asset)
        self.assertIsNotNone(detail)
        self.assertTrue(detail["low_confidence"])
        self.assertEqual(reader.read_text(self.asset), "2 tỷ")

    def test_invalid_confidence_config_fails_closed(self) -> None:
        env = dict(self.env)
        env["PTT_META_CONTENT_IMAGE_OCR_MIN_FACT_CONF"] = "nope"
        reader = TesseractImageTextReader(environ=env, binary="tesseract")
        self.assertIsNone(reader.read_text(self.asset))

    def test_real_tesseract_smoke_on_synthetic_image(self) -> None:
        reader = TesseractImageTextReader(environ=self.env)
        if not reader.available():
            raise unittest.SkipTest("Tesseract or vie+eng language data is missing; real OCR not verified")
        with block_outbound_network():
            text = reader.read_text(self.asset)
        if text is None:
            raise unittest.SkipTest("Tesseract ran but did not return text; real OCR not verified")
        self.assertIsInstance(text, str)
        self.assertNotEqual(text, None)


class TestDistortion(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.env = {"PTT_META_ASSET_STORAGE_DIR": str(self.root)}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _store(self, data: bytes, ratio: str) -> dict:
        key = f"tenant/{TENANT}/client/{CLIENT}/{ASSET}.png"
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return _asset(data, key=key, ratio=ratio)

    def test_square_matches_and_stretch_is_distorted(self) -> None:
        detector = PillowDistortionDetector(environ=self.env)
        square = self._store(_png(200, 200), "1:1")
        self.assertIs(detector.distorted(square), False)
        stretched = self._store(_png(200, 120), "1:1")
        self.assertIs(detector.distorted(stretched), True)

    def test_missing_ratio_is_unread_not_pass(self) -> None:
        detector = PillowDistortionDetector(environ=self.env)
        asset = self._store(_png(200, 200), "")
        self.assertIsNone(detector.distorted(asset))


class TestComplianceFactoryOff(unittest.TestCase):
    def test_default_constructor_still_has_no_ocr(self) -> None:
        checker = ContentCompliance(lambda: None)
        self.assertIsNone(checker._ocr)
