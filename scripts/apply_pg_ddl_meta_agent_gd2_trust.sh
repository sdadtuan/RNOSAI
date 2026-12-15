#!/usr/bin/env bash
# C11 trust scores. Does not run unless an operator executes it.
#   ./scripts/apply_pg_ddl_meta_agent_gd2_trust.sh
#   ./scripts/apply_pg_ddl_meta_agent_gd2_trust.sh --down
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DATABASE_URL="${DATABASE_URL:-postgresql://ptt:ptt_dev@127.0.0.1:5433/rnosaidb}"
SQL="$ROOT/docs/specs/2026-12-15-meta-agent-gd2-trust.sql"
if [[ "${1:-}" == "--down" ]]; then
  SQL="$ROOT/docs/specs/2026-12-15-meta-agent-gd2-trust.down.sql"
fi
echo "==> $(basename "$SQL")"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$SQL"
