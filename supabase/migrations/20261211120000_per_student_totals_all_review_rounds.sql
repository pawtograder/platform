-- Per-student totals for split rubrics on every review round, not only the grading review.
--
-- THE BUG. A rubric part can be "individual grading" or "assign to student", so one group
-- review yields a different score per member. _submission_review_recompute_scores always
-- wrote the per-member slice (individual_scores), but it built the full per-member line
-- (per_student_grading_totals: shared parts + tweak + that member's slice) only when
-- `v_has_split_rubric AND is_grading_review`. A code-walk rubric is never the grading review,
-- so its per_student_grading_totals stayed NULL. The gradebook's assignments("slug", "code-walk")
-- then read the review's total_score, which sums EVERY member's assigned parts.
--
-- Reported 2026-12-11 on CS 3100 (class 653) assignment 1307: 8 one-point assign-to-student
-- parts (two per member) plus a 1-point standard part. Each student earns at most 3, but every
-- member of a fully graded four-person group got 9 in the gradebook. Prod held 139 affected
-- reviews on two assignments (653/1307 code walk, 635/1285 code walk).
--
-- THE FIX, in two parts:
--   1. Build per_student_grading_totals for split rubrics in every round. Autograde remains
--      exclusive to the grading review, and the cap follows cap_score_to_assignment_points.
--      On the older recompute body, seed the deduction criteria for non-grading reviews so a
--      student with no deductions receives full credit for those criteria.
--   2. submissions_with_reviews_by_round_for_assignment (the gradebook's only source for
--      assignments(...)) now reports each round's score as that student's per-student line when
--      the review has one, and total_score otherwise.
--
-- The patch accepts the recompute body on main and the one in PR #1451, which already seeds
-- individual criteria. If #1451 is deployed later, its full function replacement must carry
-- this gate change or a follow-up migration must reapply it.

DO $patch$
DECLARE
  v_def text;
  v_patched text;
  c_gate constant text := 'IF v_has_split_rubric AND is_grading_review THEN';
  c_open constant text := 'IF v_has_split_rubric THEN';
  c_raw constant text := E'    SELECT * FROM individual_raw\n    UNION ALL\n    SELECT * FROM assigned_raw';
  c_seed constant text := $seed$
    UNION ALL
    SELECT target.student_id::text, c.id, 0::numeric
    FROM public.submission_reviews sr
    JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
    JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id AND rp.is_individual_grading
    CROSS JOIN unnest(public._grade_targets_for_submission(v_submission_id)) AS target(student_id)
    WHERE NOT is_grading_review
      AND sr.id = p_submission_review_id
      AND NOT c.is_additive AND NOT c.is_deduction_only
      AND EXISTS (SELECT 1 FROM public.rubric_checks ch WHERE ch.rubric_criteria_id = c.id)$seed$;
  v_count int;
BEGIN
  v_def := pg_get_functiondef('public._submission_review_recompute_scores(bigint)'::regprocedure);
  v_patched := v_def;
  v_count := (length(v_def) - length(replace(v_def, c_gate, ''))) / length(c_gate);

  IF v_count = 1 THEN
    v_patched := replace(v_patched, c_gate, c_open);
  ELSIF v_count <> 0 OR position(c_open IN v_def) = 0 THEN
    RAISE EXCEPTION '_submission_review_recompute_scores: unexpected split-rubric gate';
  END IF;

  IF position('CROSS JOIN individual_criteria ic' IN v_def) = 0 AND position(c_seed IN v_def) = 0 THEN
    v_count := (length(v_def) - length(replace(v_def, c_raw, ''))) / length(c_raw);
    IF v_count <> 1 THEN
      RAISE EXCEPTION '_submission_review_recompute_scores: unexpected individual score calculation';
    END IF;
    v_patched := replace(v_patched, c_raw, c_raw || c_seed);
  END IF;

  IF v_patched <> v_def THEN
    EXECUTE v_patched;
  END IF;
END;
$patch$;

COMMENT ON FUNCTION public._submission_review_recompute_scores(bigint) IS
  'Internal: recompute total_score, autograde, individual_scores, per_student_grading_totals, and per_student_grading_shared_base. Per-student totals are written for every review of a split rubric (individual-grading or assign-to-student parts), whatever its review round. per_student_tweaks add to each student line and to total_score. Scores are capped at assignment points and floored at 0, with the floor applied last.';

-- The gradebook view. Same columns, names and types as 20260322120000, so CREATE OR REPLACE keeps
-- its grants. The only change is the score that goes into each round's map.
CREATE OR REPLACE VIEW public.submissions_with_reviews_by_round_for_assignment
WITH (security_invoker = 'true')
AS
WITH
  all_submissions AS (
    SELECT ur.private_profile_id, a.class_id, s.assignment_id, a.slug AS assignment_slug, s.id AS submission_id
    FROM public.submissions s
    JOIN public.assignments a ON a.id = s.assignment_id
    JOIN public.user_roles ur ON (ur.class_id = a.class_id AND ur.role = 'student'::public.app_role AND ur.disabled = false AND ur.private_profile_id = s.profile_id)
    WHERE s.is_active = true AND s.assignment_group_id IS NULL
    UNION ALL
    SELECT agm.profile_id AS private_profile_id, a.class_id, s.assignment_id, a.slug AS assignment_slug, s.id AS submission_id
    FROM public.submissions s
    JOIN public.assignments a ON a.id = s.assignment_id
    JOIN public.assignment_groups_members agm ON (agm.assignment_id = s.assignment_id AND agm.assignment_group_id = s.assignment_group_id)
    JOIN public.user_roles ur ON (ur.class_id = a.class_id AND ur.role = 'student'::public.app_role AND ur.disabled = false AND ur.private_profile_id = agm.profile_id)
    WHERE s.is_active = true AND s.assignment_group_id IS NOT NULL
  )
SELECT
  bs.class_id, bs.assignment_id, bs.assignment_slug,
  bs.private_profile_id AS student_private_profile_id,
  coalesce(agg.scores_by_round_private, '{}'::jsonb) AS scores_by_round_private,
  coalesce(agg.scores_by_round_public, '{}'::jsonb) AS scores_by_round_public,
  agg.individual_scores,
  agg.per_student_grading_totals
FROM all_submissions bs
JOIN LATERAL (
  SELECT
    jsonb_object_agg(x.review_round::text, x.student_score) FILTER (WHERE true) AS scores_by_round_private,
    jsonb_object_agg(x.review_round::text, x.student_score) FILTER (WHERE x.released) AS scores_by_round_public,
    (SELECT sr2.individual_scores FROM public.submission_reviews sr2
     WHERE sr2.submission_id = bs.submission_id
     AND sr2.id = (SELECT s.grading_review_id FROM public.submissions s WHERE s.id = bs.submission_id)
    ) AS individual_scores,
    (SELECT sr3.per_student_grading_totals FROM public.submission_reviews sr3
     WHERE sr3.submission_id = bs.submission_id
     AND sr3.id = (SELECT s2.grading_review_id FROM public.submissions s2 WHERE s2.id = bs.submission_id)
    ) AS per_student_grading_totals
  FROM (
    SELECT DISTINCT ON (r.review_round)
      r.review_round,
      -- This student's line when the review is split, else the review's single total. A key that
      -- holds anything but a JSON number is ignored rather than cast, so one bad map entry cannot
      -- fail the whole gradebook read.
      coalesce(
        CASE
          WHEN jsonb_typeof(sr.per_student_grading_totals -> bs.private_profile_id::text) = 'number'
          THEN (sr.per_student_grading_totals ->> bs.private_profile_id::text)::numeric
        END,
        sr.total_score
      ) AS student_score,
      sr.released, sr.completed_at, sr.id
    FROM public.submission_reviews sr
    JOIN public.rubrics r ON r.id = sr.rubric_id
    WHERE sr.submission_id = bs.submission_id
    ORDER BY r.review_round, sr.completed_at DESC NULLS LAST, sr.id DESC
  ) x
) agg ON true;

COMMENT ON VIEW public.submissions_with_reviews_by_round_for_assignment IS
  'One row per student per assignment. scores_by_round_* map each review round to this student''s score: their per_student_grading_totals line when the review is split, else total_score. individual_scores and per_student_grading_totals are the grading review''s maps.';

-- A membership change invalidates the saved lines even when the rubric comments are untouched.
-- Keep the trigger scoped to non-grading reviews so it can coexist with #1451's grading trigger.
CREATE OR REPLACE FUNCTION public._recompute_split_rounds_after_group_membership_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_old_group_id bigint;
  v_new_group_id bigint;
  v_refresh_departed boolean := false;
  r record;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.assignment_group_id, OLD.profile_id) = (NEW.assignment_group_id, NEW.profile_id) THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    v_old_group_id := OLD.assignment_group_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_new_group_id := NEW.assignment_group_id;
  END IF;

  FOR r IN
    SELECT sr.id, s.assignment_group_id, s.is_active, sr.per_student_grading_totals
    FROM public.submissions s
    JOIN public.submission_reviews sr ON sr.submission_id = s.id
    WHERE s.assignment_group_id IN (v_old_group_id, v_new_group_id)
      AND sr.id IS DISTINCT FROM s.grading_review_id
      AND sr.per_student_grading_shared_base IS NOT NULL
    ORDER BY sr.id
  LOOP
    IF r.assignment_group_id = v_old_group_id AND r.is_active THEN
      v_refresh_departed := true;
    END IF;
    -- Earlier deferred events may already have refreshed the map for this group.
    IF (r.assignment_group_id = v_old_group_id AND r.per_student_grading_totals ? OLD.profile_id::text)
       OR (r.assignment_group_id = v_new_group_id
           AND NOT coalesce(r.per_student_grading_totals ? NEW.profile_id::text, false)) THEN
      PERFORM public._submission_review_recompute_scores(r.id);
    END IF;
  END LOOP;

  -- The review UPDATE enqueues current members. The departed member needs a separate refresh.
  IF v_refresh_departed THEN
    FOR r IN
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_columns gc
      JOIN public.gradebook_column_students gcs ON gcs.gradebook_column_id = gc.id
      WHERE gc.dependencies->'assignments' @> to_jsonb(ARRAY[OLD.assignment_id]::bigint[])
        AND gcs.class_id = OLD.class_id AND gcs.student_id = OLD.profile_id
    LOOP
      PERFORM public.enqueue_gradebook_row_recalculation(
        r.class_id, r.gradebook_id, r.student_id, r.is_private, 'submission_review_change', NULL
      );
    END LOOP;
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public._recompute_split_rounds_after_group_membership_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assignment_groups_members_recompute_split_rounds ON public.assignment_groups_members;
CREATE CONSTRAINT TRIGGER assignment_groups_members_recompute_split_rounds
  AFTER INSERT OR UPDATE OR DELETE ON public.assignment_groups_members
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public._recompute_split_rounds_after_group_membership_change();

-- Backfill every non-grading review of a split rubric, including inactive submissions that can
-- be reactivated. The old gate already populated per-student totals for grading reviews.
--
-- The function's trailing UPDATE fires trigger_recalculate_dependent_columns_on_review_update,
-- which enqueues gradebook recalculation when the stored scores change.
--
-- Bounded for the same reason as 20260811120000: each recompute holds pg_advisory_xact_lock(id)
-- until this migration commits. Prod has about 140 such reviews.
DO $backfill$
DECLARE
  v_review_ids bigint[];
  v_review_id bigint;
  c_max_rows constant int := 5000;
BEGIN
  -- Use one snapshot for both the size check and the loop.
  SELECT coalesce(array_agg(id ORDER BY id), ARRAY[]::bigint[]) INTO v_review_ids
  FROM (
    SELECT sr.id
    FROM public.submission_reviews sr
    WHERE EXISTS (
        SELECT 1 FROM public.rubric_parts rp
        WHERE rp.rubric_id = sr.rubric_id
          AND (rp.is_individual_grading OR rp.is_assign_to_student)
      )
      AND NOT EXISTS (SELECT 1 FROM public.submissions s WHERE s.grading_review_id = sr.id)
    ORDER BY sr.id
    LIMIT c_max_rows + 1
  ) candidates;

  IF cardinality(v_review_ids) > c_max_rows THEN
    RAISE EXCEPTION
      'split-rubric backfill exceeds the % review ceiling. Each recompute holds an advisory lock until commit.',
      c_max_rows;
  END IF;

  FOREACH v_review_id IN ARRAY v_review_ids
  LOOP
    PERFORM public._submission_review_recompute_scores(v_review_id);
  END LOOP;

  RAISE NOTICE 'split-rubric backfill: recomputed % non-grading submission_reviews', cardinality(v_review_ids);
END;
$backfill$;
