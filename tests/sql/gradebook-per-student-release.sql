-- set_gradebook_column_students_released (20261223140000_gradebook_per_section_release.sql):
-- who may call it, which columns it accepts, what it writes, and what it enqueues.
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/gradebook-per-student-release.sql
-- Everything runs in one transaction and is rolled back.
\set QUIET on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- Class A has an instructor, a default grader, a "Gradebook TA" (a custom role with
-- manage_gradebook), and three students. Class B has its own instructor.
INSERT INTO public.classes (id, name, slug) VALUES
  (990801, 'Per-student release A', 'per-student-release-a-990801'),
  (990802, 'Per-student release B', 'per-student-release-b-990802');

-- u(n): auth user n. p(n): private profile n. q(n): public profile n.
CREATE FUNCTION pg_temp.u(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8000-0000009908' || lpad(n::text, 2, '0'))::uuid $$;
CREATE FUNCTION pg_temp.p(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8001-0000009908' || lpad(n::text, 2, '0'))::uuid $$;
CREATE FUNCTION pg_temp.q(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8002-0000009908' || lpad(n::text, 2, '0'))::uuid $$;

-- 1 instructor A, 2 grader A, 3 Gradebook TA A, 4 instructor B, 11-13 students A.
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'per-student-release-' || n || '@example.test' FROM unnest(ARRAY[1, 2, 3, 4, 11, 12, 13]) n;
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), CASE WHEN n = 4 THEN 990802 ELSE 990801 END, true, 'priv ' || n
FROM unnest(ARRAY[1, 2, 3, 4, 11, 12, 13]) n
UNION ALL
SELECT pg_temp.q(n), CASE WHEN n = 4 THEN 990802 ELSE 990801 END, false, 'pub ' || n
FROM unnest(ARRAY[1, 2, 3, 4, 11, 12, 13]) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u(n), CASE WHEN n = 4 THEN 990802 ELSE 990801 END,
       (CASE WHEN n IN (1, 4) THEN 'instructor' WHEN n IN (2, 3) THEN 'grader' ELSE 'student' END)::public.app_role,
       pg_temp.p(n), pg_temp.q(n)
FROM unnest(ARRAY[1, 2, 3, 4, 11, 12, 13]) n;

-- The Gradebook TA: a custom role holding manage_gradebook.
INSERT INTO public.class_roles (id, class_id, name) VALUES (990801, 990801, 'Gradebook TA');
INSERT INTO public.role_capabilities (role_id, capability) VALUES (990801, 'manage_gradebook');
UPDATE public.user_roles SET class_role_id = 990801 WHERE user_id = pg_temp.u(3) AND class_id = 990801;

-- 990801 normal column, 990802 calculated, 990803 staff-only, 990804 calculated with is_released.
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score)
SELECT 990801, 990801, gradebook_id, 'Lab 1', 'psr-lab-1', 10 FROM public.classes WHERE id = 990801;
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score, score_expression)
SELECT 990802, 990801, gradebook_id, 'Calc', 'psr-calc', 10, '10' FROM public.classes WHERE id = 990801;
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score, instructor_only)
SELECT 990803, 990801, gradebook_id, 'Staff only', 'psr-staff-only', 10, true FROM public.classes WHERE id = 990801;
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score, score_expression, dependencies)
SELECT 990804, 990801, gradebook_id, 'Lab 1 if released', 'psr-lab-1-if-released', 10,
       'case_when([is_released(gradebook_columns("psr-lab-1")), gradebook_columns("psr-lab-1"); true, 10])',
       '{"gradebook_columns": [990801]}'::jsonb
FROM public.classes WHERE id = 990801;

UPDATE public.gradebook_column_students SET score = 7
WHERE gradebook_column_id = 990801 AND is_private;

-- Helpers.
CREATE FUNCTION pg_temp.ok(p_cond boolean, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_cond IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAILED: %', p_what;
  END IF;
END $$;
CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
-- Calls the RPC and returns the SQLSTATE it raised, or '00000' when it succeeded.
CREATE FUNCTION pg_temp.call(p_column bigint, p_students uuid[], p_released boolean) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.set_gradebook_column_students_released(p_column, to_jsonb(p_students), p_released);
  RETURN '00000';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END $$;
CREATE FUNCTION pg_temp.released(p_column bigint, p_student int, p_private boolean) RETURNS boolean
LANGUAGE sql AS $$
  SELECT released FROM public.gradebook_column_students
  WHERE gradebook_column_id = p_column AND student_id = pg_temp.p(p_student) AND is_private = p_private
$$;
CREATE FUNCTION pg_temp.public_score(p_column bigint, p_student int) RETURNS numeric
LANGUAGE sql AS $$
  SELECT score FROM public.gradebook_column_students
  WHERE gradebook_column_id = p_column AND student_id = pg_temp.p(p_student) AND NOT is_private
$$;
-- Messages sent to the recalculation queue since pg_temp.mark_queue(), per student and row.
CREATE TEMP TABLE queue_mark (msg_id bigint);
CREATE FUNCTION pg_temp.mark_queue() RETURNS void LANGUAGE sql AS $$
  DELETE FROM queue_mark;
  INSERT INTO queue_mark SELECT COALESCE(max(msg_id), 0) FROM pgmq.q_gradebook_row_recalculate;
$$;
CREATE FUNCTION pg_temp.queued(p_student int, p_private boolean) RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM pgmq.q_gradebook_row_recalculate
  WHERE msg_id > (SELECT msg_id FROM queue_mark)
    AND message->>'student_id' = pg_temp.p(p_student)::text
    AND (message->>'is_private')::boolean = p_private
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated, anon;

SELECT pg_temp.ok(
  (SELECT count(*) FROM public.gradebook_column_students WHERE gradebook_column_id = 990801) = 6,
  'fixture: three students, a private and a public cell each'
);

-- anon has no EXECUTE at all.
SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM public.set_gradebook_column_students_released(990801, '[]'::jsonb, true);
  RAISE EXCEPTION 'FAILED: anon could call the RPC';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

-- A default grader, a student, and an instructor of another class are refused with 42501.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(2));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(11)], true) = '42501', 'default grader is refused');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(11));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(11)], true) = '42501', 'student is refused');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(4));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(11)], true) = '42501', 'other class instructor is refused');
RESET ROLE;
SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM public.gradebook_column_students WHERE gradebook_column_id = 990801 AND released),
  'refused calls changed nothing'
);

-- The instructor releases students 11 and 12. Only their cells change; the public cells get the
-- score; the column-level flag stays false.
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT pg_temp.mark_queue();
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));

SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(11), pg_temp.p(12)], true) = '00000', 'instructor may release');
RESET ROLE;
SELECT pg_temp.ok(pg_temp.released(990801, 11, true) AND pg_temp.released(990801, 12, true), 'private cells released');
SELECT pg_temp.ok(pg_temp.released(990801, 11, false) AND pg_temp.released(990801, 12, false), 'public cells released');
SELECT pg_temp.ok(pg_temp.public_score(990801, 11) = 7, 'public cell carries the score');
SELECT pg_temp.ok(NOT pg_temp.released(990801, 13, true) AND NOT pg_temp.released(990801, 13, false), 'student 13 untouched');
SELECT pg_temp.ok(pg_temp.public_score(990801, 13) IS NULL, 'student 13 public score still hidden');
SELECT pg_temp.ok(NOT (SELECT released FROM public.gradebook_columns WHERE id = 990801), 'column flag unchanged');

-- The is_released dependent is enqueued for the released students, private and public rows.
SELECT pg_temp.ok(
  (SELECT count(*) FROM public.gradebook_row_recalc_state
   WHERE class_id = 990801 AND student_id IN (pg_temp.p(11), pg_temp.p(12))) = 4
  AND NOT EXISTS (SELECT 1 FROM public.gradebook_row_recalc_state
                  WHERE class_id = 990801 AND student_id = pg_temp.p(13)),
  'dependent rows of released students (private and public) enqueued, no others'
);
-- Review of ace3cbf4 (N3): one message per row, not one from the RPC and one from each statement
-- of the release trigger.
SELECT pg_temp.ok(
  pg_temp.queued(11, true) = 1 AND pg_temp.queued(11, false) = 1
  AND pg_temp.queued(12, true) = 1 AND pg_temp.queued(12, false) = 1
  AND pg_temp.queued(13, true) = 0 AND pg_temp.queued(13, false) = 0,
  format('per-student release sends one private and one public message per student (student 11: %s private, %s public)',
         pg_temp.queued(11, true), pg_temp.queued(11, false))
);

-- The Gradebook TA (manage_gradebook on a custom role) may unrelease.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(3));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(12)], false) = '00000', 'manage_gradebook TA may unrelease');
RESET ROLE;
SELECT pg_temp.ok(NOT pg_temp.released(990801, 12, true) AND NOT pg_temp.released(990801, 12, false), 'student 12 unreleased');
SELECT pg_temp.ok(pg_temp.public_score(990801, 12) IS NULL, 'student 12 public score cleared');
SELECT pg_temp.ok(pg_temp.released(990801, 11, false), 'student 11 still released');

-- is_released(...) reached through a gradebook expression_prefix helper still enqueues the
-- dependent's private row.
UPDATE public.gradebooks SET expression_prefix = 'shown(c) = is_released(c)'
WHERE id = (SELECT gradebook_id FROM public.classes WHERE id = 990801);
UPDATE public.gradebook_columns
SET score_expression = 'case_when([shown(gradebook_columns("psr-lab-1")), gradebook_columns("psr-lab-1"); true, 10])'
WHERE id = 990804;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(12)], true) = '00000', 'instructor re-releases student 12');
RESET ROLE;
SELECT pg_temp.ok(
  EXISTS (SELECT 1 FROM public.gradebook_row_recalc_state
          WHERE class_id = 990801 AND student_id = pg_temp.p(12) AND is_private),
  'prefix helper using is_released enqueues the private row'
);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(12)], false) = '00000', 'student 12 unreleased again');
RESET ROLE;

-- An alias of is_released in the prefix (review of 881deece) still queues the private row.
UPDATE public.gradebooks SET expression_prefix = 'shown = is_released'
WHERE id = (SELECT gradebook_id FROM public.classes WHERE id = 990801);
UPDATE public.gradebook_columns
SET score_expression = 'shown(gradebook_columns("psr-lab-1")) ? 1 : 0'
WHERE id = 990804;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(12)], true) = '00000', 'instructor re-releases student 12 (alias)');
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(12)], false) = '00000', 'student 12 unreleased again (alias)');
RESET ROLE;
SELECT pg_temp.ok(
  EXISTS (SELECT 1 FROM public.gradebook_row_recalc_state
          WHERE class_id = 990801 AND student_id = pg_temp.p(12) AND is_private),
  'prefix alias shown = is_released enqueues the private row'
);
UPDATE public.gradebooks SET expression_prefix = 'shown(c) = is_released(c)'
WHERE id = (SELECT gradebook_id FROM public.classes WHERE id = 990801);
UPDATE public.gradebook_columns
SET score_expression = 'case_when([shown(gradebook_columns("psr-lab-1")), gradebook_columns("psr-lab-1"); true, 10])'
WHERE id = 990804;

-- Only normal columns qualify.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990802, ARRAY[pg_temp.p(11)], true) = '0A000', 'calculated column refused');
SELECT pg_temp.ok(pg_temp.call(990803, ARRAY[pg_temp.p(11)], true) = '0A000', 'staff-only column refused');
SELECT pg_temp.ok(pg_temp.call(990899, ARRAY[pg_temp.p(11)], true) = 'P0001', 'missing column refused');

-- Bad input.
DO $$
BEGIN
  PERFORM public.set_gradebook_column_students_released(990801, '{"a":1}'::jsonb, true);
  RAISE EXCEPTION 'FAILED: non-array accepted';
EXCEPTION WHEN invalid_parameter_value THEN NULL;
END $$;
DO $$
BEGIN
  PERFORM public.set_gradebook_column_students_released(990801, '["not-a-uuid"]'::jsonb, true);
  RAISE EXCEPTION 'FAILED: invalid uuid accepted';
EXCEPTION WHEN invalid_parameter_value THEN NULL;
END $$;

-- Releasing the whole column after a partial release releases the rest, even though only some
-- cells differ, and enqueues dependents for exactly those cells.
RESET ROLE;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT pg_temp.mark_queue();
UPDATE public.gradebook_columns SET released = true WHERE id = 990801;
SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM public.gradebook_column_students WHERE gradebook_column_id = 990801 AND NOT released),
  'whole-column release reaches every cell'
);
SELECT pg_temp.ok(
  (SELECT count(*) FROM public.gradebook_row_recalc_state WHERE class_id = 990801) = 4
  AND NOT EXISTS (SELECT 1 FROM public.gradebook_row_recalc_state
                  WHERE class_id = 990801 AND student_id = pg_temp.p(11)),
  'whole-column release enqueues only the students whose cells changed'
);
SELECT pg_temp.ok(
  pg_temp.queued(12, true) = 1 AND pg_temp.queued(12, false) = 1
  AND pg_temp.queued(13, true) = 1 AND pg_temp.queued(13, false) = 1
  AND pg_temp.queued(11, true) = 0 AND pg_temp.queued(11, false) = 0,
  format('whole-column release sends one private and one public message per changed student (student 12: %s private, %s public)',
         pg_temp.queued(12, true), pg_temp.queued(12, false))
);

-- Unreleasing the whole column while its flag is already true and some cells are released
-- likewise reaches every cell.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(13)], false) = '00000', 'partial unrelease');
RESET ROLE;
UPDATE public.gradebook_columns SET released = false WHERE id = 990801;
SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM public.gradebook_column_students WHERE gradebook_column_id = 990801 AND released),
  'whole-column unrelease reaches every cell'
);

-- Review of 881deece (architecture finding): a column that used to be calculated can hold an
-- override on its public rows. Unreleasing must clear it, including a repeated unrelease that
-- changes no private cell, and a release must not leave it next to the mirrored score.
RESET ROLE;
CREATE FUNCTION pg_temp.public_override(p_student int) RETURNS numeric LANGUAGE sql AS $$
  SELECT score_override FROM public.gradebook_column_students
  WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(p_student) AND NOT is_private
$$;
CREATE FUNCTION pg_temp.plant_override(p_student int) RETURNS void LANGUAGE sql AS $$
  UPDATE public.gradebook_column_students SET score_override = 5, incomplete_values = '{"missing": {}}'::jsonb
  WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(p_student) AND NOT is_private
$$;
GRANT EXECUTE ON FUNCTION pg_temp.public_override(int), pg_temp.plant_override(int) TO authenticated;
SELECT pg_temp.plant_override(13);
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT pg_temp.mark_queue();
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(13)], false) = '00000', 'repeated unrelease of student 13');
RESET ROLE;
-- Review of 7b867e02: the cleared value fed the dependent's public calculation, so it is queued.
SELECT pg_temp.ok(pg_temp.queued(13, false) = 1 AND pg_temp.queued(13, true) = 0,
  format('a repeated unrelease queues the student''s public row once (%s public, %s private)',
         pg_temp.queued(13, false), pg_temp.queued(13, true)));
SELECT pg_temp.ok(pg_temp.public_override(13) IS NULL
  AND (SELECT incomplete_values IS NULL FROM public.gradebook_column_students
       WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(13) AND NOT is_private),
  'a repeated unrelease clears a public override and incomplete values');
SELECT pg_temp.plant_override(13);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(13)], true) = '00000', 'release student 13');
RESET ROLE;
SELECT pg_temp.ok(pg_temp.public_score(990801, 13) = 7 AND pg_temp.public_override(13) IS NULL,
  'a release mirrors the score and clears the old public override');
SELECT pg_temp.plant_override(13);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(13)], false) = '00000', 'unrelease student 13');
RESET ROLE;
SELECT pg_temp.ok(pg_temp.public_score(990801, 13) IS NULL AND pg_temp.public_override(13) IS NULL,
  'an unrelease clears the public score and override');
-- Review of 7b867e02, the reviewer's scenario: students 12 and 13 still hold a public value from
-- when the column was calculated, student 11 is released per student, then the whole column is
-- unreleased. 11 is queued by the release trigger, 12 and 13 by the cleanup, each once.
SELECT pg_temp.plant_override(12);
SELECT pg_temp.plant_override(13);
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(11)], true) = '00000', 'release student 11 (section A)');
RESET ROLE;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT pg_temp.mark_queue();
UPDATE public.gradebook_columns SET released = false WHERE id = 990801;
SELECT pg_temp.ok(pg_temp.public_override(12) IS NULL AND pg_temp.public_override(13) IS NULL,
  'a whole-column unrelease clears the public values of students it did not unrelease');
SELECT pg_temp.ok(
  pg_temp.queued(11, true) = 1 AND pg_temp.queued(11, false) = 1
  AND pg_temp.queued(12, false) = 1 AND pg_temp.queued(12, true) = 0
  AND pg_temp.queued(13, false) = 1 AND pg_temp.queued(13, true) = 0,
  format('whole-column unrelease queues each student once (11: %s/%s, 12: %s/%s, 13: %s/%s private/public)',
         pg_temp.queued(11, true), pg_temp.queued(11, false), pg_temp.queued(12, true),
         pg_temp.queued(12, false), pg_temp.queued(13, true), pg_temp.queued(13, false)));
SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM public.gradebook_column_students WHERE gradebook_column_id = 990801 AND released),
  'override checks leave every cell unreleased');
-- A public cell still released while its private cell is not (data from before this migration):
-- the cleanup flips it, and the release trigger queues it unless the row is already recalculating.
-- A worker that read the old score would then write a stale total, so the cleanup queues it.
UPDATE public.gradebook_column_students SET released = true, score = 8
WHERE gradebook_column_id = 990801 AND student_id IN (pg_temp.p(12), pg_temp.p(13)) AND NOT is_private;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
INSERT INTO public.gradebook_row_recalc_state (class_id, gradebook_id, student_id, is_private, dirty, is_recalculating, version)
SELECT 990801, gradebook_id, pg_temp.p(13), false, true, true, 1 FROM public.classes WHERE id = 990801;
SELECT pg_temp.mark_queue();
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(12), pg_temp.p(13)], false) = '00000',
  'unrelease students 12 and 13 with stale released public cells');
RESET ROLE;
SELECT pg_temp.ok(
  pg_temp.queued(12, false) = 1 AND pg_temp.queued(13, false) = 1
  AND pg_temp.queued(12, true) = 0 AND pg_temp.queued(13, true) = 0,
  format('a flipped public cell is queued once, also while recalculating (12: %s, 13: %s public)',
         pg_temp.queued(12, false), pg_temp.queued(13, false)));


-- Review item 3: release-only edits through the other write paths also queue the private row of a
-- dependent that uses is_released(...) (trigger_enqueue_recalc_on_released_change), and a release
-- flag the recalculation worker writes on a calculated cell does not, so recalculation can't loop.
RESET ROLE;
CREATE FUNCTION pg_temp.private_dirty(p_student int) RETURNS boolean LANGUAGE sql AS $$
  SELECT COALESCE((SELECT dirty FROM public.gradebook_row_recalc_state
                   WHERE class_id = 990801 AND student_id = pg_temp.p(p_student) AND is_private), false)
$$;
GRANT EXECUTE ON FUNCTION pg_temp.private_dirty(int) TO authenticated;

-- a. A single-cell edit that only changes released (update_gradebook_column_student_with_recalc).
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT public.update_gradebook_column_student_with_recalc(
  (SELECT id FROM public.gradebook_column_students
   WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(11) AND is_private),
  '{"released": true}'::jsonb);
RESET ROLE;
SELECT pg_temp.ok(pg_temp.released(990801, 11, true), 'single-cell release applied');
SELECT pg_temp.ok(pg_temp.private_dirty(11), 'single-cell release-only edit queues the private row');
SELECT pg_temp.ok(NOT pg_temp.private_dirty(12), 'other students are not queued');

-- b. A CLI bulk edit that only changes released (cli_bulk_update_gradebook_cells).
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT public.cli_bulk_update_gradebook_cells(
  990801,
  jsonb_build_array(jsonb_build_object('gradebook_column_id', 990801, 'student_id', pg_temp.p(12), 'released', true)));
SELECT pg_temp.ok(pg_temp.released(990801, 12, true), 'bulk release applied');
SELECT pg_temp.ok(pg_temp.private_dirty(12), 'bulk release-only edit queues the private row');

-- c. A staff-only column's release flag never changes what is_released returns: no private row.
UPDATE public.gradebook_columns SET dependencies = '{"gradebook_columns": [990801, 990803]}'::jsonb WHERE id = 990804;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
UPDATE public.gradebook_column_students SET released = true
WHERE gradebook_column_id = 990803 AND student_id = pg_temp.p(13) AND is_private;
SELECT pg_temp.ok(NOT pg_temp.private_dirty(13), 'staff-only cell release does not queue the private row');

-- d. The worker's own write. Claim student 11's private row as the worker does (enqueue), then
--    apply a result through update_gradebook_rows_batch that flips the calculated cell's released
--    flag. The row must end clean: the write queues no further private recalculation.
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT public.enqueue_gradebook_row_recalculation_batch(ARRAY[jsonb_build_object(
  'class_id', 990801, 'gradebook_id', (SELECT gradebook_id FROM public.classes WHERE id = 990801),
  'student_id', pg_temp.p(11), 'is_private', true)]);
SELECT pg_temp.ok(pg_temp.private_dirty(11), 'worker claim set up');
SELECT public.update_gradebook_rows_batch(ARRAY[jsonb_build_object(
  'class_id', 990801,
  'gradebook_id', (SELECT gradebook_id FROM public.classes WHERE id = 990801),
  'student_id', pg_temp.p(11),
  'is_private', true,
  'expected_version', (SELECT version FROM public.gradebook_row_recalc_state
                       WHERE class_id = 990801 AND student_id = pg_temp.p(11) AND is_private),
  'message_ids', '[]'::jsonb,
  'updates', jsonb_build_array(jsonb_build_object(
    'gradebook_column_id', 990804,
    'score', 7,
    'is_missing', false,
    'released', NOT pg_temp.released(990804, 11, true),
    'incomplete_values', NULL)))]);
SELECT pg_temp.ok(
  (SELECT score FROM public.gradebook_column_students
   WHERE gradebook_column_id = 990804 AND student_id = pg_temp.p(11) AND is_private) = 7,
  'worker result written');
SELECT pg_temp.ok(NOT pg_temp.private_dirty(11), 'worker-written release flag does not re-queue the private row (no loop)');

-- Review of 55e8b61d: making a column staff-only unreleases it for every student, whichever client
-- does it (trigger_gradebook_column_staff_only_unrelease_cells). Students 11 and 12 are released
-- per student here (a, b above) while the column flag is false.
RESET ROLE;
CREATE FUNCTION pg_temp.student_reads_score(p_student int) RETURNS numeric LANGUAGE sql AS $$
  SELECT score FROM public.gradebook_column_students
  WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(p_student) AND NOT is_private
$$;
GRANT EXECUTE ON FUNCTION pg_temp.student_reads_score(int) TO authenticated;
SELECT pg_temp.ok(pg_temp.public_score(990801, 11) = 7 AND pg_temp.public_score(990801, 12) = 7,
  'switch fixture: students 11 and 12 released per student');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(11));
SELECT pg_temp.ok(pg_temp.student_reads_score(11) = 7, 'switch fixture: student 11 reads the score');

-- e. What `columns update --instructor-only` sends: instructor_only alone, as the instructor.
--    Student 13's public row also holds an override and incomplete values, as a public row can
--    when the column used to be calculated (review of ace3cbf4, N4).
RESET ROLE;
UPDATE public.gradebook_column_students
SET score_override = 5, score_override_note = 'old note', incomplete_values = '{"missing": {}}'::jsonb
WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(13) AND NOT is_private;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
UPDATE public.gradebook_columns SET instructor_only = true WHERE id = 990801;
RESET ROLE;
SELECT pg_temp.ok(NOT pg_temp.released(990801, 11, true) AND NOT pg_temp.released(990801, 12, true),
  'staff-only switch (CLI path) unreleases the per-student releases');
SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM public.gradebook_column_students
              WHERE gradebook_column_id = 990801 AND NOT is_private
                AND (released OR score IS NOT NULL OR score_override IS NOT NULL
                     OR score_override_note IS NOT NULL OR incomplete_values IS NOT NULL)),
  'staff-only switch (CLI path) empties every public cell, overrides and incomplete values included');
SELECT pg_temp.ok((SELECT NOT released FROM public.gradebook_columns WHERE id = 990801),
  'staff-only switch leaves the column flag false');
SELECT pg_temp.ok(pg_temp.private_dirty(11) AND pg_temp.private_dirty(12),
  'staff-only switch queues the private rows, so the is_released dependent is recalculated');
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(11));
SELECT pg_temp.ok(pg_temp.student_reads_score(11) IS NULL, 'student 11 reads nothing after the switch');

-- The reverse switch shows nothing old: every cell stays unreleased and empty.
RESET ROLE;
UPDATE public.gradebook_columns SET instructor_only = false WHERE id = 990801;
SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM public.gradebook_column_students
              WHERE gradebook_column_id = 990801 AND (released OR (NOT is_private AND score IS NOT NULL))),
  'switching back to normal shows nothing until a release');

-- f. A direct UPDATE that also sets the column flag: the flag is cleared and the cells unreleased.
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT pg_temp.ok(pg_temp.call(990801, ARRAY[pg_temp.p(11)], true) = '00000', 'student 11 released again');
RESET ROLE;
SELECT pg_temp.ok(pg_temp.public_score(990801, 11) = 7, 'student 11 public cell has the score again');
UPDATE public.gradebook_columns SET instructor_only = true, released = true WHERE id = 990801;
SELECT pg_temp.ok((SELECT NOT released FROM public.gradebook_columns WHERE id = 990801),
  'direct staff-only switch clears the column flag');
SELECT pg_temp.ok(NOT pg_temp.released(990801, 11, true) AND pg_temp.public_score(990801, 11) IS NULL,
  'direct staff-only switch unreleases student 11 and empties the public cell');

-- A later release of the staff-only column publishes the current score, not the old one.
UPDATE public.gradebook_column_students SET score = 9
WHERE gradebook_column_id = 990801 AND student_id = pg_temp.p(11) AND is_private;
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
SELECT public.release_instructor_only_gradebook_column(990801);
RESET ROLE;
SELECT pg_temp.ok(pg_temp.public_score(990801, 11) = 9 AND pg_temp.public_score(990801, 12) = 7,
  'releasing the staff-only column publishes the current scores');

-- Review of 7b867e02: enqueue_gradebook_row_recalculation_batch looks a private row's public row
-- up in a set instead of scanning the input. A public row already in the input (here with an
-- upper-case id) is not added again; a private row without one still gets it.
RESET ROLE;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
SELECT pg_temp.mark_queue();
SELECT public.enqueue_gradebook_row_recalculation_batch(ARRAY[
  jsonb_build_object('class_id', 990801, 'gradebook_id', g.gradebook_id, 'student_id', pg_temp.p(11), 'is_private', true, 'source', 'deps_update'),
  jsonb_build_object('class_id', 990801, 'gradebook_id', g.gradebook_id, 'student_id', upper(pg_temp.p(11)::text), 'is_private', false, 'source', 'deps_update'),
  jsonb_build_object('class_id', 990801, 'gradebook_id', g.gradebook_id, 'student_id', pg_temp.p(12), 'is_private', true, 'source', 'deps_update')])
FROM public.classes g WHERE g.id = 990801;
SELECT pg_temp.ok(
  pg_temp.queued(11, true) = 1 AND pg_temp.queued(11, false) = 1
  AND pg_temp.queued(12, true) = 1 AND pg_temp.queued(12, false) = 1,
  format('the batch adds a public row only when the input lacks it (11: %s/%s, 12: %s/%s private/public)',
         pg_temp.queued(11, true), pg_temp.queued(11, false), pg_temp.queued(12, true), pg_temp.queued(12, false)));

-- Review of 881deece: gradebook-column-inserted stores changed dependencies and queues the rows
-- in one transaction (gradebook_columns_set_dependencies_and_recalculate). A failure while
-- queueing must leave the dependencies as they were, so a retry still sees the change.
RESET ROLE;
DELETE FROM public.gradebook_row_recalc_state WHERE class_id = 990801;
UPDATE public.gradebook_columns SET dependencies = '{"gradebook_columns": [990801]}'::jsonb WHERE id = 990802;
SAVEPOINT queue_down;
CREATE OR REPLACE FUNCTION public.enqueue_gradebook_row_recalculation_batch(p_rows jsonb[]) RETURNS void
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'queue down'; END $$;
DO $$
BEGIN
  PERFORM public.gradebook_columns_set_dependencies_and_recalculate(
    (SELECT gradebook_id FROM public.classes WHERE id = 990801),
    '[{"id": 990802, "dependencies": {"gradebook_columns": [990801, 990803]}}]'::jsonb);
  RAISE EXCEPTION 'FAILED: the queue failure did not reach the caller';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM <> 'queue down' THEN RAISE; END IF;
END $$;
SELECT pg_temp.ok(
  (SELECT dependencies FROM public.gradebook_columns WHERE id = 990802) = '{"gradebook_columns": [990801]}'::jsonb,
  'a failed queue leaves the stored dependencies unchanged');
ROLLBACK TO SAVEPOINT queue_down;
-- The retry stores them and queues every student's rows of the column once.
SELECT pg_temp.mark_queue();
SELECT pg_temp.ok(public.gradebook_columns_set_dependencies_and_recalculate(
    (SELECT gradebook_id FROM public.classes WHERE id = 990801),
    '[{"id": 990802, "dependencies": {"gradebook_columns": [990801, 990803]}}, {"id": 990804, "dependencies": null}]'::jsonb) = 2,
  'retry updates both columns');
SELECT pg_temp.ok(
  (SELECT dependencies FROM public.gradebook_columns WHERE id = 990802) = '{"gradebook_columns": [990801, 990803]}'::jsonb
  AND (SELECT dependencies FROM public.gradebook_columns WHERE id = 990804) IS NULL,
  'retry stores the dependencies');
SELECT pg_temp.ok(
  pg_temp.queued(11, true) = 1 AND pg_temp.queued(11, false) = 1
  AND pg_temp.queued(12, true) = 1 AND pg_temp.queued(13, false) = 1,
  format('retry queues one private and one public message per student (student 11: %s private, %s public)',
         pg_temp.queued(11, true), pg_temp.queued(11, false)));
SET LOCAL ROLE authenticated;
SELECT pg_temp.as_user(pg_temp.u(1));
DO $$
BEGIN
  PERFORM public.gradebook_columns_set_dependencies_and_recalculate(1, '[]'::jsonb);
  RAISE EXCEPTION 'FAILED: an instructor could call gradebook_columns_set_dependencies_and_recalculate';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

RESET ROLE;
\echo 'gradebook-per-student-release: all checks passed'
ROLLBACK;
