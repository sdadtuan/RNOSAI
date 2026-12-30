#!/usr/bin/env python3
"""Read-only preflight for Content Agent and GĐ4 migrations.

Never ALTER, GRANT, CREATE, or apply a migration. Connection comes from --dsn or
PG* environment variables already in the process. Does not read .env files and
does not print the connection string or password.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SPECS = ROOT / "docs" / "specs"
VERSION_RE = re.compile(
    r"INSERT INTO schema_migrations\s*\(\s*version\s*,\s*description\s*\)\s*"
    r"VALUES\s*\(\s*'([^']+)'",
    re.IGNORECASE | re.DOTALL,
)

CONTENT_STEPS = (
    ("E1", "content-gd1-schema", "docs/specs/2026-12-22-meta-agent-content-gd1-schema.sql",
     ("b3-tenant-nullable", "b3-tenant-notnull", "b4-tenant-rbac", "b15-brand-kb", "b16-sac")),
    ("E2", "content-e2-planning", "docs/specs/2026-12-22-meta-agent-content-e2-planning.sql",
     ("content-gd1-schema",)),
    ("E3", "content-e3-generation", "docs/specs/2026-12-23-meta-agent-content-e3-generation.sql",
     ("content-e2-planning",)),
    ("E4", "content-e4-compliance", "docs/specs/2026-12-24-meta-agent-content-e4-compliance.sql",
     ("content-e3-generation",)),
    ("E5", "content-e5-assets", "docs/specs/2026-12-25-meta-agent-content-e5-assets.sql",
     ("content-e4-compliance",)),
    ("E6", "content-e6-approval", "docs/specs/2026-12-26-meta-agent-content-e6-approval.sql",
     ("content-e5-assets",)),
    ("E7", "content-e7-channels", "docs/specs/2026-12-27-meta-agent-content-e7-channels.sql",
     ("content-e6-approval",)),
    ("E8", "content-e8-publish-queue", "docs/specs/2026-12-28-meta-agent-content-e8-publish-queue.sql",
     ("content-e7-channels",)),
    ("E9", "content-e9-safety-takedown", "docs/specs/2026-12-29-meta-agent-content-e9-safety-takedown.sql",
     ("content-e8-publish-queue",)),
    ("E10", "content-e10-insights-boost", "docs/specs/2026-12-30-meta-agent-content-e10-insights-boost.sql",
     ("content-e9-safety-takedown",)),
    ("E11", "content-e11-ca1-auto", "docs/specs/2026-12-31-meta-agent-content-e11-ca1-auto.sql",
     ("content-e10-insights-boost",)),
)
GD4_STEPS = (
    ("4A", "gd4-4a-crm-attr", "docs/specs/2027-01-02-meta-agent-gd4-4a-crm-attribution.sql",
     ("c18-utm",)),
    ("4B", "gd4-4b-cpql-rev", "docs/specs/2027-01-03-meta-agent-gd4-4b-cpql-revenue.sql",
     ("gd4-4a-crm-attr",)),
)

CONTENT_TABLES = (
    "content_pillars", "content_calendar", "content_items", "content_variants", "content_assets",
    "asset_provenance", "content_compliance_checks", "content_approvals", "content_generation_costs",
    "content_auto_approvals", "content_trust_scores", "client_delegations", "business_calendars",
    "business_holidays", "asset_generation_jobs", "asset_prompts", "asset_reviews",
    "content_approval_events", "content_crisis_events", "content_template_approvals",
    "meta_connections", "publish_targets", "publish_jobs", "publish_attempts",
    "content_kill_actions", "content_post_requests", "content_insights", "content_boost_proposals",
    "sac_decisions",
)
GD4_TABLES = (
    "meta_lead_attribution", "meta_quality_definitions", "meta_lead_quality_snapshots",
    "meta_revenue_attribution",
)
E1_TABLES = ("tenants", "clients", "tenant_role_templates", "tenant_role_assignments",
             "brand_kits", "kb_sources", "kb_claims", "meta_client_context")


def extract_version(path: Path) -> str | None:
    text = path.read_text(encoding="utf-8")
    found = VERSION_RE.findall(text)
    return found[-1] if found else None


def planned_versions(steps: tuple[tuple[str, str, str, tuple[str, ...]], ...]) -> tuple[list[dict[str, Any]], list[str]]:
    rows = []
    missing_extract = []
    for label, expected, relative, prereq in steps:
        path = ROOT / relative
        extracted = extract_version(path) if path.is_file() else None
        if extracted is None:
            missing_extract.append(relative)
        rows.append({
            "label": label,
            "expected": expected,
            "extracted": extracted,
            "length": None if extracted is None else len(extracted),
            "file": relative,
            "prereq": prereq,
        })
    return rows, missing_extract


def baseline_versions() -> tuple[list[dict[str, Any]], list[str]]:
    rows = []
    missing = []
    for path in sorted(SPECS.glob("*.sql")):
        name = path.name.lower()
        if name.endswith(".down.sql") or "rollback" in name:
            continue
        extracted = extract_version(path)
        if extracted is None:
            if "INSERT INTO schema_migrations" in path.read_text(encoding="utf-8"):
                missing.append(str(path.relative_to(ROOT)))
            continue
        rows.append({"file": str(path.relative_to(ROOT)), "extracted": extracted, "length": len(extracted)})
    return rows, missing


def connect(dsn: str | None) -> Any:
    import psycopg2

    if dsn:
        return psycopg2.connect(dsn)
    kwargs = {
        "host": os.environ.get("PGHOST", "127.0.0.1"),
        "port": os.environ.get("PGPORT", "5432"),
        "dbname": os.environ.get("PGDATABASE", ""),
        "user": os.environ.get("PGUSER", ""),
    }
    password = os.environ.get("PGPASSWORD")
    if password:
        kwargs["password"] = password
    if not kwargs["dbname"] or not kwargs["user"]:
        raise SystemExit("missing database connection: pass --dsn or PGHOST/PGDATABASE/PGUSER")
    return psycopg2.connect(**kwargs)


def version_column(cur: Any) -> dict[str, Any]:
    cur.execute(
        """
        SELECT data_type, character_maximum_length, udt_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'schema_migrations' AND column_name = 'version'
        """
    )
    row = cur.fetchone()
    if row is None:
        return {"ok": False, "reason": "schema_migrations.version missing"}
    data_type, length, udt = row
    if data_type == "text" or udt == "text":
        return {"ok": True, "type": "text", "length": None}
    if data_type == "character varying" and length is None:
        return {"ok": True, "type": "varchar", "length": None}
    if data_type == "character varying" and isinstance(length, int):
        return {"ok": True, "type": "varchar", "length": length}
    return {"ok": False, "reason": f"unsupported type {data_type}", "type": data_type, "length": length}


def applied_set(cur: Any) -> set[str]:
    cur.execute("SELECT to_regclass('public.schema_migrations')")
    if cur.fetchone()[0] is None:
        return set()
    cur.execute("SELECT version FROM schema_migrations")
    return {str(row[0]) for row in cur.fetchall()}


def table_exists(cur: Any, name: str) -> bool:
    cur.execute("SELECT to_regclass(%s)", (f"public.{name}",))
    return cur.fetchone()[0] is not None


def rls_ok(cur: Any, table: str) -> tuple[bool, str]:
    if not table_exists(cur, table):
        return False, "missing"
    cur.execute(
        """
        SELECT c.relrowsecurity, c.relforcerowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = %s
        """,
        (table,),
    )
    row = cur.fetchone()
    if row is None:
        return False, "missing"
    if not row[0]:
        return False, "rls_disabled"
    if not row[1]:
        return False, "force_rls_missing"
    return True, "ok"


def check_k0(cur: Any, role: str | None) -> list[str]:
    problems = []
    cur.execute(
        """
        SELECT n.nspname, p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.proname = 'ptt_meta_k0_active'
        """
    )
    found = cur.fetchall()
    if not found:
        problems.append("ptt_meta_k0_active missing")
        return problems
    schemas = {row[0] for row in found}
    if "public" not in schemas:
        problems.append("ptt_meta_k0_active is not in public")
    if role:
        cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (role,))
        info = cur.fetchone()
        if info is None:
            problems.append("app role missing")
        else:
            if info[0]:
                problems.append("app role is SUPERUSER")
            if info[1]:
                problems.append("app role has BYPASSRLS")
            cur.execute("SELECT has_function_privilege(%s, 'public.ptt_meta_k0_active()', 'EXECUTE')", (role,))
            if not cur.fetchone()[0]:
                problems.append("app role lacks EXECUTE on public.ptt_meta_k0_active()")
    return problems


def e1_prereq_problems(cur: Any, applied: set[str], *, applied_now: bool = True, mode: str = "post") -> list[str]:
    problems = []
    for version in ("b3-tenant-nullable", "b3-tenant-notnull", "b4-tenant-rbac", "b15-brand-kb", "b16-sac"):
        if version not in applied:
            problems.append(f"missing prerequisite {version}")
    require_tables = applied_now or mode == "post"
    if require_tables:
        for table in E1_TABLES:
            if not table_exists(cur, table):
                problems.append(f"missing table {table}")
    cur.execute(
        """
        SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'tenant_id'
        """
    )
    row = cur.fetchone()
    if row is None or row[0] != "NO":
        problems.append("clients.tenant_id is not NOT NULL")
    return problems


def run(args: argparse.Namespace) -> int:
    groups = []
    if args.group in {"content", "all"}:
        groups.extend(CONTENT_STEPS)
    if args.group in {"gd4", "all"}:
        groups.extend(GD4_STEPS)
    planned, missing_extract = planned_versions(tuple(groups))
    print("versions:")
    longest = 0
    for row in planned:
        extracted = row["extracted"]
        print(f"  {row['label']} expected={row['expected']} extracted={extracted} length={row['length']}")
        if row["length"]:
            longest = max(longest, int(row["length"]))
        if extracted and extracted != row["expected"]:
            print(f"  WARN extracted version differs from catalog for {row['label']}")
    print(f"longest_in_group={longest}")
    if missing_extract:
        print("unextracted:")
        for item in missing_extract:
            print(f"  {item}")
    if args.scan_baseline:
        base_rows, base_missing = baseline_versions()
        print("baseline_versions:")
        for row in base_rows:
            print(f"  {row['extracted']} length={row['length']} file={row['file']}")
        if base_missing:
            print("baseline_unextracted:")
            for item in base_missing:
                print(f"  {item}")

    conn = connect(args.dsn)
    failed = False
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            cur.execute("SET TRANSACTION READ ONLY")
            column = version_column(cur)
            print(f"schema_migrations.version type={column.get('type')} length={column.get('length')} ok={column.get('ok')}")
            if not column.get("ok"):
                print(f"FAIL {column.get('reason')}")
                failed = True
            applied = applied_set(cur)
            needed_len = longest
            if args.scan_baseline:
                for row in baseline_versions()[0]:
                    needed_len = max(needed_len, int(row["length"]))
            col_len = column.get("length")
            if column.get("ok") and isinstance(col_len, int) and needed_len > col_len:
                print(f"FAIL version length {needed_len} exceeds column {col_len}")
                print("operator: widen public.schema_migrations.version to VARCHAR(64) after approval; this script will not ALTER")
                failed = True
            elif column.get("ok") and col_len == 32:
                print("note: VARCHAR(32) still fits current Content/GĐ4 versions; G-C2 recorded a widen to 64 for a longer v9 name")

            print("migrations:")
            planned_names = {row["expected"] for row in planned}
            for row in planned:
                version = row["expected"]
                applied_now = version in applied
                prereq_missing = [name for name in row["prereq"] if name not in applied]
                extra = []
                if version == "content-gd1-schema":
                    extra = e1_prereq_problems(cur, applied, applied_now=applied_now, mode=args.mode)
                planned_deps = []
                hard_missing = []
                if args.mode == "pre" and not applied_now:
                    for name in prereq_missing:
                        if name in planned_names:
                            planned_deps.append(name)
                        else:
                            hard_missing.append(name)
                else:
                    hard_missing = prereq_missing
                status = "applied" if applied_now else "missing"
                print(f"  {row['label']} {version} {status}")
                for item in planned_deps:
                    print(f"    planned_prereq {item}")
                for item in hard_missing:
                    print(f"    missing_prereq {item}")
                for item in extra:
                    print(f"    {item}")
                if hard_missing or extra:
                    failed = True
                if args.mode == "post" and not applied_now:
                    failed = True

            if args.mode == "post":
                tables = []
                if args.group in {"content", "all"}:
                    tables.extend(CONTENT_TABLES)
                if args.group in {"gd4", "all"}:
                    tables.extend(GD4_TABLES)
                print("rls:")
                for table in tables:
                    ok, reason = rls_ok(cur, table)
                    print(f"  {table} {reason}")
                    if not ok:
                        failed = True
                k0_problems = check_k0(cur, args.app_role)
                for item in k0_problems:
                    print(f"FAIL {item}")
                    failed = True
                if args.app_role and not k0_problems:
                    print(f"app_role {args.app_role} execute_k0=yes nosuperuser=yes nobypassrls=yes")
        conn.rollback()
    finally:
        conn.close()
    if missing_extract:
        failed = True
    print("result", "FAIL" if failed else "PASS")
    return 1 if failed else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only Content/GĐ4 migration preflight")
    parser.add_argument("--dsn", default=None, help="Postgres DSN. Not printed.")
    parser.add_argument("--group", choices=("content", "gd4", "all"), default="all")
    parser.add_argument("--mode", choices=("pre", "post"), default="pre")
    parser.add_argument("--app-role", default=None)
    parser.add_argument("--scan-baseline", action="store_true")
    return run(parser.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
