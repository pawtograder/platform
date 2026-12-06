-- CLI bulk gradebook RPCs for large-gradebook performance:
--   1. cli_bulk_update_gradebook_cells: set-based single-statement cell update with
--      true no-op suppression, optional dry-run diffing, and deduplicated batch recalc enqueue.
--   2. cli_gradebook_column_stats: pure-SQL per-column cell statistics over active students.
--   3. cli_gradebook_recalc_status: pure-SQL pending recalculation counts from gradebook_row_recalc_state.
--
-- Invoked exclusively by the CLI Edge Function under service_role after per-class
-- manage_gradebook capability verification.

-- ---------------------------------------------------------------------------
-- 1. Set-based bulk cell update RPC
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cli_bulk_update_gradebook_cells(
  p_class_id bigint,
  p_updates jsonb,
  p_dry_run boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3min'
AS $$
DECLARE
  v_invalid_column_id bigint;
  v_total_input integer := 0;
  v_matched integer := 0;
  v_changed integer := 0;
  v_unchanged integer := 0;
  v_not_found integer := 0;
  v_enqueued integer := 0;
  v_rows_to_enqueue jsonb[];
  v_preview jsonb := '[]'::jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Access denied: service_role required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_class_id IS NULL THEN
    RAISE EXCEPTION 'p_class_id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_updates IS NULL OR jsonb_typeof(p_updates) <> 'array' THEN
    RAISE EXCEPTION 'p_updates must be a JSON array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF jsonb_array_length(p_updates) = 0 THEN
    RETURN jsonb_build_object(
      'total_input', 0,
      'matched', 0,
      'changed', 0,
      'unchanged', 0,
      'not_found', 0,
      'enqueued', 0,
      'preview', '[]'::jsonb
    );
  END IF;

  -- Validate every referenced column belongs to p_class_id.
  SELECT pc.gradebook_column_id INTO v_invalid_column_id
  FROM (
    SELECT DISTINCT (elem->>'gradebook_column_id')::bigint AS gradebook_column_id
    FROM jsonb_array_elements(p_updates) AS elem
  ) pc
  LEFT JOIN public.gradebook_columns gc ON gc.id = pc.gradebook_column_id
  WHERE gc.id IS NULL OR gc.class_id <> p_class_id
  LIMIT 1;

  IF v_invalid_column_id IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid gradebook_column_id % for class %', v_invalid_column_id, p_class_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF p_dry_run THEN
    WITH raw_input AS (
      SELECT
        (elem->>'gradebook_column_id')::bigint AS gradebook_column_id,
        (elem->>'student_id')::uuid AS student_id,
        COALESCE((elem->>'auto_route_score')::boolean, false) AS auto_route_score,
        (elem ? 'score') AS has_score,
        CASE WHEN elem ? 'score' AND elem->'score' <> 'null'::jsonb THEN (elem->>'score')::numeric ELSE NULL END AS req_score,
        (elem ? 'score_override') AS has_score_override,
        CASE WHEN elem ? 'score_override' AND elem->'score_override' <> 'null'::jsonb THEN (elem->>'score_override')::numeric ELSE NULL END AS req_score_override,
        (elem ? 'score_override_note') AS has_note,
        CASE WHEN elem ? 'score_override_note' AND elem->'score_override_note' <> 'null'::jsonb THEN elem->>'score_override_note' ELSE NULL END AS req_note,
        (elem ? 'is_missing') AS has_is_missing,
        CASE WHEN elem ? 'is_missing' AND elem->'is_missing' <> 'null'::jsonb THEN (elem->>'is_missing')::boolean ELSE NULL END AS req_is_missing,
        (elem ? 'is_excused') AS has_is_excused,
        CASE WHEN elem ? 'is_excused' AND elem->'is_excused' <> 'null'::jsonb THEN (elem->>'is_excused')::boolean ELSE NULL END AS req_is_excused,
        (elem ? 'is_droppable') AS has_is_droppable,
        CASE WHEN elem ? 'is_droppable' AND elem->'is_droppable' <> 'null'::jsonb THEN (elem->>'is_droppable')::boolean ELSE NULL END AS req_is_droppable,
        (elem ? 'released') AS has_released,
        CASE WHEN elem ? 'released' AND elem->'released' <> 'null'::jsonb THEN (elem->>'released')::boolean ELSE NULL END AS req_released,
        ord
      FROM jsonb_array_elements(p_updates) WITH ORDINALITY AS t(elem, ord)
    ),
    deduped AS (
      SELECT DISTINCT ON (gradebook_column_id, student_id) *
      FROM raw_input
      ORDER BY gradebook_column_id, student_id, ord DESC
    ),
    computed AS (
      SELECT
        d.gradebook_column_id,
        d.student_id,
        gcs.id AS gcs_id,
        gcs.class_id,
        gcs.gradebook_id,
        gcs.is_private,
        gcs.score AS old_score,
        gcs.score_override AS old_score_override,
        gcs.score_override_note AS old_note,
        gcs.is_missing AS old_is_missing,
        gcs.is_excused AS old_is_excused,
        gcs.is_droppable AS old_is_droppable,
        gcs.released AS old_released,
        CASE
          WHEN d.auto_route_score AND d.has_score AND gc.score_expression IS NULL THEN d.req_score
          WHEN NOT d.auto_route_score AND d.has_score THEN d.req_score
          ELSE gcs.score
        END AS new_score,
        CASE
          WHEN d.auto_route_score AND d.has_score AND gc.score_expression IS NOT NULL THEN d.req_score
          WHEN d.has_score_override THEN d.req_score_override
          ELSE gcs.score_override
        END AS new_score_override,
        CASE WHEN d.has_note THEN d.req_note ELSE gcs.score_override_note END AS new_note,
        CASE
          WHEN d.has_is_missing THEN COALESCE(d.req_is_missing, false)
          WHEN ((d.has_score AND d.req_score IS NOT NULL) OR (d.has_score_override AND d.req_score_override IS NOT NULL))
               AND gcs.is_missing = true THEN false
          ELSE gcs.is_missing
        END AS new_is_missing,
        CASE WHEN d.has_is_excused THEN COALESCE(d.req_is_excused, false) ELSE gcs.is_excused END AS new_is_excused,
        CASE WHEN d.has_is_droppable THEN COALESCE(d.req_is_droppable, true) ELSE gcs.is_droppable END AS new_is_droppable,
        CASE WHEN d.has_released THEN COALESCE(d.req_released, false) ELSE gcs.released END AS new_released
      FROM deduped d
      JOIN public.gradebook_columns gc ON gc.id = d.gradebook_column_id AND gc.class_id = p_class_id
      LEFT JOIN public.gradebook_column_students gcs
        ON gcs.gradebook_column_id = d.gradebook_column_id
       AND gcs.student_id = d.student_id
       AND gcs.class_id = p_class_id
       AND gcs.is_private = true
    ),
    classified AS (
      SELECT
        *,
        (
          gcs_id IS NOT NULL AND (
            new_score IS DISTINCT FROM old_score OR
            new_score_override IS DISTINCT FROM old_score_override OR
            new_note IS DISTINCT FROM old_note OR
            new_is_missing IS DISTINCT FROM old_is_missing OR
            new_is_excused IS DISTINCT FROM old_is_excused OR
            new_is_droppable IS DISTINCT FROM old_is_droppable OR
            new_released IS DISTINCT FROM old_released
          )
        ) AS is_changed,
        (
          gcs_id IS NOT NULL AND (
            new_score IS DISTINCT FROM old_score OR
            new_score_override IS DISTINCT FROM old_score_override OR
            new_is_missing IS DISTINCT FROM old_is_missing OR
            new_is_excused IS DISTINCT FROM old_is_excused OR
            new_is_droppable IS DISTINCT FROM old_is_droppable
          )
        ) AS needs_recalc
      FROM computed
    ),
    preview_rows AS (
      SELECT jsonb_build_object(
        'gradebook_column_id', gradebook_column_id,
        'student_id', student_id,
        'changed_fields', array_remove(ARRAY[
          CASE WHEN new_score IS DISTINCT FROM old_score THEN 'score' END,
          CASE WHEN new_score_override IS DISTINCT FROM old_score_override THEN 'score_override' END,
          CASE WHEN new_note IS DISTINCT FROM old_note THEN 'score_override_note' END,
          CASE WHEN new_is_missing IS DISTINCT FROM old_is_missing THEN 'is_missing' END,
          CASE WHEN new_is_excused IS DISTINCT FROM old_is_excused THEN 'is_excused' END,
          CASE WHEN new_is_droppable IS DISTINCT FROM old_is_droppable THEN 'is_droppable' END,
          CASE WHEN new_released IS DISTINCT FROM old_released THEN 'released' END
        ], NULL)
      ) AS item
      FROM classified
      WHERE is_changed
      ORDER BY gradebook_column_id, student_id
      LIMIT 50
    )
    SELECT
      count(*)::integer,
      count(*) FILTER (WHERE gcs_id IS NOT NULL)::integer,
      count(*) FILTER (WHERE is_changed)::integer,
      count(*) FILTER (WHERE gcs_id IS NOT NULL AND NOT is_changed)::integer,
      count(*) FILTER (WHERE gcs_id IS NULL)::integer,
      count(DISTINCT student_id) FILTER (WHERE needs_recalc)::integer,
      COALESCE((SELECT jsonb_agg(item) FROM preview_rows), '[]'::jsonb)
    INTO v_total_input, v_matched, v_changed, v_unchanged, v_not_found, v_enqueued, v_preview
    FROM classified;

    RETURN jsonb_build_object(
      'total_input', v_total_input,
      'matched', v_matched,
      'changed', v_changed,
      'unchanged', v_unchanged,
      'not_found', v_not_found,
      'enqueued', v_enqueued,
      'preview', v_preview
    );
  END IF;

  -- Live write path: single set-based UPDATE with no-op suppression and deduplicated recalc enqueue.
  WITH raw_input AS (
    SELECT
      (elem->>'gradebook_column_id')::bigint AS gradebook_column_id,
      (elem->>'student_id')::uuid AS student_id,
      COALESCE((elem->>'auto_route_score')::boolean, false) AS auto_route_score,
      (elem ? 'score') AS has_score,
      CASE WHEN elem ? 'score' AND elem->'score' <> 'null'::jsonb THEN (elem->>'score')::numeric ELSE NULL END AS req_score,
      (elem ? 'score_override') AS has_score_override,
      CASE WHEN elem ? 'score_override' AND elem->'score_override' <> 'null'::jsonb THEN (elem->>'score_override')::numeric ELSE NULL END AS req_score_override,
      (elem ? 'score_override_note') AS has_note,
      CASE WHEN elem ? 'score_override_note' AND elem->'score_override_note' <> 'null'::jsonb THEN elem->>'score_override_note' ELSE NULL END AS req_note,
      (elem ? 'is_missing') AS has_is_missing,
      CASE WHEN elem ? 'is_missing' AND elem->'is_missing' <> 'null'::jsonb THEN (elem->>'is_missing')::boolean ELSE NULL END AS req_is_missing,
      (elem ? 'is_excused') AS has_is_excused,
      CASE WHEN elem ? 'is_excused' AND elem->'is_excused' <> 'null'::jsonb THEN (elem->>'is_excused')::boolean ELSE NULL END AS req_is_excused,
      (elem ? 'is_droppable') AS has_is_droppable,
      CASE WHEN elem ? 'is_droppable' AND elem->'is_droppable' <> 'null'::jsonb THEN (elem->>'is_droppable')::boolean ELSE NULL END AS req_is_droppable,
      (elem ? 'released') AS has_released,
      CASE WHEN elem ? 'released' AND elem->'released' <> 'null'::jsonb THEN (elem->>'released')::boolean ELSE NULL END AS req_released,
      ord
    FROM jsonb_array_elements(p_updates) WITH ORDINALITY AS t(elem, ord)
  ),
  deduped AS (
    SELECT DISTINCT ON (gradebook_column_id, student_id) *
    FROM raw_input
    ORDER BY gradebook_column_id, student_id, ord DESC
  ),
  computed AS (
    SELECT
      d.gradebook_column_id,
      d.student_id,
      gcs.id AS gcs_id,
      gcs.class_id,
      gcs.gradebook_id,
      gcs.is_private,
      gcs.score AS old_score,
      gcs.score_override AS old_score_override,
      gcs.score_override_note AS old_note,
      gcs.is_missing AS old_is_missing,
      gcs.is_excused AS old_is_excused,
      gcs.is_droppable AS old_is_droppable,
      gcs.released AS old_released,
      CASE
        WHEN d.auto_route_score AND d.has_score AND gc.score_expression IS NULL THEN d.req_score
        WHEN NOT d.auto_route_score AND d.has_score THEN d.req_score
        ELSE gcs.score
      END AS new_score,
      CASE
        WHEN d.auto_route_score AND d.has_score AND gc.score_expression IS NOT NULL THEN d.req_score
        WHEN d.has_score_override THEN d.req_score_override
        ELSE gcs.score_override
      END AS new_score_override,
      CASE WHEN d.has_note THEN d.req_note ELSE gcs.score_override_note END AS new_note,
      CASE
        WHEN d.has_is_missing THEN COALESCE(d.req_is_missing, false)
        WHEN ((d.has_score AND d.req_score IS NOT NULL) OR (d.has_score_override AND d.req_score_override IS NOT NULL))
             AND gcs.is_missing = true THEN false
        ELSE gcs.is_missing
      END AS new_is_missing,
      CASE WHEN d.has_is_excused THEN COALESCE(d.req_is_excused, false) ELSE gcs.is_excused END AS new_is_excused,
      CASE WHEN d.has_is_droppable THEN COALESCE(d.req_is_droppable, true) ELSE gcs.is_droppable END AS new_is_droppable,
      CASE WHEN d.has_released THEN COALESCE(d.req_released, false) ELSE gcs.released END AS new_released
    FROM deduped d
    JOIN public.gradebook_columns gc ON gc.id = d.gradebook_column_id AND gc.class_id = p_class_id
    LEFT JOIN public.gradebook_column_students gcs
      ON gcs.gradebook_column_id = d.gradebook_column_id
     AND gcs.student_id = d.student_id
     AND gcs.class_id = p_class_id
     AND gcs.is_private = true
  ),
  to_update AS (
    SELECT
      *,
      (
        new_score IS DISTINCT FROM old_score OR
        new_score_override IS DISTINCT FROM old_score_override OR
        new_is_missing IS DISTINCT FROM old_is_missing OR
        new_is_excused IS DISTINCT FROM old_is_excused OR
        new_is_droppable IS DISTINCT FROM old_is_droppable
      ) AS needs_recalc
    FROM computed
    WHERE gcs_id IS NOT NULL
      AND (
        new_score IS DISTINCT FROM old_score OR
        new_score_override IS DISTINCT FROM old_score_override OR
        new_note IS DISTINCT FROM old_note OR
        new_is_missing IS DISTINCT FROM old_is_missing OR
        new_is_excused IS DISTINCT FROM old_is_excused OR
        new_is_droppable IS DISTINCT FROM old_is_droppable OR
        new_released IS DISTINCT FROM old_released
      )
  ),
  updated AS (
    UPDATE public.gradebook_column_students gcs
    SET
      score = u.new_score,
      score_override = u.new_score_override,
      score_override_note = u.new_note,
      is_missing = u.new_is_missing,
      is_excused = u.new_is_excused,
      is_droppable = u.new_is_droppable,
      released = u.new_released
    FROM to_update u
    WHERE gcs.id = u.gcs_id
    RETURNING gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private, u.needs_recalc
  ),
  recalc_rows AS (
    SELECT DISTINCT
      jsonb_build_object(
        'class_id', u.class_id,
        'gradebook_id', u.gradebook_id,
        'student_id', u.student_id,
        'is_private', u.is_private
      ) AS row_obj
    FROM updated u
    WHERE u.needs_recalc
  )
  SELECT
    (SELECT count(*)::integer FROM computed),
    (SELECT count(*)::integer FROM computed WHERE gcs_id IS NOT NULL),
    (SELECT count(*)::integer FROM updated),
    (SELECT count(*)::integer FROM computed WHERE gcs_id IS NOT NULL) - (SELECT count(*)::integer FROM updated),
    (SELECT count(*)::integer FROM computed WHERE gcs_id IS NULL),
    (SELECT array_agg(row_obj) FROM recalc_rows)
  INTO v_total_input, v_matched, v_changed, v_unchanged, v_not_found, v_rows_to_enqueue;

  IF v_rows_to_enqueue IS NOT NULL AND array_length(v_rows_to_enqueue, 1) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(v_rows_to_enqueue);
    v_enqueued := array_length(v_rows_to_enqueue, 1);
  END IF;

  RETURN jsonb_build_object(
    'total_input', v_total_input,
    'matched', v_matched,
    'changed', v_changed,
    'unchanged', v_unchanged,
    'not_found', v_not_found,
    'enqueued', v_enqueued,
    'preview', '[]'::jsonb
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cli_bulk_update_gradebook_cells(bigint, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_bulk_update_gradebook_cells(bigint, jsonb, boolean) TO service_role;

COMMENT ON FUNCTION public.cli_bulk_update_gradebook_cells(bigint, jsonb, boolean) IS
  'Set-based bulk update for gradebook_column_students (private rows) invoked by the CLI Edge Function under service_role. Suppresses no-op writes, supports dry-run diff previews, and enqueues deduplicated recalculation rows in one batch.';

-- ---------------------------------------------------------------------------
-- 2. Per-column cell statistics RPC (active students, private rows)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cli_gradebook_column_stats(
  p_class_id bigint,
  p_gradebook_id bigint,
  p_column_ids bigint[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Access denied: service_role required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN (
    WITH active_students AS (
      SELECT DISTINCT ur.private_profile_id AS student_id
      FROM public.user_roles ur
      WHERE ur.class_id = p_class_id
        AND ur.role = 'student'
        AND ur.disabled = false
    ),
    target_columns AS (
      SELECT gc.id
      FROM public.gradebook_columns gc
      WHERE gc.class_id = p_class_id
        AND gc.gradebook_id = p_gradebook_id
        AND (p_column_ids IS NULL OR gc.id = ANY (p_column_ids))
    ),
    per_col AS (
      SELECT
        tc.id AS gradebook_column_id,
        count(gcs.id)::integer AS total_cells,
        count(gcs.id) FILTER (WHERE gcs.score IS NOT NULL OR gcs.score_override IS NOT NULL)::integer AS graded_count,
        count(gcs.id) FILTER (WHERE gcs.is_missing)::integer AS missing_count,
        count(gcs.id) FILTER (WHERE gcs.is_excused)::integer AS excused_count,
        count(gcs.id) FILTER (WHERE gcs.score_override IS NOT NULL)::integer AS overridden_count,
        count(gcs.id) FILTER (WHERE gcs.released)::integer AS released_count,
        count(gcs.id) FILTER (WHERE gcs.is_recalculating)::integer AS recalculating_count,
        min(COALESCE(gcs.score_override, gcs.score)) AS min_score,
        max(COALESCE(gcs.score_override, gcs.score)) AS max_score,
        round(avg(COALESCE(gcs.score_override, gcs.score))::numeric, 4) AS avg_score
      FROM target_columns tc
      LEFT JOIN public.gradebook_column_students gcs
        ON gcs.gradebook_column_id = tc.id
       AND gcs.class_id = p_class_id
       AND gcs.is_private = true
       AND gcs.student_id IN (SELECT student_id FROM active_students)
      GROUP BY tc.id
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'gradebook_column_id', gradebook_column_id,
          'total_cells', total_cells,
          'graded_count', graded_count,
          'missing_count', missing_count,
          'excused_count', excused_count,
          'overridden_count', overridden_count,
          'released_count', released_count,
          'recalculating_count', recalculating_count,
          'min_score', min_score,
          'max_score', max_score,
          'avg_score', avg_score
        ) ORDER BY gradebook_column_id
      ),
      '[]'::jsonb
    )
    FROM per_col
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_column_stats(bigint, bigint, bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_gradebook_column_stats(bigint, bigint, bigint[]) TO service_role;

COMMENT ON FUNCTION public.cli_gradebook_column_stats(bigint, bigint, bigint[]) IS
  'Returns per-column cell statistics for active students in a gradebook. Service-role only.';

-- ---------------------------------------------------------------------------
-- 3. Recalculation status RPC
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cli_gradebook_recalc_status(
  p_class_id bigint,
  p_gradebook_id bigint,
  p_student_ids uuid[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Access denied: service_role required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN (
    SELECT jsonb_build_object(
      'total_rows', count(*)::integer,
      'dirty_count', count(*) FILTER (WHERE s.dirty)::integer,
      'recalculating_count', count(*) FILTER (WHERE s.is_recalculating)::integer,
      'pending_count', count(*) FILTER (WHERE s.dirty OR s.is_recalculating)::integer,
      'private_pending_count', count(*) FILTER (WHERE (s.dirty OR s.is_recalculating) AND s.is_private)::integer,
      'public_pending_count', count(*) FILTER (WHERE (s.dirty OR s.is_recalculating) AND NOT s.is_private)::integer,
      'oldest_pending_updated_at', min(s.updated_at) FILTER (WHERE s.dirty OR s.is_recalculating)
    )
    FROM public.gradebook_row_recalc_state s
    WHERE s.class_id = p_class_id
      AND s.gradebook_id = p_gradebook_id
      AND (p_student_ids IS NULL OR s.student_id = ANY (p_student_ids))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_recalc_status(bigint, bigint, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_gradebook_recalc_status(bigint, bigint, uuid[]) TO service_role;

COMMENT ON FUNCTION public.cli_gradebook_recalc_status(bigint, bigint, uuid[]) IS
  'Returns aggregated recalculation queue/state counts from gradebook_row_recalc_state. Service-role only.';
