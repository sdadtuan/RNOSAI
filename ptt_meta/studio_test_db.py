"""Guard for anything that writes test data: only a throwaway test Postgres is accepted."""
from __future__ import annotations

from urllib.parse import urlsplit

PRODUCTION_PORTS = {5432, 5433}


def assert_test_database_url(url: str) -> None:
    """Same rule as services/ops-web/e2e/gd1-servers.ts: database name contains "test", port is not 5432/5433
    (a URL without a port means 5432 and is refused)."""
    parts = urlsplit(url or "")
    name = parts.path.lstrip("/")
    try:
        port = parts.port or 5432
    except ValueError as exc:
        raise RuntimeError("URL Postgres test không hợp lệ.") from exc
    if parts.scheme not in {"postgres", "postgresql"} or "test" not in name.lower() or port in PRODUCTION_PORTS:
        raise RuntimeError('Chỉ chạy trên Postgres tạm: tên DB phải có "test" và không dùng cổng 5432/5433.')
