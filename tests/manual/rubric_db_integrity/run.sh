#!/usr/bin/env bash
# Proof harness for supabase/migrations/20261230140200_rubric_round_uniqueness_and_comment_points_source.sql
# (#1402, #1403). Runs on a bare PostgreSQL 16 cluster with stub tables (stubs.sql), not on Supabase.
#
#   PGHOST=/tmp/rs PGPORT=54411 PGUSER=postgres tests/manual/rubric_db_integrity/run.sh            # the migration
#   PGHOST=/tmp/rs PGPORT=54411 PGUSER=postgres tests/manual/rubric_db_integrity/run.sh --baseline # control
#
# --baseline applies the same migration, then puts back update_rubric_full_with_report as it was in
# 20261217060000, to show the cases fail without the fix (an A-B-A control: the cases detect the bugs).
#
# RUBRIC_MIGRATION=<file> runs the cases against another copy of the migration, e.g. an earlier
# revision of it from `git show <rev>:<path> > /tmp/old.sql`, to show which cases a change fixes.
#
# Order: stubs -> legacy duplicates (so the migration meets them) -> migration -> cases -> a
# two-session race on creating the same round's rubric.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
DIR=tests/manual/rubric_db_integrity
MIGRATION=${RUBRIC_MIGRATION:-supabase/migrations/20261230140200_rubric_round_uniqueness_and_comment_points_source.sql}
OLD=supabase/migrations/20261217060000_rubric_check_delete_regrade_visibility.sql
DB=rubric_db_integrity_$$
DB_AUTO=rubric_db_integrity_auto_$$

psql -qX -d postgres -c "create database $DB" >/dev/null
psql -qX -d postgres -c "create database $DB_AUTO" >/dev/null
trap 'psql -qX -d postgres -c "drop database if exists $DB" >/dev/null; psql -qX -d postgres -c "drop database if exists $DB_AUTO" >/dev/null' EXIT
run() { psql -qX -v ON_ERROR_STOP=1 -d "$DB" "$@"; }

run -f "$DIR/stubs.sql" >/dev/null
run -f "$DIR/legacy_duplicates.sql" >/dev/null
echo "--- applying $MIGRATION (single transaction, as migrate.sh does)"
run --single-transaction -f "$MIGRATION" 2>&1 | grep -E "WARNING|ERROR" || true

echo "--- applying $MIGRATION (autocommit, as supabase start does)"
psql -qX -v ON_ERROR_STOP=1 -d "$DB_AUTO" -f "$DIR/stubs.sql" >/dev/null
psql -qX -v ON_ERROR_STOP=1 -d "$DB_AUTO" -f "$DIR/legacy_duplicates.sql" >/dev/null
auto_out=$(psql -qX -v ON_ERROR_STOP=1 -d "$DB_AUTO" -f "$MIGRATION" 2>&1) || {
  echo "FAIL autocommit migration failed (e.g. bare LOCK TABLE outside DO block):"
  echo "$auto_out"
  exit 1
}
echo "$auto_out" | grep -E "WARNING|ERROR" || true

if [[ "${1:-}" == "--baseline" ]]; then
  echo "--- BASELINE: restoring update_rubric_full_with_report from $OLD"
  start=$(grep -n "^CREATE OR REPLACE FUNCTION public.update_rubric_full_with_report" "$OLD" | head -1 | cut -d: -f1)
  end=$(awk -v s="$start" 'NR > s && /^\$function\$;/ { print NR; exit }' "$OLD")
  sed -n "${start},${end}p" "$OLD" | run >/dev/null
fi

out=$(run -f "$DIR/cases.sql" 2>&1 || true)

# Race: session 1 creates assignment 9's code-walk rubric and holds its transaction open; session 2
# creates the same one meanwhile. Session 2's pre-check cannot see the uncommitted row, so the
# unique index decides, and the RPC must still report it with HINT rubric_round_conflict.
payload='{"class_id":1,"assignment_id":9,"review_round":"code-walk","name":"race","parts":[]}'
( psql -qX -d "$DB" -c "begin; select public.update_rubric_full_with_report('$payload'::jsonb); select pg_sleep(3); commit;" >/dev/null 2>&1 ) &
sleep 1
race=$(psql -qX -d "$DB" -v VERBOSITY=verbose -c "select public.update_rubric_full_with_report('$payload'::jsonb)" 2>&1 || true)
wait
if grep -q "rubric_round_conflict" <<<"$race"; then
  out+=$'\nNOTICE:  PASS concurrent create loses at the unique index and is reported with HINT rubric_round_conflict'
else
  out+=$'\nWARNING:  FAIL concurrent create loses at the unique index and is reported with HINT rubric_round_conflict\n'"$race"
fi
count=$(psql -qXtA -d "$DB" -c "select count(*) from public.rubrics where assignment_id = 9")
if [[ "$count" == "1" ]]; then
  out+=$'\nNOTICE:  PASS race leaves exactly one code-walk rubric'
else
  out+=$'\nWARNING:  FAIL race leaves exactly one code-walk rubric (found '"$count"')'
fi
out+=$'\nNOTICE:  PASS migration applies cleanly in autocommit mode (LOCK TABLE inside DO block)'

sed -E 's/^psql:[^ ]+ //' <<<"$out" | grep -E "^(NOTICE|WARNING|ERROR):  " | sed -E 's/^(NOTICE|WARNING):  //'
pass=$(grep -c "PASS " <<<"$out" || true)
fail=$(grep -cE "FAIL |ERROR" <<<"$out" || true)
echo "--- $pass passed, $fail failed"
[[ "$fail" == "0" ]]
