-- A Forgejo assignment keeps its grader repo on GitHub (D6, #1442), so reserving the grader no
-- longer requires a GitHub assignment. The handout branch still does: on Forgejo the handout is a
-- Forgejo repository. Setting grader_repo still locks the host through assignments_validate_git_provider.
CREATE OR REPLACE FUNCTION public.reserve_github_staff_repo( p_assignment_id bigint, p_class_id bigint, p_repository text, p_is_grader boolean,
  p_latest_template_sha text DEFAULT NULL, p_upstream_repo text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_provider text;
BEGIN
  SELECT git_provider INTO v_provider FROM public.assignments WHERE id = p_assignment_id AND class_id = p_class_id FOR UPDATE;
  IF NOT FOUND OR (NOT p_is_grader AND v_provider <> 'github') THEN
    RAISE EXCEPTION 'GitHub staff setup requires a GitHub assignment' USING ERRCODE = 'check_violation';
  END IF;
  IF p_repository IS NULL OR p_repository !~ '^[^/]+/[^/]+$' THEN
    RAISE EXCEPTION 'Staff repository must be owner/name' USING ERRCODE = 'check_violation';
  END IF;
  IF p_is_grader THEN
    UPDATE public.autograder SET grader_repo = p_repository WHERE id = p_assignment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Autograder not found'; END IF;
  ELSE
    UPDATE public.assignments SET template_repo = p_repository,
      latest_template_sha = coalesce(p_latest_template_sha, latest_template_sha),
      upstream_repo = coalesce(p_upstream_repo, upstream_repo) WHERE id = p_assignment_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_github_staff_repo(bigint, bigint, text, boolean, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_github_staff_repo(bigint, bigint, text, boolean, text, text) TO service_role;
