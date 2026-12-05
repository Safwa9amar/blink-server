#!/usr/bin/env bash
# Throwaway local Postgres holding the full Blink schema (never the cloud DB).
#   scripts/scratch-db.sh start        initdb + start + stubs + replay supabase/migrations/*.sql
#   scripts/scratch-db.sh psql [args]  psql into it
#   scripts/scratch-db.sh apply FILE   run one file in a single transaction
#   scripts/scratch-db.sh reset        drop everything and replay again
#   scripts/scratch-db.sh stop
set -euo pipefail
export LC_ALL=C LANG=C
BIN=${PG_BIN:-/usr/local/bin}
DIR=${SCRATCH_PG_DIR:-${TMPDIR:-/tmp}/blink-scratch-pg}
PORT=${SCRATCH_PG_PORT:-55432}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
q() { "$BIN/psql" -h "$DIR" -p "$PORT" -U postgres -d blink -v ON_ERROR_STOP=1 -q "$@"; }

replay() {
  q -f "$ROOT/scripts/scratch-stubs.sql"
  local failed=0
  for f in "$ROOT"/supabase/migrations/*.sql; do
    # Extensions the stubs stand in for, and cron jobs, are not replayed.
    if ! sed -E '/create extension.*(vector|pg_cron|pg_net)/Id' "$f" | q -1 -f - >/dev/null 2>"$DIR/last.err"; then
      failed=$((failed + 1)); echo "FAILED $(basename "$f"): $(grep -m1 ERROR "$DIR/last.err" || head -1 "$DIR/last.err")"
    fi
  done
  echo "replayed $(ls "$ROOT"/supabase/migrations/*.sql | wc -l | tr -d ' ') migrations, $failed failed"
  [ "$failed" -eq 0 ]
}

case "${1:-}" in
  start)
    if [ ! -d "$DIR/base" ]; then "$BIN/initdb" -D "$DIR" -U postgres -A trust >/dev/null; fi
    "$BIN/pg_ctl" -D "$DIR" -o "-p $PORT -k $DIR" -l "$DIR/log" status >/dev/null 2>&1 || "$BIN/pg_ctl" -D "$DIR" -o "-p $PORT -k $DIR" -l "$DIR/log" start >/dev/null
    sleep 1
    "$BIN/psql" -h "$DIR" -p "$PORT" -U postgres -d postgres -Atc "select 1 from pg_database where datname='blink'" | grep -q 1 \
      || { "$BIN/createdb" -h "$DIR" -p "$PORT" -U postgres blink; replay; } ;;
  reset)
    "$BIN/dropdb" -h "$DIR" -p "$PORT" -U postgres --if-exists blink; "$BIN/createdb" -h "$DIR" -p "$PORT" -U postgres blink; replay ;;
  psql) shift; q "$@" ;;
  apply) q -1 -f "$2" ;;
  stop) "$BIN/pg_ctl" -D "$DIR" stop >/dev/null ;;
  *) echo "usage: $0 start|psql|apply FILE|reset|stop"; exit 1 ;;
esac
