"""Server-side prerequisite catalog for enabling Meta Agent flags. Readers are injected."""
from __future__ import annotations

from typing import Any, Iterable

CONTENT = {
    "planning": "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
    "generation": "PTT_META_AGENT_CONTENT_GENERATION_ENABLED",
    "claim": "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED",
    "assets": "PTT_META_AGENT_ASSET_GENERATION_ENABLED",
    "compliance": "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED",
    "image": "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
    "approval": "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED",
    "channels": "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED",
    "publish": "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED",
    "publish_real": "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
    "k6": "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED",
    "insights": "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED",
    "ca1": "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED",
}

GD4 = {
    "attr": "PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED",
    "cpql": "PTT_META_AGENT_CRM_CPQL_ENABLED",
    "revenue": "PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED",
    "kpi": "PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED",
}

GD3 = {
    "kill": "PTT_META_AGENT_KILL_SWITCH_ENABLED",
    "breakers": "PTT_META_AGENT_BREAKERS_ENABLED",
    "gateway": "PTT_META_AGENT_WRITE_GATEWAY_ENABLED",
    "approval": "PTT_META_AGENT_CR_APPROVAL_ENABLED",
    "executor": "PTT_META_AGENT_EXECUTOR_ENABLED",
    "real": "PTT_META_AGENT_GD3_REAL_WRITE_ENABLED",
    "l2": "PTT_META_AGENT_L2_AUTO_ENABLED",
    "l3": "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED",
}

DEPENDS_ON: dict[str, tuple[str, ...]] = {
    CONTENT["generation"]: ("PTT_META_AGENT_LLM_ENABLED", CONTENT["planning"]),
    CONTENT["image"]: (CONTENT["compliance"], CONTENT["claim"]),
    CONTENT["approval"]: (CONTENT["compliance"],),
    CONTENT["publish"]: (CONTENT["approval"], CONTENT["channels"]),
    CONTENT["publish_real"]: (
        CONTENT["publish"],
        CONTENT["compliance"],
        CONTENT["image"],
        CONTENT["approval"],
        CONTENT["channels"],
        CONTENT["k6"],
    ),
    CONTENT["insights"]: (CONTENT["publish"],),
    CONTENT["ca1"]: (CONTENT["approval"], CONTENT["compliance"], CONTENT["publish"]),
    CONTENT["k6"]: (CONTENT["publish"],),
    GD4["kpi"]: (GD4["cpql"], GD4["revenue"], GD4["attr"]),
    GD3["real"]: (GD3["kill"], GD3["breakers"], GD3["gateway"], GD3["approval"], GD3["executor"]),
    GD3["l2"]: (GD3["executor"], GD3["approval"]),
    GD3["l3"]: (GD3["l2"],),
}

DANGEROUS_FLAGS = frozenset(
    {
        CONTENT["publish_real"],
        GD3["real"],
        CONTENT["ca1"],
        CONTENT["insights"],
        CONTENT["image"],
        GD4["kpi"],
        GD3["l2"],
        GD3["l3"],
    }
)

CONTENT_MIGRATIONS = (
    "content-gd1-schema",
    "content-e2-planning",
    "content-e3-generation",
    "content-e4-compliance",
    "content-e5-assets",
    "content-e6-approval",
    "content-e7-channels",
    "content-e8-publish-queue",
    "content-e9-safety-takedown",
    "content-e10-insights-boost",
    "content-e11-ca1-auto",
)
GD4_MIGRATIONS = ("gd4-4a-crm-attr", "gd4-4b-cpql-rev")
GD3_MIGRATIONS = ("gd3-d1-workflow", "gd3-d1-risk-controls", "gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "s2-4-schema-rls")


def flags_depending_on(flag_name: str) -> tuple[str, ...]:
    found: set[str] = set()
    stack = [flag_name]
    while stack:
        current = stack.pop()
        for name, deps in DEPENDS_ON.items():
            if current in deps and name not in found:
                found.add(name)
                stack.append(name)
    return tuple(sorted(found))


def _item(check_id: str, ok: bool, blocking: bool, hint: str) -> dict[str, Any]:
    return {"id": check_id, "ok": bool(ok), "blocking": blocking, "hint": hint}


def _flag_on(reader: dict[str, Any], name: str) -> bool:
    flags = reader.get("flags") or {}
    return bool(flags.get(name))


def evaluate_prerequisites(flag_name: str, reader: dict[str, Any]) -> list[dict[str, Any]]:
    """Return checks. `reader` is a plain dict so tests never touch the network or a real DB."""
    checks: list[dict[str, Any]] = []
    for dep in DEPENDS_ON.get(flag_name, ()):
        checks.append(
            _item("flag:" + dep, _flag_on(reader, dep), True, "Bật cờ phụ thuộc trước: " + dep)
        )

    migrations = set(reader.get("migrations") or [])
    needed: Iterable[str] = ()
    if flag_name.startswith("PTT_META_AGENT_CONTENT_") or flag_name == CONTENT["assets"]:
        needed = CONTENT_MIGRATIONS
    elif flag_name.startswith("PTT_META_AGENT_CRM_"):
        needed = GD4_MIGRATIONS
    elif flag_name in GD3.values() or flag_name.endswith("_REAL_WRITE_ENABLED"):
        needed = GD3_MIGRATIONS
    for version in needed:
        checks.append(
            _item("migration:" + version, version in migrations, True, "Áp migration " + version)
        )

    secrets = reader.get("secrets") or {}
    if flag_name in {CONTENT["generation"], "PTT_META_AGENT_LLM_ENABLED"}:
        checks.append(_item("secret:llm", bool(secrets.get("llm")), True, "Cần LLM key (chỉ kiểm tra có mặt)"))
    if flag_name in {CONTENT["channels"], CONTENT["publish_real"], GD3["real"]}:
        checks.append(_item("secret:page_token", bool(secrets.get("page_token")), True, "Cần token Page/IG trong vault"))
        checks.append(_item("secret:vault_key", bool(secrets.get("vault_key")), True, "Cần khóa mã hóa vault"))

    if flag_name == CONTENT["image"]:
        langs = set(reader.get("tesseract_langs") or [])
        checks.append(
            _item("tesseract_vie_eng", {"vie", "eng"} <= langs, True, "Cài tesseract với gói vie và eng")
        )

    if flag_name in {CONTENT["assets"], CONTENT["publish_real"], CONTENT["image"]}:
        checks.append(_item("storage_dir", bool(reader.get("storage_ok")), True, "Thư mục PTT_META_ASSET_STORAGE_DIR phải tồn tại"))
        checks.append(
            _item("public_media_https", bool(reader.get("media_https")), True, "Cấu hình public_media_base_url bắt đầu bằng https://")
        )

    if flag_name == CONTENT["publish_real"]:
        checks.append(
            _item("pilot_target_ids", bool(reader.get("pilot_ids")), True, "Khai báo PILOT_TARGET_IDS (chữ số). Rỗng = chặn tất cả")
        )
        checks.append(_item("qc12_owner", bool(str(reader.get("qc12_owner") or "").strip()), True, "Khai báo qc12_owner_id"))

    if flag_name == GD3["real"]:
        checks.append(
            _item("write_pilot_accounts", bool(reader.get("write_accounts")), True, "Khai báo tài khoản quảng cáo pilot")
        )

    if flag_name == GD4["kpi"]:
        checks.append(_item("cpql_maturity_7", int(reader.get("cpql_days") or 0) >= 7, True, "Cần tối thiểu 7 ngày dữ liệu CPQL"))
        checks.append(_item("roas_maturity_30", int(reader.get("roas_days") or 0) >= 30, True, "Cần tối thiểu 30 ngày dữ liệu ROAS"))

    write_like = flag_name in {CONTENT["publish_real"], GD3["real"], CONTENT["ca1"], CONTENT["publish"]}
    if write_like:
        checks.append(_item("k0_clear", not bool(reader.get("k0_active")), True, "K0 đang chặn ghi"))
    if flag_name in {CONTENT["publish_real"], CONTENT["publish"]}:
        checks.append(_item("k6_clear", not bool(reader.get("k6_active")), True, "K6 đang chặn đăng"))

    attestations = reader.get("attestations") or {}
    if flag_name in DANGEROUS_FLAGS:
        checks.append(
            _item(
                "attestation:meta_app_review",
                bool(attestations.get("meta_app_review")),
                True,
                "Owner xác nhận Meta App Review / quy trình",
            )
        )
    return checks


def blocking_failures(checks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [item for item in checks if item.get("blocking") and not item.get("ok")]
