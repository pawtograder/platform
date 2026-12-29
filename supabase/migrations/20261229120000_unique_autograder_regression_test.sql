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
--      it changes it renames that row. Either write now raises 23505 if that repository is already a
--      regression test (added by hand earlier, or inserted by a concurrent save), which would fail
--      the assignment update. The insert now does nothing on a conflict. The rename catches
--      unique_violation and merges the old handout row into the existing one, the same way step 1
--      merges a duplicate. A NOT EXISTS check before the UPDATE would not be enough: a concurrent
--      insert of the new repository can commit between the check and the write.
--
--   4. adds submission_patterns_count to get_assignment_repo_setup_checks (#1288): the number of
--      non-empty strings in the parsed config's submissionFiles.files and submissionFiles.testFiles.
--      autograder-create-submission rejects every push when it is 0
--      (autograderSetupProblem in submissionGuards.ts), so the readiness panel
--      (lib/assignmentRepoReadiness.ts) reports the autograder as not set up instead of "Ready for
--      students". The other keys are unchanged.
--
-- Steps 1 and 3 share public.merge_autograder_regression_test(from_id, into_id).
--
-- The Autograder page treats a 23505 on insert as "already added"
-- (components/ui/autograder-configuration.tsx).
--
-- Edge case: a regression run already dispatched for a duplicate row reports results with that
-- row's id. If the row was deleted here, autograder-submit-feedback rejects the report as an unknown
-- regression test; the next regression run uses the kept row.

-- Moves every row that references regression test p_from_id to p_into_id, then deletes p_from_id.
-- The referencing columns are found in pg_constraint (every single-column foreign key to
-- autograder_regression_test(id)), so a foreign key added later is moved too.
CREATE OR REPLACE FUNCTION public.merge_autograder_regression_test(p_from_id bigint, p_into_id bigint)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_fk record;
  v_moved bigint;
BEGIN
  IF p_from_id IS NULL OR p_into_id IS NULL OR p_from_id = p_into_id THEN
    RETURN;
  END IF;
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
    EXECUTE format('UPDATE %s SET %I = $1 WHERE %I = $2', v_fk.referencing_table, v_fk.referencing_column, v_fk.referencing_column)
      USING p_into_id, p_from_id;
    GET DIAGNOSTICS v_moved = ROW_COUNT;
    IF v_moved > 0 THEN
      RAISE NOTICE 'Moved % row(s) of %.% from regression test % to %',
        v_moved, v_fk.referencing_table, v_fk.referencing_column, p_from_id, p_into_id;
    END IF;
  END LOOP;
  DELETE FROM public.autograder_regression_test WHERE id = p_from_id;
END
$function$;

-- Called by this migration and by assignment_before_update (SECURITY DEFINER, so it runs as the
-- owner). No client calls it.
REVOKE ALL ON FUNCTION public.merge_autograder_regression_test(bigint, bigint) FROM public, anon, authenticated;

DO $$
DECLARE
  v_dup record;
  v_deleted bigint := 0;
BEGIN
  -- Inside the DO block so the lock holds for the whole statement even when the migration runner
  -- does not wrap the file in a transaction.
  LOCK TABLE public.autograder_regression_test IN ACCESS EXCLUSIVE MODE;

  FOR v_dup IN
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
    WHERE ranked.id <> ranked.keep_id
  LOOP
    PERFORM public.merge_autograder_regression_test(v_dup.duplicate_id, v_dup.keep_id);
    v_deleted := v_deleted + 1;
  END LOOP;
  RAISE NOTICE 'Removed % duplicate autograder_regression_test row(s)', v_deleted;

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
DECLARE
  v_old_id bigint;
  v_new_id bigint;
BEGIN
  CASE TG_OP
  WHEN 'UPDATE' THEN
    IF OLD.template_repo IS NOT NULL AND OLD.template_repo != NEW.template_repo THEN
      BEGIN
        UPDATE public.autograder_regression_test art
           SET repository = NEW.template_repo
         WHERE art.repository = OLD.template_repo
           AND art.autograder_id = NEW.id;
      EXCEPTION WHEN unique_violation THEN
        -- The new handout is already a regression test (added earlier, or by a save that committed
        -- while this UPDATE waited on the unique index). Merge the old handout row into it, as the
        -- dedupe above does. Under READ COMMITTED this statement's snapshot sees the committed row.
        SELECT art.id INTO v_old_id
          FROM public.autograder_regression_test art
         WHERE art.autograder_id = NEW.id AND art.repository = OLD.template_repo;
        SELECT art.id INTO v_new_id
          FROM public.autograder_regression_test art
         WHERE art.autograder_id = NEW.id AND art.repository = NEW.template_repo;
        PERFORM public.merge_autograder_regression_test(v_old_id, v_new_id);
      END;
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

-- 4. get_assignment_repo_setup_checks: the body from 20261221040100_assignment_repo_setup.sql plus
-- submission_patterns_count. The count matches expectedSubmissionPatterns() in
-- supabase/functions/autograder-create-submission/submissionGuards.ts: only string elements of
-- non-zero length in submissionFiles.files and submissionFiles.testFiles, when those are arrays.
create or replace function public.get_assignment_repo_setup_checks(p_assignment_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_a record;
  v_ag record;
  v_hashes_seeded boolean;
  v_submission_patterns integer;
begin
  select a.id, a.class_id, a.repo_mode::text as repo_mode, a.git_provider, a.has_autograder, a.template_repo,
         a.latest_template_sha, a.release_date
    into v_a
    from public.assignments a
   where a.id = p_assignment_id;
  if not found then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  if not public.authorizeforclassgrader(v_a.class_id) then
    raise exception 'Not authorized to view this assignment''s setup';
  end if;

  select ag.grader_repo, ag.config, ag.latest_autograder_sha, ag.workflow_sha
    into v_ag
    from public.autograder ag
   where ag.id = p_assignment_id;

  select exists (
    select 1 from public.assignment_handout_file_hashes h
     where h.assignment_id = p_assignment_id
       and h.sha = v_a.latest_template_sha
  ) into v_hashes_seeded;

  select count(*)::integer
    into v_submission_patterns
    from unnest(array['files', 'testFiles']) as k(key)
   cross join lateral jsonb_array_elements(
           case when jsonb_typeof(v_ag.config->'submissionFiles'->k.key) = 'array'
                then v_ag.config->'submissionFiles'->k.key
                else '[]'::jsonb end) as e(value)
   where jsonb_typeof(e.value) = 'string'
     and length(e.value #>> '{}') > 0;

  return jsonb_build_object(
    'repo_mode', v_a.repo_mode,
    'git_provider', v_a.git_provider,
    'has_autograder', coalesce(v_a.has_autograder, true),
    'release_date', v_a.release_date,
    'template_repo', v_a.template_repo,
    'latest_template_sha', v_a.latest_template_sha,
    'workflow_sha_set', v_ag.workflow_sha is not null,
    'grader_repo', v_ag.grader_repo,
    'config_present', v_ag.config is not null,
    'graded_parts_count', coalesce(jsonb_array_length(
        case when jsonb_typeof(v_ag.config->'gradedParts') = 'array' then v_ag.config->'gradedParts' end), 0),
    'submission_patterns_count', coalesce(v_submission_patterns, 0),
    'latest_autograder_sha', v_ag.latest_autograder_sha,
    'handout_hashes_seeded', coalesce(v_hashes_seeded, false)
  );
end;
$$;

comment on function public.get_assignment_repo_setup_checks(bigint) is
  'The pointers and derived state an assignment needs before students can be graded: handout repo and sha, workflow hash, grader repo, parsed config (graded parts and submission file patterns), grader sha, seeded handout hashes. Course staff only.';

revoke all on function public.get_assignment_repo_setup_checks(bigint) from public, anon;
grant execute on function public.get_assignment_repo_setup_checks(bigint) to authenticated;
