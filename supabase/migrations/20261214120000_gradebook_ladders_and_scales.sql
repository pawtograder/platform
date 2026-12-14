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
-- Down path: 20261214120000_gradebook_ladders_and_scales.down.sql.txt (not applied by the CLI).

-- ---------------------------------------------------------------------------------------------
-- 1. gradebook_columns
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.gradebook_columns
  ADD COLUMN IF NOT EXISTS scale jsonb,
  ADD COLUMN IF NOT EXISTS optional_for_completeness boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pin_order smallint,
  ADD COLUMN IF NOT EXISTS is_locked boolean NOT NULL DEFAULT false;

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
  'True when the item is closed: a blank score is missing rather than upcoming, and a score cannot improve. Read by the grading-policy solver for remaining-capacity math.';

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
        n.optional_for_completeness IS DISTINCT FROM o.optional_for_completeness AS recalculate_gradebook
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

-- Invalidate the cached gradebook row. Subscribers read the new policy through their own RLS.
CREATE OR REPLACE FUNCTION public.broadcast_gradebook_policy_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
DECLARE
  payload jsonb;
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
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_gradebook_policy_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_gradebook_policy_change ON public.gradebooks;
CREATE TRIGGER broadcast_gradebook_policy_change
  AFTER UPDATE OF grading_policy ON public.gradebooks
  FOR EACH ROW WHEN (OLD.grading_policy IS DISTINCT FROM NEW.grading_policy)
  EXECUTE FUNCTION public.broadcast_gradebook_policy_change();
