#!/usr/bin/env bash
# set_gradebook_column_students_released vs a concurrent switch to staff-only (review on #809, item 6).
# Run against a disposable, fully migrated Supabase database (never production):
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/gradebook-per-student-release-concurrency.sh
# Commits a small fixture in class 990891 and deletes it on exit. The class row itself stays and is
# reused by the next run.
#
# 1. Session A turns a normal column staff-only and keeps its transaction open until session B, which
#    calls the per-student release RPC, is seen waiting on a lock (pg_stat_activity, bounded). Only
#    then does A commit. The RPC locks the column row (FOR UPDATE) before its checks, so it waits for
#    A, then sees instructor_only = true and refuses with 0A000. Without the lock it read the old
#    row, released the cell, and the sync trigger copied the staff-only score to the student's
#    public row; and if B never waits at all, A gives up and the test fails.
# 2. Release, then switch: the student is released per student first, then the column is made
#    staff-only the way the CLI does it (instructor_only alone). The public cell must be emptied.
# 3. A whole-column release racing a switch to staff-only, written the way the gradebook page and
#    `gradebook columns release` write it (UPDATE ... WHERE id = ? AND instructor_only = false).
#    Session A switches and holds as in 1; the release waits on the row lock, re-checks its WHERE
#    on the committed row, and updates nothing. Filtered by id alone it set released = true on the
#    staff-only column, which shows every cell to students.
set -euo pipefail
: "${DB_URL:?set DB_URL to a disposable database}"

PSQL=(psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -t -A)
CLASS=990891
COL=990891
USER_ID='00000000-0000-4000-8000-000000990891'
STU='00000000-0000-4000-8001-000000990891'
PUB='00000000-0000-4000-8002-000000990891'

sql() { "${PSQL[@]}" -c "SET client_min_messages = error" -c "$1"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

cleanup() {
  # Only the fixture user's rows. Creating a user or a class can enroll the user elsewhere too, so
  # every profile the user holds is cleared.
  sql "CREATE TEMP TABLE fx AS
         SELECT private_profile_id AS id FROM public.user_roles WHERE user_id = '$USER_ID'
         UNION SELECT public_profile_id FROM public.user_roles WHERE user_id = '$USER_ID'
         UNION VALUES ('$STU'::uuid), ('$PUB'::uuid);
       DO \$\$ DECLARE c bigint; BEGIN
         -- One class per statement: the gradebook broadcast trigger refuses multi-class deletes.
         FOR c IN SELECT DISTINCT class_id FROM public.gradebook_column_students
                  WHERE gradebook_column_id = $COL OR student_id IN (SELECT id FROM fx) LOOP
           DELETE FROM public.gradebook_column_students
           WHERE class_id = c AND (gradebook_column_id = $COL OR student_id IN (SELECT id FROM fx));
         END LOOP;
       END \$\$;
       DELETE FROM public.gradebook_row_recalc_state WHERE student_id IN (SELECT id FROM fx);
       DELETE FROM public.gradebook_columns WHERE id = $COL;
       DELETE FROM public.user_privileges WHERE user_id = '$USER_ID';
       DELETE FROM public.user_roles WHERE user_id = '$USER_ID';
       DELETE FROM public.profiles WHERE id IN (SELECT id FROM fx);
       DELETE FROM auth.users WHERE id = '$USER_ID';" >/dev/null || echo "warning: fixture cleanup incomplete" >&2
}
cleanup
trap cleanup EXIT

sql "
INSERT INTO public.classes (id, name, slug) VALUES ($CLASS, 'Per-student release race', 'psr-race-$CLASS') ON CONFLICT (id) DO NOTHING;
INSERT INTO auth.users (id, email) VALUES ('$USER_ID', 'psr-race-$CLASS@example.test');
INSERT INTO public.profiles (id, class_id, is_private_profile, name) VALUES
  ('$STU', $CLASS, true, 'priv'), ('$PUB', $CLASS, false, 'pub');
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  ('$USER_ID', $CLASS, 'student', '$STU', '$PUB');
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score)
  SELECT $COL, $CLASS, gradebook_id, 'Quiz', 'psr-race-quiz', 10 FROM public.classes WHERE id = $CLASS;
UPDATE public.gradebook_column_students SET score = 7 WHERE gradebook_column_id = $COL AND is_private;
" >/dev/null

cell() {
  sql "SELECT released || '|' || coalesce(score::text, 'null') FROM public.gradebook_column_students
       WHERE gradebook_column_id = $COL AND student_id = '$STU' AND is_private = $1"
}
[[ "$(cell true)" == "false|7" && "$(cell false)" == "false|null" ]] || fail "fixture: private $(cell true), public $(cell false)"

# Session A: switch to staff-only, then hold the transaction open until session B waits on a lock
# (at most 10 s). pg_stat_clear_snapshot() makes each check read current activity.
TMP=$(mktemp -d)
trap 'cleanup; rm -rf "$TMP"' EXIT
(
  "${PSQL[@]}" >/dev/null 2>"$TMP/a.err" <<SQL && echo 0 >"$TMP/a.rc" || echo 1 >"$TMP/a.rc"
SET application_name = 'psr-race-a';
BEGIN;
UPDATE public.gradebook_columns SET instructor_only = true WHERE id = $COL;
DO \$\$
DECLARE i int := 0;
BEGIN
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN EXISTS (SELECT 1 FROM pg_stat_activity
                      WHERE application_name = 'psr-race-b' AND wait_event_type = 'Lock');
    i := i + 1;
    IF i > 200 THEN
      RAISE EXCEPTION 'session B never waited on a lock held by session A';
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
END \$\$;
COMMIT;
SQL
) &
A_PID=$!

# Start B only once A has written (it has a transaction id), at most 10 s.
for _ in $(seq 1 200); do
  [[ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'psr-race-a' AND backend_xid IS NOT NULL")" == "1" ]] && break
  sleep 0.05
done
[[ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'psr-race-a' AND backend_xid IS NOT NULL")" == "1" ]] \
  || fail "session A never started its update"

# Session B: per-student release as service_role; report the SQLSTATE.
state=$("${PSQL[@]}" 2>&1 <<SQL | sed -n 's/.*state:\([0-9A-Z]*\).*/\1/p'
SET application_name = 'psr-race-b';
SET client_min_messages = notice;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false) \g /dev/null
DO \$\$
BEGIN
  PERFORM public.set_gradebook_column_students_released($COL, '["$STU"]'::jsonb, true);
  RAISE NOTICE 'state:00000';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'state:%', SQLSTATE;
END \$\$;
SQL
)
wait "$A_PID"

[[ "$(cat "$TMP/a.rc")" == "0" ]] || fail "session A: $(cat "$TMP/a.err")"
[[ "$state" == "0A000" ]] || fail "release during the switch returned '$state', expected 0A000 (feature_not_supported)"
[[ "$(cell true)" == "false|7" ]] || fail "private cell changed: $(cell true)"
[[ "$(cell false)" == "false|null" ]] || fail "staff-only score reached the public row: $(cell false)"
echo "ok 1 - a release that waits on a switch to staff-only is refused and nothing reaches the public row"

# 2. Release, then switch the way the CLI does (instructor_only alone).
sql "UPDATE public.gradebook_columns SET instructor_only = false WHERE id = $COL" >/dev/null
sql "SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', false);
     SELECT public.set_gradebook_column_students_released($COL, '[\"$STU\"]'::jsonb, true)" >/dev/null
[[ "$(cell true)" == "true|7" && "$(cell false)" == "true|7" ]] || fail "release: private $(cell true), public $(cell false)"
sql "UPDATE public.gradebook_columns SET instructor_only = true WHERE id = $COL" >/dev/null
[[ "$(cell true)" == "false|7" ]] || fail "switch left the private cell released: $(cell true)"
[[ "$(cell false)" == "false|null" ]] || fail "switch left the score on the public row: $(cell false)"
echo "ok 2 - making a per-student released column staff-only empties the public cell"

# 3. Whole-column release vs a concurrent switch to staff-only.
sql "UPDATE public.gradebook_columns SET instructor_only = false, released = false WHERE id = $COL" >/dev/null
(
  "${PSQL[@]}" >/dev/null 2>"$TMP/a3.err" <<SQL && echo 0 >"$TMP/a3.rc" || echo 1 >"$TMP/a3.rc"
SET application_name = 'psr-race-a3';
BEGIN;
UPDATE public.gradebook_columns SET instructor_only = true WHERE id = $COL;
DO \$\$
DECLARE i int := 0;
BEGIN
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN EXISTS (SELECT 1 FROM pg_stat_activity
                      WHERE application_name = 'psr-race-b3' AND wait_event_type = 'Lock');
    i := i + 1;
    IF i > 200 THEN
      RAISE EXCEPTION 'session B never waited on a lock held by session A';
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
END \$\$;
COMMIT;
SQL
) &
A_PID=$!
for _ in $(seq 1 200); do
  [[ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'psr-race-a3' AND backend_xid IS NOT NULL")" == "1" ]] && break
  sleep 0.05
done
[[ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'psr-race-a3' AND backend_xid IS NOT NULL")" == "1" ]] \
  || fail "session A never started its update (case 3)"
released_rows=$("${PSQL[@]}" <<SQL
SET application_name = 'psr-race-b3';
WITH u AS (
  UPDATE public.gradebook_columns SET released = true
  WHERE id = $COL AND instructor_only = false
  RETURNING id
) SELECT count(*) FROM u;
SQL
)
wait "$A_PID"
[[ "$(cat "$TMP/a3.rc")" == "0" ]] || fail "session A (case 3): $(cat "$TMP/a3.err")"
[[ "$released_rows" == "0" ]] || fail "whole-column release during the switch updated $released_rows row(s), expected 0"
[[ "$(sql "SELECT instructor_only || '|' || released FROM public.gradebook_columns WHERE id = $COL")" == "true|false" ]] \
  || fail "column after the race: $(sql "SELECT instructor_only || '|' || released FROM public.gradebook_columns WHERE id = $COL")"
[[ "$(cell false)" == "false|null" ]] || fail "staff-only score reached the public row (case 3): $(cell false)"
echo "ok 3 - a whole-column release that waits on a switch to staff-only updates nothing"
