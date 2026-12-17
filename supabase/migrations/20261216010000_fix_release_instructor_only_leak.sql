-- Fix GH #1460: Releasing a staff-only (instructor_only) calculated gradebook
-- column briefly leaked the staff-side computed score (which may depend on
-- unreleased inputs) onto student rows (is_private = false) and pushed it over
-- Realtime until background recalculation replaced it 20-45 s later.
--
-- Root cause:
--   1. sync_private_gradebook_column_student() mirrored private -> public rows
--      whenever instructor_only = true, even for calculated columns
--      (gc.score_expression IS NOT NULL).
--   2. release_instructor_only_gradebook_column() set released = true while
--      instructor_only was still true, firing that trigger and copying staff
--      calculated scores onto student rows before clearing instructor_only and
--      queueing student-side recalculation.
--
-- Fix:
--   1. sync_private_gradebook_column_student() now only mirrors/clears manual
--      columns (gc.score_expression IS NULL), never calculated columns.
--   2. release_instructor_only_gradebook_column() handles calculated columns by
--      locking the column row, scrubbing any stale calculated fields on student
--      rows (score, incomplete_values, is_missing, released) while carrying
--      over explicit staff overrides/flags (score_override, is_droppable,
--      is_excused), and atomically setting released = true, instructor_only =
--      false so student-side recalculation runs from released inputs only.
--      Manual instructor_only columns keep their existing snapshot-sync path.

CREATE OR REPLACE FUNCTION public.sync_private_gradebook_column_student()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM new_table
    INNER JOIN old_table ON new_table.id = old_table.id
    INNER JOIN public.gradebook_columns gc ON gc.id = new_table.gradebook_column_id
    WHERE new_table.is_private = true
      AND new_table.released IS DISTINCT FROM old_table.released
      AND gc.score_expression IS NULL
  ) THEN
    RETURN NULL;
  END IF;

  UPDATE public.gradebook_column_students AS gcs
  SET
    score = CASE
      WHEN new_table.score_override IS NOT NULL THEN new_table.score_override
      ELSE new_table.score
    END,
    is_missing = new_table.is_missing,
    is_droppable = new_table.is_droppable,
    is_excused = new_table.is_excused,
    released = true
  FROM new_table
  INNER JOIN old_table ON new_table.id = old_table.id
  INNER JOIN public.gradebook_columns gc ON gc.id = new_table.gradebook_column_id
  WHERE gcs.gradebook_column_id = new_table.gradebook_column_id
    AND gcs.student_id = new_table.student_id
    AND gcs.is_private = false
    AND new_table.is_private = true
    AND new_table.released = true
    AND old_table.released = false
    AND old_table.is_recalculating = false
    AND new_table.is_recalculating = false
    AND gcs.released = false
    AND gc.score_expression IS NULL;

  UPDATE public.gradebook_column_students AS gcs
  SET
    score = NULL,
    is_missing = false,
    is_droppable = false,
    is_excused = false,
    released = false
  FROM new_table
  INNER JOIN old_table ON new_table.id = old_table.id
  INNER JOIN public.gradebook_columns gc ON gc.id = new_table.gradebook_column_id
  WHERE gcs.gradebook_column_id = new_table.gradebook_column_id
    AND gcs.student_id = new_table.student_id
    AND gcs.is_private = false
    AND new_table.is_private = true
    AND new_table.released = false
    AND old_table.released = true
    AND old_table.is_recalculating = false
    AND new_table.is_recalculating = false
    AND gcs.released = true
    AND gc.score_expression IS NULL;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_private_gradebook_column_student() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_private_gradebook_column_student() TO service_role;

CREATE OR REPLACE FUNCTION public.release_instructor_only_gradebook_column(p_column_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_class_id bigint;
  v_score_expression text;
BEGIN
  SELECT class_id
  INTO v_class_id
  FROM public.gradebook_columns
  WHERE id = p_column_id;

  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'Column % does not exist', p_column_id;
  END IF;

  IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_gradebook')) THEN
    RAISE EXCEPTION 'Access denied: insufficient permissions for class %', v_class_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Lock the column row before inspecting score_expression or mutating student
  -- rows so concurrent edits or release calls serialize cleanly.
  SELECT score_expression
  INTO v_score_expression
  FROM public.gradebook_columns
  WHERE id = p_column_id AND instructor_only = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Column % is not an instructor-only column', p_column_id;
  END IF;

  IF v_score_expression IS NOT NULL THEN
    -- Lock private cells in deterministic id order so concurrent override edits
    -- serialize with the snapshot copy below and the instructor_only flag flip.
    PERFORM 1
    FROM public.gradebook_column_students
    WHERE gradebook_column_id = p_column_id
      AND is_private = true
    ORDER BY id
    FOR UPDATE;

    -- Calculated column: never copy staff-computed score, incomplete_values, or
    -- is_missing onto student rows (they may reflect unreleased dependencies).
    -- Scrub any stale calculated fields on student rows and carry over only
    -- explicit staff overrides/flags before making the column visible.
    UPDATE public.gradebook_column_students AS pub
    SET
      score = NULL,
      incomplete_values = NULL,
      is_missing = false,
      released = false,
      score_override = priv.score_override,
      is_droppable = priv.is_droppable,
      is_excused = priv.is_excused
    FROM public.gradebook_column_students AS priv
    WHERE pub.gradebook_column_id = p_column_id
      AND pub.is_private = false
      AND priv.gradebook_column_id = p_column_id
      AND priv.student_id = pub.student_id
      AND priv.is_private = true
      AND (
        pub.score IS NOT NULL
        OR pub.incomplete_values IS NOT NULL
        OR pub.is_missing IS DISTINCT FROM false
        OR pub.released IS DISTINCT FROM false
        OR pub.score_override IS DISTINCT FROM priv.score_override
        OR pub.is_droppable IS DISTINCT FROM priv.is_droppable
        OR pub.is_excused IS DISTINCT FROM priv.is_excused
      );

    -- Atomically mark released and clear instructor_only:
    --   - trigger_update_column_students_released marks private rows released
    --     (sync_private_gradebook_column_student skips calculated columns) and
    --     enqueues dependent columns.
    --   - trigger_recalculate_column_on_score_expression_change observes
    --     instructor_only changing and enqueues student-side recalculation.
    UPDATE public.gradebook_columns
    SET released = true,
        instructor_only = false
    WHERE id = p_column_id;
  ELSE
    -- Manual column: release while still instructor_only (triggers mirror of
    -- private manual scores to student rows), then clear instructor_only.
    UPDATE public.gradebook_columns
    SET released = true
    WHERE id = p_column_id;

    UPDATE public.gradebook_columns
    SET instructor_only = false
    WHERE id = p_column_id;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.release_instructor_only_gradebook_column(p_column_id bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_instructor_only_gradebook_column(p_column_id bigint) TO authenticated, service_role;
