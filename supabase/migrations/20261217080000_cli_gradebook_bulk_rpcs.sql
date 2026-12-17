-- CLI bulk gradebook RPCs for large-gradebook performance:
--   1. cli_bulk_update_gradebook_cells: set-based cell update with true no-op suppression,
--      per-row optimistic concurrency (`expected`), write-time `only_if_missing`, duplicate-target
--      rejection, an idempotency ledger keyed by request id, optional dry-run diffing, and
--      deduplicated batch recalc enqueue.
--   2. cli_gradebook_column_stats: pure-SQL per-column cell statistics over active students.
--   3. cli_gradebook_recalc_status: pure-SQL pending recalculation counts from gradebook_row_recalc_state.
--
-- Invoked exclusively by the CLI Edge Function under service_role after per-class
-- manage_gradebook capability verification.

-- ---------------------------------------------------------------------------
-- 0. Idempotency ledger for cli_bulk_update_gradebook_cells
-- ---------------------------------------------------------------------------
-- One row per committed live bulk call that carried a request id. A retried call with the same
-- request id returns the stored result instead of writing again, so a response lost after commit
-- cannot turn into a second write over a newer edit. Rows are only a replay cache: the RPC deletes
-- rows older than 7 days opportunistically (bounded per call). Deleting a class removes its rows.
CREATE TABLE public.cli_gradebook_bulk_requests (
  request_id uuid PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX cli_gradebook_bulk_requests_created_at_idx
  ON public.cli_gradebook_bulk_requests (created_at);
CREATE INDEX cli_gradebook_bulk_requests_class_id_idx
  ON public.cli_gradebook_bulk_requests (class_id);

-- service_role only: RLS on with no policies, and no grants to client roles.
ALTER TABLE public.cli_gradebook_bulk_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cli_gradebook_bulk_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.cli_gradebook_bulk_requests TO service_role;

COMMENT ON TABLE public.cli_gradebook_bulk_requests IS
  'Idempotency ledger for cli_bulk_update_gradebook_cells: the stored result of each committed live call by request_id. Replay cache only; rows older than 7 days are pruned by the RPC. Service-role only.';

-- ---------------------------------------------------------------------------
-- 1. Set-based bulk cell update RPC
-- ---------------------------------------------------------------------------
-- p_updates is an array of objects. Each element:
--   gradebook_column_id (bigint, required), student_id (uuid, required)
--   writable fields, each optional; a field the element names is written, every other column
--   keeps the value of the locked row: score, score_override, score_override_note, is_missing,
--   is_excused, is_droppable, released
--   auto_route_score (bool): write `score` to score_override when the column has a score_expression
--     (an element that also names score_override is refused for such a column)
--   expected (object, optional): field -> value the caller saw when it planned. The row is written
--     only when every listed field still matches (IS NOT DISTINCT FROM); otherwise it is reported
--     as a conflict with its current values and left alone.
--   only_if_missing (bool, optional): write only when the cell is still is_missing = true;
--     otherwise skip it and count it in skipped_not_missing. p_only_if_missing applies it to all.
-- Two elements may not target the same (gradebook_column_id, student_id).
--
-- p_request_id (live calls only): when a ledger row exists for this id, its stored result is
-- returned with replayed = true and nothing is written. Otherwise the work and the ledger insert
-- commit together. A per-request advisory lock serialises a retry that arrives while the original
-- call is still running.
--
-- p_include_current (dry-run only): also return `current`, the writable fields of every matched
-- cell, so the caller can build `expected` for the live call.
--
-- Result: {total_input, matched, changed, unchanged, not_found, conflicts, skipped_not_missing,
--          enqueued, preview[], conflict_rows[], not_found_rows[], current[] (dry-run + p_include_current only),
--          request_id, replayed}
--   conflict_rows: at most 200 {gradebook_column_id, student_id, current {writable fields}}
--   not_found_rows: at most 200 {gradebook_column_id, student_id} with no private cell
--   preview (dry-run only): at most 50 {gradebook_column_id, student_id, changed_fields[]}
CREATE OR REPLACE FUNCTION public.cli_bulk_update_gradebook_cells(
  p_class_id bigint,
  p_updates jsonb,
  p_dry_run boolean DEFAULT false,
  p_request_id uuid DEFAULT NULL,
  p_only_if_missing boolean DEFAULT false,
  p_include_current boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3min'
AS $$
DECLARE
  c_writable CONSTANT text[] := ARRAY[
    'score', 'score_override', 'score_override_note', 'is_missing', 'is_excused', 'is_droppable', 'released'
  ];
  c_element_keys CONSTANT text[] := ARRAY[
    'gradebook_column_id', 'student_id', 'auto_route_score', 'expected', 'only_if_missing',
    'score', 'score_override', 'score_override_note', 'is_missing', 'is_excused', 'is_droppable', 'released'
  ];
  v_gradebook_id bigint;
  v_live boolean := NOT COALESCE(p_dry_run, false);
  v_ledger_class_id bigint;
  v_ledger_result jsonb;
  v_bad text;
  v_invalid_column_id bigint;
  v_rows_to_enqueue jsonb[];
  v_enqueued integer := 0;
  v_result jsonb;
  v_lock_key bigint;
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

  -- Replay: a committed call with this request id already has a stored result.
  IF v_live AND p_request_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('cli_gradebook_bulk_request:' || p_request_id::text, 0));
    SELECT r.class_id, r.result INTO v_ledger_class_id, v_ledger_result
    FROM public.cli_gradebook_bulk_requests r
    WHERE r.request_id = p_request_id;
    IF FOUND THEN
      IF v_ledger_class_id <> p_class_id THEN
        RAISE EXCEPTION 'request_id % belongs to a different class', p_request_id
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
      RETURN v_ledger_result || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  -- Element shape: objects with only known keys, identity present, expected an object of writable fields.
  SELECT format('p_updates[%s]: %s', t.ord - 1, t.problem) INTO v_bad
  FROM (
    SELECT e.ord,
      CASE
        WHEN jsonb_typeof(e.elem) <> 'object' THEN 'must be an object'
        WHEN NOT (e.elem ? 'gradebook_column_id') OR jsonb_typeof(e.elem->'gradebook_column_id') <> 'number'
          THEN 'gradebook_column_id must be a number'
        WHEN NOT (e.elem ? 'student_id') OR jsonb_typeof(e.elem->'student_id') <> 'string'
          THEN 'student_id must be a string'
        WHEN EXISTS (SELECT 1 FROM jsonb_object_keys(e.elem) k WHERE k <> ALL (c_element_keys))
          THEN 'unknown key(s) ' || (SELECT string_agg(k, ', ') FROM jsonb_object_keys(e.elem) k WHERE k <> ALL (c_element_keys))
        WHEN e.elem ? 'expected' AND jsonb_typeof(e.elem->'expected') <> 'object'
          THEN 'expected must be an object'
        WHEN e.elem ? 'expected' AND EXISTS (
          SELECT 1 FROM jsonb_object_keys(e.elem->'expected') k WHERE k <> ALL (c_writable)
        ) THEN 'expected may only name writable fields'
      END AS problem
    FROM jsonb_array_elements(p_updates) WITH ORDINALITY AS e(elem, ord)
  ) t
  WHERE t.problem IS NOT NULL
  ORDER BY t.ord
  LIMIT 1;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '%', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Duplicate targets: the result would otherwise depend on how the caller chunked its input.
  SELECT string_agg(format('column %s / student %s', d.col, d.stu), '; ') INTO v_bad
  FROM (
    SELECT (elem->>'gradebook_column_id')::bigint AS col, (elem->>'student_id')::uuid AS stu
    FROM jsonb_array_elements(p_updates) AS elem
    GROUP BY 1, 2
    HAVING count(*) > 1
    ORDER BY 1, 2
    LIMIT 10
  ) d;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate cell targets in one request: %', v_bad
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Every referenced column must belong to this class's gradebook.
  SELECT c.gradebook_id INTO v_gradebook_id FROM public.classes c WHERE c.id = p_class_id;

  -- Share-lock the target columns (id order) before anything reads them. The double-override
  -- check below and the score routing further down both read score_expression; holding the lock
  -- means no concurrent edit (manual <-> calculated) can commit between those reads. Lock order is
  -- columns, then cells, the same order schema apply uses.
  PERFORM 1
  FROM public.gradebook_columns gc
  WHERE gc.id IN (SELECT DISTINCT (elem->>'gradebook_column_id')::bigint FROM jsonb_array_elements(p_updates) AS elem)
  ORDER BY gc.id
  FOR SHARE;

  SELECT pc.gradebook_column_id INTO v_invalid_column_id
  FROM (
    SELECT DISTINCT (elem->>'gradebook_column_id')::bigint AS gradebook_column_id
    FROM jsonb_array_elements(p_updates) AS elem
  ) pc
  LEFT JOIN public.gradebook_columns gc ON gc.id = pc.gradebook_column_id
  WHERE gc.id IS NULL
     OR gc.class_id <> p_class_id
     OR gc.gradebook_id IS DISTINCT FROM v_gradebook_id
  LIMIT 1;

  IF v_invalid_column_id IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid gradebook_column_id % for class %', v_invalid_column_id, p_class_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- On a calculated column an auto-routed score is written to score_override, so an explicit
  -- score_override in the same element would be silently discarded (while still deciding
  -- is_missing). Refuse the ambiguity; explicit score + score_override without auto-routing is fine.
  SELECT format('p_updates[%s]: auto_route_score sends score to score_override on calculated column %s; do not also set score_override',
                e.ord - 1, gc.id) INTO v_bad
  FROM jsonb_array_elements(p_updates) WITH ORDINALITY AS e(elem, ord)
  JOIN public.gradebook_columns gc ON gc.id = (e.elem->>'gradebook_column_id')::bigint
  WHERE e.elem->'auto_route_score' = 'true'::jsonb
    AND e.elem ? 'score'
    AND e.elem ? 'score_override'
    AND gc.score_expression IS NOT NULL
  ORDER BY e.ord
  LIMIT 1;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '%', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Live calls lock every target row first, in id order (so concurrent bulk calls cannot deadlock).
  -- The classification statement below then runs on a fresh snapshot of locked rows: what it
  -- compares against `expected` and `only_if_missing` is exactly what the UPDATE overwrites.
  IF v_live THEN
    PERFORM 1
    FROM public.gradebook_column_students gcs
    JOIN (
      SELECT DISTINCT (elem->>'gradebook_column_id')::bigint AS col, (elem->>'student_id')::uuid AS stu
      FROM jsonb_array_elements(p_updates) AS elem
    ) t ON gcs.gradebook_column_id = t.col AND gcs.student_id = t.stu
    WHERE gcs.class_id = p_class_id
      AND gcs.is_private = true
    ORDER BY gcs.id
    FOR UPDATE OF gcs;

    -- Recalculation enqueueing takes a per-row advisory lock for each student's private and public
    -- gradebook row: the release trigger takes the public one while the UPDATE below runs, and the
    -- batch enqueue after it takes the private one and then the public one. Two calls that touch
    -- the same students would take those in different orders and could deadlock, so take both
    -- for every target student here, in one fixed order; the later acquisitions are re-entrant.
    -- Same key as enqueue_gradebook_row_recalculation_batch.
    FOR v_lock_key IN
      SELECT hashtextextended(
               p_class_id::text || ':' || t.gradebook_id::text || ':' || t.student_id::text || ':' || v.priv::text,
               42)::bigint
      FROM (
        SELECT DISTINCT gc.gradebook_id, (elem->>'student_id')::uuid AS student_id
        FROM jsonb_array_elements(p_updates) AS elem
        JOIN public.gradebook_columns gc
          ON gc.id = (elem->>'gradebook_column_id')::bigint AND gc.class_id = p_class_id
      ) t
      CROSS JOIN (VALUES (false), (true)) AS v(priv)
      ORDER BY t.gradebook_id, t.student_id, v.priv
    LOOP
      PERFORM pg_advisory_xact_lock(v_lock_key);
    END LOOP;
  END IF;

  WITH input AS (
    SELECT
      e.ord,
      (e.elem->>'gradebook_column_id')::bigint AS gradebook_column_id,
      (e.elem->>'student_id')::uuid AS student_id,
      COALESCE((e.elem->>'auto_route_score')::boolean, false) AS auto_route_score,
      COALESCE((e.elem->>'only_if_missing')::boolean, false) OR COALESCE(p_only_if_missing, false) AS only_if_missing,
      e.elem ? 'score' AS has_score,
      (e.elem->>'score')::numeric AS req_score,
      e.elem ? 'score_override' AS has_score_override,
      (e.elem->>'score_override')::numeric AS req_score_override,
      e.elem ? 'score_override_note' AS has_note,
      e.elem->>'score_override_note' AS req_note,
      e.elem ? 'is_missing' AS has_is_missing,
      (e.elem->>'is_missing')::boolean AS req_is_missing,
      e.elem ? 'is_excused' AS has_is_excused,
      (e.elem->>'is_excused')::boolean AS req_is_excused,
      e.elem ? 'is_droppable' AS has_is_droppable,
      (e.elem->>'is_droppable')::boolean AS req_is_droppable,
      e.elem ? 'released' AS has_released,
      (e.elem->>'released')::boolean AS req_released,
      COALESCE(e.elem->'expected', '{}'::jsonb) AS expected
    FROM jsonb_array_elements(p_updates) WITH ORDINALITY AS e(elem, ord)
  ),
  resolved AS (
    SELECT
      i.*,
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
      -- Which column a score lands in; decided per element, applied to the locked row.
      (i.has_score AND NOT (i.auto_route_score AND gc.score_expression IS NOT NULL)) AS set_score,
      (i.has_score AND i.auto_route_score AND gc.score_expression IS NOT NULL) AS route_score_to_override
    FROM input i
    JOIN public.gradebook_columns gc ON gc.id = i.gradebook_column_id AND gc.class_id = p_class_id
    LEFT JOIN public.gradebook_column_students gcs
      ON gcs.gradebook_column_id = i.gradebook_column_id
     AND gcs.student_id = i.student_id
     AND gcs.class_id = p_class_id
     AND gcs.is_private = true
  ),
  checked AS (
    SELECT
      r.*,
      (
        r.gcs_id IS NOT NULL AND (
          (r.expected ? 'score' AND r.old_score IS DISTINCT FROM (r.expected->>'score')::numeric) OR
          (r.expected ? 'score_override' AND r.old_score_override IS DISTINCT FROM (r.expected->>'score_override')::numeric) OR
          (r.expected ? 'score_override_note' AND r.old_note IS DISTINCT FROM (r.expected->>'score_override_note')) OR
          (r.expected ? 'is_missing' AND r.old_is_missing IS DISTINCT FROM (r.expected->>'is_missing')::boolean) OR
          (r.expected ? 'is_excused' AND r.old_is_excused IS DISTINCT FROM (r.expected->>'is_excused')::boolean) OR
          (r.expected ? 'is_droppable' AND r.old_is_droppable IS DISTINCT FROM (r.expected->>'is_droppable')::boolean) OR
          (r.expected ? 'released' AND r.old_released IS DISTINCT FROM (r.expected->>'released')::boolean)
        )
      ) AS is_conflict,
      CASE WHEN r.set_score THEN r.req_score ELSE r.old_score END AS new_score,
      CASE
        WHEN r.route_score_to_override THEN r.req_score
        WHEN r.has_score_override THEN r.req_score_override
        ELSE r.old_score_override
      END AS new_score_override,
      CASE WHEN r.has_note THEN r.req_note ELSE r.old_note END AS new_note,
      CASE
        WHEN r.has_is_missing THEN COALESCE(r.req_is_missing, false)
        WHEN (r.has_score AND r.req_score IS NOT NULL) OR (r.has_score_override AND r.req_score_override IS NOT NULL)
          THEN false
        ELSE r.old_is_missing
      END AS new_is_missing,
      CASE WHEN r.has_is_excused THEN COALESCE(r.req_is_excused, false) ELSE r.old_is_excused END AS new_is_excused,
      CASE WHEN r.has_is_droppable THEN COALESCE(r.req_is_droppable, true) ELSE r.old_is_droppable END AS new_is_droppable,
      CASE WHEN r.has_released THEN COALESCE(r.req_released, false) ELSE r.old_released END AS new_released
    FROM resolved r
  ),
  classified AS (
    SELECT
      c.*,
      (c.gcs_id IS NOT NULL AND NOT c.is_conflict AND c.only_if_missing AND c.old_is_missing IS NOT TRUE) AS is_skipped,
      (
        c.new_score IS DISTINCT FROM c.old_score OR
        c.new_score_override IS DISTINCT FROM c.old_score_override OR
        c.new_note IS DISTINCT FROM c.old_note OR
        c.new_is_missing IS DISTINCT FROM c.old_is_missing OR
        c.new_is_excused IS DISTINCT FROM c.old_is_excused OR
        c.new_is_droppable IS DISTINCT FROM c.old_is_droppable OR
        c.new_released IS DISTINCT FROM c.old_released
      ) AS differs,
      (
        c.new_score IS DISTINCT FROM c.old_score OR
        c.new_score_override IS DISTINCT FROM c.old_score_override OR
        c.new_is_missing IS DISTINCT FROM c.old_is_missing OR
        c.new_is_excused IS DISTINCT FROM c.old_is_excused OR
        c.new_is_droppable IS DISTINCT FROM c.old_is_droppable
      ) AS needs_recalc
    FROM checked c
  ),
  planned AS (
    SELECT
      c.*,
      (c.gcs_id IS NOT NULL AND NOT c.is_conflict AND NOT c.is_skipped AND c.differs) AS will_write
    FROM classified c
  ),
  updated AS (
    -- Each column is written only when the element names it; otherwise it is set to the locked
    -- row's own current value, never to a value read earlier.
    UPDATE public.gradebook_column_students gcs
    SET
      score = CASE WHEN p.set_score THEN p.req_score ELSE gcs.score END,
      score_override = CASE
        WHEN p.route_score_to_override THEN p.req_score
        WHEN p.has_score_override THEN p.req_score_override
        ELSE gcs.score_override
      END,
      score_override_note = CASE WHEN p.has_note THEN p.req_note ELSE gcs.score_override_note END,
      is_missing = CASE
        WHEN p.has_is_missing THEN COALESCE(p.req_is_missing, false)
        WHEN (p.has_score AND p.req_score IS NOT NULL) OR (p.has_score_override AND p.req_score_override IS NOT NULL)
          THEN false
        ELSE gcs.is_missing
      END,
      is_excused = CASE WHEN p.has_is_excused THEN COALESCE(p.req_is_excused, false) ELSE gcs.is_excused END,
      is_droppable = CASE WHEN p.has_is_droppable THEN COALESCE(p.req_is_droppable, true) ELSE gcs.is_droppable END,
      released = CASE WHEN p.has_released THEN COALESCE(p.req_released, false) ELSE gcs.released END
    FROM planned p
    WHERE v_live
      AND p.will_write
      AND gcs.id = p.gcs_id
    RETURNING gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private, p.needs_recalc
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
    jsonb_build_object(
      'total_input', (SELECT count(*) FROM planned),
      'matched', (SELECT count(*) FROM planned WHERE gcs_id IS NOT NULL),
      'changed', CASE WHEN v_live THEN (SELECT count(*) FROM updated)
                      ELSE (SELECT count(*) FROM planned WHERE will_write) END,
      'unchanged', (SELECT count(*) FROM planned
                    WHERE gcs_id IS NOT NULL AND NOT is_conflict AND NOT is_skipped AND NOT differs),
      'not_found', (SELECT count(*) FROM planned WHERE gcs_id IS NULL),
      'conflicts', (SELECT count(*) FROM planned WHERE is_conflict),
      'skipped_not_missing', (SELECT count(*) FROM planned WHERE is_skipped),
      -- Release changes queue the public rows through trigger_enqueue_recalc_on_released_change,
      -- not through 'enqueued'; callers that wait for recalculation need to know about them.
      'released_changed', (SELECT count(*) FROM planned WHERE will_write AND new_released IS DISTINCT FROM old_released),
      'enqueued', CASE WHEN v_live THEN 0
                       ELSE (SELECT count(DISTINCT student_id) FROM planned WHERE will_write AND needs_recalc) END,
      'preview', CASE WHEN v_live THEN '[]'::jsonb ELSE COALESCE((
        SELECT jsonb_agg(x.item ORDER BY x.gradebook_column_id, x.student_id)
        FROM (
          SELECT p.gradebook_column_id, p.student_id, jsonb_build_object(
            'gradebook_column_id', p.gradebook_column_id,
            'student_id', p.student_id,
            'changed_fields', to_jsonb(array_remove(ARRAY[
              CASE WHEN p.new_score IS DISTINCT FROM p.old_score THEN 'score' END,
              CASE WHEN p.new_score_override IS DISTINCT FROM p.old_score_override THEN 'score_override' END,
              CASE WHEN p.new_note IS DISTINCT FROM p.old_note THEN 'score_override_note' END,
              CASE WHEN p.new_is_missing IS DISTINCT FROM p.old_is_missing THEN 'is_missing' END,
              CASE WHEN p.new_is_excused IS DISTINCT FROM p.old_is_excused THEN 'is_excused' END,
              CASE WHEN p.new_is_droppable IS DISTINCT FROM p.old_is_droppable THEN 'is_droppable' END,
              CASE WHEN p.new_released IS DISTINCT FROM p.old_released THEN 'released' END
            ], NULL))
          ) AS item
          FROM planned p
          WHERE p.will_write
          ORDER BY p.gradebook_column_id, p.student_id
          LIMIT 50
        ) x
      ), '[]'::jsonb) END,
      'conflict_rows', COALESCE((
        SELECT jsonb_agg(x.item ORDER BY x.ord)
        FROM (
          SELECT p.ord, jsonb_build_object(
            'gradebook_column_id', p.gradebook_column_id,
            'student_id', p.student_id,
            'current', jsonb_build_object(
              'score', p.old_score,
              'score_override', p.old_score_override,
              'score_override_note', p.old_note,
              'is_missing', p.old_is_missing,
              'is_excused', p.old_is_excused,
              'is_droppable', p.old_is_droppable,
              'released', p.old_released
            )
          ) AS item
          FROM planned p
          WHERE p.is_conflict
          ORDER BY p.ord
          LIMIT 200
        ) x
      ), '[]'::jsonb),
      'not_found_rows', COALESCE((
        SELECT jsonb_agg(x.item ORDER BY x.ord)
        FROM (
          SELECT p.ord, jsonb_build_object(
            'gradebook_column_id', p.gradebook_column_id,
            'student_id', p.student_id
          ) AS item
          FROM planned p
          WHERE p.gcs_id IS NULL
          ORDER BY p.ord
          LIMIT 200
        ) x
      ), '[]'::jsonb)
    )
    || CASE WHEN NOT v_live AND COALESCE(p_include_current, false) THEN jsonb_build_object(
      'current', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'gradebook_column_id', p.gradebook_column_id,
          'student_id', p.student_id,
          'values', jsonb_build_object(
            'score', p.old_score,
            'score_override', p.old_score_override,
            'score_override_note', p.old_note,
            'is_missing', p.old_is_missing,
            'is_excused', p.old_is_excused,
            'is_droppable', p.old_is_droppable,
            'released', p.old_released
          )
        ) ORDER BY p.ord)
        FROM planned p
        WHERE p.gcs_id IS NOT NULL
      ), '[]'::jsonb)
    ) ELSE '{}'::jsonb END,
    (SELECT array_agg(row_obj ORDER BY row_obj->>'gradebook_id', row_obj->>'student_id', row_obj->>'is_private')
     FROM recalc_rows)
  INTO v_result, v_rows_to_enqueue;

  IF v_live AND v_rows_to_enqueue IS NOT NULL AND array_length(v_rows_to_enqueue, 1) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(v_rows_to_enqueue);
    v_enqueued := array_length(v_rows_to_enqueue, 1);
    v_result := v_result || jsonb_build_object('enqueued', v_enqueued);
  END IF;

  v_result := v_result || jsonb_build_object('request_id', p_request_id, 'replayed', false);

  IF v_live AND p_request_id IS NOT NULL THEN
    INSERT INTO public.cli_gradebook_bulk_requests (request_id, class_id, result)
    VALUES (p_request_id, p_class_id, v_result);

    -- Opportunistic, bounded cleanup of the replay cache.
    DELETE FROM public.cli_gradebook_bulk_requests r
    WHERE r.request_id IN (
      SELECT o.request_id
      FROM public.cli_gradebook_bulk_requests o
      WHERE o.created_at < now() - interval '7 days'
      ORDER BY o.created_at
      LIMIT 100
      FOR UPDATE SKIP LOCKED
    );
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cli_bulk_update_gradebook_cells(bigint, jsonb, boolean, uuid, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_bulk_update_gradebook_cells(bigint, jsonb, boolean, uuid, boolean, boolean) TO service_role;

COMMENT ON FUNCTION public.cli_bulk_update_gradebook_cells(bigint, jsonb, boolean, uuid, boolean, boolean) IS
  'Set-based bulk update for gradebook_column_students (private rows) invoked by the CLI Edge Function under service_role. Writes only the fields each element names, enforces per-row expected values and only_if_missing on locked rows, rejects duplicate targets and foreign columns, replays stored results by request id, suppresses no-op writes, supports dry-run diff previews, and enqueues deduplicated recalculation rows in one batch.';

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

-- ---------------------------------------------------------------------------------------------
-- Recalculation enqueue: one lock order for every caller
-- ---------------------------------------------------------------------------------------------
-- Same as 20260409120000's enqueue_gradebook_row_recalculation_batch, plus the sorted up-front
-- advisory locks at the top (see the comment there). Gating, messages and state writes are
-- unchanged. Security attributes and grants are unchanged by CREATE OR REPLACE.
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
      IF NOT EXISTS (
        SELECT 1 FROM unnest(p_rows) AS existing_row
        WHERE (existing_row->>'class_id')::bigint = class_id_val
          AND (existing_row->>'gradebook_id')::bigint = gradebook_id_val
          AND (existing_row->>'student_id')::uuid = student_id_val
          AND (existing_row->>'is_private')::boolean = false
      ) THEN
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
