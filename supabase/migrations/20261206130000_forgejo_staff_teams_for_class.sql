-- #1441: a new Forgejo handout repo returned 404 for course staff until the next forgejo-reconciler pass.
--
-- assignment-create-handout-repo created the handout but left the class staff team without it; only the
-- reconciler's staff-team step granted it, up to an hour later. The function now runs that step for its own
-- class right after saving template_repo, so it needs this class's rows of forgejo_staff_teams() alone.
--
-- p_class_id limits the backlog to one class. NULL, the default, lists every class as before, so the
-- reconciler's call is unchanged. The body is the one from 20261122140500_forgejo_staff_team_recorded_identity.sql
-- with the class filter added to both arms of `teams`.
--
-- Adding a parameter makes a new function, so the two-argument one is dropped first; otherwise a call with
-- two arguments would match both.

DROP FUNCTION IF EXISTS public.forgejo_staff_teams(text, integer);

CREATE FUNCTION public.forgejo_staff_teams(p_instance_url text, p_limit integer, p_class_id bigint DEFAULT NULL)
RETURNS TABLE (
  class_id bigint,
  org text,
  team text,
  logins text[],
  repositories text[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH derived AS (
    -- Lowercase, like every Forgejo name Pawtograder stores (forgejo_repos_needed).
    SELECT c.id AS class_id,
           lower(coalesce(nullif(c.forgejo_org, ''), c.slug)) AS org,
           lower(c.slug) || '-staff' AS team
    FROM public.classes c
    WHERE (p_class_id IS NULL OR c.id = p_class_id)
      AND (EXISTS (
        SELECT 1 FROM public.repositories r
        WHERE r.class_id = c.id AND r.git_provider = 'forgejo' AND r.is_github_ready
      )
      OR EXISTS (
        SELECT 1 FROM public.assignments a
        WHERE a.class_id = c.id AND a.git_provider = 'forgejo' AND coalesce(a.template_repo, '') <> ''
      ))
  ),
  teams AS (
    SELECT t.class_id, lower(t.org) AS org, lower(t.team) AS team
    FROM public.forgejo_class_staff_teams t
    WHERE t.instance_url = p_instance_url
      AND (p_class_id IS NULL OR t.class_id = p_class_id)
    UNION ALL
    SELECT d.class_id, d.org, d.team
    FROM derived d
    WHERE NOT EXISTS (
      SELECT 1 FROM public.forgejo_class_staff_teams t
      WHERE t.class_id = d.class_id AND t.instance_url = p_instance_url AND lower(t.org) = d.org
    )
  )
  SELECT k.class_id,
         k.org,
         k.team,
         coalesce((
           SELECT array_agg(DISTINCT ga.login ORDER BY ga.login)
           FROM public.user_roles ur
           JOIN public.git_accounts ga ON ga.user_id = ur.user_id AND ga.provider = 'forgejo'
             AND ga.instance_url = p_instance_url AND ga.remote_user_id IS NOT NULL AND ga.login IS NOT NULL
           WHERE ur.class_id = k.class_id
             AND ur.role IN ('instructor', 'grader', 'admin')
             AND NOT ur.disabled
         ), '{}'),
         coalesce((
           SELECT array_agg(DISTINCT x.repository ORDER BY x.repository)
           FROM (
             SELECT lower(r.repository) AS repository
             FROM public.repositories r
             WHERE r.class_id = k.class_id AND r.git_provider = 'forgejo' AND r.is_github_ready
             UNION
             SELECT lower(a.template_repo)
             FROM public.assignments a
             WHERE a.class_id = k.class_id AND a.git_provider = 'forgejo' AND coalesce(a.template_repo, '') <> ''
           ) x
           -- A team can only hold repos in its own org.
           WHERE split_part(x.repository, '/', 1) = k.org
         ), '{}')
  FROM teams k
  -- Random, as in the other backlogs: a team that keeps failing can't hold a place every pass.
  ORDER BY random()
  LIMIT p_limit;
$$;

REVOKE ALL ON FUNCTION public.forgejo_staff_teams(text, integer, bigint) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forgejo_staff_teams(text, integer, bigint) TO service_role;
