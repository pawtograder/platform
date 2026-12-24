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

-- Each migration file runs in one transaction (psql --single-transaction in the deploy image, and
-- the supabase CLI). In order, this one takes locks on gradebook_column_students (COMMENT ON
-- TRIGGER), on gradebook_columns (DROP and CREATE TRIGGER), and on gradebook_column_students again
-- (the one-time cleanup UPDATEs). Wait at most 5 seconds for each lock, then fail instead of
-- queueing every gradebook reader behind it. The timeout bounds each wait, not the total time.
SET LOCAL lock_timeout = '5s';

-- Clears the public (student) rows of a normal column, for the given students or all of them
-- (p_student_ids NULL), that still hold anything a student could read, and returns the students
-- whose row it cleared. is_missing, is_droppable and is_excused are left out of the test:
-- is_droppable defaults to true on every row, and a release copies all three from the private row.
--
-- A cleared score or override changes what the column's dependents compute for those students, so
-- with p_queue_dependents their public rows are queued (source 'deps_update') when the column has
-- dependents. A row whose `released` this flips is left to trigger_enqueue_recalc_on_released_change,
-- which fires for it, so no student is queued twice, except when that row's recalculation is already
-- queued or running: the trigger skips such a row, and a worker that read the old score before this
-- commits would write a stale total, so this queues it instead. Private rows are not queued: the
-- private calculation reads private cells, and these rows' release flags were already false.
CREATE OR REPLACE FUNCTION public.gradebook_column_clear_public_cells(
  p_column_id bigint,
  p_class_id bigint,
  p_student_ids uuid[],
  p_queue_dependents boolean
) RETURNS uuid[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_cleared uuid[];
  v_to_queue uuid[];
  v_rows jsonb[];
BEGIN
  WITH targets AS (
    SELECT gcs.id, gcs.student_id, gcs.released,
           EXISTS (
             SELECT 1 FROM public.gradebook_row_recalc_state rs
             WHERE rs.class_id = gcs.class_id
               AND rs.gradebook_id = gcs.gradebook_id
               AND rs.student_id = gcs.student_id
               AND rs.is_private = false
               AND rs.is_recalculating
           ) AS recalculating
    FROM public.gradebook_column_students gcs
    WHERE gcs.gradebook_column_id = p_column_id
      AND gcs.class_id = p_class_id
      AND gcs.is_private = false
      AND (p_student_ids IS NULL OR gcs.student_id = ANY(p_student_ids))
      AND (gcs.released OR gcs.score IS NOT NULL OR gcs.score_override IS NOT NULL
           OR gcs.score_override_note IS NOT NULL OR gcs.incomplete_values IS NOT NULL)
  ),
  cleared AS (
    UPDATE public.gradebook_column_students gcs
    SET score = NULL,
        score_override = NULL,
        score_override_note = NULL,
        incomplete_values = NULL,
        is_missing = false,
        is_droppable = false,
        is_excused = false,
        released = false
    FROM targets t
    WHERE gcs.id = t.id
    RETURNING t.student_id, t.released AS was_released, t.recalculating AS was_recalculating
  )
  SELECT array_agg(DISTINCT student_id),
         array_agg(DISTINCT student_id) FILTER (WHERE NOT was_released OR was_recalculating)
    INTO v_cleared, v_to_queue
  FROM cleared;

  IF p_queue_dependents AND v_to_queue IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.gradebook_columns c
    JOIN public.gradebook_columns dep ON dep.gradebook_id = c.gradebook_id
    WHERE c.id = p_column_id
      AND dep.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[p_column_id]::bigint[])
  ) THEN
    SELECT array_agg(jsonb_build_object(
      'class_id', r.class_id,
      'gradebook_id', r.gradebook_id,
      'student_id', r.student_id,
      'is_private', false,
      'source', 'deps_update'
    ))
    INTO v_rows
    FROM (
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id
      FROM public.gradebook_column_students gcs
      WHERE gcs.gradebook_column_id = p_column_id
        AND gcs.is_private = false
        AND gcs.student_id = ANY(v_to_queue)
    ) r;
    IF v_rows IS NOT NULL THEN
      PERFORM public.enqueue_gradebook_row_recalculation_batch(v_rows);
    END IF;
  END IF;

  RETURN COALESCE(v_cleared, ARRAY[]::uuid[]);
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_column_clear_public_cells(bigint, bigint, uuid[], boolean) FROM PUBLIC, anon, authenticated;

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
  v_invalid text[];
  v_element text;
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
  UPDATE public.gradebook_column_students gcs
  SET released = p_released
  WHERE gcs.gradebook_column_id = p_column_id
    AND gcs.class_id = v_class_id
    AND gcs.is_private = true
    AND gcs.student_id = ANY(v_student_ids)
    AND gcs.released IS DISTINCT FROM p_released;

  -- Unreleasing a student whose private cell is already unreleased changes nothing above, so the
  -- mirror never runs. Clear any public row of the requested students that still holds a value
  -- (for example an override copied there while the column was calculated), so repeating the
  -- unrelease cleans up.
  IF NOT p_released THEN
    PERFORM public.gradebook_column_clear_public_cells(p_column_id, v_class_id, v_student_ids, true);
  END IF;

  -- No enqueue here: trigger_enqueue_recalc_on_released_change fires on the UPDATE above and
  -- queues each affected student once (see enqueue_recalc_on_released_change below).
END;
$$;

REVOKE ALL ON FUNCTION public.set_gradebook_column_students_released(bigint, jsonb, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_gradebook_column_students_released(bigint, jsonb, boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.set_gradebook_column_students_released(bigint, jsonb, boolean) IS
'Release or unrelease a normal (no score_expression, not instructor_only) gradebook column for a SUBSET of students (e.g. a section-filtered view). Requires manage_gradebook (#1010). Writes released on the private rows; the existing per-row sync trigger propagates to the public rows. Dependent-column recalculation for the affected students is queued by trigger_enqueue_recalc_on_released_change. The column-level released flag is intentionally not mutated.';

-- Keep whole-column release/unrelease in sync with per-section release and is_released(...):
-- 1. If a column is partially released via set_gradebook_column_students_released() while
--    gradebook_columns.released stays false (or partially unreleased while released stays true),
--    a subsequent whole-column UPDATE OF released changes student rows even though
--    NEW.released IS NOT DISTINCT FROM OLD.released. Key dependent enqueueing off the rows
--    actually updated rather than NEW.released IS DISTINCT FROM OLD.released.
-- 2. For a normal column (no score_expression, not instructor_only) the UPDATE below fires
--    trigger_enqueue_recalc_on_released_change, which queues each affected student's dependent
--    rows once (the private row too when a dependent uses is_released(...)). Queueing them here
--    as well sent every message twice, so this function only queues for the other columns, as
--    20260410160000_enqueue_dependents_on_column_release did.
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

  -- As in set_gradebook_column_students_released: an unrelease of a normal column also clears
  -- public rows still holding a value, even when no private cell changed.
  IF NOT NEW.released AND NEW.score_expression IS NULL THEN
    PERFORM public.gradebook_column_clear_public_cells(NEW.id, NEW.class_id, NULL, NOT COALESCE(NEW.instructor_only, false));
  END IF;

  IF (NEW.score_expression IS NOT NULL OR COALESCE(NEW.instructor_only, false))
     AND v_updated_student_ids IS NOT NULL AND array_length(v_updated_student_ids, 1) > 0 THEN
    WITH dep_rows AS (
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id
      FROM public.gradebook_columns gc
      JOIN public.gradebook_column_students gcs
        ON gcs.gradebook_column_id = gc.id
        AND gcs.class_id = NEW.class_id
        AND gcs.is_private = false
      WHERE gc.class_id = NEW.class_id
        AND gc.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[NEW.id]::bigint[])
        AND gcs.student_id = ANY(v_updated_student_ids)
    )
    SELECT array_agg(
      jsonb_build_object(
        'class_id', class_id,
        'gradebook_id', gradebook_id,
        'student_id', student_id,
        'is_private', false,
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

-- enqueue_gradebook_row_recalculation_batch, from 20261217080000_cli_gradebook_bulk_rpcs.sql, with
-- one change: a private row's public row is looked up in a set built once from p_rows, instead of
-- scanning p_rows for every private row. The release trigger below sends one private row per
-- student when a dependent uses is_released(...), so a whole-column release took time quadratic in
-- the class size: on a local database the call took 683 ms for 1,500 private rows and 2,482 ms for
-- 3,000, and 122 ms and 306 ms with the set. Gating, locks, messages and state writes are unchanged;
-- the keys use the same casts as the scan did. Security attributes and grants are unchanged by
-- CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION public.enqueue_gradebook_row_recalculation_batch(p_rows jsonb[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  row_rec jsonb;
  row_message jsonb;
  messages jsonb[];
  rows_to_insert jsonb[];
  class_id_val bigint;
  gradebook_id_val bigint;
  student_id_val uuid;
  is_private_val boolean;
  source_val text;
  skipped_count integer := 0;
  opposite_privacy_rows jsonb[] := ARRAY[]::jsonb[];
  lock_key bigint;
  public_keys jsonb;
BEGIN
  -- Take every per-row advisory lock this call needs up front, in one sorted order: each input
  -- row, plus the public row that a private row also enqueues. The loops below lock row by row in
  -- input order, private rows before their public rows; two concurrent callers whose inputs list
  -- the same students differently (a private-only batch against a release trigger's public rows,
  -- say) could then each hold a lock the other needs. Sorted, the later acquisitions are re-entrant.
  -- cli_bulk_update_gradebook_cells pre-locks in this same order.
  FOR lock_key IN
    SELECT hashtextextended(
             k.class_id::text || ':' || k.gradebook_id::text || ':' || k.student_id::text || ':' || k.is_private::text,
             42)::bigint
    FROM (
      SELECT DISTINCT
        (r->>'class_id')::bigint AS class_id,
        (r->>'gradebook_id')::bigint AS gradebook_id,
        (r->>'student_id')::uuid AS student_id,
        p.is_private
      FROM unnest(p_rows) AS r
      CROSS JOIN LATERAL (
        SELECT (r->>'is_private')::boolean
        UNION
        SELECT false WHERE (r->>'is_private')::boolean
      ) AS p(is_private)
    ) k
    ORDER BY k.class_id, k.gradebook_id, k.student_id, k.is_private
  LOOP
    PERFORM pg_advisory_xact_lock(lock_key);
  END LOOP;

  -- The public rows already in p_rows, as a set: a private row adds its public row only when that
  -- row is not among them. Looking each one up in p_rows took time quadratic in the batch size.
  SELECT COALESCE(jsonb_object_agg(k.key, true), '{}'::jsonb)
  INTO public_keys
  FROM (
    SELECT DISTINCT
      (r->>'class_id')::bigint::text || ':' || (r->>'gradebook_id')::bigint::text || ':' || (r->>'student_id')::uuid::text AS key
    FROM unnest(p_rows) AS r
    WHERE (r->>'is_private')::boolean = false
  ) k;

  messages := ARRAY[]::jsonb[];
  rows_to_insert := ARRAY[]::jsonb[];

  FOREACH row_rec IN ARRAY p_rows
  LOOP
    class_id_val := (row_rec->>'class_id')::bigint;
    gradebook_id_val := (row_rec->>'gradebook_id')::bigint;
    student_id_val := (row_rec->>'student_id')::uuid;
    is_private_val := (row_rec->>'is_private')::boolean;
    source_val := COALESCE(row_rec->>'source', '');

    -- Per-row advisory lock to avoid duplicate enqueues under concurrency
    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        class_id_val::text || ':' || gradebook_id_val::text || ':' || student_id_val::text || ':' || is_private_val::text,
        42
      )::bigint
    );

    -- Gating rules:
    -- - If row is currently recalculating, allow re-enqueue
    -- - If source is 'deps_update', always enqueue (deps changed, stale calc must be redone)
    -- - Else if row is already dirty (and not recalculating), skip enqueue
    IF source_val != 'deps_update' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.gradebook_row_recalc_state s
        WHERE s.class_id = class_id_val
          AND s.gradebook_id = gradebook_id_val
          AND s.student_id = student_id_val
          AND s.is_private = is_private_val
          AND s.is_recalculating = true
      ) THEN
        IF EXISTS (
          SELECT 1 FROM public.gradebook_row_recalc_state s
          WHERE s.class_id = class_id_val
            AND s.gradebook_id = gradebook_id_val
            AND s.student_id = student_id_val
            AND s.is_private = is_private_val
            AND s.dirty = true
            AND s.is_recalculating = false
        ) THEN
          skipped_count := skipped_count + 1;
          CONTINUE;
        END IF;
      END IF;
    END IF;

    -- Build message for queue
    row_message := jsonb_build_object(
      'class_id', class_id_val,
      'gradebook_id', gradebook_id_val,
      'student_id', student_id_val,
      'is_private', is_private_val
    );
    messages := array_append(messages, row_message);
    rows_to_insert := array_append(rows_to_insert, row_rec);

    -- If is_private=true, also enqueue is_private=false
    IF is_private_val = true THEN
      IF NOT public_keys ? (class_id_val::text || ':' || gradebook_id_val::text || ':' || student_id_val::text) THEN
        opposite_privacy_rows := array_append(opposite_privacy_rows,
          jsonb_build_object(
            'class_id', class_id_val,
            'gradebook_id', gradebook_id_val,
            'student_id', student_id_val,
            'is_private', false,
            'source', source_val
          )
        );
      END IF;
    END IF;
  END LOOP;

  -- Process opposite privacy rows with same gating logic
  IF array_length(opposite_privacy_rows, 1) > 0 THEN
    FOREACH row_rec IN ARRAY opposite_privacy_rows
    LOOP
      class_id_val := (row_rec->>'class_id')::bigint;
      gradebook_id_val := (row_rec->>'gradebook_id')::bigint;
      student_id_val := (row_rec->>'student_id')::uuid;
      is_private_val := false;
      source_val := COALESCE(row_rec->>'source', '');

      PERFORM pg_advisory_xact_lock(
        hashtextextended(
          class_id_val::text || ':' || gradebook_id_val::text || ':' || student_id_val::text || ':false',
          42
        )::bigint
      );

      IF source_val != 'deps_update' THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.gradebook_row_recalc_state s
          WHERE s.class_id = class_id_val
            AND s.gradebook_id = gradebook_id_val
            AND s.student_id = student_id_val
            AND s.is_private = false
            AND s.is_recalculating = true
        ) THEN
          IF EXISTS (
            SELECT 1 FROM public.gradebook_row_recalc_state s
            WHERE s.class_id = class_id_val
              AND s.gradebook_id = gradebook_id_val
              AND s.student_id = student_id_val
              AND s.is_private = false
              AND s.dirty = true
              AND s.is_recalculating = false
          ) THEN
            CONTINUE;
          END IF;
        END IF;
      END IF;

      row_message := jsonb_build_object(
        'class_id', class_id_val,
        'gradebook_id', gradebook_id_val,
        'student_id', student_id_val,
        'is_private', false
      );
      messages := array_append(messages, row_message);
      rows_to_insert := array_append(rows_to_insert, row_rec);
    END LOOP;
  END IF;

  IF array_length(messages, 1) > 0 THEN
    PERFORM pgmq_public.send_batch(
      queue_name := 'gradebook_row_recalculate',
      messages := messages
    );
  END IF;

  IF array_length(rows_to_insert, 1) > 0 THEN
    INSERT INTO public.gradebook_row_recalc_state (
      class_id, gradebook_id, student_id, is_private, dirty, is_recalculating, version
    )
    SELECT DISTINCT ON (class_id, gradebook_id, student_id, is_private)
      (r->>'class_id')::bigint AS class_id,
      (r->>'gradebook_id')::bigint AS gradebook_id,
      (r->>'student_id')::uuid AS student_id,
      (r->>'is_private')::boolean AS is_private,
      true,
      true,
      1
    FROM unnest(rows_to_insert) AS r
    ORDER BY class_id, gradebook_id, student_id, is_private
    ON CONFLICT (class_id, gradebook_id, student_id, is_private)
    DO UPDATE SET
      dirty = true,
      is_recalculating = true,
      version = public.gradebook_row_recalc_state.version + 1,
      updated_at = now();
  END IF;
END;
$function$;

-- A release change on a normal column's cell can change what is_released(...) returns, so the
-- private (staff) rows of dependents that use is_released must be recalculated too, whatever path
-- wrote the change: set_gradebook_column_students_released, a whole-column release, a cell edit
-- (update_gradebook_column_student_with_recalc) or cli_bulk_update_gradebook_cells. Before this,
-- the trigger below only enqueued the public row, so release-only edits left staff calculations
-- stale. Based on the definition in 20251102112812_reduce-rt-spam.sql (the latest; unchanged
-- since).
--
-- This trigger is the only enqueue for a release change on a normal column (the RPC and the
-- whole-column trigger leave it to this one), and it queues each student once:
-- * A normal column's private cell changed and a dependent uses is_released(...): the private row,
--   source 'deps_update'. enqueue_gradebook_row_recalculation_batch adds the public row.
-- * A normal column's private cell changed and the column has another dependent: the public row,
--   source 'deps_update', so a recalculation already queued or running does not swallow it (as
--   20260410160000_enqueue_dependents_on_column_release does for whole-column releases).
-- * Any other change: the public row, skipped while that row is recalculating, as before. This
--   covers the public rows that sync_private_gradebook_column_student writes right after the
--   private ones: trigger_enqueue_recalc_on_released_change sorts before
--   trigger_sync_private_gradebook_column_student, so the private statement has already marked
--   the public row as recalculating and the second statement adds nothing.
--
-- "Uses is_released" means the word appears anywhere in the dependent's expression or the
-- gradebook prefix, so an alias such as `shown = is_released` counts too. A false match costs one
-- extra message per student.
--
-- Loop guard: the 'deps_update' entries come only from cells of normal columns (no
-- score_expression, not instructor_only). The recalculation worker writes only calculated
-- columns' cells, so the `released` values it writes never reach them. Those are also the only
-- cells for which is_released(...) can return true (cellReleasedToStudent in
-- supabase/functions/gradebook-column-recalculate/expression/shared.ts).
CREATE OR REPLACE FUNCTION public.enqueue_recalc_on_released_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
DECLARE
  rows_to_enqueue jsonb[];
BEGIN
  -- Only process UPDATE operations
  IF TG_OP != 'UPDATE' THEN
    RETURN NULL;
  END IF;

  WITH changed AS (
    SELECT new_rec.class_id, new_rec.gradebook_id, new_rec.student_id, new_rec.is_private,
           new_rec.gradebook_column_id
    FROM new_table new_rec
    INNER JOIN old_table old_rec ON new_rec.id = old_rec.id
    WHERE new_rec.released IS DISTINCT FROM old_rec.released
  ),
  src AS (
    SELECT c.id,
           c.score_expression IS NULL AND COALESCE(c.instructor_only, false) = false AS is_normal,
           EXISTS (
             SELECT 1 FROM public.gradebook_columns dep
             WHERE dep.gradebook_id = c.gradebook_id
               AND dep.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[c.id]::bigint[])
           ) AS has_dependent,
           EXISTS (
             SELECT 1
             FROM public.gradebook_columns dep
             LEFT JOIN public.gradebooks g ON g.id = dep.gradebook_id
             WHERE dep.gradebook_id = c.gradebook_id
               AND dep.dependencies->'gradebook_columns' @> to_jsonb(ARRAY[c.id]::bigint[])
               AND (dep.score_expression ~ '\mis_released\M' OR g.expression_prefix ~ '\mis_released\M')
           ) AS has_is_released_dependent
    FROM public.gradebook_columns c
    WHERE c.id IN (SELECT DISTINCT gradebook_column_id FROM changed)
  ),
  per_student AS (
    SELECT ch.class_id, ch.gradebook_id, ch.student_id,
           bool_or(ch.is_private AND s.is_normal AND s.has_is_released_dependent) AS queue_private,
           bool_or(ch.is_private AND s.is_normal AND s.has_dependent) AS queue_public_deps
    FROM changed ch
    INNER JOIN src s ON s.id = ch.gradebook_column_id
    GROUP BY ch.class_id, ch.gradebook_id, ch.student_id
  )
  SELECT array_agg(
    CASE
      WHEN p.queue_private THEN jsonb_build_object(
        'class_id', p.class_id, 'gradebook_id', p.gradebook_id, 'student_id', p.student_id,
        'is_private', true, 'source', 'deps_update')
      WHEN p.queue_public_deps THEN jsonb_build_object(
        'class_id', p.class_id, 'gradebook_id', p.gradebook_id, 'student_id', p.student_id,
        'is_private', false, 'source', 'deps_update')
      ELSE jsonb_build_object(
        'class_id', p.class_id, 'gradebook_id', p.gradebook_id, 'student_id', p.student_id,
        'is_private', false)
    END
  )
  INTO rows_to_enqueue
  FROM per_student p
  WHERE p.queue_private
     OR p.queue_public_deps
     -- Skip rows that are currently being recalculated
     OR NOT EXISTS (
       SELECT 1 FROM public.gradebook_row_recalc_state rs
       WHERE rs.class_id = p.class_id
         AND rs.gradebook_id = p.gradebook_id
         AND rs.student_id = p.student_id
         AND rs.is_private = false
         AND rs.is_recalculating = true
     );

  -- Batch enqueue all rows in a single call
  IF rows_to_enqueue IS NOT NULL AND array_length(rows_to_enqueue, 1) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(rows_to_enqueue);
  END IF;

  RETURN NULL;
END;
$$;

COMMENT ON TRIGGER trigger_enqueue_recalc_on_released_change ON public.gradebook_column_students
  IS 'Statement-level trigger: when released changes on a cell, queues the student once. A normal column''s private cell with an is_released(...) dependent queues the private row (the batch adds the public one); one with another dependent queues the public row with source deps_update; anything else queues the public row unless it is recalculating.';

-- The normal-column mirror (definition from 20261216010000_fix_release_instructor_only_leak.sql)
-- now also clears the public score_override, score_override_note and incomplete_values on release
-- and on unrelease. A column that used to be calculated can hold an override on its public rows
-- (release_instructor_only_gradebook_column copies it there), and the mirror only ever wrote score,
-- so after the formula was removed, unreleasing a student left that override readable, and a
-- release showed it in place of the mirrored score. For a normal column the public score already
-- carries the private override.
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
    score_override = NULL,
    score_override_note = NULL,
    incomplete_values = NULL,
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
    score_override = NULL,
    score_override_note = NULL,
    incomplete_values = NULL,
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
    AND (gcs.released OR gcs.score_override IS NOT NULL OR gcs.incomplete_values IS NOT NULL
         OR gcs.score_override_note IS NOT NULL)
    AND gc.score_expression IS NULL;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_private_gradebook_column_student() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_private_gradebook_column_student() TO service_role;

-- gradebook-column-inserted recomputes the dependencies of a gradebook's calculated columns when a
-- column is added, then recalculates the student rows of the ones that changed (scores set on the
-- new column before its dependents listed it were left out). It stored the dependencies and queued
-- the rows in separate calls, so a failure in between left the dependencies stored and nothing
-- queued, and a retry saw no change and skipped the column, leaving its grades stale. This stores
-- them and queues each student row once, in one transaction. Service role only.
CREATE OR REPLACE FUNCTION public.gradebook_columns_set_dependencies_and_recalculate(
  p_gradebook_id bigint,
  p_columns jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_ids bigint[];
  v_rows jsonb[];
BEGIN
  IF jsonb_typeof(p_columns) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_columns must be a JSONB array of {id, dependencies}, got type: %', jsonb_typeof(p_columns)
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  WITH updated AS (
    UPDATE public.gradebook_columns gc
    SET dependencies = CASE WHEN jsonb_typeof(c.value->'dependencies') = 'object' THEN c.value->'dependencies' END
    FROM jsonb_array_elements(p_columns) AS c
    WHERE gc.id = (c.value->>'id')::bigint
      AND gc.gradebook_id = p_gradebook_id
    RETURNING gc.id
  )
  SELECT array_agg(id) INTO v_ids FROM updated;

  IF v_ids IS NULL THEN
    RETURN 0;
  END IF;

  SELECT array_agg(jsonb_build_object(
    'class_id', r.class_id,
    'gradebook_id', r.gradebook_id,
    'student_id', r.student_id,
    'is_private', r.is_private,
    'source', 'deps_update'
  ))
  INTO v_rows
  FROM (
    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM public.gradebook_column_students gcs
    WHERE gcs.gradebook_column_id = ANY(v_ids)
  ) r;

  IF v_rows IS NOT NULL THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(v_rows);
  END IF;

  RETURN array_length(v_ids, 1);
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_columns_set_dependencies_and_recalculate(bigint, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gradebook_columns_set_dependencies_and_recalculate(bigint, jsonb) TO service_role;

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

  -- Students see nothing of a staff-only column until it is released. Nothing to queue here (see
  -- above), and calculations read a staff-only column's private cells anyway.
  PERFORM public.gradebook_column_clear_public_cells(NEW.id, NEW.class_id, NULL, false);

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

-- One-time cleanup for columns made staff-only before the triggers above existed: a normal
-- (manual) column that is staff-only and unreleased but still has cells released per student, or
-- public rows holding a value. Students cannot read those rows (RLS hides a staff-only column
-- until it is released), but a later release of the column skipped the released cells, so their
-- students kept the old score. This touches only release flags on private rows and public rows;
-- private scores are left alone. Both statements touch only rows that need it (a release copies
-- is_missing, is_droppable and is_excused from the private row, so those don't count), and the
-- join goes through the gradebook_column_id index on gradebook_column_students. Nothing is queued
-- for the public rows: calculations read a staff-only column's private cells. The private flags it
-- changes fire trigger_enqueue_recalc_on_released_change as usual.
UPDATE public.gradebook_column_students gcs
SET released = false
FROM public.gradebook_columns gc
WHERE gc.id = gcs.gradebook_column_id
  AND gc.instructor_only IS TRUE
  AND gc.released IS NOT TRUE
  AND gc.score_expression IS NULL
  AND gcs.is_private = true
  AND gcs.released = true;

UPDATE public.gradebook_column_students gcs
SET score = NULL,
    score_override = NULL,
    score_override_note = NULL,
    incomplete_values = NULL,
    is_missing = false,
    is_droppable = false,
    is_excused = false,
    released = false
FROM public.gradebook_columns gc
WHERE gc.id = gcs.gradebook_column_id
  AND gc.instructor_only IS TRUE
  AND gc.released IS NOT TRUE
  AND gc.score_expression IS NULL
  AND gcs.is_private = false
  AND (gcs.released OR gcs.score IS NOT NULL OR gcs.score_override IS NOT NULL
       OR gcs.score_override_note IS NOT NULL OR gcs.incomplete_values IS NOT NULL);
