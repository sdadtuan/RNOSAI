"""cr_api before live generation: time budget, one generation per item, server lanes, grants and the RLS flag.

Outbound network is blocked. Postgres cases use the throwaway database of tests.test_content_live_llm.
"""
from __future__ import annotations

import http.client
import json
import os
import re
import threading
import time
import unittest
import uuid
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from tests import test_content_live_llm as live
from tests.meta_agent_net_guard import block_outbound_network

ROOT = Path(__file__).resolve().parents[1]
UNIT = (ROOT / "deploy/ptt-meta-cr-api.service").read_text(encoding="utf-8")
GRANTS = (ROOT / "deploy/sql/grant-rnosai-meta-app-cr-api.sql").read_text(encoding="utf-8")
FORWARD = (ROOT / "services/ptt-crm-api/src/meta-agent/meta-gd3-forward.ts").read_text(encoding="utf-8")
RLS = "PTT_META_AGENT_TENANT_RLS_ENABLED"
LLM = "PTT_META_AGENT_LLM_ENABLED"
SIGNING = "fake-gd3-signing-key-for-tests"
ITEM = "c1a00000-0000-4000-8000-0000000000e1"


def _nest_seconds(name: str) -> int:
    return int(re.search(rf"{name} = ([\d_]+);", FORWARD).group(1).replace("_", "")) // 1000


def _unit_arg(name: str) -> str:
    return re.search(rf"--{name} (\S+)", UNIT).group(1)


class _Guarded(unittest.TestCase):
    def setUp(self) -> None:
        guard = block_outbound_network()
        guard.__enter__()
        self.addCleanup(guard.__exit__, None, None, None)
        env = mock.patch.dict(os.environ, {}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        for name in [n for n in os.environ if n.startswith("PTT_META_AGENT_") or n.endswith("_API_KEY")]:
            del os.environ[name]


class TestTimeBudget(_Guarded):
    def setUp(self) -> None:
        super().setUp()
        from ptt_meta.llm_provider_catalog import CATALOG_MODELS, PROVIDER_FLAGS, PROVIDER_KEYS, PROVIDERS
        from ptt_meta.llm_provider_select import set_call_context

        os.environ.update({live.LIVE_FLAG: "1", "PTT_META_AGENT_LLM_ENABLED": "1"})
        for provider in PROVIDERS:
            os.environ[PROVIDER_FLAGS[provider]] = "1"
            os.environ[PROVIDER_KEYS[provider]] = "fake-key"
        models = {p: CATALOG_MODELS[p][0] for p in PROVIDERS}
        self.model = models["anthropic"]
        set_call_context({
            "selection": {"provider": "anthropic", "model": self.model, "fallback_enabled": True,
                          "fallback_providers": list(PROVIDERS[1:])},
            "fallback_models": models,
            "model_prices": {m: {"input": "1", "output": "1"} for m in models.values()},
        })
        self.addCleanup(set_call_context, None)

    def _call(self) -> dict[str, Any]:
        from ptt_meta.content_llm_transport import content_llm_transport

        return content_llm_transport({"model": self.model, "prompt": "viet", "max_tokens": 16})

    def test_timeouts_are_nested_with_margin(self) -> None:
        from ptt_meta import llm_http

        nest = _nest_seconds("GD3_GENERATION_TIMEOUT_MS")
        self.assertEqual(_nest_seconds("GD3_TIMEOUT_MS"), 15)
        self.assertGreaterEqual(nest, llm_http.TOTAL_BUDGET_SECONDS + 15)
        self.assertGreater(int(_unit_arg("timeout")), nest)
        self.assertGreater(int(_unit_arg("graceful-timeout")), llm_http.TOTAL_BUDGET_SECONDS)

    def test_whole_fallback_chain_stops_at_the_budget(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)
        seen: list[float] = []

        def hang(req: Any, timeout: float = 0) -> Any:
            seen.append(timeout)
            release.wait(10)
            raise TimeoutError("late")

        with mock.patch("ptt_meta.llm_http.TIMEOUT_SECONDS", 0.3), \
                mock.patch("ptt_meta.llm_http.TOTAL_BUDGET_SECONDS", 0.5), \
                mock.patch("ptt_meta.content_llm_transport.MIN_ATTEMPT_SECONDS", 0.05), \
                mock.patch("urllib.request.urlopen", side_effect=hang):
            started = time.monotonic()
            reply = self._call()
            spent = time.monotonic() - started
        self.assertFalse(reply["ok"])
        self.assertTrue(reply["reason"].endswith("_timeout"), reply)
        self.assertEqual(len(seen), 2)
        self.assertLess(seen[1], 0.3)
        self.assertLess(spent, 3)

    def test_fast_failures_still_try_every_fallback(self) -> None:
        with mock.patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")) as opened:
            self.assertFalse(self._call()["ok"])
        self.assertEqual(opened.call_count, 4)


class TestServer(_Guarded):
    def test_unit_runs_one_threaded_gunicorn_worker_on_loopback(self) -> None:
        from ptt_meta.cr_api import MAX_PARALLEL_GENERATIONS

        self.assertIn("-m gunicorn", UNIT)
        self.assertIn('"ptt_meta.cr_api:wsgi_app()"', UNIT)
        self.assertEqual(_unit_arg("bind"), "127.0.0.1:5056")
        self.assertEqual(_unit_arg("workers"), "1")
        self.assertEqual(_unit_arg("worker-class"), "gthread")
        self.assertGreater(int(_unit_arg("threads")), MAX_PARALLEL_GENERATIONS)

    def test_wsgi_app_serves_health_and_refuses_a_public_host(self) -> None:
        from ptt_meta.cr_api import wsgi_app

        os.environ["PTT_META_GD3_API_HOST"] = "127.0.0.1"
        self.assertEqual(wsgi_app().test_client().get("/health").get_json(), {"ok": True, "service": "gd3-api"})
        os.environ["PTT_META_GD3_API_HOST"] = "0.0.0.0"
        with self.assertRaises(SystemExit):
            wsgi_app()

    def test_only_model_routes_leave_the_serial_lane(self) -> None:
        from ptt_meta.content_generation_api import calls_model

        base = f"/content-generation/items/{ITEM}"
        for action in ("caption", "reels", "variants"):
            self.assertTrue(calls_model("POST", f"{base}/{action}"))
        for method, path in (("GET", base), ("POST", f"{base}/draft"), ("POST", f"{base}/verify"),
                             ("POST", "/content-generation/briefs")):
            self.assertFalse(calls_model(method, path))

    def test_other_routes_answer_while_a_generation_runs(self) -> None:
        from ptt_meta import cr_api

        entered, release = threading.Event(), threading.Event()

        def fake(deps: Any, who: Any, method: str, path: str, query: Any, body: bytes, **kw: Any) -> Any:
            if kw.get("model_slots_full"):
                return 503, {"error": "generation_busy"}
            if path.endswith("/caption"):
                entered.set()
                release.wait(10)
            return 200, {}

        lanes = cr_api._Lanes(slots=1)
        path = f"/content-generation/items/{ITEM}/caption"
        with mock.patch.object(cr_api, "dispatch", side_effect=fake):
            worker = threading.Thread(target=lanes.run, args=(None, None, "POST", path, {}, b""))
            worker.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assertEqual(lanes.run(None, None, "GET", "/change-requests", {}, b"")[0], 200)
                self.assertEqual(lanes.run(None, None, "POST", path, {}, b"")[0], 503)
            finally:
                release.set()
                worker.join(5)
            self.assertEqual(lanes.run(None, None, "POST", path, {}, b"")[0], 200)

    def test_disabled_route_stays_404_when_slots_are_full(self) -> None:
        from ptt_meta import cr_api

        lanes = cr_api._Lanes(slots=0)
        who = cr_api.Identity(tenant=live.TENANT_A, actor="editor", kind="staff", request_id="req-00001", client_scope="*")
        deps = cr_api.Deps(repo=None, environ={}, connect=None)
        answer = lanes.run(deps, who, "POST", f"/content-generation/items/{ITEM}/caption", {}, b"{}")
        self.assertEqual(answer, (404, {"error": "content_generation_disabled"}))


class TestGrantFile(unittest.TestCase):
    def setUp(self) -> None:
        self.sql = "\n".join(line for line in GRANTS.splitlines() if not line.startswith("--"))

    def test_only_grants_to_the_app_role(self) -> None:
        self.assertNotRegex(self.sql.upper().replace("UNION ALL", ""), r"\b(REVOKE|ALTER|OWNER|DROP|TRUNCATE|ALL|SUPERUSER)\b")
        body = self.sql.split("COMMIT;")[0]
        for statement in filter(None, (s.strip() for s in body.split(";"))):
            if statement != "BEGIN":
                self.assertRegex(statement, r"^GRANT [A-Z, ()a-z_]+ ON public\.\w+ TO rnosai_meta_app$")

    def test_every_grant_is_checked(self) -> None:
        checked = set(re.findall(r"\('(\w+)', '(\w+)', (?:'(\w+)'|NULL)\)", self.sql))
        grants = re.findall(r"GRANT (.+?) ON public\.(\w+) TO", self.sql)
        self.assertTrue(grants)
        for privs, table in grants:
            columns = re.fullmatch(r"SELECT \((.+)\)", privs)
            if columns:
                wanted = {(table, "SELECT", c) for c in columns.group(1).split(", ")}
            else:
                wanted = {(table, p, "") for p in privs.split(", ")}
            self.assertLessEqual(wanted, checked)


class TestRlsFlag(_Guarded):
    def _reader(self, value: bool) -> None:
        from ptt_meta import feature_flag_runtime as rt

        rt.install_flag_reader(lambda tenant, name: value if name == RLS else None)
        rt.set_runtime_tenant(live.TENANT_A)
        self.addCleanup(rt.install_flag_reader, None)
        self.addCleanup(rt.set_runtime_tenant, None)

    def test_off_by_default_and_without_a_db_reader(self) -> None:
        from ptt_meta.tenant_scope import tenant_rls_enabled

        self.assertFalse(tenant_rls_enabled())

    def test_db_value_counts_only_with_a_reader_and_env_wins(self) -> None:
        from ptt_meta.tenant_scope import tenant_rls_enabled

        self._reader(True)
        self.assertTrue(tenant_rls_enabled())
        os.environ[RLS] = "0"
        self.assertFalse(tenant_rls_enabled())
        os.environ[RLS] = "1"
        self._reader(False)
        self.assertTrue(tenant_rls_enabled())

    def test_job_without_tenant_matches_nothing_when_on(self) -> None:
        from ptt_meta.tenant_scope import TenantScopeDenied, bind_tenant, job_tenant_scope, tenant_insert_sql

        os.environ[RLS] = "1"
        with job_tenant_scope({}):
            self.assertIn("AND FALSE", bind_tenant("SELECT 1 FROM t WHERE a = %s", [1], ["tenant_id"])[0])
            with self.assertRaises(TenantScopeDenied):
                tenant_insert_sql()
        os.environ["PTT_META_AGENT_DEFAULT_TENANT_ID"] = live.TENANT_A
        with job_tenant_scope({}):
            self.assertEqual(bind_tenant("SELECT 1 FROM t WHERE a = %s", [1], ["tenant_id"])[1], [1, live.TENANT_A])


class TestGenerationGate(_Guarded):
    def setUp(self) -> None:
        super().setUp()
        from ptt_meta import feature_flag_runtime as rt

        self.rt = rt
        self.db: dict[str, bool] = {}
        os.environ["PTT_META_AGENT_CONTENT_GENERATION_ENABLED"] = "1"
        rt.install_flag_reader(lambda tenant, name: self.db.get(name))
        rt.set_runtime_tenant(live.TENANT_A)
        self.addCleanup(rt.install_flag_reader, None)
        self.addCleanup(rt.set_runtime_tenant, None)

    def _on(self) -> bool:
        from ptt_meta.content_generation import generation_enabled

        return generation_enabled(dict(os.environ))

    def test_on_in_db_only(self) -> None:
        self.assertFalse(self._on())
        self.rt.invalidate_flag_cache()
        self.db[LLM] = True
        self.assertTrue(self._on())

    def test_env_zero_locks_even_when_db_is_on(self) -> None:
        self.db[LLM] = True
        os.environ[LLM] = "0"
        self.assertFalse(self._on())

    def test_env_one_wins_over_db(self) -> None:
        self.db[LLM] = False
        os.environ[LLM] = "1"
        self.assertTrue(self._on())


class TestGenerationDb(live._ApiBase):
    def setUp(self) -> None:
        super().setUp()
        os.environ.pop(RLS, None)
        self.entered, self.release = threading.Event(), threading.Event()
        self.calls = 0
        self.answer: dict[str, Any] = live.CAPTION_JSON

        def slow(req: Any, timeout: float = 0) -> Any:
            self.calls += 1
            self.entered.set()
            self.release.wait(15)
            return live._FakeResponse(live._anthropic_ok(json.dumps(self.answer)))

        patcher = mock.patch("urllib.request.urlopen", side_effect=slow)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.release.set)

    def _gen(self, item: str, action: str = "caption", **extra: Any) -> tuple[int, dict[str, Any]]:
        return self.call(f"/content-generation/items/{item}/{action}", {"client_id": live.CLIENT_A, **extra})

    def _counts(self, item: str) -> tuple[int, int]:
        return (
            self.one("SELECT count(*) FROM content_generation_costs WHERE content_item_id = %s", (item,))[0],
            self.one("SELECT count(*) FROM meta_llm_spend WHERE tenant_id = %s", (live.TENANT_A,))[0],
        )

    def _locks(self) -> int:
        return self.one("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' "
                        "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")[0]

    def _wait_unlocked(self) -> None:
        for _ in range(100):
            if self._locks() == 0:
                return
            time.sleep(0.05)
        self.fail("advisory lock still held")

    def test_second_generation_of_the_same_item_is_refused(self) -> None:
        item = self.brief()
        out: list[Any] = []
        worker = threading.Thread(target=lambda: out.append(self._gen(item)))
        worker.start()
        try:
            self.assertTrue(self.entered.wait(10))
            refused = (409, {"error": "generation_in_progress"})
            self.assertEqual(self._gen(item), refused)
            self.assertEqual(self._gen(item.upper()), refused)
            self.assertEqual(self._gen(item, "variants", variant_variable="hook"), refused)
            self.assertEqual(self.calls, 1)
        finally:
            self.release.set()
            worker.join(15)
        self.assertEqual(out[0][0], 200, out)
        self.assertEqual(self._counts(item), (1, 1))
        self._wait_unlocked()
        self.assertEqual(self._gen(item)[0], 409)
        self.assertEqual(self._counts(item), (1, 1))
        self.assertEqual(self._gen(item, regenerate=True)[0], 200)
        self.assertEqual(self._counts(item), (2, 2))

    def _latest_cost(self, item: str) -> str:
        return self.one("SELECT max(created_at) FROM content_generation_costs WHERE content_item_id = %s",
                        (item,))[0].isoformat()

    def _assert_guarded(self, item: str, action: str, **extra: Any) -> str:
        self.assertEqual(self._gen(item, action, **extra)[0], 200)
        at, calls, counts = self._latest_cost(item), self.calls, self._counts(item)
        for value in ({}, {"regenerate": False}, {"regenerate": "true"}, {"regenerate": 1}):
            self.assertEqual(self._gen(item, action, **extra, **value),
                             (409, {"error": "already_generated", "generated_at": at}))
        self.assertEqual((self.calls, self._counts(item)), (calls, counts))
        self.assertEqual(self._gen(item, action, **extra, regenerate=True)[0], 200)
        self.assertEqual(self._counts(item), (counts[0] + 1, counts[1] + 1))
        return self._latest_cost(item)

    def test_regenerating_caption_and_variant_needs_confirmation(self) -> None:
        self.release.set()
        item = self.brief()
        caption_at = self._assert_guarded(item, "caption")
        self.answer = live.VARIANT_JSON
        self._assert_guarded(item, "variants", variant_variable="hook")
        self.assertEqual(self._gen(item)[1]["generated_at"], caption_at)
        self.answer = dict(live.VARIANT_JSON, variant_variable="cta")
        self.assertEqual(self._gen(item, "variants", variant_variable="cta")[0], 200)

    def test_regenerating_reels_needs_confirmation(self) -> None:
        self.release.set()
        self.answer = live.REELS_JSON
        self._assert_guarded(self.brief(fmt="reel"), "reels")

    def test_llm_flag_from_db_opens_the_route(self) -> None:
        from ptt_meta import cr_api

        item = self.brief()
        self.release.set()
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM feature_flag_states WHERE tenant_id = %s AND flag_name = %s", (live.TENANT_A, LLM))
            cur.execute("INSERT INTO feature_flag_states (tenant_id, flag_name, scope, enabled, updated_by, last_reason) "
                        "VALUES (%s, %s, 'tenant', true, 'editor', 'bat thu nghiem')", (live.TENANT_A, LLM))
        self.addCleanup(self.one, "DELETE FROM feature_flag_states WHERE flag_name = %s RETURNING 1", (LLM,))
        who = cr_api.Identity(tenant=live.TENANT_A, actor="editor", kind="staff", request_id="req-00003", client_scope="*")
        body = json.dumps({"client_id": live.CLIENT_A}).encode()

        def run() -> tuple[int, dict[str, Any]]:
            deps = cr_api.Deps(repo=None, environ=dict(os.environ), connect=self.app_connect)
            return cr_api.dispatch(deps, who, "POST", f"/content-generation/items/{item}/caption", {}, body)

        os.environ[LLM] = "0"
        self.assertEqual(run(), (404, {"error": "content_generation_disabled"}))
        del os.environ[LLM]
        status, payload = run()
        self.assertEqual(status, 200, payload)

    def test_full_slots_still_report_a_duplicate(self) -> None:
        from ptt_meta import cr_api

        item, other = self.brief(), self.brief()
        who = cr_api.Identity(tenant=live.TENANT_A, actor="editor", kind="staff", request_id="req-00002", client_scope="*")
        deps = cr_api.Deps(repo=None, environ=dict(os.environ), connect=self.app_connect)
        body = json.dumps({"client_id": live.CLIENT_A}).encode()
        lanes = cr_api._Lanes(slots=1)
        worker = threading.Thread(target=lanes.run, args=(deps, who, "POST", f"/content-generation/items/{item}/caption", {}, body))
        worker.start()
        try:
            self.assertTrue(self.entered.wait(10))
            run = lambda i: lanes.run(deps, who, "POST", f"/content-generation/items/{i}/caption", {}, body)  # noqa: E731
            self.assertEqual(run(item), (409, {"error": "generation_in_progress"}))
            self.assertEqual(run(other), (503, {"error": "generation_busy"}))
        finally:
            self.release.set()
            worker.join(15)

    def test_lock_is_released_after_a_failure(self) -> None:
        item = self.brief()
        with mock.patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")):
            self.assertEqual(self._gen(item)[0], 400)
        self._wait_unlocked()
        self.assertEqual(self._counts(item), (0, 0))

    def test_result_is_stored_once_after_the_caller_gave_up(self) -> None:
        import logging

        from werkzeug.serving import make_server

        from ptt_meta import cr_api
        from ptt_meta.cr_api_signature import HEADERS, KEY_ENV, sign

        os.environ[KEY_ENV] = SIGNING
        quiet = mock.patch.object(logging.getLogger("werkzeug"), "disabled", True)
        quiet.start()
        self.addCleanup(quiet.stop)
        item = self.brief()
        deps = cr_api.Deps(repo=None, environ=dict(os.environ), connect=self.app_connect)
        server = make_server("127.0.0.1", 0, cr_api.create_app(lambda: deps), threaded=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        path = f"{cr_api.PREFIX}/content-generation/items/{item}/caption"
        body = json.dumps({"client_id": live.CLIENT_A}).encode()
        values = {"tenant": live.TENANT_A, "client": "", "client_scope": "*", "actor": "editor", "kind": "staff",
                  "request_id": str(uuid.uuid4()), "timestamp": str(int(time.time())), "nonce": uuid.uuid4().hex}
        values["signature"] = sign(SIGNING, "POST", path, body, *values.values())
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
        conn.request("POST", path, body=body, headers={HEADERS[k]: v for k, v in values.items()})
        self.assertTrue(self.entered.wait(10))
        conn.sock.settimeout(0.2)
        with self.assertRaises(OSError):
            conn.getresponse()
        conn.close()

        self.assertEqual(self._gen(item)[0], 409)
        self.release.set()
        self._wait_unlocked()
        self.assertEqual(self.one("SELECT caption FROM content_items WHERE id = %s", (item,))[0],
                         live.CAPTION_JSON["caption"])
        self.assertEqual(self._counts(item), (1, 1))
        self.assertEqual(self.one("SELECT status FROM meta_llm_spend WHERE tenant_id = %s", (live.TENANT_A,))[0], "posted")
        self.assertEqual(self._gen(item)[1]["error"], "already_generated")
        self.assertEqual(self.calls, 1)

    def test_generation_works_with_the_rls_flag_on(self) -> None:
        os.environ[RLS] = "1"
        self.release.set()
        item = self.brief()
        status, payload = self._gen(item)
        self.assertEqual(status, 200, payload)
        self.assertEqual(self._counts(item), (1, 1))

    def test_rls_flag_decides_what_the_app_role_sees(self) -> None:
        from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

        self.brief()

        def seen(table: str, tenant: str | None) -> int:
            conn = self.app_connect()
            try:
                if tenant:
                    with tenant_context(tenant):
                        apply_connection_scope(conn)
                else:
                    apply_connection_scope(conn)
                with conn.cursor() as cur:
                    cur.execute(f"SELECT count(*) FROM {table} WHERE tenant_id = %s", (live.TENANT_A,))
                    return cur.fetchone()[0]
            finally:
                conn.close()

        self.assertEqual(seen("clients", None), 1)
        self.assertEqual(seen("content_items", None), 0)
        os.environ[RLS] = "1"
        self.assertEqual(seen("clients", None), 0)
        self.assertEqual(seen("clients", live.TENANT_B), 0)
        self.assertEqual(seen("clients", live.TENANT_A), 1)
        self.assertEqual(seen("content_items", live.TENANT_A), 1)


class TestGrantFileDb(unittest.TestCase):
    """Runs the file on stub tables in its own database, so the shared fixture keeps its privileges."""

    def test_file_applies_twice_and_every_check_is_true(self) -> None:
        url = live._require_safe_url()
        admin = live._connect(url)
        self.addCleanup(admin.close)
        name = f"grants_test_{uuid.uuid4().hex[:8]}"
        with admin.cursor() as cur:
            cur.execute(f"CREATE DATABASE {name}")
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (live.APP_ROLE,))
            created = cur.fetchone() is None
            if created:
                cur.execute(f"CREATE ROLE {live.APP_ROLE} NOSUPERUSER NOBYPASSRLS")

        def cleanup() -> None:
            with admin.cursor() as cur:
                cur.execute(f"DROP DATABASE {name}")
                if created:
                    cur.execute(f"DROP ROLE {live.APP_ROLE}")

        self.addCleanup(cleanup)
        conn = live._connect(urlparse(url)._replace(path="/" + name).geturl())
        self.addCleanup(conn.close)
        need = re.findall(r"\('(\w+)', '(\w+)', (?:'(\w+)'|NULL)\)", GRANTS)
        columns: dict[str, set[str]] = {}
        for table, _priv, col in need:
            columns.setdefault(table, {"stub"}).add(col or "stub")
        with conn.cursor() as cur:
            for table, cols in columns.items():
                cur.execute(f"CREATE TABLE {table} ({', '.join(c + ' int' for c in sorted(cols))})")
            given = {(t, p) for privs, t in re.findall(r"GRANT (.+?) ON public\.(\w+) TO", GRANTS)
                     for p in re.sub(r" \(.*\)", "", privs).split(", ")}
            for table, priv, _col in need:
                if (table, priv) not in given:
                    cur.execute(f"GRANT {priv} ON {table} TO {live.APP_ROLE}")
            cur.execute("CREATE FUNCTION ptt_meta_k0_active() RETURNS boolean LANGUAGE sql AS 'SELECT false'")
            cur.execute(GRANTS)
            cur.execute(GRANTS)
            rows = cur.fetchall()
        self.assertEqual(len(rows), len(need) + 1)
        self.assertEqual([r for r in rows if not r[2]], [])


if __name__ == "__main__":
    unittest.main()
