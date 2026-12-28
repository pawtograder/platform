-- Extend `cli_gradebook_schema_fingerprint_internal` and `cli_gradebook_schema_apply`
-- (from 20261217080100_cli_gradebook_schema_apply.sql) to support the ladders, scales,
-- and group rollup fields introduced in 20261227120000_gradebook_ladders_and_scales.sql:
--   - gradebooks.grading_policy
--   - gradebook_columns: scale, optional_for_completeness, pin_order, is_locked, closes_at
--   - gradebook_column_groups: summary_column_id, collapsed_mode
--
-- CREATE OR REPLACE FUNCTION takes no lock on a table. Deploy (charts/pawtograder/images/migrations/
-- migrate.sh) runs this file with psql --single-transaction, so SET LOCAL lasts until it commits;
-- give up after 5 seconds rather than queue behind a long transaction.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.cli_gradebook_schema_fingerprint_internal(p_gradebook_id bigint)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT md5(
    COALESCE((
      SELECT row(
        g.xmin, g.id, g.class_id, g.name, g.description, g.expression_prefix,
        g.final_grade_column, g.grading_policy
      )::text
      FROM public.gradebooks g WHERE g.id = p_gradebook_id
    ), '') || '|' ||
    COALESCE((
      SELECT string_agg(row(
        c.xmin, c.id, c.slug, c.name, c.description, c.max_score, c.score_expression, c.render_expression,
        c.released, c.instructor_only, c.show_max_score, c.show_calculated_ranges,
        c.scale, c.optional_for_completeness, c.pin_order, c.is_locked, c.closes_at,
        c.sort_order, c.group_id, c.topic_id, c.attempt_number, c.dependencies
      )::text, ';' ORDER BY c.id)
      FROM public.gradebook_columns c WHERE c.gradebook_id = p_gradebook_id
    ), '') || '|' ||
    COALESCE((
      SELECT string_agg(row(gr.xmin, gr.id, gr.name, gr.summary_column_id, gr.collapsed_mode)::text, ';' ORDER BY gr.id)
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
  v_group public.gradebook_column_groups;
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
  v_new_scale jsonb;
  v_new_opt_complete boolean;
  v_new_pin_order smallint;
  v_new_locked boolean;
  v_new_closes_at timestamptz;
  v_new_deps jsonb;
  v_group_summary_id bigint;
  v_group_mode text;
  v_final_id bigint;
  v_new_policy jsonb;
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
      ), true))
    ) THEN
      RAISE EXCEPTION 'Gradebook feature flags changed since the schema plan was computed; re-run the apply'
        USING ERRCODE = 'PT409';
    END IF;
  END IF;

  BEGIN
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

    -- 4. Creates, in dependency order, each with its expression, scale/policy flags, and resolved dependencies.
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
        released, instructor_only, show_max_score, show_calculated_ranges,
        scale, optional_for_completeness, pin_order, is_locked, closes_at,
        dependencies, sort_order
      ) VALUES (
        p_class_id, v_gradebook_id, v_item->>'slug', v_item->>'name', v_item->>'description',
        (v_item->>'max_score')::numeric, v_item->>'score_expression', v_item->>'render_expression',
        false,
        COALESCE((v_item->>'instructor_only')::boolean, false),
        COALESCE((v_item->>'show_max_score')::boolean, true),
        COALESCE((v_item->>'show_calculated_ranges')::boolean, false),
        CASE WHEN v_item ? 'scale' AND jsonb_typeof(v_item->'scale') <> 'null' THEN v_item->'scale' ELSE NULL END,
        COALESCE((v_item->>'optional_for_completeness')::boolean, false),
        CASE WHEN v_item ? 'pin_order' AND jsonb_typeof(v_item->'pin_order') <> 'null' THEN (v_item->>'pin_order')::smallint ELSE NULL END,
        COALESCE((v_item->>'is_locked')::boolean, false),
        CASE WHEN v_item ? 'closes_at' AND jsonb_typeof(v_item->'closes_at') <> 'null' THEN (v_item->>'closes_at')::timestamptz ELSE NULL END,
        public.cli_gradebook_schema_resolve_dependencies(v_item->'dependencies', v_ids),
        NULL
      ) RETURNING id INTO v_new_id;
      IF COALESCE((v_item->>'released')::boolean, false) THEN
        v_release_after_create := v_release_after_create || v_new_id;
      END IF;
      v_ids := v_ids || jsonb_build_object(v_item->>'slug', v_new_id);
      v_created := v_created || jsonb_build_array(jsonb_build_object('slug', v_item->>'slug', 'id', v_new_id));
    END LOOP;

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
      v_new_scale := CASE
        WHEN v_set ? 'scale' THEN (CASE WHEN jsonb_typeof(v_set->'scale') = 'null' THEN NULL ELSE v_set->'scale' END)
        ELSE v_col.scale
      END;
      v_new_opt_complete := CASE
        WHEN v_set ? 'optional_for_completeness' THEN (v_set->>'optional_for_completeness')::boolean
        ELSE v_col.optional_for_completeness
      END;
      v_new_pin_order := CASE
        WHEN v_set ? 'pin_order' THEN (CASE WHEN jsonb_typeof(v_set->'pin_order') = 'null' THEN NULL ELSE (v_set->>'pin_order')::smallint END)
        ELSE v_col.pin_order
      END;
      v_new_locked := CASE
        WHEN v_set ? 'is_locked' THEN (v_set->>'is_locked')::boolean
        ELSE v_col.is_locked
      END;
      v_new_closes_at := CASE
        WHEN v_set ? 'closes_at' THEN (CASE WHEN jsonb_typeof(v_set->'closes_at') = 'null' THEN NULL ELSE (v_set->>'closes_at')::timestamptz END)
        ELSE v_col.closes_at
      END;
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
          scale = v_new_scale,
          optional_for_completeness = v_new_opt_complete,
          pin_order = v_new_pin_order,
          is_locked = v_new_locked,
          closes_at = v_new_closes_at,
          dependencies = v_new_deps
      WHERE id = v_col.id
        AND (name, description, max_score, score_expression, render_expression, show_max_score,
             show_calculated_ranges, scale, optional_for_completeness, pin_order, is_locked, closes_at, dependencies)
            IS DISTINCT FROM
            (v_new_name, v_new_description, v_new_max, v_new_score_expr, v_new_render, v_new_show_max,
             v_new_show_ranges, v_new_scale, v_new_opt_complete, v_new_pin_order, v_new_locked, v_new_closes_at, v_new_deps);
      GET DIAGNOSTICS v_count = ROW_COUNT;
      v_updated := v_updated + v_count;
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
          IF v_new_score_expr IS NOT NULL THEN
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
            UPDATE public.gradebook_columns SET released = true WHERE id = v_col.id;
            UPDATE public.gradebook_columns SET instructor_only = false WHERE id = v_col.id;
          END IF;
          v_released := v_released + 1;
        ELSIF (v_col.released, v_col.instructor_only) IS DISTINCT FROM (v_target_released, v_target_io) THEN
          UPDATE public.gradebook_columns
          SET released = v_target_released, instructor_only = v_target_io
          WHERE id = v_col.id;
          IF v_target_released AND NOT v_col.released THEN
            v_released := v_released + 1;
          END IF;
        END IF;
      END IF;
    END LOOP;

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

    -- 6. Groups, reconciled as desired state (including summary_column_id and collapsed_mode).
    IF p_plan->'groups' IS NOT NULL AND jsonb_typeof(p_plan->'groups') = 'object' THEN
      FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_plan->'groups'->'desired', '[]'::jsonb)) LOOP
        v_group_summary_id := NULL;
        v_group_mode := 'auto';

        IF v_item ? 'summary_column' THEN
          IF jsonb_typeof(v_item->'summary_column') = 'null' THEN
            v_group_summary_id := NULL;
          ELSIF jsonb_typeof(v_item->'summary_column') = 'string' AND v_ids ? (v_item->>'summary_column') THEN
            v_group_summary_id := (v_ids->>(v_item->>'summary_column'))::bigint;
          ELSE
            RAISE EXCEPTION 'Group "%" summary_column "%" is not a column of this gradebook',
              v_item->>'name', v_item->>'summary_column'
              USING ERRCODE = 'invalid_parameter_value';
          END IF;
        END IF;

        IF v_item ? 'collapsed_mode' THEN
          IF (v_item->>'collapsed_mode') NOT IN ('auto', 'summary_column', 'counts', 'latest') THEN
            RAISE EXCEPTION 'Group "%" collapsed_mode "%" is invalid', v_item->>'name', v_item->>'collapsed_mode'
              USING ERRCODE = 'invalid_parameter_value';
          END IF;
          v_group_mode := v_item->>'collapsed_mode';
        END IF;

        IF v_item ? 'id' AND jsonb_typeof(v_item->'id') = 'number' THEN
          SELECT * INTO v_group FROM public.gradebook_column_groups
          WHERE id = (v_item->>'id')::bigint AND gradebook_id = v_gradebook_id;
          IF v_group.id IS NOT NULL THEN
            IF NOT (v_item ? 'summary_column') THEN
              v_group_summary_id := v_group.summary_column_id;
            END IF;
            IF NOT (v_item ? 'collapsed_mode') THEN
              v_group_mode := v_group.collapsed_mode;
            END IF;
            UPDATE public.gradebook_column_groups
            SET name = btrim(v_item->>'name'),
                summary_column_id = v_group_summary_id,
                collapsed_mode = v_group_mode
            WHERE id = v_group.id AND gradebook_id = v_gradebook_id
              AND (name, summary_column_id, collapsed_mode)
                  IS DISTINCT FROM
                  (btrim(v_item->>'name'), v_group_summary_id, v_group_mode);
            v_group_ids := v_group_ids || v_group.id;
          ELSIF (v_item->>'id')::bigint = ANY (v_initial_group_ids) THEN
            INSERT INTO public.gradebook_column_groups (class_id, gradebook_id, name, summary_column_id, collapsed_mode)
            VALUES (p_class_id, v_gradebook_id, btrim(v_item->>'name'), v_group_summary_id, v_group_mode)
            RETURNING id INTO v_new_id;
            v_group_ids := v_group_ids || v_new_id;
          ELSE
            RAISE EXCEPTION 'Group % (%) is not in this gradebook', v_item->>'id', v_item->>'name'
              USING ERRCODE = 'invalid_parameter_value';
          END IF;
        ELSE
          INSERT INTO public.gradebook_column_groups (class_id, gradebook_id, name, summary_column_id, collapsed_mode)
          VALUES (p_class_id, v_gradebook_id, btrim(v_item->>'name'), v_group_summary_id, v_group_mode)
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

      UPDATE public.gradebook_topics gt
      SET standing_column_id = NULL, standing_rule = NULL
      FROM jsonb_array_elements(COALESCE(p_plan->'topics'->'desired', '[]'::jsonb)) WITH ORDINALITY AS t(val, ord)
      WHERE gt.id = v_topic_ids[t.ord]
        AND (gt.standing_column_id, gt.standing_rule) IS DISTINCT FROM
            ((v_ids->>(t.val->>'standing_column'))::bigint, t.val->>'standing_rule')
        AND (gt.standing_column_id IS NOT NULL OR gt.standing_rule IS NOT NULL);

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

    -- 8b. Auto-group on first enable of column groups.
    IF COALESCE((p_plan->>'auto_group')::boolean, false)
       AND (p_plan->'groups' IS NULL OR jsonb_typeof(p_plan->'groups') = 'null')
       AND NOT EXISTS (
         SELECT 1 FROM public.gradebook_columns WHERE gradebook_id = v_gradebook_id AND group_id IS NOT NULL
       ) THEN
      v_groups_auto_created := public.gradebook_columns_auto_group(v_gradebook_id);
    END IF;

    -- 9. Gradebook settings (final_grade_column may name a column created above; grading_policy jsonb).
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
      v_new_policy := CASE
        WHEN p_plan->'gradebook' ? 'grading_policy' THEN (
          CASE WHEN jsonb_typeof(p_plan->'gradebook'->'grading_policy') = 'null' THEN NULL
               ELSE p_plan->'gradebook'->'grading_policy' END
        )
        ELSE v_gradebook.grading_policy
      END;
      UPDATE public.gradebooks
      SET name = CASE WHEN p_plan->'gradebook' ? 'name' THEN p_plan->'gradebook'->>'name' ELSE name END,
          description = CASE WHEN p_plan->'gradebook' ? 'description' THEN p_plan->'gradebook'->>'description' ELSE description END,
          expression_prefix = CASE WHEN p_plan->'gradebook' ? 'expression_prefix' THEN p_plan->'gradebook'->>'expression_prefix' ELSE expression_prefix END,
          final_grade_column = v_final_id,
          grading_policy = v_new_policy
      WHERE id = v_gradebook_id
        AND (name, description, expression_prefix, final_grade_column, grading_policy) IS DISTINCT FROM (
          CASE WHEN p_plan->'gradebook' ? 'name' THEN p_plan->'gradebook'->>'name' ELSE name END,
          CASE WHEN p_plan->'gradebook' ? 'description' THEN p_plan->'gradebook'->>'description' ELSE description END,
          CASE WHEN p_plan->'gradebook' ? 'expression_prefix' THEN p_plan->'gradebook'->>'expression_prefix' ELSE expression_prefix END,
          v_final_id,
          v_new_policy);
      GET DIAGNOSTICS v_count = ROW_COUNT;
      v_gb_changed := v_gb_changed OR v_count > 0;
    END IF;

    -- 10. Feature flags, in this transaction, on the class row locked above.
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
    WHEN assert_failure THEN
      IF NOT p_dry_run OR v_result IS NULL THEN
        RAISE;
      END IF;
  END;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean) TO service_role;
