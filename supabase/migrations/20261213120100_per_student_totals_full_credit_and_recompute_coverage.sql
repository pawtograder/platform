-- Per-student grading totals: full credit for uncommented criteria, sole-student ownership on
-- submissions without a group, and recompute coverage for inputs that changed without one.
--
-- INCIDENT (2026-11-30, a CS 3100 assignment): a rubric part worth 8 points was set to
-- "Individual grading" on an individual (non-group) assignment. Every student's gradebook score
-- was exactly 8 low (101/113 where the submission page showed 109/113).
--
-- How: once a rubric has an individual-grading or assign-to-student part,
-- _submission_review_recompute_scores also writes per_student_grading_totals, and the gradebook
-- prefers that over total_score. A student's line is shared_base plus their slice of the
-- individual parts, and the slice was built only from (student, criterion) pairs that HAD
-- comments. A deduct-from-total criterion with no comments is worth its full total_points, but it
-- produced no row, so it counted 0. total_score scores every criterion and was right.
-- Additive and deduction-only criteria were unaffected (no comments scores 0 for both), which is
-- why group assignments -- whose individual parts are all additive or deduction-only on prod --
-- never showed it.
--
-- THIS MIGRATION
--
-- 1. _submission_review_recompute_scores: every grade target gets a row for every
--    individual-grading criterion (cross join, then sum that student's comments), so an
--    uncommented deduct-from-total criterion earns total_points. On a submission WITHOUT a group,
--    the one submitter owns every individual-grading and assign-to-student part: a NULL comment
--    target and an unassigned assign-to-student part both resolve to them, so their per-student
--    line equals total_score. On a group submission an unassigned assign-to-student part still
--    awards nobody; 20261213120200 blocks completing a review in that state. total_score is
--    computed exactly as before.
--
-- 2. enforce_rubric_comment_target_student: on a submission without a group, a NULL target on an
--    individual-grading check is filled with the submitter instead of raising. The grading
--    sidebar renders individual parts without a student picker when there is no group, so every
--    check a grader applied there was rejected and the part could not be graded at all.
--    The three target triggers are also ENABLED here: prod had them on (set by hand) while every
--    database built from migrations had them off since 20260322100000.
--
-- 3. Recompute coverage. Every input to the score, audited 2026-11-30:
--      comments (insert / update / soft delete)        row triggers                 covered
--      grader_result_tests                             statement triggers           covered
--      tweak, per_student_tweaks, part assignments     submission_reviews triggers  covered
--      rubric edits through update_rubric_full_with_report (its phase-5 recompute)  covered
--      exam/quiz rubric sync, exam_sync_rubric_from_questions                       NOT covered
--      group membership (the grade targets)                                         NOT covered
--      assignments.total_points under cap_score_to_assignment_points                NOT covered
--    The last three are fixed here. The rubric tables deliberately get no generic trigger: the
--    largest prod rubric has 17,895 reviews and update_rubric_full_with_report already recomputes
--    all of them on a broad change, so a trigger would double every such save. A hand-written
--    UPDATE to rubric_parts / rubric_criteria therefore still needs a manual recompute.
--    Group membership and total_points use DEFERRED constraint triggers with a per-transaction
--    claim, so a bulk group import recomputes each group once, at commit, after all rows land.
--    The membership trigger also enqueues the gradebook rows of the students who joined or left:
--    the review UPDATE only reaches current members, so a departed student kept the group's grade.
--    A split-rubric review is also recomputed when it becomes completed or released, so one that
--    nobody wrote to (only uncommented deduct-from-total criteria) stores full credit, not the
--    insert hook's 0. So is an untouched standard-rubric review with a deduct-from-total criterion
--    (total_score 0 and unchanged by the statement, no live rubric-linked comment), so switching a
--    part to Standard scores the same.
--
-- 4. Backfill: recompute every grading review whose stored per-student line can change --
--    submissions without a group on a rubric with an individual-grading or assign-to-student part
--    (278 on prod at time of writing), and any grading review on a rubric whose individual-grading
--    parts contain a deduct-from-total criterion (0 on prod), and any completed or released
--    grading review of a split rubric that has no per-student lines yet (nobody wrote to it, so
--    it holds the insert hook's 0). On group submissions the only other change is that
--    individual_scores now lists every target (0 where they have no slice); those rows pick it up
--    on their next recompute. Also every non-grading review of a split rubric
--    (code walk, self review, meta grading), as #1492 does: the old recompute never wrote their
--    per-student totals.
--
-- 5. submissions_with_reviews_by_round_for_assignment (section 3e) reports each round's score as
--    the student's per-student line when the review has one, else total_score. This is #1492's
--    view (20261211120000 on main), so staging and main read the same gradebook score.

----------------------------------------------------------------------------------------------
-- 1. Score recompute.
----------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._submission_review_recompute_scores(p_submission_review_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  calculated_score numeric;
  calculated_autograde_score numeric;
  v_submission_id bigint;
  is_grading_review boolean;
  should_cap boolean;
  assignment_total_points numeric;
  current_tweak numeric;
  individual_scores_result jsonb;
  shared_hand_score numeric;
  per_student_totals jsonb;
  v_has_split_rubric boolean;
  v_sole_target uuid;
  v_targets uuid[];
  v_student uuid;
  v_ind numeric;
  v_line numeric;
  shared_base numeric;
  v_shared_base_stored numeric;
  v_per_student_tweaks jsonb;
  v_extra numeric;
  v_sum_per_student_tweaks numeric;
  v_tweak_value numeric;
  r_tweak record;
BEGIN
  IF p_submission_review_id IS NULL THEN
    RETURN;
  END IF;

  SELECT submission_id INTO v_submission_id
  FROM public.submission_reviews
  WHERE id = p_submission_review_id;

  IF v_submission_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(p_submission_review_id);

  -- Grade targets are resolved up front because the per-student slice below needs them to give
  -- every target a row for every individual-grading criterion, not only targets with comments.
  -- v_sole_target is set only for a submission without a group: its one submitter owns every
  -- individual-grading and assign-to-student part, so a NULL comment target and an unassigned
  -- assign-to-student part both resolve to that student.
  v_targets := public._grade_targets_for_submission(v_submission_id);
  SELECT CASE
           WHEN s.assignment_group_id IS NULL AND s.profile_id IS NOT NULL THEN s.profile_id
         END
  INTO v_sole_target
  FROM public.submissions s
  WHERE s.id = v_submission_id;

  SELECT EXISTS (
    SELECT 1 FROM public.submissions
    WHERE grading_review_id = p_submission_review_id
  ) INTO is_grading_review;

  calculated_autograde_score := 0;
  IF is_grading_review THEN
    SELECT coalesce(sum(t.score), 0) INTO calculated_autograde_score
    FROM public.grader_results r
    INNER JOIN public.grader_result_tests t ON t.grader_result_id = r.id
    WHERE r.submission_id = v_submission_id
      AND r.rerun_for_submission_id IS NULL
      AND r.autograder_regression_test IS NULL;
  END IF;

  SELECT sum(score) INTO calculated_score FROM (
    SELECT c.id, c.name,
      CASE
        WHEN c.is_deduction_only THEN greatest(-coalesce(sum(comments.points), 0), -c.total_points)
        WHEN c.is_additive THEN least(coalesce(sum(comments.points), 0), c.total_points)
        ELSE greatest(c.total_points - coalesce(sum(comments.points), 0), 0)
      END AS score
    FROM public.submission_reviews sr
    INNER JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
    INNER JOIN public.rubric_checks ch ON ch.rubric_criteria_id = c.id
    LEFT JOIN (
      SELECT sum(sc.points) AS points, sc.rubric_check_id FROM public.submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL AND sc.points IS NOT NULL
      GROUP BY sc.rubric_check_id
      UNION ALL
      SELECT sum(sfc.points) AS points, sfc.rubric_check_id FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL AND sfc.points IS NOT NULL
      GROUP BY sfc.rubric_check_id
      UNION ALL
      SELECT sum(sac.points) AS points, sac.rubric_check_id FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL AND sac.points IS NOT NULL
      GROUP BY sac.rubric_check_id
    ) AS comments ON comments.rubric_check_id = ch.id
    WHERE sr.id = p_submission_review_id
    GROUP BY c.id
  ) AS combo;

  IF calculated_score IS NULL THEN
    calculated_score := 0;
  END IF;
  IF calculated_autograde_score IS NULL THEN
    calculated_autograde_score := 0;
  END IF;

  SELECT coalesce(tweak, 0), per_student_tweaks
  INTO current_tweak, v_per_student_tweaks
  FROM public.submission_reviews
  WHERE id = p_submission_review_id;

  -- total_score carries the whole group's tweaks, so sum every entry in the map.
  -- Values may be JSON numbers or strings (the UI writes numbers; hand-edited rows
  -- have shipped both), hence the #>> '{}' read. Un-castable junk is skipped rather
  -- than aborting the recompute for the whole review -- one bad map entry must not
  -- leave every score on the submission stale.
  --
  -- Deliberately sums EVERY key, including profile ids that are no longer grade
  -- targets, whereas per_student_grading_totals below only covers
  -- _grade_targets_for_submission. That asymmetry is the pre-existing behavior from
  -- 20260329120001; changing it is a grading change, not a restore.
  --
  -- NaN and out-of-range are handled explicitly, because neither is an
  -- invalid_text_representation. `'NaN'::numeric` is a VALID cast, and Postgres orders NaN above
  -- every other numeric -- so a single "NaN" entry made calculated_score NaN, and
  -- `least(NaN, assignment_total_points)` then returned the assignment total, silently awarding full
  -- marks under cap_score_to_assignment_points. `'1e999999'::numeric` raises 22003
  -- numeric_value_out_of_range, which an invalid_text_representation-only handler does not catch, so
  -- it escaped the trigger and aborted the caller's whole grading transaction -- the opposite of
  -- "skipped rather than aborting the recompute".
  v_sum_per_student_tweaks := 0;
  IF v_per_student_tweaks IS NOT NULL AND jsonb_typeof(v_per_student_tweaks) = 'object' THEN
    FOR r_tweak IN SELECT value FROM jsonb_each(v_per_student_tweaks) AS e(k, value)
    LOOP
      BEGIN
        v_tweak_value := coalesce((r_tweak.value #>> '{}')::numeric, 0);
        -- NaN AND the two infinities. Postgres accepts 'Infinity'/'-Infinity' as valid numeric
        -- input, so neither raises invalid_text_representation nor equals NaN -- they slipped
        -- through the handler below and reached the score. `least(Infinity, assignment_total_points)`
        -- then returns the assignment total, silently awarding full marks under
        -- cap_score_to_assignment_points, which is exactly the NaN failure this guard was written
        -- for. Uncapped, an infinite total_score is stored instead.
        IF v_tweak_value = 'NaN'::numeric
           OR v_tweak_value = 'Infinity'::numeric
           OR v_tweak_value = '-Infinity'::numeric THEN
          v_tweak_value := 0;
        END IF;
        v_sum_per_student_tweaks := v_sum_per_student_tweaks + v_tweak_value;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        NULL;
      END;
    END LOOP;
  END IF;

  SELECT r.cap_score_to_assignment_points INTO should_cap
  FROM public.rubrics r
  INNER JOIN public.submission_reviews sr ON sr.rubric_id = r.id
  WHERE sr.id = p_submission_review_id;

  calculated_score := calculated_score + calculated_autograde_score + current_tweak + v_sum_per_student_tweaks;

  IF should_cap THEN
    SELECT a.total_points INTO assignment_total_points
    FROM public.assignments a
    INNER JOIN public.submissions s ON s.assignment_id = a.id
    WHERE s.id = v_submission_id;

    IF assignment_total_points IS NOT NULL THEN
      calculated_score := least(calculated_score, assignment_total_points);
    END IF;
  END IF;

  -- Floor the overall total at 0: a negative tweak / net deductions must not produce a negative grade.
  calculated_score := greatest(calculated_score, 0);

  WITH
  -- One row per assign-to-student part of THIS review's rubric, with its owner. An unassigned
  -- part (missing key or '') belongs to the sole submitter on a submission without a group, and to
  -- nobody on a group submission (completion is blocked until a grader assigns it).
  part_assignments AS (
    SELECT rp.id::text AS key,
           coalesce(nullif(sr.rubric_part_student_assignments ->> rp.id::text, ''), v_sole_target::text) AS value
    FROM public.submission_reviews sr
    INNER JOIN public.rubric_parts rp ON rp.rubric_id = sr.rubric_id AND rp.is_assign_to_student = true
    WHERE sr.id = p_submission_review_id
  ),
  -- Individual-grading criteria of this review's rubric. The EXISTS mirrors the INNER JOIN on
  -- rubric_checks in the total_score sum above, so both totals see the same set of criteria.
  individual_criteria AS (
    SELECT c.id AS rubric_criteria_id
    FROM public.submission_reviews sr
    INNER JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
    INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id AND rp.is_individual_grading = true
    WHERE sr.id = p_submission_review_id
      AND EXISTS (SELECT 1 FROM public.rubric_checks ch WHERE ch.rubric_criteria_id = c.id)
  ),
  individual_comments AS (
    SELECT coalesce(x.target_student_profile_id, v_sole_target)::text AS student_id,
           ch.rubric_criteria_id,
           x.points
    FROM (
      SELECT sfc.rubric_check_id, sfc.target_student_profile_id, sfc.points
      FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL
      UNION ALL
      SELECT sc.rubric_check_id, sc.target_student_profile_id, sc.points
      FROM public.submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL
      UNION ALL
      SELECT sac.rubric_check_id, sac.target_student_profile_id, sac.points
      FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL
    ) x
    INNER JOIN public.rubric_checks ch ON ch.id = x.rubric_check_id
    WHERE ch.rubric_criteria_id IN (SELECT rubric_criteria_id FROM individual_criteria)
  ),
  -- Every grade target, plus anyone a comment targets (a student who has since left the group keeps
  -- the slice their comments describe in individual_scores; per_student_grading_totals below still
  -- covers grade targets only).
  individual_students AS (
    SELECT t::text AS student_id FROM unnest(coalesce(v_targets, ARRAY[]::uuid[])) AS t
    UNION
    SELECT student_id FROM individual_comments WHERE student_id IS NOT NULL
  ),
  -- The cross join is the fix: before it, a (student, criterion) pair with no comments produced
  -- no row, so a deduct-from-total criterion scored 0 for that student instead of total_points.
  individual_raw AS (
    SELECT st.student_id,
           ic.rubric_criteria_id,
           (SELECT sum(cm.points) FROM individual_comments cm
             WHERE cm.student_id = st.student_id AND cm.rubric_criteria_id = ic.rubric_criteria_id) AS pts
    FROM individual_students st
    CROSS JOIN individual_criteria ic
  ),
  assigned_raw AS (
    SELECT pa.value AS student_id, ch.rubric_criteria_id, sum(comments.points) AS pts
    FROM part_assignments pa
    INNER JOIN public.rubric_parts rp ON rp.id = pa.key::bigint AND rp.is_assign_to_student = true
    INNER JOIN public.rubric_criteria c ON c.rubric_part_id = rp.id
    INNER JOIN public.rubric_checks ch ON ch.rubric_criteria_id = c.id
    LEFT JOIN (
      SELECT sc.rubric_check_id, sc.points FROM public.submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL AND sc.points IS NOT NULL
      UNION ALL
      SELECT sfc.rubric_check_id, sfc.points FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL AND sfc.points IS NOT NULL
      UNION ALL
      SELECT sac.rubric_check_id, sac.points FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL AND sac.points IS NOT NULL
    ) comments ON comments.rubric_check_id = ch.id
    WHERE pa.value IS NOT NULL AND pa.value != ''
    GROUP BY pa.value, ch.rubric_criteria_id
  ),
  all_raw AS (
    SELECT * FROM individual_raw
    UNION ALL
    SELECT * FROM assigned_raw
  ),
  merged_points AS (
    SELECT student_id, rubric_criteria_id, sum(pts) AS total_pts
    FROM all_raw GROUP BY student_id, rubric_criteria_id
  ),
  capped_scores AS (
    SELECT mp.student_id,
      CASE WHEN c.is_deduction_only THEN greatest(-coalesce(mp.total_pts, 0), -c.total_points)
           WHEN c.is_additive THEN least(coalesce(mp.total_pts, 0), c.total_points)
           ELSE greatest(c.total_points - coalesce(mp.total_pts, 0), 0) END AS score
    FROM merged_points mp
    INNER JOIN public.rubric_criteria c ON c.id = mp.rubric_criteria_id
  ),
  student_scores AS (
    SELECT student_id, sum(score) AS student_score
    FROM capped_scores GROUP BY student_id
  )
  SELECT jsonb_object_agg(student_id, student_score)
  INTO individual_scores_result
  FROM student_scores;

  per_student_totals := NULL;
  v_shared_base_stored := NULL;

  SELECT EXISTS (
    SELECT 1 FROM public.rubric_parts rp
    WHERE rp.rubric_id = (SELECT rubric_id FROM public.submission_reviews WHERE id = p_submission_review_id)
      AND (rp.is_individual_grading = true OR rp.is_assign_to_student = true)
  ) INTO v_has_split_rubric;

  -- Every review round, not only the grading review: a code walk with assign-to-student parts
  -- needs per-student lines too (#1492, migration 20261211120000). Keeping the old
  -- `AND is_grading_review` gate here would undo #1492 whenever this migration applies after it.
  IF v_has_split_rubric THEN
    SELECT sum(score) INTO shared_hand_score FROM (
      SELECT c.id,
        CASE
          WHEN c.is_deduction_only THEN greatest(-coalesce(sum(comments.points), 0), -c.total_points)
          WHEN c.is_additive THEN least(coalesce(sum(comments.points), 0), c.total_points)
          ELSE greatest(c.total_points - coalesce(sum(comments.points), 0), 0)
        END AS score
      FROM public.submission_reviews sr
      INNER JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
      INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id
      INNER JOIN public.rubric_checks ch ON ch.rubric_criteria_id = c.id
      LEFT JOIN (
        SELECT sum(sc.points) AS points, sc.rubric_check_id FROM public.submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL AND sc.points IS NOT NULL
        GROUP BY sc.rubric_check_id
        UNION ALL
        SELECT sum(sfc.points) AS points, sfc.rubric_check_id FROM public.submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL AND sfc.points IS NOT NULL
        GROUP BY sfc.rubric_check_id
        UNION ALL
        SELECT sum(sac.points) AS points, sac.rubric_check_id FROM public.submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL AND sac.points IS NOT NULL
        GROUP BY sac.rubric_check_id
      ) AS comments ON comments.rubric_check_id = ch.id
      WHERE sr.id = p_submission_review_id
        AND rp.is_individual_grading = false
        AND rp.is_assign_to_student = false
      GROUP BY c.id
    ) AS shared_combo;

    IF shared_hand_score IS NULL THEN
      shared_hand_score := 0;
    END IF;

    -- Same tweak + autograde applied to every group member's line (shared_base + individual slice).
    shared_base := shared_hand_score + calculated_autograde_score + current_tweak;
    v_shared_base_stored := shared_base;

    IF v_targets IS NOT NULL AND cardinality(v_targets) > 0 THEN
      per_student_totals := '{}'::jsonb;
      FOREACH v_student IN ARRAY v_targets
      LOOP
        v_ind := coalesce((coalesce(individual_scores_result, '{}'::jsonb) ->> v_student::text)::numeric, 0);
        v_extra := 0;
        IF v_per_student_tweaks IS NOT NULL AND jsonb_typeof(v_per_student_tweaks) = 'object' THEN
          BEGIN
            v_extra := coalesce((nullif(trim(v_per_student_tweaks ->> v_student::text), ''))::numeric, 0);
            -- Same NaN / infinity / out-of-range reasoning as the sum above.
            IF v_extra = 'NaN'::numeric
               OR v_extra = 'Infinity'::numeric
               OR v_extra = '-Infinity'::numeric THEN
              v_extra := 0;
            END IF;
          EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
            v_extra := 0;
          END;
        END IF;
        v_line := shared_base + v_ind + v_extra;
        IF should_cap AND assignment_total_points IS NOT NULL THEN
          v_line := least(v_line, assignment_total_points);
        END IF;
        -- Floor each per-student line at 0, mirroring the overall total.
        v_line := greatest(v_line, 0);
        per_student_totals := per_student_totals || jsonb_build_object(v_student::text, v_line);
      END LOOP;
    END IF;
  END IF;

  UPDATE public.submission_reviews
  SET total_score = calculated_score,
      total_autograde_score = calculated_autograde_score,
      individual_scores = individual_scores_result,
      per_student_grading_totals = per_student_totals,
      per_student_grading_shared_base = v_shared_base_stored
  WHERE id = p_submission_review_id;
END;
$function$;

COMMENT ON FUNCTION public._submission_review_recompute_scores(bigint) IS
  'Internal: recompute total_score, autograde, individual_scores, per_student_grading_totals, and per_student_grading_shared_base. Every grade target scores every individual-grading criterion (uncommented deduct-from-total criteria earn full credit). On a submission without a group the submitter owns individual-grading and assign-to-student parts. per_student_tweaks add to each student line and to total_score. Scores are capped at assignment points and floored at 0, with the floor applied last.';

----------------------------------------------------------------------------------------------
-- 2. Comment target: the submitter is the implicit target on a submission without a group.
----------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_rubric_comment_target_student()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_individual boolean;
  v_assign boolean;
  v_group_id bigint;
  v_profile_id uuid;
BEGIN
  IF NEW.rubric_check_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT rp.is_individual_grading, rp.is_assign_to_student
  INTO v_individual, v_assign
  FROM public.rubric_checks rc
  INNER JOIN public.rubric_criteria c ON c.id = rc.rubric_criteria_id
  INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id
  WHERE rc.id = NEW.rubric_check_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF v_individual THEN
    IF NEW.target_student_profile_id IS NULL THEN
      -- Without a group there is exactly one student to grade, and the grading UI offers no
      -- picker, so the target is implicit. Filling it keeps the comment attributable in
      -- individual_scores instead of rejecting every check on the part.
      SELECT s.assignment_group_id, s.profile_id
      INTO v_group_id, v_profile_id
      FROM public.submissions s
      WHERE s.id = NEW.submission_id;

      IF v_group_id IS NULL AND v_profile_id IS NOT NULL THEN
        NEW.target_student_profile_id := v_profile_id;
      ELSE
        RAISE EXCEPTION
          'Rubric comments for individual grading parts require target_student_profile_id (rubric_check_id=%)',
          NEW.rubric_check_id;
      END IF;
    END IF;
    -- Validate the target is a grade target: group member, or sole submitter when there is no group
    IF NOT EXISTS (
      SELECT 1 FROM public.submissions s
      WHERE s.id = NEW.submission_id
        AND (
          (s.assignment_group_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.assignment_groups_members agm
            WHERE agm.assignment_group_id = s.assignment_group_id
              AND agm.assignment_id = s.assignment_id
              AND agm.profile_id = NEW.target_student_profile_id
          ))
          OR (s.assignment_group_id IS NULL AND s.profile_id = NEW.target_student_profile_id)
        )
    ) THEN
      RAISE EXCEPTION
        'target_student_profile_id (%) is not a grade target for this submission (submission_id=%)',
        NEW.target_student_profile_id, NEW.submission_id;
    END IF;
  ELSIF NOT v_assign THEN
    IF NEW.target_student_profile_id IS NOT NULL THEN
      RAISE EXCEPTION
        'target_student_profile_id must be null for rubric checks that are not individual or assign-to-student (rubric_check_id=%)',
        NEW.rubric_check_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- 20260322100000 created these triggers DISABLED "until all comment writers pass
-- target_student_profile_id" and no migration ever enabled them. Prod has all three enabled (by
-- hand, outside migrations), while every database built from migrations -- local, CI, preview --
-- has them off. So prod rejected each check a grader applied to an individual part of a
-- submission without a group, and nothing else could reproduce it. With the fill-in above, every
-- writer that prod already accepts still passes; enable them so all environments match prod.
ALTER TABLE public.submission_comments ENABLE TRIGGER tr_enforce_rubric_comment_target_submission_comments;
ALTER TABLE public.submission_file_comments ENABLE TRIGGER tr_enforce_rubric_comment_target_submission_file_comments;
ALTER TABLE public.submission_artifact_comments ENABLE TRIGGER tr_enforce_rubric_comment_target_submission_artifact_comments;

----------------------------------------------------------------------------------------------
-- 3a. Per-transaction claim for deferred recomputes.
----------------------------------------------------------------------------------------------
-- Returns true the first time a key is claimed in the current transaction, false afterwards.
-- Deferred constraint triggers fire once per changed ROW at commit; claiming on the group or
-- assignment id turns "one recompute pass per row" into "one per group / assignment". Every
-- deferred event has fired by the time the claim is consulted for its key (they all run at
-- commit, after the last write), so skipping a repeat never skips newer data. The exception is a
-- caller that runs SET CONSTRAINTS ... IMMEDIATE mid-transaction and then changes the same group
-- again; nothing in the codebase does.
CREATE OR REPLACE FUNCTION public._deferred_recompute_claim(p_key text)
RETURNS boolean
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_done text := coalesce(current_setting('pawtograder.deferred_recompute_claims', true), '');
BEGIN
  IF position(',' || p_key || ',' IN v_done) > 0 THEN
    RETURN false;
  END IF;
  PERFORM set_config(
    'pawtograder.deferred_recompute_claims',
    CASE WHEN v_done = '' THEN ',' ELSE v_done END || p_key || ',',
    true
  );
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public._deferred_recompute_claim(text) FROM PUBLIC, anon, authenticated;

----------------------------------------------------------------------------------------------
-- 3b. Group membership: the grade targets of every submission of the group change.
----------------------------------------------------------------------------------------------
-- A student joining or leaving a group after grading kept the old per_student_grading_totals (in
-- every review round of the group's submissions, not only the grading review):
-- a new member had no line (the gradebook then fell back to the group-wide total_score) and a
-- departed one kept theirs.
--
-- The recompute's UPDATE enqueues gradebook rows through
-- submission_review_recalculate_dependent_columns_statement, which finds a group's students by
-- joining the CURRENT assignment_groups_members. A departed student is no longer there, so their
-- gradebook row kept the group's grade although the review map dropped their line. So this
-- trigger also enqueues the gradebook rows of OLD.profile_id (on delete or move) and
-- NEW.profile_id (on insert or move) on the assignment's gradebook columns directly.
CREATE OR REPLACE FUNCTION public._recompute_grading_reviews_after_group_membership_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_group_id bigint;
  r record;
  v_member record;
  v_review_ids bigint[];
BEGIN
  FOR v_group_id IN
    SELECT DISTINCT g FROM unnest(ARRAY[
      CASE WHEN TG_OP <> 'INSERT' THEN OLD.assignment_group_id END,
      CASE WHEN TG_OP <> 'DELETE' THEN NEW.assignment_group_id END
    ]) AS g
    WHERE g IS NOT NULL
  LOOP
    CONTINUE WHEN NOT public._deferred_recompute_claim('group:' || v_group_id);
    -- Every review of the group's submissions, not only submissions.grading_review_id: the
    -- recompute writes per-student totals in every round (code walks included), and each of them
    -- reads the grade targets.
    SELECT coalesce(array_agg(sr.id ORDER BY sr.id), '{}') INTO v_review_ids
    FROM public.submissions s
    INNER JOIN public.submission_reviews sr ON sr.submission_id = s.id
    WHERE s.assignment_group_id = v_group_id;
    -- Lock the review rows (in id order) before any recompute takes its advisory lock:
    -- lock_submission_review_for_comment takes the row lock first and the comment trigger then
    -- asks for the advisory lock, so taking them in the other order here could deadlock.
    PERFORM 1 FROM public.submission_reviews WHERE id = ANY(v_review_ids) ORDER BY id FOR UPDATE;
    FOR r IN SELECT unnest(v_review_ids) AS id
    LOOP
      PERFORM public._submission_review_recompute_scores(r.id);
    END LOOP;
  END LOOP;

  -- Gradebook rows of the students whose membership changed. The departing student's row is the
  -- one the review UPDATE above cannot reach; the joining student's is enqueued here too, so it
  -- does not depend on the review map changing (a rubric without split parts has none).
  FOR v_member IN
    SELECT DISTINCT m.profile_id, m.assignment_id
    FROM (
      SELECT OLD.profile_id AS profile_id, OLD.assignment_id AS assignment_id
      WHERE TG_OP = 'DELETE'
         OR (TG_OP = 'UPDATE' AND (OLD.profile_id IS DISTINCT FROM NEW.profile_id
                                   OR OLD.assignment_group_id IS DISTINCT FROM NEW.assignment_group_id
                                   OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id))
      UNION ALL
      SELECT NEW.profile_id, NEW.assignment_id
      WHERE TG_OP = 'INSERT'
         OR (TG_OP = 'UPDATE' AND (OLD.profile_id IS DISTINCT FROM NEW.profile_id
                                   OR OLD.assignment_group_id IS DISTINCT FROM NEW.assignment_group_id
                                   OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id))
    ) m
    WHERE m.profile_id IS NOT NULL AND m.assignment_id IS NOT NULL
  LOOP
    CONTINUE WHEN NOT public._deferred_recompute_claim(
      'group_member_gradebook:' || v_member.assignment_id || ':' || v_member.profile_id
    );
    FOR r IN
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_columns gc
      INNER JOIN public.gradebook_column_students gcs
        ON gcs.gradebook_column_id = gc.id AND gcs.student_id = v_member.profile_id
      WHERE gc.dependencies->'assignments' @> to_jsonb(ARRAY[v_member.assignment_id]::bigint[])
    LOOP
      PERFORM public.enqueue_gradebook_row_recalculation(
        r.class_id, r.gradebook_id, r.student_id, r.is_private, 'group_membership_change', NULL
      );
    END LOOP;
  END LOOP;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public._recompute_grading_reviews_after_group_membership_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assignment_groups_members_recompute_grading_reviews ON public.assignment_groups_members;
CREATE CONSTRAINT TRIGGER assignment_groups_members_recompute_grading_reviews
  AFTER INSERT OR UPDATE OR DELETE ON public.assignment_groups_members
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public._recompute_grading_reviews_after_group_membership_change();

----------------------------------------------------------------------------------------------
-- 3b'. Completion and release: recompute before the score is final.
----------------------------------------------------------------------------------------------
-- submissions_after_insert_hook creates a review with total_score = 0 and no per-student lines.
-- On a hand-graded submission whose criteria are all deduct-from-total, a grader can complete and
-- release the review without writing a comment, tweak or part assignment, so no recompute ever
-- ran and the student was released 0 instead of full credit. Recomputing when the review becomes
-- completed or released stores the real scores before anyone reads them as final. The recompute's
-- own UPDATE sets only score columns, so it cannot fire this trigger again (UPDATE OF fires on the
-- statement's column list, and the WHEN clause compares completed_at / released, which it leaves
-- alone). It calls _submission_review_recompute_scores directly instead of
-- submissionreviewrecompute, whose pg_trigger_depth() guard would skip a completion or release
-- that arrives from another trigger (review assignment completion, release cascade).
--
-- Two kinds of review are recomputed:
--   * Every review of a split rubric (an individual-grading or assign-to-student part): those are
--     the reviews whose per-student lines the gradebook and the grading headline read.
--   * An untouched review of a standard rubric that has a deduct-from-total criterion: total_score
--     is still 0, the statement did not change it, and the review has no live rubric-linked
--     comment. Only a comment with a rubric_check_id makes submissionreviewrecompute compute the
--     score, so a free-form comment or file annotation does not count as evidence that the 0 is
--     real. The rubric editor suggests switching individual-grading parts on an individual
--     assignment to Standard, so a standard rubric must award the same full credit the split one
--     does.
-- Any other standard review keeps its old behavior: several test fixtures and seeders complete or
-- release a review and write total_score in the same UPDATE, and a recompute would overwrite it.
-- The standard-rubric conditions keep those writes intact: a statement that changes total_score is
-- never recomputed, and every fixture that writes a 0 does so on additive-only rubrics, where the
-- untouched score is 0 anyway.
CREATE OR REPLACE FUNCTION public._recompute_submission_review_on_complete_or_release()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.rubric_parts rp
    WHERE rp.rubric_id = NEW.rubric_id
      AND (rp.is_individual_grading OR rp.is_assign_to_student)
  ) THEN
    PERFORM public._submission_review_recompute_scores(NEW.id);
  ELSIF NEW.total_score IS NOT DISTINCT FROM OLD.total_score
    AND coalesce(NEW.total_score, 0) = 0
    AND EXISTS (
      SELECT 1 FROM public.rubric_criteria c
      WHERE c.rubric_id = NEW.rubric_id
        AND NOT c.is_additive
        AND NOT coalesce(c.is_deduction_only, false)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.submission_comments sc
      WHERE sc.submission_review_id = NEW.id AND sc.deleted_at IS NULL
        AND sc.rubric_check_id IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = NEW.id AND sfc.deleted_at IS NULL
        AND sfc.rubric_check_id IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = NEW.id AND sac.deleted_at IS NULL
        AND sac.rubric_check_id IS NOT NULL
    )
  THEN
    PERFORM public._submission_review_recompute_scores(NEW.id);
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public._recompute_submission_review_on_complete_or_release() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS submission_reviews_recompute_on_complete_or_release ON public.submission_reviews;
CREATE TRIGGER submission_reviews_recompute_on_complete_or_release
  AFTER UPDATE OF completed_at, released ON public.submission_reviews
  FOR EACH ROW
  WHEN (
    (OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL)
    OR (NOT coalesce(OLD.released, false) AND coalesce(NEW.released, false))
  )
  EXECUTE FUNCTION public._recompute_submission_review_on_complete_or_release();

COMMENT ON TRIGGER submission_reviews_recompute_on_complete_or_release ON public.submission_reviews IS
  'Recompute the scores of a review when it becomes completed or released, so a review nobody wrote to (only uncommented deduct-from-total criteria) stores full credit instead of the insert hook''s 0. Covers every split-rubric review, and a standard-rubric review whose total_score is 0, unchanged by the statement, with a deduct-from-total criterion and no live rubric-linked comment.';

----------------------------------------------------------------------------------------------
-- 3c. assignments.total_points: the cap of every capped grading review on the assignment.
----------------------------------------------------------------------------------------------
-- exam_sync_rubric_from_questions rewrites total_points while a draft exam is edited, and
-- instructors change it on the assignment form; reviews already capped at the old value kept it.
CREATE OR REPLACE FUNCTION public._recompute_capped_reviews_after_assignment_total_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  r record;
  v_review_ids bigint[];
BEGIN
  IF NOT public._deferred_recompute_claim('assignment_total:' || NEW.id) THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(array_agg(sr.id ORDER BY sr.id), '{}') INTO v_review_ids
  FROM public.submissions s
  INNER JOIN public.submission_reviews sr ON sr.submission_id = s.id
  INNER JOIN public.rubrics rb ON rb.id = sr.rubric_id
  WHERE s.assignment_id = NEW.id
    AND rb.cap_score_to_assignment_points = true;
  -- Row locks before the recompute's advisory locks, as in the membership trigger above.
  PERFORM 1 FROM public.submission_reviews WHERE id = ANY(v_review_ids) ORDER BY id FOR UPDATE;
  FOR r IN SELECT unnest(v_review_ids) AS id
  LOOP
    PERFORM public._submission_review_recompute_scores(r.id);
  END LOOP;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public._recompute_capped_reviews_after_assignment_total_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assignments_total_points_recompute_capped_reviews ON public.assignments;
CREATE CONSTRAINT TRIGGER assignments_total_points_recompute_capped_reviews
  AFTER UPDATE OF total_points ON public.assignments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.total_points IS DISTINCT FROM NEW.total_points)
  EXECUTE FUNCTION public._recompute_capped_reviews_after_assignment_total_change();

----------------------------------------------------------------------------------------------
-- 3d. Exam/quiz rubric sync recomputes when it changes a scoring input.
----------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.exam_sync_rubric_from_questions(p_exam_id bigint, p_rubric_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_class_id bigint;
  v_assignment_id bigint;
  r1 record;  -- level 1 (part)
  r2 record;  -- level 2 (criteria)
  r3 record;  -- level 3 (check)
  v_part_id bigint;
  v_crit_id bigint;
  v_check_count integer;
  v_check_points numeric;
  v_l2_count integer;
  v_l3_count integer;
  v_delivery text;
  v_in_app boolean;
  v_scoring_before text;
  v_scoring_after text;
  r_review record;
  v_review_ids bigint[];
begin
  select class_id, assignment_id, delivery_mode into v_class_id, v_assignment_id, v_delivery
    from public.exams where id = p_exam_id;
  -- Only an IN-APP quiz is auto-scored: quiz_autograde is reachable only from quiz_submit,
  -- which rejects anything that is not delivery_mode 'in_app'. A paper exam has no autograder
  -- at all, so its objective questions must still get a manual check to grade against.
  v_in_app := coalesce(v_delivery, 'paper') = 'in_app';
  if v_class_id is null then
    raise exception 'Exam % not found', p_exam_id;
  end if;
  if auth.uid() is not null and not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid() and up.class_id = v_class_id and up.role = 'instructor'
  ) then
    raise exception 'Access denied: instructors only';
  end if;

  -- The instructor check above is scoped to the EXAM's class, but every write below targets
  -- p_rubric_id, which until now was unvalidated. A caller authorized for this exam could pass
  -- any enumerable rubric id and have this security-definer function insert parts/criteria/checks
  -- into another class's rubric (stamped with this class's ids); score recomputation joins
  -- components by rubric_id, so that would alter grades in a class the caller cannot access.
  if not exists (
    select 1 from public.rubrics r
    where r.id = p_rubric_id
      and r.class_id = v_class_id
      and r.assignment_id = v_assignment_id
  ) then
    raise exception 'Rubric % does not belong to assignment %', p_rubric_id, v_assignment_id;
  end if;

  -- Fingerprint every input of the score sums before syncing; see the recompute at the end.
  select md5(coalesce(string_agg(
      concat_ws(':', c.id, c.total_points, c.is_additive, c.is_deduction_only, c.rubric_part_id,
                rp.is_individual_grading, rp.is_assign_to_student,
                (select count(*) from public.rubric_checks ch where ch.rubric_criteria_id = c.id)),
      ',' order by c.id), ''))
    from public.rubric_criteria c
    left join public.rubric_parts rp on rp.id = c.rubric_part_id
    where c.rubric_id = p_rubric_id
    into v_scoring_before;

  -- RECONCILE FIRST, then build. All of this used to run after the loop below, which was an
  -- ordering bug: the loop computes each rubric_criteria.total_points by summing the checks that
  -- exist at that moment, so a stale point value, an orphan, or a check that should have been
  -- deleted was still counted -- e.g. changing a draft question from 5 to 10 left the criterion
  -- total at 5 while the check itself became 10, and grading then capped the 10-point check at
  -- the criterion's 5. Reconciling up front means the totals are derived from the correct set.
  -- Refresh generated check points from the question while the assignment is still a DRAFT.
  -- Checks are INSERT-ONLY so a grader's edits survive a re-sync, but that also meant changing a
  -- draft question's points never reached rubric_checks.points: the criterion total summed stale
  -- checks, so manual grading used the old maximum while quiz autograding used the new value.
  -- Gating on "no submissions yet" keeps both properties -- a draft stays consistent, and once
  -- grading can have happened the grader's numbers are left alone. Only rows with an
  -- exam_question_id are touched, so user-authored checks are never rewritten.
  -- #1284: lock the assignment first, the same way exam_upsert_questions_and_regions does. A
  -- submission insert takes FOR KEY SHARE on this row through its foreign key, so one can't commit
  -- between the check below and the writes inside it.
  perform 1 from public.assignments where id = v_assignment_id for update;
  -- exam_create can switch the delivery mode under this same lock, so read it again now that we hold it.
  select delivery_mode into v_delivery from public.exams where id = p_exam_id;
  v_in_app := coalesce(v_delivery, 'paper') = 'in_app';
  if not exists (select 1 from public.submissions where assignment_id = v_assignment_id) then
    update public.rubric_checks c
      set points = coalesce(q.points, 0)
      from public.exam_questions q
      where c.rubric_id = p_rubric_id
        and q.id = c.exam_question_id
        and q.exam_id = p_exam_id
        and c.points is distinct from coalesce(q.points, 0);

    -- #1284: keep the assignment's max points at the exam total, under the same "no submissions" gate.
    -- See the header for why quizzes and non-grading rubrics are skipped.
    if not v_in_app
      and p_rubric_id = (select a.grading_rubric_id from public.assignments a where a.id = v_assignment_id)
    then
      update public.assignments a
        set total_points = t.total
        from (
          select coalesce(sum(coalesce(q.points, 0)), 0) as total
          from public.exam_questions q
          where q.exam_id = p_exam_id
            and not exists (select 1 from public.exam_questions ch where ch.parent_id = q.id)
        ) t
        where a.id = v_assignment_id
          and a.total_points is distinct from t.total;
    end if;
  end if;

  -- Drop generated LEAF rows for questions that have since GAINED children. The leaf branches
  -- above simply stop treating such a question as a leaf; the criterion/check generated for it
  -- while it WAS a leaf survived, because on delete cascade only removes rows whose question no
  -- longer exists. Its old hidden points were then awardable alongside the new child checks.
  delete from public.rubric_checks c
  using public.exam_questions q
  where c.rubric_id = p_rubric_id
    and q.id = c.exam_question_id
    and q.exam_id = p_exam_id
    and exists (select 1 from public.exam_questions ch where ch.parent_id = q.id);
  delete from public.rubric_criteria cr
  using public.exam_questions q
  where cr.rubric_id = p_rubric_id
    and q.id = cr.exam_question_id
    and q.exam_id = p_exam_id
    and q.level = 1
    and exists (select 1 from public.exam_questions ch where ch.parent_id = q.id);

  -- Drop generated checks whose question has BECOME auto-scored. The skip-on-insert predicates
  -- above only stop a NEW manual check being created; a free-text leaf that was synced once and
  -- later given an objective type plus an answer key kept its existing check, which
  -- stays because the question still exists -- so the recompute could
  -- sum that manual check on top of quiz_autograde's score for the same question.
  if v_in_app then
    delete from public.rubric_checks c
    using public.exam_questions q
    where c.rubric_id = p_rubric_id
      and q.id = c.exam_question_id
      and q.exam_id = p_exam_id
      and q.answer_type in ('multiple_choice','true_false','numeric')
      and q.correct_answer is not null;
  end if;

  -- level 1 -> rubric_parts
  for r1 in select * from public.exam_questions where exam_id = p_exam_id and level = 1 order by ordinal loop
    select id into v_part_id from public.rubric_parts
      where rubric_id = p_rubric_id and exam_question_id = r1.id limit 1;
    if v_part_id is null then
      insert into public.rubric_parts (class_id, assignment_id, rubric_id, name, description, ordinal, exam_question_id)
      values (v_class_id, v_assignment_id, p_rubric_id, coalesce(r1.label, 'Part'), r1.prompt, r1.ordinal,
              r1.id)
      returning id into v_part_id;
    else
      update public.rubric_parts set name = coalesce(r1.label, name), description = r1.prompt, ordinal = r1.ordinal
        where id = v_part_id;
    end if;

    -- A level-1 question with no children is a LEAF, which the flat one-question-per-prompt
    -- quiz the builder permits consists entirely of. Mapping strictly by level left such a
    -- question with a rubric part and nothing else: no criterion to carry its points and no
    -- check to award them, so its points and answer key were ungradeable. Promote the leaf to
    -- its own criterion + check under its part.
    select count(*) into v_l2_count from public.exam_questions
      where exam_id = p_exam_id and level = 2 and parent_id = r1.id;
    if v_l2_count = 0 then
      select id into v_crit_id from public.rubric_criteria
        where rubric_id = p_rubric_id and exam_question_id = r1.id limit 1;
      if v_crit_id is null then
        insert into public.rubric_criteria
          (class_id, assignment_id, rubric_id, rubric_part_id, name, description, total_points, is_additive, ordinal, exam_question_id)
        values (v_class_id, v_assignment_id, p_rubric_id, v_part_id, coalesce(r1.label, 'Criteria'), r1.prompt,
                coalesce(r1.points, 0), true, r1.ordinal, r1.id)
        returning id into v_crit_id;
      else
        update public.rubric_criteria set rubric_part_id = v_part_id, name = coalesce(r1.label, name),
          description = r1.prompt, ordinal = r1.ordinal
          where id = v_crit_id;
      end if;
      -- INSERT-ONLY, matching the level-3 checks below: never overwrite a grader's edits.
      -- Skipped entirely for an auto-scored leaf: quiz_autograde already awards that question
      -- through grader_result_tests, and _submission_review_recompute_scores sums both channels
      -- -- so a grader ticking the manual check would count the points TWICE (or consume the
      -- assignment cap and displace points earned on hand-graded answers).
      if not (v_in_app and r1.answer_type in ('multiple_choice','true_false','numeric') and r1.correct_answer is not null)
         and not exists (
        select 1 from public.rubric_checks
        where rubric_criteria_id = v_crit_id and exam_question_id = r1.id
      ) then
        insert into public.rubric_checks
          (class_id, assignment_id, rubric_id, rubric_criteria_id, name, description, ordinal, points, is_annotation, is_comment_required, exam_question_id)
        values (v_class_id, v_assignment_id, p_rubric_id, v_crit_id, coalesce(r1.label, 'Check'), r1.prompt, r1.ordinal,
                coalesce(r1.points, 0), false, false, r1.id);
      end if;
      select count(*), coalesce(sum(points), 0)
        into v_check_count, v_check_points
        from public.rubric_checks
        where rubric_criteria_id = v_crit_id;
      if v_check_count > 0 then
        update public.rubric_criteria set total_points = v_check_points where id = v_crit_id;
      end if;
    end if;

    -- level 2 -> rubric_criteria (children of r1)
    for r2 in select * from public.exam_questions
              where exam_id = p_exam_id and level = 2 and parent_id = r1.id order by ordinal loop
      select id into v_crit_id from public.rubric_criteria
        where rubric_id = p_rubric_id and exam_question_id = r2.id limit 1;
      if v_crit_id is null then
        insert into public.rubric_criteria
          (class_id, assignment_id, rubric_id, rubric_part_id, name, description, total_points, is_additive, ordinal, exam_question_id)
        values (v_class_id, v_assignment_id, p_rubric_id, v_part_id, coalesce(r2.label,'Criteria'), r2.prompt,
                coalesce(r2.points, 0), true, r2.ordinal, r2.id)
        returning id into v_crit_id;
      else
        update public.rubric_criteria set rubric_part_id = v_part_id, name = coalesce(r2.label, name),
          description = r2.prompt, total_points = coalesce(r2.points, total_points), ordinal = r2.ordinal
          where id = v_crit_id;
      end if;

      -- level 3 -> rubric_checks (children of r2). Intentionally INSERT-ONLY (unlike parts
      -- and criteria above, which upsert): once a check exists we never overwrite it, so a
      -- grader's manual edits to a generated check survive re-syncing the exam structure.
      select count(*) into v_l3_count from public.exam_questions
        where exam_id = p_exam_id and level = 3 and parent_id = r2.id;
      -- Same reasoning one level down: an additive criterion with no checks has nothing to add,
      -- so a two-level tree's level-2 leaves need a check of their own.
      if v_l3_count = 0 then
        -- Same auto-scored exclusion as the level-1 leaf above.
        if not (v_in_app and r2.answer_type in ('multiple_choice','true_false','numeric') and r2.correct_answer is not null)
           and not exists (
          select 1 from public.rubric_checks
          where rubric_criteria_id = v_crit_id and exam_question_id = r2.id
        ) then
          insert into public.rubric_checks
            (class_id, assignment_id, rubric_id, rubric_criteria_id, name, description, ordinal, points, is_annotation, is_comment_required, exam_question_id)
          values (v_class_id, v_assignment_id, p_rubric_id, v_crit_id, coalesce(r2.label, 'Check'), r2.prompt, r2.ordinal,
                  coalesce(r2.points, 0), false, false, r2.id);
        end if;
      end if;

      for r3 in select * from public.exam_questions
                where exam_id = p_exam_id and level = 3 and parent_id = r2.id order by ordinal loop
        -- Same auto-scored exclusion as the leaf cases above.
        if not (v_in_app and r3.answer_type in ('multiple_choice','true_false','numeric') and r3.correct_answer is not null)
           and not exists (
          select 1 from public.rubric_checks
          where rubric_criteria_id = v_crit_id and exam_question_id = r3.id
        ) then
          insert into public.rubric_checks
            (class_id, assignment_id, rubric_id, rubric_criteria_id, name, description, ordinal, points, is_annotation, is_comment_required, exam_question_id)
          values (v_class_id, v_assignment_id, p_rubric_id, v_crit_id, coalesce(r3.label,'Check'), r3.prompt, r3.ordinal,
                  coalesce(r3.points, 0), false, false, r3.id);
        end if;
      end loop;

      -- Derive the criterion total from the checks that actually hang off it. A level-2 question
      -- becomes a non-leaf as soon as level-3 items exist, and the editor then hides its points
      -- control -- so r2.points stays 0 while the real points sit on the level-3 checks. Leaving
      -- the additive criterion at total_points = 0 makes _submission_review_recompute_scores cap
      -- those checks at 0, so a grader can never award them. Summing the persisted checks (rather
      -- than the exam_questions points) also keeps the total honest after a grader edits a check,
      -- which the INSERT-ONLY policy above deliberately preserves.
      select count(*), coalesce(sum(points), 0)
        into v_check_count, v_check_points
        from public.rubric_checks
        where rubric_criteria_id = v_crit_id;
      if v_check_count > 0 then
        update public.rubric_criteria set total_points = v_check_points where id = v_crit_id;
      end if;
    end loop;
  end loop;


  -- This function rewrites criterion totals, scoring modes, part membership and the check set of a
  -- rubric that may already have graded submission_reviews, but nothing recomputed them: the score
  -- triggers fire on comment and review writes only, and update_rubric_full_with_report's own
  -- recompute does not run on this path. A changed criterion total_points left every graded
  -- review's total_score and per_student_grading_totals on the old cap. Recompute only when an
  -- input actually changed, so the common re-sync that changes nothing stays cheap.
  select md5(coalesce(string_agg(
      concat_ws(':', c.id, c.total_points, c.is_additive, c.is_deduction_only, c.rubric_part_id,
                rp.is_individual_grading, rp.is_assign_to_student,
                (select count(*) from public.rubric_checks ch where ch.rubric_criteria_id = c.id)),
      ',' order by c.id), ''))
    from public.rubric_criteria c
    left join public.rubric_parts rp on rp.id = c.rubric_part_id
    where c.rubric_id = p_rubric_id
    into v_scoring_after;

  if v_scoring_after is distinct from v_scoring_before then
    select coalesce(array_agg(sr.id order by sr.id), '{}') into v_review_ids
      from public.submission_reviews sr where sr.rubric_id = p_rubric_id;
    -- Row locks before the recompute's advisory locks, as in the membership trigger (3b).
    perform 1 from public.submission_reviews where id = any(v_review_ids) order by id for update;
    for r_review in select unnest(v_review_ids) as id
    loop
      perform public._submission_review_recompute_scores(r_review.id);
    end loop;
  end if;
end;
$function$;

----------------------------------------------------------------------------------------------
-- 3e. Gradebook view: each round's score is this student's line.
----------------------------------------------------------------------------------------------
-- The gradebook view, identical to #1492 (20261211120000 on main). Same columns, names and types
-- as 20260322120000, so CREATE OR REPLACE keeps its grants and SupabaseTypes.d.ts is unchanged.
-- The only change is the score in each round's map: the student's per_student_grading_totals line
-- when the review is split, else total_score. Without it, a code walk whose parts are assigned to
-- different members gives every member the group-wide total_score, although the recompute above
-- stores each member's own line.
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

----------------------------------------------------------------------------------------------
-- 4. Backfill.
----------------------------------------------------------------------------------------------
-- Bounded for the same reason as 20260811120000: each recompute holds pg_advisory_xact_lock(id)
-- until this migration commits. The predicate is tight (278 grading reviews plus about 140
-- non-grading split reviews on prod when written; the finalized-without-lines clause was added
-- later and not counted on prod, but it only selects split-rubric grading reviews that no grader
-- wrote to), so the size is asserted rather than assumed.
-- The function's trailing UPDATE fires trigger_recalculate_dependent_columns_on_review_update,
-- which enqueues gradebook recalculation when the stored scores change.
DO $backfill$
DECLARE
  r record;
  v_total int;
  v_count int := 0;
  c_max_rows constant int := 5000;
BEGIN
  CREATE TEMP TABLE _per_student_backfill ON COMMIT DROP AS
  SELECT DISTINCT sr.id
  FROM public.submission_reviews sr
  INNER JOIN public.submissions s ON s.grading_review_id = sr.id
  WHERE (
      s.assignment_group_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.rubric_parts rp
        WHERE rp.rubric_id = sr.rubric_id
          AND (rp.is_individual_grading OR rp.is_assign_to_student)
      )
    )
    OR EXISTS (
      SELECT 1
      FROM public.rubric_criteria c
      INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id
      WHERE rp.rubric_id = sr.rubric_id
        AND rp.is_individual_grading
        AND NOT c.is_additive
        AND NOT coalesce(c.is_deduction_only, false)
    )
    -- A completed or released grading review of a split rubric that never got per-student lines:
    -- nobody wrote a comment, tweak or part assignment, so it still holds the insert hook's 0
    -- (for example a group submission with an additive individual part and an uncommented
    -- deduct-from-total shared part). The completion/release trigger in 3b' covers future
    -- transitions; these already transitioned and never will again.
    OR (
      (sr.completed_at IS NOT NULL OR sr.released = true)
      AND sr.per_student_grading_totals IS NULL
      AND EXISTS (
        SELECT 1 FROM public.rubric_parts rp
        WHERE rp.rubric_id = sr.rubric_id
          AND (rp.is_individual_grading OR rp.is_assign_to_student)
      )
    )
  UNION
  -- Every non-grading review (code walk, self review, meta grading) of a split rubric, including
  -- reviews of inactive submissions that can be reactivated. Same predicate as #1492's backfill
  -- (20261211120000 on main): the recompute used to write per-student totals only for grading
  -- reviews, so these have none, or lines without full credit for uncommented criteria.
  SELECT sr.id
  FROM public.submission_reviews sr
  WHERE EXISTS (
      SELECT 1 FROM public.rubric_parts rp
      WHERE rp.rubric_id = sr.rubric_id
        AND (rp.is_individual_grading OR rp.is_assign_to_student)
    )
    AND NOT EXISTS (SELECT 1 FROM public.submissions s WHERE s.grading_review_id = sr.id);

  SELECT count(*) INTO v_total FROM _per_student_backfill;
  IF v_total > c_max_rows THEN
    RAISE EXCEPTION
      'per-student totals backfill covers % reviews, over the % row ceiling. Each recompute holds an advisory lock until commit. Backfill in chunks (see 20260421130000) and re-run with the loop removed.',
      v_total, c_max_rows;
  END IF;

  -- Row locks before the recompute's advisory locks, as in the membership trigger (3b).
  PERFORM 1 FROM public.submission_reviews
  WHERE id IN (SELECT id FROM _per_student_backfill) ORDER BY id FOR UPDATE;
  FOR r IN SELECT id FROM _per_student_backfill ORDER BY id LOOP
    PERFORM public._submission_review_recompute_scores(r.id);
    v_count := v_count + 1;
  END LOOP;

  RAISE NOTICE 'per-student totals backfill: recomputed % submission_reviews', v_count;
END;
$backfill$;
