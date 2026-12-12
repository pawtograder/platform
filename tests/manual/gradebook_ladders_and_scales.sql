-- Run from the repo root with psql -v ON_ERROR_STOP=1 -f tests/manual/gradebook_ladders_and_scales.sql.
-- Requires the ladders and scales migration. All fixture and rollback checks run in one transaction.
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  class_id bigint;
  gradebook_id bigint;
  dependency_id bigint;
  dependent_id bigint;
  profile_id uuid := gen_random_uuid();
  invalid jsonb;
  previous_version bigint;
  next_version bigint;
BEGIN
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.classes (name) VALUES ('Ladder migration checks') RETURNING id INTO class_id;
  INSERT INTO public.gradebooks (class_id, name) VALUES (class_id, 'Regression') RETURNING id INTO gradebook_id;
  INSERT INTO public.gradebook_columns (class_id, gradebook_id, slug, name, sort_order, max_score)
  VALUES (class_id, gradebook_id, 'quiz', 'Quiz', 0, 1) RETURNING id INTO dependency_id;
  INSERT INTO public.gradebook_columns (class_id, gradebook_id, slug, name, sort_order, max_score)
  VALUES (class_id, gradebook_id, 'total', 'Total', 1, 1) RETURNING id INTO dependent_id;
  -- Only the dependent has a cell for this student.
  INSERT INTO public.gradebook_column_students
    (class_id, gradebook_id, gradebook_column_id, student_id, is_private)
  VALUES (class_id, gradebook_id, dependent_id, profile_id, true);
  SET LOCAL session_replication_role = origin;

  FOR invalid IN SELECT unnest(ARRAY[
    '{}'::jsonb, 'null', '[]', '{"version":1}', '{"entries":[]}',
    '{"version":"1","entries":[]}', '{"version":2,"entries":[]}', '{"version":1,"entries":{}}'
  ]) LOOP
    BEGIN
      UPDATE public.gradebook_columns SET scale = invalid WHERE id = dependency_id;
      RAISE EXCEPTION 'scale accepted %', invalid;
    EXCEPTION WHEN check_violation THEN
      NULL;
    END;
  END LOOP;

  FOR invalid IN SELECT unnest(ARRAY[
    '{}'::jsonb, 'null', '[]', '{"version":1}', '{"tiers":[]}',
    '{"version":"1","tiers":[]}', '{"version":2,"tiers":[]}', '{"version":1,"tiers":{}}'
  ]) LOOP
    BEGIN
      UPDATE public.gradebooks SET grading_policy = invalid WHERE id = gradebook_id;
      RAISE EXCEPTION 'grading_policy accepted %', invalid;
    EXCEPTION WHEN check_violation THEN
      NULL;
    END;
  END LOOP;

  UPDATE public.gradebook_columns SET scale = '{"version":1,"entries":[]}' WHERE id = dependency_id;
  UPDATE public.gradebooks SET grading_policy = '{"version":1,"tiers":[]}' WHERE id = gradebook_id;
  UPDATE public.gradebook_columns SET scale = NULL WHERE id = dependency_id;
  UPDATE public.gradebooks SET grading_policy = NULL WHERE id = gradebook_id;

  UPDATE public.gradebook_columns SET optional_for_completeness = true WHERE id = dependency_id;
  SELECT version INTO STRICT previous_version
  FROM public.gradebook_row_recalc_state WHERE student_id = profile_id AND is_private;

  UPDATE public.gradebook_columns SET optional_for_completeness = false WHERE id = dependency_id;
  SELECT version INTO STRICT next_version
  FROM public.gradebook_row_recalc_state WHERE student_id = profile_id AND is_private;
  IF next_version <= previous_version THEN
    RAISE EXCEPTION 'making the dependency required did not invalidate its dependent row';
  END IF;

  UPDATE public.gradebook_columns SET optional_for_completeness = false WHERE id = dependency_id;
  SELECT version INTO STRICT previous_version
  FROM public.gradebook_row_recalc_state WHERE student_id = profile_id AND is_private;
  IF previous_version <> next_version THEN
    RAISE EXCEPTION 'saving unchanged completeness metadata queued a recalculation';
  END IF;
END;
$$;

\i supabase/migrations/20261212120000_gradebook_ladders_and_scales.down.sql.txt

DO $$
BEGIN
  IF has_table_privilege('anon', 'public.gradebooks', 'UPDATE')
    OR NOT has_table_privilege('authenticated', 'public.gradebooks', 'UPDATE') THEN
    RAISE EXCEPTION 'rollback failed to restore the authenticated-only UPDATE grant';
  END IF;
  IF to_regprocedure('public.broadcast_gradebook_policy_change()') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback left the grading-policy broadcast function';
  END IF;
  IF position('optional_for_completeness' in pg_get_functiondef(
    'public.recalculate_gradebook_column_for_all_students_statement()'::regprocedure
  )) > 0 THEN
    RAISE EXCEPTION 'rollback left a reference to the removed completeness column';
  END IF;
END;
$$;

ROLLBACK;
\echo Gradebook ladder migration checks passed.
