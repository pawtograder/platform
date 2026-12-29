-- Gradebook ladders, modifiers and categorical scales (phase 1: storage only).
--
-- Band, specs and mastery courses (CS 4130, CS 2000) grade on a ladder of letter tiers, each
-- reached by meeting requirements over many small columns, with bonuses that lift a letter and
-- caps that lower it. Until now the gradebook could store each column, but not what its scores
-- mean ("2 = Verified"), which columns a student may leave blank, or the ladder itself. Those lived
-- in hand-written render and score expressions, and nothing could tell a student what they still
-- need. This migration stores them; lib/gradebookGradingPolicy.ts reads them.
--
-- What:
--   1. gradebook_columns:
--        scale                      the column's categorical scale (versioned JSON; NULL = numeric)
--        optional_for_completeness  a blank score here never makes a dependent column incomplete
--        pin_order                  position among the columns a student sees first (NULL = not pinned)
--        is_locked                  the column is closed: a blank score is missing, not upcoming
--        closes_at                  date/time when the column auto-closes (same effect as is_locked)
--      Writes follow the existing "Gradebook managers can edit columns" policy (manage_gradebook).
--   2. gradebook_column_groups: summary_column_id (the column a collapsed group shows) and
--      collapsed_mode. The summary column must be in the group's own gradebook, which a composite
--      foreign key enforces, the same form group_id and a topic's standing column use. Both are
--      writable through a column grant, like name, under "Gradebook managers can rename groups".
--   3. gradebooks.grading_policy: the ladder (versioned JSON; NULL = no ladder). gradebooks had no
--      UPDATE policy, so no signed-in user could write any of its columns. Now a user holding
--      manage_gradebook in the gradebook's class can write grading_policy and nothing else.
--      Everyone in the class can already read gradebooks ("class views"), so students read the
--      policy their What-If page evaluates.
--
-- The JSON checks only pin the envelope (an object with version 1 and an array). The shape of each
-- entry is validated by parseColumnScale / parseGradingPolicy in lib/gradebookGradingPolicy.ts, so
-- a later version can add fields without a migration.
--
-- Nothing existing changes: every new column is NULL or false, which is today's behavior.
--
-- Design record: docs/adr/gradebook-ladders-and-scales.md.
-- Down path: 20261227120000_gradebook_ladders_and_scales.down.sql.txt (not applied by the CLI).

-- Deploy (charts/pawtograder/images/migrations/migrate.sh) runs this file with psql
-- --single-transaction, so SET LOCAL lasts until it commits. In order, the ALTER TABLEs below take
-- ACCESS EXCLUSIVE locks on gradebook_columns, gradebook_column_groups and gradebooks, and hold
-- each until the deploy commits. Wait at most 5 seconds for each lock, then fail instead of
-- queueing every gradebook reader behind it. The timeout bounds each wait, not the total time.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. gradebook_columns
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.gradebook_columns
  ADD COLUMN IF NOT EXISTS scale jsonb,
  ADD COLUMN IF NOT EXISTS optional_for_completeness boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pin_order smallint,
  ADD COLUMN IF NOT EXISTS is_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS closes_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gradebook_columns_scale_check'
      AND conrelid = 'public.gradebook_columns'::regclass
  ) THEN
    ALTER TABLE public.gradebook_columns
      ADD CONSTRAINT gradebook_columns_scale_check CHECK (
        scale IS NULL
        OR (
          jsonb_typeof(scale) = 'object'
          AND (scale->'version') = '1'::jsonb
          AND jsonb_typeof(scale->'entries') = 'array'
        ) IS TRUE
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gradebook_columns_pin_order_check'
      AND conrelid = 'public.gradebook_columns'::regclass
  ) THEN
    ALTER TABLE public.gradebook_columns
      ADD CONSTRAINT gradebook_columns_pin_order_check CHECK (pin_order IS NULL OR pin_order >= 0);
  END IF;
END
$$;

COMMENT ON COLUMN public.gradebook_columns.scale IS
  'Categorical scale: {version: 1, entries: [{value, label, short_label?, tone}]}. A score shows the label of the highest entry at or below it. NULL = numeric column. Validated by parseColumnScale in lib/gradebookGradingPolicy.ts.';
COMMENT ON COLUMN public.gradebook_columns.optional_for_completeness IS
  'When true, a blank, missing or unreleased score in this column is never recorded in a dependent column''s incomplete_values (optional evidence such as Distinction items or a bonus).';
COMMENT ON COLUMN public.gradebook_columns.pin_order IS
  'Position among pinned columns (lowest first) in summary views. NULL = not pinned.';
COMMENT ON COLUMN public.gradebook_columns.is_locked IS
  'True when the item is closed: a blank score is missing rather than upcoming, and a score cannot improve. Read by the grading-policy solver and expression evaluator.';
COMMENT ON COLUMN public.gradebook_columns.closes_at IS
  'Optional close timestamp. Once now() >= closes_at the column is closed (same effect as is_locked: a blank score reads as missing/0 in both the grading-policy solver and recalculated expressions).';

-- Internal queue of columns with a pending closes_at timestamp, so the 1-minute gradebook
-- recalculation cron can range-scan due rows via the covering index without updating
-- gradebook_columns (which would fire audit/cache triggers).
CREATE TABLE IF NOT EXISTS public.gradebook_column_close_queue (
  gradebook_column_id bigint PRIMARY KEY REFERENCES public.gradebook_columns(id) ON DELETE CASCADE,
  gradebook_id bigint NOT NULL REFERENCES public.gradebooks(id) ON DELETE CASCADE,
  class_id bigint NOT NULL,
  closes_at timestamptz NOT NULL
);

ALTER TABLE public.gradebook_column_close_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.gradebook_column_close_queue FROM PUBLIC, anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_gradebook_column_close_queue_due_covering
  ON public.gradebook_column_close_queue (closes_at)
  INCLUDE (gradebook_column_id, gradebook_id, class_id);

CREATE OR REPLACE FUNCTION public.sync_gradebook_column_close_queue() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
BEGIN
  -- Full-row UPDATEs (such as PostgREST updating another field while repeating closes_at) must
  -- not delete a pending due queue entry before the cron job has processed it.
  IF TG_OP = 'UPDATE' AND OLD.closes_at IS NOT DISTINCT FROM NEW.closes_at THEN
    RETURN NULL;
  END IF;

  IF NEW.closes_at IS NULL THEN
    DELETE FROM public.gradebook_column_close_queue
    WHERE gradebook_column_id = NEW.id;
  ELSIF TG_OP = 'INSERT' OR NEW.closes_at > now() THEN
    INSERT INTO public.gradebook_column_close_queue (gradebook_column_id, gradebook_id, class_id, closes_at)
    VALUES (NEW.id, NEW.gradebook_id, NEW.class_id, NEW.closes_at)
    ON CONFLICT (gradebook_column_id) DO UPDATE
      SET closes_at = EXCLUDED.closes_at,
          gradebook_id = EXCLUDED.gradebook_id,
          class_id = EXCLUDED.class_id;
  ELSE
    -- UPDATE changed closes_at to a past/current timestamp; the statement trigger enqueues immediately.
    DELETE FROM public.gradebook_column_close_queue
    WHERE gradebook_column_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_gradebook_column_close_queue() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sync_gradebook_column_close_queue ON public.gradebook_columns;
CREATE TRIGGER trg_sync_gradebook_column_close_queue
  AFTER INSERT OR UPDATE OF closes_at ON public.gradebook_columns
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_gradebook_column_close_queue();

-- ---------------------------------------------------------------------------------------------
-- 2. gradebook_column_groups
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.gradebook_column_groups
  ADD COLUMN IF NOT EXISTS summary_column_id bigint,
  ADD COLUMN IF NOT EXISTS collapsed_mode text NOT NULL DEFAULT 'auto';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gradebook_column_groups_collapsed_mode_check'
      AND conrelid = 'public.gradebook_column_groups'::regclass
  ) THEN
    ALTER TABLE public.gradebook_column_groups
      ADD CONSTRAINT gradebook_column_groups_collapsed_mode_check
        CHECK (collapsed_mode IN ('auto', 'summary_column', 'counts', 'latest'));
  END IF;

  -- The summary column must belong to the group's own gradebook (target: the
  -- gradebook_columns_id_gradebook_id_key from 20261110130000). Deleting the column clears only
  -- summary_column_id; the group keeps its gradebook_id.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gradebook_column_groups_summary_column_fkey'
      AND conrelid = 'public.gradebook_column_groups'::regclass
  ) THEN
    ALTER TABLE public.gradebook_column_groups
      ADD CONSTRAINT gradebook_column_groups_summary_column_fkey
        FOREIGN KEY (summary_column_id, gradebook_id) REFERENCES public.gradebook_columns (id, gradebook_id)
        ON DELETE SET NULL (summary_column_id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS gradebook_column_groups_summary_column_id_idx
  ON public.gradebook_column_groups (summary_column_id) WHERE summary_column_id IS NOT NULL;

COMMENT ON COLUMN public.gradebook_column_groups.summary_column_id IS
  'Column whose score a collapsed group shows (for example a topic standing or a band count). Any column of the same gradebook, member or not. NULL = none.';
COMMENT ON COLUMN public.gradebook_column_groups.collapsed_mode IS
  'What a collapsed group shows: auto (summary column if set, else latest), summary_column, counts (scale entries tallied by tone), latest (the most recent scored member). A summary_column mode with no summary column falls back to auto.';

-- Same rule as name: the "Gradebook managers can rename groups" policy (manage_gradebook) decides
-- the row, and only these columns are directly writable.
GRANT UPDATE (summary_column_id, collapsed_mode) ON public.gradebook_column_groups TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. gradebooks.grading_policy
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.gradebooks ADD COLUMN IF NOT EXISTS grading_policy jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gradebooks_grading_policy_check'
      AND conrelid = 'public.gradebooks'::regclass
  ) THEN
    ALTER TABLE public.gradebooks
      ADD CONSTRAINT gradebooks_grading_policy_check CHECK (
        grading_policy IS NULL
        OR (
          jsonb_typeof(grading_policy) = 'object'
          AND (grading_policy->'version') = '1'::jsonb
          AND jsonb_typeof(grading_policy->'tiers') = 'array'
        ) IS TRUE
      );
  END IF;
END
$$;

COMMENT ON COLUMN public.gradebooks.grading_policy IS
  'Letter ladder, modifiers and retake budgets: {version: 1, tiers: [...], modifiers: [...], ...}. NULL = no ladder. Validated and evaluated by lib/gradebookGradingPolicy.ts.';

-- The table-level UPDATE grant from 20250614231720 had no policy behind it, so it allowed nothing.
-- Replace it with a grant on grading_policy alone, so the new policy cannot be used to change a
-- gradebook's class, final grade column or expression prefix.
REVOKE UPDATE ON public.gradebooks FROM anon, authenticated;
GRANT UPDATE (grading_policy) ON public.gradebooks TO authenticated;

DROP POLICY IF EXISTS "Gradebook managers can edit the grading policy" ON public.gradebooks;
CREATE POLICY "Gradebook managers can edit the grading policy" ON public.gradebooks
  FOR UPDATE TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_gradebook')))
  WITH CHECK (class_id IN (SELECT public.user_class_ids_with_capability('manage_gradebook')));


-- The statement trigger already supplies transition tables. A dependency can be blank for a
-- student with no cell yet, so a completeness change also queues rows recorded on other columns.
CREATE OR REPLACE FUNCTION public.recalculate_gradebook_column_for_all_students_statement() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
DECLARE
  rows_to_enqueue jsonb[];
  row_rec RECORD;
BEGIN
  rows_to_enqueue := ARRAY[]::jsonb[];

  FOR row_rec IN (
    WITH changed AS (
      SELECT n.id, n.gradebook_id,
        n.score_expression IS DISTINCT FROM o.score_expression
          OR n.instructor_only IS DISTINCT FROM o.instructor_only AS recalculate_column,
        n.optional_for_completeness IS DISTINCT FROM o.optional_for_completeness
          OR n.is_locked IS DISTINCT FROM o.is_locked
          OR n.closes_at IS DISTINCT FROM o.closes_at
          OR n.max_score IS DISTINCT FROM o.max_score
          OR n.scale IS DISTINCT FROM o.scale AS recalculate_gradebook
      FROM new_table n
      JOIN old_table o ON n.id = o.id
    )
    SELECT class_id, gradebook_id, student_id, is_private
    FROM (
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_column_students gcs
      JOIN changed c ON c.id = gcs.gradebook_column_id
      WHERE c.recalculate_column
      UNION
      SELECT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_column_students gcs
      JOIN (SELECT DISTINCT gradebook_id FROM changed WHERE recalculate_gradebook) c
        ON c.gradebook_id = gcs.gradebook_id
    ) affected
    -- Acquire each student's private advisory lock before the public lock, matching the review path.
    ORDER BY class_id, gradebook_id, student_id, is_private DESC
  ) LOOP
    rows_to_enqueue := array_append(rows_to_enqueue,
      jsonb_build_object(
        'class_id', row_rec.class_id,
        'gradebook_id', row_rec.gradebook_id,
        'student_id', row_rec.student_id,
        'is_private', row_rec.is_private
      )
    );
  END LOOP;

  IF array_length(rows_to_enqueue, 1) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(rows_to_enqueue);
  END IF;

  RETURN NULL;
END;
$$;

-- Match lock order (private before public) in submission activation recalculations so concurrent
-- optionality edits and submission activations never deadlock on advisory locks.
CREATE OR REPLACE FUNCTION public.submission_active_recalculate_dependent_columns_statement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch jsonb[];
BEGIN
  WITH changed_submissions AS (
    SELECT
      n.id,
      n.class_id,
      n.assignment_id,
      n.profile_id,
      n.assignment_group_id
    FROM new_table n
    JOIN old_table o ON o.id = n.id
    WHERE n.is_active IS DISTINCT FROM o.is_active
  ),
  affected_rows AS (
    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM changed_submissions s
    JOIN public.gradebook_columns gc
      ON gc.class_id = s.class_id
     AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[s.assignment_id]::bigint[])
    JOIN public.gradebook_column_students gcs
      ON gcs.gradebook_column_id = gc.id
     AND gcs.student_id = s.profile_id
    WHERE s.assignment_group_id IS NULL
      AND s.profile_id IS NOT NULL

    UNION

    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM changed_submissions s
    JOIN public.assignment_groups_members agm
      ON agm.assignment_id = s.assignment_id
     AND agm.assignment_group_id = s.assignment_group_id
    JOIN public.gradebook_columns gc
      ON gc.class_id = s.class_id
     AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[s.assignment_id]::bigint[])
    JOIN public.gradebook_column_students gcs
      ON gcs.gradebook_column_id = gc.id
     AND gcs.student_id = agm.profile_id
    WHERE s.assignment_group_id IS NOT NULL
  )
  SELECT coalesce(
    array_agg(
      jsonb_build_object(
        'class_id', class_id,
        'gradebook_id', gradebook_id,
        'student_id', student_id,
        'is_private', is_private,
        'source', 'deps_update'
      )
      ORDER BY class_id, gradebook_id, student_id, is_private DESC
    ),
    ARRAY[]::jsonb[]
  )
  INTO v_batch
  FROM affected_rows;

  IF coalesce(array_length(v_batch, 1), 0) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(v_batch);
  END IF;

  RETURN NULL;
END;
$$;

-- Invalidate the cached gradebook row and enqueue recalculation for any column calling
-- grading_policy(...). Subscribers read the new policy through their own RLS.
CREATE OR REPLACE FUNCTION public.broadcast_gradebook_policy_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
DECLARE
  payload jsonb;
  v_recalc_rows jsonb[];
BEGIN
  payload := jsonb_build_object(
    'type', 'table_change',
    'operation', 'UPDATE',
    'table', TG_TABLE_NAME,
    'row_id', NEW.id,
    'class_id', NEW.class_id,
    'timestamp', now()
  );
  PERFORM public.safe_broadcast(payload, 'broadcast', 'class:' || NEW.class_id || ':staff', true);
  PERFORM public.safe_broadcast(payload, 'broadcast', 'class:' || NEW.class_id || ':students', true);

  IF EXISTS (
    SELECT 1
    FROM public.gradebook_columns gc
    WHERE gc.gradebook_id = NEW.id
      AND gc.score_expression IS NOT NULL
      AND gc.score_expression ~* '\ygrading_policy\s*\('
  ) THEN
    SELECT COALESCE(
      array_agg(
        jsonb_build_object(
          'class_id', r.class_id,
          'gradebook_id', r.gradebook_id,
          'student_id', r.student_id,
          'is_private', r.is_private
        )
        ORDER BY r.class_id, r.gradebook_id, r.student_id, r.is_private DESC
      ),
      ARRAY[]::jsonb[]
    )
    INTO v_recalc_rows
    FROM (
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_column_students gcs
      WHERE gcs.gradebook_id = NEW.id
    ) r;

    IF COALESCE(array_length(v_recalc_rows, 1), 0) > 0 THEN
      PERFORM public.enqueue_gradebook_row_recalculation_batch(v_recalc_rows);
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_gradebook_policy_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_gradebook_policy_change ON public.gradebooks;
CREATE TRIGGER broadcast_gradebook_policy_change
  AFTER UPDATE OF grading_policy ON public.gradebooks
  FOR EACH ROW WHEN (OLD.grading_policy IS DISTINCT FROM NEW.grading_policy)
  EXECUTE FUNCTION public.broadcast_gradebook_policy_change();

-- Internal queue of future shared_retake_budgets[].binding_from deadlines so persisted
-- grading_policy("highest_reachable") columns recalculate when a plain-column retake budget
-- begins binding without requiring another gradebook write.
CREATE TABLE IF NOT EXISTS public.gradebook_policy_binding_queue (
  gradebook_id bigint NOT NULL REFERENCES public.gradebooks(id) ON DELETE CASCADE,
  budget_id text NOT NULL,
  class_id bigint NOT NULL,
  binding_from timestamptz NOT NULL,
  PRIMARY KEY (gradebook_id, budget_id)
);

ALTER TABLE public.gradebook_policy_binding_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.gradebook_policy_binding_queue FROM PUBLIC, anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_gradebook_policy_binding_queue_due_covering
  ON public.gradebook_policy_binding_queue (binding_from)
  INCLUDE (gradebook_id, class_id);

CREATE OR REPLACE FUNCTION public.sync_gradebook_policy_binding_queue() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_budget jsonb;
  v_budget_id text;
  v_binding_text text;
  v_binding_ts timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.grading_policy IS NOT DISTINCT FROM NEW.grading_policy THEN
    RETURN NULL;
  END IF;

  DELETE FROM public.gradebook_policy_binding_queue
  WHERE gradebook_id = NEW.id;

  IF NEW.grading_policy IS NOT NULL
     AND jsonb_typeof(NEW.grading_policy -> 'shared_retake_budgets') = 'array' THEN
    FOR v_budget IN
      SELECT elem FROM jsonb_array_elements(NEW.grading_policy -> 'shared_retake_budgets') AS elem
    LOOP
      v_budget_id := NULLIF(btrim(COALESCE(v_budget ->> 'id', '')), '');
      v_binding_text := NULLIF(btrim(COALESCE(v_budget ->> 'binding_from', '')), '');
      IF v_budget_id IS NULL OR v_binding_text IS NULL THEN
        CONTINUE;
      END IF;
      BEGIN
        v_binding_ts := v_binding_text::timestamptz;
      EXCEPTION WHEN others THEN
        CONTINUE;
      END;
      IF v_binding_ts > now() THEN
        INSERT INTO public.gradebook_policy_binding_queue (gradebook_id, budget_id, class_id, binding_from)
        VALUES (NEW.id, v_budget_id, NEW.class_id, v_binding_ts)
        ON CONFLICT (gradebook_id, budget_id) DO UPDATE
          SET binding_from = EXCLUDED.binding_from,
              class_id = EXCLUDED.class_id;
      END IF;
    END LOOP;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_gradebook_policy_binding_queue() FROM PUBLIC, anon, authenticated;

-- Named with an "a_" prefix so it sorts alphabetically before broadcast_gradebook_policy_change
-- and deletes/updates binding queue rows before student advisory locks are taken, matching the
-- lock order of enqueue_due_closed_gradebook_columns() to prevent deadlocks.
DROP TRIGGER IF EXISTS trg_sync_gradebook_policy_binding_queue ON public.gradebooks;
DROP TRIGGER IF EXISTS a_sync_gradebook_policy_binding_queue ON public.gradebooks;
CREATE TRIGGER a_sync_gradebook_policy_binding_queue
  AFTER INSERT OR UPDATE OF grading_policy ON public.gradebooks
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_gradebook_policy_binding_queue();

-- Atomically save gradebooks.grading_policy together with any grading_policy() column dependency
-- updates so a partial failure never leaves the saved policy and column dependencies out of sync.
CREATE OR REPLACE FUNCTION public.gradebook_update_policy_with_dependencies(
  p_gradebook_id bigint,
  p_grading_policy jsonb,
  p_column_dependencies jsonb DEFAULT '[]'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_class_id bigint;
  v_deps jsonb;
  v_elem jsonb;
  v_col_id bigint;
  v_new_deps jsonb;
BEGIN
  SELECT g.class_id
  INTO v_class_id
  FROM public.gradebooks g
  WHERE g.id = p_gradebook_id;

  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'gradebook % not found', p_gradebook_id USING ERRCODE = 'P0002';
  END IF;

  IF auth.role() IS DISTINCT FROM 'service_role'
     AND current_user NOT IN ('postgres', 'supabase_admin')
     AND v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_gradebook')) THEN
    RAISE EXCEPTION 'insufficient permissions: manage_gradebook required for class %', v_class_id
      USING ERRCODE = '42501';
  END IF;

  v_deps := COALESCE(p_column_dependencies, '[]'::jsonb);
  IF jsonb_typeof(v_deps) <> 'array' THEN
    RAISE EXCEPTION 'p_column_dependencies must be a JSON array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  FOR v_elem IN
    SELECT elem
    FROM jsonb_array_elements(v_deps) AS elem
    ORDER BY (
      CASE
        WHEN jsonb_typeof(elem) = 'object' AND (elem ->> 'id') ~ '^[0-9]+$'
          THEN (elem ->> 'id')::bigint
        ELSE NULL
      END
    ) NULLS FIRST
  LOOP
    IF jsonb_typeof(v_elem) <> 'object'
       OR NOT (v_elem ? 'id')
       OR jsonb_typeof(v_elem -> 'id') <> 'number' THEN
      RAISE EXCEPTION 'Each entry in p_column_dependencies must be an object with a numeric id'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_col_id := (v_elem ->> 'id')::bigint;
    IF v_col_id IS NULL THEN
      RAISE EXCEPTION 'Each entry in p_column_dependencies must have a non-null id'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.gradebook_columns gc
      WHERE gc.id = v_col_id
        AND gc.gradebook_id = p_gradebook_id
    ) THEN
      RAISE EXCEPTION 'Column % does not belong to gradebook %', v_col_id, p_gradebook_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_new_deps := CASE
      WHEN v_elem ? 'dependencies' AND jsonb_typeof(v_elem -> 'dependencies') <> 'null'
        THEN v_elem -> 'dependencies'
      ELSE NULL
    END;

    UPDATE public.gradebook_columns
    SET dependencies = v_new_deps
    WHERE id = v_col_id
      AND gradebook_id = p_gradebook_id
      AND dependencies IS DISTINCT FROM v_new_deps;
  END LOOP;

  UPDATE public.gradebooks
  SET grading_policy = CASE
    WHEN p_grading_policy IS NULL OR jsonb_typeof(p_grading_policy) = 'null' THEN NULL
    ELSE p_grading_policy
  END
  WHERE id = p_gradebook_id;
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_update_policy_with_dependencies(bigint, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gradebook_update_policy_with_dependencies(bigint, jsonb, jsonb) TO authenticated, service_role;

-- Privacy-safe summary of grading_policy patterns that match at least one unreleased
-- instructor-only column (or a best-of topic whose attempts include one). Returns ONLY patterns
-- already present in gradebooks.grading_policy plus the hidden count so student views can mark
-- affected tiers indeterminate under RLS without exposing hidden column names, slugs, or scores.
CREATE OR REPLACE FUNCTION public.gradebook_policy_hidden_patterns(p_gradebook_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_class_id bigint;
  v_policy jsonb;
  v_result jsonb;
BEGIN
  SELECT g.class_id, g.grading_policy
  INTO v_class_id, v_policy
  FROM public.gradebooks g
  WHERE g.id = p_gradebook_id;

  IF v_class_id IS NULL OR v_policy IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  IF NOT public.authorizeforclass(v_class_id) THEN
    RETURN '[]'::jsonb;
  END IF;

  WITH raw_patterns AS (
    -- Tier requirement patterns
    SELECT t_slug AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'tiers', '[]'::jsonb)) AS tier,
         jsonb_array_elements(COALESCE(tier -> 'requirements', '[]'::jsonb)) AS req,
         jsonb_array_elements_text(COALESCE(req -> 'targets', '[]'::jsonb)) AS t_slug
    UNION
    SELECT g_slug AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'tiers', '[]'::jsonb)) AS tier,
         jsonb_array_elements(COALESCE(tier -> 'requirements', '[]'::jsonb)) AS req,
         jsonb_array_elements(COALESCE(req -> 'shared_groups', '[]'::jsonb)) AS grp,
         jsonb_array_elements_text(COALESCE(grp -> 'slugs', '[]'::jsonb)) AS g_slug
    UNION
    SELECT item ->> 'slug' AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'tiers', '[]'::jsonb)) AS tier,
         jsonb_array_elements(COALESCE(tier -> 'requirements', '[]'::jsonb)) AS req,
         jsonb_array_elements(COALESCE(req -> 'items', '[]'::jsonb)) AS item
    WHERE item ? 'slug'
    UNION
    SELECT term ->> 'slug' AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'tiers', '[]'::jsonb)) AS tier,
         jsonb_array_elements(COALESCE(tier -> 'requirements', '[]'::jsonb)) AS req,
         jsonb_array_elements(COALESCE(req -> 'terms', '[]'::jsonb)) AS term
    WHERE term ? 'slug'
    UNION
    -- Modifier patterns
    SELECT m ->> 'source_column_slug' AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'modifiers', '[]'::jsonb)) AS m
    WHERE m ? 'source_column_slug'
    UNION
    SELECT m ->> 'target_slug' AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'modifiers', '[]'::jsonb)) AS m
    WHERE m ? 'target_slug'
    UNION
    SELECT w_slug AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'modifiers', '[]'::jsonb)) AS m,
         jsonb_array_elements_text(COALESCE(m -> 'eligible_when' -> 'no_unmet_slugs', '[]'::jsonb)) AS w_slug
    UNION
    -- Shared retake budget patterns
    SELECT b_slug AS pattern
    FROM jsonb_array_elements(COALESCE(v_policy -> 'shared_retake_budgets', '[]'::jsonb)) AS b,
         jsonb_array_elements_text(COALESCE(b -> 'target_slugs', '[]'::jsonb)) AS b_slug
  ),
  patterns AS (
    SELECT DISTINCT pattern
    FROM raw_patterns
    WHERE pattern IS NOT NULL AND length(btrim(pattern)) > 0
  ),
  hidden_cols AS (
    SELECT gc.id, gc.slug
    FROM public.gradebook_columns gc
    WHERE gc.gradebook_id = p_gradebook_id
      AND (
        (gc.instructor_only = true AND gc.released = false)
        OR EXISTS (
          SELECT 1
          FROM public.gradebook_topics gt
          JOIN public.gradebook_columns att
            ON att.gradebook_id = p_gradebook_id
           AND att.topic_id = gt.id
           AND att.id <> gc.id
          WHERE gt.gradebook_id = p_gradebook_id
            AND gt.standing_column_id = gc.id
            AND gt.standing_rule = 'best'
            AND att.instructor_only = true
            AND att.released = false
        )
      )
  ),
  matched AS (
    SELECT
      p.pattern,
      COUNT(hc.id)::integer AS hidden_count
    FROM patterns p
    JOIN hidden_cols hc
      ON (
        CASE
          WHEN position('*' IN p.pattern) > 0 OR position('?' IN p.pattern) > 0 THEN
            hc.slug LIKE replace(
              replace(
                replace(
                  replace(
                    replace(p.pattern, '\', '\\'),
                    '%', '\%'
                  ),
                  '_', '\_'
                ),
                '*', '%'
              ),
              '?', '_'
            ) ESCAPE '\'
          ELSE
            hc.slug = p.pattern
        END
      )
    GROUP BY p.pattern
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object('pattern', m.pattern, 'hidden_count', m.hidden_count)
      ORDER BY m.pattern
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM matched m
  WHERE m.hidden_count > 0;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_policy_hidden_patterns(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gradebook_policy_hidden_patterns(bigint) TO authenticated;

-- Enqueue recalculation for gradebooks that have at least one column whose closes_at has passed
-- OR at least one grading_policy budget whose binding_from has passed (and a grading_policy() column).
-- Called from the existing 1-minute gradebook recalculation cron so scheduled deadlines take effect
-- in computed columns without manual locking or extra cron jobs.
CREATE OR REPLACE FUNCTION public.enqueue_due_closed_gradebook_columns()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_gradebook_ids bigint[];
  v_rows jsonb[];
BEGIN
  WITH due_closes AS (
    DELETE FROM public.gradebook_column_close_queue
    WHERE gradebook_column_id IN (
      SELECT gradebook_column_id
      FROM public.gradebook_column_close_queue
      WHERE closes_at <= now()
      ORDER BY closes_at, gradebook_column_id
      FOR UPDATE SKIP LOCKED
    )
    RETURNING gradebook_id
  ),
  due_bindings AS (
    DELETE FROM public.gradebook_policy_binding_queue
    WHERE (gradebook_id, budget_id) IN (
      SELECT gradebook_id, budget_id
      FROM public.gradebook_policy_binding_queue
      WHERE binding_from <= now()
      ORDER BY binding_from, gradebook_id, budget_id
      FOR UPDATE SKIP LOCKED
    )
    RETURNING gradebook_id
  ),
  due_binding_gradebooks AS (
    SELECT DISTINCT db.gradebook_id
    FROM due_bindings db
    WHERE EXISTS (
      SELECT 1
      FROM public.gradebook_columns gc
      WHERE gc.gradebook_id = db.gradebook_id
        AND gc.score_expression IS NOT NULL
        AND gc.score_expression ~* '\ygrading_policy\s*\('
    )
  ),
  all_due AS (
    SELECT gradebook_id FROM due_closes
    UNION
    SELECT gradebook_id FROM due_binding_gradebooks
  )
  SELECT COALESCE(array_agg(DISTINCT gradebook_id), '{}')
  INTO v_gradebook_ids
  FROM all_due;

  IF COALESCE(array_length(v_gradebook_ids, 1), 0) = 0 THEN
    RETURN 0;
  END IF;

  SELECT COALESCE(
    array_agg(
      jsonb_build_object(
        'class_id', r.class_id,
        'gradebook_id', r.gradebook_id,
        'student_id', r.student_id,
        'is_private', r.is_private
      )
      ORDER BY r.class_id, r.gradebook_id, r.student_id, r.is_private DESC
    ),
    ARRAY[]::jsonb[]
  )
  INTO v_rows
  FROM (
    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM public.gradebook_column_students gcs
    WHERE gcs.gradebook_id = ANY (v_gradebook_ids)
  ) r;

  IF COALESCE(array_length(v_rows, 1), 0) > 0 THEN
    PERFORM public.enqueue_gradebook_row_recalculation_batch(v_rows);
  END IF;

  RETURN array_length(v_gradebook_ids, 1);
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_due_closed_gradebook_columns() FROM PUBLIC, anon, authenticated;

-- Hook due closes_at enqueue into the existing 1-minute gradebook recalculation cron function.
CREATE OR REPLACE FUNCTION public.invoke_gradebook_recalculation_background_task()
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  i integer;
BEGIN
  PERFORM public.enqueue_due_closed_gradebook_columns();

  FOR i IN 1..2 LOOP
    PERFORM public.call_edge_function_internal(
      '/functions/v1/gradebook-column-recalculate',
      'POST',
      '{"Content-type":"application/json","x-supabase-webhook-source":"gradebook_column_recalculate"}',
      '{}',
      5000,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL
    );
  END LOOP;
END;
$$;
