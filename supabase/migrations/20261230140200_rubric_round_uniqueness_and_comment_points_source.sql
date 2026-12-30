-- #1402 One rubric per assignment and review round, and update_rubric_full resolves ids once.
-- #1403 Changing a check's fallback points no longer overwrites points that came from an option.
--
-- Deploy (charts/pawtograder/images/migrations/migrate.sh) runs this file with psql
-- --single-transaction, so every lock below is held until the file commits. Give up after
-- 5 seconds rather than queue behind a long transaction; the deploy can be retried.
SET LOCAL lock_timeout = '5s';

-- =============================================================================================
-- 1. Where a rubric comment's points came from (#1403)
-- =============================================================================================
-- A comment that applies a rubric check gets its points from one of three places:
--   'check'  : the check's fallback points (rubric_checks.points).
--   'option' : one of the check's options (rubric_checks.data->'options'[*].points).
--   'custom' : a person typed them: an exam check's points box, a different score picked
--              after the fact, a regrade decision.
-- update_rubric_full_with_report used to copy a changed fallback onto every comment on the
-- check, so a comment scored from an option lost its option's points. It now copies it only
-- onto 'check' comments.
--
-- NULL means "not recorded": a comment with no rubric check, or one written before this
-- migration. Legacy rows are not backfilled here: that would rewrite every graded comment in
-- one deploy transaction and fire their audit and realtime triggers. The rubric save
-- classifies a check's legacy comments the first time that check's fallback or options change,
-- while the check still holds the values those comments were scored against. The source
-- matters only when the fallback changes, but by then an earlier option edit would have
-- removed what a legacy option comment is recognised by.
CREATE TYPE public.rubric_comment_points_source AS ENUM ('check', 'option', 'custom');

COMMENT ON TYPE public.rubric_comment_points_source IS
  'Where a rubric comment''s points came from: check = the check''s fallback points, option = one of the check''s data.options, custom = set by a person (exam points box, score edit, regrade). Only check comments follow a change to the fallback.';

-- BEFORE INSERT OR UPDATE OF points, rubric_check_id, points_source on the three comment tables.
--
-- The writer may state the source (the grading UI does, because only it knows a grader picked
-- an option worth the same as the fallback). The trigger keeps a stated source while it still
-- describes the row, and otherwise works it out:
--   * no rubric check or NULL points      -> NULL (an unscored annotation has no score to cascade)
--   * stated 'custom'                     -> kept
--   * stated 'check'  and points = fallback -> kept
--   * stated 'option' and points = an option's points -> kept
--   * anything else, or NULL              -> inferred:
--       linked to an adjudicated regrade (resolved/escalated/closed with points, not an
--         auto-resolved comment deletion) -> 'custom';
--       points = fallback                 -> 'check', unless an option is worth the same and the
--         comment text is that option's whole label, alone or followed by a line break (every
--         grading path that applies an option writes it that way) -> 'option', or the comment
--         text carries a DIFFERENT option's whole label (e.g. a legacy option comment whose
--         points were later edited to the fallback in CheckScoreEditor) -> 'custom';
--       points = an option's points        -> 'option';
--       otherwise                          -> 'custom'.
-- Moving a comment to another check is judged the same way: the source in NEW is checked
-- against the new check and kept if it holds there. A trigger cannot tell a source the writer
-- restated from one carried over from OLD, so it treats both as stated. That is what the one
-- writer that moves comments needs (the grading UI's check selector sends 'option' when the new
-- check has options; clearing it would turn an option worth the new fallback into 'check', and
-- the next fallback change would overwrite the grader's choice). A carried-over source that
-- does not hold on the new check is inferred again, and 'custom' stays 'custom': those points
-- were set by a person, and the move did not change them.
--
-- Changing only the points, without stating a new source, is a person's score change: a regrade
-- resolution or closure, update_regrade_request_points, a score edit. Those rows become 'custom'
-- (or stay 'option' when the new points are an option's), even when the new points equal the
-- fallback, so a later fallback change cannot overwrite the decision. The one exception is the
-- fallback cascade in update_rubric_full_with_report, which sets the transaction-local setting
-- pawtograder.rubric_cascade = 'on' while it moves 'check' rows to the new fallback; those keep
-- 'check'.
--
-- On insert, the tie between an option and the fallback, with no label to go by, resolves to
-- 'check': that is how every such comment was treated before, so writers that do not state a
-- source (the autograder, CLI import) change no behaviour there. A comment materialized by a
-- regrade (_materialize_bare_check_regrade_comment, redefined below) states 'custom'.
--
-- SECURITY DEFINER so the check is read whatever the writer's RLS shows them (a student
-- applying a self-review check); it reads only the check's points and options and writes only
-- NEW. Trigger functions need no EXECUTE grant.
CREATE OR REPLACE FUNCTION public.set_rubric_comment_points_source()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_check_points numeric;
  v_options jsonb;
  v_matches_option boolean;
  v_label_matches_option boolean;
BEGIN
  IF NEW.rubric_check_id IS NULL OR NEW.points IS NULL THEN
    NEW.points_source := NULL;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.points_source IS NOT NULL
       AND NEW.points_source IS NOT DISTINCT FROM OLD.points_source
       AND NEW.points IS NOT DISTINCT FROM OLD.points
       AND NEW.rubric_check_id IS NOT DISTINCT FROM OLD.rubric_check_id THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT rc.points,
         CASE WHEN jsonb_typeof(rc.data->'options') = 'array' THEN rc.data->'options' ELSE '[]'::jsonb END
  INTO v_check_points, v_options
  FROM public.rubric_checks rc
  WHERE rc.id = NEW.rubric_check_id;

  IF NOT FOUND THEN
    -- The foreign key reports a check that does not exist.
    RETURN NEW;
  END IF;

  v_matches_option := EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(v_options) o
    WHERE pg_catalog.jsonb_typeof(o->'points') = 'number'
      AND (o->>'points')::numeric = NEW.points
  );

  -- A score change on the same check that does not state a new source (a regrade resolution or
  -- closure, update_regrade_request_points, a score edit) was set by a person. Keep 'option' if
  -- the new points are still one of the check's options; anything else is 'custom', even when the
  -- points equal the fallback. Inferring 'check' there would let the next fallback change
  -- overwrite the decision. update_rubric_full_with_report sets pawtograder.rubric_cascade while
  -- it copies a new fallback onto 'check' comments, and those rows stay 'check'.
  IF TG_OP = 'UPDATE'
     AND NEW.points IS DISTINCT FROM OLD.points
     AND NEW.rubric_check_id IS NOT DISTINCT FROM OLD.rubric_check_id
     AND NEW.points_source IS NOT DISTINCT FROM OLD.points_source
     AND COALESCE(pg_catalog.current_setting('pawtograder.rubric_cascade', true), '') <> 'on' THEN
    NEW.points_source := CASE
      WHEN NEW.points_source = 'option' AND v_matches_option THEN 'option'
      ELSE 'custom'
    END::public.rubric_comment_points_source;
    RETURN NEW;
  END IF;

  IF NEW.points_source = 'custom'
     OR (NEW.points_source = 'check' AND NEW.points = v_check_points)
     OR (NEW.points_source = 'option' AND v_matches_option) THEN
    RETURN NEW;
  END IF;

  -- A comment linked to an adjudicated regrade request (resolved by a grader, escalated after
  -- grader resolution, or closed by an instructor — excluding auto-resolved comment deletions)
  -- holds an adjudicated score, even when those points happen to equal the check's fallback.
  IF NEW.regrade_request_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.submission_regrade_requests srr
    WHERE srr.id = NEW.regrade_request_id
      AND srr.status IN ('resolved', 'escalated', 'closed')
      AND (srr.resolved_points IS NOT NULL OR srr.closed_points IS NOT NULL)
      AND COALESCE(srr.resolution_reason, '') <> 'comment_deleted'
  ) THEN
    NEW.points_source := 'custom';
    RETURN NEW;
  END IF;

  IF NEW.points = v_check_points THEN
    v_label_matches_option := v_matches_option AND EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(v_options) o
      WHERE pg_catalog.jsonb_typeof(o->'points') = 'number'
        AND (o->>'points')::numeric = NEW.points
        AND COALESCE(o->>'label', '') <> ''
        -- The whole label: alone, or followed by a line break and the grader's text. A label
        -- that is only a prefix of the first line ("No" in "Not enough detail") does not count.
        AND (pg_catalog.btrim(COALESCE(NEW.comment, '')) = o->>'label'
             OR pg_catalog.starts_with(COALESCE(NEW.comment, ''), (o->>'label') || E'\n')
             OR pg_catalog.starts_with(COALESCE(NEW.comment, ''), (o->>'label') || E'\r\n'))
    );
    IF v_label_matches_option THEN
      NEW.points_source := 'option';
    ELSIF EXISTS (
      -- A legacy comment that started from a different option (its text carries that option's
      -- label) and later had its points edited to the fallback (e.g. via CheckScoreEditor) is
      -- hand-set, not fallback-sourced.
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(v_options) o
      WHERE COALESCE(o->>'label', '') <> ''
        AND (pg_catalog.btrim(COALESCE(NEW.comment, '')) = o->>'label'
             OR pg_catalog.starts_with(COALESCE(NEW.comment, ''), (o->>'label') || E'\n')
             OR pg_catalog.starts_with(COALESCE(NEW.comment, ''), (o->>'label') || E'\r\n'))
    ) THEN
      NEW.points_source := 'custom';
    ELSE
      NEW.points_source := 'check';
    END IF;
  ELSIF v_matches_option THEN
    NEW.points_source := 'option';
  ELSE
    NEW.points_source := 'custom';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.set_rubric_comment_points_source() IS
  'BEFORE INSERT/UPDATE OF points, rubric_check_id, points_source trigger on the grading comment tables: keeps a stated points_source that still describes the row, otherwise infers check/option/custom from the check''s fallback points and options (#1403).';

REVOKE ALL ON FUNCTION public.set_rubric_comment_points_source() FROM PUBLIC, anon, authenticated;

-- =============================================================================================
-- 2. update_rubric_full_with_report (#1402, #1403)
-- =============================================================================================
-- From 20261217060000_rubric_check_delete_regrade_visibility.sql, the newest definition. The
-- signature is unchanged, so it is replaced in place; its comment and grants are set again
-- below so this file states them. update_rubric_full (20261126120000) wraps it and needs no
-- change. Changes:
--   * (#1402) Every payload part, criterion and check is resolved to "existing row of this
--     rubric" or "new" once, before Phase 0, and every phase reads that decision by the
--     item's position. Before, Phases 1-4 each looked the input id up in the table again,
--     after earlier phases had inserted rows, so an id carried in from another rubric or
--     database could match the id a row had just been given and update it instead of
--     inserting. An id that appears twice claims its row once; the repeat is created as new.
--   * (#1402) Creating a rubric is refused, with HINT rubric_round_conflict, when the
--     assignment already has one for the review round, whatever the round and whether or not
--     it is linked from assignments. A race between two creates ends at
--     rubrics_assignment_id_review_round_key and is reported the same way.
--   * (#1403) A check whose fallback points or options change first has its unclassified
--     (legacy) comments classified against the check as it was, then a new fallback is copied
--     only to the comments whose points_source is 'check'. The summary counts the comments that
--     kept their option or hand-set points.
CREATE OR REPLACE FUNCTION public.update_rubric_full_with_report(
  p_rubric jsonb,
  p_confirm_delete_check_ids bigint[] DEFAULT ARRAY[]::bigint[],
  p_previewed_at timestamptz DEFAULT NULL,
  p_expected_active_comment_count int DEFAULT NULL,
  p_expected_active_item_keys text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
SET statement_timeout TO '3min'
AS $function$
DECLARE
  v_rubric_id bigint;
  v_class_id bigint;
  v_assignment_id bigint;
  v_review_round review_round;

  v_is_new_rubric boolean := false;
  v_broad_change boolean := false;

  v_old_name text;
  v_old_description text;
  v_old_is_private boolean;
  v_old_cap boolean;
  v_old_hide_unless_assigned boolean;
  v_old_assignment_id bigint;
  v_old_review_round review_round;
  v_link_round review_round;
  v_linked_rubric_id bigint;
  v_link_rows int := 0;

  v_new_name text;
  v_new_description text;
  v_new_is_private boolean;
  v_new_cap boolean;
  v_new_hide_unless_assigned boolean;

  v_parts_added int := 0;
  v_parts_updated int := 0;
  v_parts_removed int := 0;
  v_criteria_added int := 0;
  v_criteria_updated int := 0;
  v_criteria_removed int := 0;
  v_checks_added int := 0;
  v_checks_updated int := 0;
  v_checks_removed int := 0;
  v_checks_points_cascaded int := 0;
  v_comments_deleted int := 0;
  v_tmp_count int := 0;
  v_refs_added int := 0;
  v_refs_removed int := 0;
  v_reviews_recomputed int := 0;
  v_foreign_ids_remapped int := 0;
  v_ref_ids bigint[];

  -- Input map key -> real DB id, after insert/update phases.
  v_part_id_map jsonb := '{}'::jsonb;
  v_criteria_id_map jsonb := '{}'::jsonb;
  v_check_id_map jsonb := '{}'::jsonb;

  v_part jsonb;
  v_criterion jsonb;
  v_check jsonb;
  v_ref jsonb;

  v_input_part_id bigint;
  v_input_criteria_id bigint;
  v_input_check_id bigint;
  v_part_id bigint;
  v_criteria_id bigint;
  v_check_id bigint;
  v_review_id bigint;

  v_part_ord int;
  v_crit_ord int;
  v_check_ord int;
  v_part_map_key text;
  v_criteria_map_key text;
  v_check_map_key text;

  -- (#1402) What each payload item resolved to, decided once before any write: position key
  -- ('p', 'p_c', 'p_c_k') -> id of the existing row it updates. A key that is absent is new.
  v_part_target jsonb := '{}'::jsonb;
  v_criteria_target jsonb := '{}'::jsonb;
  v_check_target jsonb := '{}'::jsonb;
  v_kept_part_ids bigint[] := ARRAY[]::bigint[];
  v_kept_criteria_ids bigint[] := ARRAY[]::bigint[];
  v_kept_check_ids bigint[] := ARRAY[]::bigint[];
  v_comments_points_kept int := 0;
  v_constraint_name text;

  v_points_changed_check_ids bigint[] := ARRAY[]::bigint[];
  v_removed_check_ids bigint[] := ARRAY[]::bigint[];
  v_in_use_check_ids bigint[] := ARRAY[]::bigint[];
  v_affected_review_ids bigint[] := ARRAY[]::bigint[];
  v_actual_active_comment_count int := 0;
  v_actual_active_item_keys text[] := ARRAY[]::text[];
  v_expected_active_item_keys text[] := ARRAY[]::text[];
  v_open_comment_regrade_ids bigint[] := ARRAY[]::bigint[];
  v_affected_comment_regrade_ids bigint[] := ARRAY[]::bigint[];
  v_has_newer_activity boolean := false;
  v_actor_profile_id uuid;
  v_deleted_checks_report jsonb := NULL;

  v_old_is_individual_grading boolean;
  v_old_is_assign_to_student boolean;
  v_old_rubric_part_id bigint;
  v_old_total_points int;
  v_old_is_additive boolean;
  v_old_is_deduction_only boolean;
  v_old_points numeric;
  v_old_options jsonb;
  v_old_criteria_id bigint;

  v_bad_name text;
  v_bad_parent_name text;
  v_bad_points numeric;

  v_changes text[] := ARRAY[]::text[];
  v_summary text;
BEGIN
  v_rubric_id := NULLIF((p_rubric->>'id')::bigint, 0);
  v_class_id := (p_rubric->>'class_id')::bigint;
  v_assignment_id := (p_rubric->>'assignment_id')::bigint;
  v_review_round := (p_rubric->>'review_round')::review_round;
  v_new_name := p_rubric->>'name';
  v_new_description := p_rubric->>'description';
  v_new_is_private := COALESCE((p_rubric->>'is_private')::boolean, false);
  v_new_cap := COALESCE((p_rubric->>'cap_score_to_assignment_points')::boolean, false);
  v_new_hide_unless_assigned := CASE
    WHEN p_rubric ? 'hide_unless_assigned'
    THEN (p_rubric->>'hide_unless_assigned')::boolean
  END;

  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'class_id is required';
  END IF;
  IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_rubrics')) THEN
    RAISE EXCEPTION 'Not authorized to edit rubrics in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_assignment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.assignments a WHERE a.id = v_assignment_id AND a.class_id = v_class_id
  ) THEN
    RAISE EXCEPTION 'Assignment % does not belong to class %', v_assignment_id, v_class_id;
  END IF;
  IF v_new_name IS NULL OR length(trim(v_new_name)) = 0 THEN
    RAISE EXCEPTION 'Rubric name is required';
  END IF;

  SELECT ur.private_profile_id
  INTO v_actor_profile_id
  FROM public.user_roles ur
  WHERE ur.user_id = auth.uid()
    AND ur.class_id = v_class_id
    AND ur.disabled = false
  ORDER BY ur.id ASC
  LIMIT 1;

  SELECT array_agg(DISTINCT (ref->>'referenced_rubric_check_id')::bigint)
  INTO v_ref_ids
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
       jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk,
       jsonb_array_elements(COALESCE(chk->'references', '[]'::jsonb)) ref
  WHERE ref->>'referenced_rubric_check_id' IS NOT NULL;

  IF v_ref_ids IS NOT NULL AND cardinality(v_ref_ids) <> (
    SELECT count(*) FROM public.rubric_checks rc
    WHERE rc.id = ANY (v_ref_ids) AND rc.class_id = v_class_id
  ) THEN
    RAISE EXCEPTION 'Referenced rubric check does not belong to class %', v_class_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  ----------------------------------------------------------------
  -- Reject negative points before touching anything.
  ----------------------------------------------------------------
  SELECT crit->>'name', part->>'name', (crit->>'total_points')::numeric
  INTO v_bad_name, v_bad_parent_name, v_bad_points
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit
  WHERE COALESCE((crit->>'total_points')::numeric, 0) < 0
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Criterion "%" in part "%" has negative total_points (%). Total points must be zero or greater; for deductions set the criterion scoring mode to deduct-from-total or deduction-only instead of using negative points.',
      COALESCE(v_bad_name, '(unnamed)'), COALESCE(v_bad_parent_name, '(unnamed)'), v_bad_points
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT chk->>'name', crit->>'name', (chk->>'points')::numeric
  INTO v_bad_name, v_bad_parent_name, v_bad_points
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
       jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk
  WHERE COALESCE((chk->>'points')::numeric, 0) < 0
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Check "%" in criterion "%" has negative points (%). Points must be zero or greater; for deductions set the criterion scoring mode to deduct-from-total or deduction-only instead of using negative points.',
      COALESCE(v_bad_name, '(unnamed)'), COALESCE(v_bad_parent_name, '(unnamed)'), v_bad_points
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT opt->>'label', chk->>'name', (opt->>'points')::numeric
  INTO v_bad_name, v_bad_parent_name, v_bad_points
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
       jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk,
       jsonb_array_elements(
         CASE WHEN jsonb_typeof(chk->'data'->'options') = 'array'
              THEN chk->'data'->'options'
              ELSE '[]'::jsonb
         END
       ) opt
  WHERE COALESCE((opt->>'points')::numeric, 0) < 0
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Option "%" in check "%" has negative points (%). Points must be zero or greater; for deductions set the criterion scoring mode to deduct-from-total or deduction-only instead of using negative points.',
      COALESCE(v_bad_name, '(unnamed)'), COALESCE(v_bad_parent_name, '(unnamed)'), v_bad_points
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_rubric_id IS NULL THEN
    -- (#1402) One rubric per (assignment, review round), for every round. #1333 refused a
    -- second grading or self-review rubric only through the assignments link below, which
    -- let a meta-grading create through when an older, unlinked meta rubric existed, and
    -- never checked code-walk. This refuses them all, linked or not, including the legacy
    -- duplicates that rubrics_assignment_id_review_round_key leaves out. The unique index
    -- decides a race between two creates; its violation is reported the same way.
    IF v_review_round IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.rubrics r
      WHERE r.assignment_id = v_assignment_id AND r.review_round = v_review_round
    ) THEN
      -- Same message as the race below and as #1333's link check: to the editor these are one
      -- case (someone else's rubric holds the round), and tests/e2e/rubrics-by-capability-db
      -- matches it.
      RAISE EXCEPTION 'A rubric for this round was just created by someone else, so your changes weren''t saved. Copy your unsaved YAML before reloading the page to edit it.'
        USING ERRCODE = 'unique_violation', HINT = 'rubric_round_conflict';
    END IF;

    BEGIN
      INSERT INTO public.rubrics (
        name, description, assignment_id, class_id, is_private, review_round,
        cap_score_to_assignment_points, hide_unless_assigned
      )
      VALUES (
        v_new_name, v_new_description, v_assignment_id, v_class_id, v_new_is_private,
        v_review_round, v_new_cap, COALESCE(v_new_hide_unless_assigned, false)
      )
      RETURNING id INTO v_rubric_id;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
      IF v_constraint_name = 'rubrics_assignment_id_review_round_key' THEN
        RAISE EXCEPTION 'A rubric for this round was just created by someone else, so your changes weren''t saved. Copy your unsaved YAML before reloading the page to edit it.'
          USING ERRCODE = 'unique_violation', HINT = 'rubric_round_conflict';
      END IF;
      RAISE;
    END;
    v_is_new_rubric := true;
    v_broad_change := true;
  ELSE
    SELECT name, description, is_private, cap_score_to_assignment_points, hide_unless_assigned,
           assignment_id, review_round
    INTO v_old_name, v_old_description, v_old_is_private, v_old_cap, v_old_hide_unless_assigned,
         v_old_assignment_id, v_old_review_round
    FROM public.rubrics
    WHERE id = v_rubric_id AND class_id = v_class_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Rubric % not found in class %', v_rubric_id, v_class_id;
    END IF;

    IF v_assignment_id IS DISTINCT FROM v_old_assignment_id THEN
      RAISE EXCEPTION 'assignment_id % does not match rubric %''s assignment %',
        v_assignment_id, v_rubric_id, v_old_assignment_id;
    END IF;

    IF v_old_name IS DISTINCT FROM v_new_name
       OR v_old_description IS DISTINCT FROM v_new_description
       OR v_old_is_private IS DISTINCT FROM v_new_is_private
       OR v_old_cap IS DISTINCT FROM v_new_cap
       OR (v_new_hide_unless_assigned IS NOT NULL AND v_old_hide_unless_assigned IS DISTINCT FROM v_new_hide_unless_assigned) THEN
      UPDATE public.rubrics
      SET name = v_new_name,
          description = v_new_description,
          is_private = v_new_is_private,
          cap_score_to_assignment_points = v_new_cap,
          hide_unless_assigned = COALESCE(v_new_hide_unless_assigned, hide_unless_assigned)
      WHERE id = v_rubric_id;
    END IF;

    IF v_old_cap IS DISTINCT FROM v_new_cap THEN
      v_broad_change := true;
    END IF;
  END IF;

  v_link_round := CASE WHEN v_is_new_rubric THEN v_review_round ELSE v_old_review_round END;
  IF v_assignment_id IS NOT NULL
     AND v_link_round IN ('grading-review', 'self-review', 'meta-grading-review') THEN
    SELECT CASE v_link_round
             WHEN 'grading-review' THEN a.grading_rubric_id
             WHEN 'self-review' THEN a.self_review_rubric_id
             ELSE a.meta_grading_rubric_id
           END
    INTO v_linked_rubric_id
    FROM public.assignments a
    WHERE a.id = v_assignment_id;

    IF v_linked_rubric_id IS NULL THEN
      CASE v_link_round
        WHEN 'grading-review' THEN
          UPDATE public.assignments SET grading_rubric_id = v_rubric_id
          WHERE id = v_assignment_id AND grading_rubric_id IS NULL;
          GET DIAGNOSTICS v_link_rows = ROW_COUNT;
        WHEN 'self-review' THEN
          UPDATE public.assignments SET self_review_rubric_id = v_rubric_id
          WHERE id = v_assignment_id AND self_review_rubric_id IS NULL;
          GET DIAGNOSTICS v_link_rows = ROW_COUNT;
        ELSE
          UPDATE public.assignments SET meta_grading_rubric_id = v_rubric_id
          WHERE id = v_assignment_id AND meta_grading_rubric_id IS NULL;
          GET DIAGNOSTICS v_link_rows = ROW_COUNT;
      END CASE;
    END IF;

    IF v_is_new_rubric AND v_link_rows = 0 THEN
      RAISE EXCEPTION 'A rubric for this round was just created by someone else, so your changes weren''t saved. Copy your unsaved YAML before reloading the page to edit it.'
        USING ERRCODE = 'unique_violation', HINT = 'rubric_round_conflict';
    END IF;
  END IF;

  ----------------------------------------------------------------
  -- Resolve every payload item's id once, before any write (#1402).
  --
  -- Each part, criterion and check in the payload is keyed by its position ('p', 'p_c',
  -- 'p_c_k', 1-based) and resolved here, against the rubric as it stands before this call,
  -- to either an existing row of this rubric or "new". Every phase below reads that
  -- decision. Before, each phase looked the input id up in the table again, after earlier
  -- phases had inserted rows: an import carrying ids from another rubric (or another
  -- database) could name the id a new row had just been given, and a later phase then took
  -- the item for that new row and updated it instead of inserting its own.
  --
  -- An id may claim a row only once. A second item carrying the same id (a part, criterion
  -- or check copied inside the YAML) is created as new rather than updating the same row
  -- twice. Non-positive ids (the editor's -1 placeholders) are always new.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_input_part_id := COALESCE((v_part->>'id')::bigint, 0);
    IF v_input_part_id > 0 THEN
      IF NOT v_input_part_id = ANY(v_kept_part_ids)
         AND EXISTS (
           SELECT 1 FROM public.rubric_parts
           WHERE id = v_input_part_id AND rubric_id = v_rubric_id
         ) THEN
        v_kept_part_ids := array_append(v_kept_part_ids, v_input_part_id);
        v_part_target := v_part_target || jsonb_build_object(v_part_ord::text, v_input_part_id);
      ELSE
        v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
      END IF;
    END IF;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_input_criteria_id := COALESCE((v_criterion->>'id')::bigint, 0);
      IF v_input_criteria_id > 0 THEN
        IF NOT v_input_criteria_id = ANY(v_kept_criteria_ids)
           AND EXISTS (
             SELECT 1 FROM public.rubric_criteria
             WHERE id = v_input_criteria_id AND rubric_id = v_rubric_id
           ) THEN
          v_kept_criteria_ids := array_append(v_kept_criteria_ids, v_input_criteria_id);
          v_criteria_target := v_criteria_target
            || jsonb_build_object(v_part_ord::text || '_' || v_crit_ord::text, v_input_criteria_id);
        ELSE
          v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
        END IF;
      END IF;

      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_input_check_id := COALESCE((v_check->>'id')::bigint, 0);
        IF v_input_check_id > 0 THEN
          IF NOT v_input_check_id = ANY(v_kept_check_ids)
             AND EXISTS (
               SELECT 1 FROM public.rubric_checks
               WHERE id = v_input_check_id AND rubric_id = v_rubric_id
             ) THEN
            v_kept_check_ids := array_append(v_kept_check_ids, v_input_check_id);
            v_check_target := v_check_target
              || jsonb_build_object(
                   v_part_ord::text || '_' || v_crit_ord::text || '_' || v_check_ord::text,
                   v_input_check_id
                 );
          ELSE
            v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  ----------------------------------------------------------------
  -- Phase 0: deletes (leaf -> root). A row is kept exactly when a payload item resolved to it.
  ----------------------------------------------------------------
  SELECT COALESCE(array_agg(id), ARRAY[]::bigint[]) INTO v_removed_check_ids
  FROM public.rubric_checks
  WHERE rubric_id = v_rubric_id
    AND id <> ALL (v_kept_check_ids);

  IF array_length(v_removed_check_ids, 1) > 0 THEN
    -- Lock removed rubric_checks rows in deterministic order so concurrent comment or regrade
    -- inserts referencing these checks wait until this save completes, and any already-running
    -- FK-holding transactions commit before we inspect active_usage.
    PERFORM 1
    FROM public.rubric_checks
    WHERE id = ANY(v_removed_check_ids)
    ORDER BY id
    FOR UPDATE;

    -- Identify which removed checks currently have active comments or active bare-check regrade requests.
    WITH active_usage AS (
      SELECT rubric_check_id AS id FROM public.submission_comments
      WHERE rubric_check_id = ANY(v_removed_check_ids) AND deleted_at IS NULL
      UNION
      SELECT rubric_check_id AS id FROM public.submission_file_comments
      WHERE rubric_check_id = ANY(v_removed_check_ids) AND deleted_at IS NULL
      UNION
      SELECT rubric_check_id AS id FROM public.submission_artifact_comments
      WHERE rubric_check_id = ANY(v_removed_check_ids) AND deleted_at IS NULL
      UNION
      SELECT rubric_check_id AS id FROM public.submission_regrade_requests
      WHERE rubric_check_id = ANY(v_removed_check_ids)
        AND submission_comment_id IS NULL
        AND submission_file_comment_id IS NULL
        AND submission_artifact_comment_id IS NULL
        AND status IN ('draft', 'opened', 'escalated')
    )
    SELECT COALESCE(array_agg(id), ARRAY[]::bigint[]) INTO v_in_use_check_ids
    FROM active_usage;

    IF array_length(v_in_use_check_ids, 1) > 0 THEN
      -- Every in-use check must have been explicitly confirmed by the caller.
      IF NOT (v_in_use_check_ids <@ COALESCE(p_confirm_delete_check_ids, ARRAY[]::bigint[])) THEN
        RAISE EXCEPTION 'One or more rubric checks being deleted are currently applied to submissions. Review affected submissions and confirm deletion.'
          USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_checks_in_use';
      END IF;

      -- Lock affected active comments and regrade requests in deterministic id order before
      -- checking timestamps and active_item_keys so concurrent create_regrade_request or
      -- update_regrade_request_status calls cannot mutate them between validation and deletion.
      PERFORM 1
      FROM public.submission_comments
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE;

      PERFORM 1
      FROM public.submission_file_comments
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE;

      PERFORM 1
      FROM public.submission_artifact_comments
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE;

      PERFORM 1
      FROM public.submission_regrade_requests srr
      WHERE srr.id IN (
        SELECT id FROM public.submission_regrade_requests
        WHERE rubric_check_id = ANY(v_in_use_check_ids)
        UNION
        SELECT sc.regrade_request_id FROM public.submission_comments sc
        WHERE sc.rubric_check_id = ANY(v_in_use_check_ids) AND sc.deleted_at IS NULL AND sc.regrade_request_id IS NOT NULL
        UNION
        SELECT sfc.regrade_request_id FROM public.submission_file_comments sfc
        WHERE sfc.rubric_check_id = ANY(v_in_use_check_ids) AND sfc.deleted_at IS NULL AND sfc.regrade_request_id IS NOT NULL
        UNION
        SELECT sac.regrade_request_id FROM public.submission_artifact_comments sac
        WHERE sac.rubric_check_id = ANY(v_in_use_check_ids) AND sac.deleted_at IS NULL AND sac.regrade_request_id IS NOT NULL
      )
      ORDER BY srr.id
      FOR UPDATE;

      -- Guard against new comments or bare-check regrade requests arriving after preview.
      SELECT
        (SELECT count(*)::int FROM public.submission_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL) +
        (SELECT count(*)::int FROM public.submission_file_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL) +
        (SELECT count(*)::int FROM public.submission_artifact_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL)
      INTO v_actual_active_comment_count;

      IF p_previewed_at IS NOT NULL THEN
        SELECT (
          EXISTS (SELECT 1 FROM public.submission_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL AND created_at > p_previewed_at)
          OR EXISTS (SELECT 1 FROM public.submission_file_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL AND created_at > p_previewed_at)
          OR EXISTS (SELECT 1 FROM public.submission_artifact_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL AND created_at > p_previewed_at)
          OR EXISTS (
            SELECT 1 FROM public.submission_regrade_requests
            WHERE rubric_check_id = ANY(v_in_use_check_ids)
              AND submission_comment_id IS NULL
              AND submission_file_comment_id IS NULL
              AND submission_artifact_comment_id IS NULL
              AND status IN ('draft', 'opened', 'escalated')
              AND created_at > p_previewed_at
          )
          OR EXISTS (
            SELECT 1
            FROM (
              SELECT sc.regrade_request_id FROM public.submission_comments sc
              WHERE sc.rubric_check_id = ANY(v_in_use_check_ids) AND sc.deleted_at IS NULL AND sc.regrade_request_id IS NOT NULL
              UNION
              SELECT sfc.regrade_request_id FROM public.submission_file_comments sfc
              WHERE sfc.rubric_check_id = ANY(v_in_use_check_ids) AND sfc.deleted_at IS NULL AND sfc.regrade_request_id IS NOT NULL
              UNION
              SELECT sac.regrade_request_id FROM public.submission_artifact_comments sac
              WHERE sac.rubric_check_id = ANY(v_in_use_check_ids) AND sac.deleted_at IS NULL AND sac.regrade_request_id IS NOT NULL
            ) active_c_rr
            JOIN public.submission_regrade_requests srr ON srr.id = active_c_rr.regrade_request_id
            WHERE srr.last_updated_at > p_previewed_at
          )
          OR EXISTS (
            SELECT 1 FROM public.submission_regrade_requests srr
            WHERE srr.rubric_check_id = ANY(v_in_use_check_ids)
              AND srr.last_updated_at > p_previewed_at
              AND (
                srr.submission_comment_id IN (
                  SELECT id FROM public.submission_comments
                  WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
                )
                OR srr.submission_file_comment_id IN (
                  SELECT id FROM public.submission_file_comments
                  WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
                )
                OR srr.submission_artifact_comment_id IN (
                  SELECT id FROM public.submission_artifact_comments
                  WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
                )
              )
          )
        ) INTO v_has_newer_activity;
      END IF;

      IF p_expected_active_item_keys IS NULL THEN
        RAISE EXCEPTION 'Confirmed rubric check deletion requires expected active item keys from preview_rubric_check_deletions.'
          USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_checks_in_use';
      END IF;

      SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[])
      INTO v_actual_active_item_keys
      FROM (
        SELECT 'submission:' || id::text AS k
        FROM public.submission_comments
        WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
        UNION ALL
        SELECT 'file:' || id::text AS k
        FROM public.submission_file_comments
        WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
        UNION ALL
        SELECT 'artifact:' || id::text AS k
        FROM public.submission_artifact_comments
        WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
        UNION ALL
        SELECT 'bare_regrade:' || id::text AS k
        FROM public.submission_regrade_requests
        WHERE rubric_check_id = ANY(v_in_use_check_ids)
          AND submission_comment_id IS NULL
          AND submission_file_comment_id IS NULL
          AND submission_artifact_comment_id IS NULL
          AND status IN ('draft', 'opened', 'escalated')
        UNION ALL
        SELECT 'comment_regrade:' || (app->'regrade_request'->>'regrade_request_id') || ':' || (app->'regrade_request'->>'status') AS k
        FROM jsonb_array_elements(public._collect_rubric_check_usage(v_rubric_id, v_class_id, v_in_use_check_ids)) chk,
             jsonb_array_elements(COALESCE(chk->'applications', '[]'::jsonb)) app
        WHERE app->'regrade_request' IS NOT NULL
          AND jsonb_typeof(app->'regrade_request') = 'object'
      ) actual_items;

      SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::text[])
      INTO v_expected_active_item_keys
      FROM unnest(p_expected_active_item_keys) AS k;

      IF v_actual_active_item_keys IS DISTINCT FROM v_expected_active_item_keys THEN
        v_has_newer_activity := true;
      END IF;

      IF v_has_newer_activity
         OR (p_expected_active_comment_count IS NOT NULL AND v_actual_active_comment_count > p_expected_active_comment_count) THEN
        RAISE EXCEPTION 'Comments or regrade requests on a rubric check being deleted changed while you were reviewing. Review the updated list and confirm again.'
          USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_checks_in_use';
      END IF;

      -- Snapshot ground-truth report before soft-deleting comments and detaching checks.
      v_deleted_checks_report := jsonb_build_object(
        'deleted_at', now(),
        'rubric_id', v_rubric_id,
        'rubric_name', v_new_name,
        'checks', public._collect_rubric_check_usage(v_rubric_id, v_class_id, v_in_use_check_ids)
      );

      -- Capture open/draft comment-backed regrade requests on the checks being soft-deleted
      -- BEFORE updating the comments so we can relabel ONLY the requests resolved by this save
      -- (and leave earlier comment_deleted history untouched).
      SELECT COALESCE(array_agg(srr.id), ARRAY[]::bigint[])
      INTO v_open_comment_regrade_ids
      FROM public.submission_regrade_requests srr
      WHERE srr.status IN ('draft', 'opened')
        AND (
          srr.submission_comment_id IN (
            SELECT id FROM public.submission_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_file_comment_id IN (
            SELECT id FROM public.submission_file_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_artifact_comment_id IN (
            SELECT id FROM public.submission_artifact_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
        );

      -- Also capture resolved/escalated comment-backed regrade requests whose active backing
      -- comment is being soft-deleted right now, so deleting the check flags those undone
      -- decisions/escalations with resolution_reason = 'rubric_check_deleted' while leaving
      -- historical already-soft-deleted comment_deleted rows untouched.
      SELECT COALESCE(array_agg(srr.id), ARRAY[]::bigint[])
      INTO v_affected_comment_regrade_ids
      FROM public.submission_regrade_requests srr
      WHERE srr.status IN ('resolved', 'escalated')
        AND (
          srr.submission_comment_id IN (
            SELECT id FROM public.submission_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_file_comment_id IN (
            SELECT id FROM public.submission_file_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_artifact_comment_id IN (
            SELECT id FROM public.submission_artifact_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
        );

      -- Soft-delete confirmed active comments across all three comment tables and detach rubric_check_id.
      UPDATE public.submission_comments
      SET deleted_at = now(),
          edited_at = now(),
          edited_by = COALESCE(v_actor_profile_id, edited_by),
          rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL;
      GET DIAGNOSTICS v_tmp_count = ROW_COUNT;
      v_comments_deleted := v_comments_deleted + v_tmp_count;

      UPDATE public.submission_file_comments
      SET deleted_at = now(),
          edited_at = now(),
          edited_by = COALESCE(v_actor_profile_id, edited_by),
          rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL;
      GET DIAGNOSTICS v_tmp_count = ROW_COUNT;
      v_comments_deleted := v_comments_deleted + v_tmp_count;

      UPDATE public.submission_artifact_comments
      SET deleted_at = now(),
          edited_at = now(),
          edited_by = COALESCE(v_actor_profile_id, edited_by),
          rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL;
      GET DIAGNOSTICS v_tmp_count = ROW_COUNT;
      v_comments_deleted := v_comments_deleted + v_tmp_count;
    END IF;

    -- Detach rubric_check_id from already-soft-deleted comments so checks with only
    -- previously-deleted comments can be removed cleanly without FK errors.
    UPDATE public.submission_comments
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND deleted_at IS NOT NULL;

    UPDATE public.submission_file_comments
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND deleted_at IS NOT NULL;

    UPDATE public.submission_artifact_comments
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND deleted_at IS NOT NULL;

    -- Detach comment-backed regrade requests from deleted checks (their comment FK remains intact).
    -- Open/draft requests are auto-resolved with resolution_reason = 'rubric_check_deleted'.
    -- Resolved/escalated requests whose active comment was just soft-deleted (or escalated requests
    -- still pointing at a removed check) keep their status and get resolution_reason =
    -- 'rubric_check_deleted' so staff and students see the check removal and undone decision.
    -- Historical requests on comments that were already soft-deleted keep their prior resolution_reason.
    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        status = CASE
          WHEN status IN ('draft', 'opened') THEN 'resolved'::regrade_status
          ELSE status
        END,
        resolved_by = CASE
          WHEN status IN ('draft', 'opened') THEN COALESCE(v_actor_profile_id, assignee)
          ELSE resolved_by
        END,
        resolved_at = CASE
          WHEN status IN ('draft', 'opened') THEN now()
          ELSE resolved_at
        END,
        resolved_points = CASE
          WHEN status IN ('draft', 'opened') THEN COALESCE(resolved_points, initial_points)
          ELSE resolved_points
        END,
        resolution_reason = CASE
          WHEN status IN ('draft', 'opened', 'escalated')
               OR (id = ANY(v_open_comment_regrade_ids) AND status = 'resolved' AND resolution_reason = 'comment_deleted')
               OR id = ANY(v_affected_comment_regrade_ids)
            THEN 'rubric_check_deleted'
          ELSE resolution_reason
        END,
        last_updated_at = now()
    WHERE (
      rubric_check_id = ANY(v_removed_check_ids)
      OR id = ANY(v_open_comment_regrade_ids)
      OR id = ANY(v_affected_comment_regrade_ids)
    )
      AND (
        submission_comment_id IS NOT NULL
        OR submission_file_comment_id IS NOT NULL
        OR submission_artifact_comment_id IS NOT NULL
      );

    -- Detach and resolve bare-check regrade requests targeting deleted checks.
    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        status = 'resolved',
        resolved_by = COALESCE(v_actor_profile_id, assignee),
        resolved_at = now(),
        resolution_reason = 'rubric_check_deleted',
        last_updated_at = now()
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status IN ('draft', 'opened');

    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        resolution_reason = 'rubric_check_deleted',
        last_updated_at = now()
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status = 'escalated';

    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status IN ('resolved', 'closed');

    DELETE FROM public.rubric_checks WHERE id = ANY(v_removed_check_ids);
    v_checks_removed := array_length(v_removed_check_ids, 1);
    v_broad_change := true;
  END IF;

  WITH del AS (
    DELETE FROM public.rubric_criteria
    WHERE rubric_id = v_rubric_id
      AND id <> ALL (v_kept_criteria_ids)
    RETURNING id
  )
  SELECT count(*) INTO v_criteria_removed FROM del;

  IF v_criteria_removed > 0 THEN
    v_broad_change := true;
  END IF;

  WITH del AS (
    DELETE FROM public.rubric_parts
    WHERE rubric_id = v_rubric_id
      AND id <> ALL (v_kept_part_ids)
    RETURNING id
  )
  SELECT count(*) INTO v_parts_removed FROM del;

  IF v_parts_removed > 0 THEN
    v_broad_change := true;
  END IF;

  ----------------------------------------------------------------
  -- Phase 1: upsert parts.
  --
  -- Every phase below reads the target an item resolved to before any write (#1402); none
  -- of them looks an input id up in the table again.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_part_map_key := v_part_ord::text;
    v_part_id := (v_part_target->>v_part_map_key)::bigint;

    IF v_part_id IS NOT NULL THEN
      SELECT is_individual_grading, is_assign_to_student
      INTO v_old_is_individual_grading, v_old_is_assign_to_student
      FROM public.rubric_parts WHERE id = v_part_id;

      IF v_old_is_individual_grading IS DISTINCT FROM COALESCE((v_part->>'is_individual_grading')::boolean, false)
         OR v_old_is_assign_to_student IS DISTINCT FROM COALESCE((v_part->>'is_assign_to_student')::boolean, false) THEN
        v_broad_change := true;
      END IF;

      UPDATE public.rubric_parts
      SET name = v_part->>'name',
          description = v_part->>'description',
          ordinal = COALESCE((v_part->>'ordinal')::int, 0),
          data = v_part->'data',
          is_individual_grading = COALESCE((v_part->>'is_individual_grading')::boolean, false),
          is_assign_to_student = COALESCE((v_part->>'is_assign_to_student')::boolean, false)
      WHERE id = v_part_id AND rubric_id = v_rubric_id;

      v_parts_updated := v_parts_updated + 1;
    ELSE
      INSERT INTO public.rubric_parts (
        name, description, ordinal, rubric_id, class_id, assignment_id,
        data, is_individual_grading, is_assign_to_student
      ) VALUES (
        v_part->>'name',
        v_part->>'description',
        COALESCE((v_part->>'ordinal')::int, 0),
        v_rubric_id, v_class_id, v_assignment_id,
        v_part->'data',
        COALESCE((v_part->>'is_individual_grading')::boolean, false),
        COALESCE((v_part->>'is_assign_to_student')::boolean, false)
      ) RETURNING id INTO v_part_id;

      v_parts_added := v_parts_added + 1;
      v_broad_change := true;
    END IF;

    v_part_id_map := v_part_id_map || jsonb_build_object(v_part_map_key, v_part_id);
  END LOOP;

  ----------------------------------------------------------------
  -- Phase 2: upsert criteria.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_part_id := (v_part_id_map->>v_part_ord::text)::bigint;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_criteria_map_key := v_part_ord::text || '_' || v_crit_ord::text;
      v_criteria_id := (v_criteria_target->>v_criteria_map_key)::bigint;

      IF v_criteria_id IS NOT NULL THEN
        SELECT total_points, is_additive, is_deduction_only, rubric_part_id
        INTO v_old_total_points, v_old_is_additive, v_old_is_deduction_only, v_old_rubric_part_id
        FROM public.rubric_criteria WHERE id = v_criteria_id;

        IF v_old_total_points IS DISTINCT FROM COALESCE((v_criterion->>'total_points')::int, 0)
           OR v_old_is_additive IS DISTINCT FROM COALESCE((v_criterion->>'is_additive')::boolean, false)
           OR v_old_is_deduction_only IS DISTINCT FROM COALESCE((v_criterion->>'is_deduction_only')::boolean, false)
           OR v_old_rubric_part_id IS DISTINCT FROM v_part_id THEN
          v_broad_change := true;
        END IF;

        UPDATE public.rubric_criteria
        SET name = v_criterion->>'name',
            description = v_criterion->>'description',
            ordinal = COALESCE((v_criterion->>'ordinal')::int, 0),
            rubric_part_id = v_part_id,
            data = v_criterion->'data',
            is_additive = COALESCE((v_criterion->>'is_additive')::boolean, false),
            is_deduction_only = COALESCE((v_criterion->>'is_deduction_only')::boolean, false),
            total_points = COALESCE((v_criterion->>'total_points')::int, 0),
            max_checks_per_submission = NULLIF(v_criterion->>'max_checks_per_submission', '')::int,
            min_checks_per_submission = NULLIF(v_criterion->>'min_checks_per_submission', '')::int
        WHERE id = v_criteria_id AND rubric_id = v_rubric_id;

        v_criteria_updated := v_criteria_updated + 1;
      ELSE
        INSERT INTO public.rubric_criteria (
          name, description, ordinal, rubric_id, rubric_part_id, class_id, assignment_id,
          data, is_additive, is_deduction_only, total_points,
          max_checks_per_submission, min_checks_per_submission
        ) VALUES (
          v_criterion->>'name',
          v_criterion->>'description',
          COALESCE((v_criterion->>'ordinal')::int, 0),
          v_rubric_id, v_part_id, v_class_id, v_assignment_id,
          v_criterion->'data',
          COALESCE((v_criterion->>'is_additive')::boolean, false),
          COALESCE((v_criterion->>'is_deduction_only')::boolean, false),
          COALESCE((v_criterion->>'total_points')::int, 0),
          NULLIF(v_criterion->>'max_checks_per_submission', '')::int,
          NULLIF(v_criterion->>'min_checks_per_submission', '')::int
        ) RETURNING id INTO v_criteria_id;

        v_criteria_added := v_criteria_added + 1;
        v_broad_change := true;
      END IF;

      v_criteria_id_map := v_criteria_id_map || jsonb_build_object(v_criteria_map_key, v_criteria_id);
    END LOOP;
  END LOOP;

  ----------------------------------------------------------------
  -- Phase 3: upsert checks.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_criteria_map_key := v_part_ord::text || '_' || v_crit_ord::text;
      v_criteria_id := (v_criteria_id_map->>v_criteria_map_key)::bigint;

      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_check_map_key := v_criteria_map_key || '_' || v_check_ord::text;
        v_check_id := (v_check_target->>v_check_map_key)::bigint;

        IF v_check_id IS NOT NULL THEN
          SELECT points, data->'options', rubric_criteria_id
          INTO v_old_points, v_old_options, v_old_criteria_id
          FROM public.rubric_checks WHERE id = v_check_id;

          IF v_old_points IS DISTINCT FROM COALESCE((v_check->>'points')::numeric, 0) THEN
            v_points_changed_check_ids := array_append(v_points_changed_check_ids, v_check_id);
          END IF;

          -- (#1403) Before the check's fallback or options change, give every comment on it whose
          -- points have no recorded source one, judged against the check as it stands now (the
          -- fallback and options those comments were scored against). Setting points_source to
          -- NULL asks set_rubric_comment_points_source() to infer it. Waiting for the fallback to
          -- change is not enough: if an option is renamed, repriced or removed first, a legacy
          -- option comment no longer matches anything on the check, and a later fallback change
          -- would classify it against the edited options as 'check' and overwrite it. The cascade
          -- below then moves only the comments that took the fallback.
          IF v_old_points IS DISTINCT FROM COALESCE((v_check->>'points')::numeric, 0)
             OR v_old_options IS DISTINCT FROM (v_check->'data'->'options') THEN
            UPDATE public.submission_comments SET points_source = NULL
            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL;
            UPDATE public.submission_file_comments SET points_source = NULL
            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL;
            UPDATE public.submission_artifact_comments SET points_source = NULL
            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL;
          END IF;

          IF v_old_criteria_id IS DISTINCT FROM v_criteria_id THEN
            v_broad_change := true;
          END IF;

          UPDATE public.rubric_checks
          SET name = v_check->>'name',
              description = v_check->>'description',
              ordinal = COALESCE((v_check->>'ordinal')::int, 0),
              rubric_criteria_id = v_criteria_id,
              data = v_check->'data',
              file = v_check->>'file',
              artifact = v_check->>'artifact',
              "group" = v_check->>'group',
              is_annotation = COALESCE((v_check->>'is_annotation')::boolean, false),
              is_comment_required = COALESCE((v_check->>'is_comment_required')::boolean, false),
              is_required = COALESCE((v_check->>'is_required')::boolean, false),
              max_annotations = NULLIF(v_check->>'max_annotations', '')::int,
              points = COALESCE((v_check->>'points')::numeric, 0),
              annotation_target = v_check->>'annotation_target',
              student_visibility = COALESCE(
                (v_check->>'student_visibility')::rubric_check_student_visibility,
                'always'::rubric_check_student_visibility
              ),
              kpi_category = NULLIF(v_check->>'kpi_category', '')::repo_analytics_kpi_category
          WHERE id = v_check_id AND rubric_id = v_rubric_id;

          v_checks_updated := v_checks_updated + 1;
        ELSE
          INSERT INTO public.rubric_checks (
            name, description, ordinal, rubric_criteria_id, rubric_id, class_id, assignment_id,
            data, file, artifact, "group",
            is_annotation, is_comment_required, is_required,
            max_annotations, points, annotation_target, student_visibility, kpi_category
          ) VALUES (
            v_check->>'name',
            v_check->>'description',
            COALESCE((v_check->>'ordinal')::int, 0),
            v_criteria_id, v_rubric_id, v_class_id, v_assignment_id,
            v_check->'data',
            v_check->>'file',
            v_check->>'artifact',
            v_check->>'group',
            COALESCE((v_check->>'is_annotation')::boolean, false),
            COALESCE((v_check->>'is_comment_required')::boolean, false),
            COALESCE((v_check->>'is_required')::boolean, false),
            NULLIF(v_check->>'max_annotations', '')::int,
            COALESCE((v_check->>'points')::numeric, 0),
            v_check->>'annotation_target',
            COALESCE((v_check->>'student_visibility')::rubric_check_student_visibility, 'always'::rubric_check_student_visibility),
            NULLIF(v_check->>'kpi_category', '')::repo_analytics_kpi_category
          ) RETURNING id INTO v_check_id;

          v_checks_added := v_checks_added + 1;
          v_broad_change := true;
        END IF;

        v_check_id_map := v_check_id_map || jsonb_build_object(v_check_map_key, v_check_id);
      END LOOP;
    END LOOP;
  END LOOP;

  -- (#1403) Cascade a changed fallback only to the comments that took the fallback. A comment
  -- scored from one of the check's options, or given its points by hand (an exam check's points
  -- box, a regrade decision), keeps them. Deleted comments follow the same rule as before.
  IF array_length(v_points_changed_check_ids, 1) > 0 THEN
    -- Tells set_rubric_comment_points_source() these points follow the fallback, so the rows stay
    -- 'check' instead of being read as a person's score change. Cleared right after.
    PERFORM pg_catalog.set_config('pawtograder.rubric_cascade', 'on', true);

    UPDATE public.submission_comments sc
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sc.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids)
      AND sc.points_source = 'check'
      AND sc.points IS NOT NULL;

    UPDATE public.submission_file_comments sfc
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sfc.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids)
      AND sfc.points_source = 'check'
      AND sfc.points IS NOT NULL;

    UPDATE public.submission_artifact_comments sac
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sac.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids)
      AND sac.points_source = 'check'
      AND sac.points IS NOT NULL;

    PERFORM pg_catalog.set_config('pawtograder.rubric_cascade', 'off', true);

    SELECT
      (SELECT count(*)::int FROM public.submission_comments
        WHERE rubric_check_id = ANY(v_points_changed_check_ids) AND deleted_at IS NULL
          AND points_source IN ('option', 'custom')) +
      (SELECT count(*)::int FROM public.submission_file_comments
        WHERE rubric_check_id = ANY(v_points_changed_check_ids) AND deleted_at IS NULL
          AND points_source IN ('option', 'custom')) +
      (SELECT count(*)::int FROM public.submission_artifact_comments
        WHERE rubric_check_id = ANY(v_points_changed_check_ids) AND deleted_at IS NULL
          AND points_source IN ('option', 'custom'))
    INTO v_comments_points_kept;

    v_checks_points_cascaded := array_length(v_points_changed_check_ids, 1);
  END IF;

  ----------------------------------------------------------------
  -- Phase 4: rubric_check_references.
  ----------------------------------------------------------------
  CREATE TEMP TABLE IF NOT EXISTS _desired_refs (
    referencing_check_id bigint NOT NULL,
    referenced_check_id bigint NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE _desired_refs;

  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_check_map_key := v_part_ord::text || '_' || v_crit_ord::text || '_' || v_check_ord::text;
        v_check_id := (v_check_id_map->>v_check_map_key)::bigint;

        FOR v_ref IN SELECT * FROM jsonb_array_elements(COALESCE(v_check->'references', '[]'::jsonb))
        LOOP
          INSERT INTO _desired_refs (referencing_check_id, referenced_check_id)
          VALUES (v_check_id, (v_ref->>'referenced_rubric_check_id')::bigint);
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;

  WITH del AS (
    DELETE FROM public.rubric_check_references rcr
    WHERE rcr.rubric_id = v_rubric_id
      AND NOT EXISTS (
        SELECT 1 FROM _desired_refs d
        WHERE d.referencing_check_id = rcr.referencing_rubric_check_id
          AND d.referenced_check_id = rcr.referenced_rubric_check_id
      )
    RETURNING id
  )
  SELECT count(*) INTO v_refs_removed FROM del;

  WITH ins AS (
    INSERT INTO public.rubric_check_references (
      referencing_rubric_check_id, referenced_rubric_check_id,
      rubric_id, class_id, assignment_id
    )
    SELECT d.referencing_check_id, d.referenced_check_id,
           v_rubric_id, v_class_id, v_assignment_id
    FROM _desired_refs d
    WHERE NOT EXISTS (
      SELECT 1 FROM public.rubric_check_references rcr
      WHERE rcr.referencing_rubric_check_id = d.referencing_check_id
        AND rcr.referenced_rubric_check_id = d.referenced_check_id
        AND rcr.rubric_id = v_rubric_id
    )
    RETURNING id
  )
  SELECT count(*) INTO v_refs_added FROM ins;

  ----------------------------------------------------------------
  -- Phase 5: recompute affected submission reviews.
  ----------------------------------------------------------------
  IF v_is_new_rubric THEN
    v_affected_review_ids := ARRAY[]::bigint[];
  ELSIF v_broad_change THEN
    SELECT COALESCE(array_agg(DISTINCT sr.id), ARRAY[]::bigint[])
    INTO v_affected_review_ids
    FROM public.submission_reviews sr
    WHERE sr.rubric_id = v_rubric_id;
  ELSE
    WITH touched_check_ids AS (
      SELECT unnest(v_points_changed_check_ids || v_removed_check_ids) AS id
    ),
    touched AS (
      SELECT submission_review_id FROM public.submission_comments
      WHERE rubric_check_id IN (SELECT id FROM touched_check_ids)
        AND deleted_at IS NULL AND submission_review_id IS NOT NULL
      UNION
      SELECT submission_review_id FROM public.submission_file_comments
      WHERE rubric_check_id IN (SELECT id FROM touched_check_ids)
        AND deleted_at IS NULL AND submission_review_id IS NOT NULL
      UNION
      SELECT submission_review_id FROM public.submission_artifact_comments
      WHERE rubric_check_id IN (SELECT id FROM touched_check_ids)
        AND deleted_at IS NULL AND submission_review_id IS NOT NULL
    )
    SELECT COALESCE(array_agg(DISTINCT submission_review_id), ARRAY[]::bigint[])
    INTO v_affected_review_ids
    FROM touched;
  END IF;

  FOREACH v_review_id IN ARRAY v_affected_review_ids LOOP
    PERFORM public._submission_review_recompute_scores(v_review_id);
    v_reviews_recomputed := v_reviews_recomputed + 1;
  END LOOP;

  v_summary := CASE WHEN v_is_new_rubric THEN 'Created rubric.' ELSE 'Saved rubric.' END;

  IF v_parts_added > 0 THEN v_changes := v_changes || (v_parts_added || ' part' || CASE WHEN v_parts_added = 1 THEN '' ELSE 's' END || ' added'); END IF;
  IF v_parts_updated > 0 THEN v_changes := v_changes || (v_parts_updated || ' part' || CASE WHEN v_parts_updated = 1 THEN '' ELSE 's' END || ' updated'); END IF;
  IF v_parts_removed > 0 THEN v_changes := v_changes || (v_parts_removed || ' part' || CASE WHEN v_parts_removed = 1 THEN '' ELSE 's' END || ' removed'); END IF;
  IF v_criteria_added > 0 THEN v_changes := v_changes || (v_criteria_added || ' criteri' || CASE WHEN v_criteria_added = 1 THEN 'on' ELSE 'a' END || ' added'); END IF;
  IF v_criteria_updated > 0 THEN v_changes := v_changes || (v_criteria_updated || ' criteri' || CASE WHEN v_criteria_updated = 1 THEN 'on' ELSE 'a' END || ' updated'); END IF;
  IF v_criteria_removed > 0 THEN v_changes := v_changes || (v_criteria_removed || ' criteri' || CASE WHEN v_criteria_removed = 1 THEN 'on' ELSE 'a' END || ' removed'); END IF;
  IF v_checks_added > 0 THEN v_changes := v_changes || (v_checks_added || ' check' || CASE WHEN v_checks_added = 1 THEN '' ELSE 's' END || ' added'); END IF;
  IF v_checks_updated > 0 THEN v_changes := v_changes || (v_checks_updated || ' check' || CASE WHEN v_checks_updated = 1 THEN '' ELSE 's' END || ' updated'); END IF;
  IF v_checks_removed > 0 THEN v_changes := v_changes || (v_checks_removed || ' check' || CASE WHEN v_checks_removed = 1 THEN '' ELSE 's' END || ' removed'); END IF;
  IF v_refs_added > 0 THEN v_changes := v_changes || (v_refs_added || ' reference' || CASE WHEN v_refs_added = 1 THEN '' ELSE 's' END || ' added'); END IF;
  IF v_refs_removed > 0 THEN v_changes := v_changes || (v_refs_removed || ' reference' || CASE WHEN v_refs_removed = 1 THEN '' ELSE 's' END || ' removed'); END IF;

  IF array_length(v_changes, 1) > 0 THEN
    v_summary := v_summary || ' ' || array_to_string(v_changes, ', ') || '.';
  ELSIF NOT v_is_new_rubric THEN
    v_summary := v_summary || ' No structural changes.';
  END IF;

  IF v_foreign_ids_remapped > 0 THEN
    v_summary := v_summary || ' ' || v_foreign_ids_remapped || ' item(s) with unrecognized or repeated ids treated as new.';
  END IF;

  IF v_comments_deleted > 0 THEN
    v_summary := v_summary || ' Deleted ' || v_comments_deleted || ' applied comment'
              || CASE WHEN v_comments_deleted = 1 THEN '' ELSE 's' END || '.';
  END IF;

  IF v_checks_points_cascaded > 0 THEN
    v_summary := v_summary || ' Cascaded new points to existing comments on '
              || v_checks_points_cascaded || ' check'
              || CASE WHEN v_checks_points_cascaded = 1 THEN '' ELSE 's' END || '.';
    IF v_comments_points_kept > 0 THEN
      v_summary := v_summary || ' Kept the points of ' || v_comments_points_kept || ' comment'
                || CASE WHEN v_comments_points_kept = 1 THEN '' ELSE 's' END
                || ' scored from an option or by hand.';
    END IF;
  END IF;

  IF v_reviews_recomputed > 0 THEN
    v_summary := v_summary || ' Recomputed scores on '
              || v_reviews_recomputed || ' submission review'
              || CASE WHEN v_reviews_recomputed = 1 THEN '' ELSE 's' END || '.';
  END IF;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'deleted_checks_report', v_deleted_checks_report
  );
END;
$function$;


COMMENT ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[]) IS
  'Atomically creates or updates a rubric (parts, criteria, checks, references), optionally soft-deleting and detaching comments on confirmed in-use rubric checks, recomputes affected submission_reviews, and returns { summary, deleted_checks_report }. Resolves each payload item''s id once before writing; refuses a second rubric for an (assignment, review round); cascades a changed fallback only to comments whose points_source is check. Requires manage_rubrics.';

REVOKE ALL ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[]) TO authenticated, service_role;

-- =============================================================================================
-- 3. At most one rubric per (assignment, review round) (#1402)
-- =============================================================================================
-- Applies to every round, code-walk included: the rubric editor has one tab per round, the
-- code-walk gradebook column is one per assignment (slug assignment-<slug>-code-walk), and
-- nothing creates a second code-walk rubric on purpose. Rubrics with no review_round are
-- not constrained (NULLs are distinct).
--
-- Production may already hold duplicates, created before #1333 or by the meta-grading and
-- code-walk paths it did not guard. This file cannot look, and must not fail the deploy or
-- delete grading data if it finds some: a duplicate can carry parts, submission_reviews and
-- comments. So it keeps one rubric per (assignment, round) inside the index and leaves the
-- others out of it by id:
--   * keeper: the rubric the assignment links for the round (grading_rubric_id,
--     self_review_rubric_id, meta_grading_rubric_id), else the oldest (lowest id);
--   * every other rubric in the group is a legacy duplicate, listed in the index predicate
--     `id <> ALL ('{...}')`, a constant, so the predicate is immutable as a partial index
--     requires.
-- Where there are no duplicates (any fresh database, CI) the index has no predicate. Where
-- there are, the deploy log carries a WARNING with each group, and
--   select pg_get_indexdef('public.rubrics_assignment_id_review_round_key'::regclass);
-- shows the excluded ids. No new duplicate can be made either way: a new row is inside the
-- index, and so is its group's keeper. Once the legacy rows are cleaned up by hand, a later
-- migration can recreate the index without the predicate.
--
-- SHARE ROW EXCLUSIVE blocks writes to rubrics (not reads) from the duplicate scan until the
-- CREATE UNIQUE INDEX finishes (and until the file commits under --single-transaction), so a
-- rubric created meanwhile cannot make the CREATE UNIQUE INDEX fail. Kept inside the DO block
-- because `supabase start` runs top-level migration statements outside a transaction block,
-- where a bare LOCK TABLE raises SQLSTATE 25P01.
DO $$
DECLARE
  v_legacy_ids bigint[];
  v_report text;
BEGIN
  SET LOCAL lock_timeout = '5s';
  LOCK TABLE public.rubrics IN SHARE ROW EXCLUSIVE MODE;

  WITH ranked AS (
    SELECT
      r.id,
      r.assignment_id,
      r.review_round,
      row_number() OVER w AS rn,
      first_value(r.id) OVER w AS keeper_id
    FROM public.rubrics r
    LEFT JOIN public.assignments a ON a.id = r.assignment_id
    WHERE r.review_round IS NOT NULL
    WINDOW w AS (
      PARTITION BY r.assignment_id, r.review_round
      ORDER BY
        (r.id IS NOT DISTINCT FROM CASE r.review_round
           WHEN 'grading-review' THEN a.grading_rubric_id
           WHEN 'self-review' THEN a.self_review_rubric_id
           WHEN 'meta-grading-review' THEN a.meta_grading_rubric_id
         END) DESC,
        r.id
    )
  )
  SELECT
    COALESCE(array_agg(id ORDER BY id) FILTER (WHERE rn > 1), ARRAY[]::bigint[]),
    string_agg(
      format('assignment %s %s: kept rubric %s, left out %s',
             assignment_id, review_round,
             keeper_id, id),
      '; ' ORDER BY assignment_id, review_round, id
    ) FILTER (WHERE rn > 1)
  INTO v_legacy_ids, v_report
  FROM ranked;

  IF cardinality(v_legacy_ids) = 0 THEN
    CREATE UNIQUE INDEX rubrics_assignment_id_review_round_key
      ON public.rubrics (assignment_id, review_round);
  ELSE
    RAISE WARNING 'rubrics_assignment_id_review_round_key leaves out % legacy duplicate rubric(s): %',
      cardinality(v_legacy_ids), v_report;
    EXECUTE format(
      'CREATE UNIQUE INDEX rubrics_assignment_id_review_round_key ON public.rubrics (assignment_id, review_round) WHERE id <> ALL (%L::bigint[])',
      v_legacy_ids
    );
  END IF;
END;
$$;

COMMENT ON INDEX public.rubrics_assignment_id_review_round_key IS
  'At most one rubric per (assignment, review_round) (#1402). Any predicate lists legacy duplicate rubric ids that existed when 20261230140200 ran; they are left out so the deploy could not fail on them.';

-- Restrict legacy index exclusions strictly to their original (assignment_id, review_round)
-- groups (#1402). Without this trigger, a legacy excluded rubric could be UPDATEd into another
-- group (creating a new duplicate), or deleting a group's keeper could leave only excluded
-- legacy rows so a brand-new duplicate could be INSERTed into that group.
CREATE OR REPLACE FUNCTION public.enforce_rubric_round_uniqueness()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.review_round IS NULL THEN
    RETURN NEW;
  END IF;

  -- Editing a rubric (including a legacy duplicate) without changing its (assignment_id,
  -- review_round) group is always allowed.
  IF TG_OP = 'UPDATE'
     AND NEW.assignment_id IS NOT DISTINCT FROM OLD.assignment_id
     AND NEW.review_round IS NOT DISTINCT FROM OLD.review_round THEN
    RETURN NEW;
  END IF;

  -- Serialize inserts and group-changing updates per (assignment_id, review_round) so a
  -- concurrent keeper delete or legacy-row move cannot race with an insert into the same group.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('public.rubrics:round'),
    pg_catalog.hashtext(NEW.assignment_id::text || ':' || NEW.review_round::text)
  );

  IF EXISTS (
    SELECT 1
    FROM public.rubrics r
    WHERE r.assignment_id = NEW.assignment_id
      AND r.review_round = NEW.review_round
      AND r.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'duplicate key value violates unique constraint "rubrics_assignment_id_review_round_key"'
      USING ERRCODE = 'unique_violation',
            CONSTRAINT = 'rubrics_assignment_id_review_round_key',
            DETAIL = pg_catalog.format(
              'Key (assignment_id, review_round)=(%s, %s) already exists.',
              NEW.assignment_id, NEW.review_round
            );
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.enforce_rubric_round_uniqueness() IS
  'AFTER INSERT/UPDATE OF assignment_id, review_round trigger on public.rubrics: enforces one rubric per (assignment_id, review_round) even when legacy duplicates are excluded from rubrics_assignment_id_review_round_key, preventing legacy rows from moving into other groups or allowing new inserts after a keeper is deleted (#1402). Runs AFTER so RLS WITH CHECK (42501) and BEFORE triggers like rubrics_keep_place (23514) always run first.';

REVOKE ALL ON FUNCTION public.enforce_rubric_round_uniqueness() FROM PUBLIC, anon, authenticated;

-- AFTER trigger so both RLS WITH CHECK policies (SQLSTATE 42501) and BEFORE triggers such as
-- rubrics_keep_place (SQLSTATE 23514) run first, while legitimate inserts and permitted moves
-- that collide with any existing rubric (including legacy duplicates) still fail with 23505.
DROP TRIGGER IF EXISTS rubrics_enforce_round_uniqueness ON public.rubrics;
DROP TRIGGER IF EXISTS rubrics_z_enforce_round_uniqueness ON public.rubrics;
CREATE TRIGGER rubrics_z_enforce_round_uniqueness
  AFTER INSERT OR UPDATE OF assignment_id, review_round ON public.rubrics
  FOR EACH ROW EXECUTE FUNCTION public.enforce_rubric_round_uniqueness();

-- =============================================================================================
-- 4. points_source on the comment tables (#1403). Last: ALTER TABLE takes ACCESS EXCLUSIVE,
--    held until the file commits. A nullable column with no default is a catalog-only change.
-- =============================================================================================
ALTER TABLE public.submission_comments
  ADD COLUMN points_source public.rubric_comment_points_source;
ALTER TABLE public.submission_file_comments
  ADD COLUMN points_source public.rubric_comment_points_source;
ALTER TABLE public.submission_artifact_comments
  ADD COLUMN points_source public.rubric_comment_points_source;

COMMENT ON COLUMN public.submission_comments.points_source IS
  'Where points came from when the comment applies a rubric check: check (fallback), option, or custom. NULL = no check, or written before 20261230140200. Set by set_rubric_comment_points_source().';
COMMENT ON COLUMN public.submission_file_comments.points_source IS
  'Where points came from when the comment applies a rubric check: check (fallback), option, or custom. NULL = no check, or written before 20261230140200. Set by set_rubric_comment_points_source().';
COMMENT ON COLUMN public.submission_artifact_comments.points_source IS
  'Where points came from when the comment applies a rubric check: check (fallback), option, or custom. NULL = no check, or written before 20261230140200. Set by set_rubric_comment_points_source().';

CREATE TRIGGER submission_comments_points_source
  BEFORE INSERT OR UPDATE OF points, rubric_check_id, points_source ON public.submission_comments
  FOR EACH ROW EXECUTE FUNCTION public.set_rubric_comment_points_source();

CREATE TRIGGER submission_file_comments_points_source
  BEFORE INSERT OR UPDATE OF points, rubric_check_id, points_source ON public.submission_file_comments
  FOR EACH ROW EXECUTE FUNCTION public.set_rubric_comment_points_source();

CREATE TRIGGER submission_artifact_comments_points_source
  BEFORE INSERT OR UPDATE OF points, rubric_check_id, points_source ON public.submission_artifact_comments
  FOR EACH ROW EXECUTE FUNCTION public.set_rubric_comment_points_source();

-- =============================================================================================
-- 5. A comment materialized by a regrade states 'custom' (#1403)
-- =============================================================================================
-- Resolving or closing a regrade request on a check that was never applied inserts the comment
-- here, with the points the grader or instructor decided. Its text is fixed, so the trigger has
-- no option label to go by and would infer 'check' when those points equal the fallback; the
-- next fallback change would then overwrite the regrade. Unchanged from 20260520130000 except
-- for points_source. CREATE OR REPLACE keeps the grants from 20261015120000 (service_role only).
CREATE OR REPLACE FUNCTION public._materialize_bare_check_regrade_comment(
    p_request public.submission_regrade_requests,
    p_author uuid,
    p_points numeric,
    p_regrade_request_id bigint,
    p_submission_file_id bigint,
    p_line integer,
    p_submission_artifact_id bigint,
    OUT o_submission_comment_id bigint,
    OUT o_submission_file_comment_id bigint,
    OUT o_submission_artifact_comment_id bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
    v_check record;
    v_target_student_profile_id uuid;
    v_comment_text constant text := 'Added via regrade request for a rubric check that was not originally applied.';
    v_file_name text;
    v_artifact_name text;
begin
    o_submission_comment_id := null;
    o_submission_file_comment_id := null;
    o_submission_artifact_comment_id := null;

    select rc.id, rc.is_annotation, rc.annotation_target, rc.file, rc.artifact,
           rp.is_individual_grading
    into v_check
    from public.rubric_checks rc
    inner join public.rubric_criteria rcr on rcr.id = rc.rubric_criteria_id
    inner join public.rubric_parts rp on rp.id = rcr.rubric_part_id
    where rc.id = p_request.rubric_check_id;

    if not found then
        raise exception 'Rubric check not found for bare-check regrade request';
    end if;

    v_target_student_profile_id := case
        when v_check.is_individual_grading then p_request.created_by
        else null
    end;

    if v_check.is_annotation and coalesce(v_check.annotation_target, 'file') = 'artifact' then
        if p_submission_artifact_id is null then
            raise exception 'submission_artifact_id is required to resolve this rubric check regrade request';
        end if;

        select sa.name
        into v_artifact_name
        from public.submission_artifacts sa
        where sa.id = p_submission_artifact_id
          and sa.submission_id = p_request.submission_id;

        if not found then
            raise exception 'Artifact does not belong to this submission';
        end if;

        if v_check.artifact is not null and v_check.artifact is distinct from v_artifact_name then
            raise exception 'Artifact must match rubric check artifact %', v_check.artifact;
        end if;

        insert into public.submission_artifact_comments (
            submission_id,
            submission_artifact_id,
            author,
            comment,
            points,
            class_id,
            rubric_check_id,
            submission_review_id,
            released,
            regrade_request_id,
            target_student_profile_id,
            points_source
        ) values (
            p_request.submission_id,
            p_submission_artifact_id,
            p_author,
            v_comment_text,
            p_points,
            p_request.class_id,
            p_request.rubric_check_id,
            p_request.submission_review_id,
            true,
            p_regrade_request_id,
            v_target_student_profile_id,
            'custom'
        ) returning id into o_submission_artifact_comment_id;

    elsif v_check.is_annotation then
        if p_submission_file_id is null or p_line is null then
            raise exception 'submission_file_id and line are required to resolve this rubric check regrade request';
        end if;

        if p_line < 1 then
            raise exception 'line must be a positive integer';
        end if;

        select sf.name
        into v_file_name
        from public.submission_files sf
        where sf.id = p_submission_file_id
          and sf.submission_id = p_request.submission_id;

        if not found then
            raise exception 'File does not belong to this submission';
        end if;

        if v_check.file is not null and v_check.file is distinct from v_file_name then
            raise exception 'File must match rubric check file %', v_check.file;
        end if;

        insert into public.submission_file_comments (
            submission_id,
            submission_file_id,
            author,
            comment,
            line,
            points,
            class_id,
            rubric_check_id,
            submission_review_id,
            released,
            regrade_request_id,
            target_student_profile_id,
            points_source
        ) values (
            p_request.submission_id,
            p_submission_file_id,
            p_author,
            v_comment_text,
            p_line,
            p_points,
            p_request.class_id,
            p_request.rubric_check_id,
            p_request.submission_review_id,
            true,
            p_regrade_request_id,
            v_target_student_profile_id,
            'custom'
        ) returning id into o_submission_file_comment_id;

    else
        if p_submission_file_id is not null or p_line is not null or p_submission_artifact_id is not null then
            raise exception 'Global rubric checks do not accept file or artifact location parameters';
        end if;

        insert into public.submission_comments (
            submission_id,
            author,
            comment,
            points,
            class_id,
            rubric_check_id,
            submission_review_id,
            released,
            regrade_request_id,
            target_student_profile_id,
            points_source
        ) values (
            p_request.submission_id,
            p_author,
            v_comment_text,
            p_points,
            p_request.class_id,
            p_request.rubric_check_id,
            p_request.submission_review_id,
            true,
            p_regrade_request_id,
            v_target_student_profile_id,
            'custom'
        ) returning id into o_submission_comment_id;
    end if;
end;
$function$;

-- =============================================================================================
-- 6. Regrade resolution/closure and points-edit RPCs explicitly state 'custom' (#1403)
-- =============================================================================================
-- If a grader or instructor resolves or closes a regrade request (or edits its adjudicated
-- points) at the check's current fallback value, `points` does not change, so the trigger
-- would otherwise see unchanged points and leave points_source = 'check'. Setting
-- points_source = 'custom' explicitly ensures a later fallback edit never overwrites an
-- adjudicated regrade decision.
--
-- update_regrade_request_status is unchanged from 20261207120200_regrades_by_capability.sql
-- except for setting points_source = 'custom' on the comment updates.
CREATE OR REPLACE FUNCTION public.update_regrade_request_status(
    regrade_request_id bigint,
    new_status regrade_status,
    profile_id uuid,
    resolved_points numeric DEFAULT NULL::numeric,
    closed_points numeric DEFAULT NULL::numeric,
    p_submission_file_id bigint DEFAULT NULL::bigint,
    p_line integer DEFAULT NULL::integer,
    p_submission_artifact_id bigint DEFAULT NULL::bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
    current_request public.submission_regrade_requests%ROWTYPE;
    param_resolved_points numeric;
    param_closed_points numeric;
    new_submission_comment_id bigint;
    new_submission_file_comment_id bigint;
    new_submission_artifact_comment_id bigint;
    is_bare_check boolean;
    has_live_comment_target boolean;
    is_detached_target boolean;
begin
    param_resolved_points := resolved_points;
    param_closed_points := closed_points;

    -- Lock the request row so two concurrent transitions cannot both observe the same
    -- pre-transition state and (for bare-check requests) both materialize a backing
    -- comment, which would double-count points in grade recomputation.
    select *
    into current_request
    from public.submission_regrade_requests
    where id = regrade_request_id
    for update;

    if not found then
        raise exception 'Regrade request not found';
    end if;

    -- The acting profile must belong to an active member of the request's class. Graders in
    -- pseudonymous mode act with their public profile, so accept either.
    if not exists (
        select 1
        from public.user_roles ur
        where ur.class_id = current_request.class_id
          and (ur.private_profile_id = update_regrade_request_status.profile_id
               or ur.public_profile_id = update_regrade_request_status.profile_id)
          and ur.disabled = false
    ) then
        raise exception 'Profile is not enrolled in this class';
    end if;

    -- A "bare check" request targets a rubric check but has no comment yet.
    is_bare_check := current_request.submission_file_comment_id is null
        and current_request.submission_comment_id is null
        and current_request.submission_artifact_comment_id is null
        and current_request.rubric_check_id is not null;

    has_live_comment_target := (
        (current_request.submission_file_comment_id is not null and exists (
            select 1 from public.submission_file_comments
            where id = current_request.submission_file_comment_id and deleted_at is null
        ))
        or (current_request.submission_comment_id is not null and exists (
            select 1 from public.submission_comments
            where id = current_request.submission_comment_id and deleted_at is null
        ))
        or (current_request.submission_artifact_comment_id is not null and exists (
            select 1 from public.submission_artifact_comments
            where id = current_request.submission_artifact_comment_id and deleted_at is null
        ))
    );

    -- Detached requests have neither a live backing comment nor a live rubric_check_id to materialize.
    is_detached_target := not is_bare_check and not has_live_comment_target;

    if new_status = 'resolved' and resolved_points is null and not is_detached_target then
        raise exception 'resolved_points parameter is required when status is resolved';
    end if;

    if new_status = 'closed' and closed_points is null and not is_detached_target then
        raise exception 'closed_points parameter is required when status is closed';
    end if;

    case new_status
        when 'opened' then
            if current_request.status != 'draft' then
                raise exception 'Can only open regrade requests that are in draft status';
            end if;
            if not authorizeforprofile(profile_id) then
                raise exception 'Only submission owners can open regrade requests';
            end if;
            if not exists (
                select 1
                from public.submissions s
                where s.id = current_request.submission_id
                  and (
                    s.profile_id = update_regrade_request_status.profile_id
                    or exists (
                        select 1
                        from public.assignment_groups_members agm
                        where agm.assignment_group_id = s.assignment_group_id
                          and agm.profile_id = update_regrade_request_status.profile_id
                    )
                  )
            ) then
                raise exception 'Only submission owners can open regrade requests';
            end if;

            update public.submission_regrade_requests
            set status = new_status,
                opened_at = now(),
                last_updated_at = now()
            where id = regrade_request_id;

            -- Notify the assignee. For comment-backed requests the assignee is the comment
            -- author; for bare-check requests it is the review's grader (stored on creation).
            insert into public.notifications (class_id, subject, body, style, user_id)
            select
                distinct on (ur.user_id)
                current_request.class_id,
                '{}'::jsonb as subject,
                jsonb_build_object(
                    'type', 'regrade_request',
                    'action', 'comment_challenged',
                    'regrade_request_id', regrade_request_id,
                    'submission_id', current_request.submission_id,
                    'assignment_id', current_request.assignment_id,
                    'opened_by', profile_id,
                    'opened_by_name', (select name from public.profiles where id = profile_id)
                ) as body,
                'info' as style,
                ur.user_id
            from public.user_roles ur
            where ur.class_id = current_request.class_id
              and ur.private_profile_id = (
                case
                    when current_request.submission_file_comment_id is not null then
                        (select author from public.submission_file_comments where id = current_request.submission_file_comment_id)
                    when current_request.submission_comment_id is not null then
                        (select author from public.submission_comments where id = current_request.submission_comment_id)
                    when current_request.submission_artifact_comment_id is not null then
                        (select author from public.submission_artifact_comments where id = current_request.submission_artifact_comment_id)
                    else current_request.assignee
                end
              );

        when 'resolved' then
            if current_request.status != 'opened' then
                raise exception 'Can only resolve regrade requests that are opened';
            end if;
            if not authorizeforprofile(profile_id) then
                raise exception 'Unauthorized to act as this profile';
            end if;
            -- #1010: handle_regrades in the request's own class (loaded above, not passed in).
            if current_request.class_id not in (select public.user_class_ids_with_capability('handle_regrades')) then
                raise exception 'Only staff who handle regrade requests can resolve them'
                    using errcode = 'insufficient_privilege';
            end if;

            if is_detached_target then
                if param_resolved_points is not null then
                    raise exception 'Cannot set points on a regrade request whose rubric check or grading comment was deleted. Apply a replacement rubric check or grading comment on the submission, then resolve this request without a point adjustment.'
                        using errcode = 'invalid_parameter_value';
                end if;

                update public.submission_regrade_requests
                set status = new_status,
                    resolved_by = profile_id,
                    resolved_at = now(),
                    resolved_points = NULL,
                    resolution_reason = 'grader',
                    last_updated_at = now()
                where id = regrade_request_id;
            elsif is_bare_check then
                -- For a bare-check request, materialize the real comment now so the score
                -- recompute (which sums comment points by rubric_check_id) picks it up.
                select
                    m.o_submission_comment_id,
                    m.o_submission_file_comment_id,
                    m.o_submission_artifact_comment_id
                into
                    new_submission_comment_id,
                    new_submission_file_comment_id,
                    new_submission_artifact_comment_id
                from public._materialize_bare_check_regrade_comment(
                    current_request,
                    profile_id,
                    param_resolved_points,
                    regrade_request_id,
                    p_submission_file_id,
                    p_line,
                    p_submission_artifact_id
                ) as m;

                update public.submission_regrade_requests
                set status = new_status,
                    resolved_by = profile_id,
                    resolved_at = now(),
                    resolved_points = param_resolved_points,
                    submission_comment_id = new_submission_comment_id,
                    submission_file_comment_id = new_submission_file_comment_id,
                    submission_artifact_comment_id = new_submission_artifact_comment_id,
                    resolution_reason = 'grader',
                    last_updated_at = now()
                where id = regrade_request_id;
            else
                update public.submission_regrade_requests
                set status = new_status,
                    resolved_by = profile_id,
                    resolved_at = now(),
                    resolved_points = param_resolved_points,
                    resolution_reason = 'grader',
                    last_updated_at = now()
                where id = regrade_request_id;

                if current_request.submission_file_comment_id is not null then
                    update public.submission_file_comments
                    set points = param_resolved_points,
                        points_source = 'custom'
                    where id = current_request.submission_file_comment_id;
                elsif current_request.submission_comment_id is not null then
                    update public.submission_comments
                    set points = param_resolved_points,
                        points_source = 'custom'
                    where id = current_request.submission_comment_id;
                elsif current_request.submission_artifact_comment_id is not null then
                    update public.submission_artifact_comments
                    set points = param_resolved_points,
                        points_source = 'custom'
                    where id = current_request.submission_artifact_comment_id;
                end if;
            end if;

        when 'escalated' then
            if current_request.status != 'resolved' then
                raise exception 'Can only escalate regrade requests that are resolved';
            end if;
            if not authorizeforprofile(profile_id) then
                raise exception 'Only submission owners can escalate regrade requests';
            end if;
            if not exists (
                select 1
                from public.submissions s
                where s.id = current_request.submission_id
                  and (
                    s.profile_id = update_regrade_request_status.profile_id
                    or exists (
                        select 1
                        from public.assignment_groups_members agm
                        where agm.assignment_group_id = s.assignment_group_id
                          and agm.profile_id = update_regrade_request_status.profile_id
                    )
                  )
            ) then
                raise exception 'Only submission owners can escalate regrade requests';
            end if;

            update public.submission_regrade_requests
            set status = new_status,
                escalated_by = profile_id,
                escalated_at = now(),
                last_updated_at = now()
            where id = regrade_request_id;

        when 'closed' then
            if current_request.status not in ('resolved', 'escalated', 'opened') then
                raise exception 'Can only close regrade requests that are resolved, escalated, or opened';
            end if;
            if not public.authorizeforprofile(profile_id) then
                raise exception 'Unauthorized to act as this profile';
            end if;
            if not public.authorizeforclassinstructor(current_request.class_id) then
                raise exception 'Only instructors can close regrade requests';
            end if;

            if is_detached_target then
                -- Detached requests have no live comment or rubric check to update/materialize, so
                -- silently recording a closed_points value would mislead the instructor into
                -- thinking the student's grade changed. Reject numeric point values and require
                -- replacement grading on the submission before closing without a point adjustment.
                if param_closed_points is not null then
                    raise exception 'Cannot set points on a regrade request whose rubric check or grading comment was deleted. Apply a replacement rubric check or grading comment on the submission, then close this request without a point adjustment.'
                        using errcode = 'invalid_parameter_value';
                end if;

                update public.submission_regrade_requests
                set status = new_status,
                    closed_by = profile_id,
                    closed_at = now(),
                    closed_points = NULL,
                    resolution_reason = 'instructor',
                    last_updated_at = now()
                where id = regrade_request_id;
            elsif is_bare_check and current_request.submission_comment_id is null
               and current_request.submission_file_comment_id is null
               and current_request.submission_artifact_comment_id is null then
                -- A bare-check request can be closed directly from 'opened' without a grader
                -- having resolved it; materialize the comment in that case too.
                select
                    m.o_submission_comment_id,
                    m.o_submission_file_comment_id,
                    m.o_submission_artifact_comment_id
                into
                    new_submission_comment_id,
                    new_submission_file_comment_id,
                    new_submission_artifact_comment_id
                from public._materialize_bare_check_regrade_comment(
                    current_request,
                    profile_id,
                    param_closed_points,
                    regrade_request_id,
                    p_submission_file_id,
                    p_line,
                    p_submission_artifact_id
                ) as m;

                update public.submission_regrade_requests
                set status = new_status,
                    closed_by = profile_id,
                    closed_at = now(),
                    closed_points = param_closed_points,
                    submission_comment_id = new_submission_comment_id,
                    submission_file_comment_id = new_submission_file_comment_id,
                    submission_artifact_comment_id = new_submission_artifact_comment_id,
                    resolution_reason = 'instructor',
                    last_updated_at = now()
                where id = regrade_request_id;
            else
                update public.submission_regrade_requests
                set status = new_status,
                    closed_by = profile_id,
                    closed_at = now(),
                    closed_points = param_closed_points,
                    resolution_reason = 'instructor',
                    last_updated_at = now()
                where id = regrade_request_id;

                if current_request.submission_file_comment_id is not null then
                    update public.submission_file_comments
                    set points = param_closed_points,
                        points_source = 'custom'
                    where id = current_request.submission_file_comment_id;
                elsif current_request.submission_comment_id is not null then
                    update public.submission_comments
                    set points = param_closed_points,
                        points_source = 'custom'
                    where id = current_request.submission_comment_id;
                elsif current_request.submission_artifact_comment_id is not null then
                    update public.submission_artifact_comments
                    set points = param_closed_points,
                        points_source = 'custom'
                    where id = current_request.submission_artifact_comment_id;
                end if;
            end if;

        when 'draft' then
            raise exception 'Cannot transition back to draft status';

        else
            raise exception 'Invalid status: %', new_status;
    end case;

    -- Notify all students connected to the submission of the status change.
    insert into public.notifications (class_id, subject, body, style, user_id)
    select
        current_request.class_id,
        '{}'::jsonb as subject,
        jsonb_build_object(
            'type', 'regrade_request',
            'action', 'status_change',
            'regrade_request_id', regrade_request_id,
            'old_status', current_request.status,
            'new_status', new_status,
            'submission_id', current_request.submission_id,
            'assignment_id', current_request.assignment_id,
            'updated_by', profile_id,
            'updated_by_name', (select name from public.profiles where id = profile_id)
        ) as body,
        'info' as style,
        ur.user_id
    from public.user_roles ur
    where ur.class_id = current_request.class_id
      and ur.role = 'student'
      and ur.private_profile_id != profile_id
      and ur.private_profile_id in (
        select s.profile_id
        from public.submissions s
        where s.id = current_request.submission_id

        union

        select agm.profile_id
        from public.submissions s
        inner join public.assignment_groups_members agm
            on agm.assignment_group_id = s.assignment_group_id
        where s.id = current_request.submission_id
          and s.assignment_group_id is not null
      );

    if new_status = 'escalated' then
        insert into public.notifications (class_id, subject, body, style, user_id)
        select
            current_request.class_id,
            '{}'::jsonb as subject,
            jsonb_build_object(
                'type', 'regrade_request',
                'action', 'escalated',
                'regrade_request_id', regrade_request_id,
                'old_status', current_request.status,
                'new_status', new_status,
                'submission_id', current_request.submission_id,
                'assignment_id', current_request.assignment_id,
                'escalated_by', profile_id,
                'escalated_by_name', (select name from public.profiles where id = profile_id)
            ) as body,
            'warning' as style,
            ur.user_id
        from public.user_roles ur
        where ur.class_id = current_request.class_id
          and ur.role = 'instructor';
    end if;

    return true;
end;
$function$;

REVOKE ALL ON FUNCTION public.update_regrade_request_status(bigint, regrade_status, uuid, numeric, numeric, bigint, integer, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_regrade_request_status(bigint, regrade_status, uuid, numeric, numeric, bigint, integer, bigint) TO authenticated, service_role;

-- update_regrade_request_points is unchanged from 20261126120000_rubric_check_delete_workflow_main_backport.sql
-- except for setting points_source = 'custom' on the comment updates.
CREATE OR REPLACE FUNCTION public.update_regrade_request_points(
    regrade_request_id bigint,
    profile_id uuid,
    resolved_points numeric DEFAULT NULL::numeric,
    closed_points numeric DEFAULT NULL::numeric
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
    current_request public.submission_regrade_requests%ROWTYPE;
    param_resolved_points numeric;
    param_closed_points numeric;
    has_live_comment_target boolean;
begin
    param_resolved_points := resolved_points;
    param_closed_points := closed_points;

    select *
    into current_request
    from public.submission_regrade_requests
    where id = regrade_request_id
    for update;

    if not found then
        raise exception 'Regrade request not found';
    end if;

    -- Only instructors can edit points
    if not authorizeforprofile(profile_id) then
        raise exception 'Unauthorized to act as this profile';
    end if;
    if not authorizeforclassinstructor(current_request.class_id) then
        raise exception 'Only instructors can edit regrade request points';
    end if;

    -- Validate that we're only updating points for appropriate statuses
    if resolved_points is not null and current_request.status not in ('resolved', 'escalated', 'closed') then
        raise exception 'Can only update resolved_points for requests that have been resolved';
    end if;

    if closed_points is not null and current_request.status != 'closed' then
        raise exception 'Can only update closed_points for requests that have been closed';
    end if;

    -- Ensure at least one points parameter is provided
    if resolved_points is null and closed_points is null then
        raise exception 'Either resolved_points or closed_points must be provided';
    end if;

    has_live_comment_target := (
        (current_request.submission_file_comment_id is not null and exists (
            select 1 from public.submission_file_comments
            where id = current_request.submission_file_comment_id and deleted_at is null
        ))
        or (current_request.submission_comment_id is not null and exists (
            select 1 from public.submission_comments
            where id = current_request.submission_comment_id and deleted_at is null
        ))
        or (current_request.submission_artifact_comment_id is not null and exists (
            select 1 from public.submission_artifact_comments
            where id = current_request.submission_artifact_comment_id and deleted_at is null
        ))
    );

    if not has_live_comment_target then
        raise exception 'Cannot edit points on a regrade request whose rubric check or grading comment was deleted. Apply a replacement rubric check or grading comment on the submission instead.'
            using errcode = 'invalid_parameter_value';
    end if;

    -- Update the regrade request points
    if resolved_points is not null then
        update public.submission_regrade_requests
        set resolved_points = param_resolved_points,
            last_updated_at = now()
        where id = regrade_request_id;

        if current_request.submission_file_comment_id is not null then
            update public.submission_file_comments
            set points = param_resolved_points,
                points_source = 'custom'
            where id = current_request.submission_file_comment_id;
        elsif current_request.submission_comment_id is not null then
            update public.submission_comments
            set points = param_resolved_points,
                points_source = 'custom'
            where id = current_request.submission_comment_id;
        elsif current_request.submission_artifact_comment_id is not null then
            update public.submission_artifact_comments
            set points = param_resolved_points,
                points_source = 'custom'
            where id = current_request.submission_artifact_comment_id;
        end if;
    end if;

    if closed_points is not null then
        update public.submission_regrade_requests
        set closed_points = param_closed_points,
            last_updated_at = now()
        where id = regrade_request_id;

        if current_request.submission_file_comment_id is not null then
            update public.submission_file_comments
            set points = param_closed_points,
                points_source = 'custom'
            where id = current_request.submission_file_comment_id;
        elsif current_request.submission_comment_id is not null then
            update public.submission_comments
            set points = param_closed_points,
                points_source = 'custom'
            where id = current_request.submission_comment_id;
        elsif current_request.submission_artifact_comment_id is not null then
            update public.submission_artifact_comments
            set points = param_closed_points,
                points_source = 'custom'
            where id = current_request.submission_artifact_comment_id;
        end if;
    end if;

    return true;
end;
$function$;

REVOKE ALL ON FUNCTION public.update_regrade_request_points(bigint, uuid, numeric, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_regrade_request_points(bigint, uuid, numeric, numeric) TO authenticated, service_role;

-- =============================================================================================
-- 7. Skip review score recomputation on points_source-only comment updates (#1403)
-- =============================================================================================
-- Lazy classification during rubric save updates only `points_source` on legacy comments.
-- Without this short-circuit, the AFTER UPDATE trigger would invoke
-- _submission_review_recompute_scores() once per classified comment on heavily graded rubrics.
-- Unchanged from 20261207120100_grading_and_release_by_capability.sql except for the
-- points_source-only short-circuit.
CREATE OR REPLACE FUNCTION public.submissionreviewrecompute()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  existing_submission_review_id int8;
  v_comment_deleted_at_changed boolean;
BEGIN
  v_comment_deleted_at_changed := false;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN (
    'submission_comments',
    'submission_file_comments',
    'submission_artifact_comments'
  ) THEN
    -- Exclude updated_at as well: BEFORE UPDATE set_updated_at_on_* triggers advance updated_at
    -- on every row update, including points_source-only lazy classification updates.
    IF (to_jsonb(NEW) - 'points_source' - 'updated_at') = (to_jsonb(OLD) - 'points_source' - 'updated_at') THEN
      RETURN NEW;
    END IF;
    v_comment_deleted_at_changed := OLD.deleted_at IS DISTINCT FROM NEW.deleted_at;
  END IF;

  IF NOT v_comment_deleted_at_changed AND pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF 'rubric_check_id' = ANY (SELECT jsonb_object_keys(to_jsonb(NEW))) THEN
    IF (
      CASE
        WHEN TG_OP = 'UPDATE' THEN COALESCE(NEW.rubric_check_id, OLD.rubric_check_id)
        ELSE NEW.rubric_check_id
      END
    ) IS NULL THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'submission_reviews' THEN
    existing_submission_review_id := NEW.id;
  ELSIF 'submission_review_id' = ANY (SELECT jsonb_object_keys(to_jsonb(NEW))) THEN
    existing_submission_review_id :=
      CASE
        WHEN TG_OP = 'UPDATE' THEN COALESCE(NEW.submission_review_id, OLD.submission_review_id)
        ELSE NEW.submission_review_id
      END;
    IF existing_submission_review_id IS NULL THEN
      RETURN NEW;
    END IF;
  ELSE
    SELECT grading_review_id INTO existing_submission_review_id
    FROM public.submissions
    WHERE id = NEW.submission_id;
  END IF;

  IF existing_submission_review_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM public._submission_review_recompute_scores(existing_submission_review_id);

  -- A comment moved off a review: recompute that one too. Nested, so OLD.submission_review_id is
  -- only read on the comment tables, which have it.
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN (
    'submission_comments',
    'submission_file_comments',
    'submission_artifact_comments'
  ) THEN
    IF OLD.submission_review_id IS NOT NULL
       AND OLD.submission_review_id IS DISTINCT FROM existing_submission_review_id THEN
      PERFORM public._submission_review_recompute_scores(OLD.submission_review_id);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.submissionreviewrecompute() IS
  'Recompute submission review scores; skips points_source-only comment updates; on comment soft-delete/restore (deleted_at change), runs even at nested trigger depth and uses COALESCE(NEW, OLD) for rubric_check_id / submission_review_id. A comment moved to another review recomputes both reviews.';

REVOKE ALL ON FUNCTION public.submissionreviewrecompute() FROM PUBLIC;
