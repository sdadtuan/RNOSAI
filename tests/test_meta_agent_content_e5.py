"""Content Agent E5 unit checks. No network, no database, no real vendor."""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from ptt_meta.asset_generation.comfy import ComfyAdapter
from ptt_meta.asset_generation.commercial import CommercialAdapter
from ptt_meta.asset_generation.errors import AssetError, BeforeSendError
from ptt_meta.asset_generation.hashing import prompt_hash, workflow_hash
from ptt_meta.asset_generation.image_ops import crop_ratio, has_c2pa, metadata_snapshot, stamp_label, write_ai_source
from ptt_meta.asset_generation.media import declares_ai, inspect_upload
from ptt_meta.asset_generation.providers import load_profiles
from ptt_meta.asset_generation.routing import choose_profile
from ptt_meta.asset_generation.sign import sign_asset, verify_asset
from ptt_meta.asset_generation.store import FilesystemAssetStore
from ptt_meta.content_assets_api import dispatch_assets
from ptt_meta.content_compliance import RULESET

KEY = "k" * 32
TENANT = "e5000000-0000-4000-8000-00000000000a"
CLIENT = "e5000000-0000-4000-8000-0000000000ca"
ASSET = "e5000000-0000-4000-8000-0000000000aa"


def _jpeg(width: int = 1200, height: int = 1200, color: tuple[int, int, int] = (20, 40, 60)) -> bytes:
    image = Image.new("RGB", (width, height), color)
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=90)
    return out.getvalue()


class _Who:
    kind = "staff"
    tenant = TENANT
    actor = "editor"
    client_scope = "*"


class _Deps:
    environ = {"PTT_META_AGENT_ASSET_GENERATION_ENABLED": "0"}
    connect = None


class TestRulesetAndFlag(unittest.TestCase):
    def test_ruleset_is_e5(self) -> None:
        self.assertEqual(RULESET, "content-e5.1")

    def test_flag_off_is_404_before_database(self) -> None:
        status, body = dispatch_assets(_Deps(), _Who(), "POST", "/content-assets/jobs", {}, b"{}")
        self.assertEqual((status, body["error"]), (404, "asset_generation_disabled"))


class TestRoutingAndProfiles(unittest.TestCase):
    def test_missing_route_or_kind_is_refused(self) -> None:
        profiles = {"still": {"id": "still", "adapter": "comfyui", "kinds": ["still_image"]}}
        with self.assertRaises(AssetError) as missing:
            choose_profile(None, TENANT, "still_image", profiles)
        self.assertEqual(missing.exception.code, "provider_route_missing")
        with self.assertRaises(AssetError) as kind:
            choose_profile({"still_image": "still"}, TENANT, "short_video", profiles)
        self.assertEqual(kind.exception.code, "provider_route_missing")
        with self.assertRaises(AssetError) as unsupported:
            choose_profile({"short_video": "still"}, TENANT, "short_video", profiles)
        self.assertEqual(unsupported.exception.code, "provider_kind_unsupported")

    def test_fallback_only_for_declared_tenant_before_send(self) -> None:
        profiles = {
            "primary": {"id": "primary", "adapter": "comfyui", "kinds": ["still_image"]},
            "backup": {"id": "backup", "adapter": "commercial", "kinds": ["still_image"]},
        }
        routing = {"still_image": {"profile": "primary", "fallback": ["backup"], "fallback_tenants": [TENANT]}}
        chosen = choose_profile(routing, TENANT, "still_image", profiles, failed_before_send=True)
        self.assertEqual(chosen["id"], "backup")
        with self.assertRaises(AssetError):
            choose_profile(routing, "e5000000-0000-4000-8000-00000000000b", "still_image", profiles, failed_before_send=True)
        primary = choose_profile(routing, TENANT, "still_image", profiles)
        self.assertEqual(primary["id"], "primary")

    def test_secret_env_must_use_asset_prefix(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [{
                "id": "bad", "adapter": "commercial", "kinds": ["still_image"], "secret_env": "OPENAI_API_KEY",
            }]}), encoding="utf-8")
            with self.assertRaises(AssetError) as caught:
                load_profiles({"PTT_META_ASSET_PROVIDERS_FILE": str(path)})
            self.assertEqual(caught.exception.code, "provider_secret_name_invalid")


class TestComfy(unittest.TestCase):
    def test_bind_rejects_unknown_and_hash_is_stable(self) -> None:
        adapter = ComfyAdapter({"workflow": "sample-still", "unit_cost_usd": "0.01", "endpoint": "http://127.0.0.1:9"})
        template = adapter.load_workflow()
        first = workflow_hash(template["workflow"])
        second = workflow_hash(adapter.load_workflow()["workflow"])
        self.assertEqual(first, second)
        with self.assertRaises(AssetError) as caught:
            adapter.bind(template, {"prompt": "x", "seed": 1, "url": "http://evil.invalid"})
        self.assertEqual(caught.exception.code, "unsafe_binding")

    def test_fake_comfy_submit_poll_and_download(self) -> None:
        png = _jpeg()
        calls: list[str] = []

        def transport(method: str, url: str, body: bytes | None, timeout: float) -> tuple[int, bytes]:
            del timeout, body
            calls.append(method + " " + url)
            if url.endswith("/prompt"):
                return 200, json.dumps({"prompt_id": "p1"}).encode()
            if "/history/" in url:
                return 200, json.dumps({"p1": {"outputs": {"9": {"images": [{"filename": "a.png", "subfolder": "", "type": "output"}]}}}}).encode()
            if "/view?" in url:
                return 200, png
            return 404, b""

        adapter = ComfyAdapter(
            {"workflow": "sample-still", "unit_cost_usd": "0.02", "endpoint": "http://127.0.0.1:9", "timeout_s": 1},
            transport=transport,
        )
        submitted = adapter.submit({"id": "job", "prompt": "studio", "seed": 7})
        self.assertEqual(submitted["vendor_job_id"], "p1")
        self.assertEqual(submitted["model_or_workflow"], "sample-still@1")
        fetched = adapter.fetch("p1")
        self.assertEqual(fetched["bytes"], png)
        self.assertTrue(any("/history/p1" in item for item in calls))

    def test_comfy_timeout_is_pending_and_vendor_error_fails(self) -> None:
        def pending(method: str, url: str, body: bytes | None, timeout: float) -> tuple[int, bytes]:
            del method, body, timeout
            if "/history/" in url:
                return 200, b"{}"
            return 404, b""

        waiting = ComfyAdapter(
            {"workflow": "sample-still", "unit_cost_usd": "0.02", "endpoint": "http://127.0.0.1:9",
             "timeout_s": 1, "poll_slice_s": 0, "poll_interval_s": 0},
            transport=pending,
        )
        from ptt_meta.asset_generation.errors import PollPending
        with self.assertRaises(PollPending):
            waiting.fetch("p1")

        def failed(method: str, url: str, body: bytes | None, timeout: float) -> tuple[int, bytes]:
            del method, body, timeout
            return 200, json.dumps({"p1": {"status": {"status_str": "error"}}}).encode()

        broken = ComfyAdapter(
            {"workflow": "sample-still", "unit_cost_usd": "0.02", "endpoint": "http://127.0.0.1:9",
             "poll_slice_s": 0, "poll_interval_s": 0},
            transport=failed,
        )
        with self.assertRaises(AssetError) as caught:
            broken.fetch("p1")
        self.assertEqual(caught.exception.code, "vendor_failed")

    def test_missing_gateway_fails_before_send(self) -> None:
        adapter = ComfyAdapter({"workflow": "sample-still", "unit_cost_usd": "0.01"})
        with self.assertRaises(BeforeSendError) as caught:
            adapter.submit({"id": "job", "prompt": "x", "seed": 1})
        self.assertEqual(caught.exception.code, "comfy_gateway_unset")


class TestCommercial(unittest.TestCase):
    def test_incomplete_config_does_not_call_transport(self) -> None:
        calls = []

        def transport(*_args: object) -> tuple[int, bytes, str]:
            calls.append(1)
            return 200, b"{}", "https://images.example.invalid"

        adapter = CommercialAdapter(
            {"endpoint": "https://images.example.invalid/v1", "model": "m", "unit_cost_usd": "0.1",
             "secret_env": "PTT_META_ASSET_FAKE_KEY", "kinds": ["still_image"]},
            transport=transport,
            environ={},
        )
        with self.assertRaises(BeforeSendError):
            adapter.submit({"prompt": "x"})
        self.assertEqual(calls, [])

    def test_http_redirect_foreign_host_and_secret_stay_closed(self) -> None:
        secret = "fake-secret-value-not-real"

        def transport(method: str, url: str, body: bytes | None, headers: dict[str, str], timeout: float) -> tuple[int, bytes, str]:
            del method, body, timeout
            self.assertNotIn(secret, url)
            if url.startswith("http://"):
                raise AssertionError("http must not be called")
            return 200, json.dumps({"url": "https://evil.example.invalid/a.png"}).encode(), url

        adapter = CommercialAdapter(
            {"endpoint": "https://images.example.invalid/v1", "model": "m", "unit_cost_usd": "0.1",
             "secret_env": "PTT_META_ASSET_FAKE_KEY", "allow_hosts": ["cdn.example.invalid"], "kinds": ["still_image"]},
            transport=transport,
            environ={"PTT_META_ASSET_FAKE_KEY": secret},
        )
        with self.assertRaises(AssetError) as caught:
            adapter.submit({"prompt": "x"})
        self.assertEqual(caught.exception.code, "download_host_blocked")
        self.assertNotIn(secret, str(caught.exception))

        http = CommercialAdapter(
            {"endpoint": "http://images.example.invalid/v1", "model": "m", "unit_cost_usd": "0.1",
             "secret_env": "PTT_META_ASSET_FAKE_KEY"},
            transport=transport,
            environ={"PTT_META_ASSET_FAKE_KEY": secret},
        )
        with self.assertRaises(BeforeSendError) as blocked:
            http.submit({"prompt": "x"})
        self.assertEqual(blocked.exception.code, "provider_https_required")

    def test_redirect_and_oversize_are_refused(self) -> None:
        def redirect(method: str, url: str, body: bytes | None, headers: dict[str, str], timeout: float) -> tuple[int, bytes, str]:
            del method, body, headers, timeout
            return 200, b"{}", "https://other.example.invalid/v1"

        adapter = CommercialAdapter(
            {"endpoint": "https://images.example.invalid/v1", "model": "m", "unit_cost_usd": "0.1",
             "secret_env": "PTT_META_ASSET_FAKE_KEY"},
            transport=redirect,
            environ={"PTT_META_ASSET_FAKE_KEY": "fake-secret-value-not-real"},
        )
        with self.assertRaises(AssetError) as caught:
            adapter.submit({"prompt": "x"})
        self.assertEqual(caught.exception.code, "redirect_blocked")

        def huge(method: str, url: str, body: bytes | None, headers: dict[str, str], timeout: float) -> tuple[int, bytes, str]:
            del method, body, headers, timeout
            return 200, b"x" * 50, url

        big = CommercialAdapter(
            {"endpoint": "https://images.example.invalid/v1", "model": "m", "unit_cost_usd": "0.1",
             "secret_env": "PTT_META_ASSET_FAKE_KEY", "max_response_bytes": 10},
            transport=huge,
            environ={"PTT_META_ASSET_FAKE_KEY": "fake-secret-value-not-real"},
        )
        with self.assertRaises(AssetError) as oversized:
            big.submit({"prompt": "x"})
        self.assertEqual(oversized.exception.code, "response_too_large")


class TestMediaAndImage(unittest.TestCase):
    def test_magic_bytes_and_ai_mark(self) -> None:
        with self.assertRaises(AssetError):
            inspect_upload(b"not-an-image", "image/jpeg")
        raw = _jpeg()
        info = inspect_upload(raw, "application/octet-stream")
        self.assertEqual(info["mime"], "image/jpeg")
        marked = raw + b"trainedAlgorithmicMedia"
        self.assertTrue(declares_ai(marked))

    def test_three_ratios_jpeg_and_label(self) -> None:
        raw = _jpeg(1600, 1600)
        for ratio, size in (("1:1", (1080, 1080)), ("4:5", (1080, 1350)), ("9:16", (1080, 1920))):
            source = raw if ratio == "1:1" else _jpeg(1200, 2200)
            data, width, height, label = crop_ratio(source, ratio, jpeg=True)
            self.assertEqual((width, height, label), (*size, ratio))
            self.assertTrue(data.startswith(b"\xff\xd8\xff"))
            self.assertLessEqual(len(data), 8 * 1024 * 1024)
        stamped = stamp_label(crop_ratio(raw, "1:1", jpeg=True)[0], "ảnh minh họa", jpeg=True)
        self.assertTrue(stamped.startswith(b"\xff\xd8\xff"))

    def test_ai_source_type_and_c2pa_not_copied(self) -> None:
        raw = _jpeg()
        written, flag = write_ai_source(raw, False)
        self.assertTrue(flag)
        self.assertIn(b"trainedAlgorithmicMedia", written)
        again, second = write_ai_source(written, False)
        self.assertTrue(second)
        self.assertEqual(again, written)
        edited, _flag = write_ai_source(raw, True)
        self.assertIn(b"compositeWithTrainedAlgorithmicMedia", edited)
        payload = b"jumbc2pa"
        segment = b"\xff\xeb" + (len(payload) + 2).to_bytes(2, "big") + payload
        marked = raw[:2] + segment + raw[2:]
        self.assertTrue(has_c2pa(marked))
        self.assertFalse(has_c2pa(raw[:2] + b"c2pa-jumb" + raw[2:]))
        cropped, _w, _h, _r = crop_ratio(_jpeg(1600, 1600), "1:1", jpeg=True)
        self.assertFalse(has_c2pa(cropped))

    def test_crop_keeps_metadata_without_gps_or_second_rotation(self) -> None:
        image = Image.new("RGB", (40, 20), (10, 20, 30))
        exif = Image.Exif()
        exif[0x010F] = "MakeCo"
        exif[0x0110] = "ModelCo"
        exif[0x8298] = "Copyright Co"
        exif[0x0112] = 6
        exif[0x8825] = {1: "N", 2: (10.0, 0.0, 0.0)}
        raw_io = io.BytesIO()
        image.save(raw_io, format="JPEG", quality=90, exif=exif)
        raw = raw_io.getvalue()
        xmp = (
            b"http://ns.adobe.com/xap/1.0/\x00"
            b"<x:xmpmeta xmlns:x='adobe:ns:meta/'>"
            b"<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>"
            b"<rdf:Description rdf:about='' xmlns:exif='http://ns.adobe.com/exif/1.0/' "
            b"exif:GPSLatitude='10,0' xmlns:dc='http://purl.org/dc/elements/1.1/' dc:rights='Copyright Co'/>"
            b"</rdf:RDF></x:xmpmeta>"
        )
        iptc = b"Photoshop 3.0\x008BIM" + b"\x04\x04" + b"\x00\x00" + (2).to_bytes(2, "big") + b"ok"
        icc = b"ICC_PROFILE\x00\x01\x01" + b"fake-icc-profile"
        raw = (
            raw[:2]
            + b"\xff\xe1" + (len(xmp) + 2).to_bytes(2, "big") + xmp
            + b"\xff\xe2" + (len(icc) + 2).to_bytes(2, "big") + icc
            + b"\xff\xed" + (len(iptc) + 2).to_bytes(2, "big") + iptc
            + raw[2:]
        )
        # Source is 40x20 with orientation 6, so the upright image is 20x40. Crop needs a larger source.
        big = Image.new("RGB", (1600, 2000), (10, 20, 30))
        big_io = io.BytesIO()
        big.save(big_io, format="JPEG", quality=90, exif=exif)
        source = big_io.getvalue()
        source = (
            source[:2]
            + b"\xff\xe1" + (len(xmp) + 2).to_bytes(2, "big") + xmp
            + b"\xff\xe2" + (len(icc) + 2).to_bytes(2, "big") + icc
            + b"\xff\xed" + (len(iptc) + 2).to_bytes(2, "big") + iptc
            + source[2:]
        )
        cropped, width, height, _ratio = crop_ratio(source, "1:1", jpeg=True)
        self.assertEqual((width, height), (1080, 1080))
        snap = metadata_snapshot(cropped)
        parsed = Image.Exif()
        parsed.load(snap["exif"])
        self.assertEqual(parsed.get(0x010F), "MakeCo")
        self.assertEqual(parsed.get(0x0110), "ModelCo")
        self.assertEqual(parsed.get(0x8298), "Copyright Co")
        self.assertNotIn(0x8825, parsed)
        self.assertIn(parsed.get(0x0112), (1, None))
        self.assertTrue(snap["icc"])
        self.assertIn(b"Copyright Co", snap["xmp"] or b"")
        self.assertNotIn(b"GPSLatitude", snap["xmp"] or b"")
        self.assertTrue(snap["iptc"])
        opened = Image.open(io.BytesIO(cropped))
        self.assertEqual(opened.size, (1080, 1080))
        del raw

    def test_png_ai_source_type_is_readable(self) -> None:
        image = Image.new("RGB", (32, 32), (1, 2, 3))
        out = io.BytesIO()
        image.save(out, format="PNG")
        written, flag = write_ai_source(out.getvalue(), False)
        self.assertTrue(flag)
        from ptt_meta.asset_generation.image_ops import digital_source_type
        self.assertIn("trainedAlgorithmicMedia", digital_source_type(written) or "")

    def test_gps_is_stripped_from_derivative(self) -> None:
        image = Image.new("RGB", (1200, 1200), (8, 8, 8))
        exif = Image.Exif()
        exif[0x0112] = 1
        exif[0x8825] = {1: "N"}
        out = io.BytesIO()
        image.save(out, format="JPEG", exif=exif)
        cropped, _w, _h, _r = crop_ratio(out.getvalue(), "1:1", jpeg=True)
        snap = metadata_snapshot(cropped)
        if snap["exif"]:
            parsed = Image.Exif()
            parsed.load(snap["exif"])
            self.assertNotIn(0x8825, parsed)


class TestSignAndStore(unittest.TestCase):
    def test_signature_round_trip_and_tamper(self) -> None:
        env = {"PTT_META_ASSET_URL_SIGNING_KEY": KEY}
        signed = sign_asset(TENANT, CLIENT, ASSET, now=1_700_000_000, environ=env)
        self.assertTrue(verify_asset(TENANT, CLIENT, ASSET, signed["exp"], str(signed["sig"]), now=1_700_000_000, environ=env))
        self.assertFalse(verify_asset(TENANT, CLIENT, ASSET, signed["exp"], "00" * 32, now=1_700_000_000, environ=env))
        self.assertFalse(verify_asset(TENANT, CLIENT, ASSET, int(signed["exp"]) - 10_000, str(signed["sig"]), now=1_700_000_000, environ=env))
        self.assertFalse(verify_asset("e5000000-0000-4000-8000-00000000000b", CLIENT, ASSET, signed["exp"], str(signed["sig"]), now=1_700_000_000, environ=env))
        with self.assertRaises(ValueError):
            sign_asset(TENANT, CLIENT, ASSET, environ={})

    def test_store_rejects_traversal_and_missing_root(self) -> None:
        with self.assertRaises(AssetError):
            FilesystemAssetStore(environ={})
        with tempfile.TemporaryDirectory() as folder:
            store = FilesystemAssetStore(root=folder)
            key = store.key_for(TENANT, CLIENT, "jpg")
            store.write(key, b"abc")
            self.assertEqual(store.read(key), b"abc")
            with self.assertRaises(AssetError):
                store.read("../secret.jpg")

    def test_prompt_hash_normalizes(self) -> None:
        self.assertEqual(prompt_hash("  a   b "), prompt_hash("a b"))


class TestReviewFixesTwo(unittest.TestCase):
    def test_existing_xmp_without_iptc_namespace_stays_parseable(self) -> None:
        import xml.etree.ElementTree as ET
        packet = (
            b"<x:xmpmeta xmlns:x='adobe:ns:meta/'>"
            b"<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>"
            b"<rdf:Description rdf:about='' xmlns:dc='http://purl.org/dc/elements/1.1/' dc:title='keep'/>"
            b"</rdf:RDF></x:xmpmeta>"
        )
        jpeg = _jpeg()
        xmp = b"http://ns.adobe.com/xap/1.0/\x00" + packet
        jpeg = jpeg[:2] + b"\xff\xe1" + (len(xmp) + 2).to_bytes(2, "big") + xmp + jpeg[2:]
        png_io = io.BytesIO()
        Image.new("RGB", (32, 32), (4, 5, 6)).save(png_io, format="PNG")
        from ptt_meta.asset_generation.image_ops import _png_upsert_xmp
        png = _png_upsert_xmp(png_io.getvalue(), packet)
        for raw in (jpeg, png):
            written, flag = write_ai_source(raw, False)
            self.assertTrue(flag)
            blob = written
            if written.startswith(b"\x89PNG"):
                from ptt_meta.asset_generation.image_ops import _png_xmp
                blob = _png_xmp(written) or b""
                blob = blob.split(b"\x00", 5)[-1]
            else:
                blob = metadata_snapshot(written)["xmp"] or b""
                if blob.startswith(b"http://ns.adobe.com/xap/1.0/\x00"):
                    blob = blob[len(b"http://ns.adobe.com/xap/1.0/\x00"):]
            root = ET.fromstring(blob)
            found = [
                value for element in root.iter()
                for key, value in element.attrib.items()
                if key.endswith("DigitalSourceType") or key == "DigitalSourceType"
            ]
            self.assertTrue(any("trainedAlgorithmicMedia" in value for value in found))

    def test_cmyk_icc_is_not_copied_onto_rgb_crop(self) -> None:
        image = Image.new("CMYK", (1400, 1400), (10, 20, 30, 40))
        icc = bytearray(128)
        icc[16:20] = b"CMYK"
        out = io.BytesIO()
        image.save(out, format="JPEG", quality=90, icc_profile=bytes(icc))
        cropped, _w, _h, _r = crop_ratio(out.getvalue(), "1:1", jpeg=True)
        opened = Image.open(io.BytesIO(cropped))
        self.assertEqual(opened.mode, "RGB")
        profile = opened.info.get("icc_profile") or b""
        self.assertFalse(len(profile) >= 20 and profile[16:20] == b"CMYK")

    def test_png_xmp_survives_jpeg_crop_for_instagram(self) -> None:
        packet = (
            b"<x:xmpmeta xmlns:x='adobe:ns:meta/'>"
            b"<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>"
            b"<rdf:Description rdf:about='' xmlns:dc='http://purl.org/dc/elements/1.1/' dc:rights='KeepXMP'/>"
            b"</rdf:RDF></x:xmpmeta>"
        )
        png_io = io.BytesIO()
        Image.new("RGB", (1400, 1400), (9, 8, 7)).save(png_io, format="PNG")
        from ptt_meta.asset_generation.image_ops import _png_upsert_xmp
        png = _png_upsert_xmp(png_io.getvalue(), packet)
        cropped, _w, _h, _r = crop_ratio(png, "1:1", jpeg=True)
        self.assertTrue(cropped.startswith(b"\xff\xd8"))
        self.assertIn(b"KeepXMP", metadata_snapshot(cropped)["xmp"] or b"")

    def test_commercial_adapter_has_fetch(self) -> None:
        adapter = CommercialAdapter({"unit_cost_usd": "1"})
        self.assertTrue(callable(getattr(adapter, "fetch", None)))


class TestReviewFixesThree(unittest.TestCase):
    def _alpha_extrema(self, data: bytes) -> tuple[int, int]:
        opened = Image.open(io.BytesIO(data))
        self.assertIn(opened.mode, {"RGBA", "LA"})
        return opened.getchannel("A").getextrema()

    def test_crop_keeps_transparency_for_png_and_webp(self) -> None:
        rgba = Image.new("RGBA", (1400, 1400), (10, 20, 30, 0))
        for x in range(700, 1400):
            for y in range(1400):
                rgba.putpixel((x, y), (200, 10, 10, 255))
        png_io = io.BytesIO()
        rgba.save(png_io, format="PNG")
        cropped, _w, _h, _r = crop_ratio(png_io.getvalue(), "1:1")
        self.assertTrue(cropped.startswith(b"\x89PNG"))
        low, high = self._alpha_extrema(cropped)
        self.assertEqual(low, 0)
        self.assertEqual(high, 255)

        palette = rgba.convert("P")
        pal_io = io.BytesIO()
        palette.save(pal_io, format="PNG", transparency=0)
        cropped, _w, _h, _r = crop_ratio(pal_io.getvalue(), "1:1")
        low, high = self._alpha_extrema(cropped)
        self.assertEqual(low, 0)
        self.assertEqual(high, 255)

        webp_io = io.BytesIO()
        rgba.save(webp_io, format="WEBP", lossless=True)
        cropped, _w, _h, _r = crop_ratio(webp_io.getvalue(), "1:1")
        self.assertEqual(cropped[:4], b"RIFF")
        low, high = self._alpha_extrema(cropped)
        self.assertEqual(low, 0)
        self.assertEqual(high, 255)

        jpeg, _w, _h, _r = crop_ratio(png_io.getvalue(), "1:1", jpeg=True)
        self.assertTrue(jpeg.startswith(b"\xff\xd8"))
        self.assertEqual(Image.open(io.BytesIO(jpeg)).mode, "RGB")

    def test_sixteen_bit_gray_crop_keeps_mid_tone(self) -> None:
        image = Image.new("I;16", (1400, 1400), 20000)
        out = io.BytesIO()
        image.save(out, format="PNG")
        cropped, _w, _h, _r = crop_ratio(out.getvalue(), "1:1")
        opened = Image.open(io.BytesIO(cropped))
        sample = opened.convert("L").getpixel((20, 20))
        self.assertNotEqual(sample, 255)
        self.assertGreaterEqual(sample, 70)
        self.assertLessEqual(sample, 86)


if __name__ == "__main__":
    unittest.main()
