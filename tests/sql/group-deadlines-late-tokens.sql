-- Disposable-database checks for
-- supabase/migrations/20261226120000_group_deadlines_late_tokens_early_finalization.sql: the group
-- deadline (the latest of the members' deadlines) and the callers that must agree on it (the
-- effective-due-date view, the student dashboard, the regrade candidate search), lab sections read
-- in their own time zone, the lab-schedule trigger, group late tokens, early finalization and the
-- guards that respect it, the created_at ordering of exception writes, and the staff bulk RPC.
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/group-deadlines-late-tokens.sql
-- Everything runs in one transaction that is rolled back. Prints "group-deadlines-late-tokens: all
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
CREATE FUNCTION pg_temp.as_service() RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;

-- Fixed ids: auth users end in 1xx (after 000099261), private profiles in 2xx, public in 3xx.
CREATE FUNCTION pg_temp.n(p_name text) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_name
    WHEN 'instructor' THEN 1 WHEN 'alice' THEN 2 WHEN 'bob' THEN 3 WHEN 'carol' THEN 4
    WHEN 'dan' THEN 5 WHEN 'erin' THEN 6 WHEN 'frank' THEN 7
  END
$$;
CREATE FUNCTION pg_temp.u(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000099261' || lpad((100 + pg_temp.n(p_name))::text, 3, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000099261' || lpad((200 + pg_temp.n(p_name))::text, 3, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.pub(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000099261' || lpad((300 + pg_temp.n(p_name))::text, 3, '0'))::uuid
$$;

-- d0: two days from now (open assignments). dp: two days ago (past-due assignments).
CREATE TEMP TABLE fx (k text PRIMARY KEY, t timestamptz) ON COMMIT DROP;
INSERT INTO fx VALUES ('d0', date_trunc('minute', now()) + interval '2 days'),
                      ('dp', date_trunc('minute', now()) - interval '2 days');
CREATE FUNCTION pg_temp.d0() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT t FROM fx WHERE k = 'd0' $$;
CREATE FUNCTION pg_temp.dp() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT t FROM fx WHERE k = 'dp' $$;
CREATE TEMP TABLE ids (k text PRIMARY KEY, v bigint) ON COMMIT DROP;
CREATE FUNCTION pg_temp.id(p_k text) RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT v FROM ids WHERE k = p_k $$;

-- An exception written by the instructor (as whatever role is current); returns its id.
CREATE FUNCTION pg_temp.grant_exception(p_assignment bigint, p_student text, p_group bigint, p_minutes integer)
RETURNS bigint LANGUAGE sql AS $$
  INSERT INTO public.assignment_due_date_exceptions
    (class_id, assignment_id, student_id, assignment_group_id, hours, minutes, creator_id)
  VALUES (992601, p_assignment, CASE WHEN p_student IS NULL THEN NULL ELSE pg_temp.p(p_student) END, p_group,
          p_minutes / 60, p_minutes % 60, pg_temp.p('instructor'))
  RETURNING id;
$$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.n(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.u(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.p(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.pub(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.d0() TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.dp() TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.id(text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.grant_exception(bigint, text, bigint, integer) TO authenticated;
GRANT SELECT ON fx TO authenticated;
GRANT SELECT, INSERT ON ids TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- Fixtures. Class 992601 (Eastern time, 3 late tokens per student): an instructor and six
-- students; dan is disabled (dropped). Assignments:
--   A1 992601  open (due d0), groups or individuals, self-review with early finalization,
--              2 late tokens. Group G1 992610: alice, bob, dan. carol, erin and frank alone.
--   A2 992602  open, self-review without early finalization.
--   A3 992603  lab-scheduled (60 minutes after lab), groups. Group G3 992630: alice, bob.
--   A4 992604  past due (dp), autograded, groups. Group G4 992640: erin, frank.
--   A5 992605  past due, 2 late tokens that may be spent after the deadline. Group G5 992650:
--              erin, frank.
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'gdl-' || n || '@example.test'
FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n;

-- Lab sections refuse a class without start and end dates.
INSERT INTO public.classes (id, name, slug, time_zone, late_tokens_per_student, start_date, end_date)
VALUES (992601, 'Group deadlines', 'gdl-992601', 'America/New_York', 3, '2026-01-05', '2026-12-18');
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), 992601, true, n
FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n
UNION ALL
SELECT pg_temp.pub(n), 992601, false, 'pub ' || n
FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
SELECT pg_temp.u(n), 992601, (CASE WHEN n = 'instructor' THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.p(n), pg_temp.pub(n), n = 'dan'
FROM unnest(ARRAY['instructor', 'alice', 'bob', 'carol', 'dan', 'erin', 'frank']) n;

INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (992601, 992601, true, 2, true),
       (992602, 992601, true, 2, false),
       (992603, 992601, false, 0, false),
       (992604, 992601, false, 0, false),
       (992605, 992601, false, 0, false);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, has_autograder,
                                max_late_tokens, require_tokens_before_due_date, minutes_due_after_lab,
                                self_review_setting_id)
VALUES
  (992601, 992601, 'Group deadlines', 'gdl-a1', pg_temp.d0(), now() - interval '10 days', 'both', true,
   2, true, NULL, 992601),
  (992602, 992601, 'No early finalization', 'gdl-a2', pg_temp.d0(), now() - interval '10 days', 'individual', true,
   2, true, NULL, 992602),
  (992603, 992601, 'Lab deadlines', 'gdl-a3', '2026-10-20T03:59:59Z', '2026-09-01T00:00:00Z', 'groups', true,
   0, true, 60, 992603),
  (992604, 992601, 'Regrade', 'gdl-a4', pg_temp.dp(), now() - interval '10 days', 'groups', true,
   0, true, NULL, 992604),
  (992605, 992601, 'Group tokens', 'gdl-a5', pg_temp.dp(), now() - interval '10 days', 'both', true,
   2, false, NULL, 992605);

INSERT INTO public.assignment_groups (id, class_id, assignment_id, name)
VALUES (992610, 992601, 992601, 'g1'), (992630, 992601, 992603, 'g3'),
       (992640, 992601, 992604, 'g4'), (992650, 992601, 992605, 'g5');
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT v.g, v.a, 992601, pg_temp.p(v.n), pg_temp.p('instructor')
FROM (VALUES (992610, 992601, 'alice'), (992610, 992601, 'bob'), (992610, 992601, 'dan'),
             (992630, 992603, 'alice'), (992630, 992603, 'bob'),
             (992640, 992604, 'erin'), (992640, 992604, 'frank'),
             (992650, 992605, 'erin'), (992650, 992605, 'frank')) AS v(g, a, n);

INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (992620, 992601, 992601, NULL, 992610, 'org/gdl-g1'),
       (992624, 992601, 992601, pg_temp.p('carol'), NULL, 'org/gdl-carol'),
       (992626, 992601, 992601, pg_temp.p('erin'), NULL, 'org/gdl-erin'),
       (992640, 992601, 992604, NULL, 992640, 'org/gdl-g4');

-- A graded submission from a repository; inactive when p_active is false (the insert hook's
-- transaction-local switch). Returns its id.
CREATE FUNCTION pg_temp.submit(p_repo bigint, p_sha text, p_active boolean DEFAULT true) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE r record; v_id bigint;
BEGIN
  SELECT * INTO r FROM public.repositories WHERE id = p_repo;
  PERFORM set_config('pawtograder.insert_inactive_submission', CASE WHEN p_active THEN 'off' ELSE 'on' END, true);
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, assignment_group_id, repository, repository_id,
                                  sha, run_number, run_attempt)
  VALUES (r.assignment_id, r.class_id, r.profile_id, r.assignment_group_id, r.repository, p_repo, p_sha, 1, 1)
  RETURNING id INTO v_id;
  PERFORM set_config('pawtograder.insert_inactive_submission', 'off', true);
  RETURN v_id;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 1. The group deadline is the latest of its members' deadlines, whichever member asks.
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('alice'), 992610) = pg_temp.d0(),
    'no exceptions: the group deadline is the assignment''s');

  -- A member's own negative total counts as zero, and does not finalize the group.
  PERFORM pg_temp.grant_exception(992601, 'alice', NULL, -600);
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('alice'), 992610) = pg_temp.d0(),
    'a member''s negative total does not pull the group deadline earlier');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, NULL, 992610) IS NULL,
    'a member''s own negative exception does not finalize the group');

  -- bob's own extension moves the group's deadline for every member (before: only for bob).
  PERFORM pg_temp.grant_exception(992601, 'bob', NULL, 1440);
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('alice'), 992610) = pg_temp.d0() + interval '24 hours',
    'bob''s extension moves the deadline alice sees');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('bob'), 992610) = pg_temp.d0() + interval '24 hours',
    'bob sees the same deadline');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, NULL, 992610) = pg_temp.d0() + interval '24 hours',
    'the group deadline needs no profile');

  -- dan is disabled in the class: his extension does not count.
  PERFORM pg_temp.grant_exception(992601, 'dan', NULL, 2880);
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('alice'), 992610) = pg_temp.d0() + interval '24 hours',
    'a disabled member''s extension does not move the group');

  -- The group's own exceptions are added on top.
  PERFORM pg_temp.grant_exception(992601, NULL, 992610, 120);
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('alice'), 992610) = pg_temp.d0() + interval '26 hours',
    'the group''s exception is added to the latest member deadline');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. The per-row view and the student dashboard (#1532) show the same group deadline; a student
--    outside the group cannot read it.
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('alice'));
SELECT pg_temp.ok(
  (SELECT v.due_date FROM public.assignments_with_effective_due_dates v
   WHERE v.id = 992601 AND v.student_profile_id = pg_temp.p('alice')) = pg_temp.d0() + interval '26 hours',
  'assignments_with_effective_due_dates shows alice the group deadline');
SELECT pg_temp.ok(
  (SELECT d.due_date FROM public.get_assignments_for_student_dashboard(992601, pg_temp.p('alice')) d
   WHERE d.id = 992601) = pg_temp.d0() + interval '26 hours',
  'the student dashboard shows alice the group deadline');
SELECT pg_temp.ok(public.calculate_final_due_date(992601, NULL, 992610) = pg_temp.d0() + interval '26 hours',
  'a member may ask for the group deadline without a profile');
SELECT pg_temp.as_user(pg_temp.u('bob'));
SELECT pg_temp.ok(
  (SELECT d.due_date FROM public.get_assignments_for_student_dashboard(992601, pg_temp.p('bob')) d
   WHERE d.id = 992601) = pg_temp.d0() + interval '26 hours',
  'the student dashboard shows bob the same deadline');
SELECT pg_temp.as_user(pg_temp.u('carol'));
SELECT pg_temp.expect_state('SELECT public.calculate_final_due_date(992601, NULL, 992610)', '42501',
  'a student outside the group cannot read its deadline');
RESET ROLE;
SELECT pg_temp.as_service();

-- ---------------------------------------------------------------------------------------------
-- 3. Lab-scheduled group deadlines read each member's lab in the lab's own time zone (#1529):
--    alice's Oakland lab ends at 17:00 Pacific (01:00Z), bob's Boston lab at 17:00 Eastern
--    (21:00Z); the assignment is due 60 minutes after the last lab before 2026-10-20T03:59:59Z.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_la bigint; v_ny bigint;
BEGIN
  INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time, time_zone)
  VALUES (992601, 'Oakland lab', 'monday', TIME '00:00', TIME '17:00', 'America/Los_Angeles')
  RETURNING id INTO v_la;
  INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time, time_zone)
  VALUES (992601, 'Boston lab', 'monday', TIME '00:00', TIME '17:00', NULL)
  RETURNING id INTO v_ny;
  -- Replace whatever meetings the creation trigger generated.
  DELETE FROM public.lab_section_meetings WHERE lab_section_id IN (v_la, v_ny);
  INSERT INTO public.lab_section_meetings (lab_section_id, class_id, meeting_date)
  SELECT l, 992601, d::date
  FROM unnest(ARRAY[v_la, v_ny]) l, unnest(ARRAY['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) d;
  UPDATE public.user_roles SET lab_section_id = v_la WHERE class_id = 992601 AND private_profile_id = pg_temp.p('alice');
  UPDATE public.user_roles SET lab_section_id = v_ny WHERE class_id = 992601 AND private_profile_id = pg_temp.p('bob');
  INSERT INTO ids VALUES ('lab_la', v_la), ('lab_ny', v_ny);

  PERFORM pg_temp.ok(public._calculate_effective_due_date(992603, pg_temp.p('alice')) = '2026-10-20T01:00:00Z'::timestamptz,
    'fixture: alice''s lab deadline is read in Pacific time');
  PERFORM pg_temp.ok(public._calculate_effective_due_date(992603, pg_temp.p('bob')) = '2026-10-19T22:00:00Z'::timestamptz,
    'fixture: bob''s lab deadline is read in Eastern time');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992603, pg_temp.p('bob'), 992630) = '2026-10-20T01:00:00Z'::timestamptz,
    'the group deadline is alice''s later lab deadline, even when bob asks');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992603, pg_temp.p('alice'), 992630) = '2026-10-20T01:00:00Z'::timestamptz,
    'and when alice asks');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. A lab schedule change clears a lab-scheduled assignment's deferred auto-assign check (review
--    M1), and leaves other assignments' alone.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_grading_policies (assignment_id, class_id)
VALUES (992601, 992601), (992603, 992601)
ON CONFLICT (assignment_id) DO NOTHING;
UPDATE public.assignment_grading_policies SET enabled = true WHERE assignment_id IN (992601, 992603);
UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id IN (992601, 992603);
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.assignment_grading_policies
                      WHERE assignment_id IN (992601, 992603) AND next_check_at IS NOT NULL) = 2,
    'fixture: both policies have a deferred check');

  UPDATE public.lab_sections SET time_zone = 'America/New_York' WHERE id = pg_temp.id('lab_la');
  PERFORM pg_temp.ok((SELECT next_check_at IS NULL FROM public.assignment_grading_policies WHERE assignment_id = 992603),
    'a lab time zone change clears the lab-scheduled assignment''s deferred check');
  PERFORM pg_temp.ok((SELECT next_check_at IS NOT NULL FROM public.assignment_grading_policies WHERE assignment_id = 992601),
    'an assignment without lab scheduling keeps its deferred check');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992603, pg_temp.p('bob'), 992630) = '2026-10-19T22:00:00Z'::timestamptz,
    'with both labs on Eastern time, the group deadline follows');

  UPDATE public.assignment_grading_policies SET next_check_at = now() + interval '1 day' WHERE assignment_id = 992603;
  UPDATE public.lab_section_meetings SET cancelled = true
  WHERE lab_section_id = pg_temp.id('lab_ny') AND meeting_date = '2026-10-19';
  PERFORM pg_temp.ok((SELECT next_check_at IS NULL FROM public.assignment_grading_policies WHERE assignment_id = 992603),
    'a cancelled lab meeting clears it too');
END $$;
-- Keep the auto-assignment engine out of the rest of this script.
UPDATE public.assignment_grading_policies SET enabled = false WHERE assignment_id IN (992601, 992603);

-- ---------------------------------------------------------------------------------------------
-- 5. Group late tokens (A5, past due). A group may spend a token when one active member has both
--    assignment and course balance, and the group's tokens count against every member's course
--    allowance. erin has spent her 3 course tokens elsewhere; frank has all of his.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id)
VALUES (992601, 992602, pg_temp.p('erin'), 72, 0, 3, pg_temp.p('erin'));
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.apply_late_token_extension(992605, NULL, 992650, 992601, pg_temp.p('erin'), 1, 1);
  PERFORM pg_temp.ok((v_res->>'success')::boolean,
    'a late push spends a group token while frank has balance: ' || v_res::text);
  PERFORM pg_temp.ok((SELECT count(*) FROM public.assignment_due_date_exceptions
                      WHERE assignment_id = 992605 AND assignment_group_id = 992650 AND tokens_consumed = 1) = 1,
    'the token is recorded on the group');
  PERFORM pg_temp.ok(public._final_due_date(992605, NULL, 992650) = pg_temp.dp() + interval '1 hour',
    'the group deadline moved by the hour');
END $$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('erin'));
SELECT pg_temp.ok(public.get_group_assignment_late_tokens_used(992605, 992650) = 1, 'a member sees the group''s tokens');
SELECT pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(NULL, 992650, 992605, 992601, pg_temp.p('erin'), 24, 1),
  'a member with no course balance cannot take a group token herself');
SELECT pg_temp.as_user(pg_temp.u('frank'));
SELECT pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(NULL, 992650, 992605, 992601, pg_temp.p('frank'), 0, 0),
  'a zero-hour extension is refused');
SELECT pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(NULL, 992650, 992605, 992601, pg_temp.p('frank'), -24, -1),
  'a negative extension (which handed tokens back) is refused');
SELECT pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(pg_temp.p('frank'), NULL, 992605, 992601, pg_temp.p('frank'), 24, 1),
  'a group member cannot take an individual token on the assignment');
SELECT pg_temp.ok(public.authorize_to_create_own_due_date_extension(NULL, 992650, 992605, 992601, pg_temp.p('frank'), 24, 1),
  'frank may take the group''s second token');
-- Through the INSERT policy, as the app does.
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, assignment_group_id, hours, minutes, tokens_consumed, creator_id)
VALUES (992601, 992605, 992650, 24, 0, 1, pg_temp.p('frank'));
SELECT pg_temp.ok(public.get_group_assignment_late_tokens_used(992605, 992650) = 2, 'the group has used two tokens');
SELECT pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(NULL, 992650, 992605, 992601, pg_temp.p('frank'), 24, 1),
  'the assignment''s max_late_tokens is reached');
SELECT pg_temp.as_user(pg_temp.u('instructor'));
SELECT pg_temp.ok(public.get_group_assignment_late_tokens_used(992605, 992650) = 2, 'staff see the group''s tokens');
SELECT pg_temp.as_user(pg_temp.u('alice'));
SELECT pg_temp.expect_state('SELECT public.get_group_assignment_late_tokens_used(992605, 992650)', '42501',
  'a student outside the group is refused');
-- A student's own extension is whole hours: the policy prices only `hours` (carol on A2, open).
SELECT pg_temp.as_user(pg_temp.u('carol'));
SELECT pg_temp.expect_state(format(
  'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id) '
  'VALUES (992601, 992602, %L, 24, 600, 1, %L)', pg_temp.p('carol'), pg_temp.p('carol')),
  '42501', 'a student cannot add unpriced minutes to a token');
SELECT pg_temp.expect_state(format(
  'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id) '
  'VALUES (992601, 992602, %L, 1, -59, 1, %L)', pg_temp.p('carol'), pg_temp.p('carol')),
  '42501', 'nor negative minutes, which would read as an early finalization');
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id)
VALUES (992601, 992602, pg_temp.p('carol'), 24, 0, 1, pg_temp.p('carol'));
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
DECLARE v_res jsonb;
BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.assignment_due_date_exceptions
                      WHERE assignment_id = 992602 AND student_id = pg_temp.p('carol')) = 1,
    'the whole-hour token is accepted, the other two are not');
  v_res := public.apply_late_token_extension(992605, NULL, 992650, 992601, pg_temp.p('frank'), 1, 1);
  PERFORM pg_temp.ok(NOT (v_res->>'success')::boolean AND (v_res->>'tokens_remaining')::int = 0,
    'no member has assignment balance left: ' || v_res::text);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Early finalization, individual (carol on A1): it stays in force, every path that could change
--    her graded submission or deadline refuses, and an instructor's later positive exception
--    reopens her.
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids SELECT 'carol_1', pg_temp.submit(992624, 'carol-1');
INSERT INTO ids SELECT 'carol_2', pg_temp.submit(992624, 'carol-2', false);

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('carol'));
DO $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992602, pg_temp.p('carol'));
  PERFORM pg_temp.ok(v_res->>'error' = 'Early self-review finalization is not enabled for this assignment',
    'allow_early off refuses: ' || v_res::text);
  v_res := public.finalize_submission_early(992601, pg_temp.p('carol'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'carol finalizes early: ' || v_res::text);
  v_res := public.finalize_submission_early(992601, pg_temp.p('carol'));
  PERFORM pg_temp.ok(v_res->>'error' = 'Submission already finalized', 'a second finalization is refused: ' || v_res::text);
  PERFORM pg_temp.ok(NOT public.submission_set_active(pg_temp.id('carol_2')),
    'a finalized student cannot change her active submission');
  PERFORM pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(pg_temp.p('carol'), NULL, 992601, 992601, pg_temp.p('carol'), 24, 1),
    'a finalized student cannot take a late token');
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
DECLARE v_fin timestamptz; v_res jsonb;
BEGIN
  v_fin := public._active_early_finalization_at(992601, pg_temp.p('carol'), NULL);
  PERFORM pg_temp.ok(v_fin IS NOT NULL, 'carol has an early finalization in force');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('carol'), NULL) = v_fin,
    'her deadline is the moment she finalized');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = pg_temp.id('carol_1')),
    'her finalized submission is still the active one');

  UPDATE public.assignments SET due_date = pg_temp.d0() + interval '7 days' WHERE id = 992601;
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('carol'), NULL) = v_fin,
    'moving the assignment''s due date later does not reopen her');
  UPDATE public.assignments SET due_date = pg_temp.d0() WHERE id = 992601;

  PERFORM pg_temp.ok(public.create_push_direct_submission_row(
      992601, 992601, 'org/gdl-carol', 992624, 'carol-3', pg_temp.p('carol')) IS NULL,
    'a push-direct submission is refused');
  PERFORM pg_temp.ok(public.create_push_direct_submission_row(
      992601, 992601, 'org/gdl-carol', 992624, 'carol-practice', pg_temp.p('carol'), NULL, true) IS NOT NULL,
    'a NOT-GRADED push is still recorded');
  PERFORM pg_temp.ok(public.promote_push_direct_submission(pg_temp.id('carol_2'), 0, 0) = 'finalized_early',
    'promoting another push is refused');
  v_res := public.apply_late_token_extension(992601, pg_temp.p('carol'), NULL, 992601, pg_temp.p('carol'), 1, 1);
  PERFORM pg_temp.ok(NOT (v_res->>'success')::boolean AND v_res->>'reason' = 'finalized_early',
    'an automatic late token is refused: ' || v_res::text);
END $$;

-- The instructor reopens her with a positive exception through the INSERT policy.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
SELECT pg_temp.grant_exception(992601, 'carol', NULL, 60);
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
BEGIN
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, pg_temp.p('carol'), NULL) IS NULL,
    'a later positive exception reopens her');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('carol'), NULL)
                       = date_trunc('minute', now() + interval '59 seconds') + interval '1 hour',
    'reopened, her deadline is the minute she finalized plus the hour granted');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('carol'));
DO $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992601, pg_temp.p('carol'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'a reopened student can finalize again: ' || v_res::text);
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.review_assignments ra
                      JOIN public.assignments a ON a.id = ra.assignment_id
                      WHERE ra.assignment_id = 992601 AND ra.assignee_profile_id = pg_temp.p('carol')
                        AND ra.rubric_id = a.self_review_rubric_id AND ra.submission_id = pg_temp.id('carol_1')
                        AND ra.completed_at IS NULL) = 1,
    'finalizing again leaves her one self-review assignment');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, pg_temp.p('carol'), NULL) IS NOT NULL,
    'she is finalized again');
  PERFORM pg_temp.ok(public.create_push_direct_submission_row(
      992601, 992601, 'org/gdl-carol', 992624, 'carol-staff', pg_temp.p('carol'), NULL, false, true) IS NOT NULL,
    'a staff push bypasses the finalization');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 6b. "Latest exception" follows the order the writes were serialized in: an insert that waited
--     behind a write dated after its own transaction start is dated after that write.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_pos bigint; v_neg bigint;
BEGIN
  INSERT INTO public.assignment_due_date_exceptions
    (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, created_at)
  VALUES (992601, 992601, pg_temp.p('frank'), 1, 0, 0, pg_temp.p('instructor'), clock_timestamp() + interval '500 milliseconds')
  RETURNING id INTO v_pos;
  INSERT INTO public.assignment_due_date_exceptions
    (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id)
  VALUES (992601, 992601, pg_temp.p('frank'), -2, 0, 0, pg_temp.p('instructor'))
  RETURNING id INTO v_neg;
  PERFORM pg_temp.ok((SELECT created_at FROM public.assignment_due_date_exceptions WHERE id = v_neg)
                       > (SELECT created_at FROM public.assignment_due_date_exceptions WHERE id = v_pos),
    'the second write is dated after the first');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, pg_temp.p('frank'), NULL) IS NOT NULL,
    'so the negative exception written second is the one in force');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 7. Early finalization, group (alice for G1 on A1): it caps the group deadline for every member;
--    a member's own extension does not reopen it; bob cannot work around it.
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids SELECT 'g1_1', pg_temp.submit(992620, 'g1-1');
INSERT INTO ids SELECT 'g1_2', pg_temp.submit(992620, 'g1-2', false);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('alice'));
DO $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992601, pg_temp.p('alice'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'alice finalizes for the group: ' || v_res::text);
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
DECLARE v_fin timestamptz; v_res jsonb;
BEGIN
  v_fin := public._active_early_finalization_at(992601, NULL, 992610);
  PERFORM pg_temp.ok(v_fin IS NOT NULL, 'the group has an early finalization in force');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('bob'), 992610) = v_fin,
    'bob''s view of the group deadline is the finalization');
  PERFORM pg_temp.grant_exception(992601, 'bob', NULL, 2880);
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, NULL, 992610) = v_fin,
    'a member''s own extension does not reopen the group');
  v_res := public.apply_late_token_extension(992601, NULL, 992610, 992601, pg_temp.p('bob'), 1, 1);
  PERFORM pg_temp.ok(v_res->>'reason' = 'finalized_early', 'a group late token is refused: ' || v_res::text);
  PERFORM pg_temp.ok(public.create_push_direct_submission_row(
      992601, 992601, 'org/gdl-g1', 992620, 'g1-3', NULL, 992610) IS NULL,
    'a group push-direct submission is refused');
  PERFORM pg_temp.ok(public.promote_push_direct_submission(pg_temp.id('g1_2'), 0, 0) = 'finalized_early',
    'promoting another group push is refused');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('bob'));
DO $$
DECLARE v_res json;
BEGIN
  PERFORM pg_temp.ok(NOT public.submission_set_active(pg_temp.id('g1_2')), 'bob cannot change the group''s active submission');
  PERFORM pg_temp.ok(NOT public.authorize_to_create_own_due_date_extension(NULL, 992610, 992601, 992601, pg_temp.p('bob'), 24, 1),
    'bob cannot take a group late token');
  v_res := public.finalize_submission_early(992601, pg_temp.p('bob'));
  PERFORM pg_temp.ok(v_res->>'error' = 'Submission already finalized', 'bob cannot finalize again: ' || v_res::text);
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
SELECT pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = pg_temp.id('g1_1')),
  'the group''s finalized submission is still the active one');

-- ---------------------------------------------------------------------------------------------
-- 8. Staff bulk extensions: a target due date becomes whole minutes past the current deadline
--    (none if it is not later), and p_include_finalized false skips finalized students and groups.
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
DECLARE v_ids bigint[]; v_row record;
BEGIN
  v_ids := public.insert_assignment_due_date_exceptions_batch(jsonb_build_array(
    jsonb_build_object('class_id', 992601, 'assignment_id', 992601, 'student_id', pg_temp.p('erin'),
                       'creator_id', pg_temp.p('instructor'),
                       'target_due_date', pg_temp.d0() + interval '90 minutes 30 seconds'),
    jsonb_build_object('class_id', 992601, 'assignment_id', 992601, 'student_id', pg_temp.p('erin'),
                       'creator_id', pg_temp.p('instructor'),
                       'target_due_date', pg_temp.d0() - interval '1 hour')));
  PERFORM pg_temp.ok(cardinality(v_ids) = 1, 'a target before the current deadline is skipped');
  SELECT hours, minutes INTO v_row FROM public.assignment_due_date_exceptions WHERE id = v_ids[1];
  PERFORM pg_temp.ok(v_row.hours = 1 AND v_row.minutes = 31, 'a target 90.5 minutes out rounds up to 1h31m');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('erin'), NULL) = pg_temp.d0() + interval '91 minutes',
    'erin''s deadline reaches the target');

  v_ids := public.insert_assignment_due_date_exceptions_batch(jsonb_build_array(
    jsonb_build_object('class_id', 992601, 'assignment_id', 992601, 'student_id', pg_temp.p('carol'),
                       'creator_id', pg_temp.p('instructor'), 'hours', 5),
    jsonb_build_object('class_id', 992601, 'assignment_id', 992601, 'assignment_group_id', 992610,
                       'creator_id', pg_temp.p('instructor'), 'hours', 5),
    jsonb_build_object('class_id', 992601, 'assignment_id', 992601, 'student_id', pg_temp.p('erin'),
                       'creator_id', pg_temp.p('instructor'), 'hours', 1)), false);
  PERFORM pg_temp.ok(cardinality(v_ids) = 1
                     AND (SELECT student_id FROM public.assignment_due_date_exceptions WHERE id = v_ids[1]) = pg_temp.p('erin'),
    'the finalized student and group are skipped');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, pg_temp.p('carol'), NULL) IS NOT NULL
                     AND public._active_early_finalization_at(992601, NULL, 992610) IS NOT NULL,
    'and stay finalized');
END $$;
RESET ROLE;
SELECT pg_temp.as_service();

-- ---------------------------------------------------------------------------------------------
-- 9. The regrade candidate search (#815, #1537) uses the same group deadline: frank's own
--    extension moves G4's deadline, so the group's late push is a candidate. Before, the window
--    summed one member's exceptions and the group's, and found nothing.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.repository_check_runs (class_id, repository_id, sha, commit_message, created_at, status)
VALUES (992601, 992640, 'g4-late', 'work', pg_temp.dp() + interval '1 hour',
        jsonb_build_object('created_by', 'github push by student', 'commit_date', pg_temp.dp() + interval '1 hour'));
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
INSERT INTO ids SELECT 'frank_24h', pg_temp.grant_exception(992604, 'frank', NULL, 1440);
DO $$
DECLARE v_batch bigint; v_cand record;
BEGIN
  v_batch := public.enumerate_exception_regrade_candidates(ARRAY[pg_temp.id('frank_24h')]);
  SELECT c.sha, c.window_start INTO v_cand
  FROM public.deadline_regrade_candidates c
  WHERE c.batch_id = v_batch AND c.repository_id = 992640;
  PERFORM pg_temp.ok(v_cand.sha = 'g4-late', 'a member''s extension makes the group''s late push a candidate');
  PERFORM pg_temp.ok(v_cand.window_start = pg_temp.dp(), 'the window starts at the group deadline without the new exception');
END $$;
RESET ROLE;
SELECT pg_temp.as_service();

-- ---------------------------------------------------------------------------------------------
-- 10. submission_set_active (erin on A1, before her deadline): a staged regrade preview is never
--     made active here (review M2 moved this check before any lock); an ordinary one is.
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids SELECT 'erin_1', pg_temp.submit(992626, 'erin-1');
INSERT INTO ids SELECT 'erin_2', pg_temp.submit(992626, 'erin-2', false);
WITH s AS (
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, repository, repository_id, sha,
                                  run_number, run_attempt, is_staged, staged_generation)
  VALUES (992601, 992601, pg_temp.p('erin'), 'org/gdl-erin', 992626, 'erin-preview', 1, 1, true, 1)
  RETURNING id
)
INSERT INTO ids SELECT 'erin_staged', id FROM s;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('erin'));
SELECT pg_temp.ok(NOT public.submission_set_active(pg_temp.id('erin_staged')), 'a staged preview is refused');
SELECT pg_temp.ok(public.submission_set_active(pg_temp.id('erin_2')), 'before her deadline, erin can switch submissions');
RESET ROLE;
SELECT pg_temp.as_service();
SELECT pg_temp.ok(
  (SELECT bool_and(is_active = (id = pg_temp.id('erin_2'))) FROM public.submissions
   WHERE id IN (pg_temp.id('erin_1'), pg_temp.id('erin_2'), pg_temp.id('erin_staged'))),
  'only the chosen submission is active');

RESET ROLE;
\echo group-deadlines-late-tokens: all checks passed
ROLLBACK;
