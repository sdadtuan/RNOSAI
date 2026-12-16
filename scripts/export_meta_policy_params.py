"""Write the Meta Agent policy parameter catalogue as JSON for the NestJS API.

Single source: ptt_meta/policy_params.py. The API only reads the JSON file; it does not hold
its own copy of any number. tests/test_meta_agent_gd2_c20.py fails when the file is stale.

    python3 scripts/export_meta_policy_params.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "services" / "ptt-crm-api" / "src" / "meta-agent" / "policy-params.generated.json"


def catalogue() -> list[dict]:
    sys.path.insert(0, str(ROOT))
    from ptt_meta.policy_params import load_policy_defaults

    return [
        {"key": item.key, "value": item.value, "source": item.source, "status": item.status}
        for item in load_policy_defaults()
    ]


def render() -> str:
    return json.dumps(catalogue(), ensure_ascii=False, indent=2, sort_keys=False) + "\n"


if __name__ == "__main__":
    TARGET.write_text(render(), encoding="utf-8")
    print(f"wrote {TARGET.relative_to(ROOT)}")
