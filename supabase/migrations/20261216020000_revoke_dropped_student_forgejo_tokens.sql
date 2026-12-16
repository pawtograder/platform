-- D-3: Immediately revoke Forgejo workspace tokens when a student is dropped or loses repository access.
--
-- Previously, forgejo_repo_tokens_to_revoke and claim_forgejo_repo_token_revocation applied the 10-minute
-- recorded_at grace window unconditionally, which defeated kick_forgejo_reconciler_on_drop() whenever a
-- student was dropped within 10 minutes of opening a workspace. Keep the 10-minute grace window only on
-- idle-workspace expiry (14-day window), never on lost class membership / disabled user_roles / lost repo
-- access. Also tighten forgejo_repo_token_revocable so losing group membership revokes the group repo token.

CREATE OR REPLACE FUNCTION public.forgejo_repo_token_revocable(p_user_id uuid, p_repository_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT NOT EXISTS (
    SELECT 1
    FROM public.repositories r
    JOIN public.user_roles ur ON ur.class_id = r.class_id
    WHERE r.id = p_repository_id
      AND ur.user_id = p_user_id
      AND NOT ur.disabled
      AND (
        r.profile_id = ur.private_profile_id
        OR (
          r.assignment_group_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.assignment_groups_members agm
            WHERE agm.assignment_group_id = r.assignment_group_id
              AND agm.profile_id = ur.private_profile_id
          )
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.forgejo_repo_tokens_to_revoke(
  p_instance_url text,
  p_stale_minutes integer,
  p_limit integer
) RETURNS TABLE (id bigint, user_id uuid, repository_id bigint, login text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.id, t.user_id, t.repository_id, ga.login
  FROM public.forgejo_repo_tokens t
  LEFT JOIN public.git_accounts ga
    ON ga.user_id = t.user_id AND ga.provider = 'forgejo' AND ga.instance_url = t.instance_url
  WHERE t.instance_url = p_instance_url
    AND (t.revoke_claimed_at IS NULL OR t.revoke_claimed_at <= now() - make_interval(mins => p_stale_minutes))
    AND (
      -- The 10-minute mint grace applies only to idle-workspace expiry, never to dropped students
      -- or users who have lost access to the repository.
      (t.recorded_at <= now() - interval '10 minutes' AND t.recorded_at <= now() - interval '14 days')
      OR public.forgejo_repo_token_revocable(t.user_id, t.repository_id)
    )
  ORDER BY t.revoke_claimed_at ASC NULLS FIRST, t.id
  LIMIT p_limit;
$$;

CREATE OR REPLACE FUNCTION public.claim_forgejo_repo_token_revocation(
  p_id bigint,
  p_stale_minutes integer
) RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.forgejo_repo_tokens t
  SET revoke_claimed_at = now(),
      revoke_claim_id = nextval('public.forgejo_repo_token_claims')
  WHERE t.id = p_id
    AND (t.revoke_claimed_at IS NULL OR t.revoke_claimed_at <= now() - make_interval(mins => p_stale_minutes))
    AND (
      (t.recorded_at <= now() - interval '10 minutes' AND t.recorded_at <= now() - interval '14 days')
      OR public.forgejo_repo_token_revocable(t.user_id, t.repository_id)
    )
  RETURNING t.revoke_claim_id;
$$;

REVOKE ALL ON FUNCTION public.forgejo_repo_token_revocable(uuid, bigint) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.forgejo_repo_tokens_to_revoke(text, integer, integer) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_forgejo_repo_token_revocation(bigint, integer) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forgejo_repo_tokens_to_revoke(text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_forgejo_repo_token_revocation(bigint, integer) TO service_role;
