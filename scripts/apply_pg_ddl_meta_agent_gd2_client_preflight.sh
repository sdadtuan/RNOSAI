#!/usr/bin/env bash
# C10 per-client preflight config. Does not run unless an operator executes it.
#   ./scripts/apply_pg_ddl_meta_agent_gd2_client_preflight.sh
#   ./scripts/apply_pg_ddl_meta_agent_gd2_client_preflight.sh --down
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DATABASE_URL="${DATABASE_URL:-postgresql://ptt:ptt_dev@127.0.0.1:5433/rnosaidb}"
SQL="$ROOT/docs/specs/2026-12-15-meta-agent-gd2-client-preflight.sql"
if [[ "${1:-}" == "--down" ]]; then
  SQL="$ROOT/docs/specs/2026-12-15-meta-agent-gd2-client-preflight.down.sql"
fi
echo "==> $(basename "$SQL")"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$SQL"
