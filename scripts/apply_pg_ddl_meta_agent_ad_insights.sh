#!/usr/bin/env bash
# B6 ad-level columns, then the concurrent unique index if no duplicate groups.
# Does not drop idx_daily_performance_grain_unique.
#   ./scripts/apply_pg_ddl_meta_agent_ad_insights.sh
#   ./scripts/apply_pg_ddl_meta_agent_ad_insights.sh --down
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DATABASE_URL="${DATABASE_URL:-postgresql://ptt:ptt_dev@127.0.0.1:5433/rnosaidb}"

if [[ "${1:-}" == "--down" ]]; then
  echo "==> drop ad index"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "DROP INDEX CONCURRENTLY IF EXISTS idx_daily_performance_grain_ad_unique"
  echo "==> drop ad columns"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$ROOT/docs/specs/2026-12-15-meta-agent-ad-insights.down.sql"
  exit 0
fi

echo "==> ad columns"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$ROOT/docs/specs/2026-12-15-meta-agent-ad-insights.sql"
count="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tA -f "$ROOT/docs/specs/2026-12-15-meta-agent-ad-insights-duplicates.sql")"
echo "potential_duplicate_groups=${count}"
if [[ "${count}" != "0" ]]; then
  echo "refusing unique index while duplicate groups remain" >&2
  exit 1
fi
echo "==> unique index concurrently"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$ROOT/docs/specs/2026-12-15-meta-agent-ad-insights-index.sql"
