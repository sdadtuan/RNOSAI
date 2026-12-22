"""GĐ3 D9 on Postgres: re-encrypt of client_channel_accounts per tenant and channel (legacy RLS), request_rollback
with two workers in a loop, deadline of rollback suggestions / stuck DRAFT rollback CRs, snapshot budget source,
500 calls / 15 days counter, and proof that D9 adds no migration and leaves the schema unchanged.

Runs only when PTT_META_GD3_D9_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, with the project migrations, D1, D2, D3 and docs/qa/gd3-d1/seed-old-crs.sql applied.
Application queries connect as gd3_d9_rls_app (LOGIN NOSUPERUSER NOBYPASSRLS). FAKE keys and tokens only
(tests/fixtures/gd3_d9_token_vectors.json); Meta is MetaWriteMock only.
"""
from __future__ import annotations

import base64
import json
import os
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from unittest import mock as umock
from urllib.parse import urlparse

try:
    import cryptography  # noqa: F401

    HAVE_CRYPTO = True
except ImportError:  # pragma: no cover
    HAVE_CRYPTO = False

from ptt_meta.audit_stub import ListAuditSink, event_payload
from ptt_meta.change_requests import (
    ChangeItem,
    ChangeRequestError,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request
from ptt_meta.cr_rollback import PROPOSAL_GRACE_HOURS, expire_rollback_proposals, request_rollback, run_rollback_pass
from ptt_meta.cr_verify import MockReader, run_checkpoint, verify_after_write
from ptt_meta.executor import execute_change_request
from ptt_meta.full_access_counter import full_access_progress
from ptt_meta.meta_write_mock import FakeClock, MetaWriteMock
from ptt_meta.write_gateway import WriteQuotaGate
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT / "tests/fixtures/gd3_d9_token_vectors.json").read_text(encoding="utf-8"))
RING_ENV = {**FIXTURE["env"], "NODE_ENV": "test"}
VECTORS = {v["name"]: base64.b64decode(v["blob"]) for v in FIXTURE["vectors"]}
REQUIRED_VERSIONS = ("gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "b4-tenant-rbac", "b5-gateway")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "d1000000-0000-4000-8000-0000000000cb"
APP_ROLE = "gd3_d9_rls_app"
APP_RW_TABLES = ("campaign_write_requests", "change_request_items", "meta_cr_object_locks", "meta_workflow_state",
                 "meta_workflow_steps", "meta_workflow_jobs", "meta_workflow_timers",
                 "meta_policy_evaluations")
APP_INSERT_TABLES = ("change_request_approvals", "meta_change_verifications", "meta_policies")
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations", "tenant_role_templates", "tenant_role_assignments",
                 "meta_circuit_breakers", "meta_api_calls", "meta_entity_snapshots")
APP_UPDATE_TABLES = ("client_channel_accounts",)
ENV = {"PTT_META_AGENT_CR_CORE_ENABLED": "1", "PTT_META_AGENT_POLICY_LIVE_ENABLED": "1",
       "PTT_META_AGENT_CR_APPROVAL_ENABLED": "1", "PTT_META_AGENT_EXECUTOR_ENABLED": "1",
       "PTT_META_AGENT_WRITE_GATEWAY_ENABLED": "1", "PTT_META_AGENT_ROLLBACK_ENABLED": "1"}
CR_ONLY = {"PTT_META_AGENT_CR_CORE_ENABLED": "1"}
HCM = "Asia/Ho_Chi_Minh"
DAY = datetime(2026, 1, 1, 7, 0, tzinfo=timezone.utc)
RACE_ROUNDS = 40
NOW = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)


def worse(row: Any, hours: int) -> dict[str, Any]:
    return {"before": {"results_per_day": 100, "results": 50}, "after": {"results_per_day": 40, "results": 50}}


class TestNoD9Migration(unittest.TestCase):
    def test_no_gd3_d9_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d9" in n or "gd3_d9" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D9_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D9_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D9Case(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        with cls.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            if not cur.fetchone()[0]:
                cls.admin.close()
                raise unittest.SkipTest("apply the project migrations first")
            cur.execute("SELECT version FROM schema_migrations WHERE version = ANY(%s)", (list(REQUIRED_VERSIONS),))
            if len(cur.fetchall()) != len(REQUIRED_VERSIONS):
                cls.admin.close()
                raise unittest.SkipTest("apply the gateway, tenant RBAC, D1, D2 and D3 migrations first")
        _run(cls.admin, SEED_SQL)
        cls.schema_before = [s for s in _snapshot(cls.admin) if not s.startswith("rows|")]
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(APP_RW_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, INSERT ON {', '.join(APP_INSERT_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON {', '.join(APP_RO_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, UPDATE ON {', '.join(APP_UPDATE_TABLES)} TO {APP_ROLE}")
            cur.execute("DELETE FROM meta_policies WHERE tenant_id IN (%s, %s) AND scope IN ('platform', 'tenant')",
                        (TENANT_A, TENANT_B))
        cls.run_id = uuid.uuid4().hex[:10]
        with cls.admin.cursor() as cur:
            for name, role in (("m1", "media_buyer"), ("p1", "approver"), ("a1", "admin_tenant")):
                cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                            (str(uuid.uuid4()), TENANT_A, cls.user(name), role))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            tables = (*APP_RW_TABLES, *APP_INSERT_TABLES, *APP_RO_TABLES, *APP_UPDATE_TABLES)
            cur.execute(f"REVOKE ALL ON {', '.join(tables)} FROM {APP_ROLE}")
        cls.admin.close()

    @classmethod
    def user(cls, name: str) -> str:
        return f"d9-{cls.run_id}-{name}"

    def setUp(self) -> None:
        self.clock = FakeClock(DAY)
        self.mock = MetaWriteMock(clock=self.clock)
        self.gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=ENV, default_access_tier="limited")
        self.sink = ListAuditSink()
        patcher = umock.patch.dict(os.environ, {"PTT_META_CAMPAIGN_WRITE_STUB": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def app_conn(self) -> Any:
        conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        self.addCleanup(conn.close)
        return conn

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def repo(self) -> PostgresChangeRequestRepository:
        return PostgresChangeRequestRepository(self.app_connect())

    def key(self, name: str) -> str:
        return f"d9-{self.run_id}-{name}"

    def oid(self, name: str) -> str:
        return self.key(f"obj-{name}")

    def one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def status(self, cr: str) -> str:
        return self.one("SELECT status FROM campaign_write_requests WHERE id = %s", cr)[0]

    def holders(self, name: str) -> list[str]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT cr_id::text FROM meta_cr_object_locks WHERE object_id = %s", (self.oid(name),))
            return [r[0] for r in cur.fetchall()]

    def locks(self, cr: str) -> int:
        return int(self.one("SELECT COUNT(*) FROM meta_cr_object_locks WHERE cr_id = %s", cr)[0])

    # --- CR helpers (same flow as the D8 Postgres test) ---

    def scheduled(self, name: str, *, old: Any = 100, new: Any = 95, source: str = "agent") -> str:
        oid = self.oid(name)
        self.mock.seed(oid, self.key("act"), daily_budget=old)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source=source,
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, old, new)], action="decrease_budget",
            account_timezone=HCM, ad_account_id=self.key("act"), currency="VND", environ=CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"t:{target}", environ=CR_ONLY)
            current = target
        return cr

    def monitoring(self, name: str, **kw: Any) -> str:
        cr = self.scheduled(name, **kw)
        out = execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                     environ=ENV, now=self.clock())
        self.assertEqual(out.status, "SUCCESS")
        verified = verify_after_write(self.repo(), tenant_id=TENANT_A, cr_id=cr, reader=MockReader(self.mock),
                                      environ=ENV, now=self.clock())
        self.assertEqual(verified.status, "MONITORING")
        self.clock.advance(minutes=1)
        return cr

    def request(self, cr: str) -> Any:
        return request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"),
                                reader=MockReader(self.mock), fresh_facts=fresh(), environ=ENV, now=self.clock())

    def approve_all(self, cr: str) -> str:
        for signer in ("p1", "m1", "a1"):
            if self.status(cr) != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user(signer),
                                       action={}, context=fresh(), environ=ENV, now=self.clock(),
                                       stores={"write_gate": self.gate})
            except CrApprovalError:
                continue
        return self.status(cr)


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestReencryptOnPostgres(_D9Case):
    def account(self, tenant: str, client: str, channel: str, name: str, blob: bytes | None,
                meta: dict[str, Any] | None = None) -> str:
        row_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, "
                        "access_token_encrypted, meta) VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb)",
                        (row_id, tenant, client, channel, self.key(f"{name}-{row_id[:8]}"), blob,
                         json.dumps(meta or {})))
        return row_id

    def blob(self, row_id: str) -> bytes:
        return bytes(self.one("SELECT access_token_encrypted FROM client_channel_accounts WHERE id = %s", row_id)[0])

    def seed(self) -> dict[str, str]:
        return {
            "a_legacy": self.account(TENANT_A, CLIENT_A, "meta", "a-legacy", VECTORS["legacy"]),
            "a_k1": self.account(TENANT_A, CLIENT_A, "meta", "a-k1", VECTORS["k1"]),
            "a_broken": self.account(TENANT_A, CLIENT_A, "meta", "a-broken", b"\x07" * 48),
            "a_zalo": self.account(TENANT_A, CLIENT_A, "zalo", "a-zalo", VECTORS["legacy"]),
            "a_google": self.account(TENANT_A, CLIENT_A, "google", "a-google", VECTORS["legacy"]),
            "b_legacy": self.account(TENANT_B, CLIENT_B, "meta", "b-legacy", VECTORS["legacy"]),
        }

    def run_job(self, **kw: Any) -> Any:
        from ptt_meta.token_reencrypt import PgTokenRowStore, reencrypt_tokens

        return reencrypt_tokens(PgTokenRowStore(self.app_conn()), TENANT_A, environ=RING_ENV, audit_sink=self.sink, **kw)

    def test_dry_run_then_real_run_per_tenant_and_channel(self) -> None:
        from ptt_meta.token_crypto import blob_key_id, decrypt_token_versioned, load_key_ring

        rows = self.seed()
        before = {name: self.blob(rid) for name, rid in rows.items()}
        dry = self.run_job()
        self.assertTrue(dry.dry_run)
        self.assertEqual({name: self.blob(rid) for name, rid in rows.items()}, before)
        self.assertGreaterEqual(dry.reencrypted, 2)
        real = self.run_job(dry_run=False, batch_size=2)
        self.assertGreaterEqual(real.failed.get("undecryptable", 0), 1)
        ring = load_key_ring(RING_ENV)
        for name, token in (("a_legacy", "FAKE-legacy-token-0001"), ("a_k1", "FAKE-k1-token-0002")):
            moved = self.blob(rows[name])
            self.assertEqual(blob_key_id(moved), "k2", name)
            self.assertEqual(decrypt_token_versioned(moved, ring).token, token)
        for name in ("a_broken", "a_zalo", "a_google", "b_legacy"):
            self.assertEqual(self.blob(rows[name]), before[name], name)
        again = self.run_job(dry_run=False)
        self.assertEqual(again.reencrypted, 0)
        self.assertEqual(blob_key_id(self.blob(rows["a_legacy"])), "k2")
        event = [e for e in self.sink.events if e.action == "token_vault.reencrypt"][-1]
        self.assertEqual(event.tenant_id, TENANT_A)
        text = json.dumps([event_payload(e) for e in self.sink.events], default=str)
        for secret in ("FAKE-legacy-token-0001", "FAKE-k1-token-0002", *RING_ENV.values()):
            if len(secret) > 8:
                self.assertNotIn(secret, text)

    def test_rls_hides_other_tenant_rows(self) -> None:
        from ptt_meta.token_reencrypt import PgTokenRowStore

        rows = self.seed()
        seen = {r.id for r in PgTokenRowStore(self.app_conn()).rows(TENANT_A, ("meta", "zalo", "google"), "", 10_000)}
        self.assertIn(rows["a_legacy"], seen)
        self.assertNotIn(rows["b_legacy"], seen)
        conn = self.app_conn()
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                        (TENANT_A,))
            cur.execute("SELECT COUNT(*) FROM client_channel_accounts WHERE id = %s", (rows["b_legacy"],))
            self.assertEqual(cur.fetchone()[0], 0)
            cur.execute("UPDATE client_channel_accounts SET access_token_encrypted = %s WHERE id = %s",
                        (b"x" * 40, rows["b_legacy"]))
            self.assertEqual(cur.rowcount, 0)
        conn.rollback()
        self.assertEqual(self.blob(rows["b_legacy"]), VECTORS["legacy"])

    def test_concurrent_refresh_is_not_overwritten(self) -> None:
        from ptt_meta.token_reencrypt import PgTokenRowStore, reencrypt_tokens

        rows = self.seed()
        fresh_blob = VECTORS["k1"]  # what a refresh wrote between the read and the write
        store = PgTokenRowStore(self.app_conn())
        real_swap = store.swap

        def swap(tenant_id: str, row_id: str, old: bytes, new: bytes) -> bool:
            if row_id == rows["a_legacy"]:
                with self.admin.cursor() as cur:
                    cur.execute("UPDATE client_channel_accounts SET access_token_encrypted = %s WHERE id = %s",
                                (fresh_blob, row_id))
            return real_swap(tenant_id, row_id, old, new)

        store.swap = swap  # type: ignore[method-assign]
        stats = reencrypt_tokens(store, TENANT_A, dry_run=False, environ=RING_ENV, audit_sink=self.sink)
        self.assertGreaterEqual(stats.conflicts, 1)
        self.assertEqual(self.blob(rows["a_legacy"]), fresh_blob)

    def test_raw_jsonb_tokens_are_counted_not_read(self) -> None:
        from ptt_meta.token_vault import ProductionTokenVaultError, count_raw_meta_access_tokens, \
            resolve_meta_access_token

        with self.admin.cursor() as cur:
            before = count_raw_meta_access_tokens(cur)
        raw_id = self.account(TENANT_A, CLIENT_A, "meta", "a-raw", None, {"access_token": "FAKE-raw-db-token"})
        with self.admin.cursor() as cur:
            self.assertEqual(count_raw_meta_access_tokens(cur), before + 1)
        prod = {**RING_ENV, "NODE_ENV": "production"}
        with umock.patch.dict(os.environ, {}, clear=False):
            for name in ("PTT_META_ACCESS_TOKEN", "META_ACCESS_TOKEN", "PTT_ENV", "SENTRY_ENVIRONMENT"):
                os.environ.pop(name, None)
            os.environ.update(prod)
            with self.assertRaises(ProductionTokenVaultError):
                resolve_meta_access_token({"tenant_id": TENANT_A, "meta": {"access_token": "FAKE-raw-db-token"}})
        self.assertEqual(self.one("SELECT meta->>'access_token' FROM client_channel_accounts WHERE id = %s",
                                  raw_id)[0], "FAKE-raw-db-token")


class TestRollbackRaceLoop(_D9Case):
    def test_two_workers_one_rollback_request_many_rounds(self) -> None:
        for round_no in range(RACE_ROUNDS):
            name = f"race-{round_no}"
            cr = self.monitoring(name)
            barrier = threading.Barrier(2)
            results: list[Any] = []

            def work() -> None:
                barrier.wait()
                try:
                    results.append(self.request(cr).rollback_cr_id)
                except ChangeRequestError as exc:
                    results.append(exc.code)

            threads = [threading.Thread(target=work) for _ in range(2)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(60)
            with self.subTest(round=round_no):
                self.assertEqual(self.one("SELECT COUNT(*) FROM campaign_write_requests WHERE parent_cr_id = %s",
                                          cr)[0], 1)
                rb = self.one("SELECT id::text FROM campaign_write_requests WHERE parent_cr_id = %s", cr)[0]
                self.assertEqual(results, [rb, rb])
                self.assertEqual(self.holders(name), [rb])
                self.assertEqual(self.one("SELECT COUNT(*) FROM meta_policy_evaluations WHERE cr_id = %s", rb)[0], 1)


class TestProposalDeadlineOnPostgres(_D9Case):
    def deadline(self, cr: str) -> datetime:
        executed = self.one("SELECT executed_at FROM campaign_write_requests WHERE id = %s", cr)[0]
        return executed + timedelta(hours=24 + PROPOSAL_GRACE_HOURS)

    def expire(self, tenant: str = TENANT_A) -> Any:
        return expire_rollback_proposals(self.repo(), tenant_id=tenant, environ=ENV, now=self.clock(),
                                         audit_sink=self.sink)

    def test_suggestion_past_the_deadline(self) -> None:
        cr = self.monitoring("sugg", source="human")
        self.clock.advance(hours=6)
        run_checkpoint(self.repo(), tenant_id=TENANT_A, cr_id=cr, checkpoint_hours=6, reader=MockReader(self.mock),
                       metrics=worse, environ=ENV, now=self.clock())
        meta, vs = self.one("SELECT meta_response, verification_status FROM campaign_write_requests WHERE id = %s", cr)
        self.assertIn("rollback_suggested", meta["verification"])
        self.clock.now = self.deadline(cr) - timedelta(minutes=1)
        self.assertNotIn(cr, [e.cr_id for e in self.expire()])
        self.assertEqual((self.status(cr), self.locks(cr)), ("MONITORING", 1))
        self.clock.now = self.deadline(cr)
        self.assertEqual([e.cr_id for e in self.expire(TENANT_B)], [])
        self.assertEqual(self.status(cr), "MONITORING")
        out = [e for e in self.expire() if e.cr_id == cr]
        self.assertEqual([e.kind for e in out], ["suggestion"])
        after, vs_after = self.one("SELECT meta_response, verification_status FROM campaign_write_requests "
                                   "WHERE id = %s", cr)
        self.assertEqual((self.status(cr), self.locks(cr), vs_after), ("VERIFIED", 0, vs))
        self.assertEqual(after["verification"]["proposal_expired"]["reason"], "suggestion")
        self.assertEqual(after["execution"], meta["execution"])
        audits = [e for e in self.sink.events
                  if e.action == "change_request.rollback_proposal_expired" and e.object_ref == cr]
        self.assertEqual([(e.object_ref, e.tenant_id) for e in audits], [(cr, TENANT_A)])
        self.assertNotIn(cr, [e.cr_id for e in self.expire()])

    def test_stuck_draft_rollback_past_the_deadline(self) -> None:
        cr = self.monitoring("stuck")
        rb = self.request(cr).rollback_cr_id
        self.assertEqual(self.approve_all(rb), "SCHEDULED")
        # Edited on Meta between the 4.8.4 check and the executor's read: the executor's precondition conflict
        # sends the rollback CR back to DRAFT (D7 outcome "draft").
        self.mock.objects[self.oid("stuck")]["daily_budget"] = 77
        with umock.patch("ptt_meta.cr_rollback.check_validity", return_value=None):
            run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=self.gate, fresh_facts=fresh(), environ=ENV,
                              now=self.clock())
        child = self.one("SELECT status, meta_response FROM campaign_write_requests WHERE id = %s", rb)
        self.assertEqual((child[0], child[1]["execution"]["outcome"]), ("DRAFT", "draft"))
        self.assertEqual(self.holders("stuck"), [rb])
        self.clock.now = self.deadline(cr)
        out = [e for e in self.expire() if e.cr_id == cr]
        self.assertEqual([(e.kind, e.rollback_cr_id) for e in out], [("draft_rollback", rb)])
        self.assertEqual((self.status(cr), self.status(rb), self.holders("stuck")), ("VERIFIED", "DRAFT", []))
        meta = self.one("SELECT meta_response FROM campaign_write_requests WHERE id = %s", rb)[0]
        self.assertEqual(meta["rollback"]["expired"]["parent_cr_id"], cr)
        self.assertEqual(meta["execution"]["outcome"], "draft")


class TestSnapshotSourceOnPostgres(_D9Case):
    def snapshot(self, tenant: str, external_id: str, body: dict[str, Any]) -> None:
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body) VALUES (%s, %s, %s, %s)",
                        (str(uuid.uuid4()), tenant, external_id, json.dumps(body)))

    def test_publish_reads_the_snapshot_of_this_tenant_only(self) -> None:
        from ptt_meta.recommendations import RecommendationStore, publish_budget_source

        mine, lifetime, other = self.key("camp-a"), self.key("camp-life"), self.key("camp-b")
        self.snapshot(TENANT_A, mine, {"daily_budget": "90000"})
        self.snapshot(TENANT_A, lifetime, {"lifetime_budget": "5000000"})
        self.snapshot(TENANT_B, other, {"daily_budget": "50000"})
        source = [{"external_campaign_id": c, "current_daily_spend_vnd": 71234.5, "suggested_daily_budget_vnd": 99000,
                   "recommendation_type": "increase", "change_pct": 10, "rationale": "r", "client_id": CLIENT_A}
                  for c in (mine, lifetime, other)]
        store = RecommendationStore()
        conn = self.app_conn()
        with umock.patch.dict(os.environ, {"PTT_META_AGENT_RECOMMENDATIONS_ENABLED": "1"}):
            publish_budget_source({"recommendations": source}, store, tenant_id=TENANT_A, conn=conn)
        conn.rollback()
        olds = sorted((r.action["old"] is None, r.action["old"]) for r in store.rows.values())
        self.assertEqual([o for _, o in olds], [90000, None, None])


class TestCounterOnPostgres(_D9Case):
    def calls(self, tenant: str, account: str, n: int, age: timedelta) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO meta_api_calls (id, tenant_id, request_id, ad_account_id, endpoint, method, points_est, "
                "latency_ms, created_at) SELECT gen_random_uuid(), %s, 'r' || g, %s, 'insights', 'GET', 1, 1, "
                "%s - make_interval(secs => g) FROM generate_series(1, %s) g",
                (tenant, account, NOW - age, n))

    def test_500_in_15_days_per_tenant(self) -> None:
        acc_a, acc_b = self.key("act-a"), self.key("act-b")
        self.calls(TENANT_A, acc_a, 499, timedelta(hours=1))
        self.calls(TENANT_A, acc_a, 40, timedelta(days=15))
        self.calls(TENANT_B, acc_a, 700, timedelta(hours=1))
        self.calls(TENANT_A, acc_b, 3, timedelta(days=2))
        short = full_access_progress(self.app_conn(), TENANT_A, now=NOW, ad_account_id=acc_a)
        self.assertEqual((short.count, short.missing, short.eligible), (499, 1, False))
        self.calls(TENANT_A, acc_a, 1, timedelta(minutes=1))
        enough = full_access_progress(self.app_conn(), TENANT_A, now=NOW, ad_account_id=acc_a)
        self.assertEqual((enough.count, enough.eligible), (500, True))
        self.assertEqual(full_access_progress(self.app_conn(), TENANT_B, now=NOW, ad_account_id=acc_a).count, 700)
        per_account = full_access_progress(self.app_conn(), TENANT_A, now=NOW, by_ad_account=True)
        mine = {p.ad_account_id: p.count for p in per_account if p.ad_account_id in (acc_a, acc_b)}
        self.assertEqual(mine, {acc_a: 500, acc_b: 3})
        self.assertIsNotNone(enough.earliest_leaves_at)



class TestSchemaAndRoles(_D9Case):
    def test_no_bypassrls_and_schema_unchanged(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])
        after = [s for s in _snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)


if __name__ == "__main__":
    unittest.main()
