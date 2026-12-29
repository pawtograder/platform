-- One regression test per (autograder, repository) (#1276).
--
-- public.autograder_regression_test had no unique constraint, so two open Autograder tabs could
-- each save the same repository and insert it twice (#1248 / #1251 narrowed the window in the UI
-- but could not close it). Each duplicate is run on every regression run, so its results showed up
-- twice. This migration:
--   1. removes the existing duplicates, keeping the oldest row of each (autograder_id, repository)
--      (earliest created_at, then lowest id). Rows that reference a duplicate are moved to the kept
--      row first: grader_results.autograder_regression_test and
--      submission_artifacts.autograder_regression_test_id are NO ACTION foreign keys and would block
--      the delete, and workflow_run_error.autograder_regression_test_id is ON DELETE CASCADE and
--      would lose its errors. The referencing columns are found in pg_constraint rather than
--      listed here, so a foreign key added later is moved too;
--   2. adds UNIQUE (autograder_id, repository);
--   3. makes assignment_before_update, the only other writer, tolerate the constraint. When an
--      assignment's template_repo is first set it inserts the handout as a regression test, and when
--      it changes it renames that row. Either write now raises 23505 if the instructor already
--      added that repository by hand, which would fail the assignment update. The insert now does
--      nothing on a conflict, and the rename skips a row whose new name already exists (the old
--      handout row then stays, as an ordinary regression test the instructor can remove).
--
-- The Autograder page treats a 23505 on insert as "already added"
-- (components/ui/autograder-configuration.tsx).
--
-- Edge case: a regression run already dispatched for a duplicate row reports results with that
-- row's id. If the row was deleted here, autograder-submit-feedback rejects the report as an unknown
-- regression test; the next regression run uses the kept row.

DO $$
DECLARE
  v_fk record;
  v_moved bigint;
  v_deleted bigint;
BEGIN
  -- Inside the DO block so the lock and the temporary table hold for the whole statement even
  -- when the migration runner does not wrap the file in a transaction.
  LOCK TABLE public.autograder_regression_test IN ACCESS EXCLUSIVE MODE;

  DROP TABLE IF EXISTS pg_temp.autograder_regression_test_duplicates;
  CREATE TEMPORARY TABLE autograder_regression_test_duplicates AS
  SELECT ranked.id AS duplicate_id, ranked.keep_id
  FROM (
    SELECT
      art.id,
      first_value(art.id) OVER (
        PARTITION BY art.autograder_id, art.repository
        ORDER BY art.created_at, art.id
      ) AS keep_id
    FROM public.autograder_regression_test art
  ) ranked
  WHERE ranked.id <> ranked.keep_id;

  -- Move every single-column foreign key that references autograder_regression_test(id).
  FOR v_fk IN
    SELECT c.conrelid::regclass AS referencing_table, a.attname AS referencing_column
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND c.confrelid = 'public.autograder_regression_test'::regclass
      AND array_length(c.conkey, 1) = 1
  LOOP
    EXECUTE format(
      'UPDATE %s AS t SET %I = d.keep_id FROM autograder_regression_test_duplicates d WHERE t.%I = d.duplicate_id',
      v_fk.referencing_table,
      v_fk.referencing_column,
      v_fk.referencing_column
    );
    GET DIAGNOSTICS v_moved = ROW_COUNT;
    IF v_moved > 0 THEN
      RAISE NOTICE 'Moved % row(s) of %.% to the kept regression test', v_moved, v_fk.referencing_table, v_fk.referencing_column;
    END IF;
  END LOOP;

  DELETE FROM public.autograder_regression_test art
  USING autograder_regression_test_duplicates d
  WHERE art.id = d.duplicate_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RAISE NOTICE 'Removed % duplicate autograder_regression_test row(s)', v_deleted;
  DROP TABLE pg_temp.autograder_regression_test_duplicates;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.autograder_regression_test'::regclass
      AND conname = 'autograder_regression_test_autograder_id_repository_key'
  ) THEN
    ALTER TABLE public.autograder_regression_test
      ADD CONSTRAINT autograder_regression_test_autograder_id_repository_key UNIQUE (autograder_id, repository);
  END IF;
END;
$$;

COMMENT ON CONSTRAINT autograder_regression_test_autograder_id_repository_key ON public.autograder_regression_test IS
  'One regression test per repository per autograder (#1276). The Autograder page treats a 23505 on insert as already added.';

CREATE OR REPLACE FUNCTION public.assignment_before_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  CASE TG_OP
  WHEN 'UPDATE' THEN
    IF OLD.template_repo IS NOT NULL AND OLD.template_repo != NEW.template_repo THEN
      -- Skip the rename when the new handout is already a regression test: renaming would
      -- duplicate it.
      UPDATE public.autograder_regression_test art
         SET repository = NEW.template_repo
       WHERE art.repository = OLD.template_repo
         AND art.autograder_id = NEW.id
         AND NOT EXISTS (
           SELECT 1
           FROM public.autograder_regression_test existing
           WHERE existing.autograder_id = NEW.id
             AND existing.repository = NEW.template_repo
         );
    ELSIF OLD.template_repo IS NULL AND NEW.template_repo IS NOT NULL THEN
      INSERT INTO public.autograder_regression_test (repository, autograder_id)
      VALUES (NEW.template_repo, NEW.id)
      ON CONFLICT (autograder_id, repository) DO NOTHING;
    ELSIF OLD.template_repo IS NOT NULL AND NEW.template_repo IS NULL THEN
      DELETE FROM public.autograder_regression_test
       WHERE repository = NEW.template_repo AND autograder_id = NEW.id;
    END IF;
    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'Unexpected TG_OP: "%". Should not occur!', TG_OP;
  END CASE;
END
$function$;
