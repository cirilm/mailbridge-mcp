#!/usr/bin/env bash
# Runs the opt-in real-PostgreSQL Telegram tests against a throwaway cluster that exists only for this run.
#
# The cluster lives in a private temp directory, listens on a Unix socket in that directory only (no TCP), holds
# only synthetic data, and is stopped and deleted when the script ends. No container, remote or secret is used.
#
#   test/with-private-postgres.sh                # runs test/telegram-postgres.test.ts
#   PG_BIN=/path/to/postgres/bin test/with-private-postgres.sh [vitest args...]
#
# PG_BIN defaults to the Postgres.app binaries (version 17) on macOS.
set -euo pipefail

PG_BIN="${PG_BIN:-/Applications/Postgres.app/Contents/Versions/17/bin}"
for tool in initdb pg_ctl createdb; do
  [ -x "$PG_BIN/$tool" ] || { echo "missing $PG_BIN/$tool (set PG_BIN)" >&2; exit 2; }
done

# A short path: Unix socket paths are limited to about 100 bytes on macOS.
root="$(mktemp -d "${TMPDIR:-/tmp}/mbpg.XXXXXX")"
port=$((55000 + RANDOM % 5000))
user=mbtest
database=mailbridge_test

cleanup() {
  "$PG_BIN/pg_ctl" -D "$root/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$root"
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$root/data" -U "$user" --auth=trust --no-locale -E UTF8 >/dev/null
"$PG_BIN/pg_ctl" -D "$root/data" -l "$root/pg.log" -w \
  -o "-c listen_addresses= -c unix_socket_directories=$root -c port=$port -c fsync=off -c max_connections=60" start >/dev/null
"$PG_BIN/createdb" -h "$root" -p "$port" -U "$user" "$database"

cd "$(dirname "$0")/.."
MAILBRIDGE_TEST_PG_SOCKET="$root" MAILBRIDGE_TEST_PG_PORT="$port" \
  MAILBRIDGE_TEST_PG_USER="$user" MAILBRIDGE_TEST_PG_DATABASE="$database" \
  npx vitest run "${@:-test/telegram-postgres.test.ts}"
