-- 20261226130000_self_review_due_date_sync.sql: self-review due dates follow the coding deadline.
--   check_assignment_deadlines_passed (the every-minute cron) creates a self-review per student past
--   their deadline, once per class, one submission review per group submission, in a single run,
--   only after the submission's files landed (uploads and PRs alike), from the readiness baseline,
--   and for long student or group extensions of an older assignment. A release_at self-review is due
--   release_at + offset + the student's extensions, whether an extension came before or after it.
--   extend_review_assignments_on_due_date_exception resyncs self-reviews on insert, update (also when
--   the exception moves to another student) and deletion of a finish-early exception, for students
--   and groups, while every other review assignment keeps #1411's insert-only shift.
--   shift_self_review_assignments_on_assignment_due_date_change moves self-reviews, group members'
--   too, by the change in each student's lab-adjusted deadline.
--   _refresh_self_review_due_date_on_submission_move pushes a self-review out when it moves to a
--   replacement submission whose files landed after the deadline. One class's error in the cron
--   does not stop the other classes, a cancel still stops the run, and a run in which every class
--   fails raises. _enqueue_daily_repo_analytics_refresh enqueues the repo analytics refresh once per
--   UTC day from 02:00 UTC, and a failing refresh does not undo the cron's self-reviews.
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/self-review-due-date-sync.sql
-- Everything runs in one transaction and is rolled back. Prints "self-review-due-date-sync: all
-- checks passed" at the end; any failed check raises and stops the script (ON_ERROR_STOP is set
-- here, so the message cannot follow a failure even without -v ON_ERROR_STOP=1). The cron is called
-- directly, so it also processes whatever else the database holds; those writes roll back too.
-- Sections 9 and 12 make classes fail on purpose, so their cron runs print WARNINGs; any other
-- WARNING is unexpected.
\set ON_ERROR_STOP on
\set QUIET on
SET client_min_messages = warning;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

CREATE FUNCTION pg_temp.due_is(p_actual timestamptz, p_expected timestamptz, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_actual IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'FAIL: % (expected %, got %)', msg, p_expected, coalesce(p_actual::text, 'none');
  END IF;
END $$;

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
CREATE FUNCTION pg_temp.as_service() RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;

-- Auth user ids end in 1xx, private profiles in 2xx, public profiles in 3xx.
CREATE FUNCTION pg_temp.u(p_n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000001261' || lpad((100 + p_n)::text, 3, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(p_n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000001261' || lpad((200 + p_n)::text, 3, '0'))::uuid
$$;

-- now() is the transaction's start time, so every statement below sees the same instant.
CREATE FUNCTION pg_temp.t(p_offset interval) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT now() + p_offset
$$;

-- The student's self-review assignment on an assignment (rubric = the assignment's self-review rubric).
CREATE FUNCTION pg_temp.self_due(p_assignment bigint, p_profile uuid) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT ra.due_date FROM public.review_assignments ra
  JOIN public.assignments a ON a.id = ra.assignment_id
  WHERE ra.assignment_id = p_assignment AND ra.assignee_profile_id = p_profile
    AND ra.rubric_id = a.self_review_rubric_id
$$;
CREATE FUNCTION pg_temp.self_count(p_assignment bigint, p_profile uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM public.review_assignments ra
  JOIN public.assignments a ON a.id = ra.assignment_id
  WHERE ra.assignment_id = p_assignment AND ra.assignee_profile_id = p_profile
    AND ra.rubric_id = a.self_review_rubric_id
$$;
CREATE FUNCTION pg_temp.self_ra(p_assignment bigint, p_profile uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT ra.id FROM public.review_assignments ra
  JOIN public.assignments a ON a.id = ra.assignment_id
  WHERE ra.assignment_id = p_assignment AND ra.assignee_profile_id = p_profile
    AND ra.rubric_id = a.self_review_rubric_id
$$;
-- A submission's self-review submission review (the submission insert hook creates one).
CREATE FUNCTION pg_temp.self_sr(p_submission bigint) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT sr.id FROM public.submission_reviews sr
  JOIN public.submissions s ON s.id = sr.submission_id
  JOIN public.assignments a ON a.id = s.assignment_id
  WHERE sr.submission_id = p_submission AND sr.rubric_id = a.self_review_rubric_id
$$;

-- ---------------------------------------------------------------------------------------------
-- Fixtures.
--   Class 991261: instructor 1, students 2-12. Class 991262: student 13 (also the outsider below).
--   Class 991263: student 14 in a Los Angeles lab of a New York class.
--   Class 991264: student 15; has a GitHub org (the daily repo analytics refresh).
--   Classes 991265 and 991266: students 16 and 17 (one class fails in the cron, the next does not).
--   Every self-review has deadline_offset 2 hours, except 991311's (NULL).
--
--   991301 individual, due 2 days ago      (cron, readiness, ingestion, uploads, exceptions)
--   991302 individual, due in 3 days       (finalize early, then the instructor deletes it)
--   991303 groups, due 2 days ago          (one submission review per group, group exceptions)
--   991304 individual, due 2 days ago      (class 991262: two classes in one cron run)
--   991305 individual, due 40 days ago     (a 15-day extension still gets a self-review)
--   991306 individual, due 40 days ago     (no extension: outside the window)
--   991307 individual, due 2 days ago      (due date changes)
--   991308 individual, due 2 days ago      (explicit release_at yesterday: moved by extensions only)
--   991309 individual, due 2 days ago      (the self-review moves to another submission)
--   991310 lab-scheduled, Oct 19 2026      (class 991263: lab time zone in the due date shift)
--   991311 individual, due 2 days ago      (deadline_offset NULL; a PR submission with no files yet)
--   991312 individual, due 2 days ago      (class 991265: fails in the cron)
--   991313 individual, due 2 days ago      (class 991266: processed after the failing class)
--   991314 analytics on, due 2031-03-12    (class 991264, self-review off: refreshed daily)
--   991315 analytics off, due 2031-03-12   (class 991264: never refreshed)
--   991316 analytics on, due 2031-03-09    (class 991264: due before the test days, not refreshed)
--   991317 groups, due 40 days ago         (a 15-day group extension still gets a self-review)
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'srsync-' || n || '@example.test' FROM generate_series(1, 17) n;

-- Lab sections refuse a class without start and end dates.
INSERT INTO public.classes (id, name, slug, time_zone, start_date, end_date) VALUES
  (991261, 'Self review sync', 'srsync-991261', 'America/New_York', NULL, NULL),
  (991262, 'Self review sync 2', 'srsync-991262', 'America/New_York', NULL, NULL),
  (991263, 'Self review sync lab', 'srsync-991263', 'America/New_York', '2026-01-05', '2026-12-18');
INSERT INTO public.classes (id, name, slug, time_zone, start_date, end_date, github_org) VALUES
  (991264, 'Self review sync analytics', 'srsync-991264', 'America/New_York', NULL, NULL, 'srsync-org'),
  (991265, 'Self review sync failing', 'srsync-991265', 'America/New_York', NULL, NULL, NULL),
  (991266, 'Self review sync after', 'srsync-991266', 'America/New_York', NULL, NULL, NULL);

CREATE TEMP TABLE person_class AS
SELECT n, CASE WHEN n = 13 THEN 991262 WHEN n = 14 THEN 991263 WHEN n = 15 THEN 991264
                 WHEN n = 16 THEN 991265 WHEN n = 17 THEN 991266 ELSE 991261 END AS class_id
FROM generate_series(1, 17) n;

INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), class_id, true, 'Person ' || n FROM person_class
UNION ALL
SELECT ('00000000-0000-4000-8000-000001261' || lpad((300 + n)::text, 3, '0'))::uuid, class_id, false, 'Pseudonym ' || n
FROM person_class;

INSERT INTO public.lab_sections (id, class_id, name, day_of_week, start_time, end_time, time_zone)
VALUES (991263, 991263, 'Oakland lab', 'monday', TIME '15:00', TIME '17:00', 'America/Los_Angeles');
-- Replace whatever meetings the creation trigger generated.
DELETE FROM public.lab_section_meetings WHERE lab_section_id = 991263;
INSERT INTO public.lab_section_meetings (lab_section_id, class_id, meeting_date)
SELECT 991263, 991263, d::date FROM unnest(ARRAY['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) d;

INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, lab_section_id)
SELECT pg_temp.u(n), class_id,
       (CASE WHEN n = 1 THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.p(n),
       ('00000000-0000-4000-8000-000001261' || lpad((300 + n)::text, 3, '0'))::uuid,
       CASE WHEN n = 14 THEN 991263 END
FROM person_class;

INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early, release_at)
VALUES
  (991271, 991261, true, 2, true, NULL),
  (991272, 991261, true, 2, true, NULL),
  (991273, 991261, true, 2, true, NULL),
  (991274, 991262, true, 2, true, NULL),
  (991275, 991261, true, 2, true, NULL),
  (991276, 991261, true, 2, true, NULL),
  (991277, 991261, true, 2, true, NULL),
  (991278, 991261, true, 2, true, pg_temp.t('-1 day')),
  (991279, 991261, true, 2, true, NULL),
  (991280, 991263, true, 2, true, NULL),
  (991281, 991261, true, NULL, true, NULL),
  (991282, 991265, true, 2, true, NULL),
  (991283, 991266, true, 2, true, NULL),
  (991284, 991264, false, 2, true, NULL),
  (991285, 991264, false, 2, true, NULL),
  (991286, 991264, false, 2, true, NULL),
  (991287, 991261, true, 2, true, NULL);

-- The insert hook creates each assignment's grading and self-review rubrics.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config,
  minutes_due_after_lab, self_review_setting_id, total_points, autograder_points)
VALUES
  (991301, 991261, 'Individual', 'srsync-1', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991271, 100, 50),
  (991302, 991261, 'Finish early', 'srsync-2', pg_temp.t('3 days'), pg_temp.t('-20 days'), 'individual', NULL, 991272, 100, 50),
  (991303, 991261, 'Groups', 'srsync-3', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'groups', NULL, 991273, 100, 50),
  (991304, 991262, 'Other class', 'srsync-4', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991274, 100, 50),
  (991305, 991261, 'Long extension', 'srsync-5', pg_temp.t('-40 days'), pg_temp.t('-60 days'), 'individual', NULL, 991275, 100, 50),
  (991306, 991261, 'Old', 'srsync-6', pg_temp.t('-40 days'), pg_temp.t('-60 days'), 'individual', NULL, 991276, 100, 50),
  (991307, 991261, 'Moved deadline', 'srsync-7', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991277, 100, 50),
  (991308, 991261, 'Release at', 'srsync-8', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991278, 100, 50),
  (991309, 991261, 'Resubmitted', 'srsync-9', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991279, 100, 50),
  (991310, 991263, 'Lab', 'srsync-10', '2026-10-19T20:00:00Z', '2026-09-19T20:00:00Z', 'individual', 60, 991280, 100, 50),
  (991311, 991261, 'No offset', 'srsync-11', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991281, 100, 50),
  (991312, 991265, 'Failing class', 'srsync-12', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991282, 100, 50),
  (991313, 991266, 'After the failing class', 'srsync-13', pg_temp.t('-2 days'), pg_temp.t('-20 days'), 'individual', NULL, 991283, 100, 50),
  (991317, 991261, 'Long group extension', 'srsync-17', pg_temp.t('-40 days'), pg_temp.t('-60 days'), 'groups', NULL, 991287, 100, 50);

INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config,
  self_review_setting_id, total_points, autograder_points, enable_repo_analytics)
VALUES
  (991314, 991264, 'Analytics', 'srsync-14', '2031-03-12T04:00:00Z', '2031-03-01T00:00:00Z', 'individual', 991284, 100, 50, true),
  (991315, 991264, 'No analytics', 'srsync-15', '2031-03-12T04:00:00Z', '2031-03-01T00:00:00Z', 'individual', 991285, 100, 50, false),
  (991316, 991264, 'Analytics, due earlier', 'srsync-16', '2031-03-09T23:00:00Z', '2031-03-01T00:00:00Z', 'individual', 991286, 100, 50, true);

SELECT pg_temp.ok(count(*) = 17 AND bool_and(self_review_rubric_id IS NOT NULL AND grading_rubric_id IS NOT NULL),
                  'precondition: every assignment has a grading and a self-review rubric')
FROM public.assignments WHERE id BETWEEN 991301 AND 991317;

INSERT INTO public.assignment_groups (id, name, class_id, assignment_id)
VALUES (991501, 'G', 991261, 991303),
       (991502, 'Long', 991261, 991317);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (991501, pg_temp.p(9), 991261, 991303, pg_temp.p(1)),
       (991501, pg_temp.p(10), 991261, 991303, pg_temp.p(1)),
       (991502, pg_temp.p(11), 991261, 991317, pg_temp.p(1)),
       (991502, pg_temp.p(12), 991261, 991317, pg_temp.p(1));

-- Individual submissions (git unless noted).
INSERT INTO public.submissions (id, assignment_id, class_id, profile_id, run_attempt, run_number, is_active, ordinal,
                                sha, repository, submitted_via, ingestion_pending, created_at)
VALUES
  (991401, 991301, 991261, pg_temp.p(3), 1, 1, true, 1, 'srsync-401', 'org/r3', 'git', false, pg_temp.t('-3 days')),
  (991402, 991301, 991261, pg_temp.p(4), 1, 1, true, 1, 'srsync-402', 'org/r4', 'git', false, pg_temp.t('-2 days -1 hour')),
  (991403, 991301, 991261, pg_temp.p(5), 1, 1, true, 1, 'srsync-403', 'org/r5', 'git', true, pg_temp.t('-3 days')),
  (991404, 991301, 991261, pg_temp.p(6), 1, 1, true, 1, NULL, NULL, 'upload', false, pg_temp.t('-3 days')),
  (991405, 991301, 991261, pg_temp.p(7), 1, 1, true, 1, 'srsync-405', 'org/r7', 'git', false, pg_temp.t('-3 days')),
  (991406, 991302, 991261, pg_temp.p(8), 1, 1, true, 1, 'srsync-406', 'org/r8', 'git', false, pg_temp.t('-1 hour')),
  (991408, 991304, 991262, pg_temp.p(13), 1, 1, true, 1, 'srsync-408', 'org/r13', 'git', false, pg_temp.t('-3 days')),
  (991409, 991305, 991261, pg_temp.p(11), 1, 1, true, 1, 'srsync-409', 'org/r11', 'git', false, pg_temp.t('-41 days')),
  (991410, 991306, 991261, pg_temp.p(12), 1, 1, true, 1, 'srsync-410', 'org/r12', 'git', false, pg_temp.t('-41 days')),
  (991411, 991307, 991261, pg_temp.p(3), 1, 1, true, 1, 'srsync-411', 'org/r3', 'git', false, pg_temp.t('-3 days')),
  (991412, 991307, 991261, pg_temp.p(4), 1, 1, true, 1, 'srsync-412', 'org/r4', 'git', false, pg_temp.t('-2 days -1 hour')),
  (991413, 991307, 991261, pg_temp.p(5), 1, 1, true, 1, 'srsync-413', 'org/r5', 'git', false, pg_temp.t('-3 days')),
  (991414, 991307, 991261, pg_temp.p(6), 1, 1, true, 1, 'srsync-414', 'org/r6', 'git', false, pg_temp.t('-3 days')),
  (991415, 991308, 991261, pg_temp.p(3), 1, 1, true, 1, 'srsync-415', 'org/r3', 'git', false, pg_temp.t('-3 days')),
  (991416, 991309, 991261, pg_temp.p(7), 1, 1, true, 1, 'srsync-416', 'org/r7', 'git', false, pg_temp.t('-3 days')),
  (991419, 991310, 991263, pg_temp.p(14), 1, 1, true, 1, 'srsync-419', 'org/r14', 'git', false, '2026-11-01T00:00:00Z'),
  (991420, 991311, 991261, pg_temp.p(3), 1, 1, true, 1, 'srsync-420', 'org/r3', 'git', false, pg_temp.t('-3 days')),
  (991424, 991308, 991261, pg_temp.p(4), 1, 1, true, 1, 'srsync-424', 'org/r4', 'git', false, pg_temp.t('-3 days')),
  (991426, 991311, 991261, pg_temp.p(4), 1, 1, true, 1, 'srsync-426', 'org/r4', 'pr', false, pg_temp.t('-3 days'));

INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, run_attempt, run_number, is_active, ordinal,
                                sha, repository, submitted_via, created_at)
VALUES (991407, 991303, 991261, 991501, 1, 1, true, 1, 'srsync-407', 'org/g', 'git', pg_temp.t('-3 days')),
       (991425, 991317, 991261, 991502, 1, 1, true, 1, 'srsync-425', 'org/g2', 'git', pg_temp.t('-41 days'));

-- Replacement submissions for 991309, inserted inactive as an ingestion does before it activates
-- them: 991417 was made before the deadline and its files landed 5 hours after it; 991418 was made
-- an hour after the deadline.
SELECT set_config('pawtograder.insert_inactive_submission', 'on', true);
INSERT INTO public.submissions (id, assignment_id, class_id, profile_id, run_attempt, run_number, is_active, ordinal,
                                sha, repository, submitted_via, created_at)
VALUES
  (991417, 991309, 991261, pg_temp.p(7), 1, 2, false, 2, 'srsync-417', 'org/r7', 'git', pg_temp.t('-2 days -30 minutes')),
  (991418, 991309, 991261, pg_temp.p(7), 1, 3, false, 3, 'srsync-418', 'org/r7', 'git', pg_temp.t('-2 days +1 hour'));
SELECT set_config('pawtograder.insert_inactive_submission', '', true);

SELECT pg_temp.ok(count(*) = 2 AND bool_and(NOT is_active), 'precondition: the replacement submissions are inactive')
FROM public.submissions WHERE id IN (991417, 991418);

-- Files. 991402 and 991412 landed 3 hours after their deadline; 991416's on time; 991417's and
-- 991418's late; the upload 991404 and the PR submission 991426 have none yet.
INSERT INTO public.submission_files (submission_id, name, contents, class_id, profile_id, created_at)
VALUES
  (991402, 'Main.java', 'class Main {}', 991261, pg_temp.p(4), pg_temp.t('-2 days +3 hours')),
  (991412, 'Main.java', 'class Main {}', 991261, pg_temp.p(4), pg_temp.t('-2 days +3 hours')),
  (991416, 'Main.java', 'class Main {}', 991261, pg_temp.p(7), pg_temp.t('-3 days')),
  (991417, 'Main.java', 'class Main {}', 991261, pg_temp.p(7), pg_temp.t('-2 days +5 hours')),
  (991418, 'Main.java', 'class Main {}', 991261, pg_temp.p(7), pg_temp.t('-2 days +6 hours'));

-- Granted before any self-review exists: student 11's 15-day extension on 991305, group 991502's
-- 15-day extension on 991317, and student 4's 24-hour extension on the release_at assignment 991308.
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
VALUES (991261, 991305, pg_temp.p(11), 360, pg_temp.p(1)),
       (991261, 991308, pg_temp.p(4), 24, pg_temp.p(1));
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, assignment_group_id, hours, creator_id)
VALUES (991261, 991317, 991502, 360, pg_temp.p(1));

-- The group submission's self-review submission review is removed, so the cron has to create it
-- for both members at once.
DELETE FROM public.submission_reviews WHERE id = (SELECT pg_temp.self_sr(991407));
SELECT pg_temp.ok(pg_temp.self_sr(991407) IS NULL, 'precondition: the group submission has no self-review yet');

-- 991310's self-review, as the cron made it: the lab deadline (the Oct 12 meeting, 17:00 in Los
-- Angeles = Oct 13 00:00Z, + 60 minutes) + 2 hours.
SELECT pg_temp.due_is(public._calculate_effective_due_date(991310, pg_temp.p(14)), '2026-10-13T01:00:00Z',
                      'precondition: the lab deadline is read in the lab''s time zone');
INSERT INTO public.review_assignments (due_date, assignee_profile_id, submission_id, submission_review_id,
                                       assignment_id, rubric_id, class_id)
SELECT '2026-10-13T03:00:00Z', pg_temp.p(14), 991419, pg_temp.self_sr(991419), 991310, a.self_review_rubric_id, 991263
FROM public.assignments a WHERE a.id = 991310;

-- ---------------------------------------------------------------------------------------------
-- 1. The cron, first run.
-- ---------------------------------------------------------------------------------------------
SELECT public.check_assignment_deadlines_passed();

DO $$
DECLARE
  v_sr bigint;
BEGIN
  -- Due 2 days ago + 2 hours.
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(3)), pg_temp.t('-2 days +2 hours'),
    'an individual self-review is due at the deadline + offset');
  -- Made an hour before the deadline, files landed 3 hours after it: the window starts then.
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(4)), pg_temp.t('-2 days +5 hours'),
    'a submission whose files landed after the deadline gets its window from the files');
  PERFORM pg_temp.ok(pg_temp.self_count(991301, pg_temp.p(5)) = 0, 'no self-review while ingestion is pending');
  PERFORM pg_temp.ok(pg_temp.self_count(991301, pg_temp.p(6)) = 0, 'no self-review for an upload with no files');
  PERFORM pg_temp.ok(pg_temp.self_count(991311, pg_temp.p(4)) = 0, 'no self-review for a PR submission with no files');
  PERFORM pg_temp.ok(pg_temp.self_count(991301, pg_temp.p(2)) = 0, 'no self-review without a submission');
  PERFORM pg_temp.ok(pg_temp.self_count(991302, pg_temp.p(8)) = 0, 'no self-review before the deadline');

  -- Groups: one submission review, one review assignment per member, in the same run.
  v_sr := pg_temp.self_sr(991407);
  PERFORM pg_temp.ok(v_sr IS NOT NULL, 'the cron created the group submission''s self-review');
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.submission_reviews sr
     WHERE sr.submission_id = 991407
       AND sr.rubric_id = (SELECT self_review_rubric_id FROM public.assignments WHERE id = 991303)) = 1,
    'one self-review submission review for the group submission');
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.review_assignments WHERE submission_review_id = v_sr) = 2
    AND (SELECT bool_and(assignee_profile_id IN (pg_temp.p(9), pg_temp.p(10)))
         FROM public.review_assignments WHERE submission_review_id = v_sr),
    'both group members got the self-review in the run that created the submission review');
  PERFORM pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(9)),
    public.calculate_final_due_date(991303, pg_temp.p(9), 991501) + interval '2 hours', 'group member 9 due date');
  PERFORM pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(10)),
    public.calculate_final_due_date(991303, pg_temp.p(10), 991501) + interval '2 hours', 'group member 10 due date');

  PERFORM pg_temp.due_is(pg_temp.self_due(991304, pg_temp.p(13)), pg_temp.t('-2 days +2 hours'),
    'a second class is processed in the same run');

  PERFORM pg_temp.due_is(pg_temp.self_due(991305, pg_temp.p(11)), pg_temp.t('-40 days +362 hours'),
    'an assignment due 40 days ago is processed for a student whose extension ended inside the window');
  PERFORM pg_temp.ok(pg_temp.self_count(991306, pg_temp.p(12)) = 0,
    'an assignment due 40 days ago with no extension is not processed');
  PERFORM pg_temp.due_is(pg_temp.self_due(991317, pg_temp.p(11)), pg_temp.t('-40 days +362 hours'),
    'an assignment due 40 days ago is processed for a group whose extension ended inside the window');
  PERFORM pg_temp.due_is(pg_temp.self_due(991317, pg_temp.p(12)), pg_temp.t('-40 days +362 hours'),
    'both members of that group get the self-review');

  PERFORM pg_temp.due_is(pg_temp.self_due(991308, pg_temp.p(3)), pg_temp.t('-1 day +2 hours'),
    'an explicit release_at anchors the due date');
  -- release_at yesterday + 2 hours + student 4's 24-hour extension, granted before this run.
  PERFORM pg_temp.due_is(pg_temp.self_due(991308, pg_temp.p(4)), pg_temp.t('2 hours'),
    'a release_at self-review is created with the student''s extension added');
  PERFORM pg_temp.due_is(pg_temp.self_due(991311, pg_temp.p(3)), pg_temp.t('-2 days'),
    'a NULL deadline_offset is a zero offset');
  PERFORM pg_temp.due_is(pg_temp.self_due(991309, pg_temp.p(7)), pg_temp.t('-2 days +2 hours'),
    'the resubmitting student''s self-review is on the on-time submission');
  PERFORM pg_temp.ok((SELECT submission_id FROM public.review_assignments WHERE id = pg_temp.self_ra(991309, pg_temp.p(7))) = 991416,
    'precondition: the self-review is on the active submission');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. Files land and ingestion finishes: the next run creates the rest, and nothing twice.
-- ---------------------------------------------------------------------------------------------
UPDATE public.submissions SET ingestion_pending = false WHERE id = 991403;
INSERT INTO public.submission_files (submission_id, name, contents, class_id, profile_id, created_at)
VALUES (991404, 'upload.zip', 'x', 991261, pg_temp.p(6), pg_temp.t('-2 days +10 hours')),
       (991426, 'Main.java', 'class Main {}', 991261, pg_temp.p(4), pg_temp.t('-2 days +4 hours'));

SELECT public.check_assignment_deadlines_passed();

DO $$
BEGIN
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(5)), pg_temp.t('-2 days +2 hours'),
    'the self-review is created once ingestion finishes');
  -- The upload was made before the deadline and its file attached 10 hours after it.
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(6)), pg_temp.t('-2 days +12 hours'),
    'the upload''s self-review is created once its file is attached, from the file''s time');
  -- 991311 has no offset: the PR submission's file landed 4 hours after the deadline.
  PERFORM pg_temp.due_is(pg_temp.self_due(991311, pg_temp.p(4)), pg_temp.t('-2 days +4 hours'),
    'the PR submission''s self-review is created once its file landed, from the file''s time');
  PERFORM pg_temp.ok(pg_temp.self_count(991301, pg_temp.p(3)) = 1 AND pg_temp.self_count(991303, pg_temp.p(9)) = 1,
    'a second run creates no duplicates');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. An individual student's extension (991301, student 3). Student 3 also has a peer review
--    (grading rubric, released tomorrow) on 991301, which keeps #1411's behaviour: it moves by a
--    new extension, and an edit doesn't move it.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.review_assignments (due_date, release_date, assignee_profile_id, submission_id, submission_review_id,
                                       assignment_id, rubric_id, class_id)
SELECT pg_temp.t('5 days'), pg_temp.t('1 day'), pg_temp.p(3), s.id, s.grading_review_id, 991301, a.grading_rubric_id, 991261
FROM public.submissions s JOIN public.assignments a ON a.id = s.assignment_id
WHERE s.id = 991402;

CREATE FUNCTION pg_temp.peer_due() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT ra.due_date FROM public.review_assignments ra
  JOIN public.assignments a ON a.id = ra.assignment_id
  WHERE ra.assignment_id = 991301 AND ra.assignee_profile_id = pg_temp.p(3) AND ra.rubric_id = a.grading_rubric_id
$$;

DO $$
DECLARE
  v_exception bigint;
BEGIN
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
  VALUES (991261, 991301, pg_temp.p(3), 24, pg_temp.p(1))
  RETURNING id INTO v_exception;
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(3)), pg_temp.t('-1 day +2 hours'),
    'a new extension moves the self-review to the new deadline + offset');
  PERFORM pg_temp.due_is(pg_temp.peer_due(), pg_temp.t('6 days'), 'a new extension moves the peer review by the extension (#1411)');

  UPDATE public.assignment_due_date_exceptions SET hours = 48 WHERE id = v_exception;
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(3)), pg_temp.t('2 hours'),
    'an edited extension moves the self-review');
  PERFORM pg_temp.due_is(pg_temp.peer_due(), pg_temp.t('6 days'), 'an edited extension leaves the peer review alone (#1411)');

  DELETE FROM public.assignment_due_date_exceptions WHERE id = v_exception;
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(3)), pg_temp.t('2 hours'),
    'deleting an extension does not shorten the self-review');
  PERFORM pg_temp.due_is(pg_temp.peer_due(), pg_temp.t('6 days'), 'deleting an extension leaves the peer review alone');
END $$;

-- A writer who may not read student 7's deadline (a student of another class) does not abort the
-- write; the self-review is left alone.
SELECT pg_temp.as_user(pg_temp.u(13));
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
VALUES (991261, 991301, pg_temp.p(7), 10, pg_temp.p(1));
SELECT pg_temp.as_service();
SELECT pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(7)), pg_temp.t('-2 days +2 hours'),
  'a caller who may not read the deadline does not move the self-review');

-- ---------------------------------------------------------------------------------------------
-- 4. Finishing early, then the instructor deletes the finish-early exception (991302, student 8).
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.as_user(pg_temp.u(8));
SELECT pg_temp.ok((public.finalize_submission_early(991302, pg_temp.p(8)) ->> 'success')::boolean,
                  'precondition: student 8 finalizes early');
SELECT pg_temp.as_service();
SELECT pg_temp.ok(pg_temp.self_due(991302, pg_temp.p(8)) < pg_temp.t('3 days +2 hours'),
                  'precondition: finishing early made the self-review due now + offset');

DELETE FROM public.assignment_due_date_exceptions
WHERE assignment_id = 991302 AND student_id = pg_temp.p(8) AND hours <= 0;
SELECT pg_temp.due_is(pg_temp.self_due(991302, pg_temp.p(8)), pg_temp.t('3 days +2 hours'),
  'deleting the finish-early exception moves the self-review back to the deadline + offset');

-- A finish-early exception moved to another student restores the first student's deadline. The
-- exception is entered directly and the self-review pulled in by hand, as finishing early does.
DO $$
DECLARE
  v_exception bigint;
BEGIN
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
  VALUES (991261, 991302, pg_temp.p(8), -72, pg_temp.p(1))
  RETURNING id INTO v_exception;
  UPDATE public.review_assignments SET due_date = pg_temp.t('2 hours') WHERE id = pg_temp.self_ra(991302, pg_temp.p(8));

  UPDATE public.assignment_due_date_exceptions SET student_id = pg_temp.p(2) WHERE id = v_exception;
  PERFORM pg_temp.due_is(pg_temp.self_due(991302, pg_temp.p(8)), pg_temp.t('3 days +2 hours'),
    'moving a finish-early exception to another student restores the first student''s self-review');

  DELETE FROM public.assignment_due_date_exceptions WHERE id = v_exception;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Group extensions (991303). Expectations go through calculate_final_due_date, so they hold
--    whatever rule it uses for a group's deadline.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, assignment_group_id, hours, creator_id)
VALUES (991261, 991303, 991501, 24, pg_temp.p(1));
SELECT pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(9)), pg_temp.t('-1 day +2 hours'),
  'a group extension moves member 9''s self-review');
SELECT pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(10)), pg_temp.t('-1 day +2 hours'),
  'a group extension moves member 10''s self-review');

INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
VALUES (991261, 991303, pg_temp.p(9), 5, pg_temp.p(1));
SELECT pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(9)),
  public.calculate_final_due_date(991303, pg_temp.p(9), 991501) + interval '2 hours',
  'a member''s own extension moves their self-review to their deadline + offset');
SELECT pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(10)),
  public.calculate_final_due_date(991303, pg_temp.p(10), 991501) + interval '2 hours',
  'the other member''s self-review follows their own deadline under the group rule');

-- A finish-early group exception, then deleted: both members' self-reviews go back to their
-- deadline + offset. The self-reviews are pulled in by hand, as finishing early does.
DO $$
DECLARE
  v_exception bigint;
BEGIN
  INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, assignment_group_id, hours, creator_id)
  VALUES (991261, 991303, 991501, -10, pg_temp.p(1))
  RETURNING id INTO v_exception;
  UPDATE public.review_assignments SET due_date = pg_temp.t('-2 days')
  WHERE id IN (pg_temp.self_ra(991303, pg_temp.p(9)), pg_temp.self_ra(991303, pg_temp.p(10)));

  DELETE FROM public.assignment_due_date_exceptions WHERE id = v_exception;
  PERFORM pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(9)),
    public.calculate_final_due_date(991303, pg_temp.p(9), 991501) + interval '2 hours',
    'deleting a finish-early group exception restores member 9''s self-review');
  PERFORM pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(10)),
    public.calculate_final_due_date(991303, pg_temp.p(10), 991501) + interval '2 hours',
    'and member 10''s');
END $$;

-- The assignment's due date moves an hour later: so do both members' deadlines and self-reviews.
UPDATE public.assignments SET due_date = pg_temp.t('-2 days +1 hour') WHERE id = 991303;
SELECT pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(9)),
  public.calculate_final_due_date(991303, pg_temp.p(9), 991501) + interval '2 hours',
  'a due date change moves group member 9''s self-review');
SELECT pg_temp.due_is(pg_temp.self_due(991303, pg_temp.p(10)),
  public.calculate_final_due_date(991303, pg_temp.p(10), 991501) + interval '2 hours',
  'and member 10''s');

-- ---------------------------------------------------------------------------------------------
-- 6. The assignment's due date changes (991307). Student 3: on time, no files after the deadline.
--    Student 4: files landed 3 hours after the deadline. Student 5: completed. Student 6: an
--    instructor set the self-review's due date by hand.
-- ---------------------------------------------------------------------------------------------
UPDATE public.review_assignments SET completed_at = now() WHERE id = (SELECT pg_temp.self_ra(991307, pg_temp.p(5)));
UPDATE public.review_assignments SET due_date = pg_temp.t('-2 days +100 hours') WHERE id = (SELECT pg_temp.self_ra(991307, pg_temp.p(6)));
SELECT pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(4)), pg_temp.t('-2 days +5 hours'), 'precondition: student 4');

UPDATE public.assignments SET due_date = pg_temp.t('-2 days +1 hour') WHERE id = 991307;
DO $$
BEGIN
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(3)), pg_temp.t('-2 days +3 hours'),
    'an hour later deadline moves the self-review an hour');
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(4)), pg_temp.t('-2 days +5 hours'),
    'files that landed after both deadlines: the window still starts when they landed');
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(5)), pg_temp.t('-2 days +2 hours'),
    'a completed self-review is not moved');
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(6)), pg_temp.t('-2 days +101 hours'),
    'a hand-set due date is shifted, not reset');
END $$;

UPDATE public.assignments SET due_date = pg_temp.t('-1 day') WHERE id = 991307;
DO $$
BEGIN
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(3)), pg_temp.t('-1 day +2 hours'),
    'a day later deadline: deadline + offset');
  -- The baseline moves from the files' time (D+3h) to the new deadline (D+24h): 21 hours.
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(4)), pg_temp.t('-1 day +2 hours'),
    'once the deadline passes the files'' time, the window starts at the deadline');
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(6)), pg_temp.t('-2 days +124 hours'),
    'the hand-set due date moves by the same 23 hours');
END $$;

UPDATE public.assignments SET due_date = pg_temp.t('-2 days') WHERE id = 991307;
DO $$
BEGIN
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(3)), pg_temp.t('-2 days +2 hours'),
    'moving the deadline back moves the self-review back');
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(4)), pg_temp.t('-2 days +5 hours'),
    'and back to the files'' time + offset');
  PERFORM pg_temp.due_is(pg_temp.self_due(991307, pg_temp.p(6)), pg_temp.t('-2 days +100 hours'),
    'and the hand-set due date back to where it was');
END $$;

-- An explicit release_at (991308): due release_at + offset + the student's extensions. A due date
-- change does not move it. An extension does, to where the cron puts a self-review whose extension
-- came first (student 4, section 1).
UPDATE public.assignments SET due_date = pg_temp.t('-1 day') WHERE id = 991308;
SELECT pg_temp.due_is(pg_temp.self_due(991308, pg_temp.p(3)), pg_temp.t('-1 day +2 hours'),
  'a due date change does not move a release_at self-review');
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
VALUES (991261, 991308, pg_temp.p(3), 24, pg_temp.p(1));
SELECT pg_temp.due_is(pg_temp.self_due(991308, pg_temp.p(3)), pg_temp.t('2 hours'),
  'an extension granted after a release_at self-review was created moves it by the extension');
SELECT pg_temp.due_is(pg_temp.self_due(991308, pg_temp.p(4)), pg_temp.t('2 hours'),
  'to the same due date as an extension granted before it was created');

-- A negative (finish-early) exception is not an extension: with one of -5 hours, a further
-- 1-hour extension gives 24 + 1 hours, not 24 - 5 + 1.
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, hours, creator_id)
VALUES (991261, 991308, pg_temp.p(3), -5, pg_temp.p(1)),
       (991261, 991308, pg_temp.p(3), 1, pg_temp.p(1));
SELECT pg_temp.due_is(pg_temp.self_due(991308, pg_temp.p(3)), pg_temp.t('3 hours'),
  'a release_at self-review counts only non-negative exceptions');

-- ---------------------------------------------------------------------------------------------
-- 7. Lab-scheduled (991310): a Los Angeles lab (Mondays, ends 17:00 Pacific) in a New York class,
--    60 minutes after the lab. The deadline was Oct 19 20:00Z; the self-review is due Oct 13 03:00Z.
-- ---------------------------------------------------------------------------------------------
-- 23:00Z is 19:00 in New York, after the 17:00 lab there, but 16:00 in Los Angeles, before the
-- lab ends: the student's last lab is still Oct 12, so nothing moves. Adding the raw change would
-- move it 3 hours, and reading the lab in New York time a week.
UPDATE public.assignments SET due_date = '2026-10-19T23:00:00Z' WHERE id = 991310;
SELECT pg_temp.due_is(pg_temp.self_due(991310, pg_temp.p(14)), '2026-10-13T03:00:00Z',
  'a due date change that does not cross the student''s lab (read in the lab''s time zone) moves nothing');

-- 03:59:59Z Oct 20 is after the Oct 19 lab ends in Los Angeles (00:00Z Oct 20): a week later.
UPDATE public.assignments SET due_date = '2026-10-20T03:59:59Z' WHERE id = 991310;
SELECT pg_temp.due_is(pg_temp.self_due(991310, pg_temp.p(14)), '2026-10-20T03:00:00Z',
  'a due date change that crosses the lab moves the self-review by a week');

-- Only the lab offset changes: 60 -> 120 minutes.
UPDATE public.assignments SET minutes_due_after_lab = 120 WHERE id = 991310;
SELECT pg_temp.due_is(pg_temp.self_due(991310, pg_temp.p(14)), '2026-10-20T04:00:00Z',
  'a change to minutes_due_after_lab alone moves the self-review');

-- ---------------------------------------------------------------------------------------------
-- 8. The self-review moves to another submission (991309, student 7), as the deactivation
--    trigger moves it when a new submission becomes active.
-- ---------------------------------------------------------------------------------------------
UPDATE public.review_assignments SET submission_id = 991417, submission_review_id = pg_temp.self_sr(991417)
WHERE id = (SELECT pg_temp.self_ra(991309, pg_temp.p(7)));
SELECT pg_temp.due_is(pg_temp.self_due(991309, pg_temp.p(7)), pg_temp.t('-2 days +7 hours'),
  'moving to an on-time submission whose files landed 5 hours late gives 5 hours + offset');

UPDATE public.review_assignments SET submission_id = 991418, submission_review_id = pg_temp.self_sr(991418)
WHERE id = (SELECT pg_temp.self_ra(991309, pg_temp.p(7)));
SELECT pg_temp.due_is(pg_temp.self_due(991309, pg_temp.p(7)), pg_temp.t('-2 days +7 hours'),
  'moving to a submission made after the deadline changes nothing');

UPDATE public.review_assignments SET submission_id = 991416, submission_review_id = pg_temp.self_sr(991416)
WHERE id = (SELECT pg_temp.self_ra(991309, pg_temp.p(7)));
SELECT pg_temp.due_is(pg_temp.self_due(991309, pg_temp.p(7)), pg_temp.t('-2 days +7 hours'),
  'moving back does not shorten the due date');

-- ---------------------------------------------------------------------------------------------
-- 9. One class's error does not stop the run. Three students pass their deadline: student 2 on
--    991301 (class 991261, processed first), student 16 on 991312 (class 991265, whose review
--    assignments a test trigger refuses) and student 17 on 991313 (class 991266, processed after
--    it). The trigger raises the SQLSTATE in srsync_test.errcode.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.submissions (id, assignment_id, class_id, profile_id, run_attempt, run_number, is_active, ordinal,
                                sha, repository, submitted_via, ingestion_pending, created_at)
VALUES
  (991421, 991301, 991261, pg_temp.p(2), 1, 1, true, 1, 'srsync-421', 'org/r2', 'git', false, pg_temp.t('-3 days')),
  (991422, 991312, 991265, pg_temp.p(16), 1, 1, true, 1, 'srsync-422', 'org/r16', 'git', false, pg_temp.t('-3 days')),
  (991423, 991313, 991266, pg_temp.p(17), 1, 1, true, 1, 'srsync-423', 'org/r17', 'git', false, pg_temp.t('-3 days'));

-- The failing class's statement has to write the submission review before it fails, so the
-- failure must undo that row too.
DELETE FROM public.submission_reviews WHERE id = (SELECT pg_temp.self_sr(991422));

CREATE FUNCTION public.srsync_test_refuse_class() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.class_id = 991265 THEN
    RAISE EXCEPTION 'injected by tests/sql/self-review-due-date-sync.sql'
      USING ERRCODE = current_setting('srsync_test.errcode');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER srsync_test_refuse_class BEFORE INSERT ON public.review_assignments
  FOR EACH ROW EXECUTE FUNCTION public.srsync_test_refuse_class();

-- A cancel is not swallowed: query_canceled (what a statement_timeout or pg_cancel_backend raises)
-- in one class still stops the whole run.
DO $$
DECLARE
  v_stopped boolean := false;
BEGIN
  PERFORM set_config('srsync_test.errcode', '57014', true);
  BEGIN
    PERFORM public.check_assignment_deadlines_passed();
  EXCEPTION WHEN query_canceled THEN
    v_stopped := true;
  END;
  PERFORM pg_temp.ok(v_stopped, 'a cancel inside one class stops the whole run');
END $$;

-- Any other error: the class's writes are undone, the run goes on, and nothing is raised.
SELECT set_config('srsync_test.errcode', 'P0001', true);
SELECT public.check_assignment_deadlines_passed();
DO $$
BEGIN
  PERFORM pg_temp.due_is(pg_temp.self_due(991301, pg_temp.p(2)), pg_temp.t('-2 days +2 hours'),
    'a class processed before the failing one keeps its self-review');
  PERFORM pg_temp.ok(pg_temp.self_count(991312, pg_temp.p(16)) = 0, 'the failing class gets no self-review');
  PERFORM pg_temp.ok(pg_temp.self_sr(991422) IS NULL,
    'the failing class''s submission review is undone with its review assignment');
  PERFORM pg_temp.due_is(pg_temp.self_due(991313, pg_temp.p(17)), pg_temp.t('-2 days +2 hours'),
    'a class processed after the failing one still gets its self-review');
END $$;

-- A lock timeout in one class is not special: nothing in the run relies on it aborting.
SELECT set_config('srsync_test.errcode', '55P03', true);
SELECT public.check_assignment_deadlines_passed();
SELECT pg_temp.ok(pg_temp.self_count(991312, pg_temp.p(16)) = 0,
  'a lock timeout in one class skips that class and the run completes');

DROP TRIGGER srsync_test_refuse_class ON public.review_assignments;
DROP FUNCTION public.srsync_test_refuse_class();

-- ---------------------------------------------------------------------------------------------
-- 10. The daily repo analytics refresh, called with chosen run times. Class 991264 has a GitHub
--     org. 991314: analytics on, due 2031-03-12 04:00Z. 991315: analytics off. 991316: analytics
--     on, due 2031-03-09 23:00Z, a UTC day before both test days. The run times are in 2031, so no
--     real assignment is eligible and the test's claim is later than any the database holds.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.repositories (id, class_id, assignment_id, profile_id, repository, is_github_ready)
VALUES (991601, 991264, 991314, pg_temp.p(15), 'srsync-org/a14', true),
       (991602, 991264, 991315, pg_temp.p(15), 'srsync-org/a15', true),
       (991603, 991264, 991316, pg_temp.p(15), 'srsync-org/a16', true);

-- Bulk refresh messages (one per 20 repositories) queued for an assignment.
CREATE FUNCTION pg_temp.analytics_queued(p_assignment bigint) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM pgmq.q_async_calls_low_priority q
  WHERE q.message ->> 'method' = 'fetch_repo_analytics'
    AND (q.message -> 'args' ->> 'assignment_id')::bigint = p_assignment
$$;
CREATE FUNCTION pg_temp.refresh_claim() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT value ->> 'last_run_on' FROM public.system_settings WHERE key = 'repo_analytics_daily_refresh'
$$;

-- Start with no claim row: the first claim recreates it.
DELETE FROM public.system_settings WHERE key = 'repo_analytics_daily_refresh';

DO $$
DECLARE
  v integer;
  v_day2 integer;
BEGIN
  v := public._enqueue_daily_repo_analytics_refresh('2031-03-10T01:59:59Z');
  PERFORM pg_temp.ok(v IS NULL AND pg_temp.analytics_queued(991314) = 0 AND pg_temp.refresh_claim() IS NULL,
    'before 02:00 UTC the refresh does nothing');

  -- The 02:00 run started 41 seconds late.
  v := public._enqueue_daily_repo_analytics_refresh('2031-03-10T02:00:41Z');
  PERFORM pg_temp.ok(v >= 1 AND pg_temp.analytics_queued(991314) = 1,
    'the first run from 02:00 UTC enqueues the refresh, though it started late');
  PERFORM pg_temp.ok(pg_temp.refresh_claim() = '2031-03-10', 'that run claimed the day');
  PERFORM pg_temp.ok(pg_temp.analytics_queued(991315) = 0, 'an assignment with analytics off is not refreshed');
  PERFORM pg_temp.ok(pg_temp.analytics_queued(991316) = 0, 'an assignment due before the UTC day is not refreshed');

  v := public._enqueue_daily_repo_analytics_refresh('2031-03-10T02:01:00Z');
  PERFORM pg_temp.ok(v IS NULL, 'the next minute does nothing');
  v := public._enqueue_daily_repo_analytics_refresh('2031-03-10T23:59:59Z');
  PERFORM pg_temp.ok(v IS NULL AND pg_temp.analytics_queued(991314) = 1, 'nor does any later run that day');

  -- The next day, the runs from 02:00 to 02:06 never happened.
  v := public._enqueue_daily_repo_analytics_refresh('2031-03-11T01:30:00Z');
  PERFORM pg_temp.ok(v IS NULL AND pg_temp.analytics_queued(991314) = 1, 'the next day, nothing before 02:00 UTC');
  v_day2 := public._enqueue_daily_repo_analytics_refresh('2031-03-11T02:07:00Z');
  PERFORM pg_temp.ok(v_day2 >= 1 AND pg_temp.analytics_queued(991314) = 2,
    'the first run after 02:00 UTC refreshes again, though the 02:00 run was missed');
  v := public._enqueue_daily_repo_analytics_refresh('2031-03-11T02:08:00Z');
  PERFORM pg_temp.ok(v IS NULL AND pg_temp.analytics_queued(991314) = 2, 'and only once that day');
  PERFORM pg_temp.ok(pg_temp.analytics_queued(991315) = 0 AND pg_temp.analytics_queued(991316) = 0,
    'the ineligible assignments are still not refreshed');
  PERFORM pg_temp.ok(
    (SELECT value ->> 'last_run_on' = '2031-03-11'
            AND (value ->> 'ran_at')::timestamptz = '2031-03-11T02:07:00Z'
            AND (value ->> 'assignments_enqueued')::int = v_day2
            AND (value ->> 'assignments_failed')::int = 0
     FROM public.system_settings WHERE key = 'repo_analytics_daily_refresh'),
    'the claim row records the day''s run');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 11. The next run retries the failed class (student 16), and a failing daily refresh does not undo
--     it. The refresh is replaced, inside a savepoint, by one that counts calls made with the run's
--     now() (a sequence, which a rollback does not reset) and then fails.
-- ---------------------------------------------------------------------------------------------
CREATE TEMP SEQUENCE srsync_refresh_calls;
SAVEPOINT refresh_fails;
CREATE OR REPLACE FUNCTION public._enqueue_daily_repo_analytics_refresh(p_now timestamptz)
RETURNS integer LANGUAGE plpgsql AS $$
BEGIN
  IF p_now = now() THEN
    PERFORM nextval('pg_temp.srsync_refresh_calls');
  END IF;
  RAISE EXCEPTION 'injected by tests/sql/self-review-due-date-sync.sql: the daily refresh fails';
END $$;

SELECT public.check_assignment_deadlines_passed();
DO $$
BEGIN
  PERFORM pg_temp.due_is(pg_temp.self_due(991312, pg_temp.p(16)), pg_temp.t('-2 days +2 hours'),
    'the next run gives the failed class its self-review');
  PERFORM pg_temp.ok(pg_temp.self_sr(991422) IS NOT NULL, 'and its submission review');
  PERFORM pg_temp.ok((SELECT last_value = 1 AND is_called FROM srsync_refresh_calls),
    'the run called the daily refresh once, with now(), and its failure did not undo the self-review');
END $$;
ROLLBACK TO SAVEPOINT refresh_fails;

-- ---------------------------------------------------------------------------------------------
-- 12. Every class fails: the run raises, so pg_cron records it as failed. A statement trigger
--     refuses every INSERT into review_assignments, so every class the run tries fails, whatever
--     other classes the database holds. Section 10 claimed a day in 2031, so the real daily refresh
--     does nothing in these runs.
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.ok(pg_temp.refresh_claim() = '2031-03-11', 'precondition: the daily refresh has nothing to do');

CREATE FUNCTION public.srsync_test_refuse_all() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'injected by tests/sql/self-review-due-date-sync.sql: every class fails'
    USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER srsync_test_refuse_all BEFORE INSERT ON public.review_assignments
  FOR EACH STATEMENT EXECUTE FUNCTION public.srsync_test_refuse_all();

DO $$
DECLARE
  v_state text;
  v_message text;
BEGIN
  BEGIN
    PERFORM public.check_assignment_deadlines_passed();
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT;
  END;
  PERFORM pg_temp.ok(
    v_state = 'P0001'
    AND v_message LIKE 'check_assignment_deadlines_passed: all % classes failed; the last, class %: injected by %',
    format('a run in which every class fails raises the last class''s error (got %s: %s)', v_state, v_message));
END $$;

-- The one run a day in which the daily refresh does its work does not raise, so the refresh is not
-- held up by classes that fail.
SAVEPOINT refresh_works;
CREATE OR REPLACE FUNCTION public._enqueue_daily_repo_analytics_refresh(p_now timestamptz)
RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
DO $$
DECLARE
  v_raised boolean := false;
BEGIN
  BEGIN
    PERFORM public.check_assignment_deadlines_passed();
  EXCEPTION WHEN OTHERS THEN
    v_raised := true;
  END;
  PERFORM pg_temp.ok(NOT v_raised, 'a run whose daily refresh did its work does not raise, though every class failed');
END $$;
ROLLBACK TO SAVEPOINT refresh_works;

DROP TRIGGER srsync_test_refuse_all ON public.review_assignments;
DROP FUNCTION public.srsync_test_refuse_all();

\echo 'self-review-due-date-sync: all checks passed'
ROLLBACK;
