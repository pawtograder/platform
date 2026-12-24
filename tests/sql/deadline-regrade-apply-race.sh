#!/usr/bin/env bash
# apply_deadline_regrade against a concurrent release, in two sessions with real commits.
# Run against a disposable, fully migrated Supabase database (never production), with psql:
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/deadline-regrade-apply-race.sh
# or with the database container's psql:
#   DB_CONTAINER=supabase_db_<project> tests/sql/deadline-regrade-apply-race.sh
# Commits its fixture in class 994001 and leaves it there, so it runs once per database: reset the
# database to run it again.
#
#   1. Session B releases the active submission's review (same total) and holds the row lock.
#      Session A presses Promote with the confirmation it showed before the release. A waits for B,
#      then sees the release and returns active_changed instead of promoting.
#   2. Confirmed again against the released grade, the same candidate is promoted.
set -euo pipefail
if [[ -n "${DB_URL:-}" ]]; then
  PSQL=(psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -t -A)
elif [[ -n "${DB_CONTAINER:-}" ]]; then
  PSQL=(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 -t -A)
else
  echo "set DB_URL or DB_CONTAINER to a disposable database" >&2
  exit 1
fi
fail() { echo "FAIL: $*" >&2; exit 1; }
sql() { "${PSQL[@]}" -c "SET client_min_messages = error" -c "$1"; }

INSTRUCTOR_USER='00000000-0000-4000-8000-000000994011'
INSTRUCTOR='00000000-0000-4000-9000-000000994011'
STUDENT_USER='00000000-0000-4000-8000-000000994012'
STUDENT='00000000-0000-4000-9000-000000994012'
AS_INSTRUCTOR="SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{\"sub\":\"$INSTRUCTOR_USER\",\"role\":\"authenticated\"}', false) \\g /dev/null"

[[ "$(sql "SELECT count(*) FROM public.classes WHERE id = 994001")" == 0 ]] ||
  fail "class 994001 exists: this script already ran on this database; reset it first"

# The fixture: rose's on-time submission scored 70 with 5 unreleased hand-graded points (75, not
# released); her late push previews at 80.
"${PSQL[@]}" >/dev/null <<SQL
SET client_min_messages = error;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
INSERT INTO auth.users (id, email) VALUES ('$INSTRUCTOR_USER', 'race-instructor@example.test'),
                                          ('$STUDENT_USER', 'race-rose@example.test');
INSERT INTO public.classes (id, name, slug, time_zone) VALUES (994001, 'Regrade race', 'regrade-race-994001', 'UTC');
INSERT INTO public.profiles (id, class_id, is_private_profile, name) VALUES
  ('$INSTRUCTOR', 994001, true, 'instructor'), ('$STUDENT', 994001, true, 'rose'),
  ('00000000-0000-4000-a000-000000994011', 994001, false, 'pub instructor'),
  ('00000000-0000-4000-a000-000000994012', 994001, false, 'pub rose');
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  ('$INSTRUCTOR_USER', 994001, 'instructor', '$INSTRUCTOR', '00000000-0000-4000-a000-000000994011'),
  ('$STUDENT_USER', 994001, 'student', '$STUDENT', '00000000-0000-4000-a000-000000994012');
INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (994001, 994001, false, 0, false);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, has_autograder, group_config, self_review_setting_id)
VALUES (994001, 994001, 'Regrade race', 'regrade-race', date_trunc('minute', now()) - interval '2 days', true,
        'individual', 994001);
INSERT INTO public.rubric_parts (id, class_id, rubric_id, name, ordinal, assignment_id)
SELECT 994201, 994001, grading_rubric_id, 'Hand grading', 1, 994001 FROM public.assignments WHERE id = 994001;
INSERT INTO public.rubric_criteria (id, rubric_id, name, total_points, is_additive, class_id, rubric_part_id, assignment_id)
SELECT 994202, grading_rubric_id, 'Style', 10, true, 994001, 994201, 994001 FROM public.assignments WHERE id = 994001;
INSERT INTO public.rubric_checks (id, rubric_criteria_id, name, ordinal, is_annotation, points, class_id, assignment_id, rubric_id)
SELECT 994203, 994202, 'Clean code', 1, false, 5, 994001, 994001, grading_rubric_id FROM public.assignments WHERE id = 994001;
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, repository)
VALUES (994101, 994001, 994001, '$STUDENT', 'org/race-rose');
INSERT INTO public.repository_check_runs (class_id, repository_id, sha, commit_message, created_at, status)
SELECT 994001, 994101, sha, 'work', a.due_date + offs,
       jsonb_build_object('created_by', 'github push by student', 'commit_date', a.due_date + offs)
FROM public.assignments a,
     (VALUES ('rose-ontime', interval '-1 hour'), ('rose-late', interval '1 hour')) v(sha, offs)
WHERE a.id = 994001;

CREATE FUNCTION pg_temp.graded(p_sha text, p_score numeric, p_staged boolean, p_generation integer)
RETURNS bigint LANGUAGE plpgsql AS \$\$
DECLARE v_sub bigint; v_gr bigint;
BEGIN
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt, created_at, is_staged, staged_generation)
  VALUES (994001, 994001, '$STUDENT', 'org/race-rose', 994101, p_sha, 1, 1,
          (SELECT due_date FROM public.assignments WHERE id = 994001) - interval '1 hour', p_staged, p_generation)
  RETURNING id INTO v_sub;
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, score, max_score, lint_output,
                                     lint_output_format, lint_passed)
  VALUES (v_sub, 994001, '$STUDENT', p_score, 100, '', 'text', true) RETURNING id INTO v_gr;
  INSERT INTO public.grader_result_tests (grader_result_id, class_id, student_id, submission_id, name, score,
                                          max_score, is_released)
  VALUES (v_gr, 994001, '$STUDENT', v_sub, 'all', p_score, 100, true);
  PERFORM public._submission_review_recompute_scores(s.grading_review_id)
  FROM public.submissions s WHERE s.id = v_sub AND s.grading_review_id IS NOT NULL;
  IF p_staged THEN
    PERFORM public.regrade_finalize_preview_result(v_gr);
  END IF;
  RETURN v_sub;
END \$\$;

SELECT pg_temp.graded('rose-ontime', 70, false, NULL);
INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                        submission_review_id, released)
SELECT s.id, '$INSTRUCTOR', 'Draft', 994001, 5, 994203, s.grading_review_id, false
FROM public.submissions s WHERE s.repository_id = 994101 AND s.is_active;
SELECT public._submission_review_recompute_scores(s.grading_review_id)
FROM public.submissions s WHERE s.repository_id = 994101 AND s.is_active;
INSERT INTO public.assignment_due_date_exceptions (id, class_id, assignment_id, student_id, hours, creator_id)
VALUES (994001, 994001, 994001, '$STUDENT', 24, '$INSTRUCTOR');

SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"$INSTRUCTOR_USER","role":"authenticated"}', false);
SELECT public.enumerate_exception_regrade_candidates(ARRAY[994001::bigint]);
RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
SELECT pg_temp.graded('rose-late', 80, true,
  (public.regrade_reserve_preview_run(994101, 'rose-late')->>'generation')::integer);
SQL

CAND=$(sql "SELECT c.id FROM public.deadline_regrade_candidates c
            JOIN public.deadline_regrade_batches b ON b.id = c.batch_id AND b.status = 'open'
            WHERE c.repository_id = 994101")
OLD_SUB=$(sql "SELECT id FROM public.submissions WHERE repository_id = 994101 AND is_active")
REV=$(sql "SELECT grading_review_id FROM public.submissions WHERE id = $OLD_SUB")
[[ -n "$CAND" && -n "$OLD_SUB" && -n "$REV" ]] || fail "fixture incomplete"
[[ "$(sql "SELECT staged_status FROM public.deadline_regrade_candidates WHERE id = $CAND")" == graded ]] ||
  fail "fixture: the preview is not graded"

# What the page shows when the instructor opens the confirmation.
comparison() {
  "${PSQL[@]}" <<SQL
SET client_min_messages = error;
$AS_INSTRUCTOR
SELECT to_jsonb(x) FROM public.deadline_regrade_comparisons(
  (SELECT batch_id FROM public.deadline_regrade_candidates WHERE id = $CAND)) x WHERE x.candidate_id = $CAND;
SQL
}
promote() {
  "${PSQL[@]}" <<SQL
SET client_min_messages = error;
$AS_INSTRUCTOR
SELECT public.apply_deadline_regrade(
  p_candidate_id => $CAND,
  p_expected_current_submission_id => ('$1'::jsonb->>'current_submission_id')::bigint,
  p_expected_current_score => ('$1'::jsonb->>'current_score')::numeric,
  p_expected_staged_submission_id => ('$1'::jsonb->>'staged_submission_id')::bigint,
  p_expected_staged_score => ('$1'::jsonb->>'staged_score')::numeric,
  p_acknowledge_hand_grading => true,
  p_expected_current_state => '$1'::jsonb->>'current_state')->>'status';
SQL
}

SEEN=$(comparison)
[[ "$(jq -r '.current_score' <<<"$SEEN")" == 75 && "$(jq -r '.current_released' <<<"$SEEN")" == false &&
   "$(jq -r '.needs_acknowledgement' <<<"$SEEN")" == true ]] || fail "fixture: unexpected comparison $SEEN"

# 1. B releases and holds the review's row lock for 2 seconds.
"${PSQL[@]}" -c "BEGIN; UPDATE public.submission_reviews SET completed_at = now(), released = true WHERE id = $REV;
                 SELECT pg_sleep(2); COMMIT;" >/dev/null &
B=$!
sleep 0.5
start=$(date +%s%N)
status=$(promote "$SEEN")
elapsed_ms=$((($(date +%s%N) - start) / 1000000))
wait $B
[[ "$(sql "SELECT released FROM public.submission_reviews WHERE id = $REV")" == t ]] || fail "B's release did not commit"
[[ "$(sql "SELECT total_score FROM public.submission_reviews WHERE id = $REV")" == 75 ]] ||
  fail "the release changed the total; the test needs it unchanged"
((elapsed_ms >= 1000)) || fail "Promote did not wait for the release (took ${elapsed_ms} ms)"
[[ "$status" == active_changed ]] || fail "Promote during a release returned '$status', expected active_changed"
[[ "$(sql "SELECT is_active FROM public.submissions WHERE id = $OLD_SUB")" == t ]] ||
  fail "the released submission was replaced"
echo "ok 1 - Promote waited ${elapsed_ms} ms for the concurrent release, then returned active_changed"

# 2. Confirmed against the released grade.
status=$(promote "$(comparison)")
[[ "$status" == applied ]] || fail "Promote after a fresh confirmation returned '$status'"
[[ "$(sql "SELECT is_active FROM public.submissions WHERE id = $OLD_SUB")" == f ]] || fail "the old submission is still active"
echo "ok 2 - confirmed against the released grade, the preview is promoted"
echo "deadline-regrade-apply-race: all checks passed"
