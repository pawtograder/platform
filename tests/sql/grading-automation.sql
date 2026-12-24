-- Disposable-database regression suite for grading automation profiles, per-assignment
-- auto-assignment, tombstones, late-token windows, triggers, RLS validation, and grading reminders
-- (supabase/migrations/20261224160000_grading_automation_profiles_and_reminders.sql).
--
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i <supabase_db_container> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/grading-automation.sql
-- Everything runs in one transaction and is rolled back. Prints "grading-automation: all checks
-- passed" at the end; any failed check raises and stops the script.
\set QUIET on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- ---------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

CREATE FUNCTION pg_temp.expect_state(p_sql text, p_state text, msg text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_state text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM p_state THEN
    RAISE EXCEPTION 'FAIL: % (expected SQLSTATE %, got %)', msg, p_state, coalesce(v_state, 'no error');
  END IF;
END $$;

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.u(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(
    CASE p_name
      WHEN 'inst' THEN '9101'
      WHEN 'g1' THEN '9102'
      WHEN 'g2' THEN '9103'
      WHEN 'g_off' THEN '9104'
      WHEN 's1' THEN '9105'
      WHEN 's2' THEN '9106'
      WHEN 's_drop' THEN '9107'
      WHEN 's_tok' THEN '9108'
      WHEN 'outsider' THEN '9109'
    END, 12, '0'))::uuid
$$;

CREATE FUNCTION pg_temp.p(p_idx integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009911' || lpad(p_idx::text, 2, '0'))::uuid
$$;

CREATE TEMP TABLE fx (k text PRIMARY KEY, v_bigint bigint, v_uuid uuid, v_ts timestamptz) ON COMMIT DROP;

GRANT SELECT ON fx TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.p(integer) TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures: class, users, profiles, roles (with capabilities), assignments, rubrics
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'ga-' || n || '@example.test'
FROM unnest(ARRAY['inst', 'g1', 'g2', 'g_off', 's1', 's2', 's_drop', 's_tok', 'outsider']) n;

INSERT INTO public.classes (id, name, slug, time_zone, late_tokens_per_student)
VALUES (991101, 'CS Grading Auto', 'cs-ga-991101', 'America/New_York', 2);

INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), 991101, n % 2 = 1, 'ga-p' || n
FROM generate_series(1, 16) n;

INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled) VALUES
  (pg_temp.u('inst'),   991101, 'instructor', pg_temp.p(1),  pg_temp.p(2),  false),
  (pg_temp.u('g1'),     991101, 'grader',     pg_temp.p(3),  pg_temp.p(4),  false),
  (pg_temp.u('g2'),     991101, 'grader',     pg_temp.p(5),  pg_temp.p(6),  false),
  (pg_temp.u('g_off'),  991101, 'grader',     pg_temp.p(7),  pg_temp.p(8),  true),
  (pg_temp.u('s1'),     991101, 'student',    pg_temp.p(9),  pg_temp.p(10), false),
  (pg_temp.u('s2'),     991101, 'student',    pg_temp.p(11), pg_temp.p(12), false),
  (pg_temp.u('s_drop'), 991101, 'student',    pg_temp.p(13), pg_temp.p(14), true),
  (pg_temp.u('s_tok'),  991101, 'student',    pg_temp.p(15), pg_temp.p(16), false);

-- Ensure grader conflict: g1 has a conflict with s1 (so s1 must go to g2).
INSERT INTO public.grading_conflicts (class_id, student_profile_id, grader_profile_id, created_by_profile_id, reason)
VALUES (991101, pg_temp.p(9), pg_temp.p(3), pg_temp.p(1), 'Fixture conflict');

-- ---------------------------------------------------------------------------------------------
-- 1. Profile single-default enforcement, default adoption on new assignment, and profile deletion
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_prof1 bigint;
  v_prof2 bigint;
  v_srs1 bigint;
  v_srs2 bigint;
  v_a_main bigint;
  v_a_del bigint;
  v_pol record;
BEGIN
  INSERT INTO public.course_grading_profiles (class_id, name, is_default, assignee_pool, review_due_hours)
  VALUES (991101, 'Default Graders', true, 'graders', 72)
  RETURNING id INTO v_prof1;

  INSERT INTO public.course_grading_profiles (class_id, name, is_default, assignee_pool, review_due_hours)
  VALUES (991101, 'Second Default', true, 'graders', 48)
  RETURNING id INTO v_prof2;

  PERFORM pg_temp.ok(
    (SELECT is_default FROM public.course_grading_profiles WHERE id = v_prof1) = false
    AND (SELECT is_default FROM public.course_grading_profiles WHERE id = v_prof2) = true,
    'inserting a second default profile clears is_default on the first'
  );

  -- Switch default back to prof1 (72h)
  UPDATE public.course_grading_profiles SET is_default = true WHERE id = v_prof1;

  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs1;
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs2;

  -- Create main assignment due 7 days ago (tests Must Fix #1: due date must use GREATEST(now(), ...))
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Past Due', 'hw-past-due-991101', 'desc',
    now() - interval '14 days', now() - interval '7 days', 100, 0,
    'individual', v_srs1, 0, true, true
  ) RETURNING id INTO v_a_main;

  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a_main;
  PERFORM pg_temp.ok(v_pol.enabled = true AND v_pol.profile_id = v_prof1,
    'new assignment automatically adopts course default grading profile');

  -- Create a throwaway assignment linked to prof2 and delete prof2 -> policy must be disabled with error
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Profile Delete', 'hw-del-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'individual', v_srs2, 0, true, true
  ) RETURNING id INTO v_a_del;

  UPDATE public.assignment_grading_policies SET profile_id = v_prof2, enabled = true WHERE assignment_id = v_a_del;
  DELETE FROM public.course_grading_profiles WHERE id = v_prof2;

  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a_del;
  PERFORM pg_temp.ok(
    v_pol.enabled = false AND v_pol.profile_id IS NULL AND v_pol.last_error LIKE '%Second Default%',
    'deleting a linked profile disables linked policies with an explicit error'
  );

  INSERT INTO fx (k, v_bigint) VALUES ('prof1', v_prof1), ('a_main', v_a_main), ('a_del', v_a_del);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. BEFORE validation triggers block unprivileged probing before touching assignments/user_roles
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
DO $$
DECLARE v_a_main bigint := (SELECT v_bigint FROM fx WHERE k = 'a_main');
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('outsider'));
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.assignment_grading_policies (assignment_id, class_id, enabled) VALUES (%s, 991101, true)', v_a_main),
    '42501',
    'outsider cannot probe assignment existence via assignment_grading_policies BEFORE trigger'
  );
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.course_grading_reminder_settings (class_id, reply_to_profile_id) VALUES (991101, %L)', pg_temp.p(1)),
    '42501',
    'outsider cannot probe staff profile via course_grading_reminder_settings BEFORE trigger'
  );

  PERFORM pg_temp.as_user(pg_temp.u('s1'));
  PERFORM pg_temp.expect_state(
    format('SELECT public.run_auto_assign_reviews_for_assignment(%s)', v_a_main),
    '42501',
    'student cannot invoke run_auto_assign_reviews_for_assignment'
  );
  PERFORM pg_temp.expect_state(
    format('SELECT public.get_assignment_auto_assign_coverage(%s)', v_a_main),
    '42501',
    'student cannot invoke get_assignment_auto_assign_coverage'
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. Auto-assignment engine: rubric checks guard, due date >= now() + due_hours,
--    COI exclusion, dropped student & disabled grader filters, idempotency, tombstones
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a_main bigint := (SELECT v_bigint FROM fx WHERE k = 'a_main');
  v_rubric_id bigint;
  v_part_id bigint;
  v_crit_id bigint;
  v_sub_s1 bigint;
  v_sub_s2 bigint;
  v_sub_drop bigint;
  v_res jsonb;
  v_ra_s1 record;
  v_ra_s2 record;
  v_cov jsonb;
BEGIN
  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a_main;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a_main, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a_main;
  END IF;

  -- Create submissions for s1 (active, conflicted with g1), s2 (active), and s_drop (disabled student)
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES
    (v_a_main, 991101, pg_temp.p(9),  'org/s1',   'sha1', 1, 1, true, now() - interval '8 days') RETURNING id INTO v_sub_s1;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES
    (v_a_main, 991101, pg_temp.p(11), 'org/s2',   'sha2', 1, 1, true, now() - interval '8 days') RETURNING id INTO v_sub_s2;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES
    (v_a_main, 991101, pg_temp.p(13), 'org/drop', 'sha3', 1, 1, true, now() - interval '8 days') RETURNING id INTO v_sub_drop;

  -- With 0 rubric checks, engine must return waiting_config and create 0 review assignments
  v_res := public._auto_assign_reviews_for_assignment(v_a_main);
  PERFORM pg_temp.ok(v_res->>'status' = 'waiting_config', 'skips assignment with 0 rubric checks');
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.review_assignments WHERE assignment_id = v_a_main) = 0,
    'creates 0 reviews when rubric has 0 checks'
  );

  -- Add a rubric part, criteria, and check
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
  VALUES (v_a_main, v_rubric_id, 991101, 'Part 1', 1) RETURNING id INTO v_part_id;
  INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive)
  VALUES (v_a_main, v_rubric_id, v_part_id, 991101, 'Correctness', 1, 10, true) RETURNING id INTO v_crit_id;
  INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
  VALUES (v_a_main, v_rubric_id, v_crit_id, 991101, 'Works', 1, 10, false, false, false);

  -- Run auto-assign now!
  v_res := public._auto_assign_reviews_for_assignment(v_a_main);
  PERFORM pg_temp.ok(v_res->>'status' = 'ok' AND (v_res->>'assigned_count')::integer = 2,
    'assigns exactly the 2 active students and skips the dropped student: ' || v_res::text);

  -- Dropped student must NOT have a review assignment
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub_drop),
    'dropped student submission is not assigned'
  );

  -- Disabled grader g_off (p(7)) must NOT receive any assignment
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_a_main AND assignee_profile_id = pg_temp.p(7)),
    'disabled grader is never assigned'
  );

  -- s1 has COI with g1 (p(3)), so s1 MUST be assigned to g2 (p(5))
  SELECT * INTO v_ra_s1 FROM public.review_assignments WHERE submission_id = v_sub_s1 AND rubric_id = v_rubric_id;
  SELECT * INTO v_ra_s2 FROM public.review_assignments WHERE submission_id = v_sub_s2 AND rubric_id = v_rubric_id;
  PERFORM pg_temp.ok(v_ra_s1.assignee_profile_id = pg_temp.p(5), 'COI respected: s1 assigned to g2');
  PERFORM pg_temp.ok(v_ra_s2.assignee_profile_id = pg_temp.p(3), 'load balancing: s2 assigned to g1');

  -- Must Fix #1: even though assignment was due 7 days ago and submission was 8 days ago,
  -- review due_date must be >= now() + 71h (i.e. GREATEST(now(), effective_due, created_at) + 72h)
  PERFORM pg_temp.ok(
    v_ra_s1.due_date >= now() + interval '71 hours' AND v_ra_s2.due_date >= now() + interval '71 hours',
    'review due_date is anchored at least to now() + review_due_hours so late setup never creates already-overdue reviews'
  );

  -- Re-run idempotency
  v_res := public._auto_assign_reviews_for_assignment(v_a_main);
  PERFORM pg_temp.ok((v_res->>'assigned_count')::integer = 0, 're-run is idempotent and assigns 0 duplicates');

  -- Must Fix #3: deleting an auto-assigned review records a tombstone so next run does NOT recreate it
  DELETE FROM public.review_assignments WHERE id = v_ra_s2.id;
  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE submission_id = v_sub_s2 AND rubric_id = v_rubric_id),
    'deleting a review assignment inserts an auto_assign_review_tombstones record'
  );

  v_res := public._auto_assign_reviews_for_assignment(v_a_main);
  PERFORM pg_temp.ok(
    (v_res->>'assigned_count')::integer = 0
    AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub_s2 AND rubric_id = v_rubric_id),
    'tombstoned submission is NOT recreated by subsequent auto-assign runs'
  );

  -- Coverage RPC accurately reports 2 eligible, 1 assigned, 1 tombstoned, 0 disabled-grader
  v_cov := public.get_assignment_auto_assign_coverage(v_a_main);
  PERFORM pg_temp.ok(
    (v_cov->>'eligible_submission_count')::integer = 2
    AND (v_cov->>'assigned_submission_count')::integer = 1
    AND (v_cov->>'tombstoned_submission_count')::integer = 1
    AND (v_cov->>'disabled_grader_review_count')::integer = 0,
    'get_assignment_auto_assign_coverage returns exact counts: ' || v_cov::text
  );

  INSERT INTO fx (k, v_bigint) VALUES
    ('rubric_main', v_rubric_id),
    ('sub_s1', v_sub_s1),
    ('sub_s2', v_sub_s2),
    ('sub_drop', v_sub_drop),
    ('ra_s1', v_ra_s1.id);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Late-token auto-apply window + next_check_at cron skip + early finalization wake-up
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_srs_tok bigint;
  v_a_tok bigint;
  v_rubric_id bigint;
  v_part_id bigint;
  v_crit_id bigint;
  v_sub_tok bigint;
  v_res jsonb;
  v_next_check timestamptz;
  v_cands bigint[];
BEGIN
  -- Assignment due 2 hours ago, max_late_tokens=2, require_tokens_before_due_date=false.
  -- Student s_tok has 2 late tokens remaining -> auto-apply window closes in +46h!
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs_tok;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Auto Late Token', 'hw-tok-991101', 'desc',
    now() - interval '7 days', now() - interval '2 hours', 100, 0,
    'individual', v_srs_tok, 2, false, true
  ) RETURNING id INTO v_a_tok;

  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a_tok;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a_tok, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a_tok;
  END IF;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal) VALUES (v_a_tok, v_rubric_id, 991101, 'P1', 1) RETURNING id INTO v_part_id;
  INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive) VALUES (v_a_tok, v_rubric_id, v_part_id, 991101, 'C1', 1, 10, true) RETURNING id INTO v_crit_id;
  INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required) VALUES (v_a_tok, v_rubric_id, v_crit_id, 991101, 'K1', 1, 10, false, false, true);

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a_tok, 991101, pg_temp.p(15), 'org/stok', 'shatok', 1, 1, true, now() - interval '3 hours')
  RETURNING id INTO v_sub_tok;

  v_res := public._auto_assign_reviews_for_assignment(v_a_tok);
  PERFORM pg_temp.ok(
    (v_res->>'assigned_count')::integer = 0 AND (v_res->>'skipped_not_due_count')::integer = 1,
    'skips submission while student still has auto-applicable late tokens open'
  );

  SELECT next_check_at INTO v_next_check FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok;
  PERFORM pg_temp.ok(v_next_check IS NOT NULL AND v_next_check > now() + interval '40 hours',
    'records next_check_at for the pending late-token window');

  -- Should Fix #10: cron candidate selector must NOT re-select v_a_tok while next_check_at > now()
  v_cands := public._select_grading_automation_cron_assignments();
  PERFORM pg_temp.ok(NOT (v_a_tok = ANY(v_cands)),
    'cron selector skips assignment whose next_check_at is still in the future');

  -- Student finalizes early (negative due-date exception) -> trigger clears next_check_at and engine assigns immediately!
  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_tok, 991101, pg_temp.p(15), pg_temp.p(15), -1, 0, 0, 'Early finalize');

  SELECT next_check_at INTO v_next_check FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok;
  PERFORM pg_temp.ok(v_next_check IS NULL, 'negative due-date exception clears next_check_at');

  v_res := public._auto_assign_reviews_for_assignment(v_a_tok);
  PERFORM pg_temp.ok((v_res->>'assigned_count')::integer = 1,
    'early-finalized student is assigned immediately without waiting for late-token window');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4b. Codex review regressions:
--     - Shortening or deleting a positive extension invalidates next_check_at
--     - Unmatched eligible submissions never defer next_check_at behind another student's extension
--     - NO ACTION tombstone FK blocks raw submission delete until tombstones are cleared,
--       while delete_assignment_with_all_data cleanly removes an assignment with tombstones
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_srs bigint;
  v_a_mix bigint;
  v_rubric_id bigint;
  v_part_id bigint;
  v_crit_id bigint;
  v_sub_s1 bigint;
  v_sub_s2 bigint;
  v_ext_id bigint;
  v_res jsonb;
  v_pol record;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Mixed & Delete', 'hw-mix-991101', 'desc',
    now() - interval '5 days', now() - interval '2 hours', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a_mix;

  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a_mix;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a_mix, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a_mix;
  END IF;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal) VALUES (v_a_mix, v_rubric_id, 991101, 'P1', 1) RETURNING id INTO v_part_id;
  INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive) VALUES (v_a_mix, v_rubric_id, v_part_id, 991101, 'C1', 1, 10, true) RETURNING id INTO v_crit_id;
  INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required) VALUES (v_a_mix, v_rubric_id, v_crit_id, 991101, 'K1', 1, 10, false, false, false);

  -- Custom policy restricted solely to g1 (p(3)), who has a conflict with s1 (p(9))!
  UPDATE public.assignment_grading_policies
  SET profile_id = NULL,
      assignee_pool = 'graders',
      grader_subset_profile_ids = ARRAY[pg_temp.p(3)]::uuid[],
      review_due_hours = 48,
      enabled = true
  WHERE assignment_id = v_a_mix;

  -- s1 is past due (unmatchable due to COI with g1); s2 has a +48h future extension.
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active)
  VALUES (v_a_mix, 991101, pg_temp.p(9), 'org/mix-s1', 'sham1', 1, 1, true) RETURNING id INTO v_sub_s1;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active)
  VALUES (v_a_mix, 991101, pg_temp.p(11), 'org/mix-s2', 'sham2', 1, 1, true) RETURNING id INTO v_sub_s2;

  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_mix, 991101, pg_temp.p(11), pg_temp.p(1), 48, 0, 0, 'Future extension')
  RETURNING id INTO v_ext_id;

  -- Run with unmatched s1 + future-extended s2 -> next_check_at MUST stay NULL so 15-min error retry works!
  v_res := public._auto_assign_reviews_for_assignment(v_a_mix);
  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix;
  PERFORM pg_temp.ok(
    (v_res->>'unassigned_count')::integer = 1
    AND (v_res->>'skipped_not_due_count')::integer = 1
    AND v_pol.next_check_at IS NULL,
    'unmatched eligible submissions do not get deferred by another student future extension'
  );

  -- Now allow g2 (p(5)) too: s1 gets assigned, s2 is still deferred -> next_check_at is populated
  UPDATE public.assignment_grading_policies
  SET grader_subset_profile_ids = ARRAY[pg_temp.p(3), pg_temp.p(5)]::uuid[]
  WHERE assignment_id = v_a_mix;
  v_res := public._auto_assign_reviews_for_assignment(v_a_mix);
  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix;
  PERFORM pg_temp.ok(
    (v_res->>'assigned_count')::integer = 1 AND v_pol.next_check_at IS NOT NULL,
    'once unmatched submissions are resolved, future extension populates next_check_at'
  );

  -- Verify direct INSERT into assignment_due_date_exceptions acquires the shared advisory lock
  -- (so staff extension modals serialize with _auto_assign_reviews_for_assignment deadline rechecks).
  PERFORM pg_temp.ok(
    EXISTS (
      SELECT 1
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND pid = pg_backend_pid()
        AND granted = true
        AND objsubid = 1
        AND classid = (((public.assignment_due_date_exception_lock_key(v_a_mix, pg_temp.p(11), NULL) >> 32) & 4294967295)::bigint)::oid
        AND objid = ((public.assignment_due_date_exception_lock_key(v_a_mix, pg_temp.p(11), NULL) & 4294967295)::bigint)::oid
    ),
    'direct assignment_due_date_exceptions insert acquires due-date-exception advisory lock'
  );

  -- Shortening the positive extension must clear next_check_at
  UPDATE public.assignment_due_date_exceptions SET hours = 24 WHERE id = v_ext_id;
  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix;
  PERFORM pg_temp.ok(v_pol.next_check_at IS NULL, 'shortening a positive extension clears next_check_at');

  -- Moving assignment due_date earlier must also clear next_check_at
  PERFORM public._auto_assign_reviews_for_assignment(v_a_mix);
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NOT NULL,
    'next_check_at repopulated for shortened extension'
  );
  UPDATE public.assignments SET due_date = now() - interval '30 hours' WHERE id = v_a_mix;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NULL,
    'updating assignments.due_date clears next_check_at'
  );

  -- Re-populate next_check_at (restore due_date first), then DELETE the extension -> clears next_check_at
  UPDATE public.assignments SET due_date = now() - interval '2 hours' WHERE id = v_a_mix;
  PERFORM public._auto_assign_reviews_for_assignment(v_a_mix);
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NOT NULL,
    'next_check_at repopulated before delete test'
  );
  DELETE FROM public.assignment_due_date_exceptions WHERE id = v_ext_id;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NULL,
    'deleting a positive extension clears next_check_at'
  );

  -- Zero-allotment class + gifted late tokens (negative tokens_consumed) must still defer
  -- auto-assignment while the gifted automatic late-token window is open!
  UPDATE public.classes SET late_tokens_per_student = 0 WHERE id = 991101;
  UPDATE public.assignments
  SET require_tokens_before_due_date = false,
      max_late_tokens = 2
  WHERE id = v_a_mix;

  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_mix, 991101, pg_temp.p(11), pg_temp.p(1), 0, 0, -2, 'Gifted late tokens');

  v_res := public._auto_assign_reviews_for_assignment(v_a_mix);
  PERFORM pg_temp.ok(
    (v_res->>'assigned_count')::integer = 0
    AND (v_res->>'skipped_not_due_count')::integer = 1
    AND (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NOT NULL,
    'gifted late tokens in zero-allotment class defer auto-assignment: ' || v_res::text
  );

  -- Changing class late_tokens_per_student clears next_check_at
  UPDATE public.classes SET late_tokens_per_student = 2 WHERE id = 991101;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NULL,
    'updating classes.late_tokens_per_student clears next_check_at'
  );

  -- Submission finishing ingestion (ingestion_pending true -> false) clears next_check_at
  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '48 hours' WHERE assignment_id = v_a_mix;
  UPDATE public.submissions SET ingestion_pending = true WHERE id = v_sub_s2;
  UPDATE public.submissions SET ingestion_pending = false WHERE id = v_sub_s2;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NULL,
    'submission finishing ingestion clears next_check_at'
  );

  -- Re-enabling a student role clears next_check_at
  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '48 hours' WHERE assignment_id = v_a_mix;
  UPDATE public.user_roles SET disabled = false WHERE class_id = 991101 AND private_profile_id = pg_temp.p(13);
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_mix) IS NULL,
    're-enabling a student role clears next_check_at'
  );
  UPDATE public.user_roles SET disabled = true WHERE class_id = 991101 AND private_profile_id = pg_temp.p(13);

  -- Verify delete_assignment_with_all_data succeeds even when review_assignments exist (and its
  -- DELETE fires the tombstone trigger before deleting submissions with NO ACTION FK!)
  v_res := public.delete_assignment_with_all_data(v_a_mix, 991101, false, NULL);
  PERFORM pg_temp.ok((v_res->>'success')::boolean = true,
    'delete_assignment_with_all_data cleanly removes assignment with review_assignments and tombstones');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Positive extension & resubmission triggers refresh auto-assigned review due_date only
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a_main bigint := (SELECT v_bigint FROM fx WHERE k = 'a_main');
  v_ra_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'ra_s1');
  v_old_due timestamptz;
  v_new_due timestamptz;
BEGIN
  SELECT due_date INTO v_old_due FROM public.review_assignments WHERE id = v_ra_s1;

  -- Grant s1 a +240h (10-day) extension -> pushes effective due past now, so review due_date extends
  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_main, 991101, pg_temp.p(9), pg_temp.p(1), 240, 0, 0, 'Medical extension');

  SELECT due_date INTO v_new_due FROM public.review_assignments WHERE id = v_ra_s1;
  PERFORM pg_temp.ok(v_new_due > v_old_due,
    'positive due-date extension pushes auto-assigned review due_date forward');

  -- Reducing a positive extension (240h -> 24h) or updating only tokens_consumed must NOT reset
  -- an existing review's due_date to a fresh grading window.
  PERFORM set_config('pawtograder.in_auto_assign_reviews', '1', true);
  UPDATE public.review_assignments
  SET due_date = now() - interval '12 hours'
  WHERE id = v_ra_s1;
  PERFORM set_config('pawtograder.in_auto_assign_reviews', '0', true);
  SELECT due_date INTO v_old_due FROM public.review_assignments WHERE id = v_ra_s1;

  UPDATE public.assignment_due_date_exceptions
  SET hours = 24
  WHERE assignment_id = v_a_main AND student_id = pg_temp.p(9) AND note = 'Medical extension';

  SELECT due_date INTO v_new_due FROM public.review_assignments WHERE id = v_ra_s1;
  PERFORM pg_temp.ok(v_new_due = v_old_due,
    'reducing a positive extension does not reset existing review due_date');

  -- If an instructor completes the linked submission_review (even while ra.completed_at is NULL),
  -- a subsequent positive extension must NOT rewrite the completed review's due_date.
  UPDATE public.submission_reviews
  SET completed_at = now(), grader = pg_temp.p(1)
  WHERE id = (SELECT submission_review_id FROM public.review_assignments WHERE id = v_ra_s1);
  UPDATE public.review_assignments SET completed_at = NULL WHERE id = v_ra_s1;

  v_old_due := v_new_due;
  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_main, 991101, pg_temp.p(9), pg_temp.p(1), 240, 0, 0, 'Second extension after completion');

  SELECT due_date INTO v_new_due FROM public.review_assignments WHERE id = v_ra_s1;
  PERFORM pg_temp.ok(v_new_due = v_old_due,
    'positive extension preserves due_date when linked submission_review is already completed');

  -- Restore submission_review to incomplete for negative-exception delete and reminder tests below
  UPDATE public.submission_reviews
  SET completed_at = NULL, grader = NULL
  WHERE id = (SELECT submission_review_id FROM public.review_assignments WHERE id = v_ra_s1);
  UPDATE public.review_assignments SET completed_at = NULL WHERE id = v_ra_s1;

  -- Deleting a negative (early-finalization) exception restores a later effective deadline and
  -- must push an incomplete auto-assigned review's due_date forward.
  PERFORM set_config('pawtograder.in_auto_assign_reviews', '1', true);
  UPDATE public.review_assignments
  SET due_date = now() - interval '6 hours'
  WHERE id = v_ra_s1;
  PERFORM set_config('pawtograder.in_auto_assign_reviews', '0', true);
  SELECT due_date INTO v_old_due FROM public.review_assignments WHERE id = v_ra_s1;

  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_main, 991101, pg_temp.p(9), pg_temp.p(1), -120, 0, 0, 'Early finalization test');

  DELETE FROM public.assignment_due_date_exceptions
  WHERE assignment_id = v_a_main AND student_id = pg_temp.p(9) AND note = 'Early finalization test';

  SELECT due_date INTO v_new_due FROM public.review_assignments WHERE id = v_ra_s1;
  PERFORM pg_temp.ok(v_new_due > v_old_due,
    'deleting a negative early-finalization exception pushes incomplete auto-assigned review due_date forward');

  -- Extending assignments.due_date forward must also push incomplete auto-assigned review due_dates forward
  -- without ever shortening them when due_date moves back.
  PERFORM set_config('pawtograder.in_auto_assign_reviews', '1', true);
  UPDATE public.review_assignments
  SET due_date = now() - interval '6 hours'
  WHERE id = v_ra_s1;
  PERFORM set_config('pawtograder.in_auto_assign_reviews', '0', true);
  SELECT due_date INTO v_old_due FROM public.review_assignments WHERE id = v_ra_s1;

  UPDATE public.assignments
  SET due_date = now() + interval '5 days'
  WHERE id = v_a_main;

  SELECT due_date INTO v_new_due FROM public.review_assignments WHERE id = v_ra_s1;
  PERFORM pg_temp.ok(v_new_due > v_old_due,
    'extending assignments.due_date pushes incomplete auto-assigned review due_date forward');

  -- Moving assignments.due_date back earlier restores test fixture without shortening review due_date
  v_old_due := v_new_due;
  UPDATE public.assignments
  SET due_date = now() - interval '2 days'
  WHERE id = v_a_main;
  SELECT due_date INTO v_new_due FROM public.review_assignments WHERE id = v_ra_s1;
  PERFORM pg_temp.ok(v_new_due = v_old_due,
    'shortening assignments.due_date never shortens existing auto-assigned review due_date');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Reminders: upcoming window, full open count, per-grader throttle, dedupe,
--    completed-by-other-staff suppression, dropped-student filter, overdue window & TZ in body
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a_main bigint := (SELECT v_bigint FROM fx WHERE k = 'a_main');
  v_rubric_main bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_main');
  v_sub_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_s1');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_s2');
  v_sub_drop bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_drop');
  v_ra_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'ra_s1');
  v_sr_s2 bigint;
  v_sr_drop bigint;
  v_ra_s2_new bigint;
  v_ra_drop bigint;
  v_ra_disabled bigint;
  v_res jsonb;
  v_email_body text;
  v_summary jsonb;
BEGIN
  -- Enable both upcoming (24h) and overdue (24h interval, 0h grace) reminders.
  -- Also verify default overdue_cc_mode is 'none'.
  INSERT INTO public.course_grading_reminder_settings (class_id, upcoming_enabled, upcoming_hours_before, overdue_enabled, overdue_interval_hours, overdue_grace_hours)
  VALUES (991101, true, 24, true, 24, 0);

  PERFORM pg_temp.ok(
    (SELECT overdue_cc_mode FROM public.course_grading_reminder_settings WHERE class_id = 991101) = 'none',
    'overdue_cc_mode defaults to none'
  );

  -- Put ra_s1 (assigned to g2) into upcoming window (+6h)
  UPDATE public.review_assignments SET due_date = now() + interval '6 hours' WHERE id = v_ra_s1;

  -- Add a second upcoming review for g2 (on sub_s2, +10h) and a dropped-student review for g2 (+4h)
  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_sub_s2, v_rubric_main, 991101, 'Grading Rubric', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT id INTO v_sr_s2 FROM public.submission_reviews WHERE submission_id = v_sub_s2 AND rubric_id = v_rubric_main;

  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(5), v_sub_s2, v_sr_s2, v_a_main, v_rubric_main, 991101, now() + interval '10 hours')
  RETURNING id INTO v_ra_s2_new;

  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_sub_drop, v_rubric_main, 991101, 'Grading Rubric', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT id INTO v_sr_drop FROM public.submission_reviews WHERE submission_id = v_sub_drop AND rubric_id = v_rubric_main;

  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(5), v_sub_drop, v_sr_drop, v_a_main, v_rubric_main, 991101, now() + interval '4 hours')
  RETURNING id INTO v_ra_drop;

  -- Add an incomplete review assigned to disabled grader g_off (p(7)) so summary reports it
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(7), v_sub_s2, v_sr_s2, v_a_main, v_rubric_main, 991101, now() - interval '2 hours')
  RETURNING id INTO v_ra_disabled;

  -- First reminder pass: g2 should get 1 upcoming digest for 2 active reviews (excluding dropped student!)
  -- and body must include the course time zone.
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 1 AND (v_res->>'overdue_sent')::integer = 0,
    'first pass sends 1 upcoming digest and 0 overdue: ' || v_res::text);

  SELECT body INTO v_email_body
  FROM public.emails
  WHERE class_id = 991101 AND user_id = pg_temp.u('g2')
  ORDER BY id DESC LIMIT 1;

  PERFORM pg_temp.ok(v_email_body LIKE '%2 incomplete grading reviews%',
    'upcoming digest counts active reviews only (2, excluding dropped student): ' || coalesce(v_email_body, 'NULL'));
  PERFORM pg_temp.ok(v_email_body LIKE '%America/New_York%',
    'upcoming digest includes course time zone');

  -- Immediate re-run must send 0 (deduped)
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 0, 'upcoming digest dedupes on immediate re-run');

  -- Even if ra_s2_new due_date shifts (staggered late review entering window), per-grader throttle
  -- prevents another upcoming email right away when its due_date is past the throttle expiry!
  UPDATE public.review_assignments SET due_date = now() + interval '15 hours' WHERE id = v_ra_s2_new;
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 0,
    'per-grader upcoming throttle prevents repeat emails when staggered reviews are due after throttle expires');

  -- Staggered review due before throttle expires but still hours away stays throttled (batched),
  -- preventing repeated emails on every 5-minute sweep.
  UPDATE public.review_assignments SET due_date = now() + interval '2 hours' WHERE id = v_ra_s2_new;
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 0,
    'upcoming throttle holds staggered review while deadline is still hours away');

  -- Once that unreminded review is within 15 minutes of its deadline (and still before throttle
  -- expires), send an earlier digest instead of missing its before-due reminder!
  UPDATE public.review_assignments SET due_date = now() + interval '10 minutes' WHERE id = v_ra_s2_new;
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 1,
    'upcoming throttle allows earlier digest once an unreminded review is within 15 minutes of its deadline');

  -- And once reminded, immediate re-run deduplicates it again
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 0,
    'urgent upcoming review is deduplicated on immediate re-run');

  -- Shift ra_s2_new due_date to +15h again and backdate throttle by 13h -> consolidated digest counts BOTH open reviews (2)
  UPDATE public.review_assignments SET due_date = now() + interval '15 hours' WHERE id = v_ra_s2_new;
  UPDATE public.course_grading_reminder_throttle
  SET last_upcoming_reminded_at = now() - interval '13 hours'
  WHERE class_id = 991101 AND recipient_profile_id = pg_temp.p(5);

  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 1, 'sends upcoming digest after throttle expires');

  SELECT body INTO v_email_body
  FROM public.emails
  WHERE class_id = 991101 AND user_id = pg_temp.u('g2')
  ORDER BY id DESC LIMIT 1;
  PERFORM pg_temp.ok(v_email_body LIKE '%2 incomplete grading reviews%',
    'throttled follow-up digest reports ALL open upcoming reviews (2), not only newly entering (1): ' || coalesce(v_email_body, 'NULL'));

  -- Should Fix #7: if instructor (p(1)) completes submission_review v_sr_s2, g2 must NOT be nagged
  -- about v_ra_s2_new even if v_ra_s2_new.completed_at is still NULL and overdue!
  UPDATE public.submission_reviews SET completed_at = now(), grader = pg_temp.p(1) WHERE id = v_sr_s2;
  UPDATE public.review_assignments SET completed_at = NULL, due_date = now() - interval '3 hours' WHERE id IN (v_ra_s1, v_ra_s2_new);

  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'overdue_sent')::integer = 1, 'overdue pass sends 1 digest for remaining incomplete review');

  SELECT body INTO v_email_body
  FROM public.emails
  WHERE class_id = 991101 AND user_id = pg_temp.u('g2')
  ORDER BY id DESC LIMIT 1;
  PERFORM pg_temp.ok(v_email_body LIKE '%1 overdue grading review%' AND v_email_body LIKE '%America/New_York%',
    'overdue digest suppresses review completed by instructor and includes time zone: ' || coalesce(v_email_body, 'NULL'));

  -- Overdue throttle prevents duplicate overdue email on immediate re-run
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'overdue_sent')::integer = 0, 'overdue throttle suppresses repeat digest within interval');

  -- Summary RPC reports 2 active overdue reviews and 1 disabled-grader review once reopened!
  UPDATE public.submission_reviews SET completed_at = NULL WHERE id = v_sr_s2;
  UPDATE public.review_assignments SET completed_at = NULL WHERE id = v_ra_disabled;
  v_summary := public.get_course_grading_reminder_summary(991101);
  PERFORM pg_temp.ok(
    (v_summary->>'overdue_review_count')::integer = 2
    AND (v_summary->>'disabled_grader_review_count')::integer = 1,
    'get_course_grading_reminder_summary reports active overdue and disabled-grader counts: ' || v_summary::text
  );

  PERFORM pg_temp.ok(
    (public.get_assignment_auto_assign_coverage(v_a_main)->>'disabled_grader_review_count')::integer = 1,
    'get_assignment_auto_assign_coverage reports disabled_grader_review_count = 1'
  );
END $$;

-- ---------------------------------------------------------------------------------------------
-- 7. PR submission ingestion lease protocol (claim / block concurrent / release / reclaim / complete)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a_main bigint := (SELECT v_bigint FROM fx WHERE k = 'a_main');
  v_sub_pr bigint;
  v_tok1 uuid := '11111111-1111-4111-8111-111111111111'::uuid;
  v_tok2 uuid := '22222222-2222-4222-8222-222222222222'::uuid;
  v_ok boolean;
  v_status text;
BEGIN
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, submitted_via, ingestion_pending)
  VALUES (v_a_main, 991101, pg_temp.p(15), 'org/pr-repo', 'prsha1', 0, 1, true, 'pr', true)
  RETURNING id INTO v_sub_pr;

  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok1, 300) = 'claimed',
    'first worker claims PR ingestion lease'
  );
  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok2, 300) = 'in_progress',
    'second concurrent worker sees in_progress while lease is fresh'
  );

  -- Release on recoverable failure allows an immediate retry while keeping ingestion_pending=true
  v_ok := public.release_pr_submission_ingestion_lease(v_sub_pr, v_tok1);
  PERFORM pg_temp.ok(
    v_ok = true AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_pr) = true,
    'releasing lease on recoverable failure keeps ingestion_pending true'
  );
  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok1, 300) = 'claimed',
    'released PR ingestion lease can be immediately reclaimed on retry'
  );

  -- Simulate stale lease (> 5 minutes old): second worker reclaims, and stale first worker cannot complete!
  UPDATE public.pr_submission_ingestion_leases
  SET leased_at = now() - interval '6 minutes'
  WHERE submission_id = v_sub_pr;

  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok2, 300) = 'reclaimed',
    'second worker reclaims stale PR ingestion lease'
  );
  v_ok := public.complete_pr_submission_ingestion_lease(v_sub_pr, v_tok1);
  PERFORM pg_temp.ok(
    v_ok = false AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_pr) = true,
    'superseded worker cannot complete lease or clear ingestion_pending'
  );
  v_ok := public.complete_pr_submission_ingestion_lease(v_sub_pr, v_tok2);
  PERFORM pg_temp.ok(
    v_ok = true AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_pr) = false,
    'active lease owner completes lease and clears ingestion_pending'
  );

  -- Once a file is present and ingestion_pending=false, redelivery returns already_complete
  INSERT INTO public.submission_files (submission_id, class_id, profile_id, name, contents, is_binary, file_size)
  VALUES (v_sub_pr, 991101, pg_temp.p(15), 'Main.java', '// ok', false, 5);
  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok1, 300) = 'already_complete',
    'completed PR submission with files returns already_complete on redelivery'
  );

  -- Reingest lease on a completed submission records prior_ingestion_pending=false so releasing
  -- before destructive mutation restores ingestion_pending=false, while releasing without restore keeps true.
  v_status := public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok1, 300, true, 180);
  PERFORM pg_temp.ok(
    v_status = 'claimed'
    AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_pr) = true,
    'reingest lease flips completed submission to ingestion_pending=true'
  );
  v_ok := public.release_pr_submission_ingestion_lease(v_sub_pr, v_tok1, true);
  PERFORM pg_temp.ok(
    v_ok = true AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_pr) = false,
    'releasing reingest lease with p_restore_prior_pending=true restores completed state'
  );

  -- Reingest lease released after mutation (p_restore_prior_pending=false) keeps ingestion_pending=true.
  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok1, 300, true, 180) = 'claimed',
    'reingest lease can be claimed again on completed submission'
  );
  v_ok := public.release_pr_submission_ingestion_lease(v_sub_pr, v_tok1, false);
  PERFORM pg_temp.ok(
    v_ok = true AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_pr) = true,
    'releasing reingest lease with p_restore_prior_pending=false leaves ingestion_pending=true'
  );

  -- Atomic delete_rejected_submission_with_lease verifies lease ownership and removes lease + submission together.
  PERFORM pg_temp.ok(
    public.claim_pr_submission_ingestion_lease(v_sub_pr, v_tok1, 300) = 'claimed',
    'worker claims lease before rejected-submission deletion'
  );
  BEGIN
    PERFORM public.delete_rejected_submission_with_lease(v_sub_pr, v_tok2);
    RAISE EXCEPTION 'delete_rejected_submission_with_lease should fail for wrong lease token';
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.ok(
      SQLERRM LIKE '%Lost ingestion lease%',
      'delete_rejected_submission_with_lease rejects non-owner lease token'
    );
  END;
  v_ok := public.delete_rejected_submission_with_lease(v_sub_pr, v_tok1);
  PERFORM pg_temp.ok(
    v_ok = true
    AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE id = v_sub_pr)
    AND NOT EXISTS (SELECT 1 FROM public.pr_submission_ingestion_leases WHERE submission_id = v_sub_pr),
    'delete_rejected_submission_with_lease atomically deletes lease and rejected submission'
  );

  -- Deferred activation: create_submission_with_ingestion_lease keeps a pending resubmission
  -- inactive so rejecting it (or crashing/retrying) never displaces the prior active submission
  -- or reopens/unreleases completed grades; completing the lease with p_activate_if_latest=true
  -- promotes an accepted submission atomically.
  DECLARE
    v_rubric_main bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_main');
    v_sub_orig bigint;
    v_sub_newer_inactive bigint;
    v_sub_rejected bigint;
    v_sub_accepted bigint;
    v_sr_orig bigint;
    v_ra_id bigint;
    v_repo_id bigint;
  BEGIN
    INSERT INTO public.repositories (assignment_id, class_id, profile_id, repository, synced_handout_sha, synced_repo_sha)
    VALUES (v_a_main, 991101, pg_temp.p(15), 'org/resub-repo', 'handoutsha', 'handoutsha')
    RETURNING id INTO v_repo_id;

    INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number, run_attempt, is_active, ingestion_pending)
    VALUES (v_a_main, 991101, pg_temp.p(15), 'org/resub-repo', v_repo_id, 'origsha1', 10, 1, true, false)
    RETURNING id INTO v_sub_orig;

    -- Newer completed submission that an instructor deactivated to keep v_sub_orig active
    INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number, run_attempt, is_active, ingestion_pending)
    VALUES (v_a_main, 991101, pg_temp.p(15), 'org/resub-repo', v_repo_id, 'newerinactivesha', 11, 1, true, false)
    RETURNING id INTO v_sub_newer_inactive;
    UPDATE public.submissions SET is_active = false WHERE id = v_sub_newer_inactive;
    UPDATE public.submissions SET is_active = true WHERE id = v_sub_orig;

    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;

    SELECT id INTO v_sr_orig
    FROM public.submission_reviews
    WHERE submission_id = v_sub_orig AND rubric_id = v_rubric_main
    LIMIT 1;
    IF v_sr_orig IS NULL THEN
      INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
      VALUES (v_sub_orig, v_rubric_main, 991101, 'Grading', 0, 0, 0)
      RETURNING id INTO v_sr_orig;
    END IF;

    -- Complete and release the grading review on v_sub_orig
    UPDATE public.submission_reviews
    SET completed_at = now() - interval '1 hour',
        completed_by = pg_temp.p(1),
        released = true
    WHERE id = v_sr_orig;

    INSERT INTO public.review_assignments (
      class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date, completed_at, completed_by
    ) VALUES (
      991101, v_a_main, v_sub_orig, v_sr_orig, v_rubric_main, pg_temp.p(2), now() + interval '2 days', now() - interval '1 hour', pg_temp.p(1)
    )
    RETURNING id INTO v_ra_id;

    -- Create pending resubmission via create_submission_with_ingestion_lease (deferred activation)
    v_sub_rejected := public.create_submission_with_ingestion_lease(
      v_a_main, 991101, 'org/resub-repo', v_repo_id, 'resubsha2', 14, 1, v_tok1, pg_temp.p(15), NULL, NULL, false
    );

    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;

    PERFORM pg_temp.ok(
      (SELECT is_active FROM public.submissions WHERE id = v_sub_rejected) = false
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_orig) = true
      AND (SELECT released FROM public.submission_reviews WHERE id = v_sr_orig) = true
      AND (SELECT completed_at IS NOT NULL FROM public.review_assignments WHERE id = v_ra_id) = true,
      'create_submission_with_ingestion_lease defers activation without displacing active submission or unreleasing completed grade'
    );

    v_ok := public.delete_rejected_submission_with_lease(v_sub_rejected, v_tok1);
    PERFORM pg_temp.ok(
      v_ok = true
      AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE id = v_sub_rejected)
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_orig) = true
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_newer_inactive) = false
      AND (SELECT submission_id FROM public.review_assignments WHERE id = v_ra_id) = v_sub_orig
      AND (SELECT completed_at IS NOT NULL FROM public.review_assignments WHERE id = v_ra_id) = true
      AND (SELECT released FROM public.submission_reviews WHERE id = v_sr_orig) = true,
      'delete_rejected_submission_with_lease leaves prior active submission, completed review, and released grade intact'
    );

    -- Accepted deferred submission activates cleanly on complete_pr_submission_ingestion_lease(..., true)
    v_sub_accepted := public.create_submission_with_ingestion_lease(
      v_a_main, 991101, 'org/resub-repo', v_repo_id, 'acceptedsha3', 15, 1, v_tok2, pg_temp.p(15), NULL, NULL, false
    );
    v_ok := public.complete_pr_submission_ingestion_lease(v_sub_accepted, v_tok2, true);
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    PERFORM pg_temp.ok(
      v_ok = true
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_accepted) = true
      AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_accepted) = false
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_orig) = false
      AND (SELECT submission_id FROM public.review_assignments WHERE id = v_ra_id) = v_sub_accepted,
      'complete_pr_submission_ingestion_lease activates accepted deferred submission and migrates reviews'
    );

    -- Reset v_ra_id to incomplete on active v_sub_accepted for the extension-move test below
    UPDATE public.review_assignments
    SET completed_at = NULL, completed_by = NULL
    WHERE id = v_ra_id;

    -- set_pr_state must atomically preserve terminal 'merged' state against delayed 'open' updates
    DECLARE
      v_sub_merged bigint;
    BEGIN
      INSERT INTO public.submissions (
        assignment_id, class_id, profile_id, repository, sha, head_sha, pr_number, pr_state,
        run_number, run_attempt, is_active, is_not_graded, submitted_via, ingestion_pending
      ) VALUES (
        v_a_main, 991101, pg_temp.p(15), 'org/upstream', 'mergedsha', 'mergedsha', 77, 'merged',
        0, 99, false, true, 'pr', false
      )
      RETURNING id INTO v_sub_merged;

      PERFORM public.set_pr_state(v_a_main, 'org/upstream', 77, 'open');
      PERFORM pg_temp.ok(
        (SELECT pr_state FROM public.submissions WHERE id = v_sub_merged) = 'merged',
        'set_pr_state atomically preserves terminal merged state'
      );
    END;

    -- Moving an existing positive extension to a different student invalidates the policy
    -- and extends the new recipient's auto-assigned review due date.
    DECLARE
      v_ext_id bigint;
      v_seq_before bigint;
      v_ra_due_before timestamptz;
      v_ra_due_after timestamptz;
    BEGIN
      INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id)
      VALUES (v_ra_id, 991101)
      ON CONFLICT DO NOTHING;

      UPDATE public.assignment_grading_policies
      SET next_check_at = now() + interval '1 day'
      WHERE assignment_id = v_a_main;

      SELECT due_date INTO v_ra_due_before FROM public.review_assignments WHERE id = v_ra_id;

      INSERT INTO public.assignment_due_date_exceptions (
        class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id
      ) VALUES (
        991101, v_a_main, pg_temp.p(11), 240, 0, 0, pg_temp.p(1)
      )
      RETURNING id INTO v_ext_id;

      SELECT invalidation_seq INTO v_seq_before
      FROM public.assignment_grading_policies
      WHERE assignment_id = v_a_main;

      UPDATE public.assignment_due_date_exceptions
      SET student_id = pg_temp.p(15)
      WHERE id = v_ext_id;

      SELECT due_date INTO v_ra_due_after FROM public.review_assignments WHERE id = v_ra_id;
      PERFORM pg_temp.ok(
        (SELECT invalidation_seq FROM public.assignment_grading_policies WHERE assignment_id = v_a_main) > v_seq_before
        AND (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_main) IS NULL
        AND v_ra_due_after > v_ra_due_before,
        'moving an extension to another student invalidates policy and extends the new recipient review due date'
      );
    END;

    -- Re-ingesting a previously completed inactive submission (activate_on_ingestion_complete = false)
    -- must preserve manual active selection even after a stale lease reclaim and completion with p_activate_if_latest = true.
    DECLARE
      v_reclaim_tok1 uuid := gen_random_uuid();
      v_reclaim_tok2 uuid := gen_random_uuid();
      v_reclaim_status text;
      v_reclaim_ok boolean;
    BEGIN
      -- v_sub_orig is currently inactive and previously completed (activate_on_ingestion_complete = false)
      v_reclaim_status := public.claim_pr_submission_ingestion_lease(v_sub_orig, v_reclaim_tok1, 900, true, 3600);
      PERFORM pg_temp.ok(v_reclaim_status = 'claimed', 're-ingest claims lease on completed inactive submission');

      UPDATE public.pr_submission_ingestion_leases
      SET leased_at = now() - interval '20 minutes'
      WHERE submission_id = v_sub_orig;

      v_reclaim_status := public.claim_pr_submission_ingestion_lease(v_sub_orig, v_reclaim_tok2, 60, true, 3600);
      PERFORM pg_temp.ok(v_reclaim_status = 'reclaimed', 'stale re-ingest lease can be reclaimed');

      v_reclaim_ok := public.complete_pr_submission_ingestion_lease(v_sub_orig, v_reclaim_tok2, true);
      PERFORM pg_temp.ok(
        v_reclaim_ok = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_orig) = false
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_accepted) = true
        AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_orig) = false,
        'stale lease reclaim on previously completed inactive submission does not override manual active selection'
      );
    END;

    -- Explicit PR reconfirmation after due date must be rejected for students without flipping submission_pr_links,
    -- while staff may still explicitly reconfirm after the due date.
    DECLARE
      v_a_pr bigint;
      v_srs_pr bigint;
      v_pr_sub1 bigint;
      v_pr_sub2 bigint;
      v_pr_res bigint;
      v_rejected_after_due boolean := false;
    BEGIN
      INSERT INTO public.assignment_self_review_settings (class_id)
      VALUES (991101)
      RETURNING id INTO v_srs_pr;

      INSERT INTO public.assignments (
        class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
        group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
        skip_repo_setup, submission_mode, pr_identification
      ) VALUES (
        991101, 'PR Confirm Due Test', 'pr-confirm-due-test', 'desc',
        now() - interval '5 days', now() + interval '1 day', 100, 0,
        'individual', v_srs_pr, 0, true,
        true, 'pr', 'manual'
      )
      RETURNING id INTO v_a_pr;

      v_pr_sub1 := public.ingest_pr_submission(
        v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false
      );
      -- Complete file ingestion on PR 101 before switching to PR 102
      UPDATE public.submissions SET ingestion_pending = false WHERE id = v_pr_sub1;

      -- Confirming PR 102 while PR 101 is active defers activation until PR 102 file sync completes
      v_pr_sub2 := public.ingest_pr_submission(
        v_a_pr, 'org/pr-due-repo', 102, 'base2', 'head2', 'open', pg_temp.p(15), NULL, false, true, false
      );
      PERFORM pg_temp.ok(
        v_pr_sub1 IS NOT NULL AND v_pr_sub2 IS NOT NULL
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = false
        AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub2) = true
        AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 102) = true
        AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 101) = false,
        'confirming new PR 102 while PR 101 is active defers activation until file sync completes'
      );

      -- Complete file sync for PR 102 -> PR 102 becomes active
      DECLARE
        v_pr2_tok uuid := gen_random_uuid();
        v_pr2_claim text;
        v_pr2_done boolean;
      BEGIN
        v_pr2_claim := public.claim_pr_submission_ingestion_lease(v_pr_sub2, v_pr2_tok);
        v_pr2_done := public.complete_pr_submission_ingestion_lease(v_pr_sub2, v_pr2_tok, true);
        PERFORM pg_temp.ok(
          v_pr2_claim = 'claimed' AND v_pr2_done = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = false
          AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_sub2) = false,
          'PR 102 activates atomically once file ingestion lease completes'
        );
      END;

      -- Reconfirming an existing pending PR (e.g. PR 101 whose prior sync failed) must also defer
      -- activation until file sync succeeds, even though PR 101 has a lower ordinal than PR 102.
      UPDATE public.submissions SET ingestion_pending = true WHERE id = v_pr_sub1;
      v_pr_res := public.ingest_pr_submission(
        v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false
      );
      PERFORM pg_temp.ok(
        v_pr_res = v_pr_sub1
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = false
        AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1) = true,
        'reconfirming pending PR 101 keeps active PR 102 intact until PR 101 file sync succeeds'
      );
      DECLARE
        v_pr1_tok uuid := gen_random_uuid();
        v_pr1_claim text;
        v_pr1_done boolean;
      BEGIN
        v_pr1_claim := public.claim_pr_submission_ingestion_lease(v_pr_sub1, v_pr1_tok);
        v_pr1_done := public.complete_pr_submission_ingestion_lease(v_pr_sub1, v_pr1_tok, true);
        PERFORM pg_temp.ok(
          v_pr1_claim = 'claimed' AND v_pr1_done = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = false,
          'completing pending PR 101 file sync activates PR 101 even with lower ordinal than PR 102'
        );
      END;

      -- Switch back to completed PR 102 (instant activation since PR 102 is already synced)
      v_pr_res := public.ingest_pr_submission(
        v_a_pr, 'org/pr-due-repo', 102, 'base2', 'head2', 'open', pg_temp.p(15), NULL, false, true, false
      );
      PERFORM pg_temp.ok(
        v_pr_res = v_pr_sub2
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = false,
        'reconfirming already-synced PR 102 activates immediately'
      );

      -- Move due date into the past so student switching back to inactive PR 101 is blocked
      UPDATE public.assignments SET due_date = now() - interval '1 hour' WHERE id = v_a_pr;

      BEGIN
        PERFORM public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false
        );
      EXCEPTION WHEN check_violation THEN
        v_rejected_after_due := true;
      END;

      PERFORM pg_temp.ok(
        v_rejected_after_due = true
        AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 102) = true
        AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 101) = false
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = false,
        'student PR reconfirmation after due date fails atomically without flipping confirmed link'
      );

      -- Group PR confirmation honors member-specific due date extension even though p_profile_id is NULL
      DECLARE
        v_grp_pr bigint;
        v_g_sub1 bigint;
        v_g_sub2 bigint;
        v_g_res bigint;
      BEGIN
        INSERT INTO public.assignment_groups (class_id, assignment_id, name)
        VALUES (991101, v_a_pr, 'pr-due-group')
        RETURNING id INTO v_grp_pr;

        INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
        VALUES (991101, v_a_pr, v_grp_pr, pg_temp.p(11), pg_temp.p(1));

        -- Assignment due_date is 1 hour in the past, but group member p(11) has a +24h extension
        INSERT INTO public.assignment_due_date_exceptions (
          class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id
        ) VALUES (
          991101, v_a_pr, pg_temp.p(11), 24, 0, 0, pg_temp.p(1)
        );

        v_g_sub1 := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 201, 'gbase1', 'ghead1', 'open', NULL, v_grp_pr, false, true, false
        );
        UPDATE public.submissions SET ingestion_pending = false WHERE id = v_g_sub1;
        v_g_sub2 := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 202, 'gbase2', 'ghead2', 'open', NULL, v_grp_pr, false, true, false
        );
        -- Complete g_sub2 so it becomes active, then confirm switching back to g_sub1 succeeds under member extension
        DECLARE
          v_g2_tok uuid := gen_random_uuid();
          v_g2_claim text;
          v_g2_done boolean;
        BEGIN
          v_g2_claim := public.claim_pr_submission_ingestion_lease(v_g_sub2, v_g2_tok);
          v_g2_done := public.complete_pr_submission_ingestion_lease(v_g_sub2, v_g2_tok, true);
        END;
        v_g_res := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 201, 'gbase1', 'ghead1', 'open', NULL, v_grp_pr, false, true, false
        );
        PERFORM pg_temp.ok(
          v_g_res = v_g_sub1
          AND (SELECT is_active FROM public.submissions WHERE id = v_g_sub1) = true,
          'group PR confirmation honors member-specific due date extension when base due date has passed'
        );
      END;

      -- Staff reconfirmation after due date succeeds
      v_pr_res := public.ingest_pr_submission(
        v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, true
      );
      PERFORM pg_temp.ok(
        v_pr_res = v_pr_sub1
        AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 101) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub2) = false,
        'staff PR reconfirmation after due date succeeds and switches active submission'
      );

      -- Student switching to an unconfirmed candidate PR with a previously UNSEEN head after due date
      -- must also be rejected atomically without flipping submission_pr_links or deactivating PR 101.
      v_rejected_after_due := false;
      BEGIN
        PERFORM public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 103, 'base3', 'unseen-head-3', 'open', pg_temp.p(15), NULL, false, true, false
        );
      EXCEPTION WHEN check_violation THEN
        v_rejected_after_due := true;
      END;

      PERFORM pg_temp.ok(
        v_rejected_after_due = true
        AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 101) = true
        AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE assignment_id = v_a_pr AND pr_number = 103)
        AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true,
        'student PR confirmation for unseen head after due date fails atomically without flipping confirmed link'
      );

      -- Distinguish PR head rollback (A -> B -> force-push back to A) from concurrent push on same PR,
      -- including when webhook pushes defer activation and when the rolled-back head is still pending.
      DECLARE
        v_pr_sub1_b bigint;
        v_pr_b_tok uuid := gen_random_uuid();
        v_pr_b_claim text;
        v_pr_b_done boolean;
        v_rollback_res bigint;
        v_concurrent_res bigint;
        v_rb_tok uuid := gen_random_uuid();
        v_rb_claim text;
        v_rb_done boolean;
      BEGIN
        UPDATE public.assignments SET due_date = now() + interval '1 day' WHERE id = v_a_pr;
        -- Webhook push of newer commit B onto confirmed PR 101 while valid v_pr_sub1 is active
        -- must defer activation until B's file sync completes!
        v_pr_sub1_b := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1-b', 'open', pg_temp.p(15), NULL, false, false, false
        );
        PERFORM pg_temp.ok(
          (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1_b) = false
          AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1_b) = true,
          'webhook push onto confirmed PR defers activation while valid prior submission remains active'
        );

        -- A stale confirmation that observed v_pr_sub1 BEFORE webhook push B arrived must NOT clear
        -- B's activate_on_ingestion_complete flag, and must return B!
        v_concurrent_res := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false, v_pr_sub1
        );
        PERFORM pg_temp.ok(
          v_concurrent_res = v_pr_sub1_b
          AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1_b) = true,
          'stale confirmation preserves concurrent deferred webhook push B and its activate_on_ingestion_complete flag'
        );

        -- Confirming the latest deferred head B itself (with expected = B while A is active) must
        -- return B (not falsely fall back to A)!
        v_concurrent_res := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1-b', 'open', pg_temp.p(15), NULL, false, true, false, v_pr_sub1_b
        );
        PERFORM pg_temp.ok(
          v_concurrent_res = v_pr_sub1_b
          AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1_b) = true,
          'confirming latest deferred head B with expected = B returns B instead of falling back to active A'
        );

        -- Push C arrives while B is still pending; when C syncs and activates, B's superseded
        -- activate_on_ingestion_complete flag is cleared so the UI stops showing B as pending.
        DECLARE
          v_pr_sub1_c bigint;
          v_pr_c_tok uuid := gen_random_uuid();
          v_pr_c_claim text;
          v_pr_c_done boolean;
        BEGIN
          v_pr_sub1_c := public.ingest_pr_submission(
            v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1-c', 'open', pg_temp.p(15), NULL, false, false, false
          );
          v_pr_c_claim := public.claim_pr_submission_ingestion_lease(v_pr_sub1_c, v_pr_c_tok);
          v_pr_c_done := public.complete_pr_submission_ingestion_lease(v_pr_sub1_c, v_pr_c_tok, true);
          PERFORM pg_temp.ok(
            v_pr_c_claim = 'claimed' AND v_pr_c_done = true
            AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1_c) = true
            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1_b) = false,
            'promoting newer push C clears superseded deferred activation flag on failed earlier push B'
          );

          -- Now test rollback from active C back to pending head1
          v_pr_sub1_b := v_pr_sub1_c;
        END;

        -- Concurrent push: caller started when v_pr_sub1 was active, C became active in flight -> returns C without demoting
        v_concurrent_res := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false, v_pr_sub1
        );
        PERFORM pg_temp.ok(
          v_concurrent_res = v_pr_sub1_b
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1_b) = true,
          'concurrent push on same PR is preserved when expected active submission differs'
        );

        -- Intentional force-push rollback to a PENDING earlier head: caller observed v_pr_sub1_b active
        -- before fetching head1 from GitHub -> defers activation, then promotes head1 upon lease completion!
        UPDATE public.submissions SET ingestion_pending = true WHERE id = v_pr_sub1;
        v_rollback_res := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false, v_pr_sub1_b
        );
        PERFORM pg_temp.ok(
          v_rollback_res = v_pr_sub1
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1_b) = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = false
          AND (SELECT activation_expected_active_submission_id FROM public.submissions WHERE id = v_pr_sub1) = v_pr_sub1_b,
          'force-push rollback to pending earlier head defers activation and records expected active submission'
        );
        v_rb_claim := public.claim_pr_submission_ingestion_lease(v_pr_sub1, v_rb_tok);
        v_rb_done := public.complete_pr_submission_ingestion_lease(v_pr_sub1, v_rb_tok, true);
        PERFORM pg_temp.ok(
          v_rb_claim = 'claimed' AND v_rb_done = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1_b) = false
          AND (SELECT activation_expected_active_submission_id FROM public.submissions WHERE id = v_pr_sub1) IS NULL,
          'completing deferred rollback lease activates rolled-back earlier head even with lower ordinal'
        );

        -- p_require_already_confirmed = true must NEVER reconfirm an unconfirmed PR link (e.g.
        -- webhook rollback reconcile racing with the student switching to another PR).
        v_concurrent_res := public.ingest_pr_submission(
          v_a_pr, 'org/pr-due-repo', 102, 'base2', 'head2', 'open', pg_temp.p(15), NULL, false, true, false, v_pr_sub1, true
        );
        PERFORM pg_temp.ok(
          v_concurrent_res IS NULL
          AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 101) = true
          AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_pr AND pr_number = 102) = false
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true,
          'webhook rollback reconcile with p_require_already_confirmed=true never reconfirms a superseded PR link'
        );

        -- Post-deadline force-push back to ALREADY-ACTIVE head A while an on-time deferred push D
        -- is still pending must be rejected so students cannot cancel an on-time deferred push after deadline.
        DECLARE
          v_pr_sub1_d bigint;
          v_cancel_blocked boolean := false;
        BEGIN
          v_pr_sub1_d := public.ingest_pr_submission(
            v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1-d', 'open', pg_temp.p(15), NULL, false, false, false
          );
          PERFORM pg_temp.ok(
            (SELECT is_active FROM public.submissions WHERE id = v_pr_sub1) = true
            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1_d) = true,
            'on-time deferred push D created while A is active'
          );

          UPDATE public.assignments SET due_date = now() - interval '1 hour' WHERE id = v_a_pr;

          BEGIN
            PERFORM public.ingest_pr_submission(
              v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false, v_pr_sub1_d, true, now(), true
            );
          EXCEPTION WHEN check_violation THEN
            v_cancel_blocked := true;
          END;

          PERFORM pg_temp.ok(
            v_cancel_blocked = true
            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_sub1_d) = true,
            'post-deadline rollback to already-active A cannot cancel competing on-time deferred push D'
          );

          -- Post-deadline new webhook push (unseen head) must also be rejected, while an on-time
          -- push delivered late (p_pr_updated_at <= due_date) is still accepted.
          DECLARE
            v_post_due_new_blocked boolean := false;
            v_delayed_ontime_id bigint;
          BEGIN
            BEGIN
              PERFORM public.ingest_pr_submission(
                v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1-late', 'open', pg_temp.p(15), NULL, false, false, false, NULL, false, now()
              );
            EXCEPTION WHEN check_violation THEN
              v_post_due_new_blocked := true;
            END;
            PERFORM pg_temp.ok(
              v_post_due_new_blocked = true
              AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE assignment_id = v_a_pr AND head_sha = 'head1-late'),
              'post-deadline webhook push for unseen PR head is rejected'
            );

            v_delayed_ontime_id := public.ingest_pr_submission(
              v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1-ontime-delayed', 'open', pg_temp.p(15), NULL, false, false, false, v_pr_sub1_d, false, now() - interval '2 hours', true
            );
            PERFORM pg_temp.ok(
              v_delayed_ontime_id IS NOT NULL,
              'delayed delivery of an on-time PR push (p_pr_updated_at <= due_date) is still accepted'
            );

            -- Delayed delivery of an ON-TIME webhook rollback (p_require_already_confirmed=true,
            -- p_pr_updated_at <= due_date) must succeed even when delivered after due_date.
            DECLARE
              v_delayed_rb_id bigint;
            BEGIN
              v_delayed_rb_id := public.ingest_pr_submission(
                v_a_pr, 'org/pr-due-repo', 101, 'base1', 'head1', 'open', pg_temp.p(15), NULL, false, true, false, v_delayed_ontime_id, true, now() - interval '2 hours', true
              );
              PERFORM pg_temp.ok(
                v_delayed_rb_id = v_pr_sub1
                AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_delayed_ontime_id) = false,
                'delayed delivery of an on-time webhook rollback honors p_pr_updated_at'
              );
            END;
          END;

          -- Overlapping initial pending pushes A then B:
          --  1. If A syncs while B fails, A promotes to active while B stays retryable.
          --  2. If an already-active newer push C completes while an older push fails, older pending
          --     activate_on_ingestion_complete flags are cleared so UI does not show stale pending.
          DECLARE
            v_ov_a bigint;
            v_ov_b bigint;
            v_ov_c bigint;
            v_ov_d bigint;
            v_ov_tok uuid := gen_random_uuid();
            v_ov_tok_d uuid := gen_random_uuid();
            v_ov_claim text;
            v_ov_done boolean;
          BEGIN
            UPDATE public.assignments SET due_date = now() + interval '1 day' WHERE id = v_a_pr;
            v_ov_a := public.ingest_pr_submission(
              v_a_pr, 'org/pr-due-repo', 301, 'obase', 'ohead-a', 'open', pg_temp.p(9), NULL, true, false, false
            );
            v_ov_b := public.ingest_pr_submission(
              v_a_pr, 'org/pr-due-repo', 301, 'obase', 'ohead-b', 'open', pg_temp.p(9), NULL, true, false, false
            );
            PERFORM pg_temp.ok(
              (SELECT is_active FROM public.submissions WHERE id = v_ov_b) = true
              AND (SELECT is_active FROM public.submissions WHERE id = v_ov_a) = false
              AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_ov_a) = true,
              'overlapping pending push B leaves earlier pending push A eligible to promote if B fails'
            );

            v_ov_claim := public.claim_pr_submission_ingestion_lease(v_ov_a, v_ov_tok);
            v_ov_done := public.complete_pr_submission_ingestion_lease(v_ov_a, v_ov_tok, true);
            PERFORM pg_temp.ok(
              v_ov_claim = 'claimed' AND v_ov_done = true
              AND (SELECT is_active FROM public.submissions WHERE id = v_ov_a) = true
              AND (SELECT is_active FROM public.submissions WHERE id = v_ov_b) = false
              AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_ov_b) = true,
              'synced earlier push A promotes over failed pending push B while B remains retryable'
            );

            -- On a fresh PR (student p(13) individual on PR #302), overlapping pending C then D
            -- where already-active D completes first must clear C's stale activate_on_ingestion_complete flag!
            v_ov_c := public.ingest_pr_submission(
              v_a_pr, 'org/pr-due-repo', 302, 'obase2', 'ohead-c', 'open', pg_temp.p(13), NULL, true, false, false
            );
            v_ov_d := public.ingest_pr_submission(
              v_a_pr, 'org/pr-due-repo', 302, 'obase2', 'ohead-d', 'open', pg_temp.p(13), NULL, true, false, false
            );
            v_ov_claim := public.claim_pr_submission_ingestion_lease(v_ov_d, v_ov_tok_d);
            v_ov_done := public.complete_pr_submission_ingestion_lease(v_ov_d, v_ov_tok_d, true);
            PERFORM pg_temp.ok(
              v_ov_claim = 'claimed' AND v_ov_done = true
              AND (SELECT is_active FROM public.submissions WHERE id = v_ov_d) = true
              AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_ov_c) = false,
              'completing already-active PR push D clears superseded pending push C activate_on_ingestion_complete flag'
            );

            -- Out-of-order delayed webhook for an earlier unseen head E (updated_at < D's updated_at)
            -- must NOT activate or displace newer head D!
            DECLARE
              v_ov_e bigint;
              v_ov_tok_e uuid := gen_random_uuid();
              v_ov_e_claim text;
              v_ov_e_done boolean;
            BEGIN
              UPDATE public.submissions
              SET last_pr_event_updated_at = now() - interval '10 minutes'
              WHERE id = v_ov_d;

              v_ov_e := public.ingest_pr_submission(
                v_a_pr, 'org/pr-due-repo', 302, 'obase2', 'ohead-e-older', 'open', pg_temp.p(13), NULL, true, false, false, NULL, false, now() - interval '20 minutes'
              );
              v_ov_e_claim := public.claim_pr_submission_ingestion_lease(v_ov_e, v_ov_tok_e);
              v_ov_e_done := public.complete_pr_submission_ingestion_lease(v_ov_e, v_ov_tok_e, true);
              PERFORM pg_temp.ok(
                v_ov_e IS NOT NULL AND v_ov_e_claim = 'claimed' AND v_ov_e_done = true
                AND (SELECT is_active FROM public.submissions WHERE id = v_ov_d) = true
                AND (SELECT is_active FROM public.submissions WHERE id = v_ov_e) = false,
                'out-of-order delayed webhook for earlier unseen PR head never replaces newer head'
              );

              -- Equal-second unseen head WITHOUT live-head verification stays inactive too
              DECLARE
                v_same_sec_ts timestamptz;
                v_ov_f bigint;
                v_ov_tok_f uuid := gen_random_uuid();
                v_ov_f_claim text;
                v_ov_f_done boolean;
              BEGIN
                SELECT last_pr_event_updated_at INTO v_same_sec_ts FROM public.submissions WHERE id = v_ov_d;
                v_ov_f := public.ingest_pr_submission(
                  v_a_pr, 'org/pr-due-repo', 302, 'obase2', 'ohead-f-samesec', 'open', pg_temp.p(13), NULL, true, false, false, NULL, false, v_same_sec_ts, false
                );
                v_ov_f_claim := public.claim_pr_submission_ingestion_lease(v_ov_f, v_ov_tok_f);
                v_ov_f_done := public.complete_pr_submission_ingestion_lease(v_ov_f, v_ov_tok_f, true);
                PERFORM pg_temp.ok(
                  v_ov_f IS NOT NULL AND v_ov_f_claim = 'claimed' AND v_ov_f_done = true
                  AND (SELECT is_active FROM public.submissions WHERE id = v_ov_d) = true
                  AND (SELECT is_active FROM public.submissions WHERE id = v_ov_f) = false,
                  'equal-timestamp unverified unseen PR head never displaces existing head'
                );
              END;

              -- Intentional pending rollback: pending A -> pending B -> rollback to A sets
              -- A.activation_expected_active_submission_id = B; if B finishes syncing FIRST,
              -- B must NOT clear A's activate_on_ingestion_complete flag so A still promotes when synced!
              DECLARE
                v_rb_a bigint;
                v_rb_b bigint;
                v_rb_res bigint;
                v_rb_tok_b uuid := gen_random_uuid();
                v_rb_tok_a uuid := gen_random_uuid();
                v_rb_c text;
                v_rb_d boolean;
              BEGIN
                v_rb_a := public.ingest_pr_submission(
                  v_a_pr, 'org/pr-due-repo', 303, 'rbbase', 'rbhead-a', 'open', pg_temp.p(13), NULL, false, true, false
                );
                v_rb_b := public.ingest_pr_submission(
                  v_a_pr, 'org/pr-due-repo', 303, 'rbbase', 'rbhead-b', 'open', pg_temp.p(13), NULL, false, false, false
                );
                -- Roll back to pending A while pending B is active (expected = B)
                v_rb_res := public.ingest_pr_submission(
                  v_a_pr, 'org/pr-due-repo', 303, 'rbbase', 'rbhead-a', 'open', pg_temp.p(13), NULL, false, true, false, v_rb_b, true, now(), true
                );
                PERFORM pg_temp.ok(
                  v_rb_res = v_rb_a
                  AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_rb_a) = true
                  AND (SELECT activation_expected_active_submission_id FROM public.submissions WHERE id = v_rb_a) = v_rb_b,
                  'pending rollback A records expected active submission B'
                );

                -- B finishes syncing FIRST; A's deferred rollback flag must survive!
                v_rb_c := public.claim_pr_submission_ingestion_lease(v_rb_b, v_rb_tok_b);
                v_rb_d := public.complete_pr_submission_ingestion_lease(v_rb_b, v_rb_tok_b, true);
                PERFORM pg_temp.ok(
                  v_rb_c = 'claimed' AND v_rb_d = true
                  AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_rb_a) = true,
                  'B finishing first preserves intentional pending rollback A targeting B'
                );

                -- A finishes syncing SECOND and cleanly replaces B!
                v_rb_c := public.claim_pr_submission_ingestion_lease(v_rb_a, v_rb_tok_a);
                v_rb_d := public.complete_pr_submission_ingestion_lease(v_rb_a, v_rb_tok_a, true);
                PERFORM pg_temp.ok(
                  v_rb_c = 'claimed' AND v_rb_d = true
                  AND (SELECT is_active FROM public.submissions WHERE id = v_rb_a) = true
                  AND (SELECT is_active FROM public.submissions WHERE id = v_rb_b) = false,
                  'pending rollback A promotes over B once A finishes syncing'
                );
              END;
            END;

            -- Unarchiving a previously archived assignment reconciles any legacy fileless PR
            -- submissions back to ingestion_pending = true.
            DECLARE
              v_a_arch bigint;
              v_srs_arch bigint;
              v_sub_arch bigint;
            BEGIN
              INSERT INTO public.assignment_self_review_settings (class_id)
              VALUES (991101)
              RETURNING id INTO v_srs_arch;

              INSERT INTO public.assignments (
                class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                skip_repo_setup, submission_mode, archived_at
              ) VALUES (
                991101, 'Archived PR Test', 'archived-pr-test', 'desc',
                now() - interval '10 days', now() - interval '5 days', 100, 0,
                'individual', v_srs_arch, 0, true,
                true, 'pr', now() - interval '2 days'
              )
              RETURNING id INTO v_a_arch;

              INSERT INTO public.submissions (
                assignment_id, class_id, profile_id, repository, sha, head_sha, pr_number,
                run_number, run_attempt, is_active, is_not_graded, submitted_via, ingestion_pending
              ) VALUES (
                v_a_arch, 991101, pg_temp.p(13), 'org/arch-repo', 'archsha', 'archsha', 9,
                0, 1, true, false, 'pr', false
              )
              RETURNING id INTO v_sub_arch;

              UPDATE public.assignments SET archived_at = NULL WHERE id = v_a_arch;

              PERFORM pg_temp.ok(
                (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_arch) = true,
                'unarchiving an assignment reconciles legacy fileless PR submissions to ingestion_pending=true'
              );
            END;

            -- Initial manual PR confirmation after deadline succeeds when candidate head was pushed
            -- on time, even if later PR comments advanced pull_request.updated_at past the deadline.
            DECLARE
              v_a_manual_pr bigint;
              v_srs_mpr bigint;
              v_cand_res bigint;
              v_conf_res bigint;
            BEGIN
              INSERT INTO public.assignment_self_review_settings (class_id)
              VALUES (991101)
              RETURNING id INTO v_srs_mpr;

              INSERT INTO public.assignments (
                class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                skip_repo_setup, submission_mode, pr_identification
              ) VALUES (
                991101, 'PR Manual Comment Due Test', 'pr-manual-comment-due', 'desc',
                now() - interval '5 days', now() - interval '1 hour', 100, 0,
                'individual', v_srs_mpr, 0, true,
                true, 'pr', 'manual'
              )
              RETURNING id INTO v_a_manual_pr;

              -- Candidate link recorded with on-time head push (2 hours ago, before due date)
              v_cand_res := public.ingest_pr_submission(
                v_a_manual_pr, 'org/manual-repo', 401, 'mbase', 'mhead-ontime', 'open', pg_temp.p(13), NULL, false, false, false, NULL, false, now() - interval '2 hours'
              );
              PERFORM pg_temp.ok(v_cand_res IS NULL, 'unconfirmed manual PR records candidate link without ingesting');

              -- Student confirms after deadline with pull_request.updated_at bumped by a later PR comment (now())
              v_conf_res := public.ingest_pr_submission(
                v_a_manual_pr, 'org/manual-repo', 401, 'mbase', 'mhead-ontime', 'open', pg_temp.p(13), NULL, false, true, false, NULL, false, now()
              );
              PERFORM pg_temp.ok(
                v_conf_res IS NOT NULL
                AND (SELECT is_active FROM public.submissions WHERE id = v_conf_res) = true,
                'initial manual PR confirmation uses recorded head push timestamp instead of later comment activity'
              );
            END;

            -- Automatic late tokens on PR submissions (require_tokens_before_due_date = false),
            -- early-finalization protection, same-second needs_live_head_reconciliation lifecycle,
            -- and merge-base preservation when compare falls back to the advancing base tip.
            DECLARE
              v_a_autolatetok bigint;
              v_srs_alt bigint;
              v_prev_class_tokens integer;
              v_alt_sub1 bigint;
              v_alt_sub2 bigint;
              v_alt_same_sec_a bigint;
              v_alt_same_sec_b bigint;
              v_alt_ts timestamptz := now() + interval '1 hour';
              v_alt_finalized_blocked boolean := false;
            BEGIN
              SELECT late_tokens_per_student INTO v_prev_class_tokens FROM public.classes WHERE id = 991101;
              UPDATE public.classes SET late_tokens_per_student = 3 WHERE id = 991101;

              INSERT INTO public.assignment_self_review_settings (class_id)
              VALUES (991101)
              RETURNING id INTO v_srs_alt;

              INSERT INTO public.assignments (
                class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                skip_repo_setup, submission_mode, pr_identification
              ) VALUES (
                991101, 'PR Auto Late Tokens Test', 'pr-auto-late-tokens', 'desc',
                now() - interval '5 days', now() - interval '2 hours', 100, 0,
                'individual', v_srs_alt, 2, false,
                true, 'pr', 'base_branch'
              )
              RETURNING id INTO v_a_autolatetok;

              -- Late PR push (2 hours after due date) automatically spends 1 late token (+24h) and succeeds
              v_alt_sub1 := public.ingest_pr_submission(
                v_a_autolatetok, 'org/alt-repo', 501, 'merge-base-good', 'alt-head-1', 'open',
                pg_temp.p(9), NULL, true, false, false, NULL, false, now(), false, true
              );
              PERFORM pg_temp.ok(
                v_alt_sub1 IS NOT NULL
                AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_autolatetok AND student_id = pg_temp.p(9)) = 1
                AND (SELECT base_sha FROM public.submissions WHERE id = v_alt_sub1) = 'merge-base-good',
                'late PR submission auto-applies late token when require_tokens_before_due_date = false'
              );

              -- Re-confirming / reconciling with fallback base tip (p_base_sha_is_merge_base = false) preserves merge-base
              v_alt_sub2 := public.ingest_pr_submission(
                v_a_autolatetok, 'org/alt-repo', 501, 'advancing-base-tip', 'alt-head-1', 'open',
                pg_temp.p(9), NULL, false, true, false, v_alt_sub1, false, now(), true, false
              );
              PERFORM pg_temp.ok(
                v_alt_sub2 = v_alt_sub1
                AND (SELECT base_sha FROM public.submissions WHERE id = v_alt_sub1) = 'merge-base-good',
                'fallback base tip (p_base_sha_is_merge_base = false) preserves previously resolved merge-base'
              );

              -- Verified merge-base (p_base_sha_is_merge_base = true) CAN upgrade base_sha
              PERFORM public.ingest_pr_submission(
                v_a_autolatetok, 'org/alt-repo', 501, 'merge-base-better', 'alt-head-1', 'open',
                pg_temp.p(9), NULL, false, true, false, v_alt_sub1, false, now(), true, true
              );
              PERFORM pg_temp.ok(
                (SELECT base_sha FROM public.submissions WHERE id = v_alt_sub1) = 'merge-base-better'
                AND (SELECT base_sha_resolved FROM public.submissions WHERE id = v_alt_sub1) = true,
                'verified merge-base (p_base_sha_is_merge_base = true) updates base_sha and marks base_sha_resolved'
              );

              -- Same-second unverified push marks needs_live_head_reconciliation = true; manual submission_set_active clears it
              UPDATE public.submissions SET ingestion_pending = false WHERE id = v_alt_sub1;
              v_alt_same_sec_a := public.ingest_pr_submission(
                v_a_autolatetok, 'org/alt-repo', 501, 'mb1', 'alt-same-a', 'open',
                pg_temp.p(9), NULL, true, false, false, NULL, false, v_alt_ts, false, true
              );
              v_alt_same_sec_b := public.ingest_pr_submission(
                v_a_autolatetok, 'org/alt-repo', 501, 'mb2', 'alt-same-b', 'open',
                pg_temp.p(9), NULL, true, false, false, NULL, false, v_alt_ts, false, true
              );
              PERFORM pg_temp.ok(
                (SELECT needs_live_head_reconciliation FROM public.submissions WHERE id = v_alt_same_sec_b) = true
                AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_alt_same_sec_b) = false,
                'same-second unverified PR push sets needs_live_head_reconciliation = true for retry recovery'
              );

              PERFORM pg_temp.as_user(pg_temp.u('inst'));
              PERFORM public.submission_set_active(v_alt_sub1);
              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
              PERFORM pg_temp.ok(
                (SELECT needs_live_head_reconciliation FROM public.submissions WHERE id = v_alt_same_sec_b) = false,
                'manual submission_set_active clears needs_live_head_reconciliation on sibling PR rows'
              );

              -- Early finalization (negative exception) blocks automatic late tokens on PR pushes
              INSERT INTO public.assignment_due_date_exceptions (
                assignment_id, student_id, class_id, creator_id, hours, minutes, tokens_consumed, note
              ) VALUES (
                v_a_autolatetok, pg_temp.p(11), 991101, pg_temp.p(11), -24, 0, 0, 'Finalized early'
              );
              BEGIN
                PERFORM public.ingest_pr_submission(
                  v_a_autolatetok, 'org/alt-repo-fin', 502, 'mbfin', 'alt-fin-head', 'open',
                  pg_temp.p(11), NULL, true, false, false, NULL, false, now(), false, true
                );
              EXCEPTION WHEN check_violation THEN
                v_alt_finalized_blocked := true;
              END;
              PERFORM pg_temp.ok(
                v_alt_finalized_blocked = true
                AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_autolatetok AND student_id = pg_temp.p(11)) = 0,
                'early finalization blocks automatic late token spend on late PR submissions'
              );

              -- Gifted late tokens (negative tokens_consumed) in a zero-allotment class are honored,
              -- AND verified webhook synchronize rollbacks targeting an existing head SHA after the
              -- deadline also apply automatic late tokens.
              DECLARE
                v_a_gift_pr bigint;
                v_srs_gift bigint;
                v_gift_sub_a bigint;
                v_gift_sub_b bigint;
                v_gift_rb_res bigint;
                v_legacy_sub bigint;
                v_legacy_unverified bigint;
                v_legacy_verified bigint;
              BEGIN
                UPDATE public.classes SET late_tokens_per_student = 0 WHERE id = 991101;

                INSERT INTO public.assignment_self_review_settings (class_id)
                VALUES (991101)
                RETURNING id INTO v_srs_gift;

                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                  skip_repo_setup, submission_mode, pr_identification
                ) VALUES (
                  991101, 'PR Gift & Legacy Test', 'pr-gift-legacy', 'desc',
                  now() - interval '5 days', now() - interval '2 hours', 100, 0,
                  'individual', v_srs_gift, 2, false,
                  true, 'pr', 'base_branch'
                )
                RETURNING id INTO v_a_gift_pr;

                -- Gift 2 late tokens to p(13) in a zero-allotment class (late_tokens_per_student = 0)
                INSERT INTO public.assignment_due_date_exceptions (
                  assignment_id, student_id, class_id, creator_id, hours, minutes, tokens_consumed, note
                ) VALUES (
                  v_a_gift_pr, pg_temp.p(13), 991101, pg_temp.p(1), 0, 0, -2, 'Gifted late tokens'
                );

                -- On-time heads A and B pushed before deadline, then after deadline force-push back to A
                v_gift_sub_a := public.ingest_pr_submission(
                  v_a_gift_pr, 'org/gift-repo', 601, 'gbase', 'gift-head-a', 'open',
                  pg_temp.p(13), NULL, true, false, false, NULL, false, now() - interval '4 hours', false, true
                );
                UPDATE public.submissions SET ingestion_pending = false WHERE id = v_gift_sub_a;
                v_gift_sub_b := public.ingest_pr_submission(
                  v_a_gift_pr, 'org/gift-repo', 601, 'gbase', 'gift-head-b', 'open',
                  pg_temp.p(13), NULL, true, false, false, NULL, false, now() - interval '3 hours', false, true
                );
                UPDATE public.submissions SET is_active = false WHERE id = v_gift_sub_a;
                UPDATE public.submissions SET is_active = true, ingestion_pending = false, activate_on_ingestion_complete = false WHERE id = v_gift_sub_b;

                -- Verified webhook synchronize rollback to A after deadline auto-spends 1 gifted token
                v_gift_rb_res := public.ingest_pr_submission(
                  v_a_gift_pr, 'org/gift-repo', 601, 'gbase', 'gift-head-a', 'open',
                  pg_temp.p(13), NULL, false, true, false, v_gift_sub_b, true, now(), true, false
                );
                PERFORM pg_temp.ok(
                  v_gift_rb_res = v_gift_sub_a
                  AND (SELECT is_active FROM public.submissions WHERE id = v_gift_sub_a) = true
                  AND (SELECT is_active FROM public.submissions WHERE id = v_gift_sub_b) = false
                  AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_gift_pr AND student_id = pg_temp.p(13)) = -1,
                  'gifted late tokens in zero-allotment class cover verified post-deadline PR head rollback'
                );

                -- Legacy pre-migration PR row (last_pr_event_updated_at IS NULL): unverified delayed
                -- webhook must NOT auto-promote over it, while a verified live head DOES promote.
                UPDATE public.assignments SET due_date = now() + interval '2 days' WHERE id = v_a_gift_pr;
                v_legacy_sub := public.ingest_pr_submission(
                  v_a_gift_pr, 'org/legacy-pr-repo', 602, 'lbase', 'legacy-head', 'open',
                  pg_temp.p(15), NULL, true, false, false, NULL, false, NULL, false, true
                );
                UPDATE public.submissions SET ingestion_pending = false, last_pr_event_updated_at = NULL WHERE id = v_legacy_sub;

                v_legacy_unverified := public.ingest_pr_submission(
                  v_a_gift_pr, 'org/legacy-pr-repo', 602, 'lbase', 'delayed-old-head', 'open',
                  pg_temp.p(15), NULL, true, false, false, NULL, false, now() - interval '1 hour', false, true
                );
                PERFORM pg_temp.ok(
                  (SELECT is_active FROM public.submissions WHERE id = v_legacy_unverified) = false
                  AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_legacy_unverified) = false
                  AND (SELECT needs_live_head_reconciliation FROM public.submissions WHERE id = v_legacy_unverified) = true,
                  'unverified webhook on legacy NULL-timestamp PR stays inactive and requires live head check'
                );

                v_legacy_verified := public.ingest_pr_submission(
                  v_a_gift_pr, 'org/legacy-pr-repo', 602, 'lbase', 'verified-new-head', 'open',
                  pg_temp.p(15), NULL, true, false, false, v_legacy_sub, false, now(), true, true
                );
                PERFORM pg_temp.ok(
                  (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_legacy_verified) = true
                  AND (SELECT needs_live_head_reconciliation FROM public.submissions WHERE id = v_legacy_verified) = false,
                  'verified live head on legacy NULL-timestamp PR is eligible for deferred promotion'
                );

                -- Group PR auto late-token eligibility ignores an individual member's prior
                -- individual finalization exception (matching _auto_assign_submission_ready_window).
                DECLARE
                  v_a_grp_tok bigint;
                  v_srs_gtok bigint;
                  v_grp_tok_id bigint;
                  v_grp_tok_sub bigint;
                BEGIN
                  UPDATE public.classes SET late_tokens_per_student = 2 WHERE id = 991101;

                  INSERT INTO public.assignment_self_review_settings (class_id)
                  VALUES (991101)
                  RETURNING id INTO v_srs_gtok;

                  INSERT INTO public.assignments (
                    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                    skip_repo_setup, submission_mode, pr_identification
                  ) VALUES (
                    991101, 'PR Group Finalize Scope Test', 'pr-grp-fin-scope', 'desc',
                    now() - interval '5 days', now() - interval '2 hours', 100, 0,
                    'groups', v_srs_gtok, 2, false,
                    true, 'pr', 'base_branch'
                  )
                  RETURNING id INTO v_a_grp_tok;

                  INSERT INTO public.assignment_groups (assignment_id, class_id, name)
                  VALUES (v_a_grp_tok, 991101, 'PR Tok Group')
                  RETURNING id INTO v_grp_tok_id;

                  INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
                  VALUES (v_grp_tok_id, v_a_grp_tok, 991101, pg_temp.p(11), pg_temp.p(1));

                  -- Member had an individual early-finalization row before joining the group
                  INSERT INTO public.assignment_due_date_exceptions (
                    assignment_id, student_id, class_id, creator_id, hours, minutes, tokens_consumed, note
                  ) VALUES (
                    v_a_grp_tok, pg_temp.p(11), 991101, pg_temp.p(11), -12, 0, 0, 'Prior individual finalization'
                  );

                  v_grp_tok_sub := public.ingest_pr_submission(
                    v_a_grp_tok, 'org/grp-tok-repo', 603, 'gtbase', 'gt-head-1', 'open',
                    NULL, v_grp_tok_id, true, false, false, NULL, false, now(), false, true
                  );
                  PERFORM pg_temp.ok(
                    v_grp_tok_sub IS NOT NULL
                    AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_grp_tok AND assignment_group_id = v_grp_tok_id) = 1,
                    'group PR auto late-token eligibility ignores prior individual finalization'
                  );

                  -- Course-wide token accounting is membership-aware: p(11) already consumed 1
                  -- token via v_grp_tok_id above and if they consume 1 more (reaching class limit 2),
                  -- a late individual PR push on another assignment must NOT receive extra tokens,
                  -- and _auto_assign_submission_ready_window must see 0 remaining tokens too.
                  DECLARE
                    v_a_indiv_tok2 bigint;
                    v_srs_itok2 bigint;
                    v_indiv_blocked boolean := false;
                    v_win_check record;
                  BEGIN
                    -- Account for p(11)'s earlier -2 gifted tokens on v_a_mix so total class usage reaches 2
                    INSERT INTO public.assignment_due_date_exceptions (
                      assignment_id, assignment_group_id, class_id, creator_id, hours, minutes, tokens_consumed, note
                    ) VALUES (
                      v_a_grp_tok, v_grp_tok_id, 991101, pg_temp.p(11), 24, 0, 3, 'Exhaust remaining class tokens via group'
                    );

                    INSERT INTO public.assignment_self_review_settings (class_id)
                    VALUES (991101)
                    RETURNING id INTO v_srs_itok2;

                    INSERT INTO public.assignments (
                      class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                      group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                      skip_repo_setup, submission_mode, pr_identification
                    ) VALUES (
                      991101, 'PR Indiv Membership Token Test', 'pr-indiv-mem-tok', 'desc',
                      now() - interval '5 days', now() - interval '2 hours', 100, 0,
                      'individual', v_srs_itok2, 2, false,
                      true, 'pr', 'base_branch'
                    )
                    RETURNING id INTO v_a_indiv_tok2;

                    SELECT * INTO v_win_check
                    FROM public._auto_assign_submission_ready_window(
                      v_a_indiv_tok2, 991101, now() - interval '2 hours', false, 2, 2, pg_temp.p(11), NULL
                    );
                    PERFORM pg_temp.ok(
                      v_win_check.ready_at = v_win_check.effective_due,
                      '_auto_assign_submission_ready_window counts group-consumed tokens against individual member allowance'
                    );

                    BEGIN
                      PERFORM public.ingest_pr_submission(
                        v_a_indiv_tok2, 'org/indiv-mem-repo', 605, 'imbase', 'im-head-1', 'open',
                        pg_temp.p(11), NULL, true, false, false, NULL, false, now(), false, true
                      );
                    EXCEPTION WHEN check_violation THEN
                      v_indiv_blocked := true;
                    END;
                    PERFORM pg_temp.ok(
                      v_indiv_blocked = true,
                      'ingest_pr_submission counts group-consumed tokens against individual member course allowance'
                    );

                    -- submission_set_active honors member-aware individual extension on group submissions
                    DECLARE
                      v_grp_sub_alt bigint;
                      v_grp_switch_ok boolean;
                    BEGIN
                      UPDATE public.submissions SET ingestion_pending = false WHERE id = v_grp_tok_sub;
                      v_grp_sub_alt := public.ingest_pr_submission(
                        v_a_grp_tok, 'org/grp-tok-repo', 603, 'gtbase', 'gt-head-2', 'open',
                        NULL, v_grp_tok_id, false, false, false, NULL, false, now(), false, true
                      );
                      UPDATE public.submissions SET ingestion_pending = false WHERE id = v_grp_sub_alt;

                      -- Replace group extensions with an individual positive extension on member p(11)
                      DELETE FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_grp_tok;
                      INSERT INTO public.assignment_due_date_exceptions (
                        assignment_id, student_id, class_id, creator_id, hours, minutes, tokens_consumed, note
                      ) VALUES (
                        v_a_grp_tok, pg_temp.p(11), 991101, pg_temp.p(1), 48, 0, 0, 'Member extension'
                      );

                      PERFORM pg_temp.as_user(pg_temp.u('s2'));
                      v_grp_switch_ok := public.submission_set_active(v_grp_sub_alt);
                      PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
                      PERFORM pg_temp.ok(
                        v_grp_switch_ok = true
                        AND (SELECT is_active FROM public.submissions WHERE id = v_grp_sub_alt) = true
                        AND public.calculate_final_due_date(v_a_grp_tok, pg_temp.p(11), v_grp_tok_id) > now()
                        AND public.calculate_final_due_date(v_a_grp_tok, NULL, v_grp_tok_id) > now(),
                        'submission_set_active and calculate_final_due_date honor member-aware individual extensions on group submissions'
                      );

                      -- Completing an already-active PR A that was superseded by a newly confirmed
                      -- pending PR B must NOT clear PR B's activate_on_ingestion_complete flag.
                      DECLARE
                        v_pr_switch_a bigint;
                        v_pr_switch_b bigint;
                        v_tok_sw_a uuid := gen_random_uuid();
                        v_tok_sw_b uuid := gen_random_uuid();
                      BEGIN
                        UPDATE public.assignments SET due_date = now() + interval '2 days' WHERE id = v_a_indiv_tok2;
                        v_pr_switch_a := public.ingest_pr_submission(
                          v_a_indiv_tok2, 'org/switch-pr-a', 701, 'sba', 'sha-a', 'open',
                          pg_temp.p(15), NULL, false, true, false
                        );
                        v_pr_switch_b := public.ingest_pr_submission(
                          v_a_indiv_tok2, 'org/switch-pr-b', 702, 'sbb', 'sha-b', 'open',
                          pg_temp.p(15), NULL, false, true, false
                        );
                        -- Switch back to pending B after A is active+pending (simulating confirming existing pending B while A is active+pending)
                        UPDATE public.submissions SET is_active = false, ingestion_pending = true, activate_on_ingestion_complete = true WHERE id = v_pr_switch_b;
                        UPDATE public.submissions SET is_active = true, ingestion_pending = true WHERE id = v_pr_switch_a;
                        UPDATE public.submission_pr_links SET confirmed = true
                        WHERE assignment_id = v_a_indiv_tok2 AND pr_repo = 'org/switch-pr-b' AND pr_number = 702;

                        PERFORM public.claim_pr_submission_ingestion_lease(v_pr_switch_a, v_tok_sw_a);
                        PERFORM public.complete_pr_submission_ingestion_lease(v_pr_switch_a, v_tok_sw_a, true);
                        PERFORM pg_temp.ok(
                          (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_switch_b) = true,
                          'completing unconfirmed active PR A preserves newly confirmed pending PR B deferred activation'
                        );

                        PERFORM public.claim_pr_submission_ingestion_lease(v_pr_switch_b, v_tok_sw_b);
                        PERFORM public.complete_pr_submission_ingestion_lease(v_pr_switch_b, v_tok_sw_b, true);
                        PERFORM pg_temp.ok(
                          (SELECT is_active FROM public.submissions WHERE id = v_pr_switch_b) = true
                          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_switch_a) = false,
                          'newly confirmed PR B activates cleanly when its sync finishes after unconfirmed PR A'
                        );

                        -- Post-deadline verified rollback back to already-active head A must fail
                        -- the deadline check BEFORE advancing A.last_pr_event_updated_at so a
                        -- delayed on-time push B arriving later is not suppressed as out-of-order.
                        DECLARE
                          v_a_late_rb bigint;
                          v_srs_lrb bigint;
                          v_lrb_a bigint;
                          v_lrb_b bigint;
                          v_lrb_blocked boolean := false;
                        BEGIN
                          INSERT INTO public.assignment_self_review_settings (class_id)
                          VALUES (991101)
                          RETURNING id INTO v_srs_lrb;

                          INSERT INTO public.assignments (
                            class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                            group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                            skip_repo_setup, submission_mode, pr_identification
                          ) VALUES (
                            991101, 'PR Late Rollback Timestamp Test', 'pr-late-rb-ts', 'desc',
                            now() - interval '5 days', now() - interval '1 hour', 100, 0,
                            'individual', v_srs_lrb, 0, true,
                            true, 'pr', 'base_branch'
                          )
                          RETURNING id INTO v_a_late_rb;

                          v_lrb_a := public.ingest_pr_submission(
                            v_a_late_rb, 'org/lrb-repo', 703, 'lrbbase', 'lrb-a', 'open',
                            pg_temp.p(15), NULL, true, false, false, NULL, false, now() - interval '3 hours', false, true
                          );
                          UPDATE public.submissions SET ingestion_pending = false WHERE id = v_lrb_a;

                          -- Post-deadline verified rollback to already-active A must be rejected without advancing A's timestamp
                          BEGIN
                            PERFORM public.ingest_pr_submission(
                              v_a_late_rb, 'org/lrb-repo', 703, 'lrbbase', 'lrb-a', 'open',
                              pg_temp.p(15), NULL, false, true, false, v_lrb_a, true, now(), true, false
                            );
                          EXCEPTION WHEN check_violation THEN
                            v_lrb_blocked := true;
                          END;

                          -- Delayed on-time push B (2 hours ago) arrives later and is NOT suppressed as out-of-order
                          v_lrb_b := public.ingest_pr_submission(
                            v_a_late_rb, 'org/lrb-repo', 703, 'lrbbase', 'lrb-b', 'open',
                            pg_temp.p(15), NULL, true, false, false, NULL, false, now() - interval '2 hours', false, true
                          );
                          PERFORM pg_temp.ok(
                            v_lrb_blocked = true
                            AND v_lrb_b IS NOT NULL
                            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_lrb_b) = true,
                            'ineligible post-deadline rollback to active A does not advance timestamp or suppress delayed on-time push B'
                          );

                          -- Individual token spent before joining a group counts toward the group's
                          -- max_late_tokens limit on that assignment (blocking extra group auto-tokens).
                          DECLARE
                            v_a_grp_asgn_lim bigint;
                            v_srs_gal bigint;
                            v_gal_grp_id bigint;
                            v_gal_blocked boolean := false;
                            v_gal_win record;
                          BEGIN
                            UPDATE public.classes SET late_tokens_per_student = 5 WHERE id = 991101;
                            INSERT INTO public.assignment_self_review_settings (class_id)
                            VALUES (991101)
                            RETURNING id INTO v_srs_gal;

                            INSERT INTO public.assignments (
                              class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                              group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
                              skip_repo_setup, submission_mode, pr_identification
                            ) VALUES (
                              991101, 'PR Group Assignment Limit Test', 'pr-grp-asgn-lim', 'desc',
                              now() - interval '5 days', now() - interval '30 hours', 100, 0,
                              'groups', v_srs_gal, 1, false,
                              true, 'pr', 'base_branch'
                            )
                            RETURNING id INTO v_a_grp_asgn_lim;

                            INSERT INTO public.assignment_groups (assignment_id, class_id, name)
                            VALUES (v_a_grp_asgn_lim, 991101, 'GAL Group')
                            RETURNING id INTO v_gal_grp_id;

                            INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
                            VALUES (v_gal_grp_id, v_a_grp_asgn_lim, 991101, pg_temp.p(15), pg_temp.p(1));

                            -- Member spent 1 individual token (+24h) on this assignment before joining group
                            INSERT INTO public.assignment_due_date_exceptions (
                              assignment_id, student_id, class_id, creator_id, hours, minutes, tokens_consumed, note
                            ) VALUES (
                              v_a_grp_asgn_lim, pg_temp.p(15), 991101, pg_temp.p(15), 24, 0, 1, 'Prior individual token'
                            );

                            SELECT * INTO v_gal_win
                            FROM public._auto_assign_submission_ready_window(
                              v_a_grp_asgn_lim, 991101, now() - interval '30 hours', false, 1, 5, NULL, v_gal_grp_id
                            );
                            PERFORM pg_temp.ok(
                              v_gal_win.ready_at = v_gal_win.effective_due,
                              '_auto_assign_submission_ready_window counts member individual tokens toward group max_late_tokens'
                            );

                            BEGIN
                              PERFORM public.ingest_pr_submission(
                                v_a_grp_asgn_lim, 'org/gal-repo', 704, 'galb', 'gal-head', 'open',
                                NULL, v_gal_grp_id, true, false, false, NULL, false, now(), false, true
                              );
                            EXCEPTION WHEN check_violation THEN
                              v_gal_blocked := true;
                            END;
                            PERFORM pg_temp.ok(
                              v_gal_blocked = true,
                              'ingest_pr_submission counts member individual tokens toward group max_late_tokens'
                            );
                          END;

                          -- Rejected push-direct submission (submitted_via='git', run_number=0,
                          -- workflow_run_error row present) cannot be activated via submission_set_active
                          -- and is excluded from automated review assignment.
                          DECLARE
                            v_rej_repo_id bigint;
                            v_rej_res jsonb;
                            v_rej_sub_id bigint;
                            v_rej_act_ok boolean;
                          BEGIN
                            INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository, git_provider)
                            VALUES (991101, v_a_late_rb, pg_temp.p(9), 'org/rej-push-repo', 'github')
                            RETURNING id INTO v_rej_repo_id;

                            v_rej_res := public.record_rejected_push_submission(
                              v_a_late_rb, 991101, v_rej_repo_id, 'org/rej-push-repo', 'rejsha001',
                              'Submission rejected', '{"type":"oversized"}'::jsonb, pg_temp.p(9), NULL, false
                            );
                            v_rej_sub_id := (v_rej_res->>'submission_id')::bigint;

                            PERFORM pg_temp.as_user(pg_temp.u('inst'));
                            v_rej_act_ok := public.submission_set_active(v_rej_sub_id);
                            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
                            PERFORM pg_temp.ok(
                              v_rej_sub_id IS NOT NULL AND v_rej_act_ok = false,
                              'submission_set_active rejects activating a rejected push-direct submission'
                            );
                          END;
                        END;
                      END;

                      -- Delayed on-time 'open' PR submission inherits terminal 'merged' state persisted
                      -- on submission_pr_links by a post-deadline merged webhook.
                      DECLARE
                        v_merged_delayed_sub bigint;
                      BEGIN
                        INSERT INTO public.submission_pr_links (
                          class_id, assignment_id, profile_id, pr_repo, pr_number, confirmed, last_pr_state
                        ) VALUES (
                          991101, v_a_indiv_tok2, pg_temp.p(9), 'org/merged-first-repo', 606, false, 'merged'
                        );
                        v_merged_delayed_sub := public.ingest_pr_submission(
                          v_a_indiv_tok2, 'org/merged-first-repo', 606, 'mbase', 'm-ontime-head', 'open',
                          pg_temp.p(9), NULL, true, false, false, NULL, false, now() - interval '4 hours', false, true
                        );
                        PERFORM pg_temp.ok(
                          v_merged_delayed_sub IS NOT NULL
                          AND (SELECT pr_state FROM public.submissions WHERE id = v_merged_delayed_sub) = 'merged',
                          'delayed on-time PR push inherits terminal merged state persisted on submission_pr_links'
                        );

                        -- Delayed unverified 'open' PR push inherits recorded 'closed' state,
                        -- whereas a verified live-head 'open' reopen updates both submission and link.
                        DECLARE
                          v_closed_delayed_sub bigint;
                          v_reopened_verified_sub bigint;
                        BEGIN
                          INSERT INTO public.submission_pr_links (
                            class_id, assignment_id, profile_id, pr_repo, pr_number, confirmed, last_pr_state
                          ) VALUES (
                            991101, v_a_indiv_tok2, pg_temp.p(9), 'org/closed-first-repo', 607, false, 'closed'
                          );
                          v_closed_delayed_sub := public.ingest_pr_submission(
                            v_a_indiv_tok2, 'org/closed-first-repo', 607, 'cbase', 'c-ontime-head', 'open',
                            pg_temp.p(9), NULL, false, false, true, NULL, false, now() - interval '4 hours', false, true
                          );
                          UPDATE public.submission_pr_links SET confirmed = true
                          WHERE assignment_id = v_a_indiv_tok2 AND pr_repo = 'org/closed-first-repo' AND pr_number = 607;
                          v_closed_delayed_sub := public.ingest_pr_submission(
                            v_a_indiv_tok2, 'org/closed-first-repo', 607, 'cbase', 'c-ontime-head', 'open',
                            pg_temp.p(9), NULL, false, false, false, NULL, false, now() - interval '4 hours', false, true
                          );
                          PERFORM pg_temp.ok(
                            v_closed_delayed_sub IS NOT NULL
                            AND (SELECT pr_state FROM public.submissions WHERE id = v_closed_delayed_sub) = 'closed',
                            'delayed unverified open PR push preserves recorded closed state from submission_pr_links'
                          );

                          v_reopened_verified_sub := public.ingest_pr_submission(
                            v_a_indiv_tok2, 'org/closed-first-repo', 607, 'cbase', 'c-reopen-head', 'open',
                            pg_temp.p(9), NULL, false, false, false, NULL, false, now() - interval '3 hours', true, true
                          );
                          PERFORM pg_temp.ok(
                            v_reopened_verified_sub IS NOT NULL
                            AND (SELECT pr_state FROM public.submissions WHERE id = v_reopened_verified_sub) = 'open'
                            AND (SELECT last_pr_state FROM public.submission_pr_links WHERE assignment_id = v_a_indiv_tok2 AND pr_repo = 'org/closed-first-repo' AND pr_number = 607) = 'open',
                            'verified live open PR head updates recorded closed state to open'
                          );
                        END;
                      END;
                    END;
                  END;

                  -- Non-head-changing PR lifecycle events (p_allow_auto_late_tokens = false) must
                  -- NOT debit late tokens if they arrive after due date ahead of a delayed push.
                  DECLARE
                    v_lifecycle_blocked boolean := false;
                    v_superseded_null bigint;
                  BEGIN
                    BEGIN
                      PERFORM public.ingest_pr_submission(
                        v_a_autolatetok, 'org/lifecycle-repo', 604, 'lcbase', 'lc-head-1', 'open',
                        pg_temp.p(13), NULL, true, false, false, NULL, false, now(), false, true, false
                      );
                    EXCEPTION WHEN check_violation THEN
                      v_lifecycle_blocked := true;
                    END;
                    PERFORM pg_temp.ok(
                      v_lifecycle_blocked = true
                      AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_autolatetok AND student_id = pg_temp.p(13)) = 0,
                      'non-head lifecycle webhook (p_allow_auto_late_tokens = false) does not spend late tokens'
                    );

                    -- If a webhook reconciliation observed a non-null actionable row on a PR that
                    -- subsequently disappeared (e.g. staff manually activated another submission),
                    -- ingest_pr_submission returns NULL and preserves the manual selection.
                    UPDATE public.submissions SET is_active = false, activate_on_ingestion_complete = false
                    WHERE id IN (v_gift_sub_a, v_gift_sub_b);
                    v_superseded_null := public.ingest_pr_submission(
                      v_a_gift_pr, 'org/gift-repo', 601, 'gbase', 'gift-head-a', 'open',
                      pg_temp.p(13), NULL, false, true, false, v_gift_sub_b, true, now(), true, false
                    );
                    PERFORM pg_temp.ok(
                      v_superseded_null IS NULL
                      AND (SELECT is_active FROM public.submissions WHERE id = v_gift_sub_a) = false,
                      'reconciliation aborts when observed PR actionable row disappeared due to manual activation'
                    );
                  END;
                END;
              END;

              UPDATE public.classes SET late_tokens_per_student = v_prev_class_tokens WHERE id = 991101;
            END;
          END;
        END;
      END;
    END;

    -- Manual submission_set_active during in-flight deferred ingestion must cancel deferred
    -- auto-activation so completing the downloading submission preserves the manual selection.
    DECLARE
      v_sub_inflight bigint;
      v_tok_inflight uuid := gen_random_uuid();
      v_manual_ok boolean;
      v_inflight_ok boolean;
    BEGIN
      v_sub_inflight := public.create_submission_with_ingestion_lease(
        v_a_main, 991101, 'org/resub-repo', v_repo_id, 'inflightsha', 16, 1, v_tok_inflight, pg_temp.p(15), NULL, NULL, false
      );
      PERFORM pg_temp.ok(
        (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_sub_inflight) = true,
        'in-flight deferred submission starts with activate_on_ingestion_complete = true'
      );

      -- Staff manually selects v_sub_orig while v_sub_inflight is downloading
      PERFORM pg_temp.as_user(pg_temp.u('inst'));
      v_manual_ok := public.submission_set_active(v_sub_orig);
      PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

      PERFORM pg_temp.ok(
        v_manual_ok = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_orig) = true
        AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_sub_inflight) = false,
        'manual submission_set_active cancels pending deferred activation on in-flight submission'
      );

      v_inflight_ok := public.complete_pr_submission_ingestion_lease(v_sub_inflight, v_tok_inflight, true);
      PERFORM pg_temp.ok(
        v_inflight_ok = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_orig) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_inflight) = false
        AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_inflight) = false,
        'completing deferred submission after manual submission_set_active preserves manual selection'
      );
    END;

    -- Replacing an assignment's grading_rubric_id after autograding must recompute autograder
    -- scores onto the newly linked grading submission_review during auto-assignment.
    DECLARE
      v_a_relink bigint;
      v_srs_relink bigint;
      v_rubric_new bigint;
      v_sub_relink bigint;
      v_gr_id bigint;
      v_res_relink jsonb;
      v_new_sr_id bigint;
    BEGIN
      INSERT INTO public.assignment_self_review_settings (class_id)
      VALUES (991101)
      RETURNING id INTO v_srs_relink;

      INSERT INTO public.assignments (
        class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
        group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
      ) VALUES (
        991101, 'HW Relink Score', 'hw-relink-score-991101', 'desc',
        now() - interval '5 days', now() - interval '2 days', 100, 40,
        'individual', v_srs_relink, 0, true, true
      )
      RETURNING id INTO v_a_relink;

      INSERT INTO public.submissions (
        assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
        is_active, is_not_graded, ingestion_pending
      ) VALUES (
        v_a_relink, 991101, pg_temp.p(15), 'org/relink-repo', 'relinksha', 1, 1,
        true, false, false
      )
      RETURNING id INTO v_sub_relink;

      INSERT INTO public.grader_results (
        submission_id, class_id, profile_id, score, max_score, lint_passed, lint_output, lint_output_format
      ) VALUES (
        v_sub_relink, 991101, pg_temp.p(15), 35, 40, true, '', 'text'
      )
      RETURNING id INTO v_gr_id;

      INSERT INTO public.grader_result_tests (
        grader_result_id, submission_id, class_id, student_id, name, score, max_score, output, is_released
      ) VALUES (
        v_gr_id, v_sub_relink, 991101, pg_temp.p(15), 'test-1', 35, 40, 'ok', true
      );

      -- Now attach a new grading rubric (with a check so auto-assign runs) AFTER autograding completed
      DECLARE
        v_part_new bigint;
        v_crit_new bigint;
      BEGIN
        INSERT INTO public.rubrics (class_id, assignment_id, name, review_round, is_private)
        VALUES (991101, v_a_relink, 'Late Grading Rubric', 'grading-review', false)
        RETURNING id INTO v_rubric_new;

        INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
        VALUES (v_a_relink, v_rubric_new, 991101, 'Part 1', 1)
        RETURNING id INTO v_part_new;

        INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive)
        VALUES (v_a_relink, v_rubric_new, v_part_new, 991101, 'Style', 1, 10, true)
        RETURNING id INTO v_crit_new;

        INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
        VALUES (v_a_relink, v_rubric_new, v_crit_new, 991101, 'Clean', 1, 10, false, false, false);
      END;

      UPDATE public.assignments SET grading_rubric_id = v_rubric_new WHERE id = v_a_relink;

      INSERT INTO public.assignment_grading_policies (
        assignment_id, class_id, enabled, assignee_pool, review_due_hours
      ) VALUES (
        v_a_relink, 991101, true, 'graders', 48
      )
      ON CONFLICT (assignment_id) DO UPDATE
      SET enabled = true, assignee_pool = 'graders', review_due_hours = 48, profile_id = NULL, next_check_at = NULL;

      v_res_relink := public._auto_assign_reviews_for_assignment(v_a_relink);
      SELECT grading_review_id INTO v_new_sr_id FROM public.submissions WHERE id = v_sub_relink;

      PERFORM pg_temp.ok(
        (v_res_relink->>'assigned_count')::integer = 1
        AND v_new_sr_id IS NOT NULL
        AND (SELECT rubric_id FROM public.submission_reviews WHERE id = v_new_sr_id) = v_rubric_new
        AND (SELECT total_autograde_score FROM public.submission_reviews WHERE id = v_new_sr_id) = 35
        AND (SELECT total_score FROM public.submission_reviews WHERE id = v_new_sr_id) = 35,
        'linking a replacement grading review in auto-assignment recomputes existing autograder scores: ' || v_res_relink::text
      );

      -- Duplicate-run re-ingestion of an already-completed active submission (even across a stale
      -- lease reclaim) must NOT extend an existing auto-assigned review due_date.
      DECLARE
        v_relink_ra_id bigint;
        v_relink_assignee uuid;
        v_due_before timestamptz;
        v_dup_tok1 uuid := gen_random_uuid();
        v_dup_tok2 uuid := gen_random_uuid();
        v_dup_status text;
        v_dup_ok boolean;
      BEGIN
        SELECT id, assignee_profile_id INTO v_relink_ra_id, v_relink_assignee
        FROM public.review_assignments
        WHERE submission_id = v_sub_relink
        LIMIT 1;

        -- Push review due date earlier so any spurious refresh from now() + 48h would visibly extend it
        PERFORM set_config('pawtograder.in_auto_assign_reviews', '1', true);
        UPDATE public.review_assignments
        SET due_date = now() + interval '6 hours'
        WHERE id = v_relink_ra_id
        RETURNING due_date INTO v_due_before;
        PERFORM set_config('pawtograder.in_auto_assign_reviews', '0', true);

        INSERT INTO public.review_assignment_upcoming_reminders (
          review_assignment_id, class_id, reminded_assignee_profile_id, reminded_due_date,
          reminded_submission_id, reminded_rubric_id, reminded_assignment_id
        )
        SELECT id, class_id, assignee_profile_id, due_date, submission_id, rubric_id, assignment_id
        FROM public.review_assignments
        WHERE id = v_relink_ra_id;

        v_dup_status := public.claim_pr_submission_ingestion_lease(v_sub_relink, v_dup_tok1, 900, true, 3600);
        -- Simulate recoverable error after deleting files: release WITHOUT restoring prior pending,
        -- then re-claim fresh and complete — ingestion_completed_once must still prevent deadline extension!
        PERFORM pg_temp.ok(
          public.release_pr_submission_ingestion_lease(v_sub_relink, v_dup_tok1, false) = true
          AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_relink) = true
          AND (SELECT ingestion_completed_once FROM public.submissions WHERE id = v_sub_relink) = true,
          'releasing duplicate-run lease after mutation preserves ingestion_pending=true and ingestion_completed_once=true'
        );
        v_dup_status := public.claim_pr_submission_ingestion_lease(v_sub_relink, v_dup_tok2, 60, true, 3600);
        v_dup_ok := public.complete_pr_submission_ingestion_lease(v_sub_relink, v_dup_tok2, true);

        PERFORM pg_temp.ok(
          v_dup_status = 'claimed'
          AND v_dup_ok = true
          AND (SELECT due_date FROM public.review_assignments WHERE id = v_relink_ra_id) = v_due_before
          AND (SELECT reminded_due_date FROM public.review_assignment_upcoming_reminders WHERE review_assignment_id = v_relink_ra_id) = v_due_before,
          'duplicate-run re-ingestion completion after recoverable release + retry does not extend review due date or invalidate upcoming reminder'
        );

        -- Two-phase upload replacement: moving an auto-assigned review onto a fileless upload
        -- defers the deadline refresh until the upload's first submission_files rows arrive.
        DECLARE
          v_sub_upload bigint;
          v_due_after_empty timestamptz;
          v_due_after_files timestamptz;
        BEGIN
          INSERT INTO public.submissions (
            assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
            is_active, is_not_graded, ingestion_pending, submitted_via
          ) VALUES (
            v_a_relink, 991101, pg_temp.p(15), 'upload', 'upload-sha-1', 0, 1,
            true, false, false, 'upload'
          )
          RETURNING id INTO v_sub_upload;

          SET CONSTRAINTS ALL IMMEDIATE;
          SET CONSTRAINTS ALL DEFERRED;

          SELECT due_date INTO v_due_after_empty FROM public.review_assignments WHERE id = v_relink_ra_id;
          PERFORM pg_temp.ok(
            (SELECT submission_id FROM public.review_assignments WHERE id = v_relink_ra_id) = v_sub_upload
            AND v_due_after_empty = v_due_before,
            'two-phase fileless upload defers auto-assigned review due date refresh until files arrive'
          );

          INSERT INTO public.submission_files (
            submission_id, class_id, profile_id, name, contents, is_binary, file_size
          ) VALUES (
            v_sub_upload, 991101, pg_temp.p(15), 'essay.txt', 'hello', false, 5
          );

          SELECT due_date INTO v_due_after_files FROM public.review_assignments WHERE id = v_relink_ra_id;
          PERFORM pg_temp.ok(
            v_due_after_files >= now() + interval '47 hours'
            AND v_due_after_files > v_due_after_empty,
            'attaching first submission_files to upload refreshes deferred auto-assigned review due date'
          );

          -- By-part review reminder preservation: when another grader completes the shared
          -- submission_review on a by-part assignment, the unfinished part assignee must STILL
          -- appear in reminder summaries.
          DECLARE
            v_bp_part_id bigint;
            v_bp_sr_id bigint;
            v_other_grader uuid;
            v_bp_summary jsonb;
          BEGIN
            SELECT id INTO v_bp_part_id FROM public.rubric_parts WHERE rubric_id = v_rubric_new LIMIT 1;
            SELECT grading_review_id INTO v_bp_sr_id FROM public.submissions WHERE id = v_sub_upload;
            v_other_grader := CASE WHEN v_relink_assignee = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

            -- Make v_relink_ra_id an overdue by-part review assignment, and mark the shared
            -- submission_review completed by the OTHER grader
            UPDATE public.review_assignments
            SET due_date = now() - interval '2 hours',
                completed_at = NULL
            WHERE id = v_relink_ra_id;

            INSERT INTO public.review_assignment_rubric_parts (class_id, review_assignment_id, rubric_part_id)
            VALUES (991101, v_relink_ra_id, v_bp_part_id)
            ON CONFLICT DO NOTHING;

            UPDATE public.submission_reviews
            SET completed_at = now() - interval '1 hour',
                grader = v_other_grader
            WHERE id = v_bp_sr_id;

            INSERT INTO public.course_grading_reminder_settings (class_id, upcoming_enabled, overdue_enabled)
            VALUES (991101, true, true)
            ON CONFLICT (class_id) DO UPDATE SET overdue_enabled = true;

            PERFORM pg_temp.as_user(pg_temp.u('inst'));
            v_bp_summary := public.get_course_grading_reminder_summary(991101);
            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

            PERFORM pg_temp.ok(
              (v_bp_summary->>'overdue_assignment_count')::integer >= 1,
              'by-part review assignment remains included in overdue reminders when another grader completed the shared submission_review: ' || v_bp_summary::text
            );
          END;
        END;
      END;
    END;
  END;

  -- Regression tests for:
  -- 1. Deferred submission activation must not displace an early-finalized active submission.
  -- 2. A member's prior individual early-finalization negative exception must not shorten a
  --    group's effective deadline (calculate_final_due_date / _auto_assign_submission_ready_window).
  -- 3. Group late-token eligibility must follow the student-facing policy ("it is OK if not all
  --    group members have enough tokens") across authorize_to_create_own_due_date_extension,
  --    apply_late_token_extension, ingest_pr_submission, and _auto_assign_submission_ready_window.
  DECLARE
    v_srs_fin bigint;
    v_a_fin bigint;
    v_sub_fin_a bigint;
    v_sub_fin_b bigint;
    v_fin_lease uuid := gen_random_uuid();
    v_fin_status text;
    v_fin_done boolean;

    v_srs_grp_pol bigint;
    v_srs_other bigint;
    v_a_grp_pol bigint;
    v_a_other bigint;
    v_grp_pol_id bigint;
    v_grp_due timestamptz;
    v_grp_win_due timestamptz;
    v_grp_win_ready timestamptz;
    v_auth_ok boolean;
    v_auth_exhausted boolean;
    v_apply_res jsonb;
    v_pr_auto_id bigint;
  BEGIN
    -- 1. Early finalization freezes active submission against in-flight deferred activation
    INSERT INTO public.assignment_self_review_settings (class_id)
    VALUES (991101)
    RETURNING id INTO v_srs_fin;

    INSERT INTO public.assignments (
      class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
      group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
    ) VALUES (
      991101, 'Deferred Finalize Freeze', 'deferred-finalize-freeze', 'test',
      now() - interval '2 days', now() + interval '2 days', 100, 0,
      'individual', v_srs_fin, 0, true, true
    )
    RETURNING id INTO v_a_fin;

    INSERT INTO public.submissions (
      assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
      is_active, is_not_graded, ingestion_pending, ingestion_completed_once, submitted_via
    ) VALUES (
      v_a_fin, 991101, pg_temp.p(15), 'org/fin-repo', 'fin-sha-a', 1, 1,
      true, false, false, true, 'git'
    )
    RETURNING id INTO v_sub_fin_a;

    v_sub_fin_b := public.create_submission_with_ingestion_lease(
      v_a_fin, 991101, 'org/fin-repo', NULL, 'fin-sha-b', 2, 1, v_fin_lease, pg_temp.p(15), NULL, NULL, false
    );

    -- Student finalizes early while v_sub_fin_b is still ingesting
    INSERT INTO public.assignment_due_date_exceptions (
      assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
    ) VALUES (
      v_a_fin, 991101, pg_temp.p(15), pg_temp.p(15), -48, 0, 0
    );

    -- Rechecking early finalization in apply_late_token_extension must reject without charging tokens
    UPDATE public.assignments SET max_late_tokens = 2, require_tokens_before_due_date = false WHERE id = v_a_fin;
    DECLARE
      v_fin_tok_res jsonb;
    BEGIN
      v_fin_tok_res := public.apply_late_token_extension(v_a_fin, pg_temp.p(15), NULL, 991101, pg_temp.p(15), 24, 1);
      PERFORM pg_temp.ok(
        (v_fin_tok_res->>'success')::boolean = false
        AND (v_fin_tok_res->>'reason') = 'finalized_early'
        AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_fin AND student_id = pg_temp.p(15)) = 0,
        'apply_late_token_extension refuses to consume tokens after early finalization: ' || v_fin_tok_res::text
      );
    END;

    v_fin_done := public.complete_pr_submission_ingestion_lease(v_sub_fin_b, v_fin_lease, true);

    PERFORM pg_temp.ok(
      v_fin_done = true
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_fin_a) = true
      AND (SELECT is_active FROM public.submissions WHERE id = v_sub_fin_b) = false
      AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_sub_fin_b) = false
      AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_sub_fin_b) = false,
      'completing an in-flight deferred submission does not displace an early-finalized active submission'
    );

    -- 1b. Staff-triggered override (p_bypass_early_finalization = true) DOES activate after early finalization
    DECLARE
      v_sub_fin_staff bigint;
      v_fin_staff_lease uuid := gen_random_uuid();
      v_fin_staff_done boolean;
    BEGIN
      v_sub_fin_staff := public.create_submission_with_ingestion_lease(
        v_a_fin, 991101, 'org/fin-repo', NULL, 'fin-sha-staff', 3, 1, v_fin_staff_lease, pg_temp.p(15), NULL, NULL, false
      );

      v_fin_staff_done := public.complete_pr_submission_ingestion_lease(v_sub_fin_staff, v_fin_staff_lease, true, true);

      PERFORM pg_temp.ok(
        v_fin_staff_done = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_fin_staff) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_sub_fin_a) = false,
        'staff-triggered deferred submission activates even after student early finalization'
      );
    END;

    -- 1c. Extending assignment due_date after a group finalized early must NOT move an
    -- auto-assigned review's due_date forward
    DECLARE
      v_srs_gfin bigint;
      v_a_gfin bigint;
      v_gfin_id bigint;
      v_gfin_sub bigint;
      v_gfin_rubric bigint;
      v_gfin_part bigint;
      v_gfin_crit bigint;
      v_gfin_sr bigint;
      v_gfin_ra bigint;
      v_gfin_ra_due_before timestamptz;
    BEGIN
      INSERT INTO public.assignment_self_review_settings (class_id)
      VALUES (991101)
      RETURNING id INTO v_srs_gfin;

      INSERT INTO public.assignments (
        class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
        group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
      ) VALUES (
        991101, 'Group Finalize Review Due Test', 'grp-fin-rev-due', 'test',
        now() - interval '3 days', now() + interval '2 days', 100, 0,
        'groups', v_srs_gfin, 0, true, true
      )
      RETURNING id INTO v_a_gfin;

      INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
      VALUES (991101, v_a_gfin, 'GFin Rubric', 'grading-review')
      RETURNING id INTO v_gfin_rubric;

      INSERT INTO public.rubric_parts (assignment_id, class_id, rubric_id, name, ordinal)
      VALUES (v_a_gfin, 991101, v_gfin_rubric, 'Part 1', 1)
      RETURNING id INTO v_gfin_part;

      INSERT INTO public.rubric_criteria (assignment_id, class_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
      VALUES (v_a_gfin, 991101, v_gfin_rubric, v_gfin_part, 'Crit 1', 1, 10, true)
      RETURNING id INTO v_gfin_crit;

      INSERT INTO public.rubric_checks (assignment_id, class_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
      VALUES (v_a_gfin, 991101, v_gfin_rubric, v_gfin_crit, 'Check 1', 1, 10, false, false, true);

      UPDATE public.assignments SET grading_rubric_id = v_gfin_rubric WHERE id = v_a_gfin;

      INSERT INTO public.assignment_grading_policies (
        assignment_id, class_id, enabled, profile_id, assignee_pool, review_due_hours
      ) VALUES (
        v_a_gfin, 991101, true, NULL, 'instructors_and_graders', 48
      )
      ON CONFLICT (assignment_id) DO UPDATE
        SET enabled = true,
            profile_id = NULL,
            assignee_pool = 'instructors_and_graders',
            review_due_hours = 48;

      INSERT INTO public.assignment_groups (assignment_id, class_id, name)
      VALUES (v_a_gfin, 991101, 'Early Finalized Group')
      RETURNING id INTO v_gfin_id;

      INSERT INTO public.assignment_groups_members (assignment_id, assignment_group_id, class_id, profile_id, added_by)
      VALUES (v_a_gfin, v_gfin_id, 991101, pg_temp.p(15), pg_temp.p(15));

      INSERT INTO public.submissions (
        assignment_id, class_id, assignment_group_id, repository, sha, run_number, run_attempt,
        is_active, is_not_graded, ingestion_pending, submitted_via
      ) VALUES (
        v_a_gfin, 991101, v_gfin_id, 'org/gfin-repo', 'gfin-sha-1', 1, 1,
        true, false, false, 'git'
      )
      RETURNING id INTO v_gfin_sub;

      -- Group finalizes early (created_at = now())
      INSERT INTO public.assignment_due_date_exceptions (
        assignment_id, class_id, assignment_group_id, creator_id, hours, minutes, tokens_consumed
      ) VALUES (
        v_a_gfin, 991101, v_gfin_id, pg_temp.p(15), -48, 0, 0
      );

      INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
      VALUES (991101, v_gfin_sub, v_gfin_rubric, 'Grading', 0, 0, 0)
      ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
      RETURNING id INTO v_gfin_sr;

      INSERT INTO public.review_assignments (
        class_id, assignment_id, submission_id, submission_review_id, rubric_id,
        assignee_profile_id, due_date
      ) VALUES (
        991101, v_a_gfin, v_gfin_sub, v_gfin_sr, v_gfin_rubric,
        pg_temp.p(3), now() + interval '48 hours'
      )
      RETURNING id, due_date INTO v_gfin_ra, v_gfin_ra_due_before;

      INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id)
      VALUES (v_gfin_ra, 991101);

      -- Instructor extends assignment due_date by +7 days: finalized group's review due_date must NOT move!
      UPDATE public.assignments
      SET due_date = due_date + interval '7 days'
      WHERE id = v_a_gfin;

      PERFORM pg_temp.ok(
        (SELECT due_date FROM public.review_assignments WHERE id = v_gfin_ra) = v_gfin_ra_due_before,
        'extending assignment due_date does not push forward review due_date for an early-finalized group'
      );

      -- Individual early finalization is also preserved when assignment due_date is extended by +7 days!
      UPDATE public.assignments
      SET due_date = due_date + interval '7 days'
      WHERE id = v_a_fin;

      PERFORM pg_temp.ok(
        public.calculate_final_due_date(v_a_fin, pg_temp.p(15), NULL) <= now()
        AND public._effective_submission_due_date(v_a_fin, (SELECT due_date FROM public.assignments WHERE id = v_a_fin), pg_temp.p(15), NULL) <= now(),
        'extending assignment due_date by +7 days does not reopen an early-finalized individual deadline'
      );

      -- Explicit instructor reopening (positive exception inserted AFTER finalization) DOES reopen
      -- both individual and group deadlines and allows subsequent deferred submission activation!
      INSERT INTO public.assignment_due_date_exceptions (
        assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note
      ) VALUES (
        v_a_fin, 991101, pg_temp.p(15), pg_temp.p(1), 24, 0, 0, 'Instructor reopens finalized student'
      );
      INSERT INTO public.assignment_due_date_exceptions (
        assignment_id, class_id, assignment_group_id, creator_id, hours, minutes, tokens_consumed, note
      ) VALUES (
        v_a_gfin, 991101, v_gfin_id, pg_temp.p(1), 24, 0, 0, 'Instructor reopens finalized group'
      );

      PERFORM pg_temp.ok(
        public.calculate_final_due_date(v_a_fin, pg_temp.p(15), NULL) > now()
        AND public.calculate_final_due_date(v_a_gfin, pg_temp.p(15), v_gfin_id) > now(),
        'explicit instructor positive extension after early finalization reopens individual and group deadlines'
      );

      -- Reopened student can now request a late token via authorize_to_create_own_due_date_extension
      -- AND can finalize a new replacement submission early via finalize_submission_early even
      -- when the prior finalization's self-review assignment moved onto the replacement submission!
      DECLARE
        v_sr_rubric bigint;
        v_fin_first_res json;
        v_fin_again_res json;
        v_srs_reopen bigint;
        v_a_reopen bigint;
        v_sub_ro_1 bigint;
        v_sub_ro_2 bigint;
      BEGIN
        PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
        PERFORM pg_temp.ok(
          public.authorize_to_create_own_due_date_extension(pg_temp.p(15), NULL, v_a_fin, 991101, pg_temp.p(15), 24, 1) = true,
          'authorize_to_create_own_due_date_extension permits token request after instructor reopens finalized student'
        );
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

        -- Full end-to-end finalize -> reopen -> replacement submission (moves self-review!) -> re-finalize
        INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset)
        VALUES (991101, true, true, 24)
        RETURNING id INTO v_srs_reopen;

        INSERT INTO public.assignments (
          class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
          group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
        ) VALUES (
          991101, 'Reopen Re-Finalize Test', 'reopen-refinalize', 'test',
          now() - interval '2 days', now() + interval '2 days', 100, 0,
          'individual', v_srs_reopen, 0, true, true
        )
        RETURNING id INTO v_a_reopen;

        INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
        VALUES (991101, v_a_reopen, 'Self Review Reopen', 'self-review')
        RETURNING id INTO v_sr_rubric;
        UPDATE public.assignments SET self_review_rubric_id = v_sr_rubric WHERE id = v_a_reopen;

        INSERT INTO public.submissions (
          assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
          is_active, is_not_graded, ingestion_pending, submitted_via
        ) VALUES (
          v_a_reopen, 991101, pg_temp.p(15), 'org/ro-repo', 'ro-sha-1', 1, 1,
          true, false, false, 'git'
        )
        RETURNING id INTO v_sub_ro_1;

        -- 1. First early finalization creates negative exception + self-review on v_sub_ro_1
        PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
        v_fin_first_res := public.finalize_submission_early(v_a_reopen, pg_temp.p(15));
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
        PERFORM pg_temp.ok(
          (v_fin_first_res->>'success')::boolean = true,
          'initial finalize_submission_early succeeds: ' || v_fin_first_res::text
        );

        -- 2. Instructor reopens submissions with a positive +48h extension
        INSERT INTO public.assignment_due_date_exceptions (
          assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note
        ) VALUES (
          v_a_reopen, 991101, pg_temp.p(15), pg_temp.p(1), 48, 0, 0, 'Instructor reopens for resubmission'
        );

        -- 3. Student submits replacement v_sub_ro_2 (deactivation trigger moves existing self-review onto v_sub_ro_2!)
        INSERT INTO public.submissions (
          assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
          is_active, is_not_graded, ingestion_pending, submitted_via
        ) VALUES (
          v_a_reopen, 991101, pg_temp.p(15), 'org/ro-repo', 'ro-sha-2', 2, 1,
          true, false, false, 'git'
        )
        RETURNING id INTO v_sub_ro_2;

        SET CONSTRAINTS ALL IMMEDIATE;
        SET CONSTRAINTS ALL DEFERRED;

        -- 4. Attempting to finalize while a newer deferred submission is syncing must be rejected!
        DECLARE
          v_ro_pending_lease uuid := gen_random_uuid();
          v_ro_pending_sub bigint;
          v_fin_pending_res json;
        BEGIN
          v_ro_pending_sub := public.create_submission_with_ingestion_lease(
            v_a_reopen, 991101, 'org/ro-repo', NULL, 'ro-sha-pending', 3, 1, v_ro_pending_lease, pg_temp.p(15), NULL, NULL, false
          );
          PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
          v_fin_pending_res := public.finalize_submission_early(v_a_reopen, pg_temp.p(15));
          PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
          PERFORM pg_temp.ok(
            (v_fin_pending_res->>'success')::boolean = false
            AND (v_fin_pending_res->>'error') ILIKE '%syncing%',
            'finalize_submission_early refuses to freeze older submission while replacement is syncing: ' || v_fin_pending_res::text
          );
          PERFORM public.complete_pr_submission_ingestion_lease(v_ro_pending_sub, v_ro_pending_lease, true);
          SET CONSTRAINTS ALL IMMEDIATE;
          SET CONSTRAINTS ALL DEFERRED;
        END;

        -- 4b. If instructor disables allow_early after reopening, finalize_submission_early must reject!
        UPDATE public.assignment_self_review_settings SET allow_early = false WHERE id = v_srs_reopen;
        PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
        v_fin_again_res := public.finalize_submission_early(v_a_reopen, pg_temp.p(15));
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
        PERFORM pg_temp.ok(
          (v_fin_again_res->>'success')::boolean = false
          AND (v_fin_again_res->>'error') ILIKE '%not enabled%'
          AND public._active_early_finalization_at(v_a_reopen, pg_temp.p(15), NULL) IS NULL,
          'finalize_submission_early rejects re-finalizing reopened submission when allow_early is disabled: ' || v_fin_again_res::text
        );
        UPDATE public.assignment_self_review_settings SET allow_early = true WHERE id = v_srs_reopen;

        -- 5. Student re-finalizes after sync finishes: must succeed and reuse the moved self-review assignment!
        PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
        v_fin_again_res := public.finalize_submission_early(v_a_reopen, pg_temp.p(15));
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
        PERFORM pg_temp.ok(
          (v_fin_again_res->>'success')::boolean = true
          AND (
            SELECT COUNT(*)
            FROM public.review_assignments
            WHERE assignment_id = v_a_reopen
              AND assignee_profile_id = pg_temp.p(15)
              AND rubric_id = v_sr_rubric
          ) = 1
          AND public._active_early_finalization_at(v_a_reopen, pg_temp.p(15), NULL) IS NOT NULL,
          'finalize_submission_early succeeds again after reopen + replacement submission and reuses the moved self-review: ' || v_fin_again_res::text
        );

        -- 6. If instructor reopens again after the self-review was completed, finalize_submission_early must reject!
        UPDATE public.review_assignments
        SET completed_at = now()
        WHERE assignment_id = v_a_reopen
          AND assignee_profile_id = pg_temp.p(15)
          AND rubric_id = v_sr_rubric;
        INSERT INTO public.assignment_due_date_exceptions (
          assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note
        ) VALUES (
          v_a_reopen, 991101, pg_temp.p(15), pg_temp.p(1), 48, 0, 0, 'Instructor reopens after completed self-review'
        );
        PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
        v_fin_again_res := public.finalize_submission_early(v_a_reopen, pg_temp.p(15));
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
        PERFORM pg_temp.ok(
          (v_fin_again_res->>'success')::boolean = false
          AND (v_fin_again_res->>'error') = 'Self review already completed'
          AND public._active_early_finalization_at(v_a_reopen, pg_temp.p(15), NULL) IS NULL,
          'finalize_submission_early rejects re-finalizing an already completed self-review without locking deadline: ' || v_fin_again_res::text
        );
      END;

      -- Verified live PR head (p_verified_live_head = true) is NOT marked out-of-order even if an
      -- earlier submission holds a newer last_pr_event_updated_at.
      DECLARE
        v_srs_vlh bigint;
        v_a_vlh bigint;
        v_vlh_old bigint;
        v_vlh_live bigint;
      BEGIN
        INSERT INTO public.assignment_self_review_settings (class_id)
        VALUES (991101)
        RETURNING id INTO v_srs_vlh;

        INSERT INTO public.assignments (
          class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
          group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
          skip_repo_setup, submission_mode, pr_identification
        ) VALUES (
          991101, 'PR Verified Live Head', 'pr-verified-live-head', 'test',
          now() - interval '2 days', now() + interval '2 days', 100, 0,
          'individual', v_srs_vlh, 0, true, true, 'pr', 'base_branch'
        )
        RETURNING id INTO v_a_vlh;

        v_vlh_old := public.ingest_pr_submission(
          v_a_vlh, 'org/vlh-pr', 91, 'base-1', 'sha-old', 'open',
          pg_temp.p(15), NULL, true, false, false, NULL, false, now(), true, true, true
        );
        UPDATE public.submissions SET ingestion_pending = false WHERE id = v_vlh_old;

        -- Delayed synchronize for the verified live head with older event timestamp AND matching
        -- observed latest PR row (v_vlh_old) still defer-activates.
        v_vlh_live := public.ingest_pr_submission(
          v_a_vlh, 'org/vlh-pr', 91, 'base-2', 'sha-live', 'open',
          pg_temp.p(15), NULL, false, false, false, v_vlh_old, true, now() - interval '2 minutes', true, true, true
        );

        PERFORM pg_temp.ok(
          v_vlh_live IS NOT NULL
          AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_vlh_live) = true,
          'verified live PR head with matching observed latest row retains activate_on_ingestion_complete'
        );

        -- Concurrent newer push arrives AFTER preflight read v_vlh_old: a stale p_verified_live_head = true
        -- referencing v_vlh_old must NOT defer-activate over the newer push and must flag reconciliation!
        DECLARE
          v_vlh_newer bigint;
          v_vlh_raced bigint;
        BEGIN
          v_vlh_newer := public.ingest_pr_submission(
            v_a_vlh, 'org/vlh-pr', 91, 'base-3', 'sha-newer', 'open',
            pg_temp.p(15), NULL, false, false, false, NULL, true, now() + interval '1 minute', false, true, true
          );
          v_vlh_raced := public.ingest_pr_submission(
            v_a_vlh, 'org/vlh-pr', 91, 'base-4', 'sha-raced-old', 'open',
            pg_temp.p(15), NULL, false, false, false, v_vlh_old, true, now() - interval '1 minute', true, true, true
          );
          PERFORM pg_temp.ok(
            v_vlh_newer IS NOT NULL
            AND v_vlh_raced IS NOT NULL
            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_vlh_raced) = false
            AND (SELECT needs_live_head_reconciliation FROM public.submissions WHERE id = v_vlh_raced) = true,
            'stale p_verified_live_head referencing superseded latest row stays inactive and flags reconciliation'
          );
        END;
      END;

      -- Delayed PR rollback webhook must NOT override a newer manual submission_set_active selection!
      DECLARE
        v_srs_man bigint;
        v_a_man bigint;
        v_pr_man_a bigint;
        v_pr_man_b bigint;
        v_man_rb bigint;
      BEGIN
        INSERT INTO public.assignment_self_review_settings (class_id)
        VALUES (991101)
        RETURNING id INTO v_srs_man;

        INSERT INTO public.assignments (
          class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
          group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
          skip_repo_setup, submission_mode, pr_identification
        ) VALUES (
          991101, 'PR Manual Override Guard', 'pr-man-override-guard', 'test',
          now() - interval '2 days', now() + interval '2 days', 100, 0,
          'individual', v_srs_man, 0, true, true, 'pr', 'base_branch'
        )
        RETURNING id INTO v_a_man;

        v_pr_man_a := public.ingest_pr_submission(
          v_a_man, 'org/man-pr', 88, 'base-a', 'sha-a', 'open',
          pg_temp.p(15), NULL, true, false, false, NULL, false, now() - interval '10 minutes', true, true, true
        );
        UPDATE public.submissions SET ingestion_pending = false WHERE id = v_pr_man_a;

        v_pr_man_b := public.ingest_pr_submission(
          v_a_man, 'org/man-pr', 88, 'base-b', 'sha-b', 'open',
          pg_temp.p(15), NULL, false, false, false, NULL, true, now() - interval '5 minutes', true, true, true
        );
        UPDATE public.submissions SET is_active = false WHERE id = v_pr_man_a;
        UPDATE public.submissions SET ingestion_pending = false, is_active = true WHERE id = v_pr_man_b;

        -- Student manually selects B at now() (sets manually_activated_at = now())
        PERFORM pg_temp.as_user(pg_temp.u('s_tok'));
        PERFORM public.submission_set_active(v_pr_man_b);
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

        -- Delayed rollback webhook targeting A with timestamp 1 minute earlier (newer than A's -10m,
        -- but OLDER than B's manually_activated_at = now()) must NOT displace B!
        v_man_rb := public.ingest_pr_submission(
          v_a_man, 'org/man-pr', 88, 'base-a', 'sha-a', 'open',
          pg_temp.p(15), NULL, false, true, false, v_pr_man_b, true, now() - interval '1 minute', true, true, true
        );

        PERFORM pg_temp.ok(
          v_man_rb IS NULL
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_man_b) = true
          AND (SELECT is_active FROM public.submissions WHERE id = v_pr_man_a) = false,
          'delayed PR rollback webhook older than manually_activated_at does not displace manual selection'
        );

        -- Delayed previously unseen commit C with timestamp older than B's manually_activated_at
        -- (passing p_require_already_confirmed = false, matching ordinary github-repo-webhook calls)
        -- must be recorded inactive with activate_on_ingestion_complete = false!
        DECLARE
          v_pr_man_c bigint;
          v_fin_rb_blocked boolean := false;
        BEGIN
          v_pr_man_c := public.ingest_pr_submission(
            v_a_man, 'org/man-pr', 88, 'base-c', 'sha-c-unseen', 'open',
            pg_temp.p(15), NULL, false, false, false, NULL, false, now() - interval '30 seconds', true, true, true
          );
          PERFORM pg_temp.ok(
            v_pr_man_c IS NOT NULL
            AND (SELECT is_active FROM public.submissions WHERE id = v_pr_man_b) = true
            AND (SELECT is_active FROM public.submissions WHERE id = v_pr_man_c) = false
            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pr_man_c) = false,
            'delayed unseen PR push older than manually_activated_at stays inactive without deferred activation'
          );

          -- Delayed PR rollback back to A after student finalized B early must be rejected even if
          -- the rollback push timestamp predates finalization!
          INSERT INTO public.assignment_due_date_exceptions (
            assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
          ) VALUES (
            v_a_man, 991101, pg_temp.p(15), pg_temp.p(15), -48, 0, 0
          );
          UPDATE public.submissions SET manually_activated_at = NULL WHERE id = v_pr_man_b;

          BEGIN
            PERFORM public.ingest_pr_submission(
              v_a_man, 'org/man-pr', 88, 'base-a', 'sha-a', 'open',
              pg_temp.p(15), NULL, false, true, false, v_pr_man_b, true, now() - interval '2 minutes', true, true, true
            );
          EXCEPTION WHEN check_violation THEN
            v_fin_rb_blocked := true;
          END;
          PERFORM pg_temp.ok(
            v_fin_rb_blocked = true
            AND (SELECT is_active FROM public.submissions WHERE id = v_pr_man_b) = true
            AND (SELECT is_active FROM public.submissions WHERE id = v_pr_man_a) = false,
            'delayed PR rollback webhook does not displace an early-finalized active submission'
          );
        END;
      END;
    END;

    -- 2 & 3. Group deadline excludes prior individual early-finalization AND group late-token
    -- eligibility allows extension when at least one member has remaining tokens.
    -- Fresh class 991109 (late_tokens_per_student = 2) with two students:
    --   pg_temp.p(91) (u('s1')) has 2 tokens remaining
    --   pg_temp.p(93) (u('s2')) has 0 tokens remaining (spent 2 on another assignment)
    INSERT INTO public.classes (id, name, slug, time_zone, late_tokens_per_student)
    VALUES (991109, 'Group Policy Test Class', 'grp-policy-test-991109', 'America/New_York', 2);

    INSERT INTO public.profiles (id, class_id, is_private_profile, name)
    VALUES
      (pg_temp.p(91), 991109, true, 'gp-s1-priv'),
      (pg_temp.p(92), 991109, false, 'gp-s1-pub'),
      (pg_temp.p(93), 991109, true, 'gp-s2-priv'),
      (pg_temp.p(94), 991109, false, 'gp-s2-pub');

    INSERT INTO public.user_roles (user_id, class_id, role, public_profile_id, private_profile_id)
    VALUES
      (pg_temp.u('s1'), 991109, 'student', pg_temp.p(92), pg_temp.p(91)),
      (pg_temp.u('s2'), 991109, 'student', pg_temp.p(94), pg_temp.p(93));

    INSERT INTO public.assignment_self_review_settings (class_id)
    VALUES (991109)
    RETURNING id INTO v_srs_grp_pol;

    INSERT INTO public.assignments (
      class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
      group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
      skip_repo_setup, submission_mode, pr_identification
    ) VALUES (
      991109, 'Group Policy Assignment', 'grp-policy-asgn', 'test',
      now() - interval '3 days', now() - interval '1 hour', 100, 0,
      'groups', v_srs_grp_pol, 2, false,
      true, 'pr', 'base_branch'
    )
    RETURNING id INTO v_a_grp_pol;

    -- Another assignment in the same class where s2 spent all 2 class tokens
    INSERT INTO public.assignment_self_review_settings (class_id)
    VALUES (991109)
    RETURNING id INTO v_srs_other;

    INSERT INTO public.assignments (
      class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
      group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
    ) VALUES (
      991109, 'Prior Assignment', 'grp-policy-prior', 'test',
      now() - interval '10 days', now() - interval '5 days', 100, 0,
      'individual', v_srs_other, 2, true, true
    )
    RETURNING id INTO v_a_other;

    INSERT INTO public.assignment_due_date_exceptions (
      assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
    ) VALUES (
      v_a_other, 991109, pg_temp.p(93), pg_temp.p(93), 48, 0, 2
    );

    -- Give s1 a prior individual negative early-finalization exception (-24h) AND a reopening
    -- offset (+24h = 0h net) on v_a_grp_pol BEFORE joining group: neither may shorten OR inflate
    -- the group's deadline!
    INSERT INTO public.assignment_due_date_exceptions (
      assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
    ) VALUES
      (v_a_grp_pol, 991109, pg_temp.p(91), pg_temp.p(91), -24, 0, 0),
      (v_a_grp_pol, 991109, pg_temp.p(91), pg_temp.p(91), 24, 0, 0);

    INSERT INTO public.assignment_groups (assignment_id, class_id, name)
    VALUES (v_a_grp_pol, 991109, 'Mixed Balance Group')
    RETURNING id INTO v_grp_pol_id;

    INSERT INTO public.assignment_groups_members (assignment_id, assignment_group_id, class_id, profile_id, added_by)
    VALUES
      (v_a_grp_pol, v_grp_pol_id, 991109, pg_temp.p(91), pg_temp.p(91)),
      (v_a_grp_pol, v_grp_pol_id, 991109, pg_temp.p(93), pg_temp.p(91));

    -- 2. Verify prior individual negative exception does NOT shorten group deadline
    v_grp_due := public.calculate_final_due_date(v_a_grp_pol, pg_temp.p(91), v_grp_pol_id);
    SELECT w.effective_due, w.ready_at
    INTO v_grp_win_due, v_grp_win_ready
    FROM public._auto_assign_submission_ready_window(
      v_a_grp_pol, 991109, (SELECT due_date FROM public.assignments WHERE id = v_a_grp_pol),
      false, 2, 2, NULL, v_grp_pol_id
    ) w;

    PERFORM pg_temp.ok(
      v_grp_due = (SELECT due_date FROM public.assignments WHERE id = v_a_grp_pol)
      AND v_grp_win_due = (SELECT due_date FROM public.assignments WHERE id = v_a_grp_pol)
      AND v_grp_win_ready = v_grp_win_due + interval '48 hours',
      'individual early finalization does not shorten group deadline, and ready window reflects member with 2 remaining tokens'
    );

    -- 3a. Manual authorization succeeds for s1 (has 2 tokens) and fails for s2 (has 0 tokens)
    PERFORM pg_temp.as_user(pg_temp.u('s1'));
    v_auth_ok := public.authorize_to_create_own_due_date_extension(NULL, v_grp_pol_id, v_a_grp_pol, 991109, pg_temp.p(91), 24, 1);
    PERFORM pg_temp.as_user(pg_temp.u('s2'));
    v_auth_exhausted := public.authorize_to_create_own_due_date_extension(NULL, v_grp_pol_id, v_a_grp_pol, 991109, pg_temp.p(93), 24, 1);
    PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

    PERFORM pg_temp.ok(
      v_auth_ok = true AND v_auth_exhausted = false,
      'authorize_to_create_own_due_date_extension allows group extension when requesting member has tokens even if teammate has 0'
    );

    -- 3b. Automatic PR ingestion succeeds using s1's remaining token (consumes 1 for the group -> s1 now has 1 left, s2 has -1)
    v_pr_auto_id := public.ingest_pr_submission(
      v_a_grp_pol, 'org/grp-pol-pr', 77, 'grp-base-1', 'grp-pr-sha-1', 'open',
      NULL, v_grp_pol_id, true, false, false, NULL, false, now(), true, true, true
    );

    PERFORM pg_temp.ok(
      v_pr_auto_id IS NOT NULL
      AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_a_grp_pol AND assignment_group_id = v_grp_pol_id) = 1,
      'ingest_pr_submission auto-applies 1 late token for mixed-balance group when a member has tokens left'
    );

    -- 3c. Move due date back 49h so 2 more tokens would be needed (s1 only has 1 left, s2 has -1):
    -- apply_late_token_extension must reject (tokens_remaining = 1 < 2), and accept 1 token.
    UPDATE public.assignments SET due_date = now() - interval '49 hours' WHERE id = v_a_grp_pol;
    v_apply_res := public.apply_late_token_extension(v_a_grp_pol, NULL, v_grp_pol_id, 991109, pg_temp.p(91), 48, 2);
    PERFORM pg_temp.ok(
      (v_apply_res->>'success')::boolean = false
      AND (v_apply_res->>'tokens_remaining')::integer = 1,
      'apply_late_token_extension reports 1 remaining token for mixed-balance group after first deduction: ' || v_apply_res::text
    );

    v_apply_res := public.apply_late_token_extension(v_a_grp_pol, NULL, v_grp_pol_id, 991109, pg_temp.p(91), 24, 1);
    PERFORM pg_temp.ok(
      (v_apply_res->>'success')::boolean = true,
      'apply_late_token_extension spends final remaining member token for mixed-balance group'
    );

    -- Now ALL members have <= 0 remaining tokens (s1 = 0, s2 = -2): next attempt must fail
    UPDATE public.assignments SET due_date = now() - interval '73 hours' WHERE id = v_a_grp_pol;
    v_apply_res := public.apply_late_token_extension(v_a_grp_pol, NULL, v_grp_pol_id, 991109, pg_temp.p(91), 24, 1);
    PERFORM pg_temp.ok(
      (v_apply_res->>'success')::boolean = false
      AND (v_apply_res->>'tokens_remaining')::integer = 0,
      'apply_late_token_extension rejects group once all members have exhausted their tokens'
    );

    -- Unverified on-time rollback (p_verified_live_head = false, when a later post-deadline
    -- commit C was rejected so GitHub live HEAD is C rather than A):
    -- 1. A rollback to A with timestamp T3 > T2 (B) reactivates A.
    -- 2. A stale rollback to B with timestamp T1.5 < T3 returns NULL and keeps A active.
    DECLARE
      v_srs_unv_rb bigint;
      v_a_unv_rb bigint;
      v_unv_a bigint;
      v_unv_b bigint;
      v_unv_react bigint;
      v_unv_stale bigint;
      v_t1 timestamptz := now() - interval '4 hours';
      v_t2 timestamptz := now() - interval '3 hours';
      v_t3 timestamptz := now() - interval '2 hours';
    BEGIN
      INSERT INTO public.assignment_self_review_settings (class_id)
      VALUES (991109)
      RETURNING id INTO v_srs_unv_rb;

      INSERT INTO public.assignments (
        class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
        group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
        skip_repo_setup, submission_mode, pr_identification
      ) VALUES (
        991109, 'PR Unverified Rollback Guard', 'pr-unverified-rb-guard', 'test',
        now() - interval '2 days', now() - interval '1 hour', 100, 0,
        'individual', v_srs_unv_rb, 0, true, true, 'pr', 'base_branch'
      )
      RETURNING id INTO v_a_unv_rb;

      v_unv_a := public.ingest_pr_submission(
        v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-a', 'sha-unv-a', 'open',
        pg_temp.p(91), NULL, true, false, false, NULL, false, v_t1, false, true, true
      );
      UPDATE public.submissions SET ingestion_pending = false WHERE id = v_unv_a;

      v_unv_b := public.ingest_pr_submission(
        v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-b', 'sha-unv-b', 'open',
        pg_temp.p(91), NULL, false, false, false, NULL, true, v_t2, false, true, true
      );
      UPDATE public.submissions SET is_active = false WHERE id = v_unv_a;
      UPDATE public.submissions SET ingestion_pending = false, is_active = true WHERE id = v_unv_b;

      -- On-time force-push rollback back to A at T3 (newer than B's T2) arrives after a post-deadline
      -- push C was rejected, so webhook passes p_verified_live_head = false: must reactivate A!
      v_unv_react := public.ingest_pr_submission(
        v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-a', 'sha-unv-a', 'open',
        pg_temp.p(91), NULL, false, true, false, v_unv_b, true, v_t3, false, false, true
      );
      PERFORM pg_temp.ok(
        v_unv_react = v_unv_a
        AND (SELECT is_active FROM public.submissions WHERE id = v_unv_a) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_unv_b) = false,
        'unverified on-time PR rollback newer than active head reactivates last eligible head'
      );

      -- Stale unverified rollback back to B with timestamp T2 < T3 must return NULL and keep A active
      v_unv_stale := public.ingest_pr_submission(
        v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-b', 'sha-unv-b', 'open',
        pg_temp.p(91), NULL, false, true, false, v_unv_a, true, v_t2, false, false, true
      );
      PERFORM pg_temp.ok(
        v_unv_stale IS NULL
        AND (SELECT is_active FROM public.submissions WHERE id = v_unv_a) = true
        AND (SELECT is_active FROM public.submissions WHERE id = v_unv_b) = false,
        'stale unverified PR rollback older than recorded sibling timestamp returns NULL'
      );

      -- Explicit UI reconfirmation (p_activate_existing = true, p_require_already_confirmed = false)
      -- of already-active A with a post-deadline GitHub pr.updated_at must NOT advance A's
      -- last_pr_event_updated_at (so a delayed on-time push C at T3 + 15m is not suppressed).
      DECLARE
        v_reconf_a bigint;
        v_delayed_c bigint;
      BEGIN
        v_reconf_a := public.ingest_pr_submission(
          v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-a', 'sha-unv-a', 'open',
          pg_temp.p(91), NULL, false, true, false, v_unv_a, false, now(), true, false, true
        );
        PERFORM pg_temp.ok(
          v_reconf_a = v_unv_a
          AND (SELECT last_pr_event_updated_at FROM public.submissions WHERE id = v_unv_a) = v_t3,
          'explicit UI reconfirmation preserves recorded push timestamp on existing active PR submission'
        );

        v_delayed_c := public.ingest_pr_submission(
          v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-c', 'sha-unv-c', 'open',
          pg_temp.p(91), NULL, false, false, false, NULL, false, v_t3 + interval '15 minutes', false, true, true
        );
        PERFORM pg_temp.ok(
          v_delayed_c IS NOT NULL
          AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_delayed_c) = true,
          'delayed on-time PR push after explicit UI reconfirmation is not suppressed as out-of-order'
        );
      END;

      -- Unconfirmed manual PR candidate rollback protection: B@T2 -> post-deadline rollback A@now()
      -- followed by delayed original A@T1 must NOT backdate last_head_event_at to T1, so initial
      -- confirmation after due_date is rejected.
      DECLARE
        v_srs_cand_rb bigint;
        v_a_cand_rb bigint;
        v_cand_blocked boolean := false;
      BEGIN
        INSERT INTO public.assignment_self_review_settings (class_id)
        VALUES (991109)
        RETURNING id INTO v_srs_cand_rb;

        INSERT INTO public.assignments (
          class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
          group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date,
          skip_repo_setup, submission_mode, pr_identification
        ) VALUES (
          991109, 'PR Candidate Rollback Backdate Test', 'pr-cand-rb-backdate', 'test',
          now() - interval '2 days', now() - interval '1 hour', 100, 0,
          'individual', v_srs_cand_rb, 0, true, true, 'pr', 'manual'
        )
        RETURNING id INTO v_a_cand_rb;

        -- 1. B@T2 -> post-deadline rollback A@now() -> delayed original A@T1 cannot backdate A
        PERFORM public.ingest_pr_submission(
          v_a_cand_rb, 'org/cand-rb-pr', 105, 'cb', 'sha-b', 'open',
          pg_temp.p(91), NULL, false, false, false, NULL, false, v_t2, false, true, true
        );
        PERFORM public.ingest_pr_submission(
          v_a_cand_rb, 'org/cand-rb-pr', 105, 'cb', 'sha-a', 'open',
          pg_temp.p(91), NULL, false, false, false, NULL, false, now(), false, true, true
        );
        PERFORM public.ingest_pr_submission(
          v_a_cand_rb, 'org/cand-rb-pr', 105, 'cb', 'sha-a', 'open',
          pg_temp.p(91), NULL, false, false, false, NULL, false, v_t1, false, true, true
        );

        BEGIN
          PERFORM public.ingest_pr_submission(
            v_a_cand_rb, 'org/cand-rb-pr', 105, 'cb', 'sha-a', 'open',
            pg_temp.p(91), NULL, false, true, false, NULL, false, now(), true, true, true
          );
        EXCEPTION WHEN check_violation THEN
          v_cand_blocked := true;
        END;
        PERFORM pg_temp.ok(
          v_cand_blocked = true
          AND (SELECT last_head_event_at > v_t2 FROM public.submission_pr_links WHERE assignment_id = v_a_cand_rb AND pr_number = 105),
          'delayed unconfirmed candidate event for earlier SHA A cannot backdate a post-deadline rollback to A'
        );

        -- 2. Repeated-SHA rollback arriving BEFORE intermediate B: A@T1 (on-time) -> A@now() (late rollback)
        -- advances last_head_event_at to now(), while a non-head lifecycle event (p_allow_auto_late_tokens=false)
        -- does NOT overwrite an on-time push timestamp!
        DECLARE
          v_cand_rep_blocked boolean := false;
        BEGIN
          PERFORM public.ingest_pr_submission(
            v_a_cand_rb, 'org/cand-rb-pr', 106, 'cb', 'sha-a', 'open',
            pg_temp.p(91), NULL, false, false, false, NULL, false, v_t1, false, true, true
          );
          -- Non-head lifecycle edit at now() preserves v_t1
          PERFORM public.ingest_pr_submission(
            v_a_cand_rb, 'org/cand-rb-pr', 106, 'cb', 'sha-a', 'open',
            pg_temp.p(91), NULL, false, false, false, NULL, false, now(), false, true, false
          );
          PERFORM pg_temp.ok(
            (SELECT last_head_event_at = v_t1 FROM public.submission_pr_links WHERE assignment_id = v_a_cand_rb AND pr_number = 106),
            'non-head lifecycle event preserves recorded candidate push timestamp'
          );
          -- Head-changing rollback to A at now() arriving before B advances last_head_event_at
          PERFORM public.ingest_pr_submission(
            v_a_cand_rb, 'org/cand-rb-pr', 106, 'cb', 'sha-a', 'open',
            pg_temp.p(91), NULL, false, false, false, NULL, false, now(), false, true, true
          );
          BEGIN
            PERFORM public.ingest_pr_submission(
              v_a_cand_rb, 'org/cand-rb-pr', 106, 'cb', 'sha-a', 'open',
              pg_temp.p(91), NULL, false, true, false, NULL, false, now(), true, true, true
            );
          EXCEPTION WHEN check_violation THEN
            v_cand_rep_blocked := true;
          END;
          PERFORM pg_temp.ok(
            v_cand_rep_blocked = true
            AND (SELECT last_head_event_at > v_t2 FROM public.submission_pr_links WHERE assignment_id = v_a_cand_rb AND pr_number = 106),
            'head-changing rollback to repeated SHA A arriving before B advances candidate timestamp and rejects post-deadline confirm'
          );
        END;

        -- 3. Event-time ordering for deferred rollback concurrency guard: when pending lower-ordinal A
        -- has a newer rollback timestamp T3 > higher-ordinal active B (T2), a stale confirm expecting B
        -- sees A as the latest actionable row and does NOT cancel A's deferred rollback!
        DECLARE
          v_ord_a bigint;
          v_ord_b bigint;
          v_ord_rb bigint;
          v_ord_stale_conf bigint;
        BEGIN
          UPDATE public.assignments SET due_date = now() + interval '2 days' WHERE id = v_a_cand_rb;
          v_ord_a := public.ingest_pr_submission(
            v_a_cand_rb, 'org/ord-rb-pr', 107, 'ob', 'ord-a', 'open',
            pg_temp.p(91), NULL, false, true, false, NULL, false, v_t1, false, true, true
          );
          v_ord_b := public.ingest_pr_submission(
            v_a_cand_rb, 'org/ord-rb-pr', 107, 'ob', 'ord-b', 'open',
            pg_temp.p(91), NULL, false, false, false, NULL, false, v_t2, false, true, true
          );
          UPDATE public.submissions SET ingestion_pending = false WHERE id = v_ord_b;
          -- Intentional rollback to still-pending lower-ordinal A at T3 > T2
          v_ord_rb := public.ingest_pr_submission(
            v_a_cand_rb, 'org/ord-rb-pr', 107, 'ob', 'ord-a', 'open',
            pg_temp.p(91), NULL, false, true, false, v_ord_b, true, v_t3, true, false, true
          );
          -- Stale confirmation expecting B (started before rollback A) must return A and preserve A's deferred flag!
          v_ord_stale_conf := public.ingest_pr_submission(
            v_a_cand_rb, 'org/ord-rb-pr', 107, 'ob', 'ord-b', 'open',
            pg_temp.p(91), NULL, false, true, false, v_ord_b, false, now(), true, false, true
          );
          PERFORM pg_temp.ok(
            v_ord_rb = v_ord_a
            AND v_ord_stale_conf = v_ord_a
            AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_ord_a) = true,
            'event-time concurrency guard lets pending rollback A outrank older higher-ordinal active B'
          );
        END;
      END;

      -- Reminder capability check: staff moved to a custom role WITHOUT grade_submissions must
      -- NOT receive reminder emails and MUST be counted in disabled_grader_review_count.
      DECLARE
        v_custom_role_id bigint;
        v_no_grade_ra bigint;
        v_no_grade_sr bigint;
        v_no_grade_sub bigint;
        v_no_grade_rubric bigint;
        v_no_grade_rem_res jsonb;
        v_no_grade_sum jsonb;
      BEGIN
        INSERT INTO public.class_roles (class_id, name)
        VALUES (991109, 'Read-Only Observer TA')
        RETURNING id INTO v_custom_role_id;

        -- trg_class_roles_copy_default_grader_role copies default grader capabilities on insert;
        -- remove grade_submissions to simulate an instructor stripping grading permission.
        DELETE FROM public.role_capabilities
        WHERE role_id = v_custom_role_id
          AND capability = 'grade_submissions';

        INSERT INTO public.profiles (id, class_id, is_private_profile, name)
        VALUES
          (pg_temp.p(95), 991109, true, 'obs-ta-priv'),
          (pg_temp.p(96), 991109, false, 'obs-ta-pub');

        INSERT INTO public.user_roles (user_id, class_id, role, public_profile_id, private_profile_id, class_role_id)
        VALUES (pg_temp.u('g1'), 991109, 'grader', pg_temp.p(96), pg_temp.p(95), v_custom_role_id);

        INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
        VALUES (991109, v_a_unv_rb, 'Cap Test Rubric', 'grading-review')
        RETURNING id INTO v_no_grade_rubric;

        INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
        VALUES (991109, v_unv_a, v_no_grade_rubric, 'Grading', 0, 0, 0)
        RETURNING id INTO v_no_grade_sr;

        INSERT INTO public.review_assignments (
          class_id, assignment_id, submission_id, submission_review_id, rubric_id,
          assignee_profile_id, due_date
        ) VALUES (
          991109, v_a_unv_rb, v_unv_a, v_no_grade_sr, v_no_grade_rubric,
          pg_temp.p(95), now() - interval '2 hours'
        )
        RETURNING id INTO v_no_grade_ra;

        INSERT INTO public.course_grading_reminder_settings (class_id, upcoming_enabled, overdue_enabled)
        VALUES (991109, true, true)
        ON CONFLICT (class_id) DO UPDATE SET upcoming_enabled = true, overdue_enabled = true;

        v_no_grade_rem_res := public.process_course_grading_reminders(991109);
        v_no_grade_sum := public.get_course_grading_reminder_summary(991109);
        PERFORM pg_temp.ok(
          (v_no_grade_rem_res->>'overdue_sent')::integer = 0
          AND (v_no_grade_sum->>'overdue_review_count')::integer = 0
          AND (v_no_grade_sum->>'disabled_grader_review_count')::integer >= 1,
          'staff without grade_submissions capability are excluded from reminders and surfaced in inaccessible review summary: ' || v_no_grade_sum::text
        );

        -- Fileless two-phase upload cannot be manually activated via submission_set_active.
        DECLARE
          v_fileless_up_id bigint;
          v_fileless_act boolean;
        BEGIN
          PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', 'on', true);
          INSERT INTO public.submissions (
            assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
            is_active, is_not_graded, ingestion_pending, submitted_via
          ) VALUES (
            v_a_unv_rb, 991109, pg_temp.p(91), 'upload', 'empty-upload-sha', 0, 1,
            false, false, false, 'upload'
          )
          RETURNING id INTO v_fileless_up_id;
          PERFORM pg_catalog.set_config('pawtograder.insert_inactive_submission', '', true);

          PERFORM pg_temp.as_user(pg_temp.u('inst'));
          v_fileless_act := public.submission_set_active(v_fileless_up_id);
          PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
          PERFORM pg_temp.ok(
            v_fileless_act = false
            AND (SELECT is_active FROM public.submissions WHERE id = v_fileless_up_id) = false,
            'submission_set_active rejects activating a fileless two-phase upload'
          );
        END;

        -- Individual submission left active after a student joins a group on the same assignment
        -- must be excluded from auto-assignment planning, coverage, and cron selection.
        DECLARE
          v_srs_join bigint;
          v_a_join bigint;
          v_join_rubric bigint;
          v_join_part bigint;
          v_join_crit bigint;
          v_join_sub bigint;
          v_join_grp bigint;
          v_join_res jsonb;
          v_join_cov jsonb;
        BEGIN
          INSERT INTO public.assignment_self_review_settings (class_id)
          VALUES (991109)
          RETURNING id INTO v_srs_join;

          INSERT INTO public.assignments (
            class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
            group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
          ) VALUES (
            991109, 'Join Group Excludes Individual Test', 'join-grp-excl-indiv', 'test',
            now() - interval '5 days', now() - interval '2 days', 100, 0,
            'both', v_srs_join, 0, true, true
          )
          RETURNING id INTO v_a_join;

          INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
          VALUES (991109, v_a_join, 'Join Rubric', 'grading-review')
          RETURNING id INTO v_join_rubric;
          INSERT INTO public.rubric_parts (assignment_id, class_id, rubric_id, name, ordinal)
          VALUES (v_a_join, 991109, v_join_rubric, 'Part 1', 1)
          RETURNING id INTO v_join_part;
          INSERT INTO public.rubric_criteria (assignment_id, class_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
          VALUES (v_a_join, 991109, v_join_rubric, v_join_part, 'Crit 1', 1, 10, true)
          RETURNING id INTO v_join_crit;
          INSERT INTO public.rubric_checks (assignment_id, class_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
          VALUES (v_a_join, 991109, v_join_rubric, v_join_crit, 'Check 1', 1, 10, false, false, true);
          UPDATE public.assignments SET grading_rubric_id = v_join_rubric WHERE id = v_a_join;

          -- Add a grader with grade_submissions to class 991109
          INSERT INTO public.profiles (id, class_id, is_private_profile, name)
          VALUES
            (pg_temp.p(97), 991109, true, 'real-ta-priv'),
            (pg_temp.p(98), 991109, false, 'real-ta-pub');
          INSERT INTO public.user_roles (user_id, class_id, role, public_profile_id, private_profile_id)
          VALUES (pg_temp.u('g2'), 991109, 'grader', pg_temp.p(98), pg_temp.p(97));

          -- Student p(91) submits individually, THEN joins a group (leaving individual submission active)
          INSERT INTO public.submissions (
            assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
            is_active, is_not_graded, ingestion_pending, submitted_via
          ) VALUES (
            v_a_join, 991109, pg_temp.p(91), 'org/indiv-before-grp', 'indiv-sha', 1, 1,
            true, false, false, 'git'
          )
          RETURNING id INTO v_join_sub;

          INSERT INTO public.assignment_groups (assignment_id, class_id, name)
          VALUES (v_a_join, 991109, 'Joined Group')
          RETURNING id INTO v_join_grp;
          INSERT INTO public.assignment_groups_members (assignment_id, assignment_group_id, class_id, profile_id, added_by)
          VALUES (v_a_join, v_join_grp, 991109, pg_temp.p(91), pg_temp.p(91));

          INSERT INTO public.assignment_grading_policies (
            assignment_id, class_id, enabled, assignee_pool, review_due_hours
          ) VALUES (
            v_a_join, 991109, true, 'graders', 48
          )
          ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, assignee_pool = 'graders', review_due_hours = 48, next_check_at = NULL;

          v_join_cov := public.get_assignment_auto_assign_coverage(v_a_join);
          v_join_res := public._auto_assign_reviews_for_assignment(v_a_join);
          PERFORM pg_temp.ok(
            (v_join_cov->>'eligible_submission_count')::integer = 0
            AND (v_join_res->>'assigned_count')::integer = 0
            AND NOT (v_a_join = ANY(COALESCE(public._select_grading_automation_cron_assignments(), ARRAY[]::bigint[]))),
            'obsolete individual submission after student joins group is excluded from coverage, auto-assignment, and cron selection: cov=' || v_join_cov::text || ' res=' || v_join_res::text
          );

          -- An overdue review assignment on that obsolete individual submission must ALSO be
          -- excluded from grading reminders and reminder summary counts!
          DECLARE
            v_join_obs_sr bigint;
            v_join_obs_rem jsonb;
            v_join_obs_sum jsonb;
          BEGIN
            INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
            VALUES (991109, v_join_sub, v_join_rubric, 'Obsolete Indiv Grading', 0, 0, 0)
            ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
            RETURNING id INTO v_join_obs_sr;

            INSERT INTO public.review_assignments (
              class_id, assignment_id, submission_id, submission_review_id, rubric_id,
              assignee_profile_id, due_date
            ) VALUES (
              991109, v_a_join, v_join_sub, v_join_obs_sr, v_join_rubric,
              pg_temp.p(97), now() - interval '2 hours'
            );

            v_join_obs_rem := public.process_course_grading_reminders(991109);
            v_join_obs_sum := public.get_course_grading_reminder_summary(991109);
            PERFORM pg_temp.ok(
              (v_join_obs_rem->>'overdue_sent')::integer = 0
              AND (v_join_obs_sum->>'overdue_review_count')::integer = 0,
              'obsolete individual submission after student joins group is excluded from grading reminders and summary: ' || v_join_obs_sum::text
            );
          END;

          -- 1. Cross-member assignment token cap: when max_late_tokens = 1 and teammate p(91)
          --    spent 1 individual token (+24h) before joining group v_join_grp, teammate p(93)
          --    (with 0 prior tokens on this assignment) must NOT be allowed to spend another
          --    token on this assignment (across manual auth, auto apply, and ready window).
          DECLARE
            v_cap_auth boolean;
            v_cap_apply jsonb;
            v_cap_win record;
          BEGIN
            UPDATE public.assignments
            SET due_date = now() - interval '2 hours',
                max_late_tokens = 1,
                require_tokens_before_due_date = false
            WHERE id = v_a_join;

            -- Ensure p(93) has class tokens left and joins v_join_grp alongside p(91)
            UPDATE public.classes SET late_tokens_per_student = 5 WHERE id = 991109;
            INSERT INTO public.assignment_groups_members (assignment_id, assignment_group_id, class_id, profile_id, added_by)
            VALUES (v_a_join, v_join_grp, 991109, pg_temp.p(93), pg_temp.p(91))
            ON CONFLICT DO NOTHING;

            -- Teammate p(91) spent 1 individual token on v_a_join
            INSERT INTO public.assignment_due_date_exceptions (
              assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
            ) VALUES (
              v_a_join, 991109, pg_temp.p(91), pg_temp.p(91), 24, 0, 1
            );

            PERFORM pg_temp.as_user(pg_temp.u('s2'));
            v_cap_auth := public.authorize_to_create_own_due_date_extension(NULL, v_join_grp, v_a_join, 991109, pg_temp.p(93), 24, 1);
            PERFORM pg_temp.ok(
              public.authorize_to_create_own_due_date_extension(pg_temp.p(93), NULL, v_a_join, 991109, pg_temp.p(93), 24, 1) = false,
              'authorize_to_create_own_due_date_extension rejects individual token request once student belongs to a group'
            );
            PERFORM pg_temp.ok(
              public.get_group_assignment_late_tokens_used(v_a_join, v_join_grp) = 1,
              'get_group_assignment_late_tokens_used exposes teammate individual token usage to group member UI'
            );
            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

            SELECT * INTO v_cap_win
            FROM public._auto_assign_submission_ready_window(
              v_a_join, 991109, (SELECT due_date FROM public.assignments WHERE id = v_a_join),
              false, 1, 5, NULL, v_join_grp
            );

            UPDATE public.assignments SET due_date = now() - interval '26 hours' WHERE id = v_a_join;
            v_cap_apply := public.apply_late_token_extension(v_a_join, NULL, v_join_grp, 991109, pg_temp.p(93), 24, 1);

            PERFORM pg_temp.ok(
              v_cap_auth = false
              AND v_cap_win.ready_at = v_cap_win.effective_due
              AND (v_cap_apply->>'success')::boolean = false
              AND (v_cap_apply->>'tokens_remaining')::integer = 0,
              'cross-member assignment token cap counts teammate individual token extension across auth, ready window, and apply: ' || v_cap_apply::text
            );
          END;

          -- 2. Early finalization rejects fileless two-phase uploads AND avoids double-rounding
          --    1h 45m remaining into -2h -45m (so a +1h reopen immediately restores a future deadline).
          DECLARE
            v_srs_fin_chk bigint;
            v_a_fin_chk bigint;
            v_sr_fin_chk bigint;
            v_up_fin_sub bigint;
            v_fin_up_res json;
            v_fin_rnd_res json;
          BEGIN
            INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset)
            VALUES (991109, true, true, 24)
            RETURNING id INTO v_srs_fin_chk;

            INSERT INTO public.assignments (
              class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
              group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
            ) VALUES (
              991109, 'Finalize Upload & Rounding Test', 'fin-upload-round', 'test',
              now() - interval '1 day', now() + interval '1 hour 45 minutes', 100, 0,
              'individual', v_srs_fin_chk, 0, true, true
            )
            RETURNING id INTO v_a_fin_chk;

            INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
            VALUES (991109, v_a_fin_chk, 'Self Review Fin Chk', 'self-review')
            RETURNING id INTO v_sr_fin_chk;
            UPDATE public.assignments SET self_review_rubric_id = v_sr_fin_chk WHERE id = v_a_fin_chk;

            INSERT INTO public.submissions (
              assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
              is_active, is_not_graded, ingestion_pending, submitted_via
            ) VALUES (
              v_a_fin_chk, 991109, pg_temp.p(91), 'upload', 'fin-empty-up', 0, 1,
              true, false, false, 'upload'
            )
            RETURNING id INTO v_up_fin_sub;

            -- Fileless upload cannot be finalized early
            PERFORM pg_temp.as_user(pg_temp.u('s1'));
            v_fin_up_res := public.finalize_submission_early(v_a_fin_chk, pg_temp.p(91));
            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
            PERFORM pg_temp.ok(
              (v_fin_up_res->>'success')::boolean = false
              AND (v_fin_up_res->>'error') ILIKE '%no files%',
              'finalize_submission_early rejects fileless two-phase upload: ' || v_fin_up_res::text
            );

            -- Attach a file, finalize with 1h45m remaining -> offset must be -1h -45m (NOT -2h -45m),
            -- so adding a +1h reopen exception immediately yields a future deadline!
            INSERT INTO public.submission_files (
              submission_id, class_id, profile_id, name, contents, is_binary, file_size
            ) VALUES (
              v_up_fin_sub, 991109, pg_temp.p(91), 'answer.txt', 'done', false, 4
            );

            PERFORM pg_temp.as_user(pg_temp.u('s1'));
            v_fin_rnd_res := public.finalize_submission_early(v_a_fin_chk, pg_temp.p(91));
            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

            INSERT INTO public.assignment_due_date_exceptions (
              assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note
            ) VALUES (
              v_a_fin_chk, 991109, pg_temp.p(91), pg_temp.p(91), 1, 0, 0, 'Reopen by +1h'
            );

            PERFORM pg_temp.ok(
              (v_fin_rnd_res->>'success')::boolean = true
              AND public.calculate_final_due_date(v_a_fin_chk, pg_temp.p(91), NULL) > now() + interval '55 minutes',
              'finalize_submission_early splits whole-minute offset without double-rounding hours so +1h reopen stays ~1h in the future: ' || v_fin_rnd_res::text
            );

            -- 3. Stale explicit PR confirmation targeting an unconfirmed candidate whose head
            --    already advanced to a newer push B@T3 > A@T1 must return NULL without confirming;
            --    AND a merged PR lifecycle webhook (p_allow_auto_late_tokens = false) on existing
            --    submission A must NOT advance A's last_pr_event_updated_at!
            DECLARE
              v_stale_conf_res bigint;
              v_merge_a_ts_before timestamptz;
            BEGIN
              UPDATE public.assignments SET due_date = now() + interval '2 days' WHERE id = v_a_unv_rb;
              -- Record unconfirmed PR 108 at head B at T3 (note v_a_unv_rb already has PR 99 confirmed, so PR 108 stays unconfirmed!)
              PERFORM public.ingest_pr_submission(
                v_a_unv_rb, 'org/stale-cand-pr', 108, 'sb', 'stale-sha-b', 'open',
                pg_temp.p(91), NULL, false, false, false, NULL, false, v_t3, false, true, true
              );
              -- Stale pr-link-confirm read head A at T1 < T3 before B arrived: must return NULL & stay unconfirmed!
              v_stale_conf_res := public.ingest_pr_submission(
                v_a_unv_rb, 'org/stale-cand-pr', 108, 'sb', 'stale-sha-a', 'open',
                pg_temp.p(91), NULL, false, true, false, NULL, false, v_t1, false, true, true
              );
              PERFORM pg_temp.ok(
                v_stale_conf_res IS NULL
                AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_unv_rb AND pr_number = 108) = false,
                'stale explicit confirmation of superseded unconfirmed PR candidate head returns NULL without confirming'
              );

              -- Merged lifecycle webhook (p_allow_auto_late_tokens = false) on existing PR 99 head A
              -- updates pr_state = 'merged' WITHOUT advancing last_pr_event_updated_at!
              SELECT last_pr_event_updated_at INTO v_merge_a_ts_before FROM public.submissions WHERE id = v_unv_a;
              PERFORM public.ingest_pr_submission(
                v_a_unv_rb, 'org/unv-rb-pr', 99, 'base-a', 'sha-unv-a', 'merged',
                pg_temp.p(91), NULL, false, false, false, NULL, false, now() + interval '1 hour', false, false, false
              );
              PERFORM pg_temp.ok(
                (SELECT pr_state FROM public.submissions WHERE id = v_unv_a) = 'merged'
                AND (SELECT last_pr_event_updated_at FROM public.submissions WHERE id = v_unv_a) = v_merge_a_ts_before,
                'merged PR lifecycle webhook preserves existing submission push ordering timestamp'
              );
            END;

            -- 4. Enforcing require_tokens_before_due_date on reopened submissions: after a reopened
            --    deadline passes, authorize_to_create_own_due_date_extension must return false!
            DECLARE
              v_reopen_exp_auth boolean;
            BEGIN
              UPDATE public.assignments
              SET due_date = now() - interval '3 hours',
                  max_late_tokens = 2,
                  require_tokens_before_due_date = true
              WHERE id = v_a_fin_chk;

              PERFORM pg_temp.as_user(pg_temp.u('s1'));
              v_reopen_exp_auth := public.authorize_to_create_own_due_date_extension(
                pg_temp.p(91), NULL, v_a_fin_chk, 991109, pg_temp.p(91), 24, 1
              );
              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
              PERFORM pg_temp.ok(
                v_reopen_exp_auth = false,
                'authorize_to_create_own_due_date_extension rejects student token request after reopened deadline passes'
              );
            END;

            -- 5. Auto-assignment defers grading while a replacement submission holds a live
            --    deferred-activation lease, and assigns the replacement once ingestion completes!
            DECLARE
              v_def_grp_sub_old bigint;
              v_def_grp_sub_new bigint;
              v_def_lease uuid := gen_random_uuid();
              v_def_res1 jsonb;
              v_def_res2 jsonb;
            BEGIN
              UPDATE public.assignments
              SET due_date = now() - interval '48 hours',
                  max_late_tokens = 0,
                  require_tokens_before_due_date = true
              WHERE id = v_a_join;

              INSERT INTO public.submissions (
                assignment_id, class_id, assignment_group_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_a_join, 991109, v_join_grp, 'org/def-grp', 'def-old-sha', 1, 1,
                true, false, false, 'git'
              )
              RETURNING id INTO v_def_grp_sub_old;

              v_def_grp_sub_new := public.create_submission_with_ingestion_lease(
                v_a_join, 991109, 'org/def-grp', NULL, 'def-new-sha', 2, 1, v_def_lease, NULL, v_join_grp, NULL, false
              );

              v_def_res1 := public._auto_assign_reviews_for_assignment(v_a_join);
              PERFORM pg_temp.ok(
                (v_def_res1->>'assigned_count')::integer = 0
                AND (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_join) IS NOT NULL,
                'auto-assign defers assigning obsolete active submission while replacement holds live deferred-activation lease: ' || v_def_res1::text
              );

              PERFORM public.complete_pr_submission_ingestion_lease(v_def_grp_sub_new, v_def_lease, true);
              v_def_res2 := public._auto_assign_reviews_for_assignment(v_a_join);
              PERFORM pg_temp.ok(
                (v_def_res2->>'assigned_count')::integer = 1
                AND EXISTS (
                  SELECT 1 FROM public.review_assignments
                  WHERE assignment_id = v_a_join AND submission_id = v_def_grp_sub_new
                ),
                'auto-assign assigns replacement submission once deferred-activation lease completes: ' || v_def_res2::text
              );
            END;

            -- 6. finalize_submission_early requires an active group submission when the caller is
            --    in an assignment group (must NOT accept a stale individual submission created
            --    before joining the group and lock the group out).
            DECLARE
              v_grp_fin_srs bigint;
              v_grp_fin_a bigint;
              v_grp_fin_rubric bigint;
              v_grp_fin_id bigint;
              v_grp_fin_pend_sub bigint;
              v_grp_fin_lease uuid := gen_random_uuid();
              v_grp_fin_res json;
            BEGIN
              INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset)
              VALUES (991109, true, true, 24)
              RETURNING id INTO v_grp_fin_srs;

              INSERT INTO public.assignments (
                class_id, title, slug, due_date, release_date,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
              ) VALUES (
                991109, 'Group Finalize Guard', 'grp-fin-guard',
                now() + interval '24 hours', now() - interval '1 day',
                'groups', v_grp_fin_srs, 0, true, true
              )
              RETURNING id INTO v_grp_fin_a;

              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
              VALUES (991109, v_grp_fin_a, 'Self Review', 'self-review')
              RETURNING id INTO v_grp_fin_rubric;

              UPDATE public.assignments
              SET self_review_rubric_id = v_grp_fin_rubric
              WHERE id = v_grp_fin_a;

              -- Student s1 submits individually before joining the group.
              INSERT INTO public.submissions (
                assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_grp_fin_a, 991109, pg_temp.p(91), 'org/grp-fin-ind', 'ind-before-grp', 1, 1,
                true, false, false, 'git'
              );

              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
              VALUES (991109, v_grp_fin_a, 'Fin Guard Group')
              RETURNING id INTO v_grp_fin_id;

              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
              VALUES
                (991109, v_grp_fin_a, v_grp_fin_id, pg_temp.p(91), pg_temp.p(91)),
                (991109, v_grp_fin_a, v_grp_fin_id, pg_temp.p(93), pg_temp.p(91));

              -- Group's first submission fails ingestion and releases its lease (no active group submission).
              v_grp_fin_pend_sub := public.create_submission_with_ingestion_lease(
                v_grp_fin_a, 991109, 'org/grp-fin', NULL, 'grp-failed-sha', 1, 1, v_grp_fin_lease, NULL, v_grp_fin_id, NULL, false
              );
              PERFORM public.release_pr_submission_ingestion_lease(v_grp_fin_pend_sub, v_grp_fin_lease, false);

              PERFORM pg_temp.as_user(pg_temp.u('s1'));
              v_grp_fin_res := public.finalize_submission_early(v_grp_fin_a, pg_temp.p(91));
              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

              PERFORM pg_temp.ok(
                (v_grp_fin_res->>'success')::boolean = false
                AND (v_grp_fin_res->>'error') = 'No active submission found'
                AND NOT EXISTS (
                  SELECT 1 FROM public.assignment_due_date_exceptions
                  WHERE assignment_id = v_grp_fin_a AND assignment_group_id = v_grp_fin_id
                ),
                'finalize_submission_early rejects group finalization when only stale individual submission is active: ' || v_grp_fin_res::text
              );
            END;

            -- 7. Group self-review deadlines stay synchronized across all teammates when one member
            --    receives an individual extension that raises the shared group deadline, while
            --    preserving explicit release_at / release_date behavior and avoiding spurious shifts
            --    when a non-binding member's extension does not exceed the shared deadline.
            DECLARE
              v_gsr_srs bigint;
              v_gsr_a bigint;
              v_gsr_rubric bigint;
              v_gsr_grp bigint;
              v_gsr_sub bigint;
              v_gsr_sr bigint;
              v_gsr_ra1 bigint;
              v_gsr_ra2 bigint;
              v_gsr_base_due timestamptz := date_trunc('minute', now() - interval '2 hours');
              v_gsr_rel_srs bigint;
              v_gsr_rel_a bigint;
              v_gsr_rel_rubric bigint;
              v_gsr_rel_grp bigint;
              v_gsr_rel_sub bigint;
              v_gsr_rel_sr bigint;
              v_gsr_rel_ra1 bigint;
              v_gsr_rel_ra2 bigint;
              v_gsr_rel_at timestamptz := date_trunc('minute', now() + interval '48 hours');
            BEGIN
              INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
              VALUES (991109, true, false, 24, NULL)
              RETURNING id INTO v_gsr_srs;

              INSERT INTO public.assignments (
                class_id, title, slug, due_date, release_date,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
              ) VALUES (
                991109, 'Group Self Review Sync', 'grp-sr-sync',
                v_gsr_base_due, now() - interval '7 days',
                'groups', v_gsr_srs, 0, true, true
              )
              RETURNING id INTO v_gsr_a;

              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
              VALUES (991109, v_gsr_a, 'Self Review', 'self-review')
              RETURNING id INTO v_gsr_rubric;

              UPDATE public.assignments SET self_review_rubric_id = v_gsr_rubric WHERE id = v_gsr_a;

              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
              VALUES (991109, v_gsr_a, 'SR Sync Group')
              RETURNING id INTO v_gsr_grp;

              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
              VALUES
                (991109, v_gsr_a, v_gsr_grp, pg_temp.p(91), pg_temp.p(91)),
                (991109, v_gsr_a, v_gsr_grp, pg_temp.p(93), pg_temp.p(91));

              INSERT INTO public.submissions (
                assignment_id, class_id, assignment_group_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_gsr_a, 991109, v_gsr_grp, 'org/gsr-sync', 'gsr-sha', 1, 1,
                true, false, false, 'git'
              )
              RETURNING id INTO v_gsr_sub;

              INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
              VALUES (0, false, 0, 991109, v_gsr_sub, 'Self Review', v_gsr_rubric)
              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
              RETURNING id INTO v_gsr_sr;

              INSERT INTO public.review_assignments (
                due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
              ) VALUES (
                v_gsr_base_due + interval '24 hours', pg_temp.p(91), v_gsr_sub, v_gsr_sr, v_gsr_a, v_gsr_rubric, 991109
              )
              RETURNING id INTO v_gsr_ra1;

              INSERT INTO public.review_assignments (
                due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
              ) VALUES (
                v_gsr_base_due + interval '24 hours', pg_temp.p(93), v_gsr_sub, v_gsr_sr, v_gsr_a, v_gsr_rubric, 991109
              )
              RETURNING id INTO v_gsr_ra2;

              -- Grant member s1 a +24h individual extension -> shared group deadline moves +24h ->
              -- BOTH s1 and teammate s2's self-reviews advance to base_due + 48h!
              INSERT INTO public.assignment_due_date_exceptions (
                class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed
              ) VALUES (
                991109, v_gsr_a, pg_temp.p(91), pg_temp.p(97), 24, 0, 0
              );

              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_gsr_ra1) = v_gsr_base_due + interval '48 hours'
                AND (SELECT due_date FROM public.review_assignments WHERE id = v_gsr_ra2) = v_gsr_base_due + interval '48 hours',
                'individual extension on one group member synchronizes self-review due dates for all teammates'
              );

              -- Grant member s2 a smaller +12h individual extension (shared deadline stays at s1's +24h):
              -- neither teammate's self-review should spuriously move past base_due + 48h.
              INSERT INTO public.assignment_due_date_exceptions (
                class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed
              ) VALUES (
                991109, v_gsr_a, pg_temp.p(93), pg_temp.p(97), 12, 0, 0
              );

              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_gsr_ra1) = v_gsr_base_due + interval '48 hours'
                AND (SELECT due_date FROM public.review_assignments WHERE id = v_gsr_ra2) = v_gsr_base_due + interval '48 hours',
                'non-binding individual member extension does not over-extend group self-review due dates'
              );

              -- Explicit release_at assignment: individual and group extensions must preserve release_at + offset!
              INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
              VALUES (991109, true, false, 24, v_gsr_rel_at)
              RETURNING id INTO v_gsr_rel_srs;

              INSERT INTO public.assignments (
                class_id, title, slug, due_date, release_date,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
              ) VALUES (
                991109, 'Group Self Review Explicit Release', 'grp-sr-rel',
                v_gsr_base_due, now() - interval '7 days',
                'groups', v_gsr_rel_srs, 0, true, true
              )
              RETURNING id INTO v_gsr_rel_a;

              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
              VALUES (991109, v_gsr_rel_a, 'Self Review', 'self-review')
              RETURNING id INTO v_gsr_rel_rubric;

              UPDATE public.assignments SET self_review_rubric_id = v_gsr_rel_rubric WHERE id = v_gsr_rel_a;

              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
              VALUES (991109, v_gsr_rel_a, 'SR Explicit Release Group')
              RETURNING id INTO v_gsr_rel_grp;

              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
              VALUES
                (991109, v_gsr_rel_a, v_gsr_rel_grp, pg_temp.p(91), pg_temp.p(91)),
                (991109, v_gsr_rel_a, v_gsr_rel_grp, pg_temp.p(93), pg_temp.p(91));

              INSERT INTO public.submissions (
                assignment_id, class_id, assignment_group_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_gsr_rel_a, 991109, v_gsr_rel_grp, 'org/gsr-rel', 'gsr-rel-sha', 1, 1,
                true, false, false, 'git'
              )
              RETURNING id INTO v_gsr_rel_sub;

              INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
              VALUES (0, false, 0, 991109, v_gsr_rel_sub, 'Self Review', v_gsr_rel_rubric)
              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
              RETURNING id INTO v_gsr_rel_sr;

              INSERT INTO public.review_assignments (
                due_date, release_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
              ) VALUES (
                v_gsr_rel_at + interval '24 hours', v_gsr_rel_at, pg_temp.p(91), v_gsr_rel_sub, v_gsr_rel_sr, v_gsr_rel_a, v_gsr_rel_rubric, 991109
              )
              RETURNING id INTO v_gsr_rel_ra1;

              INSERT INTO public.review_assignments (
                due_date, release_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
              ) VALUES (
                v_gsr_rel_at + interval '24 hours', v_gsr_rel_at, pg_temp.p(93), v_gsr_rel_sub, v_gsr_rel_sr, v_gsr_rel_a, v_gsr_rel_rubric, 991109
              )
              RETURNING id INTO v_gsr_rel_ra2;

              INSERT INTO public.assignment_due_date_exceptions (
                class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed
              ) VALUES (
                991109, v_gsr_rel_a, pg_temp.p(91), pg_temp.p(97), 96, 0, 0
              );

              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_gsr_rel_ra1) = v_gsr_rel_at + interval '24 hours'
                AND (SELECT due_date FROM public.review_assignments WHERE id = v_gsr_rel_ra2) = v_gsr_rel_at + interval '24 hours',
                'explicit release_at self-review due dates remain unchanged on member extensions'
              );
            END;

            -- 8. Individual self-reviews are NOT double-extended across repeated early-finalization
            --    reopen cycles, AND deleting a negative early-finalization exception restores the
            --    incomplete self-review due date to effective_due + deadline_offset.
            DECLARE
              v_ind_sr_srs bigint;
              v_ind_sr_a bigint;
              v_ind_sr_rubric bigint;
              v_ind_sr_sub bigint;
              v_ind_sr_ra bigint;
              v_ind_sr_base timestamptz := date_trunc('minute', now() + interval '48 hours');
              v_ind_sr_res json;
              v_ind_neg_exc_id bigint;
              v_ind_eff_due timestamptz;
            BEGIN
              INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
              VALUES (991109, true, true, 24, NULL)
              RETURNING id INTO v_ind_sr_srs;

              INSERT INTO public.assignments (
                class_id, title, slug, due_date, release_date,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
              ) VALUES (
                991109, 'Indiv SR Reopen & Delete', 'indiv-sr-reopen-del',
                v_ind_sr_base, now() - interval '1 day',
                'individual', v_ind_sr_srs, 0, true, true
              )
              RETURNING id INTO v_ind_sr_a;

              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
              VALUES (991109, v_ind_sr_a, 'Self Review', 'self-review')
              RETURNING id INTO v_ind_sr_rubric;

              UPDATE public.assignments SET self_review_rubric_id = v_ind_sr_rubric WHERE id = v_ind_sr_a;

              INSERT INTO public.submissions (
                assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_ind_sr_a, 991109, pg_temp.p(91), 'org/indiv-sr-reopen', 'sr-reopen-sha', 1, 1,
                true, false, false, 'git'
              )
              RETURNING id INTO v_ind_sr_sub;

              -- First early finalization creates self-review with early due_date (~now + 24h)
              PERFORM pg_temp.as_user(pg_temp.u('s1'));
              v_ind_sr_res := public.finalize_submission_early(v_ind_sr_a, pg_temp.p(91));
              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
              PERFORM pg_temp.ok((v_ind_sr_res->>'success')::boolean = true, 'first early finalization succeeds');

              SELECT id INTO v_ind_sr_ra
              FROM public.review_assignments
              WHERE assignment_id = v_ind_sr_a AND assignee_profile_id = pg_temp.p(91) AND rubric_id = v_ind_sr_rubric;

              -- Case A: Deleting the negative early-finalization exception restores self-review due_date
              -- to base_due + 24h!
              SELECT id INTO v_ind_neg_exc_id
              FROM public.assignment_due_date_exceptions
              WHERE assignment_id = v_ind_sr_a AND student_id = pg_temp.p(91) AND (hours < 0 OR minutes < 0)
              LIMIT 1;

              DELETE FROM public.assignment_due_date_exceptions WHERE id = v_ind_neg_exc_id;

              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_ind_sr_ra) = v_ind_sr_base + interval '24 hours',
                'deleting early-finalization negative exception restores individual self-review due_date'
              );

              -- Case B: Re-finalize early (preserves base_due + 24h via GREATEST), then reopen with +48h
              -- positive exception (restoring effective due back to ~base_due): self-review due_date
              -- must stay at effective_due + 24h, NOT double-extended by another +48h!
              PERFORM pg_temp.as_user(pg_temp.u('s1'));
              v_ind_sr_res := public.finalize_submission_early(v_ind_sr_a, pg_temp.p(91));
              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
              PERFORM pg_temp.ok((v_ind_sr_res->>'success')::boolean = true, 'second early finalization succeeds');

              INSERT INTO public.assignment_due_date_exceptions (
                class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed
              ) VALUES (
                991109, v_ind_sr_a, pg_temp.p(91), pg_temp.p(97), 48, 0, 0
              );

              v_ind_eff_due := public._effective_submission_due_date(v_ind_sr_a, v_ind_sr_base, pg_temp.p(91), NULL);
              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_ind_sr_ra)
                  = GREATEST(v_ind_sr_base + interval '24 hours', v_ind_eff_due + interval '24 hours')
                AND (SELECT due_date FROM public.review_assignments WHERE id = v_ind_sr_ra) < v_ind_sr_base + interval '48 hours',
                'reopening a re-finalized individual self-review does not double-extend past effective_due + offset'
              );
            END;

            -- 9. Equal-timestamp stale PR confirmation on an unconfirmed candidate link is rejected
            --    when the recorded head SHA changed since the caller's snapshot, and succeeds once
            --    revalidated; create_submission_with_ingestion_lease persists staff_triggered.
            DECLARE
              v_eq_ts timestamptz := date_trunc('second', now() - interval '30 minutes');
              v_eq_res bigint;
              v_eq_retry_res bigint;
              v_staff_lease uuid := gen_random_uuid();
              v_staff_sub_id bigint;
            BEGIN
              -- Record unconfirmed PR 105 at head-eq-a, then concurrent synchronize updates it to
              -- head-eq-b in the exact same timestamp second v_eq_ts.
              PERFORM public.ingest_pr_submission(
                v_a_unv_rb, 'org/unv-rb-pr', 105, 'base-eq', 'head-eq-a', 'open',
                pg_temp.p(93), NULL, false, false, false, NULL, false, v_eq_ts, false, false, true
              );
              PERFORM public.ingest_pr_submission(
                v_a_unv_rb, 'org/unv-rb-pr', 105, 'base-eq', 'head-eq-b', 'open',
                pg_temp.p(93), NULL, false, false, false, NULL, false, v_eq_ts, false, false, true
              );

              -- Stale confirmation for head-eq-a expecting head-eq-a at equal timestamp v_eq_ts
              -- must return NULL without confirming the link!
              v_eq_res := public.ingest_pr_submission(
                v_a_unv_rb, 'org/unv-rb-pr', 105, 'base-eq', 'head-eq-a', 'open',
                pg_temp.p(93), NULL, false, true, false, NULL, false, v_eq_ts, false, false, true, 'head-eq-a'
              );
              PERFORM pg_temp.ok(
                v_eq_res IS NULL
                AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_unv_rb AND pr_number = 105) = false,
                'equal-timestamp stale PR confirmation with conflicting head SHA returns NULL without confirming'
              );

              -- After revalidating live head-eq-b (expecting head-eq-b), confirmation succeeds!
              v_eq_retry_res := public.ingest_pr_submission(
                v_a_unv_rb, 'org/unv-rb-pr', 105, 'base-eq', 'head-eq-b', 'open',
                pg_temp.p(93), NULL, false, true, false, NULL, false, v_eq_ts, false, false, true, 'head-eq-b'
              );
              PERFORM pg_temp.ok(
                v_eq_retry_res IS NOT NULL
                AND (SELECT head_sha FROM public.submissions WHERE id = v_eq_retry_res) = 'head-eq-b'
                AND (SELECT confirmed FROM public.submission_pr_links WHERE assignment_id = v_a_unv_rb AND pr_number = 105) = true,
                'revalidated PR confirmation commits the live head SHA'
              );

              -- create_submission_with_ingestion_lease persists staff_triggered=true for retry recovery
              v_staff_sub_id := public.create_submission_with_ingestion_lease(
                v_a_unv_rb, 991109, 'org/staff-retry', NULL, 'staff-retry-sha', 77, 1, v_staff_lease,
                pg_temp.p(93), NULL, NULL, false, true
              );
              PERFORM pg_temp.ok(
                (SELECT staff_triggered FROM public.submissions WHERE id = v_staff_sub_id) = true,
                'create_submission_with_ingestion_lease persists staff_triggered=true for pending retry recovery'
              );

              -- set_pr_state updates both submission_pr_links and submissions cleanly and preserves merged
              PERFORM public.set_pr_state(v_a_unv_rb, 'org/unv-rb-pr', 105, 'merged');
              PERFORM public.set_pr_state(v_a_unv_rb, 'org/unv-rb-pr', 105, 'open');
              PERFORM pg_temp.ok(
                (SELECT last_pr_state FROM public.submission_pr_links WHERE assignment_id = v_a_unv_rb AND pr_number = 105) = 'merged'
                AND (SELECT pr_state FROM public.submissions WHERE id = v_eq_retry_res) = 'merged',
                'set_pr_state serializes and preserves merged PR state on both link and submissions'
              );
            END;

            -- 10. Lab schedule change (moving a group teammate into a later lab section) extends
            --     incomplete group self-review deadlines for all teammates even when grading
            --     automation is disabled on the assignment.
            DECLARE
              v_lab_sec_early bigint;
              v_lab_sec_late bigint;
              v_lab_sr_srs bigint;
              v_lab_sr_a bigint;
              v_lab_sr_rubric bigint;
              v_lab_sr_grp bigint;
              v_lab_sr_sub bigint;
              v_lab_sr_rev bigint;
              v_lab_sr_ra1 bigint;
              v_lab_sr_ra2 bigint;
              v_lab_base_due timestamptz := date_trunc('hour', now() - interval '12 hours');
              v_lab_expected_due timestamptz;
            BEGIN
              UPDATE public.classes
              SET start_date = (now() - interval '30 days')::date,
                  end_date = (now() + interval '30 days')::date
              WHERE id = 991109;

              INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
              VALUES (991109, 'Early Lab SR', 'monday', '10:00:00', '11:00:00')
              RETURNING id INTO v_lab_sec_early;

              INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
              VALUES (991109, 'Late Lab SR', 'wednesday', '10:00:00', '11:00:00')
              RETURNING id INTO v_lab_sec_late;

              INSERT INTO public.lab_section_meetings (class_id, lab_section_id, meeting_date, cancelled)
              VALUES
                (991109, v_lab_sec_early, (v_lab_base_due - interval '4 days')::date, false),
                (991109, v_lab_sec_late, (v_lab_base_due - interval '2 days')::date, false);

              UPDATE public.user_roles
              SET lab_section_id = v_lab_sec_early
              WHERE class_id = 991109 AND private_profile_id IN (pg_temp.p(91), pg_temp.p(93));

              INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
              VALUES (991109, true, false, 24, NULL)
              RETURNING id INTO v_lab_sr_srs;

              INSERT INTO public.assignments (
                class_id, title, slug, due_date, release_date, minutes_due_after_lab,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
              ) VALUES (
                991109, 'Lab Group Self Review Sync', 'lab-grp-sr-sync',
                v_lab_base_due, now() - interval '14 days', 120,
                'groups', v_lab_sr_srs, 0, true, true
              )
              RETURNING id INTO v_lab_sr_a;

              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
              VALUES (991109, v_lab_sr_a, 'Self Review', 'self-review')
              RETURNING id INTO v_lab_sr_rubric;

              UPDATE public.assignments SET self_review_rubric_id = v_lab_sr_rubric WHERE id = v_lab_sr_a;

              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
              VALUES (991109, v_lab_sr_a, 'Lab SR Group')
              RETURNING id INTO v_lab_sr_grp;

              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
              VALUES
                (991109, v_lab_sr_a, v_lab_sr_grp, pg_temp.p(91), pg_temp.p(91)),
                (991109, v_lab_sr_a, v_lab_sr_grp, pg_temp.p(93), pg_temp.p(91));

              INSERT INTO public.submissions (
                assignment_id, class_id, assignment_group_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_lab_sr_a, 991109, v_lab_sr_grp, 'org/lab-sr', 'lab-sr-sha', 1, 1,
                true, false, false, 'git'
              )
              RETURNING id INTO v_lab_sr_sub;

              INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
              VALUES (0, false, 0, 991109, v_lab_sr_sub, 'Self Review', v_lab_sr_rubric)
              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
              RETURNING id INTO v_lab_sr_rev;

              v_lab_expected_due := public._effective_submission_due_date(v_lab_sr_a, v_lab_base_due, NULL, v_lab_sr_grp);

              INSERT INTO public.review_assignments (
                due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
              ) VALUES (
                v_lab_expected_due + interval '24 hours', pg_temp.p(91), v_lab_sr_sub, v_lab_sr_rev, v_lab_sr_a, v_lab_sr_rubric, 991109
              )
              RETURNING id INTO v_lab_sr_ra1;

              INSERT INTO public.review_assignments (
                due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
              ) VALUES (
                v_lab_expected_due + interval '24 hours', pg_temp.p(93), v_lab_sr_sub, v_lab_sr_rev, v_lab_sr_a, v_lab_sr_rubric, 991109
              )
              RETURNING id INTO v_lab_sr_ra2;

              -- Move teammate s2 (p(93)) to the later lab section -> BOTH teammates' self-reviews
              -- advance to the new shared group deadline + 24h (with NO grading automation policy)!
              UPDATE public.user_roles
              SET lab_section_id = v_lab_sec_late
              WHERE class_id = 991109 AND private_profile_id = pg_temp.p(93);

              v_lab_expected_due := public._effective_submission_due_date(v_lab_sr_a, v_lab_base_due, NULL, v_lab_sr_grp);
              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_lab_sr_ra1) = v_lab_expected_due + interval '24 hours'
                AND (SELECT due_date FROM public.review_assignments WHERE id = v_lab_sr_ra2) = v_lab_expected_due + interval '24 hours',
                'moving a group teammate to a later lab section synchronizes group self-review deadlines even when grading automation is disabled'
              );
            END;

            -- 11. delete_rejected_submission_with_lease p_check_only preflight, moving a negative
            --     exception refreshes OLD's self-review deadline, and token debits skip unrelated
            --     policies that do not use automatic late tokens.
            DECLARE
              v_preflight_lease uuid := gen_random_uuid();
              v_preflight_sub bigint;
              v_preflight_ok boolean;
              v_preflight_fk_caught boolean := false;
              v_move_srs bigint;
              v_move_a bigint;
              v_move_rubric bigint;
              v_move_sub bigint;
              v_move_ra bigint;
              v_move_neg_id bigint;
              v_move_base timestamptz := date_trunc('minute', now() + interval '48 hours');
              v_move_res json;
              v_no_auto_seq_before bigint;
            BEGIN
              -- Preflight on clean pending submission succeeds AND leaves submission + lease intact
              v_preflight_sub := public.create_submission_with_ingestion_lease(
                v_a_unv_rb, 991109, 'org/preflight', NULL, 'preflight-sha', 88, 1, v_preflight_lease,
                pg_temp.p(93), NULL, NULL, false, false
              );
              v_preflight_ok := public.delete_rejected_submission_with_lease(v_preflight_sub, v_preflight_lease, true);
              PERFORM pg_temp.ok(
                v_preflight_ok = true
                AND EXISTS (SELECT 1 FROM public.submissions WHERE id = v_preflight_sub)
                AND EXISTS (SELECT 1 FROM public.pr_submission_ingestion_leases WHERE submission_id = v_preflight_sub),
                'delete_rejected_submission_with_lease(p_check_only=true) validates cleanly without deleting rows'
              );

              -- Add a blocking child (grader_results) -> preflight raises 23503 and preserves submission
              INSERT INTO public.grader_results (
                submission_id, class_id, profile_id, score, ret_code, lint_output, lint_output_format, lint_passed
              ) VALUES (
                v_preflight_sub, 991109, pg_temp.p(93), 0, 101, '', 'text', false
              );
              BEGIN
                PERFORM public.delete_rejected_submission_with_lease(v_preflight_sub, v_preflight_lease, true);
              EXCEPTION
                WHEN foreign_key_violation THEN
                  v_preflight_fk_caught := true;
              END;
              PERFORM pg_temp.ok(
                v_preflight_fk_caught = true
                AND EXISTS (SELECT 1 FROM public.submissions WHERE id = v_preflight_sub),
                'delete_rejected_submission_with_lease(p_check_only=true) raises 23503 on blocking child before storage removal'
              );

              -- Moving a negative early-finalization exception from s1 to s2 restores s1's self-review due_date
              INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
              VALUES (991109, true, true, 24, NULL)
              RETURNING id INTO v_move_srs;

              INSERT INTO public.assignments (
                class_id, title, slug, due_date, release_date,
                group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
              ) VALUES (
                991109, 'Move Neg Exception SR', 'move-neg-exc-sr',
                v_move_base, now() - interval '1 day',
                'individual', v_move_srs, 0, true, true
              )
              RETURNING id INTO v_move_a;

              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
              VALUES (991109, v_move_a, 'Self Review', 'self-review')
              RETURNING id INTO v_move_rubric;

              UPDATE public.assignments SET self_review_rubric_id = v_move_rubric WHERE id = v_move_a;

              INSERT INTO public.submissions (
                assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
                is_active, is_not_graded, ingestion_pending, submitted_via
              ) VALUES (
                v_move_a, 991109, pg_temp.p(91), 'org/move-neg', 'move-neg-sha', 1, 1,
                true, false, false, 'git'
              )
              RETURNING id INTO v_move_sub;

              PERFORM pg_temp.as_user(pg_temp.u('s1'));
              v_move_res := public.finalize_submission_early(v_move_a, pg_temp.p(91));
              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
              PERFORM pg_temp.ok((v_move_res->>'success')::boolean = true, 'early finalization before move succeeds');

              SELECT id INTO v_move_ra
              FROM public.review_assignments
              WHERE assignment_id = v_move_a AND assignee_profile_id = pg_temp.p(91) AND rubric_id = v_move_rubric;

              SELECT id INTO v_move_neg_id
              FROM public.assignment_due_date_exceptions
              WHERE assignment_id = v_move_a AND student_id = pg_temp.p(91) AND (hours < 0 OR minutes < 0)
              LIMIT 1;

              UPDATE public.assignment_due_date_exceptions
              SET student_id = pg_temp.p(93)
              WHERE id = v_move_neg_id;

              PERFORM pg_temp.ok(
                (SELECT due_date FROM public.review_assignments WHERE id = v_move_ra) = v_move_base + interval '24 hours',
                'moving a negative early-finalization exception restores the old student self-review due_date'
              );

              -- Positive token debit on another assignment does NOT rewrite an enabled policy with
              -- require_tokens_before_due_date = true (no automatic late tokens).
              UPDATE public.assignment_grading_policies
              SET next_check_at = now() + interval '1 hour'
              WHERE assignment_id = v_a_join;
              SELECT invalidation_seq INTO v_no_auto_seq_before
              FROM public.assignment_grading_policies
              WHERE assignment_id = v_a_join;

              INSERT INTO public.assignment_due_date_exceptions (
                class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed
              ) VALUES (
                991109, v_move_a, pg_temp.p(93), pg_temp.p(97), 24, 0, 1
              );

              PERFORM pg_temp.ok(
                (SELECT invalidation_seq FROM public.assignment_grading_policies WHERE assignment_id = v_a_join) = v_no_auto_seq_before
                AND (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_join) IS NOT NULL,
                'token debit does not invalidate unrelated grading policies without automatic late tokens'
              );

              -- 12. Legacy/default base_sha_resolved is false, and grading reminders + summary
              --     defer reviews whose active submission has a live deferred-activation replacement.
              DECLARE
                v_rem_rep_lease uuid := gen_random_uuid();
                v_rem_rep_sub bigint;
                v_rem_sum_before jsonb;
                v_rem_sum_during jsonb;
              BEGIN
                PERFORM pg_temp.ok(
                  (SELECT base_sha_resolved FROM public.submissions WHERE id = v_move_sub) = false,
                  'legacy/default submissions.base_sha_resolved defaults to false'
                );

                -- Mark the existing assigned review on the active group submission for v_a_join as overdue
                UPDATE public.review_assignments
                SET due_date = now() - interval '6 hours',
                    completed_at = NULL
                WHERE assignment_id = v_a_join
                  AND submission_id IN (
                    SELECT id FROM public.submissions
                    WHERE assignment_id = v_a_join AND assignment_group_id = v_join_grp AND is_active = true
                  );

                INSERT INTO public.course_grading_reminder_settings (
                  class_id, upcoming_enabled, upcoming_hours_before, overdue_enabled, overdue_interval_hours, overdue_grace_hours
                ) VALUES (991109, true, 24, true, 24, 0)
                ON CONFLICT (class_id) DO UPDATE
                  SET upcoming_enabled = true, overdue_enabled = true, overdue_grace_hours = 0;

                v_rem_sum_before := public.get_course_grading_reminder_summary(991109);
                PERFORM pg_temp.ok(
                  (v_rem_sum_before->>'overdue_review_count')::integer >= 1,
                  'overdue reminder summary counts active review before replacement sync starts: ' || v_rem_sum_before::text
                );

                -- Start a live deferred-activation replacement submission for the same group on v_a_join
                v_rem_rep_sub := public.create_submission_with_ingestion_lease(
                  v_a_join, 991109, 'org/def-grp', NULL, 'def-rep-sha', 3, 1, v_rem_rep_lease, NULL, v_join_grp, NULL, false, false
                );

                v_rem_sum_during := public.get_course_grading_reminder_summary(991109);
                PERFORM pg_temp.ok(
                  (v_rem_sum_during->>'overdue_review_count')::integer = (v_rem_sum_before->>'overdue_review_count')::integer - 1,
                  'overdue reminder summary defers review while a replacement submission holds a live ingestion lease: ' || v_rem_sum_during::text
                );
              END;

              -- 13. Atomic record_missing_required_files_rejection, individual lab-schedule
              --     self-review sync, and push-direct early-finalization serialization.
              DECLARE
                v_mrf_lease uuid := gen_random_uuid();
                v_mrf_sub bigint;
                v_mrf_bad_lease_caught boolean := false;
                v_il_sec_e bigint;
                v_il_sec_l bigint;
                v_il_srs bigint;
                v_il_a bigint;
                v_il_rubric bigint;
                v_il_sub bigint;
                v_il_rev bigint;
                v_il_ra bigint;
                v_il_base_due timestamptz := date_trunc('hour', now() - interval '12 hours');
                v_il_exp_due timestamptz;
                v_pd_fin_res bigint;
                v_pd_promo_res text;
              BEGIN
                -- Wrong lease token fails without clearing activate_on_ingestion_complete
                v_mrf_sub := public.create_submission_with_ingestion_lease(
                  v_a_unv_rb, 991109, 'org/mrf-test', NULL, 'mrf-sha', 99, 1, v_mrf_lease,
                  pg_temp.p(93), NULL, NULL, false, false
                );
                BEGIN
                  PERFORM public.record_missing_required_files_rejection(
                    v_mrf_sub, gen_random_uuid(), 991109, pg_temp.p(93), NULL, 'Missing required files: Main.java'
                  );
                EXCEPTION
                  WHEN OTHERS THEN
                    v_mrf_bad_lease_caught := true;
                END;
                PERFORM pg_temp.ok(
                  v_mrf_bad_lease_caught = true
                  AND (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_mrf_sub) = true
                  AND NOT EXISTS (SELECT 1 FROM public.grader_results WHERE submission_id = v_mrf_sub),
                  'record_missing_required_files_rejection leaves activate_on_ingestion_complete intact when lease check fails'
                );

                -- Valid lease token atomically records ret_code=101 and clears activate_on_ingestion_complete
                PERFORM public.record_missing_required_files_rejection(
                  v_mrf_sub, v_mrf_lease, 991109, pg_temp.p(93), NULL, 'Missing required files: Main.java'
                );
                PERFORM pg_temp.ok(
                  (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_mrf_sub) = false
                  AND EXISTS (SELECT 1 FROM public.grader_results WHERE submission_id = v_mrf_sub AND ret_code = 101),
                  'record_missing_required_files_rejection atomically inserts ret_code=101 and clears activate_on_ingestion_complete'
                );

                -- Individual student lab section move extends incomplete individual self-review
                -- even without grading automation enabled
                INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
                VALUES (991109, 'Indiv Early Lab SR', 'monday', '09:00:00', '10:00:00')
                RETURNING id INTO v_il_sec_e;

                INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
                VALUES (991109, 'Indiv Late Lab SR', 'thursday', '09:00:00', '10:00:00')
                RETURNING id INTO v_il_sec_l;

                INSERT INTO public.lab_section_meetings (class_id, lab_section_id, meeting_date, cancelled)
                VALUES
                  (991109, v_il_sec_e, (v_il_base_due - interval '4 days')::date, false),
                  (991109, v_il_sec_l, (v_il_base_due - interval '1 day')::date, false);

                UPDATE public.user_roles
                SET lab_section_id = v_il_sec_e
                WHERE class_id = 991109 AND private_profile_id = pg_temp.p(91);

                INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
                VALUES (991109, true, false, 24, NULL)
                RETURNING id INTO v_il_srs;

                INSERT INTO public.assignments (
                  class_id, title, slug, due_date, release_date, minutes_due_after_lab,
                  group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                ) VALUES (
                  991109, 'Indiv Lab Self Review Sync', 'indiv-lab-sr-sync',
                  v_il_base_due, now() - interval '14 days', 120,
                  'individual', v_il_srs, 0, true, true
                )
                RETURNING id INTO v_il_a;

                INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                VALUES (991109, v_il_a, 'Self Review', 'self-review')
                RETURNING id INTO v_il_rubric;

                UPDATE public.assignments SET self_review_rubric_id = v_il_rubric WHERE id = v_il_a;

                INSERT INTO public.submissions (
                  assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
                  is_active, is_not_graded, ingestion_pending, submitted_via
                ) VALUES (
                  v_il_a, 991109, pg_temp.p(91), 'org/indiv-lab-sr', 'il-sha', 1, 1,
                  true, false, false, 'git'
                )
                RETURNING id INTO v_il_sub;

                INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
                VALUES (0, false, 0, 991109, v_il_sub, 'Self Review', v_il_rubric)
                ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
                RETURNING id INTO v_il_rev;

                v_il_exp_due := public._effective_submission_due_date(v_il_a, v_il_base_due, pg_temp.p(91), NULL);
                INSERT INTO public.review_assignments (
                  due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
                ) VALUES (
                  v_il_exp_due + interval '24 hours', pg_temp.p(91), v_il_sub, v_il_rev, v_il_a, v_il_rubric, 991109
                )
                RETURNING id INTO v_il_ra;

                UPDATE public.user_roles
                SET lab_section_id = v_il_sec_l
                WHERE class_id = 991109 AND private_profile_id = pg_temp.p(91);

                v_il_exp_due := public._effective_submission_due_date(v_il_a, v_il_base_due, pg_temp.p(91), NULL);
                PERFORM pg_temp.ok(
                  (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) = v_il_exp_due + interval '24 hours',
                  'moving an individual student to a later lab section synchronizes their incomplete self-review due_date'
                );

                -- Push-direct insert & promotion refuse when active early finalization is in effect
                INSERT INTO public.assignment_due_date_exceptions (
                  class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed
                ) VALUES (
                  991109, v_il_a, pg_temp.p(91), pg_temp.p(91), -24, 0, 0
                );

                v_pd_fin_res := public.create_push_direct_submission_row(
                  v_il_a, 991109, 'org/indiv-lab-sr', NULL, 'pd-blocked-sha', pg_temp.p(91), NULL, false, false
                );
                v_pd_promo_res := public.promote_push_direct_submission(v_il_sub, 0, 0, false);
                PERFORM pg_temp.ok(
                  v_pd_fin_res IS NULL AND v_pd_promo_res = 'finalized_early',
                  'push-direct insert and promotion refuse when active early finalization exists'
                );

                -- 14. Batch exception insert acquires locks in sorted order and inserts all rows;
                --     assignment due_date extension preserves early-finalized & release_at
                --     self-reviews while shifting normal self-reviews.
                DECLARE
                  v_batch_ids bigint[];
                  v_shift_srs bigint;
                  v_shift_a bigint;
                  v_shift_rubric bigint;
                  v_shift_sub1 bigint;
                  v_shift_sub2 bigint;
                  v_shift_ra_fin bigint;
                  v_shift_ra_norm bigint;
                  v_shift_ra_fin_before timestamptz;
                  v_shift_ra_norm_before timestamptz;
                  v_shift_base timestamptz := date_trunc('minute', now() + interval '48 hours');
                  v_shift_fin_res json;
                  v_shift_rev2 bigint;
                BEGIN
                  v_batch_ids := public.insert_assignment_due_date_exceptions_batch(
                    jsonb_build_array(
                      jsonb_build_object(
                        'class_id', 991109,
                        'assignment_id', v_a_join,
                        'student_id', pg_temp.p(93),
                        'assignment_group_id', NULL,
                        'creator_id', pg_temp.p(97),
                        'hours', 6,
                        'minutes', 0,
                        'tokens_consumed', 0,
                        'note', 'batch test 1'
                      ),
                      jsonb_build_object(
                        'class_id', 991109,
                        'assignment_id', v_a_join,
                        'student_id', NULL,
                        'assignment_group_id', v_join_grp,
                        'creator_id', pg_temp.p(97),
                        'hours', 6,
                        'minutes', 0,
                        'tokens_consumed', 0,
                        'note', 'batch test 2'
                      )
                    )
                  );
                  PERFORM pg_temp.ok(
                    array_length(v_batch_ids, 1) = 2,
                    'insert_assignment_due_date_exceptions_batch inserts all rows in sorted lock order'
                  );

                  INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
                  VALUES (991109, true, true, 24, NULL)
                  RETURNING id INTO v_shift_srs;

                  INSERT INTO public.assignments (
                    class_id, title, slug, due_date, release_date,
                    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                  ) VALUES (
                    991109, 'Shift SR Guard', 'shift-sr-guard',
                    v_shift_base, now() - interval '1 day',
                    'individual', v_shift_srs, 0, true, true
                  )
                  RETURNING id INTO v_shift_a;

                  INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                  VALUES (991109, v_shift_a, 'Self Review', 'self-review')
                  RETURNING id INTO v_shift_rubric;

                  UPDATE public.assignments SET self_review_rubric_id = v_shift_rubric WHERE id = v_shift_a;

                  INSERT INTO public.submissions (
                    assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
                    is_active, is_not_graded, ingestion_pending, submitted_via
                  ) VALUES (
                    v_shift_a, 991109, pg_temp.p(91), 'org/shift-s1', 'shift-sha-1', 1, 1,
                    true, false, false, 'git'
                  )
                  RETURNING id INTO v_shift_sub1;

                  INSERT INTO public.submissions (
                    assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt,
                    is_active, is_not_graded, ingestion_pending, submitted_via
                  ) VALUES (
                    v_shift_a, 991109, pg_temp.p(93), 'org/shift-s2', 'shift-sha-2', 1, 1,
                    true, false, false, 'git'
                  )
                  RETURNING id INTO v_shift_sub2;

                  -- s1 finalizes early -> capped self-review due date
                  PERFORM pg_temp.as_user(pg_temp.u('s1'));
                  v_shift_fin_res := public.finalize_submission_early(v_shift_a, pg_temp.p(91));
                  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
                  PERFORM pg_temp.ok((v_shift_fin_res->>'success')::boolean = true, 'early finalization for shift test succeeds');

                  SELECT id, due_date INTO v_shift_ra_fin, v_shift_ra_fin_before
                  FROM public.review_assignments
                  WHERE assignment_id = v_shift_a AND assignee_profile_id = pg_temp.p(91) AND rubric_id = v_shift_rubric;

                  -- s2 has a normal (non-finalized) self-review due at base + 24h
                  INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
                  VALUES (0, false, 0, 991109, v_shift_sub2, 'Self Review', v_shift_rubric)
                  ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
                  RETURNING id INTO v_shift_rev2;

                  v_shift_ra_norm_before := v_shift_base + interval '24 hours';
                  INSERT INTO public.review_assignments (
                    due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id
                  ) VALUES (
                    v_shift_ra_norm_before, pg_temp.p(93), v_shift_sub2, v_shift_rev2, v_shift_a, v_shift_rubric, 991109
                  )
                  RETURNING id INTO v_shift_ra_norm;

                  -- Extend assignment due_date by +12h: s2's normal self-review shifts +12h,
                  -- while s1's early-finalized self-review stays unchanged!
                  UPDATE public.assignments
                  SET due_date = v_shift_base + interval '12 hours'
                  WHERE id = v_shift_a;

                  PERFORM pg_temp.ok(
                    (SELECT due_date FROM public.review_assignments WHERE id = v_shift_ra_fin) = v_shift_ra_fin_before
                    AND (SELECT due_date FROM public.review_assignments WHERE id = v_shift_ra_norm) = v_shift_ra_norm_before + interval '12 hours',
                    'assignment due_date extension preserves early-finalized self-review while shifting non-finalized self-review'
                  );

                  -- Batch insert with p_include_finalized=false skips s1 (actively finalized on
                  -- v_shift_a) under lock while still inserting for s2!
                  v_batch_ids := public.insert_assignment_due_date_exceptions_batch(
                    jsonb_build_array(
                      jsonb_build_object(
                        'class_id', 991109,
                        'assignment_id', v_shift_a,
                        'student_id', pg_temp.p(91),
                        'assignment_group_id', NULL,
                        'creator_id', pg_temp.p(97),
                        'hours', 12,
                        'minutes', 0,
                        'tokens_consumed', 0,
                        'note', 'should skip finalized s1'
                      ),
                      jsonb_build_object(
                        'class_id', 991109,
                        'assignment_id', v_shift_a,
                        'student_id', pg_temp.p(93),
                        'assignment_group_id', NULL,
                        'creator_id', pg_temp.p(97),
                        'hours', 12,
                        'minutes', 0,
                        'tokens_consumed', 0,
                        'note', 'should insert for non-finalized s2'
                      )
                    ),
                    false
                  );
                  PERFORM pg_temp.ok(
                    array_length(v_batch_ids, 1) = 1
                    AND public._active_early_finalization_at(v_shift_a, pg_temp.p(91), NULL) IS NOT NULL
                    AND EXISTS (
                      SELECT 1 FROM public.assignment_due_date_exceptions
                      WHERE id = v_batch_ids[1] AND student_id = pg_temp.p(93)
                    ),
                    'insert_assignment_due_date_exceptions_batch(p_include_finalized=false) skips actively finalized targets under lock'
                  );

                  -- 15. check_assignment_deadlines_passed deduplicates missing submission_reviews
                  --     for multi-member groups at the shared deadline; changing minutes_due_after_lab
                  --     refreshes self-review due_dates; verified synchronize on already-active PR head
                  --     after deadline does not spend a late token.
                  DECLARE
                    v_dedup_srs bigint;
                    v_dedup_a bigint;
                    v_dedup_rubric bigint;
                    v_dedup_grp bigint;
                    v_dedup_sub bigint;
                    v_off_before timestamptz;
                    v_off_exp timestamptz;
                    v_pr_tok_a bigint;
                    v_pr_tok_srs bigint;
                    v_pr_tok_sub bigint;
                    v_pr_tok_before integer;
                    v_pr_tok_err boolean := false;
                  BEGIN
                    INSERT INTO public.assignment_self_review_settings (class_id, enabled, allow_early, deadline_offset, release_at)
                    VALUES (991109, true, false, 24, NULL)
                    RETURNING id INTO v_dedup_srs;

                    INSERT INTO public.assignments (
                      class_id, title, slug, due_date, release_date,
                      group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                    ) VALUES (
                      991109, 'Group Dedup SR Cron', 'grp-dedup-sr-cron',
                      now() - interval '2 hours', now() - interval '7 days',
                      'groups', v_dedup_srs, 0, true, true
                    )
                    RETURNING id INTO v_dedup_a;

                    INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                    VALUES (991109, v_dedup_a, 'Dedup Group')
                    RETURNING id INTO v_dedup_grp;

                    INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                    VALUES
                      (991109, v_dedup_a, v_dedup_grp, pg_temp.p(91), pg_temp.p(91)),
                      (991109, v_dedup_a, v_dedup_grp, pg_temp.p(93), pg_temp.p(91));

                    -- Create active group submission BEFORE the self-review rubric exists so
                    -- submission_reviews has no self-review row yet.
                    INSERT INTO public.submissions (
                      assignment_id, class_id, assignment_group_id, repository, sha, run_number, run_attempt,
                      is_active, is_not_graded, ingestion_pending, submitted_via
                    ) VALUES (
                      v_dedup_a, 991109, v_dedup_grp, 'org/dedup-grp', 'dedup-sha', 1, 1,
                      true, false, false, 'git'
                    )
                    RETURNING id INTO v_dedup_sub;

                    INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                    VALUES (991109, v_dedup_a, 'Self Review', 'self-review')
                    RETURNING id INTO v_dedup_rubric;

                    UPDATE public.assignments SET self_review_rubric_id = v_dedup_rubric WHERE id = v_dedup_a;

                    PERFORM public.check_assignment_deadlines_passed();

                    PERFORM pg_temp.ok(
                      (SELECT COUNT(*) FROM public.submission_reviews WHERE submission_id = v_dedup_sub AND rubric_id = v_dedup_rubric) = 1
                      AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_dedup_a AND submission_id = v_dedup_sub AND rubric_id = v_dedup_rubric) = 2,
                      'check_assignment_deadlines_passed creates one submission_review and links both group members at the shared deadline'
                    );

                    -- Updating minutes_due_after_lab (increasing lab offset) refreshes incomplete
                    -- self-review due_date on v_il_a (where s1 is in v_il_sec_l, after deleting s1's
                    -- negative early-finalization exception from test 13).
                    DELETE FROM public.assignment_due_date_exceptions
                    WHERE assignment_id = v_il_a AND student_id = pg_temp.p(91) AND (hours < 0 OR minutes < 0);

                    SELECT due_date INTO v_off_before FROM public.review_assignments WHERE id = v_il_ra;
                    UPDATE public.assignments SET minutes_due_after_lab = 720 WHERE id = v_il_a;
                    v_off_exp := public._effective_submission_due_date(v_il_a, v_il_base_due, pg_temp.p(91), NULL);
                    PERFORM pg_temp.ok(
                      (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) = v_off_exp + interval '24 hours'
                      AND (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) > v_off_before,
                      'increasing minutes_due_after_lab extends incomplete self-review due_date even without grading automation'
                    );

                    -- Verified post-deadline synchronize on an ALREADY-ACTIVE PR head with no
                    -- competing deferred sibling must NOT spend an automatic late token!
                    INSERT INTO public.assignment_self_review_settings (class_id, enabled)
                    VALUES (991109, false)
                    RETURNING id INTO v_pr_tok_srs;

                    INSERT INTO public.assignments (
                      class_id, title, slug, due_date, release_date,
                      group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                    ) VALUES (
                      991109, 'PR Active No Token Spend', 'pr-active-no-tok',
                      now() + interval '2 hours', now() - interval '7 days',
                      'individual', v_pr_tok_srs, 2, false, true
                    )
                    RETURNING id INTO v_pr_tok_a;

                    v_pr_tok_sub := public.ingest_pr_submission(
                      v_pr_tok_a, 'org/pr-no-tok', 12, 'base-12', 'head-12a', 'open',
                      pg_temp.p(91), NULL, true, false, false, NULL, false, now() - interval '1 hour', false, true, true
                    );
                    UPDATE public.submissions SET ingestion_pending = false, is_active = true, activate_on_ingestion_complete = false WHERE id = v_pr_tok_sub;

                    -- Move deadline into the past so a post-deadline synchronize arrives for already-active head-12a
                    UPDATE public.assignments SET due_date = now() - interval '10 minutes' WHERE id = v_pr_tok_a;
                    SELECT COALESCE(SUM(tokens_consumed), 0) INTO v_pr_tok_before
                    FROM public.assignment_due_date_exceptions
                    WHERE assignment_id = v_pr_tok_a AND student_id = pg_temp.p(91);

                    BEGIN
                      PERFORM public.ingest_pr_submission(
                        v_pr_tok_a, 'org/pr-no-tok', 12, 'base-12', 'head-12a', 'open',
                        pg_temp.p(91), NULL, false, true, false, v_pr_tok_sub, true, now(), true, true, true
                      );
                    EXCEPTION
                      WHEN check_violation THEN
                        v_pr_tok_err := true;
                    END;

                    PERFORM pg_temp.ok(
                      v_pr_tok_err = true
                      AND (SELECT COALESCE(SUM(tokens_consumed), 0) FROM public.assignment_due_date_exceptions WHERE assignment_id = v_pr_tok_a AND student_id = pg_temp.p(91)) = v_pr_tok_before,
                      'post-deadline synchronize on already-active PR head without competing deferred sibling does not spend a late token'
                    );

                    -- Moving a lab-based assignment's due_date slightly earlier without changing
                    -- the applicable lab meeting must preserve a student's manual self-review
                    -- due_date override (not overwrite it with the calculated default)!
                    DECLARE
                      v_ov_before timestamptz;
                    BEGIN
                      UPDATE public.review_assignments
                      SET due_date = due_date + interval '24 hours'
                      WHERE id = v_il_ra
                      RETURNING due_date INTO v_ov_before;

                      UPDATE public.assignments
                      SET due_date = due_date - interval '1 hour'
                      WHERE id = v_il_a;

                      PERFORM pg_temp.ok(
                        (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) = v_ov_before,
                        'moving lab assignment due_date earlier without changing lab meeting preserves manual self-review override'
                      );

                      -- Restore original v_il_base_due and remove manual +24h override before next check
                      UPDATE public.assignments SET due_date = v_il_base_due WHERE id = v_il_a;
                      UPDATE public.review_assignments SET due_date = v_ov_before - interval '24 hours' WHERE id = v_il_ra;
                    END;

                    -- Shifting course time_zone westward (e.g. America/New_York -> America/Los_Angeles)
                    -- moves lab meeting end timestamps later and refreshes incomplete self-review
                    -- due_dates on lab-scheduled assignments even without grading automation!
                    DECLARE
                      v_tz_orig text;
                      v_tz_before timestamptz;
                      v_tz_exp timestamptz;
                    BEGIN
                      SELECT time_zone INTO v_tz_orig FROM public.classes WHERE id = 991109;
                      SELECT due_date INTO v_tz_before FROM public.review_assignments WHERE id = v_il_ra;

                      UPDATE public.classes SET time_zone = 'America/Los_Angeles' WHERE id = 991109;
                      v_tz_exp := public._effective_submission_due_date(v_il_a, v_il_base_due, pg_temp.p(91), NULL);
                      PERFORM pg_temp.ok(
                        (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) = v_tz_exp + interval '24 hours'
                        AND (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) > v_tz_before,
                        'course time_zone change refreshes incomplete self-review due_dates on lab-scheduled assignments'
                      );

                      -- Restore original time_zone and v_il_ra due_date before next assertion
                      UPDATE public.classes SET time_zone = v_tz_orig WHERE id = 991109;
                      UPDATE public.review_assignments SET due_date = v_tz_before WHERE id = v_il_ra;
                    END;

                    -- Removing minutes_due_after_lab AND extending due_date in the same UPDATE
                    -- must NOT double-extend incomplete self-review due_dates!
                    UPDATE public.assignments
                    SET minutes_due_after_lab = NULL,
                        due_date = v_il_base_due + interval '72 hours'
                    WHERE id = v_il_a;
                    PERFORM pg_temp.ok(
                      (SELECT due_date FROM public.review_assignments WHERE id = v_il_ra) = v_il_base_due + interval '96 hours',
                      'removing minutes_due_after_lab while extending due_date does not double-extend self-review due_date'
                    );

                    -- delete_submission_files_with_lease fences cleanup on the active lease token
                    DECLARE
                      v_f_lease uuid := gen_random_uuid();
                      v_f_sub bigint;
                      v_f_stale boolean;
                      v_f_owned boolean;
                    BEGIN
                      v_f_sub := public.create_submission_with_ingestion_lease(
                        v_pr_tok_a, 991109, 'org/fence-files', NULL, 'fence-sha', 55, 1, v_f_lease,
                        pg_temp.p(91), NULL, NULL, false, false
                      );
                      INSERT INTO public.submission_files (submission_id, class_id, profile_id, name, contents, is_binary, file_size)
                      VALUES (v_f_sub, 991109, pg_temp.p(91), 'A.java', 'class A {}', false, 10);

                      v_f_stale := public.delete_submission_files_with_lease(v_f_sub, gen_random_uuid());
                      PERFORM pg_temp.ok(
                        v_f_stale = false
                        AND EXISTS (SELECT 1 FROM public.submission_files WHERE submission_id = v_f_sub),
                        'delete_submission_files_with_lease refuses stale lease token and preserves files'
                      );

                      v_f_owned := public.delete_submission_files_with_lease(v_f_sub, v_f_lease);
                      PERFORM pg_temp.ok(
                        v_f_owned = true
                        AND NOT EXISTS (SELECT 1 FROM public.submission_files WHERE submission_id = v_f_sub),
                        'delete_submission_files_with_lease deletes files when lease token matches'
                      );
                    END;

                    -- 16) check_assignment_deadlines_passed() excludes incomplete submissions
                    --     (ingestion_pending=true, fileless two-phase uploads, live replacement
                    --     leases, and stale pre-group individual submissions) until ready.
                    DECLARE
                      v_sr_srs bigint;
                      v_sr_a bigint;
                      v_sr_rubric bigint;
                      v_sr_grp bigint;
                      v_sr_ind_sub bigint;
                      v_sr_grp_sub bigint;
                      v_sr_rep_sub bigint;
                      v_sr_rep_lease uuid := gen_random_uuid();
                    BEGIN
                      INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset, allow_early)
                      VALUES (991109, true, 24, true)
                      RETURNING id INTO v_sr_srs;

                      INSERT INTO public.assignments (
                        class_id, title, slug, due_date, release_date,
                        group_config, self_review_setting_id, skip_repo_setup
                      ) VALUES (
                        991109, 'Self Review Readiness', 'sr-readiness-test',
                        now() - interval '1 hour', now() - interval '7 days',
                        'both', v_sr_srs, true
                      )
                      RETURNING id INTO v_sr_a;

                      INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                      VALUES (991109, v_sr_a, 'Self Review Readiness Rubric', 'self-review')
                      RETURNING id INTO v_sr_rubric;
                      UPDATE public.assignments SET self_review_rubric_id = v_sr_rubric WHERE id = v_sr_a;

                      -- Individual student s1 has an active submission still ingestion_pending=true
                      INSERT INTO public.submissions (
                        class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                        is_active, ingestion_pending, submitted_via
                      ) VALUES (
                        991109, v_sr_a, pg_temp.p(91), 'org/sr-s1', 'sr-s1-sha', 1, 1,
                        true, true, 'pr'
                      )
                      RETURNING id INTO v_sr_ind_sub;

                      -- Group with s2 has an active two-phase upload submission with no files yet
                      INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                      VALUES (991109, v_sr_a, 'sr-readiness-grp')
                      RETURNING id INTO v_sr_grp;
                      INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                      VALUES (991109, v_sr_a, v_sr_grp, pg_temp.p(93), pg_temp.p(93));

                      INSERT INTO public.submissions (
                        class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt,
                        is_active, ingestion_pending, submitted_via
                      ) VALUES (
                        991109, v_sr_a, v_sr_grp, 'upload', 'sr-grp-upload', 1, 1,
                        true, false, 'upload'
                      )
                      RETURNING id INTO v_sr_grp_sub;

                      PERFORM public.check_assignment_deadlines_passed();

                      PERFORM pg_temp.ok(
                        NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_sr_a AND assignee_profile_id = pg_temp.p(91)),
                        'check_assignment_deadlines_passed skips individual active submission with ingestion_pending=true'
                      );
                      PERFORM pg_temp.ok(
                        NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_sr_a AND assignee_profile_id = pg_temp.p(93)),
                        'check_assignment_deadlines_passed skips group active upload submission without submission_files'
                      );

                      -- Complete s1's ingestion, but attach a live deferred replacement lease:
                      -- scheduler should still defer s1 until the replacement lease resolves.
                      UPDATE public.submissions SET ingestion_pending = false WHERE id = v_sr_ind_sub;
                      v_sr_rep_sub := public.create_submission_with_ingestion_lease(
                        v_sr_a, 991109, 'org/sr-s1', NULL, 'sr-s1-sha2', 2, 1, v_sr_rep_lease,
                        pg_temp.p(91), NULL, NULL, false, false
                      );

                      -- Attach a file to the group upload so s2 becomes ready now.
                      INSERT INTO public.submission_files (submission_id, class_id, assignment_group_id, name, contents, is_binary, file_size)
                      VALUES (v_sr_grp_sub, 991109, v_sr_grp, 'report.txt', 'hello', false, 5);

                      PERFORM public.check_assignment_deadlines_passed();

                      PERFORM pg_temp.ok(
                        NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_sr_a AND assignee_profile_id = pg_temp.p(91)),
                        'check_assignment_deadlines_passed defers self-review while live deferred replacement lease exists'
                      );
                      PERFORM pg_temp.ok(
                        EXISTS (
                          SELECT 1 FROM public.review_assignments
                          WHERE assignment_id = v_sr_a AND assignee_profile_id = pg_temp.p(93) AND submission_id = v_sr_grp_sub
                        ),
                        'check_assignment_deadlines_passed assigns group self-review once upload files are attached'
                      );

                      -- Release replacement lease; next sweep assigns s1's ready active submission.
                      PERFORM public.release_pr_submission_ingestion_lease(v_sr_rep_sub, v_sr_rep_lease, false);
                      PERFORM public.check_assignment_deadlines_passed();

                      PERFORM pg_temp.ok(
                        EXISTS (
                          SELECT 1 FROM public.review_assignments
                          WHERE assignment_id = v_sr_a AND assignee_profile_id = pg_temp.p(91) AND submission_id = v_sr_ind_sub
                        ),
                        'check_assignment_deadlines_passed assigns individual self-review once replacement lease is released'
                      );
                    END;

                    -- 17) Releasing, deleting, or cancelling a deferred replacement lease
                    --     immediately invalidates assignment_grading_policies.next_check_at so
                    --     the prior valid active submission does not wait up to 15 minutes.
                    DECLARE
                      v_rel_srs bigint;
                      v_rel_a bigint;
                      v_rel_rubric bigint;
                      v_rel_part bigint;
                      v_rel_crit bigint;
                      v_rel_active bigint;
                      v_rel_rep1 bigint;
                      v_rel_rep2 bigint;
                      v_rel_rep3 bigint;
                      v_rel_lease1 uuid := gen_random_uuid();
                      v_rel_lease2 uuid := gen_random_uuid();
                      v_rel_lease3 uuid := gen_random_uuid();
                      v_rel_next timestamptz;
                      v_rel_seq bigint;
                      v_rel_res jsonb;
                    BEGIN
                      INSERT INTO public.assignment_self_review_settings (class_id, enabled)
                      VALUES (991109, false)
                      RETURNING id INTO v_rel_srs;

                      INSERT INTO public.assignments (
                        class_id, title, slug, due_date, release_date,
                        group_config, self_review_setting_id, skip_repo_setup
                      ) VALUES (
                        991109, 'Deferred Lease Invalidation', 'deferred-lease-invalidation',
                        now() - interval '2 hours', now() - interval '7 days',
                        'individual', v_rel_srs, true
                      )
                      RETURNING id INTO v_rel_a;

                      INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                      VALUES (991109, v_rel_a, 'Grading Rubric', 'grading-review')
                      RETURNING id INTO v_rel_rubric;
                      INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
                      VALUES (v_rel_a, v_rel_rubric, 991109, 'Part 1', 1)
                      RETURNING id INTO v_rel_part;
                      INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive)
                      VALUES (v_rel_a, v_rel_rubric, v_rel_part, 991109, 'Crit 1', 1, 10, true)
                      RETURNING id INTO v_rel_crit;
                      INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
                      VALUES (v_rel_a, v_rel_rubric, v_rel_crit, 991109, 'Check 1', 1, 10, false, false, false);
                      UPDATE public.assignments SET grading_rubric_id = v_rel_rubric WHERE id = v_rel_a;

                      INSERT INTO public.assignment_grading_policies (
                        assignment_id, class_id, enabled, assignee_pool, review_due_hours
                      ) VALUES (
                        v_rel_a, 991109, true, 'instructors_and_graders', 48
                      );

                      -- Ready active submission for s1, plus a live deferred replacement submission.
                      INSERT INTO public.submissions (
                        class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                        is_active, ingestion_pending, submitted_via
                      ) VALUES (
                        991109, v_rel_a, pg_temp.p(91), 'org/rel-s1', 'rel-active-sha', 1, 1,
                        true, false, 'pr'
                      )
                      RETURNING id INTO v_rel_active;

                      v_rel_rep1 := public.create_submission_with_ingestion_lease(
                        v_rel_a, 991109, 'org/rel-s1', NULL, 'rel-rep1-sha', 2, 1, v_rel_lease1,
                        pg_temp.p(91), NULL, NULL, false, false
                      );

                      -- Sweep defers grading until replacement lease expiration (~15m out).
                      v_rel_res := public._auto_assign_reviews_for_assignment(v_rel_a);
                      SELECT next_check_at, invalidation_seq INTO v_rel_next, v_rel_seq
                      FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a;

                      PERFORM pg_temp.ok(
                        (v_rel_res->>'assigned_count')::int = 0
                        AND v_rel_next IS NOT NULL
                        AND v_rel_next > now() + interval '10 minutes',
                        'auto-assign defers grading and sets future next_check_at while deferred replacement lease is live'
                      );

                      -- 17a) release_pr_submission_ingestion_lease (failed ingestion, no pending restore)
                      --      immediately invalidates next_check_at.
                      PERFORM public.release_pr_submission_ingestion_lease(v_rel_rep1, v_rel_lease1, false);
                      PERFORM pg_temp.ok(
                        (SELECT next_check_at IS NULL AND invalidation_seq > v_rel_seq FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a),
                        'release_pr_submission_ingestion_lease invalidates deferred next_check_at immediately'
                      );

                      -- 17b) delete_rejected_submission_with_lease: p_check_only=true preserves
                      --      next_check_at, while p_check_only=false invalidates it immediately.
                      v_rel_rep2 := public.create_submission_with_ingestion_lease(
                        v_rel_a, 991109, 'org/rel-s1', NULL, 'rel-rep2-sha', 3, 1, v_rel_lease2,
                        pg_temp.p(91), NULL, NULL, false, false
                      );
                      PERFORM public._auto_assign_reviews_for_assignment(v_rel_a);
                      SELECT next_check_at, invalidation_seq INTO v_rel_next, v_rel_seq
                      FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a;
                      PERFORM pg_temp.ok(v_rel_next IS NOT NULL, 'second sweep defers behind rep2 lease');

                      PERFORM public.delete_rejected_submission_with_lease(v_rel_rep2, v_rel_lease2, true);
                      PERFORM pg_temp.ok(
                        (SELECT next_check_at = v_rel_next FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a),
                        'delete_rejected_submission_with_lease(p_check_only=true) does not prematurely invalidate next_check_at'
                      );

                      PERFORM public.delete_rejected_submission_with_lease(v_rel_rep2, v_rel_lease2, false);
                      PERFORM pg_temp.ok(
                        (SELECT next_check_at IS NULL AND invalidation_seq > v_rel_seq FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a),
                        'delete_rejected_submission_with_lease(p_check_only=false) invalidates deferred next_check_at immediately'
                      );

                      -- 17c) record_missing_required_files_rejection clears activate_on_ingestion_complete
                      --      and immediately invalidates next_check_at via trigger.
                      v_rel_rep3 := public.create_submission_with_ingestion_lease(
                        v_rel_a, 991109, 'org/rel-s1', NULL, 'rel-rep3-sha', 4, 1, v_rel_lease3,
                        pg_temp.p(91), NULL, NULL, false, false
                      );
                      PERFORM public._auto_assign_reviews_for_assignment(v_rel_a);
                      SELECT next_check_at, invalidation_seq INTO v_rel_next, v_rel_seq
                      FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a;
                      PERFORM pg_temp.ok(v_rel_next IS NOT NULL, 'third sweep defers behind rep3 lease');

                      PERFORM public.record_missing_required_files_rejection(
                        v_rel_rep3, v_rel_lease3, 991109, pg_temp.p(91), NULL, 'Missing required file Foo.java'
                      );
                      PERFORM pg_temp.ok(
                        (SELECT next_check_at IS NULL AND invalidation_seq > v_rel_seq FROM public.assignment_grading_policies WHERE assignment_id = v_rel_a),
                        'record_missing_required_files_rejection invalidates deferred next_check_at immediately'
                      );

                      -- And the immediate retry sweep now assigns the prior valid active submission!
                      v_rel_res := public._auto_assign_reviews_for_assignment(v_rel_a);
                      PERFORM pg_temp.ok(
                        (v_rel_res->>'assigned_count')::int = 1
                        AND EXISTS (
                          SELECT 1 FROM public.review_assignments
                          WHERE assignment_id = v_rel_a AND submission_id = v_rel_active AND rubric_id = v_rel_rubric
                        ),
                        'immediate auto-assign sweep after replacement rejection assigns prior valid active submission'
                      );

                      -- 18) get_assignment_auto_assign_coverage reports reviews assigned to an
                      --     enabled staff member whose role lacks grade_submissions capability.
                      DECLARE
                        v_nocap_role bigint;
                        v_orig_role bigint;
                        v_cov_before jsonb;
                        v_cov_after jsonb;
                      BEGIN
                        SELECT ur.class_role_id INTO v_orig_role
                        FROM public.user_roles ur
                        WHERE ur.class_id = 991109 AND ur.private_profile_id = pg_temp.p(97);

                        INSERT INTO public.class_roles (class_id, name)
                        VALUES (991109, 'Read-Only Grader Coverage')
                        RETURNING id INTO v_nocap_role;

                        DELETE FROM public.role_capabilities
                        WHERE role_id = v_nocap_role
                          AND capability = 'grade_submissions';

                        v_cov_before := public.get_assignment_auto_assign_coverage(v_rel_a);
                        UPDATE public.user_roles
                        SET class_role_id = v_nocap_role
                        WHERE class_id = 991109 AND private_profile_id = pg_temp.p(97);

                        v_cov_after := public.get_assignment_auto_assign_coverage(v_rel_a);
                        PERFORM pg_temp.ok(
                          (v_cov_before->>'disabled_grader_review_count')::int = 0
                          AND (v_cov_after->>'disabled_grader_review_count')::int = 1,
                          'get_assignment_auto_assign_coverage counts open reviews assigned to staff missing grade_submissions'
                        );

                        -- Dropping the student excludes their submission from disabled-grader warnings too!
                        UPDATE public.user_roles
                        SET disabled = true
                        WHERE class_id = 991109 AND private_profile_id = pg_temp.p(91);

                        PERFORM pg_temp.ok(
                          (public.get_assignment_auto_assign_coverage(v_rel_a)->>'disabled_grader_review_count')::int = 0,
                          'get_assignment_auto_assign_coverage excludes dropped students from disabled_grader_review_count'
                        );

                        UPDATE public.user_roles
                        SET disabled = false
                        WHERE class_id = 991109 AND private_profile_id = pg_temp.p(91);

                        UPDATE public.user_roles
                        SET class_role_id = v_orig_role
                        WHERE class_id = 991109 AND private_profile_id = pg_temp.p(97);
                      END;

                      -- 19) ingest_pr_submission persists staff_triggered (false for student webhook,
                      --     true for staff confirm) so file-sync retries preserve early finalization.
                      DECLARE
                        v_st_srs bigint;
                        v_st_a bigint;
                        v_st_rubric bigint;
                        v_st_sub1 bigint;
                        v_st_sub2 bigint;
                        v_st_sub3 bigint;
                        v_st_lease uuid := gen_random_uuid();
                        v_st_fin json;
                      BEGIN
                        INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset, allow_early)
                        VALUES (991109, true, 24, true)
                        RETURNING id INTO v_st_srs;

                        INSERT INTO public.assignments (
                          class_id, title, slug, due_date, release_date,
                          group_config, self_review_setting_id, skip_repo_setup
                        ) VALUES (
                          991109, 'PR Staff Triggered Test', 'pr-staff-triggered',
                          now() + interval '4 hours', now() - interval '7 days',
                          'individual', v_st_srs, true
                        )
                        RETURNING id INTO v_st_a;

                        INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                        VALUES (991109, v_st_a, 'Self Review', 'self-review')
                        RETURNING id INTO v_st_rubric;
                        UPDATE public.assignments SET self_review_rubric_id = v_st_rubric WHERE id = v_st_a;

                        v_st_sub1 := public.ingest_pr_submission(
                          v_st_a, 'org/pr-st', 77, 'base-77', 'head-77a', 'open',
                          pg_temp.p(91), NULL, true, false, false, NULL, false, now() - interval '20 minutes', false, true, true
                        );
                        UPDATE public.submissions SET ingestion_pending = false, is_active = true, activate_on_ingestion_complete = false WHERE id = v_st_sub1;

                        -- Student pushes head-77b (webhook, p_is_staff=false) -> staff_triggered must be false
                        v_st_sub2 := public.ingest_pr_submission(
                          v_st_a, 'org/pr-st', 77, 'base-77', 'head-77b', 'open',
                          pg_temp.p(91), NULL, false, true, false, v_st_sub1, false, now() - interval '10 minutes', false, true, true
                        );
                        PERFORM pg_temp.ok(
                          (SELECT staff_triggered FROM public.submissions WHERE id = v_st_sub2) = false,
                          'student PR webhook submission persists staff_triggered=false'
                        );

                        -- Student finalizes v_st_sub1 early (while v_st_sub2 has no live lease)
                        PERFORM set_config('request.jwt.claim.sub', (SELECT user_id::text FROM public.user_roles WHERE class_id = 991109 AND private_profile_id = pg_temp.p(91) LIMIT 1), true);
                        v_st_fin := public.finalize_submission_early(v_st_a, pg_temp.p(91));
                        PERFORM set_config('request.jwt.claim.sub', '', true);
                        PERFORM pg_temp.ok((v_st_fin->>'success')::boolean = true, 'early finalization succeeds on v_st_sub1');

                        -- Retrying file sync on v_st_sub2 with its persisted staff_triggered=false
                        -- syncs files without displacing the finalized v_st_sub1
                        PERFORM public.claim_pr_submission_ingestion_lease(v_st_sub2, v_st_lease, 900, false, NULL);
                        PERFORM public.complete_pr_submission_ingestion_lease(
                          v_st_sub2, v_st_lease, true, (SELECT staff_triggered FROM public.submissions WHERE id = v_st_sub2)
                        );
                        PERFORM pg_temp.ok(
                          (SELECT is_active FROM public.submissions WHERE id = v_st_sub1) = true
                          AND (SELECT is_active FROM public.submissions WHERE id = v_st_sub2) = false
                          AND (SELECT ingestion_pending FROM public.submissions WHERE id = v_st_sub2) = false,
                          'file-sync retry using persisted staff_triggered=false does not displace finalized submission'
                        );

                        -- Explicit staff PR confirmation sets staff_triggered=true, and even a
                        -- webhook retry calling complete_pr_submission_ingestion_lease with
                        -- p_bypass_early_finalization=false honors the stored staff_triggered flag.
                        v_st_sub3 := public.ingest_pr_submission(
                          v_st_a, 'org/pr-st', 77, 'base-77', 'head-77c', 'open',
                          pg_temp.p(91), NULL, false, true, true, v_st_sub1, false, now() - interval '5 minutes', true, true, true
                        );
                        PERFORM pg_temp.ok(
                          (SELECT staff_triggered FROM public.submissions WHERE id = v_st_sub3) = true,
                          'staff PR confirmation persists staff_triggered=true'
                        );
                        v_st_lease := gen_random_uuid();
                        PERFORM public.claim_pr_submission_ingestion_lease(v_st_sub3, v_st_lease, 900, false, NULL);
                        PERFORM public.complete_pr_submission_ingestion_lease(v_st_sub3, v_st_lease, true, false);
                        PERFORM pg_temp.ok(
                          (SELECT is_active FROM public.submissions WHERE id = v_st_sub3) = true
                          AND (SELECT is_active FROM public.submissions WHERE id = v_st_sub1) = false,
                          'webhook retry (p_bypass_early_finalization=false) honors stored staff_triggered=true and promotes staff-approved PR'
                        );

                        -- 20) Older deferred Actions submission completing must NOT displace a
                        --     newer active push-direct submission that is still ingestion_pending=true
                        --     (activate_on_ingestion_complete=false) in either individual or group scope.
                        DECLARE
                          v_pd_a bigint;
                          v_pd_grp bigint;
                          v_pd_old_ind bigint;
                          v_pd_new_ind bigint;
                          v_pd_old_grp bigint;
                          v_pd_new_grp bigint;
                          v_pd_lease_ind uuid := gen_random_uuid();
                          v_pd_lease_grp uuid := gen_random_uuid();
                        BEGIN
                          INSERT INTO public.assignments (
                            class_id, title, slug, due_date, release_date,
                            group_config, self_review_setting_id, skip_repo_setup
                          ) VALUES (
                            991109, 'Push Direct vs Deferred Actions', 'pd-vs-actions',
                            now() + interval '4 hours', now() - interval '7 days',
                            'both', v_st_srs, true
                          )
                          RETURNING id INTO v_pd_a;

                          -- Individual: older deferred Actions submission, then newer active pending push-direct
                          v_pd_old_ind := public.create_submission_with_ingestion_lease(
                            v_pd_a, 991109, 'org/pd-ind', NULL, 'sha-old-ind', 10, 1, v_pd_lease_ind,
                            pg_temp.p(91), NULL, NULL, false, false
                          );
                          v_pd_new_ind := public.create_push_direct_submission_row(
                            v_pd_a, 991109, 'org/pd-ind', NULL, 'sha-new-ind',
                            pg_temp.p(91), NULL, false, false
                          );
                          PERFORM public.complete_pr_submission_ingestion_lease(v_pd_old_ind, v_pd_lease_ind, true, false);
                          PERFORM pg_temp.ok(
                            (SELECT is_active FROM public.submissions WHERE id = v_pd_new_ind) = true
                            AND (SELECT is_active FROM public.submissions WHERE id = v_pd_old_ind) = false,
                            'older deferred Actions completion does not displace newer active pending push-direct individual submission'
                          );

                          -- Group: older deferred Actions submission, then newer active pending push-direct
                          INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                          VALUES (991109, v_pd_a, 'pd-vs-actions-grp')
                          RETURNING id INTO v_pd_grp;
                          INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                          VALUES (991109, v_pd_a, v_pd_grp, pg_temp.p(93), pg_temp.p(93));

                          v_pd_old_grp := public.create_submission_with_ingestion_lease(
                            v_pd_a, 991109, 'org/pd-grp', NULL, 'sha-old-grp', 11, 1, v_pd_lease_grp,
                            NULL, v_pd_grp, NULL, false, false
                          );
                          v_pd_new_grp := public.create_push_direct_submission_row(
                            v_pd_a, 991109, 'org/pd-grp', NULL, 'sha-new-grp',
                            NULL, v_pd_grp, false, false
                          );
                          PERFORM public.complete_pr_submission_ingestion_lease(v_pd_old_grp, v_pd_lease_grp, true, false);
                          PERFORM pg_temp.ok(
                            (SELECT is_active FROM public.submissions WHERE id = v_pd_new_grp) = true
                            AND (SELECT is_active FROM public.submissions WHERE id = v_pd_old_grp) = false,
                            'older deferred Actions completion does not displace newer active pending push-direct group submission'
                          );
                        END;

                        -- 21) Unarchive backfill marks already-assigned legacy fileless workflow
                        --     submissions (run_number > 0) ingestion_pending=true while preserving
                        --     existing review_assignments so reminders do not fire for uninspectable work.
                        DECLARE
                          v_ua_a bigint;
                          v_ua_rubric bigint;
                          v_ua_sub bigint;
                          v_ua_sr bigint;
                          v_ua_ra bigint;
                        BEGIN
                          INSERT INTO public.assignments (
                            class_id, title, slug, due_date, release_date,
                            group_config, self_review_setting_id, skip_repo_setup, archived_at
                          ) VALUES (
                            991109, 'Unarchive Fileless Assigned', 'ua-fileless-assigned',
                            now() - interval '2 days', now() - interval '7 days',
                            'individual', v_st_srs, true, now() - interval '1 day'
                          )
                          RETURNING id INTO v_ua_a;

                          INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                          VALUES (991109, v_ua_a, 'Grading Rubric', 'grading-review')
                          RETURNING id INTO v_ua_rubric;
                          UPDATE public.assignments SET grading_rubric_id = v_ua_rubric WHERE id = v_ua_a;

                          INSERT INTO public.submissions (
                            class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                            is_active, ingestion_pending, submitted_via
                          ) VALUES (
                            991109, v_ua_a, pg_temp.p(91), 'org/ua-wf', 'ua-wf-sha', 42, 1,
                            true, false, 'git'
                          )
                          RETURNING id INTO v_ua_sub;

                          INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, released, tweak)
                          VALUES (991109, v_ua_sub, v_ua_rubric, 'Grading Review', 0, false, 0)
                          ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
                          RETURNING id INTO v_ua_sr;

                          INSERT INTO public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date)
                          VALUES (991109, v_ua_a, v_ua_sub, v_ua_sr, v_ua_rubric, pg_temp.p(97), now() - interval '1 hour')
                          RETURNING id INTO v_ua_ra;

                          UPDATE public.assignments SET archived_at = NULL WHERE id = v_ua_a;

                          PERFORM pg_temp.ok(
                            (SELECT ingestion_pending FROM public.submissions WHERE id = v_ua_sub) = true
                            AND EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_ua_ra),
                            'unarchive backfill marks already-assigned fileless workflow submission pending while preserving review_assignment'
                          );
                        END;

                        -- 22) Serialized post-lock created_at stamping orders reopening exceptions
                        --     strictly after prior finalizations even when inserted within the same
                        --     transaction (where default now() would be identical or earlier).
                        DECLARE
                          v_ord_a bigint;
                          v_ord_neg_at timestamptz;
                          v_ord_pos_at timestamptz;
                        BEGIN
                          INSERT INTO public.assignments (
                            class_id, title, slug, due_date, release_date,
                            group_config, self_review_setting_id, skip_repo_setup
                          ) VALUES (
                            991109, 'Serialized Exception Ordering', 'serialized-exc-order',
                            now() + interval '4 hours', now() - interval '7 days',
                            'individual', v_st_srs, true
                          )
                          RETURNING id INTO v_ord_a;

                          -- Simulate a newer transaction finalizing at clock_timestamp() AFTER our
                          -- transaction started (now() < v_ord_neg_at).
                          INSERT INTO public.assignment_due_date_exceptions (
                            assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, created_at
                          ) VALUES (
                            v_ord_a, 991109, pg_temp.p(91), pg_temp.p(91), -2, 0, 0, clock_timestamp()
                          )
                          RETURNING created_at INTO v_ord_neg_at;

                          -- Now insert a positive reopening using default created_at = now() (earlier
                          -- than v_ord_neg_at); BEFORE INSERT trigger stamps post-lock monotonic time.
                          INSERT INTO public.assignment_due_date_exceptions (
                            assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
                          ) VALUES (
                            v_ord_a, 991109, pg_temp.p(91), pg_temp.p(97), 24, 0, 0
                          )
                          RETURNING created_at INTO v_ord_pos_at;

                          PERFORM pg_temp.ok(
                            v_ord_pos_at > v_ord_neg_at
                            AND public._active_early_finalization_at(v_ord_a, pg_temp.p(91), NULL) IS NULL,
                            'post-lock monotonic created_at orders serialized reopening strictly after earlier-committed finalization'
                          );

                          -- 23) insert_assignment_due_date_exceptions_batch with target_due_date
                          --     recalculates offsets under the advisory locks so a concurrent +24h
                          --     late token does not cause a bulk Set Due Date to overshoot by 24h.
                          DECLARE
                            v_tgt_a bigint;
                            v_tgt_base timestamptz := date_trunc('minute', now()) + interval '10 hours';
                            v_tgt_goal timestamptz := date_trunc('minute', now()) + interval '58 hours';
                            v_tgt_ids bigint[];
                          BEGIN
                            INSERT INTO public.assignments (
                              class_id, title, slug, due_date, release_date,
                              group_config, self_review_setting_id, skip_repo_setup
                            ) VALUES (
                              991109, 'Bulk Target Due Date Locked', 'bulk-target-locked',
                              v_tgt_base, now() - interval '7 days',
                              'individual', v_st_srs, true
                            )
                            RETURNING id INTO v_tgt_a;

                            -- Student redeems a +24h late token BEFORE batch acquires lock
                            INSERT INTO public.assignment_due_date_exceptions (
                              assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
                            ) VALUES (
                              v_tgt_a, 991109, pg_temp.p(91), pg_temp.p(91), 24, 0, 1
                            );

                            -- Instructor's stale preview calculated +48h (before the +24h token),
                            -- but passes target_due_date = v_tgt_goal; RPC recomputes +24h under lock.
                            v_tgt_ids := public.insert_assignment_due_date_exceptions_batch(
                              jsonb_build_array(
                                jsonb_build_object(
                                  'class_id', 991109,
                                  'assignment_id', v_tgt_a,
                                  'student_id', pg_temp.p(91),
                                  'creator_id', pg_temp.p(97),
                                  'hours', 48,
                                  'minutes', 0,
                                  'tokens_consumed', 0,
                                  'target_due_date', to_char(v_tgt_goal AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                                )
                              ),
                              true
                            );

                            PERFORM pg_temp.ok(
                              array_length(v_tgt_ids, 1) = 1
                              AND (SELECT hours * 60 + minutes FROM public.assignment_due_date_exceptions WHERE id = v_tgt_ids[1]) = 24 * 60
                              AND public.calculate_final_due_date(v_tgt_a, pg_temp.p(91), NULL) = v_tgt_goal,
                              'insert_assignment_due_date_exceptions_batch recalculates target_due_date offset under lock without overshooting'
                            );

                            -- 24) submissions.ingestion_leased_at tracks active lease timestamps
                            --     across create -> release -> reclaim/claim -> renew -> complete.
                            DECLARE
                              v_l_sub bigint;
                              v_l_tok1 uuid := gen_random_uuid();
                              v_l_tok2 uuid := gen_random_uuid();
                              v_l_at1 timestamptz;
                            BEGIN
                              v_l_sub := public.create_submission_with_ingestion_lease(
                                v_tgt_a, 991109, 'org/lease-ts', NULL, 'lease-ts-sha', 88, 1, v_l_tok1,
                                pg_temp.p(91), NULL, NULL, false, false
                              );
                              PERFORM pg_temp.ok(
                                (SELECT ingestion_leased_at IS NOT NULL FROM public.submissions WHERE id = v_l_sub),
                                'create_submission_with_ingestion_lease sets ingestion_leased_at'
                              );

                              -- Simulate stale lease (> 15m old) and verify reclaim refreshes ingestion_leased_at
                              UPDATE public.pr_submission_ingestion_leases
                              SET leased_at = now() - interval '20 minutes'
                              WHERE submission_id = v_l_sub;
                              UPDATE public.submissions
                              SET ingestion_leased_at = now() - interval '20 minutes'
                              WHERE id = v_l_sub;

                              v_l_at1 := NULL;
                              PERFORM pg_temp.ok(
                                public.claim_pr_submission_ingestion_lease(v_l_sub, v_l_tok2, 900, false, NULL) = 'reclaimed',
                                'reclaiming a stale ingestion lease returns reclaimed'
                              );
                              PERFORM pg_temp.ok(
                                (SELECT ingestion_leased_at > now() - interval '1 minute' FROM public.submissions WHERE id = v_l_sub),
                                'reclaiming a stale ingestion lease refreshes submissions.ingestion_leased_at'
                              );

                              PERFORM public.release_pr_submission_ingestion_lease(v_l_sub, v_l_tok2, false);
                              PERFORM pg_temp.ok(
                                (SELECT ingestion_leased_at IS NULL FROM public.submissions WHERE id = v_l_sub),
                                'release_pr_submission_ingestion_lease clears submissions.ingestion_leased_at'
                              );

                              v_l_tok2 := gen_random_uuid();
                              PERFORM public.claim_pr_submission_ingestion_lease(v_l_sub, v_l_tok2, 900, false, NULL);
                              PERFORM public.complete_pr_submission_ingestion_lease(v_l_sub, v_l_tok2, true, false);
                              PERFORM pg_temp.ok(
                                (SELECT ingestion_leased_at IS NULL AND ingestion_pending = false FROM public.submissions WHERE id = v_l_sub),
                                'complete_pr_submission_ingestion_lease clears submissions.ingestion_leased_at'
                              );
                            END;

                            -- 25) create_no_repo_submission blocks student file uploads after
                            --     early finalization and allows them again once reopened.
                            DECLARE
                              v_up_a bigint;
                              v_up_rubric bigint;
                              v_up_sub1 bigint;
                              v_up_sub2 bigint;
                              v_up_blocked boolean := false;
                              v_up_uid text;
                            BEGIN
                              SELECT user_id::text INTO v_up_uid
                              FROM public.user_roles
                              WHERE class_id = 991109 AND private_profile_id = pg_temp.p(91)
                              LIMIT 1;

                              INSERT INTO public.assignments (
                                class_id, title, slug, due_date, release_date,
                                group_config, self_review_setting_id, skip_repo_setup,
                                assignment_type, repo_mode, has_autograder,
                                protect_block_force_push, protect_require_pull_request, protect_required_reviewers
                              ) VALUES (
                                991109, 'No Repo Finalize Guard', 'no-repo-fin-guard',
                                now() + interval '4 hours', now() - interval '7 days',
                                'individual', v_st_srs, true,
                                'code', 'none', false,
                                false, false, 0
                              )
                              RETURNING id INTO v_up_a;

                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991109, v_up_a, 'Self Review', 'self-review')
                              RETURNING id INTO v_up_rubric;
                              UPDATE public.assignments SET self_review_rubric_id = v_up_rubric WHERE id = v_up_a;

                              PERFORM set_config('request.jwt.claim.sub', v_up_uid, true);
                              v_up_sub1 := public.create_no_repo_submission(v_up_a, '[]'::jsonb);
                              INSERT INTO public.submission_files (submission_id, class_id, profile_id, name, contents, is_binary, file_size)
                              VALUES (v_up_sub1, 991109, pg_temp.p(91), 'main.py', 'print(1)', false, 8);

                              PERFORM pg_temp.ok(
                                (public.finalize_submission_early(v_up_a, pg_temp.p(91))->>'success')::boolean = true,
                                'student finalizes no-repo upload early'
                              );

                              BEGIN
                                PERFORM public.create_no_repo_submission(v_up_a, '[]'::jsonb);
                              EXCEPTION
                                WHEN check_violation THEN
                                  v_up_blocked := true;
                              END;
                              PERFORM pg_temp.ok(
                                v_up_blocked = true,
                                'create_no_repo_submission blocks student upload after early finalization'
                              );

                              -- Reopen via positive extension; upload succeeds again
                              PERFORM set_config('request.jwt.claim.sub', '', true);
                              INSERT INTO public.assignment_due_date_exceptions (
                                assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed
                              ) VALUES (
                                v_up_a, 991109, pg_temp.p(91), pg_temp.p(97), 24, 0, 0
                              );
                              PERFORM set_config('request.jwt.claim.sub', v_up_uid, true);
                              v_up_sub2 := public.create_no_repo_submission(v_up_a, '[]'::jsonb);
                              PERFORM set_config('request.jwt.claim.sub', '', true);
                              PERFORM pg_temp.ok(
                                v_up_sub2 IS NOT NULL AND v_up_sub2 <> v_up_sub1,
                                'create_no_repo_submission succeeds after instructor reopens finalized assignment'
                              );
                            END;

                            -- 26) delete_rejected_submission_with_lease durably queues binary
                            --     Storage keys in pending_storage_deletions on commit, and rolls
                            --     back with 0 outbox rows on p_check_only=true.
                            DECLARE
                              v_psd_sub bigint;
                              v_psd_lease uuid := gen_random_uuid();
                            BEGIN
                              v_psd_sub := public.create_submission_with_ingestion_lease(
                                v_tgt_a, 991109, 'org/psd', NULL, 'psd-sha', 89, 1, v_psd_lease,
                                pg_temp.p(91), NULL, NULL, false, false
                              );
                              INSERT INTO public.submission_files (submission_id, class_id, profile_id, name, contents, is_binary, storage_key, file_size)
                              VALUES (v_psd_sub, 991109, pg_temp.p(91), 'img.png', '', true, 'classes/991109/profiles/x/submissions/img.png', 100);

                              PERFORM public.delete_rejected_submission_with_lease(v_psd_sub, v_psd_lease, true);
                              PERFORM pg_temp.ok(
                                NOT EXISTS (SELECT 1 FROM public.pending_storage_deletions WHERE submission_id_ref = v_psd_sub),
                                'delete_rejected_submission_with_lease(p_check_only=true) rolls back pending_storage_deletions'
                              );

                              PERFORM public.delete_rejected_submission_with_lease(v_psd_sub, v_psd_lease, false);
                              PERFORM pg_temp.ok(
                                NOT EXISTS (SELECT 1 FROM public.submissions WHERE id = v_psd_sub)
                                AND EXISTS (
                                  SELECT 1 FROM public.pending_storage_deletions
                                  WHERE submission_id_ref = v_psd_sub
                                    AND storage_key = 'classes/991109/profiles/x/submissions/img.png'
                                ),
                                'delete_rejected_submission_with_lease atomically deletes submission and queues binary storage_key in pending_storage_deletions'
                              );
                            END;

                            -- 27) Moving an auto-assigned review with an explicit due_date preserves
                            --     the requested deadline (both longer and shorter), while an automatic
                            --     resubmission retarget (leaving due_date unchanged) still refreshes
                            --     due_date to GREATEST(OLD.due_date, v_new_due).
                            DECLARE
                              v_mv_srs bigint;
                              v_mv_a bigint;
                              v_mv_r bigint;
                              v_mv_rp bigint;
                              v_mv_rc bigint;
                              v_mv_s1 bigint;
                              v_mv_s2 bigint;
                              v_mv_sr1 bigint;
                              v_mv_sr2 bigint;
                              v_mv_ra bigint;
                              v_mv_due_before timestamptz;
                              v_mv_due_after timestamptz;
                              v_explicit_long timestamptz := now() + interval '7 days';
                              v_explicit_short timestamptz := now() + interval '12 hours';
                            BEGIN
                              -- Ensure g1 (p(3)) and g2 (p(5)) are enabled graders in 991101.
                              UPDATE public.user_roles SET disabled = false
                              WHERE class_id = 991101 AND private_profile_id IN (pg_temp.p(1), pg_temp.p(3), pg_temp.p(5), pg_temp.p(9), pg_temp.p(11), pg_temp.p(15));

                              INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_mv_srs;

                              INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups)
                              VALUES (991101, 'Move Explicit Due', 'move-explicit-due', now() - interval '2 days', now() - interval '10 days', 'individual', v_mv_srs, true, false)
                              RETURNING id INTO v_mv_a;

                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991101, v_mv_a, 'Move Grading', 'grading-review')
                              RETURNING id INTO v_mv_r;
                              INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                              VALUES (991101, v_mv_a, v_mv_r, 'P1', 1) RETURNING id INTO v_mv_rp;
                              INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                              VALUES (991101, v_mv_a, v_mv_r, v_mv_rp, 'C1', 1, 10, true) RETURNING id INTO v_mv_rc;
                              INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_required, is_comment_required)
                              VALUES (991101, v_mv_a, v_mv_r, v_mv_rc, 'K1', 1, 10, false, false, false);
                              UPDATE public.assignments SET grading_rubric_id = v_mv_r WHERE id = v_mv_a;

                              INSERT INTO public.assignment_grading_policies (assignment_id, class_id, enabled, assignee_pool, review_due_hours)
                              VALUES (v_mv_a, 991101, true, 'graders', 72)
                              ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, profile_id = NULL, assignee_pool = 'graders', review_due_hours = 72;

                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
                              VALUES (991101, v_mv_a, pg_temp.p(11), 'org/mv1', 'mv1', 1, 1, true, now() - interval '3 days')
                              RETURNING id INTO v_mv_s1;
                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
                              VALUES (991101, v_mv_a, pg_temp.p(15), 'org/mv2', 'mv2', 1, 1, true, now() - interval '1 hour')
                              RETURNING id INTO v_mv_s2;

                              PERFORM public._auto_assign_reviews_for_assignment(v_mv_a);

                              SELECT id, due_date, submission_review_id INTO v_mv_ra, v_mv_due_before, v_mv_sr1
                              FROM public.review_assignments
                              WHERE assignment_id = v_mv_a AND submission_id = v_mv_s1 AND rubric_id = v_mv_r;
                              SELECT id INTO v_mv_sr2
                              FROM public.submission_reviews
                              WHERE submission_id = v_mv_s2 AND rubric_id = v_mv_r;

                              -- Automatic resubmission retarget (due_date unchanged, review still automation-owned)
                              -- refreshes due_date to >= now()+72h; explicit due_date edits clear automation ownership.
                              -- Re-verify automatic retarget FIRST while review is still automated:
                              UPDATE public.review_assignments
                              SET submission_id = v_mv_s2, submission_review_id = v_mv_sr2
                              WHERE id = v_mv_ra;
                              SELECT due_date INTO v_mv_due_after FROM public.review_assignments WHERE id = v_mv_ra;
                              PERFORM pg_temp.ok(
                                v_mv_due_after >= now() + interval '71 hours',
                                'automatic retarget without due_date change still refreshes auto-assigned review due_date'
                              );

                              -- Move review with an explicit 1-week deadline -> must preserve 1-week deadline AND transfer ownership to manual.
                              UPDATE public.review_assignments
                              SET submission_id = v_mv_s1, submission_review_id = v_mv_sr1, due_date = v_explicit_long
                              WHERE id = v_mv_ra;
                              SELECT due_date INTO v_mv_due_after FROM public.review_assignments WHERE id = v_mv_ra;
                              PERFORM pg_temp.ok(
                                v_mv_due_after = v_explicit_long
                                AND NOT EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_mv_ra),
                                'explicit longer due_date is preserved and clears automation ownership'
                              );

                              -- Move review back with an explicit shorter deadline -> must preserve requested deadline.
                              UPDATE public.review_assignments
                              SET submission_id = v_mv_s2, submission_review_id = v_mv_sr2, due_date = v_explicit_short
                              WHERE id = v_mv_ra;
                              SELECT due_date INTO v_mv_due_after FROM public.review_assignments WHERE id = v_mv_ra;
                              PERFORM pg_temp.ok(
                                v_mv_due_after = v_explicit_short,
                                'explicit shorter due_date is preserved when moving an auto-assigned review'
                              );

                              -- Manual retarget via save_manual_review_assignment that RETAINS the existing
                              -- shorter due_date (NEW.due_date = OLD.due_date) must preserve the retained due_date
                              -- and reset completion when moved onto different work.
                              DECLARE
                                v_mv_inst_uid text;
                                v_mv_assignee uuid;
                                v_retained_due timestamptz := now() + interval '6 hours';
                                v_mv_completed_after timestamptz;
                              BEGIN
                                SELECT user_id::text INTO v_mv_inst_uid
                                FROM public.user_roles
                                WHERE class_id = 991101 AND role = 'instructor' AND disabled = false
                                LIMIT 1;
                                SELECT assignee_profile_id INTO v_mv_assignee
                                FROM public.review_assignments WHERE id = v_mv_ra;
                                INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id, review_due_hours)
                                VALUES (v_mv_ra, 991101, 72)
                                ON CONFLICT DO NOTHING;
                                UPDATE public.review_assignments SET completed_at = now(), completed_by = v_mv_assignee WHERE id = v_mv_ra;
                                -- Re-attach automation marker after setting retained due_date to verify RPC preserves it.
                                UPDATE public.review_assignments SET due_date = v_retained_due WHERE id = v_mv_ra;
                                INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id, review_due_hours)
                                VALUES (v_mv_ra, 991101, 72)
                                ON CONFLICT DO NOTHING;

                                PERFORM set_config('request.jwt.claim.sub', v_mv_inst_uid, true);
                                PERFORM public.save_manual_review_assignment(
                                  991101, v_mv_a, v_mv_s1, v_mv_r, v_mv_assignee, v_retained_due, '{}'::bigint[], NULL, 0, v_mv_ra
                                );
                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                SELECT due_date, completed_at INTO v_mv_due_after, v_mv_completed_after
                                FROM public.review_assignments WHERE id = v_mv_ra;
                                PERFORM pg_temp.ok(
                                  v_mv_due_after = v_retained_due AND v_mv_completed_after IS NULL,
                                  'manual retarget via save_manual_review_assignment preserves retained due_date and resets completion'
                                );
                              END;
                            END;

                            -- 28) Manual grading review creation (direct INSERT and bulk_assign_reviews)
                            --     acquires pawtograder_auto_assign_reviews SHARED lock to serialize with
                            --     auto-assignment, while self-review inserts do NOT acquire it.
                            DECLARE
                              v_ser_srs1 bigint;
                              v_ser_srs2 bigint;
                              v_ser_a1 bigint;
                              v_ser_a2 bigint;
                              v_ser_gr1 bigint;
                              v_ser_sr1_rubric bigint;
                              v_ser_gr2 bigint;
                              v_ser_sub1 bigint;
                              v_ser_sub2 bigint;
                              v_ser_subrev_self bigint;
                              v_ser_subrev_gr bigint;
                              v_bulk_res jsonb;
                              v_inst_uid text;
                              v_lock_classid oid := ((hashtext('pawtograder_auto_assign_reviews')::bigint & 4294967295::bigint))::oid;
                            BEGIN
                              INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_ser_srs1;
                              INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_ser_srs2;

                              INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups)
                              VALUES (991101, 'Serialize Direct', 'serialize-direct', now() - interval '1 day', now() - interval '5 days', 'individual', v_ser_srs1, true, false)
                              RETURNING id INTO v_ser_a1;
                              -- Remove any auto-adopted policy so setup updates don't pre-acquire the advisory lock.
                              DELETE FROM public.assignment_grading_policies WHERE assignment_id = v_ser_a1;
                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991101, v_ser_a1, 'Ser Grading 1', 'grading-review') RETURNING id INTO v_ser_gr1;
                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991101, v_ser_a1, 'Ser Self 1', 'self-review') RETURNING id INTO v_ser_sr1_rubric;
                              UPDATE public.assignments SET grading_rubric_id = v_ser_gr1, self_review_rubric_id = v_ser_sr1_rubric WHERE id = v_ser_a1;

                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending)
                              VALUES (991101, v_ser_a1, pg_temp.p(11), 'org/ser1', 'ser1', 1, 1, false, true)
                              RETURNING id INTO v_ser_sub1;

                              INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                              VALUES (991101, v_ser_sub1, v_ser_sr1_rubric, 'Ser Self 1', 0, 0, 0)
                              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = public.submission_reviews.tweak
                              RETURNING id INTO v_ser_subrev_self;
                              INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                              VALUES (991101, v_ser_sub1, v_ser_gr1, 'Ser Grading 1', 0, 0, 0)
                              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = public.submission_reviews.tweak
                              RETURNING id INTO v_ser_subrev_gr;

                              -- Self-review insert must NOT acquire pawtograder_auto_assign_reviews lock.
                              INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
                              VALUES (pg_temp.p(11), v_ser_sub1, v_ser_subrev_self, v_ser_a1, v_ser_sr1_rubric, 991101, now() + interval '1 day');
                              PERFORM pg_temp.ok(
                                NOT EXISTS (
                                  SELECT 1 FROM pg_locks
                                  WHERE pid = pg_backend_pid()
                                    AND locktype = 'advisory'
                                    AND classid = v_lock_classid
                                    AND objid = (v_ser_a1 % 2147483647)::oid
                                ),
                                'self-review review_assignments insert does not acquire pawtograder_auto_assign_reviews lock'
                              );

                              -- Direct manual grading review insert MUST acquire pawtograder_auto_assign_reviews ShareLock.
                              INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
                              VALUES (pg_temp.p(3), v_ser_sub1, v_ser_subrev_gr, v_ser_a1, v_ser_gr1, 991101, now() + interval '2 days');
                              PERFORM pg_temp.ok(
                                EXISTS (
                                  SELECT 1 FROM pg_locks
                                  WHERE pid = pg_backend_pid()
                                    AND locktype = 'advisory'
                                    AND classid = v_lock_classid
                                    AND objid = (v_ser_a1 % 2147483647)::oid
                                    AND mode = 'ShareLock'
                                ),
                                'direct manual grading review_assignments insert acquires pawtograder_auto_assign_reviews ShareLock'
                              );

                              -- bulk_assign_reviews MUST also acquire pawtograder_auto_assign_reviews ShareLock.
                              INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups)
                              VALUES (991101, 'Serialize Bulk', 'serialize-bulk', now() - interval '1 day', now() - interval '5 days', 'individual', v_ser_srs2, true, false)
                              RETURNING id INTO v_ser_a2;
                              DELETE FROM public.assignment_grading_policies WHERE assignment_id = v_ser_a2;
                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991101, v_ser_a2, 'Ser Grading 2', 'grading-review') RETURNING id INTO v_ser_gr2;
                              UPDATE public.assignments SET grading_rubric_id = v_ser_gr2 WHERE id = v_ser_a2;
                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending)
                              VALUES (991101, v_ser_a2, pg_temp.p(11), 'org/ser2', 'ser2', 1, 1, true, false)
                              RETURNING id INTO v_ser_sub2;

                              PERFORM pg_temp.ok(
                                NOT EXISTS (
                                  SELECT 1 FROM pg_locks
                                  WHERE pid = pg_backend_pid()
                                    AND locktype = 'advisory'
                                    AND classid = v_lock_classid
                                    AND objid = (v_ser_a2 % 2147483647)::oid
                                ),
                                'setup for bulk_assign_reviews does not pre-acquire pawtograder_auto_assign_reviews lock'
                              );

                              SELECT user_id::text INTO v_inst_uid
                              FROM public.user_roles
                              WHERE class_id = 991101 AND role = 'instructor' AND disabled = false
                              LIMIT 1;
                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                              v_bulk_res := public.bulk_assign_reviews(
                                991101,
                                v_ser_a2,
                                v_ser_gr2,
                                jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_ser_sub2)),
                                now() + interval '3 days'
                              );
                              PERFORM set_config('request.jwt.claim.sub', '', true);
                              PERFORM pg_temp.ok(
                                (v_bulk_res->>'success')::boolean = true
                                AND EXISTS (
                                  SELECT 1 FROM pg_locks
                                  WHERE pid = pg_backend_pid()
                                    AND locktype = 'advisory'
                                    AND classid = v_lock_classid
                                    AND objid = (v_ser_a2 % 2147483647)::oid
                                    AND mode = 'ShareLock'
                                ),
                                'bulk_assign_reviews succeeds and acquires pawtograder_auto_assign_reviews ShareLock'
                              );
                            END;

                            -- 29) Adding a conflicted student to a group after auto-assignment
                            --     removes an unstarted conflicted auto-assigned review (without
                            --     tombstoning) so the next sweep reassigns to a conflict-free
                            --     grader, while preserving a started/commented review and flagging
                            --     it in get_assignment_auto_assign_coverage.
                            DECLARE
                              v_gc_srs bigint;
                              v_gc_a bigint;
                              v_gc_r bigint;
                              v_gc_rp bigint;
                              v_gc_rc bigint;
                              v_gc_g1 bigint;
                              v_gc_g2 bigint;
                              v_gc_s1 bigint;
                              v_gc_s2 bigint;
                              v_gc_stu4_priv uuid := gen_random_uuid();
                              v_gc_stu4_pub uuid := gen_random_uuid();
                              v_gc_assignee1 uuid;
                              v_gc_assignee2 uuid;
                              v_gc_sr2 bigint;
                              v_gc_new_assignee1 uuid;
                              v_gc_cov jsonb;
                              v_inst_uid text;
                            BEGIN
                              INSERT INTO public.profiles (id, class_id, is_private_profile, name)
                              VALUES (v_gc_stu4_priv, 991101, true, 'gc-stu4-priv'),
                                     (v_gc_stu4_pub, 991101, false, 'gc-stu4-pub');
                              INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
                              VALUES (pg_temp.u('outsider'), 991101, 'student', v_gc_stu4_priv, v_gc_stu4_pub, false);

                              INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_gc_srs;

                              INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups)
                              VALUES (991101, 'Group Conflict Recheck', 'group-conflict-recheck', now() - interval '2 days', now() - interval '10 days', 'groups', v_gc_srs, true, false)
                              RETURNING id INTO v_gc_a;

                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991101, v_gc_a, 'GC Grading', 'grading-review') RETURNING id INTO v_gc_r;
                              INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                              VALUES (991101, v_gc_a, v_gc_r, 'P1', 1) RETURNING id INTO v_gc_rp;
                              INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                              VALUES (991101, v_gc_a, v_gc_r, v_gc_rp, 'C1', 1, 10, true) RETURNING id INTO v_gc_rc;
                              INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_required, is_comment_required)
                              VALUES (991101, v_gc_a, v_gc_r, v_gc_rc, 'K1', 1, 10, false, false, false);
                              UPDATE public.assignments SET grading_rubric_id = v_gc_r WHERE id = v_gc_a;

                              INSERT INTO public.assignment_grading_policies (assignment_id, class_id, enabled, assignee_pool, review_due_hours)
                              VALUES (v_gc_a, 991101, true, 'graders', 72)
                              ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, profile_id = NULL, assignee_pool = 'graders', review_due_hours = 72;

                              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                              VALUES (991101, v_gc_a, 'GC Group 1') RETURNING id INTO v_gc_g1;
                              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                              VALUES (991101, v_gc_a, 'GC Group 2') RETURNING id INTO v_gc_g2;

                              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                              VALUES (991101, v_gc_a, v_gc_g1, pg_temp.p(11), pg_temp.p(1)),
                                     (991101, v_gc_a, v_gc_g2, pg_temp.p(15), pg_temp.p(1));

                              INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active)
                              VALUES (991101, v_gc_a, v_gc_g1, 'org/gc1', 'gc1', 1, 1, true) RETURNING id INTO v_gc_s1;
                              INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active)
                              VALUES (991101, v_gc_a, v_gc_g2, 'org/gc2', 'gc2', 1, 1, true) RETURNING id INTO v_gc_s2;

                              PERFORM public._auto_assign_reviews_for_assignment(v_gc_a);

                              SELECT assignee_profile_id INTO v_gc_assignee1
                              FROM public.review_assignments
                              WHERE assignment_id = v_gc_a AND submission_id = v_gc_s1 AND rubric_id = v_gc_r;
                              SELECT assignee_profile_id, submission_review_id INTO v_gc_assignee2, v_gc_sr2
                              FROM public.review_assignments
                              WHERE assignment_id = v_gc_a AND submission_id = v_gc_s2 AND rubric_id = v_gc_r;

                              -- Mark group 2's review as started by adding a comment authored by v_gc_assignee2.
                              INSERT INTO public.submission_comments (class_id, submission_id, submission_review_id, author, comment, released, eventually_visible)
                              VALUES (991101, v_gc_s2, v_gc_sr2, v_gc_assignee2, 'Started grading', false, true);

                              -- Add conflicts for student p(9) against v_gc_assignee1 and stu4 against v_gc_assignee2.
                              INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, reason, created_by_profile_id)
                              VALUES (991101, v_gc_assignee1, pg_temp.p(9), 'conflict', pg_temp.p(1)),
                                     (991101, v_gc_assignee2, v_gc_stu4_priv, 'conflict', pg_temp.p(1))
                              ON CONFLICT DO NOTHING;

                              -- Add student p(9) to group 1 (unstarted review) -> must unassign without tombstoning.
                              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                              VALUES (991101, v_gc_a, v_gc_g1, pg_temp.p(9), pg_temp.p(1));

                              PERFORM pg_temp.ok(
                                NOT EXISTS (
                                  SELECT 1 FROM public.review_assignments
                                  WHERE assignment_id = v_gc_a AND submission_id = v_gc_s1 AND rubric_id = v_gc_r
                                )
                                AND NOT EXISTS (
                                  SELECT 1 FROM public.auto_assign_review_tombstones
                                  WHERE submission_id = v_gc_s1 AND rubric_id = v_gc_r
                                ),
                                'adding conflicted member to group unassigns unstarted auto-assigned review without tombstoning'
                              );

                              -- Re-running auto-assign immediately reassigns group 1 to a different conflict-free grader.
                              -- (Make sure the other grader has no conflict with p(9) if v_gc_assignee1 was g2.)
                              DELETE FROM public.grading_conflicts
                              WHERE class_id = 991101 AND student_profile_id = pg_temp.p(9) AND grader_profile_id <> v_gc_assignee1;
                              PERFORM public._auto_assign_reviews_for_assignment(v_gc_a);
                              SELECT assignee_profile_id INTO v_gc_new_assignee1
                              FROM public.review_assignments
                              WHERE assignment_id = v_gc_a AND submission_id = v_gc_s1 AND rubric_id = v_gc_r;
                              PERFORM pg_temp.ok(
                                v_gc_new_assignee1 IS NOT NULL AND v_gc_new_assignee1 <> v_gc_assignee1,
                                'next auto-assign sweep reassigns conflicted group submission to a conflict-free grader'
                              );

                              -- Add stu4 to group 2 (started review) -> preserves review & flags in coverage.
                              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                              VALUES (991101, v_gc_a, v_gc_g2, v_gc_stu4_priv, pg_temp.p(1));

                              SELECT user_id::text INTO v_inst_uid
                              FROM public.user_roles
                              WHERE class_id = 991101 AND role = 'instructor' AND disabled = false
                              LIMIT 1;
                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                              v_gc_cov := public.get_assignment_auto_assign_coverage(v_gc_a);
                              PERFORM set_config('request.jwt.claim.sub', '', true);
                              PERFORM pg_temp.ok(
                                EXISTS (
                                  SELECT 1 FROM public.review_assignments
                                  WHERE assignment_id = v_gc_a AND submission_id = v_gc_s2 AND rubric_id = v_gc_r
                                    AND assignee_profile_id = v_gc_assignee2
                                )
                                AND (v_gc_cov->>'disabled_grader_review_count')::integer >= 1,
                                'started auto-assigned review is preserved on group conflict and flagged in coverage'
                              );

                              -- Conflicted grader must also be excluded from grading reminder digests & summary.
                              UPDATE public.review_assignments
                              SET due_date = now() - interval '2 hours'
                              WHERE assignment_id = v_gc_a AND submission_id = v_gc_s2 AND rubric_id = v_gc_r;
                              INSERT INTO public.course_grading_reminder_settings (class_id, upcoming_enabled, overdue_enabled, overdue_grace_hours, overdue_interval_hours)
                              VALUES (991101, true, true, 0, 24)
                              ON CONFLICT (class_id) DO UPDATE SET upcoming_enabled = true, overdue_enabled = true, overdue_grace_hours = 0;
                              DELETE FROM public.course_grading_reminder_throttle WHERE class_id = 991101;
                              DECLARE
                                v_gc_rem_before integer;
                                v_gc_rem_after integer;
                              BEGIN
                                SELECT COUNT(*) INTO v_gc_rem_before
                                FROM public.emails
                                WHERE class_id = 991101 AND body LIKE '%Group Conflict Recheck%';
                                PERFORM public.process_course_grading_reminders(991101);
                                SELECT COUNT(*) INTO v_gc_rem_after
                                FROM public.emails
                                WHERE class_id = 991101 AND body LIKE '%Group Conflict Recheck%';
                                PERFORM pg_temp.ok(
                                  v_gc_rem_after = v_gc_rem_before,
                                  'conflicted grader is excluded from grading reminder digests'
                                );
                              END;
                            END;

                            -- 30) bulk_assign_reviews reconciles an unstarted whole-rubric auto-assigned
                            --     review into the manual draft (preventing duplicate whole-rubric reviews)
                            --     while preserving intentional part-based assignments.
                            DECLARE
                              v_rec_srs bigint;
                              v_rec_a bigint;
                              v_rec_r bigint;
                              v_rec_rp1 bigint;
                              v_rec_rp2 bigint;
                              v_rec_rc1 bigint;
                              v_rec_s1 bigint;
                              v_rec_s2 bigint;
                              v_rec_auto_g1 uuid;
                              v_rec_other_g1 uuid;
                              v_rec_auto_g2 uuid;
                              v_rec_other_g2 uuid;
                              v_rec_res jsonb;
                              v_inst_uid text;
                            BEGIN
                              INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_rec_srs;

                              INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups)
                              VALUES (991101, 'Bulk Reconcile Auto', 'bulk-reconcile-auto', now() - interval '2 days', now() - interval '10 days', 'individual', v_rec_srs, true, false)
                              RETURNING id INTO v_rec_a;

                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                              VALUES (991101, v_rec_a, 'Rec Grading', 'grading-review') RETURNING id INTO v_rec_r;
                              INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                              VALUES (991101, v_rec_a, v_rec_r, 'Part A', 1) RETURNING id INTO v_rec_rp1;
                              INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                              VALUES (991101, v_rec_a, v_rec_r, 'Part B', 2) RETURNING id INTO v_rec_rp2;
                              INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                              VALUES (991101, v_rec_a, v_rec_r, v_rec_rp1, 'C1', 1, 10, true) RETURNING id INTO v_rec_rc1;
                              INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_required, is_comment_required)
                              VALUES (991101, v_rec_a, v_rec_r, v_rec_rc1, 'K1', 1, 10, false, false, false);
                              UPDATE public.assignments SET grading_rubric_id = v_rec_r WHERE id = v_rec_a;

                              INSERT INTO public.assignment_grading_policies (assignment_id, class_id, enabled, assignee_pool, review_due_hours)
                              VALUES (v_rec_a, 991101, true, 'graders', 72)
                              ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, profile_id = NULL, assignee_pool = 'graders', review_due_hours = 72;

                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                              VALUES (991101, v_rec_a, pg_temp.p(11), 'org/rec1', 'rec1', 1, 1, true) RETURNING id INTO v_rec_s1;
                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                              VALUES (991101, v_rec_a, pg_temp.p(15), 'org/rec2', 'rec2', 1, 1, true) RETURNING id INTO v_rec_s2;

                              PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                              SELECT assignee_profile_id INTO v_rec_auto_g1
                              FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s1 AND rubric_id = v_rec_r;
                              SELECT assignee_profile_id INTO v_rec_auto_g2
                              FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s2 AND rubric_id = v_rec_r;

                              v_rec_other_g1 := CASE WHEN v_rec_auto_g1 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;
                              v_rec_other_g2 := CASE WHEN v_rec_auto_g2 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                              SELECT user_id::text INTO v_inst_uid
                              FROM public.user_roles
                              WHERE class_id = 991101 AND role = 'instructor' AND disabled = false
                              LIMIT 1;
                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                              v_rec_res := public.bulk_assign_reviews(
                                991101,
                                v_rec_a,
                                v_rec_r,
                                jsonb_build_array(
                                  jsonb_build_object('assignee_profile_id', v_rec_other_g1, 'submission_id', v_rec_s1),
                                  jsonb_build_object('assignee_profile_id', v_rec_other_g2, 'submission_id', v_rec_s2, 'rubric_part_id', v_rec_rp1)
                                ),
                                now() + interval '4 days'
                              );
                              PERFORM set_config('request.jwt.claim.sub', '', true);

                              PERFORM pg_temp.ok(
                                (v_rec_res->>'success')::boolean = true
                                AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s1 AND rubric_id = v_rec_r) = 1
                                AND EXISTS (
                                  SELECT 1 FROM public.review_assignments
                                  WHERE assignment_id = v_rec_a AND submission_id = v_rec_s1 AND rubric_id = v_rec_r
                                    AND assignee_profile_id = v_rec_other_g1
                                )
                                AND NOT EXISTS (
                                  SELECT 1 FROM public.auto_assigned_review_assignments aara
                                  JOIN public.review_assignments ra ON ra.id = aara.review_assignment_id
                                  WHERE ra.assignment_id = v_rec_a AND ra.submission_id = v_rec_s1 AND ra.rubric_id = v_rec_r
                                ),
                                'bulk_assign_reviews reconciles unstarted whole-rubric auto-assigned review to manual assignee without duplicates'
                              );

                              PERFORM pg_temp.ok(
                                (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s2 AND rubric_id = v_rec_r) = 2,
                                'bulk_assign_reviews preserves part-based manual assignment alongside existing review'
                              );

                              -- Atomic save_manual_review_assignment (AssignReviewModal) tests:
                              -- (a) Whole-rubric create replaces an unstarted auto-assigned review without duplicates/tombstones;
                              -- (b) Part-based create preserves an existing auto-assigned review untouched;
                              -- (c) Direct manual reassignment clears auto_assigned_review_assignments ownership;
                              -- (d) Manual whole-rubric retarget reconciles an unstarted auto-assigned review on target;
                              -- (e) bulk_assign_reviews with [A, B] and [B, A] preserves both explicitly requested graders.
                              DECLARE
                                v_rec_s3 bigint;
                                v_rec_s4 bigint;
                                v_rec_s5 bigint;
                                v_rec_s6 bigint;
                                v_rec_s7 bigint;
                                v_rec_auto3 uuid;
                                v_rec_other3 uuid;
                                v_rec_auto4 uuid;
                                v_rec_other4 uuid;
                                v_rec_auto5 uuid;
                                v_rec_other5 uuid;
                                v_rec_auto6 uuid;
                                v_rec_other6 uuid;
                                v_rec_auto7 uuid;
                                v_rec_other7 uuid;
                                v_rec_ra3 bigint;
                                v_rec_ra6 bigint;
                                v_rec_ra7 bigint;
                                v_rec_sr7 bigint;
                                v_rec_res_ab jsonb;
                                v_rec_res_ba jsonb;
                              BEGIN
                                DELETE FROM public.grading_conflicts WHERE class_id = 991101 AND student_profile_id = pg_temp.p(9);
                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                VALUES (991101, v_rec_a, pg_temp.p(9), 'org/rec3', 'rec3', 1, 1, true) RETURNING id INTO v_rec_s3;
                                PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                SELECT assignee_profile_id INTO v_rec_auto3
                                FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s3 AND rubric_id = v_rec_r;
                                v_rec_other3 := CASE WHEN v_rec_auto3 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                -- (a) Whole-rubric save_manual_review_assignment replaces unstarted auto-assigned review.
                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                v_rec_ra3 := public.save_manual_review_assignment(
                                  991101, v_rec_a, v_rec_s3, v_rec_r, v_rec_other3, now() + interval '5 days', '{}'::bigint[]
                                );
                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                PERFORM pg_temp.ok(
                                  v_rec_ra3 IS NOT NULL
                                  AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s3 AND rubric_id = v_rec_r) = 1
                                  AND EXISTS (
                                    SELECT 1 FROM public.review_assignments
                                    WHERE id = v_rec_ra3 AND assignee_profile_id = v_rec_other3
                                  )
                                  AND NOT EXISTS (
                                    SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_rec_ra3
                                  )
                                  AND NOT EXISTS (
                                    SELECT 1 FROM public.auto_assign_review_tombstones
                                    WHERE submission_id = v_rec_s3 AND rubric_id = v_rec_r
                                  ),
                                  'whole-rubric save_manual_review_assignment replaces unstarted auto-assigned review without duplicates or tombstoning'
                                );

                                -- (b) Part-based save_manual_review_assignment preserves existing auto-assigned review.
                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                VALUES (991101, v_rec_a, pg_temp.p(11), 'org/rec6', 'rec6', 2, 1, true) RETURNING id INTO v_rec_s6;
                                DELETE FROM public.review_assignments
                                WHERE assignment_id = v_rec_a
                                  AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(11));
                                DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_rec_s6;
                                PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                SELECT assignee_profile_id INTO v_rec_auto6
                                FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s6 AND rubric_id = v_rec_r;
                                v_rec_other6 := CASE WHEN v_rec_auto6 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                v_rec_ra6 := public.save_manual_review_assignment(
                                  991101, v_rec_a, v_rec_s6, v_rec_r, v_rec_other6, now() + interval '5 days', ARRAY[v_rec_rp1]
                                );
                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                PERFORM pg_temp.ok(
                                  (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s6 AND rubric_id = v_rec_r) = 2
                                  AND EXISTS (
                                    SELECT 1 FROM public.review_assignment_rubric_parts
                                    WHERE review_assignment_id = v_rec_ra6 AND rubric_part_id = v_rec_rp1
                                  ),
                                  'part-based save_manual_review_assignment preserves existing auto-assigned review and attaches selected part'
                                );

                                -- (c) Manual assignee UPDATE clears auto_assigned_review_assignments ownership,
                                -- and (d) manual whole-rubric retarget reconciles an unstarted auto-assigned review on target.
                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                VALUES (991101, v_rec_a, pg_temp.p(15), 'org/rec7', 'rec7', 3, 1, true) RETURNING id INTO v_rec_s7;
                                DELETE FROM public.review_assignments
                                WHERE assignment_id = v_rec_a
                                  AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(15));
                                DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_rec_s7;
                                PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                SELECT id, assignee_profile_id, submission_review_id INTO v_rec_ra7, v_rec_auto7, v_rec_sr7
                                FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s7 AND rubric_id = v_rec_r;
                                v_rec_other7 := CASE WHEN v_rec_auto7 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                -- Direct manual reassignment rejects conflicted/disabled grader (EditReviewAssignmentModal path)
                                -- and clears automation marker on valid reassignment:
                                DECLARE
                                  v_dir_conf_rejected boolean := false;
                                BEGIN
                                  INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, reason, created_by_profile_id)
                                  VALUES (991101, v_rec_other7, pg_temp.p(15), 'direct edit conflict', pg_temp.p(1))
                                  ON CONFLICT DO NOTHING;
                                  BEGIN
                                    UPDATE public.review_assignments SET assignee_profile_id = v_rec_other7 WHERE id = v_rec_ra7;
                                  EXCEPTION WHEN check_violation THEN
                                    v_dir_conf_rejected := true;
                                  END;
                                  DELETE FROM public.grading_conflicts WHERE class_id = 991101 AND grader_profile_id = v_rec_other7 AND student_profile_id = pg_temp.p(15);
                                  PERFORM pg_temp.ok(
                                    v_dir_conf_rejected = true
                                    AND EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_rec_ra7),
                                    'direct manual reassignment rejects conflicted grader and preserves automation marker'
                                  );
                                END;

                                UPDATE public.review_assignments SET assignee_profile_id = v_rec_other7 WHERE id = v_rec_ra7;
                                PERFORM pg_temp.ok(
                                  NOT EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_rec_ra7),
                                  'direct manual reassignment clears auto_assigned_review_assignments ownership'
                                );

                                -- Re-seed an unstarted auto-assigned review on v_rec_s7, then manually retarget v_rec_ra3 onto v_rec_s7:
                                DELETE FROM public.review_assignments WHERE id = v_rec_ra7;
                                DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_rec_s7;
                                PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);
                                SELECT assignee_profile_id INTO v_rec_auto7
                                FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s7 AND rubric_id = v_rec_r;
                                v_rec_other7 := CASE WHEN v_rec_auto7 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                UPDATE public.review_assignments
                                SET assignee_profile_id = v_rec_other7, submission_id = v_rec_s7, submission_review_id = v_rec_sr7
                                WHERE id = v_rec_ra3;
                                PERFORM pg_temp.ok(
                                  (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s7 AND rubric_id = v_rec_r) = 1
                                  AND EXISTS (
                                    SELECT 1 FROM public.review_assignments
                                    WHERE id = v_rec_ra3 AND submission_id = v_rec_s7 AND assignee_profile_id = v_rec_other7
                                  ),
                                  'manual whole-rubric retarget reconciles unstarted auto-assigned review on target submission'
                                );

                                -- (e) Order-independent bulk manifest preserving both [A, B] and [B, A].
                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                VALUES (991101, v_rec_a, pg_temp.p(11), 'org/rec4', 'rec4', 2, 1, true) RETURNING id INTO v_rec_s4;
                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                VALUES (991101, v_rec_a, pg_temp.p(15), 'org/rec5', 'rec5', 2, 1, true) RETURNING id INTO v_rec_s5;
                                DELETE FROM public.review_assignments
                                WHERE assignment_id = v_rec_a
                                  AND submission_id IN (
                                    SELECT id FROM public.submissions
                                    WHERE assignment_id = v_rec_a AND profile_id IN (pg_temp.p(11), pg_temp.p(15))
                                  );
                                DELETE FROM public.auto_assign_review_tombstones WHERE submission_id IN (v_rec_s4, v_rec_s5);
                                PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                SELECT assignee_profile_id INTO v_rec_auto4 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s4 AND rubric_id = v_rec_r;
                                SELECT assignee_profile_id INTO v_rec_auto5 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s5 AND rubric_id = v_rec_r;
                                v_rec_other4 := CASE WHEN v_rec_auto4 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;
                                v_rec_other5 := CASE WHEN v_rec_auto5 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                v_rec_res_ab := public.bulk_assign_reviews(
                                  991101, v_rec_a, v_rec_r,
                                  jsonb_build_array(
                                    jsonb_build_object('assignee_profile_id', v_rec_auto4, 'submission_id', v_rec_s4),
                                    jsonb_build_object('assignee_profile_id', v_rec_other4, 'submission_id', v_rec_s4)
                                  ),
                                  now() + interval '6 days'
                                );
                                v_rec_res_ba := public.bulk_assign_reviews(
                                  991101, v_rec_a, v_rec_r,
                                  jsonb_build_array(
                                    jsonb_build_object('assignee_profile_id', v_rec_other5, 'submission_id', v_rec_s5),
                                    jsonb_build_object('assignee_profile_id', v_rec_auto5, 'submission_id', v_rec_s5)
                                  ),
                                  now() + interval '6 days'
                                );
                                PERFORM set_config('request.jwt.claim.sub', '', true);

                                PERFORM pg_temp.ok(
                                  (v_rec_res_ab->>'success')::boolean = true
                                  AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s4 AND rubric_id = v_rec_r) = 2
                                  AND (v_rec_res_ba->>'success')::boolean = true
                                  AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s5 AND rubric_id = v_rec_r) = 2,
                                  'bulk_assign_reviews preserves both explicitly requested graders regardless of manifest order'
                                );

                                -- (f) save_manual_review_assignment with the SAME grader who already has an unstarted
                                --     auto-assigned review adopts it cleanly instead of failing with unique violation,
                                --     AND bulk_assign_reviews refuses to silently narrow an automated whole-rubric
                                --     review into a single part when other rubric parts would be left uncovered.
                                DECLARE
                                  v_rec_s8 bigint;
                                  v_rec_auto8 uuid;
                                  v_rec_ra8_orig bigint;
                                  v_rec_ra8_adopted bigint;
                                  v_rec_s9 bigint;
                                  v_rec_auto9 uuid;
                                  v_rec_narrow_res jsonb;
                                  v_rec_split_res jsonb;
                                  v_rec_other9 uuid;
                                BEGIN
                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                  VALUES (991101, v_rec_a, pg_temp.p(11), 'org/rec8', 'rec8', 3, 1, true) RETURNING id INTO v_rec_s8;
                                  DELETE FROM public.review_assignments
                                  WHERE assignment_id = v_rec_a
                                    AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(11));
                                  DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_rec_s8;
                                  PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                  SELECT id, assignee_profile_id INTO v_rec_ra8_orig, v_rec_auto8
                                  FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s8 AND rubric_id = v_rec_r;

                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                  v_rec_ra8_adopted := public.save_manual_review_assignment(
                                    991101, v_rec_a, v_rec_s8, v_rec_r, v_rec_auto8, now() + interval '8 days', '{}'::bigint[]
                                  );
                                  PERFORM set_config('request.jwt.claim.sub', '', true);
                                  PERFORM pg_temp.ok(
                                    v_rec_ra8_adopted = v_rec_ra8_orig
                                    AND NOT EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_rec_ra8_adopted),
                                    'save_manual_review_assignment adopts matching unstarted auto-assigned review for same grader cleanly'
                                  );

                                  -- Bulk part-only draft for same grader with Part B uncovered must fail cleanly (not narrow).
                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                  VALUES (991101, v_rec_a, pg_temp.p(15), 'org/rec9', 'rec9', 3, 1, true) RETURNING id INTO v_rec_s9;
                                  DELETE FROM public.review_assignments
                                  WHERE assignment_id = v_rec_a
                                    AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(15));
                                  DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_rec_s9;
                                  PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                  SELECT assignee_profile_id INTO v_rec_auto9
                                  FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s9 AND rubric_id = v_rec_r;
                                  v_rec_other9 := CASE WHEN v_rec_auto9 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                  v_rec_narrow_res := public.bulk_assign_reviews(
                                    991101, v_rec_a, v_rec_r,
                                    jsonb_build_array(jsonb_build_object('assignee_profile_id', v_rec_auto9, 'submission_id', v_rec_s9, 'rubric_part_id', v_rec_rp1)),
                                    now() + interval '5 days'
                                  );
                                  -- Full-part split covering both Part A and Part B succeeds cleanly.
                                  v_rec_split_res := public.bulk_assign_reviews(
                                    991101, v_rec_a, v_rec_r,
                                    jsonb_build_array(
                                      jsonb_build_object('assignee_profile_id', v_rec_auto9, 'submission_id', v_rec_s9, 'rubric_part_id', v_rec_rp1),
                                      jsonb_build_object('assignee_profile_id', v_rec_other9, 'submission_id', v_rec_s9, 'rubric_part_id', v_rec_rp2)
                                    ),
                                    now() + interval '5 days'
                                  );
                                  PERFORM set_config('request.jwt.claim.sub', '', true);

                                  PERFORM pg_temp.ok(
                                    (v_rec_narrow_res->>'success')::boolean = false
                                    AND (v_rec_split_res->>'success')::boolean = true
                                    AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rec_s9 AND rubric_id = v_rec_r) = 2,
                                    'bulk_assign_reviews blocks silently narrowing automated whole-rubric review when parts would be uncovered, and allows full split'
                                  );
                                END;

                                -- (g) submission_set_active requires grade_submissions capability for staff override
                                --     (a custom grader role without grade_submissions cannot activate another student's submission).
                                DECLARE
                                  v_obs_uid text;
                                  v_obs_sub bigint;
                                  v_obs_sub_res boolean;
                                BEGIN
                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                  VALUES (991109, v_tgt_a, pg_temp.p(91), 'org/obs-sa', 'obs-sa', 91, 1, false)
                                  RETURNING id INTO v_obs_sub;
                                  SELECT user_id::text INTO v_obs_uid
                                  FROM public.user_roles
                                  WHERE class_id = 991109 AND private_profile_id = pg_temp.p(95)
                                  LIMIT 1;
                                  PERFORM set_config('request.jwt.claim.sub', v_obs_uid, true);
                                  v_obs_sub_res := public.submission_set_active(v_obs_sub);
                                  PERFORM set_config('request.jwt.claim.sub', '', true);
                                  PERFORM pg_temp.ok(
                                    v_obs_sub_res = false,
                                    'submission_set_active rejects custom grader role lacking grade_submissions capability'
                                  );
                                END;

                                -- (h) save_manual_review_assignment rejects disabled / conflicted / self-grading assignees
                                --     without adopting an existing automated review;
                                -- (i) bulk_assign_reviews rejects narrowing A's automated whole-rubric review when B already
                                --     holds Part A and the draft gives B a whole-rubric entry (leaving Part B uncovered);
                                -- (j) editing a profile's review_due_hours (24h -> 168h) does not retroactively stretch
                                --     an existing auto-assigned review's deadline when a 1h student extension is granted.
                                DECLARE
                                  v_chk_s bigint;
                                  v_chk_auto uuid;
                                  v_chk_other uuid;
                                  v_chk_rejected boolean := false;
                                  v_nar_s bigint;
                                  v_nar_sr bigint;
                                  v_nar_auto uuid;
                                  v_nar_other uuid;
                                  v_nar_b_ra bigint;
                                  v_nar_res jsonb;
                                  v_prof_id bigint;
                                  v_prof_srs bigint;
                                  v_prof_a bigint;
                                  v_prof_r bigint;
                                  v_prof_rp bigint;
                                  v_prof_rc bigint;
                                  v_prof_s bigint;
                                  v_prof_ra bigint;
                                  v_prof_due_before timestamptz;
                                  v_prof_due_after timestamptz;
                                BEGIN
                                  -- (h) Conflicted grader rejected by save_manual_review_assignment
                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                  VALUES (991101, v_rec_a, pg_temp.p(11), 'org/chk-elig', 'chk-elig', 4, 1, true) RETURNING id INTO v_chk_s;
                                  DELETE FROM public.review_assignments
                                  WHERE assignment_id = v_rec_a
                                    AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(11));
                                  DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_chk_s;
                                  PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);
                                  SELECT assignee_profile_id INTO v_chk_auto
                                  FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_chk_s AND rubric_id = v_rec_r;
                                  v_chk_other := CASE WHEN v_chk_auto = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                  INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, reason, created_by_profile_id)
                                  VALUES (991101, v_chk_other, pg_temp.p(11), 'test conflict', pg_temp.p(1))
                                  ON CONFLICT DO NOTHING;

                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                  BEGIN
                                    PERFORM public.save_manual_review_assignment(
                                      991101, v_rec_a, v_chk_s, v_rec_r, v_chk_other, now() + interval '4 days', '{}'::bigint[]
                                    );
                                  EXCEPTION WHEN check_violation THEN
                                    v_chk_rejected := true;
                                  END;
                                  PERFORM set_config('request.jwt.claim.sub', '', true);
                                  DELETE FROM public.grading_conflicts WHERE class_id = 991101 AND grader_profile_id = v_chk_other AND student_profile_id = pg_temp.p(11);

                                  PERFORM pg_temp.ok(
                                    v_chk_rejected = true
                                    AND EXISTS (
                                      SELECT 1 FROM public.review_assignments ra
                                      JOIN public.auto_assigned_review_assignments aara ON aara.review_assignment_id = ra.id
                                      WHERE ra.assignment_id = v_rec_a AND ra.submission_id = v_chk_s AND ra.assignee_profile_id = v_chk_auto
                                    ),
                                    'save_manual_review_assignment rejects conflicted grader without adopting automated review'
                                  );

                                  -- (i) Whole-rubric draft for part-restricted B does not satisfy Part B coverage
                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                  VALUES (991101, v_rec_a, pg_temp.p(15), 'org/nar-part', 'nar-part', 4, 1, true) RETURNING id INTO v_nar_s;
                                  DELETE FROM public.review_assignments
                                  WHERE assignment_id = v_rec_a
                                    AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(15));
                                  DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_nar_s;
                                  PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                  SELECT assignee_profile_id, submission_review_id INTO v_nar_auto, v_nar_sr
                                  FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_nar_s AND rubric_id = v_rec_r;
                                  v_nar_other := CASE WHEN v_nar_auto = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                  -- Give B a part-restricted review (Part A only) alongside A's automated whole-rubric review:
                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                  v_nar_b_ra := public.save_manual_review_assignment(
                                    991101, v_rec_a, v_nar_s, v_rec_r, v_nar_other, now() + interval '4 days', ARRAY[v_rec_rp1]
                                  );
                                  -- Now bulk-assign A -> Part A and B -> whole-rubric: B's existing Part-A restriction
                                  -- is promoted to whole-rubric so full rubric coverage is preserved!
                                  v_nar_res := public.bulk_assign_reviews(
                                    991101, v_rec_a, v_rec_r,
                                    jsonb_build_array(
                                      jsonb_build_object('assignee_profile_id', v_nar_auto, 'submission_id', v_nar_s, 'rubric_part_id', v_rec_rp1),
                                      jsonb_build_object('assignee_profile_id', v_nar_other, 'submission_id', v_nar_s)
                                    ),
                                    now() + interval '5 days'
                                  );
                                  PERFORM set_config('request.jwt.claim.sub', '', true);

                                  PERFORM pg_temp.ok(
                                    (v_nar_res->>'success')::boolean = true
                                    AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.review_assignments ra_b
                                      JOIN public.review_assignment_rubric_parts rarp_b
                                        ON rarp_b.review_assignment_id = ra_b.id
                                      WHERE ra_b.assignment_id = v_rec_a
                                        AND ra_b.submission_id = v_nar_s
                                        AND ra_b.rubric_id = v_rec_r
                                        AND ra_b.assignee_profile_id = v_nar_other
                                    ),
                                    'bulk_assign_reviews promotes part-restricted B to whole-rubric and preserves full coverage when narrowing A to Part A'
                                  );

                                  -- (j) Profile edit (24h -> 168h) does not retroactively expand existing auto-assigned review window
                                  INSERT INTO public.course_grading_profiles (class_id, name, is_default, assignee_pool, review_due_hours)
                                  VALUES (991101, 'Stable Window Profile', false, 'graders', 24)
                                  RETURNING id INTO v_prof_id;
                                  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_prof_srs;
                                  INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups)
                                  VALUES (991101, 'Profile Window Test', 'profile-window-test', now() - interval '1 hour', now() - interval '5 days', 'individual', v_prof_srs, true, false)
                                  RETURNING id INTO v_prof_a;
                                  INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                  VALUES (991101, v_prof_a, 'PW Grading', 'grading-review') RETURNING id INTO v_prof_r;
                                  INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                  VALUES (991101, v_prof_a, v_prof_r, 'P1', 1) RETURNING id INTO v_prof_rp;
                                  INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                  VALUES (991101, v_prof_a, v_prof_r, v_prof_rp, 'C1', 1, 10, true) RETURNING id INTO v_prof_rc;
                                  INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_required, is_comment_required)
                                  VALUES (991101, v_prof_a, v_prof_r, v_prof_rc, 'K1', 1, 10, false, false, false);
                                  UPDATE public.assignments SET grading_rubric_id = v_prof_r WHERE id = v_prof_a;

                                  INSERT INTO public.assignment_grading_policies (assignment_id, class_id, enabled, profile_id)
                                  VALUES (v_prof_a, 991101, true, v_prof_id)
                                  ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, profile_id = v_prof_id;

                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
                                  VALUES (991101, v_prof_a, pg_temp.p(11), 'org/pw1', 'pw1', 1, 1, true, now() - interval '2 hours')
                                  RETURNING id INTO v_prof_s;

                                  PERFORM public._auto_assign_reviews_for_assignment(v_prof_a);
                                  SELECT id, due_date INTO v_prof_ra, v_prof_due_before
                                  FROM public.review_assignments WHERE assignment_id = v_prof_a AND submission_id = v_prof_s AND rubric_id = v_prof_r;

                                  -- Edit profile from 24h to 168h, then grant a 2-hour extension to the student:
                                  UPDATE public.course_grading_profiles SET review_due_hours = 168 WHERE id = v_prof_id;
                                  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed)
                                  VALUES (991101, v_prof_a, pg_temp.p(11), pg_temp.p(1), 2, 0, 0);

                                  SELECT due_date INTO v_prof_due_after FROM public.review_assignments WHERE id = v_prof_ra;
                                  PERFORM pg_temp.ok(
                                    v_prof_due_after < v_prof_due_before + interval '4 hours',
                                    'editing profile review_due_hours (24h -> 168h) preserves original 24h grading window on subsequent extension'
                                  );

                                  -- (k) bulk_assign_reviews rejects transferring automated review to a conflicted grader,
                                  --     rejects order-independent [A: whole, A: Part A] narrowing when Part B is uncovered,
                                  --     AND deferred ingestion completion still applies stored review_due_hours even after
                                  --     the assignment's auto-assignment policy is disabled.
                                  DECLARE
                                    v_k_res_conf jsonb;
                                    v_k_res_wa jsonb;
                                    v_k_pend_s bigint;
                                    v_k_due_after_pend timestamptz;
                                  BEGIN
                                    INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, reason, created_by_profile_id)
                                    VALUES (991101, v_chk_other, pg_temp.p(11), 'bulk conflict', pg_temp.p(1))
                                    ON CONFLICT DO NOTHING;

                                    PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                    v_k_res_conf := public.bulk_assign_reviews(
                                      991101, v_rec_a, v_rec_r,
                                      jsonb_build_array(jsonb_build_object('assignee_profile_id', v_chk_other, 'submission_id', v_chk_s)),
                                      now() + interval '5 days'
                                    );
                                    v_k_res_wa := public.bulk_assign_reviews(
                                      991101, v_rec_a, v_rec_r,
                                      jsonb_build_array(
                                        jsonb_build_object('assignee_profile_id', v_chk_auto, 'submission_id', v_chk_s),
                                        jsonb_build_object('assignee_profile_id', v_chk_auto, 'submission_id', v_chk_s, 'rubric_part_id', v_rec_rp1)
                                      ),
                                      now() + interval '5 days'
                                    );
                                    PERFORM set_config('request.jwt.claim.sub', '', true);
                                    DELETE FROM public.grading_conflicts WHERE class_id = 991101 AND grader_profile_id = v_chk_other AND student_profile_id = pg_temp.p(11);

                                    PERFORM pg_temp.ok(
                                      (v_k_res_conf->>'success')::boolean = false
                                      AND (v_k_res_wa->>'success')::boolean = false,
                                      'bulk_assign_reviews rejects conflicted transfer and rejects [A: whole, A: Part A] narrowing'
                                    );

                                    -- Disable policy on v_prof_a, move review onto a pending resubmission, then complete ingestion:
                                    UPDATE public.assignment_grading_policies SET enabled = false WHERE assignment_id = v_prof_a;
                                    UPDATE public.review_assignments SET due_date = now() + interval '1 hour' WHERE id = v_prof_ra;
                                    -- Re-attach automation marker because direct top-level due_date UPDATE clears it by design.
                                    INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id, review_due_hours)
                                    VALUES (v_prof_ra, 991101, 24)
                                    ON CONFLICT DO NOTHING;
                                    INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending, created_at)
                                    VALUES (991101, v_prof_a, pg_temp.p(11), 'org/pw2', 'pw2', 2, 1, true, true, now())
                                    RETURNING id INTO v_k_pend_s;
                                    -- Simulate commit of the pending-insert transaction so the deferred deactivation
                                    -- trigger moves v_prof_ra onto v_k_pend_s while ingestion_pending = true.
                                    UPDATE public.review_assignments
                                    SET submission_id = v_k_pend_s,
                                        submission_review_id = (
                                          SELECT id FROM public.submission_reviews
                                          WHERE submission_id = v_k_pend_s AND rubric_id = v_prof_r
                                        )
                                    WHERE id = v_prof_ra;
                                    UPDATE public.submissions SET ingestion_pending = false WHERE id = v_k_pend_s;
                                    SELECT due_date INTO v_k_due_after_pend FROM public.review_assignments WHERE id = v_prof_ra;
                                    PERFORM pg_temp.ok(
                                      v_k_due_after_pend >= now() + interval '23 hours',
                                      'deferred ingestion completion still applies stored review_due_hours even when auto-assign policy is disabled'
                                    );

                                    -- (l) Splitting an automated review fails when the second grader has a conflict
                                    --     (preserving A's whole-rubric review), AND mixed manifest [B: whole, B: Part A]
                                    --     does not steal A's whole-rubric review in either order.
                                    DECLARE
                                      v_l_split_conf jsonb;
                                      v_l_mix_wb jsonb;
                                      v_l_mix_bw jsonb;
                                      v_l_s_mix1 bigint;
                                      v_l_s_mix2 bigint;
                                      v_l_auto1 uuid;
                                      v_l_other1 uuid;
                                      v_l_auto2 uuid;
                                      v_l_other2 uuid;
                                    BEGIN
                                      INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, reason, created_by_profile_id)
                                      VALUES (991101, v_chk_other, pg_temp.p(11), 'split conflict', pg_temp.p(1))
                                      ON CONFLICT DO NOTHING;

                                      PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                      v_l_split_conf := public.bulk_assign_reviews(
                                        991101, v_rec_a, v_rec_r,
                                        jsonb_build_array(
                                          jsonb_build_object('assignee_profile_id', v_chk_auto, 'submission_id', v_chk_s, 'rubric_part_id', v_rec_rp1),
                                          jsonb_build_object('assignee_profile_id', v_chk_other, 'submission_id', v_chk_s, 'rubric_part_id', (SELECT id FROM public.rubric_parts WHERE rubric_id = v_rec_r AND name = 'Part B' LIMIT 1))
                                        ),
                                        now() + interval '5 days'
                                      );
                                      PERFORM set_config('request.jwt.claim.sub', '', true);
                                      DELETE FROM public.grading_conflicts WHERE class_id = 991101 AND grader_profile_id = v_chk_other AND student_profile_id = pg_temp.p(11);

                                      PERFORM pg_temp.ok(
                                        (v_l_split_conf->>'success')::boolean = false
                                        AND NOT EXISTS (
                                          SELECT 1 FROM public.review_assignment_rubric_parts rarp
                                          JOIN public.review_assignments ra ON ra.id = rarp.review_assignment_id
                                          WHERE ra.submission_id = v_chk_s AND ra.rubric_id = v_rec_r
                                        ),
                                        'bulk_assign_reviews rejects split when second grader has conflict and leaves automated review whole-rubric'
                                      );

                                      INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                      VALUES (991101, v_rec_a, pg_temp.p(11), 'org/mix1', 'mix1', 5, 1, true) RETURNING id INTO v_l_s_mix1;
                                      INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                      VALUES (991101, v_rec_a, pg_temp.p(15), 'org/mix2', 'mix2', 5, 1, true) RETURNING id INTO v_l_s_mix2;
                                      DELETE FROM public.review_assignments
                                      WHERE assignment_id = v_rec_a
                                        AND submission_id IN (
                                          SELECT id FROM public.submissions
                                          WHERE assignment_id = v_rec_a AND profile_id IN (pg_temp.p(11), pg_temp.p(15))
                                        );
                                      DELETE FROM public.auto_assign_review_tombstones WHERE submission_id IN (v_l_s_mix1, v_l_s_mix2);
                                      PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                      SELECT assignee_profile_id INTO v_l_auto1 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_l_s_mix1 AND rubric_id = v_rec_r;
                                      SELECT assignee_profile_id INTO v_l_auto2 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_l_s_mix2 AND rubric_id = v_rec_r;
                                      v_l_other1 := CASE WHEN v_l_auto1 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;
                                      v_l_other2 := CASE WHEN v_l_auto2 = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                      PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                      v_l_mix_wb := public.bulk_assign_reviews(
                                        991101, v_rec_a, v_rec_r,
                                        jsonb_build_array(
                                          jsonb_build_object('assignee_profile_id', v_l_other1, 'submission_id', v_l_s_mix1),
                                          jsonb_build_object('assignee_profile_id', v_l_other1, 'submission_id', v_l_s_mix1, 'rubric_part_id', v_rec_rp1)
                                        ),
                                        now() + interval '5 days'
                                      );
                                      v_l_mix_bw := public.bulk_assign_reviews(
                                        991101, v_rec_a, v_rec_r,
                                        jsonb_build_array(
                                          jsonb_build_object('assignee_profile_id', v_l_other2, 'submission_id', v_l_s_mix2, 'rubric_part_id', v_rec_rp1),
                                          jsonb_build_object('assignee_profile_id', v_l_other2, 'submission_id', v_l_s_mix2)
                                        ),
                                        now() + interval '5 days'
                                      );
                                      PERFORM set_config('request.jwt.claim.sub', '', true);

                                      PERFORM pg_temp.ok(
                                        (v_l_mix_wb->>'success')::boolean = true
                                        AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_l_s_mix1 AND rubric_id = v_rec_r) = 2
                                        AND (v_l_mix_bw->>'success')::boolean = true
                                        AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_l_s_mix2 AND rubric_id = v_rec_r) = 2,
                                        'mixed [B: whole, B: Part A] and [B: Part A, B: whole] both preserve A whole-rubric coverage order-independently'
                                      );

                                      -- Disabling auto-assignment and deleting the linked grading profile must still allow
                                      -- subsequent student extensions and assignment deadline extensions to push existing
                                      -- automated review due_dates forward using stored auto_assigned_review_assignments.review_due_hours,
                                      -- while manually editing review_assignments.due_date clears automation ownership so
                                      -- later extensions do NOT overwrite the manually chosen deadline.
                                      DECLARE
                                        v_dis_ra_id bigint;
                                        v_dis_due_before timestamptz;
                                        v_dis_due_after_ext timestamptz;
                                        v_dis_due_after_assign timestamptz;
                                        v_dis_manual_due timestamptz := now() + interval '18 hours';
                                        v_dis_due_after_manual_ext timestamptz;
                                        v_dis_marker_after_manual integer;
                                      BEGIN
                                        UPDATE public.assignment_grading_policies
                                        SET enabled = false
                                        WHERE assignment_id = v_rec_a;

                                        SELECT ra.id, ra.due_date
                                        INTO v_dis_ra_id, v_dis_due_before
                                        FROM public.review_assignments ra
                                        JOIN public.auto_assigned_review_assignments aara
                                          ON aara.review_assignment_id = ra.id
                                        WHERE ra.assignment_id = v_rec_a
                                          AND ra.submission_id = v_l_s_mix1
                                          AND ra.rubric_id = v_rec_r
                                        LIMIT 1;

                                        -- Student due-date extension while policy is disabled still extends automated review
                                        INSERT INTO public.assignment_due_date_exceptions (
                                          assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note
                                        ) VALUES (
                                          v_rec_a, 991101, pg_temp.p(11), pg_temp.p(1), 240, 0, 0, 'Extension after disable'
                                        );

                                        SELECT due_date INTO v_dis_due_after_ext
                                        FROM public.review_assignments
                                        WHERE id = v_dis_ra_id;

                                        PERFORM pg_temp.ok(
                                          v_dis_due_after_ext > v_dis_due_before,
                                          'student extension still pushes existing automated review due_date forward after disabling policy'
                                        );

                                        -- Assignment base due_date move forward while policy is disabled also extends automated review
                                        UPDATE public.assignments
                                        SET due_date = now() + interval '30 days'
                                        WHERE id = v_rec_a;

                                        SELECT due_date INTO v_dis_due_after_assign
                                        FROM public.review_assignments
                                        WHERE id = v_dis_ra_id;

                                        PERFORM pg_temp.ok(
                                          v_dis_due_after_assign > v_dis_due_after_ext,
                                          'assignment due_date extension still pushes existing automated review due_date forward after disabling policy'
                                        );

                                        -- Direct manual due_date edit clears auto_assigned_review_assignments so later extensions
                                        -- cannot overwrite the manually chosen deadline
                                        UPDATE public.review_assignments
                                        SET due_date = v_dis_manual_due
                                        WHERE id = v_dis_ra_id;

                                        SELECT COUNT(*) INTO v_dis_marker_after_manual
                                        FROM public.auto_assigned_review_assignments
                                        WHERE review_assignment_id = v_dis_ra_id;

                                        INSERT INTO public.assignment_due_date_exceptions (
                                          assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note
                                        ) VALUES (
                                          v_rec_a, 991101, pg_temp.p(11), pg_temp.p(1), 480, 0, 0, 'Extension after manual due_date edit'
                                        );

                                        SELECT due_date INTO v_dis_due_after_manual_ext
                                        FROM public.review_assignments
                                        WHERE id = v_dis_ra_id;

                                        PERFORM pg_temp.ok(
                                          v_dis_marker_after_manual = 0
                                          AND v_dis_due_after_manual_ext = v_dis_manual_due,
                                          'manual due_date edit clears automation ownership so later extensions preserve manually chosen deadline'
                                        );

                                        -- save_manual_review_assignment and bulk_assign_reviews must reject inactive submissions,
                                        -- and save_manual_review_assignment must reject narrowing an automated whole-rubric review
                                        -- when remaining rubric parts would be left uncovered (while allowing it once another
                                        -- grader covers the remaining parts).
                                        DECLARE
                                          v_inact_s bigint;
                                          v_act_s bigint;
                                          v_narrow_ra bigint;
                                          v_narrow_other uuid;
                                          v_rp_b bigint;
                                          v_inact_create_rejected boolean := false;
                                          v_inact_edit_rejected boolean := false;
                                          v_inact_bulk_res jsonb;
                                          v_narrow_uncovered_rejected boolean := false;
                                        BEGIN
                                          SELECT id INTO v_rp_b
                                          FROM public.rubric_parts
                                          WHERE rubric_id = v_rec_r AND id <> v_rec_rp1
                                          LIMIT 1;

                                          UPDATE public.assignment_grading_policies
                                          SET enabled = true
                                          WHERE assignment_id = v_rec_a;

                                          UPDATE public.assignments
                                          SET due_date = now() - interval '2 days'
                                          WHERE id = v_rec_a;

                                          INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                          VALUES (991101, v_rec_a, pg_temp.p(9), 'org/inact-old', 'inact-old', 1, 1, false)
                                          RETURNING id INTO v_inact_s;

                                          INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                          VALUES (991101, v_rec_a, pg_temp.p(9), 'org/inact-new', 'inact-new', 2, 1, true)
                                          RETURNING id INTO v_act_s;

                                          DELETE FROM public.review_assignments
                                          WHERE assignment_id = v_rec_a
                                            AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(9));
                                          DELETE FROM public.auto_assign_review_tombstones WHERE submission_id IN (v_inact_s, v_act_s);
                                          PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                          SELECT id, CASE WHEN assignee_profile_id = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END
                                          INTO v_narrow_ra, v_narrow_other
                                          FROM public.review_assignments
                                          WHERE assignment_id = v_rec_a AND submission_id = v_act_s AND rubric_id = v_rec_r;

                                          PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                          BEGIN
                                            PERFORM public.save_manual_review_assignment(
                                              991101, v_rec_a, v_inact_s, v_rec_r, pg_temp.p(3), now() + interval '5 days', '{}'::bigint[], NULL, 0, NULL
                                            );
                                          EXCEPTION WHEN check_violation THEN
                                            v_inact_create_rejected := true;
                                          END;

                                          BEGIN
                                            PERFORM public.save_manual_review_assignment(
                                              991101, v_rec_a, v_inact_s, v_rec_r, pg_temp.p(3), now() + interval '5 days', '{}'::bigint[], NULL, 0, v_narrow_ra
                                            );
                                          EXCEPTION WHEN check_violation THEN
                                            v_inact_edit_rejected := true;
                                          END;

                                          v_inact_bulk_res := public.bulk_assign_reviews(
                                            991101, v_rec_a, v_rec_r,
                                            jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_inact_s)),
                                            now() + interval '5 days'
                                          );

                                          BEGIN
                                            PERFORM public.save_manual_review_assignment(
                                              991101, v_rec_a, v_act_s, v_rec_r,
                                              (SELECT assignee_profile_id FROM public.review_assignments WHERE id = v_narrow_ra),
                                              now() + interval '5 days',
                                              ARRAY[v_rec_rp1],
                                              NULL, 0, v_narrow_ra
                                            );
                                          EXCEPTION WHEN check_violation THEN
                                            v_narrow_uncovered_rejected := true;
                                          END;
                                          PERFORM set_config('request.jwt.claim.sub', '', true);

                                          PERFORM pg_temp.ok(
                                            v_inact_create_rejected
                                            AND v_inact_edit_rejected
                                            AND (v_inact_bulk_res->>'success')::boolean = false
                                            AND v_narrow_uncovered_rejected
                                            AND EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_narrow_ra)
                                            AND NOT EXISTS (SELECT 1 FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_narrow_ra),
                                            'manual review RPCs reject inactive submissions and reject narrowing an automated whole-rubric review with uncovered parts'
                                          );

                                          -- Once another grader covers Part B, narrowing the automated review to Part A succeeds cleanly.
                                          PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                          PERFORM public.save_manual_review_assignment(
                                            991101, v_rec_a, v_act_s, v_rec_r, v_narrow_other, now() + interval '5 days', ARRAY[v_rp_b], NULL, 0, NULL
                                          );
                                          PERFORM public.save_manual_review_assignment(
                                            991101, v_rec_a, v_act_s, v_rec_r,
                                            (SELECT assignee_profile_id FROM public.review_assignments WHERE id = v_narrow_ra),
                                            now() + interval '5 days',
                                            ARRAY[v_rec_rp1],
                                            NULL, 0, v_narrow_ra
                                          );
                                          PERFORM set_config('request.jwt.claim.sub', '', true);

                                          PERFORM pg_temp.ok(
                                            NOT EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments WHERE review_assignment_id = v_narrow_ra)
                                            AND EXISTS (SELECT 1 FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_narrow_ra AND rubric_part_id = v_rec_rp1)
                                            AND NOT EXISTS (SELECT 1 FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_narrow_ra AND rubric_part_id = v_rp_b),
                                            'save_manual_review_assignment allows narrowing an automated whole-rubric review when another grader covers remaining parts'
                                          );

                                          -- 1) insert_submission_file_with_lease atomically fences file inserts on active non-expired lease
                                          -- 2) save_manual_review_assignment retarget invalidates deferred assignment_grading_policies.next_check_at
                                          --    AND resets review_assignment_upcoming_reminders when work changes (even with same grader & due_date)
                                          DECLARE
                                            v_lf_tok uuid := gen_random_uuid();
                                            v_lf_sub bigint;
                                            v_lf_ok_valid boolean;
                                            v_lf_ok_wrong boolean;
                                            v_lf_ok_expired boolean;
                                            v_ret_due timestamptz;
                                            v_ret_assignee uuid;
                                            v_ret_s_fresh bigint;
                                          BEGIN
                                            v_lf_sub := public.create_submission_with_ingestion_lease(
                                              v_rec_a, 991101, 'org/lease-ins', NULL, 'lease-ins-sha', 9, 1, v_lf_tok, pg_temp.p(9), NULL, NULL, false, true
                                            );
                                            v_lf_ok_wrong := public.insert_submission_file_with_lease(
                                              v_lf_sub, gen_random_uuid(), 'wrong.txt', 991101, false, 3, pg_temp.p(9), NULL, 'bad'
                                            );
                                            v_lf_ok_valid := public.insert_submission_file_with_lease(
                                              v_lf_sub, v_lf_tok, 'good.txt', 991101, false, 2, pg_temp.p(9), NULL, 'ok'
                                            );
                                            UPDATE public.pr_submission_ingestion_leases
                                            SET leased_at = now() - interval '901 seconds'
                                            WHERE submission_id = v_lf_sub;
                                            v_lf_ok_expired := public.insert_submission_file_with_lease(
                                              v_lf_sub, v_lf_tok, 'expired.txt', 991101, false, 4, pg_temp.p(9), NULL, 'late'
                                            );
                                            PERFORM pg_temp.ok(
                                              v_lf_ok_wrong = false
                                              AND v_lf_ok_valid = true
                                              AND v_lf_ok_expired = false
                                              AND (SELECT COUNT(*) FROM public.submission_files WHERE submission_id = v_lf_sub) = 1,
                                              'insert_submission_file_with_lease enforces active non-expired lease atomically'
                                            );

                                            -- Seed deferred next_check_at and an upcoming reminder mark on v_narrow_ra
                                            SELECT due_date, assignee_profile_id
                                            INTO v_ret_due, v_ret_assignee
                                            FROM public.review_assignments
                                            WHERE id = v_narrow_ra;

                                            UPDATE public.assignment_grading_policies
                                            SET enabled = true, next_check_at = now() + interval '7 days'
                                            WHERE assignment_id = v_rec_a;

                                            INSERT INTO public.review_assignment_upcoming_reminders (
                                              review_assignment_id, class_id, reminded_assignee_profile_id, reminded_due_date,
                                              reminded_submission_id, reminded_rubric_id, reminded_assignment_id
                                            )
                                            SELECT id, class_id, assignee_profile_id, due_date, submission_id, rubric_id, assignment_id
                                            FROM public.review_assignments
                                            WHERE id = v_narrow_ra
                                            ON CONFLICT (review_assignment_id) DO UPDATE
                                              SET reminded_assignee_profile_id = EXCLUDED.reminded_assignee_profile_id,
                                                  reminded_due_date = EXCLUDED.reminded_due_date,
                                                  reminded_submission_id = EXCLUDED.reminded_submission_id,
                                                  reminded_rubric_id = EXCLUDED.reminded_rubric_id,
                                                  reminded_assignment_id = EXCLUDED.reminded_assignment_id;

                                            -- Broaden v_narrow_ra from [Part A] to whole-rubric with SAME grader and SAME due_date:
                                            -- even if both review_assignments and submission_reviews were marked completed & released by
                                            -- that grader, broadening must reopen BOTH completed_at fields, unrelease, and clear reminder mark.
                                            UPDATE public.submission_reviews
                                            SET completed_at = now(), completed_by = v_ret_assignee, grader = v_ret_assignee, released = true
                                            WHERE id = (SELECT submission_review_id FROM public.review_assignments WHERE id = v_narrow_ra);
                                            UPDATE public.review_assignments
                                            SET completed_at = now(), completed_by = v_ret_assignee
                                            WHERE id = v_narrow_ra;

                                            PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                            PERFORM public.save_manual_review_assignment(
                                              991101, v_rec_a, v_act_s, v_rec_r, v_ret_assignee, v_ret_due, '{}'::bigint[], NULL, 0, v_narrow_ra
                                            );
                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                            PERFORM pg_temp.ok(
                                              NOT EXISTS (
                                                SELECT 1 FROM public.review_assignment_upcoming_reminders WHERE review_assignment_id = v_narrow_ra
                                              )
                                              AND (SELECT completed_at FROM public.review_assignments WHERE id = v_narrow_ra) IS NULL
                                              AND (
                                                SELECT sr.completed_at IS NULL AND sr.released = false
                                                FROM public.submission_reviews sr
                                                JOIN public.review_assignments ra ON ra.submission_review_id = sr.id
                                                WHERE ra.id = v_narrow_ra
                                              ),
                                              'broadening rubric parts via save_manual_review_assignment reopens and unreleases submission_reviews and clears upcoming reminder mark'
                                            );

                                            -- Adding a new rubric part via bulk_assign_reviews to an INCOMPLETE review_assignment
                                            -- whose shared submission_review is completed & released must still reopen & unrelease
                                            -- the shared submission_review!
                                            DECLARE
                                              v_ba_reopen_res jsonb;
                                              v_ba_other_sr_id bigint;
                                              v_ba_other_ra_id bigint;
                                            BEGIN
                                              SELECT id, submission_review_id INTO v_ba_other_ra_id, v_ba_other_sr_id
                                              FROM public.review_assignments
                                              WHERE assignment_id = v_rec_a AND submission_id = v_act_s AND rubric_id = v_rec_r AND assignee_profile_id = v_narrow_other
                                              LIMIT 1;
                                              UPDATE public.submission_reviews
                                              SET completed_at = now(), completed_by = v_narrow_other, grader = v_narrow_other, released = true
                                              WHERE id = v_ba_other_sr_id;
                                              -- Explicitly reset the review_assignment back to incomplete after
                                              -- trigger_complete_remaining_review_assignments fires so we test the
                                              -- incomplete-assignment + completed-shared-review precondition.
                                              UPDATE public.review_assignments
                                              SET completed_at = NULL, completed_by = NULL
                                              WHERE id = v_ba_other_ra_id;
                                              PERFORM pg_temp.ok(
                                                (SELECT completed_at IS NULL FROM public.review_assignments WHERE id = v_ba_other_ra_id)
                                                AND (SELECT completed_at IS NOT NULL AND released = true FROM public.submission_reviews WHERE id = v_ba_other_sr_id),
                                                'precondition: review_assignment is incomplete while shared submission_review is completed and released'
                                              );

                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                              v_ba_reopen_res := public.bulk_assign_reviews(
                                                991101, v_rec_a, v_rec_r,
                                                jsonb_build_array(jsonb_build_object(
                                                  'assignee_profile_id', v_narrow_other,
                                                  'submission_id', v_act_s,
                                                  'rubric_part_id', v_rec_rp1
                                                )),
                                                v_ret_due
                                              );
                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                              PERFORM pg_temp.ok(
                                                (v_ba_reopen_res->>'success')::boolean = true
                                                AND (SELECT completed_at IS NULL AND released = false FROM public.submission_reviews WHERE id = v_ba_other_sr_id),
                                                'bulk_assign_reviews reopens and unreleases completed submission_review when adding a rubric part to an already-incomplete review_assignment'
                                              );
                                            END;

                                            -- delete_submission_files_with_lease(p_include_grading_data => true) fences
                                            -- transient workflow_run_error + submission_files retry cleanup on the active lease token.
                                            DECLARE
                                              v_del_repo_id bigint;
                                              v_del_wrong boolean;
                                              v_del_ok boolean;
                                              v_wre_after_wrong integer;
                                            BEGIN
                                              INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository, git_provider)
                                              VALUES (991101, v_rec_a, pg_temp.p(9), 'org/lf-wre-repo', 'github')
                                              RETURNING id INTO v_del_repo_id;

                                              INSERT INTO public.workflow_run_error (
                                                submission_id, repository_id, class_id, name, data, is_private
                                              ) VALUES (
                                                v_lf_sub, v_del_repo_id, 991101, 'Transient ingest failure', '{"retry":true}'::jsonb, true
                                              );
                                              UPDATE public.pr_submission_ingestion_leases
                                              SET leased_at = now()
                                              WHERE submission_id = v_lf_sub;

                                              v_del_wrong := public.delete_submission_files_with_lease(v_lf_sub, gen_random_uuid(), true);
                                              SELECT COUNT(*) INTO v_wre_after_wrong FROM public.workflow_run_error WHERE submission_id = v_lf_sub;
                                              v_del_ok := public.delete_submission_files_with_lease(v_lf_sub, v_lf_tok, true);

                                              PERFORM pg_temp.ok(
                                                v_del_wrong = false
                                                AND v_wre_after_wrong = 1
                                                AND v_del_ok = true
                                                AND NOT EXISTS (SELECT 1 FROM public.workflow_run_error WHERE submission_id = v_lf_sub)
                                                AND NOT EXISTS (SELECT 1 FROM public.submission_files WHERE submission_id = v_lf_sub),
                                                'delete_submission_files_with_lease fences transient workflow_run_error retry cleanup on active lease token'
                                              );
                                            END;

                                            -- Clean up earlier sub-tests' leftover reviews on already-inactive submissions of v_rec_a
                                            -- before testing CLI stale-assignment repair, atomic reassignment, and resubmission retarget.
                                            DELETE FROM public.review_assignments
                                            WHERE assignment_id = v_rec_a
                                              AND submission_id IN (
                                                SELECT id FROM public.submissions
                                                WHERE assignment_id = v_rec_a
                                                  AND (is_active = false OR profile_id = pg_temp.p(15))
                                              );
                                            SET CONSTRAINTS ALL IMMEDIATE;
                                            SET CONSTRAINTS ALL DEFERRED;

                                            -- CLI stale-assignment repair: bulk_assign_reviews ALLOWS a draft referencing an inactive
                                            -- submission when an existing review_assignment already sits on that inactive submission
                                            -- for that grader/rubric and an active submission exists, and Phase 2 repoints it to active.
                                            DECLARE
                                              v_rep_inact bigint;
                                              v_rep_act bigint;
                                              v_rep_sr_inact bigint;
                                              v_rep_ra_stale bigint;
                                              v_rep_res jsonb;
                                              v_reas_fail_res jsonb;
                                              v_reas_ok_res jsonb;
                                            BEGIN
                                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                              VALUES (991101, v_rec_a, pg_temp.p(15), 'org/rep-old', 'rep-old', 20, 1, false)
                                              RETURNING id INTO v_rep_inact;
                                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                              VALUES (991101, v_rec_a, pg_temp.p(15), 'org/rep-new', 'rep-new', 21, 1, true)
                                              RETURNING id INTO v_rep_act;
                                              SET CONSTRAINTS ALL IMMEDIATE;
                                              SET CONSTRAINTS ALL DEFERRED;

                                              INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
                                              VALUES (v_rep_inact, v_rec_r, 991101, 'R', 0, 0, 0)
                                              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = public.submission_reviews.tweak
                                              RETURNING id INTO v_rep_sr_inact;
                                              INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
                                              VALUES (pg_temp.p(3), v_rep_inact, v_rep_sr_inact, v_rec_a, v_rec_r, 991101, v_ret_due)
                                              RETURNING id INTO v_rep_ra_stale;

                                              -- Auto-assignment must NOT create a duplicate review on v_rep_act while a stale
                                              -- review_assignment already covers this owner on superseded v_rep_inact!
                                              PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);
                                              PERFORM pg_temp.ok(
                                                NOT EXISTS (
                                                  SELECT 1 FROM public.review_assignments
                                                  WHERE assignment_id = v_rec_a AND submission_id = v_rep_act AND rubric_id = v_rec_r
                                                ),
                                                'auto-assignment skips active submission when owner already has a stale review on a superseded submission'
                                              );

                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                              v_rep_res := public.bulk_assign_reviews(
                                                991101, v_rec_a, v_rec_r,
                                                jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_rep_inact)),
                                                v_ret_due
                                              );
                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                              PERFORM pg_temp.ok(
                                                (v_rep_res->>'success')::boolean = true
                                                AND (SELECT submission_id FROM public.review_assignments WHERE id = v_rep_ra_stale) = v_rep_act,
                                                'bulk_assign_reviews preserves CLI stale-assignment repair and repoints existing review to active submission'
                                              );

                                              -- Atomic reassignment via p_replace_assignee_profile_id:
                                              -- 1) Invalid replacement grader (disabled g_off = p(7)) rolls back deletion of p(3)'s review!
                                              -- 2) Valid replacement grader (p(5)) atomically replaces p(3)'s review without creating a tombstone!
                                              DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_rep_act AND rubric_id = v_rec_r;
                                              INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id, review_due_hours)
                                              VALUES (v_rep_ra_stale, 991101, 48)
                                              ON CONFLICT DO NOTHING;

                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                              v_reas_fail_res := public.bulk_assign_reviews(
                                                991101, v_rec_a, v_rec_r,
                                                jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(7), 'submission_id', v_rep_act)),
                                                v_ret_due,
                                                pg_temp.p(3)
                                              );
                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                              PERFORM pg_temp.ok(
                                                (v_reas_fail_res->>'success')::boolean = false
                                                AND EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_rep_ra_stale AND assignee_profile_id = pg_temp.p(3))
                                                AND NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE submission_id = v_rep_act AND rubric_id = v_rec_r),
                                                'atomic reassignment rolls back original review deletion when replacement grader fails validation'
                                              );

                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                              v_reas_ok_res := public.bulk_assign_reviews(
                                                991101, v_rec_a, v_rec_r,
                                                jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(5), 'submission_id', v_rep_act)),
                                                v_ret_due,
                                                pg_temp.p(3)
                                              );
                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                              PERFORM pg_temp.ok(
                                                (v_reas_ok_res->>'success')::boolean = true
                                                AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rep_act AND assignee_profile_id = pg_temp.p(3))
                                                AND EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rep_act AND assignee_profile_id = pg_temp.p(5))
                                                AND NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE submission_id = v_rep_act AND rubric_id = v_rec_r),
                                                'atomic reassignment replaces original review with valid grader without recording a tombstone'
                                              );

                                              -- 3) Stale reassignment draft (source grader already reassigned/completed) MUST be rejected!
                                              DECLARE
                                                v_reas_stale_res jsonb;
                                                v_reas_broaden_res jsonb;
                                                v_p3_part_ra bigint;
                                              BEGIN
                                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                v_reas_stale_res := public.bulk_assign_reviews(
                                                  991101, v_rec_a, v_rec_r,
                                                  jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(5), 'submission_id', v_rep_act)),
                                                  v_ret_due,
                                                  pg_temp.p(3)
                                                );
                                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                                PERFORM pg_temp.ok(
                                                  (v_reas_stale_res->>'success')::boolean = false,
                                                  'atomic reassignment rejects stale draft when source grader no longer holds an incomplete review'
                                                );

                                                -- 4) Reassigning p(5)'s whole-rubric review to p(3) who already has a Part-A-only review
                                                --    MUST broaden p(3)'s review to whole-rubric instead of leaving Part B uncovered!
                                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                v_p3_part_ra := public.save_manual_review_assignment(
                                                  991101, v_rec_a, v_rep_act, v_rec_r, pg_temp.p(3), v_ret_due, ARRAY[v_rec_rp1], NULL, 0, NULL
                                                );
                                                v_reas_broaden_res := public.bulk_assign_reviews(
                                                  991101, v_rec_a, v_rec_r,
                                                  jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_rep_act)),
                                                  v_ret_due,
                                                  pg_temp.p(5)
                                                );
                                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                                PERFORM pg_temp.ok(
                                                  (v_reas_broaden_res->>'success')::boolean = true
                                                  AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_rep_act AND assignee_profile_id = pg_temp.p(5))
                                                  AND EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_p3_part_ra)
                                                  AND NOT EXISTS (SELECT 1 FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_p3_part_ra),
                                                  'reassigning whole-rubric work to a grader with a part-specific review broadens their review to whole-rubric'
                                                );

                                                -- 5) Reassignment MUST reject a stale partial draft when the locked source review covers
                                                --    more rubric parts than the replacement manifest (preserving source review intact).
                                                DECLARE
                                                  v_reas_part_stale_res jsonb;
                                                BEGIN
                                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                  v_reas_part_stale_res := public.bulk_assign_reviews(
                                                    991101, v_rec_a, v_rec_r,
                                                    jsonb_build_array(jsonb_build_object(
                                                      'assignee_profile_id', pg_temp.p(5),
                                                      'submission_id', v_rep_act,
                                                      'rubric_part_id', v_rec_rp1
                                                    )),
                                                    v_ret_due,
                                                    pg_temp.p(3)
                                                  );
                                                  PERFORM set_config('request.jwt.claim.sub', '', true);
                                                  PERFORM pg_temp.ok(
                                                    (v_reas_part_stale_res->>'success')::boolean = false
                                                    AND EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_p3_part_ra),
                                                    'atomic reassignment rejects draft that drops rubric parts from locked source review'
                                                  );
                                                END;
                                              END;

                                              -- Clear p(15)'s test reviews before the fresh retarget + resubmission check below
                                              DELETE FROM public.review_assignments
                                              WHERE assignment_id = v_rec_a
                                                AND submission_id IN (
                                                  SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(15)
                                                );
                                            END;

                                            -- Create a fresh active submission with no existing review for v_ret_assignee,
                                            -- re-seed upcoming reminder mark and deferred next_check_at, then retarget v_narrow_ra onto it.
                                            INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                            VALUES (991101, v_rec_a, pg_temp.p(15), 'org/ret-fresh', 'ret-fresh-sha', 22, 1, true)
                                            RETURNING id INTO v_ret_s_fresh;
                                            SET CONSTRAINTS ALL IMMEDIATE;
                                            SET CONSTRAINTS ALL DEFERRED;

                                            INSERT INTO public.review_assignment_upcoming_reminders (
                                              review_assignment_id, class_id, reminded_assignee_profile_id, reminded_due_date,
                                              reminded_submission_id, reminded_rubric_id, reminded_assignment_id
                                            )
                                            SELECT id, class_id, assignee_profile_id, due_date, submission_id, rubric_id, assignment_id
                                            FROM public.review_assignments
                                            WHERE id = v_narrow_ra
                                            ON CONFLICT (review_assignment_id) DO NOTHING;

                                            UPDATE public.assignment_grading_policies
                                            SET next_check_at = now() + interval '7 days'
                                            WHERE assignment_id = v_rec_a;

                                            PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                            PERFORM public.save_manual_review_assignment(
                                              991101, v_rec_a, v_ret_s_fresh, v_rec_r, v_ret_assignee, v_ret_due, '{}'::bigint[], NULL, 0, v_narrow_ra
                                            );
                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                            PERFORM pg_temp.ok(
                                              (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_rec_a) IS NULL
                                              AND NOT EXISTS (
                                                SELECT 1 FROM public.review_assignment_upcoming_reminders WHERE review_assignment_id = v_narrow_ra
                                              ),
                                              'retargeting a review via save_manual_review_assignment invalidates deferred next_check_at and clears upcoming reminder mark'
                                            );

                                            -- Nested resubmission retarget via update_review_assignments_on_submission_deactivation
                                            -- must ALSO clear prior upcoming reminder dedupe marks (even for manually owned reviews
                                            -- whose due_date and assignee do not change).
                                            INSERT INTO public.review_assignment_upcoming_reminders (
                                              review_assignment_id, class_id, reminded_assignee_profile_id, reminded_due_date,
                                              reminded_submission_id, reminded_rubric_id, reminded_assignment_id
                                            )
                                            SELECT id, class_id, assignee_profile_id, due_date, submission_id, rubric_id, assignment_id
                                            FROM public.review_assignments
                                            WHERE id = v_narrow_ra
                                            ON CONFLICT (review_assignment_id) DO NOTHING;

                                            INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                            VALUES (991101, v_rec_a, pg_temp.p(15), 'org/ret-fresh-2', 'ret-fresh-sha-2', 11, 1, true);
                                            SET CONSTRAINTS ALL IMMEDIATE;
                                            SET CONSTRAINTS ALL DEFERRED;

                                            PERFORM pg_temp.ok(
                                              NOT EXISTS (
                                                SELECT 1 FROM public.review_assignment_upcoming_reminders WHERE review_assignment_id = v_narrow_ra
                                              ),
                                              'nested resubmission retarget clears upcoming reminder dedupe mark even when due_date and assignee stay unchanged'
                                            );

                                            -- Stale upcoming reminder mark carrying the OLD reminded_submission_id
                                            -- (simulating a concurrent reminder write racing with a resubmission retarget)
                                            -- must still be treated as unreminded on the next sweep and updated to the
                                            -- current submission_id.
                                            DECLARE
                                              v_cur_sub_id bigint;
                                              v_rem_due timestamptz := now() + interval '2 hours';
                                              v_rem_res jsonb;
                                              v_new_ra_manual bigint;
                                              v_new_ra_bulk_res jsonb;
                                              v_other_g uuid := CASE WHEN v_ret_assignee = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;
                                              v_shared_sr_id bigint;
                                            BEGIN
                                              UPDATE public.review_assignments
                                              SET due_date = v_rem_due
                                              WHERE id = v_narrow_ra
                                              RETURNING submission_id, submission_review_id INTO v_cur_sub_id, v_shared_sr_id;

                                              INSERT INTO public.course_grading_reminder_settings (
                                                class_id, upcoming_enabled, upcoming_hours_before, overdue_enabled
                                              ) VALUES (991101, true, 12, false)
                                              ON CONFLICT (class_id) DO UPDATE
                                                SET upcoming_enabled = true,
                                                    upcoming_hours_before = 12,
                                                    overdue_enabled = false;

                                              DELETE FROM public.course_grading_reminder_throttle
                                              WHERE class_id = 991101 AND recipient_profile_id = v_ret_assignee;

                                              UPDATE public.assignment_grading_policies
                                              SET exclude_from_reminders = false
                                              WHERE assignment_id = v_rec_a;

                                              -- Seed a stale mark with the OLD submission_id (v_ret_s_fresh <> v_cur_sub_id)
                                              -- but identical assignee_profile_id and due_date.
                                              INSERT INTO public.review_assignment_upcoming_reminders (
                                                review_assignment_id, class_id, reminded_assignee_profile_id, reminded_due_date,
                                                reminded_submission_id, reminded_rubric_id, reminded_assignment_id
                                              ) VALUES (
                                                v_narrow_ra, 991101, v_ret_assignee, v_rem_due,
                                                v_ret_s_fresh, v_rec_r, v_rec_a
                                              )
                                              ON CONFLICT (review_assignment_id) DO UPDATE
                                                SET reminded_submission_id = EXCLUDED.reminded_submission_id,
                                                    reminded_due_date = EXCLUDED.reminded_due_date,
                                                    reminded_assignee_profile_id = EXCLUDED.reminded_assignee_profile_id;

                                              v_rem_res := public.process_course_grading_reminders(991101);
                                              PERFORM pg_temp.ok(
                                                COALESCE((v_rem_res->>'upcoming_sent')::int, 0) >= 1
                                                AND (
                                                  SELECT reminded_submission_id
                                                  FROM public.review_assignment_upcoming_reminders
                                                  WHERE review_assignment_id = v_narrow_ra
                                                ) = v_cur_sub_id,
                                                'stale upcoming reminder mark with old reminded_submission_id still triggers reminder and updates work identity'
                                              );

                                              -- Creating a brand-new review assignment via save_manual_review_assignment
                                              -- onto an already completed & released shared submission_review must reopen
                                              -- and unrelease submission_reviews.
                                              UPDATE public.submission_reviews
                                              SET completed_at = now(), completed_by = v_ret_assignee, grader = v_ret_assignee, released = true
                                              WHERE id = v_shared_sr_id;

                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                              v_new_ra_manual := public.save_manual_review_assignment(
                                                991101, v_rec_a, v_cur_sub_id, v_rec_r, v_other_g, now() + interval '3 days', ARRAY[v_rec_rp1]
                                              );
                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                              PERFORM pg_temp.ok(
                                                v_new_ra_manual IS NOT NULL
                                                AND (
                                                  SELECT completed_at IS NULL AND released = false
                                                  FROM public.submission_reviews
                                                  WHERE id = v_shared_sr_id
                                                ),
                                                'creating a new review via save_manual_review_assignment reopens and unreleases completed shared submission_reviews'
                                              );

                                              -- Same for creating a brand-new review assignment via bulk_assign_reviews:
                                              DELETE FROM public.review_assignments WHERE id = v_new_ra_manual;
                                              UPDATE public.submission_reviews
                                              SET completed_at = now(), completed_by = v_ret_assignee, grader = v_ret_assignee, released = true
                                              WHERE id = v_shared_sr_id;

                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                              v_new_ra_bulk_res := public.bulk_assign_reviews(
                                                991101, v_rec_a, v_rec_r,
                                                jsonb_build_array(
                                                  jsonb_build_object('assignee_profile_id', v_other_g, 'submission_id', v_cur_sub_id)
                                                ),
                                                now() + interval '3 days'
                                              );
                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                              PERFORM pg_temp.ok(
                                                (v_new_ra_bulk_res->>'success')::boolean = true
                                                AND (
                                                  SELECT completed_at IS NULL AND released = false
                                                  FROM public.submission_reviews
                                                  WHERE id = v_shared_sr_id
                                                ),
                                                'creating a new review via bulk_assign_reviews reopens and unreleases completed shared submission_reviews'
                                              );

                                              -- Reconcile unstarted automated whole-rubric review when a part-only bulk
                                              -- manifest covers ALL rubric parts across other graders (no overlapping work).
                                              DECLARE
                                                v_full_split_s bigint;
                                                v_full_split_auto uuid;
                                                v_full_split_b uuid;
                                                v_full_split_c uuid := pg_temp.p(1);
                                                v_full_split_res jsonb;
                                                v_keep_whole_res jsonb;
                                                v_keep_b_ra bigint;
                                              BEGIN
                                                UPDATE public.assignments
                                                SET due_date = now() - interval '2 days'
                                                WHERE id = v_rec_a;
                                                UPDATE public.assignment_grading_policies
                                                SET enabled = true, next_check_at = NULL
                                                WHERE assignment_id = v_rec_a;
                                                DELETE FROM public.assignment_due_date_exceptions
                                                WHERE assignment_id = v_rec_a AND student_id = pg_temp.p(11);

                                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                VALUES (991101, v_rec_a, pg_temp.p(11), 'org/full-split', 'full-split-sha', 31, 1, true)
                                                RETURNING id INTO v_full_split_s;
                                                DELETE FROM public.review_assignments
                                                WHERE assignment_id = v_rec_a
                                                  AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(11));
                                                DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_full_split_s;
                                                PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                                SELECT assignee_profile_id INTO v_full_split_auto
                                                FROM public.review_assignments
                                                WHERE assignment_id = v_rec_a AND submission_id = v_full_split_s AND rubric_id = v_rec_r;
                                                v_full_split_b := CASE WHEN v_full_split_auto = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                v_full_split_res := public.bulk_assign_reviews(
                                                  991101, v_rec_a, v_rec_r,
                                                  jsonb_build_array(
                                                    jsonb_build_object('assignee_profile_id', v_full_split_b, 'submission_id', v_full_split_s, 'rubric_part_id', v_rec_rp1),
                                                    jsonb_build_object('assignee_profile_id', v_full_split_c, 'submission_id', v_full_split_s, 'rubric_part_id', v_rec_rp2)
                                                  ),
                                                  now() + interval '4 days'
                                                );
                                                PERFORM set_config('request.jwt.claim.sub', '', true);

                                                PERFORM pg_temp.ok(
                                                  (v_full_split_res->>'success')::boolean = true
                                                  AND (SELECT COUNT(*) FROM public.review_assignments WHERE assignment_id = v_rec_a AND submission_id = v_full_split_s AND rubric_id = v_rec_r) = 2
                                                  AND NOT EXISTS (
                                                    SELECT 1 FROM public.review_assignments
                                                    WHERE assignment_id = v_rec_a AND submission_id = v_full_split_s AND rubric_id = v_rec_r
                                                      AND assignee_profile_id = v_full_split_auto
                                                  )
                                                  AND NOT EXISTS (
                                                    SELECT 1 FROM public.auto_assign_review_tombstones
                                                    WHERE submission_id = v_full_split_s AND rubric_id = v_rec_r
                                                  ),
                                                  'full-rubric part-only bulk split reconciles unstarted automated whole-rubric review without overlap or tombstone'
                                                );

                                                -- Reassigning a part-specific review from Grader A to Grader B who ALREADY holds
                                                -- a manual whole-rubric review must preserve B''s whole-rubric coverage (never narrow B).
                                                DELETE FROM public.review_assignments
                                                WHERE assignment_id = v_rec_a AND submission_id = v_full_split_s AND rubric_id = v_rec_r;
                                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                v_keep_b_ra := public.save_manual_review_assignment(
                                                  991101, v_rec_a, v_full_split_s, v_rec_r, v_full_split_b, now() + interval '4 days', '{}'::bigint[]
                                                );
                                                PERFORM public.save_manual_review_assignment(
                                                  991101, v_rec_a, v_full_split_s, v_rec_r, v_full_split_auto, now() + interval '4 days', ARRAY[v_rec_rp1]
                                                );
                                                v_keep_whole_res := public.bulk_assign_reviews(
                                                  991101, v_rec_a, v_rec_r,
                                                  jsonb_build_array(
                                                    jsonb_build_object('assignee_profile_id', v_full_split_b, 'submission_id', v_full_split_s, 'rubric_part_id', v_rec_rp1)
                                                  ),
                                                  now() + interval '4 days',
                                                  v_full_split_auto
                                                );
                                                PERFORM set_config('request.jwt.claim.sub', '', true);

                                                PERFORM pg_temp.ok(
                                                  (v_keep_whole_res->>'success')::boolean = true
                                                  AND NOT EXISTS (
                                                    SELECT 1 FROM public.review_assignments
                                                    WHERE assignment_id = v_rec_a AND submission_id = v_full_split_s AND rubric_id = v_rec_r
                                                      AND assignee_profile_id = v_full_split_auto
                                                  )
                                                  AND NOT EXISTS (
                                                    SELECT 1 FROM public.review_assignment_rubric_parts
                                                    WHERE review_assignment_id = v_keep_b_ra
                                                  ),
                                                  'reassigning a part-specific review to a grader with a manual whole-rubric review preserves whole-rubric coverage'
                                                );

                                                -- submission_set_active must reject reactivating an individual submission
                                                -- once the student belongs to an assignment group on that assignment.
                                                DECLARE
                                                  v_grp_act_a bigint;
                                                  v_grp_act_g bigint;
                                                  v_grp_indiv_s bigint;
                                                  v_grp_team_s bigint;
                                                  v_grp_react_ok boolean;
                                                  v_stu11_uid text;
                                                BEGIN
                                                  INSERT INTO public.assignments (
                                                    class_id, title, slug, due_date, release_date,
                                                    group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups
                                                  ) VALUES (
                                                    991101, 'Group Set Active Guard', 'grp-set-active-guard',
                                                    now() + interval '5 days', now() - interval '1 day',
                                                    'both', v_rec_srs, true, true
                                                  ) RETURNING id INTO v_grp_act_a;

                                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                  VALUES (991101, v_grp_act_a, pg_temp.p(11), 'org/indiv-pre-grp', 'indiv-pre-grp', 1, 1, true)
                                                  RETURNING id INTO v_grp_indiv_s;

                                                  INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                                                  VALUES (991101, v_grp_act_a, 'Team Guard')
                                                  RETURNING id INTO v_grp_act_g;
                                                  INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                  VALUES (991101, v_grp_act_a, v_grp_act_g, pg_temp.p(11), pg_temp.p(1));

                                                  INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active)
                                                  VALUES (991101, v_grp_act_a, v_grp_act_g, 'org/team-grp', 'team-grp', 1, 1, false)
                                                  RETURNING id INTO v_grp_team_s;

                                                  SELECT user_id::text INTO v_stu11_uid
                                                  FROM public.user_roles
                                                  WHERE class_id = 991101 AND private_profile_id = pg_temp.p(11) AND role = 'student'
                                                  LIMIT 1;

                                                  -- Manually activating the group submission when a group member still has
                                                  -- an active pre-group individual submission must demote that individual
                                                  -- submission so no student ends up with two active submissions.
                                                  PERFORM set_config('request.jwt.claim.sub', v_stu11_uid, true);
                                                  v_grp_react_ok := public.submission_set_active(v_grp_team_s);
                                                  PERFORM set_config('request.jwt.claim.sub', '', true);
                                                  PERFORM pg_temp.ok(
                                                    v_grp_react_ok = true
                                                    AND (SELECT is_active FROM public.submissions WHERE id = v_grp_team_s) = true
                                                    AND (SELECT is_active FROM public.submissions WHERE id = v_grp_indiv_s) = false,
                                                    'submission_set_active demotes members active individual submissions when activating a group submission'
                                                  );

                                                  -- Trying to reactivate the individual submission after joining the group must return FALSE.
                                                  PERFORM set_config('request.jwt.claim.sub', v_stu11_uid, true);
                                                  v_grp_react_ok := public.submission_set_active(v_grp_indiv_s);
                                                  PERFORM set_config('request.jwt.claim.sub', '', true);

                                                  PERFORM pg_temp.ok(
                                                    v_grp_react_ok = false
                                                    AND (SELECT is_active FROM public.submissions WHERE id = v_grp_indiv_s) = false
                                                    AND (SELECT is_active FROM public.submissions WHERE id = v_grp_team_s) = true,
                                                    'submission_set_active rejects reactivating individual submission after student joins a group'
                                                  );

                                                  -- Auto-assigning onto an incomplete submission_review that was previously
                                                  -- explicitly released must unrelease it, and adopting an automated review
                                                  -- via save_manual_review_assignment must also unrelease an explicitly released review.
                                                  DECLARE
                                                    v_unrel_s bigint;
                                                    v_unrel_sr bigint;
                                                    v_unrel_auto uuid;
                                                    v_unrel_other uuid;
                                                  BEGIN
                                                    INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                    VALUES (991101, v_rec_a, pg_temp.p(11), 'org/unrel', 'unrel-sha', 41, 1, true)
                                                    RETURNING id INTO v_unrel_s;
                                                    DELETE FROM public.review_assignments
                                                    WHERE assignment_id = v_rec_a
                                                      AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(11));
                                                    DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_unrel_s;

                                                    INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak, released)
                                                    VALUES (v_unrel_s, v_rec_r, 991101, 'Rec Grading', 0, 0, 0, true)
                                                    ON CONFLICT (submission_id, rubric_id) DO UPDATE SET released = true, completed_at = NULL
                                                    RETURNING id INTO v_unrel_sr;

                                                    PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);
                                                    PERFORM pg_temp.ok(
                                                      (SELECT released FROM public.submission_reviews WHERE id = v_unrel_sr) = false,
                                                      'auto-assign unreleases previously released incomplete submission_reviews'
                                                    );

                                                    -- Re-release incomplete review after auto-assignment, then adopt via save_manual_review_assignment:
                                                    SELECT assignee_profile_id INTO v_unrel_auto
                                                    FROM public.review_assignments
                                                    WHERE assignment_id = v_rec_a AND submission_id = v_unrel_s AND rubric_id = v_rec_r;
                                                    v_unrel_other := CASE WHEN v_unrel_auto = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                                    UPDATE public.submission_reviews SET released = true WHERE id = v_unrel_sr;
                                                    PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                    PERFORM public.save_manual_review_assignment(
                                                      991101, v_rec_a, v_unrel_s, v_rec_r, v_unrel_other, now() + interval '5 days', '{}'::bigint[]
                                                    );
                                                    PERFORM set_config('request.jwt.claim.sub', '', true);
                                                    PERFORM pg_temp.ok(
                                                      (SELECT released FROM public.submission_reviews WHERE id = v_unrel_sr) = false,
                                                      'adopting an automated review via save_manual_review_assignment unreleases published incomplete submission_reviews'
                                                    );

                                                    -- Reassigning an incomplete whole-rubric review onto a grader who already
                                                    -- completed & released a whole-rubric review on the same submission must
                                                    -- reopen both review_assignments and submission_reviews; AND reassigning
                                                    -- Part A onto a grader holding an automated whole-rubric review on a 2-part
                                                    -- rubric must succeed while preserving their whole-rubric coverage.
                                                    DECLARE
                                                      v_re_same_ra bigint;
                                                      v_re_same_res jsonb;
                                                      v_re_auto_s bigint;
                                                      v_re_auto_g uuid;
                                                      v_re_auto_ra bigint;
                                                      v_re_auto_src uuid;
                                                      v_re_auto_res jsonb;
                                                    BEGIN
                                                      SELECT id INTO v_re_same_ra
                                                      FROM public.review_assignments
                                                      WHERE assignment_id = v_rec_a AND submission_id = v_unrel_s AND rubric_id = v_rec_r
                                                        AND assignee_profile_id = v_unrel_other;
                                                      UPDATE public.review_assignments
                                                      SET completed_at = now(), completed_by = v_unrel_other
                                                      WHERE id = v_re_same_ra;
                                                      UPDATE public.submission_reviews
                                                      SET completed_at = now(), completed_by = v_unrel_other, released = true
                                                      WHERE id = v_unrel_sr;

                                                      PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                      PERFORM public.save_manual_review_assignment(
                                                        991101, v_rec_a, v_unrel_s, v_rec_r, v_unrel_auto, now() + interval '5 days', '{}'::bigint[]
                                                      );
                                                      -- Re-mark destination review completed & released while keeping source v_unrel_auto
                                                      -- incomplete (resetting any auto-completion from submission_reviews trigger), then
                                                      -- reassign v_unrel_auto -> v_unrel_other:
                                                      UPDATE public.review_assignments
                                                      SET completed_at = now(), completed_by = v_unrel_other
                                                      WHERE id = v_re_same_ra;
                                                      UPDATE public.submission_reviews
                                                      SET completed_at = now(), completed_by = v_unrel_other, released = true
                                                      WHERE id = v_unrel_sr;
                                                      UPDATE public.review_assignments
                                                      SET completed_at = NULL, completed_by = NULL
                                                      WHERE assignment_id = v_rec_a AND submission_id = v_unrel_s AND rubric_id = v_rec_r
                                                        AND assignee_profile_id = v_unrel_auto;

                                                      v_re_same_res := public.bulk_assign_reviews(
                                                        991101, v_rec_a, v_rec_r,
                                                        jsonb_build_array(
                                                          jsonb_build_object('assignee_profile_id', v_unrel_other, 'submission_id', v_unrel_s)
                                                        ),
                                                        now() + interval '5 days',
                                                        v_unrel_auto
                                                      );
                                                      PERFORM set_config('request.jwt.claim.sub', '', true);
                                                      PERFORM pg_temp.ok(
                                                        (v_re_same_res->>'success')::boolean = true
                                                        AND (SELECT completed_at FROM public.review_assignments WHERE id = v_re_same_ra) IS NULL
                                                        AND (SELECT completed_at IS NULL AND released = false FROM public.submission_reviews WHERE id = v_unrel_sr),
                                                        'reassigning identical whole-rubric coverage reopens completed destination review_assignment and submission_review'
                                                      );

                                                      -- Transferring Part A onto a grader with an automated whole-rubric review on a 2-part rubric:
                                                      INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                      VALUES (991101, v_rec_a, pg_temp.p(11), 'org/re-auto', 're-auto-sha', 42, 1, true)
                                                      RETURNING id INTO v_re_auto_s;
                                                      DELETE FROM public.review_assignments
                                                      WHERE assignment_id = v_rec_a
                                                        AND submission_id IN (SELECT id FROM public.submissions WHERE assignment_id = v_rec_a AND profile_id = pg_temp.p(11));
                                                      DELETE FROM public.auto_assign_review_tombstones WHERE submission_id = v_re_auto_s;
                                                      PERFORM public._auto_assign_reviews_for_assignment(v_rec_a);

                                                      SELECT id, assignee_profile_id INTO v_re_auto_ra, v_re_auto_g
                                                      FROM public.review_assignments
                                                      WHERE assignment_id = v_rec_a AND submission_id = v_re_auto_s AND rubric_id = v_rec_r;
                                                      v_re_auto_src := CASE WHEN v_re_auto_g = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;

                                                      PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                      PERFORM public.save_manual_review_assignment(
                                                        991101, v_rec_a, v_re_auto_s, v_rec_r, v_re_auto_src, now() + interval '5 days', ARRAY[v_rec_rp1]
                                                      );
                                                      v_re_auto_res := public.bulk_assign_reviews(
                                                        991101, v_rec_a, v_rec_r,
                                                        jsonb_build_array(
                                                          jsonb_build_object('assignee_profile_id', v_re_auto_g, 'submission_id', v_re_auto_s, 'rubric_part_id', v_rec_rp1)
                                                        ),
                                                        now() + interval '5 days',
                                                        v_re_auto_src
                                                      );
                                                      PERFORM set_config('request.jwt.claim.sub', '', true);
                                                      PERFORM pg_temp.ok(
                                                        (v_re_auto_res->>'success')::boolean = true
                                                        AND NOT EXISTS (
                                                          SELECT 1 FROM public.review_assignments
                                                          WHERE assignment_id = v_rec_a AND submission_id = v_re_auto_s AND rubric_id = v_rec_r
                                                            AND assignee_profile_id = v_re_auto_src
                                                        )
                                                        AND NOT EXISTS (
                                                          SELECT 1 FROM public.review_assignment_rubric_parts
                                                          WHERE review_assignment_id = v_re_auto_ra
                                                        ),
                                                        'reassigning Part A onto a grader with an automated whole-rubric review succeeds and preserves whole-rubric coverage'
                                                      );

                                                      -- When auto-assignment is disabled, adding a conflicted member to a group
                                                      -- must preserve the group's unstarted automated review (for manual
                                                      -- reassignment / coverage warning) rather than deleting and orphaning it.
                                                      DECLARE
                                                        v_dis_grp_a bigint;
                                                        v_dis_grp_r bigint;
                                                        v_dis_grp_rp bigint;
                                                        v_dis_grp_rc bigint;
                                                        v_dis_grp_g bigint;
                                                        v_dis_grp_s bigint;
                                                        v_dis_grp_ra bigint;
                                                        v_dis_grp_grader uuid;
                                                      BEGIN
                                                        INSERT INTO public.assignments (
                                                          class_id, title, slug, due_date, release_date,
                                                          group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups
                                                        ) VALUES (
                                                          991101, 'Disabled Group Conflict Preserve', 'dis-grp-conflict-preserve',
                                                          now() - interval '2 days', now() - interval '10 days',
                                                          'both', v_rec_srs, true, true
                                                        ) RETURNING id INTO v_dis_grp_a;

                                                        INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                        VALUES (991101, v_dis_grp_a, 'DisGrp Grading', 'grading-review')
                                                        RETURNING id INTO v_dis_grp_r;
                                                        INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                        VALUES (991101, v_dis_grp_a, v_dis_grp_r, 'Part 1', 1) RETURNING id INTO v_dis_grp_rp;
                                                        INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                        VALUES (991101, v_dis_grp_a, v_dis_grp_r, v_dis_grp_rp, 'C1', 1, 10, true) RETURNING id INTO v_dis_grp_rc;
                                                        INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_required, is_comment_required)
                                                        VALUES (991101, v_dis_grp_a, v_dis_grp_r, v_dis_grp_rc, 'K1', 1, 10, false, false, false);
                                                        UPDATE public.assignments SET grading_rubric_id = v_dis_grp_r WHERE id = v_dis_grp_a;

                                                        INSERT INTO public.assignment_grading_policies (assignment_id, class_id, enabled, assignee_pool, review_due_hours)
                                                        VALUES (v_dis_grp_a, 991101, true, 'graders', 72)
                                                        ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, profile_id = NULL, assignee_pool = 'graders', review_due_hours = 72;

                                                        INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                                                        VALUES (991101, v_dis_grp_a, 'Disabled Conflict Team')
                                                        RETURNING id INTO v_dis_grp_g;
                                                        INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                        VALUES (991101, v_dis_grp_a, v_dis_grp_g, pg_temp.p(11), pg_temp.p(1));

                                                        INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active)
                                                        VALUES (991101, v_dis_grp_a, v_dis_grp_g, 'org/dis-grp', 'dis-grp-sha', 1, 1, true)
                                                        RETURNING id INTO v_dis_grp_s;

                                                        PERFORM public._auto_assign_reviews_for_assignment(v_dis_grp_a);
                                                        SELECT id, assignee_profile_id INTO v_dis_grp_ra, v_dis_grp_grader
                                                        FROM public.review_assignments
                                                        WHERE assignment_id = v_dis_grp_a AND submission_id = v_dis_grp_s AND rubric_id = v_dis_grp_r;

                                                        -- Disable automation, add conflict for pg_temp.p(15), then add pg_temp.p(15) to the group:
                                                        UPDATE public.assignment_grading_policies SET enabled = false WHERE assignment_id = v_dis_grp_a;
                                                        INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, reason, created_by_profile_id)
                                                        VALUES (991101, v_dis_grp_grader, pg_temp.p(15), 'disabled-auto group conflict', pg_temp.p(1))
                                                        ON CONFLICT DO NOTHING;
                                                        INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                        VALUES (991101, v_dis_grp_a, v_dis_grp_g, pg_temp.p(15), pg_temp.p(1));
                                                        DELETE FROM public.grading_conflicts
                                                        WHERE class_id = 991101 AND grader_profile_id = v_dis_grp_grader AND student_profile_id = pg_temp.p(15);

                                                        PERFORM pg_temp.ok(
                                                          v_dis_grp_ra IS NOT NULL
                                                          AND EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_dis_grp_ra),
                                                          'adding a conflicted group member while automation is disabled preserves unstarted review instead of orphaning it'
                                                        );

                                                        -- Active submission skipped due to a stale review on a superseded
                                                        -- submission must report status='partial', stale_blocked_count >= 1,
                                                        -- and an actionable last_error warning.
                                                        DECLARE
                                                          v_stale_s_old bigint;
                                                          v_stale_s_new bigint;
                                                          v_stale_res jsonb;
                                                        BEGIN
                                                          UPDATE public.assignment_grading_policies
                                                          SET enabled = true, next_check_at = NULL
                                                          WHERE assignment_id = v_dis_grp_a;
                                                          INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                          VALUES (991101, v_dis_grp_a, pg_temp.p(9), 'org/stale-old', 'stale-old-sha', 1, 1, false)
                                                          RETURNING id INTO v_stale_s_old;
                                                          INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                          VALUES (991101, v_dis_grp_a, pg_temp.p(9), 'org/stale-new', 'stale-new-sha', 2, 1, true)
                                                          RETURNING id INTO v_stale_s_new;
                                                          INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
                                                          VALUES (v_stale_s_old, v_dis_grp_r, 991101, 'DisGrp Grading', 0, 0, 0)
                                                          ON CONFLICT (submission_id, rubric_id) DO NOTHING;
                                                          INSERT INTO public.review_assignments (
                                                            assignee_profile_id, submission_id, submission_review_id,
                                                            assignment_id, rubric_id, class_id, due_date
                                                          )
                                                          SELECT
                                                            pg_temp.p(3), v_stale_s_old, sr.id,
                                                            v_dis_grp_a, v_dis_grp_r, 991101, now() + interval '3 days'
                                                          FROM public.submission_reviews sr
                                                          WHERE sr.submission_id = v_stale_s_old AND sr.rubric_id = v_dis_grp_r;

                                                          v_stale_res := public._auto_assign_reviews_for_assignment(v_dis_grp_a);
                                                          PERFORM pg_temp.ok(
                                                            (v_stale_res->>'status') = 'partial'
                                                            AND COALESCE((v_stale_res->>'stale_blocked_count')::int, 0) >= 1
                                                            AND (v_stale_res->>'error') ILIKE '%superseded submission%'
                                                            AND COALESCE(
                                                              (public.get_assignment_auto_assign_coverage(v_dis_grp_a)->>'stale_blocked_submission_count')::int,
                                                              0
                                                            ) >= 1,
                                                            'auto-assign and coverage RPC report actionable warning when a stale review blocks an active submission'
                                                          );

                                                          -- Deleting the stale review must invalidate any deferred next_check_at
                                                          -- so the unblocked active submission is promptly picked up on the next tick.
                                                          UPDATE public.assignment_grading_policies
                                                          SET next_check_at = now() + interval '7 days'
                                                          WHERE assignment_id = v_dis_grp_a;
                                                          DELETE FROM public.review_assignments
                                                          WHERE assignment_id = v_dis_grp_a
                                                            AND submission_id = v_stale_s_old
                                                            AND rubric_id = v_dis_grp_r;
                                                          PERFORM pg_temp.ok(
                                                            (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_dis_grp_a) IS NULL,
                                                            'deleting a stale review that blocked an active submission invalidates deferred next_check_at'
                                                          );
                                                        END;

                                                        -- Teammate B without their own review_assignments row must be rejected
                                                        -- by finalize_submission_early if the shared group self-review is
                                                        -- already completed (without inserting a negative exception).
                                                        DECLARE
                                                          v_fin_g_a bigint;
                                                          v_fin_g_sr_rubric bigint;
                                                          v_fin_g_srs bigint;
                                                          v_fin_g_grp bigint;
                                                          v_fin_g_sub bigint;
                                                          v_fin_g_res json;
                                                          v_fin_g_exc_before integer;
                                                          v_stu15_uid text;
                                                        BEGIN
                                                          INSERT INTO public.assignment_self_review_settings (
                                                            class_id, enabled, allow_early, deadline_offset
                                                          ) VALUES (991101, true, true, 24)
                                                          RETURNING id INTO v_fin_g_srs;

                                                          INSERT INTO public.assignments (
                                                            class_id, title, slug, due_date, release_date,
                                                            group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups
                                                          ) VALUES (
                                                            991101, 'Group Shared SR Finalize Guard', 'grp-shared-sr-fin',
                                                            now() + interval '5 days', now() - interval '1 day',
                                                            'groups', v_fin_g_srs, true, true
                                                          ) RETURNING id INTO v_fin_g_a;

                                                          INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                          VALUES (991101, v_fin_g_a, 'Self Review', 'self-review')
                                                          RETURNING id INTO v_fin_g_sr_rubric;
                                                          UPDATE public.assignments SET self_review_rubric_id = v_fin_g_sr_rubric WHERE id = v_fin_g_a;

                                                          INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                                                          VALUES (991101, v_fin_g_a, 'FinSR Team')
                                                          RETURNING id INTO v_fin_g_grp;
                                                          INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                          VALUES
                                                            (991101, v_fin_g_a, v_fin_g_grp, pg_temp.p(11), pg_temp.p(1)),
                                                            (991101, v_fin_g_a, v_fin_g_grp, pg_temp.p(15), pg_temp.p(1));

                                                          INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active)
                                                          VALUES (991101, v_fin_g_a, v_fin_g_grp, 'org/fin-sr', 'fin-sr-sha', 1, 1, true)
                                                          RETURNING id INTO v_fin_g_sub;

                                                          -- Teammate A completed the shared self-review submission_reviews row;
                                                          -- Teammate B (pg_temp.p(15)) has NO review_assignments row.
                                                          INSERT INTO public.submission_reviews (
                                                            submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak,
                                                            completed_at, completed_by
                                                          ) VALUES (
                                                            v_fin_g_sub, v_fin_g_sr_rubric, 991101, 'Self Review', 0, 0, 0,
                                                            now(), pg_temp.p(11)
                                                          )
                                                          ON CONFLICT (submission_id, rubric_id) DO UPDATE
                                                            SET completed_at = EXCLUDED.completed_at,
                                                                completed_by = EXCLUDED.completed_by;

                                                          SELECT COUNT(*)::int INTO v_fin_g_exc_before
                                                          FROM public.assignment_due_date_exceptions
                                                          WHERE assignment_id = v_fin_g_a;

                                                          SELECT user_id::text INTO v_stu15_uid
                                                          FROM public.user_roles
                                                          WHERE class_id = 991101 AND private_profile_id = pg_temp.p(15) AND role = 'student'
                                                          LIMIT 1;
                                                          PERFORM set_config('request.jwt.claim.sub', v_stu15_uid, true);
                                                          v_fin_g_res := public.finalize_submission_early(v_fin_g_a, pg_temp.p(15));
                                                          PERFORM set_config('request.jwt.claim.sub', '', true);

                                                          PERFORM pg_temp.ok(
                                                            (v_fin_g_res->>'success')::boolean = false
                                                            AND (v_fin_g_res->>'error') = 'Self review already completed'
                                                            AND (
                                                              SELECT COUNT(*)::int FROM public.assignment_due_date_exceptions
                                                              WHERE assignment_id = v_fin_g_a
                                                            ) = v_fin_g_exc_before,
                                                            'finalize_submission_early rejects group teammate without review_assignment when shared self-review is already completed'
                                                          );

                                                          -- Former student (disabled student role under a different profile_id
                                                          -- sharing user_id with an active grader role) must be excluded from
                                                          -- grading their own group's submission in auto-assign AND manual RPCs.
                                                          DECLARE
                                                            v_uid_g_a bigint;
                                                            v_uid_g_r bigint;
                                                            v_uid_g_rp bigint;
                                                            v_uid_g_rc bigint;
                                                            v_uid_g_grp bigint;
                                                            v_uid_g_sub bigint;
                                                            v_uid_g_uid uuid;
                                                            v_uid_old_stu_priv uuid := gen_random_uuid();
                                                            v_uid_old_stu_pub uuid := gen_random_uuid();
                                                            v_uid_manual_rej boolean := false;
                                                            v_uid_bulk_res jsonb;
                                                          BEGIN
                                                            -- Give grader pg_temp.p(3) a disabled prior student profile sharing user_id:
                                                            SELECT user_id INTO v_uid_g_uid
                                                            FROM public.user_roles
                                                            WHERE class_id = 991101 AND private_profile_id = pg_temp.p(3)
                                                            LIMIT 1;
                                                            INSERT INTO public.profiles (id, class_id, is_private_profile, name)
                                                            VALUES
                                                              (v_uid_old_stu_priv, 991101, true, 'Former Student Private'),
                                                              (v_uid_old_stu_pub, 991101, false, 'Former Student Public');
                                                            INSERT INTO public.user_roles (
                                                              user_id, class_id, role, private_profile_id, public_profile_id, disabled
                                                            ) VALUES (
                                                              v_uid_g_uid, 991101, 'student', v_uid_old_stu_priv, v_uid_old_stu_pub, true
                                                            );

                                                            INSERT INTO public.assignments (
                                                              class_id, title, slug, due_date, release_date,
                                                              group_config, self_review_setting_id, skip_repo_setup, allow_student_formed_groups
                                                            ) VALUES (
                                                              991101, 'UserId Self Grade Guard', 'uid-self-grade-guard',
                                                              now() - interval '2 days', now() - interval '10 days',
                                                              'groups', v_rec_srs, true, true
                                                            ) RETURNING id INTO v_uid_g_a;

                                                            INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                            VALUES (991101, v_uid_g_a, 'UidGuard Grading', 'grading-review')
                                                            RETURNING id INTO v_uid_g_r;
                                                            INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                            VALUES (991101, v_uid_g_a, v_uid_g_r, 'P1', 1) RETURNING id INTO v_uid_g_rp;
                                                            INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                            VALUES (991101, v_uid_g_a, v_uid_g_r, v_uid_g_rp, 'C1', 1, 10, true) RETURNING id INTO v_uid_g_rc;
                                                            INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_required, is_comment_required)
                                                            VALUES (991101, v_uid_g_a, v_uid_g_r, v_uid_g_rc, 'K1', 1, 10, false, false, false);
                                                            UPDATE public.assignments SET grading_rubric_id = v_uid_g_r WHERE id = v_uid_g_a;

                                                            -- Restrict auto-assign pool ONLY to pg_temp.p(3) so if user_id expansion
                                                            -- failed, pg_temp.p(3) would be assigned their former student profile's group!
                                                            INSERT INTO public.assignment_grading_policies (
                                                              assignment_id, class_id, enabled, assignee_pool, grader_subset_profile_ids, review_due_hours
                                                            ) VALUES (
                                                              v_uid_g_a, 991101, true, 'graders', ARRAY[pg_temp.p(3)], 72
                                                            )
                                                            ON CONFLICT (assignment_id) DO UPDATE
                                                              SET enabled = true,
                                                                  profile_id = NULL,
                                                                  assignee_pool = 'graders',
                                                                  grader_subset_profile_ids = ARRAY[pg_temp.p(3)],
                                                                  review_due_hours = 72;

                                                            INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                                                            VALUES (991101, v_uid_g_a, 'Former Student Team')
                                                            RETURNING id INTO v_uid_g_grp;
                                                            INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                            VALUES
                                                              (991101, v_uid_g_a, v_uid_g_grp, pg_temp.p(11), pg_temp.p(1)),
                                                              (991101, v_uid_g_a, v_uid_g_grp, v_uid_old_stu_priv, pg_temp.p(1));

                                                            INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active)
                                                            VALUES (991101, v_uid_g_a, v_uid_g_grp, 'org/uid-guard', 'uid-guard-sha', 1, 1, true)
                                                            RETURNING id INTO v_uid_g_sub;

                                                            PERFORM public._auto_assign_reviews_for_assignment(v_uid_g_a);
                                                            PERFORM pg_temp.ok(
                                                              NOT EXISTS (
                                                                SELECT 1 FROM public.review_assignments
                                                                WHERE assignment_id = v_uid_g_a AND submission_id = v_uid_g_sub
                                                                  AND assignee_profile_id = pg_temp.p(3)
                                                              ),
                                                              'auto-assign excludes grader sharing user_id with disabled former student group member'
                                                            );

                                                            -- Manual RPCs must also reject assigning pg_temp.p(3) to v_uid_g_sub:
                                                            PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                            BEGIN
                                                              PERFORM public.save_manual_review_assignment(
                                                                991101, v_uid_g_a, v_uid_g_sub, v_uid_g_r, pg_temp.p(3), now() + interval '3 days', '{}'::bigint[]
                                                              );
                                                            EXCEPTION WHEN check_violation THEN
                                                              v_uid_manual_rej := true;
                                                            END;
                                                            v_uid_bulk_res := public.bulk_assign_reviews(
                                                              991101, v_uid_g_a, v_uid_g_r,
                                                              jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_uid_g_sub)),
                                                              now() + interval '3 days'
                                                            );
                                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                                            PERFORM pg_temp.ok(
                                                              v_uid_manual_rej = true AND (v_uid_bulk_res->>'success')::boolean = false,
                                                              'manual review RPCs reject self-grading via shared user_id across profiles'
                                                            );

                                                            -- Cross-profile user_id conflict helper must also catch self-grading
                                                            -- when the grader's former student profile joins a group after auto-assignment:
                                                            PERFORM pg_temp.ok(
                                                              public._grader_has_submission_conflict(991101, v_uid_g_a, pg_temp.p(3), NULL, v_uid_g_grp) = true
                                                              AND public._grader_has_submission_conflict(991101, v_uid_g_a, pg_temp.p(5), NULL, v_uid_g_grp) = false,
                                                              '_grader_has_submission_conflict detects cross-profile user_id self-grading for group submissions'
                                                            );

                                                            -- Durable async invalidation marker test:
                                                            -- If a stale review is deleted while a concurrent sweep holds the policy row lock
                                                            -- (or leaves last_error / future next_check_at), the durable invalidation marker in
                                                            -- assignment_grading_policy_invalidations guarantees _select_grading_automation_cron_assignments()
                                                            -- selects the assignment despite next_check_at > now() and last_error IS NOT NULL, and
                                                            -- _auto_assign_reviews_for_assignment() consumes the marker and assigns the active submission.
                                                            DECLARE
                                                              v_inv_a bigint;
                                                              v_inv_r bigint;
                                                              v_inv_rp bigint;
                                                              v_inv_rc bigint;
                                                              v_inv_s_old bigint;
                                                              v_inv_s_act bigint;
                                                              v_inv_sr_old bigint;
                                                              v_inv_stale_ra bigint;
                                                              v_inv_sel bigint[];
                                                            BEGIN
                                                              INSERT INTO public.assignments (
                                                                class_id, title, slug, due_date, release_date,
                                                                group_config, self_review_setting_id, skip_repo_setup
                                                              ) VALUES (
                                                                991101, 'Durable Invalidation A', 'durable-inv-a',
                                                                now() - interval '2 hours', now() - interval '5 days',
                                                                'individual', v_rec_srs, true
                                                              ) RETURNING id INTO v_inv_a;

                                                              INSERT INTO public.rubrics (class_id, assignment_id, name, review_round, is_private)
                                                              VALUES (991101, v_inv_a, 'Durable Inv Rubric', 'grading-review', true)
                                                              RETURNING id INTO v_inv_r;
                                                              UPDATE public.assignments SET grading_rubric_id = v_inv_r WHERE id = v_inv_a;

                                                              INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                              VALUES (991101, v_inv_a, v_inv_r, 'Part 1', 1)
                                                              RETURNING id INTO v_inv_rp;
                                                              INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                              VALUES (991101, v_inv_a, v_inv_r, v_inv_rp, 'Crit 1', 1, 100, true)
                                                              RETURNING id INTO v_inv_rc;
                                                              INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
                                                              VALUES (991101, v_inv_a, v_inv_r, v_inv_rc, 'Check 1', 1, 100, false, false, false);

                                                              INSERT INTO public.assignment_grading_policies (
                                                                assignment_id, class_id, enabled, assignee_pool, review_due_hours
                                                              ) VALUES (
                                                                v_inv_a, 991101, true, 'graders', 72
                                                              )
                                                              ON CONFLICT (assignment_id) DO UPDATE
                                                                SET enabled = true, profile_id = NULL, assignee_pool = 'graders', review_due_hours = 72;

                                                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
                                                              VALUES
                                                                (991101, v_inv_a, pg_temp.p(11), 'org/durable-inv', 'inv-sha-old', 1, 1, false, now() - interval '3 hours'),
                                                                (991101, v_inv_a, pg_temp.p(11), 'org/durable-inv', 'inv-sha-act', 2, 1, true, now() - interval '2 hours');
                                                              SELECT id INTO v_inv_s_old FROM public.submissions WHERE assignment_id = v_inv_a AND sha = 'inv-sha-old';
                                                              SELECT id INTO v_inv_s_act FROM public.submissions WHERE assignment_id = v_inv_a AND sha = 'inv-sha-act';

                                                              INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, tweak)
                                                              VALUES (991101, v_inv_s_old, v_inv_r, 'Durable Inv Rubric', 0, 0)
                                                              ON CONFLICT (submission_id, rubric_id) DO UPDATE SET name = EXCLUDED.name
                                                              RETURNING id INTO v_inv_sr_old;

                                                              INSERT INTO public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date)
                                                              VALUES (991101, v_inv_a, v_inv_s_old, v_inv_sr_old, v_inv_r, pg_temp.p(3), now() + interval '2 days')
                                                              RETURNING id INTO v_inv_stale_ra;

                                                              -- First sweep sees stale-blocked submission and records last_error.
                                                              -- First verify that even when last_run_at IS NOT NULL and last_error IS NULL (i.e. a prior
                                                              -- sweep already ran before this stale-blocked submission existed), cron selection schedules
                                                              -- one diagnostic sweep so last_error surfaces the stale-review warning, and does NOT keep
                                                              -- rescanning unchanged blockers afterward.
                                                              UPDATE public.assignment_grading_policies
                                                              SET last_run_at = now() - interval '1 hour',
                                                                  last_error = NULL,
                                                                  next_check_at = NULL
                                                              WHERE assignment_id = v_inv_a;

                                                              v_inv_sel := public._select_grading_automation_cron_assignments();
                                                              PERFORM pg_temp.ok(
                                                                v_inv_a = ANY(v_inv_sel),
                                                                '_select_grading_automation_cron_assignments schedules diagnostic sweep for newly stale-blocked submission'
                                                              );

                                                              PERFORM public._auto_assign_reviews_for_assignment(v_inv_a);
                                                              -- Even after 15-minute error backoff elapses, an unchanged stale blocker is NOT rescanned.
                                                              UPDATE public.assignment_grading_policies
                                                              SET last_run_at = now() - interval '30 minutes'
                                                              WHERE assignment_id = v_inv_a;
                                                              v_inv_sel := public._select_grading_automation_cron_assignments();
                                                              PERFORM pg_temp.ok(
                                                                NOT (v_inv_a = ANY(v_inv_sel)),
                                                                '_select_grading_automation_cron_assignments does not repeatedly rescan unchanged stale blockers once reported'
                                                              );

                                                              -- Simulate another student's future extension setting next_check_at > now()
                                                              -- while last_run_at is newer than v_inv_s_act.created_at.
                                                              UPDATE public.assignment_grading_policies
                                                              SET next_check_at = now() + interval '1 day',
                                                                  last_run_at = now()
                                                              WHERE assignment_id = v_inv_a;

                                                              -- Deleting the stale review while last_error IS NOT NULL records a durable marker
                                                              -- AND clears next_check_at; even if a concurrent sweep then overwrites next_check_at
                                                              -- back to the future, the marker guarantees immediate selection on the next cron tick.
                                                              DELETE FROM public.review_assignments WHERE id = v_inv_stale_ra;
                                                              PERFORM pg_temp.ok(
                                                                EXISTS (
                                                                  SELECT 1 FROM public.assignment_grading_policy_invalidations
                                                                  WHERE assignment_id = v_inv_a
                                                                ),
                                                                'deleting stale review with active last_error records durable invalidation marker'
                                                              );

                                                              -- Simulate the concurrent sweep finishing after the delete and persisting a future next_check_at
                                                              UPDATE public.assignment_grading_policies
                                                              SET next_check_at = now() + interval '1 day',
                                                                  last_run_at = now()
                                                              WHERE assignment_id = v_inv_a;

                                                              v_inv_sel := public._select_grading_automation_cron_assignments();
                                                              PERFORM pg_temp.ok(
                                                                v_inv_a = ANY(v_inv_sel),
                                                                '_select_grading_automation_cron_assignments honors durable invalidation marker despite future next_check_at and last_error'
                                                              );

                                                              -- Running the sweep consumes the marker and assigns the newly unblocked active submission.
                                                              PERFORM public._auto_assign_reviews_for_assignment(v_inv_a);
                                                              PERFORM pg_temp.ok(
                                                                NOT EXISTS (
                                                                  SELECT 1 FROM public.assignment_grading_policy_invalidations
                                                                  WHERE assignment_id = v_inv_a
                                                                )
                                                                AND EXISTS (
                                                                  SELECT 1 FROM public.review_assignments
                                                                  WHERE assignment_id = v_inv_a
                                                                    AND submission_id = v_inv_s_act
                                                                    AND rubric_id = v_inv_r
                                                                ),
                                                                'sweep consumes durable invalidation marker and assigns newly unblocked active submission'
                                                              );

                                                              -- CLI stale-row repair tests:
                                                              -- 1. Phase 2 retargeting onto an active submission whose destination submission_reviews
                                                              --    is already completed & released must reopen & unrelease that submission_reviews row.
                                                              -- 2. Reusing a stale auto-assigned review on an inactive submission preserves its
                                                              --    auto_assigned_review_assignments marker so future deadline adjustments still work.
                                                              -- 3. save_manual_review_assignment & bulk_assign_reviews reject active ingestion_pending submissions.
                                                              DECLARE
                                                                v_rep_s_old bigint;
                                                                v_rep_s_new bigint;
                                                                v_rep_s_pend bigint;
                                                                v_rep_sr_new bigint;
                                                                v_rep_ra_id bigint;
                                                                v_rep_assignee uuid;
                                                                v_rep_bulk_res jsonb;
                                                                v_pend_manual_rej boolean := false;
                                                                v_pend_bulk_res jsonb;
                                                              BEGIN
                                                                -- Auto-assigned review from the sweep above sits on v_inv_s_act; capture it and supersede v_inv_s_act.
                                                                SELECT ra.id, ra.assignee_profile_id
                                                                INTO v_rep_ra_id, v_rep_assignee
                                                                FROM public.review_assignments ra
                                                                WHERE ra.assignment_id = v_inv_a
                                                                  AND ra.submission_id = v_inv_s_act
                                                                  AND ra.rubric_id = v_inv_r
                                                                LIMIT 1;
                                                                v_rep_s_old := v_inv_s_act;

                                                                UPDATE public.submissions SET is_active = false WHERE id = v_rep_s_old;
                                                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                                VALUES (991101, v_inv_a, pg_temp.p(11), 'org/durable-inv', 'inv-sha-new', 3, 1, true)
                                                                RETURNING id INTO v_rep_s_new;

                                                                INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, tweak, completed_at, completed_by, released)
                                                                VALUES (991101, v_rep_s_new, v_inv_r, 'Durable Inv Rubric', 100, 0, now(), pg_temp.p(1), true)
                                                                ON CONFLICT (submission_id, rubric_id) DO UPDATE
                                                                  SET completed_at = now(), completed_by = pg_temp.p(1), released = true
                                                                RETURNING id INTO v_rep_sr_new;

                                                                -- Also create a pending active submission for another student (pg_temp.p(13)) to test readiness checks.
                                                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending)
                                                                VALUES (991101, v_inv_a, pg_temp.p(13), 'org/durable-inv-13', 'inv-sha-pend', 1, 1, true, true)
                                                                RETURNING id INTO v_rep_s_pend;

                                                                -- Backdate the stale automated review's due_date to simulate a repair happening in a
                                                                -- later transaction (where now() + review_due_hours > OLD.due_date), AND pass a different
                                                                -- p_due_date, proving Phase 2 neither recalculates due_date nor strips automation ownership.
                                                                DECLARE
                                                                  v_rep_orig_due timestamptz := now() - interval '1 hour';
                                                                BEGIN
                                                                  PERFORM set_config('pawtograder.in_auto_assign_reviews', '1', true);
                                                                  UPDATE public.review_assignments
                                                                  SET due_date = v_rep_orig_due
                                                                  WHERE id = v_rep_ra_id;
                                                                  PERFORM set_config('pawtograder.in_auto_assign_reviews', '0', true);

                                                                  -- Simulate a previously recorded superseded-submission last_error right before
                                                                  -- CLI Phase 2 repairs the stale review (matching the real production sequence),
                                                                  -- verifying Phase 2 records a durable invalidation marker so the next cron tick
                                                                  -- clears last_error without waiting for the 15-minute error backoff.
                                                                  UPDATE public.assignment_grading_policies
                                                                  SET last_error = '1 active submission(s) skipped because a review assignment for the same student/group still points to a superseded submission. Reassign or repair the stale review(s).',
                                                                      last_run_at = now(),
                                                                      next_check_at = NULL
                                                                  WHERE assignment_id = v_inv_a;

                                                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                  v_rep_bulk_res := public.bulk_assign_reviews(
                                                                    991101, v_inv_a, v_inv_r,
                                                                    jsonb_build_array(jsonb_build_object(
                                                                      'assignee_profile_id', v_rep_assignee,
                                                                      'submission_id', v_rep_s_old
                                                                    )),
                                                                    v_rep_orig_due + interval '7 days'
                                                                  );
                                                                  BEGIN
                                                                    PERFORM public.save_manual_review_assignment(
                                                                      991101, v_inv_a, v_rep_s_pend, v_inv_r, v_rep_assignee, now() + interval '3 days', '{}'::bigint[]
                                                                    );
                                                                  EXCEPTION WHEN check_violation THEN
                                                                    v_pend_manual_rej := true;
                                                                  END;
                                                                  v_pend_bulk_res := public.bulk_assign_reviews(
                                                                    991101, v_inv_a, v_inv_r,
                                                                    jsonb_build_array(jsonb_build_object(
                                                                      'assignee_profile_id', v_rep_assignee,
                                                                      'submission_id', v_rep_s_pend
                                                                    )),
                                                                    now() + interval '3 days'
                                                                  );
                                                                  PERFORM set_config('request.jwt.claim.sub', '', true);

                                                                  PERFORM pg_temp.ok(
                                                                    (v_rep_bulk_res->>'success')::boolean = true
                                                                    AND (v_rep_bulk_res->>'assignments_retargeted')::integer = 1
                                                                    AND (SELECT submission_id FROM public.review_assignments WHERE id = v_rep_ra_id) = v_rep_s_new
                                                                    AND (SELECT due_date FROM public.review_assignments WHERE id = v_rep_ra_id) = v_rep_orig_due
                                                                    AND (SELECT completed_at IS NULL AND released = false FROM public.submission_reviews WHERE id = v_rep_sr_new),
                                                                    'CLI stale-row repair Phase 2 reopens destination submission_reviews and preserves original due_date'
                                                                  );
                                                                  PERFORM pg_temp.ok(
                                                                    EXISTS (
                                                                      SELECT 1 FROM public.auto_assigned_review_assignments
                                                                      WHERE review_assignment_id = v_rep_ra_id
                                                                    ),
                                                                    'CLI stale-row repair preserves auto_assigned_review_assignments marker even when called with a different p_due_date'
                                                                  );
                                                                  PERFORM pg_temp.ok(
                                                                    v_pend_manual_rej = true AND (v_pend_bulk_res->>'success')::boolean = false,
                                                                    'manual review assignment RPCs reject active submissions with ingestion_pending = true'
                                                                  );

                                                                  -- Verify resolved superseded-submission warning clears on next cron sweep:
                                                                  -- Phase 2 repaired the last stale review above and recorded a durable invalidation
                                                                  -- marker despite last_run_at = now(), so _select_grading_automation_cron_assignments()
                                                                  -- schedules one diagnostic sweep even with 0 uncovered submissions remaining and
                                                                  -- clears last_error back to NULL.
                                                                  v_inv_sel := public._select_grading_automation_cron_assignments();
                                                                  PERFORM pg_temp.ok(
                                                                    v_inv_a = ANY(v_inv_sel),
                                                                    '_select_grading_automation_cron_assignments schedules diagnostic sweep to clear resolved superseded-submission warning'
                                                                  );
                                                                  PERFORM public._auto_assign_reviews_for_assignment(v_inv_a);
                                                                  PERFORM pg_temp.ok(
                                                                    (SELECT last_error IS NULL FROM public.assignment_grading_policies WHERE assignment_id = v_inv_a),
                                                                    'diagnostic sweep clears resolved superseded-submission last_error'
                                                                  );

                                                                  -- Verify save_manual_review_assignment preserves live due_date when p_due_date IS NULL
                                                                  -- during an edit (protecting concurrent automated deadline extensions).
                                                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                  PERFORM public.save_manual_review_assignment(
                                                                    991101, v_inv_a, v_rep_s_new, v_inv_r,
                                                                    CASE WHEN v_rep_assignee = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END,
                                                                    NULL, '{}'::bigint[], NULL, 0, v_rep_ra_id
                                                                  );
                                                                  PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                  PERFORM pg_temp.ok(
                                                                    (SELECT due_date FROM public.review_assignments WHERE id = v_rep_ra_id) = v_rep_orig_due,
                                                                    'save_manual_review_assignment preserves live due_date when p_due_date is omitted on edit'
                                                                  );

                                                                  -- Verify save_manual_review_assignment rejects stale submission_id when p_preserve_rubric_parts = true
                                                                  -- (protecting against concurrent retargeting while EditReviewAssignmentModal is open),
                                                                  -- AND verify Phase 2 retargeting succeeds when the new active submission has NO pre-existing
                                                                  -- submission_reviews row (ensured_sr CTE RETURNING join).
                                                                  DECLARE
                                                                    v_stale_edit_rej boolean := false;
                                                                    v_no_sr_new bigint;
                                                                    v_no_sr_res jsonb;
                                                                    v_no_sr_ra_assignee uuid;
                                                                  BEGIN
                                                                    SELECT assignee_profile_id INTO v_no_sr_ra_assignee
                                                                    FROM public.review_assignments
                                                                    WHERE id = v_rep_ra_id;

                                                                    PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                    BEGIN
                                                                      PERFORM public.save_manual_review_assignment(
                                                                        991101, v_inv_a, v_rep_s_old, v_inv_r, v_no_sr_ra_assignee,
                                                                        NULL, '{}'::bigint[], NULL, 0, v_rep_ra_id, true
                                                                      );
                                                                    EXCEPTION WHEN check_violation THEN
                                                                      v_stale_edit_rej := true;
                                                                    END;
                                                                    PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                    PERFORM pg_temp.ok(
                                                                      v_stale_edit_rej = true,
                                                                      'save_manual_review_assignment with p_preserve_rubric_parts rejects stale submission_id after concurrent retarget'
                                                                    );

                                                                    -- Create a brand-new active submission and delete any auto-created submission_reviews row
                                                                    -- so Phase 2 must INSERT into submission_reviews via ensured_sr and join its RETURNING output.
                                                                    UPDATE public.submissions SET is_active = false WHERE id = v_rep_s_new;
                                                                    INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                                    VALUES (991101, v_inv_a, pg_temp.p(11), 'org/durable-inv', 'inv-sha-nosr', 4, 1, true)
                                                                    RETURNING id INTO v_no_sr_new;
                                                                    UPDATE public.submissions SET grading_review_id = NULL WHERE id = v_no_sr_new;
                                                                    DELETE FROM public.submission_reviews
                                                                    WHERE submission_id = v_no_sr_new AND rubric_id = v_inv_r;

                                                                    PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                    v_no_sr_res := public.bulk_assign_reviews(
                                                                      991101, v_inv_a, v_inv_r,
                                                                      jsonb_build_array(jsonb_build_object(
                                                                        'assignee_profile_id', v_no_sr_ra_assignee,
                                                                        'submission_id', v_rep_s_new
                                                                      )),
                                                                      now() + interval '5 days'
                                                                    );
                                                                    PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                    PERFORM pg_temp.ok(
                                                                      (v_no_sr_res->>'success')::boolean = true
                                                                      AND (v_no_sr_res->>'assignments_retargeted')::integer = 1
                                                                      AND (SELECT submission_id FROM public.review_assignments WHERE id = v_rep_ra_id) = v_no_sr_new,
                                                                      'CLI stale-row repair Phase 2 joins ensured_sr RETURNING output when destination submission has no pre-existing submission_reviews row'
                                                                    );

                                                                    -- Order-independence test for splitting an automated whole-rubric review with a
                                                                    -- mixed manifest [A: whole, A: Part 1, B: Part 2]: processing A: whole first must
                                                                    -- NOT strip A's automation marker before A: Part 1 narrows A to Part 1.
                                                                    DECLARE
                                                                      v_ord_rp2 bigint;
                                                                      v_ord_rc2 bigint;
                                                                      v_ord_other uuid := CASE WHEN v_no_sr_ra_assignee = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;
                                                                      v_ord_res jsonb;
                                                                    BEGIN
                                                                      INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                                      VALUES (991101, v_inv_a, v_inv_r, 'Part 2', 2)
                                                                      RETURNING id INTO v_ord_rp2;
                                                                      INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                                      VALUES (991101, v_inv_a, v_inv_r, v_ord_rp2, 'Crit 2', 2, 50, true)
                                                                      RETURNING id INTO v_ord_rc2;
                                                                      INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
                                                                      VALUES (991101, v_inv_a, v_inv_r, v_ord_rc2, 'Check 2', 2, 50, false, false, false);

                                                                      -- Ensure v_rep_ra_id is marked auto-assigned & whole-rubric before mixed split.
                                                                      INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id, review_due_hours)
                                                                      VALUES (v_rep_ra_id, 991101, 72)
                                                                      ON CONFLICT (review_assignment_id) DO NOTHING;

                                                                      PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                      v_ord_res := public.bulk_assign_reviews(
                                                                        991101, v_inv_a, v_inv_r,
                                                                        jsonb_build_array(
                                                                          jsonb_build_object('assignee_profile_id', v_no_sr_ra_assignee, 'submission_id', v_no_sr_new),
                                                                          jsonb_build_object('assignee_profile_id', v_no_sr_ra_assignee, 'submission_id', v_no_sr_new, 'rubric_part_id', v_inv_rp),
                                                                          jsonb_build_object('assignee_profile_id', v_ord_other, 'submission_id', v_no_sr_new, 'rubric_part_id', v_ord_rp2)
                                                                        ),
                                                                        now() + interval '5 days'
                                                                      );
                                                                      PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                      PERFORM pg_temp.ok(
                                                                        (v_ord_res->>'success')::boolean = true
                                                                        AND (
                                                                          SELECT array_agg(rarp.rubric_part_id ORDER BY rarp.rubric_part_id)
                                                                          FROM public.review_assignment_rubric_parts rarp
                                                                          WHERE rarp.review_assignment_id = v_rep_ra_id
                                                                        ) = ARRAY[v_inv_rp],
                                                                        'bulk_assign_reviews mixed [A: whole, A: Part 1, B: Part 2] narrows automated A to Part 1 regardless of order'
                                                                      );

                                                                      -- Reassigning away from v_no_sr_ra_assignee (who now covers ONLY Part 1)
                                                                      -- with a stale draft that still includes Part 2 (or whole-rubric) must fail
                                                                      -- so Part 2 (owned by v_ord_other) is never duplicated.
                                                                      DECLARE
                                                                        v_shrink_part_res jsonb;
                                                                        v_shrink_whole_res jsonb;
                                                                      BEGIN
                                                                        PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                        v_shrink_part_res := public.bulk_assign_reviews(
                                                                          991101, v_inv_a, v_inv_r,
                                                                          jsonb_build_array(
                                                                            jsonb_build_object('assignee_profile_id', pg_temp.p(1), 'submission_id', v_no_sr_new, 'rubric_part_id', v_inv_rp),
                                                                            jsonb_build_object('assignee_profile_id', pg_temp.p(1), 'submission_id', v_no_sr_new, 'rubric_part_id', v_ord_rp2)
                                                                          ),
                                                                          now() + interval '5 days',
                                                                          v_no_sr_ra_assignee
                                                                        );
                                                                        PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                        PERFORM pg_temp.ok(
                                                                          (v_shrink_part_res->>'success')::boolean = false
                                                                          AND v_shrink_part_res->>'error_code' = '23514'
                                                                          AND v_shrink_part_res->>'error' ILIKE '%changed rubric parts%',
                                                                          'bulk_assign_reviews replacement rejects stale part-scoped draft when source coverage shrank'
                                                                        );

                                                                        PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                        v_shrink_whole_res := public.bulk_assign_reviews(
                                                                          991101, v_inv_a, v_inv_r,
                                                                          jsonb_build_array(
                                                                            jsonb_build_object('assignee_profile_id', pg_temp.p(1), 'submission_id', v_no_sr_new)
                                                                          ),
                                                                          now() + interval '5 days',
                                                                          v_no_sr_ra_assignee
                                                                        );
                                                                        PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                        PERFORM pg_temp.ok(
                                                                          (v_shrink_whole_res->>'success')::boolean = false
                                                                          AND v_shrink_whole_res->>'error_code' = '23514'
                                                                          AND v_shrink_whole_res->>'error' ILIKE '%changed rubric parts%',
                                                                          'bulk_assign_reviews replacement rejects stale whole-rubric draft when source is part-scoped'
                                                                        );

                                                                        -- Exact matching part-scoped replacement draft for Part 1 succeeds cleanly.
                                                                        PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                        v_ord_res := public.bulk_assign_reviews(
                                                                          991101, v_inv_a, v_inv_r,
                                                                          jsonb_build_array(
                                                                            jsonb_build_object('assignee_profile_id', pg_temp.p(1), 'submission_id', v_no_sr_new, 'rubric_part_id', v_inv_rp)
                                                                          ),
                                                                          now() + interval '5 days',
                                                                          v_no_sr_ra_assignee
                                                                        );
                                                                        PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                        PERFORM pg_temp.ok(
                                                                          (v_ord_res->>'success')::boolean = true
                                                                          AND NOT EXISTS (
                                                                            SELECT 1 FROM public.review_assignments
                                                                            WHERE submission_id = v_no_sr_new AND rubric_id = v_inv_r
                                                                              AND assignee_profile_id = v_no_sr_ra_assignee
                                                                          )
                                                                          AND EXISTS (
                                                                            SELECT 1 FROM public.review_assignments ra
                                                                            JOIN public.review_assignment_rubric_parts rarp ON rarp.review_assignment_id = ra.id
                                                                            WHERE ra.submission_id = v_no_sr_new AND ra.rubric_id = v_inv_r
                                                                              AND ra.assignee_profile_id = pg_temp.p(1)
                                                                              AND rarp.rubric_part_id = v_inv_rp
                                                                          ),
                                                                          'bulk_assign_reviews replacement succeeds when draft coverage matches shrunk source coverage'
                                                                        );

                                                                        -- Changing the rubric on an existing review for an unready/inactive submission
                                                                        -- via save_manual_review_assignment must NOT bypass readiness checks.
                                                                        DECLARE
                                                                          v_alt_r bigint;
                                                                          v_p1_ra_id bigint;
                                                                          v_rubric_chg_rej boolean := false;
                                                                        BEGIN
                                                                          INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                          VALUES (991101, v_inv_a, 'Alt Rubric', 'grading-review')
                                                                          RETURNING id INTO v_alt_r;

                                                                          SELECT ra.id INTO v_p1_ra_id
                                                                          FROM public.review_assignments ra
                                                                          WHERE ra.submission_id = v_no_sr_new
                                                                            AND ra.rubric_id = v_inv_r
                                                                            AND ra.assignee_profile_id = pg_temp.p(1)
                                                                          LIMIT 1;

                                                                          UPDATE public.submissions SET ingestion_pending = true WHERE id = v_no_sr_new;

                                                                          BEGIN
                                                                            PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                            PERFORM public.save_manual_review_assignment(
                                                                              p_class_id => 991101,
                                                                              p_assignment_id => v_inv_a,
                                                                              p_submission_id => v_no_sr_new,
                                                                              p_rubric_id => v_alt_r,
                                                                              p_assignee_profile_id => pg_temp.p(1),
                                                                              p_due_date => now() + interval '5 days',
                                                                              p_rubric_part_ids => '{}'::bigint[],
                                                                              p_review_assignment_id => v_p1_ra_id
                                                                            );
                                                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                          EXCEPTION WHEN check_violation THEN
                                                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                            v_rubric_chg_rej := true;
                                                                          END;

                                                                          UPDATE public.submissions SET ingestion_pending = false WHERE id = v_no_sr_new;

                                                                          PERFORM pg_temp.ok(
                                                                            v_rubric_chg_rej = true,
                                                                            'save_manual_review_assignment enforces ingestion readiness when changing a review rubric on the same submission'
                                                                          );

                                                                          -- save_manual_review_assignment uses manage_review_assignments capability:
                                                                          -- default grader (without capability) is rejected, while a custom grader
                                                                          -- role granted manage_review_assignments can save manual review assignments.
                                                                          DECLARE
                                                                            v_orig_g1_role_id bigint;
                                                                            v_head_ta_role_id bigint;
                                                                            v_g1_denied boolean := false;
                                                                            v_head_ta_saved_id bigint;
                                                                          BEGIN
                                                                            BEGIN
                                                                              PERFORM pg_temp.as_user(pg_temp.u('g1'));
                                                                              PERFORM public.save_manual_review_assignment(
                                                                                p_class_id => 991101,
                                                                                p_assignment_id => v_inv_a,
                                                                                p_submission_id => v_no_sr_new,
                                                                                p_rubric_id => v_inv_r,
                                                                                p_assignee_profile_id => pg_temp.p(1),
                                                                                p_due_date => now() + interval '6 days',
                                                                                p_review_assignment_id => v_p1_ra_id,
                                                                                p_preserve_rubric_parts => true
                                                                              );
                                                                              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
                                                                            EXCEPTION WHEN insufficient_privilege THEN
                                                                              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
                                                                              v_g1_denied := true;
                                                                            END;
                                                                            PERFORM pg_temp.ok(
                                                                              v_g1_denied = true,
                                                                              'save_manual_review_assignment denies grader without manage_review_assignments'
                                                                            );

                                                                            SELECT class_role_id INTO v_orig_g1_role_id
                                                                            FROM public.user_roles
                                                                            WHERE class_id = 991101 AND user_id = pg_temp.u('g1') AND role = 'grader';

                                                                            INSERT INTO public.class_roles (class_id, name)
                                                                            VALUES (991101, 'Head TA Test')
                                                                            RETURNING id INTO v_head_ta_role_id;
                                                                            INSERT INTO public.role_capabilities (role_id, capability)
                                                                            VALUES (v_head_ta_role_id, 'manage_review_assignments'),
                                                                                   (v_head_ta_role_id, 'grade_submissions')
                                                                            ON CONFLICT DO NOTHING;
                                                                            UPDATE public.user_roles
                                                                            SET class_role_id = v_head_ta_role_id
                                                                            WHERE class_id = 991101 AND user_id = pg_temp.u('g1') AND role = 'grader';

                                                                            PERFORM pg_temp.as_user(pg_temp.u('g1'));
                                                                            v_head_ta_saved_id := public.save_manual_review_assignment(
                                                                              p_class_id => 991101,
                                                                              p_assignment_id => v_inv_a,
                                                                              p_submission_id => v_no_sr_new,
                                                                              p_rubric_id => v_inv_r,
                                                                              p_assignee_profile_id => pg_temp.p(1),
                                                                              p_due_date => now() + interval '6 days',
                                                                              p_review_assignment_id => v_p1_ra_id,
                                                                              p_preserve_rubric_parts => true
                                                                            );
                                                                            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

                                                                            UPDATE public.user_roles
                                                                            SET class_role_id = v_orig_g1_role_id
                                                                            WHERE class_id = 991101 AND user_id = pg_temp.u('g1') AND role = 'grader';

                                                                            PERFORM pg_temp.ok(
                                                                              v_head_ta_saved_id = v_p1_ra_id,
                                                                              'save_manual_review_assignment allows custom grader role with manage_review_assignments'
                                                                            );

                                                                            -- Expanding a part-scoped review (Part 1) to whole-rubric OR replacing it
                                                                            -- with Part 2 on an ingestion_pending submission must enforce readiness,
                                                                            -- while preserving live parts (assignee/due-date edit) remains allowed.
                                                                            DECLARE
                                                                              v_expand_whole_rej boolean := false;
                                                                              v_expand_part_rej boolean := false;
                                                                              v_relink_sub bigint;
                                                                              v_relink_sr bigint;
                                                                            BEGIN
                                                                              UPDATE public.submissions SET ingestion_pending = true WHERE id = v_no_sr_new;

                                                                              BEGIN
                                                                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                PERFORM public.save_manual_review_assignment(
                                                                                  p_class_id => 991101,
                                                                                  p_assignment_id => v_inv_a,
                                                                                  p_submission_id => v_no_sr_new,
                                                                                  p_rubric_id => v_inv_r,
                                                                                  p_assignee_profile_id => pg_temp.p(1),
                                                                                  p_due_date => now() + interval '6 days',
                                                                                  p_rubric_part_ids => '{}'::bigint[],
                                                                                  p_review_assignment_id => v_p1_ra_id
                                                                                );
                                                                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                              EXCEPTION WHEN check_violation THEN
                                                                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                                v_expand_whole_rej := true;
                                                                              END;

                                                                              BEGIN
                                                                                PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                PERFORM public.save_manual_review_assignment(
                                                                                  p_class_id => 991101,
                                                                                  p_assignment_id => v_inv_a,
                                                                                  p_submission_id => v_no_sr_new,
                                                                                  p_rubric_id => v_inv_r,
                                                                                  p_assignee_profile_id => pg_temp.p(1),
                                                                                  p_due_date => now() + interval '6 days',
                                                                                  p_rubric_part_ids => ARRAY[v_ord_rp2],
                                                                                  p_review_assignment_id => v_p1_ra_id
                                                                                );
                                                                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                              EXCEPTION WHEN check_violation THEN
                                                                                PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                                v_expand_part_rej := true;
                                                                              END;

                                                                              UPDATE public.submissions SET ingestion_pending = false WHERE id = v_no_sr_new;

                                                                              PERFORM pg_temp.ok(
                                                                                v_expand_whole_rej = true AND v_expand_part_rej = true,
                                                                                'save_manual_review_assignment enforces ingestion readiness when expanding or replacing assigned rubric parts'
                                                                              );

                                                                              -- Verify save_manual_review_assignment links submissions.grading_review_id
                                                                              -- when missing (e.g. rubric added after submission creation).
                                                                              UPDATE public.submissions SET is_active = false WHERE id = v_no_sr_new;
                                                                              INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active)
                                                                              VALUES (991101, v_inv_a, pg_temp.p(11), 'org/durable-inv', 'inv-sha-relink', 5, 1, true)
                                                                              RETURNING id INTO v_relink_sub;
                                                                              UPDATE public.submissions SET grading_review_id = NULL WHERE id = v_relink_sub;
                                                                              DELETE FROM public.submission_reviews WHERE submission_id = v_relink_sub AND rubric_id = v_inv_r;

                                                                              PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                              PERFORM public.save_manual_review_assignment(
                                                                                p_class_id => 991101,
                                                                                p_assignment_id => v_inv_a,
                                                                                p_submission_id => v_relink_sub,
                                                                                p_rubric_id => v_inv_r,
                                                                                p_assignee_profile_id => pg_temp.p(1),
                                                                                p_due_date => now() + interval '5 days'
                                                                              );
                                                                              PERFORM set_config('request.jwt.claim.sub', '', true);

                                                                              SELECT sr.id INTO v_relink_sr
                                                                              FROM public.submission_reviews sr
                                                                              WHERE sr.submission_id = v_relink_sub AND sr.rubric_id = v_inv_r;

                                                                              PERFORM pg_temp.ok(
                                                                                v_relink_sr IS NOT NULL
                                                                                AND (SELECT grading_review_id FROM public.submissions WHERE id = v_relink_sub) = v_relink_sr,
                                                                                'save_manual_review_assignment links submissions.grading_review_id when creating a grading review'
                                                                              );

                                                                              -- Verify check_assignment_deadlines_passed gives a full usable completion window
                                                                              -- when delayed file sync finishes after the original submission deadline.
                                                                              DECLARE
                                                                                v_dsr_set bigint;
                                                                                v_dsr_a bigint;
                                                                                v_dsr_rub bigint;
                                                                                v_dsr_sub bigint;
                                                                                v_dsr_due timestamptz;
                                                                              BEGIN
                                                                                INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset, allow_early)
                                                                                VALUES (991101, true, 24, false)
                                                                                RETURNING id INTO v_dsr_set;

                                                                                INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, self_review_setting_id, group_config)
                                                                                VALUES (991101, 'Delayed SR Window', 'delayed-sr-window', now() - interval '25 hours', now() - interval '48 hours', v_dsr_set, 'individual')
                                                                                RETURNING id INTO v_dsr_a;

                                                                                INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                VALUES (991101, v_dsr_a, 'Delayed Self Review', 'self-review')
                                                                                RETURNING id INTO v_dsr_rub;

                                                                                UPDATE public.assignments SET self_review_rubric_id = v_dsr_rub WHERE id = v_dsr_a;

                                                                                INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending, created_at)
                                                                                VALUES (991101, v_dsr_a, pg_temp.p(11), 'org/delayed-sr', 'delayed-sr-sha', 1, 1, true, false, now() - interval '26 hours')
                                                                                RETURNING id INTO v_dsr_sub;

                                                                                -- File sync completed now (25h after the deadline).
                                                                                INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents)
                                                                                VALUES (991101, v_dsr_sub, pg_temp.p(11), 'main.py', 'print(1)');

                                                                                PERFORM public.check_assignment_deadlines_passed();

                                                                                SELECT ra.due_date INTO v_dsr_due
                                                                                FROM public.review_assignments ra
                                                                                WHERE ra.assignment_id = v_dsr_a
                                                                                  AND ra.submission_id = v_dsr_sub
                                                                                  AND ra.rubric_id = v_dsr_rub
                                                                                  AND ra.assignee_profile_id = pg_temp.p(11);

                                                                                PERFORM pg_temp.ok(
                                                                                  v_dsr_due IS NOT NULL
                                                                                  AND v_dsr_due > now() + interval '23 hours',
                                                                                  'check_assignment_deadlines_passed gives delayed-ingestion self-reviews a full completion window instead of an already-overdue deadline'
                                                                                );

                                                                                -- By contrast, a submission whose files WERE ready before the deadline
                                                                                -- does NOT get its expired self-review window reset to NOW() + offset.
                                                                                DECLARE
                                                                                  v_old_ready_sub bigint;
                                                                                  v_old_ready_due timestamptz;
                                                                                BEGIN
                                                                                  INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending, created_at)
                                                                                  VALUES (991101, v_dsr_a, pg_temp.p(9), 'org/old-ready-sr', 'old-ready-sha', 1, 1, true, false, now() - interval '26 hours')
                                                                                  RETURNING id INTO v_old_ready_sub;

                                                                                  INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents, created_at)
                                                                                  VALUES (991101, v_old_ready_sub, pg_temp.p(9), 'main.py', 'print(1)', now() - interval '26 hours');

                                                                                  PERFORM public.check_assignment_deadlines_passed();

                                                                                  SELECT ra.due_date INTO v_old_ready_due
                                                                                  FROM public.review_assignments ra
                                                                                  WHERE ra.assignment_id = v_dsr_a
                                                                                    AND ra.submission_id = v_old_ready_sub
                                                                                    AND ra.rubric_id = v_dsr_rub
                                                                                    AND ra.assignee_profile_id = pg_temp.p(9);

                                                                                  PERFORM pg_temp.ok(
                                                                                    v_old_ready_due IS NOT NULL
                                                                                    AND v_old_ready_due < now(),
                                                                                    'check_assignment_deadlines_passed preserves original self-review deadline for submissions already ready before the coding deadline'
                                                                                  );
                                                                                END;

                                                                                -- 1) Deadline-only edit on an existing manual whole-rubric review via
                                                                                --    save_manual_review_assignment must NOT delete a coexisting unstarted
                                                                                --    automated whole-rubric review for another grader.
                                                                                DECLARE
                                                                                  v_coex_man_id bigint;
                                                                                  v_coex_auto_id bigint;
                                                                                  v_coex_grp bigint;
                                                                                  v_coex_stale_s bigint;
                                                                                  v_coex_act_s bigint;
                                                                                  v_coex_rep_res jsonb;
                                                                                BEGIN
                                                                                  SELECT ra.id INTO v_coex_man_id
                                                                                  FROM public.review_assignments ra
                                                                                  WHERE ra.submission_id = v_relink_sub
                                                                                    AND ra.rubric_id = v_inv_r
                                                                                    AND ra.assignee_profile_id = pg_temp.p(1)
                                                                                  LIMIT 1;

                                                                                  INSERT INTO public.review_assignments (
                                                                                    class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                    assignee_profile_id, due_date
                                                                                  ) VALUES (
                                                                                    991101, v_inv_a, v_relink_sub, v_inv_r, v_relink_sr,
                                                                                    pg_temp.p(3), now() + interval '5 days'
                                                                                  )
                                                                                  RETURNING id INTO v_coex_auto_id;

                                                                                  INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id, review_due_hours)
                                                                                  VALUES (v_coex_auto_id, 991101, 72);

                                                                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                  PERFORM public.save_manual_review_assignment(
                                                                                    p_class_id => 991101,
                                                                                    p_assignment_id => v_inv_a,
                                                                                    p_submission_id => v_relink_sub,
                                                                                    p_rubric_id => v_inv_r,
                                                                                    p_assignee_profile_id => pg_temp.p(1),
                                                                                    p_due_date => now() + interval '9 days',
                                                                                    p_rubric_part_ids => '{}'::bigint[],
                                                                                    p_review_assignment_id => v_coex_man_id
                                                                                  );
                                                                                  PERFORM set_config('request.jwt.claim.sub', '', true);

                                                                                  PERFORM pg_temp.ok(
                                                                                    EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_coex_auto_id),
                                                                                    'save_manual_review_assignment deadline-only edit preserves coexisting unstarted automated review for another grader'
                                                                                  );

                                                                                  -- 2) CLI stale-review repair on a group submission whose stale row
                                                                                  --    retains a former uploader's profile_id (conflicted with grader)
                                                                                  --    must validate conflicts against the active group's current members.
                                                                                  INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                                                                                  VALUES (991101, v_inv_a, 'Former Uploader Group')
                                                                                  RETURNING id INTO v_coex_grp;

                                                                                  INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                                                  VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(15), pg_temp.p(1));

                                                                                  -- Conflicted former uploader pg_temp.p(9) is NOT a member of v_coex_grp anymore.
                                                                                  INSERT INTO public.grading_conflicts (class_id, grader_profile_id, student_profile_id, created_by_profile_id, reason)
                                                                                  VALUES (991101, pg_temp.p(5), pg_temp.p(9), pg_temp.p(1), 'former uploader conflict');

                                                                                  INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, profile_id, repository, sha, run_number, run_attempt, is_active, submitted_via)
                                                                                  VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(9), NULL, NULL, 1, 1, false, 'upload')
                                                                                  RETURNING id INTO v_coex_stale_s;

                                                                                  INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, profile_id, repository, sha, run_number, run_attempt, is_active, submitted_via)
                                                                                  VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(15), NULL, NULL, 2, 1, true, 'upload')
                                                                                  RETURNING id INTO v_coex_act_s;

                                                                                  INSERT INTO public.submission_files (class_id, submission_id, assignment_group_id, name, contents)
                                                                                  VALUES (991101, v_coex_act_s, v_coex_grp, 'sol.txt', 'ok');

                                                                                  -- Pre-existing stale review assignment on v_coex_stale_s to be repaired onto v_coex_act_s.
                                                                                  DECLARE
                                                                                    v_coex_stale_sr bigint;
                                                                                  BEGIN
                                                                                    INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                    VALUES (991101, v_coex_stale_s, v_inv_r, 'Durable Inv Rubric', 0, 0, 0)
                                                                                    ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = EXCLUDED.tweak
                                                                                    RETURNING id INTO v_coex_stale_sr;

                                                                                    INSERT INTO public.review_assignments (
                                                                                      class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                      assignee_profile_id, due_date
                                                                                    ) VALUES (
                                                                                      991101, v_inv_a, v_coex_stale_s, v_inv_r, v_coex_stale_sr,
                                                                                      pg_temp.p(5), now() + interval '4 days'
                                                                                    );
                                                                                  END;

                                                                                  PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                  v_coex_rep_res := public.bulk_assign_reviews(
                                                                                    991101, v_inv_a, v_inv_r,
                                                                                    jsonb_build_array(jsonb_build_object(
                                                                                      'assignee_profile_id', pg_temp.p(5),
                                                                                      'submission_id', v_coex_stale_s
                                                                                    )),
                                                                                    now() + interval '5 days'
                                                                                  );
                                                                                  PERFORM set_config('request.jwt.claim.sub', '', true);

                                                                                  PERFORM pg_temp.ok(
                                                                                    (v_coex_rep_res->>'success')::boolean = true
                                                                                    AND (v_coex_rep_res->>'assignments_retargeted')::integer = 1,
                                                                                    'bulk_assign_reviews stale group repair validates conflicts against current group members rather than former uploader profile_id'
                                                                                  );

                                                                                  -- 3) Mixed --by-part stale retarget (sub_old, Part 1, Grader A) +
                                                                                  --    active draft (sub_active, Part 2, Grader A) merges parts cleanly
                                                                                  --    onto one active review assignment without violating unique constraint.
                                                                                  DECLARE
                                                                                    v_mrg_old_s bigint;
                                                                                    v_mrg_act_s bigint;
                                                                                    v_mrg_old_sr bigint;
                                                                                    v_mrg_old_ra bigint;
                                                                                    v_mrg_res jsonb;
                                                                                    v_mrg_parts bigint[];
                                                                                    v_hand_sub bigint;
                                                                                    v_hand_tok uuid := '11111111-2222-4333-8444-555555555555'::uuid;
                                                                                    v_hand_del_rej boolean := false;
                                                                                  BEGIN
                                                                                    UPDATE public.submissions SET is_active = false WHERE id = v_coex_act_s;
                                                                                    INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, profile_id, repository, sha, run_number, run_attempt, is_active, submitted_via)
                                                                                    VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(15), NULL, NULL, 3, 1, false, 'upload')
                                                                                    RETURNING id INTO v_mrg_old_s;
                                                                                    INSERT INTO public.submissions (class_id, assignment_id, assignment_group_id, profile_id, repository, sha, run_number, run_attempt, is_active, submitted_via)
                                                                                    VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(15), NULL, NULL, 4, 1, true, 'upload')
                                                                                    RETURNING id INTO v_mrg_act_s;
                                                                                    INSERT INTO public.submission_files (class_id, submission_id, assignment_group_id, name, contents)
                                                                                    VALUES (991101, v_mrg_act_s, v_coex_grp, 'sol2.txt', 'ok');

                                                                                    INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                    VALUES (991101, v_mrg_old_s, v_inv_r, 'Durable Inv Rubric', 0, 0, 0)
                                                                                    ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = EXCLUDED.tweak
                                                                                    RETURNING id INTO v_mrg_old_sr;

                                                                                    INSERT INTO public.review_assignments (
                                                                                      class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                      assignee_profile_id, due_date
                                                                                    ) VALUES (
                                                                                      991101, v_inv_a, v_mrg_old_s, v_inv_r, v_mrg_old_sr,
                                                                                      pg_temp.p(3), now() + interval '4 days'
                                                                                    )
                                                                                    RETURNING id INTO v_mrg_old_ra;

                                                                                    INSERT INTO public.review_assignment_rubric_parts (class_id, review_assignment_id, rubric_part_id)
                                                                                    VALUES (991101, v_mrg_old_ra, v_inv_rp);

                                                                                    PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                    v_mrg_res := public.bulk_assign_reviews(
                                                                                      991101, v_inv_a, v_inv_r,
                                                                                      jsonb_build_array(
                                                                                        jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_mrg_old_s, 'rubric_part_id', v_inv_rp),
                                                                                        jsonb_build_object('assignee_profile_id', pg_temp.p(3), 'submission_id', v_mrg_act_s, 'rubric_part_id', v_ord_rp2)
                                                                                      ),
                                                                                      now() + interval '5 days'
                                                                                    );
                                                                                    PERFORM set_config('request.jwt.claim.sub', '', true);

                                                                                    SELECT array_agg(rarp.rubric_part_id ORDER BY rarp.rubric_part_id)
                                                                                    INTO v_mrg_parts
                                                                                    FROM public.review_assignments ra
                                                                                    JOIN public.review_assignment_rubric_parts rarp ON rarp.review_assignment_id = ra.id
                                                                                    WHERE ra.submission_id = v_mrg_act_s
                                                                                      AND ra.rubric_id = v_inv_r
                                                                                      AND ra.assignee_profile_id = pg_temp.p(3);

                                                                                    PERFORM pg_temp.ok(
                                                                                      (v_mrg_res->>'success')::boolean = true
                                                                                      AND (v_mrg_res->>'assignments_retargeted')::integer = 1
                                                                                      AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_mrg_old_ra)
                                                                                      AND v_mrg_parts = ARRAY[LEAST(v_inv_rp, v_ord_rp2), GREATEST(v_inv_rp, v_ord_rp2)],
                                                                                      'bulk_assign_reviews merges colliding stale retarget parts onto the active submission review assignment'
                                                                                    );

                                                                                    -- 4) delete_rejected_submission_with_lease refuses to delete a submission
                                                                                    --    that carries hand-grading data in submission_reviews.
                                                                                    INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending)
                                                                                    VALUES (991101, v_inv_a, pg_temp.p(9), 'org/hand-grade', 'hand-sha', 10, 1, false, true)
                                                                                    RETURNING id INTO v_hand_sub;

                                                                                    INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                    VALUES (991101, v_hand_sub, v_inv_r, 'Durable Inv Rubric', 10, 0, 10)
                                                                                    ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = 10, total_score = 10;

                                                                                    INSERT INTO public.pr_submission_ingestion_leases (submission_id, lease_token, leased_at)
                                                                                    VALUES (v_hand_sub, v_hand_tok, now());

                                                                                    BEGIN
                                                                                      PERFORM public.delete_rejected_submission_with_lease(v_hand_sub, v_hand_tok, false);
                                                                                    EXCEPTION WHEN check_violation THEN
                                                                                      v_hand_del_rej := true;
                                                                                    END;

                                                                                    PERFORM pg_temp.ok(
                                                                                      v_hand_del_rej = true
                                                                                      AND EXISTS (SELECT 1 FROM public.submissions WHERE id = v_hand_sub),
                                                                                      'delete_rejected_submission_with_lease refuses to delete a submission with existing hand-grading review data'
                                                                                    );

                                                                                    -- 5) delete_rejected_submission_with_lease ALSO refuses deletion when
                                                                                    --    only per_student_tweaks / per_student_tweak_notes / tweak_note are set.
                                                                                    DECLARE
                                                                                      v_pst_sub bigint;
                                                                                      v_pst_tok uuid := '22222222-3333-4444-8555-666666666666'::uuid;
                                                                                      v_pst_rej boolean := false;
                                                                                      v_dsr_before_shift timestamptz;
                                                                                      v_dsr_after_24h timestamptz;
                                                                                      v_dsr_after_30h timestamptz;
                                                                                      v_mv_old_s bigint;
                                                                                      v_mv_new_s bigint;
                                                                                      v_mv_tok uuid := '33333333-4444-4555-8666-777777777777'::uuid;
                                                                                      v_mv_due_after timestamptz;
                                                                                    BEGIN
                                                                                      INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, ingestion_pending)
                                                                                      VALUES (991101, v_inv_a, pg_temp.p(9), 'org/pst-grade', 'pst-sha', 11, 1, false, true)
                                                                                      RETURNING id INTO v_pst_sub;

                                                                                      INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak, per_student_tweaks)
                                                                                      VALUES (991101, v_pst_sub, v_inv_r, 'Durable Inv Rubric', 0, 0, 0, '{"student-a": 5}'::jsonb)
                                                                                      ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = 0, total_score = 0, per_student_tweaks = '{"student-a": 5}'::jsonb;

                                                                                      INSERT INTO public.pr_submission_ingestion_leases (submission_id, lease_token, leased_at)
                                                                                      VALUES (v_pst_sub, v_pst_tok, now());

                                                                                      BEGIN
                                                                                        PERFORM public.delete_rejected_submission_with_lease(v_pst_sub, v_pst_tok, false);
                                                                                      EXCEPTION WHEN check_violation THEN
                                                                                        v_pst_rej := true;
                                                                                      END;

                                                                                      PERFORM pg_temp.ok(
                                                                                        v_pst_rej = true
                                                                                        AND EXISTS (SELECT 1 FROM public.submissions WHERE id = v_pst_sub),
                                                                                        'delete_rejected_submission_with_lease refuses to delete a submission with per_student_tweaks'
                                                                                      );

                                                                                      -- 6) Shifting assignments.due_date on v_dsr_a (where v_dsr_sub's files
                                                                                      --    arrived 25h after the original due_date) by +24h keeps v_dsr_sub's
                                                                                      --    self-review due_date unchanged (readiness baseline is still files_ready_at),
                                                                                      --    and moving +6h further (+30h total) shifts it by +5h (surplus over 25h).
                                                                                      SELECT ra.due_date INTO v_dsr_before_shift
                                                                                      FROM public.review_assignments ra
                                                                                      WHERE ra.assignment_id = v_dsr_a AND ra.submission_id = v_dsr_sub AND ra.rubric_id = v_dsr_rub;

                                                                                      UPDATE public.assignments SET due_date = due_date + interval '24 hours' WHERE id = v_dsr_a;
                                                                                      SELECT ra.due_date INTO v_dsr_after_24h
                                                                                      FROM public.review_assignments ra
                                                                                      WHERE ra.assignment_id = v_dsr_a AND ra.submission_id = v_dsr_sub AND ra.rubric_id = v_dsr_rub;

                                                                                      UPDATE public.assignments SET due_date = due_date + interval '6 hours' WHERE id = v_dsr_a;
                                                                                      SELECT ra.due_date INTO v_dsr_after_30h
                                                                                      FROM public.review_assignments ra
                                                                                      WHERE ra.assignment_id = v_dsr_a AND ra.submission_id = v_dsr_sub AND ra.rubric_id = v_dsr_rub;

                                                                                      PERFORM pg_temp.ok(
                                                                                        v_dsr_after_24h = v_dsr_before_shift
                                                                                        AND v_dsr_after_30h > v_dsr_before_shift + interval '4 hours'
                                                                                        AND v_dsr_after_30h < v_dsr_before_shift + interval '6 hours',
                                                                                        'shift_self_review_assignments_on_assignment_due_date_change accounts for delayed ingestion readiness baseline'
                                                                                      );

                                                                                      -- 7) Activating a delayed-ingestion replacement submission moves an
                                                                                      --    existing self-review onto it and refreshes its due_date to a usable
                                                                                      --    window from file readiness.
                                                                                      UPDATE public.assignments SET due_date = now() - interval '25 hours' WHERE id = v_dsr_a;
                                                                                      SELECT s.id INTO v_mv_old_s
                                                                                      FROM public.submissions s
                                                                                      WHERE s.assignment_id = v_dsr_a AND s.profile_id = pg_temp.p(9) AND s.is_active = true
                                                                                      LIMIT 1;

                                                                                      INSERT INTO public.submissions (
                                                                                        class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                        ordinal, is_active, ingestion_pending, activate_on_ingestion_complete, created_at
                                                                                      ) VALUES (
                                                                                        991101, v_dsr_a, pg_temp.p(9), 'org/old-ready-sr', 'delayed-retry-sha', 2, 1,
                                                                                        99, false, true, true, now() - interval '26 hours'
                                                                                      )
                                                                                      RETURNING id INTO v_mv_new_s;

                                                                                      INSERT INTO public.pr_submission_ingestion_leases (submission_id, lease_token, leased_at)
                                                                                      VALUES (v_mv_new_s, v_mv_tok, now());

                                                                                      INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents)
                                                                                      VALUES (991101, v_mv_new_s, pg_temp.p(9), 'main.py', 'print(2)');

                                                                                      PERFORM public.complete_pr_submission_ingestion_lease(v_mv_new_s, v_mv_tok, true, false);
                                                                                      SET CONSTRAINTS ALL IMMEDIATE;
                                                                                      SET CONSTRAINTS ALL DEFERRED;

                                                                                      SELECT ra.due_date INTO v_mv_due_after
                                                                                      FROM public.review_assignments ra
                                                                                      WHERE ra.assignment_id = v_dsr_a
                                                                                        AND ra.submission_id = v_mv_new_s
                                                                                        AND ra.rubric_id = v_dsr_rub
                                                                                        AND ra.assignee_profile_id = pg_temp.p(9);

                                                                                      PERFORM pg_temp.ok(
                                                                                        v_mv_due_after IS NOT NULL
                                                                                        AND v_mv_due_after > now() + interval '23 hours',
                                                                                        'activating a delayed-ingestion replacement submission refreshes moved self-review deadline to a usable completion window'
                                                                                      );

                                                                                      -- 8) _grader_has_submission_conflict agrees with bulk_assign_reviews on
                                                                                      --    group submissions whose recorded uploader left the group.
                                                                                      PERFORM pg_temp.ok(
                                                                                        public._grader_has_submission_conflict(
                                                                                          991101,
                                                                                          v_inv_a,
                                                                                          pg_temp.p(5),
                                                                                          pg_temp.p(9),
                                                                                          v_coex_grp
                                                                                        ) = false,
                                                                                        '_grader_has_submission_conflict uses current group members rather than former uploader profile_id'
                                                                                      );

                                                                                      -- 9) Unfinalized scanned exams (exam_scanned_submissions.finalized_at IS NULL)
                                                                                      --    are excluded from auto-assignment until finalized_at is stamped.
                                                                                      DECLARE
                                                                                        v_ex_a bigint;
                                                                                        v_ex_r bigint;
                                                                                        v_ex_rp bigint;
                                                                                        v_ex_rc bigint;
                                                                                        v_ex_id bigint;
                                                                                        v_ex_batch bigint;
                                                                                        v_ex_sub bigint;
                                                                                        v_ex_scan bigint;
                                                                                        v_ex_res1 jsonb;
                                                                                        v_ex_res2 jsonb;
                                                                                      BEGIN
                                                                                        INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, self_review_setting_id, group_config, assignment_type)
                                                                                        VALUES (991101, 'Exam Scan Auto', 'exam-scan-auto', now() - interval '2 hours', now() - interval '4 hours', v_dsr_set, 'individual', 'exam')
                                                                                        RETURNING id INTO v_ex_a;

                                                                                        INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                        VALUES (991101, v_ex_a, 'Exam Rubric', 'grading-review')
                                                                                        RETURNING id INTO v_ex_r;

                                                                                        INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                                                        VALUES (991101, v_ex_a, v_ex_r, 'Q1', 1)
                                                                                        RETURNING id INTO v_ex_rp;

                                                                                        INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                                                        VALUES (991101, v_ex_a, v_ex_r, v_ex_rp, 'Q1 Crit', 1, 10, true)
                                                                                        RETURNING id INTO v_ex_rc;

                                                                                        INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
                                                                                        VALUES (991101, v_ex_a, v_ex_r, v_ex_rc, 'Q1 Check', 1, 10, false, false, false);

                                                                                        UPDATE public.assignments SET grading_rubric_id = v_ex_r WHERE id = v_ex_a;

                                                                                        INSERT INTO public.assignment_grading_policies (
                                                                                          class_id, assignment_id, enabled, assignee_pool, review_due_hours
                                                                                        ) VALUES (
                                                                                          991101, v_ex_a, true, 'instructors_and_graders', 72
                                                                                        )
                                                                                        ON CONFLICT (assignment_id) DO UPDATE SET enabled = true, next_check_at = NULL;

                                                                                        INSERT INTO public.exams (class_id, assignment_id, num_pages)
                                                                                        VALUES (991101, v_ex_a, 2)
                                                                                        RETURNING id INTO v_ex_id;

                                                                                        INSERT INTO public.exam_scan_batches (class_id, exam_id, uploaded_by, original_pdf_path, pages_per_exam, total_pages)
                                                                                        VALUES (991101, v_ex_id, pg_temp.p(1), 'exams/batch.pdf', 2, 2)
                                                                                        RETURNING id INTO v_ex_batch;

                                                                                        INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active, submitted_via)
                                                                                        VALUES (991101, v_ex_a, pg_temp.p(9), NULL, NULL, 1, 1, true, 'manual')
                                                                                        RETURNING id INTO v_ex_sub;

                                                                                        INSERT INTO public.exam_scanned_submissions (class_id, exam_id, batch_id, exam_index, matched_profile_id, match_status, submission_id, finalized_at)
                                                                                        VALUES (991101, v_ex_id, v_ex_batch, 0, pg_temp.p(9), 'confirmed', v_ex_sub, NULL)
                                                                                        RETURNING id INTO v_ex_scan;

                                                                                        v_ex_res1 := public._auto_assign_reviews_for_assignment(v_ex_a);

                                                                                        PERFORM pg_temp.ok(
                                                                                          (v_ex_res1->>'assigned_count')::integer = 0
                                                                                          AND NOT EXISTS (
                                                                                            SELECT 1 FROM public.review_assignments
                                                                                            WHERE assignment_id = v_ex_a AND submission_id = v_ex_sub
                                                                                          ),
                                                                                          'auto-assignment skips unfinalized exam_scanned_submissions until finalized_at is set'
                                                                                        );

                                                                                        -- Manual and bulk RPCs also reject unfinalized scanned exams.
                                                                                        DECLARE
                                                                                          v_ex_man_rej boolean := false;
                                                                                          v_ex_bulk_res jsonb;
                                                                                        BEGIN
                                                                                          BEGIN
                                                                                            PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                            PERFORM public.save_manual_review_assignment(
                                                                                              p_class_id => 991101,
                                                                                              p_assignment_id => v_ex_a,
                                                                                              p_submission_id => v_ex_sub,
                                                                                              p_rubric_id => v_ex_r,
                                                                                              p_assignee_profile_id => pg_temp.p(1),
                                                                                              p_due_date => now() + interval '3 days'
                                                                                            );
                                                                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                                          EXCEPTION WHEN check_violation THEN
                                                                                            PERFORM set_config('request.jwt.claim.sub', '', true);
                                                                                            v_ex_man_rej := true;
                                                                                          END;

                                                                                          PERFORM set_config('request.jwt.claim.sub', v_inst_uid, true);
                                                                                          v_ex_bulk_res := public.bulk_assign_reviews(
                                                                                            991101, v_ex_a, v_ex_r,
                                                                                            jsonb_build_array(jsonb_build_object(
                                                                                              'assignee_profile_id', pg_temp.p(1),
                                                                                              'submission_id', v_ex_sub
                                                                                            )),
                                                                                            now() + interval '3 days'
                                                                                          );
                                                                                          PERFORM set_config('request.jwt.claim.sub', '', true);

                                                                                          PERFORM pg_temp.ok(
                                                                                            v_ex_man_rej = true
                                                                                            AND (v_ex_bulk_res->>'success')::boolean = false,
                                                                                            'save_manual_review_assignment and bulk_assign_reviews reject unfinalized exam_scanned_submissions'
                                                                                          );
                                                                                        END;

                                                                                        UPDATE public.assignment_grading_policies
                                                                                        SET next_check_at = now() + interval '1 hour'
                                                                                        WHERE assignment_id = v_ex_a;

                                                                                        UPDATE public.exam_scanned_submissions
                                                                                        SET finalized_at = now()
                                                                                        WHERE id = v_ex_scan;

                                                                                        v_ex_res2 := public._auto_assign_reviews_for_assignment(v_ex_a);

                                                                                        PERFORM pg_temp.ok(
                                                                                          (v_ex_res2->>'assigned_count')::integer = 1
                                                                                          AND EXISTS (
                                                                                            SELECT 1 FROM public.review_assignments
                                                                                            WHERE assignment_id = v_ex_a AND submission_id = v_ex_sub
                                                                                          ),
                                                                                          'auto-assignment assigns scanned exam once exam_scanned_submissions.finalized_at is stamped'
                                                                                        );

                                                                                        -- 10) In-place file repair (ingestion_pending: true -> false) refreshes
                                                                                        --     an existing incomplete self-review's due_date to a usable window.
                                                                                        DECLARE
                                                                                          v_ip_sub bigint;
                                                                                          v_ip_sr bigint;
                                                                                          v_ip_ra bigint;
                                                                                          v_ip_due_after timestamptz;
                                                                                        BEGIN
                                                                                          UPDATE public.submissions SET is_active = false WHERE assignment_id = v_dsr_a AND profile_id = pg_temp.p(15);
                                                                                          INSERT INTO public.submissions (
                                                                                            class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                            is_active, ingestion_pending, created_at
                                                                                          ) VALUES (
                                                                                            991101, v_dsr_a, pg_temp.p(15), 'org/in-place-sr', 'ip-sha', 1, 1,
                                                                                            true, true, now() - interval '26 hours'
                                                                                          )
                                                                                          RETURNING id INTO v_ip_sub;

                                                                                          INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                          VALUES (991101, v_ip_sub, v_dsr_rub, 'Self Review', 0, 0, 0)
                                                                                          ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = EXCLUDED.tweak
                                                                                          RETURNING id INTO v_ip_sr;

                                                                                          INSERT INTO public.review_assignments (
                                                                                            class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                            assignee_profile_id, due_date
                                                                                          ) VALUES (
                                                                                            991101, v_dsr_a, v_ip_sub, v_dsr_rub, v_ip_sr,
                                                                                            pg_temp.p(15), now() - interval '1 hour'
                                                                                          )
                                                                                          RETURNING id INTO v_ip_ra;

                                                                                          -- Files arrive now and ingestion_pending flips true -> false in place.
                                                                                          INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents)
                                                                                          VALUES (991101, v_ip_sub, pg_temp.p(15), 'main.py', 'print(3)');

                                                                                          UPDATE public.submissions
                                                                                          SET ingestion_pending = false, ingestion_completed_once = true
                                                                                          WHERE id = v_ip_sub;

                                                                                          SELECT due_date INTO v_ip_due_after
                                                                                          FROM public.review_assignments
                                                                                          WHERE id = v_ip_ra;

                                                                                          PERFORM pg_temp.ok(
                                                                                            v_ip_due_after IS NOT NULL
                                                                                            AND v_ip_due_after > now() + interval '23 hours',
                                                                                            'in-place file repair refreshes existing incomplete self-review deadline to a usable completion window'
                                                                                          );
                                                                                        END;

                                                                                        -- 11) Two-phase upload receiving files after the coding deadline refreshes
                                                                                        --     an existing incomplete self-review moved onto the upload.
                                                                                        DECLARE
                                                                                          v_up_sub bigint;
                                                                                          v_up_sr bigint;
                                                                                          v_up_ra bigint;
                                                                                          v_up_due_after timestamptz;
                                                                                        BEGIN
                                                                                          UPDATE public.submissions SET is_active = false WHERE assignment_id = v_dsr_a AND profile_id = pg_temp.p(11);
                                                                                          INSERT INTO public.submissions (
                                                                                            class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                            is_active, submitted_via, ingestion_pending, created_at
                                                                                          ) VALUES (
                                                                                            991101, v_dsr_a, pg_temp.p(11), 'upload/two-phase-sr', 'up-sha', 1, 1,
                                                                                            true, 'upload', false, now() - interval '26 hours'
                                                                                          )
                                                                                          RETURNING id INTO v_up_sub;

                                                                                          INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                          VALUES (991101, v_up_sub, v_dsr_rub, 'Self Review', 0, 0, 0)
                                                                                          ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = EXCLUDED.tweak
                                                                                          RETURNING id INTO v_up_sr;

                                                                                          INSERT INTO public.review_assignments (
                                                                                            class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                            assignee_profile_id, due_date
                                                                                          ) VALUES (
                                                                                            991101, v_dsr_a, v_up_sub, v_dsr_rub, v_up_sr,
                                                                                            pg_temp.p(11), now() - interval '1 hour'
                                                                                          )
                                                                                          RETURNING id INTO v_up_ra;

                                                                                          -- Two-phase upload files arrive after the coding deadline.
                                                                                          INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents)
                                                                                          VALUES (991101, v_up_sub, pg_temp.p(11), 'upload.pdf', 'pdf-bytes');

                                                                                          SELECT due_date INTO v_up_due_after
                                                                                          FROM public.review_assignments
                                                                                          WHERE id = v_up_ra;

                                                                                          PERFORM pg_temp.ok(
                                                                                            v_up_due_after IS NOT NULL
                                                                                            AND v_up_due_after > now() + interval '23 hours',
                                                                                            'two-phase upload file arrival after deadline refreshes existing incomplete self-review deadline'
                                                                                          );
                                                                                        END;

                                                                                        -- 12) Auto-assignment uses current group members (ignoring former uploaders)
                                                                                        --     for both conflict filtering and lab_leaders pool selection.
                                                                                        DECLARE
                                                                                          v_fu_srs bigint;
                                                                                          v_fu_a bigint;
                                                                                          v_fu_rub bigint;
                                                                                          v_fu_rp bigint;
                                                                                          v_fu_rc bigint;
                                                                                          v_fu_grp bigint;
                                                                                          v_fu_sub bigint;
                                                                                          v_fu_res jsonb;
                                                                                          v_fu_lab_old bigint;
                                                                                          v_fu_lab_cur bigint;
                                                                                          v_fu_res_lab1 jsonb;
                                                                                          v_fu_res_lab2 jsonb;
                                                                                        BEGIN
                                                                                          INSERT INTO public.assignment_self_review_settings (class_id)
                                                                                          VALUES (991101)
                                                                                          RETURNING id INTO v_fu_srs;

                                                                                          INSERT INTO public.assignments (
                                                                                            class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                                                                                            group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                                                                                          ) VALUES (
                                                                                            991101, 'Former Uploader Group Auto', 'former-uploader-group-auto', 'desc',
                                                                                            now() - interval '10 days', now() - interval '2 days', 100, 0,
                                                                                            'groups', v_fu_srs, 0, true, true
                                                                                          )
                                                                                          RETURNING id INTO v_fu_a;

                                                                                          INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                          VALUES (991101, v_fu_a, 'Grading Rubric', 'grading-review')
                                                                                          RETURNING id INTO v_fu_rub;

                                                                                          INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                                                          VALUES (991101, v_fu_a, v_fu_rub, 'Part 1', 1)
                                                                                          RETURNING id INTO v_fu_rp;

                                                                                          INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                                                          VALUES (991101, v_fu_a, v_fu_rub, v_fu_rp, 'Crit 1', 1, 10, true)
                                                                                          RETURNING id INTO v_fu_rc;

                                                                                          INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
                                                                                          VALUES (991101, v_fu_a, v_fu_rub, v_fu_rc, 'Check 1', 1, 10, false, false, false);

                                                                                          UPDATE public.assignments SET grading_rubric_id = v_fu_rub WHERE id = v_fu_a;

                                                                                          INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                                                                                          VALUES (991101, v_fu_a, 'Former Uploader Group')
                                                                                          RETURNING id INTO v_fu_grp;

                                                                                          -- Only s2 (p11) is a current member; s1 (p9, conflicted with g1=p3) left after uploading.
                                                                                          INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                                                          VALUES (991101, v_fu_a, v_fu_grp, pg_temp.p(11), pg_temp.p(1));

                                                                                          INSERT INTO public.submissions (
                                                                                            class_id, assignment_id, profile_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active
                                                                                          ) VALUES (
                                                                                            991101, v_fu_a, pg_temp.p(9), v_fu_grp, 'org/fu-grp', 'fu-sha', 1, 1, true
                                                                                          )
                                                                                          RETURNING id INTO v_fu_sub;

                                                                                          INSERT INTO public.assignment_grading_policies (
                                                                                            class_id, assignment_id, enabled, profile_id, assignee_pool, grader_subset_profile_ids, review_due_hours
                                                                                          ) VALUES (
                                                                                            991101, v_fu_a, true, NULL, 'graders', ARRAY[pg_temp.p(3)], 48
                                                                                          )
                                                                                          ON CONFLICT (assignment_id) DO UPDATE
                                                                                          SET enabled = true, profile_id = NULL, assignee_pool = 'graders',
                                                                                              grader_subset_profile_ids = ARRAY[pg_temp.p(3)], review_due_hours = 48, next_check_at = NULL;

                                                                                          v_fu_res := public._auto_assign_reviews_for_assignment(v_fu_a);

                                                                                          PERFORM pg_temp.ok(
                                                                                            (v_fu_res->>'assigned_count')::integer = 1
                                                                                            AND EXISTS (
                                                                                              SELECT 1 FROM public.review_assignments
                                                                                              WHERE assignment_id = v_fu_a
                                                                                                AND submission_id = v_fu_sub
                                                                                                AND assignee_profile_id = pg_temp.p(3)
                                                                                            ),
                                                                                            'auto-assignment ignores former uploader conflict when group has current members'
                                                                                          );

                                                                                          -- Clear review + tombstone and switch to lab_leaders pool.
                                                                                          DELETE FROM public.review_assignments WHERE assignment_id = v_fu_a;
                                                                                          DELETE FROM public.auto_assign_review_tombstones WHERE assignment_id = v_fu_a;

                                                                                          UPDATE public.classes
                                                                                          SET start_date = (now() - interval '30 days')::date,
                                                                                              end_date = (now() + interval '30 days')::date
                                                                                          WHERE id = 991101;

                                                                                          INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
                                                                                          VALUES (991101, 'FU Old Lab', 'monday', '10:00:00', '11:00:00')
                                                                                          RETURNING id INTO v_fu_lab_old;

                                                                                          INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
                                                                                          VALUES (991101, 'FU Cur Lab', 'tuesday', '10:00:00', '11:00:00')
                                                                                          RETURNING id INTO v_fu_lab_cur;

                                                                                          INSERT INTO public.lab_section_leaders (class_id, lab_section_id, profile_id)
                                                                                          VALUES
                                                                                            (991101, v_fu_lab_old, pg_temp.p(3)),
                                                                                            (991101, v_fu_lab_cur, pg_temp.p(5));

                                                                                          -- Former uploader s1 (p9) is in FU Old Lab led by g1 (p3); current member s2 (p11) has no lab yet.
                                                                                          UPDATE public.user_roles SET lab_section_id = v_fu_lab_old WHERE class_id = 991101 AND private_profile_id = pg_temp.p(9);
                                                                                          UPDATE public.user_roles SET lab_section_id = NULL WHERE class_id = 991101 AND private_profile_id = pg_temp.p(11);

                                                                                          UPDATE public.assignment_grading_policies
                                                                                          SET assignee_pool = 'lab_leaders', grader_subset_profile_ids = '{}'::uuid[], next_check_at = NULL
                                                                                          WHERE assignment_id = v_fu_a;

                                                                                          v_fu_res_lab1 := public._auto_assign_reviews_for_assignment(v_fu_a);

                                                                                          PERFORM pg_temp.ok(
                                                                                            (v_fu_res_lab1->>'assigned_count')::integer = 0,
                                                                                            'auto-assignment lab_leaders pool does not assign former uploader lab leader to group submission'
                                                                                          );

                                                                                          -- Put current member s2 (p11) into FU Cur Lab led by g2 (p5).
                                                                                          UPDATE public.user_roles SET lab_section_id = v_fu_lab_cur WHERE class_id = 991101 AND private_profile_id = pg_temp.p(11);
                                                                                          UPDATE public.assignment_grading_policies SET next_check_at = NULL WHERE assignment_id = v_fu_a;

                                                                                          v_fu_res_lab2 := public._auto_assign_reviews_for_assignment(v_fu_a);

                                                                                          PERFORM pg_temp.ok(
                                                                                            (v_fu_res_lab2->>'assigned_count')::integer = 1
                                                                                            AND EXISTS (
                                                                                              SELECT 1 FROM public.review_assignments
                                                                                              WHERE assignment_id = v_fu_a
                                                                                                AND submission_id = v_fu_sub
                                                                                                AND assignee_profile_id = pg_temp.p(5)
                                                                                            ),
                                                                                            'auto-assignment lab_leaders pool assigns current group member lab leader'
                                                                                          );

                                                                                          -- 13) Removing the last rubric check prevents the group-member conflict
                                                                                          --     trigger from deleting/orphaning an existing unstarted automated review.
                                                                                          DELETE FROM public.rubric_checks WHERE rubric_id = v_fu_rub;

                                                                                          -- Add conflicted student s1 (p9, conflicted with g2=p5 via line 9176) into v_fu_grp:
                                                                                          INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                                                          VALUES (991101, v_fu_a, v_fu_grp, pg_temp.p(9), pg_temp.p(1));

                                                                                          PERFORM pg_temp.ok(
                                                                                            EXISTS (
                                                                                              SELECT 1 FROM public.review_assignments
                                                                                              WHERE assignment_id = v_fu_a
                                                                                                AND submission_id = v_fu_sub
                                                                                                AND assignee_profile_id = pg_temp.p(5)
                                                                                            ),
                                                                                            'group-member conflict trigger preserves automated review when grading rubric has no rubric checks'
                                                                                          );
                                                                                        END;

                                                                                        -- 14) Repaired delayed submission outside the 30-day due_date window
                                                                                        --     still gets a self-review from check_assignment_deadlines_passed()
                                                                                        --     while honoring explicit future release_at.
                                                                                        DECLARE
                                                                                          v_old_srs bigint;
                                                                                          v_old_a bigint;
                                                                                          v_old_rub bigint;
                                                                                          v_old_sub bigint;
                                                                                          v_old_sub_unrelated bigint;
                                                                                          v_old_ra_due timestamptz;
                                                                                        BEGIN
                                                                                          INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset, release_at)
                                                                                          VALUES (991101, true, 24, now() + interval '5 days')
                                                                                          RETURNING id INTO v_old_srs;

                                                                                          INSERT INTO public.assignments (
                                                                                            class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                                                                                            group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                                                                                          ) VALUES (
                                                                                            991101, 'Old Delayed SR', 'old-delayed-sr-991101', 'desc',
                                                                                            now() - interval '50 days', now() - interval '40 days', 100, 0,
                                                                                            'individual', v_old_srs, 0, true, true
                                                                                          )
                                                                                          RETURNING id INTO v_old_a;

                                                                                          INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                          VALUES (991101, v_old_a, 'Self Review', 'self-review')
                                                                                          RETURNING id INTO v_old_rub;

                                                                                          UPDATE public.assignments SET self_review_rubric_id = v_old_rub WHERE id = v_old_a;

                                                                                          -- Unrelated student whose submission was already ready 41 days ago (must NOT receive an overdue self-review).
                                                                                          INSERT INTO public.submissions (
                                                                                            class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                            is_active, ingestion_pending, ingestion_completed_once, created_at
                                                                                          ) VALUES (
                                                                                            991101, v_old_a, pg_temp.p(11), 'org/old-unrelated-sr', 'old-unrel-sha', 1, 1,
                                                                                            true, false, true, now() - interval '41 days'
                                                                                          )
                                                                                          RETURNING id INTO v_old_sub_unrelated;

                                                                                          INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents, created_at)
                                                                                          VALUES (991101, v_old_sub_unrelated, pg_temp.p(11), 'main.py', 'print(0)', now() - interval '41 days');

                                                                                          INSERT INTO public.submissions (
                                                                                            class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                            is_active, ingestion_pending, created_at
                                                                                          ) VALUES (
                                                                                            991101, v_old_a, pg_temp.p(15), 'org/old-delayed-sr', 'old-sha', 1, 1,
                                                                                            true, true, now() - interval '41 days'
                                                                                          )
                                                                                          RETURNING id INTO v_old_sub;

                                                                                          -- Repair files and clear ingestion_pending today (>30 days after due_date).
                                                                                          INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents)
                                                                                          VALUES (991101, v_old_sub, pg_temp.p(15), 'main.py', 'print(42)');

                                                                                          UPDATE public.submissions
                                                                                          SET ingestion_pending = false, ingestion_completed_once = true
                                                                                          WHERE id = v_old_sub;

                                                                                          -- Future release_at must still gate creation.
                                                                                          PERFORM public.check_assignment_deadlines_passed();

                                                                                          PERFORM pg_temp.ok(
                                                                                            NOT EXISTS (
                                                                                              SELECT 1 FROM public.review_assignments
                                                                                              WHERE assignment_id = v_old_a AND assignee_profile_id = pg_temp.p(15)
                                                                                            ),
                                                                                            'repaired submission outside 30-day window still respects future self-review release_at'
                                                                                          );

                                                                                          -- Clear release_at so self-review becomes eligible now, AND also create a second class
                                                                                          -- with a newly due self-review assignment so check_assignment_deadlines_passed() runs
                                                                                          -- across multiple classes in the same sweep without hitting the single-class broadcast guard.
                                                                                          UPDATE public.assignment_self_review_settings
                                                                                          SET release_at = NULL
                                                                                          WHERE id = v_old_srs;

                                                                                          DECLARE
                                                                                            v_c2_srs bigint;
                                                                                            v_c2_a bigint;
                                                                                            v_c2_rub bigint;
                                                                                            v_c2_sub bigint;
                                                                                            v_c2_p_priv uuid := gen_random_uuid();
                                                                                            v_c2_p_pub uuid := gen_random_uuid();
                                                                                          BEGIN
                                                                                            INSERT INTO public.classes (id, name, slug, time_zone)
                                                                                            VALUES (991199, 'CS Second MultiClass', 'cs-ga-991199', 'America/New_York');

                                                                                            INSERT INTO public.profiles (id, class_id, is_private_profile, name) VALUES
                                                                                              (v_c2_p_priv, 991199, true, 'c2-stu-priv'),
                                                                                              (v_c2_p_pub, 991199, false, 'c2-stu-pub');

                                                                                            INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
                                                                                            VALUES (pg_temp.u('s1'), 991199, 'student', v_c2_p_priv, v_c2_p_pub, false);

                                                                                            INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset)
                                                                                            VALUES (991199, true, 24)
                                                                                            RETURNING id INTO v_c2_srs;

                                                                                            INSERT INTO public.assignments (
                                                                                              class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                                                                                              group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                                                                                            ) VALUES (
                                                                                              991199, 'Class 2 Standard SR', 'c2-standard-sr-991199', 'desc',
                                                                                              now() - interval '5 days', now() - interval '1 hour', 100, 0,
                                                                                              'individual', v_c2_srs, 0, true, true
                                                                                            )
                                                                                            RETURNING id INTO v_c2_a;

                                                                                            INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                            VALUES (991199, v_c2_a, 'Self Review', 'self-review')
                                                                                            RETURNING id INTO v_c2_rub;

                                                                                            UPDATE public.assignments SET self_review_rubric_id = v_c2_rub WHERE id = v_c2_a;

                                                                                            INSERT INTO public.submissions (
                                                                                              class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                              is_active, ingestion_pending, created_at
                                                                                            ) VALUES (
                                                                                              991199, v_c2_a, v_c2_p_priv, 'org/c2-sr', 'c2-sha', 1, 1,
                                                                                              true, false, now() - interval '2 hours'
                                                                                            )
                                                                                            RETURNING id INTO v_c2_sub;

                                                                                            PERFORM public.check_assignment_deadlines_passed();

                                                                                            PERFORM pg_temp.ok(
                                                                                              EXISTS (
                                                                                                SELECT 1 FROM public.review_assignments
                                                                                                WHERE assignment_id = v_c2_a
                                                                                                  AND assignee_profile_id = v_c2_p_priv
                                                                                                  AND rubric_id = v_c2_rub
                                                                                              ),
                                                                                              'check_assignment_deadlines_passed creates self-reviews across multiple classes in one sweep'
                                                                                            );
                                                                                          END;

                                                                                          SELECT due_date INTO v_old_ra_due
                                                                                          FROM public.review_assignments
                                                                                          WHERE assignment_id = v_old_a
                                                                                            AND assignee_profile_id = pg_temp.p(15)
                                                                                            AND rubric_id = v_old_rub;

                                                                                          PERFORM pg_temp.ok(
                                                                                            v_old_ra_due IS NOT NULL
                                                                                            AND v_old_ra_due > now() + interval '23 hours'
                                                                                            AND NOT EXISTS (
                                                                                              SELECT 1 FROM public.review_assignments
                                                                                              WHERE assignment_id = v_old_a AND assignee_profile_id = pg_temp.p(11)
                                                                                            ),
                                                                                            'check_assignment_deadlines_passed recovers self-review only for recently repaired submission outside 30-day window'
                                                                                          );
                                                                                        END;

                                                                                        -- 15) Deadline-only edit via save_manual_review_assignment (p_assignee_profile_id => NULL)
                                                                                        --     preserves a concurrently updated assignee while saving the new due_date.
                                                                                        DECLARE
                                                                                          v_do_ra bigint;
                                                                                          v_do_sub bigint;
                                                                                          v_do_rub bigint;
                                                                                          v_do_due timestamptz := now() + interval '9 days';
                                                                                          v_do_assignee_after uuid;
                                                                                          v_do_due_after timestamptz;
                                                                                        BEGIN
                                                                                          SELECT ra.id, ra.submission_id, ra.rubric_id
                                                                                          INTO v_do_ra, v_do_sub, v_do_rub
                                                                                          FROM public.review_assignments ra
                                                                                          WHERE ra.assignment_id = v_inv_a
                                                                                          ORDER BY ra.id DESC
                                                                                          LIMIT 1;

                                                                                          PERFORM pg_temp.ok(v_do_ra IS NOT NULL, 'fixture review assignment exists for deadline-only edit test');

                                                                                          UPDATE public.review_assignments
                                                                                          SET assignee_profile_id = pg_temp.p(1)
                                                                                          WHERE id = v_do_ra;

                                                                                          PERFORM public.save_manual_review_assignment(
                                                                                            p_class_id => 991101,
                                                                                            p_assignment_id => v_inv_a,
                                                                                            p_submission_id => v_do_sub,
                                                                                            p_rubric_id => v_do_rub,
                                                                                            p_assignee_profile_id => NULL,
                                                                                            p_due_date => v_do_due,
                                                                                            p_review_assignment_id => v_do_ra,
                                                                                            p_preserve_rubric_parts => true
                                                                                          );

                                                                                          SELECT assignee_profile_id, due_date
                                                                                          INTO v_do_assignee_after, v_do_due_after
                                                                                          FROM public.review_assignments
                                                                                          WHERE id = v_do_ra;

                                                                                          PERFORM pg_temp.ok(
                                                                                            v_do_assignee_after = pg_temp.p(1)
                                                                                            AND abs(extract(epoch FROM (v_do_due_after - v_do_due))) < 2,
                                                                                            'save_manual_review_assignment deadline-only edit (NULL assignee) preserves concurrent assignee change'
                                                                                          );
                                                                                        END;

                                                                                        -- 16) Both save_manual_review_assignment and bulk_assign_reviews reject
                                                                                        --     obsolete pre-group individual submissions once the student is in a group.
                                                                                        DECLARE
                                                                                          v_pg_sub bigint;
                                                                                          v_pg_manual_rejected boolean := false;
                                                                                          v_pg_bulk_res jsonb;
                                                                                        BEGIN
                                                                                          -- Student submits individually FIRST, then joins v_coex_grp on v_inv_a.
                                                                                          INSERT INTO public.submissions (
                                                                                            class_id, assignment_id, profile_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active
                                                                                          ) VALUES (
                                                                                            991101, v_inv_a, pg_temp.p(9), NULL, 'org/pre-group-indiv', 'pg-indiv-sha', 1, 1, true
                                                                                          )
                                                                                          RETURNING id INTO v_pg_sub;

                                                                                          INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                                                          VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(9), pg_temp.p(1));

                                                                                          BEGIN
                                                                                            PERFORM public.save_manual_review_assignment(
                                                                                              p_class_id => 991101,
                                                                                              p_assignment_id => v_inv_a,
                                                                                              p_submission_id => v_pg_sub,
                                                                                              p_rubric_id => v_inv_r,
                                                                                              p_assignee_profile_id => pg_temp.p(1),
                                                                                              p_due_date => now() + interval '3 days'
                                                                                            );
                                                                                          EXCEPTION WHEN check_violation THEN
                                                                                            v_pg_manual_rejected := true;
                                                                                          END;

                                                                                          PERFORM pg_temp.ok(
                                                                                            v_pg_manual_rejected,
                                                                                            'save_manual_review_assignment rejects obsolete pre-group individual submission'
                                                                                          );

                                                                                          PERFORM pg_temp.as_user(pg_temp.u('inst'));
                                                                                          v_pg_bulk_res := public.bulk_assign_reviews(
                                                                                            991101,
                                                                                            v_inv_a,
                                                                                            v_inv_r,
                                                                                            jsonb_build_array(
                                                                                              jsonb_build_object(
                                                                                                'assignee_profile_id', pg_temp.p(1),
                                                                                                'submission_id', v_pg_sub
                                                                                              )
                                                                                            ),
                                                                                            now() + interval '3 days',
                                                                                            NULL
                                                                                          );
                                                                                          PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

                                                                                          PERFORM pg_temp.ok(
                                                                                            (v_pg_bulk_res->>'success')::boolean = false
                                                                                            AND v_pg_bulk_res->>'error_code' = '23514',
                                                                                            'bulk_assign_reviews rejects obsolete pre-group individual submission'
                                                                                          );

                                                                                          -- Also verify stale-review repair onto an obsolete pre-group individual replacement fails
                                                                                          -- instead of succeeding without retargeting the stale review.
                                                                                          DECLARE
                                                                                            v_pg_stale_sub bigint;
                                                                                            v_pg_stale_sr bigint;
                                                                                            v_pg_repair_res jsonb;
                                                                                          BEGIN
                                                                                            DELETE FROM public.assignment_groups_members
                                                                                            WHERE assignment_id = v_inv_a AND assignment_group_id = v_coex_grp AND profile_id = pg_temp.p(9);

                                                                                            INSERT INTO public.submissions (
                                                                                              class_id, assignment_id, profile_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active
                                                                                            ) VALUES (
                                                                                              991101, v_inv_a, pg_temp.p(9), NULL, 'org/pre-group-stale', 'pg-stale-sha', 1, 1, false
                                                                                            )
                                                                                            RETURNING id INTO v_pg_stale_sub;

                                                                                            INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                            VALUES (991101, v_pg_stale_sub, v_inv_r, 'Durable Inv Rubric', 0, 0, 0)
                                                                                            ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = EXCLUDED.tweak
                                                                                            RETURNING id INTO v_pg_stale_sr;

                                                                                            INSERT INTO public.review_assignments (
                                                                                              class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                              assignee_profile_id, due_date
                                                                                            ) VALUES (
                                                                                              991101, v_inv_a, v_pg_stale_sub, v_inv_r, v_pg_stale_sr,
                                                                                              pg_temp.p(1), now() + interval '3 days'
                                                                                            );

                                                                                            -- Re-add student to group so v_pg_sub (active individual) is now an obsolete pre-group replacement.
                                                                                            INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                                                                                            VALUES (991101, v_inv_a, v_coex_grp, pg_temp.p(9), pg_temp.p(1));

                                                                                            PERFORM pg_temp.as_user(pg_temp.u('inst'));
                                                                                            v_pg_repair_res := public.bulk_assign_reviews(
                                                                                              991101,
                                                                                              v_inv_a,
                                                                                              v_inv_r,
                                                                                              jsonb_build_array(
                                                                                                jsonb_build_object(
                                                                                                  'assignee_profile_id', pg_temp.p(1),
                                                                                                  'submission_id', v_pg_stale_sub
                                                                                                )
                                                                                              ),
                                                                                              now() + interval '3 days',
                                                                                              NULL
                                                                                            );
                                                                                            PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

                                                                                            PERFORM pg_temp.ok(
                                                                                              (v_pg_repair_res->>'success')::boolean = false
                                                                                              AND v_pg_repair_res->>'error_code' = '23514',
                                                                                              'bulk_assign_reviews rejects stale-review repair when active replacement is an obsolete pre-group individual submission'
                                                                                            );
                                                                                          END;

                                                                                          -- 17) Resolved unmatched-grader ("could not be assigned") last_error is selected
                                                                                          --     by _select_grading_automation_cron_assignments() and cleared once staff
                                                                                          --     manually cover the last uncovered submission.
                                                                                          DECLARE
                                                                                            v_cl_srs bigint;
                                                                                            v_cl_a bigint;
                                                                                            v_cl_r bigint;
                                                                                            v_cl_rp bigint;
                                                                                            v_cl_rc bigint;
                                                                                            v_cl_sub bigint;
                                                                                            v_cl_res jsonb;
                                                                                            v_cl_selected bigint[];
                                                                                            v_cl_err_after text;
                                                                                          BEGIN
                                                                                            INSERT INTO public.assignment_self_review_settings (class_id)
                                                                                            VALUES (991101)
                                                                                            RETURNING id INTO v_cl_srs;

                                                                                            INSERT INTO public.assignments (
                                                                                              class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                                                                                              group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                                                                                            ) VALUES (
                                                                                              991101, 'Clear Resolved Unassigned Error', 'clear-resolved-unassigned-err', 'desc',
                                                                                              now() - interval '10 days', now() - interval '2 days', 100, 0,
                                                                                              'individual', v_cl_srs, 0, true, true
                                                                                            )
                                                                                            RETURNING id INTO v_cl_a;

                                                                                            INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                            VALUES (991101, v_cl_a, 'Grading Rubric', 'grading-review')
                                                                                            RETURNING id INTO v_cl_r;

                                                                                            INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                                                            VALUES (991101, v_cl_a, v_cl_r, 'P1', 1)
                                                                                            RETURNING id INTO v_cl_rp;

                                                                                            INSERT INTO public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, ordinal, total_points, is_additive)
                                                                                            VALUES (991101, v_cl_a, v_cl_r, v_cl_rp, 'C1', 1, 10, true)
                                                                                            RETURNING id INTO v_cl_rc;

                                                                                            INSERT INTO public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, points, is_annotation, is_comment_required, is_required)
                                                                                            VALUES (991101, v_cl_a, v_cl_r, v_cl_rc, 'Chk1', 1, 10, false, false, false);

                                                                                            UPDATE public.assignments SET grading_rubric_id = v_cl_r WHERE id = v_cl_a;

                                                                                            -- Ensure conflict between s1 (p9) and g1 (p3); subset = {g1}, so auto-assign records "could not be assigned".
                                                                                            INSERT INTO public.grading_conflicts (class_id, student_profile_id, grader_profile_id, created_by_profile_id, reason)
                                                                                            VALUES (991101, pg_temp.p(9), pg_temp.p(3), pg_temp.p(1), 'Test 17 conflict')
                                                                                            ON CONFLICT DO NOTHING;

                                                                                            INSERT INTO public.submissions (
                                                                                              class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active
                                                                                            ) VALUES (
                                                                                              991101, v_cl_a, pg_temp.p(9), 'org/clear-err', 'cl-sha', 1, 1, true
                                                                                            )
                                                                                            RETURNING id INTO v_cl_sub;

                                                                                            INSERT INTO public.assignment_grading_policies (
                                                                                              class_id, assignment_id, enabled, profile_id, assignee_pool, grader_subset_profile_ids, review_due_hours
                                                                                            ) VALUES (
                                                                                              991101, v_cl_a, true, NULL, 'graders', ARRAY[pg_temp.p(3)], 48
                                                                                            )
                                                                                            ON CONFLICT (assignment_id) DO UPDATE
                                                                                            SET enabled = true, profile_id = NULL, assignee_pool = 'graders',
                                                                                                grader_subset_profile_ids = ARRAY[pg_temp.p(3)], review_due_hours = 48, next_check_at = NULL;

                                                                                            v_cl_res := public._auto_assign_reviews_for_assignment(v_cl_a);
                                                                                            PERFORM pg_temp.ok(
                                                                                              (SELECT last_error FROM public.assignment_grading_policies WHERE assignment_id = v_cl_a) LIKE '%could not be assigned%',
                                                                                              'auto-assign records unmatched-grader warning when only conflicted grader is in subset'
                                                                                            );

                                                                                            -- Instructor manually assigns instructor p(1) to cover the submission.
                                                                                            PERFORM public.save_manual_review_assignment(
                                                                                              p_class_id => 991101,
                                                                                              p_assignment_id => v_cl_a,
                                                                                              p_submission_id => v_cl_sub,
                                                                                              p_rubric_id => v_cl_r,
                                                                                              p_assignee_profile_id => pg_temp.p(1),
                                                                                              p_due_date => now() + interval '3 days'
                                                                                            );

                                                                                            UPDATE public.assignment_grading_policies
                                                                                            SET next_check_at = NULL,
                                                                                                last_run_at = now() - interval '20 minutes'
                                                                                            WHERE assignment_id = v_cl_a;

                                                                                            v_cl_selected := public._select_grading_automation_cron_assignments();
                                                                                            PERFORM pg_temp.ok(
                                                                                              v_cl_a = ANY(v_cl_selected),
                                                                                              'cron selector schedules diagnostic refresh for resolved unmatched-grader warning'
                                                                                            );

                                                                                            PERFORM public._auto_assign_reviews_for_assignment(v_cl_a);
                                                                                            SELECT last_error INTO v_cl_err_after
                                                                                            FROM public.assignment_grading_policies
                                                                                            WHERE assignment_id = v_cl_a;

                                                                                            PERFORM pg_temp.ok(
                                                                                              v_cl_err_after IS NULL,
                                                                                              'diagnostic sweep clears resolved unmatched-grader warning after manual coverage'
                                                                                            );

                                                                                            -- 18) bulk_assign_reviews reassignment rejects a source review whose linked
                                                                                            --     submission_review was completed by the source grader even when
                                                                                            --     review_assignments.completed_at is still NULL.
                                                                                            DECLARE
                                                                                              v_done_sr_id bigint;
                                                                                              v_done_reassign_res jsonb;
                                                                                            BEGIN
                                                                                              SELECT submission_review_id INTO v_done_sr_id
                                                                                              FROM public.review_assignments
                                                                                              WHERE assignment_id = v_cl_a
                                                                                                AND submission_id = v_cl_sub
                                                                                                AND rubric_id = v_cl_r
                                                                                                AND assignee_profile_id = pg_temp.p(1)
                                                                                              LIMIT 1;

                                                                                              UPDATE public.submission_reviews
                                                                                              SET completed_at = now(),
                                                                                                  completed_by = pg_temp.p(1),
                                                                                                  grader = pg_temp.p(1),
                                                                                                  released = true
                                                                                              WHERE id = v_done_sr_id;

                                                                                              UPDATE public.review_assignments
                                                                                              SET completed_at = NULL
                                                                                              WHERE assignment_id = v_cl_a
                                                                                                AND submission_id = v_cl_sub
                                                                                                AND rubric_id = v_cl_r
                                                                                                AND assignee_profile_id = pg_temp.p(1);

                                                                                              PERFORM pg_temp.as_user(pg_temp.u('inst'));
                                                                                              v_done_reassign_res := public.bulk_assign_reviews(
                                                                                                991101,
                                                                                                v_cl_a,
                                                                                                v_cl_r,
                                                                                                jsonb_build_array(
                                                                                                  jsonb_build_object(
                                                                                                    'assignee_profile_id', pg_temp.p(5),
                                                                                                    'submission_id', v_cl_sub
                                                                                                  )
                                                                                                ),
                                                                                                now() + interval '4 days',
                                                                                                pg_temp.p(1)
                                                                                              );
                                                                                              PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

                                                                                              PERFORM pg_temp.ok(
                                                                                                (v_done_reassign_res->>'success')::boolean = false
                                                                                                AND v_done_reassign_res->>'error_code' = '23514'
                                                                                                AND (SELECT released FROM public.submission_reviews WHERE id = v_done_sr_id) = true,
                                                                                                'bulk_assign_reviews rejects reassigning review completed by source grader on submission_reviews'
                                                                                              );

                                                                                              -- 19) list_live_deferred_replacement_submissions uses server clock + lease table
                                                                                              --     and enforces grader/review-manager authorization; check_assignment_deadlines_passed
                                                                                              --     skips archived classes.
                                                                                              DECLARE
                                                                                                v_live_rep_sub bigint;
                                                                                                v_stale_rep_sub bigint;
                                                                                                v_live_ids bigint[];
                                                                                                v_student_denied boolean := false;
                                                                                                v_arch_srs bigint;
                                                                                                v_arch_a bigint;
                                                                                                v_arch_rub bigint;
                                                                                                v_arch_sub bigint;
                                                                                                v_arch_p_priv uuid := gen_random_uuid();
                                                                                                v_arch_p_pub uuid := gen_random_uuid();
                                                                                              BEGIN
                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                                  is_active, ingestion_pending, activate_on_ingestion_complete
                                                                                                ) VALUES (
                                                                                                  991101, v_cl_a, pg_temp.p(11), 'org/live-rep', 'live-rep-sha', 1, 1,
                                                                                                  false, true, true
                                                                                                )
                                                                                                RETURNING id INTO v_live_rep_sub;

                                                                                                INSERT INTO public.pr_submission_ingestion_leases (submission_id, lease_token, leased_at)
                                                                                                VALUES (v_live_rep_sub, gen_random_uuid(), now() - interval '2 minutes');

                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                                  is_active, ingestion_pending, activate_on_ingestion_complete
                                                                                                ) VALUES (
                                                                                                  991101, v_cl_a, pg_temp.p(13), 'org/stale-rep', 'stale-rep-sha', 1, 1,
                                                                                                  false, true, true
                                                                                                )
                                                                                                RETURNING id INTO v_stale_rep_sub;

                                                                                                INSERT INTO public.pr_submission_ingestion_leases (submission_id, lease_token, leased_at)
                                                                                                VALUES (v_stale_rep_sub, gen_random_uuid(), now() - interval '20 minutes');

                                                                                                PERFORM pg_temp.as_user(pg_temp.u('inst'));
                                                                                                SELECT COALESCE(ARRAY_AGG(r.id ORDER BY r.id), ARRAY[]::bigint[])
                                                                                                INTO v_live_ids
                                                                                                FROM public.list_live_deferred_replacement_submissions(v_cl_a) r;

                                                                                                PERFORM pg_temp.ok(
                                                                                                  v_live_ids = ARRAY[v_live_rep_sub],
                                                                                                  'list_live_deferred_replacement_submissions returns live (<15m) leases and excludes stale (>15m) leases'
                                                                                                );

                                                                                                PERFORM pg_temp.as_user(pg_temp.u('s1'));
                                                                                                BEGIN
                                                                                                  PERFORM 1 FROM public.list_live_deferred_replacement_submissions(v_cl_a);
                                                                                                EXCEPTION
                                                                                                  WHEN insufficient_privilege THEN
                                                                                                    v_student_denied := true;
                                                                                                END;
                                                                                                PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

                                                                                                PERFORM pg_temp.ok(
                                                                                                  v_student_denied,
                                                                                                  'list_live_deferred_replacement_submissions rejects non-staff student callers'
                                                                                                );

                                                                                                -- Archived class must be skipped by check_assignment_deadlines_passed()
                                                                                                INSERT INTO public.classes (id, name, slug, time_zone, archived)
                                                                                                VALUES (991198, 'CS Archived SR', 'cs-ga-991198', 'America/New_York', true);

                                                                                                INSERT INTO public.profiles (id, class_id, is_private_profile, name) VALUES
                                                                                                  (v_arch_p_priv, 991198, true, 'arch-stu-priv'),
                                                                                                  (v_arch_p_pub, 991198, false, 'arch-stu-pub');

                                                                                                INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
                                                                                                VALUES (pg_temp.u('s1'), 991198, 'student', v_arch_p_priv, v_arch_p_pub, false);

                                                                                                INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset)
                                                                                                VALUES (991198, true, 24)
                                                                                                RETURNING id INTO v_arch_srs;

                                                                                                INSERT INTO public.assignments (
                                                                                                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                                                                                                  group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                                                                                                ) VALUES (
                                                                                                  991198, 'Archived Class SR', 'arch-sr-991198', 'desc',
                                                                                                  now() - interval '5 days', now() - interval '1 hour', 100, 0,
                                                                                                  'individual', v_arch_srs, 0, true, true
                                                                                                )
                                                                                                RETURNING id INTO v_arch_a;

                                                                                                INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                                VALUES (991198, v_arch_a, 'Self Review', 'self-review')
                                                                                                RETURNING id INTO v_arch_rub;

                                                                                                UPDATE public.assignments SET self_review_rubric_id = v_arch_rub WHERE id = v_arch_a;

                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                                  is_active, ingestion_pending, created_at
                                                                                                ) VALUES (
                                                                                                  991198, v_arch_a, v_arch_p_priv, 'org/arch-sr', 'arch-sha', 1, 1,
                                                                                                  true, false, now() - interval '2 hours'
                                                                                                )
                                                                                                RETURNING id INTO v_arch_sub;

                                                                                                PERFORM public.check_assignment_deadlines_passed();

                                                                                                PERFORM pg_temp.ok(
                                                                                                  NOT EXISTS (
                                                                                                    SELECT 1 FROM public.review_assignments
                                                                                                    WHERE assignment_id = v_arch_a
                                                                                                  ),
                                                                                                  'check_assignment_deadlines_passed skips archived classes'
                                                                                                );
                                                                                              END;

                                                                                              -- 20) bulk_assign_reviews stale-part merge never shortens original deadline
                                                                                              --     and reports deadlines_preserved accurately; reactivating a submission
                                                                                              --     with an unstarted conflicting review does not record a manual tombstone.
                                                                                              DECLARE
                                                                                                v_m_srs bigint;
                                                                                                v_m_a bigint;
                                                                                                v_m_r bigint;
                                                                                                v_m_p1 bigint;
                                                                                                v_m_p2 bigint;
                                                                                                v_m_sub1 bigint;
                                                                                                v_m_sub2 bigint;
                                                                                                v_m_stale_due timestamptz := now() + interval '10 days';
                                                                                                v_m_earlier_due timestamptz := now() + interval '2 days';
                                                                                                v_m_res jsonb;
                                                                                                v_m_ra_due timestamptz;
                                                                                                v_m_ra_parts bigint[];
                                                                                                v_react_sub1 bigint;
                                                                                                v_react_sub2 bigint;
                                                                                              BEGIN
                                                                                                INSERT INTO public.assignment_self_review_settings (class_id, enabled)
                                                                                                VALUES (991101, false)
                                                                                                RETURNING id INTO v_m_srs;

                                                                                                INSERT INTO public.assignments (
                                                                                                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                                                                                                  group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
                                                                                                ) VALUES (
                                                                                                  991101, 'Merge & Reactivate Test', 'merge-reactivate-991101', 'desc',
                                                                                                  now() - interval '5 days', now() - interval '1 day', 100, 0,
                                                                                                  'individual', v_m_srs, 0, true, true
                                                                                                )
                                                                                                RETURNING id INTO v_m_a;

                                                                                                INSERT INTO public.rubrics (class_id, assignment_id, name, review_round)
                                                                                                VALUES (991101, v_m_a, 'Grading Rubric', 'grading-review')
                                                                                                RETURNING id INTO v_m_r;

                                                                                                UPDATE public.assignments SET grading_rubric_id = v_m_r WHERE id = v_m_a;

                                                                                                INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                                                                VALUES (991101, v_m_a, v_m_r, 'Part 1', 1)
                                                                                                RETURNING id INTO v_m_p1;

                                                                                                INSERT INTO public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal)
                                                                                                VALUES (991101, v_m_a, v_m_r, 'Part 2', 2)
                                                                                                RETURNING id INTO v_m_p2;

                                                                                                -- Insert sub1 (active) then sub2 (active, demoting sub1).
                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active
                                                                                                ) VALUES (
                                                                                                  991101, v_m_a, pg_temp.p(11), 'org/merge-1', 'merge-sha-1', 1, 1, true
                                                                                                )
                                                                                                RETURNING id INTO v_m_sub1;

                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active
                                                                                                ) VALUES (
                                                                                                  991101, v_m_a, pg_temp.p(11), 'org/merge-1', 'merge-sha-2', 2, 1, true
                                                                                                )
                                                                                                RETURNING id INTO v_m_sub2;

                                                                                                -- Create a stale Part 1 review on inactive sub1 with a later deadline (now + 10d).
                                                                                                INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                                VALUES (991101, v_m_sub1, v_m_r, 'Grading Rubric', 0, 0, 0)
                                                                                                ON CONFLICT (submission_id, rubric_id) DO NOTHING;

                                                                                                INSERT INTO public.review_assignments (
                                                                                                  class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                                  assignee_profile_id, due_date
                                                                                                )
                                                                                                SELECT 991101, v_m_a, v_m_sub1, v_m_r, sr.id, pg_temp.p(5), v_m_stale_due
                                                                                                FROM public.submission_reviews sr
                                                                                                WHERE sr.submission_id = v_m_sub1 AND sr.rubric_id = v_m_r;

                                                                                                INSERT INTO public.review_assignment_rubric_parts (class_id, review_assignment_id, rubric_part_id)
                                                                                                SELECT 991101, ra.id, v_m_p1
                                                                                                FROM public.review_assignments ra
                                                                                                WHERE ra.submission_id = v_m_sub1 AND ra.assignee_profile_id = pg_temp.p(5);

                                                                                                -- Now bulk_assign_reviews repairs the stale Part 1 review on sub1 AND assigns Part 2 on active sub2
                                                                                                -- to the SAME grader with an EARLIER deadline (now + 2d), matching CLI --by-part retarget + allocate.
                                                                                                PERFORM pg_temp.as_user(pg_temp.u('inst'));
                                                                                                v_m_res := public.bulk_assign_reviews(
                                                                                                  991101,
                                                                                                  v_m_a,
                                                                                                  v_m_r,
                                                                                                  jsonb_build_array(
                                                                                                    jsonb_build_object(
                                                                                                      'assignee_profile_id', pg_temp.p(5),
                                                                                                      'submission_id', v_m_sub1,
                                                                                                      'rubric_part_id', v_m_p1
                                                                                                    ),
                                                                                                    jsonb_build_object(
                                                                                                      'assignee_profile_id', pg_temp.p(5),
                                                                                                      'submission_id', v_m_sub2,
                                                                                                      'rubric_part_id', v_m_p2
                                                                                                    )
                                                                                                  ),
                                                                                                  v_m_earlier_due,
                                                                                                  NULL
                                                                                                );
                                                                                                PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

                                                                                                SELECT ra.due_date,
                                                                                                       ARRAY(
                                                                                                         SELECT rarp.rubric_part_id
                                                                                                         FROM public.review_assignment_rubric_parts rarp
                                                                                                         WHERE rarp.review_assignment_id = ra.id
                                                                                                         ORDER BY rarp.rubric_part_id
                                                                                                       )
                                                                                                INTO v_m_ra_due, v_m_ra_parts
                                                                                                FROM public.review_assignments ra
                                                                                                WHERE ra.submission_id = v_m_sub2
                                                                                                  AND ra.rubric_id = v_m_r
                                                                                                  AND ra.assignee_profile_id = pg_temp.p(5);

                                                                                                PERFORM pg_temp.ok(
                                                                                                  (v_m_res->>'success')::boolean = true
                                                                                                  AND (v_m_res->>'deadlines_preserved')::integer = 1
                                                                                                  AND v_m_ra_due = v_m_stale_due
                                                                                                  AND v_m_ra_parts = ARRAY[v_m_p1, v_m_p2],
                                                                                                  'bulk_assign_reviews preserves later original deadline when merging stale part into active submission review'
                                                                                                );

                                                                                                -- Reactivation conflict deletion must NOT create a manual-unassign tombstone.
                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active
                                                                                                ) VALUES (
                                                                                                  991101, v_m_a, pg_temp.p(13), 'org/react-1', 'react-sha-1', 1, 1, true
                                                                                                )
                                                                                                RETURNING id INTO v_react_sub1;

                                                                                                INSERT INTO public.submissions (
                                                                                                  class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, is_active
                                                                                                ) VALUES (
                                                                                                  991101, v_m_a, pg_temp.p(13), 'org/react-1', 'react-sha-2', 2, 1, true
                                                                                                )
                                                                                                RETURNING id INTO v_react_sub2;

                                                                                                INSERT INTO public.submission_reviews (class_id, submission_id, rubric_id, name, total_score, total_autograde_score, tweak)
                                                                                                VALUES
                                                                                                  (991101, v_react_sub1, v_m_r, 'Grading Rubric', 0, 0, 0),
                                                                                                  (991101, v_react_sub2, v_m_r, 'Grading Rubric', 0, 0, 0)
                                                                                                ON CONFLICT (submission_id, rubric_id) DO NOTHING;

                                                                                                INSERT INTO public.review_assignments (
                                                                                                  class_id, assignment_id, submission_id, rubric_id, submission_review_id,
                                                                                                  assignee_profile_id, due_date
                                                                                                )
                                                                                                SELECT 991101, v_m_a, sr.submission_id, v_m_r, sr.id, pg_temp.p(5), now() + interval '5 days'
                                                                                                FROM public.submission_reviews sr
                                                                                                WHERE sr.submission_id IN (v_react_sub1, v_react_sub2)
                                                                                                  AND sr.rubric_id = v_m_r;

                                                                                                -- Reactivate v_react_sub1 (deactivating v_react_sub2, which triggers update_review_assignments_on_submission_deactivation
                                                                                                -- to delete the unstarted conflicting review on v_react_sub1 before moving v_react_sub2's review over).
                                                                                                UPDATE public.submissions SET is_active = false WHERE id = v_react_sub2;
                                                                                                UPDATE public.submissions SET is_active = true WHERE id = v_react_sub1;
                                                                                                SET CONSTRAINTS ALL IMMEDIATE;

                                                                                                PERFORM pg_temp.ok(
                                                                                                  NOT EXISTS (
                                                                                                    SELECT 1
                                                                                                    FROM public.auto_assign_review_tombstones t
                                                                                                    WHERE t.submission_id = v_react_sub1
                                                                                                      AND t.rubric_id = v_m_r
                                                                                                  ),
                                                                                                  'update_review_assignments_on_submission_deactivation does not create manual-unassign tombstone on conflict cleanup'
                                                                                                );

                                                                                                -- delete_submission_files_with_lease(p_include_grading_data => true) must abort under lock
                                                                                                -- if grading data appeared concurrently (fail-safe deletion invariant).
                                                                                                DECLARE
                                                                                                  v_gd_sub bigint;
                                                                                                  v_gd_token uuid := gen_random_uuid();
                                                                                                  v_gd_aborted boolean := false;
                                                                                                BEGIN
                                                                                                  INSERT INTO public.submissions (
                                                                                                    class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt,
                                                                                                    is_active, ingestion_pending
                                                                                                  ) VALUES (
                                                                                                    991101, v_m_a, pg_temp.p(15), 'org/gd-race', 'gd-race-sha', 1, 1,
                                                                                                    false, true
                                                                                                  )
                                                                                                  RETURNING id INTO v_gd_sub;

                                                                                                  INSERT INTO public.pr_submission_ingestion_leases (submission_id, lease_token, leased_at)
                                                                                                  VALUES (v_gd_sub, v_gd_token, now());

                                                                                                  INSERT INTO public.submission_files (class_id, submission_id, profile_id, name, contents)
                                                                                                  VALUES (991101, v_gd_sub, pg_temp.p(15), 'main.py', 'print(1)');

                                                                                                  INSERT INTO public.grader_results (
                                                                                                    class_id, submission_id, profile_id, score, max_score, ret_code, lint_passed, lint_output, lint_output_format
                                                                                                  ) VALUES (
                                                                                                    991101, v_gd_sub, pg_temp.p(15), 10, 10, 0, true, '', 'text'
                                                                                                  );

                                                                                                  BEGIN
                                                                                                    PERFORM public.delete_submission_files_with_lease(v_gd_sub, v_gd_token, true);
                                                                                                  EXCEPTION
                                                                                                    WHEN check_violation THEN
                                                                                                      v_gd_aborted := true;
                                                                                                  END;

                                                                                                  PERFORM pg_temp.ok(
                                                                                                    v_gd_aborted
                                                                                                    AND EXISTS (SELECT 1 FROM public.grader_results WHERE submission_id = v_gd_sub)
                                                                                                    AND EXISTS (SELECT 1 FROM public.submission_files WHERE submission_id = v_gd_sub),
                                                                                                    'delete_submission_files_with_lease aborts under lock if grading data exists when p_include_grading_data=true'
                                                                                                  );
                                                                                                END;
                                                                                              END;
                                                                                            END;
                                                                                          END;
                                                                                        END;
                                                                                      END;
                                                                                    END;
                                                                                  END;
                                                                                END;
                                                                              END;
                                                                            END;
                                                                          END;
                                                                        END;
                                                                      END;
                                                                    END;
                                                                  END;
                                                                END;
                                                              END;
                                                            END;
                                                          END;
                                                        END;
                                                      END;
                                                    END;
                                                  END;
                                                END;
                                              END;
                                            END;
                                          END;
                                        END;
                                      END;
                                    END;
                                  END;
                                END;
                              END;
                            END;
                          END;
                        END;
                      END;
                    END;
                  END;
                END;
              END;
            END;
          END;
        END;
      END;
    END;
  END;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 8. Registered submission delete paths clear tombstones. auto_assign_review_tombstones references
--    submissions with NO ACTION, and both paths delete review_assignments (which records
--    tombstones) before deleting submissions, so a path that missed the table would fail with 23503.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_srs bigint;
  v_a_repo bigint;
  v_rubric_id bigint;
  v_repo_id bigint;
  v_sub bigint;
  v_sr bigint;
BEGIN
  UPDATE public.classes SET github_org = 'ga-org-991101' WHERE id = 991101;
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Repo Cleanup', 'hw-repo-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a_repo;

  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a_repo;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a_repo, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a_repo;
  END IF;

  INSERT INTO public.repositories (class_id, assignment_id, profile_id, assignment_group_id, repository)
  VALUES (991101, v_a_repo, pg_temp.p(11), NULL, 'ga-org-991101/hw-repo-s2')
  RETURNING id INTO v_repo_id;

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha, run_number, run_attempt, is_active)
  VALUES (v_a_repo, 991101, pg_temp.p(11), 'ga-org-991101/hw-repo-s2', v_repo_id, 'sharepo', 1, 1, true)
  RETURNING id INTO v_sub;

  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_sub, v_rubric_id, 991101, 'Grading Rubric', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT id INTO v_sr FROM public.submission_reviews WHERE submission_id = v_sub AND rubric_id = v_rubric_id;

  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(3), v_sub, v_sr, v_a_repo, v_rubric_id, 991101, now() + interval '1 day');

  INSERT INTO fx (k, v_bigint) VALUES ('a_repo', v_a_repo), ('repo_sub', v_sub), ('repo_id', v_repo_id);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a_repo bigint := (SELECT v_bigint FROM fx WHERE k = 'a_repo');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  v_res := public.cleanup_individual_repositories_for_assignment(991101, v_a_repo);
  PERFORM pg_temp.ok((v_res->'summary'->>'submissions_deleted')::integer = 1,
    'cleanup_individual_repositories_for_assignment deletes the submission: ' || v_res::text);
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_a_main bigint := (SELECT v_bigint FROM fx WHERE k = 'a_main');
  v_repo_sub bigint := (SELECT v_bigint FROM fx WHERE k = 'repo_sub');
  v_repo_id bigint := (SELECT v_bigint FROM fx WHERE k = 'repo_id');
BEGIN
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.submissions WHERE id = v_repo_sub)
    AND NOT EXISTS (SELECT 1 FROM public.repositories WHERE id = v_repo_id)
    AND NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE submission_id = v_repo_sub),
    'cleanup_individual_repositories_for_assignment removes the submission, its repository and its tombstone'
  );

  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE assignment_id = v_a_main),
    'fixture: the assignment to delete still has a tombstone'
  );
  PERFORM public.delete_assignment_with_all_data(v_a_main, 991101, false, NULL);
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = v_a_main)
    AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE assignment_id = v_a_main)
    AND NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE assignment_id = v_a_main),
    'delete_assignment_with_all_data removes the assignment, its submissions and their tombstones'
  );
END $$;

ROLLBACK;
\echo grading-automation: all checks passed
