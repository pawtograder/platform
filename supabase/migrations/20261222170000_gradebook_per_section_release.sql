-- Per-section / per-student release for normal (manual/imported) gradebook columns.
--
-- Background: release has historically been column-level. Setting
-- gradebook_columns.released flips EVERY private gradebook_column_students row
-- via update_gradebook_column_students_released(), and the per-row statement
-- trigger sync_private_gradebook_column_student() then syncs/clears each matching
-- public (is_private = false) row. Because that sync trigger already keys on
-- gcs.student_id = new_table.student_id, writing `released` on a SUBSET of private
-- rows correctly syncs only those students' public rows. This RPC exposes that
-- subset write so instructors can release/unrelease the currently-visible
-- (e.g. section-filtered) students without touching the whole class.
--
-- Scope guard: this only applies to NORMAL columns (no score_expression and not
-- instructor_only). Calculated columns derive their release from dependencies, and
-- instructor-only columns use the permanent atomic release_instructor_only_gradebook_column.
--
-- The column-level gradebook_columns.released is intentionally left untouched: a
-- partially-released column simply reads as "mixed" in the UI (derived from the
-- student rows). Mutating it here would re-trigger the column-wide clobber.

CREATE OR REPLACE FUNCTION public.set_gradebook_column_students_released(
  p_column_id bigint,
  p_student_ids jsonb,
  p_released boolean
) RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
DECLARE
  v_class_id bigint;
  v_score_expression text;
  v_instructor_only boolean;
  v_student_ids uuid[];
  v_updated_student_ids uuid[];
  v_invalid text[];
  v_element text;
  rows_to_enqueue jsonb[];
BEGIN
  -- Validate p_student_ids is a JSONB array of UUIDs (mirrors get_gradebook_column_students_bulk)
  IF jsonb_typeof(p_student_ids) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_student_ids must be a JSONB array, got type: %', jsonb_typeof(p_student_ids)
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_invalid := ARRAY[]::text[];
  FOR v_element IN SELECT jsonb_array_elements_text(p_student_ids) LOOP
    IF v_element IS NULL THEN
      v_invalid := array_append(v_invalid, 'null');
      CONTINUE;
    END IF;
    BEGIN
      PERFORM v_element::uuid;
    EXCEPTION WHEN OTHERS THEN
      v_invalid := array_append(v_invalid, v_element);
    END;
  END LOOP;
  IF array_length(v_invalid, 1) > 0 THEN
    RAISE EXCEPTION 'Invalid UUID values in p_student_ids: %', array_to_string(v_invalid, ', ')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Lock the column row before the checks below (as release_instructor_only_gradebook_column
  -- does), so a concurrent switch to staff-only or calculated either commits first and is
  -- refused here, or waits until this release has committed.
  SELECT class_id, score_expression, COALESCE(instructor_only, false)
    INTO v_class_id, v_score_expression, v_instructor_only
  FROM public.gradebook_columns
  WHERE id = p_column_id
  FOR UPDATE;

  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'Column % does not exist', p_column_id;
  END IF;

  -- #1010: all staff gradebook mutations (including releasing columns) require manage_gradebook.
  IF auth.role() IS DISTINCT FROM 'service_role'
     AND v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_gradebook')) THEN
    RAISE EXCEPTION 'Access denied: manage_gradebook required for class %', v_class_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Scope guard: only normal columns support per-student release.
  IF v_score_expression IS NOT NULL OR v_instructor_only THEN
    RAISE EXCEPTION 'Per-student release is only supported for normal columns (no score expression, not instructor-only). Column % does not qualify.', p_column_id
      USING ERRCODE = 'feature_not_supported';
  END IF;

  SELECT array_agg(DISTINCT e::uuid)
    INTO v_student_ids
  FROM jsonb_array_elements_text(p_student_ids) AS e;

  IF v_student_ids IS NULL OR array_length(v_student_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  -- Flip released on the PRIVATE rows for the requested students. The per-row
  -- sync_private_gradebook_column_student() statement trigger fires from this UPDATE
  -- and syncs (released = true) or clears (released = false) the matching public rows.
  WITH updated AS (
    UPDATE public.gradebook_column_students gcs
    SET released = p_released
    WHERE gcs.gradebook_column_id = p_column_id
      AND gcs.class_id = v_class_id
      AND gcs.is_private = true
      AND gcs.student_id = ANY(v_student_ids)
      AND gcs.released IS DISTINCT FROM p_released
    RETURNING gcs.student_id
  )
  SELECT array_agg(DISTINCT student_id)
    INTO v_updated_student_ids
  FROM updated;

  IF v_updated_student_ids IS NULL OR array_length(v_updated_student_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  -- Enqueue recalculation for columns that depend on this one, scoped to the affected
  -- students' public rows (mirrors 20260410160000_enqueue_dependents_on_column_release),
  -- plus private rows when a dependent expression inspects is_released(...).
  WITH dep_rows AS (
    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM public.gradebook_columns gc
    JOIN public.gradebook_column_students gcs
      ON gcs.gradebook_column_id = gc.id
      AND gcs.class_id = v_class_id
      AND (
        gcs.is_private = false
        OR (gcs.is_private = true AND (
          gc.score_expression ~ '\mis_released\s*\('
          OR EXISTS (SELECT 1 FROM public.gradebooks g
                     WHERE g.id = gc.gradebook_id AND g.expression_prefix ~ '\mis_released\s*\(')
        ))
      )
    WHERE gc.class_id = v_class_id
      AND gc.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[p_column_id]::bigint[])
      AND gcs.student_id = ANY(v_updated_student_ids)
  )
  SELECT array_agg(
    jsonb_build_object(
      'class_id', class_id,
      'gradebook_id', gradebook_id,
      'student_id', student_id,
      'is_private', is_private,
      'source', 'deps_update'
    )
  )
  INTO rows_to_enqueue
  FROM dep_rows;

  IF rows_to_enqueue IS NOT NULL AND array_length(rows_to_enqueue, 1) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(rows_to_enqueue);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.set_gradebook_column_students_released(bigint, jsonb, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_gradebook_column_students_released(bigint, jsonb, boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.set_gradebook_column_students_released(bigint, jsonb, boolean) IS
'Release or unrelease a normal (no score_expression, not instructor_only) gradebook column for a SUBSET of students (e.g. a section-filtered view). Requires manage_gradebook (#1010). Writes released on the private rows; the existing per-row sync trigger propagates to the public rows. Enqueues dependent-column recalculation for the affected students. The column-level released flag is intentionally not mutated.';

-- Keep whole-column release/unrelease in sync with per-section release and is_released(...):
-- 1. If a column is partially released via set_gradebook_column_students_released() while
--    gradebook_columns.released stays false (or partially unreleased while released stays true),
--    a subsequent whole-column UPDATE OF released changes student rows even though
--    NEW.released IS NOT DISTINCT FROM OLD.released. Key dependent enqueueing off the rows
--    actually updated rather than NEW.released IS DISTINCT FROM OLD.released.
-- 2. Dependent columns whose score_expression (or gradebook expression_prefix) uses is_released(...)
--    also depend on released during private calculation, so enqueue their is_private = true rows alongside public rows.
CREATE OR REPLACE FUNCTION public.update_gradebook_column_students_released()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_updated_student_ids uuid[];
  rows_to_enqueue jsonb[];
BEGIN
  WITH updated AS (
    UPDATE public.gradebook_column_students gcs
    SET released = NEW.released
    WHERE gcs.gradebook_column_id = NEW.id
      AND gcs.class_id = NEW.class_id
      AND gcs.is_private = true
      AND gcs.released IS DISTINCT FROM NEW.released
    RETURNING gcs.student_id
  )
  SELECT array_agg(DISTINCT student_id)
    INTO v_updated_student_ids
  FROM updated;

  IF v_updated_student_ids IS NOT NULL AND array_length(v_updated_student_ids, 1) > 0 THEN
    WITH dep_rows AS (
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_columns gc
      JOIN public.gradebook_column_students gcs
        ON gcs.gradebook_column_id = gc.id
        AND gcs.class_id = NEW.class_id
        AND (
          gcs.is_private = false
          OR (gcs.is_private = true AND (
          gc.score_expression ~ '\mis_released\s*\('
          OR EXISTS (SELECT 1 FROM public.gradebooks g
                     WHERE g.id = gc.gradebook_id AND g.expression_prefix ~ '\mis_released\s*\(')
        ))
        )
      WHERE gc.class_id = NEW.class_id
        AND gc.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[NEW.id]::bigint[])
        AND gcs.student_id = ANY(v_updated_student_ids)
    )
    SELECT array_agg(
      jsonb_build_object(
        'class_id', class_id,
        'gradebook_id', gradebook_id,
        'student_id', student_id,
        'is_private', is_private,
        'source', 'deps_update'
      )
    )
    INTO rows_to_enqueue
    FROM dep_rows;

    IF rows_to_enqueue IS NOT NULL AND array_length(rows_to_enqueue, 1) > 0 THEN
      PERFORM public.enqueue_gradebook_row_recalculation_batch(rows_to_enqueue);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- A release change on a normal column's cell can change what is_released(...) returns, so the
-- private (staff) rows of dependents that use is_released must be recalculated too, whatever path
-- wrote the change: this RPC, a whole-column release, a cell edit
-- (update_gradebook_column_student_with_recalc) or cli_bulk_update_gradebook_cells. Before this,
-- the trigger below only enqueued the public row, so release-only edits left staff calculations
-- stale. Based on the definition in 20251102112812_reduce-rt-spam.sql (the latest; unchanged
-- since); the public-row part is kept as it was.
--
-- Loop guard: the private enqueue considers only cells of normal columns (no score_expression,
-- not instructor_only). The recalculation worker writes only calculated columns' cells, so the
-- `released` values it writes never enqueue another private recalculation. Those are also the
-- only cells for which is_released(...) can return true (cellReleasedToStudent in
-- supabase/functions/gradebook-column-recalculate/expression/shared.ts), so nothing else needs it.
CREATE OR REPLACE FUNCTION public.enqueue_recalc_on_released_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
DECLARE
  rows_to_enqueue jsonb[];
  r RECORD;
BEGIN
  -- Only process UPDATE operations
  IF TG_OP != 'UPDATE' THEN
    RETURN NULL;
  END IF;

  -- Collect unique students where released changed for is_private = false rows
  -- and enqueue recalculation for is_private = false
  rows_to_enqueue := ARRAY[]::jsonb[];

  FOR r IN (
    SELECT DISTINCT
      new_rec.class_id,
      new_rec.gradebook_id,
      new_rec.student_id
    FROM new_table new_rec
    INNER JOIN old_table old_rec ON new_rec.id = old_rec.id
    WHERE new_rec.released IS DISTINCT FROM old_rec.released
      -- Skip rows that are currently being recalculated
      AND NOT EXISTS (
        SELECT 1 FROM public.gradebook_row_recalc_state rs
        WHERE rs.class_id = new_rec.class_id
          AND rs.gradebook_id = new_rec.gradebook_id
          AND rs.student_id = new_rec.student_id
          AND rs.is_private = false
          AND rs.is_recalculating = true
      )
  ) LOOP
    -- Avoid duplicates
    IF NOT EXISTS (
      SELECT 1 FROM unnest(rows_to_enqueue) AS existing
      WHERE (existing->>'class_id')::bigint = r.class_id
        AND (existing->>'gradebook_id')::bigint = r.gradebook_id
        AND (existing->>'student_id')::uuid = r.student_id
        AND (existing->>'is_private')::boolean = false
    ) THEN
      rows_to_enqueue := array_append(rows_to_enqueue,
        jsonb_build_object(
          'class_id', r.class_id,
          'gradebook_id', r.gradebook_id,
          'student_id', r.student_id,
          'is_private', false
        )
      );
    END IF;
  END LOOP;

  -- Private rows of students whose normal-column cell changed `released` and who have a
  -- dependent column that uses is_released(...) in its expression or the gradebook prefix.
  SELECT rows_to_enqueue || COALESCE(array_agg(
    jsonb_build_object(
      'class_id', d.class_id,
      'gradebook_id', d.gradebook_id,
      'student_id', d.student_id,
      'is_private', true,
      'source', 'deps_update'
    )
  ), ARRAY[]::jsonb[])
  INTO rows_to_enqueue
  FROM (
    SELECT DISTINCT new_rec.class_id, new_rec.gradebook_id, new_rec.student_id
    FROM new_table new_rec
    INNER JOIN old_table old_rec ON new_rec.id = old_rec.id
    INNER JOIN public.gradebook_columns src ON src.id = new_rec.gradebook_column_id
    WHERE new_rec.released IS DISTINCT FROM old_rec.released
      AND src.score_expression IS NULL
      AND COALESCE(src.instructor_only, false) = false
      AND EXISTS (
        SELECT 1
        FROM public.gradebook_columns dep
        LEFT JOIN public.gradebooks g ON g.id = dep.gradebook_id
        WHERE dep.gradebook_id = src.gradebook_id
          AND dep.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[src.id]::bigint[])
          AND (dep.score_expression ~ '\mis_released\s*\(' OR g.expression_prefix ~ '\mis_released\s*\(')
      )
  ) d;

  -- Batch enqueue all rows in a single call
  IF array_length(rows_to_enqueue, 1) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(rows_to_enqueue);
  END IF;

  RETURN NULL;
END;
$$;

COMMENT ON TRIGGER trigger_enqueue_recalc_on_released_change ON public.gradebook_column_students
  IS 'Statement-level trigger: when released changes on any cell, enqueues the student''s public row; when it changes on a normal column''s cell with an is_released(...) dependent, also enqueues the private row.';

-- Making a normal column staff-only unreleases it for every student, whichever client does it.
--
-- The web edit dialog sends released = false with instructor_only = true, which fires
-- trigger_update_column_students_released (AFTER UPDATE OF released) and unreleases every cell.
-- The CLI and a direct UPDATE send instructor_only alone, so that trigger never fired: cells
-- released per student (set_gradebook_column_students_released, a cell edit or a CLI bulk edit)
-- stayed released, their public rows kept the score, and a later release of the staff-only column
-- skipped those cells (already released), so their students kept the old score.
--
-- BEFORE: clear the column flag, as the web dialog does.
-- AFTER: for a normal column (no score_expression), unrelease every private cell, so
-- sync_private_gradebook_column_student clears the public rows the usual way, then clear any public
-- row still holding a value. Nothing more to queue: an instructor_only change already queues every
-- student's private and public row (recalculate_gradebook_column_for_all_students_statement), which
-- recalculates the dependents, is_released(...) ones included. Calculated columns are left alone:
-- their private `released` is bookkeeping.
CREATE OR REPLACE FUNCTION public.gradebook_column_staff_only_clear_release_flag()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $$
BEGIN
  NEW.released := false;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_column_staff_only_clear_release_flag() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.gradebook_column_staff_only_unrelease_cells()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
BEGIN
  IF NEW.score_expression IS NOT NULL THEN
    RETURN NULL;
  END IF;

  UPDATE public.gradebook_column_students gcs
  SET released = false
  WHERE gcs.gradebook_column_id = NEW.id
    AND gcs.class_id = NEW.class_id
    AND gcs.is_private = true
    AND gcs.released = true;

  -- Students see nothing of a staff-only column until it is released.
  UPDATE public.gradebook_column_students gcs
  SET score = NULL,
      is_missing = false,
      is_droppable = false,
      is_excused = false,
      released = false
  WHERE gcs.gradebook_column_id = NEW.id
    AND gcs.class_id = NEW.class_id
    AND gcs.is_private = false
    AND (gcs.released OR gcs.score IS NOT NULL OR gcs.is_missing OR gcs.is_droppable OR gcs.is_excused);

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_column_staff_only_unrelease_cells() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_gradebook_column_staff_only_clear_release_flag ON public.gradebook_columns;
CREATE TRIGGER trigger_gradebook_column_staff_only_clear_release_flag
  BEFORE UPDATE OF instructor_only ON public.gradebook_columns
  FOR EACH ROW
  WHEN (NEW.instructor_only IS TRUE AND OLD.instructor_only IS NOT TRUE)
  EXECUTE FUNCTION public.gradebook_column_staff_only_clear_release_flag();

DROP TRIGGER IF EXISTS trigger_gradebook_column_staff_only_unrelease_cells ON public.gradebook_columns;
CREATE TRIGGER trigger_gradebook_column_staff_only_unrelease_cells
  AFTER UPDATE OF instructor_only ON public.gradebook_columns
  FOR EACH ROW
  WHEN (NEW.instructor_only IS TRUE AND OLD.instructor_only IS NOT TRUE)
  EXECUTE FUNCTION public.gradebook_column_staff_only_unrelease_cells();

COMMENT ON TRIGGER trigger_gradebook_column_staff_only_unrelease_cells ON public.gradebook_columns IS
  'When a normal column becomes staff-only (any client), unreleases every private cell and clears the public rows. The BEFORE trigger trigger_gradebook_column_staff_only_clear_release_flag clears the column flag.';
