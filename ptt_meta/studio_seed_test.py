"""Test data for the GĐ1 studio. Never part of the Flask start-up.

python3 -m ptt_meta.studio_seed_test   (reads PTT_META_TENANT_TEST_DATABASE_URL, an admin URL on a temp Postgres)

On that test database only, it applies docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql, creates two
tenants, replaces every meta_studio_items row with the sample rows, and creates the login role APP_ROLE
(no superuser, no BYPASSRLS) so the studio runs under row level security like the app role in production.
"""
from __future__ import annotations

import json
import os
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

try:
    from ptt_meta.studio_test_db import assert_test_database_url
except ImportError:  # run as a script
    from studio_test_db import assert_test_database_url  # type: ignore[no-redef]

MIGRATION = Path(__file__).resolve().parent.parent / "docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql"
APP_ROLE = "meta_studio_app_test"

# Same ids as services/ptt-crm-api/src/meta-agent/meta-agent-testkit-spec.ts.
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"
CLIENT_A1 = "a1c10000-0000-4000-8000-0000000000a1"
CLIENT_A2 = "a2c20000-0000-4000-8000-0000000000a2"
CLIENT_B1 = "b1d10000-0000-4000-8000-0000000000b1"

TENANTS_DDL = """
CREATE TABLE IF NOT EXISTS tenants (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'active',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
"""


def app_database_url(admin_url: str) -> str:
    """The same test database, as APP_ROLE (the temp cluster trusts local logins)."""
    parts = urlsplit(admin_url)
    host = parts.hostname or "127.0.0.1"
    netloc = f"{APP_ROLE}@{host}:{parts.port}" if parts.port else f"{APP_ROLE}@{host}"
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def _row(screen: str, tenant: str, client: str, status: str, actor: str, payload: dict[str, Any]) -> tuple:
    title = str(payload.get("metric") or payload.get("source") or payload.get("name") or payload.get("code") or screen)
    return (str(uuid.uuid4()), screen, tenant, client, title, "", status, actor, json.dumps(payload, ensure_ascii=False))


def sample_rows() -> list[tuple]:
    a, b = TENANT_A, TENANT_B
    return [
        _row("kpi", a, CLIENT_A1, "chờ duyệt", "seed", {"metric": "CPL", "target": "120000", "unit": "VND", "client": "Khách A1", "campaign": "Chiến dịch nhà"}),
        _row("kpi", b, CLIENT_B1, "nháp", "seed", {"metric": "CPL", "target": "150000", "unit": "VND", "client": "Khách B1", "campaign": "Chiến dịch B"}),
        _row("notify", a, CLIENT_A1, "chờ duyệt", "seed", {"channel": "Zalo", "level": "High", "zalo_consent": "bật"}),
        _row("digest", a, CLIENT_A1, "nháp", "seed", {"period": "ngày", "metric": "CPQL", "value": "chưa đủ dữ liệu", "verifier": "chưa đủ dữ liệu"}),
        _row("audit", a, CLIENT_A1, "nháp", "seed", {"code": "AUD-01", "severity": "High", "object": "chiến dịch nhà", "description": "Không gắn pixel"}),
        _row("audit", a, CLIENT_A2, "nháp", "seed", {"code": "AUD-02", "severity": "Medium", "object": "chiến dịch A2", "description": "Thiếu UTM"}),
        _row("health", a, CLIENT_A1, "chờ duyệt", "seed", {"score": "không có điểm số", "error_code": "190", "error_name": "OAuthException", "checklist": "Quyền quảng cáo", "checklist_status": "chờ xác nhận"}),
        _row("season", a, CLIENT_A1, "nháp", "seed", {"name": "Đợt riêng", "start": "2026-12-01", "end": "2026-12-20", "note": "không có ngày lễ sẵn"}),
        _row("handoff", a, CLIENT_A1, "nháp", "seed", {"reason": "Lỗi sync lặp", "owner": "vận hành", "status": "chưa mở"}),
        _row("signal", a, CLIENT_A1, "nháp", "seed", {"dataset": "ds_a1", "event": "Purchase", "emq": None, "match_email_pct": None, "match_phone_pct": None, "coverage": None, "source": "internal", "threshold": None, "param_check": None}),
        _row("signal", a, CLIENT_A1, "nháp", "seed", {"dataset": "ds_noi_bo", "event": "Lead", "emq": 64, "match_email_pct": 72, "match_phone_pct": 41, "coverage": 88, "source": "internal", "threshold": None, "param_check": "đã kiểm tham số"}),
        _row("baseline", a, CLIENT_A1, "nháp", "seed", {"ad_account": "act_a1", "consecutive_days": "6", "missing_days": "1", "missing_fields": "leads CRM"}),
        _row("brand", a, CLIENT_A1, "chờ duyệt", "maker-a", {"colors": "#17692f", "fonts": "system-ui", "voice": "rõ, ngắn", "terms": "CPL, CPQL"}),
        _row("kb", a, CLIENT_A1, "chờ duyệt", "maker-a", {"source": "Bảng giá", "valid_until": "2026-12-31", "claim": "Giá niêm yết", "status": "chờ duyệt"}),
        _row("portal-kb", a, CLIENT_A1, "chờ duyệt", "maker-a", {"source": "Bảng giá", "valid_until": "2026-12-31", "claim": "Giá niêm yết"}),
        _row("portal-kb", a, CLIENT_A2, "chờ duyệt", "maker-a2", {"source": "Nguồn A2", "valid_until": "2026-12-31", "claim": "Khách A2"}),
        _row("sac", a, CLIENT_A1, "chờ duyệt", "am-a", {"client": "Khách A1", "categories": "HOUSING", "advertiser_country": "VN", "declared_by": "am-a", "approved_by": "", "findings": [{"code": "AUD-21", "severity": "Medium", "summary": "chưa có lý do"}]}),
    ]


def prepare(admin_url: str, rows: list[tuple] | None = None) -> str:
    """Migrate, reseed and grant on a test database. Returns the URL the studio should use (APP_ROLE)."""
    assert_test_database_url(admin_url)
    import psycopg2

    conn = psycopg2.connect(admin_url)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute(TENANTS_DDL)
                cur.execute(
                    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'meta_studio_items'"
                    " AND column_name = 'tenant_id' AND data_type <> 'uuid'"
                )
                if cur.fetchone():
                    cur.execute("DROP TABLE meta_studio_items")
                cur.execute(MIGRATION.read_text(encoding="utf-8"))
                cur.execute(
                    "INSERT INTO tenants (id, name) VALUES (%s::uuid, 'Tenant A'), (%s::uuid, 'Tenant B') ON CONFLICT (id) DO NOTHING",
                    (TENANT_A, TENANT_B),
                )
                # FORCE RLS binds a NOSUPERUSER table owner. Seed each tenant with app.tenant_id set.
                for tenant in (TENANT_A, TENANT_B):
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                    cur.execute("DELETE FROM meta_studio_items WHERE tenant_id = %s::uuid", (tenant,))
                for row in sample_rows() if rows is None else rows:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (row[2],))
                    cur.execute(
                        "INSERT INTO meta_studio_items (id, screen, tenant_id, client_id, title, detail, status, created_by, payload)"
                        " VALUES (%s::uuid, %s, %s::uuid, %s, %s, %s, %s, %s, %s::jsonb)",
                        row,
                    )
                cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
                if not cur.fetchone():
                    cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
                cur.execute(f"GRANT USAGE ON SCHEMA public TO {APP_ROLE}")
                cur.execute(f"GRANT SELECT, INSERT, UPDATE ON meta_studio_items TO {APP_ROLE}")
    finally:
        conn.close()
    return app_database_url(admin_url)


def main() -> None:
    url = (os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL") or "").strip()
    if not url:
        raise SystemExit("Cần PTT_META_TENANT_TEST_DATABASE_URL (Postgres tạm).")
    try:
        prepare(url)
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc


if __name__ == "__main__":
    main()
