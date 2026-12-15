#!/usr/bin/env bash
# B3 tenant migrations. Does not run unless an operator executes it.
# Requires PTT_META_AGENT_DEFAULT_TENANT_ID (platform tenant uuid, not a customer).
#   ./scripts/apply_pg_ddl_meta_agent_tenant.sh
#   ./scripts/apply_pg_ddl_meta_agent_tenant.sh --notnull
#   ./scripts/apply_pg_ddl_meta_agent_tenant.sh --down-notnull
#   ./scripts/apply_pg_ddl_meta_agent_tenant.sh --down
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DATABASE_URL="${DATABASE_URL:-postgresql://ptt:ptt_dev@127.0.0.1:5433/rnosaidb}"
: "${PTT_META_AGENT_DEFAULT_TENANT_ID:?set PTT_META_AGENT_DEFAULT_TENANT_ID}"
if ! [[ "$PTT_META_AGENT_DEFAULT_TENANT_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo "PTT_META_AGENT_DEFAULT_TENANT_ID must be a uuid" >&2
  exit 1
fi

mode="${1:-up}"
case "$mode" in
  --down) SQL="$ROOT/docs/specs/2026-12-15-meta-agent-tenant.down.sql" ;;
  --notnull) SQL="$ROOT/docs/specs/2026-12-15-meta-agent-tenant-notnull.sql" ;;
  --down-notnull) SQL="$ROOT/docs/specs/2026-12-15-meta-agent-tenant-notnull.down.sql" ;;
  *) SQL="$ROOT/docs/specs/2026-12-15-meta-agent-tenant.sql" ;;
esac

echo "==> $(basename "$SQL")"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "SELECT set_config('app.default_tenant_id', '${PTT_META_AGENT_DEFAULT_TENANT_ID}', false)" \
  -f "$SQL"
