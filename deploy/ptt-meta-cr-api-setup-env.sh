#!/usr/bin/env bash
# Create the env files for ptt-meta-cr-api and for the ptt-crm-api side, with one new signing key.
# Run on the server as deploy. Prints no secret. Refuses to overwrite existing files.
# DATABASE_URL is copied from an existing env file and must use role rnosai_meta_app.
set -euo pipefail
set +x
umask 077

DIR="${CR_API_SECRETS_DIR:-/home/deploy/secrets}"
SRC="${CR_API_DB_SOURCE:-$DIR/rnosai-meta-gd3.env}"
PY="${CR_API_PYTHON:-/var/www/ptt/.venv/bin/python}"
API_ENV="$DIR/ptt-meta-cr-api.env"
CRM_ENV="$DIR/ptt-crm-api-gd3.env"

for f in "$API_ENV" "$CRM_ENV"; do
  if [ -e "$f" ]; then echo "Da ton tai: $f (khong ghi de)" >&2; exit 1; fi
done

db="$(sed -n 's/^DATABASE_URL=//p' "$SRC" | tail -n 1)"
db="${db#[\"\']}"; db="${db%[\"\']}"
if [ -z "$db" ]; then echo "Khong thay DATABASE_URL trong $SRC" >&2; exit 1; fi

# Check the role through a real connection. The URL goes over stdin, not argv.
printf '%s' "$db" | "$PY" -c '
import sys, psycopg2
try:
    conn = psycopg2.connect(sys.stdin.read(), connect_timeout=5)
    cur = conn.cursor()
    cur.execute("select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user")
    user, sup, bypass = cur.fetchone()
    conn.close()
except Exception as exc:
    sys.exit("Khong ket noi duoc DB: " + type(exc).__name__)
if user != "rnosai_meta_app" or sup or bypass:
    sys.exit("DATABASE_URL phai dung role rnosai_meta_app")
print("DB OK: rnosai_meta_app")
'

key="$(openssl rand -hex 32)"
[ "${#key}" -eq 64 ] || { echo "Tao khoa that bai" >&2; exit 1; }

printf '%s\n' \
  "PTT_META_GD3_API_SIGNING_KEY=$key" \
  "DATABASE_URL=$db" \
  "ANTHROPIC_API_KEY=" "OPENAI_API_KEY=" "GEMINI_API_KEY=" "XAI_API_KEY=" > "$API_ENV"
printf '%s\n' \
  "PTT_META_GD3_API_SIGNING_KEY=$key" \
  "PTT_META_GD3_API_INTERNAL_URL=http://127.0.0.1:5056" > "$CRM_ENV"
unset key db
chmod 600 "$API_ENV" "$CRM_ENV"
ls -l "$API_ENV" "$CRM_ENV"
