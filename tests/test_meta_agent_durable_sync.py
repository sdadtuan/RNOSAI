"""Durable hot-sync lock and outbox writes on the test Postgres."""
from __future__ import annotations

import multiprocessing
import os
import unittest
from datetime import datetime, timezone

from ptt_meta.alert_dispatch import ALERT_DISPATCH_FLAG
from ptt_meta.hot_sync import HOT_SYNC_FLAG, load_freshness, release_db_lock, save_freshness, try_db_lock
from ptt_meta.outbox_store import dispatch_outbox_connection, record_critical_alert, write_verifier_result


def _hold_lock(url: str, tenant: str, account: str, started: multiprocessing.synchronize.Event, release: multiprocessing.synchronize.Event, box: multiprocessing.Queue) -> None:
    import psycopg2

    from ptt_meta.hot_sync import release_db_lock as unlock
    from ptt_meta.hot_sync import try_db_lock as lock

    conn = psycopg2.connect(url)
    conn.autocommit = True
    try:
        box.put(lock(conn, tenant, account))
        started.set()
        release.wait(15)
        unlock(conn, tenant, account)
    finally:
        conn.close()


class TestDurableSync(unittest.TestCase):
    def setUp(self) -> None:
        self.url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not self.url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        try:
            import psycopg2
        except ImportError:
            self.skipTest("psycopg2 is not installed")
        try:
            conn = psycopg2.connect(self.url, connect_timeout=3)
        except Exception as exc:
            self.skipTest(f"test database unavailable: {exc.__class__.__name__}")
        self.conn = conn
        self.conn.autocommit = False
        from tests.meta_agent_env import restored_env

        self._env = restored_env(**{ALERT_DISPATCH_FLAG: "1", HOT_SYNC_FLAG: "1"})
        self._env.__enter__()

    def tearDown(self) -> None:
        env = getattr(self, "_env", None)
        if env is not None:
            env.__exit__(None, None, None)
        if getattr(self, "conn", None) is not None:
            self.conn.rollback()
            self.conn.autocommit = True
            with self.conn.cursor() as cur:
                for name in (
                    "notification_outbox",
                    "meta_verifier_results",
                    "meta_alerts",
                    "meta_hot_sync_freshness",
                    "clients",
                ):
                    cur.execute(f"DROP TABLE IF EXISTS {name} CASCADE")
            self.conn.close()

    def test_two_processes_only_one_locks(self) -> None:
        tenant = "tenant-lock"
        account = "act-lock"
        ctx = multiprocessing.get_context("spawn")
        started = ctx.Event()
        release = ctx.Event()
        box: multiprocessing.Queue = ctx.Queue()
        proc = ctx.Process(target=_hold_lock, args=(self.url, tenant, account, started, release, box))
        proc.start()
        self.assertTrue(started.wait(15), "holder did not start")
        self.assertTrue(box.get(timeout=5))
        import psycopg2

        other = psycopg2.connect(self.url)
        other.autocommit = True
        try:
            self.assertFalse(try_db_lock(other, tenant, account))
        finally:
            release.set()
            proc.join(15)
            self.assertFalse(proc.is_alive())
            self.assertTrue(try_db_lock(other, tenant, account))
            release_db_lock(other, tenant, account)
            other.close()

    def test_freshness_survives_a_new_connection(self) -> None:
        self._ensure_freshness()
        moment = datetime(2026, 12, 15, 1, 0, tzinfo=timezone.utc)
        save_freshness(self.conn, "tenant-a", "act-a", "campaign-1", moment)
        self.conn.commit()
        import psycopg2

        other = psycopg2.connect(self.url)
        try:
            seen = load_freshness(other, "tenant-a", "act-a", "campaign-1")
            self.assertIsNotNone(seen)
            self.assertEqual(seen.astimezone(timezone.utc).replace(microsecond=0), moment)
        finally:
            other.close()
            with self.conn.cursor() as cur:
                cur.execute("DELETE FROM meta_hot_sync_freshness WHERE tenant_id = 'tenant-a'")
            self.conn.commit()

    def test_critical_alert_is_dispatched_and_stamped(self) -> None:
        self._ensure_outbox()
        tenant = "00000000-0000-4000-8000-0000000000aa"
        client = "00000000-0000-4000-8000-0000000000c1"
        with self.conn.cursor() as cur:
            cur.execute("INSERT INTO clients (id) VALUES (%s::uuid)", (client,))
        created = record_critical_alert(
            self.conn,
            tenant_id=tenant,
            client_id=client,
            message="Chi vuot tran",
            dedupe_key="crit-1",
        )
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT status, attempts, sent_at FROM notification_outbox WHERE alert_id = %s::uuid",
                (created["alert_id"],),
            )
            status, attempts, sent_at = cur.fetchone()
        self.assertEqual(status, "pending")
        self.assertEqual(attempts, 0)
        self.assertIsNone(sent_at)
        result = dispatch_outbox_connection(
            self.conn,
            write_in_app=lambda **_kwargs: "ok",
        )
        self.assertEqual(result["sent"], 1)
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT status, attempts, sent_at FROM notification_outbox WHERE alert_id = %s::uuid",
                (created["alert_id"],),
            )
            status, attempts, sent_at = cur.fetchone()
            cur.execute("SELECT notified_at FROM meta_alerts WHERE id = %s::uuid", (created["alert_id"],))
            notified = cur.fetchone()[0]
        self.assertEqual(status, "sent")
        self.assertEqual(attempts, 1)
        self.assertIsNotNone(sent_at)
        self.assertIsNotNone(notified)
        verifier_id = write_verifier_result(
            self.conn,
            tenant_id=tenant,
            report_kind="daily_digest",
            ok=False,
            mismatches=["spend"],
        )
        with self.conn.cursor() as cur:
            cur.execute("SELECT ok FROM meta_verifier_results WHERE id = %s::uuid", (verifier_id,))
            self.assertFalse(cur.fetchone()[0])

    def _ensure_freshness(self) -> None:
        with self.conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS meta_hot_sync_freshness (
                    tenant_id text NOT NULL,
                    ad_account_id text NOT NULL,
                    object_id text NOT NULL,
                    last_synced_at timestamptz NOT NULL,
                    PRIMARY KEY (tenant_id, ad_account_id, object_id)
                )
                """
            )
        self.conn.commit()

    def _ensure_outbox(self) -> None:
        with self.conn.cursor() as cur:
            cur.execute("CREATE TABLE IF NOT EXISTS clients (id uuid PRIMARY KEY)")
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS meta_alerts (
                    id uuid PRIMARY KEY,
                    client_id uuid NOT NULL,
                    tenant_id uuid,
                    channel text NOT NULL DEFAULT 'meta',
                    alert_type text NOT NULL,
                    severity text NOT NULL,
                    message text NOT NULL DEFAULT '',
                    dedupe_key text NOT NULL,
                    notified_at timestamptz
                )
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS notification_outbox (
                    id uuid PRIMARY KEY,
                    tenant_id uuid NOT NULL,
                    alert_id uuid,
                    channel text NOT NULL,
                    recipient text NOT NULL,
                    payload jsonb NOT NULL,
                    dedupe_key text NOT NULL,
                    group_key text NOT NULL,
                    status text NOT NULL DEFAULT 'pending',
                    attempts integer NOT NULL DEFAULT 0,
                    last_error text,
                    sent_at timestamptz,
                    created_at timestamptz NOT NULL DEFAULT NOW(),
                    UNIQUE (tenant_id, group_key, channel, recipient)
                )
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS meta_verifier_results (
                    id uuid PRIMARY KEY,
                    tenant_id uuid,
                    report_kind text NOT NULL,
                    ok boolean NOT NULL,
                    mismatches jsonb NOT NULL DEFAULT '[]'::jsonb,
                    created_at timestamptz NOT NULL DEFAULT NOW()
                )
                """
            )
        self.conn.commit()
