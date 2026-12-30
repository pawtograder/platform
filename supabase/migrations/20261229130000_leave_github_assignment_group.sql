-- Atomic GitHub group leave implementing D2 (read-only archives and emptied-group lifecycle):
--   * non-last member leaves: remove membership and enqueue sync_repo_permissions with remaining
--     confirmed student members (unchanged behavior, now serialized).
--   * last member leaves with NO submissions: delete invitations/join requests, delete repository
--     rows via delete_repository_rows, enqueue archive_repo_and_lock, and delete the group.
--   * last member leaves WITH submissions (or any concurrent NO ACTION FK that blocks dissolution):
--     keep the group and repository row intact, enqueue sync_repo_permissions with an empty list
--     so the leaver loses access, and do not archive or rename.
--
-- Mirrors leave_forgejo_assignment_group's locking order (assignments FOR SHARE, then
-- assignment_groups FOR UPDATE) so departures serialize against each other, against concurrent
-- joins (which acquire FOR KEY SHARE on assignment_groups via the membership FK), and against
-- delete_assignment_with_all_data without deadlocking.

SET LOCAL lock_timeout = '5s';

-- Document the D3 queue invariant on the SQL archive enqueue point without redefining the function body.
COMMENT ON FUNCTION public.enqueue_github_archive_repo(bigint, text, text, text, text) IS
  'Enqueues archive_repo_and_lock on async_calls (GitHub only). Invariant (D3): nothing that can rename, delete or lock a repo by name may run on a different queue from the creates for that name, unless the create path checks for it.';

CREATE OR REPLACE FUNCTION public.leave_github_assignment_group(p_membership_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_assignment_id bigint;
  v_group_id bigint;
  v_class_id bigint;
  v_course_slug text;
  v_github_org text;
  v_git_provider text;
  v_has_remaining boolean;
  v_keep_group boolean := false;
  v_usernames text[];
  v_repo record;
  v_owner text;
  v_repo_name text;
BEGIN
  SELECT m.assignment_id, m.assignment_group_id, m.class_id
    INTO v_assignment_id, v_group_id, v_class_id
  FROM public.assignment_groups_members m
  WHERE m.id = p_membership_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Take the assignment lock first, in the same order as delete_assignment_with_all_data
  -- and leave_forgejo_assignment_group.
  SELECT a.git_provider, c.slug, c.github_org
    INTO v_git_provider, v_course_slug, v_github_org
  FROM public.assignments a
  JOIN public.classes c ON c.id = a.class_id
  WHERE a.id = v_assignment_id
    AND a.class_id = v_class_id
  FOR SHARE OF a;
  IF NOT FOUND OR v_git_provider <> 'github' THEN
    RETURN false;
  END IF;

  -- Serialize departures against each other and against concurrent joins/moves into this
  -- group (which acquire FOR KEY SHARE on assignment_groups via the membership FK).
  PERFORM 1
  FROM public.assignment_groups g
  WHERE g.id = v_group_id
    AND g.assignment_id = v_assignment_id
    AND g.class_id = v_class_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  DELETE FROM public.assignment_groups_members m
  WHERE m.id = p_membership_id
    AND m.assignment_group_id = v_group_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = v_group_id
  ) INTO v_has_remaining;

  IF NOT v_has_remaining THEN
    -- Preserve empty groups that have submissions (directly or via any of their repositories),
    -- matching publish_assignment_group_changes, copy_groups_from_assignment, and moveStudent.
    IF EXISTS (
      SELECT 1
      FROM public.submissions s
      WHERE s.assignment_group_id = v_group_id
    ) OR EXISTS (
      SELECT 1
      FROM public.submissions s
      JOIN public.repositories r ON r.id = s.repository_id
      WHERE r.assignment_group_id = v_group_id
    ) THEN
      v_keep_group := true;
    ELSE
      BEGIN
        DELETE FROM public.assignment_group_invitations
        WHERE assignment_group_id = v_group_id;
        DELETE FROM public.assignment_group_join_request
        WHERE assignment_group_id = v_group_id;

        FOR v_repo IN
          SELECT r.id, r.repository, r.git_provider
          FROM public.repositories r
          WHERE r.assignment_group_id = v_group_id
        LOOP
          -- Never deletes submissions: raises 23503 if a submission raced in.
          PERFORM public.delete_repository_rows(ARRAY[v_repo.id]);

          IF v_repo.git_provider = 'github'
             AND v_repo.repository IS NOT NULL
             AND v_repo.repository <> '' THEN
            IF position('/' IN v_repo.repository) > 0 THEN
              v_owner := left(v_repo.repository, position('/' IN v_repo.repository) - 1);
              v_repo_name := substring(v_repo.repository FROM position('/' IN v_repo.repository) + 1);
            ELSE
              v_owner := v_github_org;
              v_repo_name := v_repo.repository;
            END IF;

            IF v_owner IS NOT NULL AND v_owner <> '' AND v_repo_name IS NOT NULL AND v_repo_name <> '' THEN
              -- Invariant (D3): nothing that can rename, delete or lock a repo by name may run on
              -- a different queue from the creates for that name, unless the create path checks for it.
              PERFORM public.enqueue_github_archive_repo(
                v_class_id,
                v_owner,
                v_repo_name,
                'assignment-group-leave-' || v_group_id::text,
                'github'
              );
            END IF;
          END IF;
        END LOOP;

        DELETE FROM public.assignment_groups
        WHERE id = v_group_id;
      EXCEPTION
        WHEN foreign_key_violation THEN
          -- A concurrent submission or other NO ACTION reference blocked dissolution.
          -- The subtransaction rolled back the repository delete and archive enqueue;
          -- keep the group and repo row intact and fall through to revoking access.
          v_keep_group := true;
      END;
    END IF;
  END IF;

  IF v_has_remaining OR v_keep_group THEN
    IF v_has_remaining THEN
      SELECT coalesce(array_remove(array_agg(u.github_username), null), '{}')
        INTO v_usernames
      FROM public.assignment_groups_members agm
      JOIN public.user_roles ur ON ur.private_profile_id = agm.profile_id
      JOIN public.users u ON u.user_id = ur.user_id
      WHERE agm.assignment_group_id = v_group_id
        AND ur.class_id = v_class_id
        AND ur.role = 'student'
        AND ur.disabled = false
        AND ur.github_org_confirmed = true
        AND u.github_username IS NOT NULL
        AND u.github_username <> '';
    ELSE
      v_usernames := '{}'::text[];
    END IF;

    FOR v_repo IN
      SELECT r.repository
      FROM public.repositories r
      WHERE r.assignment_group_id = v_group_id
        AND r.git_provider = 'github'
        AND r.repository IS NOT NULL
        AND r.repository <> ''
    LOOP
      IF position('/' IN v_repo.repository) > 0 THEN
        v_owner := left(v_repo.repository, position('/' IN v_repo.repository) - 1);
        v_repo_name := substring(v_repo.repository FROM position('/' IN v_repo.repository) + 1);
      ELSE
        v_owner := v_github_org;
        v_repo_name := v_repo.repository;
      END IF;

      IF v_owner IS NOT NULL AND v_owner <> '' AND v_repo_name IS NOT NULL AND v_repo_name <> '' AND v_course_slug IS NOT NULL THEN
        PERFORM public.enqueue_github_sync_repo_permissions(
          v_class_id,
          v_owner,
          v_repo_name,
          v_course_slug,
          coalesce(v_usernames, '{}'::text[]),
          'assignment-group-leave-' || v_group_id::text
        );
      END IF;
    END LOOP;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.leave_github_assignment_group(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leave_github_assignment_group(bigint) TO service_role;

COMMENT ON FUNCTION public.leave_github_assignment_group(bigint) IS
  'Atomically removes a member from a GitHub assignment group (D2): dissolves empty groups with no submissions (deleting repo rows and enqueuing archive_repo_and_lock), preserves empty groups with submissions (enqueuing sync_repo_permissions with empty list, no archive), and syncs remaining members otherwise. service_role only.';
