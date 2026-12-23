-- #524: the gradebook header shows whether students can see the assignment grades a calculated
-- column reads.
--
-- An assignment column (score_expression assignments("hw-1")) has no release flag of its own: a
-- student sees a review round's score once their latest review in that round is released. Staff
-- load only private gradebook rows, so the page can't tell a released assignment from an
-- unreleased one. This returns, per assignment and review round, how many students have a review
-- in that round on their active submission, and how many of those reviews are released.
--
-- It counts the way submissions_with_reviews_by_round_for_assignment (the view the recalculation
-- reads) resolves scores: one entry per enrolled student (role student, not disabled; every member
-- of a group submission), the latest review per round (completed_at, then id). Staff test
-- submissions and dropped students are not counted.
--
-- SECURITY INVOKER: the caller's RLS on submissions, submission_reviews and user_roles decides
-- what is counted. Staff see the whole class; a student calling it only counts their own
-- submissions, which tells them nothing they can't already read.

CREATE OR REPLACE FUNCTION public.gradebook_assignment_release_summary(p_class_id bigint)
RETURNS TABLE (assignment_id bigint, review_round text, graded_count integer, released_count integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH student_submissions AS (
    SELECT s.assignment_id, s.id AS submission_id, ur.private_profile_id
    FROM public.submissions s
    JOIN public.user_roles ur
      ON ur.class_id = s.class_id
     AND ur.role = 'student'::public.app_role
     AND ur.disabled = false
     AND ur.private_profile_id = s.profile_id
    WHERE s.class_id = p_class_id
      AND s.is_active
      AND s.assignment_group_id IS NULL
    UNION ALL
    SELECT s.assignment_id, s.id AS submission_id, agm.profile_id AS private_profile_id
    FROM public.submissions s
    JOIN public.assignment_groups_members agm
      ON agm.assignment_id = s.assignment_id
     AND agm.assignment_group_id = s.assignment_group_id
    JOIN public.user_roles ur
      ON ur.class_id = s.class_id
     AND ur.role = 'student'::public.app_role
     AND ur.disabled = false
     AND ur.private_profile_id = agm.profile_id
    WHERE s.class_id = p_class_id
      AND s.is_active
      AND s.assignment_group_id IS NOT NULL
  ),
  latest_review AS (
    SELECT DISTINCT ON (ss.submission_id, ss.private_profile_id, r.review_round)
      ss.assignment_id,
      r.review_round,
      sr.released
    FROM student_submissions ss
    JOIN public.submission_reviews sr ON sr.submission_id = ss.submission_id
    JOIN public.rubrics r ON r.id = sr.rubric_id
    WHERE r.review_round IS NOT NULL
    ORDER BY ss.submission_id, ss.private_profile_id, r.review_round, sr.completed_at DESC NULLS LAST, sr.id DESC
  )
  SELECT lr.assignment_id,
         lr.review_round::text AS review_round,
         count(*)::integer AS graded_count,
         count(*) FILTER (WHERE lr.released)::integer AS released_count
  FROM latest_review lr
  GROUP BY lr.assignment_id, lr.review_round;
$$;

REVOKE ALL ON FUNCTION public.gradebook_assignment_release_summary(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gradebook_assignment_release_summary(bigint) TO authenticated, service_role;

COMMENT ON FUNCTION public.gradebook_assignment_release_summary(bigint) IS
'Per assignment and review round in the class: enrolled students (role student, not disabled) with a review in that round on their active submission (graded_count), and how many of those latest reviews are released (released_count). Matches submissions_with_reviews_by_round_for_assignment. The gradebook header uses it to show whether students see a calculated column''s assignment inputs (#524). SECURITY INVOKER, so RLS decides what is counted.';
