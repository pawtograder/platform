-- #524: the gradebook header shows whether students can see an assignment column's grades.
--
-- An assignment column (score_expression assignments("hw-1")) has no release flag of its own: a
-- student sees the grading-review score once that submission's grading review is released. Staff
-- load only private gradebook rows, so the page can't tell a released assignment from an
-- unreleased one. This returns, per assignment in the class, how many active submissions have a
-- grading review and how many of those reviews are released.
--
-- SECURITY INVOKER: the caller's RLS on submissions and submission_reviews decides what is
-- counted. Staff see the whole class; a student calling it only counts their own submissions,
-- which tells them nothing they can't already read.

CREATE OR REPLACE FUNCTION public.gradebook_assignment_release_summary(p_class_id bigint)
RETURNS TABLE (assignment_id bigint, graded_count integer, released_count integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT s.assignment_id,
         count(*)::integer AS graded_count,
         count(*) FILTER (WHERE sr.released)::integer AS released_count
  FROM public.submissions s
  JOIN public.submission_reviews sr ON sr.id = s.grading_review_id
  WHERE s.class_id = p_class_id
    AND s.is_active
  GROUP BY s.assignment_id;
$$;

REVOKE ALL ON FUNCTION public.gradebook_assignment_release_summary(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gradebook_assignment_release_summary(bigint) TO authenticated, service_role;

COMMENT ON FUNCTION public.gradebook_assignment_release_summary(bigint) IS
'Per assignment in the class: active submissions with a grading review (graded_count) and how many of those reviews are released (released_count). The gradebook header uses it to show whether students see an assignment column (#524). SECURITY INVOKER, so RLS decides what is counted.';
