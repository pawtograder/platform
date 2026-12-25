-- Disposable-database checks for what Promote may replace and how a preview's reservation ages
-- (supabase/migrations/20261223200000_regrade-late-commits-after-extension.sql). Companion to
-- deadline-regrade-windows.sql, which covers which commits are selected.
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/deadline-regrade-promotion-guards.sql
-- Everything runs in one transaction that is rolled back. Prints "deadline-regrade-promotion-guards:
-- all checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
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
CREATE FUNCTION pg_temp.as_service() RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;
-- Users and private profiles share a suffix.
CREATE FUNCTION pg_temp.u(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(
    CASE p_name
      WHEN 'instructor' THEN '11' WHEN 'grace' THEN '12' WHEN 'alice' THEN '13' WHEN 'bob' THEN '14'
      WHEN 'carol' THEN '15' WHEN 'dan' THEN '16' WHEN 'erin' THEN '17' WHEN 'frank' THEN '18'
      WHEN 'gina' THEN '19' WHEN 'hal' THEN '20' WHEN 'ivy' THEN '21' WHEN 'jay' THEN '22' WHEN 'kim' THEN '23'
      WHEN 'lee' THEN '24' WHEN 'mia' THEN '25' WHEN 'ned' THEN '26'
    END, 12, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-9000-' || right(pg_temp.u(p_name)::text, 12))::uuid
$$;
CREATE TEMP TABLE fx (k text PRIMARY KEY, t timestamptz) ON COMMIT DROP;
INSERT INTO fx VALUES ('d0', date_trunc('minute', now()) - interval '2 days');
CREATE FUNCTION pg_temp.d0() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT t FROM fx WHERE k = 'd0' $$;
CREATE TEMP TABLE ids (k text PRIMARY KEY, v bigint) ON COMMIT DROP;
-- What the review page showed at some point (deadline_regrade_comparisons rows).
CREATE TEMP TABLE seen (k text PRIMARY KEY, v jsonb) ON COMMIT DROP;
GRANT SELECT, INSERT ON fx, ids, seen TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- Fixtures: an instructor, a grader (grace), students alice, bob, erin, frank, gina, hal, ivy, lee,
-- mia, ned with their own repositories, and groups cd (carol + dan) and jk (jay + kim). Repository
-- ids: alice 993101, bob 993102, erin 993105, frank 993106, gina 993107, hal 993108, ivy 993109,
-- lee 993112, mia 993113, ned 993114, group cd 993110, group jk 993111.
-- ---------------------------------------------------------------------------------------------
CREATE TEMP TABLE people (n text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO people VALUES ('instructor'), ('grace'), ('alice'), ('bob'), ('carol'), ('dan'), ('erin'), ('frank'),
  ('gina'), ('hal'), ('ivy'), ('jay'), ('kim'), ('lee'), ('mia'), ('ned');
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'guards-' || n || '@example.test' FROM people;
INSERT INTO public.classes (id, name, slug, time_zone) VALUES (993001, 'Regrade guards', 'regrade-993001', 'UTC');
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), 993001, true, n FROM people
UNION ALL
SELECT ('00000000-0000-4000-a000-' || right(pg_temp.u(n)::text, 12))::uuid, 993001, false, 'pub ' || n FROM people;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u(n), 993001,
       (CASE n WHEN 'instructor' THEN 'instructor' WHEN 'grace' THEN 'grader' ELSE 'student' END)::public.app_role,
       pg_temp.p(n), ('00000000-0000-4000-a000-' || right(pg_temp.u(n)::text, 12))::uuid
FROM people;

INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (993001, 993001, false, 0, false);
-- Inserting the assignment creates its grading rubric; each submission gets a grading review.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, has_autograder, group_config, self_review_setting_id)
VALUES (993001, 993001, 'Regrade guards', 'regrade-guards', pg_temp.d0(), true, 'both', 993001);
-- A hand-graded criterion: up to 10 additive points.
INSERT INTO public.rubric_parts (id, class_id, rubric_id, name, ordinal, assignment_id)
SELECT 993201, 993001, grading_rubric_id, 'Hand grading', 1, 993001 FROM public.assignments WHERE id = 993001;
INSERT INTO public.rubric_criteria (id, rubric_id, name, total_points, is_additive, class_id, rubric_part_id, assignment_id)
SELECT 993202, grading_rubric_id, 'Style', 10, true, 993001, 993201, 993001 FROM public.assignments WHERE id = 993001;
INSERT INTO public.rubric_checks (id, rubric_criteria_id, name, ordinal, is_annotation, points, class_id, assignment_id, rubric_id)
SELECT 993203, 993202, 'Clean code', 1, false, 10, 993001, 993001, grading_rubric_id FROM public.assignments WHERE id = 993001;
-- An individual-grading part, so each group member gets a line in per_student_grading_totals. Its
-- additive criterion has no comments here and adds 0 to every total.
INSERT INTO public.rubric_parts (id, class_id, rubric_id, name, ordinal, assignment_id, is_individual_grading)
SELECT 993204, 993001, grading_rubric_id, 'Individual', 2, 993001, true FROM public.assignments WHERE id = 993001;
INSERT INTO public.rubric_criteria (id, rubric_id, name, total_points, is_additive, class_id, rubric_part_id, assignment_id)
SELECT 993205, grading_rubric_id, 'Participation', 10, true, 993001, 993204, 993001 FROM public.assignments WHERE id = 993001;
INSERT INTO public.rubric_checks (id, rubric_criteria_id, name, ordinal, is_annotation, points, class_id, assignment_id, rubric_id)
SELECT 993206, 993205, 'Took part', 1, false, 10, 993001, 993001, grading_rubric_id FROM public.assignments WHERE id = 993001;
-- An assign-to-student part: its points go to the group member the grader assigns it to
-- (rubric_part_student_assignments). Without a comment it adds 0 everywhere.
INSERT INTO public.rubric_parts (id, class_id, rubric_id, name, ordinal, assignment_id, is_assign_to_student)
SELECT 993207, 993001, grading_rubric_id, 'Assigned', 3, 993001, true FROM public.assignments WHERE id = 993001;
INSERT INTO public.rubric_criteria (id, rubric_id, name, total_points, is_additive, class_id, rubric_part_id, assignment_id)
SELECT 993208, grading_rubric_id, 'Parser', 10, true, 993001, 993207, 993001 FROM public.assignments WHERE id = 993001;
INSERT INTO public.rubric_checks (id, rubric_criteria_id, name, ordinal, is_annotation, points, class_id, assignment_id, rubric_id)
SELECT 993209, 993208, 'Wrote the parser', 1, false, 3, 993001, 993001, grading_rubric_id FROM public.assignments WHERE id = 993001;

INSERT INTO public.assignment_groups (id, class_id, assignment_id, name) VALUES (993010, 993001, 993001, 'cd');
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
VALUES (993010, 993001, 993001, pg_temp.p('dan'), pg_temp.p('instructor'));
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
VALUES (993010, 993001, 993001, pg_temp.p('carol'), pg_temp.p('instructor'));
INSERT INTO public.assignment_groups (id, class_id, assignment_id, name) VALUES (993011, 993001, 993001, 'jk');
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
VALUES (993011, 993001, 993001, pg_temp.p('jay'), pg_temp.p('instructor')),
       (993011, 993001, 993001, pg_temp.p('kim'), pg_temp.p('instructor'));

INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (993101, 993001, 993001, pg_temp.p('alice'), NULL, 'org/g-alice'),
       (993102, 993001, 993001, pg_temp.p('bob'), NULL, 'org/g-bob'),
       (993105, 993001, 993001, pg_temp.p('erin'), NULL, 'org/g-erin'),
       (993106, 993001, 993001, pg_temp.p('frank'), NULL, 'org/g-frank'),
       (993107, 993001, 993001, pg_temp.p('gina'), NULL, 'org/g-gina'),
       (993108, 993001, 993001, pg_temp.p('hal'), NULL, 'org/g-hal'),
       (993109, 993001, 993001, pg_temp.p('ivy'), NULL, 'org/g-ivy'),
       (993112, 993001, 993001, pg_temp.p('lee'), NULL, 'org/g-lee'),
       (993113, 993001, 993001, pg_temp.p('mia'), NULL, 'org/g-mia'),
       (993114, 993001, 993001, pg_temp.p('ned'), NULL, 'org/g-ned'),
       (993110, 993001, 993001, NULL, 993010, 'org/g-cd'),
       (993111, 993001, 993001, NULL, 993011, 'org/g-jk');

-- A webhook-recorded push p_after past the class deadline; returns the check run id.
CREATE FUNCTION pg_temp.push(p_repo bigint, p_sha text, p_after interval) RETURNS bigint LANGUAGE sql AS $$
  INSERT INTO public.repository_check_runs (class_id, repository_id, sha, commit_message, created_at, status)
  VALUES (993001, p_repo, p_sha, 'work', pg_temp.d0() + p_after,
          jsonb_build_object('created_by', 'github push by student', 'commit_date', pg_temp.d0() + p_after))
  RETURNING id;
$$;
-- A graded submission of p_sha, created at p_created, with autograder score p_score (one test
-- carrying the whole score, so the grading review's autograde total matches). p_hidden adds a test
-- hidden until release: it counts in the review total but not in grader_results.score, which is
-- what autograder-submit-feedback stores for students.
CREATE FUNCTION pg_temp.graded_submission(
  p_repo bigint, p_sha text, p_created timestamptz, p_score numeric,
  p_staged boolean DEFAULT false, p_generation integer DEFAULT NULL, p_hidden numeric DEFAULT 0
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_sub bigint; v_gr bigint; r record;
BEGIN
  SELECT * INTO r FROM public.repositories WHERE id = p_repo;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, assignment_group_id, repository, repository_id,
                                  sha, run_number, run_attempt, created_at, is_staged, staged_generation)
  VALUES (993001, 993001, r.profile_id, r.assignment_group_id, r.repository, p_repo, p_sha, 1, 1, p_created,
          p_staged, p_generation)
  RETURNING id INTO v_sub;
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, assignment_group_id, score, max_score,
                                     lint_output, lint_output_format, lint_passed)
  VALUES (v_sub, 993001, r.profile_id, r.assignment_group_id, p_score, 100, '', 'text', true)
  RETURNING id INTO v_gr;
  INSERT INTO public.grader_result_tests (grader_result_id, class_id, student_id, assignment_group_id, submission_id,
                                          name, score, max_score, is_released)
  VALUES (v_gr, 993001, r.profile_id, r.assignment_group_id, v_sub, 'all', p_score, 100, true);
  IF p_hidden <> 0 THEN
    INSERT INTO public.grader_result_tests (grader_result_id, class_id, student_id, assignment_group_id, submission_id,
                                            name, score, max_score, is_released)
    VALUES (v_gr, 993001, r.profile_id, r.assignment_group_id, v_sub, 'hidden', p_hidden, 100, false);
  END IF;
  PERFORM public._submission_review_recompute_scores(s.grading_review_id)
  FROM public.submissions s WHERE s.id = v_sub AND s.grading_review_id IS NOT NULL;
  RETURN v_sub;
END $$;
CREATE FUNCTION pg_temp.grant_exception(p_student text, p_group bigint, p_hours integer) RETURNS bigint
LANGUAGE sql AS $$
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, assignment_group_id, hours, creator_id)
  VALUES (993001, 993001, CASE WHEN p_student IS NULL THEN NULL ELSE pg_temp.p(p_student) END, p_group, p_hours,
          pg_temp.p('instructor'))
  RETURNING id;
$$;
-- Reserve the repository's candidate, insert its staged preview with autograder score p_score
-- (plus p_hidden in hidden tests) and, unless p_finish is false, finish it the way
-- autograder-submit-feedback does once every part of the feedback is written.
CREATE FUNCTION pg_temp.preview(p_repo bigint, p_sha text, p_score numeric, p_hidden numeric DEFAULT 0,
                                p_finish boolean DEFAULT true) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_res jsonb; v_sub bigint;
BEGIN
  PERFORM pg_temp.as_service();
  v_res := public.regrade_reserve_preview_run(p_repo, p_sha);
  v_sub := pg_temp.graded_submission(p_repo, p_sha, now(), p_score, true, (v_res->>'generation')::integer, p_hidden);
  IF p_finish THEN
    PERFORM public.regrade_finalize_preview_result((SELECT gr.id FROM public.grader_results gr WHERE gr.submission_id = v_sub));
  END IF;
  RETURN (v_res->>'candidate_id')::bigint;
END $$;
-- The page's snapshot for one candidate.
CREATE FUNCTION pg_temp.cmp(p_cand bigint) RETURNS jsonb LANGUAGE sql AS $$
  SELECT to_jsonb(x) FROM public.deadline_regrade_comparisons(
    (SELECT batch_id FROM public.deadline_regrade_candidates WHERE id = p_cand)) x
  WHERE x.candidate_id = p_cand
$$;
-- Promote with what the page showed: p_seen, or what it currently shows.
CREATE FUNCTION pg_temp.promote(p_cand bigint, p_ack boolean DEFAULT false, p_seen jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v jsonb; c record;
BEGIN
  v := coalesce(p_seen, pg_temp.cmp(p_cand));
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = p_cand;
  RETURN public.apply_deadline_regrade(
    p_candidate_id => p_cand,
    p_expected_current_submission_id => (v->>'current_submission_id')::bigint,
    p_expected_current_score => (v->>'current_score')::numeric,
    p_expected_staged_submission_id => c.staged_submission_id,
    p_expected_staged_score => (v->>'staged_score')::numeric,
    p_acknowledge_hand_grading => p_ack,
    p_expected_current_state => v->>'current_state');
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- 1. Promote must not silently replace hand grading. alice's on-time submission scored 85 on the
--    autograder plus 10 hand-graded points, and the review is completed and released: 95. Her
--    late push previews at 90.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_s1 bigint; v_rev bigint;
BEGIN
  PERFORM pg_temp.push(993101, 'alice-ontime', interval '-1 hour');
  v_s1 := pg_temp.graded_submission(993101, 'alice-ontime', pg_temp.d0() - interval '1 hour', 85);
  SELECT grading_review_id INTO v_rev FROM public.submissions WHERE id = v_s1;
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  VALUES (v_s1, pg_temp.p('grace'), 'Nice structure', 993001, 10, 993203, v_rev, true);
  UPDATE public.submission_reviews SET completed_at = now(), completed_by = pg_temp.p('grace'), released = true
  WHERE id = v_rev;
  PERFORM public._submission_review_recompute_scores(v_rev);
  PERFORM pg_temp.ok((SELECT total_score = 95 AND total_autograde_score = 85 FROM public.submission_reviews WHERE id = v_rev),
    'fixture: alice''s released review totals 95 (85 autograder + 10 hand)');
  PERFORM pg_temp.push(993101, 'alice-late', interval '1 hour');
  INSERT INTO ids VALUES ('alice_s1', v_s1), ('alice_exc', pg_temp.grant_exception('alice', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch1', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'alice_exc')]));
END $$;
RESET ROLE;
DO $$
BEGIN
  INSERT INTO ids VALUES ('alice_cand', pg_temp.preview(993101, 'alice-late', 90));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_res jsonb; c record; v_tz text; v_ds text;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'alice_cand'));
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 95, 'the page compares against the review total, 95');
  PERFORM pg_temp.ok((v->>'current_released')::boolean, 'the page knows the current grade is released');
  PERFORM pg_temp.ok((v->>'current_hand_points')::numeric = 10, 'the page knows 10 points were hand-graded');
  PERFORM pg_temp.ok((v->>'staged_score')::numeric = 90, 'the preview becomes 90');
  PERFORM pg_temp.ok((v->>'needs_acknowledgement')::boolean, 'promoting needs an acknowledgement');
  -- What the instructor confirms does not depend on the session's time zone or date style.
  v_tz := current_setting('TimeZone');
  v_ds := current_setting('DateStyle');
  PERFORM set_config('TimeZone', 'Pacific/Auckland', true);
  PERFORM set_config('DateStyle', 'SQL, DMY', true);
  PERFORM pg_temp.ok(pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'alice_cand'))->>'current_state' = v->>'current_state',
    'the confirmed state is the same in another session time zone');
  PERFORM set_config('TimeZone', v_tz, true);
  PERFORM set_config('DateStyle', v_ds, true);

  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'alice_cand'));
  PERFORM pg_temp.ok(v_res->>'status' = 'needs_acknowledgement', 'Promote without acknowledgement is refused');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = (SELECT ids.v FROM ids WHERE k = 'alice_s1')),
    'the hand-graded submission stays active');

  -- The compare-and-swap is on the review total, not the autograder score.
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (SELECT ids.v FROM ids WHERE k = 'alice_cand');
  v_res := public.apply_deadline_regrade(c.id, (SELECT ids.v FROM ids WHERE k = 'alice_s1'), 85, c.staged_submission_id, 90,
                                         true, v->>'current_state');
  PERFORM pg_temp.ok(v_res->>'status' = 'active_changed', 'an autograder-only expected score does not match the total');

  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'alice_cand'), true);
  PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'with the acknowledgement it is promoted');
  PERFORM pg_temp.ok((v_res->>'notified')::integer = 1, 'the result says how many students were notified');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT n.body->>'old_score_text' = '95' AND n.body->>'new_score_text' = '90'
                        AND n.body->>'assignment_name' IS NOT NULL
                      FROM public.notifications n
                      WHERE n.user_id = pg_temp.u('alice') AND n.body->>'type' = 'submission_regraded'),
    'the notification carries the email''s score text: the released 95 becomes 90');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. Promote must not replace a newer on-time push. bob's late push (d0+1h) is enumerated; then
--    he pushes again at d0+3h, on time under his 24h exception, and that push becomes active.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.push(993102, 'bob-late', interval '1 hour');
  INSERT INTO ids VALUES ('bob_exc', pg_temp.grant_exception('bob', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch2', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'bob_exc')]));
END $$;
RESET ROLE;
DO $$
BEGIN
  INSERT INTO ids VALUES ('bob_cand', pg_temp.preview(993102, 'bob-late', 70));
  PERFORM pg_temp.push(993102, 'bob-ontime', interval '3 hours');
  PERFORM pg_temp.graded_submission(993102, 'bob-ontime', pg_temp.d0() + interval '3 hours', 60);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_res jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'bob_cand'));
  PERFORM pg_temp.ok((v->>'current_pushed_at')::timestamptz = pg_temp.d0() + interval '3 hours',
    'the page shows when the current submission was pushed');
  PERFORM pg_temp.ok((v->>'newer_than_candidate')::boolean, 'the page knows the current submission is newer');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'bob_cand'), true);
  PERFORM pg_temp.ok(v_res->>'status' = 'newer_submission', 'Promote refuses to replace a newer push');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'bob_cand'), true);
  PERFORM pg_temp.ok(v_res->>'status' = 'newer_submission', 'and keeps refusing with a refreshed snapshot');
END $$;

-- A staff-triggered run of an OLDER commit, created after the late push, is not newer: erin's
-- active submission grades erin-old (pushed d0-3h), but its row was created at d0+5h.
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.push(993105, 'erin-old', interval '-3 hours');
  INSERT INTO ids VALUES ('erin_s1', pg_temp.graded_submission(993105, 'erin-old', pg_temp.d0() + interval '5 hours', 40));
  -- 5 hand-graded points, not released yet: erin cannot see them.
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  SELECT s.id, pg_temp.p('grace'), 'Draft feedback', 993001, 5, 993203, s.grading_review_id, false
  FROM public.submissions s WHERE s.id = (SELECT ids.v FROM ids WHERE k = 'erin_s1');
  PERFORM public._submission_review_recompute_scores(s.grading_review_id)
  FROM public.submissions s WHERE s.id = (SELECT ids.v FROM ids WHERE k = 'erin_s1');
  PERFORM pg_temp.push(993105, 'erin-late', interval '1 hour');
  INSERT INTO ids VALUES ('erin_exc', pg_temp.grant_exception('erin', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch3', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'erin_exc')]));
END $$;
RESET ROLE;
DO $$ BEGIN INSERT INTO ids VALUES ('erin_cand', pg_temp.preview(993105, 'erin-late', 50)); END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_res jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'erin_cand'));
  PERFORM pg_temp.ok((v->>'current_pushed_at')::timestamptz = pg_temp.d0() - interval '3 hours',
    'a staff-made submission reports its commit''s push time');
  PERFORM pg_temp.ok(NOT (v->>'newer_than_candidate')::boolean, 'a staff run of an older commit is not newer');
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 45 AND NOT (v->>'current_released')::boolean,
    'the page shows the unreleased total, 45');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'erin_cand'));
  PERFORM pg_temp.ok(v_res->>'status' = 'needs_acknowledgement', 'unreleased hand grading also needs the acknowledgement');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'erin_cand'), true);
  PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'and the late push is promoted over it');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT n.body->>'old_score_text' FROM public.notifications n
                      WHERE n.user_id = pg_temp.u('erin') AND n.body->>'type' = 'submission_regraded') = '40',
    'the notification does not reveal unreleased hand grading: it reports the autograder''s 40');
END $$;

-- Groups: the group's newer push blocks its older late push.
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.push(993110, 'group-late', interval '2 hours');
  INSERT INTO ids VALUES ('group_exc', pg_temp.grant_exception(NULL, 993010, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch4', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'group_exc')]));
END $$;
RESET ROLE;
DO $$
BEGIN
  INSERT INTO ids VALUES ('group_cand', pg_temp.preview(993110, 'group-late', 70));
  PERFORM pg_temp.push(993110, 'group-ontime', interval '4 hours');
  PERFORM pg_temp.graded_submission(993110, 'group-ontime', pg_temp.d0() + interval '4 hours', 65);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  PERFORM pg_temp.ok(pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'group_cand'), true)->>'status' = 'newer_submission',
    'a group''s newer push is not replaced');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. Group deadlines use one deterministic member: the one added first.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.ok(public._deadline_regrade_group_member(993010) = pg_temp.p('dan'),
    'the group''s deadline member is the first one added');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Staff cannot stage an active submission (hiding it from the student) through the API.
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('grace'));
DO $$
DECLARE v_state text; v_sub bigint;
BEGIN
  SELECT id INTO v_sub FROM public.submissions WHERE repository_id = 993102 AND is_active;
  BEGIN
    UPDATE public.submissions SET is_staged = true WHERE id = v_sub;
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  PERFORM pg_temp.ok(v_state = '42501', 'a grader cannot mark an active submission as a preview');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Reservations: the 30 minutes run from when the preview starts, not from dispatch, so a run
--    that waited in the runner queue is still accepted; a failure records its reason and link.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.push(993107, 'gina-late', interval '1 hour');
  PERFORM pg_temp.push(993106, 'frank-late', interval '1 hour');
  PERFORM pg_temp.push(993108, 'hal-late', interval '1 hour');
  INSERT INTO ids VALUES ('gina_exc', pg_temp.grant_exception('gina', NULL, 24)),
                         ('frank_exc', pg_temp.grant_exception('frank', NULL, 24)),
                         ('hal_exc', pg_temp.grant_exception('hal', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch5', public.enumerate_exception_regrade_candidates(ARRAY[
    (SELECT ids.v FROM ids WHERE k = 'gina_exc'), (SELECT ids.v FROM ids WHERE k = 'frank_exc'), (SELECT ids.v FROM ids WHERE k = 'hal_exc')]));
END $$;
RESET ROLE;
DO $$
DECLARE v_res jsonb; v_gen integer; v_cand bigint; c record; v_err text; v_sub bigint;
BEGIN
  PERFORM pg_temp.as_service();
  v_res := public.regrade_reserve_preview_run(993107, 'gina-late');
  v_gen := (v_res->>'generation')::integer;
  v_cand := (v_res->>'candidate_id')::bigint;
  -- Dispatched two hours ago and only now picked up by a runner.
  UPDATE public.deadline_regrade_candidates SET staged_triggered_at = now() - interval '2 hours' WHERE id = v_cand;
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993107, 'gina-late', v_gen) = v_cand,
    'a run that waited two hours in the queue is still claimed');
  PERFORM pg_temp.ok((SELECT staged_started_at IS NOT NULL FROM public.deadline_regrade_candidates WHERE id = v_cand),
    'the claim records when the run started');
  v_err := NULL;
  BEGIN
    PERFORM public.regrade_reserve_preview_run(993107, 'gina-late');
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  PERFORM pg_temp.ok(v_err LIKE '%already being graded%', 'a run that just started cannot be replaced by a retry');
  -- create-submission retrying the same run claims it again; that does not restart its clock.
  UPDATE public.deadline_regrade_candidates SET staged_started_at = now() - interval '10 minutes' WHERE id = v_cand;
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993107, 'gina-late', v_gen) = v_cand,
    'the same run can be claimed again while it has time left');
  PERFORM pg_temp.ok((SELECT staged_started_at < now() - interval '9 minutes' FROM public.deadline_regrade_candidates
                      WHERE id = v_cand), 'a repeated claim keeps the first start time');
  -- Started 31 minutes ago and never finished: the run is no longer claimed, an unmarked run of the
  -- commit is not staged as the preview, and a retry may replace it.
  UPDATE public.deadline_regrade_candidates SET staged_started_at = now() - interval '31 minutes' WHERE id = v_cand;
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993107, 'gina-late', v_gen) IS NULL,
    'a run past its 30 minutes is no longer claimed');
  PERFORM pg_temp.ok((SELECT staged_started_at < now() - interval '30 minutes' FROM public.deadline_regrade_candidates
                      WHERE id = v_cand), 'a refused claim does not restart the clock either');
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt)
  VALUES (993001, 993001, pg_temp.p('gina'), 'org/g-gina', 993107, 'gina-late', 3, 1)
  RETURNING id INTO v_sub;
  PERFORM pg_temp.ok((SELECT NOT is_staged FROM public.submissions WHERE id = v_sub),
    'the insert hook applies the same 30 minutes: an expired run is not staged');
  PERFORM pg_temp.ok((public.regrade_reserve_preview_run(993107, 'gina-late')->>'generation')::integer > v_gen,
    'after 30 minutes of running a retry gets a new generation');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993107, 'gina-late', v_gen) IS NULL,
    'the replaced run is no longer claimed');

  -- A reservation that never started within a day has expired: nothing claims it.
  v_res := public.regrade_reserve_preview_run(993106, 'frank-late');
  UPDATE public.deadline_regrade_candidates SET staged_triggered_at = now() - interval '25 hours'
  WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993106, 'frank-late', (v_res->>'generation')::integer) IS NULL,
    'a reservation older than a day has expired');

  -- A failure keeps its reason and a link to the run.
  v_res := public.regrade_reserve_preview_run(993108, 'hal-late');
  PERFORM public.regrade_fail_preview_run(993108, 'hal-late', (v_res->>'generation')::integer,
    'The workflow run was cancelled', 'https://github.com/org/g-hal/actions/runs/1');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(c.staged_status = 'error' AND NOT c.preview_in_flight, 'the failed preview shows as failed');
  PERFORM pg_temp.ok(c.staged_error = 'The workflow run was cancelled'
                     AND c.staged_run_url = 'https://github.com/org/g-hal/actions/runs/1',
    'the failure keeps its reason and run link');
  INSERT INTO ids VALUES ('hal_cand', c.id);

  -- A page still showing a replaced review cannot start previews in the review that replaced it.
  v_err := NULL;
  BEGIN
    PERFORM public.regrade_reserve_preview_run(993106, 'frank-late', (SELECT ids.v FROM ids WHERE k = 'batch1'));
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  PERFORM pg_temp.ok(v_err LIKE 'This regrade review was replaced or closed%',
    'a reservation for a replaced review is refused');
  PERFORM pg_temp.ok((public.regrade_reserve_preview_run(993106, 'frank-late', (SELECT ids.v FROM ids WHERE k = 'batch5'))
                      ->>'generation') IS NOT NULL, 'a reservation for the open review goes ahead');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 6. A TA's ordinary "trigger grading" on a commit with a preview in flight stays an ordinary
--    submission: the trigger marks the check run, which a preview never does.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_res jsonb; v_cr bigint; v_sub bigint;
BEGIN
  PERFORM pg_temp.as_service();
  v_res := public.regrade_reserve_preview_run(993108, 'hal-late');
  SELECT id INTO v_cr FROM public.repository_check_runs WHERE repository_id = 993108 AND sha = 'hal-late';
  UPDATE public.repository_check_runs SET triggered_by = pg_temp.p('grace') WHERE id = v_cr;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt, repository_check_run_id)
  VALUES (993001, 993001, pg_temp.p('hal'), 'org/g-hal', 993108, 'hal-late', 2, 1, v_cr)
  RETURNING id INTO v_sub;
  PERFORM pg_temp.ok((SELECT NOT is_staged AND is_active FROM public.submissions WHERE id = v_sub),
    'a staff-triggered run is not turned into a hidden preview');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 7. Group jk (jay + kim). Their on-time submission scored 70 on the autograder, jay has an
--    individual adjustment of +5, and a draft comment gives 3 points on the assign-to-student part,
--    assigned to kim: the group's total is 78, jay's line 75 and kim's 73. The late push previews
--    at 80 visible plus 10 in hidden tests.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE v_s1 bigint; v_rev bigint;
BEGIN
  PERFORM pg_temp.push(993111, 'jk-ontime', interval '-1 hour');
  v_s1 := pg_temp.graded_submission(993111, 'jk-ontime', pg_temp.d0() - interval '1 hour', 70);
  SELECT grading_review_id INTO v_rev FROM public.submissions WHERE id = v_s1;
  UPDATE public.submission_reviews
  SET per_student_tweaks = jsonb_build_object(pg_temp.p('jay')::text, 5, pg_temp.p('kim')::text, '0'),
      rubric_part_student_assignments = jsonb_build_object('993207', pg_temp.p('kim')::text)
  WHERE id = v_rev;
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  VALUES (v_s1, pg_temp.p('grace'), 'Parser', 993001, 3, 993209, v_rev, false);
  PERFORM public._submission_review_recompute_scores(v_rev);
  PERFORM pg_temp.ok((SELECT total_score = 78
                             AND (per_student_grading_totals ->> pg_temp.p('jay')::text)::numeric = 75
                             AND (per_student_grading_totals ->> pg_temp.p('kim')::text)::numeric = 73
                      FROM public.submission_reviews WHERE id = v_rev),
    'fixture: the group''s review totals 78, jay''s line 75 and kim''s 73');
  PERFORM pg_temp.push(993111, 'jk-late', interval '1 hour');
  INSERT INTO ids VALUES ('jk_s1', v_s1), ('jk_rev', v_rev), ('jk_exc', pg_temp.grant_exception(NULL, 993011, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch6', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'jk_exc')]));
END $$;
RESET ROLE;
DO $$ BEGIN INSERT INTO ids VALUES ('jk_cand', pg_temp.preview(993111, 'jk-late', 80, 10)); END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_res jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'jk_cand'));
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 78 AND NOT (v->>'current_released')::boolean
                     AND NOT (v->>'current_completed')::boolean AND (v->>'current_comment_count')::integer = 1,
    'fixture: the page shows 78, not released, not completed, one comment');
  PERFORM pg_temp.ok((v->>'current_student_tweak_count')::integer = 1,
    'the page counts the one non-zero individual adjustment');
  PERFORM pg_temp.ok((v->>'needs_acknowledgement')::boolean, 'an individual adjustment needs the acknowledgement');
  PERFORM pg_temp.ok((v->>'staged_score')::numeric = 90, 'the instructor sees the preview''s review total, hidden tests included');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'jk_cand'));
  PERFORM pg_temp.ok(v_res->>'status' = 'needs_acknowledgement' AND (v_res->>'old_student_tweak_count')::integer = 1,
    'Promote without acknowledgement is refused and names the adjustment');
  -- The instructor opens the confirmation with this comparison.
  INSERT INTO seen VALUES ('jk', v);
END $$;
-- Meanwhile another instructor completes and releases the review. The total stays 78.
RESET ROLE;
DO $$
BEGIN
  UPDATE public.submission_reviews SET completed_at = now(), completed_by = pg_temp.p('grace'), released = true
  WHERE id = (SELECT ids.v FROM ids WHERE k = 'jk_rev');
  PERFORM pg_temp.ok((SELECT total_score = 78 AND released FROM public.submission_reviews
                      WHERE id = (SELECT ids.v FROM ids WHERE k = 'jk_rev')), 'fixture: released with the same total');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'jk_cand'), true, (SELECT seen.v FROM seen WHERE k = 'jk'));
  PERFORM pg_temp.ok(v_res->>'status' = 'active_changed',
    'an acknowledgement given for the unreleased grade does not cover the release');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = (SELECT ids.v FROM ids WHERE k = 'jk_s1')),
    'the released submission stays active');
  -- The instructor confirms again, against the released grade.
  INSERT INTO seen VALUES ('jk2', pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'jk_cand')));
END $$;
-- Meanwhile a grader moves the assigned part from kim to jay. The group's total stays 78, but jay's
-- line becomes 78 and kim's 70.
RESET ROLE;
DO $$
DECLARE v_rev bigint := (SELECT ids.v FROM ids WHERE k = 'jk_rev');
BEGIN
  UPDATE public.submission_reviews
  SET rubric_part_student_assignments = jsonb_build_object('993207', pg_temp.p('jay')::text)
  WHERE id = v_rev;
  PERFORM public._submission_review_recompute_scores(v_rev);
  PERFORM pg_temp.ok((SELECT total_score = 78
                             AND (per_student_grading_totals ->> pg_temp.p('jay')::text)::numeric = 78
                             AND (per_student_grading_totals ->> pg_temp.p('kim')::text)::numeric = 70
                      FROM public.submission_reviews WHERE id = v_rev),
    'fixture: the reassignment moves 3 points from kim to jay and keeps the total at 78');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'jk_cand'), true, (SELECT seen.v FROM seen WHERE k = 'jk2'));
  PERFORM pg_temp.ok(v_res->>'status' = 'active_changed',
    'an acknowledgement does not cover a reassignment that changes the members'' lines');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'jk_cand'), true);
  PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'confirmed against the current grade, it is promoted');
  PERFORM pg_temp.ok((v_res->>'new_score')::numeric = 90 AND (v_res->>'old_score')::numeric = 78,
    'the instructor''s result keeps the review totals');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT n.body->>'old_score_text' FROM public.notifications n
                      WHERE n.user_id = pg_temp.u('jay') AND n.body->>'type' = 'submission_regraded') = '78',
    'jay is told his own released line, 78');
  PERFORM pg_temp.ok((SELECT n.body->>'old_score_text' FROM public.notifications n
                      WHERE n.user_id = pg_temp.u('kim') AND n.body->>'type' = 'submission_regraded') = '70',
    'kim is told her own released line, 70, not the group''s 78');
  PERFORM pg_temp.ok((SELECT bool_and(n.body->>'new_score_text' = '80' AND (n.body->>'new_score')::numeric = 80)
                      FROM public.notifications n
                      WHERE n.user_id IN (pg_temp.u('jay'), pg_temp.u('kim')) AND n.body->>'type' = 'submission_regraded'),
    'the new score is the autograder score students see, 80, without the 10 hidden points');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 8. A preview is promotable only after autograder-submit-feedback finishes it
--    (regrade_finalize_preview_result). A failure keeps its most specific reason, and has no score.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.push(993109, 'ivy-late', interval '1 hour');
  PERFORM pg_temp.push(993112, 'lee-late', interval '1 hour');
  INSERT INTO ids VALUES ('ivy_exc', pg_temp.grant_exception('ivy', NULL, 24)),
                         ('lee_exc', pg_temp.grant_exception('lee', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch7', public.enumerate_exception_regrade_candidates(ARRAY[
    (SELECT ids.v FROM ids WHERE k = 'ivy_exc'), (SELECT ids.v FROM ids WHERE k = 'lee_exc')]));
END $$;
RESET ROLE;
DO $$
DECLARE c record;
BEGIN
  -- The result row and its tests are written, but the function has not finished.
  INSERT INTO ids VALUES ('ivy_cand', pg_temp.preview(993109, 'ivy-late', 88, 0, false));
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (SELECT ids.v FROM ids WHERE k = 'ivy_cand');
  PERFORM pg_temp.ok(c.staged_status = 'grading' AND c.preview_in_flight AND c.staged_submission_id IS NOT NULL,
    'a result that is not finished leaves the preview grading and in flight');
  INSERT INTO ids VALUES ('ivy_sub', c.staged_submission_id);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_err text;
BEGIN
  BEGIN
    PERFORM pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'ivy_cand'));
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  PERFORM pg_temp.ok(v_err LIKE '%has no graded staged submission to promote yet%',
    'Promote refuses a preview whose feedback is not finished');
END $$;
RESET ROLE;
DO $$
DECLARE c record; v_gr bigint;
BEGIN
  PERFORM pg_temp.as_service();
  SELECT id INTO v_gr FROM public.grader_results WHERE submission_id = (SELECT ids.v FROM ids WHERE k = 'ivy_sub');
  PERFORM pg_temp.ok(public.regrade_finalize_preview_result(v_gr), 'finalize marks the preview graded');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (SELECT ids.v FROM ids WHERE k = 'ivy_cand');
  PERFORM pg_temp.ok(c.staged_status = 'graded' AND NOT c.preview_in_flight, 'the finished preview is graded');
  PERFORM pg_temp.ok(NOT public.regrade_finalize_preview_result(v_gr), 'a second finalize changes nothing');

  -- A staff rerun of the preview rewrites its result: grading again until that run finishes.
  UPDATE public.grader_results SET score = 89 WHERE id = v_gr;
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (SELECT ids.v FROM ids WHERE k = 'ivy_cand');
  PERFORM pg_temp.ok(c.staged_status = 'grading' AND c.preview_in_flight AND c.staged_started_at > now() - interval '1 minute',
    'a rerun''s result starts a new 30 minutes');
  PERFORM pg_temp.ok(public.regrade_finalize_preview_result(v_gr), 'the rerun finishes');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (SELECT ids.v FROM ids WHERE k = 'ivy_cand');
  PERFORM pg_temp.ok(c.staged_status = 'graded' AND NOT c.preview_in_flight AND c.staged_score = 89,
    'and the preview settles on its score');

  -- A failure recorded while writing the feedback ends the preview with that failure.
  UPDATE public.grader_results SET errors = '{"user_visible_message": "Failed to insert test results"}' WHERE id = v_gr;
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (SELECT ids.v FROM ids WHERE k = 'ivy_cand');
  PERFORM pg_temp.ok(c.staged_status = 'error' AND NOT c.preview_in_flight AND c.staged_error = 'Failed to insert test results',
    'a feedback failure ends the preview with its message');
  PERFORM pg_temp.ok(c.staged_score IS NULL, 'and the failed preview has no score');
  PERFORM pg_temp.ok(NOT public.regrade_finalize_preview_result(v_gr), 'a failed result is not finished');
END $$;
DO $$
DECLARE v_res jsonb; v_gen integer; v_sub bigint; c record;
BEGIN
  -- lee's run failed after create-submission: the workflow_run webhook records why, then the
  -- missing-result handler inserts its synthetic error row, which names no reason of its own.
  PERFORM pg_temp.as_service();
  v_res := public.regrade_reserve_preview_run(993112, 'lee-late');
  v_gen := (v_res->>'generation')::integer;
  PERFORM public.regrade_claim_preview_run(993112, 'lee-late', v_gen);
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt, is_staged, staged_generation)
  VALUES (993001, 993001, pg_temp.p('lee'), 'org/g-lee', 993112, 'lee-late', 1, 1, true, v_gen)
  RETURNING id INTO v_sub;
  PERFORM public.regrade_fail_preview_run(993112, 'lee-late', v_gen,
    'The preview''s grading workflow ended with "failure" before it reported a result.',
    'https://github.com/org/g-lee/actions/runs/9');
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, score, max_score, lint_output,
                                     lint_output_format, lint_passed, ret_code, errors)
  VALUES (v_sub, 993001, pg_temp.p('lee'), 0, 100, '', 'text', false, 137,
          '{"error": "The grading container failed to terminate cleanly."}');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  INSERT INTO ids VALUES ('lee_cand', c.id);
  PERFORM pg_temp.ok(c.staged_status = 'error' AND NOT c.preview_in_flight, 'the missing result leaves the preview failed');
  PERFORM pg_temp.ok(c.staged_submission_id = v_sub AND c.staged_score IS NULL,
    'the synthetic result is attached, without its score of 0');
  PERFORM pg_temp.ok(c.staged_error = 'The preview''s grading workflow ended with "failure" before it reported a result.'
                     AND c.staged_run_url = 'https://github.com/org/g-lee/actions/runs/9',
    'the synthetic result keeps the workflow''s reason and link');

  -- Graded again, and this run posts no result without the workflow reporting a reason (its job
  -- succeeded): the synthetic row's own message is the reason.
  v_res := public.regrade_reserve_preview_run(993112, 'lee-late');
  v_gen := (v_res->>'generation')::integer;
  PERFORM public.regrade_claim_preview_run(993112, 'lee-late', v_gen);
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt, is_staged, staged_generation)
  VALUES (993001, 993001, pg_temp.p('lee'), 'org/g-lee', 993112, 'lee-late', 2, 1, true, v_gen)
  RETURNING id INTO v_sub;
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, score, max_score, lint_output,
                                     lint_output_format, lint_passed, ret_code, errors)
  VALUES (v_sub, 993001, pg_temp.p('lee'), 0, 100, '', 'text', false, 137,
          '{"error": "The grading container failed to terminate cleanly."}');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(c.staged_status = 'error' AND c.staged_score IS NULL
                     AND c.staged_error = 'The grading container failed to terminate cleanly.'
                     AND c.staged_run_url IS NULL,
    'without a reason from the workflow, the synthetic row''s own message is shown');

  -- A serialized exception in errors.error is not shown.
  v_res := public.regrade_reserve_preview_run(993112, 'lee-late');
  v_gen := (v_res->>'generation')::integer;
  PERFORM public.regrade_claim_preview_run(993112, 'lee-late', v_gen);
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt, is_staged, staged_generation)
  VALUES (993001, 993001, pg_temp.p('lee'), 'org/g-lee', 993112, 'lee-late', 3, 1, true, v_gen)
  RETURNING id INTO v_sub;
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, score, max_score, lint_output,
                                     lint_output_format, lint_passed, ret_code, errors)
  VALUES (v_sub, 993001, pg_temp.p('lee'), 0, 100, '', 'text', false, 1,
          '{"error": {"message": "duplicate key value violates unique constraint", "code": "23505"}}');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = (v_res->>'candidate_id')::bigint;
  PERFORM pg_temp.ok(c.staged_status = 'error' AND c.staged_error = 'The preview''s feedback could not be recorded',
    'an exception object in errors.error is not shown; the generic reason is');
END $$;

-- The review page shows no score for either failure: not the 0 on their result rows.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ivy_cand'));
  PERFORM pg_temp.ok(v->>'staged_submission_id' IS NOT NULL AND v->'staged_score' = 'null'::jsonb,
    'a preview whose feedback failed has no score in the comparison');
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'lee_cand'));
  PERFORM pg_temp.ok(v->>'staged_submission_id' IS NOT NULL AND v->'staged_score' = 'null'::jsonb,
    'nor does a run that ended in the synthetic missing-result row');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 9. The staged-preview helpers used by student RLS answer only signed-in callers: anon cannot
--    probe which submissions are previews. (anon keeps EXECUTE: the policies apply to it too.)
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
BEGIN
  INSERT INTO ids VALUES ('staged_sub', (SELECT id FROM public.submissions WHERE class_id = 993001 AND is_staged LIMIT 1));
  INSERT INTO ids VALUES ('staged_gr', (SELECT gr.id FROM public.grader_results gr
                                        WHERE gr.submission_id = (SELECT ids.v FROM ids WHERE k = 'staged_sub')));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  PERFORM pg_temp.ok(public.submission_is_staged_preview((SELECT ids.v FROM ids WHERE k = 'staged_sub')),
    'fixture: a signed-in caller sees the preview flag');
END $$;
RESET ROLE;
GRANT SELECT ON ids TO anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO anon;
SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  PERFORM pg_temp.ok(NOT public.submission_is_staged_preview((SELECT ids.v FROM ids WHERE k = 'staged_sub')),
    'anon learns nothing from submission_is_staged_preview');
  PERFORM pg_temp.ok(NOT public.grader_result_is_staged_preview((SELECT ids.v FROM ids WHERE k = 'staged_gr')),
    'anon learns nothing from grader_result_is_staged_preview');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 10. Promote compares the scores the page sends back at the page's precision. mia's on-time
--     submission has three tests at 10/3 each: its review total is their exact sum,
--     10.0000000000000005, which the page reads as the JavaScript number 10. Her preview's tests
--     sum to 11.1111111111111115, which the page also reads as the nearest double.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
-- Replace a submission's tests with p_scores, as the grader reports them (JavaScript numbers).
-- grader_results.score is their sum in double precision, as autograder-submit-feedback adds them.
CREATE FUNCTION pg_temp.set_tests(p_sub bigint, p_scores numeric[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  SELECT gr.id, gr.profile_id, gr.assignment_group_id INTO r FROM public.grader_results gr WHERE gr.submission_id = p_sub;
  DELETE FROM public.grader_result_tests WHERE grader_result_id = r.id;
  INSERT INTO public.grader_result_tests (grader_result_id, class_id, student_id, assignment_group_id, submission_id,
                                          name, score, max_score, is_released)
  SELECT r.id, 993001, r.profile_id, r.assignment_group_id, p_sub, 'test ' || t.n, t.x, 10, true
  FROM unnest(p_scores) WITH ORDINALITY AS t(x, n);
  UPDATE public.grader_results
  SET score = (SELECT sum(t.x::float8) FROM unnest(p_scores) AS t(x))::text::numeric
  WHERE id = r.id;
  PERFORM public._submission_review_recompute_scores(s.grading_review_id)
  FROM public.submissions s WHERE s.id = p_sub AND s.grading_review_id IS NOT NULL;
END $$;
-- What the page sends back for a score it read: JSON.parse's nearest double, printed in shortest
-- round-trip form, which float8's text output also uses.
CREATE FUNCTION pg_temp.js(p numeric) RETURNS numeric LANGUAGE sql IMMUTABLE SET extra_float_digits = 1 AS $$
  SELECT p::float8::text::numeric
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated;
DO $$
DECLARE v_s1 bigint;
BEGIN
  PERFORM pg_temp.push(993113, 'mia-ontime', interval '-1 hour');
  v_s1 := pg_temp.graded_submission(993113, 'mia-ontime', pg_temp.d0() - interval '1 hour', 0);
  PERFORM pg_temp.set_tests(v_s1, ARRAY[3.3333333333333335, 3.3333333333333335, 3.3333333333333335]);
  PERFORM pg_temp.ok((SELECT sr.total_score = 10.0000000000000005 AND gr.score = 10
                      FROM public.submissions s
                      JOIN public.submission_reviews sr ON sr.id = s.grading_review_id
                      JOIN public.grader_results gr ON gr.submission_id = s.id
                      WHERE s.id = v_s1),
    'fixture: the review total is the exact sum, 10.0000000000000005, and the grader stored 10');
  PERFORM pg_temp.push(993113, 'mia-late', interval '1 hour');
  INSERT INTO ids VALUES ('mia_s1', v_s1), ('mia_exc', pg_temp.grant_exception('mia', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch8', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'mia_exc')]));
END $$;
RESET ROLE;
DO $$
DECLARE v_cand bigint; v_sub bigint;
BEGIN
  v_cand := pg_temp.preview(993113, 'mia-late', 0, 0, false);
  SELECT staged_submission_id INTO v_sub FROM public.deadline_regrade_candidates WHERE id = v_cand;
  PERFORM pg_temp.set_tests(v_sub, ARRAY[7.777777777777778, 3.3333333333333335]);
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(public.regrade_finalize_preview_result(
    (SELECT gr.id FROM public.grader_results gr WHERE gr.submission_id = v_sub)), 'fixture: the preview is finished');
  INSERT INTO ids VALUES ('mia_cand', v_cand);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_page jsonb; v_res jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'mia_cand'));
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 10.0000000000000005
                     AND (v->>'staged_score')::numeric = 11.1111111111111115,
    'fixture: the comparison reports the exact totals');
  PERFORM pg_temp.ok(NOT (v->>'needs_acknowledgement')::boolean, 'fixture: nothing is hand-graded');
  -- The comparison as the page holds it after JSON.parse, and sends it back.
  v_page := v || jsonb_build_object('current_score', pg_temp.js((v->>'current_score')::numeric),
                                    'staged_score', pg_temp.js((v->>'staged_score')::numeric));
  PERFORM pg_temp.ok((v_page->>'current_score')::numeric = 10
                     AND (v_page->>'staged_score')::numeric <> (v->>'staged_score')::numeric,
    'fixture: neither score survives the round trip through a double exactly');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'mia_cand'), false,
                           v_page || jsonb_build_object('current_score', 10.01));
  PERFORM pg_temp.ok(v_res->>'status' = 'active_changed', 'a current score 0.01 off is still a change');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'mia_cand'), false,
                           v_page || jsonb_build_object('staged_score', (v_page->>'staged_score')::numeric + 0.01));
  PERFORM pg_temp.ok(v_res->>'status' = 'active_changed', 'a preview score 0.01 off is still a change');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'mia_cand'), false, v_page);
  PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'the scores the page read are the scores in the database');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 11. The autograder's annotations are not hand grading. autograder-submit-feedback writes them as
--     grading comments by a profile that no user holds (a person can only comment as a profile
--     they hold). ned's on-time submission scored 80 on the tests, and the grader annotated it:
--     +3 on the additive Style criterion and two 1-point warnings on a deduction-only Lint
--     criterion, so the review totals 81. An annotation a person deleted, or one with a regrade
--     request past draft, is hand grading; one deleted with its rubric check is not.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE v_s1 bigint; v_rev bigint; v_rubric bigint;
BEGIN
  PERFORM pg_temp.as_service();
  -- Deduction-only, so it adds nothing to a review without comments (sections above are unaffected).
  SELECT grading_rubric_id INTO v_rubric FROM public.assignments WHERE id = 993001;
  INSERT INTO public.rubric_criteria (id, rubric_id, name, total_points, is_additive, is_deduction_only, class_id,
                                      rubric_part_id, assignment_id)
  VALUES (993210, v_rubric, 'Lint', 5, false, true, 993001, 993201, 993001);
  INSERT INTO public.rubric_checks (id, rubric_criteria_id, name, ordinal, is_annotation, points, class_id, assignment_id,
                                    rubric_id)
  VALUES (993211, 993210, 'Lint warning', 1, true, 1, 993001, 993001, v_rubric);
  -- The author the grader names: a profile in the class that no user_roles row holds.
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES ('00000000-0000-4000-b000-000000000001', 993001, true, 'Checkstyle');

  PERFORM pg_temp.push(993114, 'ned-ontime', interval '-1 hour');
  v_s1 := pg_temp.graded_submission(993114, 'ned-ontime', pg_temp.d0() - interval '1 hour', 80);
  SELECT grading_review_id INTO v_rev FROM public.submissions WHERE id = v_s1;
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  VALUES (v_s1, '00000000-0000-4000-b000-000000000001', 'Well structured', 993001, 3, 993203, v_rev, true),
         (v_s1, '00000000-0000-4000-b000-000000000001', 'Unused import', 993001, 1, 993211, v_rev, true),
         (v_s1, '00000000-0000-4000-b000-000000000001', 'Line too long', 993001, 1, 993211, v_rev, true),
         (v_s1, '00000000-0000-4000-b000-000000000001', 'Checkstyle ran', 993001, NULL, NULL, v_rev, true);
  PERFORM public._submission_review_recompute_scores(v_rev);
  PERFORM pg_temp.ok((SELECT total_score = 81 AND total_autograde_score = 80 FROM public.submission_reviews WHERE id = v_rev),
    'fixture: ned''s review totals 81 (80 tests, +3 Style, -2 Lint, all from the grader)');
  PERFORM pg_temp.push(993114, 'ned-late', interval '1 hour');
  INSERT INTO ids VALUES ('ned_s1', v_s1), ('ned_rev', v_rev), ('ned_exc', pg_temp.grant_exception('ned', NULL, 24));
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('batch9', public.enumerate_exception_regrade_candidates(ARRAY[(SELECT ids.v FROM ids WHERE k = 'ned_exc')]));
END $$;
RESET ROLE;
DO $$ BEGIN INSERT INTO ids VALUES ('ned_cand', pg_temp.preview(993114, 'ned-late', 84)); END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_res jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 81, 'the page shows the review total, 81');
  PERFORM pg_temp.ok((v->>'current_comment_count')::integer = 0, 'the grader''s annotations are not grading comments');
  PERFORM pg_temp.ok((v->>'current_hand_points')::numeric = 0, 'nor are their points hand-graded points');
  PERFORM pg_temp.ok(NOT (v->>'needs_acknowledgement')::boolean, 'so Promote needs no acknowledgement');
  INSERT INTO seen VALUES ('ned', v);
  -- Promote goes ahead without one (undone here, to keep the candidate for the checks below).
  BEGIN
    v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
    PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'Promote over annotations alone goes ahead without acknowledgement');
    RAISE EXCEPTION 'undo the promotion' USING ERRCODE = 'P0099';
  EXCEPTION WHEN SQLSTATE 'P0099' THEN NULL;
  END;
END $$;
-- The grader posts another annotation; a grader (grace) adds 2 draft points on Style.
RESET ROLE;
DO $$
DECLARE v_s1 bigint := (SELECT ids.v FROM ids WHERE k = 'ned_s1'); v_rev bigint := (SELECT ids.v FROM ids WHERE k = 'ned_rev');
BEGIN
  PERFORM pg_temp.as_service();
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  VALUES (v_s1, '00000000-0000-4000-b000-000000000001', 'Missing Javadoc', 993001, NULL, NULL, v_rev, true);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_comment_count')::integer = 0 AND NOT (v->>'needs_acknowledgement')::boolean,
    'fixture: another annotation is still not hand grading');
  PERFORM pg_temp.ok(v->>'current_state' IS DISTINCT FROM (SELECT seen.v->>'current_state' FROM seen WHERE k = 'ned'),
    'but it changes what the instructor confirmed');
END $$;
-- Deleting the Lint check deletes its comments in one statement (update_rubric_full_with_report):
-- deleted_at and edited_at set to the same time, rubric_check_id cleared. The check is gone for the
-- preview too, so that is not hand grading.
RESET ROLE;
DO $$
DECLARE v_s1 bigint := (SELECT ids.v FROM ids WHERE k = 'ned_s1');
BEGIN
  PERFORM pg_temp.as_service();
  UPDATE public.submission_comments SET deleted_at = now(), edited_at = now(), rubric_check_id = NULL
  WHERE submission_id = v_s1 AND comment = 'Line too long';
  PERFORM pg_temp.ok((SELECT total_score = 82 FROM public.submission_reviews
                      WHERE id = (SELECT ids.v FROM ids WHERE k = 'ned_rev')),
    'fixture: without that warning the review totals 82');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_comment_count')::integer = 0 AND (v->>'current_hand_points')::numeric = 0
                     AND NOT (v->>'needs_acknowledgement')::boolean,
    'an annotation deleted with its rubric check is not hand grading');
END $$;
-- The instructor deletes one of the two Lint warnings on the grading page (which sets only
-- deleted_at). The preview's grader would post it again, so Promote must name it.
RESET ROLE;
DO $$
DECLARE v_s1 bigint := (SELECT ids.v FROM ids WHERE k = 'ned_s1');
BEGIN
  PERFORM pg_temp.as_service();
  UPDATE public.submission_comments SET deleted_at = NULL, edited_at = NULL, rubric_check_id = 993211
  WHERE submission_id = v_s1 AND comment = 'Line too long';
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_s1 bigint := (SELECT ids.v FROM ids WHERE k = 'ned_s1'); v jsonb; v_res jsonb;
BEGIN
  UPDATE public.submission_comments SET deleted_at = now() WHERE submission_id = v_s1 AND comment = 'Unused import';
  PERFORM pg_temp.ok((SELECT total_score = 82 FROM public.submission_reviews
                      WHERE id = (SELECT ids.v FROM ids WHERE k = 'ned_rev')),
    'fixture: the instructor''s deletion takes the review to 82');
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_comment_count')::integer = 1, 'an annotation a person deleted is a grading comment');
  PERFORM pg_temp.ok((v->>'current_hand_points')::numeric = 1, 'and the point it gave back is hand-graded');
  PERFORM pg_temp.ok((v->>'needs_acknowledgement')::boolean, 'so Promote needs an acknowledgement');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok(v_res->>'status' = 'needs_acknowledgement' AND (v_res->>'old_comment_count')::integer = 1
                     AND (v_res->>'old_hand_points')::numeric = 1,
    'Promote without acknowledgement is refused and names the deletion');
END $$;
-- ned asks for a regrade of that warning. A draft request is not yet hand grading; resolved to 0
-- points it is.
RESET ROLE;
DO $$
DECLARE v_s1 bigint := (SELECT ids.v FROM ids WHERE k = 'ned_s1'); v_comment bigint; v_req bigint;
BEGIN
  PERFORM pg_temp.as_service();
  UPDATE public.submission_comments SET deleted_at = NULL
  WHERE submission_id = v_s1 AND comment = 'Unused import' RETURNING id INTO v_comment;
  INSERT INTO public.submission_regrade_requests (submission_id, class_id, assignment_id, created_by, assignee, status,
                                                  submission_comment_id, initial_points)
  VALUES (v_s1, 993001, 993001, pg_temp.p('ned'), '00000000-0000-4000-b000-000000000001', 'draft', v_comment, 1)
  RETURNING id INTO v_req;
  UPDATE public.submission_comments SET regrade_request_id = v_req WHERE id = v_comment;
  INSERT INTO ids VALUES ('ned_comment', v_comment), ('ned_req', v_req);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 81 AND (v->>'current_comment_count')::integer = 0
                     AND NOT (v->>'needs_acknowledgement')::boolean,
    'a draft regrade request on an annotation is not hand grading');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.as_service();
  UPDATE public.submission_regrade_requests SET status = 'resolved', resolved_points = 0, resolved_at = now(),
                                                resolved_by = pg_temp.p('instructor')
  WHERE id = (SELECT ids.v FROM ids WHERE k = 'ned_req');
  UPDATE public.submission_comments SET points = 0 WHERE id = (SELECT ids.v FROM ids WHERE k = 'ned_comment');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_score')::numeric = 82, 'fixture: the resolved regrade takes the review to 82');
  PERFORM pg_temp.ok((v->>'current_comment_count')::integer = 1 AND (v->>'current_hand_points')::numeric = 1
                     AND (v->>'needs_acknowledgement')::boolean,
    'a regraded annotation is a grading comment, and its change from the initial points is hand-graded');
END $$;
-- Back to the grader's annotations alone.
RESET ROLE;
DO $$
DECLARE v_comment bigint := (SELECT ids.v FROM ids WHERE k = 'ned_comment');
BEGIN
  PERFORM pg_temp.as_service();
  UPDATE public.submission_comments SET points = 1, regrade_request_id = NULL WHERE id = v_comment;
  DELETE FROM public.submission_regrade_requests WHERE id = (SELECT ids.v FROM ids WHERE k = 'ned_req');
  PERFORM pg_temp.ok((SELECT total_score = 81 FROM public.submission_reviews
                      WHERE id = (SELECT ids.v FROM ids WHERE k = 'ned_rev')),
    'fixture: ned''s review is back to 81');
END $$;
RESET ROLE;
DO $$
DECLARE v_s1 bigint := (SELECT ids.v FROM ids WHERE k = 'ned_s1'); v_rev bigint := (SELECT ids.v FROM ids WHERE k = 'ned_rev');
BEGIN
  PERFORM pg_temp.as_service();
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  VALUES (v_s1, pg_temp.p('grace'), 'Good naming', 993001, 2, 993203, v_rev, false);
  PERFORM public._submission_review_recompute_scores(v_rev);
  PERFORM pg_temp.ok((SELECT total_score = 83 FROM public.submission_reviews WHERE id = v_rev),
    'fixture: with grace''s 2 points the review totals 83');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v jsonb; v_res jsonb;
BEGIN
  v := pg_temp.cmp((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok((v->>'current_comment_count')::integer = 1, 'grace''s comment is a grading comment');
  PERFORM pg_temp.ok((v->>'current_hand_points')::numeric = 2, 'and her 2 points are the hand-graded points');
  PERFORM pg_temp.ok((v->>'needs_acknowledgement')::boolean, 'Promote now needs an acknowledgement');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'ned_cand'));
  PERFORM pg_temp.ok(v_res->>'status' = 'needs_acknowledgement' AND (v_res->>'old_comment_count')::integer = 1
                     AND (v_res->>'old_hand_points')::numeric = 2,
    'Promote without acknowledgement is refused and names only grace''s grading');
  v_res := pg_temp.promote((SELECT ids.v FROM ids WHERE k = 'ned_cand'), true);
  PERFORM pg_temp.ok(v_res->>'status' = 'applied', 'with the acknowledgement it is promoted');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 12. Deleting an assignment whose group has a due date exception (this migration redefines
--     delete_assignment_with_all_data): the exception goes before the group it references.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.as_service();
  INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
  VALUES (993002, 993001, false, 0, false);
  INSERT INTO public.assignments (id, class_id, title, slug, due_date, has_autograder, group_config, self_review_setting_id)
  VALUES (993002, 993001, 'Regrade guards (deleted)', 'regrade-guards-deleted', pg_temp.d0(), true, 'groups', 993002);
  INSERT INTO public.assignment_groups (id, class_id, assignment_id, name) VALUES (993020, 993001, 993002, 'del');
  INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  VALUES (993020, 993002, 993001, pg_temp.p('carol'), pg_temp.p('instructor'));
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, assignment_group_id, hours, creator_id)
  VALUES (993001, 993002, NULL, 993020, 24, pg_temp.p('instructor'));
  PERFORM public.delete_assignment_with_all_data(993002, 993001, false, NULL);
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = 993002)
                     AND NOT EXISTS (SELECT 1 FROM public.assignment_due_date_exceptions WHERE assignment_id = 993002)
                     AND NOT EXISTS (SELECT 1 FROM public.assignment_groups WHERE id = 993020),
    'an assignment with a group''s due date exception is deleted with its exception and group');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 13. An instructor can cancel a preview whose run never started (its dispatch failed
--     ambiguously, or the request died before dispatching), and a late run of it is ignored.
--     frank's reservation from section 5 was never claimed; later reviews carried it forward.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE c record;
BEGIN
  SELECT c2.* INTO c FROM public.deadline_regrade_candidates c2
  JOIN public.deadline_regrade_batches b ON b.id = c2.batch_id AND b.status = 'open'
  WHERE c2.repository_id = 993106 AND c2.sha = 'frank-late';
  PERFORM pg_temp.ok(c.preview_in_flight AND c.staged_started_at IS NULL AND c.decision = 'pending',
    'fixture: frank''s preview is reserved and no run has started');
  PERFORM pg_temp.ok((SELECT count(*) > 1 FROM public.deadline_regrade_candidates
                      WHERE reservation_generation = c.reservation_generation AND preview_in_flight),
    'fixture: replaced reviews carry copies of the reservation');
  INSERT INTO ids VALUES ('frank_cand', c.id), ('frank_gen', c.reservation_generation);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('grace'));
DO $$
DECLARE v_state text;
BEGIN
  BEGIN
    PERFORM public.cancel_deadline_regrade_preview((SELECT ids.v FROM ids WHERE k = 'frank_cand'),
                                                   (SELECT ids.v FROM ids WHERE k = 'frank_gen')::integer);
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  PERFORM pg_temp.ok(v_state = '42501', 'a grader cannot cancel a preview');
END $$;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_cand bigint := (SELECT ids.v FROM ids WHERE k = 'frank_cand');
        v_gen integer := (SELECT ids.v FROM ids WHERE k = 'frank_gen');
        v_res jsonb; c record;
BEGIN
  v_res := public.cancel_deadline_regrade_preview(v_cand, v_gen + 1000000);
  PERFORM pg_temp.ok(v_res->>'status' = 'changed', 'a page showing another reservation cancels nothing');
  v_res := public.cancel_deadline_regrade_preview(v_cand, v_gen);
  PERFORM pg_temp.ok(v_res->>'status' = 'cancelled', 'the instructor cancels the unstarted preview');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = v_cand;
  PERFORM pg_temp.ok(NOT c.preview_in_flight AND c.staged_status = 'none' AND c.reservation_generation <> v_gen,
    'the preview is no longer in flight and the candidate has left the cancelled generation');
  PERFORM pg_temp.ok(NOT public._deadline_regrade_preview_busy(c.preview_in_flight, c.staged_triggered_at, c.staged_started_at),
    'so Retry and Finish no longer wait for it');
  v_res := public.cancel_deadline_regrade_preview(v_cand, v_gen);
  PERFORM pg_temp.ok(v_res->>'status' = 'changed', 'cancelling twice changes nothing');
END $$;
RESET ROLE;
DO $$
DECLARE v_cand bigint := (SELECT ids.v FROM ids WHERE k = 'frank_cand');
        v_gen integer := (SELECT ids.v FROM ids WHERE k = 'frank_gen');
        v_sub bigint; v_gr bigint; c record; v_res jsonb;
BEGIN
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.deadline_regrade_candidates
                                 WHERE reservation_generation = v_gen AND preview_in_flight),
    'the carried copies are not in flight either');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993106, 'frank-late', v_gen) IS NULL,
    'a run of the cancelled reservation that starts late is not claimed');
  -- A run claimed in the instant before the cancel still records its result on a staged row of the
  -- cancelled generation: it attaches nowhere, cannot be finished, and its failure ends nothing.
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number,
                                  run_attempt, is_staged, staged_generation)
  VALUES (993001, 993001, pg_temp.p('frank'), 'org/g-frank', 993106, 'frank-late', 5, 1, true, v_gen)
  RETURNING id INTO v_sub;
  INSERT INTO public.grader_results (submission_id, class_id, profile_id, score, max_score, lint_output,
                                     lint_output_format, lint_passed)
  VALUES (v_sub, 993001, pg_temp.p('frank'), 77, 100, '', 'text', true) RETURNING id INTO v_gr;
  PERFORM pg_temp.ok(NOT public.regrade_finalize_preview_result(v_gr), 'the cancelled run''s result cannot be finished');
  PERFORM public.regrade_fail_preview_run(993106, 'frank-late', v_gen, 'The run was cancelled', 'https://example.test/run');
  SELECT * INTO c FROM public.deadline_regrade_candidates WHERE id = v_cand;
  PERFORM pg_temp.ok(c.staged_submission_id IS NULL AND c.staged_status = 'none' AND NOT c.preview_in_flight
                     AND c.staged_error IS NULL,
    'the cancelled run''s result and failure leave the candidate as it was');
  -- Grading it again starts a new reservation, and a run that has started cannot be cancelled.
  v_res := public.regrade_reserve_preview_run(993106, 'frank-late');
  PERFORM pg_temp.ok(public.regrade_claim_preview_run(993106, 'frank-late', (v_res->>'generation')::integer) = v_cand,
    'a retry after the cancel is claimed');
  INSERT INTO ids VALUES ('frank_gen2', (v_res->>'generation')::integer);
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.cancel_deadline_regrade_preview((SELECT ids.v FROM ids WHERE k = 'frank_cand'),
                                                  (SELECT ids.v FROM ids WHERE k = 'frank_gen2')::integer);
  PERFORM pg_temp.ok(v_res->>'status' = 'started', 'a preview whose run has started is not cancelled');
  PERFORM pg_temp.ok((SELECT preview_in_flight FROM public.deadline_regrade_candidates
                      WHERE id = (SELECT ids.v FROM ids WHERE k = 'frank_cand')), 'and stays in flight');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 14. Review follow-ups (20261225100000). ned's newest on-time submission carries three of the
--     grader's annotations: Lint warnings a1 (1 point) and a2 (2.5 points), and a3 (+3 on Style).
--     _deadline_regrade_active_state is what the review page shows and Promote compares.
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
CREATE FUNCTION pg_temp.ned_state() RETURNS jsonb LANGUAGE sql AS $$
  SELECT to_jsonb(x) FROM public._deadline_regrade_active_state(993001, pg_temp.p('ned'), NULL) x
$$;
CREATE FUNCTION pg_temp.n14(p_key text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT ids.v FROM ids WHERE ids.k = 'n14_' || p_key
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated;
GRANT SELECT ON ids TO service_role;
DO $$
DECLARE v_s bigint; v_rev bigint; v jsonb;
BEGIN
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.push(993114, 'ned-14', interval '-30 minutes');
  v_s := pg_temp.graded_submission(993114, 'ned-14', pg_temp.d0() - interval '30 minutes', 80);
  SELECT grading_review_id INTO v_rev FROM public.submissions WHERE id = v_s;
  INSERT INTO ids VALUES ('n14_s', v_s), ('n14_rev', v_rev);
  WITH a AS (
    INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                            submission_review_id, released)
    VALUES (v_s, '00000000-0000-4000-b000-000000000001', 'Unused field', 993001, 1, 993211, v_rev, true),
           (v_s, '00000000-0000-4000-b000-000000000001', 'Deep nesting', 993001, 2.5, 993211, v_rev, true),
           (v_s, '00000000-0000-4000-b000-000000000001', 'Readable', 993001, 3, 993203, v_rev, true)
    RETURNING id, comment
  )
  INSERT INTO ids SELECT CASE a.comment WHEN 'Unused field' THEN 'n14_a1' WHEN 'Deep nesting' THEN 'n14_a2'
                                        ELSE 'n14_a3' END, a.id FROM a;
  PERFORM public._submission_review_recompute_scores(v_rev);
  v := pg_temp.ned_state();
  PERFORM pg_temp.ok((v->>'submission_id')::bigint = v_s, 'fixture: the new submission is ned''s active one');
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 0 AND (v->>'hand_points')::numeric = 0
                     AND NOT (v->>'hand_graded')::boolean,
    'fixture: the grader''s annotations alone are not hand grading');
END $$;

-- 14a. A person's edit of an annotation's points, text or rubric check is stamped, and it is hand
--      grading: the preview's grader would post the annotation again as it was. (#815 review,
--      finding 1.)
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  UPDATE public.submission_comments SET points = 2 WHERE id = pg_temp.n14('a1');
END $$;
RESET ROLE;
DO $$
DECLARE c record; v jsonb;
BEGIN
  SELECT * INTO c FROM public.submission_comments WHERE id = pg_temp.n14('a1');
  PERFORM pg_temp.ok(c.edited_at IS NOT NULL AND c.edited_by = pg_temp.p('instructor'),
    'an instructor''s change of an annotation''s points records when and who');
  v := pg_temp.ned_state();
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 1 AND (v->>'hand_graded')::boolean,
    'an annotation a person re-pointed is a grading comment');
  -- Put it back as the database owner, which is not a person editing it.
  UPDATE public.submission_comments SET edited_at = NULL, edited_by = NULL WHERE id = c.id;
  UPDATE public.submission_comments SET points = 1 WHERE id = c.id;
  PERFORM pg_temp.ok((SELECT edited_at IS NULL AND edited_by IS NULL FROM public.submission_comments WHERE id = c.id),
    'a write by the database owner is not stamped');
  PERFORM pg_temp.ok((pg_temp.ned_state()->>'comment_count')::integer = 0, 'fixture: back to the grader''s annotations');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  UPDATE public.submission_comments SET comment = 'Unused field: remove it' WHERE id = pg_temp.n14('a1');
  UPDATE public.submission_comments SET rubric_check_id = 993211 WHERE id = pg_temp.n14('a3');
  -- Setting a column to the value it has is not an edit.
  UPDATE public.submission_comments SET points = 2.5 WHERE id = pg_temp.n14('a2');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT edited_by = pg_temp.p('instructor') FROM public.submission_comments WHERE id = pg_temp.n14('a1')),
    'a change of an annotation''s text is stamped');
  PERFORM pg_temp.ok((SELECT edited_by = pg_temp.p('instructor') FROM public.submission_comments WHERE id = pg_temp.n14('a3')),
    'a change of an annotation''s rubric check is stamped');
  PERFORM pg_temp.ok((SELECT edited_at IS NULL FROM public.submission_comments WHERE id = pg_temp.n14('a2')),
    'an update that changes nothing is not stamped');
  PERFORM pg_temp.ok((pg_temp.ned_state()->>'comment_count')::integer = 2, 'both edited annotations are grading comments');
  UPDATE public.submission_comments SET comment = 'Unused field', edited_at = NULL, edited_by = NULL
  WHERE id = pg_temp.n14('a1');
  UPDATE public.submission_comments SET rubric_check_id = 993203, edited_at = NULL, edited_by = NULL
  WHERE id = pg_temp.n14('a3');
END $$;
-- Edge functions write as service_role; that is not a person's edit either.
SET LOCAL ROLE service_role;
UPDATE public.submission_comments SET comment = 'Unused field (rerun)'
WHERE id = (SELECT ids.v FROM ids WHERE k = 'n14_a1');
RESET ROLE;
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT edited_at IS NULL FROM public.submission_comments WHERE id = pg_temp.n14('a1')),
    'a write as service_role is not stamped');
  UPDATE public.submission_comments SET comment = 'Unused field' WHERE id = pg_temp.n14('a1');
  PERFORM pg_temp.ok((pg_temp.ned_state()->>'comment_count')::integer = 0, 'fixture: back to the grader''s annotations');
END $$;

-- 14b. ned asks for a regrade of a1 and opens the request. Opening it makes a1 hand grading
--      without changing the comment, so what the instructor confirmed must change too.
--      (#815 review, L1.)
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('ned'));
DO $$
BEGIN
  INSERT INTO ids VALUES ('n14_req1', public.create_regrade_request(pg_temp.p('ned'), NULL, pg_temp.n14('a1'), NULL));
END $$;
RESET ROLE;
DO $$ BEGIN INSERT INTO seen VALUES ('n14_draft', pg_temp.ned_state()); END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('ned'));
DO $$
BEGIN
  PERFORM public.update_regrade_request_status(pg_temp.n14('req1'), 'opened', pg_temp.p('ned'));
END $$;
RESET ROLE;
DO $$
DECLARE v jsonb := pg_temp.ned_state(); v_draft jsonb := (SELECT seen.v FROM seen WHERE k = 'n14_draft');
BEGIN
  PERFORM pg_temp.ok((v_draft->>'comment_count')::integer = 0, 'a draft regrade request on an annotation is not hand grading');
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 1 AND (v->>'hand_graded')::boolean, 'an opened one is');
  PERFORM pg_temp.ok(v->>'state_token' IS DISTINCT FROM v_draft->>'state_token',
    'and opening it changes what the instructor confirms');
END $$;

-- 14c. The instructor deletes the Lint check while ned's request on a1 is open. The rubric editor
--      deletes the check's comments in one statement (update_rubric_full_with_report: deleted_at
--      and edited_at the same, rubric_check_id cleared), and the deletion resolves the request.
--      The check is gone for the preview too, so that is not hand grading. (#815 review, L3.)
RESET ROLE;
DO $$
DECLARE v jsonb;
BEGIN
  UPDATE public.submission_comments
  SET deleted_at = now(), edited_at = now(), edited_by = pg_temp.p('instructor'), rubric_check_id = NULL
  WHERE submission_id = pg_temp.n14('s') AND rubric_check_id = 993211;
  PERFORM pg_temp.ok((SELECT status = 'resolved' FROM public.submission_regrade_requests WHERE id = pg_temp.n14('req1')),
    'fixture: deleting a1 resolved ned''s request');
  v := pg_temp.ned_state();
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 0 AND (v->>'hand_points')::numeric = 0
                     AND NOT (v->>'hand_graded')::boolean,
    'an annotation deleted with its rubric check is not hand grading, even with a regrade request');
  -- Back to the grader's annotations alone.
  UPDATE public.submission_comments
  SET deleted_at = NULL, edited_at = NULL, edited_by = NULL, rubric_check_id = 993211, regrade_request_id = NULL
  WHERE id IN (pg_temp.n14('a1'), pg_temp.n14('a2'));
  DELETE FROM public.submission_regrade_requests WHERE id = pg_temp.n14('req1');
  PERFORM pg_temp.ok((pg_temp.ned_state()->>'comment_count')::integer = 0, 'fixture: back to the grader''s annotations');
END $$;

-- 14d. A TA assigned to grade ned's submission adds a point on Style, and an enrollment sync then
--      deletes their user_roles row (enrollments-sync-canvas deletes a dropped TA's). Their review
--      assignment still marks them as a person. (#815 review, F2.)
RESET ROLE;
DO $$
DECLARE v jsonb;
BEGIN
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES ('00000000-0000-4000-b000-000000000002', 993001, true, 'Former TA');
  INSERT INTO public.submission_comments (submission_id, author, comment, class_id, points, rubric_check_id,
                                          submission_review_id, released)
  VALUES (pg_temp.n14('s'), '00000000-0000-4000-b000-000000000002', 'Tidy loop', 993001, 1, 993203,
          pg_temp.n14('rev'), false);
  PERFORM public._submission_review_recompute_scores(pg_temp.n14('rev'));
  v := pg_temp.ned_state();
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 0,
    'fixture: without a review assignment, a comment whose author no user holds looks like the grader''s');
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id,
                                        rubric_id, class_id, due_date)
  SELECT '00000000-0000-4000-b000-000000000002', pg_temp.n14('s'), pg_temp.n14('rev'), 993001, a.grading_rubric_id,
         993001, now() + interval '1 day'
  FROM public.assignments a WHERE a.id = 993001;
  v := pg_temp.ned_state();
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 1 AND (v->>'hand_points')::numeric = 1
                     AND (v->>'hand_graded')::boolean,
    'a comment by someone assigned to review the submission is hand grading');
  -- Withdrawn; the review assignment stays, so the deleted comment is still a person's and not counted.
  UPDATE public.submission_comments SET deleted_at = now()
  WHERE submission_id = pg_temp.n14('s') AND comment = 'Tidy loop';
  PERFORM pg_temp.ok((pg_temp.ned_state()->>'comment_count')::integer = 0, 'fixture: back to the grader''s annotations');
END $$;

-- 14e. ned asks for a regrade of a2 (2.5 points). The request starts at 2.5, not 3, so opening it
--      reports no hand-graded points. (#815 review, L2.) The instructor resolves it at 2: the
--      decision writes the comment's points as the function owner, which is not stamped, and the
--      half point is hand grading.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('ned'));
DO $$
DECLARE v_req bigint;
BEGIN
  v_req := public.create_regrade_request(pg_temp.p('ned'), NULL, pg_temp.n14('a2'), NULL);
  INSERT INTO ids VALUES ('n14_req2', v_req);
  PERFORM public.update_regrade_request_status(v_req, 'opened', pg_temp.p('ned'));
END $$;
RESET ROLE;
DO $$
DECLARE v jsonb := pg_temp.ned_state();
BEGIN
  PERFORM pg_temp.ok((SELECT initial_points = 2.5 FROM public.submission_regrade_requests WHERE id = pg_temp.n14('req2')),
    'a regrade request keeps the comment''s 2.5 points');
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 1 AND (v->>'hand_points')::numeric = 0,
    'an opened request that has not changed the points adds no hand-graded points');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  PERFORM public.update_regrade_request_status(pg_temp.n14('req2'), 'resolved', pg_temp.p('instructor'), 2);
END $$;
RESET ROLE;
DO $$
DECLARE c record; v jsonb := pg_temp.ned_state();
BEGIN
  SELECT * INTO c FROM public.submission_comments WHERE id = pg_temp.n14('a2');
  PERFORM pg_temp.ok(c.points = 2 AND c.edited_at IS NULL, 'a regrade decision''s write of the points is not stamped');
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 1 AND (v->>'hand_points')::numeric = 0.5,
    'the half point the decision took off is hand-graded');
END $$;


-- 14f. ned escalates the resolved request on a2, and the instructor then deletes the Lint check.
--      Deleting the check resolves only a draft or opened request, so this one stays escalated in
--      the instructor's queue, and a2 still counts: Promote must ask before it leaves the request
--      on an inactive submission. (#1541 review L1, 20261226100000.)
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('ned'));
DO $$
BEGIN
  PERFORM public.update_regrade_request_status(pg_temp.n14('req2'), 'escalated', pg_temp.p('ned'));
END $$;
RESET ROLE;
DO $$
DECLARE v jsonb;
BEGIN
  UPDATE public.submission_comments
  SET deleted_at = now(), edited_at = now(), edited_by = pg_temp.p('instructor'), rubric_check_id = NULL
  WHERE submission_id = pg_temp.n14('s') AND rubric_check_id = 993211;
  PERFORM pg_temp.ok((SELECT status = 'escalated' FROM public.submission_regrade_requests WHERE id = pg_temp.n14('req2')),
    'fixture: deleting a2 with its rubric check leaves ned''s escalated request escalated');
  v := pg_temp.ned_state();
  PERFORM pg_temp.ok((v->>'comment_count')::integer = 1 AND (v->>'hand_graded')::boolean,
    'an annotation deleted with its rubric check still counts while its regrade request is escalated');
  -- Back to the grader's annotations alone.
  UPDATE public.submission_comments
  SET deleted_at = NULL, edited_at = NULL, edited_by = NULL, rubric_check_id = 993211, regrade_request_id = NULL
  WHERE id IN (pg_temp.n14('a1'), pg_temp.n14('a2'));
  DELETE FROM public.submission_regrade_requests WHERE id = pg_temp.n14('req2');
  PERFORM pg_temp.ok((pg_temp.ned_state()->>'comment_count')::integer = 0, 'fixture: back to the grader''s annotations');
END $$;

-- 14g. The instructor re-points a3, ned opens a regrade request on it, and grace then deletes a3.
--      Deleting the comment resolves the request in grace's name, not in the name of the
--      instructor who last edited it. (#1541 review L2, 20261226100000.) The grading page sets only
--      deleted_at, from the browser's clock, so it differs from the edit's edited_at; the test uses
--      clock_timestamp() for that. The review is released, so the API lets only a release_grades
--      holder update the comment: the delete runs as the database owner with grace's JWT, which is
--      what the trigger reads.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  UPDATE public.submission_comments SET points = 2 WHERE id = pg_temp.n14('a3');
END $$;
SELECT pg_temp.as_user(pg_temp.u('ned'));
DO $$
DECLARE v_req bigint;
BEGIN
  v_req := public.create_regrade_request(pg_temp.p('ned'), NULL, pg_temp.n14('a3'), NULL);
  INSERT INTO ids VALUES ('n14_req3', v_req);
  PERFORM public.update_regrade_request_status(v_req, 'opened', pg_temp.p('ned'));
END $$;
RESET ROLE;
SELECT pg_temp.as_user(pg_temp.u('grace'));
DO $$
DECLARE r record;
BEGIN
  PERFORM pg_temp.ok((SELECT edited_by = pg_temp.p('instructor') FROM public.submission_comments WHERE id = pg_temp.n14('a3')),
    'fixture: the instructor''s edit of a3 is stamped');
  UPDATE public.submission_comments SET deleted_at = clock_timestamp() WHERE id = pg_temp.n14('a3');
  SELECT * INTO r FROM public.submission_regrade_requests WHERE id = pg_temp.n14('req3');
  PERFORM pg_temp.ok(r.status = 'resolved' AND r.resolution_reason = 'comment_deleted',
    'fixture: deleting a3 resolved ned''s request');
  PERFORM pg_temp.ok(r.resolved_by = pg_temp.p('grace'),
    'a request resolved by deleting its comment names who deleted it, not who last edited the comment');
END $$;
RESET ROLE;
\echo deadline-regrade-promotion-guards: all checks passed
ROLLBACK;
