-- Disposable-database checks for
-- supabase/migrations/20261228120000_group_deadlines_late_tokens_early_finalization.sql: the group
-- deadline (the latest of the members' deadlines) and the callers that must agree on it (the
-- effective-due-date view, the student dashboard, the regrade candidate search), lab sections read
-- in their own time zone, the lab-schedule trigger, group late tokens, early finalization and the
-- guards that respect it, the created_at ordering of exception writes, and the staff bulk RPC.
-- Then the early-finalization flag (only finalize_submission_early sets it; nobody writes it
-- directly; a staff negative exception only shortens a deadline) and the rule that backfilled it;
-- every submission path refusing a finalized submitter (Actions runs, PR versions, uploads); the
-- exact self-review shift on a due date change; the self-review cron's readiness rule (#1544's);
-- the release_at self-review finalize creates; and what a finalization withstands (section 17): a
-- client-chosen created_at, a due date moved before it, a student's own later late token, an
-- individual automatic token for a group member, and a student calling the staff bulk RPC.
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/group-deadlines-late-tokens.sql
-- It also runs as supabase_admin. Everything runs in one transaction that is rolled back. Prints
-- "group-deadlines-late-tokens: all checks passed" at the end; any failed check raises and stops
-- the script. Section 15 calls the self-review cron directly, so it also processes whatever else
-- the database holds; those writes roll back too.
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

-- A refusal of a finalized submitter: SQLSTATE P0001 with DETAIL finalized_early, which the edge
-- functions map to their student-facing message.
CREATE FUNCTION pg_temp.expect_finalized(p_sql text, msg text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_state text; v_detail text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_detail = PG_EXCEPTION_DETAIL;
  END;
  IF v_state IS DISTINCT FROM 'P0001' OR v_detail IS DISTINCT FROM 'finalized_early' THEN
    RAISE EXCEPTION 'FAIL: % (expected P0001 finalized_early, got % %)', msg, coalesce(v_state, 'no error'),
      coalesce(v_detail, '');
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
GRANT EXECUTE ON FUNCTION pg_temp.expect_finalized(text, text) TO authenticated;
GRANT SELECT ON fx TO authenticated;
GRANT SELECT, INSERT ON ids TO authenticated;
-- Sections 11 and 13 also run checks as service_role.
GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION pg_temp.expect_finalized(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION pg_temp.id(text) TO service_role;
GRANT EXECUTE ON FUNCTION pg_temp.p(text) TO service_role;
GRANT EXECUTE ON FUNCTION pg_temp.n(text) TO service_role;
GRANT SELECT ON ids TO service_role;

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

  -- A member's own negative total (here a staff-entered one) counts as zero, and does not finalize
  -- the group.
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
  PERFORM pg_temp.ok(
    (SELECT count(*) = 1 AND bool_and(e.hours < 0 OR e.minutes < 0) AND bool_and(e.creator_id = pg_temp.p('carol'))
            AND bool_and(e.tokens_consumed = 0)
     FROM public.assignment_due_date_exceptions e
     WHERE e.assignment_id = 992601 AND e.student_id = pg_temp.p('carol') AND e.is_early_finalization),
    'finalize_submission_early wrote one negative exception marked is_early_finalization');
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
--     behind a write dated after its own transaction start is dated after that write (frank on A2).
--     The finalization is written as finalize_submission_early writes it: marked, with
--     pawtograder.finalizing_submission_early on.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_pos bigint; v_fin bigint;
BEGIN
  INSERT INTO public.assignment_due_date_exceptions
    (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, created_at)
  VALUES (992601, 992602, pg_temp.p('frank'), 1, 0, 0, pg_temp.p('instructor'), clock_timestamp() + interval '500 milliseconds')
  RETURNING id INTO v_pos;
  PERFORM set_config('pawtograder.finalizing_submission_early', 'on', true);
  INSERT INTO public.assignment_due_date_exceptions
    (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, is_early_finalization)
  VALUES (992601, 992602, pg_temp.p('frank'), -2, 0, 0, pg_temp.p('frank'), true)
  RETURNING id INTO v_fin;
  PERFORM set_config('pawtograder.finalizing_submission_early', '', true);
  PERFORM pg_temp.ok((SELECT created_at FROM public.assignment_due_date_exceptions WHERE id = v_fin)
                       > (SELECT created_at FROM public.assignment_due_date_exceptions WHERE id = v_pos),
    'the second write is dated after the first');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992602, pg_temp.p('frank'), NULL) IS NOT NULL,
    'so the finalization written second is the one in force');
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

-- ---------------------------------------------------------------------------------------------
-- 11. The early-finalization flag. Only finalize_submission_early sets it (sections 6, 7 and 13);
--     no direct write may set or clear it: not the database owner, not service_role, not a
--     student, not staff. A staff-entered negative exception (erin on A2) only shortens the
--     deadline.
-- ---------------------------------------------------------------------------------------------
INSERT INTO ids
SELECT 'carol_fin', e.id FROM public.assignment_due_date_exceptions e
WHERE e.assignment_id = 992601 AND e.student_id = pg_temp.p('carol') AND e.is_early_finalization
ORDER BY e.created_at DESC, e.id DESC
LIMIT 1;

DO $$
BEGIN
  PERFORM pg_temp.expect_state(format(
    'UPDATE public.assignment_due_date_exceptions SET is_early_finalization = false WHERE id = %s', pg_temp.id('carol_fin')),
    '42501', 'the database owner cannot clear the flag');
  PERFORM pg_temp.expect_state(format(
    'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, is_early_finalization) '
    'VALUES (992601, 992602, %L, -1, 0, 0, %L, true)', pg_temp.p('erin'), pg_temp.p('erin')),
    '42501', 'nor mark a row outside finalize_submission_early');
  -- Inside finalize (its setting on), a marked row must still be negative.
  PERFORM set_config('pawtograder.finalizing_submission_early', 'on', true);
  PERFORM pg_temp.expect_state(format(
    'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, is_early_finalization) '
    'VALUES (992601, 992602, %L, 1, 0, 0, %L, true)', pg_temp.p('erin'), pg_temp.p('erin')),
    '23514', 'a marked row is negative');
  PERFORM set_config('pawtograder.finalizing_submission_early', '', true);
END $$;

SET LOCAL ROLE service_role;
DO $$
BEGIN
  PERFORM pg_temp.expect_state(format(
    'UPDATE public.assignment_due_date_exceptions SET is_early_finalization = false WHERE id = %s', pg_temp.id('carol_fin')),
    '42501', 'service_role cannot clear the flag');
  PERFORM set_config('pawtograder.finalizing_submission_early', 'on', true);
  PERFORM pg_temp.expect_state(format(
    'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, is_early_finalization) '
    'VALUES (992601, 992602, %L, -1, 0, 0, %L, true)', pg_temp.p('erin'), pg_temp.p('erin')),
    '42501', 'nor set it, even with finalize''s setting on');
  PERFORM set_config('pawtograder.finalizing_submission_early', '', true);
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('carol'));
DO $$
BEGIN
  -- A late token the INSERT policy would otherwise accept.
  PERFORM pg_temp.expect_state(format(
    'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, is_early_finalization) '
    'VALUES (992601, 992602, %L, 24, 0, 1, %L, true)', pg_temp.p('carol'), pg_temp.p('carol')),
    '42501', 'a student cannot mark her own exception as a finalization');
  -- No UPDATE policy lets a student edit her exceptions, so this matches no row.
  BEGIN
    UPDATE public.assignment_due_date_exceptions SET is_early_finalization = false WHERE id = pg_temp.id('carol_fin');
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
INSERT INTO ids SELECT 'erin_short', pg_temp.grant_exception(992602, 'erin', NULL, -60);
DO $$
BEGIN
  PERFORM pg_temp.expect_state(format(
    'INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id, is_early_finalization) '
    'VALUES (992601, 992602, %L, -1, 0, 0, %L, true)', pg_temp.p('erin'), pg_temp.p('instructor')),
    '42501', 'staff cannot record an early finalization');
  PERFORM pg_temp.expect_state(format(
    'UPDATE public.assignment_due_date_exceptions SET is_early_finalization = true WHERE id = %s', pg_temp.id('erin_short')),
    '42501', 'nor turn their own negative exception into one');
  -- Staff edit only the exceptions they created, so this matches no row.
  BEGIN
    UPDATE public.assignment_due_date_exceptions SET is_early_finalization = false WHERE id = pg_temp.id('carol_fin');
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT is_early_finalization FROM public.assignment_due_date_exceptions WHERE id = pg_temp.id('carol_fin')),
    'carol''s finalization is still marked');
  PERFORM pg_temp.ok(NOT (SELECT is_early_finalization FROM public.assignment_due_date_exceptions WHERE id = pg_temp.id('erin_short')),
    'the staff-entered negative exception is not marked');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992602, pg_temp.p('erin'), NULL) IS NULL,
    'a staff-entered negative exception is not a finalization');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992602, pg_temp.p('erin'), NULL) = pg_temp.d0() + interval '71 hours',
    'it shortens erin''s deadline by the hour (72 hours of late tokens, less 1)');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 12. The backfill rule, on rows of each shape written unmarked, as they were before the migration
--     (A9). The predicate below is the WHERE clause of the migration's backfill UPDATE, verbatim:
--     the shape every version of finalize_submission_early wrote (negative, no tokens, no note, the
--     student's own profile as creator, and student_id NULL for a group).
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (992609, 992601, false, 0, false);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, has_autograder,
                                self_review_setting_id)
VALUES (992609, 992601, 'Backfill shapes', 'gdl-a9', pg_temp.d0(), now() - interval '10 days', 'both', true, 992609);
INSERT INTO public.assignment_groups (id, class_id, assignment_id, name) VALUES (992690, 992601, 992609, 'g9');
DO $$
DECLARE c record; v_id bigint; v_matched boolean;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('a student''s own finalization', 'alice', NULL::bigint, 'alice', -3, 0, 0, NULL::text, true),
      ('a group finalization', NULL, 992690, 'bob', -1, -30, 0, NULL, true),
      ('a finalization under an hour (negative minutes only)', 'carol', NULL, 'carol', 0, -30, 0, NULL, true),
      ('a finalization by a student since dropped', 'dan', NULL, 'dan', -1, 0, 0, NULL, true),
      ('a staff shortening', 'erin', NULL, 'instructor', -2, 0, 0, NULL, false),
      ('a staff shortening of a group', NULL, 992690, 'instructor', -2, 0, 0, NULL, false),
      ('a student''s negative row that handed tokens back', 'frank', NULL, 'frank', -24, 0, -1, NULL, false),
      ('a negative row with a note', 'alice', NULL, 'alice', -1, 0, 0, 'Shortened', false),
      ('a student''s negative row for someone else', 'bob', NULL, 'alice', -1, 0, 0, NULL, false),
      ('a student''s late token', 'carol', NULL, 'carol', 24, 0, 1, NULL, false)
    ) AS t(label, student, grp, creator, hours, minutes, tokens, note, expected)
  LOOP
    INSERT INTO public.assignment_due_date_exceptions
      (class_id, assignment_id, student_id, assignment_group_id, hours, minutes, tokens_consumed, note, creator_id)
    VALUES (992601, 992609, CASE WHEN c.student IS NULL THEN NULL ELSE pg_temp.p(c.student) END, c.grp,
            c.hours, c.minutes, c.tokens, c.note, pg_temp.p(c.creator))
    RETURNING id INTO v_id;
    PERFORM pg_temp.ok(NOT (SELECT is_early_finalization FROM public.assignment_due_date_exceptions WHERE id = v_id),
      format('%s, written directly, is not marked', c.label));
    SELECT EXISTS (
      SELECT 1 FROM public.assignment_due_date_exceptions e
      WHERE e.id = v_id
        -- The migration's backfill predicate:
        AND (e.hours < 0 OR e.minutes < 0)
        AND e.tokens_consumed = 0
        AND e.note IS NULL
        AND (
          (e.assignment_group_id IS NULL AND e.student_id = e.creator_id)
          OR (e.assignment_group_id IS NOT NULL AND e.student_id IS NULL)
        )
        AND EXISTS (
          SELECT 1
          FROM public.user_roles ur
          WHERE ur.private_profile_id = e.creator_id
            AND ur.class_id = e.class_id
            AND ur.role = 'student'
        )
    ) INTO v_matched;
    PERFORM pg_temp.ok(v_matched = c.expected,
      format('the backfill %s %s', CASE WHEN c.expected THEN 'marks' ELSE 'does not mark' END, c.label));
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 13. Every submission path refuses a finalized submitter (owner decisions 5 and 6).
--     Actions runs (create_submission_with_ingestion_lease) for carol and G1, finalized in sections
--     6 and 7: a graded run is refused; NOT-GRADED and staff-triggered runs are recorded. A run frank
--     started before he finalized completes without becoming active, and one arriving after is
--     refused. Pull-request versions (ingest_pr_submission) are refused. Uploads (A8):
--     create_no_repo_submission and the student's attach are refused; staff attaching for the
--     student are not. Push-direct is in sections 6 and 7.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v_id bigint;
BEGIN
  PERFORM pg_temp.expect_finalized(format(
    'SELECT public.create_submission_with_ingestion_lease(992601, 992601, %L, 992624, %L, 11, 1, gen_random_uuid(), %L)',
    'org/gdl-carol', 'carol-run', pg_temp.p('carol')),
    'an Actions run for a finalized student is refused');
  PERFORM pg_temp.expect_finalized(
    'SELECT public.create_submission_with_ingestion_lease(992601, 992601, ''org/gdl-g1'', 992620, ''g1-run'', 11, 1, '
    'gen_random_uuid(), NULL, 992610)',
    'an Actions run for a finalized group is refused');
  v_id := public.create_submission_with_ingestion_lease(992601, 992601, 'org/gdl-carol', 992624, 'carol-practice-run', 12, 1,
    gen_random_uuid(), pg_temp.p('carol'), p_is_not_graded => true);
  PERFORM pg_temp.ok(v_id IS NOT NULL, 'a NOT-GRADED run is still recorded');
  v_id := public.create_submission_with_ingestion_lease(992601, 992601, 'org/gdl-carol', 992624, 'carol-staff-run', 13, 1,
    gen_random_uuid(), pg_temp.p('carol'), p_staff_triggered => true);
  PERFORM pg_temp.ok(v_id IS NOT NULL, 'a staff-triggered run is still recorded');

  PERFORM pg_temp.expect_finalized(format(
    'SELECT public.ingest_pr_submission(992601, %L, 7, %L, %L, %L, %L)',
    'org/gdl-carol-pr', 'base-7', 'head-7', 'open', pg_temp.p('carol')),
    'a pull-request version for a finalized student is refused');
  PERFORM pg_temp.expect_finalized(
    'SELECT public.ingest_pr_submission(992601, ''org/gdl-g1-pr'', 8, ''base-8'', ''head-8'', ''open'', NULL, 992610)',
    'a pull-request version for a finalized group is refused');
END $$;

-- frank on A1: a run is still ingesting when he finalizes. Its lease is older than #1544's 120
-- seconds (the worker went quiet), so his active submission counts as ready.
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (992627, 992601, 992601, pg_temp.p('frank'), NULL, 'org/gdl-frank');
INSERT INTO ids SELECT 'frank_1', pg_temp.submit(992627, 'frank-1');
INSERT INTO ids
SELECT 'frank_run', public.create_submission_with_ingestion_lease(992601, 992601, 'org/gdl-frank', 992627, 'frank-run', 2, 1,
  '00000000-0000-4000-8000-000099261901'::uuid, pg_temp.p('frank'));
UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '10 minutes'
WHERE submission_id = pg_temp.id('frank_run');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('frank'));
DO $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992601, pg_temp.p('frank'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'frank finalizes while a run is still ingesting: ' || v_res::text);
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
BEGIN
  PERFORM pg_temp.ok(
    public.complete_submission_ingestion_lease(pg_temp.id('frank_run'), '00000000-0000-4000-8000-000099261901'::uuid),
    'the run started before the finalization completes');
  PERFORM pg_temp.ok(
    (SELECT NOT is_active AND NOT ingestion_pending AND NOT activate_on_ingestion_complete
     FROM public.submissions WHERE id = pg_temp.id('frank_run')),
    'but does not become active');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = pg_temp.id('frank_1')),
    'the submission frank finalized stays active');
  PERFORM pg_temp.expect_finalized(format(
    'SELECT public.create_submission_with_ingestion_lease(992601, 992601, %L, 992627, %L, 3, 1, gen_random_uuid(), %L)',
    'org/gdl-frank', 'frank-later', pg_temp.p('frank')),
    'a run for a push made before the finalization, reaching Pawtograder after it, is refused');
END $$;

-- Uploads (A8, repo_mode none).
INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (992608, 992601, true, 2, true);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, repo_mode,
                                protect_block_force_push, self_review_setting_id)
VALUES (992608, 992601, 'Uploads', 'gdl-a8', pg_temp.d0(), now() - interval '10 days', 'individual', 'none', false, 992608);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('frank'));
DO $$
DECLARE v_sub bigint; v_res json;
BEGIN
  v_sub := public.create_no_repo_submission(992608, '[]'::jsonb);
  PERFORM public.attach_no_repo_submission_files(v_sub, '[{"name": "notes.md", "contents": "# Notes", "is_binary": false}]'::jsonb);
  INSERT INTO ids VALUES ('frank_upload', v_sub);
  v_res := public.finalize_submission_early(992608, pg_temp.p('frank'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'frank finalizes his upload: ' || v_res::text);
  PERFORM pg_temp.expect_finalized('SELECT public.create_no_repo_submission(992608, ''[]''::jsonb)',
    'a new upload after the finalization is refused');
  PERFORM pg_temp.expect_finalized(format('SELECT public.attach_no_repo_submission_files(%s, %L::jsonb)',
    v_sub, '[{"name": "late.md", "contents": "late", "is_binary": false}]'),
    'adding files to the finalized upload is refused');
END $$;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
SELECT public.attach_no_repo_submission_files(pg_temp.id('frank_upload'),
  '[{"name": "from-staff.md", "contents": "attached by staff", "is_binary": false}]'::jsonb);
RESET ROLE;
SELECT pg_temp.as_service();
SELECT pg_temp.ok((SELECT count(*) FROM public.submission_files WHERE submission_id = pg_temp.id('frank_upload')) = 2,
  'staff attaching files on the student''s behalf are exempt');

-- ---------------------------------------------------------------------------------------------
-- 14. The exact self-review shift: when the due date or lab offset changes, a self-review moves by
--     the change in its assignee's final deadline (_final_due_date with their group), read through
--     #1546's readiness baseline.
--   a. G3 on A3 (lab-scheduled): since section 4, alice's and bob's labs both end at 21:00Z on
--      Mondays and bob's Oct 19 meeting is cancelled, so bob's own deadline is a week before the
--      group's (alice's). Moving the due date a week later moves bob's own deadline two weeks and
--      the group's one: both self-reviews move a week, and bob's hand-set due date keeps its offset.
--   b. A1: erin's hand-set self-review moves with her deadline; carol, frank and G1, finalized
--      early, do not move.
-- ---------------------------------------------------------------------------------------------
-- The submission's self-review submission review, created if the insert hook did not.
CREATE FUNCTION pg_temp.self_sr(p_submission bigint) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_id bigint;
BEGIN
  INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
  SELECT 0, false, 0, s.class_id, s.id, 'Self Review', a.self_review_rubric_id
  FROM public.submissions s JOIN public.assignments a ON a.id = s.assignment_id
  WHERE s.id = p_submission
  ON CONFLICT (submission_id, rubric_id) DO NOTHING;
  SELECT sr.id INTO v_id
  FROM public.submission_reviews sr
  JOIN public.submissions s ON s.id = sr.submission_id
  JOIN public.assignments a ON a.id = s.assignment_id
  WHERE sr.submission_id = p_submission AND sr.rubric_id = a.self_review_rubric_id;
  RETURN v_id;
END $$;
-- A self-review assignment as the cron or an instructor makes it.
CREATE FUNCTION pg_temp.add_self_review(p_submission bigint, p_student text, p_due timestamptz) RETURNS bigint
LANGUAGE sql AS $$
  INSERT INTO public.review_assignments (due_date, assignee_profile_id, submission_id, submission_review_id,
                                         assignment_id, rubric_id, class_id)
  SELECT p_due, pg_temp.p(p_student), s.id, pg_temp.self_sr(s.id), s.assignment_id, a.self_review_rubric_id, s.class_id
  FROM public.submissions s JOIN public.assignments a ON a.id = s.assignment_id
  WHERE s.id = p_submission
  RETURNING id;
$$;
-- The student's self-review assignment on an assignment.
CREATE FUNCTION pg_temp.self_ra(p_assignment bigint, p_student text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT ra.id FROM public.review_assignments ra
  JOIN public.assignments a ON a.id = ra.assignment_id
  WHERE ra.assignment_id = p_assignment AND ra.assignee_profile_id = pg_temp.p(p_student)
    AND ra.rubric_id = a.self_review_rubric_id
$$;
CREATE FUNCTION pg_temp.self_due(p_assignment bigint, p_student text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT due_date FROM public.review_assignments WHERE id = pg_temp.self_ra(p_assignment, p_student)
$$;

UPDATE public.assignment_self_review_settings SET enabled = true, deadline_offset = 2 WHERE id = 992603;
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (992630, 992601, 992603, NULL, 992630, 'org/gdl-g3');
INSERT INTO ids SELECT 'g3_1', pg_temp.submit(992630, 'g3-1');
DO $$
DECLARE
  v_group_old timestamptz := public._final_due_date(992603, pg_temp.p('alice'), 992630);
  v_bob_old timestamptz := public._final_due_date(992603, pg_temp.p('bob'), NULL);
  v_group_new timestamptz;
  v_bob_new timestamptz;
BEGIN
  PERFORM pg_temp.ok(v_group_old = '2026-10-19T22:00:00Z'::timestamptz AND v_bob_old = '2026-10-12T22:00:00Z'::timestamptz,
    format('fixture: the group deadline is alice''s lab deadline, a week after bob''s (got %s and %s)', v_group_old, v_bob_old));
  PERFORM pg_temp.add_self_review(pg_temp.id('g3_1'), 'alice', v_group_old + interval '2 hours');
  PERFORM pg_temp.add_self_review(pg_temp.id('g3_1'), 'bob', '2026-10-25T00:00:00Z');

  UPDATE public.assignments SET due_date = '2026-10-27T03:59:59Z' WHERE id = 992603;
  v_group_new := public._final_due_date(992603, pg_temp.p('alice'), 992630);
  v_bob_new := public._final_due_date(992603, pg_temp.p('bob'), NULL);
  PERFORM pg_temp.ok(v_group_new - v_group_old = interval '7 days' AND v_bob_new - v_bob_old = interval '14 days',
    format('fixture: the group deadline moves a week, bob''s own two (got %s and %s)',
           v_group_new - v_group_old, v_bob_new - v_bob_old));
  PERFORM pg_temp.ok(pg_temp.self_due(992603, 'alice') = v_group_new + interval '2 hours',
    'alice''s self-review moves with the group deadline');
  PERFORM pg_temp.ok(pg_temp.self_due(992603, 'bob') = '2026-11-01T00:00:00Z'::timestamptz,
    format('bob''s hand-set self-review moves a week with the group, not two with his own lab (got %s)',
           pg_temp.self_due(992603, 'bob')));
END $$;

DO $$
DECLARE
  v_carol timestamptz := pg_temp.self_due(992601, 'carol');
  v_frank timestamptz := pg_temp.self_due(992601, 'frank');
  v_alice timestamptz := pg_temp.self_due(992601, 'alice');
  v_erin_old timestamptz := public.calculate_final_due_date(992601, pg_temp.p('erin'), NULL);
BEGIN
  PERFORM pg_temp.ok(v_carol IS NOT NULL AND v_frank IS NOT NULL AND v_alice IS NOT NULL,
    'fixture: carol, frank and alice got self-reviews when they finalized');
  PERFORM pg_temp.add_self_review(pg_temp.id('erin_2'), 'erin', pg_temp.d0() + interval '5 days');

  UPDATE public.assignments SET due_date = pg_temp.d0() + interval '3 hours' WHERE id = 992601;
  PERFORM pg_temp.ok(public.calculate_final_due_date(992601, pg_temp.p('erin'), NULL) = v_erin_old + interval '3 hours',
    'fixture: erin''s deadline moved 3 hours');
  PERFORM pg_temp.ok(pg_temp.self_due(992601, 'erin') = pg_temp.d0() + interval '5 days 3 hours',
    'erin''s hand-set self-review moves the 3 hours and keeps its offset');
  PERFORM pg_temp.ok(pg_temp.self_due(992601, 'carol') = v_carol, 'carol, finalized early, does not move');
  PERFORM pg_temp.ok(pg_temp.self_due(992601, 'frank') = v_frank, 'nor does frank');
  PERFORM pg_temp.ok(pg_temp.self_due(992601, 'alice') = v_alice, 'nor alice, whose group finalized early');

  UPDATE public.assignments SET due_date = pg_temp.d0() WHERE id = 992601;
  PERFORM pg_temp.ok(pg_temp.self_due(992601, 'erin') = pg_temp.d0() + interval '5 days',
    'moving the due date back moves erin''s self-review back');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 15. The self-review cron waits until the active submission is ready by #1544's rule, the one
--     review assignments and finalize use (A6, past due). frank's submission is ready. erin's is
--     not, because a newer run is syncing to replace it, which #1546's filter let through. Once
--     that run completes, the next cron run gives erin her self-review, on it.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (992606, 992601, true, 2, true);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, has_autograder,
                                self_review_setting_id)
VALUES (992606, 992601, 'Self-review cron', 'gdl-a6', pg_temp.dp(), now() - interval '10 days', 'individual', true, 992606);
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (992661, 992601, 992606, pg_temp.p('erin'), NULL, 'org/gdl-a6-erin'),
       (992662, 992601, 992606, pg_temp.p('frank'), NULL, 'org/gdl-a6-frank');
INSERT INTO ids SELECT 'a6_erin_1', pg_temp.submit(992661, 'a6-erin-1');
INSERT INTO ids SELECT 'a6_frank_1', pg_temp.submit(992662, 'a6-frank-1');
INSERT INTO ids
SELECT 'a6_erin_2', public.create_submission_with_ingestion_lease(992606, 992601, 'org/gdl-a6-erin', 992661, 'a6-erin-2', 2, 1,
  '00000000-0000-4000-8000-000099261902'::uuid, pg_temp.p('erin'));
SELECT pg_temp.ok(public._submission_review_unready_reason(pg_temp.id('a6_erin_1')) = 'replacement_syncing',
  'fixture: erin''s active submission is being replaced');

SELECT public.check_assignment_deadlines_passed();
DO $$
BEGIN
  PERFORM pg_temp.ok(pg_temp.self_due(992606, 'frank') = pg_temp.dp() + interval '2 hours',
    'the cron gives frank, whose submission is ready, his self-review');
  PERFORM pg_temp.ok(pg_temp.self_ra(992606, 'erin') IS NULL,
    'but not erin while a newer run is syncing to replace her submission');
  PERFORM pg_temp.ok(
    public.complete_submission_ingestion_lease(pg_temp.id('a6_erin_2'), '00000000-0000-4000-8000-000099261902'::uuid),
    'fixture: erin''s run completes');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = pg_temp.id('a6_erin_2')),
    'fixture: and becomes her active submission');
END $$;
SELECT public.check_assignment_deadlines_passed();
SELECT pg_temp.ok(
  (SELECT submission_id FROM public.review_assignments WHERE id = pg_temp.self_ra(992606, 'erin')) = pg_temp.id('a6_erin_2'),
  'the next run gives erin her self-review, on the run that completed');

-- ---------------------------------------------------------------------------------------------
-- 16. A release_at self-review that finalize_submission_early creates (A7, release_at tomorrow) is
--     due release_at + offset + the student's non-negative exceptions, as the cron makes one, and
--     the syncs move it when a later extension comes, also after the student finalizes again.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early, release_at)
VALUES (992607, 992601, true, 2, true, date_trunc('minute', now()) + interval '1 day');
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, has_autograder,
                                self_review_setting_id)
VALUES (992607, 992601, 'Release at', 'gdl-a7', pg_temp.d0(), now() - interval '10 days', 'individual', true, 992607);
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (992672, 992601, 992607, pg_temp.p('frank'), NULL, 'org/gdl-a7-frank');
INSERT INTO ids SELECT 'a7_frank_1', pg_temp.submit(992672, 'a7-frank-1');
SELECT pg_temp.grant_exception(992607, 'frank', NULL, 300);

CREATE FUNCTION pg_temp.a7_release_at() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT release_at FROM public.assignment_self_review_settings WHERE id = 992607
$$;
CREATE FUNCTION pg_temp.a7_finalize() RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992607, pg_temp.p('frank'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'frank finalizes A7: ' || v_res::text);
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.a7_finalize() TO authenticated;

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('frank'));
SELECT pg_temp.a7_finalize();
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
BEGIN
  PERFORM pg_temp.ok(
    (SELECT release_date FROM public.review_assignments WHERE id = pg_temp.self_ra(992607, 'frank')) = pg_temp.a7_release_at(),
    'finalize keeps the self-review hidden until release_at');
  PERFORM pg_temp.ok(pg_temp.self_due(992607, 'frank') = pg_temp.a7_release_at() + interval '7 hours',
    'and makes it due release_at + 2 hours + frank''s 5-hour extension');
  PERFORM pg_temp.grant_exception(992607, 'frank', NULL, 180);
  PERFORM pg_temp.ok(public._active_early_finalization_at(992607, pg_temp.p('frank'), NULL) IS NULL,
    'fixture: the extension reopens frank');
  PERFORM pg_temp.ok(pg_temp.self_due(992607, 'frank') = pg_temp.a7_release_at() + interval '10 hours',
    'a later extension moves it');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('frank'));
SELECT pg_temp.a7_finalize();
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
BEGIN
  PERFORM pg_temp.ok(
    (SELECT count(*) = 1 AND bool_and(ra.release_date = pg_temp.a7_release_at())
            AND bool_and(ra.due_date = pg_temp.a7_release_at() + interval '10 hours')
     FROM public.review_assignments ra
     JOIN public.assignments a ON a.id = ra.assignment_id
     WHERE ra.assignment_id = 992607 AND ra.assignee_profile_id = pg_temp.p('frank')
       AND ra.rubric_id = a.self_review_rubric_id),
    'finalizing again reuses the self-review and leaves it as it was');
  PERFORM pg_temp.grant_exception(992607, 'frank', NULL, 60);
  PERFORM pg_temp.ok(pg_temp.self_due(992607, 'frank') = pg_temp.a7_release_at() + interval '11 hours',
    'so a further extension still moves it');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 17. What a finalization withstands (review round 3), on A12 (alice, individual, 2 late tokens).
--   a. A client cannot date its own exception: a late token alice writes with created_at 2099 is
--      dated by the server, so the finalization she writes next is the later row and is in force
--      (before, the 2099 row read as a later positive exception and reopened her). Nor may a
--      client change created_at or id afterwards.
--   b. While finalized, alice's deadline is the moment she finalized: moving the due date to before
--      it moves neither her deadline nor her self-review.
--   c. A student's own late token dated after the finalization (only possible from before this
--      migration, so written here as the database owner) never reopens; a staff extension does.
--      Likewise for a group: a member's token on G1 leaves the group finalized.
--   d. A group member gets no individual automatic late token (frank on A5, in G5), before any
--      charge; a student cannot call the staff bulk RPC; a disabled student cannot finalize;
--      calculate_uncapped_final_due_date pins search_path.
--   e. A student's finalization is among their individual rows: a staff row naming both carol and
--      G1 reopens the group, not carol.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (992612, 992601, true, 2, true);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, has_autograder,
                                max_late_tokens, require_tokens_before_due_date, self_review_setting_id)
VALUES (992612, 992601, 'Planted dates', 'gdl-a12', pg_temp.d0(), now() - interval '10 days', 'individual', true,
        2, true, 992612);
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, assignment_group_id, repository)
VALUES (992681, 992601, 992612, pg_temp.p('alice'), NULL, 'org/gdl-a12-alice');
INSERT INTO ids SELECT 'a12_alice_1', pg_temp.submit(992681, 'a12-alice-1');

SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('alice'));
-- Through the INSERT policy, as a client could post it to PostgREST.
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed,
                                                   creator_id, created_at)
VALUES (992601, 992612, pg_temp.p('alice'), 24, 0, 1, pg_temp.p('alice'), '2099-01-01T00:00:00Z');
DO $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992612, pg_temp.p('alice'));
  PERFORM pg_temp.ok((v_res->>'success')::boolean, 'alice finalizes after her token: ' || v_res::text);
END $$;
SELECT pg_temp.as_user(pg_temp.u('instructor'));
DO $$
BEGIN
  PERFORM pg_temp.expect_state(format(
    'UPDATE public.assignment_due_date_exceptions SET created_at = %L WHERE id = %s', '2099-01-01T00:00:00Z',
    pg_temp.id('erin_short')),
    '42501', 'staff cannot redate an exception they wrote');
  PERFORM pg_temp.expect_state(format(
    'UPDATE public.assignment_due_date_exceptions SET id = id + 1000000 WHERE id = %s', pg_temp.id('erin_short')),
    '42501', 'nor renumber it');
  UPDATE public.assignment_due_date_exceptions SET note = 'Shortened by an hour' WHERE id = pg_temp.id('erin_short');
END $$;
RESET ROLE;
SELECT pg_temp.as_service();
DO $$
DECLARE v_fin timestamptz; v_self timestamptz;
BEGIN
  PERFORM pg_temp.ok(
    (SELECT note FROM public.assignment_due_date_exceptions WHERE id = pg_temp.id('erin_short')) = 'Shortened by an hour',
    'an edit that leaves created_at and id alone still goes through');
  PERFORM pg_temp.ok(
    (SELECT count(*) = 1 AND bool_and(e.created_at < '2099-01-01T00:00:00Z' AND e.created_at <= clock_timestamp())
     FROM public.assignment_due_date_exceptions e
     WHERE e.assignment_id = 992612 AND e.student_id = pg_temp.p('alice') AND e.tokens_consumed = 1),
    'the server dated alice''s token, not her 2099');
  v_fin := public._active_early_finalization_at(992612, pg_temp.p('alice'), NULL);
  PERFORM pg_temp.ok(v_fin IS NOT NULL, 'alice''s finalization is in force');
  PERFORM pg_temp.ok(public.create_push_direct_submission_row(
      992612, 992601, 'org/gdl-a12-alice', 992681, 'a12-alice-2', pg_temp.p('alice')) IS NULL,
    'so a later push is refused');

  -- b. The due date moves to before the finalization.
  v_self := pg_temp.self_due(992612, 'alice');
  PERFORM pg_temp.ok(v_self IS NOT NULL, 'fixture: finalizing gave alice a self-review');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992612, pg_temp.p('alice'), NULL) = v_fin,
    'her deadline is the moment she finalized');
  UPDATE public.assignments SET due_date = now() - interval '1 day' WHERE id = 992612;
  PERFORM pg_temp.ok(public._final_due_date(992612, pg_temp.p('alice'), NULL, p_cap_at_early_finalization => false) < v_fin,
    'fixture: the schedule now ends before she finalized');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992612, pg_temp.p('alice'), NULL) = v_fin,
    'moving the due date before the finalization leaves her deadline at the finalization');
  PERFORM pg_temp.ok(pg_temp.self_due(992612, 'alice') = v_self,
    format('and leaves her self-review where it was (got %s, was %s)', pg_temp.self_due(992612, 'alice'), v_self));
  UPDATE public.assignments SET due_date = pg_temp.d0() WHERE id = 992612;
  PERFORM pg_temp.ok(pg_temp.self_due(992612, 'alice') = v_self, 'nor does moving it back');

  -- c. A student's own late token after the finalization, as one written before this migration.
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, minutes, tokens_consumed, creator_id)
  VALUES (992601, 992612, pg_temp.p('alice'), 24, 0, 1, pg_temp.p('alice'));
  PERFORM pg_temp.ok(public._active_early_finalization_at(992612, pg_temp.p('alice'), NULL) = v_fin,
    'alice''s own late token after the finalization does not reopen her');
  PERFORM pg_temp.ok(public.calculate_final_due_date(992612, pg_temp.p('alice'), NULL) = v_fin,
    'nor move her deadline');
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, assignment_group_id, hours, minutes, tokens_consumed, creator_id)
  VALUES (992601, 992601, 992610, 24, 0, 1, pg_temp.p('bob'));
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, NULL, 992610) IS NOT NULL,
    'a member''s group token after the group finalized does not reopen G1');
  PERFORM pg_temp.grant_exception(992612, 'alice', NULL, 60);
  PERFORM pg_temp.ok(public._active_early_finalization_at(992612, pg_temp.p('alice'), NULL) IS NULL,
    'a staff extension after it does');
END $$;

-- d. No individual token for a group member: frank is in G5 on A5. His own allowance on A5 and one
--    course token would otherwise cover it.
DO $$
DECLARE v_res jsonb; v_before bigint;
BEGIN
  SELECT count(*) INTO v_before FROM public.assignment_due_date_exceptions WHERE assignment_id = 992605;
  v_res := public.apply_late_token_extension(992605, pg_temp.p('frank'), NULL, 992601, pg_temp.p('frank'), 24, 1);
  PERFORM pg_temp.ok(NOT (v_res->>'success')::boolean AND v_res->>'reason' = 'in_group',
    'an automatic individual token for a group member is refused: ' || v_res::text);
  PERFORM pg_temp.ok((SELECT count(*) FROM public.assignment_due_date_exceptions WHERE assignment_id = 992605) = v_before,
    'and nothing is charged');
  PERFORM pg_temp.ok(
    EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) c
            WHERE p.oid = 'public.calculate_uncapped_final_due_date(bigint, uuid, bigint)'::regprocedure
              AND c LIKE 'search_path=%'),
    'calculate_uncapped_final_due_date pins search_path');
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u('carol'));
SELECT pg_temp.expect_state(format(
  'SELECT public.insert_assignment_due_date_exceptions_batch(jsonb_build_array(jsonb_build_object('
  '''class_id'', 992601, ''assignment_id'', 992602, ''student_id'', %L, ''creator_id'', %L, ''hours'', 24, ''tokens_consumed'', 1)))',
  pg_temp.p('carol'), pg_temp.p('carol')),
  '42501', 'a student cannot call the staff bulk RPC');
SELECT pg_temp.as_user(pg_temp.u('dan'));
DO $$
DECLARE v_res json;
BEGIN
  v_res := public.finalize_submission_early(992601, pg_temp.p('dan'));
  PERFORM pg_temp.ok(v_res->>'error' = 'Not authorized', 'a disabled student cannot finalize: ' || v_res::text);
END $$;
RESET ROLE;
SELECT pg_temp.as_service();

-- e. A staff row naming both carol and G1 is the group's, not carol's.
DO $$
BEGIN
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, pg_temp.p('carol'), NULL) IS NOT NULL,
    'fixture: carol is finalized');
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, assignment_group_id, hours, minutes, creator_id)
  VALUES (992601, 992601, pg_temp.p('carol'), 992610, 1, 0, pg_temp.p('instructor'));
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, pg_temp.p('carol'), NULL) IS NOT NULL,
    'it does not reopen carol');
  PERFORM pg_temp.ok(public._active_early_finalization_at(992601, NULL, 992610) IS NULL,
    'it reopens the group');
END $$;

RESET ROLE;
\echo group-deadlines-late-tokens: all checks passed
ROLLBACK;
