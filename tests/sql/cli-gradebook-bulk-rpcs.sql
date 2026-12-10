-- cli_bulk_update_gradebook_cells: single-session behaviour checks.
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/cli-gradebook-bulk-rpcs.sql
-- Everything runs in one transaction and is rolled back. Lock-wait and real-commit replay
-- ordering are covered by tests/sql/cli-gradebook-bulk-rpcs-concurrency.sh.
\set QUIET on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

INSERT INTO public.classes (id, name, slug) VALUES
  (990101, 'Bulk RPC A', 'bulk-rpc-a-990101'),
  (990102, 'Bulk RPC B', 'bulk-rpc-b-990102');
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-000000990101', 'bulk-s1@example.test'),
  ('00000000-0000-4000-8000-000000990102', 'bulk-s2@example.test'),
  ('00000000-0000-4000-8000-000000990103', 'bulk-s3@example.test');
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT ('00000000-0000-4000-8000-0000009901' || lpad(n::text, 2, '0'))::uuid, 990101, true, 'priv ' || n FROM generate_series(11, 13) n
UNION ALL
SELECT ('00000000-0000-4000-8000-0000009901' || lpad(n::text, 2, '0'))::uuid, 990101, false, 'pub ' || n FROM generate_series(21, 23) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT ('00000000-0000-4000-8000-00000099010' || n)::uuid, 990101, 'student',
       ('00000000-0000-4000-8000-0000009901' || (10 + n))::uuid,
       ('00000000-0000-4000-8000-0000009901' || (20 + n))::uuid
FROM generate_series(1, 3) n;
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score)
SELECT 990101, 990101, gradebook_id, 'HW1', 'bulk-hw1', 100 FROM public.classes WHERE id = 990101;
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score)
SELECT 990102, 990102, gradebook_id, 'Foreign', 'bulk-foreign', 100 FROM public.classes WHERE id = 990102;
-- A calculated column: auto-routed scores land in score_override.
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score, score_expression)
SELECT 990103, 990101, gradebook_id, 'Calc', 'bulk-calc', 100, '100' FROM public.classes WHERE id = 990101;

-- Shorthands: s(n) is student n's private profile, cell(n) its private hw1 cell.
CREATE FUNCTION pg_temp.s(n int) RETURNS uuid LANGUAGE sql AS
  $$ SELECT ('00000000-0000-4000-8000-0000009901' || (10 + n))::uuid $$;
CREATE FUNCTION pg_temp.cell(n int) RETURNS public.gradebook_column_students LANGUAGE sql AS
  $$ SELECT * FROM public.gradebook_column_students
     WHERE gradebook_column_id = 990101 AND student_id = pg_temp.s(n) AND is_private $$;
CREATE FUNCTION pg_temp.bulk(p_updates jsonb, p_dry_run boolean DEFAULT false, p_request_id uuid DEFAULT NULL,
                             p_only_if_missing boolean DEFAULT false, p_include_current boolean DEFAULT false)
  RETURNS jsonb LANGUAGE sql AS
  $$ SELECT public.cli_bulk_update_gradebook_cells(990101, p_updates, p_dry_run, p_request_id, p_only_if_missing, p_include_current) $$;
CREATE FUNCTION pg_temp.expect_error(p_sql text, p_fragment text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_raised boolean := false;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_raised := true;
    IF position(p_fragment IN SQLERRM) = 0 THEN
      RAISE EXCEPTION 'expected an error containing "%", got: %', p_fragment, SQLERRM;
    END IF;
  END;
  -- Outside the handler, so a call that succeeds cannot satisfy the fragment check.
  IF NOT v_raised THEN
    RAISE EXCEPTION 'expected an error, got none (wanted a message containing: %)', p_fragment;
  END IF;
END $$;

-- Baseline: s1 = 70, s2 and s3 missing.
UPDATE public.gradebook_column_students SET score = 70, is_missing = false
WHERE gradebook_column_id = 990101 AND student_id = pg_temp.s(1) AND is_private;
UPDATE public.gradebook_column_students SET is_missing = true
WHERE gradebook_column_id = 990101 AND student_id IN (pg_temp.s(2), pg_temp.s(3)) AND is_private;

DO $$
DECLARE r jsonb; c public.gradebook_column_students;
BEGIN
  ------------------------------------------------------------------ duplicate targets (#15)
  PERFORM pg_temp.expect_error(format(
    'SELECT pg_temp.bulk(%L::jsonb)',
    jsonb_build_array(
      jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 1),
      jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score_override_note', 'n'))),
    'Duplicate cell targets');
  IF (pg_temp.cell(1)).score <> 70 THEN RAISE EXCEPTION 'duplicate request wrote'; END IF;

  ------------------------------------------------------------------ foreign-class column (#17)
  PERFORM pg_temp.expect_error(format('SELECT pg_temp.bulk(%L::jsonb)',
    jsonb_build_array(jsonb_build_object('gradebook_column_id', 990102, 'student_id', pg_temp.s(1), 'score', 1))),
    'Invalid gradebook_column_id 990102');

  ------------------------------------------------------------------ identity keys are not patch fields (#17)
  PERFORM pg_temp.expect_error(format('SELECT pg_temp.bulk(%L::jsonb)',
    jsonb_build_array(jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'class_id', 990102, 'score', 1))),
    'unknown key(s) class_id');
  PERFORM pg_temp.expect_error(format('SELECT pg_temp.bulk(%L::jsonb)',
    jsonb_build_array(jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 1,
                                         'expected', jsonb_build_object('student_id', pg_temp.s(2))))),
    'expected may only name writable fields');

  ------------------------------------------------------------------ dry run writes nothing, returns current values
  r := pg_temp.bulk(jsonb_build_array(
         jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 75)),
       p_dry_run => true, p_include_current => true);
  IF (r->>'changed')::int IS DISTINCT FROM 1 OR (pg_temp.cell(1)).score IS DISTINCT FROM 70 THEN RAISE EXCEPTION 'dry run: %', r; END IF;
  IF (r->'current'->0->'values'->>'score')::numeric IS DISTINCT FROM 70 THEN RAISE EXCEPTION 'dry run current: %', r; END IF;
  IF r->'preview'->0->'changed_fields' IS DISTINCT FROM '["score"]'::jsonb THEN RAISE EXCEPTION 'dry run preview: %', r; END IF;

  ------------------------------------------------------------------ expected mismatch -> conflict, not written (#29)
  -- The CLI planned against score = 70; someone has since set 90.
  UPDATE public.gradebook_column_students SET score = 90 WHERE id = (pg_temp.cell(1)).id;
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 80,
         'expected', jsonb_build_object('score', 70))));
  IF (r->>'conflicts')::int <> 1 OR (r->>'changed')::int <> 0 THEN RAISE EXCEPTION 'conflict counts: %', r; END IF;
  IF (r->'conflict_rows'->0->'current'->>'score')::numeric <> 90 THEN RAISE EXCEPTION 'conflict row: %', r; END IF;
  IF (pg_temp.cell(1)).score <> 90 THEN RAISE EXCEPTION 'conflicting row was written'; END IF;

  -- Matching expected (80 vs 80.0 compares numerically) writes.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 80,
         'expected', jsonb_build_object('score', 90.0))));
  IF (r->>'changed')::int <> 1 OR (pg_temp.cell(1)).score <> 80 THEN RAISE EXCEPTION 'matching expected: %', r; END IF;

  ------------------------------------------------------------------ note-only patch keeps the row's current score (#21)
  UPDATE public.gradebook_column_students SET score = 91 WHERE id = (pg_temp.cell(1)).id;
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score_override_note', 'checked')));
  c := pg_temp.cell(1);
  IF c.score <> 91 OR c.score_override_note <> 'checked' OR (r->>'changed')::int <> 1 THEN
    RAISE EXCEPTION 'note-only patch: % / %', to_jsonb(c), r;
  END IF;
  IF (r->>'enqueued')::int <> 0 THEN RAISE EXCEPTION 'note-only patch enqueued recalc: %', r; END IF;

  -- No-op suppression.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 91)));
  IF (r->>'unchanged')::int <> 1 OR (r->>'changed')::int <> 0 THEN RAISE EXCEPTION 'no-op: %', r; END IF;

  ------------------------------------------------------------------ only_if_missing at write time (#13)
  -- s2 was missing when the CLI looked, but has since been graded.
  UPDATE public.gradebook_column_students SET score = 88, is_missing = false WHERE id = (pg_temp.cell(2)).id;
  r := pg_temp.bulk(jsonb_build_array(
         jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(2), 'score', 0),
         jsonb_build_object('gradebook_column_id', 990101, 'student_id', pg_temp.s(3), 'score', 0)),
       p_only_if_missing => true);
  IF (r->>'skipped_not_missing')::int <> 1 OR (r->>'changed')::int <> 1 THEN RAISE EXCEPTION 'only_if_missing: %', r; END IF;
  IF (pg_temp.cell(2)).score <> 88 THEN RAISE EXCEPTION 'only_if_missing overwrote a graded cell'; END IF;
  c := pg_temp.cell(3);
  IF c.score <> 0 OR c.is_missing THEN RAISE EXCEPTION 'only_if_missing did not write a missing cell: %', to_jsonb(c); END IF;
  IF (r->>'enqueued')::int <> 1 THEN RAISE EXCEPTION 'expected one recalc enqueue: %', r; END IF;
  -- Per-element flag.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(2), 'is_excused', true, 'only_if_missing', true)));
  IF (r->>'skipped_not_missing')::int <> 1 OR (pg_temp.cell(2)).is_excused THEN RAISE EXCEPTION 'per-element only_if_missing: %', r; END IF;

  ------------------------------------------------------------------ request-id replay (#25 / #29)
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 60)),
       p_request_id => '11111111-1111-4111-8111-111111111111');
  IF (r->>'changed')::int IS DISTINCT FROM 1 OR (r->>'replayed')::boolean IS NOT FALSE OR (r->>'enqueued')::int IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'first call: %', r; END IF;
  -- Another operator saves 95 after the first call.
  UPDATE public.gradebook_column_students SET score = 95 WHERE id = (pg_temp.cell(1)).id;
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 60)),
       p_request_id => '11111111-1111-4111-8111-111111111111');
  IF (r->>'replayed')::boolean IS NOT TRUE OR (r->>'changed')::int IS DISTINCT FROM 1 OR (r->>'enqueued')::int IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'replay did not return the original result: %', r;
  END IF;
  IF (pg_temp.cell(1)).score IS DISTINCT FROM 95 THEN RAISE EXCEPTION 'replay overwrote the newer edit'; END IF;
  IF (SELECT count(*) FROM public.cli_gradebook_bulk_requests WHERE request_id = '11111111-1111-4111-8111-111111111111') <> 1 THEN
    RAISE EXCEPTION 'ledger row count';
  END IF;
  -- The same id under another class is refused.
  PERFORM pg_temp.expect_error(
    'SELECT public.cli_bulk_update_gradebook_cells(990102, ''[]''::jsonb, false, ''11111111-1111-4111-8111-111111111111'')',
    'belongs to a different class');
  -- Dry runs never touch the ledger.
  PERFORM pg_temp.bulk('[]'::jsonb, p_dry_run => true, p_request_id => '22222222-2222-4222-8222-222222222222');
  IF EXISTS (SELECT 1 FROM public.cli_gradebook_bulk_requests WHERE request_id = '22222222-2222-4222-8222-222222222222') THEN
    RAISE EXCEPTION 'dry run wrote a ledger row';
  END IF;

  ------------------------------------------------------------------ not_found names the missing target (CR [0])
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', '00000000-0000-4000-8000-000000990199', 'score', 1)));
  IF (r->>'not_found')::int <> 1 OR (r->>'changed')::int <> 0
     OR r->'not_found_rows' <> jsonb_build_array(jsonb_build_object(
          'gradebook_column_id', 990101, 'student_id', '00000000-0000-4000-8000-000000990199')) THEN
    RAISE EXCEPTION 'not_found_rows: %', r;
  END IF;

  ------------------------------------------------------------------ is_missing pinned by a score write (CR [1]/[8])
  -- The CLI read s1 as score 95, not missing, and pins both (a non-null score clears is_missing).
  -- Another operator then marks the cell missing without touching the score.
  UPDATE public.gradebook_column_students SET is_missing = true WHERE id = (pg_temp.cell(1)).id;
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 96,
         'expected', jsonb_build_object('score', 95, 'is_missing', false))));
  c := pg_temp.cell(1);
  IF (r->>'conflicts')::int <> 1 OR c.score <> 95 OR NOT c.is_missing THEN
    RAISE EXCEPTION 'is_missing pin did not refuse the write: % / %', to_jsonb(c), r;
  END IF;
  -- Still matching the snapshot: the implicit clear goes through.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(1), 'score', 96,
         'expected', jsonb_build_object('score', 95, 'is_missing', true))));
  c := pg_temp.cell(1);
  IF (r->>'changed')::int <> 1 OR c.score <> 96 OR c.is_missing THEN
    RAISE EXCEPTION 'matching is_missing pin: % / %', to_jsonb(c), r;
  END IF;

  ------------------------------------------------------------------ auto-routed score + explicit score_override (CR [13])
  PERFORM pg_temp.expect_error(format('SELECT pg_temp.bulk(%L::jsonb)',
    jsonb_build_array(jsonb_build_object('gradebook_column_id', 990103, 'student_id', pg_temp.s(2),
                                         'score', NULL, 'score_override', 95, 'auto_route_score', true))),
    'p_updates[0]: auto_route_score sends score to score_override on calculated column 990103');
  PERFORM pg_temp.expect_error(format('SELECT pg_temp.bulk(%L::jsonb, true)',
    jsonb_build_array(jsonb_build_object('gradebook_column_id', 990103, 'student_id', pg_temp.s(2),
                                         'score', 50, 'score_override', 95, 'auto_route_score', true))),
    'do not also set score_override');
  -- Score-only auto-routing still lands in score_override.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990103, 'student_id', pg_temp.s(2), 'score', 42, 'auto_route_score', true)));
  SELECT * INTO c FROM public.gradebook_column_students
  WHERE gradebook_column_id = 990103 AND student_id = pg_temp.s(2) AND is_private;
  IF (r->>'changed')::int <> 1 OR c.score_override <> 42 THEN RAISE EXCEPTION 'score-only auto-route: % / %', to_jsonb(c), r; END IF;
  -- Both fields without auto-routing are written as given.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990103, 'student_id', pg_temp.s(2), 'score', 10, 'score_override', 43)));
  SELECT * INTO c FROM public.gradebook_column_students
  WHERE gradebook_column_id = 990103 AND student_id = pg_temp.s(2) AND is_private;
  IF (r->>'changed')::int <> 1 OR c.score <> 10 OR c.score_override <> 43 THEN
    RAISE EXCEPTION 'explicit score + override: % / %', to_jsonb(c), r;
  END IF;
  -- On a manual column auto_route_score is inert, so both fields are fine with it.
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(3), 'score', 11, 'score_override', 12,
         'auto_route_score', true)));
  c := pg_temp.cell(3);
  IF (r->>'changed')::int <> 1 OR c.score <> 11 OR c.score_override <> 12 THEN
    RAISE EXCEPTION 'manual column auto-route with override: % / %', to_jsonb(c), r;
  END IF;

  ------------------------------------------------------------------ release-only change: reported for --wait
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(3), 'released', NOT (pg_temp.cell(3)).released)));
  IF (r->>'changed')::int IS DISTINCT FROM 1 OR (r->>'enqueued')::int IS DISTINCT FROM 0
     OR (r->>'released_changed')::int IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'release-only change: %', r;
  END IF;
  r := pg_temp.bulk(jsonb_build_array(jsonb_build_object(
         'gradebook_column_id', 990101, 'student_id', pg_temp.s(3), 'score_override_note', 'note only')));
  IF (r->>'released_changed')::int IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'note-only change reported a release change: %', r;
  END IF;

  ------------------------------------------------------------------ service_role only
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  PERFORM pg_temp.expect_error('SELECT pg_temp.bulk(''[]''::jsonb)', 'service_role required');
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
END $$;
ROLLBACK;
\echo cli-gradebook-bulk-rpcs: all checks passed
