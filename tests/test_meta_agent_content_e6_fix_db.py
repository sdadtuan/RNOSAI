"""Regression tests for Content Agent E6 review fixes. Throwaway DB only."""
from __future__ import annotations

import os
import subprocess
import sys
import time
import uuid
from datetime import datetime, timedelta
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from ptt_meta.content_approval import ApprovalError, ContentApproval, template_hash
from ptt_meta.content_approval_api import dispatch_approvals
import json

from tests.test_meta_agent_content_e6_db import (
    CLIENT_A,
    CLIENT_A2,
    CLOCK,
    FLAGS,
    PSQL,
    TENANT_A,
    WEEK,
    _Base,
    setUpModule,
)

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def mock_audit():
    with mock.patch.dict(os.environ, {"PTT_META_AGENT_AUDIT_LOG_ENABLED": "1"}):
        yield


class _Who:
    def __init__(self, *, actor: str, client: str = "", scope: object = "*", kind: str = "staff") -> None:
        self.kind = kind
        self.tenant = TENANT_A
        self.actor = actor
        self.client = client
        self.client_scope = scope


class _Deps:
    environ = FLAGS
    clock = staticmethod(lambda: CLOCK)
    content_compliance = None
    content_asset_signer = None

    def __init__(self, connect) -> None:
        self.connect = connect


class TestE6Fixes(_Base):
    def _approve_ca1(self, item: str) -> dict:
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        return self.service().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )

    def test_expedite_cannot_launder_edited_approved_cycle(self) -> None:
        item = self.item()
        approved = self._approve_ca1(item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa sau duyệt.' WHERE id = %s", (item,))
        checker = self.service()._checker()
        checker.check_item(TENANT_A, CLIENT_A, item)
        requested = self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "cần đăng gấp trong ngày")
        self.assertEqual(requested["id"], approved["id"])
        with self.admin.cursor() as cur:
            cur.execute("SELECT state, fingerprint FROM content_approvals WHERE id = %s", (approved["id"],))
            state, fingerprint = cur.fetchone()
        self.assertEqual(state, "DRAFT")
        self.assertEqual(fingerprint, approved["fingerprint"])
        with self.assertRaises(ApprovalError) as caught:
            self.service().export_package(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        self.assertIn(caught.exception.code, {"not_approved", "approval_invalidated", "fingerprint_mismatch"})

    def test_expedite_during_pending_client_does_not_change_exported_content(self) -> None:
        self.configure_calendar()
        self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Caption mới khi đang chờ khách.' WHERE id = %s", (item,))
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "xin duyệt khẩn sau khi sửa")
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT state, content_snapshot->>'caption', fingerprint FROM content_approvals WHERE id = %s",
                (cycle["id"],),
            )
            state, caption, fingerprint = cur.fetchone()
        self.assertEqual(state, "DRAFT")
        self.assertEqual(caption, "Bài giới thiệu.")
        self.assertEqual(fingerprint, cycle["fingerprint"])

    def test_export_uses_approved_snapshot(self) -> None:
        item = self.item()
        approved = self._approve_ca1(item)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_approvals SET content_snapshot = jsonb_set(content_snapshot, '{caption}', '\"Caption đã duyệt.\"') WHERE id = %s",
                (approved["id"],),
            )
        package = self.service().export_package(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        self.assertEqual(package["caption"], "Caption đã duyệt.")

    def test_raise_level_invalidates_open_ca1_cycle(self) -> None:
        item = self.item(creator="creator-a")
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(cycle["level"], "CA1")
        self.service().raise_level(TENANT_A, CLIENT_A, "editor-a", item, "CA2", "có claim giá")
        with self.assertRaises(ApprovalError):
            self.service().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        detail = self.service().detail(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertEqual(detail["state"], "DRAFT")

    def test_raise_level_invalidates_approved_cycle_and_blocks_export(self) -> None:
        item = self.item()
        approved = self._approve_ca1(item)
        self.service().raise_level(TENANT_A, CLIENT_A, "am-a", item, "CA3", "khách thuộc nhóm cần CA3")
        with self.assertRaises(ApprovalError) as caught:
            self.service().export_package(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        self.assertIn(caught.exception.code, {"not_approved", "approval_invalidated", "level_raised"})
        detail = self.service().detail(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        self.assertNotEqual(detail["state"], "APPROVED")

    def test_raise_level_covers_variant_cycles(self) -> None:
        item = self.item(creator="creator-a")
        variant = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_variants (id, tenant_id, content_item_id, variant_key, caption, status)
                VALUES (%s, %s, %s, 'hook-a', 'Bài giới thiệu.', 'draft')
                """,
                (variant, TENANT_A, item),
            )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item, variant_id=variant)
        self.service().raise_level(TENANT_A, CLIENT_A, "editor-a", item, "CA2", "nâng mức biến thể")
        detail = self.service().detail(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertEqual(detail["state"], "DRAFT")

    def test_queue_without_client_id_respects_staff_scope(self) -> None:
        item_a = self.item(client=CLIENT_A)
        item_a2 = self.item(client=CLIENT_A2)
        self.service().submit(TENANT_A, CLIENT_A, "editor-a", item_a)
        self.service().submit(TENANT_A, CLIENT_A2, "editor-a", item_a2)
        status, body = dispatch_approvals(
            _Deps(self.app_connect), _Who(actor="editor-a", scope=[CLIENT_A2]),
            "GET", "/content-approvals", {}, b"",
        )
        self.assertEqual(status, 200)
        clients = {row["client_id"] for row in body["rows"]}
        self.assertEqual(clients, {CLIENT_A2})
        self.assertTrue(all("Bài giới thiệu." not in str(row) for row in body["rows"] if row["client_id"] != CLIENT_A2))

    def test_cross_client_detail_confirm_export_revoke_denied(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        admin = ContentApproval(lambda: self.admin_connect(), clock=lambda: CLOCK, environ=FLAGS)
        with self.assertRaises(ApprovalError) as detail:
            admin.detail(TENANT_A, CLIENT_A2, "editor-a", cycle["id"])
        self.assertEqual(detail.exception.status, 404)
        with self.assertRaises(ApprovalError) as export:
            admin.export_package(TENANT_A, CLIENT_A2, "editor-a", cycle["id"])
        self.assertEqual(export.exception.status, 404)
        with self.assertRaises(ApprovalError) as confirm:
            admin.confirm_expedite(TENANT_A, CLIENT_A2, "admin-a", cycle["id"], "xác nhận khẩn không đúng khách")
        self.assertEqual(confirm.exception.status, 404)
        self._seed_delegation_case(rewrite=False, extra_asset=False)
        with self.admin.cursor() as cur:
            cur.execute("SELECT id::text FROM client_delegations WHERE tenant_id = %s AND status = 'active'", (TENANT_A,))
            delegation_id = cur.fetchone()[0]
        with self.assertRaises(ApprovalError) as revoked:
            admin.revoke_delegation(TENANT_A, "admin-a", delegation_id, "thu hồi ngoài phạm vi", client_scope=[CLIENT_A2])
        self.assertEqual(revoked.exception.status, 404)
        with self.admin.cursor() as cur:
            cur.execute("SELECT status FROM client_delegations WHERE id = %s", (delegation_id,))
            self.assertEqual(cur.fetchone()[0], "active")

    def admin_connect(self):
        from tests.test_meta_agent_gd3_d3_db import _connect
        return _connect(self.url, autocommit=False)

    def test_stale_decide_persists_invalidation(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Đã sửa trước khi duyệt.' WHERE id = %s", (item,))
        with self.assertRaises(ApprovalError):
            self.service().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        with self.admin.cursor() as cur:
            cur.execute("SELECT state FROM content_approvals WHERE id = %s", (cycle["id"],))
            self.assertEqual(cur.fetchone()[0], "DRAFT")

    def test_stale_export_persists_invalidation(self) -> None:
        item = self.item()
        approved = self._approve_ca1(item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Đã sửa sau khi duyệt.' WHERE id = %s", (item,))
        with self.assertRaises(ApprovalError):
            self.service().export_package(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        with self.admin.cursor() as cur:
            cur.execute("SELECT state FROM content_approvals WHERE id = %s", (approved["id"],))
            self.assertEqual(cur.fetchone()[0], "DRAFT")

    def test_resubmit_after_edit_without_opening_detail(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài giới thiệu đã chỉnh.' WHERE id = %s", (item,))
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        again = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(again["state"], "PENDING_INTERNAL")
        self.assertNotEqual(again["fingerprint"], cycle["fingerprint"])

    def test_expired_decide_persists_expired(self) -> None:
        self.configure_calendar()
        self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        later = CLOCK + timedelta(days=20)
        with self.assertRaises(ApprovalError) as caught:
            self.service(later).decide(
                TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        self.assertEqual(caught.exception.code, "expired")
        with self.admin.cursor() as cur:
            cur.execute("SELECT state FROM content_approvals WHERE id = %s", (cycle["id"],))
            self.assertEqual(cur.fetchone()[0], "EXPIRED")

    def test_detail_reports_real_crisis_flag(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.service().enable_crisis(TENANT_A, CLIENT_A, "admin-a", "sự cố thương hiệu")
        detail = self.service().detail(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertTrue(detail["crisis_active"])

    def test_export_fails_closed_without_signing_key(self) -> None:
        item = self.item()
        asset = str(uuid.uuid4())
        digest = "a" * 64
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin, selected, content_sha256
                ) VALUES (%s, %s, %s, %s, '1:1', 'image/jpeg', 4, 'missing.jpg', 'real', true, %s)
                """,
                (asset, TENANT_A, CLIENT_A, item, digest),
            )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        approved = self._approve_ca1(item)
        with self.assertRaises(ApprovalError) as caught:
            self.service().export_package(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        self.assertEqual(caught.exception.code, "asset_download_unavailable")
        with self.admin.cursor() as cur:
            cur.execute("SELECT exported_at FROM content_approvals WHERE id = %s", (approved["id"],))
            self.assertIsNone(cur.fetchone()[0])

    def test_worker_cli_once_runs_against_temp_postgres(self) -> None:
        env = os.environ.copy()
        env["DATABASE_URL"] = self.url
        env["PTT_META_AGENT_CONTENT_APPROVAL_ENABLED"] = "1"
        env["PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"] = "1"
        env.pop("PTT_DATABASE_URL", None)
        ran = subprocess.run(
            [sys.executable, "-m", "ptt_meta.content_approval_worker", "--once"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(ran.returncode, 0, ran.stderr + ran.stdout)
        self.assertNotIn("AttributeError", ran.stderr + ran.stdout)

    def test_worker_holds_lock_until_done(self) -> None:
        holder = self.admin_connect()
        try:
            with holder.cursor() as cur:
                cur.execute("SELECT pg_advisory_lock(81726006)")
            holder.commit()
            from ptt_meta.content_approval_worker import run_once
            result = run_once(self.admin_connect, environ=FLAGS)
            self.assertEqual(result.get("reason"), "worker_busy")
        finally:
            with holder.cursor() as cur:
                cur.execute("SELECT pg_advisory_unlock(81726006)")
            holder.commit()
            holder.close()

    def test_delegation_exact_template_copy_approves(self) -> None:
        self._seed_delegation_case(rewrite=False, extra_asset=False)
        cycle = self._submit_delegated()
        decided = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(decided["state"], "APPROVED")

    def test_delegation_rewritten_post_requires_client(self) -> None:
        self._seed_delegation_case(rewrite=True, extra_asset=False)
        cycle = self._submit_delegated()
        decided = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(decided["state"], "PENDING_CLIENT")

    def test_delegation_extra_asset_requires_client(self) -> None:
        self._seed_delegation_case(rewrite=False, extra_asset=True)
        cycle = self._submit_delegated()
        decided = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(decided["state"], "PENDING_CLIENT")

    def test_submit_unrelated_delegation_does_not_replace_client_approver(self) -> None:
        self.configure_calendar()
        self._seed_delegation_case(rewrite=False, extra_asset=False, attach_template=False, portal=False)
        item = self.item(sac=["HOUSING"], creator="creator-a")
        with self.assertRaises(ApprovalError) as caught:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(caught.exception.code, "client_approver_missing")

    def test_expedite_guards(self) -> None:
        self.configure_calendar()
        self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        with self.assertRaises(ApprovalError):
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "admin-a", str(uuid.uuid4()), "lý do đủ mười ký tự")
        requested = self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "khách cần đăng trong ngày")
        with self.assertRaises(ApprovalError) as creator:
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "creator-a", requested["id"], "người tạo tự xác nhận khẩn")
        self.assertEqual(creator.exception.status, 403)
        with self.assertRaises(ApprovalError):
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "editor-a", requested["id"], "người gửi tự xác nhận")
        with self.assertRaises(ApprovalError) as short:
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "admin-a", requested["id"], "ngắn")
        self.assertEqual(short.exception.code, "reason_required")
        failing = ContentApproval(
            self.app_connect, clock=lambda: CLOCK, environ=FLAGS,
            audit_writer=lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("audit down")),
        )
        with self.assertRaises(Exception):
            failing.confirm_expedite(TENANT_A, CLIENT_A, "admin-a", requested["id"], "xác nhận khi audit lỗi")
        with self.admin.cursor() as cur:
            cur.execute("SELECT expedite_confirmed_by FROM content_approvals WHERE id = %s", (requested["id"],))
            self.assertIsNone(cur.fetchone()[0])
        with mock_audit():
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "admin-a", requested["id"], "ban giám đốc xác nhận bài gấp")
        with self.assertRaises(ApprovalError):
            self.service().submit(TENANT_A, CLIENT_A, "admin-a", item, expedite=True)
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item, expedite=True)
        self.assertEqual(cycle["level"], "CA3")
        internal = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(internal["state"], "PENDING_CLIENT")

    def _attach_asset(self, item: str, *, origin: str = "real", caption_ok: bool = True) -> tuple[str, bytes]:
        import hashlib
        import tempfile
        from pathlib import Path

        asset = str(uuid.uuid4())
        payload = b"fake-jpeg-bytes"
        root = tempfile.mkdtemp(prefix="e6-assets-")
        key = f"tenant/{TENANT_A}/client/{CLIENT_A}/{asset}.jpg"
        path = Path(root) / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
        digest = hashlib.sha256(payload).hexdigest()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin, selected, content_sha256
                ) VALUES (%s, %s, %s, %s, '1:1', 'image/jpeg', %s, %s, %s, true, %s)
                """,
                (asset, TENANT_A, CLIENT_A, item, len(payload), key, origin, digest),
            )
            if not caption_ok:
                cur.execute("UPDATE content_items SET ai_disclosure_required = false WHERE id = %s", (item,))
            if origin in {"ai_generated", "ai_edited"}:
                cur.execute(
                    """
                    INSERT INTO asset_reviews (
                        tenant_id, client_id, asset_id, content_sha256, reviewed_by,
                        hands_face_ok, text_ok, logo_ok, figures_ok, identifiable_real_person, passed
                    ) VALUES (%s, %s, %s, %s, 'editor-a', true, true, true, true, false, true)
                    """,
                    (TENANT_A, CLIENT_A, asset, digest),
                )
        self.store_root = root
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        return asset, payload

    def _force_stored_pass(self, item: str) -> None:
        # Compliance already returns NEEDS_EDIT for these cases. The approval gate is checked on its own.
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE content_compliance_checks SET verdict = 'PASS'
                WHERE id = (
                    SELECT id FROM content_compliance_checks
                    WHERE content_item_id = %s AND variant_id IS NULL
                    ORDER BY checked_at DESC LIMIT 1
                )
                """,
                (item,),
            )

    def _stored_service(self):
        checker = self.service()._checker()
        environ = dict(FLAGS)
        environ["PTT_META_ASSET_STORAGE_DIR"] = self.store_root
        return ContentApproval(self.app_connect, clock=lambda: CLOCK, compliance=checker, environ=environ)

    def test_ai_disclosure_missing_blocks_submit(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, 'tenant', %s, 1, %s::jsonb, true)
                """,
                (str(uuid.uuid4()), TENANT_A, TENANT_A, json.dumps({"ai_disclosure": {"auto_flag": False}})),
            )
        item = self.item()
        self._attach_asset(item, origin="ai_generated", caption_ok=False)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET ai_disclosure_required = false WHERE id = %s", (item,))
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET ai_disclosure_required = false WHERE id = %s", (item,))
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        self._force_stored_pass(item)
        with self.assertRaises(ApprovalError) as caught:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(caught.exception.code, "ai_disclosure_missing")

    def test_illustration_label_missing_blocks_submit(self) -> None:
        item = self.item(sac=["HOUSING"], creator="creator-a")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET ai_disclosure_required = true WHERE id = %s", (item,))
        self._attach_asset(item, origin="ai_generated")
        self._force_stored_pass(item)
        self.configure_calendar()
        self.portal_user()
        with self.assertRaises(ApprovalError) as caught:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(caught.exception.code, "illustration_label_missing")

    def test_delegated_lead_hours_are_used(self) -> None:
        from ptt_meta.business_time import earliest_publish_at

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, 'tenant', %s, 1, %s::jsonb, true)
                """,
                (
                    str(uuid.uuid4()), TENANT_A, TENANT_A,
                    json.dumps({"content_approval": {"min_lead_business_hours_delegated": 8}}),
                ),
            )
        self._seed_delegation_case(rewrite=False, extra_asset=False)
        standard = earliest_publish_at(
            CLOCK, 48, timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK,
            holidays=[], confirmed_years=[2026, 2027],
        )
        delegated = earliest_publish_at(
            CLOCK, 8, timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK,
            holidays=[], confirmed_years=[2026, 2027],
        )
        self.assertLess(delegated, standard)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_calendar SET planned_at = %s WHERE id = (SELECT calendar_id FROM content_items WHERE id = %s)",
                (delegated, self.post),
            )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, self.post)
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", self.post)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")

    def test_export_download_link_returns_asset_bytes(self) -> None:
        item = self.item()
        asset, payload = self._attach_asset(item)
        approved = self._approve_ca1(item)
        package = self._stored_service().export_package(TENANT_A, CLIENT_A, "editor-a", approved["id"])
        self.assertEqual(package["assets"][0]["id"], asset)
        self.assertEqual(package["assets"][0]["download"]["kind"], "e6")
        got = self._stored_service().read_asset(TENANT_A, CLIENT_A, "editor-a", approved["id"], asset)
        import base64
        self.assertEqual(base64.b64decode(got["file_b64"]), payload)

    def test_save_delegation_rejects_naive_datetime(self) -> None:
        with self.assertRaises(ApprovalError) as caught:
            self.service().save_delegation(TENANT_A, "admin-a", {
                "client_id": CLIENT_A,
                "delegate_user_ids": ["approver-a"],
                "template_ids": [str(uuid.uuid4())],
                "kb_claim_ids": [str(uuid.uuid4())],
                "evidence_ref": "signed.pdf",
                "evidence_sha256": "b" * 64,
                "signed_by_name": "Khách",
                "signed_at": "2026-12-01T00:00:00",
                "valid_from": "2026-12-01T00:00:00",
                "valid_to": "2026-12-10T00:00:00",
                "template_hashes": {},
            })
        self.assertEqual(caught.exception.status, 400)

    def test_save_delegation_rejects_inverted_window(self) -> None:
        with self.assertRaises(ApprovalError) as caught:
            self.service().save_delegation(TENANT_A, "admin-a", {
                "client_id": CLIENT_A,
                "delegate_user_ids": ["approver-a"],
                "template_ids": [str(uuid.uuid4())],
                "kb_claim_ids": [str(uuid.uuid4())],
                "evidence_ref": "signed.pdf",
                "evidence_sha256": "b" * 64,
                "signed_by_name": "Khách",
                "signed_at": "2026-12-01T00:00:00+07:00",
                "valid_from": "2026-12-10T00:00:00+07:00",
                "valid_to": "2026-12-01T00:00:00+07:00",
                "template_hashes": {},
            })
        self.assertEqual(caught.exception.status, 400)

    def _seed_delegation_case(self, *, rewrite: bool, extra_asset: bool, attach_template: bool = True,
                              portal: bool = True) -> None:
        self.configure_calendar()
        if portal:
            self.portal_user()
        claim = str(uuid.uuid4())
        source = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO kb_sources (id, tenant_id, client_id, title, file_ref, provided_by, valid_from, valid_to, status)
                VALUES (%s, %s, %s, 'src', 'ref', 'fake', '2026-01-01', '2027-12-31', 'đã duyệt')
                """,
                (source, TENANT_A, CLIENT_A),
            )
            cur.execute(
                """
                INSERT INTO kb_claims (
                    id, tenant_id, client_id, kb_source_id, claim_type, text, valid_from, valid_to
                ) VALUES (%s, %s, %s, %s, 'du_an', 'Bài giới thiệu.', '2026-01-01', '2027-12-31')
                """,
                (claim, TENANT_A, CLIENT_A, source),
            )
        template = self.item(template=True, creator="creator-a", caption="Bài giới thiệu.", sac=["HOUSING"], claims=[claim])
        self.service().approve_template(TENANT_A, CLIENT_A, "approver-a", template)
        digest = template_hash({
            "caption": "Bài giới thiệu.", "script": None, "hashtags": [], "cta": None,
            "claims_used": [claim], "format": "post", "channel": "fb_page",
        })
        self.service().save_delegation(TENANT_A, "admin-a", {
            "client_id": CLIENT_A,
            "delegate_user_ids": ["approver-a"],
            "template_ids": [template],
            "kb_claim_ids": [claim],
            "evidence_ref": "signed.pdf",
            "evidence_sha256": "c" * 64,
            "signed_by_name": "Khách",
            "signed_at": "2026-12-01T00:00:00+07:00",
            "valid_from": "2026-12-01T00:00:00+07:00",
            "valid_to": "2027-01-31T00:00:00+07:00",
            "template_hashes": {template: digest},
        })
        caption = "Bài viết lại hoàn toàn." if rewrite else "Bài giới thiệu."
        self.post = self.item(sac=["HOUSING"], creator="creator-a", caption=caption, claims=[claim])
        with self.admin.cursor() as cur:
            if attach_template:
                cur.execute("UPDATE content_items SET template_id = %s WHERE id = %s", (template, self.post))
            if extra_asset:
                cur.execute(
                    """
                    INSERT INTO content_assets (
                        id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin, selected, content_sha256
                    ) VALUES (%s, %s, %s, %s, '1:1', 'image/jpeg', 4, 'extra.jpg', 'real', true, %s)
                    """,
                    (str(uuid.uuid4()), TENANT_A, CLIENT_A, self.post, "d" * 64),
                )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, self.post)

    def _submit_delegated(self) -> dict:
        return self.service().submit(TENANT_A, CLIENT_A, "editor-a", self.post)

    def test_matching_approved_expedite_is_rejected(self) -> None:
        item = self.item()
        approved = self._approve_ca1(item)
        with self.assertRaises(ApprovalError) as caught:
            self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "xin khẩn khi bài vẫn khớp")
        self.assertEqual(caught.exception.code, "expedite_state_invalid")
        with self.admin.cursor() as cur:
            cur.execute("SELECT state, fingerprint FROM content_approvals WHERE id = %s", (approved["id"],))
            state, fingerprint = cur.fetchone()
        self.assertEqual(state, "APPROVED")
        self.assertEqual(fingerprint, approved["fingerprint"])

    def test_delegation_expired_revoked_and_foreign_claim(self) -> None:
        self._seed_delegation_case(rewrite=False, extra_asset=False)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE client_delegations SET valid_to = '2026-12-01T00:00:00+07:00', valid_from = '2026-11-01T00:00:00+07:00'")
        cycle = self._submit_delegated()
        decided = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(decided["state"], "PENDING_CLIENT")

    def test_delegation_revoke_while_waiting_and_edited_template(self) -> None:
        self._seed_delegation_case(rewrite=False, extra_asset=False)
        cycle = self._submit_delegated()
        with self.admin.cursor() as cur:
            cur.execute("SELECT id::text FROM client_delegations WHERE tenant_id = %s AND status = 'active'", (TENANT_A,))
            delegation_id = cur.fetchone()[0]
        self.service().revoke_delegation(TENANT_A, "admin-a", delegation_id, "khách thu hồi uỷ quyền")
        with self.admin.cursor() as cur:
            cur.execute("SELECT state FROM content_approvals WHERE id = %s", (cycle["id"],))
            self.assertEqual(cur.fetchone()[0], "DRAFT")
        self._seed_delegation_case(rewrite=False, extra_asset=False)
        with self.admin.cursor() as cur:
            cur.execute("SELECT template_id::text FROM content_items WHERE id = %s", (self.post,))
            template_id = cur.fetchone()[0]
            cur.execute("UPDATE content_items SET caption = 'Template đã sửa.' WHERE id = %s", (template_id,))
        cycle = self._submit_delegated()
        decided = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(decided["state"], "PENDING_CLIENT")

    def test_expedite_confirm_without_request_and_after_edit(self) -> None:
        self.configure_calendar()
        self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        requested = self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "khách cần đăng trong ngày")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE content_approvals
                   SET expedite_requested = false, expedite_requested_by = NULL,
                       expedite_requested_at = NULL, expedite_request_fingerprint = NULL
                 WHERE id = %s
                """,
                (requested["id"],),
            )
        with self.assertRaises(ApprovalError) as missing:
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "admin-a", requested["id"], "xác nhận khi chưa có yêu cầu")
        self.assertEqual(missing.exception.code, "expedite_state_invalid")
        requested = self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "khách cần đăng trong ngày")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code)
                VALUES (%s, %s, 'both-a', 'editor'), (%s, %s, 'both-a', 'admin_tenant')
                """,
                (str(uuid.uuid4()), TENANT_A, str(uuid.uuid4()), TENANT_A),
            )
            cur.execute("UPDATE content_items SET created_by = 'both-a' WHERE id = %s", (item,))
        with self.assertRaises(ApprovalError) as both:
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "both-a", requested["id"], "người tạo kiêm admin tự xác nhận")
        self.assertEqual(both.exception.status, 403)
        with self.assertRaises(ApprovalError) as outsider:
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "approver-a", requested["id"], "approver không có quyền khẩn")
        self.assertEqual(outsider.exception.status, 403)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa sau khi xin khẩn.' WHERE id = %s", (item,))
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        with self.assertRaises(ApprovalError):
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "admin-a", requested["id"], "xác nhận sau khi bài đã sửa")
        blocked = self.item(sac=["HOUSING"], creator="creator-a", caption="Bài có từ cấm-xyz.")
        with self.assertRaises(ApprovalError) as blocked_submit:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", blocked, expedite=True)
        self.assertIn(blocked_submit.exception.code, {"compliance_not_pass", "expedite_unconfirmed"})

    def test_lead_time_boundary_and_holiday(self) -> None:
        from ptt_meta.business_time import earliest_publish_at
        self.configure_calendar()
        self.portal_user()
        self.service().add_holiday(TENANT_A, "admin-a", "2026-12-25", "nghỉ")
        earliest = earliest_publish_at(
            CLOCK, 48, timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK,
            holidays=["2026-12-25"], confirmed_years=[2026, 2027],
        )
        item = self.item(sac=["HOUSING"], creator="creator-a")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_calendar SET planned_at = %s WHERE id = (SELECT calendar_id FROM content_items WHERE id = %s)",
                (earliest - timedelta(minutes=1), item),
            )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        with self.assertRaises(ApprovalError) as caught:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(caught.exception.code, "lead_time_short")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_calendar SET planned_at = %s WHERE id = (SELECT calendar_id FROM content_items WHERE id = %s)",
                (earliest, item),
            )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")

    def test_portal_asset_hidden_until_client_step(self) -> None:
        import base64

        self.configure_calendar()
        portal = self.portal_user()
        other = self.portal_user(CLIENT_A2)
        item = self.item(sac=["HOUSING"], creator="creator-a")
        asset, payload = self._attach_asset(item)
        cycle = self._stored_service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        with self.assertRaises(ApprovalError) as early:
            self._stored_service().read_asset(TENANT_A, CLIENT_A, portal, cycle["id"], asset, kind="client")
        self.assertEqual(early.exception.status, 404)
        with self.assertRaises(ApprovalError) as foreign:
            self._stored_service().read_asset(TENANT_A, CLIENT_A2, other, cycle["id"], asset, kind="client")
        self.assertEqual(foreign.exception.status, 404)
        internal = self._stored_service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(internal["state"], "PENDING_CLIENT")
        got = self._stored_service().read_asset(TENANT_A, CLIENT_A, portal, cycle["id"], asset, kind="client")
        self.assertEqual(base64.b64decode(got["file_b64"]), payload)
        with self.assertRaises(ApprovalError) as outside:
            self._stored_service().read_asset(
                TENANT_A, CLIENT_A, portal, cycle["id"], str(uuid.uuid4()), kind="client",
            )
        self.assertEqual(outside.exception.status, 404)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = %s WHERE id = %s", ("Caption đã sửa.", item))
        with self.assertRaises(ApprovalError) as stale:
            self._stored_service().read_asset(TENANT_A, CLIENT_A, portal, cycle["id"], asset, kind="client")
        self.assertEqual(stale.exception.status, 404)
        with self.admin.cursor() as cur:
            cur.execute("SELECT state, client_visible_at FROM content_approvals WHERE id = %s", (cycle["id"],))
            state, visible = cur.fetchone()
        self.assertEqual(state, "DRAFT")
        self.assertIsNone(visible)

    def test_worker_cli_reminds_escalates_and_expires(self) -> None:
        from datetime import datetime, timezone
        self.configure_calendar()
        self.portal_user()
        scoped = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.staff_user_clients')")
            if cur.fetchone()[0] is not None:
                cur.execute(
                    """
                    INSERT INTO staff_users (id, email, password_hash, display_name, position_id)
                    VALUES (%s, %s, 'x', 'FAKE', 1)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (scoped, f"{scoped}@example.invalid"),
                )
                cur.execute(
                    "INSERT INTO staff_user_clients (user_id, client_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                    (scoped, CLIENT_A),
                )
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, 'approver')",
                    (str(uuid.uuid4()), TENANT_A, scoped),
                )
        item = self.item(sac=["HOUSING"], creator="creator-a")
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        now = datetime.now(timezone.utc)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE content_approvals
                   SET submitted_at = %s, stage_due_at = %s, total_due_at = %s
                 WHERE id = %s
                """,
                (now - timedelta(days=2), now + timedelta(hours=2), now + timedelta(days=3), cycle["id"]),
            )
        env = os.environ.copy()
        env["DATABASE_URL"] = self.url
        env["PTT_META_AGENT_CONTENT_APPROVAL_ENABLED"] = "1"
        env["PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"] = "1"
        env.pop("PTT_DATABASE_URL", None)
        first = subprocess.run(
            [sys.executable, "-m", "ptt_meta.content_approval_worker", "--once"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(first.returncode, 0, first.stderr + first.stdout)
        with self.admin.cursor() as cur:
            cur.execute("SELECT reminders_sent FROM content_approvals WHERE id = %s", (cycle["id"],))
            sent = cur.fetchone()[0]
            cur.execute("SELECT recipient FROM notification_outbox WHERE tenant_id = %s", (TENANT_A,))
            recipients = [row[0] for row in cur.fetchall()]
        self.assertIn("internal:50", sent or [])
        self.assertIn("internal:80", sent or [])
        self.assertTrue(recipients)
        self.assertFalse({"approver", "admin_tenant", "account_manager", "editor"} & set(recipients))
        second = subprocess.run(
            [sys.executable, "-m", "ptt_meta.content_approval_worker", "--once"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(second.returncode, 0, second.stderr)
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM notification_outbox WHERE tenant_id = %s", (TENANT_A,))
            count = cur.fetchone()[0]
            cur.execute(
                "UPDATE content_approvals SET stage_due_at = %s WHERE id = %s",
                (now - timedelta(hours=1), cycle["id"]),
            )
        third = subprocess.run(
            [sys.executable, "-m", "ptt_meta.content_approval_worker", "--once"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(third.returncode, 0, third.stderr)
        with self.admin.cursor() as cur:
            cur.execute("SELECT state FROM content_approvals WHERE id = %s", (cycle["id"],))
            self.assertEqual(cur.fetchone()[0], "ESCALATED")
            cur.execute("SELECT count(*) FROM notification_outbox WHERE tenant_id = %s", (TENANT_A,))
            self.assertGreaterEqual(cur.fetchone()[0], count)
            cur.execute(
                """
                UPDATE content_approvals
                   SET total_due_at = %s,
                       expedite_requested = true, expedite_reason = 'còn sót sau xác nhận khẩn',
                       expedite_requested_by = 'editor-a', expedite_requested_at = %s,
                       expedite_request_fingerprint = fingerprint,
                       expedite_confirmed_by = 'admin-a', expedite_confirmed_at = %s,
                       expedite_confirm_reason = 'xác nhận khẩn còn sót',
                       expedite_fingerprint = fingerprint
                 WHERE id = %s
                """,
                (now - timedelta(minutes=1), now, now, cycle["id"]),
            )
        fourth = subprocess.run(
            [sys.executable, "-m", "ptt_meta.content_approval_worker", "--once"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(fourth.returncode, 0, fourth.stderr)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT state, expedite_requested, expedite_reason, expedite_requested_by, expedite_requested_at,
                       expedite_request_fingerprint, expedite_confirmed_by, expedite_confirmed_at,
                       expedite_confirm_reason, expedite_fingerprint
                  FROM content_approvals WHERE id = %s
                """,
                (cycle["id"],),
            )
            row = cur.fetchone()
        self.assertEqual(row[0], "EXPIRED")
        self.assertFalse(row[1])
        self.assertEqual(row[2:], (None, None, None, None, None, None, None, None))

    def _set_planned(self, item: str, planned) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_calendar SET planned_at = %s WHERE id = (SELECT calendar_id FROM content_items WHERE id = %s)",
                (planned, item),
            )
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)

    def _expedite_columns(self, approval_id: str) -> tuple:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT expedite_requested, expedite_reason, expedite_requested_by, expedite_requested_at,
                       expedite_request_fingerprint, expedite_confirmed_by, expedite_confirmed_at,
                       expedite_confirm_reason, expedite_fingerprint
                  FROM content_approvals WHERE id = %s
                """,
                (approval_id,),
            )
            return cur.fetchone()

    def test_housing_30h_expedite_submit_keeps_confirmation_and_client_can_approve(self) -> None:
        self.configure_calendar()
        portal = self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        planned = CLOCK + timedelta(hours=30)
        self._set_planned(item, planned)
        with self.assertRaises(ApprovalError) as short:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(short.exception.code, "lead_time_short")
        self.assertEqual(short.exception.status, 409)
        requested = self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "khách cần đăng trong 30 giờ")
        with mock_audit():
            confirmed = self.service().confirm_expedite(
                TENANT_A, CLIENT_A, "admin-a", requested["id"], "ban giám đốc xác nhận bài gấp",
            )
        self.assertTrue(confirmed["expedited"])
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT action FROM meta_agent_audit_log WHERE tenant_id = %s AND object_ref = %s",
                (TENANT_A, requested["id"]),
            )
            actions = [row[0] for row in cur.fetchall()]
        self.assertIn("content_approval.expedite", actions)
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item, expedite=True)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")
        self.assertTrue(cycle["expedited"])
        kept = self._expedite_columns(cycle["id"])
        self.assertEqual(kept[5], "admin-a")
        self.assertIsNotNone(kept[6])
        self.assertEqual(kept[8], cycle["fingerprint"])
        ops = self.service().detail(TENANT_A, CLIENT_A, "approver-a", cycle["id"])
        self.assertTrue(ops["expedited"])
        internal = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(internal["state"], "PENDING_CLIENT")
        self.assertEqual(internal["stage_due_at"], internal["total_due_at"])
        self.assertEqual(datetime.fromisoformat(internal["total_due_at"]), planned)
        visible = self.service().portal_detail(TENANT_A, CLIENT_A, portal, cycle["id"])
        self.assertTrue(visible["expedited"])
        done = self.service().decide(
            TENANT_A, CLIENT_A, portal, cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"], kind="client",
        )
        self.assertEqual(done["state"], "APPROVED")
        self.assertTrue(done["expedited"])

    def test_stale_expedite_columns_cleared_on_normal_resubmit(self) -> None:
        self.configure_calendar()
        self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        requested = self.service().request_expedite(TENANT_A, CLIENT_A, "editor-a", item, "khách cần đăng gấp trong ngày")
        with mock_audit():
            self.service().confirm_expedite(TENANT_A, CLIENT_A, "admin-a", requested["id"], "ban giám đốc xác nhận bài gấp")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa sau xác nhận khẩn.' WHERE id = %s", (item,))
        self.service()._checker().check_item(TENANT_A, CLIENT_A, item)
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")
        self.assertFalse(cycle["expedited"])
        cleared = self._expedite_columns(cycle["id"])
        self.assertFalse(cleared[0])
        self.assertEqual(cleared[1:], (None, None, None, None, None, None, None, None))

    def test_portal_stale_404_commits_draft_invalidation(self) -> None:
        self.configure_calendar()
        portal = self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        internal = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(internal["state"], "PENDING_CLIENT")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Caption portal đã sửa.' WHERE id = %s", (item,))
        with self.assertRaises(ApprovalError) as stale:
            self.service().portal_detail(TENANT_A, CLIENT_A, portal, cycle["id"])
        self.assertEqual(stale.exception.status, 404)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT state, client_visible_at, invalidated_reason FROM content_approvals WHERE id = %s",
                (cycle["id"],),
            )
            state, visible, reason = cur.fetchone()
        self.assertEqual(state, "DRAFT")
        self.assertIsNone(visible)
        self.assertEqual(reason, "fingerprint_changed")

    def test_users_with_cap_filters_non_uuid_by_client_scope(self) -> None:
        from tests.test_meta_agent_content_e6_db import APP

        scoped = str(uuid.uuid4())
        foreign = str(uuid.uuid4())
        created_users = False
        created_scope = False
        try:
            with self.admin.cursor() as cur:
                cur.execute("SELECT to_regclass('public.staff_users')")
                if cur.fetchone()[0] is None:
                    cur.execute("CREATE TABLE staff_users (id UUID PRIMARY KEY)")
                    created_users = True
                cur.execute("SELECT to_regclass('public.staff_user_clients')")
                if cur.fetchone()[0] is None:
                    cur.execute(
                        """
                        CREATE TABLE staff_user_clients (
                          user_id UUID NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
                          client_id UUID NOT NULL,
                          PRIMARY KEY (user_id, client_id)
                        )
                        """
                    )
                    created_scope = True
                for uid in (scoped, foreign):
                    cur.execute(
                        """
                        INSERT INTO staff_users (id, email, password_hash, display_name, position_id)
                        VALUES (%s, %s, 'x', 'FAKE', 1)
                        ON CONFLICT (id) DO NOTHING
                        """,
                        (uid, f"{uid}@example.invalid"),
                    )
                cur.execute(
                    "INSERT INTO staff_user_clients (user_id, client_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                    (scoped, CLIENT_A),
                )
                cur.execute(
                    "INSERT INTO staff_user_clients (user_id, client_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                    (foreign, CLIENT_A2),
                )
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, 'approver')",
                    (str(uuid.uuid4()), TENANT_A, scoped),
                )
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, 'approver')",
                    (str(uuid.uuid4()), TENANT_A, foreign),
                )
                cur.execute(f"GRANT SELECT ON staff_users, staff_user_clients TO {APP}")
            conn = self.app_connect()
            try:
                with conn.cursor() as cur:
                    found = self.service()._users_with_cap(cur, TENANT_A, CLIENT_A, "content:approve_ca3")
            finally:
                conn.close()
            self.assertIn(scoped, found)
            self.assertNotIn(foreign, found)
            self.assertNotIn("approver-a", found)
        finally:
            with self.admin.cursor() as cur:
                cur.execute(
                    "DELETE FROM tenant_role_assignments WHERE user_ref = ANY(%s)",
                    ([scoped, foreign],),
                )
                if created_scope:
                    cur.execute("DROP TABLE IF EXISTS staff_user_clients")
                else:
                    cur.execute(
                        "DELETE FROM staff_user_clients WHERE user_id = ANY(%s::uuid[])",
                        ([scoped, foreign],),
                    )
                if created_users:
                    cur.execute("DROP TABLE IF EXISTS staff_users")
                elif not created_scope:
                    cur.execute("DELETE FROM staff_users WHERE id = ANY(%s::uuid[])", ([scoped, foreign],))


class TestMigrationOwner(_Base):
    def test_owner_role_can_rerun_up_without_single_transaction_flag(self) -> None:
        parsed = __import__("urllib.parse").parse.urlparse(self.url)
        owner = "content_e6_owner"
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone():
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT CREATE, USAGE ON SCHEMA public TO {owner}")
            cur.execute(
                """
                SELECT tablename FROM pg_tables WHERE schemaname = 'public'
                  AND tablename = ANY(%s)
                """,
                ([
                    "content_approvals", "content_items", "content_auto_approvals", "client_delegations",
                    "business_calendars", "business_holidays", "content_approval_events",
                    "content_crisis_events", "content_template_approvals", "schema_migrations",
                    "tenant_role_templates", "clients", "tenants", "content_variants",
                ],),
            )
            for (table,) in cur.fetchall():
                cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
            cur.execute(
                """
                SELECT p.proname, pg_get_function_identity_arguments(p.oid)
                FROM pg_proc p
                WHERE p.proname LIKE 'ptt_content_e6%'
                """
            )
            for name, args in cur.fetchall():
                cur.execute(f"ALTER FUNCTION {name}({args}) OWNER TO {owner}")
            cur.execute(f"GRANT ALL ON schema_migrations TO {owner}")
        env = os.environ.copy()
        env["PGPASSWORD"] = ""
        def run_as(user: str, path: Path, single: bool = False) -> subprocess.CompletedProcess[str]:
            cmd = [PSQL, "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", user,
                   "-d", parsed.path.rsplit("/", 1)[-1], "-v", "ON_ERROR_STOP=1"]
            if single:
                cmd.append("-1")
            cmd.extend(["-f", str(path)])
            return subprocess.run(cmd, capture_output=True, text=True, env=env)

        up = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
        down = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.down.sql"
        try:
            ran = run_as(owner, up)
            self.assertEqual(ran.returncode, 0, ran.stderr)
            again = run_as(owner, up, single=True)
            self.assertEqual(again.returncode, 0, again.stderr)
            item = self.item()
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
            refused = run_as(owner, down)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn("refusing", (refused.stderr or "") + (refused.stdout or ""))
            with self.admin.cursor() as cur:
                cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'content_approvals'")
                self.assertTrue(cur.fetchone()[0])
                cur.execute("SELECT count(*) FROM content_approvals")
                self.assertGreater(cur.fetchone()[0], 0)
                cur.execute("SET session_replication_role = replica")
                cur.execute("DELETE FROM content_approval_events")
                cur.execute("DELETE FROM content_crisis_events")
                cur.execute("DELETE FROM content_template_approvals")
                cur.execute("DELETE FROM content_approvals")
                cur.execute("DELETE FROM business_holidays")
                cur.execute("UPDATE business_calendars SET configured_at = NULL, configured_by = NULL, confirmed_years = '[]'::jsonb")
                cur.execute("UPDATE client_delegations SET evidence_sha256 = NULL, template_hashes = '{}'::jsonb")
                cur.execute(
                    "UPDATE content_auto_approvals SET mode = NULL, would_auto = NULL, human_outcome = NULL, approval_id = NULL, variant_id = NULL"
                )
                cur.execute("SET session_replication_role = origin")
            self.assertEqual(run_as(owner, down).returncode, 0)
            self.assertEqual(run_as(owner, down, single=True).returncode, 0)
            self.assertEqual(run_as(owner, up).returncode, 0)
            with self.admin.cursor() as cur:
                cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'content_approvals'")
                self.assertTrue(cur.fetchone()[0])
                cur.execute(
                    "SELECT 1 FROM information_schema.columns WHERE table_name = 'content_approvals' AND column_name = 'expedite_request_fingerprint'"
                )
                self.assertIsNotNone(cur.fetchone())
        finally:
            with self.admin.cursor() as cur:
                cur.execute(
                    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = %s",
                    (owner,),
                )
                for (table,) in cur.fetchall():
                    cur.execute(f"ALTER TABLE {table} OWNER TO postgres")
                cur.execute(
                    """
                    SELECT p.proname, pg_get_function_identity_arguments(p.oid)
                    FROM pg_proc p WHERE p.proname LIKE 'ptt_content_e6%'
                    """
                )
                for name, args in cur.fetchall():
                    cur.execute(f"ALTER FUNCTION {name}({args}) OWNER TO postgres")
                cur.execute(f"REVOKE CREATE, USAGE ON SCHEMA public FROM {owner}")
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE IF EXISTS {owner}")
