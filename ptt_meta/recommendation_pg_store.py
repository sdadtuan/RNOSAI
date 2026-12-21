"""Postgres store for meta_recommendations (GĐ3 D14 A6, name proposed). Same surface as RecommendationStore for the
paths that save rows (save_recommendation, publish_budget_source, run_budget_recommendations_per_tenant): get, by_id,
put, list_for.

One store is bound to one tenant. meta_recommendations keeps the legacy RLS policy (it filters only when
app.meta_tenant_rls = 'on'), so every statement sets the tenant context first and also filters tenant_id in SQL.
put never overwrites: INSERT ... ON CONFLICT (tenant_id, idempotency_key) DO NOTHING, so a row a person already
decided ('từ chối', 'accepted_manual', ...) stays as it is. A CHECK violation is raised as RecommendationError with
the constraint name; nothing is fixed up. No Meta call, no model. Needs SELECT, INSERT on meta_recommendations.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Iterator

from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL
from ptt_meta.recommendations import Recommendation, RecommendationError

COLUMNS = ("id", "tenant_id", "client_id", "ad_account_id", "type", "object_id", "action", "reason", "evidence",
           "expected_impact", "confidence", "measurement_method", "risk_level", "playbook_code", "status", "expires_at",
           "idempotency_key", "data_fingerprint", "weak_label")
JSON_COLUMNS = frozenset({"action", "evidence", "expected_impact"})
SELECT_SQL = (f"SELECT id::text, tenant_id::text, client_id::text, {', '.join(COLUMNS[3:])} FROM meta_recommendations "
              "WHERE tenant_id = %(tenant_id)s::uuid")
INSERT_SQL = (f"INSERT INTO meta_recommendations ({', '.join(COLUMNS)}) VALUES "
              f"({', '.join('%(' + c + ')s' for c in COLUMNS)}) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING")


class PostgresRecommendationStore:
    def __init__(self, connect: Callable[[], Any], tenant_id: str) -> None:
        tenant = str(tenant_id or "").strip()
        if not tenant:
            raise ValueError("tenant_required")
        self.connect = connect
        self.tenant_id = tenant

    def _check_tenant(self, tenant_id: str) -> str:
        if str(tenant_id or "").strip() != self.tenant_id:
            raise RecommendationError("tenant_mismatch")
        return self.tenant_id

    @contextmanager
    def _cursor(self) -> Iterator[Any]:
        conn = self.connect()
        try:
            conn.autocommit = False
            with conn.cursor() as cur:
                cur.execute(STRICT_LEGACY_RLS_SQL, {"tenant_id": self.tenant_id})
                yield cur
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _rows(self, where: str = "", params: dict[str, Any] | None = None) -> list[Recommendation]:
        with self._cursor() as cur:
            cur.execute(f"{SELECT_SQL}{where} ORDER BY created_at, id", {"tenant_id": self.tenant_id, **(params or {})})
            return [_from_row(dict(zip(COLUMNS, row))) for row in cur.fetchall()]

    def get(self, tenant_id: str, key: str) -> Recommendation | None:
        self._check_tenant(tenant_id)
        rows = self._rows(" AND idempotency_key = %(key)s", {"key": str(key)})
        return rows[0] if rows else None

    def by_id(self, tenant_id: str, rec_id: str) -> Recommendation | None:
        self._check_tenant(tenant_id)
        rows = self._rows(" AND id::text = %(id)s", {"id": str(rec_id)})
        return rows[0] if rows else None

    def put(self, row: Recommendation) -> None:
        import psycopg2
        from psycopg2.extras import Json

        self._check_tenant(row.tenant_id)
        params = {c: getattr(row, c) for c in COLUMNS}
        for c in JSON_COLUMNS:
            params[c] = Json(params[c])
        try:
            with self._cursor() as cur:
                cur.execute(INSERT_SQL, params)
        except psycopg2.errors.CheckViolation as exc:
            raise RecommendationError(f"check_violation:{exc.diag.constraint_name or 'unknown'}") from exc

    def list_for(self, tenant_id: str) -> list[Recommendation]:
        self._check_tenant(tenant_id)
        return self._rows()


def pg_store_for(connect: Callable[[], Any]) -> Callable[[str], PostgresRecommendationStore]:
    """store_for for run_budget_recommendations_per_tenant: one store per tenant, each bound to that tenant."""
    return lambda tenant_id: PostgresRecommendationStore(connect, tenant_id)


def _from_row(row: dict[str, Any]) -> Recommendation:
    expires = row["expires_at"]
    if isinstance(expires, datetime) and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    return Recommendation(**{**{c: row[c] for c in COLUMNS if c not in ("id", "expires_at")}, "expires_at": expires,
                             "id": row["id"]})
