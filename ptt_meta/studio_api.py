"""Test-only studio API for the meta-agent screens. Not mounted in production."""
from __future__ import annotations

import json
import os
import uuid
from typing import Any

from flask import Flask, jsonify, request

SCREENS = {
    "kpi": "Mục tiêu KPI",
    "notify": "Thông báo và đồng ý Zalo",
    "digest": "Báo cáo ngày và tuần",
    "audit": "Audit chiến dịch",
    "health": "Sức khoẻ tài khoản",
    "season": "Lịch mùa vụ và handoff",
    "signal": "Chất lượng tín hiệu",
    "baseline": "Độ đầy đủ dữ liệu nền",
    "brand": "Brand Kit và Knowledge Base",
    "portal-kb": "Nguồn của khách",
    "sac": "Khai báo SAC",
    "handoff": "Handoff",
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
                    note text NOT NULL DEFAULT ''
                )
                """
            )


def seed() -> None:
    ensure_schema()
    rows = [
        ("kpi", "tenant-a", "client-a1", "CPL mục tiêu", "120000", "đã duyệt", "seed"),
        ("kpi", "tenant-a", "client-a2", "CPL khách A2", "90000", "nháp", "seed"),
        ("kpi", "tenant-b", "client-b1", "CPL tenant B", "150000", "nháp", "seed"),
        ("notify", "tenant-a", "client-a1", "Zalo đã đồng ý", "bật", "đã duyệt", "seed"),
        ("digest", "tenant-a", "client-a1", "Báo cáo ngày", "CPQL: chưa đủ dữ liệu", "nháp", "seed"),
        ("audit", "tenant-a", "client-a1", "AUD-01", "Không gắn pixel", "nháp", "seed"),
        ("health", "tenant-a", "client-a1", "Tài khoản ACTIVE", "checklist đủ", "đã duyệt", "seed"),
        ("season", "tenant-a", "client-a1", "Đợt riêng", "không có ngày lễ sẵn", "nháp", "seed"),
        ("handoff", "tenant-a", "client-a1", "Handoff sync", "chưa mở", "nháp", "seed"),
        ("signal", "tenant-a", "client-a1", "Purchase", "chưa đặt ngưỡng", "nháp", "seed"),
        ("baseline", "tenant-a", "client-a1", "Độ đầy đủ", "thiếu 1 ngày", "nháp", "seed"),
        ("brand", "tenant-a", "client-a1", "Bảng giá", "store://tenant-a/bang-gia", "nháp", "maker-a"),
        ("brand", "tenant-a", "client-a2", "Nguồn A2", "store://tenant-a/a2", "nháp", "maker-a2"),
        ("brand", "tenant-b", "client-b1", "Nguồn B", "store://tenant-b/b", "nháp", "maker-b"),
        ("portal-kb", "tenant-a", "client-a1", "Bảng giá", "store://tenant-a/bang-gia", "nháp", "maker-a"),
        ("portal-kb", "tenant-a", "client-a2", "Nguồn A2", "store://tenant-a/a2", "nháp", "maker-a2"),
        ("sac", "tenant-a", "client-a1", "HOUSING", "VN", "nháp", "am-a"),
    ]
    with _conn() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM meta_studio_items")
            for screen, tenant, client, title, detail, status, actor in rows:
                cur.execute(
                    """
                    INSERT INTO meta_studio_items
                    (id, screen, tenant_id, client_id, title, detail, status, created_by)
                    VALUES (%s::uuid, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (str(uuid.uuid4()), screen, tenant, client, title, detail, status, actor),
                )


def _session() -> tuple[dict[str, str] | None, tuple[Any, int] | None]:
    tenant = (request.headers.get("X-Tenant-Id") or "").strip()
    kind = (request.headers.get("X-Kind") or "staff").strip()
    client = (request.headers.get("X-Client-Id") or "").strip()
    actor = (request.headers.get("X-Actor") or "").strip()
    caps = {part.strip() for part in (request.headers.get("X-Caps") or "").split(",") if part.strip()}
    if not tenant:
        return None, (jsonify({"error": "tenant_required"}), 403)
    if kind == "client" and not client:
        return None, (jsonify({"error": "client_id_required"}), 403)
    return {"tenant": tenant, "kind": kind, "client": client, "actor": actor, "caps": caps}, None


def create_app() -> Flask:
    app = Flask(__name__)

    @app.after_request
    def cors(resp):
        resp.headers["Access-Control-Allow-Origin"] = "*"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type,X-Tenant-Id,X-Client-Id,X-Caps,X-Actor,X-Kind"
        resp.headers["Access-Control-Allow-Methods"] = "GET,POST,OPTIONS"
        return resp

    @app.route("/health")
    def health():
        return jsonify({"ok": True, "service": "flask-studio"})

    @app.route("/api/v1/meta-studio/<screen>", methods=["OPTIONS"])
    def options(screen: str):
        return ("", 204)

    @app.route("/api/v1/meta-studio/<screen>", methods=["GET"])
    def list_items(screen: str):
        if screen not in SCREENS:
            return jsonify({"error": "unknown_screen"}), 404
        session, error = _session()
        if error:
            return error
        sql = "SELECT id::text, title, detail, status, created_by, note FROM meta_studio_items WHERE screen = %s AND tenant_id = %s"
        params: list[Any] = [screen, session["tenant"]]
        if request.headers.get("X-Fail") == "1":
            return jsonify({"error": "api_error", "message": "Lỗi API."}), 500
        if session["kind"] == "client":
            sql += " AND client_id = %s"
            params.append(session["client"])
        sql += " ORDER BY title"
        with _conn() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, params)
                rows = [
                    {"id": row[0], "title": row[1], "detail": row[2], "status": row[3], "created_by": row[4], "note": row[5]}
                    for row in cur.fetchall()
                ]
        if request.headers.get("X-Empty") == "1":
            rows = []
        note = ""
        if screen == "signal":
            note = "chưa đặt ngưỡng. chỉ số nội bộ, không phải EMQ của Meta"
        elif screen == "digest":
            note = "chưa đủ dữ liệu"
        return jsonify({"title": SCREENS[screen], "items": rows, "note": note, "empty_label": "không có dữ liệu"})

    @app.route("/api/v1/meta-studio/<screen>", methods=["POST"])
    def create_item(screen: str):
        if screen not in SCREENS:
            return jsonify({"error": "unknown_screen"}), 404
        session, error = _session()
        if error:
            return error
        body = request.get_json(silent=True) or {}
        action = str(body.get("action") or "create")
        if action in {"save", "toggle", "confirm", "open"}:
            item_id = str(body.get("id") or "")
            with _conn() as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT detail, tenant_id, client_id FROM meta_studio_items WHERE id = %s::uuid AND screen = %s",
                        (item_id, screen),
                    )
                    row = cur.fetchone()
                    if not row or row[1] != session["tenant"]:
                        return jsonify({"error": "not_found"}), 404
                    if session["kind"] == "client" and row[2] != session["client"]:
                        return jsonify({"error": "not_found"}), 404
                    if action == "toggle":
                        detail = "tắt" if row[0] == "bật" else "bật"
                        cur.execute("UPDATE meta_studio_items SET detail = %s WHERE id = %s::uuid", (detail, item_id))
                    elif action == "confirm":
                        cur.execute("UPDATE meta_studio_items SET status = 'đã xác nhận' WHERE id = %s::uuid", (item_id,))
                    elif action == "open":
                        cur.execute("UPDATE meta_studio_items SET status = 'đang mở', detail = 'đang mở' WHERE id = %s::uuid", (item_id,))
                    else:
                        title = str(body.get("title") or "").strip()
                        detail = str(body.get("detail") or "").strip()
                        if not title or not detail:
                            return jsonify({"error": "validation", "message": "Cần đủ tiêu đề và nội dung."}), 400
                        cur.execute(
                            "UPDATE meta_studio_items SET title = %s, detail = %s WHERE id = %s::uuid",
                            (title, detail, item_id),
                        )
            return jsonify({"ok": True})
        title = str(body.get("title") or "").strip()
        detail = str(body.get("detail") or "").strip()
        if not title or not detail:
            return jsonify({"error": "validation", "message": "Cần đủ tiêu đề và nội dung."}), 400
        client = session["client"] or str(body.get("client_id") or "")
        if session["kind"] == "client":
            client = session["client"]
        row_id = str(uuid.uuid4())
        with _conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO meta_studio_items (id, screen, tenant_id, client_id, title, detail, status, created_by)
                    VALUES (%s::uuid, %s, %s, %s, %s, %s, 'nháp', %s)
                    """,
                    (row_id, screen, session["tenant"], client, title, detail, session["actor"] or "staff"),
                )
        return jsonify({"ok": True, "id": row_id})

    @app.route("/api/v1/meta-studio/<screen>/<item_id>", methods=["POST"])
    def decide(screen: str, item_id: str):
        session, error = _session()
        if error:
            return error
        if "meta_agent:approve" not in session["caps"]:
            return jsonify({"error": "role_denied"}), 403
        body = request.get_json(silent=True) or {}
        decision = body.get("decision")
        if decision not in {"approve", "reject"}:
            return jsonify({"error": "validation", "message": "Quyết định không hợp lệ."}), 400
        with _conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT created_by, client_id, tenant_id FROM meta_studio_items WHERE id = %s::uuid AND screen = %s",
                    (item_id, screen),
                )
                row = cur.fetchone()
                if not row or row[2] != session["tenant"]:
                    return jsonify({"error": "not_found"}), 404
                if session["kind"] == "client" and row[1] != session["client"]:
                    return jsonify({"error": "not_found"}), 404
                if row[0] == session["actor"]:
                    return jsonify({"error": "creator_cannot_approve"}), 403
                status = "đã duyệt" if decision == "approve" else "từ chối"
                cur.execute("UPDATE meta_studio_items SET status = %s WHERE id = %s::uuid", (status, item_id))
        return jsonify({"ok": True, "status": status})

    return app


def main() -> None:
    ensure_schema()
    seed()
    create_app().run(host="127.0.0.1", port=int(os.environ.get("STUDIO_PORT", "5055")))


if __name__ == "__main__":
    main()
