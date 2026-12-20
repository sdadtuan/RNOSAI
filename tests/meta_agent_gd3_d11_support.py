"""Shared fixtures for the GĐ3 D11 draft-campaign tests (in memory: MetaDraftMock, FakeClock, a temporary upload
root, a write token generated in the test process). No DB, no network, no model, no real Meta."""
from __future__ import annotations

import os
import secrets
import shutil
import tempfile
import uuid
from typing import Any
from unittest import mock as umock

from ptt_meta.agent_flags import kill_k0_engaged
from ptt_meta.audit_stub import ListAuditSink, get_audit_sink, set_audit_sink
from ptt_meta.draft_campaigns import MAX_BYTES_ENV, ROOT_ENV, MemoryDraftData
from ptt_meta.meta_draft_mock import MetaDraftMock
from ptt_meta.preflight import TrustedConfig
from ptt_meta.write_gateway import WriteQuotaGate
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, TENANT, D7Base

DRAFT = "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED"
PREFLIGHT = "PTT_META_AGENT_PREFLIGHT_ENABLED"
ROTATION = "PTT_META_AGENT_TOKEN_ROTATION_ENABLED"
TOKEN_REF = "PTT_D11_TEST_WRITE_TOKEN"
CREATIVE = "d1100000-0000-4000-8000-0000000000c1"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
LANDING = "https://shop.example.vn/khuyen-mai"


def probe(url: str = LANDING, **kw: Any) -> dict[str, Any]:
    base = {"url": url, "measured_at": "2026-12-19T05:55:00+00:00", "elapsed_seconds": 1.2, "http_status": 200,
            "redirect_hosts": [], "body_text": "khuyến mãi giày chạy bộ"}
    base.update(kw)
    return base


def spec(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "idempotency_key": kw.pop("key", "draft-1"), "client_id": CLIENT, "external_account_id": ACT,
        "template_id": "re_traffic_warm", "campaign_name": "D11 nháp", "adset_name": "D11 adset", "ad_name": "D11 ad",
        "daily_budget": 200000, "creative_submission_id": CREATIVE, "countries": ["VN"], "age_min": 18,
        "age_max": 45, "landing_url": LANDING, "primary_text": "Giày chạy bộ khuyến mãi", "headline": "Giảm giá",
        "keywords": ["giày"], "landing_probe": probe(),
    }
    base.update(kw)
    return base


def trusted(**kw: Any) -> TrustedConfig:
    base: dict[str, Any] = {"loaded": True, "dictionary": [{"term": "chữa khỏi", "severity": "BLOCK"}],
                            "industry": "retail", "restricted_industries": ["pharma"], "sac_categories": [],
                            "advertiser_country": "VN", "allowed_locations": ["VN"],
                            "allowed_domains": ["example.vn"], "client_loaded": True}
    base.update(kw)
    return TrustedConfig(**base)


class DraftBase(D7Base):
    def setUp(self) -> None:
        super().setUp()
        self.token = "FAKE-" + secrets.token_hex(16)
        self.root = tempfile.mkdtemp(prefix="d11-upload-")
        self.addCleanup(shutil.rmtree, self.root, True)
        with open(os.path.join(self.root, "ok.png"), "wb") as handle:
            handle.write(PNG)
        self.env.update({DRAFT: "1", ROTATION: "1", "PTT_META_CAMPAIGN_WRITE_PILOT": "1", TOKEN_REF: self.token,
                         ROOT_ENV: self.root, MAX_BYTES_ENV: "4096"})
        patcher = umock.patch.dict(os.environ, {PREFLIGHT: "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.fake = MetaDraftMock(clock=self.clock, kill_k0=lambda: kill_k0_engaged(self.env))
        self.gate = WriteQuotaGate(transport=self.fake, clock=self.clock, environ=self.env,
                                   default_access_tier="limited")
        self.data = MemoryDraftData()
        self.data.accounts[(TENANT, CLIENT, ACT)] = {
            "id": str(uuid.uuid4()), "tenant_id": TENANT, "client_id": CLIENT, "external_account_id": ACT,
            "currency": "VND", "timezone_name": "Asia/Ho_Chi_Minh", "status": "active",
            "token_scopes": ["ads_read", "ads_management"], "credential_ref": TOKEN_REF, "meta": {},
            "access_token_encrypted": None, "token_status": "active"}
        self.data.creatives[(TENANT, CLIENT, CREATIVE)] = {"id": CREATIVE, "client_id": CLIENT, "status": "approved",
                                                          "title": "Banner", "asset_url": "ok.png",
                                                          "asset_type": "image"}
        self.data.trusted_configs[(TENANT, CLIENT)] = trusted()
        self.sink = ListAuditSink()
        previous = get_audit_sink()
        set_audit_sink(self.sink)
        self.addCleanup(set_audit_sink, previous)

    def audit_actions(self) -> list[str]:
        return [e.action for e in self.sink.events]

    def assert_no_token(self) -> None:
        text = repr([(e.action, e.before, e.after) for e in self.sink.events]) + repr(self.store.rows) + \
            repr(self.store.items) + repr(self.gate.calls)
        self.assertNotIn(self.token, text)
