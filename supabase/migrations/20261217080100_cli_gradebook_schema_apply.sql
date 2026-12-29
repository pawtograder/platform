-- Transactional structural apply for `pawtograder gradebook schema apply`.
--
-- The CLI used to apply a schema as a sequence of separate Edge Function writes driven from one
-- snapshot. A failure part way left a half-applied gradebook, and per-group and per-topic deltas
-- computed from the stale snapshot could undo each other (a column moved from group A to group B
-- ended in neither group when B was processed first).
--
-- The Edge Function now computes the complete desired state, validates it (expressions against the
-- desired column set, cycle detection on the desired dependency graph) and sends one plan to
-- cli_gradebook_schema_apply, which:
--   1. locks the gradebook row and its column, group and topic rows;
--   2. recomputes the structural fingerprint and aborts (SQLSTATE PT409, no writes) if it differs
--      from the fingerprint the plan was computed from. Not 40001: PostgREST retries a
--      serialization_failure in a loop, and a stale plan never succeeds on retry. PostgREST answers
--      PT409 with HTTP 409;
--   3. applies deletes, creates, updates, group and topic membership (reconciled as desired state,
--      in set-based statements), standing columns, display order and gradebook settings in this one
--      transaction.
--
-- Both functions are service_role only. The CLI Edge Function checks manage_gradebook on the class
-- (and instructor for feature flags) before calling them.

-- ---------------------------------------------------------------------------------------------
-- 1. Fingerprint
-- ---------------------------------------------------------------------------------------------
-- Covers every field the planner reads: gradebook settings, each column's structural fields,
-- groups, topics, and the class's assignments (dependency resolution and assignment-backed
-- detection). Cell values are not part of it, so grading activity does not invalidate a plan.
--
-- The gradebook, column, group and topic rows also contribute their xmin, so any committed write
-- to one of them changes the fingerprint even when it restores the earlier values. The CLI reads
-- the fingerprint first and the planning state after it, in several queries. Without xmin, an edit
-- A -> B that lands between those reads and a second edit B -> A before the apply would leave the
-- fingerprint unchanged while the plan was computed from B. (A transaction's own repeated writes
-- share one xid, but no other session can observe their intermediate states.) Assignment rows
-- contribute values only: they are written for reasons unrelated to the gradebook, and their xmin
-- would turn those writes into spurious conflicts; the planner reads only their id, slug and
-- gradebook_column_id.
CREATE OR REPLACE FUNCTION public.cli_gradebook_schema_fingerprint_internal(p_gradebook_id bigint)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT md5(
    COALESCE((
      SELECT row(g.xmin, g.id, g.class_id, g.name, g.description, g.expression_prefix, g.final_grade_column)::text
      FROM public.gradebooks g WHERE g.id = p_gradebook_id
    ), '') || '|' ||
    COALESCE((
      SELECT string_agg(row(
        c.xmin, c.id, c.slug, c.name, c.description, c.max_score, c.score_expression, c.render_expression,
        c.released, c.instructor_only, c.show_max_score, c.show_calculated_ranges, c.sort_order,
        c.group_id, c.topic_id, c.attempt_number, c.dependencies
      )::text, ';' ORDER BY c.id)
      FROM public.gradebook_columns c WHERE c.gradebook_id = p_gradebook_id
    ), '') || '|' ||
    COALESCE((
      SELECT string_agg(row(gr.xmin, gr.id, gr.name)::text, ';' ORDER BY gr.id)
      FROM public.gradebook_column_groups gr WHERE gr.gradebook_id = p_gradebook_id
    ), '') || '|' ||
    COALESCE((
      SELECT string_agg(row(t.xmin, t.id, t.name, t.standing_column_id, t.standing_rule)::text, ';' ORDER BY t.id)
      FROM public.gradebook_topics t WHERE t.gradebook_id = p_gradebook_id
    ), '') || '|' ||
    COALESCE((
      SELECT string_agg(row(a.id, a.slug, a.gradebook_column_id)::text, ';' ORDER BY a.id)
      FROM public.assignments a
      WHERE a.class_id = (SELECT g2.class_id FROM public.gradebooks g2 WHERE g2.id = p_gradebook_id)
    ), '')
  );
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_schema_fingerprint_internal(bigint) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.cli_gradebook_schema_fingerprint(p_class_id bigint, p_gradebook_id bigint)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Access denied: service_role required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.gradebooks WHERE id = p_gradebook_id AND class_id = p_class_id) THEN
    RAISE EXCEPTION 'Gradebook % does not belong to class %', p_gradebook_id, p_class_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN public.cli_gradebook_schema_fingerprint_internal(p_gradebook_id);
END;
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_schema_fingerprint(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_gradebook_schema_fingerprint(bigint, bigint) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Dependency resolution helper: {gradebook_columns: [slug], assignments: [id]} -> stored form
-- ---------------------------------------------------------------------------------------------
-- p_ids maps slug -> column id for the gradebook as it stands mid-transaction. Returns the same
-- shape extractAndValidateDependencies stores (sorted ids, keys only when non-empty, NULL when
-- empty). Raises when a slug is unknown, so a plan cannot persist a dangling dependency.
CREATE OR REPLACE FUNCTION public.cli_gradebook_schema_resolve_dependencies(p_deps jsonb, p_ids jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_slug text;
  v_cols jsonb;
  v_assignments jsonb;
  v_out jsonb := '{}'::jsonb;
BEGIN
  IF p_deps IS NULL OR jsonb_typeof(p_deps) = 'null' THEN
    RETURN NULL;
  END IF;
  FOR v_slug IN SELECT jsonb_array_elements_text(COALESCE(p_deps->'gradebook_columns', '[]'::jsonb)) LOOP
    IF NOT (p_ids ? v_slug) THEN
      RAISE EXCEPTION 'Dependency "%" does not resolve to a column of this gradebook', v_slug
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;
  SELECT jsonb_agg(DISTINCT (p_ids->>s)::bigint ORDER BY (p_ids->>s)::bigint) INTO v_cols
  FROM jsonb_array_elements_text(COALESCE(p_deps->'gradebook_columns', '[]'::jsonb)) s;
  SELECT jsonb_agg(DISTINCT a::bigint ORDER BY a::bigint) INTO v_assignments
  FROM jsonb_array_elements_text(COALESCE(p_deps->'assignments', '[]'::jsonb)) a;
  IF v_assignments IS NOT NULL THEN
    v_out := v_out || jsonb_build_object('assignments', v_assignments);
  END IF;
  IF v_cols IS NOT NULL THEN
    v_out := v_out || jsonb_build_object('gradebook_columns', v_cols);
  END IF;
  RETURN CASE WHEN v_out = '{}'::jsonb THEN NULL ELSE v_out END;
END;
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_schema_resolve_dependencies(jsonb, jsonb) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. The apply
-- ---------------------------------------------------------------------------------------------
-- p_plan (built by buildGradebookSchemaRpcPlan in supabase/functions/cli/utils/gradebookSchema.ts):
-- {
--   "gradebook_id": 1,
--   "gradebook": { "name"?, "description"?, "expression_prefix"?, "final_grade_column"?: slug|null },
--   "columns_delete": [id, ...],
--   "columns_create": [ { "slug", "name", "description", "max_score", "score_expression",
--                         "render_expression", "released", "instructor_only", "show_max_score",
--                         "show_calculated_ranges", "dependencies": {gradebook_columns:[slug], assignments:[id]}|null } ],
--                       -- in dependency order: a new column's new dependencies come before it
--   "columns_update": [ { "id", "slug", "set": { name?, description?, max_score?, score_expression?,
--                         render_expression?, show_max_score?, show_calculated_ranges? },
--                         "dependencies"?: {...}|null, "visibility"?: { "released", "instructor_only" } } ],
--   "groups": null | { "desired": [ { "id"?: existing id, "name", "columns": [slug] } ], "delete": [id] },
--   "topics": null | { "desired": [ { "id"?, "name", "standing_column": slug|null, "standing_rule",
--                      "attempts": [ { "column": slug, "attempt_number" } ] } ], "delete": [id] },
--   "column_order": [slug, ...] | null,
--   "auto_group"?: true  -- the apply turns column groups on and lists no groups: auto-group the
--                        -- gradebook, as gradebook_enable_column_groups does, if no column is
--                        -- grouped yet. Runs after columns are created and ordered. Ignored when
--                        -- "groups" is present (explicit groups win).
--   "expected_features"?: { name: boolean }  -- flag values the plan was computed from (PT409 if changed)
--   "set_features"?: { name: boolean }  -- gradebook-column-groups / gradebook-topics values to write,
--                        -- last, in this transaction. The caller has checked the user is an instructor.
-- }
-- "groups"/"topics" null means the schema did not mention them: membership is left alone. When
-- present, "desired" is the complete list of schema groups/topics. A column listed in one of them
-- ends there; a column listed in none leaves a schema group/topic and keeps membership in a group or
-- topic the schema does not mention (one kept because --prune was not given).
CREATE OR REPLACE FUNCTION public.cli_gradebook_schema_apply(
  p_class_id bigint,
  p_plan jsonb,
  p_expected_fingerprint text,
  p_dry_run boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3min'
AS $$
DECLARE
  v_gradebook public.gradebooks;
  v_gradebook_id bigint;
  v_fingerprint text;
  v_ids jsonb;
  v_item jsonb;
  v_set jsonb;
  v_vis jsonb;
  v_col public.gradebook_columns;
  v_new_id bigint;
  v_count integer;
  v_delete_ids bigint[];
  v_created jsonb := '[]'::jsonb;
  v_updated integer := 0;
  v_deleted integer := 0;
  v_released integer := 0;
  v_group_ids bigint[] := '{}';
  v_initial_group_ids bigint[] := '{}';
  v_release_after_create bigint[] := '{}';
  v_groups_created integer := 0;
  v_groups_deleted integer := 0;
  v_membership_changed integer := 0;
  v_topic_ids bigint[] := '{}';
  v_topics_created integer := 0;
  v_topics_deleted integer := 0;
  v_attempts_changed integer := 0;
  v_groups_auto_created integer := 0;
  v_feature record;
  v_features_set jsonb := '{}'::jsonb;
  v_deps_only_changed bigint[] := '{}';
  v_recalc_rows jsonb[];
  v_reordered boolean := false;
  v_order bigint[];
  v_gb_changed boolean := false;
  v_target_released boolean;
  v_target_io boolean;
  v_new_name text;
  v_new_description text;
  v_new_max numeric;
  v_new_score_expr text;
  v_new_render text;
  v_new_show_max boolean;
  v_new_show_ranges boolean;
  v_new_deps jsonb;
  v_final_id bigint;
  v_result jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Access denied: service_role required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_plan IS NULL OR jsonb_typeof(p_plan) <> 'object' THEN
    RAISE EXCEPTION 'p_plan must be a JSON object' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'p_expected_fingerprint is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_gradebook_id := (p_plan->>'gradebook_id')::bigint;

  -- 1. Lock. The advisory lock is the one the column-order, group, topic and auto-group RPCs take;
  --    the gradebook row lock serializes schema applies; the other row locks hold off direct
  --    column edits. The advisory lock comes first, as in those RPCs: auto-group holds it while its
  --    group insert takes a key-share lock on the gradebook row (the foreign key check), so locking
  --    the row first and then waiting for the advisory lock would deadlock with it. Taking the
  --    advisory lock before the class check is harmless: the key is only a number, and the caller
  --    is service_role.
  IF v_gradebook_id IS NULL THEN
    RAISE EXCEPTION 'p_plan.gradebook_id is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(v_gradebook_id);
  SELECT * INTO v_gradebook FROM public.gradebooks
  WHERE id = v_gradebook_id AND class_id = p_class_id
  FOR UPDATE;
  IF v_gradebook.id IS NULL THEN
    RAISE EXCEPTION 'Gradebook % does not belong to class %', v_gradebook_id, p_class_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.gradebook_columns WHERE gradebook_id = v_gradebook_id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.gradebook_column_groups WHERE gradebook_id = v_gradebook_id ORDER BY id FOR UPDATE;
  SELECT COALESCE(array_agg(id), '{}') INTO v_initial_group_ids
  FROM public.gradebook_column_groups WHERE gradebook_id = v_gradebook_id;
  PERFORM 1 FROM public.gradebook_topics WHERE gradebook_id = v_gradebook_id ORDER BY id FOR UPDATE;

  -- 2. The plan must have been computed from exactly this state.
  v_fingerprint := public.cli_gradebook_schema_fingerprint_internal(v_gradebook_id);
  IF v_fingerprint IS DISTINCT FROM p_expected_fingerprint THEN
    RAISE EXCEPTION 'Gradebook changed since the schema plan was computed; re-run the apply'
      USING ERRCODE = 'PT409';
  END IF;

  -- The planner also read the class's gradebook feature flags (classes.features is outside the
  -- fingerprint, which would otherwise conflict on unrelated class edits). The plan carries the
  -- values it used; the locked class row must still hold them.
  -- The row is locked for update when this apply also writes the flags, so the check and the write
  -- see the same row.
  IF p_plan ? 'set_features' AND jsonb_typeof(p_plan->'set_features') = 'object' THEN
    PERFORM 1 FROM public.classes WHERE id = p_class_id FOR UPDATE;
  ELSIF p_plan ? 'expected_features' THEN
    PERFORM 1 FROM public.classes WHERE id = p_class_id FOR SHARE;
  END IF;
  IF p_plan ? 'expected_features' AND jsonb_typeof(p_plan->'expected_features') = 'object' THEN
    IF EXISTS (
      SELECT 1
      FROM jsonb_each(p_plan->'expected_features') ef(name, expected)
      WHERE expected IS DISTINCT FROM to_jsonb(COALESCE((
        SELECT CASE WHEN jsonb_typeof(f->'enabled') = 'boolean' THEN (f->>'enabled')::boolean END
        FROM public.classes c, jsonb_array_elements(CASE WHEN jsonb_typeof(c.features) = 'array' THEN c.features ELSE '[]'::jsonb END) f
        WHERE c.id = p_class_id AND f->>'name' = ef.name
        LIMIT 1
      ), true))  -- gradebook-column-groups and gradebook-topics default to enabled
    ) THEN
      RAISE EXCEPTION 'Gradebook feature flags changed since the schema plan was computed; re-run the apply'
        USING ERRCODE = 'PT409';
    END IF;
  END IF;

  BEGIN  -- subtransaction so a dry run can roll everything back and still return the summary
    -- Column inserts below would each fire trg_on_gradebook_column_inserted, which asks the
    -- gradebook-column-inserted Edge Function (after commit) to recompute every other column's
    -- dependencies from its bare score_expression. That function ignores expression_prefix, so it
    -- would overwrite the prefix-aware dependencies this apply writes (a body of just `x`, with x
    -- defined in the prefix, resolves to none). This apply writes every column's dependencies
    -- itself (the planner's dependency_refresh covers retained columns whose globs gain a new
    -- column) and enqueues the recalculation that function would have, so the hook is skipped for
    -- this transaction. Transaction-local, and reverted if this block rolls back.
    PERFORM set_config('pawtograder.skip_gradebook_column_inserted_hook', 'on', true);

    -- 3. Deletes. Topics and groups first (their delete triggers clear membership), then columns.
    IF p_plan->'topics' IS NOT NULL AND jsonb_typeof(p_plan->'topics') = 'object' THEN
      SELECT COALESCE(array_agg(x::bigint), '{}') INTO v_delete_ids
      FROM jsonb_array_elements_text(COALESCE(p_plan->'topics'->'delete', '[]'::jsonb)) x;
      DELETE FROM public.gradebook_topics WHERE gradebook_id = v_gradebook_id AND id = ANY (v_delete_ids);
      GET DIAGNOSTICS v_topics_deleted = ROW_COUNT;
      IF v_topics_deleted <> COALESCE(array_length(v_delete_ids, 1), 0) THEN
        RAISE EXCEPTION 'A topic to delete is not in this gradebook' USING ERRCODE = 'invalid_parameter_value';
      END IF;
    END IF;
    IF p_plan->'groups' IS NOT NULL AND jsonb_typeof(p_plan->'groups') = 'object' THEN
      SELECT COALESCE(array_agg(x::bigint), '{}') INTO v_delete_ids
      FROM jsonb_array_elements_text(COALESCE(p_plan->'groups'->'delete', '[]'::jsonb)) x;
      DELETE FROM public.gradebook_column_groups WHERE gradebook_id = v_gradebook_id AND id = ANY (v_delete_ids);
      GET DIAGNOSTICS v_groups_deleted = ROW_COUNT;
      IF v_groups_deleted <> COALESCE(array_length(v_delete_ids, 1), 0) THEN
        RAISE EXCEPTION 'A group to delete is not in this gradebook' USING ERRCODE = 'invalid_parameter_value';
      END IF;
    END IF;

    SELECT COALESCE(array_agg(x::bigint), '{}') INTO v_delete_ids
    FROM jsonb_array_elements_text(COALESCE(p_plan->'columns_delete', '[]'::jsonb)) x;
    IF COALESCE(array_length(v_delete_ids, 1), 0) > 0 THEN
      IF v_gradebook.final_grade_column = ANY (v_delete_ids) THEN
        UPDATE public.gradebooks SET final_grade_column = NULL WHERE id = v_gradebook_id;
        v_gb_changed := true;
      END IF;
      -- Cells reference their column with no cascade (the UI deletes them first too); the plan's
      -- destructive confirmation covered losing them.
      DELETE FROM public.gradebook_column_students
      WHERE gradebook_id = v_gradebook_id AND gradebook_column_id = ANY (v_delete_ids);
      DELETE FROM public.gradebook_columns WHERE gradebook_id = v_gradebook_id AND id = ANY (v_delete_ids);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> array_length(v_delete_ids, 1) THEN
        RAISE EXCEPTION 'A column to delete is not in this gradebook' USING ERRCODE = 'invalid_parameter_value';
      END IF;
    END IF;

    SELECT COALESCE(jsonb_object_agg(slug, id), '{}'::jsonb) INTO v_ids
    FROM public.gradebook_columns WHERE gradebook_id = v_gradebook_id;

    -- 4. Creates, in dependency order, each with its expression and resolved dependencies.
    FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_plan->'columns_create', '[]'::jsonb)) LOOP
      IF v_ids ? (v_item->>'slug') THEN
        RAISE EXCEPTION 'Column "%" already exists in this gradebook', v_item->>'slug'
          USING ERRCODE = 'unique_violation';
      END IF;
      IF COALESCE((v_item->>'released')::boolean, false)
         AND COALESCE((v_item->>'instructor_only')::boolean, false) THEN
        RAISE EXCEPTION 'Column "%" cannot be both released and instructor_only', v_item->>'slug'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
      INSERT INTO public.gradebook_columns (
        class_id, gradebook_id, slug, name, description, max_score, score_expression, render_expression,
        released, instructor_only, show_max_score, show_calculated_ranges, dependencies, sort_order
      ) VALUES (
        p_class_id, v_gradebook_id, v_item->>'slug', v_item->>'name', v_item->>'description',
        (v_item->>'max_score')::numeric, v_item->>'score_expression', v_item->>'render_expression',
        false,  -- released below, once the cells exist (insert does not propagate released)
        COALESCE((v_item->>'instructor_only')::boolean, false),
        COALESCE((v_item->>'show_max_score')::boolean, true),
        COALESCE((v_item->>'show_calculated_ranges')::boolean, false),
        public.cli_gradebook_schema_resolve_dependencies(v_item->'dependencies', v_ids),
        NULL  -- the sort-order trigger appends; column_order places it below
      ) RETURNING id INTO v_new_id;
      IF COALESCE((v_item->>'released')::boolean, false) THEN
        v_release_after_create := v_release_after_create || v_new_id;
      END IF;
      v_ids := v_ids || jsonb_build_object(v_item->>'slug', v_new_id);
      v_created := v_created || jsonb_build_array(jsonb_build_object('slug', v_item->>'slug', 'id', v_new_id));
    END LOOP;

    -- The new-column cell trigger inserts every cell unreleased, and released only propagates on
    -- UPDATE OF released, so a column created released is released here, after its cells exist.
    IF COALESCE(array_length(v_release_after_create, 1), 0) > 0 THEN
      UPDATE public.gradebook_columns SET released = true WHERE id = ANY (v_release_after_create);
    END IF;

    -- 5. Updates. Each row is written once, and only when a value actually changes.
    FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_plan->'columns_update', '[]'::jsonb)) LOOP
      SELECT * INTO v_col FROM public.gradebook_columns
      WHERE id = (v_item->>'id')::bigint AND gradebook_id = v_gradebook_id;
      IF v_col.id IS NULL THEN
        RAISE EXCEPTION 'Column % (%) is not in this gradebook', v_item->>'id', v_item->>'slug'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_set := COALESCE(v_item->'set', '{}'::jsonb);
      v_new_name := CASE WHEN v_set ? 'name' THEN v_set->>'name' ELSE v_col.name END;
      v_new_description := CASE WHEN v_set ? 'description' THEN v_set->>'description' ELSE v_col.description END;
      v_new_max := CASE WHEN v_set ? 'max_score' THEN (v_set->>'max_score')::numeric ELSE v_col.max_score END;
      v_new_score_expr := CASE WHEN v_set ? 'score_expression' THEN v_set->>'score_expression' ELSE v_col.score_expression END;
      v_new_render := CASE WHEN v_set ? 'render_expression' THEN v_set->>'render_expression' ELSE v_col.render_expression END;
      v_new_show_max := CASE WHEN v_set ? 'show_max_score' THEN (v_set->>'show_max_score')::boolean ELSE v_col.show_max_score END;
      v_new_show_ranges := CASE WHEN v_set ? 'show_calculated_ranges' THEN (v_set->>'show_calculated_ranges')::boolean ELSE v_col.show_calculated_ranges END;
      v_new_deps := CASE WHEN v_item ? 'dependencies'
                         THEN public.cli_gradebook_schema_resolve_dependencies(v_item->'dependencies', v_ids)
                         ELSE v_col.dependencies END;

      UPDATE public.gradebook_columns
      SET name = v_new_name,
          description = v_new_description,
          max_score = v_new_max,
          score_expression = v_new_score_expr,
          render_expression = v_new_render,
          show_max_score = v_new_show_max,
          show_calculated_ranges = v_new_show_ranges,
          dependencies = v_new_deps
      WHERE id = v_col.id
        AND (name, description, max_score, score_expression, render_expression, show_max_score,
             show_calculated_ranges, dependencies)
            IS DISTINCT FROM
            (v_new_name, v_new_description, v_new_max, v_new_score_expr, v_new_render, v_new_show_max,
             v_new_show_ranges, v_new_deps);
      GET DIAGNOSTICS v_count = ROW_COUNT;
      v_updated := v_updated + v_count;
      -- A score_expression change enqueues recalculation through its own trigger; a dependency
      -- change alone does not, so remember those columns.
      IF v_count > 0 AND v_new_deps IS DISTINCT FROM v_col.dependencies
         AND v_new_score_expr IS NOT DISTINCT FROM v_col.score_expression
         AND v_new_score_expr IS NOT NULL THEN
        v_deps_only_changed := v_deps_only_changed || v_col.id;
      END IF;

      -- Visibility: the effective target state, applied here in the same transaction.
      v_vis := v_item->'visibility';
      IF v_vis IS NOT NULL AND jsonb_typeof(v_vis) = 'object' THEN
        v_target_released := COALESCE((v_vis->>'released')::boolean, v_col.released);
        v_target_io := COALESCE((v_vis->>'instructor_only')::boolean, v_col.instructor_only);
        IF v_target_released AND v_target_io THEN
          RAISE EXCEPTION 'Column "%" cannot be both released and instructor_only', v_col.slug
            USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF v_col.instructor_only AND NOT v_target_io AND v_target_released AND NOT v_col.released THEN
          -- A genuine release of an instructor-only column (mirroring
          -- release_instructor_only_gradebook_column):
          IF v_new_score_expr IS NOT NULL THEN
            -- Calculated column: lock private cells in deterministic id order, scrub any stale
            -- calculated fields on student rows (is_private = false) without leaking staff-computed
            -- scores, carry over explicit staff overrides/flags, and atomically flip released and
            -- instructor_only so student-side recalculation runs from released inputs only.
            PERFORM 1
            FROM public.gradebook_column_students
            WHERE gradebook_column_id = v_col.id
              AND is_private = true
            ORDER BY id
            FOR UPDATE;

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
            WHERE pub.gradebook_column_id = v_col.id
              AND pub.is_private = false
              AND priv.gradebook_column_id = v_col.id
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

            UPDATE public.gradebook_columns
            SET released = true, instructor_only = false
            WHERE id = v_col.id;
          ELSE
            -- Manual column: release while still instructor_only so the private -> public snapshot
            -- sync runs, then clear the flag.
            UPDATE public.gradebook_columns SET released = true WHERE id = v_col.id;
            UPDATE public.gradebook_columns SET instructor_only = false WHERE id = v_col.id;
          END IF;
          v_released := v_released + 1;
        ELSIF (v_col.released, v_col.instructor_only) IS DISTINCT FROM (v_target_released, v_target_io) THEN
          -- Includes clearing instructor_only on an unreleased column: it stays unreleased.
          UPDATE public.gradebook_columns
          SET released = v_target_released, instructor_only = v_target_io
          WHERE id = v_col.id;
          IF v_target_released AND NOT v_col.released THEN
            v_released := v_released + 1;
          END IF;
        END IF;
      END IF;
    END LOOP;

    -- Recalculate the rows of columns whose stored dependencies changed with their expression
    -- unchanged (a pruned dependency, a glob that now matches a new column, a prefix edit): the
    -- recalculation reads dependency values only from the stored ids. This is the recalculation
    -- the skipped gradebook-column-inserted hook used to enqueue.
    IF COALESCE(array_length(v_deps_only_changed, 1), 0) > 0 THEN
      SELECT array_agg(jsonb_build_object(
               'class_id', r.class_id, 'gradebook_id', r.gradebook_id,
               'student_id', r.student_id, 'is_private', r.is_private))
      INTO v_recalc_rows
      FROM (
        SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
        FROM public.gradebook_column_students gcs
        WHERE gcs.gradebook_column_id = ANY (v_deps_only_changed)
      ) r;
      IF v_recalc_rows IS NOT NULL THEN
        PERFORM public.enqueue_gradebook_row_recalculation_batch(v_recalc_rows);
      END IF;
    END IF;

    -- 6. Groups, reconciled as desired state.
    IF p_plan->'groups' IS NOT NULL AND jsonb_typeof(p_plan->'groups') = 'object' THEN
      -- Renames first (the delete above already freed any name a deleted group held).
      FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_plan->'groups'->'desired', '[]'::jsonb)) LOOP
        IF v_item ? 'id' AND jsonb_typeof(v_item->'id') = 'number' THEN
          UPDATE public.gradebook_column_groups SET name = btrim(v_item->>'name')
          WHERE id = (v_item->>'id')::bigint AND gradebook_id = v_gradebook_id
            AND name IS DISTINCT FROM btrim(v_item->>'name');
          IF EXISTS (SELECT 1 FROM public.gradebook_column_groups
                     WHERE id = (v_item->>'id')::bigint AND gradebook_id = v_gradebook_id) THEN
            v_group_ids := v_group_ids || (v_item->>'id')::bigint;
          ELSIF (v_item->>'id')::bigint = ANY (v_initial_group_ids) THEN
            -- The group existed when this apply started, and the empty-group trigger deleted it when
            -- the prune above removed its last old member. Recreate it for its new members.
            INSERT INTO public.gradebook_column_groups (class_id, gradebook_id, name)
            VALUES (p_class_id, v_gradebook_id, btrim(v_item->>'name'))
            RETURNING id INTO v_new_id;
            v_group_ids := v_group_ids || v_new_id;
          ELSE
            RAISE EXCEPTION 'Group % (%) is not in this gradebook', v_item->>'id', v_item->>'name'
              USING ERRCODE = 'invalid_parameter_value';
          END IF;
        ELSE
          INSERT INTO public.gradebook_column_groups (class_id, gradebook_id, name)
          VALUES (p_class_id, v_gradebook_id, btrim(v_item->>'name'))
          RETURNING id INTO v_new_id;
          v_group_ids := v_group_ids || v_new_id;
          v_groups_created := v_groups_created + 1;
        END IF;
      END LOOP;

      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(p_plan->'groups'->'desired', '[]'::jsonb)) g(val),
             jsonb_array_elements_text(g.val->'columns') s(slug)
        WHERE NOT (v_ids ? s.slug)
      ) THEN
        RAISE EXCEPTION 'A group lists a column that is not in this gradebook' USING ERRCODE = 'invalid_parameter_value';
      END IF;

      -- One statement: the empty-group trigger fires after it and sees the final membership, so a
      -- group that loses its old members and gains new ones in the same apply survives.
      WITH desired AS (
        SELECT (v_ids->>s.slug)::bigint AS column_id, v_group_ids[g.ord] AS group_id
        FROM jsonb_array_elements(COALESCE(p_plan->'groups'->'desired', '[]'::jsonb)) WITH ORDINALITY AS g(val, ord),
             jsonb_array_elements_text(g.val->'columns') AS s(slug)
      ), target AS (
        SELECT gc.id,
               CASE WHEN d.group_id IS NOT NULL THEN d.group_id
                    WHEN gc.group_id = ANY (v_group_ids) THEN NULL
                    ELSE gc.group_id END AS group_id
        FROM public.gradebook_columns gc
        LEFT JOIN desired d ON d.column_id = gc.id
        WHERE gc.gradebook_id = v_gradebook_id
      )
      UPDATE public.gradebook_columns gc
      SET group_id = t.group_id
      FROM target t
      WHERE gc.id = t.id AND gc.group_id IS DISTINCT FROM t.group_id;
      GET DIAGNOSTICS v_membership_changed = ROW_COUNT;
    END IF;

    -- 7. Topics, reconciled as desired state.
    IF p_plan->'topics' IS NOT NULL AND jsonb_typeof(p_plan->'topics') = 'object' THEN
      FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) LOOP
        IF v_item ? 'id' AND jsonb_typeof(v_item->'id') = 'number' THEN
          UPDATE public.gradebook_topics SET name = btrim(v_item->>'name')
          WHERE id = (v_item->>'id')::bigint AND gradebook_id = v_gradebook_id
            AND name IS DISTINCT FROM btrim(v_item->>'name');
          IF NOT EXISTS (SELECT 1 FROM public.gradebook_topics
                         WHERE id = (v_item->>'id')::bigint AND gradebook_id = v_gradebook_id) THEN
            RAISE EXCEPTION 'Topic % (%) is not in this gradebook', v_item->>'id', v_item->>'name'
              USING ERRCODE = 'invalid_parameter_value';
          END IF;
          v_topic_ids := v_topic_ids || (v_item->>'id')::bigint;
        ELSE
          INSERT INTO public.gradebook_topics (class_id, gradebook_id, name)
          VALUES (p_class_id, v_gradebook_id, btrim(v_item->>'name'))
          RETURNING id INTO v_new_id;
          v_topic_ids := v_topic_ids || v_new_id;
          v_topics_created := v_topics_created + 1;
        END IF;
      END LOOP;

      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) t(val),
             jsonb_array_elements(COALESCE(t.val->'attempts', '[]'::jsonb)) a(att)
        WHERE NOT (v_ids ? (a.att->>'column'))
      ) OR EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) t(val)
        WHERE jsonb_typeof(t.val->'standing_column') = 'string' AND NOT (v_ids ? (t.val->>'standing_column'))
      ) THEN
        RAISE EXCEPTION 'A topic references a column that is not in this gradebook' USING ERRCODE = 'invalid_parameter_value';
      END IF;

      -- Standing pointers that change are cleared first so the unique standing index cannot trip
      -- on a swap; they are set again after the attempts settle.
      UPDATE public.gradebook_topics gt
      SET standing_column_id = NULL, standing_rule = NULL
      FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) WITH ORDINALITY AS t(val, ord)
      WHERE gt.id = v_topic_ids[t.ord]
        AND (gt.standing_column_id, gt.standing_rule) IS DISTINCT FROM
            ((v_ids->>(t.val->>'standing_column'))::bigint, t.val->>'standing_rule')
        AND (gt.standing_column_id IS NOT NULL OR gt.standing_rule IS NOT NULL);

      -- Attempts in two passes because UNIQUE (topic_id, attempt_number) is checked per row:
      -- first detach every column whose desired (topic, attempt) differs from its current one,
      -- then attach. A column moved from topic A to topic B ends in B whatever the list order.
      CREATE TEMP TABLE IF NOT EXISTS pg_temp.cli_schema_attempt_target (
        column_id bigint PRIMARY KEY, topic_id bigint, attempt_number integer
      ) ON COMMIT DROP;
      TRUNCATE pg_temp.cli_schema_attempt_target;
      INSERT INTO pg_temp.cli_schema_attempt_target (column_id, topic_id, attempt_number)
      SELECT gc.id,
             CASE WHEN d.topic_id IS NOT NULL THEN d.topic_id
                  WHEN gc.topic_id = ANY (v_topic_ids) THEN NULL
                  ELSE gc.topic_id END,
             CASE WHEN d.topic_id IS NOT NULL THEN d.attempt_number
                  WHEN gc.topic_id = ANY (v_topic_ids) THEN NULL
                  ELSE gc.attempt_number END
      FROM public.gradebook_columns gc
      LEFT JOIN (
        SELECT (v_ids->>(a.att->>'column'))::bigint AS column_id,
               v_topic_ids[t.ord] AS topic_id,
               (a.att->>'attempt_number')::integer AS attempt_number
        FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) WITH ORDINALITY AS t(val, ord),
             jsonb_array_elements(COALESCE(t.val->'attempts', '[]'::jsonb)) AS a(att)
      ) d ON d.column_id = gc.id
      WHERE gc.gradebook_id = v_gradebook_id;

      UPDATE public.gradebook_columns gc
      SET topic_id = NULL, attempt_number = NULL
      FROM pg_temp.cli_schema_attempt_target t
      WHERE gc.id = t.column_id AND gc.topic_id IS NOT NULL
        AND (gc.topic_id, gc.attempt_number) IS DISTINCT FROM (t.topic_id, t.attempt_number);
      GET DIAGNOSTICS v_attempts_changed = ROW_COUNT;

      UPDATE public.gradebook_columns gc
      SET topic_id = t.topic_id, attempt_number = t.attempt_number
      FROM pg_temp.cli_schema_attempt_target t
      WHERE gc.id = t.column_id AND t.topic_id IS NOT NULL
        AND (gc.topic_id, gc.attempt_number) IS DISTINCT FROM (t.topic_id, t.attempt_number);
      GET DIAGNOSTICS v_count = ROW_COUNT;
      v_attempts_changed := v_attempts_changed + v_count;

      UPDATE public.gradebook_topics gt
      SET standing_column_id = (v_ids->>(t.val->>'standing_column'))::bigint,
          standing_rule = t.val->>'standing_rule'
      FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) WITH ORDINALITY AS t(val, ord)
      WHERE gt.id = v_topic_ids[t.ord]
        AND (gt.standing_column_id, gt.standing_rule) IS DISTINCT FROM
            ((v_ids->>(t.val->>'standing_column'))::bigint, t.val->>'standing_rule');

      IF EXISTS (
        SELECT 1 FROM public.gradebook_columns c
        JOIN public.gradebook_topics t ON t.standing_column_id = c.id
        WHERE c.gradebook_id = v_gradebook_id AND c.topic_id IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'A topic''s standing column cannot also be an attempt' USING ERRCODE = 'invalid_parameter_value';
      END IF;

      FOR v_new_id IN SELECT unnest(v_topic_ids) LOOP
        PERFORM public.gradebook_topic_regenerate_standing(v_new_id);
      END LOOP;
    END IF;

    -- 8. Display order, then group compaction (keeps every group contiguous).
    IF p_plan->'column_order' IS NOT NULL AND jsonb_typeof(p_plan->'column_order') = 'array' THEN
      IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_plan->'column_order') s WHERE NOT (v_ids ? s)) THEN
        RAISE EXCEPTION 'column_order lists a column that is not in this gradebook' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      -- Listed columns first in the given order, then any unlisted ones in their current order.
      SELECT array_agg(id ORDER BY grp, ord) INTO v_order FROM (
        SELECT (v_ids->>s)::bigint AS id, 0 AS grp, o AS ord
        FROM jsonb_array_elements_text(p_plan->'column_order') WITH ORDINALITY AS x(s, o)
        UNION ALL
        SELECT gc.id, 1, row_number() OVER (ORDER BY gc.sort_order NULLS LAST, gc.id)
        FROM public.gradebook_columns gc
        WHERE gc.gradebook_id = v_gradebook_id
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_plan->'column_order') s2 WHERE (v_ids->>s2)::bigint = gc.id)
      ) q;
      PERFORM set_config('pawtograder.bypass_sort_order_trigger_' || v_gradebook_id::text, 'true', true);
      UPDATE public.gradebook_columns gc
      SET sort_order = o.new_order
      FROM (SELECT x AS id, (ord - 1)::integer AS new_order FROM unnest(v_order) WITH ORDINALITY t(x, ord)) o
      WHERE gc.id = o.id AND gc.sort_order IS DISTINCT FROM o.new_order;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      PERFORM set_config('pawtograder.bypass_sort_order_trigger_' || v_gradebook_id::text, 'false', true);
      v_reordered := v_count > 0;
    END IF;
    IF v_reordered OR v_membership_changed > 0 OR jsonb_array_length(v_created) > 0 THEN
      PERFORM public.gradebook_columns_compact_groups(v_gradebook_id);
    END IF;

    -- 8b. Auto-group on first enable of column groups (same work, same lock, as
    --     gradebook_enable_column_groups). After creates and ordering, so the new columns are
    --     grouped in their final order; inside this transaction, so a failed apply leaves no groups.
    IF COALESCE((p_plan->>'auto_group')::boolean, false)
       AND (p_plan->'groups' IS NULL OR jsonb_typeof(p_plan->'groups') = 'null')
       AND NOT EXISTS (
         SELECT 1 FROM public.gradebook_columns WHERE gradebook_id = v_gradebook_id AND group_id IS NOT NULL
       ) THEN
      v_groups_auto_created := public.gradebook_columns_auto_group(v_gradebook_id);
    END IF;

    -- 9. Gradebook settings (final_grade_column may name a column created above).
    IF p_plan->'gradebook' IS NOT NULL AND jsonb_typeof(p_plan->'gradebook') = 'object' THEN
      SELECT * INTO v_gradebook FROM public.gradebooks WHERE id = v_gradebook_id;
      v_final_id := v_gradebook.final_grade_column;
      IF p_plan->'gradebook' ? 'final_grade_column' THEN
        IF jsonb_typeof(p_plan->'gradebook'->'final_grade_column') = 'null' THEN
          v_final_id := NULL;
        ELSIF v_ids ? (p_plan->'gradebook'->>'final_grade_column') THEN
          v_final_id := (v_ids->>(p_plan->'gradebook'->>'final_grade_column'))::bigint;
        ELSE
          RAISE EXCEPTION 'final_grade_column "%" is not a column of this gradebook', p_plan->'gradebook'->>'final_grade_column'
            USING ERRCODE = 'invalid_parameter_value';
        END IF;
      END IF;
      UPDATE public.gradebooks
      SET name = CASE WHEN p_plan->'gradebook' ? 'name' THEN p_plan->'gradebook'->>'name' ELSE name END,
          description = CASE WHEN p_plan->'gradebook' ? 'description' THEN p_plan->'gradebook'->>'description' ELSE description END,
          expression_prefix = CASE WHEN p_plan->'gradebook' ? 'expression_prefix' THEN p_plan->'gradebook'->>'expression_prefix' ELSE expression_prefix END,
          final_grade_column = v_final_id
      WHERE id = v_gradebook_id
        AND (name, description, expression_prefix, final_grade_column) IS DISTINCT FROM (
          CASE WHEN p_plan->'gradebook' ? 'name' THEN p_plan->'gradebook'->>'name' ELSE name END,
          CASE WHEN p_plan->'gradebook' ? 'description' THEN p_plan->'gradebook'->>'description' ELSE description END,
          CASE WHEN p_plan->'gradebook' ? 'expression_prefix' THEN p_plan->'gradebook'->>'expression_prefix' ELSE expression_prefix END,
          v_final_id);
      GET DIAGNOSTICS v_count = ROW_COUNT;
      v_gb_changed := v_gb_changed OR v_count > 0;
    END IF;

    -- 10. Feature flags, in this transaction, on the class row locked above (same merge as
    --     merge_class_feature: replace the entry by name, or append it).
    IF p_plan ? 'set_features' AND jsonb_typeof(p_plan->'set_features') = 'object' THEN
      FOR v_feature IN SELECT key, value FROM jsonb_each(p_plan->'set_features') LOOP
        IF v_feature.key NOT IN ('gradebook-column-groups', 'gradebook-topics') OR jsonb_typeof(v_feature.value) <> 'boolean' THEN
          RAISE EXCEPTION 'set_features accepts only gradebook-column-groups and gradebook-topics with boolean values'
            USING ERRCODE = 'invalid_parameter_value';
        END IF;
        UPDATE public.classes c
        SET features = CASE
          WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(arr.a) e WHERE e->>'name' = v_feature.key) THEN (
            SELECT jsonb_agg(CASE WHEN e->>'name' = v_feature.key
                                  THEN jsonb_build_object('name', v_feature.key, 'enabled', v_feature.value)
                                  ELSE e END ORDER BY o)
            FROM jsonb_array_elements(arr.a) WITH ORDINALITY x(e, o))
          ELSE arr.a || jsonb_build_array(jsonb_build_object('name', v_feature.key, 'enabled', v_feature.value))
        END
        FROM (SELECT CASE WHEN jsonb_typeof(c2.features) = 'array' THEN c2.features ELSE '[]'::jsonb END AS a
              FROM public.classes c2 WHERE c2.id = p_class_id) arr
        WHERE c.id = p_class_id;
        v_features_set := v_features_set || jsonb_build_object(v_feature.key, v_feature.value);
      END LOOP;
    END IF;

    PERFORM set_config('pawtograder.skip_gradebook_column_inserted_hook', 'off', true);

    v_result := jsonb_build_object(
      'dry_run', p_dry_run,
      'applied', NOT p_dry_run,
      'fingerprint_before', v_fingerprint,
      'fingerprint_after', public.cli_gradebook_schema_fingerprint_internal(v_gradebook_id),
      'columns_created', v_created,
      'columns_updated', v_updated,
      'columns_dependencies_refreshed', COALESCE(array_length(v_deps_only_changed, 1), 0),
      'columns_deleted', v_deleted,
      'columns_released', v_released,
      'groups_created', v_groups_created,
      'groups_auto_created', v_groups_auto_created,
      'groups_deleted', v_groups_deleted,
      'group_memberships_changed', v_membership_changed,
      'topics_created', v_topics_created,
      'topics_deleted', v_topics_deleted,
      'topic_attempts_changed', v_attempts_changed,
      'reordered', v_reordered,
      'gradebook_settings_changed', v_gb_changed,
      'features_set', v_features_set
    );

    IF p_dry_run THEN
      RAISE EXCEPTION USING ERRCODE = 'P0004', MESSAGE = 'cli_gradebook_schema_apply dry run';
    END IF;
  EXCEPTION
    WHEN assert_failure THEN  -- P0004: the dry-run sentinel. Writes above roll back; v_result is kept.
      IF NOT p_dry_run OR v_result IS NULL THEN
        RAISE;
      END IF;
  END;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean) TO service_role;

COMMENT ON FUNCTION public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean) IS
  'CLI `gradebook schema apply`: applies a validated structural plan in one transaction after checking the gradebook fingerprint (SQLSTATE PT409 on mismatch). service_role only; the CLI Edge Function enforces manage_gradebook.';

-- ---------------------------------------------------------------------------------------------
-- Let cli_gradebook_schema_apply skip the column-inserted dependency hook
-- ---------------------------------------------------------------------------------------------
-- Same as 20250827000001's on_gradebook_column_inserted, plus the transaction-local opt-out that
-- cli_gradebook_schema_apply sets (see the comment there). Every other insert path is unchanged.
CREATE OR REPLACE FUNCTION public.on_gradebook_column_inserted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('pawtograder.skip_gradebook_column_inserted_hook', true) = 'on' THEN
    RETURN NEW;
  END IF;
  -- Invoke edge function with context to recompute dependencies in same gradebook
  PERFORM public.call_edge_function_internal_post_payload(
    '/functions/v1/gradebook-column-inserted',
    '{"Content-type":"application/json"}'::jsonb,
    jsonb_build_object(
      'class_id', NEW.class_id,
      'gradebook_id', NEW.gradebook_id,
      'new_column_id', NEW.id
    ),
    5000
  );
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Recalculate when the expression prefix changes
-- ---------------------------------------------------------------------------------------------
-- Every score expression is evaluated as prefix + expression, but the recalculation triggers
-- only watch gradebook_columns. A prefix edit (a helper or constant) left every calculated score
-- stale until something else dirtied the row. This covers the UI, `gradebook update` and
-- `gradebook schema apply`, which all write gradebooks.expression_prefix directly.
CREATE OR REPLACE FUNCTION public.gradebook_enqueue_recalc_on_prefix_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows jsonb[];
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.gradebook_columns
    WHERE gradebook_id = NEW.id AND score_expression IS NOT NULL AND btrim(score_expression) <> ''
  ) THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(jsonb_build_object(
           'class_id', NEW.class_id, 'gradebook_id', NEW.id,
           'student_id', ur.private_profile_id, 'is_private', p.is_private))
  INTO v_rows
  FROM public.user_roles ur
  CROSS JOIN (VALUES (true), (false)) AS p(is_private)
  WHERE ur.class_id = NEW.class_id AND ur.role = 'student' AND ur.private_profile_id IS NOT NULL;
  IF v_rows IS NOT NULL THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(v_rows);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_enqueue_recalc_on_prefix_change() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER gradebook_enqueue_recalc_on_prefix_change
  AFTER UPDATE OF expression_prefix ON public.gradebooks
  FOR EACH ROW
  WHEN (OLD.expression_prefix IS DISTINCT FROM NEW.expression_prefix)
  EXECUTE FUNCTION public.gradebook_enqueue_recalc_on_prefix_change();
