#!/usr/bin/env bash
# set_gradebook_column_students_released vs a concurrent switch to staff-only (review on #809, item 6).
# Run against a disposable, fully migrated Supabase database (never production):
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/gradebook-per-student-release-concurrency.sh
# Commits a small fixture in class 990811 and deletes it on exit. The class row itself stays and is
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
CLASS=990811
COL=990811
USER_ID='00000000-0000-4000-8000-000000990811'
STU='00000000-0000-4000-8001-000000990811'
PUB='00000000-0000-4000-8002-000000990811'

sql() { "${PSQL[@]}" -c "SET client_min_messages = error" -c "$1"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

cleanup() {
  sql "DELETE FROM public.gradebook_column_students WHERE class_id = $CLASS;
       DELETE FROM public.gradebook_row_recalc_state WHERE class_id = $CLASS;
       DELETE FROM public.gradebook_columns WHERE class_id = $CLASS;
       DELETE FROM public.user_roles WHERE class_id = $CLASS;
       DELETE FROM public.profiles WHERE class_id = $CLASS;
       DELETE FROM auth.users WHERE id = '$USER_ID';" >/dev/null 2>&1 || echo "warning: fixture cleanup incomplete" >&2
}
cleanup
trap cleanup EXIT

sql "
INSERT INTO public.classes (id, name, slug) VALUES ($CLASS, 'Per-student release race', 'psr-race-$CLASS') ON CONFLICT (id) DO NOTHING;
INSERT INTO auth.users (id, email) VALUES ('$USER_ID', 'psr-race@example.test');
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
state=$("${PSQL[@]}" <<SQL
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
2>&1 | sed -n 's/.*state:\([0-9A-Z]*\).*/\1/p')
wait

[[ "$state" == "0A000" ]] || fail "release during the switch returned '$state', expected 0A000 (feature_not_supported)"
[[ "$(cell true)" == "false|7" ]] || fail "private cell changed: $(cell true)"
[[ "$(cell false)" == "false|null" ]] || fail "staff-only score reached the public row: $(cell false)"
echo "ok 1 - a release that waits on a switch to staff-only is refused and nothing reaches the public row"
