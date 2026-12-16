-- D-3: Immediately revoke Forgejo workspace tokens when a student is dropped or loses repository access,
-- while preserving two-pass tracking across the 10-minute mint grace window so an in-flight mint can
-- never be lost.
--
-- Previously, forgejo_repo_tokens_to_revoke and claim_forgejo_repo_token_revocation applied the 10-minute
-- recorded_at grace window unconditionally, which defeated kick_forgejo_reconciler_on_drop() whenever a
-- student was dropped within 10 minutes of opening a workspace. Mirroring forgejo_group_repo_revocations
-- (20261122140100), a dropped or removed student's token is now revoked immediately on the first pass
-- (setting first_revoked_at) and swept once more after the 10-minute mint grace expires before the
-- tracking row is deleted. Idle-workspace expiry (14 days) remains gated by recorded_at.

ALTER TABLE public.forgejo_repo_tokens
  ADD COLUMN IF NOT EXISTS first_revoked_at timestamptz;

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

CREATE OR REPLACE FUNCTION public.record_forgejo_repo_token(
  p_user_id uuid,
  p_repository_id bigint,
  p_instance_url text
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.forgejo_repo_tokens AS t (user_id, repository_id, instance_url)
  VALUES (p_user_id, p_repository_id, p_instance_url)
  ON CONFLICT (user_id, repository_id, instance_url)
    DO UPDATE SET recorded_at = now(), first_revoked_at = NULL, revoke_claimed_at = NULL, revoke_claim_id = NULL;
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
      -- Idle-workspace expiry (14 days, well past the 10-minute mint grace).
      (t.recorded_at <= now() - interval '10 minutes' AND t.recorded_at <= now() - interval '14 days')
      -- Dropped students / lost repo access: revoke immediately on first pass (first_revoked_at IS NULL),
      -- then sweep once more after the 10-minute mint grace to catch any concurrent in-flight mint.
      OR (
        public.forgejo_repo_token_revocable(t.user_id, t.repository_id)
        AND (t.first_revoked_at IS NULL OR t.recorded_at <= now() - interval '10 minutes')
      )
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
      OR (
        public.forgejo_repo_token_revocable(t.user_id, t.repository_id)
        AND (t.first_revoked_at IS NULL OR t.recorded_at <= now() - interval '10 minutes')
      )
    )
  RETURNING t.revoke_claim_id;
$$;

-- Called after Forgejo revoked the token(s) for this claim. A revocation past the 10-minute mint grace
-- deletes the tracking row; an earlier immediate revocation records first_revoked_at and clears the
-- claim so one more pass runs after the grace window in case a workspace-open mint was in flight.
CREATE OR REPLACE FUNCTION public.finish_forgejo_repo_token_revocation(
  p_id bigint,
  p_claim_id bigint
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.forgejo_repo_tokens t
  WHERE t.id = p_id
    AND t.revoke_claim_id = p_claim_id
    AND t.revoke_claimed_at >= t.recorded_at + interval '10 minutes';

  UPDATE public.forgejo_repo_tokens t
  SET first_revoked_at = t.revoke_claimed_at,
      revoke_claimed_at = NULL,
      revoke_claim_id = NULL
  WHERE t.id = p_id
    AND t.revoke_claim_id = p_claim_id;
END;
$$;

REVOKE ALL ON FUNCTION public.forgejo_repo_token_revocable(uuid, bigint) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_forgejo_repo_token(uuid, bigint, text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.forgejo_repo_tokens_to_revoke(text, integer, integer) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_forgejo_repo_token_revocation(bigint, integer) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_forgejo_repo_token_revocation(bigint, bigint) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_forgejo_repo_token(uuid, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.forgejo_repo_tokens_to_revoke(text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_forgejo_repo_token_revocation(bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_forgejo_repo_token_revocation(bigint, bigint) TO service_role;

-- Safety net for mixed-version deployments: if an older reconciler instance runs after this migration
-- and issues a direct DELETE during the 10-minute mint grace window, retain the tracking row and mark
-- first_revoked_at so a second sweep still runs after the grace expires.
CREATE OR REPLACE FUNCTION public.preserve_forgejo_repo_token_during_grace()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.revoke_claimed_at IS NOT NULL
     AND OLD.revoke_claimed_at < OLD.recorded_at + interval '10 minutes' THEN
    UPDATE public.forgejo_repo_tokens t
    SET first_revoked_at = OLD.revoke_claimed_at,
        revoke_claimed_at = NULL,
        revoke_claim_id = NULL
    WHERE t.id = OLD.id
      AND t.revoke_claim_id IS NOT DISTINCT FROM OLD.revoke_claim_id;
    RETURN NULL;
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.preserve_forgejo_repo_token_during_grace() FROM public, anon, authenticated;

DROP TRIGGER IF EXISTS forgejo_repo_tokens_preserve_during_grace ON public.forgejo_repo_tokens;
CREATE TRIGGER forgejo_repo_tokens_preserve_during_grace
  BEFORE DELETE ON public.forgejo_repo_tokens
  FOR EACH ROW EXECUTE FUNCTION public.preserve_forgejo_repo_token_during_grace();
