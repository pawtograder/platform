#!/usr/bin/env bash
# set_gradebook_column_students_released vs a concurrent switch to staff-only (review on #809, item 6).
# Run against a disposable, fully migrated Supabase database (never production):
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/gradebook-per-student-release-concurrency.sh
# Commits a small fixture in class 990891 and deletes it on exit. The class row itself stays and is
# reused by the next run.
#
# Session A turns a normal column staff-only and holds its transaction open for 2 s. Session B calls
# the per-student release RPC meanwhile. The RPC locks the column row (FOR UPDATE) before its checks,
# so it waits for A, then sees instructor_only = true and refuses with 0A000. Without the lock it
# read the old row, released the cell, and the sync trigger copied the staff-only score to the
# student's public row.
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

# Session A: switch to staff-only and hold the transaction open.
"${PSQL[@]}" -c "BEGIN; UPDATE public.gradebook_columns SET instructor_only = true WHERE id = $COL; SELECT pg_sleep(2); COMMIT;" >/dev/null &
sleep 0.5

# Session B: per-student release as service_role; report the SQLSTATE.
state=$("${PSQL[@]}" 2>&1 <<SQL | sed -n 's/.*state:\([0-9A-Z]*\).*/\1/p'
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
wait

[[ "$state" == "0A000" ]] || fail "release during the switch returned '$state', expected 0A000 (feature_not_supported)"
[[ "$(cell true)" == "false|7" ]] || fail "private cell changed: $(cell true)"
[[ "$(cell false)" == "false|null" ]] || fail "staff-only score reached the public row: $(cell false)"
echo "ok 1 - a release that waits on a switch to staff-only is refused and nothing reaches the public row"
