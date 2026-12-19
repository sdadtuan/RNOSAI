"""Test-only studio API. Rows match the B5–B16 screens and are stored in Postgres.

Only Nest calls it: the tenant, client, actor, caps and kind come from headers signed with
PTT_META_STUDIO_SIGNING_KEY (see studio_signature.py). Browser headers such as X-Tenant-Id are ignored.
"""
from __future__ import annotations

import ipaddress
import json
import os
import uuid
from typing import Any

from flask import Flask, g, jsonify, request

try:
    from ptt_meta.studio_signature import ReplayGuard, SignatureError, verify
except ImportError:  # run as a script: python3 ptt_meta/studio_api.py
    from studio_signature import ReplayGuard, SignatureError, verify  # type: ignore[no-redef]

DEFAULT_WINDOW_SECONDS = 60

SCREENS = {
    "kpi": "Mục tiêu KPI",
    "notify": "Thông báo và đồng ý Zalo",
    "digest": "Báo cáo ngày và tuần",
    "audit": "Audit chiến dịch",
    "health": "Sức khoẻ tài khoản",
    "season": "Lịch mùa vụ",
    "handoff": "Handoff",
    "signal": "Chất lượng tín hiệu",
    "baseline": "Độ đầy đủ dữ liệu nền",
    "brand": "Brand Kit",
    "kb": "Knowledge Base",
    "portal-kb": "Nguồn của khách",
    "sac": "Quyết định SAC",
}

REQUIRED = {
    "kpi": ["metric", "target", "unit", "client", "campaign"],
    "season": ["name", "start", "end"],
    "brand": ["colors", "fonts", "voice", "terms"],
    "kb": ["source", "valid_until", "claim"],
    "sac": ["client", "categories", "advertiser_country"],
    "portal-kb": ["source", "valid_until", "claim"],
}


def _conn():
    import psycopg2

    url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL") or os.environ.get("DATABASE_URL")
    conn = psycopg2.connect(url)
    conn.autocommit = True
    return conn


def ensure_schema() -> None:
    with _conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS meta_studio_items (
                    id uuid PRIMARY KEY,
                    screen text NOT NULL,
                    tenant_id text NOT NULL,
                    client_id text NOT NULL,
                    title text NOT NULL,
                    detail text NOT NULL DEFAULT '',
                    status text NOT NULL DEFAULT 'nháp',
                    created_by text NOT NULL,
                    note text NOT NULL DEFAULT '',
                    payload jsonb NOT NULL DEFAULT '{}'::jsonb
                )
                """
            )
            cur.execute("ALTER TABLE meta_studio_items ADD COLUMN IF NOT EXISTS payload jsonb NOT NULL DEFAULT '{}'::jsonb")


def _row(screen: str, tenant: str, client: str, status: str, actor: str, payload: dict[str, Any]) -> tuple:
    return (
        str(uuid.uuid4()),
        screen,
        tenant,
        client,
        str(payload.get("metric") or payload.get("source") or payload.get("name") or payload.get("code") or screen),
        "",
        status,
        actor,
        json.dumps(payload, ensure_ascii=False),
    )


def seed() -> None:
    ensure_schema()
    rows = [
        _row("kpi", "tenant-a", "client-a1", "chờ duyệt", "seed", {"metric": "CPL", "target": "120000", "unit": "VND", "client": "Khách A1", "campaign": "Chiến dịch nhà"}),
        _row("kpi", "tenant-b", "client-b1", "nháp", "seed", {"metric": "CPL", "target": "150000", "unit": "VND", "client": "Khách B1", "campaign": "Chiến dịch B"}),
        _row("notify", "tenant-a", "client-a1", "chờ duyệt", "seed", {"channel": "Zalo", "level": "High", "zalo_consent": "bật"}),
        _row("digest", "tenant-a", "client-a1", "nháp", "seed", {"period": "ngày", "metric": "CPQL", "value": "chưa đủ dữ liệu", "verifier": "chưa đủ dữ liệu"}),
        _row("audit", "tenant-a", "client-a1", "nháp", "seed", {"code": "AUD-01", "severity": "High", "object": "chiến dịch nhà", "description": "Không gắn pixel"}),
        _row("health", "tenant-a", "client-a1", "chờ duyệt", "seed", {"score": "không có điểm số", "error_code": "190", "error_name": "OAuthException", "checklist": "Quyền quảng cáo", "checklist_status": "chờ xác nhận"}),
        _row("season", "tenant-a", "client-a1", "nháp", "seed", {"name": "Đợt riêng", "start": "2026-12-01", "end": "2026-12-20", "note": "không có ngày lễ sẵn"}),
        _row("handoff", "tenant-a", "client-a1", "nháp", "seed", {"reason": "Lỗi sync lặp", "owner": "vận hành", "status": "chưa mở"}),
        _row("signal", "tenant-a", "client-a1", "nháp", "seed", {"dataset": "ds_a1", "event": "Purchase", "emq": None, "match_email_pct": None, "match_phone_pct": None, "coverage": None, "source": "internal", "threshold": None, "param_check": None}),
        _row("signal", "tenant-a", "client-a1", "nháp", "seed", {"dataset": "ds_noi_bo", "event": "Lead", "emq": 64, "match_email_pct": 72, "match_phone_pct": 41, "coverage": 88, "source": "internal", "threshold": None, "param_check": "đã kiểm tham số"}),
        _row("baseline", "tenant-a", "client-a1", "nháp", "seed", {"ad_account": "act_a1", "consecutive_days": "6", "missing_days": "1", "missing_fields": "leads CRM"}),
        _row("brand", "tenant-a", "client-a1", "chờ duyệt", "maker-a", {"colors": "#17692f", "fonts": "system-ui", "voice": "rõ, ngắn", "terms": "CPL, CPQL"}),
        _row("kb", "tenant-a", "client-a1", "chờ duyệt", "maker-a", {"source": "Bảng giá", "valid_until": "2026-12-31", "claim": "Giá niêm yết", "status": "chờ duyệt"}),
        _row("portal-kb", "tenant-a", "client-a1", "chờ duyệt", "maker-a", {"source": "Bảng giá", "valid_until": "2026-12-31", "claim": "Giá niêm yết"}),
        _row("portal-kb", "tenant-a", "client-a2", "chờ duyệt", "maker-a2", {"source": "Nguồn A2", "valid_until": "2026-12-31", "claim": "Khách A2"}),
        _row("sac", "tenant-a", "client-a1", "chờ duyệt", "am-a", {"client": "Khách A1", "categories": "HOUSING", "advertiser_country": "VN", "declared_by": "am-a", "approved_by": "", "findings": [{"code": "AUD-21", "severity": "Medium", "summary": "chưa có lý do"}]}),
    ]
    with _conn() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM meta_studio_items")
            for row in rows:
                cur.execute(
                    """
                    INSERT INTO meta_studio_items
                    (id, screen, tenant_id, client_id, title, detail, status, created_by, payload)
                    VALUES (%s::uuid, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                    """,
                    row,
                )


def _window() -> int:
    raw = (os.environ.get("PTT_META_STUDIO_MAX_SKEW_SECONDS") or "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else DEFAULT_WINDOW_SECONDS


def _test_switch(name: str) -> bool:
    return os.environ.get("PTT_META_STUDIO_TEST_SWITCHES") == "1" and request.headers.get(name) == "1"


def _session() -> tuple[dict[str, Any] | None, tuple[Any, int] | None]:
    """Identity from the signed headers set by Nest (verified in before_request). Nothing from the browser."""
    session = getattr(g, "studio_session", None)
    if not session:
        return None, (jsonify({"error": "signature_required"}), 401)
    if session["kind"] == "client" and not session["client"]:
        return None, (jsonify({"error": "client_id_required"}), 403)
    return session, None


def _missing(screen: str, payload: dict[str, Any]) -> str | None:
    for key in REQUIRED.get(screen, []):
        if not str(payload.get(key) or "").strip():
            return key
    return None


def create_app() -> Flask:
    """No CORS: only Nest calls this, server to server. Every studio route needs a valid signature."""
    app = Flask(__name__)
    replay = ReplayGuard()

    @app.before_request
    def require_signature():
        if not request.path.startswith("/api/v1/meta-studio/"):
            return None
        try:
            g.studio_session = verify(
                os.environ.get("PTT_META_STUDIO_SIGNING_KEY"),
                request.method,
                request.full_path.rstrip("?") if request.query_string else request.path,
                request.get_data(cache=True),
                request.headers,
                _window(),
                replay,
            )
        except SignatureError as exc:
            return jsonify({"error": exc.code}), 401
        return None

    @app.route("/health")
    def health():
        return jsonify({"ok": True, "service": "flask-studio"})

    @app.route("/api/v1/meta-studio/<screen>", methods=["GET"])
    def list_items(screen: str):
        if screen not in SCREENS:
            return jsonify({"error": "unknown_screen"}), 404
        if _test_switch("X-Fail"):
            return jsonify({"error": "api_error", "message": "Lỗi API."}), 500
        session, error = _session()
        if error:
            return error
        sql = "SELECT id::text, status, created_by, payload FROM meta_studio_items WHERE screen = %s AND tenant_id = %s"
        params: list[Any] = [screen, session["tenant"]]
        if session["kind"] == "client":
            sql += " AND client_id = %s"
            params.append(session["client"])
        sql += " ORDER BY title"
        with _conn() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, params)
                rows = []
                for row in cur.fetchall():
                    payload = row[3] if isinstance(row[3], dict) else json.loads(row[3] or "{}")
                    rows.append({"id": row[0], "status": row[1], "created_by": row[2], **payload})
        if _test_switch("X-Empty"):
            rows = []
        return jsonify({"title": SCREENS[screen], "rows": rows, "empty_label": "không có dữ liệu"})

    @app.route("/api/v1/meta-studio/<screen>", methods=["POST"])
    def mutate(screen: str):
        if screen not in SCREENS:
            return jsonify({"error": "unknown_screen"}), 404
        session, error = _session()
        if error:
            return error
        body = request.get_json(silent=True) or {}
        action = str(body.get("action") or "create")
        fields = body.get("fields") if isinstance(body.get("fields"), dict) else {}
        item_id = str(body.get("id") or "")
        with _conn() as conn:
            with conn.cursor() as cur:
                if action == "create":
                    missing = _missing(screen, fields)
                    if missing:
                        return jsonify({"error": "validation", "field": missing, "message": "Cần nhập đủ trường."}), 400
                    row_id = str(uuid.uuid4())
                    client = session["client"] or str(fields.get("client_id") or "client-a1")
                    cur.execute(
                        """
                        INSERT INTO meta_studio_items
                        (id, screen, tenant_id, client_id, title, status, created_by, payload)
                        VALUES (%s::uuid, %s, %s, %s, %s, 'chờ duyệt', %s, %s::jsonb)
                        """,
                        (row_id, screen, session["tenant"], client, screen, session["actor"] or "staff", json.dumps(fields)),
                    )
                    return jsonify({"ok": True, "id": row_id})
                cur.execute(
                    "SELECT payload, tenant_id, client_id, created_by, status FROM meta_studio_items WHERE id = %s::uuid AND screen = %s",
                    (item_id, screen),
                )
                current = cur.fetchone()
                if not current or current[1] != session["tenant"]:
                    return jsonify({"error": "not_found"}), 404
                if session["kind"] == "client" and current[2] != session["client"]:
                    return jsonify({"error": "not_found"}), 404
                payload = current[0] if isinstance(current[0], dict) else json.loads(current[0] or "{}")
                if action == "save":
                    payload.update(fields)
                    missing = _missing(screen, payload)
                    if missing:
                        return jsonify({"error": "validation", "field": missing, "message": "Cần nhập đủ trường."}), 400
                    cur.execute("UPDATE meta_studio_items SET payload = %s::jsonb WHERE id = %s::uuid", (json.dumps(payload), item_id))
                elif action == "toggle":
                    payload["zalo_consent"] = "tắt" if payload.get("zalo_consent") == "bật" else "bật"
                    cur.execute("UPDATE meta_studio_items SET payload = %s::jsonb WHERE id = %s::uuid", (json.dumps(payload), item_id))
                elif action == "confirm":
                    payload["checklist_status"] = "đã xác nhận"
                    cur.execute(
                        "UPDATE meta_studio_items SET payload = %s::jsonb, status = 'đã xác nhận' WHERE id = %s::uuid",
                        (json.dumps(payload), item_id),
                    )
                elif action == "open":
                    payload["status"] = "đang mở"
                    cur.execute(
                        "UPDATE meta_studio_items SET payload = %s::jsonb, status = 'đang mở' WHERE id = %s::uuid",
                        (json.dumps(payload), item_id),
                    )
                else:
                    return jsonify({"error": "validation", "message": "Thao tác không hợp lệ."}), 400
        return jsonify({"ok": True})

    @app.route("/api/v1/meta-studio/<screen>/<item_id>", methods=["POST"])
    def decide(screen: str, item_id: str):
        session, error = _session()
        if error:
            return error
        if "meta_agent:approve" not in session["caps"] and "kb_source:approve" not in session["caps"]:
            return jsonify({"error": "role_denied"}), 403
        body = request.get_json(silent=True) or {}
        decision = body.get("decision")
        if decision not in {"approve", "reject"}:
            return jsonify({"error": "validation", "message": "Quyết định không hợp lệ."}), 400
        with _conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT created_by, client_id, tenant_id, payload, status FROM meta_studio_items WHERE id = %s::uuid AND screen = %s",
                    (item_id, screen),
                )
                row = cur.fetchone()
                if not row or row[2] != session["tenant"]:
                    return jsonify({"error": "not_found"}), 404
                if session["kind"] == "client" and row[1] != session["client"]:
                    return jsonify({"error": "not_found"}), 404
                if row[0] == session["actor"]:
                    return jsonify({"error": "creator_cannot_approve"}), 403
                if row[4] in {"đã duyệt", "từ chối"}:
                    return jsonify({"error": "already_decided"}), 409
                status = "đã duyệt" if decision == "approve" else "từ chối"
                payload = row[3] if isinstance(row[3], dict) else json.loads(row[3] or "{}")
                payload["approved_by"] = session["actor"]
                payload["status"] = status
                cur.execute(
                    "UPDATE meta_studio_items SET status = %s, payload = %s::jsonb WHERE id = %s::uuid",
                    (status, json.dumps(payload), item_id),
                )
        return jsonify({"ok": True, "status": status})

    return app


def listen_host() -> str:
    """Loopback by default; a private network address only when set. Never a public interface."""
    host = (os.environ.get("PTT_META_STUDIO_HOST") or "127.0.0.1").strip()
    try:
        address = ipaddress.ip_address(host)
    except ValueError as exc:
        raise SystemExit("PTT_META_STUDIO_HOST phải là địa chỉ IP loopback hoặc mạng nội bộ.") from exc
    if address.is_unspecified or not (address.is_loopback or address.is_private):
        raise SystemExit("PTT_META_STUDIO_HOST phải là địa chỉ IP loopback hoặc mạng nội bộ.")
    return host


def main() -> None:
    if not os.environ.get("PTT_META_STUDIO_SIGNING_KEY"):
        raise SystemExit("Thiếu PTT_META_STUDIO_SIGNING_KEY: studio không nhận yêu cầu nào khi chưa có khoá ký.")
    seed()
    create_app().run(host=listen_host(), port=int(os.environ.get("STUDIO_PORT", "5055")))


if __name__ == "__main__":
    main()
