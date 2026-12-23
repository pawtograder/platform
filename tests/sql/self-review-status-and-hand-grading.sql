-- 20261223190000_self_review_status_and_hand_grading.sql:
--   get_self_review_status_for_assignment, the per-student self-review status behind Assignment
--   Home's "Self Review" column (#1052); release_/unrelease_grading_reviews_if_self_review_matches
--   and check_self_review_filter_for_submissions, the all-or-nothing bulk release under a Self
--   Review filter (#1052); get_assignment_ids_with_hand_grading, which decides
--   where students see "manual grading pending" (#1201); and get_assignments_for_student_dashboard's
--   new grader_run_failed column (#1201).
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/self-review-status-and-hand-grading.sql
-- Everything runs in one transaction and is rolled back. Prints "self-review-status-and-hand-grading:
-- all checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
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

-- Auth user ids end in 1xx, private profiles in 2xx, public profiles in 3xx.
CREATE FUNCTION pg_temp.u(p_n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000001052' || lpad((100 + p_n)::text, 3, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(p_n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-000001052' || lpad((200 + p_n)::text, 3, '0'))::uuid
$$;

-- status for a student on an assignment, or 'absent' when the RPC has no entry for them.
CREATE FUNCTION pg_temp.status_of(p_assignment bigint, p_student uuid) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(public.get_self_review_status_for_assignment(p_assignment) ->> p_student::text, 'absent')
$$;
CREATE FUNCTION pg_temp.status_count(p_assignment bigint) RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM jsonb_object_keys(public.get_self_review_status_for_assignment(p_assignment))
$$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(int) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.p(int) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.status_of(bigint, uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.status_count(bigint) TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures. Class 991052: instructor 1, grader 2, students 3-7. Class 991053: instructor 8.
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'srstatus-' || n || '@example.test' FROM generate_series(1, 8) n;

INSERT INTO public.classes (id, name, slug) VALUES
  (991052, 'Self review status', 'srstatus-991052'),
  (991053, 'Other class', 'srstatus-991053');

INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), CASE WHEN n = 8 THEN 991053 ELSE 991052 END, true, 'Person ' || n
FROM generate_series(1, 8) n
UNION ALL
SELECT ('00000000-0000-4000-8000-000001052' || lpad((300 + n)::text, 3, '0'))::uuid,
       CASE WHEN n = 8 THEN 991053 ELSE 991052 END, false, 'Pseudonym ' || n
FROM generate_series(1, 8) n;

INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u(n),
       CASE WHEN n = 8 THEN 991053 ELSE 991052 END,
       (CASE WHEN n IN (1, 8) THEN 'instructor' WHEN n = 2 THEN 'grader' ELSE 'student' END)::public.app_role,
       pg_temp.p(n),
       ('00000000-0000-4000-8000-000001052' || lpad((300 + n)::text, 3, '0'))::uuid
FROM generate_series(1, 8) n;

INSERT INTO public.assignment_self_review_settings (id, class_id, enabled, deadline_offset, allow_early)
VALUES (991052, 991052, true, 2, true), (991053, 991052, true, 2, true), (991054, 991052, false, 2, true);

-- 991052: individual. 991053: groups. 991054: no self-review rubric.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config,
  self_review_setting_id, total_points, autograder_points)
VALUES
  (991052, 991052, 'Individual', 'srstatus-ind', now() - interval '3 days', now() - interval '10 days', 'individual', 991052, 100, 50),
  (991053, 991052, 'Groups', 'srstatus-grp', now() - interval '3 days', now() - interval '10 days', 'groups', 991053, 100, 50),
  (991054, 991052, 'No self review', 'srstatus-none', now() - interval '3 days', now() - interval '10 days', 'individual', 991054, 100, 50);
UPDATE public.assignments SET self_review_rubric_id = NULL WHERE id = 991054;

INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (991053, 'G', 991052, 991053);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (991053, pg_temp.p(3), 991052, 991053, pg_temp.p(1)),
       (991053, pg_temp.p(4), 991052, 991053, pg_temp.p(1));

-- Individual submissions: 3, 4, 5, 6 active; 5 also has an older, inactive one.
INSERT INTO public.submissions (id, assignment_id, class_id, profile_id, run_attempt, run_number, is_active, ordinal, sha, repository)
VALUES
  (991050, 991052, 991052, pg_temp.p(5), 1, 1, false, 1, 'a0', 'org/r5'),
  (991053, 991052, 991052, pg_temp.p(3), 1, 1, true, 1, 'a3', 'org/r3'),
  (991054, 991052, 991052, pg_temp.p(4), 1, 1, true, 1, 'a4', 'org/r4'),
  (991055, 991052, 991052, pg_temp.p(5), 1, 2, true, 2, 'a5', 'org/r5'),
  (991056, 991052, 991052, pg_temp.p(6), 1, 1, true, 1, 'a6', 'org/r6');
UPDATE public.submissions SET is_active = false WHERE id = 991050;
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, run_attempt, run_number, is_active, ordinal, sha, repository)
VALUES (991059, 991053, 991052, 991053, 1, 1, true, 1, 'g1', 'org/g');

-- One self-review submission review per submission, as auto_assign_self_reviews creates it. The
-- submission insert hook may already have made it.
INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
SELECT 0, false, 0, 991052, s.id, 'Self Review', a.self_review_rubric_id
FROM public.submissions s
JOIN public.assignments a ON a.id = s.assignment_id
WHERE s.id IN (991050, 991053, 991054, 991055, 991056, 991059)
  AND NOT EXISTS (
    SELECT 1 FROM public.submission_reviews sr WHERE sr.submission_id = s.id AND sr.rubric_id = a.self_review_rubric_id
  );

CREATE FUNCTION pg_temp.self_sr(p_submission bigint) RETURNS bigint LANGUAGE sql AS $$
  SELECT sr.id FROM public.submission_reviews sr
  JOIN public.submissions s ON s.id = sr.submission_id
  JOIN public.assignments a ON a.id = s.assignment_id
  WHERE sr.submission_id = p_submission AND sr.rubric_id = a.self_review_rubric_id
  ORDER BY sr.id LIMIT 1
$$;

-- Student 3: completed. Student 4: not started, due tomorrow. Student 5: the active submission's
-- review is past due (Late) while an older, inactive one was completed. Student 6: started (the
-- matching submission review names them as grader), due tomorrow. Student 7: no submission.
INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id,
  rubric_id, class_id, due_date, completed_at, created_at)
SELECT v.assignee, v.sub, pg_temp.self_sr(v.sub), 991052, a.self_review_rubric_id, 991052, v.due, v.done, v.created
FROM public.assignments a,
  (VALUES
    (pg_temp.p(3), 991053::bigint, now() + interval '1 day', now() - interval '1 hour', now() - interval '2 days'),
    (pg_temp.p(4), 991054::bigint, now() + interval '1 day', NULL::timestamptz, now() - interval '2 days'),
    (pg_temp.p(5), 991050::bigint, now() + interval '1 day', now() - interval '5 days', now() - interval '6 days'),
    (pg_temp.p(5), 991055::bigint, now() - interval '1 hour', NULL::timestamptz, now() - interval '2 days'),
    (pg_temp.p(6), 991056::bigint, now() + interval '1 day', NULL::timestamptz, now() - interval '2 days')
  ) AS v(assignee, sub, due, done, created)
WHERE a.id = 991052;
UPDATE public.submission_reviews SET grader = pg_temp.p(6) WHERE id = pg_temp.self_sr(991056);

-- A grading-review assignment must never show up as a self-review, even one naming a student.
INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id,
  rubric_id, class_id, due_date)
SELECT pg_temp.p(7), 991054, s.grading_review_id, 991052, a.grading_rubric_id, 991052, now() + interval '1 day'
FROM public.assignments a, public.submissions s WHERE a.id = 991052 AND s.id = 991054;
SELECT pg_temp.ok((SELECT grading_review_id IS NOT NULL FROM public.submissions WHERE id = 991054),
  'precondition: the submission insert hook created a grading review');

-- Group: both members share one self-review submission review, each with their own assignment.
INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id,
  rubric_id, class_id, due_date)
SELECT m, 991059, pg_temp.self_sr(991059), 991053, a.self_review_rubric_id, 991052, now() + interval '1 day'
FROM public.assignments a, unnest(ARRAY[pg_temp.p(3), pg_temp.p(4)]) m
WHERE a.id = 991053;

-- ---------------------------------------------------------------------------------------------
-- Staff read every student's status.
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  PERFORM pg_temp.ok(pg_temp.status_of(991052, pg_temp.p(3)) = 'Completed', 'completed self-review reads Completed');
  PERFORM pg_temp.ok(pg_temp.status_of(991052, pg_temp.p(4)) = 'Pending', 'untouched self-review before its due date reads Pending');
  PERFORM pg_temp.ok(pg_temp.status_of(991052, pg_temp.p(5)) = 'Late',
    'past-due self-review on the active submission reads Late, not the older completed one');
  PERFORM pg_temp.ok(pg_temp.status_of(991052, pg_temp.p(6)) = 'In Progress', 'started self-review reads In Progress');
  PERFORM pg_temp.ok(pg_temp.status_of(991052, pg_temp.p(7)) = 'absent',
    'a student with no self-review (only a grading review assignment) gets no row');
  PERFORM pg_temp.ok(pg_temp.status_count(991052) = 4, 'one entry per student with a self-review');
  PERFORM pg_temp.ok(
    (SELECT bool_and(jsonb_typeof(v) = 'string')
       FROM jsonb_each(public.get_self_review_status_for_assignment(991052)) e(k, v)),
    'each entry is only a status string: no ids, due dates or completion times');
  PERFORM pg_temp.ok(pg_temp.status_of(991053, pg_temp.p(3)) = 'Pending', 'group member 3 Pending before completion');
  PERFORM pg_temp.ok(pg_temp.status_of(991053, pg_temp.p(4)) = 'Pending', 'group member 4 Pending before completion');
  PERFORM pg_temp.ok(public.get_self_review_status_for_assignment(991054) = '{}'::jsonb,
    'an assignment without a self-review rubric returns an empty object');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------------------------
-- Filtered bulk release: one call checks every member of the selected submissions against the
-- Self Review filter and releases all or nothing. Statuses now: 991053 (student 3) Completed,
-- 991054 (4) Pending, 991055 (5) Late, 991056 (6) In Progress; group submission 991059 has
-- members 3 and 4, both Pending.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.grading_released(p_submission bigint) RETURNS boolean LANGUAGE sql AS $$
  SELECT sr.released FROM public.submission_reviews sr JOIN public.submissions s ON s.grading_review_id = sr.id
  WHERE s.id = p_submission
$$;
GRANT EXECUTE ON FUNCTION pg_temp.grading_released(bigint) TO authenticated, anon;

SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
DECLARE v jsonb;
BEGIN
  PERFORM pg_temp.ok(NOT pg_temp.grading_released(991053) AND NOT pg_temp.grading_released(991054)
    AND NOT pg_temp.grading_released(991059), 'precondition: no grading review is released');

  v := public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991053, 991054]::bigint[], ARRAY['Pending']);
  PERFORM pg_temp.ok(v = jsonb_build_object('affected', 0, 'mismatches', jsonb_build_array(
      jsonb_build_object('submission_id', 991053, 'student_profile_id', pg_temp.p(3), 'status', 'Completed'))),
    'one selected student outside the filter blocks the whole release and is named');
  PERFORM pg_temp.ok(NOT pg_temp.grading_released(991053) AND NOT pg_temp.grading_released(991054),
    'all or nothing: the matching submission was not released either');

  v := public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY['Pending', 'Late']);
  PERFORM pg_temp.ok(v = '{"affected": 1, "mismatches": []}'::jsonb AND pg_temp.grading_released(991054),
    'every member matches: the existing release runs and its row count comes back');
  v := public.unrelease_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY['Pending']);
  PERFORM pg_temp.ok(v = '{"affected": 1, "mismatches": []}'::jsonb AND NOT pg_temp.grading_released(991054),
    'unrelease follows the same rule');

  v := public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY['Not assigned']);
  PERFORM pg_temp.ok(v -> 'mismatches' -> 0 ->> 'status' = 'Pending' AND NOT pg_temp.grading_released(991054),
    'a student with a self-review does not pass a Not assigned filter');

  v := public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991050, 991059, -1]::bigint[], ARRAY['Pending']);
  PERFORM pg_temp.ok(v = '{"affected": 0, "mismatches": []}'::jsonb,
    'an inactive submission, another assignment''s submission and an unknown id are ignored, as the release ignores them');
END $$;
RESET ROLE;

-- The student completes their self-review after the grader's page last loaded: the call sees it.
UPDATE public.review_assignments SET completed_at = now(), completed_by = pg_temp.p(4)
WHERE assignee_profile_id = pg_temp.p(4) AND submission_id = 991054;
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
DECLARE v jsonb;
BEGIN
  v := public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY['Pending']);
  PERFORM pg_temp.ok(v -> 'mismatches' -> 0 ->> 'status' = 'Completed' AND NOT pg_temp.grading_released(991054),
    'a status that changed before the call blocks the release');
END $$;
RESET ROLE;
UPDATE public.review_assignments SET completed_at = NULL, completed_by = NULL
WHERE assignee_profile_id = pg_temp.p(4) AND submission_id = 991054;

-- Group: member 3 starts the shared self-review (In Progress), member 4 has not (Pending).
UPDATE public.submission_reviews SET grader = pg_temp.p(3) WHERE id = pg_temp.self_sr(991059);
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
DECLARE v jsonb;
BEGIN
  PERFORM pg_temp.ok(pg_temp.status_of(991053, pg_temp.p(3)) = 'In Progress' AND pg_temp.status_of(991053, pg_temp.p(4)) = 'Pending',
    'precondition: the group members read differently');
  v := public.release_grading_reviews_if_self_review_matches(991053, ARRAY[991059]::bigint[], ARRAY['In Progress']);
  PERFORM pg_temp.ok(v = jsonb_build_object('affected', 0, 'mismatches', jsonb_build_array(
      jsonb_build_object('submission_id', 991059, 'student_profile_id', pg_temp.p(4), 'status', 'Pending'))),
    'a partner outside the filter blocks the group release and is named');
  PERFORM pg_temp.ok(NOT pg_temp.grading_released(991059), 'the group grade was not released');
  v := public.release_grading_reviews_if_self_review_matches(991053, ARRAY[991059]::bigint[], ARRAY['In Progress', 'Pending']);
  PERFORM pg_temp.ok(v = '{"affected": 1, "mismatches": []}'::jsonb AND pg_temp.grading_released(991059),
    'with both statuses in the filter the group release goes ahead');
  v := public.unrelease_grading_reviews_if_self_review_matches(991053, ARRAY[991059]::bigint[], ARRAY['In Progress']);
  PERFORM pg_temp.ok(v -> 'mismatches' -> 0 ->> 'student_profile_id' = pg_temp.p(4)::text AND pg_temp.grading_released(991059),
    'a partner outside the filter blocks the group unrelease too');
  PERFORM public.unrelease_grading_reviews_for_submissions(991053, ARRAY[991059]::bigint[]);
END $$;
RESET ROLE;
UPDATE public.submission_reviews SET grader = NULL WHERE id = pg_temp.self_sr(991059);

-- A dropped group member is not on Assignment Home and does not block.
UPDATE public.user_roles SET disabled = true WHERE private_profile_id = pg_temp.p(4);
UPDATE public.submission_reviews SET grader = pg_temp.p(3) WHERE id = pg_temp.self_sr(991059);
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  public.release_grading_reviews_if_self_review_matches(991053, ARRAY[991059]::bigint[], ARRAY['In Progress'])
    = '{"affected": 1, "mismatches": []}'::jsonb,
  'a disabled member is not checked');
SELECT public.unrelease_grading_reviews_for_submissions(991053, ARRAY[991059]::bigint[]);
RESET ROLE;
UPDATE public.user_roles SET disabled = false WHERE private_profile_id = pg_temp.p(4);
UPDATE public.submission_reviews SET grader = NULL WHERE id = pg_temp.self_sr(991059);

-- The check reports which submissions it verified, and only those can be released: inactive ones,
-- other classes' and memberless ones are left out.
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  public.check_self_review_filter_for_submissions(991052, ARRAY[991053, 991054, 991050, 991059]::bigint[],
    ARRAY['Completed', 'Pending'])
    = '{"submission_ids": [991053, 991054], "mismatches": []}'::jsonb,
  'the check names the submissions it verified: active ones of this assignment');
RESET ROLE;

-- A dropped individual submitter, and a group whose members are all dropped, have no current
-- members: their submissions are not verified, so they are not released.
UPDATE public.user_roles SET disabled = true WHERE private_profile_id IN (pg_temp.p(3), pg_temp.p(4));
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  public.release_grading_reviews_if_self_review_matches(991053, ARRAY[991059]::bigint[], ARRAY['Pending'])
    = '{"affected": 0, "mismatches": []}'::jsonb AND NOT pg_temp.grading_released(991059),
  'a group submission with no current members is skipped, not released unchecked');
SELECT pg_temp.ok(
  public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991053]::bigint[], ARRAY['Completed'])
    = '{"affected": 0, "mismatches": []}'::jsonb AND NOT pg_temp.grading_released(991053),
  'a dropped individual submitter''s submission is skipped');
RESET ROLE;
UPDATE public.user_roles SET disabled = false WHERE private_profile_id IN (pg_temp.p(3), pg_temp.p(4));

-- Bad filters, a disabled setting and callers without access release nothing.
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[''Done''])',
  '22023', 'an unknown status is refused');
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[]::text[])',
  '22023', 'an empty filter is refused');
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[NULL]::text[])',
  '22023', 'a null status is refused');
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991054, ARRAY[991054]::bigint[], ARRAY[''Pending''])',
  '55000', 'an assignment without a self-review rubric is refused');
RESET ROLE;
UPDATE public.assignment_self_review_settings SET enabled = false WHERE id = 991052;
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[''Pending''])',
  '55000', 'a disabled self-review setting is refused');
SELECT pg_temp.expect_state(
  'SELECT public.unrelease_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[''Pending''])',
  '55000', 'a disabled self-review setting is refused for unrelease');
RESET ROLE;
UPDATE public.assignment_self_review_settings SET enabled = true WHERE id = 991052;

SELECT pg_temp.as_user(pg_temp.u(3));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991053]::bigint[], ARRAY[''Completed''])',
  '42501', 'a student cannot release, even their own submission under a matching filter');
SELECT pg_temp.expect_state(
  'SELECT public.check_self_review_filter_for_submissions(991052, ARRAY[991054]::bigint[], ARRAY[''Pending''])',
  '42501', 'a student cannot call the check directly');
RESET ROLE;
SELECT pg_temp.as_user(pg_temp.u(8));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[''Pending''])',
  '42501', 'an instructor of another class is refused');
RESET ROLE;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
SET LOCAL ROLE anon;
SELECT pg_temp.expect_state(
  'SELECT public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991054]::bigint[], ARRAY[''Pending''])',
  '42501', 'anon cannot execute the release');
SELECT pg_temp.expect_state('SELECT public.self_review_statuses(991052, 1)', '42501',
  'the shared status calculation is not callable by clients');
RESET ROLE;
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state('SELECT public.self_review_statuses(991052, 1)', '42501',
  'the shared status calculation is not callable by staff either; it has no guard of its own');
RESET ROLE;
SELECT pg_temp.ok(NOT pg_temp.grading_released(991053) AND NOT pg_temp.grading_released(991054)
  AND NOT pg_temp.grading_released(991059), 'after every refused call nothing is released');

-- Graders without manage_review_assignments cannot read other people's review_assignments rows,
-- but still see the column's data.
SELECT pg_temp.as_user(pg_temp.u(2));
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.review_assignments WHERE assignment_id = 991052) = 0,
    'precondition: a default grader cannot read the review_assignments rows directly');
  PERFORM pg_temp.ok(pg_temp.status_count(991052) = 4,
    'a grader reads every student''s self-review status (an intended maintainer decision)');
END $$;
RESET ROLE;

-- Group: one member completes the shared self-review; both members' rows read Completed.
UPDATE public.submission_reviews SET completed_at = now(), completed_by = pg_temp.p(3)
WHERE id = pg_temp.self_sr(991059);

SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  PERFORM pg_temp.ok(pg_temp.status_of(991053, pg_temp.p(3)) = 'Completed', 'group member who completed reads Completed');
  PERFORM pg_temp.ok(pg_temp.status_of(991053, pg_temp.p(4)) = 'Completed',
    'the other group member reads Completed once the shared self-review is done');
END $$;
RESET ROLE;

-- Turning the self-review setting off empties the result, even with review assignments in place.
UPDATE public.assignment_self_review_settings SET enabled = false WHERE id = 991052;
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  PERFORM pg_temp.ok(public.get_self_review_status_for_assignment(991052) = '{}'::jsonb,
    'a disabled self-review setting returns an empty object');
END $$;
RESET ROLE;
UPDATE public.assignment_self_review_settings SET enabled = true WHERE id = 991052;

-- ---------------------------------------------------------------------------------------------
-- Everyone else is refused.
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.as_user(pg_temp.u(3));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state('SELECT * FROM public.get_self_review_status_for_assignment(991052)', '42501',
  'a student is refused');
RESET ROLE;

SELECT pg_temp.as_user(pg_temp.u(8));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state('SELECT * FROM public.get_self_review_status_for_assignment(991052)', '42501',
  'an instructor of another class is refused');
SELECT pg_temp.expect_state('SELECT * FROM public.get_self_review_status_for_assignment(-1)', '42501',
  'an unknown assignment is refused, not reported empty');
RESET ROLE;

DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
SET LOCAL ROLE anon;
SELECT pg_temp.expect_state('SELECT * FROM public.get_self_review_status_for_assignment(991052)', '42501',
  'anon cannot execute the function');
RESET ROLE;

-- ---------------------------------------------------------------------------------------------
-- A roster larger than PostgREST's max_rows (1000) comes back whole: the RPC returns one value.
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid, 991052, true, 'Roster ' || n
FROM generate_series(1, 1100) n;
INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, assignment_id,
  rubric_id, class_id, due_date)
SELECT ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid, 991054, pg_temp.self_sr(991054), 991052,
       a.self_review_rubric_id, 991052, now() + interval '1 day'
FROM public.assignments a, generate_series(1, 1100) n
WHERE a.id = 991052;

SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(pg_temp.status_count(991052) = 1104, 'all 1,104 statuses come back in one value');
RESET ROLE;

-- ---------------------------------------------------------------------------------------------
-- get_assignment_ids_with_hand_grading: a grading rubric with a criterion that has a check.
-- ---------------------------------------------------------------------------------------------
-- 991053 gets a penalty-only criterion with a check, on an assignment whose points are all
-- autograder points: it still has hand grading. 991052 gets a criterion with no check: it does
-- not. 991055 is unreleased with a deduct-from-total criterion: staff see it, students do not.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config,
  self_review_setting_id, total_points, autograder_points)
VALUES (991055, 991052, 'Unreleased', 'srstatus-unreleased', now() + interval '9 days', now() + interval '3 days',
  'individual', 991054, 100, 50);
UPDATE public.assignments SET autograder_points = 100 WHERE id = 991053;

INSERT INTO public.rubric_parts (id, class_id, rubric_id, name, ordinal, assignment_id)
SELECT 991050 + (a.id - 991052), 991052, a.grading_rubric_id, 'Part', 0, a.id
FROM public.assignments a WHERE a.id IN (991052, 991053, 991055);
INSERT INTO public.rubric_criteria (id, class_id, rubric_id, rubric_part_id, assignment_id, name, ordinal,
  total_points, is_additive, is_deduction_only)
SELECT 991050 + (a.id - 991052), 991052, a.grading_rubric_id, 991050 + (a.id - 991052), a.id, 'Criterion', 0, 10,
       false, a.id = 991053
FROM public.assignments a WHERE a.id IN (991052, 991053, 991055);
INSERT INTO public.rubric_checks (class_id, rubric_id, rubric_criteria_id, assignment_id, name, ordinal, points,
  is_annotation, is_required)
SELECT 991052, a.grading_rubric_id, 991050 + (a.id - 991052), a.id, 'Check', 0, 5, false, false
FROM public.assignments a WHERE a.id IN (991053, 991055);

SELECT pg_temp.as_user(pg_temp.u(3));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(public.get_assignment_ids_with_hand_grading(991052) = ARRAY[991053]::bigint[],
  'a student sees hand grading on the released penalty-only assignment only');
RESET ROLE;

SELECT pg_temp.as_user(pg_temp.u(2));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(public.get_assignment_ids_with_hand_grading(991052) = ARRAY[991053, 991055]::bigint[],
  'staff also see the unreleased assignment');
RESET ROLE;

SELECT pg_temp.as_user(pg_temp.u(8));
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_state('SELECT public.get_assignment_ids_with_hand_grading(991052)', '42501',
  'a member of another class is refused');
RESET ROLE;

DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
SET LOCAL ROLE anon;
SELECT pg_temp.expect_state('SELECT public.get_assignment_ids_with_hand_grading(991052)', '42501',
  'anon cannot execute it');
RESET ROLE;

-- ---------------------------------------------------------------------------------------------
-- get_assignments_for_student_dashboard returns grader_run_failed, a boolean, never the errors
-- payload itself, so the Assignments tab can tell a failed run's placeholder 0/100 from a real
-- score with the same rule as the Grade tab.
-- ---------------------------------------------------------------------------------------------
-- The shared cases. tests/unit/graderRunFailedRule.test.ts reads this JSON block from this file
-- and checks graderResultIndicatesFailure (the Grade tab's rule) against the same list, so the
-- SQL and TypeScript rules are tested on identical inputs. Keep the markers.
CREATE TEMP TABLE grader_run_failed_cases AS SELECT
-- BEGIN grader-run-failed cases
$cases$
[
  {"name": "no errors (json null)", "errors": null, "failed": false},
  {"name": "a failure message", "errors": {"error": "The autograder did not finish."}, "failed": true},
  {"name": "the preserved-result warning", "errors": {"is_warning": true, "user_visible_message": "kept"}, "failed": false},
  {"name": "warning marker false", "errors": {"is_warning": false}, "failed": true},
  {"name": "warning marker as a string", "errors": {"is_warning": "true"}, "failed": true},
  {"name": "warning marker as a number", "errors": {"is_warning": 1}, "failed": true},
  {"name": "a warning inside an array", "errors": [{"is_warning": true}], "failed": true},
  {"name": "an empty object", "errors": {}, "failed": true},
  {"name": "an empty string", "errors": "", "failed": true},
  {"name": "false", "errors": false, "failed": true},
  {"name": "zero", "errors": 0, "failed": true}
]
$cases$
-- END grader-run-failed cases
::jsonb AS cases;

DO $$
DECLARE
  c jsonb;
BEGIN
  FOR c IN SELECT jsonb_array_elements(t.cases) FROM grader_run_failed_cases t LOOP
    PERFORM pg_temp.ok(
      public._grader_result_errors_indicate_failure((c -> 'errors')::json) = (c ->> 'failed')::boolean,
      'grader run failed rule: ' || (c ->> 'name'));
  END LOOP;
  PERFORM pg_temp.ok(public._grader_result_errors_indicate_failure(NULL) = false,
    'grader run failed rule: SQL NULL errors');
END $$;

SELECT pg_temp.ok(
  NOT has_function_privilege('authenticated', 'public._grader_result_errors_indicate_failure(json)', 'execute')
  AND NOT has_function_privilege('anon', 'public._grader_result_errors_indicate_failure(json)', 'execute'),
  'the rule helper is internal');

-- Student 3: the placeholder missingGraderResult.ts writes. Student 4: a preserved result whose
-- errors carry only the warning marker. Student 6: a result whose profile_id names someone else
-- (an inconsistent legacy row), with error details direct SELECT would not show student 6.
INSERT INTO public.grader_results (submission_id, class_id, score, max_score, lint_passed, lint_output,
  lint_output_format, profile_id, errors)
VALUES
  (991053, 991052, 0, 100, false, '', 'text', pg_temp.p(3), '{"error": "The autograder did not finish."}'),
  (991054, 991052, 25, 50, true, '', 'text', pg_temp.p(4), '{"is_warning": true, "user_visible_message": "kept"}'),
  (991056, 991052, 0, 100, false, '', 'text', pg_temp.p(5), '{"error": "srstatus-secret-detail"}');

SELECT pg_temp.as_user(pg_temp.u(3));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  (SELECT d.grader_run_failed AND d.grader_result_score = 0 AND d.grader_result_max_score = 100
     AND d.submission_is_active
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(3)) d WHERE d.id = 991052),
  'the dashboard flags the failed run behind its placeholder score');
SELECT pg_temp.ok(
  (SELECT d.grading_total_score IS NULL
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(3)) d WHERE d.id = 991052),
  'an unreleased grading review still yields no total');
RESET ROLE;

SELECT pg_temp.as_user(pg_temp.u(4));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  (SELECT d.grader_run_failed = false AND d.grader_result_score = 25
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(4)) d WHERE d.id = 991052),
  'the preserved-result warning is not a failure');
SELECT pg_temp.ok(
  (SELECT d.grader_run_failed = false
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(4)) d WHERE d.id = 991053),
  'no grader result, no failure');
RESET ROLE;

SELECT pg_temp.as_user(pg_temp.u(6));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  (SELECT count(*) FROM public.grader_results gr WHERE gr.submission_id = 991056) = 0,
  'precondition: direct SELECT withholds the mismatched result from student 6');
SELECT pg_temp.ok(
  (SELECT d.grader_run_failed
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(6)) d WHERE d.id = 991052),
  'the dashboard still flags the mismatched result as failed');
SELECT pg_temp.ok(
  (SELECT bool_and(to_jsonb(d)::text NOT LIKE '%srstatus-secret-detail%')
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(6)) d),
  'the dashboard returns none of the error details');
RESET ROLE;

UPDATE public.submission_reviews SET released = true
WHERE id = (SELECT grading_review_id FROM public.submissions WHERE id = 991053);

SELECT pg_temp.as_user(pg_temp.u(3));
SET LOCAL ROLE authenticated;
SELECT pg_temp.ok(
  (SELECT d.grading_total_score IS NOT NULL
   FROM public.get_assignments_for_student_dashboard(991052, pg_temp.p(3)) d WHERE d.id = 991052),
  'a released grading review yields its total');
RESET ROLE;

SELECT pg_temp.ok(
  NOT has_function_privilege('anon', 'public.get_assignments_for_student_dashboard(bigint, uuid)', 'execute')
  AND has_function_privilege('authenticated', 'public.get_assignments_for_student_dashboard(bigint, uuid)', 'execute')
  AND has_function_privilege('service_role', 'public.get_assignments_for_student_dashboard(bigint, uuid)', 'execute'),
  'the recreated dashboard RPC keeps its grants: authenticated and service_role, not anon');

-- ---------------------------------------------------------------------------------------------
-- Race: a submission that is inactive when the check runs and becomes active before the release
-- must not be released. To land a change inside that window, this replaces the shared status
-- function, which the check calls after choosing the submissions, with one that first activates
-- student 5's older submission 991050. Last in the file: the ROLLBACK below restores everything.
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.ok((SELECT grading_review_id IS NOT NULL FROM public.submissions WHERE id = 991050),
  'precondition: the inactive submission has a grading review');
CREATE OR REPLACE FUNCTION public.self_review_statuses(p_assignment_id bigint, p_self_review_rubric_id bigint)
RETURNS TABLE (student_profile_id uuid, status text)
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
BEGIN
  UPDATE public.submissions SET is_active = (id = 991050) WHERE id IN (991050, 991055);
  RETURN QUERY SELECT ra.assignee_profile_id, 'Pending'::text FROM public.review_assignments ra
    WHERE ra.assignment_id = p_assignment_id AND ra.rubric_id = p_self_review_rubric_id;
END $$;
SELECT pg_temp.as_user(pg_temp.u(1));
SET LOCAL ROLE authenticated;
DO $$
DECLARE v jsonb;
BEGIN
  v := public.release_grading_reviews_if_self_review_matches(991052, ARRAY[991050, 991054]::bigint[], ARRAY['Pending']);
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = 991050),
    'precondition: 991050 became active during the call');
  PERFORM pg_temp.ok(pg_temp.grading_released(991054), 'the verified submission is released');
  PERFORM pg_temp.ok(v = '{"affected": 1, "mismatches": []}'::jsonb
                     AND NOT (SELECT sr.released FROM public.submission_reviews sr
                                JOIN public.submissions s ON s.grading_review_id = sr.id WHERE s.id = 991050),
    'the submission activated after the check is not released unchecked');
END $$;
RESET ROLE;

\echo 'self-review-status-and-hand-grading: all checks passed'
ROLLBACK;
