"""AC-29: Executor, WorkflowPort and MetaWriteMock modules have no path to an LLM.

Extends the C14 check (agent_roles.py has no model call) to every current and future
module of the GĐ3 write path, matched by file name, and follows ptt_meta imports
transitively so a helper cannot smuggle a model client in.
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
PY_PATTERNS = ("executor*.py", "*_executor.py", "workflow_*.py", "meta_write*.py", "write_gateway*.py")
TS_PATTERN = re.compile(r"(executor|workflow|meta-write|write-gateway)", re.I)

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


def _imports(source: str, module: str) -> set[str]:
    names: set[str] = set()
    package = module.rsplit(".", 1)[0]
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                base = f"{package}.{base}".rstrip(".")
            names.add(base)
            if base == "ptt_meta":
                names.update(f"{base}.{alias.name}" for alias in node.names)
        elif isinstance(node, ast.Call) and getattr(node.func, "id", None) == "__import__":
            if node.args and isinstance(node.args[0], ast.Constant):
                names.add(str(node.args[0].value))
    return names


def llm_paths(module: str, read=lambda m: (PKG / f"{m.split('.', 1)[1]}.py").read_text(encoding="utf-8")) -> list[str]:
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
        for imported in sorted(_imports(source, name)):
            if FORBIDDEN_MODULES.match(imported):
                found.append(" -> ".join(chain + [imported]))
            elif imported.startswith("ptt_meta.") and imported.count(".") == 1:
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

    def test_no_python_write_path_module_reaches_an_llm(self) -> None:
        for module in write_path_modules():
            self.assertEqual(llm_paths(module), [], module)

    def test_no_ts_write_path_file_imports_an_llm(self) -> None:
        for path in TS_DIR.rglob("*.ts"):
            if TS_PATTERN.search(path.name):
                self.assertIsNone(TS_FORBIDDEN.search(path.read_text(encoding="utf-8")), str(path))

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


if __name__ == "__main__":
    unittest.main()
