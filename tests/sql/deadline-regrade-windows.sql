-- Disposable-database checks for the deadline-extension regrade review
-- (supabase/migrations/20261223200000_regrade-late-commits-after-extension.sql): which commits each
-- entry point selects, and how a preview's reservation binds its run.
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/deadline-regrade-windows.sql
-- Everything runs in one transaction that is rolled back. Prints "deadline-regrade-windows: all
-- checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
-- Discard the result rows of the helper SELECTs; failures still raise.
\o /dev/null
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Fixed ids: users and private profiles share a suffix.
CREATE FUNCTION pg_temp.u(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(
    CASE p_name
      WHEN 'instructor' THEN '1' WHEN 'alice' THEN '2' WHEN 'bob' THEN '3' WHEN 'carol' THEN '4'
      WHEN 'dan' THEN '5' WHEN 'erin' THEN '6' WHEN 'frank' THEN '7'
    END, 12, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-9000-' || right(pg_temp.u(p_name)::text, 12))::uuid
$$;
CREATE FUNCTION pg_temp.pub(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-a000-' || right(pg_temp.u(p_name)::text, 12))::uuid
$$;

-- The class deadline, two days ago. Pushes are placed relative to it.
CREATE TEMP TABLE fx (k text PRIMARY KEY, t timestamptz) ON COMMIT DROP;
INSERT INTO fx VALUES ('d0', date_trunc('minute', now()) - interval '2 days');
CREATE FUNCTION pg_temp.d0() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT t FROM fx WHERE k = 'd0' $$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.u(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.p(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.d0() TO authenticated;
GRANT SELECT ON fx TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- Fixtures: one class, an instructor, five students with their own repositories, and one group
-- (carol + dan) with a group repository. repository ids: alice 991101, bob 991102, erin 991105,
-- frank 991106, group 991110.
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'regrade-' || n || '@example.test'
FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n;

INSERT INTO public.classes (id, name, slug, time_zone) VALUES (991001, 'Regrade windows', 'regrade-991001', 'UTC');
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), 991001, true, n FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n
UNION ALL
SELECT pg_temp.pub(n), 991001, false, 'pub ' || n FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u(n), 991001, (CASE WHEN n = 'instructor' THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.p(n), pg_temp.pub(n)
FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n;

INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (991001, 991001, false, 0, false);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, has_autograder, group_config, self_review_setting_id)
VALUES (991001, 991001, 'Regrade windows', 'regrade-windows', pg_temp.d0(), true, 'both', 991001);

INSERT INTO public.assignment_groups (id, class_id, assignment_id, name) VALUES (991010, 991001, 991001, 'cd');
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
VALUES (991010, 991001, 991001, pg_temp.p('carol'), pg_temp.p('instructor')),
       (991010, 991001, 991001, pg_temp.p('dan'), pg_temp.p('instructor'));

INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (991101, 991001, 991001, pg_temp.p('alice'), NULL, 'org/alice'),
       (991102, 991001, 991001, pg_temp.p('bob'), NULL, 'org/bob'),
       (991105, 991001, 991001, pg_temp.p('erin'), NULL, 'org/erin'),
       (991106, 991001, 991001, pg_temp.p('frank'), NULL, 'org/frank'),
       (991110, 991001, 991001, NULL, 991010, 'org/group-cd');

-- A webhook-recorded push `p_after` past the class deadline.
CREATE FUNCTION pg_temp.push(p_repo bigint, p_sha text, p_after interval, p_created_by text DEFAULT 'github push by student')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.repository_check_runs (class_id, repository_id, sha, commit_message, created_at, status)
  VALUES (991001, p_repo, p_sha, 'work', pg_temp.d0() + p_after,
          jsonb_build_object('created_by', p_created_by, 'commit_date', pg_temp.d0() + p_after));
$$;
-- An exception granted by the instructor; returns its id.
CREATE FUNCTION pg_temp.grant_exception(p_student text, p_group bigint, p_hours integer) RETURNS bigint
LANGUAGE sql AS $$
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, assignment_group_id, hours, creator_id)
  VALUES (991001, 991001, CASE WHEN p_student IS NULL THEN NULL ELSE pg_temp.p(p_student) END, p_group, p_hours,
          pg_temp.p('instructor'))
  RETURNING id;
$$;
CREATE FUNCTION pg_temp.cand(p_batch bigint, p_repo bigint) RETURNS text LANGUAGE sql AS $$
  SELECT c.sha FROM public.deadline_regrade_candidates c WHERE c.batch_id = p_batch AND c.repository_id = p_repo
$$;
GRANT EXECUTE ON FUNCTION pg_temp.cand(bigint, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.grant_exception(text, bigint, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.push(bigint, text, interval, text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.pub(text) TO authenticated;

-- Pushes, all after the class deadline d0:
--   alice d0+1h (late unless extended)        bob d0+1h (no extension: never a candidate)
--   erin  d0+6h, already covered by a 12h exception granted earlier, so it was on time
--   group d0+2h (late unless extended)        frank d0+30h (for the class-wide case)
SELECT pg_temp.push(991101, 'alice-late', interval '1 hour');
SELECT pg_temp.push(991102, 'bob-late', interval '1 hour');
SELECT pg_temp.push(991105, 'erin-ontime', interval '6 hours');
SELECT pg_temp.push(991110, 'group-late', interval '2 hours');
SELECT pg_temp.push(991106, 'frank-late', interval '30 hours');
CREATE TEMP TABLE ids (k text PRIMARY KEY, v bigint) ON COMMIT DROP;
GRANT SELECT, INSERT ON ids TO authenticated;
INSERT INTO ids SELECT 'erin_first', pg_temp.grant_exception('erin', NULL, 12);

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));

-- ---------------------------------------------------------------------------------------------
-- 1. The bug this PR fixes: a per-student exception opened no window. The class-wide formula
--    (old_base + the student's current exceptions) adds the new exception to the old deadline too.
--    Calling the shared enumeration with the unchanged schedule and no exception ids is that
--    formula alone: nothing is found.
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids SELECT 'alice_24h', pg_temp.grant_exception('alice', NULL, 24);
RESET ROLE;
DO $$
DECLARE v_batch bigint;
BEGIN
  v_batch := public._deadline_regrade_enumerate(991001, 991001, pg_temp.d0(), NULL, '{}'::bigint[]);
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991101) IS NULL,
    'control: the class-wide formula alone finds no window for a new per-student exception');
  -- Close it so the checks below start with no open review.
  UPDATE public.deadline_regrade_batches SET status = 'dismissed' WHERE id = v_batch;
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));

-- ---------------------------------------------------------------------------------------------
-- 2. Exception entry point: alice's 24h exception selects her d0+1h push; bob (no exception)
--    is not a candidate; the window starts at her deadline without the new exception.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_batch bigint; v_start timestamptz;
BEGIN
  v_batch := public.enumerate_exception_regrade_candidates(ARRAY[(SELECT v FROM ids WHERE k = 'alice_24h')]);
  INSERT INTO ids VALUES ('batch_alice', v_batch);
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991101) = 'alice-late', 'alice''s late push is a candidate');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991102) IS NULL, 'bob, with no exception, is not a candidate');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991106) IS NULL, 'frank, with no exception, is not a candidate');
  SELECT window_start INTO v_start FROM public.deadline_regrade_candidates WHERE batch_id = v_batch AND repository_id = 991101;
  PERFORM pg_temp.ok(v_start = pg_temp.d0(), 'alice''s window starts at her deadline without the new exception');
  PERFORM pg_temp.ok((SELECT status FROM public.deadline_regrade_batches WHERE id = v_batch) = 'open', 'review is open');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. A group exception: the group's d0+2h push. A second exception grant supersedes the open
--    review and keeps alice's candidate (her window carries over through window_start).
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids SELECT 'group_24h', pg_temp.grant_exception(NULL, 991010, 24);
DO $$
DECLARE v_batch bigint;
BEGIN
  v_batch := public.enumerate_exception_regrade_candidates(ARRAY[(SELECT v FROM ids WHERE k = 'group_24h')]);
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991110) = 'group-late', 'the group''s late push is a candidate');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991101) = 'alice-late', 'alice''s candidate is carried into the new review');
  PERFORM pg_temp.ok((SELECT status FROM public.deadline_regrade_batches WHERE id = (SELECT v FROM ids WHERE k = 'batch_alice')) = 'superseded',
    'the earlier review is superseded');
  INSERT INTO ids VALUES ('batch_group', v_batch);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. A second exception for erin (12h earlier, +24h now): her window is (d0+12h, d0+36h], so her
--    d0+6h push, on time under the first exception, is not a candidate.
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids SELECT 'erin_second', pg_temp.grant_exception('erin', NULL, 24);
DO $$
DECLARE v_batch bigint;
BEGIN
  v_batch := public.enumerate_exception_regrade_candidates(ARRAY[(SELECT v FROM ids WHERE k = 'erin_second')]);
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991105) IS NULL, 'erin''s already-on-time push is not a candidate');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991110) = 'group-late', 'the group candidate is still carried');
  INSERT INTO ids VALUES ('batch_erin', v_batch);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Exceptions that do not move a deadline later, or a mix of assignments, open nothing.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
INSERT INTO ids SELECT 'bob_negative', pg_temp.grant_exception('bob', NULL, -1);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  PERFORM pg_temp.ok(public.enumerate_exception_regrade_candidates(ARRAY[(SELECT v FROM ids WHERE k = 'bob_negative')]) IS NULL,
    'a shortening exception returns NULL');
  PERFORM pg_temp.ok(public.enumerate_exception_regrade_candidates('{}'::bigint[]) IS NULL, 'no exceptions returns NULL');
END $$;

-- A student cannot open a review.
SELECT pg_temp.as_user(pg_temp.u('bob'));
DO $$
DECLARE v_state text;
BEGIN
  BEGIN
    PERFORM public.enumerate_exception_regrade_candidates(ARRAY[(SELECT v FROM ids WHERE k = 'alice_24h')]);
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  PERFORM pg_temp.ok(v_state = '42501', 'a student is refused');
END $$;
SELECT pg_temp.as_user(pg_temp.u('instructor'));

-- ---------------------------------------------------------------------------------------------
-- 6. Class-wide entry point with an existing exception: the class deadline moves d0 -> d0+48h.
--    frank (no exception) is selected from (d0, d0+48h]; alice (24h exception) keeps her
--    candidate; the open review's per-repository windows carry over.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
UPDATE public.assignments SET due_date = pg_temp.d0() + interval '48 hours' WHERE id = 991001;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_batch bigint;
BEGIN
  v_batch := public.enumerate_deadline_regrade_candidates(991001, pg_temp.d0(), NULL);
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991106) = 'frank-late', 'frank''s push inside the class-wide window');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991102) = 'bob-late', 'bob''s d0+1h push is now inside the class-wide window');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991101) = 'alice-late', 'alice keeps her candidate');
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991110) = 'group-late', 'the group keeps its candidate');
  INSERT INTO ids VALUES ('batch_class', v_batch);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 7. A row a staff manual trigger inserted records when grading was requested, not a push, so it
--    cannot place a commit in the window.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DELETE FROM public.deadline_regrade_candidates WHERE batch_id IN (SELECT id FROM public.deadline_regrade_batches WHERE assignment_id = 991001);
UPDATE public.deadline_regrade_batches SET status = 'dismissed' WHERE assignment_id = 991001 AND status = 'open';
SELECT pg_temp.push(991106, 'frank-manual', interval '40 hours', 'manual trigger by ' || pg_temp.p('instructor'));
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_batch bigint;
BEGIN
  v_batch := public.enumerate_deadline_regrade_candidates(991001, pg_temp.d0(), NULL);
  PERFORM pg_temp.ok(pg_temp.cand(v_batch, 991106) = 'frank-late', 'a manual-trigger row is not a push');
  INSERT INTO ids VALUES ('batch_manual', v_batch);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 8. Reservations: generations are unique across batches, the run's claim needs the live
--    generation, and a run inserted without is_staged during the reservation is staged anyway
--    (an older autograder-create-submission that does not know about previews).
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;
DO $$
DECLARE
  v_res jsonb;
  v_gen integer;
  v_gen2 integer;
  v_sub bigint;
  v_cand record;
BEGIN
  v_res := public.regrade_reserve_preview_run(991106, 'frank-late');
  v_gen := (v_res->>'generation')::integer;
  PERFORM pg_temp.ok(v_gen > 0, 'reservation returns a generation');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(991106, 'frank-late', v_gen) = (v_res->>'candidate_id')::bigint,
    'the run with the reserved generation is claimed');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(991106, 'frank-late', v_gen + 1000) IS NULL,
    'a tag with another generation is not claimed');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(991106, 'bob-late', v_gen) IS NULL,
    'the generation does not authorize another commit');

  -- An insert that does not say it is staged, during the reservation.
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number, run_attempt)
  VALUES (991001, 991001, pg_temp.p('frank'), 'org/frank', 991106, 'frank-late', 1, 1)
  RETURNING id INTO v_sub;
  PERFORM pg_temp.ok((SELECT is_staged AND NOT is_active AND staged_generation = v_gen FROM public.submissions WHERE id = v_sub),
    'a run of a commit with a preview in flight is staged with that generation');
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, score, max_score, lint_output, lint_output_format, lint_passed)
  VALUES (v_sub, 991001, pg_temp.p('frank'), 77, 100, '', 'text', true);
  SELECT * INTO v_cand FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(v_cand.staged_status = 'grading' AND v_cand.staged_submission_id = v_sub AND v_cand.preview_in_flight,
    'the result attaches, and the preview stays in flight until its feedback is finished');
  PERFORM pg_temp.ok(public.regrade_finalize_preview_result(
    (SELECT id FROM public.grader_results WHERE submission_id = v_sub)), 'finalizing marks the preview graded');
  SELECT * INTO v_cand FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(v_cand.staged_status = 'graded' AND v_cand.staged_submission_id = v_sub AND NOT v_cand.preview_in_flight,
    'the finished result ends the reservation');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(991106, 'frank-late', v_gen) IS NULL,
    'a finished reservation cannot be claimed again');

  -- A retry of a graded candidate is in flight while it still shows the earlier result.
  v_gen2 := (public.regrade_reserve_preview_run(991106, 'frank-late')->>'generation')::integer;
  SELECT * INTO v_cand FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(v_gen2 > v_gen AND v_cand.preview_in_flight AND v_cand.staged_status = 'graded',
    'a retry is tracked as in flight without hiding the earlier result');
  -- A terminal failure of that run ends the reservation and keeps the earlier result.
  PERFORM public.regrade_fail_preview_run(991106, 'frank-late', v_gen2);
  SELECT * INTO v_cand FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(NOT v_cand.preview_in_flight AND v_cand.staged_status = 'graded' AND v_cand.staged_submission_id = v_sub,
    'a failed retry ends its reservation and keeps the earlier preview');
  INSERT INTO ids VALUES ('frank_sub', v_sub), ('frank_cand', (v_res->>'candidate_id')::bigint);
END $$;

-- Release is by generation, so it also ends the copy a later review carried forward.
DO $$
DECLARE v_gen integer; v_old bigint; v_new_batch bigint;
BEGIN
  v_old := (public.regrade_reserve_preview_run(991102, 'bob-late')->>'candidate_id')::bigint;
  v_gen := (SELECT reservation_generation FROM public.deadline_regrade_candidates WHERE id = v_old);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', pg_temp.u('instructor'), 'role', 'authenticated')::text, true);
  v_new_batch := public.enumerate_exception_regrade_candidates(ARRAY[(SELECT v FROM ids WHERE k = 'alice_24h')]);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM pg_temp.ok((SELECT preview_in_flight AND reservation_generation = v_gen FROM public.deadline_regrade_candidates
                      WHERE batch_id = v_new_batch AND repository_id = 991102), 'the in-flight reservation is carried forward');
  PERFORM public.regrade_release_preview_run(v_old, v_gen);
  PERFORM pg_temp.ok((SELECT NOT preview_in_flight AND staged_status = 'none' FROM public.deadline_regrade_candidates
                      WHERE batch_id = v_new_batch AND repository_id = 991102), 'releasing the original also releases the carried copy');
  INSERT INTO ids VALUES ('batch_carry', v_new_batch);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 9. Students cannot read a preview's results; promotion compares the staged submission id.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.grader_result_tests (grader_result_id, class_id, student_id, submission_id, name, score, max_score, is_released)
SELECT gr.id, 991001, pg_temp.p('frank'), gr.submission_id, 't1', 1, 1, true
FROM public.grader_results gr WHERE gr.submission_id = (SELECT v FROM ids WHERE k = 'frank_sub');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('frank'));
DO $$
BEGIN
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.grader_results WHERE submission_id = (SELECT v FROM ids WHERE k = 'frank_sub')),
    'a student cannot read a preview''s grader result');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.grader_result_tests WHERE submission_id = (SELECT v FROM ids WHERE k = 'frank_sub')),
    'a student cannot read a preview''s test results');
END $$;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_c record; v_res jsonb; v_cand bigint; v_cmp record;
BEGIN
  -- frank's candidate now lives in the latest review (carried forward with its preview).
  SELECT * INTO v_c FROM public.deadline_regrade_candidates
  WHERE batch_id = (SELECT v FROM ids WHERE k = 'batch_carry') AND repository_id = 991106;
  PERFORM pg_temp.ok(v_c.staged_submission_id = (SELECT v FROM ids WHERE k = 'frank_sub'), 'frank''s preview was carried forward');
  -- Promote with what the page shows (deadline_regrade_comparisons).
  SELECT * INTO v_cmp FROM public.deadline_regrade_comparisons(v_c.batch_id) x WHERE x.candidate_id = v_c.id;
  v_res := public.apply_deadline_regrade(v_c.id, v_cmp.current_submission_id, v_cmp.current_score,
                                         v_cmp.staged_submission_id + 1, v_cmp.staged_score, false, v_cmp.current_state);
  PERFORM pg_temp.ok(v_res->>'status' = 'active_changed', 'a different staged submission than the page showed is not promoted');
  v_res := public.apply_deadline_regrade(v_c.id, v_cmp.current_submission_id, v_cmp.current_score,
                                         v_cmp.staged_submission_id, v_cmp.staged_score, false, v_cmp.current_state);
  PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'the reviewed preview is promoted');
END $$;
SELECT pg_temp.as_user(pg_temp.u('frank'));
DO $$
BEGIN
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.grader_results WHERE submission_id = (SELECT v FROM ids WHERE k = 'frank_sub')),
    'after promotion the student reads the result');
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.grader_result_tests WHERE submission_id = (SELECT v FROM ids WHERE k = 'frank_sub')),
    'after promotion the student reads the test results');
END $$;

RESET ROLE;
\echo deadline-regrade-windows: all checks passed
ROLLBACK;
