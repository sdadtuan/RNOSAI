"""Studio API behind the GĐ1 screens (B5–B16). Rows live in meta_studio_items
(docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql).

Only Nest calls it: the tenant, client, client scope, actor, caps and kind come from headers signed with
PTT_META_STUDIO_SIGNING_KEY (see studio_signature.py). Browser headers such as X-Tenant-Id are ignored.

Start-up runs no DDL and no seed. Test data is loaded by ptt_meta/studio_seed_test.py, on a test database only.
"""
from __future__ import annotations

import ipaddress
import json
import os
import uuid
from contextlib import contextmanager
from typing import Any, Iterator

from flask import Flask, g, jsonify, request

try:
    from ptt_meta.studio_signature import TENANT_WIDE_SCOPE, ReplayGuard, SignatureError, signing_key, verify
    from ptt_meta.studio_test_db import assert_test_database_url
except ImportError:  # run as a script: python3 ptt_meta/studio_api.py
    from studio_signature import TENANT_WIDE_SCOPE, ReplayGuard, SignatureError, signing_key, verify  # type: ignore[no-redef]
    from studio_test_db import assert_test_database_url  # type: ignore[no-redef]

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

MESSAGES = {
    "tenant_invalid": "Phiên không gắn với tenant hợp lệ.",
    "client_id_required": "Phiên khách chưa gắn với khách nào.",
    "client_scope_denied": "Bạn không phụ trách khách này.",
    "no_client_scope": "Bạn chưa được phân công khách nào nên không thay đổi được dữ liệu.",
    "client_required": "Bạn phụ trách nhiều khách, hãy chọn khách (client_id) trước khi lưu.",
}


def test_mode() -> bool:
    return os.environ.get("PTT_META_STUDIO_TEST_MODE") == "1"


def database_url() -> str:
    """Production: PTT_META_STUDIO_DATABASE_URL, else DATABASE_URL. Test mode: only PTT_META_TENANT_TEST_DATABASE_URL,
    which must look like a throwaway test database; it never falls back to DATABASE_URL."""
    if test_mode():
        url = (os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL") or "").strip()
        if not url:
            raise RuntimeError("Chế độ test cần PTT_META_TENANT_TEST_DATABASE_URL (không dùng DATABASE_URL).")
        assert_test_database_url(url)
        return url
    url = (os.environ.get("PTT_META_STUDIO_DATABASE_URL") or os.environ.get("DATABASE_URL") or "").strip()
    if not url:
        raise RuntimeError("Thiếu PTT_META_STUDIO_DATABASE_URL (hoặc DATABASE_URL).")
    return url


def _conn():
    import psycopg2

    return psycopg2.connect(database_url())


@contextmanager
def _tenant_cursor(tenant: str) -> Iterator[Any]:
    """One transaction per request, scoped to the signed tenant for row level security."""
    conn = _conn()
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                yield cur
    finally:
        conn.close()


def _window() -> int:
    raw = (os.environ.get("PTT_META_STUDIO_MAX_SKEW_SECONDS") or "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else DEFAULT_WINDOW_SECONDS


def _test_switch(name: str) -> bool:
    return os.environ.get("PTT_META_STUDIO_TEST_SWITCHES") == "1" and request.headers.get(name) == "1"


def _error(code: str, status: int):
    body: dict[str, Any] = {"error": code}
    if code in MESSAGES:
        body["message"] = MESSAGES[code]
    return jsonify(body), status


def _session() -> tuple[dict[str, Any] | None, tuple[Any, int] | None]:
    """Identity from the signed headers set by Nest (verified in before_request). Nothing from the browser."""
    session = getattr(g, "studio_session", None)
    if not session:
        return None, (jsonify({"error": "signature_required"}), 401)
    try:
        uuid.UUID(str(session["tenant"]))
    except ValueError:
        return None, _error("tenant_invalid", 403)
    if session["kind"] == "client" and not session["client"]:
        return None, _error("client_id_required", 403)
    return session, None


def _visible(session: dict[str, Any]) -> tuple[str, list[Any]]:
    """Extra WHERE for the rows this session may see inside its tenant."""
    if session["kind"] == "client":
        return " AND client_id = %s", [session["client"]]
    if session["client_scope"] == TENANT_WIDE_SCOPE:
        return "", []
    return " AND client_id = ANY(%s)", [sorted(session["client_scope"])]


def _may_touch(session: dict[str, Any], client_id: str) -> bool:
    if session["kind"] == "client":
        return client_id == session["client"]
    return session["client_scope"] == TENANT_WIDE_SCOPE or client_id in session["client_scope"]


def _out_of_scope(session: dict[str, Any]):
    # A portal client never learns that a row of another client exists.
    return _error("not_found", 404) if session["kind"] == "client" else _error("client_scope_denied", 403)


def _client_for_create(session: dict[str, Any], fields: dict[str, Any]) -> tuple[str | None, Any]:
    if session["kind"] == "client":
        return session["client"], None
    wanted = str(fields.get("client_id") or "").strip()
    scope = session["client_scope"]
    if scope == TENANT_WIDE_SCOPE:
        return wanted, None
    if wanted:
        return (wanted, None) if wanted in scope else (None, _error("client_scope_denied", 403))
    if len(scope) == 1:
        return next(iter(scope)), None
    if not scope:
        return None, _error("no_client_scope", 403)
    return None, _error("client_required", 400)


def _missing(screen: str, payload: dict[str, Any]) -> str | None:
    for key in REQUIRED.get(screen, []):
        if not str(payload.get(key) or "").strip():
            return key
    return None


def _payload(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else json.loads(value or "{}")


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
        extra, extra_params = _visible(session)
        sql = (
            "SELECT id::text, status, created_by, payload FROM meta_studio_items"
            " WHERE screen = %s AND tenant_id = %s::uuid" + extra + " ORDER BY title, created_at, id"
        )
        with _tenant_cursor(session["tenant"]) as cur:
            cur.execute(sql, [screen, session["tenant"], *extra_params])
            rows = [{"id": row[0], "status": row[1], "created_by": row[2], **_payload(row[3])} for row in cur.fetchall()]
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
        if action == "create":
            missing = _missing(screen, fields)
            if missing:
                return jsonify({"error": "validation", "field": missing, "message": "Cần nhập đủ trường."}), 400
            client, refused = _client_for_create(session, fields)
            if refused:
                return refused
            row_id = str(uuid.uuid4())
            with _tenant_cursor(session["tenant"]) as cur:
                cur.execute(
                    """
                    INSERT INTO meta_studio_items
                    (id, screen, tenant_id, client_id, title, status, created_by, payload)
                    VALUES (%s::uuid, %s, %s::uuid, %s, %s, 'chờ duyệt', %s, %s::jsonb)
                    """,
                    (row_id, screen, session["tenant"], client, screen, session["actor"] or "staff", json.dumps(fields)),
                )
            return jsonify({"ok": True, "id": row_id})
        try:
            uuid.UUID(item_id)
        except ValueError:
            return _error("not_found", 404)
        with _tenant_cursor(session["tenant"]) as cur:
            cur.execute(
                "SELECT payload, client_id FROM meta_studio_items WHERE id = %s::uuid AND screen = %s AND tenant_id = %s::uuid",
                (item_id, screen, session["tenant"]),
            )
            current = cur.fetchone()
            if not current:
                return _error("not_found", 404)
            if not _may_touch(session, current[1]):
                return _out_of_scope(session)
            payload = _payload(current[0])
            status: str | None = None
            if action == "save":
                payload.update({key: value for key, value in fields.items() if key != "client_id"})
                missing = _missing(screen, payload)
                if missing:
                    return jsonify({"error": "validation", "field": missing, "message": "Cần nhập đủ trường."}), 400
            elif action == "toggle":
                payload["zalo_consent"] = "tắt" if payload.get("zalo_consent") == "bật" else "bật"
            elif action == "confirm":
                payload["checklist_status"] = "đã xác nhận"
                status = "đã xác nhận"
            elif action == "open":
                payload["status"] = "đang mở"
                status = "đang mở"
            else:
                return jsonify({"error": "validation", "message": "Thao tác không hợp lệ."}), 400
            cur.execute(
                "UPDATE meta_studio_items SET payload = %s::jsonb, status = COALESCE(%s, status), updated_at = NOW() WHERE id = %s::uuid",
                (json.dumps(payload), status, item_id),
            )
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
        try:
            uuid.UUID(item_id)
        except ValueError:
            return _error("not_found", 404)
        with _tenant_cursor(session["tenant"]) as cur:
            cur.execute(
                "SELECT created_by, client_id, payload, status FROM meta_studio_items WHERE id = %s::uuid AND screen = %s AND tenant_id = %s::uuid",
                (item_id, screen, session["tenant"]),
            )
            row = cur.fetchone()
            if not row:
                return _error("not_found", 404)
            if not _may_touch(session, row[1]):
                return _out_of_scope(session)
            if row[0] == session["actor"]:
                return jsonify({"error": "creator_cannot_approve"}), 403
            if row[3] in {"đã duyệt", "từ chối"}:
                return jsonify({"error": "already_decided"}), 409
            status = "đã duyệt" if decision == "approve" else "từ chối"
            payload = _payload(row[2])
            payload["approved_by"] = session["actor"]
            payload["status"] = status
            cur.execute(
                "UPDATE meta_studio_items SET status = %s, payload = %s::jsonb, updated_at = NOW() WHERE id = %s::uuid",
                (status, json.dumps(payload), item_id),
            )
        return jsonify({"ok": True, "status": status})

    return app


HOST_MESSAGE = "PTT_META_STUDIO_HOST phải là địa chỉ IP loopback hoặc mạng nội bộ (không nhận link-local hay địa chỉ công khai)."


def listen_host() -> str:
    """Loopback by default; a private network address only when set. Never public, never link-local."""
    host = (os.environ.get("PTT_META_STUDIO_HOST") or "127.0.0.1").strip()
    try:
        address = ipaddress.ip_address(host)
    except ValueError as exc:
        raise SystemExit(HOST_MESSAGE) from exc
    if address.is_unspecified or address.is_link_local or not (address.is_loopback or address.is_private):
        raise SystemExit(HOST_MESSAGE)
    return host


def main() -> None:
    """Serve only. No DDL, no seed, no DELETE. Run one worker process: the replay guard lives in memory."""
    if not signing_key(os.environ.get("PTT_META_STUDIO_SIGNING_KEY")):
        raise SystemExit("Thiếu PTT_META_STUDIO_SIGNING_KEY: studio không nhận yêu cầu nào khi chưa có khoá ký.")
    try:
        database_url()
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc
    host = listen_host()
    create_app().run(host=host, port=int(os.environ.get("STUDIO_PORT", "5055")))


if __name__ == "__main__":
    main()
