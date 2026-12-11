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
--   1. Drop the `AND is_grading_review` gate, so every review of a split rubric stores
--      per_student_grading_totals. Nothing else in the function depends on the round: autograde
--      is already 0 outside the grading review, and the cap follows the rubric's own
--      cap_score_to_assignment_points.
--   2. submissions_with_reviews_by_round_for_assignment (the gradebook's only source for
--      assignments(...)) now reports each round's score as that student's per-student line when
--      the review has one, and total_score otherwise. The grading-review override in
--      DependencySource.ts reads the same value, so it is now redundant but still consistent.
--
-- WHY THE FUNCTION IS PATCHED IN PLACE instead of redefined. Open PR #1451 (staging) redefines this
-- function in full. migrate.sh applies a missing version regardless of order, so a full
-- CREATE OR REPLACE copied from main would silently revert #1451's changes whenever the two meet,
-- which is exactly how 20260604000000 once reverted per_student_tweaks (see 20260811120000).
-- Rewriting only the gate line composes with either body. The patch refuses to guess: it raises
-- unless the gate occurs exactly once, and it is a no-op when the gate is already gone.

DO $patch$
DECLARE
  v_def text;
  c_gate constant text := 'IF v_has_split_rubric AND is_grading_review THEN';
  c_open constant text := 'IF v_has_split_rubric THEN';
  v_count int;
BEGIN
  v_def := pg_get_functiondef('public._submission_review_recompute_scores(bigint)'::regprocedure);
  v_count := (length(v_def) - length(replace(v_def, c_gate, ''))) / length(c_gate);

  IF v_count = 0 THEN
    IF position(c_open IN v_def) > 0 THEN
      RAISE NOTICE '_submission_review_recompute_scores: round gate already removed, nothing to patch';
      RETURN;
    END IF;
    RAISE EXCEPTION '_submission_review_recompute_scores: neither the grading-review gate nor the open split-rubric branch was found; the function changed shape, so patch it by hand';
  ELSIF v_count > 1 THEN
    RAISE EXCEPTION '_submission_review_recompute_scores: grading-review gate occurs % times, expected 1', v_count;
  END IF;

  EXECUTE replace(v_def, c_gate, c_open);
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

-- Backfill: recompute every review of a split rubric outside the grading review. Those are the
-- only rows whose per_student_grading_totals the old gate left NULL. Grading reviews already
-- computed correctly and are left alone.
--
-- The function's trailing UPDATE fires trigger_recalculate_dependent_columns_on_review_update,
-- which enqueues a gradebook recalculation for exactly the students whose maps changed.
--
-- Bounded for the same reason as 20260811120000: each recompute holds pg_advisory_xact_lock(id)
-- until this migration commits. Prod has about 140 such reviews.
DO $backfill$
DECLARE
  r record;
  v_total int;
  v_count int := 0;
  c_max_rows constant int := 5000;
BEGIN
  SELECT count(*) INTO v_total
  FROM public.submission_reviews sr
  WHERE EXISTS (
      SELECT 1 FROM public.rubric_parts rp
      WHERE rp.rubric_id = sr.rubric_id
        AND (rp.is_individual_grading OR rp.is_assign_to_student)
    )
    AND NOT EXISTS (SELECT 1 FROM public.submissions s WHERE s.grading_review_id = sr.id);

  IF v_total > c_max_rows THEN
    RAISE EXCEPTION
      'split-rubric backfill covers % reviews, over the % row ceiling. Each recompute holds an advisory lock until commit, so a run this size risks max_locks_per_transaction and blocks live grading. Backfill in chunks (see 20260421130000) and re-run this migration with the loop removed.',
      v_total, c_max_rows;
  END IF;

  FOR r IN
    SELECT sr.id
    FROM public.submission_reviews sr
    WHERE EXISTS (
        SELECT 1 FROM public.rubric_parts rp
        WHERE rp.rubric_id = sr.rubric_id
          AND (rp.is_individual_grading OR rp.is_assign_to_student)
      )
      AND NOT EXISTS (SELECT 1 FROM public.submissions s WHERE s.grading_review_id = sr.id)
    ORDER BY sr.id
  LOOP
    PERFORM public._submission_review_recompute_scores(r.id);
    v_count := v_count + 1;
  END LOOP;

  RAISE NOTICE 'split-rubric backfill: recomputed % non-grading submission_reviews', v_count;
END;
$backfill$;
