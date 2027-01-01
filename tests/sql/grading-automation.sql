-- Disposable-database regression suite for grading automation profiles, per-assignment
-- auto-assignment, tombstones, late-token windows, triggers, RLS validation, and grading reminders
-- (supabase/migrations/20261225110000_grading_automation_profiles_and_reminders.sql), and the
-- review-assignment writes that follow manage_review_assignments
-- (supabase/migrations/20261226105000_review_assignment_writes_by_capability.sql, section 13), and
-- bulk_assign_reviews' opt-in slot coverage for CSV imports
-- (supabase/migrations/20261231120000_bulk_assign_reviews_exclusive_slot_check.sql, section 14).
--
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i <supabase_db_container> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/grading-automation.sql
-- The checks run in one transaction that is rolled back. After it, the suite CALLs the cron
-- procedure once at top level, as pg_cron does, which sweeps only what the database already
-- holds, the same as the scheduled job; then it checks the pg_cron job's command. Prints
-- "grading-automation: all checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
\set ON_ERROR_STOP on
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
      WHEN 'g_coord' THEN '9110'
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

  -- A missing assignment id and an existing one in a class the caller cannot manage give the same
  -- error, so these RPCs do not reveal which ids exist.
  PERFORM pg_temp.expect_state(
    'SELECT public.run_auto_assign_reviews_for_assignment(-991101)',
    '42501',
    'run_auto_assign_reviews_for_assignment gives 42501, not "not found", for a missing id'
  );
  PERFORM pg_temp.expect_state(
    'SELECT public.get_assignment_auto_assign_coverage(-991101)',
    '42501',
    'get_assignment_auto_assign_coverage gives 42501, not "not found", for a missing id'
  );
  PERFORM pg_temp.expect_state(
    'SELECT public.clear_auto_assign_review_tombstones(-991101)',
    '42501',
    'clear_auto_assign_review_tombstones gives 42501, not "not found", for a missing id'
  );
  PERFORM pg_temp.expect_state(
    format('SELECT public.get_assignment_auto_assign_coverage(%s)', v_a_main),
    '42501',
    'outsider cannot read get_assignment_auto_assign_coverage for an existing assignment'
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
  -- Written as finalize_submission_early writes it (the deadline has passed, so the RPC itself would
  -- refuse): only a row marked is_early_finalization is a finalization, and only with
  -- pawtograder.finalizing_submission_early on may a row be marked.
  PERFORM set_config('pawtograder.finalizing_submission_early', 'on', true);
  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note, is_early_finalization)
  VALUES (v_a_tok, 991101, pg_temp.p(15), pg_temp.p(15), -1, 0, 0, 'Early finalize', true);
  PERFORM set_config('pawtograder.finalizing_submission_early', '', true);

  SELECT next_check_at INTO v_next_check FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok;
  PERFORM pg_temp.ok(v_next_check IS NULL, 'negative due-date exception clears next_check_at');

  v_res := public._auto_assign_reviews_for_assignment(v_a_tok);
  PERFORM pg_temp.ok((v_res->>'assigned_count')::integer = 1,
    'early-finalized student is assigned immediately without waiting for late-token window');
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
  -- prevents another upcoming email right away!
  UPDATE public.review_assignments SET due_date = now() + interval '12 hours' WHERE id = v_ra_s2_new;
  v_res := public.process_course_grading_reminders(991101);
  PERFORM pg_temp.ok((v_res->>'upcoming_sent')::integer = 0,
    'per-grader upcoming throttle prevents repeat emails when staggered reviews enter window');

  -- Backdate throttle by 13h -> now a single consolidated digest goes out counting BOTH open reviews (not just 1!)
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
-- 7. Manual bulk assignment and the engine: bulk_assign_reviews holds the engine's advisory lock
--    shared, skips a draft whose submission the engine already gave to another grader, and a
--    reassignment replaces the grader in the same call without recording a tombstone, and the
--    replacement stays tracked as automation's without its due date being refreshed in the call.
--    A review on a superseded submission is not moved onto a current one that already has an
--    overlapping review, and is moved when the reviews cover different rubric parts, or when the
--    current submission has no review row for the rubric yet
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_rubric_id bigint;
  v_part_id bigint;
  v_crit_id bigint;
  v_sub_b1 bigint;
  v_sub_b2 bigint;
  v_res jsonb;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Bulk Assign', 'hw-bulk-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;

  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a;
  END IF;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal) VALUES (v_a, v_rubric_id, 991101, 'P1', 1) RETURNING id INTO v_part_id;
  INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive) VALUES (v_a, v_rubric_id, v_part_id, 991101, 'C1', 1, 10, true) RETURNING id INTO v_crit_id;
  INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required) VALUES (v_a, v_rubric_id, v_crit_id, 991101, 'K1', 1, 10, false, false, false);

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(9), 'org/b1', 'shab1', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_b1;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/b2', 'shab2', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_b2;

  -- The engine assigns both submissions while an instructor's bulk-assign draft is still open.
  v_res := public._auto_assign_reviews_for_assignment(v_a);
  PERFORM pg_temp.ok(v_res->>'status' = 'ok' AND (v_res->>'assigned_count')::integer = 2,
    'fixture: the engine assigns both bulk-assign submissions: ' || v_res::text);

  INSERT INTO fx (k, v_bigint) VALUES ('a_bulk', v_a), ('rubric_bulk', v_rubric_id), ('sub_b2', v_sub_b2);
  INSERT INTO fx (k, v_uuid)
  SELECT 'auto_b2', ra.assignee_profile_id
  FROM public.review_assignments ra
  WHERE ra.submission_id = v_sub_b2 AND ra.rubric_id = v_rubric_id;
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'a_bulk');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_bulk');
  v_sub_b2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_b2');
  v_auto uuid := (SELECT v_uuid FROM fx WHERE k = 'auto_b2');
  v_other uuid;
  v_draft jsonb;
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  v_other := CASE WHEN v_auto = pg_temp.p(3) THEN pg_temp.p(5) ELSE pg_temp.p(3) END;
  v_draft := jsonb_build_array(jsonb_build_object(
    'submission_id', v_sub_b2, 'assignee_profile_id', v_other, 'rubric_part_id', NULL));

  -- The draft was built while sub_b2 was unassigned; it now belongs to the engine's grader.
  -- Five arguments, as the CLI and the bulk-assign dialog call it.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id, v_draft, now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'skipped_auto_assigned')::integer = 1
    AND v_res->'skipped_auto_assigned_submission_ids' = jsonb_build_array(v_sub_b2)
    AND (v_res->>'assignments_created')::integer = 0
    AND (v_res->>'assignments_replaced')::integer = 0,
    'bulk_assign_reviews skips and reports a draft whose submission automation assigned to another grader: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sub_b2 AND ra.rubric_id = v_rubric_id) = ARRAY[v_auto],
    'the skipped draft adds no second grader'
  );

  -- Reassignment: hand sub_b2 from the engine's grader to the other grader in one call.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id, v_draft, now() + interval '3 days', v_auto);
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_replaced')::integer = 1
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'skipped_auto_assigned')::integer = 0,
    'bulk_assign_reviews with p_replace_assignee_profile_id replaces the grader: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sub_b2 AND ra.rubric_id = v_rubric_id) = ARRAY[v_other],
    'after reassignment only the new grader holds the review'
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'a_bulk');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_bulk');
  v_sub_b2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_b2');
  v_res jsonb;
BEGIN
  -- Transaction-level advisory locks last until the suite's ROLLBACK, so the shared lock taken by
  -- bulk_assign_reviews is still visible (the engine's exclusive lock is a separate row).
  PERFORM pg_temp.ok(
    EXISTS (
      SELECT 1
      FROM pg_catalog.pg_locks l
      WHERE l.locktype = 'advisory'
        AND l.pid = pg_catalog.pg_backend_pid()
        AND l.mode = 'ShareLock'
        AND l.granted
        AND l.classid = hashtext('pawtograder_auto_assign_reviews')::oid
        AND l.objid = (v_a % 2147483647)::integer::oid
        AND l.objsubid = 2
    ),
    'bulk_assign_reviews holds the engine''s per-assignment advisory lock in share mode'
  );

  PERFORM pg_temp.ok(
    NOT EXISTS (
      SELECT 1 FROM public.auto_assign_review_tombstones t
      WHERE t.submission_id = v_sub_b2 AND t.rubric_id = v_rubric_id
    ),
    'reassignment records no auto-assign tombstone'
  );
  -- #1530 review L4: the work is still automation's, so the skipped_auto_assigned guard and the
  -- due-date refresh on an extension keep applying to it.
  PERFORM pg_temp.ok(
    EXISTS (
      SELECT 1
      FROM public.review_assignments ra
      JOIN public.auto_assigned_review_assignments aara ON aara.review_assignment_id = ra.id
      WHERE ra.submission_id = v_sub_b2 AND ra.rubric_id = v_rubric_id
    ),
    'the replacement of an automated review stays tracked as automation''s'
  );
  PERFORM pg_temp.ok(
    pg_catalog.current_setting('pawtograder.suppress_auto_assign_tombstone', true) IS DISTINCT FROM '1',
    'bulk_assign_reviews turns tombstone suppression back off'
  );

  v_res := public._auto_assign_reviews_for_assignment(v_a);
  PERFORM pg_temp.ok((v_res->>'assigned_count')::integer = 0,
    'the engine leaves the reassigned submission alone: ' || v_res::text);
END $$;

-- #1543 review L2: a reassignment drafted on a superseded submission keeps the due date the caller
-- chose. On an assignment of its own (student p(11), no grading conflicts): the replaced grader's
-- automated review is left on an inactive submission, as a stale row can be. Phase 2 moves the
-- replacement onto the active submission; when the replacement was tracked before that, the move
-- ran the due-date refresh and pushed the date out to the policy's (prof1, the default again
-- since section 1: review_due_hours 72 after an assignment due yesterday).
DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_rubric_id bigint;
  v_new bigint;
  v_old bigint;
  v_sr bigint;
  v_ra bigint;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Stale Reassign', 'hw-stale-reassign-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;
  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a;
  END IF;
  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM public.assignment_grading_policies WHERE assignment_id = v_a AND enabled),
    'fixture: the stale-reassign assignment has an enabled grading policy, so the refresh would apply'
  );

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/sr', 'shasrold', 1, 1, false, now() - interval '3 days')
  RETURNING id INTO v_old;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/sr', 'shasrnew', 2, 1, true, now() - interval '2 days')
  RETURNING id INTO v_new;
  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_old, v_rubric_id, 991101, 'Grading Rubric', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT id INTO v_sr FROM public.submission_reviews WHERE submission_id = v_old AND rubric_id = v_rubric_id;
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(5), v_old, v_sr, v_a, v_rubric_id, 991101, now() + interval '5 days')
  RETURNING id INTO v_ra;
  INSERT INTO public.auto_assigned_review_assignments (review_assignment_id, class_id) VALUES (v_ra, 991101);

  INSERT INTO fx (k, v_bigint) VALUES ('sr_a', v_a), ('sr_rubric', v_rubric_id), ('sr_old', v_old), ('sr_new', v_new);
  INSERT INTO fx (k, v_ts) VALUES ('sr_due', date_trunc('second', now() + interval '2 hours'));
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_due timestamptz := (SELECT v_ts FROM fx WHERE k = 'sr_due');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  -- Hand p(5)'s automated review, still on the superseded submission, to p(3).
  v_res := public.bulk_assign_reviews(
    991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_old, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL)),
    v_due, pg_temp.p(5)
  );
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_replaced')::integer = 1
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'assignments_retargeted')::integer = 1,
    'fixture: the reassignment on the superseded submission is moved to the active one: ' || v_res::text
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_new');
  v_due timestamptz := (SELECT v_ts FROM fx WHERE k = 'sr_due');
  v_row record;
BEGIN
  SELECT ra.due_date,
         EXISTS (SELECT 1 FROM public.auto_assigned_review_assignments aara WHERE aara.review_assignment_id = ra.id) AS tracked
  INTO v_row
  FROM public.review_assignments ra
  WHERE ra.assignee_profile_id = pg_temp.p(3) AND ra.rubric_id = v_rubric_id AND ra.submission_id = v_new;
  PERFORM pg_temp.ok(
    FOUND AND v_row.tracked AND v_row.due_date = v_due,
    'a reassignment moved off a superseded submission keeps the chosen due date and stays automation''s: '
      || coalesce(v_row.due_date::text, 'no row') || ' vs ' || v_due::text
  );
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.review_assignments ra WHERE ra.rubric_id = v_rubric_id AND ra.submission_id = v_old),
    'no review is left on the superseded submission'
  );
END $$;

-- #1543 delta L3: a review is not moved off a superseded submission onto a current one that already
-- has an overlapping review of the rubric. Grading automation can assign the current submission
-- after a caller (the CLI) has planned to repair the stale review, and the move then gave two graders
-- the same work. On the stale-reassign assignment p(3) now holds the active submission, tracked as
-- automation's. p(5) holds the superseded one again, as the CLI would find a stale review; the
-- instructor's call repairs it and also drafts p(1) on the superseded submission.
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_sr bigint;
  v_ra bigint;
BEGIN
  SELECT id INTO v_sr FROM public.submission_reviews WHERE submission_id = v_old AND rubric_id = v_rubric_id;
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(5), v_old, v_sr, v_a, v_rubric_id, 991101, now() + interval '5 days')
  RETURNING id INTO v_ra;
  INSERT INTO fx (k, v_bigint) VALUES ('sr_stale_ra', v_ra);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_stale_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_stale_ra');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  v_res := public.bulk_assign_reviews(
    991101, v_a, v_rubric_id,
    jsonb_build_array(
      jsonb_build_object('submission_id', v_old, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_old, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL)
    ),
    now() + interval '4 days'
  );
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_retargeted')::integer = 0
    AND (v_res->>'assignments_updated')::integer = 1
    AND (v_res->>'assignments_created')::integer = 0
    AND (v_res->>'skipped_retargets')::integer = 2
    AND v_res->'skipped_retarget_review_assignment_ids' = jsonb_build_array(v_stale_ra),
    'reviews whose current submission is taken are not moved, and the one left in place is reported: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    pg_catalog.current_setting('pawtograder.suppress_auto_assign_tombstone', true) IS DISTINCT FROM '1',
    'bulk_assign_reviews turns tombstone suppression back off after removing an unmoved review'
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_new');
  v_stale_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_stale_ra');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT submission_id FROM public.review_assignments WHERE id = v_stale_ra) = v_old,
    'the stale review stays on the superseded submission for staff to clear'
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.rubric_id = v_rubric_id AND ra.submission_id = v_new) = ARRAY[pg_temp.p(3)],
    'only automation''s grader holds the current submission'
  );
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.review_assignments ra
                WHERE ra.rubric_id = v_rubric_id AND ra.assignee_profile_id = pg_temp.p(1)),
    'the review the call created on the superseded submission is removed, not left there'
  );
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones t
                WHERE t.submission_id = v_old AND t.rubric_id = v_rubric_id),
    'removing it records no auto-assign tombstone'
  );
END $$;

-- The same repair by rubric part: p(3)'s review of the current submission now covers part P1 and
-- p(5)'s stale review covers P2. They do not overlap, so the stale review is moved.
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_new');
  v_stale_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_stale_ra');
  v_p1 bigint;
  v_p2 bigint;
BEGIN
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
  VALUES (v_a, v_rubric_id, 991101, 'SR P1', 1) RETURNING id INTO v_p1;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
  VALUES (v_a, v_rubric_id, 991101, 'SR P2', 2) RETURNING id INTO v_p2;
  INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id)
  SELECT ra.id, v_p1, 991101
  FROM public.review_assignments ra
  WHERE ra.rubric_id = v_rubric_id AND ra.submission_id = v_new AND ra.assignee_profile_id = pg_temp.p(3);
  INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id)
  VALUES (v_stale_ra, v_p2, 991101);
  INSERT INTO fx (k, v_bigint) VALUES ('sr_p2', v_p2);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_rubric');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_p2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_p2');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  v_res := public.bulk_assign_reviews(
    991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_old, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', v_p2)),
    now() + interval '4 days'
  );
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_retargeted')::integer = 1
    AND (v_res->>'skipped_retargets')::integer = 0
    AND v_res->'skipped_retarget_review_assignment_ids' = '[]'::jsonb,
    'a stale part review moves onto a current submission whose review covers another part: ' || v_res::text
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_new');
  v_stale_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_stale_ra');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT submission_id FROM public.review_assignments WHERE id = v_stale_ra) = v_new,
    'the part review now points at the current submission'
  );
END $$;

-- #1543 delta: a stale review is moved even when the current submission has no review row for the
-- rubric yet. Phase 2 creates that row in the same statement as the move, but looked it up in the
-- table, where the statement cannot see it, so the review stayed on the superseded submission while
-- the result reported nothing skipped, and the CLI counted it as repaired. A rubric added after the
-- submissions has no review rows on them (only the assignment's grading, meta-grading, self-review
-- and code-walk rubrics get one when a submission is made).
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_new');
  v_extra bigint;
  v_sr bigint;
  v_ra bigint;
BEGIN
  INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
  VALUES (v_a, 991101, 'SR Extra Rubric', 'meta-grading-review')
  RETURNING id INTO v_extra;
  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_old, v_extra, 991101, 'SR Extra Rubric', 0, 0, 0)
  RETURNING id INTO v_sr;
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(5), v_old, v_sr, v_a, v_extra, 991101, now() + interval '5 days')
  RETURNING id INTO v_ra;
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.submission_reviews WHERE submission_id = v_new AND rubric_id = v_extra),
    'fixture: the current submission has no review row for the added rubric'
  );
  INSERT INTO fx (k, v_bigint) VALUES ('sr_extra', v_extra), ('sr_extra_ra', v_ra);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_a');
  v_old bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_old');
  v_extra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_extra');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  -- The CLI's repair of p(5)'s stale review: a draft naming the superseded submission.
  v_res := public.bulk_assign_reviews(
    991101, v_a, v_extra,
    jsonb_build_array(jsonb_build_object('submission_id', v_old, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', NULL)),
    now() + interval '4 days'
  );
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 0
    AND (v_res->>'assignments_updated')::integer = 1
    AND (v_res->>'assignments_retargeted')::integer = 1
    AND (v_res->>'submission_reviews_created')::integer = 1
    AND (v_res->>'skipped_retargets')::integer = 0
    AND v_res->'skipped_retarget_review_assignment_ids' = '[]'::jsonb
    AND (v_res->>'skipped_conflicts')::integer = 0
    AND (v_res->>'skipped_auto_assigned')::integer = 0,
    'a stale review is moved onto a current submission with no review row for the rubric, and counted: ' || v_res::text
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_new');
  v_extra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_extra');
  v_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'sr_extra_ra');
  v_row record;
BEGIN
  SELECT ra.submission_id, sr.submission_id AS review_submission_id, sr.rubric_id AS review_rubric_id
  INTO v_row
  FROM public.review_assignments ra
  JOIN public.submission_reviews sr ON sr.id = ra.submission_review_id
  WHERE ra.id = v_ra;
  PERFORM pg_temp.ok(
    FOUND AND v_row.submission_id = v_new AND v_row.review_submission_id = v_new AND v_row.review_rubric_id = v_extra,
    'the moved review points at the current submission and at the review row created for it'
  );
END $$;

-- ---------------------------------------------------------------------------------------------
-- 8. A tombstone covers the student's later submissions, and staff can clear an assignment's
--    tombstones to resume automation
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'a_bulk');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_bulk');
  v_sub_b1 bigint;
  v_sub_b1_new bigint;
  v_res jsonb;
  v_cov jsonb;
BEGIN
  SELECT s.id INTO v_sub_b1
  FROM public.submissions s
  WHERE s.assignment_id = v_a AND s.profile_id = pg_temp.p(9) AND s.is_active;

  -- An instructor unassigns s1, then s1 resubmits.
  DELETE FROM public.review_assignments WHERE submission_id = v_sub_b1 AND rubric_id = v_rubric_id;
  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE submission_id = v_sub_b1 AND rubric_id = v_rubric_id),
    'fixture: unassigning s1 records a tombstone'
  );
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active)
  VALUES (v_a, 991101, pg_temp.p(9), 'org/b1', 'shab1-resubmit', 2, 1, true)
  RETURNING id INTO v_sub_b1_new;
  PERFORM pg_temp.ok(
    (SELECT is_active FROM public.submissions WHERE id = v_sub_b1_new)
    AND NOT (SELECT is_active FROM public.submissions WHERE id = v_sub_b1),
    'fixture: the resubmission is the active submission'
  );

  v_res := public._auto_assign_reviews_for_assignment(v_a);
  PERFORM pg_temp.ok(
    (v_res->>'assigned_count')::integer = 0
    AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub_b1_new),
    'the engine does not assign a resubmission by a student whose earlier submission was unassigned: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    NOT (v_a = ANY (public._select_grading_automation_cron_assignments())),
    'the cron selector does not pick an assignment whose only unassigned submission is tombstoned via its student'
  );
  v_cov := public.get_assignment_auto_assign_coverage(v_a);
  PERFORM pg_temp.ok(
    (v_cov->>'tombstoned_submission_count')::integer = 1,
    'coverage counts the resubmission as manually unassigned: ' || v_cov::text
  );

  INSERT INTO fx (k, v_bigint) VALUES ('sub_b1_new', v_sub_b1_new);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'a_bulk');
  v_cleared integer;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('outsider'));
  PERFORM pg_temp.expect_state(
    format('SELECT public.clear_auto_assign_review_tombstones(%s)', v_a),
    '42501',
    'a user without manage_review_assignments cannot clear tombstones'
  );
  PERFORM pg_temp.as_user(pg_temp.u('s1'));
  PERFORM pg_temp.expect_state(
    format('SELECT public.clear_auto_assign_review_tombstones(%s)', v_a),
    '42501',
    'a student cannot clear tombstones'
  );

  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  v_cleared := public.clear_auto_assign_review_tombstones(v_a);
  PERFORM pg_temp.ok(v_cleared = 1, 'an instructor clears the assignment''s tombstone: ' || v_cleared);
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'a_bulk');
  v_sub_b1_new bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_b1_new');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE assignment_id = v_a),
    'clear_auto_assign_review_tombstones deletes the assignment''s tombstones'
  );
  v_res := public._auto_assign_reviews_for_assignment(v_a);
  PERFORM pg_temp.ok(
    (v_res->>'assigned_count')::integer = 1
    AND EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub_b1_new),
    'after clearing, the engine assigns the resubmission: ' || v_res::text
  );
END $$;

-- ---------------------------------------------------------------------------------------------
-- 9. next_check_at is cleared by any exception insert, hours change or delete, and by a change to
--    the linked profile's pool or subset (but not by an unrelated profile edit)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a_tok bigint := (SELECT id FROM public.assignments WHERE slug = 'hw-tok-991101' AND class_id = 991101);
  v_prof1 bigint := (SELECT v_bigint FROM fx WHERE k = 'prof1');
  v_exc bigint;
BEGIN
  PERFORM pg_temp.ok(
    (SELECT profile_id FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) = v_prof1,
    'fixture: the late-token assignment follows the default profile'
  );

  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id = v_a_tok;
  INSERT INTO public.assignment_due_date_exceptions (assignment_id, class_id, student_id, creator_id, hours, minutes, tokens_consumed, note)
  VALUES (v_a_tok, 991101, pg_temp.p(15), pg_temp.p(1), 48, 0, 0, 'Extension')
  RETURNING id INTO v_exc;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) IS NULL,
    'a positive extension clears next_check_at'
  );

  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id = v_a_tok;
  UPDATE public.assignment_due_date_exceptions SET hours = 1 WHERE id = v_exc;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) IS NULL,
    'shortening an extension clears next_check_at'
  );

  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id = v_a_tok;
  DELETE FROM public.assignment_due_date_exceptions WHERE id = v_exc;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) IS NULL,
    'deleting an extension clears next_check_at'
  );

  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id = v_a_tok;
  UPDATE public.course_grading_profiles SET name = name || ' (renamed)' WHERE id = v_prof1;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) IS NOT NULL,
    'renaming the linked profile leaves next_check_at alone'
  );

  UPDATE public.course_grading_profiles SET assignee_pool = 'instructors_and_graders' WHERE id = v_prof1;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) IS NULL,
    'changing the linked profile''s pool clears next_check_at'
  );

  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id = v_a_tok;
  UPDATE public.course_grading_profiles SET grader_subset_profile_ids = ARRAY[pg_temp.p(3)] WHERE id = v_prof1;
  PERFORM pg_temp.ok(
    (SELECT next_check_at FROM public.assignment_grading_policies WHERE assignment_id = v_a_tok) IS NULL,
    'changing the linked profile''s grader subset clears next_check_at'
  );

  UPDATE public.course_grading_profiles
  SET assignee_pool = 'graders', grader_subset_profile_ids = '{}'::uuid[]
  WHERE id = v_prof1;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 10. The cron sweep's units, run inside this transaction: the selectors, an assignment unit that
--     assigns, reports a lock timeout as 'busy' without recording it, and records any other error
--     and backs off; the reminders unit likewise; and the procedure's own definition. The CALL
--     itself runs after the ROLLBACK at the end.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION public.ga_test_inject_error() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'injected by tests/sql/grading-automation.sql'
    USING ERRCODE = current_setting('ga_test.errcode');
END $$;

DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_rubric_id bigint;
  v_part_id bigint;
  v_crit_id bigint;
  v_sub bigint;
  v_unit text;
  v_pol record;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Cron', 'hw-cron-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;

  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a;
  END IF;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal) VALUES (v_a, v_rubric_id, 991101, 'P1', 1) RETURNING id INTO v_part_id;
  INSERT INTO public.rubric_criteria (assignment_id, rubric_id, rubric_part_id, class_id, name, ordinal, total_points, is_additive) VALUES (v_a, v_rubric_id, v_part_id, 991101, 'C1', 1, 10, true) RETURNING id INTO v_crit_id;
  INSERT INTO public.rubric_checks (assignment_id, rubric_id, rubric_criteria_id, class_id, name, ordinal, points, is_annotation, is_comment_required, is_required) VALUES (v_a, v_rubric_id, v_crit_id, 991101, 'K1', 1, 10, false, false, false);
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/cron', 'shacron', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub;

  PERFORM pg_temp.ok(v_a = ANY (public._select_grading_automation_cron_assignments()),
    'the cron selector picks an assignment with a due, unassigned submission');

  -- A lock timeout (normally Run Now holding the assignment's advisory lock) is 'busy': nothing is
  -- recorded, so the next sweep retries and a concurrent Run Now's result is not overwritten.
  PERFORM set_config('ga_test.errcode', '55P03', true);
  CREATE TRIGGER ga_test_inject_error BEFORE INSERT ON public.review_assignments
    FOR EACH ROW EXECUTE FUNCTION public.ga_test_inject_error();
  v_unit := public._run_grading_automation_cron_assignment(v_a);
  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a;
  PERFORM pg_temp.ok(
    v_unit = 'busy' AND v_pol.last_run_at IS NULL AND v_pol.last_error IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub),
    'a lock timeout in an assignment unit returns busy and records nothing: ' || v_unit
  );

  -- Any other failure is rolled back, recorded in last_error, and backs the assignment off.
  PERFORM set_config('ga_test.errcode', 'P0001', true);
  v_unit := public._run_grading_automation_cron_assignment(v_a);
  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a;
  PERFORM pg_temp.ok(
    v_unit = 'error' AND v_pol.last_run_at IS NOT NULL
    AND v_pol.last_error LIKE 'Cron error: injected by tests/sql/grading-automation.sql%'
    AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub),
    'a failing assignment unit records the error and creates nothing: ' || v_unit || ' / ' || coalesce(v_pol.last_error, 'NULL')
  );
  PERFORM pg_temp.ok(NOT (v_a = ANY (public._select_grading_automation_cron_assignments())),
    'the cron selector backs off an assignment whose last run failed');

  DROP TRIGGER ga_test_inject_error ON public.review_assignments;
  v_unit := public._run_grading_automation_cron_assignment(v_a);
  SELECT * INTO v_pol FROM public.assignment_grading_policies WHERE assignment_id = v_a;
  PERFORM pg_temp.ok(
    v_unit = 'ok' AND v_pol.last_error IS NULL
    AND EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_sub),
    'a healthy assignment unit assigns the submission and clears last_error: ' || v_unit
  );
END $$;

DO $$
DECLARE
  v_unit text;
  v_emails bigint;
BEGIN
  PERFORM pg_temp.ok(991101 = ANY (public._select_grading_reminder_cron_classes()),
    'the reminder selector picks a class with reminders enabled');

  -- Clear the throttles so the next pass would send g2 an overdue digest, then make that insert fail.
  DELETE FROM public.course_grading_reminder_throttle WHERE class_id = 991101;
  UPDATE public.course_grading_reminder_settings SET last_checked_at = NULL WHERE class_id = 991101;
  SELECT count(*) INTO v_emails FROM public.emails WHERE class_id = 991101;
  CREATE TRIGGER ga_test_inject_error BEFORE INSERT ON public.emails
    FOR EACH ROW EXECUTE FUNCTION public.ga_test_inject_error();

  PERFORM set_config('ga_test.errcode', '55P03', true);
  v_unit := public._run_grading_automation_cron_reminders(991101);
  PERFORM pg_temp.ok(
    v_unit = 'busy'
    AND (SELECT last_checked_at FROM public.course_grading_reminder_settings WHERE class_id = 991101) IS NULL,
    'a lock timeout in a reminders unit returns busy and leaves the class at the front of the queue: ' || v_unit
  );

  PERFORM set_config('ga_test.errcode', 'P0001', true);
  v_unit := public._run_grading_automation_cron_reminders(991101);
  PERFORM pg_temp.ok(
    v_unit = 'error'
    AND (SELECT last_checked_at FROM public.course_grading_reminder_settings WHERE class_id = 991101) IS NOT NULL
    AND (SELECT count(*) FROM public.emails WHERE class_id = 991101) = v_emails,
    'a failing reminders unit sends nothing and moves the class to the back of the queue: ' || v_unit
  );

  DROP TRIGGER ga_test_inject_error ON public.emails;
  v_unit := public._run_grading_automation_cron_reminders(991101);
  PERFORM pg_temp.ok(
    v_unit = 'ok' AND (SELECT count(*) FROM public.emails WHERE class_id = 991101) > v_emails,
    'a healthy reminders unit sends the digest: ' || v_unit
  );

  PERFORM pg_temp.ok(
    (SELECT p.prokind = 'p' AND NOT p.prosecdef AND p.proconfig IS NULL
     FROM pg_catalog.pg_proc p
     WHERE p.oid = 'public.run_grading_automation_cron_proc()'::regprocedure),
    'run_grading_automation_cron_proc is a SECURITY INVOKER procedure with no SET clause, so it may COMMIT'
  );
  PERFORM pg_temp.ok(to_regprocedure('public.run_grading_automation_cron()') IS NULL,
    'the single-transaction run_grading_automation_cron() wrapper is gone');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 11. Registered submission delete paths clear tombstones. auto_assign_review_tombstones references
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

-- ---------------------------------------------------------------------------------------------
-- 12. bulk_assign_reviews follows manage_review_assignments (#1010) and skips grading conflicts.
--    A grader on a custom role that holds the capability can bulk assign and can read the class's
--    grading conflicts, but not change them. A grader on the default grader role, which doesn't
--    hold it, is refused with 42501 and still sees only their own conflicts, and so is a call for
--    a NULL class or a class where the caller doesn't hold it. A draft that pairs a grader with a
--    student they have a conflict with, directly or through a group member, is skipped and
--    reported, and a reassignment leaves such a submission with its grader. An assignee must be
--    an active grader or instructor whose role holds grade_submissions: a disabled grader is
--    refused, and so is a "coordinator" (manage_review_assignments without grade_submissions)
--    assigning a review to itself, though it can assign one to a grader. A reassignment to
--    assignees who cannot grade is refused and keeps the replaced grader's review. Near the end,
--    because it moves g2 onto the custom role and adds the coordinator; section 13 uses both.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_role bigint;
  v_srs bigint;
  v_a bigint;
  v_rubric_id bigint;
  v_group bigint;
  v_sub_s1 bigint;
  v_sub_s2 bigint;
  v_sub_grp bigint;
  v_coord_role bigint;
BEGIN
  INSERT INTO public.class_roles (class_id, name) VALUES (991101, 'GA Head TA') RETURNING id INTO v_role;
  INSERT INTO public.role_capabilities (role_id, capability) VALUES (v_role, 'manage_review_assignments');
  UPDATE public.user_roles SET class_role_id = v_role WHERE user_id = pg_temp.u('g2') AND class_id = 991101;

  -- g_coord, a grader on a coordinator role: it can manage review assignments but not grade. A
  -- new role starts as a copy of the default grader role, so grade_submissions is taken off.
  INSERT INTO auth.users (id, email) VALUES (pg_temp.u('g_coord'), 'ga-g_coord@example.test');
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES (pg_temp.p(17), 991101, true, 'ga-p17'), (pg_temp.p(18), 991101, false, 'ga-p18');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
  VALUES (pg_temp.u('g_coord'), 991101, 'grader', pg_temp.p(17), pg_temp.p(18), false);
  INSERT INTO public.class_roles (class_id, name) VALUES (991101, 'GA Coordinator') RETURNING id INTO v_coord_role;
  DELETE FROM public.role_capabilities WHERE role_id = v_coord_role AND capability = 'grade_submissions';
  INSERT INTO public.role_capabilities (role_id, capability)
  SELECT v_coord_role, 'manage_review_assignments'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.role_capabilities
    WHERE role_id = v_coord_role AND capability = 'manage_review_assignments'
  );
  UPDATE public.user_roles SET class_role_id = v_coord_role WHERE user_id = pg_temp.u('g_coord') AND class_id = 991101;

  -- Another class, where nobody in these fixtures has a role.
  INSERT INTO public.classes (id, name, slug, time_zone, late_tokens_per_student)
  VALUES (991102, 'CS Grading Auto Other', 'cs-ga-991102', 'America/New_York', 2);

  -- The fixtures gave g1 a conflict with s1; g2 gets one with s_tok.
  INSERT INTO public.grading_conflicts (class_id, student_profile_id, grader_profile_id, created_by_profile_id, reason)
  VALUES (991101, pg_temp.p(15), pg_temp.p(5), pg_temp.p(1), 'Fixture conflict for the group');

  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Bulk Capability', 'hw-bulk-cap-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'both', v_srs, 0, true, true
  ) RETURNING id INTO v_a;

  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a;
  END IF;

  -- A group of s_drop and s_tok, neither of whom submitted on their own.
  INSERT INTO public.assignment_groups (class_id, assignment_id, name)
  VALUES (991101, v_a, 'ga-cap-group')
  RETURNING id INTO v_group;
  INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  VALUES (v_group, v_a, 991101, pg_temp.p(13), pg_temp.p(1)),
         (v_group, v_a, 991101, pg_temp.p(15), pg_temp.p(1));

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(9), 'org/cap1', 'shacap1', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_s1;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/cap2', 'shacap2', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_s2;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, assignment_group_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, NULL, v_group, 'org/capgrp', 'shacapgrp', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_grp;

  INSERT INTO fx (k, v_bigint) VALUES
    ('a_cap', v_a), ('rubric_cap', v_rubric_id),
    ('sub_cap_s1', v_sub_s1), ('sub_cap_s2', v_sub_s2), ('sub_cap_grp', v_sub_grp);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'a_cap');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_cap');
  v_sub_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s2');
  v_sub_grp bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_grp');
  v_res jsonb;
  v_deleted integer;
BEGIN
  -- g1 is on the default grader role.
  PERFORM pg_temp.as_user(pg_temp.u('g1'));
  PERFORM pg_temp.ok(
    NOT (991101 IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))),
    'fixture: the default grader role does not hold manage_review_assignments'
  );
  -- The RPC traps its exceptions and reports them in the result.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_sub_s2, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = 'Access denied: manage_review_assignments capability required',
    'a grader without manage_review_assignments cannot bulk assign: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(gc.grader_profile_id) FROM public.grading_conflicts gc WHERE gc.class_id = 991101)
      = ARRAY[pg_temp.p(3)],
    'a grader without manage_review_assignments still sees only their own grading conflicts'
  );

  -- g2 is on the custom role.
  PERFORM pg_temp.as_user(pg_temp.u('g2'));
  PERFORM pg_temp.ok(
    991101 IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
    AND 991101 IN (SELECT public.user_class_ids_with_capability('grade_submissions')),
    'fixture: g2''s custom role holds manage_review_assignments, and grade_submissions copied from the grader role'
  );
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.grading_conflicts gc WHERE gc.class_id = 991101) = 2
    AND EXISTS (
      SELECT 1 FROM public.grading_conflicts gc
      WHERE gc.class_id = 991101 AND gc.grader_profile_id = pg_temp.p(3) AND gc.student_profile_id = pg_temp.p(9)
    ),
    'a holder of manage_review_assignments reads every grading conflict in the class, other graders'' included'
  );
  -- Reading is all the capability adds.
  DELETE FROM public.grading_conflicts WHERE class_id = 991101;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  PERFORM pg_temp.ok(v_deleted = 0, 'a holder of manage_review_assignments cannot delete grading conflicts: ' || v_deleted);
  PERFORM pg_temp.expect_state(
    format(
      'INSERT INTO public.grading_conflicts (class_id, student_profile_id, grader_profile_id, created_by_profile_id) VALUES (991101, %L, %L, %L)',
      pg_temp.p(11), pg_temp.p(3), pg_temp.p(5)
    ),
    '42501',
    'a holder of manage_review_assignments cannot add a grading conflict for another grader'
  );

  -- The capability counts only in its own class: a NULL class and another class are refused.
  v_res := public.bulk_assign_reviews(NULL::bigint, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_sub_s2, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = 'Access denied: manage_review_assignments capability required',
    'bulk_assign_reviews refuses a NULL class id: ' || v_res::text
  );
  v_res := public.bulk_assign_reviews(991102, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_sub_s2, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = 'Access denied: manage_review_assignments capability required',
    'bulk_assign_reviews refuses a class where the caller does not hold manage_review_assignments: ' || v_res::text
  );

  -- g_off is a grader of the class, but disabled, so the engine would never pick them. The clean
  -- draft before it is rolled back with the rest of the call.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id, jsonb_build_array(
      jsonb_build_object('submission_id', v_sub_s2, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_sub_s1, 'assignee_profile_id', pg_temp.p(7), 'rubric_part_id', NULL)
    ), now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = format(
      'Assignee %s cannot be assigned reviews in class 991101: they need an active grader or instructor role that holds grade_submissions',
      pg_temp.p(7)
    ),
    'a disabled grader cannot be given a review: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.review_assignments ra WHERE ra.assignment_id = v_a),
    'a refused call assigns nothing, not even its clean drafts'
  );

  -- Draft 1 is clean, draft 2 pairs g1 with s1, draft 3 pairs g2 with the group of s_tok, and
  -- draft 4 gives the group to g1, which is clean.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id, jsonb_build_array(
      jsonb_build_object('submission_id', v_sub_s2, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_sub_s1, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_sub_grp, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_sub_grp, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL)
    ), now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 2
    AND (v_res->>'skipped_conflicts')::integer = 2
    AND v_res->'skipped_conflict_submission_ids' = jsonb_build_array(v_sub_s1, v_sub_grp)
    AND (v_res->>'skipped_auto_assigned')::integer = 0,
    'a holder of manage_review_assignments bulk assigns the clean drafts and the conflicted ones are skipped: ' || v_res::text
  );

  -- Reassign g1's work: the group to g2, who has a conflict with s_tok, and s2 to the instructor.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id, jsonb_build_array(
      jsonb_build_object('submission_id', v_sub_grp, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_sub_s2, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL)
    ), now() + interval '3 days', pg_temp.p(3));
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_replaced')::integer = 1
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'skipped_conflicts')::integer = 1
    AND v_res->'skipped_conflict_submission_ids' = jsonb_build_array(v_sub_grp),
    'a reassignment skips the conflicted draft and replaces the grader only on the clean one: ' || v_res::text
  );

  -- Reassign g1's group submission to the coordinator and the disabled grader. Neither can be given
  -- work, so the call is refused before anything is removed, and both are named in the error.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id, jsonb_build_array(
      jsonb_build_object('submission_id', v_sub_grp, 'assignee_profile_id', pg_temp.p(17), 'rubric_part_id', NULL),
      jsonb_build_object('submission_id', v_sub_grp, 'assignee_profile_id', pg_temp.p(7), 'rubric_part_id', NULL)
    ), now() + interval '3 days', pg_temp.p(3));
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = format(
      'Assignees %s, %s cannot be assigned reviews in class 991101: they need an active grader or instructor role that holds grade_submissions',
      pg_temp.p(17), pg_temp.p(7)
    ),
    'a reassignment to assignees who cannot grade is refused, naming each of them: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sub_grp AND ra.rubric_id = v_rubric_id) = ARRAY[pg_temp.p(3)],
    'a refused reassignment leaves the replaced grader''s review in place'
  );

  -- g_coord holds manage_review_assignments but not grade_submissions.
  PERFORM pg_temp.as_user(pg_temp.u('g_coord'));
  PERFORM pg_temp.ok(
    991101 IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
    AND NOT (991101 IN (SELECT public.user_class_ids_with_capability('grade_submissions'))),
    'fixture: the coordinator role holds manage_review_assignments and not grade_submissions'
  );
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_sub_s1, 'assignee_profile_id', pg_temp.p(17), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = format(
      'Assignee %s cannot be assigned reviews in class 991101: they need an active grader or instructor role that holds grade_submissions',
      pg_temp.p(17)
    ),
    'a coordinator without grade_submissions cannot assign a review to itself: ' || v_res::text
  );
  -- It can still hand the work to someone who can grade.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_sub_s1, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'skipped_conflicts')::integer = 0,
    'a coordinator assigns a review to a grader who can grade: ' || v_res::text
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_cap');
  v_sub_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s2');
  v_sub_grp bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_grp');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sub_s1 AND ra.rubric_id = v_rubric_id) = ARRAY[pg_temp.p(1)],
    's1 went only to the instructor: the draft pairing g1 with s1, the disabled grader and the coordinator got nothing'
  );
  PERFORM pg_temp.ok(
    NOT EXISTS (
      SELECT 1 FROM public.review_assignments ra
      WHERE ra.rubric_id = v_rubric_id AND ra.assignee_profile_id IN (pg_temp.p(7), pg_temp.p(17))
    ),
    'neither the disabled grader nor the coordinator was given a review'
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sub_grp AND ra.rubric_id = v_rubric_id) = ARRAY[pg_temp.p(3)],
    'the group''s submission went to g1 only, and the reassignment to g2 left it with g1'
  );
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sub_s2 AND ra.rubric_id = v_rubric_id) = ARRAY[pg_temp.p(1)],
    'the refused call assigned nothing, and the reassignment moved s2 from g1 to the instructor'
  );
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.grading_conflicts WHERE class_id = 991101) = 2,
    'the grading conflicts are unchanged'
  );
END $$;

-- ---------------------------------------------------------------------------------------------
-- 13. The rest of Manage Review Assignments follows manage_review_assignments
--    (20261226105000_review_assignment_writes_by_capability.sql). g2, on section 12's Head TA
--    role, can bulk edit due dates, clear unfinished review assignments, create a review
--    assignment and its rubric parts, and change a due date and an assignee. g1, on the default
--    grader role, is refused each, and can't move its own review assignment to another submission
--    while marking it complete. A direct write follows bulk_assign_reviews' assignee rule, for g2
--    and for the instructor: a student, a disabled grader, the coordinator and a grader with a
--    grading conflict are refused with 42501, and so is a row whose submission, rubric or
--    submission review doesn't match. A due-date change on a row whose assignee has since been
--    disabled still saves. bulk_assign_reviews and finalize_submission_early (which gives a
--    student their self-review) are not affected, and a self-review assignment can't be pointed at
--    the student's grading review. A rubric part row must use a part of its review assignment's
--    rubric. Only the assignee marks a review assignment complete or reopens it, as themselves, and
--    no row starts out complete, even for g2, the coordinator and the instructor. Nobody moves a
--    review assignment to another class, not even an assignee who holds the capability there. Without
--    the capability, an assignee can't change their due date while completing, even when the hard
--    deadline has passed.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.expect_error(p_sql text, p_state text, p_message text, msg text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
  v_message text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE;
    v_message := SQLERRM;
  END;
  IF v_state IS DISTINCT FROM p_state OR v_message IS DISTINCT FROM p_message THEN
    RAISE EXCEPTION 'FAIL: % (expected SQLSTATE % "%", got % "%")',
      msg, p_state, p_message, coalesce(v_state, 'no error'), coalesce(v_message, '');
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.expect_error(text, text, text, text) TO authenticated, anon;

-- An INSERT of one review assignment of the class, as Assign Single Review sends it.
CREATE FUNCTION pg_temp.insert_ra_sql(
  p_assignee uuid, p_assignment bigint, p_submission bigint, p_review bigint, p_rubric bigint
) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT format(
    'INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, '
    'submission_review_id, rubric_id, due_date) VALUES (%L, 991101, %s, %s, %s, %s, now() + interval ''1 day'')',
    p_assignee, p_assignment, p_submission, p_review, p_rubric
  )
$$;
GRANT EXECUTE ON FUNCTION pg_temp.insert_ra_sql(uuid, bigint, bigint, bigint, bigint) TO authenticated, anon;

DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_rubric bigint;
  v_self_rubric bigint;
  v_part bigint;
  v_self_part bigint;
  v_sub_s1 bigint;
  v_sub_s2 bigint;
  v_sub_tok bigint;
  v_sub_drop bigint;
  v_ra_off bigint;
  v_ra_inst bigint;
  v_ra_g1 bigint;
  v_ra_other_class bigint;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset, allow_early)
  VALUES (991101, true, 2, true)
  RETURNING id INTO v_srs;
  -- Due in three days, so s2 can still finalize early and get a self-review.
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Direct Writes', 'hw-direct-991101', 'desc',
    now() - interval '5 days', now() + interval '3 days', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;

  SELECT grading_rubric_id, self_review_rubric_id INTO v_rubric, v_self_rubric
  FROM public.assignments WHERE id = v_a;
  IF v_rubric IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric;
    UPDATE public.assignments SET grading_rubric_id = v_rubric WHERE id = v_a;
  END IF;
  IF v_self_rubric IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Self Review Rubric', 'self-review')
    RETURNING id INTO v_self_rubric;
    UPDATE public.assignments SET self_review_rubric_id = v_self_rubric WHERE id = v_a;
  END IF;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
  VALUES (v_a, v_rubric, 991101, 'DW P1', 1)
  RETURNING id INTO v_part;
  INSERT INTO public.rubric_parts (assignment_id, rubric_id, class_id, name, ordinal)
  VALUES (v_a, v_self_rubric, 991101, 'DW Self P1', 1)
  RETURNING id INTO v_self_part;

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(9), 'org/dw1', 'shadw1', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_s1;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/dw2', 'shadw2', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_s2;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(15), 'org/dwtok', 'shadwtok', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_tok;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(13), 'org/dwdrop', 'shadwdrop', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub_drop;

  -- Each submission's grading and self-review submission reviews. The submission insert hook may
  -- already have made them.
  INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
  SELECT 0, false, 0, 991101, s.id, r.name, r.id
  FROM public.submissions s
  CROSS JOIN public.rubrics r
  WHERE s.id IN (v_sub_s1, v_sub_s2, v_sub_tok, v_sub_drop)
    AND r.id IN (v_rubric, v_self_rubric)
    AND NOT EXISTS (
      SELECT 1 FROM public.submission_reviews sr WHERE sr.submission_id = s.id AND sr.rubric_id = r.id
    );

  INSERT INTO fx (k, v_bigint) VALUES
    ('dw_a', v_a), ('dw_rubric', v_rubric), ('dw_self_rubric', v_self_rubric), ('dw_part', v_part),
    ('dw_self_part', v_self_part),
    ('dw_sub_s1', v_sub_s1), ('dw_sub_s2', v_sub_s2), ('dw_sub_tok', v_sub_tok), ('dw_sub_drop', v_sub_drop);
  INSERT INTO fx (k, v_bigint)
  SELECT 'dw_sr_' || CASE s.id WHEN v_sub_s1 THEN 's1' WHEN v_sub_s2 THEN 's2' WHEN v_sub_tok THEN 'tok' ELSE 'drop' END
         || CASE WHEN sr.rubric_id = v_self_rubric THEN '_self' ELSE '' END,
         sr.id
  FROM public.submission_reviews sr
  JOIN public.submissions s ON s.id = sr.submission_id
  WHERE s.id IN (v_sub_s1, v_sub_s2, v_sub_tok, v_sub_drop)
    AND sr.rubric_id IN (v_rubric, v_self_rubric);
  -- Section 12's s1 review, of another assignment.
  INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
  SELECT 0, false, 0, 991101, (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1'), 'Grading Rubric',
         (SELECT v_bigint FROM fx WHERE k = 'rubric_cap')
  WHERE NOT EXISTS (
    SELECT 1 FROM public.submission_reviews sr
    WHERE sr.submission_id = (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1')
      AND sr.rubric_id = (SELECT v_bigint FROM fx WHERE k = 'rubric_cap')
  );
  INSERT INTO fx (k, v_bigint)
  SELECT 'dw_sr_cap_s1', sr.id
  FROM public.submission_reviews sr
  WHERE sr.submission_id = (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1')
    AND sr.rubric_id = (SELECT v_bigint FROM fx WHERE k = 'rubric_cap');
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM fx WHERE k LIKE 'dw_sr_%') = 9,
    'fixture: every direct-writes submission has a grading and a self-review submission review'
  );

  -- Made as postgres, so the trigger doesn't check them: the disabled grader's review of s_tok
  -- (assigned before they were disabled), the instructor's of s1 and g1's own of s_drop.
  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (pg_temp.p(7), 991101, v_a, v_sub_tok, (SELECT v_bigint FROM fx WHERE k = 'dw_sr_tok'), v_rubric, now() + interval '2 days')
  RETURNING id INTO v_ra_off;
  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (pg_temp.p(1), 991101, v_a, v_sub_s1, (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s1'), v_rubric, now() + interval '2 days')
  RETURNING id INTO v_ra_inst;
  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (pg_temp.p(3), 991101, v_a, v_sub_drop, (SELECT v_bigint FROM fx WHERE k = 'dw_sr_drop'), v_rubric, now() + interval '2 days')
  RETURNING id INTO v_ra_g1;

  -- The instructor also teaches class 991102, where g2 holds nothing, so a rubric part row can be
  -- tried against a review assignment of the other class by someone who manages both. Only the
  -- review assignment's class matters here.
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES (pg_temp.p(19), 991102, true, 'ga-p19'), (pg_temp.p(20), 991102, false, 'ga-p20');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
  VALUES (pg_temp.u('inst'), 991102, 'instructor', pg_temp.p(19), pg_temp.p(20), false);
  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (
    pg_temp.p(19), 991102, (SELECT v_bigint FROM fx WHERE k = 'a_cap'), (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1'),
    (SELECT v_bigint FROM fx WHERE k = 'dw_sr_cap_s1'), (SELECT v_bigint FROM fx WHERE k = 'rubric_cap'),
    now() + interval '2 days'
  )
  RETURNING id INTO v_ra_other_class;

  INSERT INTO fx (k, v_bigint) VALUES
    ('dw_ra_off', v_ra_off), ('dw_ra_inst', v_ra_inst), ('dw_ra_g1', v_ra_g1), ('dw_ra_other_class', v_ra_other_class);

  PERFORM pg_temp.ok(
    EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = pg_temp.u('g2') AND class_id = 991101 AND role = 'grader' AND class_role_id IS NOT NULL
    ),
    'fixture: g2 is a grader, on section 12''s custom role, not an instructor'
  );
END $$;

-- g1, on the default grader role, is refused every write.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_rubric');
  v_part bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_part');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_s2');
  v_sr_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s2');
  v_ra_inst bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_inst');
  v_ra_g1 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_g1');
  v_res jsonb;
  v_n integer;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('g1'));
  PERFORM pg_temp.expect_error(
    pg_temp.insert_ra_sql(pg_temp.p(5), v_a, v_sub_s2, v_sr_s2, v_rubric),
    '42501',
    'Assigning or moving a review needs the manage_review_assignments capability in this class',
    'a grader without manage_review_assignments cannot create a review assignment'
  );
  -- Another grader's review assignment is out of sight, so the update matches nothing.
  UPDATE public.review_assignments SET due_date = now() + interval '9 days' WHERE id = v_ra_inst;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 0, 'a grader without manage_review_assignments cannot change another''s review assignment: ' || v_n);
  -- On their own, the assignee policy allows only marking it complete, and the trigger refuses a
  -- new due date first.
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET due_date = now() + interval ''9 days'' WHERE id = %s', v_ra_g1),
    '42501',
    'Changing a review assignment''s due date, hard deadline or release date needs the manage_review_assignments capability in this class',
    'a grader without manage_review_assignments cannot change the due date of their own review assignment'
  );
  -- That policy doesn't look at submission_id, so the trigger refuses the move.
  PERFORM pg_temp.expect_error(
    format(
      'UPDATE public.review_assignments SET submission_id = %s, submission_review_id = %s, completed_at = now(), completed_by = %L WHERE id = %s',
      v_sub_s2, v_sr_s2, pg_temp.p(3), v_ra_g1
    ),
    '42501',
    'Assigning or moving a review needs the manage_review_assignments capability in this class',
    'an assignee cannot move their own review assignment to another submission while completing it'
  );
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(5), v_ra_g1),
    '42501',
    'Assigning or moving a review needs the manage_review_assignments capability in this class',
    'an assignee without manage_review_assignments cannot hand their review assignment to another grader'
  );
  PERFORM pg_temp.expect_error(
    format('SELECT public.bulk_update_review_assignment_due_dates(991101, %s, %s, now() + interval ''9 days'', false)', v_a, v_rubric),
    '42501',
    'Access denied: manage_review_assignments capability required',
    'a grader without manage_review_assignments cannot bulk edit due dates'
  );
  -- The RPC traps its exceptions and reports them in the result.
  v_res := public.clear_unfinished_review_assignments(991101, v_a, v_rubric);
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean = false
    AND v_res->>'error_code' = '42501'
    AND v_res->>'error' = 'Access denied: manage_review_assignments capability required',
    'a grader without manage_review_assignments cannot clear unfinished review assignments: ' || v_res::text
  );
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id) VALUES (%s, %s, 991101)', v_ra_g1, v_part),
    '42501',
    'a grader without manage_review_assignments cannot add a rubric part, even to their own review assignment'
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_sub_drop bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_drop');
  v_ra_inst bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_inst');
  v_ra_g1 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_g1');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.review_assignments WHERE assignment_id = v_a) = 3
    AND (SELECT due_date < now() + interval '3 days' FROM public.review_assignments WHERE id = v_ra_inst)
    AND (
      SELECT submission_id = v_sub_drop AND assignee_profile_id = pg_temp.p(3) AND completed_at IS NULL
      FROM public.review_assignments WHERE id = v_ra_g1
    )
    AND NOT EXISTS (SELECT 1 FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_ra_g1),
    'the default grader changed nothing'
  );
END $$;

-- g2, on the Head TA role: the writes Manage Review Assignments makes, and the assignee rule.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_rubric');
  v_part bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_part');
  v_self_part bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_self_part');
  v_sub_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_s1');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_s2');
  v_sr_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s1');
  v_sr_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s2');
  v_ra_off bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_off');
  v_ra_inst bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_inst');
  v_ra_other_class bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_other_class');
  v_sub_cap_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'sub_cap_s1');
  v_rubric_cap bigint := (SELECT v_bigint FROM fx WHERE k = 'rubric_cap');
  v_due timestamptz := date_trunc('minute', now()) + interval '5 days';
  v_ra bigint;
  v_n integer;
  v_res jsonb;
  v_who uuid;
  v_cannot_grade text := 'This assignee can''t be given reviews: they need an active grader or instructor role in the class that holds grade_submissions';
  v_conflict text := 'This assignee has a grading conflict with the submission''s student or a member of its group';
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('g2'));

  -- Assign Single Review: the review assignment, then its rubric parts (it deletes the old ones
  -- first).
  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (pg_temp.p(3), 991101, v_a, v_sub_s2, v_sr_s2, v_rubric, now() + interval '1 day')
  RETURNING id INTO v_ra;
  PERFORM pg_temp.ok(v_ra IS NOT NULL, 'a holder of manage_review_assignments creates a review assignment');
  DELETE FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_ra;
  INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id)
  VALUES (v_ra, v_part, 991101);
  PERFORM pg_temp.ok(
    (SELECT array_agg(rubric_part_id) FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_ra)
      = ARRAY[v_part],
    'a holder of manage_review_assignments adds a rubric part to a review assignment'
  );
  -- Only a part of the review assignment's own rubric, as bulk_assign_reviews requires.
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id) VALUES (%s, %s, 991101)', v_ra, v_self_part),
    '42501',
    'a rubric part of another rubric cannot be added to a review assignment'
  );
  PERFORM pg_temp.expect_state(
    format('UPDATE public.review_assignment_rubric_parts SET rubric_part_id = %s WHERE review_assignment_id = %s', v_self_part, v_ra),
    '42501',
    'a review assignment''s rubric part row cannot be changed to a part of another rubric'
  );
  DELETE FROM public.review_assignment_rubric_parts WHERE review_assignment_id = v_ra;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'a holder of manage_review_assignments removes a rubric part: ' || v_n);
  -- Not onto another class's review assignment.
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id) VALUES (%s, %s, 991101)', v_ra_other_class, v_part),
    '42501',
    'a Head TA cannot add a rubric part to another class''s review assignment'
  );

  -- The edit dialog: the due date, then the assignee (it sends both every time).
  UPDATE public.review_assignments SET assignee_profile_id = pg_temp.p(3), due_date = v_due WHERE id = v_ra;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(
    v_n = 1 AND (SELECT due_date FROM public.review_assignments WHERE id = v_ra) = v_due,
    'a holder of manage_review_assignments changes a due date: ' || v_n
  );
  UPDATE public.review_assignments SET assignee_profile_id = pg_temp.p(1), due_date = v_due WHERE id = v_ra;
  SELECT assignee_profile_id INTO v_who FROM public.review_assignments WHERE id = v_ra;
  PERFORM pg_temp.ok(v_who = pg_temp.p(1), 'a holder of manage_review_assignments changes an assignee');

  -- Bulk Edit Due Dates, over every grading review of the assignment, complete or not.
  v_res := public.bulk_update_review_assignment_due_dates(991101, v_a, v_rubric, v_due + interval '1 day', false);
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean AND (v_res->>'updated')::integer = 4
    AND NOT EXISTS (
      SELECT 1 FROM public.review_assignments
      WHERE assignment_id = v_a AND rubric_id = v_rubric AND due_date <> v_due + interval '1 day'
    ),
    'a holder of manage_review_assignments bulk edits due dates: ' || v_res::text
  );

  -- Who can be given a review, on an INSERT: not a student, the disabled grader, the coordinator
  -- (no grade_submissions), or g1, who has a grading conflict with s1.
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(11), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_cannot_grade, 'a Head TA cannot give a review to a student');
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(7), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_cannot_grade, 'a Head TA cannot give a review to a disabled grader');
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(17), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_cannot_grade, 'a Head TA cannot give a review to staff without grade_submissions');
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(3), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_conflict, 'a Head TA cannot give a review to a grader with a grading conflict');
  -- And on an UPDATE of the assignee.
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(11), v_ra_inst),
    '42501', v_cannot_grade, 'a Head TA cannot move a review to a student');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(7), v_ra_inst),
    '42501', v_cannot_grade, 'a Head TA cannot move a review to a disabled grader');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(3), v_ra_inst),
    '42501', v_conflict, 'a Head TA cannot move a review to a grader with a grading conflict');

  -- What the row is for must hang together.
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET submission_review_id = %s WHERE id = %s', v_sr_s1, v_ra),
    '42501',
    'A review assignment''s assignment, submission, rubric or submission review can''t be changed; delete it and assign a new one',
    'a review assignment cannot point at another submission''s review'
  );
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET submission_id = %s WHERE id = %s', v_sub_cap_s1, v_ra),
    '42501',
    'A review assignment''s assignment, submission, rubric or submission review can''t be changed; delete it and assign a new one',
    'a review assignment cannot move to another assignment''s submission'
  );
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET rubric_id = %s WHERE id = %s', v_rubric_cap, v_ra),
    '42501',
    'A review assignment''s assignment, submission, rubric or submission review can''t be changed; delete it and assign a new one',
    'a review assignment cannot use another assignment''s rubric'
  );
  PERFORM pg_temp.expect_error(
    format(
      'INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, '
      'submission_review_id, rubric_id, due_date) VALUES (%L, 991102, %s, %s, %s, %s, now() + interval ''1 day'')',
      pg_temp.p(3), v_a, v_sub_s2, v_sr_s2, v_rubric
    ),
    '42501',
    'Assigning or moving a review needs the manage_review_assignments capability in this class',
    'a Head TA cannot create a review assignment in a class where they do not hold the capability'
  );

  -- The disabled grader's review keeps working for a due-date change, alone or with the unchanged
  -- assignee the edit dialog sends, but can't go to g2, who has a grading conflict with s_tok.
  UPDATE public.review_assignments SET due_date = v_due WHERE id = v_ra_off;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'a due date changes on a review whose assignee has since been disabled: ' || v_n);
  UPDATE public.review_assignments SET assignee_profile_id = pg_temp.p(7), due_date = v_due + interval '1 hour'
  WHERE id = v_ra_off;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'the edit dialog''s save, with the disabled assignee unchanged, goes through: ' || v_n);
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(5), v_ra_off),
    '42501', v_conflict, 'a Head TA cannot take a review of a student they have a grading conflict with');
  UPDATE public.review_assignments SET assignee_profile_id = pg_temp.p(3) WHERE id = v_ra_off;
  SELECT assignee_profile_id INTO v_who FROM public.review_assignments WHERE id = v_ra_off;
  PERFORM pg_temp.ok(v_who = pg_temp.p(3), 'the disabled grader''s review moves to a grader who can take it');
END $$;

-- The instructor gets the same assignee rule.
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_rubric');
  v_self_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_self_rubric');
  v_sub_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_s1');
  v_sr_s1 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s1');
  v_sr_s1_self bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s1_self');
  v_ra_inst bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_inst');
  v_ra_other_class bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_other_class');
  v_part bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_part');
  v_ra bigint;
  v_cannot_grade text := 'This assignee can''t be given reviews: they need an active grader or instructor role in the class that holds grade_submissions';
  v_conflict text := 'This assignee has a grading conflict with the submission''s student or a member of its group';
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(11), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_cannot_grade, 'an instructor cannot give a review to a student');
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(7), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_cannot_grade, 'an instructor cannot give a review to a disabled grader');
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(17), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_cannot_grade, 'an instructor cannot give a review to staff without grade_submissions');
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(3), v_a, v_sub_s1, v_sr_s1, v_rubric),
    '42501', v_conflict, 'an instructor cannot give a review to a grader with a grading conflict');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(7), v_ra_inst),
    '42501', v_cannot_grade, 'an instructor cannot move a review to a disabled grader');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET assignee_profile_id = %L WHERE id = %s', pg_temp.p(3), v_ra_inst),
    '42501', v_conflict, 'an instructor cannot move a review to a grader with a grading conflict');
  -- No exemption for self-reviews: staff don't create them with these controls.
  PERFORM pg_temp.expect_error(pg_temp.insert_ra_sql(pg_temp.p(9), v_a, v_sub_s1, v_sr_s1_self, v_self_rubric),
    '42501', v_cannot_grade, 'an instructor cannot create a self-review assignment by a direct write');

  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (pg_temp.p(5), 991101, v_a, v_sub_s1, v_sr_s1, v_rubric, now() + interval '1 day')
  RETURNING id INTO v_ra;
  PERFORM pg_temp.ok(v_ra IS NOT NULL, 'an instructor gives a review to a grader who can take it');

  -- The instructor manages both classes, yet a rubric part row still has to be in its review
  -- assignment's class, either way round.
  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_ra_other_class),
    'fixture: the instructor sees the review assignment of class 991102'
  );
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id) VALUES (%s, %s, 991101)', v_ra_other_class, v_part),
    '42501',
    'a rubric part row of class 991101 cannot point at a review assignment of class 991102'
  );
  PERFORM pg_temp.expect_state(
    format('INSERT INTO public.review_assignment_rubric_parts (review_assignment_id, rubric_part_id, class_id) VALUES (%s, %s, 991102)', v_ra, v_part),
    '42501',
    'a rubric part row of class 991102 cannot point at a review assignment of class 991101'
  );
END $$;

-- The SECURITY DEFINER paths are not affected: bulk_assign_reviews, and finalize_submission_early,
-- which gives s2 a self-review assignment with s2 as its assignee.
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_rubric');
  v_sub_drop bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_drop');
  v_res jsonb;
  v_json json;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('g2'));
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric,
    jsonb_build_array(jsonb_build_object('submission_id', v_sub_drop, 'assignee_profile_id', pg_temp.p(5), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean AND (v_res->>'assignments_created')::integer = 1,
    'bulk_assign_reviews still works for a Head TA: ' || v_res::text
  );

  PERFORM pg_temp.as_user(pg_temp.u('s2'));
  v_json := public.finalize_submission_early(v_a, pg_temp.p(11));
  PERFORM pg_temp.ok((v_json->>'success')::boolean, 'a student still finalizes early and gets a self-review: ' || v_json::text);
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_self_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_self_rubric');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_s2');
  v_self_ra bigint;
BEGIN
  SELECT ra.id INTO v_self_ra
  FROM public.review_assignments ra
  WHERE ra.assignment_id = v_a AND ra.rubric_id = v_self_rubric
    AND ra.submission_id = v_sub_s2 AND ra.assignee_profile_id = pg_temp.p(11);
  PERFORM pg_temp.ok(v_self_ra IS NOT NULL, 'finalize_submission_early made s2''s self-review assignment');
  INSERT INTO fx (k, v_bigint) VALUES ('dw_ra_self', v_self_ra);
END $$;

-- A self-review assignment: its due date can change (the edit dialog sends only that), but it
-- can't be pointed at the student's grading review, which would let the student write it.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_rubric');
  v_sr_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s2');
  v_self_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_self');
  v_n integer;
  v_expected integer;
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('g2'));
  UPDATE public.review_assignments SET due_date = now() + interval '4 days' WHERE id = v_self_ra;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'a Head TA changes the due date of a student''s self-review assignment: ' || v_n);
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET rubric_id = %s, submission_review_id = %s WHERE id = %s', v_rubric, v_sr_s2, v_self_ra),
    '42501',
    'A review assignment''s assignment, submission, rubric or submission review can''t be changed; delete it and assign a new one',
    'a self-review assignment cannot become the student''s grading review'
  );
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET submission_review_id = %s WHERE id = %s', v_sr_s2, v_self_ra),
    '42501',
    'A review assignment''s assignment, submission, rubric or submission review can''t be changed; delete it and assign a new one',
    'a self-review assignment cannot point at the student''s grading review'
  );

  -- Clear Assignments removes every unfinished grading review of the assignment.
  SELECT count(*) INTO v_expected
  FROM public.review_assignments
  WHERE assignment_id = v_a AND rubric_id = v_rubric AND completed_at IS NULL;
  v_res := public.clear_unfinished_review_assignments(991101, v_a, v_rubric);
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_deleted')::integer = v_expected
    AND v_expected = 6
    AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_a AND rubric_id = v_rubric),
    'a holder of manage_review_assignments clears unfinished review assignments: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_self_ra),
    'clearing the grading rubric leaves the self-review assignment'
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- Completion: only the assignee marks a review assignment complete or reopens it, as themselves,
-- and no row starts out complete. Holding manage_review_assignments doesn't change that: g2, the
-- coordinator and the instructor are refused on others' rows.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_a');
  v_rubric bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_rubric');
  v_sub_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sub_s2');
  v_sr_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_sr_s2');
  v_self_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_self');
  v_own bigint;
  v_n integer;
  v_complete text := 'Only the assignee can mark a review assignment complete or reopen it, and only as themselves';
  v_new_complete text := 'A new review assignment can''t start out complete';
BEGIN
  -- g2 gives itself a review of s2's submission, then tries to add one that is already complete.
  PERFORM pg_temp.as_user(pg_temp.u('g2'));
  INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, submission_review_id, rubric_id, due_date)
  VALUES (pg_temp.p(5), 991101, v_a, v_sub_s2, v_sr_s2, v_rubric, now() + interval '1 day')
  RETURNING id INTO v_own;
  PERFORM pg_temp.expect_error(
    format(
      'INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, '
      'submission_review_id, rubric_id, due_date, completed_at, completed_by) '
      'VALUES (%L, 991101, %s, %s, %s, %s, now() + interval ''1 day'', now(), %L)',
      pg_temp.p(3), v_a, v_sub_s2, v_sr_s2, v_rubric, pg_temp.p(5)
    ),
    '42501', v_new_complete, 'a Head TA cannot add a review assignment that is already complete');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_at = now(), completed_by = %L WHERE id = %s', pg_temp.p(5), v_self_ra),
    '42501', v_complete, 'a Head TA cannot complete a student''s self-review as themselves');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_at = now(), completed_by = %L WHERE id = %s', pg_temp.p(11), v_self_ra),
    '42501', v_complete, 'a Head TA cannot complete a student''s self-review as the student');

  PERFORM pg_temp.as_user(pg_temp.u('g_coord'));
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_at = now(), completed_by = %L WHERE id = %s', pg_temp.p(17), v_own),
    '42501', v_complete, 'a coordinator cannot complete a grader''s review');

  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  PERFORM pg_temp.expect_error(
    format(
      'INSERT INTO public.review_assignments (assignee_profile_id, class_id, assignment_id, submission_id, '
      'submission_review_id, rubric_id, due_date, completed_at, completed_by) '
      'VALUES (%L, 991101, %s, %s, %s, %s, now() + interval ''1 day'', now(), %L)',
      pg_temp.p(1), v_a, v_sub_s2, v_sr_s2, v_rubric, pg_temp.p(1)
    ),
    '42501', v_new_complete, 'an instructor cannot add a review assignment that is already complete');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_at = now(), completed_by = %L WHERE id = %s', pg_temp.p(5), v_own),
    '42501', v_complete, 'an instructor cannot complete a grader''s review as the grader');
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_at = now(), completed_by = %L WHERE id = %s', pg_temp.p(1), v_own),
    '42501', v_complete, 'an instructor cannot complete a grader''s review as themselves');
  -- The instructor sees every review assignment in the class.
  PERFORM pg_temp.ok(
    NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE assignment_id = v_a AND completed_at IS NOT NULL),
    'no refused completion went through, and no completed row was added'
  );

  -- The assignee completes their own, as themselves. The refusals above are checked first because a
  -- completion can cascade to other review assignments through check_and_complete_submission_review
  -- and complete_remaining_review_assignments. Both are SECURITY DEFINER, so the trigger skips their
  -- writes; this fixture has no sibling review assignment, so the cascade itself is not exercised.
  PERFORM pg_temp.as_user(pg_temp.u('g2'));
  UPDATE public.review_assignments SET completed_at = now(), completed_by = pg_temp.p(5) WHERE id = v_own;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'the assignee completes their own review assignment: ' || v_n);

  PERFORM pg_temp.as_user(pg_temp.u('inst'));
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_at = NULL, completed_by = NULL WHERE id = %s', v_own),
    '42501', v_complete, 'an instructor cannot reopen a grader''s review');
  PERFORM pg_temp.as_user(pg_temp.u('g2'));
  PERFORM pg_temp.expect_error(
    format('UPDATE public.review_assignments SET completed_by = %L WHERE id = %s', pg_temp.p(1), v_own),
    '42501', v_complete, 'the assignee cannot record someone else as having completed it');
  UPDATE public.review_assignments SET completed_at = NULL, completed_by = NULL WHERE id = v_own;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'an assignee who holds the capability reopens their own review assignment: ' || v_n);
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- Class 991102, where s2 is a Head TA (a grader on a role with manage_review_assignments and
-- grade_submissions) and the outsider a student with a submission and its grading review.
DO $$
DECLARE
  v_role bigint;
  v_srs bigint;
  v_a bigint;
  v_rubric bigint;
  v_sub bigint;
  v_sr bigint;
BEGIN
  INSERT INTO public.profiles (id, class_id, is_private_profile, name) VALUES
    (pg_temp.p(21), 991102, true, 'ga-p21'), (pg_temp.p(22), 991102, false, 'ga-p22'),
    (pg_temp.p(23), 991102, true, 'ga-p23'), (pg_temp.p(24), 991102, false, 'ga-p24');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled) VALUES
    (pg_temp.u('s2'), 991102, 'grader', pg_temp.p(21), pg_temp.p(22), false),
    (pg_temp.u('outsider'), 991102, 'student', pg_temp.p(23), pg_temp.p(24), false);
  INSERT INTO public.class_roles (class_id, name) VALUES (991102, 'GA Other Head TA') RETURNING id INTO v_role;
  INSERT INTO public.role_capabilities (role_id, capability)
  SELECT v_role, c
  FROM unnest(ARRAY['manage_review_assignments', 'grade_submissions']) AS c
  WHERE NOT EXISTS (SELECT 1 FROM public.role_capabilities rc WHERE rc.role_id = v_role AND rc.capability = c);
  UPDATE public.user_roles SET class_role_id = v_role WHERE user_id = pg_temp.u('s2') AND class_id = 991102;

  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991102) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991102, 'HW Other Class', 'hw-other-991102', 'desc',
    now() - interval '5 days', now() + interval '3 days', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;
  SELECT grading_rubric_id INTO v_rubric FROM public.assignments WHERE id = v_a;
  IF v_rubric IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991102, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric;
    UPDATE public.assignments SET grading_rubric_id = v_rubric WHERE id = v_a;
  END IF;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991102, pg_temp.p(23), 'org/other1', 'shaother1', 1, 1, true, now() - interval '2 days')
  RETURNING id INTO v_sub;
  INSERT INTO public.submission_reviews (total_score, total_autograde_score, released, tweak, class_id, submission_id, name, rubric_id)
  SELECT 0, 0, false, 0, 991102, v_sub, 'Grading Rubric', v_rubric
  WHERE NOT EXISTS (SELECT 1 FROM public.submission_reviews WHERE submission_id = v_sub AND rubric_id = v_rubric);
  SELECT id INTO v_sr FROM public.submission_reviews WHERE submission_id = v_sub AND rubric_id = v_rubric;

  INSERT INTO fx (k, v_bigint) VALUES
    ('y_a', v_a), ('y_rubric', v_rubric), ('y_sub', v_sub), ('y_sr', v_sr);
END $$;

-- s2's self-review assignment in 991101 is still pending, so the assignee policy's USING lets s2
-- update it, and the capability policy's WITH CHECK would accept it in 991102. Pointed at a
-- consistent 991102 review with an assignee who can take it, it would pass every other rule.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_self_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_self');
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('s2'));
  PERFORM pg_temp.ok(
    991102 IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
    AND NOT (991101 IN (SELECT public.user_class_ids_with_capability('manage_review_assignments')))
    AND EXISTS (SELECT 1 FROM public.review_assignments WHERE id = v_self_ra AND completed_at IS NULL),
    'fixture: s2 manages review assignments in 991102 only, and sees its pending self-review in 991101'
  );
  PERFORM pg_temp.expect_error(
    format(
      'UPDATE public.review_assignments SET class_id = 991102, assignment_id = %s, submission_id = %s, '
      'rubric_id = %s, submission_review_id = %s, assignee_profile_id = %L WHERE id = %s',
      (SELECT v_bigint FROM fx WHERE k = 'y_a'), (SELECT v_bigint FROM fx WHERE k = 'y_sub'),
      (SELECT v_bigint FROM fx WHERE k = 'y_rubric'), (SELECT v_bigint FROM fx WHERE k = 'y_sr'),
      pg_temp.p(21), v_self_ra
    ),
    '42501',
    'A review assignment can''t move to another class',
    'an assignee who holds the capability in another class cannot move their review assignment there'
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- The self-review's hard deadline has passed.
DO $$
DECLARE
  v_self_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_self');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT class_id = 991101 AND assignee_profile_id = pg_temp.p(11) FROM public.review_assignments WHERE id = v_self_ra),
    'the self-review assignment stayed in its class with its student'
  );
  UPDATE public.review_assignments SET due_date = now() - interval '1 hour' WHERE id = v_self_ra;
  PERFORM pg_temp.ok(
    (SELECT hard_deadline FROM public.review_assignments WHERE id = v_self_ra),
    'fixture: a self-review assignment has a hard deadline'
  );
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_self_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_self');
  v_n integer;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('s2'));
  PERFORM pg_temp.expect_error(
    format(
      'UPDATE public.review_assignments SET completed_at = now(), completed_by = %L, '
      'due_date = now() + interval ''30 days'', hard_deadline = false WHERE id = %s',
      pg_temp.p(11), v_self_ra
    ),
    '42501',
    'Changing a review assignment''s due date, hard deadline or release date needs the manage_review_assignments capability in this class',
    'a student past the hard deadline cannot move their self-review''s due date while completing it'
  );
  UPDATE public.review_assignments SET completed_at = now(), completed_by = pg_temp.p(11) WHERE id = v_self_ra;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_temp.ok(v_n = 1, 'the student still completes their own self-review: ' || v_n);
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_self_ra bigint := (SELECT v_bigint FROM fx WHERE k = 'dw_ra_self');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT due_date = now() - interval '1 hour' AND hard_deadline AND completed_by = pg_temp.p(11)
     FROM public.review_assignments WHERE id = v_self_ra),
    'the self-review kept its due date and hard deadline, and is complete'
  );
END $$;

-- ---------------------------------------------------------------------------------------------
-- 14. Slot coverage in bulk_assign_reviews is a CSV-only opt-in (#1205, 20261231120000). g_off,
--    now disabled, still holds a review on s2's and s_tok's superseded submissions. Without
--    p_skip_covered_slots (Bulk Assign, Reassign, CLI round-robin) a draft for s2's current
--    submission is written, and the call leaves lock_timeout alone. With it (CSV import), the stale
--    review does not count as coverage either: only reviews on the active submission do. A second
--    CSV draft for the same slot is then skipped as already covered, and the CSV call bounds its
--    lock waits with a 5s lock_timeout.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_rubric_id bigint;
  v_old_s2 bigint;
  v_new_s2 bigint;
  v_old_tok bigint;
  v_new_tok bigint;
  v_sr bigint;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991101) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991101, 'HW Slot Coverage', 'hw-slot-coverage-991101', 'desc',
    now() - interval '5 days', now() - interval '1 day', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;
  SELECT grading_rubric_id INTO v_rubric_id FROM public.assignments WHERE id = v_a;
  IF v_rubric_id IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991101, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric_id;
    UPDATE public.assignments SET grading_rubric_id = v_rubric_id WHERE id = v_a;
  END IF;

  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/sc2', 'shasc2old', 1, 1, false, now() - interval '3 days')
  RETURNING id INTO v_old_s2;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(11), 'org/sc2', 'shasc2new', 2, 1, true, now() - interval '2 days')
  RETURNING id INTO v_new_s2;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(15), 'org/sctok', 'shasctokold', 1, 1, false, now() - interval '3 days')
  RETURNING id INTO v_old_tok;
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, sha, run_number, run_attempt, is_active, created_at)
  VALUES (v_a, 991101, pg_temp.p(15), 'org/sctok', 'shasctoknew', 2, 1, true, now() - interval '2 days')
  RETURNING id INTO v_new_tok;

  -- The stale reviews, held by g_off (disabled). Written as postgres, which the assignee rule
  -- on direct writes does not apply to.
  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_old_s2, v_rubric_id, 991101, 'Grading Rubric', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT id INTO v_sr FROM public.submission_reviews WHERE submission_id = v_old_s2 AND rubric_id = v_rubric_id;
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(7), v_old_s2, v_sr, v_a, v_rubric_id, 991101, now() + interval '5 days');
  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (v_old_tok, v_rubric_id, 991101, 'Grading Rubric', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT id INTO v_sr FROM public.submission_reviews WHERE submission_id = v_old_tok AND rubric_id = v_rubric_id;
  INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date)
  VALUES (pg_temp.p(7), v_old_tok, v_sr, v_a, v_rubric_id, 991101, now() + interval '5 days');

  INSERT INTO fx (k, v_bigint) VALUES
    ('sc_a', v_a), ('sc_rubric', v_rubric_id),
    ('sc_old_s2', v_old_s2), ('sc_new_s2', v_new_s2), ('sc_old_tok', v_old_tok), ('sc_new_tok', v_new_tok);
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_a');
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_rubric');
  v_new_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_new_s2');
  v_new_tok bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_new_tok');
  v_lock_timeout_before text := current_setting('lock_timeout');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('inst'));

  -- Round-robin, Bulk Assign and Reassign: five arguments, no coverage check.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_new_s2, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL)),
    now() + interval '3 days');
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 1
    AND coalesce((v_res->>'skipped_already_covered')::integer, 0) = 0,
    'without p_skip_covered_slots, a stale review by a disabled grader does not stop the current submission being assigned: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    current_setting('lock_timeout') = v_lock_timeout_before,
    'without p_skip_covered_slots, bulk_assign_reviews leaves lock_timeout alone: ' || current_setting('lock_timeout')
  );

  -- CSV import: the stale review on s_tok's old submission is not coverage of the active one.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_new_tok, 'assignee_profile_id', pg_temp.p(3), 'rubric_part_id', NULL)),
    now() + interval '3 days', NULL, true);
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'skipped_already_covered')::integer = 0,
    'with p_skip_covered_slots, only reviews on the active submission count as coverage: ' || v_res::text
  );
  PERFORM pg_temp.ok(
    current_setting('lock_timeout') = '5s',
    'with p_skip_covered_slots, bulk_assign_reviews bounds its lock waits: ' || current_setting('lock_timeout')
  );

  -- A second CSV import naming another grader for the same slot is skipped.
  v_res := public.bulk_assign_reviews(991101, v_a, v_rubric_id,
    jsonb_build_array(jsonb_build_object('submission_id', v_new_tok, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL)),
    now() + interval '3 days', NULL, true);
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 0
    AND (v_res->>'skipped_already_covered')::integer = 1
    AND v_res->'skipped_already_covered_submission_ids' = jsonb_build_array(v_new_tok),
    'with p_skip_covered_slots, a slot already covered on the active submission is skipped: ' || v_res::text
  );
END $$;
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

DO $$
DECLARE
  v_rubric_id bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_rubric');
  v_old_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_old_s2');
  v_new_s2 bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_new_s2');
  v_old_tok bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_old_tok');
  v_new_tok bigint := (SELECT v_bigint FROM fx WHERE k = 'sc_new_tok');
BEGIN
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_new_s2 AND ra.rubric_id = v_rubric_id) = ARRAY[pg_temp.p(3)]
    AND (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
         WHERE ra.submission_id = v_new_tok AND ra.rubric_id = v_rubric_id) = ARRAY[pg_temp.p(3)],
    'both current submissions went to g1 only'
  );
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.review_assignments ra
     WHERE ra.submission_id IN (v_old_s2, v_old_tok) AND ra.assignee_profile_id = pg_temp.p(7)) = 2,
    'the stale reviews were left where they were'
  );
END $$;

-- No write policy on the two tables still asks for the instructor role, and the new ones exist.
DO $$
BEGIN
  PERFORM pg_temp.ok(
    NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('review_assignments', 'review_assignment_rubric_parts')
        AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
        AND (coalesce(qual, '') || coalesce(with_check, '')) ILIKE '%instructor%'
    ),
    'no review-assignment write policy checks the instructor role'
  );
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND (tablename, policyname, cmd) IN (
         ('review_assignments', 'Review assignment managers can create review assignments', 'INSERT'),
         ('review_assignments', 'Review assignment managers can update review assignments', 'UPDATE'),
         ('review_assignment_rubric_parts', 'Review assignment managers can create rubric parts', 'INSERT'),
         ('review_assignment_rubric_parts', 'Review assignment managers can update rubric parts', 'UPDATE'),
         ('review_assignment_rubric_parts', 'Review assignment managers can delete rubric parts', 'DELETE')
       )) = 5,
    'the capability write policies exist'
  );
END $$;

ROLLBACK;

-- The production entry point, run the way pg_cron runs it: a top-level CALL in its own
-- transaction, where its COMMITs are legal. The fixtures above are gone, so it sweeps only what
-- the database already holds, as the scheduled job does every five minutes.
CALL public.run_grading_automation_cron_proc();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_cron') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM cron.job
      WHERE jobname = 'run-grading-automation-every-5-minutes'
        AND command = 'CALL public.run_grading_automation_cron_proc();'
    ) THEN
      RAISE EXCEPTION 'FAIL: pg_cron job run-grading-automation-every-5-minutes does not CALL public.run_grading_automation_cron_proc()';
    END IF;
  END IF;
END $$;

\echo grading-automation: all checks passed
