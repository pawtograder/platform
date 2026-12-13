-- Students who resubmit after grading have trouble finding their feedback. The gradebook links
-- only to the active submission (via active_submissions_for_class), and the submission page has no
-- pointer from an ungraded active submission back to an earlier graded one.
--
-- get_student_submission_feedback lists one student's submissions in a class that the gradebook
-- and submission page need to point at: the active submission for each assignment, plus every
-- submission that carries feedback released to the student. "Feedback" means either
--   * the submission's grading review is released, or
--   * a released, undeleted comment (general, file, or artifact) belongs to a review whose rubric
--     is not a self-review rubric (code walks and other non-self reviews count). The rubric is
--     inner-joined: a rubric the caller cannot read (private, or on an archived assignment) gives
--     no review_round to check, so its comments do not count. That can miss a comment on a hidden
--     non-self rubric, but never shows a self-review as feedback. The assignment's
--     self_review_rubric_id is checked too, as a second guard.
--
-- Grading-review score fields come back only when that review is released, so an instructor who
-- calls this for a student sees exactly what the student would see. The function is SECURITY
-- INVOKER: a student calling it for another student gets nothing back, because submissions RLS
-- hides those rows.
--
-- p_assignment_group_id adds that group's submissions. The submission page passes it because a
-- group submission's profile_id can be NULL, so it may have no single student to ask about. A
-- student viewing their group submission passes both: the group, and themselves, so individual
-- submissions they made before joining the group are listed too. Individual submissions match only
-- p_student_profile_id, so another member's individual submissions never come back.
CREATE OR REPLACE FUNCTION public.get_student_submission_feedback(
  p_class_id bigint,
  p_student_profile_id uuid DEFAULT NULL,
  p_assignment_id bigint DEFAULT NULL,
  p_assignment_group_id bigint DEFAULT NULL
)
RETURNS TABLE (
  submission_id bigint,
  assignment_id bigint,
  assignment_group_id bigint,
  ordinal integer,
  is_active boolean,
  created_at timestamptz,
  grading_review_released boolean,
  grading_released_at timestamptz,
  grading_total_score numeric,
  grading_per_student_grading_totals jsonb,
  grading_individual_scores jsonb,
  has_released_feedback boolean,
  assignment_total_points numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH student_groups AS (
    SELECT agm.assignment_group_id
    FROM public.assignment_groups_members agm
    WHERE agm.profile_id = p_student_profile_id
      AND agm.class_id = p_class_id
  ),
  subs AS (
    SELECT s.*, a.self_review_rubric_id, a.total_points
    FROM public.submissions s
    LEFT JOIN public.assignments a ON a.id = s.assignment_id
    WHERE s.class_id = p_class_id
      AND (p_assignment_id IS NULL OR s.assignment_id = p_assignment_id)
      AND (
        (s.assignment_group_id IS NULL AND s.profile_id = p_student_profile_id)
        OR s.assignment_group_id IN (SELECT sg.assignment_group_id FROM student_groups sg)
        OR (p_assignment_group_id IS NOT NULL AND s.assignment_group_id = p_assignment_group_id)
      )
  ),
  scored AS (
    SELECT
      s.id,
      s.assignment_id,
      s.assignment_group_id,
      s.ordinal,
      s.is_active,
      s.created_at,
      s.released,
      s.total_points,
      gr.released AS gr_released,
      gr.total_score,
      gr.per_student_grading_totals,
      gr.individual_scores,
      (
        COALESCE(gr.released, false)
        OR EXISTS (
          SELECT 1
          FROM public.submission_comments c
          JOIN public.submission_reviews r ON r.id = c.submission_review_id
          JOIN public.rubrics ru ON ru.id = r.rubric_id
          WHERE c.submission_id = s.id
            AND c.released
            AND c.deleted_at IS NULL
            AND ru.review_round IS DISTINCT FROM 'self-review'
            AND r.rubric_id IS DISTINCT FROM s.self_review_rubric_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.submission_file_comments c
          JOIN public.submission_reviews r ON r.id = c.submission_review_id
          JOIN public.rubrics ru ON ru.id = r.rubric_id
          WHERE c.submission_id = s.id
            AND c.released
            AND c.deleted_at IS NULL
            AND ru.review_round IS DISTINCT FROM 'self-review'
            AND r.rubric_id IS DISTINCT FROM s.self_review_rubric_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.submission_artifact_comments c
          JOIN public.submission_reviews r ON r.id = c.submission_review_id
          JOIN public.rubrics ru ON ru.id = r.rubric_id
          WHERE c.submission_id = s.id
            AND c.released
            AND c.deleted_at IS NULL
            AND ru.review_round IS DISTINCT FROM 'self-review'
            AND r.rubric_id IS DISTINCT FROM s.self_review_rubric_id
        )
      ) AS has_feedback
    FROM subs s
    LEFT JOIN public.submission_reviews gr ON gr.id = s.grading_review_id
  )
  SELECT
    sc.id,
    sc.assignment_id,
    sc.assignment_group_id,
    sc.ordinal,
    sc.is_active,
    sc.created_at,
    COALESCE(sc.gr_released, false),
    CASE WHEN sc.gr_released THEN sc.released END,
    CASE WHEN sc.gr_released THEN sc.total_score END,
    CASE WHEN sc.gr_released THEN sc.per_student_grading_totals END,
    CASE WHEN sc.gr_released THEN sc.individual_scores END,
    sc.has_feedback,
    sc.total_points
  FROM scored sc
  WHERE sc.is_active OR sc.has_feedback
  -- Newest first by creation time, not ordinal: individual and group submissions keep separate
  -- ordinal counters, so a student who joins a group restarts at #1.
  ORDER BY sc.assignment_id, sc.created_at DESC, sc.id DESC;
$$;

COMMENT ON FUNCTION public.get_student_submission_feedback(bigint, uuid, bigint, bigint) IS
  'One student''s active submissions plus every submission with feedback released to them (released grading review, or released comments on a non-self-review review). SECURITY INVOKER; grading score fields are NULL unless the grading review is released.';

REVOKE ALL ON FUNCTION public.get_student_submission_feedback(bigint, uuid, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_student_submission_feedback(bigint, uuid, bigint, bigint) TO authenticated, service_role;
