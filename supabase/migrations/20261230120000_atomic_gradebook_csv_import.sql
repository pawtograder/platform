-- Atomic server-side CSV gradebook import (#1393).
--
-- Previously, the "Import Columns" dialog created new gradebook_columns one-by-one, updated
-- external_data on existing CSV-imported columns, and then called import_gradebook_scores in
-- separate HTTP requests, with client-side cleanup trying to delete newly created columns on
-- failure. That left two bugs:
--   1. New columns became visible before import_gradebook_scores finished, so client-side
--      rollback could wipe another instructor's concurrently entered grades.
--   2. external_data updates on existing columns committed before import_gradebook_scores, so a
--      failed score import left column provenance pointing at the failed file.
--
-- This migration introduces public.import_gradebook_columns_and_scores(), which performs column
-- creation, existing CSV column external_data updates, and score import (via
-- public.import_gradebook_scores) inside a single PostgreSQL transaction. Any error rolls back
-- every change atomically.
--
-- CREATE OR REPLACE FUNCTION takes no lock on a table. Deploy (charts/pawtograder/images/migrations/
-- migrate.sh) runs this file with psql --single-transaction, so SET LOCAL lasts until it commits;
-- give up after 5 seconds rather than queue behind a long transaction.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.import_gradebook_columns_and_scores(
  p_class_id bigint,
  p_gradebook_id bigint,
  p_new_columns jsonb DEFAULT '[]'::jsonb,
  p_metadata_updates jsonb DEFAULT '[]'::jsonb,
  p_score_updates jsonb DEFAULT '[]'::jsonb
) RETURNS bigint[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3min'
AS $$
DECLARE
  v_col_elem jsonb;
  v_meta_elem jsonb;
  v_score_elem jsonb;
  v_entry_elem jsonb;
  v_entries jsonb;
  v_name text;
  v_slug text;
  v_max_score numeric;
  v_external_data jsonb;
  v_sort_order integer;
  v_col_id bigint;
  v_new_column_id bigint;
  v_student_id uuid;
  v_ineligible_student_id uuid;
  v_missing_col_id bigint;
  v_missing_student_id uuid;
  v_score_json jsonb;
  v_parsed_score numeric;
  v_student_ids uuid[] := '{}';
  v_created_column_ids bigint[] := '{}';
  v_all_score_updates jsonb := '[]'::jsonb;
BEGIN
  -- Authorization: matches import_gradebook_scores and gradebook_columns INSERT/UPDATE policies.
  IF p_class_id IS NULL
     OR p_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_gradebook')) THEN
    RAISE EXCEPTION 'Access denied: manage_gradebook is required to import grades for class %', p_class_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Verify the gradebook belongs to the authorized class (matches gradebook_columns RLS WITH CHECK).
  IF p_gradebook_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.gradebooks g
    WHERE g.id = p_gradebook_id
      AND g.class_id = p_class_id
  ) THEN
    RAISE EXCEPTION 'Invalid gradebook_id % for class %', p_gradebook_id, p_class_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- Validate top-level JSON array shapes.
  IF p_new_columns IS NULL OR jsonb_typeof(p_new_columns) <> 'array' THEN
    RAISE EXCEPTION 'p_new_columns must be a JSON array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_metadata_updates IS NULL OR jsonb_typeof(p_metadata_updates) <> 'array' THEN
    RAISE EXCEPTION 'p_metadata_updates must be a JSON array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_score_updates IS NULL OR jsonb_typeof(p_score_updates) <> 'array' THEN
    RAISE EXCEPTION 'p_score_updates must be a JSON array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Validate existing-column metadata updates before mutating anything.
  FOR v_meta_elem IN
    SELECT elem FROM jsonb_array_elements(p_metadata_updates) AS elem
  LOOP
    IF jsonb_typeof(v_meta_elem) <> 'object' THEN
      RAISE EXCEPTION 'Each metadata update must be a JSON object'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF NULLIF(btrim(COALESCE(v_meta_elem ->> 'gradebook_column_id', '')), '') IS NULL THEN
      RAISE EXCEPTION 'Each metadata update must specify gradebook_column_id'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_col_id := (v_meta_elem ->> 'gradebook_column_id')::bigint;
    IF NOT EXISTS (
      SELECT 1
      FROM public.gradebook_columns gc
      WHERE gc.id = v_col_id
        AND gc.class_id = p_class_id
        AND gc.gradebook_id = p_gradebook_id
    ) THEN
      RAISE EXCEPTION 'Invalid gradebook_column_id % for gradebook % in class %', v_col_id, p_gradebook_id, p_class_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    v_external_data := v_meta_elem -> 'external_data';
    IF v_external_data IS NULL
       OR jsonb_typeof(v_external_data) <> 'object'
       OR COALESCE(v_external_data ->> 'source', '') <> 'csv' THEN
      RAISE EXCEPTION 'Metadata update external_data for column % must be a JSON object with source = "csv"', v_col_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;

  -- Validate existing-column score updates (column ownership and finite numeric scores).
  FOR v_score_elem IN
    SELECT elem FROM jsonb_array_elements(p_score_updates) AS elem
  LOOP
    IF jsonb_typeof(v_score_elem) <> 'object' THEN
      RAISE EXCEPTION 'Each score update must be a JSON object'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF NULLIF(btrim(COALESCE(v_score_elem ->> 'gradebook_column_id', '')), '') IS NULL THEN
      RAISE EXCEPTION 'Each score update must specify gradebook_column_id'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_col_id := (v_score_elem ->> 'gradebook_column_id')::bigint;
    IF NOT EXISTS (
      SELECT 1
      FROM public.gradebook_columns gc
      WHERE gc.id = v_col_id
        AND gc.class_id = p_class_id
        AND gc.gradebook_id = p_gradebook_id
    ) THEN
      RAISE EXCEPTION 'Invalid gradebook_column_id % for gradebook % in class %', v_col_id, p_gradebook_id, p_class_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    v_entries := COALESCE(v_score_elem -> 'entries', v_score_elem -> 'student_scores', '[]'::jsonb);
    IF jsonb_typeof(v_entries) <> 'array' THEN
      RAISE EXCEPTION 'Score update entries for column % must be a JSON array', v_col_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    FOR v_entry_elem IN
      SELECT elem FROM jsonb_array_elements(v_entries) AS elem
    LOOP
      IF jsonb_typeof(v_entry_elem) <> 'object' THEN
        RAISE EXCEPTION 'Each score entry must be a JSON object'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;

      IF NULLIF(btrim(COALESCE(v_entry_elem ->> 'student_id', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Each score entry must specify student_id'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_student_id := (btrim(v_entry_elem ->> 'student_id'))::uuid;
      v_student_ids := array_append(v_student_ids, v_student_id);

      IF v_entry_elem ? 'score' THEN
        v_score_json := v_entry_elem -> 'score';
      ELSIF v_entry_elem ? 'value' THEN
        v_score_json := v_entry_elem -> 'value';
      ELSE
        RAISE EXCEPTION 'Each score entry must provide a finite numeric score'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;

      IF v_score_json IS NULL OR jsonb_typeof(v_score_json) NOT IN ('number', 'string') THEN
        RAISE EXCEPTION 'Score values must be finite non-null numbers'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;

      v_parsed_score := NULLIF(btrim(v_score_json #>> '{}'), '')::numeric;
      IF v_parsed_score IS NULL
         OR v_parsed_score = 'NaN'::numeric
         OR v_parsed_score = 'Infinity'::numeric
         OR v_parsed_score = '-Infinity'::numeric THEN
        RAISE EXCEPTION 'Score values must be finite non-null numbers'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
    END LOOP;

    IF jsonb_array_length(v_entries) > 0 THEN
      v_all_score_updates := v_all_score_updates || jsonb_build_array(
        jsonb_build_object(
          'gradebook_column_id', v_col_id,
          'entries', v_entries
        )
      );
    END IF;
  END LOOP;

  -- 1. Create new columns (AFTER INSERT trigger creates gradebook_column_students rows in this same tx).
  FOR v_col_elem IN
    SELECT elem FROM jsonb_array_elements(p_new_columns) AS elem
  LOOP
    IF jsonb_typeof(v_col_elem) <> 'object' THEN
      RAISE EXCEPTION 'Each new column must be a JSON object'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_name := NULLIF(btrim(COALESCE(v_col_elem ->> 'name', '')), '');
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'New gradebook column name is required'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_slug := NULLIF(btrim(COALESCE(v_col_elem ->> 'slug', '')), '');
    IF v_slug IS NULL THEN
      RAISE EXCEPTION 'New gradebook column slug is required'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_max_score := COALESCE(NULLIF(v_col_elem ->> 'max_score', '')::numeric, 100);
    IF v_max_score = 'NaN'::numeric
       OR v_max_score = 'Infinity'::numeric
       OR v_max_score = '-Infinity'::numeric
       OR v_max_score < 0 THEN
      RAISE EXCEPTION 'New gradebook column max_score must be a finite non-negative number'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_external_data := v_col_elem -> 'external_data';
    IF v_external_data IS NOT NULL
       AND jsonb_typeof(v_external_data) <> 'null'
       AND jsonb_typeof(v_external_data) <> 'object' THEN
      RAISE EXCEPTION 'New gradebook column external_data must be a JSON object or null'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_external_data IS NOT NULL AND jsonb_typeof(v_external_data) = 'null' THEN
      v_external_data := NULL;
    END IF;

    IF v_col_elem ? 'sort_order' AND jsonb_typeof(v_col_elem -> 'sort_order') <> 'null' THEN
      v_sort_order := (v_col_elem ->> 'sort_order')::integer;
    ELSE
      v_sort_order := NULL;
    END IF;

    v_entries := COALESCE(v_col_elem -> 'entries', v_col_elem -> 'student_scores', '[]'::jsonb);
    IF jsonb_typeof(v_entries) <> 'array' THEN
      RAISE EXCEPTION 'New gradebook column entries must be a JSON array'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    FOR v_entry_elem IN
      SELECT elem FROM jsonb_array_elements(v_entries) AS elem
    LOOP
      IF jsonb_typeof(v_entry_elem) <> 'object' THEN
        RAISE EXCEPTION 'Each score entry must be a JSON object'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;

      IF NULLIF(btrim(COALESCE(v_entry_elem ->> 'student_id', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Each score entry must specify student_id'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_student_id := (btrim(v_entry_elem ->> 'student_id'))::uuid;
      v_student_ids := array_append(v_student_ids, v_student_id);

      IF v_entry_elem ? 'score' THEN
        v_score_json := v_entry_elem -> 'score';
      ELSIF v_entry_elem ? 'value' THEN
        v_score_json := v_entry_elem -> 'value';
      ELSE
        RAISE EXCEPTION 'Each score entry must provide a finite numeric score'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;

      IF v_score_json IS NULL OR jsonb_typeof(v_score_json) NOT IN ('number', 'string') THEN
        RAISE EXCEPTION 'Score values must be finite non-null numbers'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;

      v_parsed_score := NULLIF(btrim(v_score_json #>> '{}'), '')::numeric;
      IF v_parsed_score IS NULL
         OR v_parsed_score = 'NaN'::numeric
         OR v_parsed_score = 'Infinity'::numeric
         OR v_parsed_score = '-Infinity'::numeric THEN
        RAISE EXCEPTION 'Score values must be finite non-null numbers'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
    END LOOP;

    INSERT INTO public.gradebook_columns (
      name,
      gradebook_id,
      class_id,
      external_data,
      max_score,
      description,
      dependencies,
      slug,
      sort_order
    ) VALUES (
      v_name,
      p_gradebook_id,
      p_class_id,
      v_external_data,
      v_max_score,
      NULL,
      NULL,
      v_slug,
      v_sort_order
    )
    RETURNING id INTO v_new_column_id;

    v_created_column_ids := array_append(v_created_column_ids, v_new_column_id);

    IF jsonb_array_length(v_entries) > 0 THEN
      v_all_score_updates := v_all_score_updates || jsonb_build_array(
        jsonb_build_object(
          'gradebook_column_id', v_new_column_id,
          'entries', v_entries
        )
      );
    END IF;
  END LOOP;

  -- 2. Update external_data metadata on existing CSV-imported columns in the same transaction.
  FOR v_meta_elem IN
    SELECT elem FROM jsonb_array_elements(p_metadata_updates) AS elem
  LOOP
    v_col_id := (v_meta_elem ->> 'gradebook_column_id')::bigint;
    UPDATE public.gradebook_columns gc
    SET external_data = v_meta_elem -> 'external_data'
    WHERE gc.id = v_col_id
      AND gc.class_id = p_class_id
      AND gc.gradebook_id = p_gradebook_id
      AND gc.external_data ->> 'source' = 'csv';
  END LOOP;

  -- Revalidate that every targeted student_id is currently an active student in p_class_id.
  -- Protects against enrollments disabled between preview and confirm, or forged payloads
  -- targeting staff / disabled / other-class profiles. Any failure rolls back the transaction.
  IF array_length(v_student_ids, 1) IS NOT NULL THEN
    SELECT s.student_id
      INTO v_ineligible_student_id
    FROM (SELECT DISTINCT unnest(v_student_ids) AS student_id) AS s
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.user_roles ur
      WHERE ur.class_id = p_class_id
        AND ur.private_profile_id = s.student_id
        AND ur.role = 'student'
        AND ur.disabled = false
    )
    LIMIT 1;

    IF v_ineligible_student_id IS NOT NULL THEN
      RAISE EXCEPTION 'Student % is not an active student in class %', v_ineligible_student_id, p_class_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;

  -- 3. Verify every requested (gradebook_column_id, student_id) has an existing private cell
  --    before calling import_gradebook_scores, which uses an inner join and would otherwise
  --    silently drop missing cells. Any missing cell rolls back the entire transaction.
  IF jsonb_array_length(v_all_score_updates) > 0 THEN
    SELECT req.gradebook_column_id, req.student_id
      INTO v_missing_col_id, v_missing_student_id
    FROM (
      SELECT DISTINCT
        (col_elem ->> 'gradebook_column_id')::bigint AS gradebook_column_id,
        (btrim(entry_elem ->> 'student_id'))::uuid AS student_id
      FROM jsonb_array_elements(v_all_score_updates) AS col_elem
      CROSS JOIN LATERAL jsonb_array_elements(
        COALESCE(col_elem -> 'entries', col_elem -> 'student_scores', '[]'::jsonb)
      ) AS entry_elem
    ) AS req
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.gradebook_column_students gcs
      WHERE gcs.gradebook_column_id = req.gradebook_column_id
        AND gcs.student_id = req.student_id
        AND gcs.class_id = p_class_id
        AND gcs.is_private = true
    )
    LIMIT 1;

    IF v_missing_col_id IS NOT NULL THEN
      RAISE EXCEPTION 'Missing private gradebook cell for column % and student % in class %',
        v_missing_col_id, v_missing_student_id, p_class_id
        USING ERRCODE = 'P0001';
    END IF;

    PERFORM public.import_gradebook_scores(p_class_id, v_all_score_updates);
  END IF;

  RETURN v_created_column_ids;
END;
$$;

REVOKE ALL ON FUNCTION public.import_gradebook_columns_and_scores(bigint, bigint, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_gradebook_columns_and_scores(bigint, bigint, jsonb, jsonb, jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.import_gradebook_columns_and_scores(bigint, bigint, jsonb, jsonb, jsonb) IS
  'Atomically creates new gradebook columns, updates external_data on existing CSV-imported columns, and imports scores via import_gradebook_scores inside a single transaction. Requires manage_gradebook in p_class_id.';
