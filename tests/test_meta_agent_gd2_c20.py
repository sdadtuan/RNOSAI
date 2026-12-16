"""C20: the API reads policy parameters from a generated JSON file. It must match Python."""
from __future__ import annotations

import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _exporter():
    spec = importlib.util.spec_from_file_location("export_meta_policy_params", ROOT / "scripts" / "export_meta_policy_params.py")
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class PolicyParamsExportTests(unittest.TestCase):
    def test_generated_json_matches_python_catalogue(self) -> None:
        module = _exporter()
        on_disk = json.loads(module.TARGET.read_text(encoding="utf-8"))
        self.assertEqual(on_disk, json.loads(json.dumps(module.catalogue())), "run: python3 scripts/export_meta_policy_params.py")

    def test_unset_values_stay_null_in_the_export(self) -> None:
        rows = {row["key"]: row for row in _exporter().catalogue()}
        for key, row in rows.items():
            if row["status"] == "null":
                self.assertIsNone(row["value"], key)
        self.assertEqual(rows["autonomy.max_level"]["value"], "L1")

    def test_audit_chain_vector_used_by_the_node_writer(self) -> None:
        """The Node writer repeats this chain. Both sides must give the same hash for the same row."""
        from ptt_meta.audit_log import GENESIS_HASH, canonical_record, chain_hash

        row = {
            "seq": 1,
            "tenant_id": "00000000-0000-4000-8000-00000000000a",
            "actor": "11111111-0000-4000-8000-00000000000a",
            "action": "meta_agent.autonomy.set",
            "object_ref": "autonomy:a1:act_000001",
            "before": {"level": "L0"},
            "after": {"level": "L1"},
            "request_id": None,
            "created_at": "2026-12-16T08:00:00.123456Z",
            "prev_hash": GENESIS_HASH,
        }
        digest = chain_hash(GENESIS_HASH, canonical_record(row))
        self.assertEqual(digest, VECTOR_HASH)


VECTOR_HASH = "604854b30d318049b61c5e512104bc4c9f461a43065f22dd1491721c92ad3689"

if __name__ == "__main__":
    unittest.main()
