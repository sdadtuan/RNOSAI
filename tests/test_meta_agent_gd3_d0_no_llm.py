"""AC-29: Executor, WorkflowPort and MetaWriteMock modules have no path to an LLM.

Extends the C14 check (agent_roles.py has no model call) to every current and future
module of the GĐ3 write path, matched by file name, and follows imports into every
package of this repo transitively (static, relative, __import__ and importlib) so a
helper cannot smuggle a model client in.
"""
from __future__ import annotations

import ast
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "ptt_meta"
TS_DIR = ROOT / "services/ptt-crm-api/src/meta-agent"

# File-name patterns of the write path. New Executor / WorkflowPort / MetaWrite modules
# are picked up without editing this test.
PY_PATTERNS = (
    "executor*.py",
    "*_executor.py",
    "workflow_*.py",
    "meta_write*.py",
    "write_gateway*.py",
    "change_request*.py",
    "kill_switch*.py",
    "circuit_breaker*.py",
    "preflight*.py",
    "policy_params*.py",
    "meta_policy*.py",
    "cr_approvals*.py",
    "cr_server_inputs*.py",
    "cr_verify*.py",
    "cr_rollback*.py",
    "*approval*.py",
    "token_crypto*.py",
    "token_vault*.py",
    "gateway*.py",
    "token_reencrypt*.py",
    "full_access_counter*.py",
    # GĐ3 D10: autonomy levels, gates and L3 playbooks.
    "autonomy*.py",
    "trust_score*.py",
    "backtest*.py",
    "playbook*.py",
    "l2_*.py",
    "l3_*.py",
    # GĐ3 D13: internal GĐ3 API (signature, views), notifications and the per-tenant recommendation job.
    "cr_api*.py",
    "gd3_notify*.py",
    "budget_recommend_job*.py",
    # GĐ3 D14: Postgres store for meta_recommendations used by the per-tenant job.
    "recommendation_pg_store*.py",
    # GĐ3 D11: PAUSED draft campaigns, creative upload, the draft gateway / fake and the server-side facts.
    "ads_ops*.py",
    "creative_upload*.py",
    "draft_gateway*.py",
    "draft_campaigns*.py",
    "meta_draft_mock*.py",
    "cr_api_facts*.py",
    # GĐ3 D12: A/B tests, audiences (and their fake), creative bandit, the append-only ledger.
    "experiments*.py",
    "audiences*.py",
    "creative_bandit*.py",
    "gd3_ledger*.py",
    "meta_audience_mock*.py",
)
D10_MODULES = ("autonomy", "autonomy_grant", "autonomy_promotion", "autonomy_repo", "trust_score", "backtest",
               "l2_gate", "l3_gate", "playbook_l3")
D13_MODULES = ("cr_api", "cr_api_signature", "cr_api_views", "gd3_notify", "budget_recommend_job")
D14_MODULES = ("recommendation_pg_store",)
D11_MODULES = ("ads_ops", "creative_upload", "draft_gateway", "draft_campaigns", "meta_draft_mock", "cr_api_facts")
D12_MODULES = ("experiments", "audiences", "creative_bandit", "gd3_ledger", "meta_audience_mock")
# GĐ3 D14 safety suite and the e2e seed: test code that drives the write path must not reach a model either.
D14_TEST_MODULES = ("tests.test_meta_agent_gd3_safety", "tests.gd3_e2e_seed", "tests.gd3_e2e_draft_seed",
                    "tests.meta_agent_gd3_d11_support")
TS_PATTERN = re.compile(r"(executor|workflow|meta-write|write-gateway|change-request|approval|meta-gd3)", re.I)
TS_DIRS = (TS_DIR, ROOT / "services/ptt-crm-api/src/campaign-writes", ROOT / "services/ptt-crm-api/src/meta-intelligence")

FORBIDDEN_MODULES = re.compile(
    r"^(openai|anthropic|xai|xai_sdk|groq|cohere|mistralai|google\.generativeai|litellm|langchain\w*"
    r"|ptt_meta\.llm\w*|ptt_meta\.narrative_report|ptt_meta\.chat_read)(\.|$)"
)
FORBIDDEN_TEXT = re.compile(r"api\.openai\.com|api\.anthropic\.com|api\.x\.ai|generativelanguage\.googleapis", re.I)
TS_FORBIDDEN = re.compile(
    r"""from\s+['"](openai|@anthropic-ai/[\w-]+|@ai-sdk/[\w-]+|ai|groq-sdk)['"]|require\(['"](openai|@anthropic-ai)"""
    r"""|from\s+['"][./\w-]*llm[\w.-]*['"]""",
    re.I,
)


# Top-level packages of this repo (a directory with __init__.py). Imports into any of them
# are followed, so a detour through ptt_crm, ptt_jobs, ptt_temporal... is still checked.
INTERNAL_PACKAGES = frozenset(p.parent.name for p in ROOT.glob("*/__init__.py"))
_DYNAMIC_IMPORTERS = {"import_module", "__import__"}


def _imports(source: str, module: str, internal: frozenset[str] = INTERNAL_PACKAGES) -> set[str]:
    names: set[str] = set()
    package = module.rsplit(".", 1)[0]
    tree = ast.parse(source)
    importlib_names = {"importlib"}
    importer_names = {"__import__"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "importlib":
                    importlib_names.add(alias.asname or "importlib")
        elif isinstance(node, ast.ImportFrom) and node.module == "importlib" and not node.level:
            for alias in node.names:
                if alias.name in _DYNAMIC_IMPORTERS:
                    importer_names.add(alias.asname or alias.name)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                base = f"{package}.{base}".rstrip(".")
            names.add(base)
            if base.split(".")[0] in internal:
                names.update(f"{base}.{alias.name}" for alias in node.names)
        elif isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant):
            func = node.func
            dynamic = (isinstance(func, ast.Name) and func.id in importer_names) or (
                isinstance(func, ast.Attribute)
                and func.attr in _DYNAMIC_IMPORTERS
                and isinstance(func.value, ast.Name)
                and func.value.id in importlib_names
            )
            if dynamic:
                names.add(str(node.args[0].value))
    return names


def _read_repo_module(name: str) -> str:
    path = ROOT.joinpath(*name.split("."))
    for candidate in (path.with_suffix(".py"), path / "__init__.py"):
        if candidate.is_file():
            return candidate.read_text(encoding="utf-8")
    raise FileNotFoundError(name)


def llm_paths(module: str, read=_read_repo_module, internal: frozenset[str] = INTERNAL_PACKAGES) -> list[str]:
    """Return 'a -> b -> openai' chains from `module` to a forbidden module or host string."""
    found: list[str] = []
    seen: set[str] = set()

    def visit(name: str, chain: list[str]) -> None:
        if name in seen:
            return
        seen.add(name)
        try:
            source = read(name)
        except FileNotFoundError:
            return
        if FORBIDDEN_TEXT.search(source):
            found.append(" -> ".join(chain + ["<llm host string>"]))
        imported_names = _imports(source, name, internal)
        bad = {n for n in imported_names if FORBIDDEN_MODULES.match(n)}
        for imported in sorted(imported_names):
            # E3 content generation shares the signed internal API and is allowed to call the LLM gateway.
            # The Meta write path itself still must not reach a model: stop before the content modules.
            if imported.startswith("ptt_meta.content_"):
                continue
            if imported in bad:
                if not any(imported.startswith(f"{other}.") for other in bad):
                    found.append(" -> ".join(chain + [imported]))
            elif imported.split(".")[0] in internal and imported != name:
                visit(imported, chain + [imported])

    visit(module, [module])
    return found


def write_path_modules() -> list[str]:
    files = {path for pattern in PY_PATTERNS for path in PKG.glob(pattern)}
    return sorted(f"ptt_meta.{path.stem}" for path in files)


class TestNoLlmOnWritePath(unittest.TestCase):
    def test_write_path_modules_exist(self) -> None:
        modules = write_path_modules()
        self.assertIn("ptt_meta.workflow_port", modules)
        self.assertIn("ptt_meta.meta_write_mock", modules)
        self.assertIn("ptt_meta.workflow_worker", modules)
        self.assertIn("ptt_meta.change_requests", modules)
        self.assertIn("ptt_meta.kill_switches", modules)
        self.assertIn("ptt_meta.circuit_breakers", modules)
        self.assertIn("ptt_meta.write_gateway", modules)
        self.assertIn("ptt_meta.preflight", modules)
        self.assertIn("ptt_meta.policy_params", modules)
        self.assertIn("ptt_meta.meta_policy", modules)
        self.assertIn("ptt_meta.meta_policy_live", modules)
        self.assertIn("ptt_meta.cr_approvals", modules)
        self.assertIn("ptt_meta.cr_server_inputs", modules)
        self.assertIn("ptt_meta.executor", modules)
        self.assertIn("ptt_meta.cr_verify", modules)
        self.assertIn("ptt_meta.cr_rollback", modules)
        for module in ("token_crypto", "token_vault", "gateway", "token_reencrypt", "full_access_counter"):
            self.assertIn(f"ptt_meta.{module}", modules)
        for module in D10_MODULES + D13_MODULES + D14_MODULES + D11_MODULES + D12_MODULES:
            self.assertIn(f"ptt_meta.{module}", modules)

    def test_no_python_write_path_module_reaches_an_llm(self) -> None:
        for module in write_path_modules():
            self.assertEqual(llm_paths(module), [], module)
        self.assertEqual(llm_paths("ptt_meta.meta_policy"), [])
        self.assertEqual(llm_paths("ptt_meta.cr_approvals"), [])
        self.assertEqual(llm_paths("ptt_meta.cr_server_inputs"), [])
        self.assertEqual(llm_paths("ptt_meta.executor"), [])
        self.assertEqual(llm_paths("ptt_meta.cr_verify"), [])
        self.assertEqual(llm_paths("ptt_meta.cr_rollback"), [])
        self.assertEqual(llm_paths("ptt_meta.gateway"), [])
        for module in ("token_crypto", "token_vault", "token_reencrypt", "full_access_counter"):
            self.assertEqual(llm_paths(f"ptt_meta.{module}"), [], module)
        for module in D10_MODULES + D13_MODULES + D14_MODULES + D11_MODULES + D12_MODULES:
            self.assertEqual(llm_paths(f"ptt_meta.{module}"), [], module)

    def test_d14_safety_and_e2e_test_code_reaches_no_llm(self) -> None:
        internal = INTERNAL_PACKAGES | {"tests"}
        for module in D14_TEST_MODULES:
            self.assertTrue(ROOT.joinpath(*module.split(".")).with_suffix(".py").is_file(), module)
            self.assertEqual(llm_paths(module, internal=internal), [], module)
        ui_specs = [p for app in ("ops-web", "portal-web") for p in (ROOT / "services" / app / "e2e").glob("meta-agent-gd3-d14*.ts")]
        self.assertEqual(len(ui_specs), 6)
        for path in ui_specs:
            self.assertIsNone(TS_FORBIDDEN.search(path.read_text(encoding="utf-8")), str(path))

    def test_no_ts_write_path_file_imports_an_llm(self) -> None:
        scanned = []
        for ts_dir in TS_DIRS:
            for path in ts_dir.rglob("*.ts"):
                if TS_PATTERN.search(path.name):
                    scanned.append(path.name)
                    self.assertIsNone(TS_FORBIDDEN.search(path.read_text(encoding="utf-8")), str(path))
        self.assertIn("change-requests.ts", scanned)
        self.assertIn("change-requests.repository.ts", scanned)
        self.assertIn("meta-cr-approval.util.ts", scanned)
        for name in ("meta-gd3.service.ts", "meta-gd3-signature.ts", "meta-gd3-routes.ts", "meta-gd3.controllers.ts",
                     "meta-gd3.cr-api.e2e.spec.ts"):
            self.assertIn(name, scanned)

    def test_checker_catches_direct_relative_and_transitive_imports(self) -> None:
        fake = {
            "ptt_meta.executor_bad": "from ptt_meta import helper_ok\nimport ptt_meta.helper_llm\n",
            "ptt_meta.helper_ok": "import json\n",
            "ptt_meta.helper_llm": "from .llm_gateway import complete\n",
            "ptt_meta.executor_direct": "import anthropic\n",
            "ptt_meta.executor_host": "URL = 'https://api.openai.com/v1'\n",
            "ptt_meta.executor_dyn": "m = __import__('openai')\n",
        }

        def read(name: str) -> str:
            if name not in fake:
                raise FileNotFoundError(name)
            return fake[name]

        self.assertEqual(
            llm_paths("ptt_meta.executor_bad", read),
            ["ptt_meta.executor_bad -> ptt_meta.helper_llm -> ptt_meta.llm_gateway"],
        )
        self.assertTrue(llm_paths("ptt_meta.executor_direct", read))
        self.assertTrue(llm_paths("ptt_meta.executor_host", read))
        self.assertTrue(llm_paths("ptt_meta.executor_dyn", read))
        self.assertTrue(TS_FORBIDDEN.search("import OpenAI from 'openai';"))
        self.assertTrue(TS_FORBIDDEN.search("import { x } from './meta-llm.service';"))
        self.assertIsNone(TS_FORBIDDEN.search("import { Pool } from 'pg';"))

    def test_checker_catches_importlib_and_other_internal_packages(self) -> None:
        internal = frozenset({"ptt_meta", "ptt_crm", "ptt_jobs", "ptt_temporal"})
        fake = {
            "ptt_meta.executor_il": "import importlib\nm = importlib.import_module('openai')\n",
            "ptt_meta.executor_il_alias": "import importlib as il\nm = il.import_module('anthropic.types')\n",
            "ptt_meta.executor_il_from": "from importlib import import_module as load\nm = load('openai')\n",
            "ptt_meta.executor_il_dunder": "import importlib\nm = importlib.__import__('openai')\n",
            "ptt_meta.executor_x": "from ptt_crm import helper\n",
            "ptt_crm.helper": "from ptt_jobs.relay import run\n",
            "ptt_jobs.relay": "import importlib\nclient = importlib.import_module('openai')\n",
            "ptt_meta.executor_t": "import ptt_temporal.activities\n",
            "ptt_temporal.activities": "from ptt_meta.llm_gateway import complete\n",
            "ptt_meta.executor_ok": "import importlib\nm = importlib.import_module('json')\nfrom ptt_crm import safe\n",
            "ptt_crm.safe": "import datetime\n",
        }

        def read(name: str) -> str:
            if name not in fake:
                raise FileNotFoundError(name)
            return fake[name]

        for module in ("executor_il", "executor_il_alias", "executor_il_from", "executor_il_dunder"):
            self.assertTrue(llm_paths(f"ptt_meta.{module}", read, internal), module)
        self.assertEqual(
            llm_paths("ptt_meta.executor_x", read, internal),
            ["ptt_meta.executor_x -> ptt_crm.helper -> ptt_jobs.relay -> openai"],
        )
        self.assertEqual(
            llm_paths("ptt_meta.executor_t", read, internal),
            ["ptt_meta.executor_t -> ptt_temporal.activities -> ptt_meta.llm_gateway"],
        )
        self.assertEqual(llm_paths("ptt_meta.executor_ok", read, internal), [])

    def test_repo_packages_are_followed(self) -> None:
        for name in ("ptt_meta", "ptt_crm", "ptt_jobs", "ptt_temporal"):
            self.assertIn(name, INTERNAL_PACKAGES)


if __name__ == "__main__":
    unittest.main()
