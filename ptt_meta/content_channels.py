"""Content Agent E7: staff channel connections. No OAuth, no publish path.

Tokens are encrypted immediately. Graph reads use an injected transport only.
AUD-33 findings are deduped by target id + reason: a later refresh that is still
dirty does not insert a second finding for the same pair.
"""
from __future__ import annotations

import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.audit_log import GENESIS_HASH, audit_log_enabled, canonical_record, chain_hash
from ptt_meta.content_channel_audit import aud33_clean, evaluate_target
from ptt_meta.content_channels_graph import ChannelGraphError, ChannelGraphReader, Transport
from ptt_meta.entity_sync import audit_rules_enabled
from ptt_meta.token_crypto import (
    TokenVaultError,
    decrypt_token,
    decrypt_token_versioned,
    encrypt_token,
    encrypt_token_versioned,
    load_key_ring,
    vault_configured,
)

logger = logging.getLogger(__name__)

CHANNEL_FLAG = "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED"
VIEW_CAP = "content_channel:view"
MANAGE_CAP = "content_channel:manage"
LOGIN_TYPES = frozenset({"unified", "fb_login_business"})
CHANNELS = frozenset({"fb_page", "ig"})

Clock = Callable[[], datetime]
AuditWriter = Callable[..., None]


class ChannelError(Exception):
    def __init__(self, code: str, status: int = 400, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


def channels_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return content_flag_enabled(CHANNEL_FLAG, environ)


def require_channels(environ: Mapping[str, str] | None = None) -> None:
    if not channels_enabled(environ):
        raise ChannelError("content_channel_connect_disabled", 404)


def _now(clock: Clock | None) -> datetime:
    moment = clock() if clock else datetime.now(timezone.utc)
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def _encrypt(plaintext: str, environ: Mapping[str, str] | None) -> bytes:
    ring = load_key_ring(environ)
    if ring is not None:
        return encrypt_token_versioned(plaintext, ring, environ=environ)
    return encrypt_token(plaintext)


def _decrypt(blob: Any, environ: Mapping[str, str] | None) -> str | None:
    if blob is None:
        return None
    ring = load_key_ring(environ)
    if ring is not None:
        return decrypt_token_versioned(blob, ring, environ=environ).token
    return decrypt_token(blob)


def _json(value: Any, fallback: Any) -> Any:
    if value is None:
        return fallback
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return fallback
    return fallback


def _expires_at(value: Any) -> datetime | None:
    if value in (None, ""):
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str):
        raise ChannelError("token_expires_at_invalid", 400)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ChannelError("token_expires_at_invalid", 400) from exc
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _public_connection(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "client_id": str(row["client_id"]),
        "login_type": row["login_type"],
        "config_id": row.get("config_id"),
        "client_business_id": row.get("client_business_id"),
        "has_token": bool(row.get("token_encrypted")),
        "token_expires_at": _iso(row.get("token_expires_at")),
        "assets": _json(row.get("assets"), {}),
        "granted_permissions": _json(row.get("granted_permissions"), []),
        "status": row["status"],
        "last_error_code": row.get("last_error_code"),
        "connected_by": row.get("connected_by"),
        "connected_at": _iso(row.get("connected_at")),
        "last_checked_at": _iso(row.get("last_checked_at")),
        "disconnected_at": _iso(row.get("disconnected_at")),
    }


def _public_target(row: Mapping[str, Any], findings: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "client_id": str(row["client_id"]),
        "connection_id": str(row["connection_id"]),
        "channel": row["channel"],
        "page_id": row.get("page_id"),
        "ig_user_id": row.get("ig_user_id"),
        "display_name": row.get("display_name"),
        "account_type": row.get("account_type"),
        "login_type": row["login_type"],
        "granted_permissions": _json(row.get("granted_permissions"), []),
        "page_tasks": _json(row.get("page_tasks"), []),
        "ppa_status": row.get("ppa_status"),
        "has_page_token": bool(row.get("page_token_encrypted")),
        "status": row["status"],
        "last_error_code": row.get("last_error_code"),
        "last_checked_at": _iso(row.get("last_checked_at")),
        "aud33": {"clean": aud33_clean(row, findings), "findings": findings},
    }


def _row(cur: Any) -> dict[str, Any]:
    raw = cur.fetchone()
    return dict(zip([d[0] for d in cur.description], raw))


def _rows(cur: Any) -> list[dict[str, Any]]:
    names = [d[0] for d in cur.description]
    return [dict(zip(names, row)) for row in cur.fetchall()]


class ContentChannels:
    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        clock: Clock | None = None,
        environ: Mapping[str, str] | None = None,
        transport: Transport | None = None,
        decrypt: Callable[[Any], str | None] | None = None,
        audit_writer: AuditWriter | None = None,
    ) -> None:
        self._connect = connect
        self._clock = clock
        self._environ = environ
        self._transport = transport
        self._decrypt = decrypt
        self._audit_writer = audit_writer

    def reader(self) -> ChannelGraphReader:
        transport = self._transport
        if transport is None:
            from ptt_meta.content_graph_http import resolve_content_channel_transport

            transport = resolve_content_channel_transport(self._environ)
        return ChannelGraphReader(transport=transport, environ=self._environ)

    def _real_channel_graph_blocked(self, cur: Any) -> str | None:
        if self._transport is not None:
            return None
        from ptt_meta.content_graph_http import channel_k0_db_blocks, content_real_gate_ok

        reason = content_real_gate_ok(self._environ, "channel")
        if reason:
            return reason
        k0_state = channel_k0_db_blocks(cur)
        if k0_state is None:
            return "kill_switch_check_failed"
        if k0_state:
            return "kill_switch_active:K0"
        return None

    def _pilot_allows_channel_target(self, channel: str, payload: Mapping[str, Any]) -> bool:
        from ptt_meta.content_graph_http import content_real_channel_active, pilot_target_ids

        if not content_real_channel_active(self._environ):
            return True
        pilot = pilot_target_ids(self._environ)
        if channel == "fb_page":
            return str(payload.get("page_id") or "") in pilot
        return str(payload.get("ig_user_id") or "") in pilot

    def _scope(self, cur: Any, tenant: str, client: str | None) -> None:
        cur.execute(
            """
            SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true),
                   set_config('app.client_id', %s, true)
            """,
            (tenant, client or ""),
        )

    def _caps(self, cur: Any, tenant: str, user_ref: str) -> set[str]:
        cur.execute(
            """
            SELECT t.caps
            FROM tenant_role_assignments a
            JOIN tenant_role_templates t ON t.role_code = a.role_code
            WHERE a.tenant_id = %s::uuid AND a.user_ref = %s
            """,
            (tenant, user_ref),
        )
        caps: set[str] = set()
        for (raw,) in cur.fetchall():
            values = raw if isinstance(raw, list) else json.loads(raw or "[]")
            caps.update(str(item) for item in values)
        return caps

    def _require_view(self, cur: Any, tenant: str, actor: str) -> set[str]:
        caps = self._caps(cur, tenant, actor)
        if VIEW_CAP not in caps and MANAGE_CAP not in caps:
            raise ChannelError("forbidden", 403)
        return caps

    def _require_manage(self, cur: Any, tenant: str, actor: str) -> set[str]:
        caps = self._caps(cur, tenant, actor)
        if MANAGE_CAP not in caps:
            raise ChannelError("forbidden", 403)
        return caps

    def _scope_allows(self, client_scope: Any, client_id: str) -> bool:
        if client_scope == "*":
            return True
        if not client_scope:
            return False
        return str(client_id).lower() in {str(item).lower() for item in client_scope}

    def _require_client(self, cur: Any, tenant: str, client_id: str) -> None:
        cur.execute(
            "SELECT 1 FROM clients WHERE tenant_id = %s::uuid AND id = %s::uuid",
            (tenant, client_id),
        )
        if cur.fetchone() is None:
            raise ChannelError("not_found", 404)

    def _db_error(self, exc: Exception) -> ChannelError:
        code = getattr(exc, "pgcode", None)
        if code in {"23503", "23514"}:
            return ChannelError("not_found", 404)
        return ChannelError("content_channel_failed", 400)

    def _audit(self, cur: Any, tenant: str, actor: str, action: str, object_ref: str,
               after: Mapping[str, Any] | None = None) -> None:
        safe = {key: after[key] for key in (after or {}) if "token" not in key.lower()}
        if self._audit_writer is not None:
            self._audit_writer(cur, tenant, actor, action, object_ref, safe)
            return
        if not audit_log_enabled():
            return
        cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (tenant,))
        cur.execute(
            """
            SELECT seq, hash FROM meta_agent_audit_log
            WHERE tenant_id = %s::uuid ORDER BY seq DESC LIMIT 1
            """,
            (tenant,),
        )
        last = cur.fetchone()
        prev = str(last[1]) if last else GENESIS_HASH
        seq = int(last[0]) + 1 if last else 1
        created = _now(self._clock).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        row = {
            "seq": seq, "tenant_id": tenant, "actor": actor, "action": action, "object_ref": object_ref,
            "before": None, "after": dict(safe), "request_id": None, "created_at": created, "prev_hash": prev,
        }
        digest = chain_hash(prev, canonical_record(row))
        cur.execute(
            """
            INSERT INTO meta_agent_audit_log (
                id, tenant_id, seq, actor, action, object_ref, before_state, after_state,
                request_id, prev_hash, hash, created_at
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, NULL, %s::jsonb, NULL, %s, %s, %s
            )
            """,
            (str(uuid.uuid4()), tenant, seq, actor, action, object_ref,
             json.dumps(safe, default=str), prev, digest, created),
        )

    def _save_findings(self, conn: Any, tenant: str, findings: list[dict[str, Any]]) -> None:
        if not findings or not audit_rules_enabled():
            return
        from ptt_meta.pg_rows import save_finding

        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                for finding in findings:
                    cur.execute(
                        """
                        SELECT 1 FROM meta_audit_findings
                         WHERE tenant_id = %s::uuid AND code = 'AUD-33' AND object_id = %s
                           AND evidence::text LIKE %s
                         LIMIT 1
                        """,
                        (tenant, finding["object_id"], f"%{finding['reason']}%"),
                    )
                    if cur.fetchone():
                        continue
                    save_finding(conn, tenant, {
                        "code": "AUD-33",
                        "severity": "high",
                        "object_id": finding["object_id"],
                        "evidence": f"{finding['reason']}: {finding.get('evidence') or ''}",
                    })
        except Exception:
            logger.warning("AUD-33 finding was not stored")

    def staff_caps(self, tenant: str, actor: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                caps = sorted(self._caps(cur, tenant, actor))
            conn.commit()
        finally:
            conn.close()
        scope: Any = "*" if client_scope == "*" else [str(item) for item in (client_scope or [])]
        return {"caps": caps, "client_scope": scope}

    def list_channels(self, tenant: str, actor: str, *, client_id: str | None = None,
                      client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        if client_id and not self._scope_allows(client_scope, client_id):
            raise ChannelError("client_scope_denied", 403)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client_id)
                self._require_view(cur, tenant, actor)
                params: list[Any] = [tenant]
                client_sql = ""
                if client_id:
                    client_sql = " AND client_id = %s::uuid"
                    params.append(client_id)
                elif client_scope != "*":
                    ids = [str(item) for item in (client_scope or [])]
                    if not ids:
                        conn.commit()
                        return {"connections": [], "targets": []}
                    client_sql = " AND client_id = ANY(%s::uuid[])"
                    params.append(ids)
                cur.execute(
                    f"SELECT * FROM meta_connections WHERE tenant_id = %s::uuid{client_sql} ORDER BY created_at",
                    params,
                )
                connections = _rows(cur)
                cur.execute(
                    f"SELECT * FROM publish_targets WHERE tenant_id = %s::uuid{client_sql} ORDER BY created_at",
                    params,
                )
                targets = _rows(cur)
            conn.commit()
        finally:
            conn.close()
        by_id = {str(row["id"]): row for row in connections}
        ig_clients = {
            str(row["client_id"]) for row in targets
            if row.get("channel") == "ig" and row.get("status") != "disconnected"
        }
        packed_targets = []
        for row in targets:
            findings = evaluate_target(
                row, by_id.get(str(row["connection_id"])),
                clock=self._clock, environ=self._environ,
                linked_ig=str(row["client_id"]) in ig_clients,
            )
            packed_targets.append(_public_target(row, findings))
        return {
            "connections": [_public_connection(row) for row in connections],
            "targets": packed_targets,
        }

    def get_target(self, tenant: str, actor: str, target_id: str, *, client_id: str,
                   client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_view(cur, tenant, actor)
                cur.execute(
                    "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, target_id),
                )
                raw = cur.fetchone()
                if raw is None:
                    raise ChannelError("not_found", 404)
                row = dict(zip([d[0] for d in cur.description], raw))
                if str(row["client_id"]) != client_id or not self._scope_allows(client_scope, str(row["client_id"])):
                    raise ChannelError("not_found", 404)
                cur.execute(
                    "SELECT * FROM meta_connections WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, row["connection_id"]),
                )
                conn_raw = cur.fetchone()
                connection = dict(zip([d[0] for d in cur.description], conn_raw)) if conn_raw else None
                cur.execute(
                    """
                    SELECT 1 FROM publish_targets
                     WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND channel = 'ig' AND status <> 'disconnected'
                    """,
                    (tenant, row["client_id"]),
                )
                linked = cur.fetchone() is not None
            conn.commit()
        finally:
            conn.close()
        findings = evaluate_target(row, connection, clock=self._clock, environ=self._environ, linked_ig=linked)
        return _public_target(row, findings)

    def register_connection(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
                            client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        client_id = str(payload.get("client_id") or "")
        if not self._scope_allows(client_scope, client_id):
            raise ChannelError("not_found", 404)
        login_type = str(payload.get("login_type") or "")
        if login_type not in LOGIN_TYPES:
            raise ChannelError("login_type_unsupported", 400)
        token = str(payload.get("access_token") or "")
        if not token:
            raise ChannelError("token_required", 400)
        if not vault_configured():
            raise ChannelError("vault_unconfigured", 409)
        try:
            blob = _encrypt(token, self._environ)
        except TokenVaultError as exc:
            raise ChannelError("vault_unconfigured", 409) from exc
        expires = _expires_at(payload.get("token_expires_at"))
        reconnect_id = str(payload.get("connection_id") or "")
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client_id)
                self._require_manage(cur, tenant, actor)
                self._require_client(cur, tenant, client_id)
                if reconnect_id:
                    cur.execute(
                        "SELECT * FROM meta_connections WHERE tenant_id = %s::uuid AND id = %s::uuid",
                        (tenant, reconnect_id),
                    )
                    raw = cur.fetchone()
                    if raw is None:
                        raise ChannelError("not_found", 404)
                    existing = dict(zip([d[0] for d in cur.description], raw))
                    if str(existing["client_id"]) != client_id:
                        raise ChannelError("not_found", 404)
                    if str(existing["login_type"]) != login_type:
                        raise ChannelError("login_type_mismatch", 409)
                    cur.execute(
                        """
                        UPDATE meta_connections
                           SET token_encrypted = %s, token_expires_at = %s,
                               config_id = %s, client_business_id = %s, status = 'unverified',
                               last_error_code = NULL, disconnected_at = NULL, connected_by = %s,
                               connected_at = %s, updated_at = %s
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        RETURNING *
                        """,
                        (
                            blob, expires, payload.get("config_id"), payload.get("client_business_id"),
                            actor, _now(self._clock), _now(self._clock), tenant, reconnect_id,
                        ),
                    )
                    row = _row(cur)
                    self._audit(cur, tenant, actor, "content_channel.connection.reconnect", reconnect_id, {
                        "client_id": client_id, "login_type": login_type,
                    })
                else:
                    cur.execute(
                        """
                        INSERT INTO meta_connections
                            (tenant_id, client_id, login_type, config_id, client_business_id,
                             token_encrypted, token_expires_at, status, connected_by, connected_at)
                        VALUES (%s::uuid, %s::uuid, %s, %s, %s, %s, %s, 'unverified', %s, %s)
                        RETURNING *
                        """,
                        (
                            tenant, client_id, login_type, payload.get("config_id"), payload.get("client_business_id"),
                            blob, expires, actor, _now(self._clock),
                        ),
                    )
                    row = _row(cur)
                    self._audit(cur, tenant, actor, "content_channel.connection.register", str(row["id"]), {
                        "client_id": client_id, "login_type": login_type,
                    })
            conn.commit()
        except ChannelError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self._db_error(exc) from None
        finally:
            conn.close()
        return _public_connection(row)

    def disconnect_connection(self, tenant: str, actor: str, connection_id: str, *,
                              client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_manage(cur, tenant, actor)
                cur.execute(
                    "SELECT * FROM meta_connections WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, connection_id),
                )
                raw = cur.fetchone()
                if raw is None:
                    raise ChannelError("not_found", 404)
                row = dict(zip([d[0] for d in cur.description], raw))
                if not self._scope_allows(client_scope, str(row["client_id"])):
                    raise ChannelError("not_found", 404)
                now = _now(self._clock)
                cur.execute(
                    """
                    UPDATE meta_connections
                       SET token_encrypted = NULL, status = 'disconnected', disconnected_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    RETURNING *
                    """,
                    (now, now, tenant, connection_id),
                )
                row = _row(cur)
                cur.execute(
                    """
                    UPDATE publish_targets
                       SET page_token_encrypted = NULL, status = 'disconnected', disconnected_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND connection_id = %s::uuid AND status <> 'disconnected'
                    """,
                    (now, now, tenant, connection_id),
                )
                self._audit(cur, tenant, actor, "content_channel.connection.disconnect", connection_id, {
                    "client_id": str(row["client_id"]), "login_type": row["login_type"],
                })
            conn.commit()
        finally:
            conn.close()
        return _public_connection(row)

    def connect_target(self, tenant: str, actor: str, payload: Mapping[str, Any], *,
                       client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        client_id = str(payload.get("client_id") or "")
        if not self._scope_allows(client_scope, client_id):
            raise ChannelError("not_found", 404)
        channel = str(payload.get("channel") or "")
        if channel not in CHANNELS:
            raise ChannelError("channel_unsupported", 400)
        connection_id = str(payload.get("connection_id") or "")
        if channel == "fb_page" and not str(payload.get("page_id") or ""):
            raise ChannelError("page_id_required", 400)
        if channel == "ig" and not str(payload.get("ig_user_id") or ""):
            raise ChannelError("ig_user_id_required", 400)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, client_id)
                self._require_manage(cur, tenant, actor)
                cur.execute(
                    "SELECT * FROM meta_connections WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, connection_id),
                )
                raw = cur.fetchone()
                if raw is None:
                    raise ChannelError("not_found", 404)
                connection = dict(zip([d[0] for d in cur.description], raw))
                if str(connection["client_id"]) != client_id:
                    raise ChannelError("connection_client_mismatch", 409)
                if str(connection.get("status") or "") == "disconnected" or not connection.get("token_encrypted"):
                    raise ChannelError("connection_disconnected", 409)
                login_type = str(connection["login_type"])
                if channel == "fb_page" and login_type != "fb_login_business":
                    raise ChannelError("login_type_mismatch", 400)
                if channel == "ig" and login_type != "unified":
                    raise ChannelError("login_type_mismatch", 400)
                token = self._token_of(connection)
                verified = self._verify_new_target(channel, payload, token, connection, cur=cur)
                try:
                    cur.execute(
                        """
                        INSERT INTO publish_targets
                            (tenant_id, client_id, connection_id, channel, page_id, ig_user_id, display_name,
                             account_type, login_type, granted_permissions, page_tasks, ppa_status,
                             page_token_encrypted, status, last_error_code, last_checked_at, created_by)
                        VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s,
                                %s, %s, %s, %s, %s)
                        RETURNING *
                        """,
                        (
                            tenant, client_id, connection_id, channel, verified.get("page_id"), verified.get("ig_user_id"),
                            verified.get("display_name"), verified.get("account_type"), login_type,
                            json.dumps(verified.get("granted_permissions") or []),
                            json.dumps(verified.get("page_tasks") or []),
                            verified.get("ppa_status") or "unknown",
                            verified.get("page_token_encrypted"),
                            verified["status"], verified.get("last_error_code"), verified.get("last_checked_at"), actor,
                        ),
                    )
                except Exception as exc:
                    if getattr(exc, "pgcode", None) == "23505":
                        raise ChannelError("channel_already_connected", 409) from exc
                    raise
                row = _row(cur)
                if verified.get("connection_status"):
                    cur.execute(
                        """
                        UPDATE meta_connections
                           SET status = %s, last_error_code = %s, last_checked_at = %s,
                               granted_permissions = %s::jsonb, assets = %s::jsonb, updated_at = %s
                         WHERE tenant_id = %s::uuid AND id = %s::uuid
                        """,
                        (
                            verified["connection_status"], verified.get("last_error_code"), verified.get("last_checked_at"),
                            json.dumps(verified.get("granted_permissions") or []),
                            json.dumps(verified.get("assets") or {}),
                            _now(self._clock), tenant, connection_id,
                        ),
                    )
                    connection = {**connection, "status": verified["connection_status"]}
                self._audit(cur, tenant, actor, "content_channel.target.connect", str(row["id"]), {
                    "client_id": client_id, "login_type": login_type, "channel": channel,
                    "error": verified.get("last_error_code"),
                })
            conn.commit()
            findings = evaluate_target(row, connection, clock=self._clock, environ=self._environ)
            self._save_findings(conn, tenant, findings)
            conn.commit()
        except ChannelError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            raise self._db_error(exc) from None
        finally:
            conn.close()
        return _public_target(row, findings)

    def refresh_target(self, tenant: str, actor: str, target_id: str, *, client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_manage(cur, tenant, actor)
                cur.execute(
                    "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, target_id),
                )
                raw = cur.fetchone()
                if raw is None:
                    raise ChannelError("not_found", 404)
                row = dict(zip([d[0] for d in cur.description], raw))
                if not self._scope_allows(client_scope, str(row["client_id"])):
                    raise ChannelError("not_found", 404)
                if str(row.get("status") or "") == "disconnected":
                    raise ChannelError("target_disconnected", 409)
                cur.execute(
                    "SELECT * FROM meta_connections WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, row["connection_id"]),
                )
                connection = dict(zip([d[0] for d in cur.description], cur.fetchone()))
                if str(connection.get("status") or "") == "disconnected" or not connection.get("token_encrypted"):
                    raise ChannelError("connection_disconnected", 409)
                token = self._token_of(connection)
                verified = self._verify_existing(row, token, connection, cur=cur)
                cur.execute(
                    """
                    UPDATE publish_targets
                       SET display_name = %s, account_type = %s, granted_permissions = %s::jsonb,
                           page_tasks = %s::jsonb, ppa_status = %s, page_token_encrypted = COALESCE(%s, page_token_encrypted),
                           status = %s, last_error_code = %s, last_checked_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    RETURNING *
                    """,
                    (
                        verified.get("display_name") or row.get("display_name"),
                        verified.get("account_type"),
                        json.dumps(verified.get("granted_permissions") or []),
                        json.dumps(verified.get("page_tasks") or []),
                        verified.get("ppa_status") or row.get("ppa_status") or "unknown",
                        verified.get("page_token_encrypted"),
                        verified["status"], verified.get("last_error_code"), verified.get("last_checked_at"),
                        _now(self._clock), tenant, target_id,
                    ),
                )
                row = _row(cur)
                self._audit(cur, tenant, actor, "content_channel.target.refresh", target_id, {
                    "client_id": str(row["client_id"]), "login_type": row["login_type"],
                    "error": verified.get("last_error_code"),
                })
            conn.commit()
            findings = evaluate_target(row, connection, clock=self._clock, environ=self._environ)
            self._save_findings(conn, tenant, findings)
            conn.commit()
        except ChannelError:
            conn.rollback()
            raise
        except Exception as exc:
            conn.rollback()
            if getattr(exc, "pgcode", None) == "23505":
                raise ChannelError("channel_already_connected", 409) from None
            raise self._db_error(exc) from None
        finally:
            conn.close()
        return _public_target(row, findings)

    def disconnect_target(self, tenant: str, actor: str, target_id: str, *,
                          client_scope: Any = "*") -> dict[str, Any]:
        require_channels(self._environ)
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, tenant, None)
                self._require_manage(cur, tenant, actor)
                cur.execute(
                    "SELECT * FROM publish_targets WHERE tenant_id = %s::uuid AND id = %s::uuid",
                    (tenant, target_id),
                )
                raw = cur.fetchone()
                if raw is None:
                    raise ChannelError("not_found", 404)
                row = dict(zip([d[0] for d in cur.description], raw))
                if not self._scope_allows(client_scope, str(row["client_id"])):
                    raise ChannelError("not_found", 404)
                now = _now(self._clock)
                cur.execute(
                    """
                    UPDATE publish_targets
                       SET page_token_encrypted = NULL, status = 'disconnected', disconnected_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    RETURNING *
                    """,
                    (now, now, tenant, target_id),
                )
                row = _row(cur)
                self._audit(cur, tenant, actor, "content_channel.target.disconnect", target_id, {
                    "client_id": str(row["client_id"]), "login_type": row["login_type"],
                })
            conn.commit()
        finally:
            conn.close()
        return _public_target(row, [])

    def _token_of(self, connection: Mapping[str, Any]) -> str | None:
        blob = connection.get("token_encrypted")
        if not blob:
            return None
        if self._decrypt is not None:
            return self._decrypt(blob)
        return _decrypt(blob, self._environ)

    def _verify_new_target(self, channel: str, payload: Mapping[str, Any], token: str | None,
                           connection: Mapping[str, Any], *, cur: Any = None) -> dict[str, Any]:
        now = _now(self._clock)
        from ptt_meta.content_graph_http import content_real_channel_active

        uses_real = self._transport is not None or content_real_channel_active(self._environ)
        if not uses_real or not token:
            return {
                "page_id": payload.get("page_id") if channel == "fb_page" else None,
                "ig_user_id": payload.get("ig_user_id") if channel == "ig" else None,
                "status": "unverified",
                "last_error_code": "not_verified",
                "last_checked_at": None,
                "ppa_status": "unknown",
            }
        if cur is not None:
            blocked = self._real_channel_graph_blocked(cur)
            if blocked:
                return {
                    "page_id": payload.get("page_id") if channel == "fb_page" else None,
                    "ig_user_id": payload.get("ig_user_id") if channel == "ig" else None,
                    "status": "unverified",
                    "last_error_code": blocked,
                    "last_checked_at": None,
                    "ppa_status": "unknown",
                }
        if not self._pilot_allows_channel_target(channel, payload):
            return {
                "page_id": payload.get("page_id") if channel == "fb_page" else None,
                "ig_user_id": payload.get("ig_user_id") if channel == "ig" else None,
                "status": "unverified",
                "last_error_code": "not_verified",
                "last_checked_at": None,
                "ppa_status": "unknown",
            }
        reader = self.reader()
        try:
            granted = reader.permissions(token)
            if channel == "fb_page":
                return self._verify_page(reader, token, str(payload.get("page_id") or ""), granted, now)
            return self._verify_ig(reader, token, str(payload.get("ig_user_id") or ""), granted, now)
        except ChannelError:
            raise
        except ChannelGraphError as exc:
            if channel == "ig" and exc.code in {"ig_user_id_invalid", "ig_not_professional", "object_id_invalid"}:
                raise ChannelError(exc.code if exc.code != "object_id_invalid" else "ig_user_id_invalid", 400) from exc
            if exc.code == "token_invalid":
                self._mark_connection_error(connection, "token_invalid")
            return {
                "page_id": payload.get("page_id") if channel == "fb_page" else None,
                "ig_user_id": payload.get("ig_user_id") if channel == "ig" else None,
                "status": "error",
                "last_error_code": exc.code,
                "last_checked_at": now,
                "connection_status": "error" if exc.code == "token_invalid" else None,
            }

    def _verify_existing(self, row: Mapping[str, Any], token: str | None,
                         connection: Mapping[str, Any], *, cur: Any = None) -> dict[str, Any]:
        now = _now(self._clock)
        from ptt_meta.content_graph_http import content_real_channel_active

        uses_real = self._transport is not None or content_real_channel_active(self._environ)
        if not uses_real or not token:
            return {"status": "unverified", "last_error_code": "not_verified", "last_checked_at": now,
                    "account_type": row.get("account_type"), "ppa_status": row.get("ppa_status")}
        if cur is not None:
            blocked = self._real_channel_graph_blocked(cur)
            if blocked:
                return {"status": "unverified", "last_error_code": blocked, "last_checked_at": now,
                        "account_type": row.get("account_type"), "ppa_status": row.get("ppa_status")}
        if not self._pilot_allows_channel_target(str(row["channel"]), row):
            return {"status": "unverified", "last_error_code": "not_verified", "last_checked_at": now,
                    "account_type": row.get("account_type"), "ppa_status": row.get("ppa_status")}
        reader = self.reader()
        try:
            granted = reader.permissions(token)
            if row["channel"] == "fb_page":
                return self._verify_page(reader, token, str(row.get("page_id") or ""), granted, now)
            return self._verify_ig(reader, token, str(row.get("ig_user_id") or ""), granted, now, refresh=True)
        except ChannelGraphError as exc:
            if exc.code == "ig_not_professional":
                return {"status": "ineligible", "last_error_code": "ig_not_professional",
                        "account_type": None, "last_checked_at": now, "granted_permissions": [],
                        "ppa_status": row.get("ppa_status")}
            if exc.code == "token_invalid":
                self._mark_connection_error(connection, "token_invalid")
            return {"status": "error", "last_error_code": exc.code, "last_checked_at": now,
                    "account_type": row.get("account_type"), "ppa_status": row.get("ppa_status")}

    def _verify_page(self, reader: ChannelGraphReader, token: str, page_id: str,
                     granted: list[str], now: datetime) -> dict[str, Any]:
        pages = reader.pages(token)
        from ptt_meta.content_graph_http import content_real_channel_active, pilot_target_ids

        if content_real_channel_active(self._environ):
            pilot = pilot_target_ids(self._environ)
            pages = [item for item in pages if str(item.get("id") or "") in pilot]
        match = next((item for item in pages if str(item.get("id")) == page_id), None)
        page_token = (match or {}).get("access_token")
        if match is None or not page_token:
            raise ChannelError("page_not_accessible", 409)
        page = reader.page(token, page_id)
        tasks = page.get("tasks") or match.get("tasks") or []
        encrypted = _encrypt(str(page_token), self._environ) if vault_configured() else None
        ppa_raw = page.get("page_ppa_status") or page.get("ppa_status")
        ppa = str(ppa_raw) if ppa_raw in {"unknown", "not_required", "required", "completed", "unverified"} else "unknown"
        return {
            "page_id": page_id,
            "display_name": page.get("name") or match.get("name"),
            "account_type": "PAGE",
            "granted_permissions": granted,
            "page_tasks": tasks,
            "ppa_status": ppa,
            "page_token_encrypted": encrypted,
            "status": "connected",
            "last_checked_at": now,
            "assets": {"page_id": page_id},
            "connection_status": "connected",
        }

    def _verify_ig(self, reader: ChannelGraphReader, token: str, ig_user_id: str,
                   granted: list[str], now: datetime, *, refresh: bool = False) -> dict[str, Any]:
        from ptt_meta.content_graph_http import content_real_channel_active, pilot_target_ids

        assigned = reader.assigned_instagram_ids(token)
        if content_real_channel_active(self._environ):
            pilot = pilot_target_ids(self._environ)
            assigned = [item for item in assigned if item in pilot]
        me_id = reader.me_id(token)
        if not ig_user_id or ig_user_id == me_id or ig_user_id not in assigned:
            raise ChannelGraphError("ig_user_id_invalid")
        info = reader.ig_account(token, ig_user_id)
        account_type = str(info.get("account_type") or "").upper()
        if account_type not in {"BUSINESS", "CREATOR"}:
            if refresh:
                raise ChannelGraphError("ig_not_professional")
            raise ChannelError("ig_not_professional", 400)
        return {
            "ig_user_id": ig_user_id,
            "display_name": info.get("username") or info.get("name"),
            "account_type": account_type,
            "granted_permissions": granted,
            "page_tasks": [],
            "ppa_status": "not_required",
            "status": "connected",
            "last_checked_at": now,
            "assets": {"ig_user_id": ig_user_id},
            "connection_status": "connected",
        }

    def _mark_connection_error(self, connection: Mapping[str, Any], code: str) -> None:
        conn = self._connect()
        try:
            with conn.cursor() as cur:
                self._scope(cur, str(connection["tenant_id"]), str(connection["client_id"]))
                cur.execute(
                    """
                    UPDATE meta_connections
                       SET status = 'error', last_error_code = %s, last_checked_at = %s, updated_at = %s
                     WHERE tenant_id = %s::uuid AND id = %s::uuid
                    """,
                    (code, _now(self._clock), _now(self._clock), connection["tenant_id"], connection["id"]),
                )
            conn.commit()
        finally:
            conn.close()
