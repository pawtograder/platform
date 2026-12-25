-- Register durable retry methods:
--   * `reconcile_sync_pr_merge`: webhook identity verification retry on transient GitHub errors.
--   * `verify_legacy_archived_group_repo`: one-shot rolling-deploy-safe verification of active
--     generation-0 group repos with completed pre-deployment archives (old workers cannot
--     mistakenly acknowledge this as an ordinary `sync_repo_permissions`).
ALTER TYPE public.github_async_method ADD VALUE IF NOT EXISTS 'reconcile_sync_pr_merge';
ALTER TYPE public.github_async_method ADD VALUE IF NOT EXISTS 'verify_legacy_archived_group_repo';
ALTER TYPE public.github_async_method ADD VALUE IF NOT EXISTS 'archive_repo_and_lock_v2';
ALTER TYPE public.github_async_method ADD VALUE IF NOT EXISTS 'create_repo_v2';

-- Track provisioning/archive incarnations on retained repository rows (e.g. group repos whose
-- last member departed via `leave_github_assignment_group`). Incrementing `archive_generation`
-- distinguishes freshly created empty groups (`archive_generation = 0`) from archived empty
-- groups (`archive_generation > 0`) and fences stale `create_repo` jobs / readiness updates
-- across leave-and-rejoin cycles.
ALTER TABLE public.repositories
  ADD COLUMN IF NOT EXISTS archive_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reprovisioning_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS permission_sync_needed_at timestamptz;

-- Route bulk repository-archival fan-outs (assignment delete and individual-repo cleanup)
-- to `async_calls_low_priority` so deleting a large assignment never starves interactive
-- student repo creation, grading, or permission syncs on `async_calls`.
--
-- Single-repo callers (e.g. group leave/rename) keep the default `async_calls` queue so
-- interactive repo-name frees remain high priority.

DROP FUNCTION IF EXISTS public.enqueue_github_archive_repo(bigint, text, text, text);
DROP FUNCTION IF EXISTS public.enqueue_github_archive_repo(bigint, text, text, text, text);
DROP FUNCTION IF EXISTS public.enqueue_github_archive_repo(bigint, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.enqueue_github_archive_repo(bigint, text, text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.enqueue_github_archive_repo(bigint, text, text, text, text, text, timestamptz, bigint);

CREATE FUNCTION public.enqueue_github_archive_repo(
  p_class_id bigint,
  p_org text,
  p_repo text,
  p_debug_id text DEFAULT NULL,
  p_git_provider text DEFAULT NULL,
  p_queue_name text DEFAULT 'async_calls',
  p_original_enqueued_at timestamptz DEFAULT NULL,
  p_expected_repo_id bigint DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
declare
  log_id bigint;
  message_id bigint;
  v_queue text := coalesce(nullif(btrim(p_queue_name), ''), 'async_calls');
  v_full_name text := case when strpos(p_repo, '/') > 0 then p_repo else p_org || '/' || p_repo end;
  v_effective_enqueued_at timestamptz := coalesce(p_original_enqueued_at, clock_timestamp());
  -- Emit the versioned method for every newly enqueued archive so pre-deployment workers during
  -- a rolling rollout cannot execute unguarded archival without the new ownership, lease, and
  -- identity checks. New workers still consume legacy `archive_repo_and_lock` messages in flight.
  v_method text := 'archive_repo_and_lock_v2';
  v_args jsonb;
begin
  if v_queue not in ('async_calls', 'async_calls_low_priority') then
    raise exception 'Invalid queue name for archive_repo_and_lock: %', v_queue
      using errcode = 'invalid_parameter_value';
  end if;
  if p_git_provider is not null and p_git_provider <> 'github' then
    return null;
  end if;
  -- Match the same owner/name that archiveRepoAndLock will use.
  -- Without a host, skip only a name that is on another host and not on GitHub.
  if p_git_provider is null
     and exists (select 1 from public.repositories where class_id = p_class_id and repository = v_full_name
                and git_provider <> 'github')
     and not exists (select 1 from public.repositories where class_id = p_class_id and repository = v_full_name
                and git_provider = 'github') then
    return null;
  end if;
  insert into public.api_gateway_calls(method, status_code, class_id, debug_id)
  values (v_method::public.github_async_method, 0, p_class_id, p_debug_id)
  returning id into log_id;
  v_args := jsonb_build_object('org', p_org, 'repo', p_repo);
  if p_expected_repo_id is not null then
    v_args := v_args || jsonb_build_object('expected_repo_id', p_expected_repo_id);
  end if;
  select pgmq_public.send(
    v_queue,
    jsonb_build_object(
      'method', v_method,
      'class_id', p_class_id,
      'debug_id', p_debug_id,
      'log_id', log_id,
      'original_enqueued_at', to_char(v_effective_enqueued_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'args', v_args
    )
  ) into message_id;
  return message_id;
end;
$$;

REVOKE ALL ON FUNCTION public.enqueue_github_archive_repo(bigint, text, text, text, text, text, timestamptz, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_github_archive_repo(bigint, text, text, text, text, text, timestamptz, bigint) TO service_role;

-- Stamp `archive_generation` and `original_enqueued_at` onto every `create_repo` envelope so
-- stale creation jobs cannot resurrect or mark ready a repository row that moved to a newer
-- archive incarnation (e.g. last-member group leave + rejoin while an older create was running).
-- Body copied from 20261020150000_assignment_git_provider.sql with those two envelope fields added.
CREATE OR REPLACE FUNCTION public.enqueue_github_create_repo(
  p_class_id bigint,
  p_org text,
  p_repo_name text,
  p_template_repo text,
  p_course_slug text,
  p_github_usernames text[],
  p_is_template_repo boolean DEFAULT false,
  p_debug_id text DEFAULT NULL,
  p_assignment_id bigint DEFAULT NULL,
  p_profile_id uuid DEFAULT NULL,
  p_assignment_group_id bigint DEFAULT NULL,
  p_latest_template_sha text DEFAULT NULL,
  p_creation_method text DEFAULT 'template',
  p_source_repo text DEFAULT NULL,
  p_branch_protection jsonb DEFAULT NULL,
  p_student_team_permission text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
declare
  log_id bigint;
  message_id bigint;
  repo_id bigint;
  v_archive_generation integer;
  v_synced_repo_sha text;
  full_repo_name text;
  v_org text;
  v_repo_name text;
  v_existing_name text;
  v_create_method text := 'create_repo';
  v_norm_target_name text;
  v_args jsonb;
  v_envelope jsonb;
begin
  -- Take the same parent lock order (`assignments FOR SHARE` -> `assignment_groups FOR SHARE`)
  -- as `leave_github_assignment_group` and `insert_github_group_repository_if_member`.
  perform 1 from public.assignments where id = p_assignment_id for share;
  if p_assignment_group_id is not null then
    perform 1 from public.assignment_groups where id = p_assignment_group_id for share;
  end if;
  v_org := btrim(coalesce(p_org, ''), ' ');
  v_repo_name := btrim(coalesce(p_repo_name, ''), ' ');
  full_repo_name := v_org || '/' || v_repo_name;
  if exists (select 1 from public.assignments where id = p_assignment_id and git_provider <> 'github')
     -- With an assignment, its provider is authoritative: a Forgejo repo with the same name is a different repo.
     or (p_assignment_id is null and exists (select 1 from public.repositories where class_id = p_class_id
                  and repository = full_repo_name and git_provider <> 'github')) then
    return null;
  end if;
  if p_assignment_id is not null then
    select id, repository, archive_generation, synced_repo_sha
      into repo_id, v_existing_name, v_archive_generation, v_synced_repo_sha
      from public.repositories
     where assignment_id = p_assignment_id and (
        (p_profile_id is not null and profile_id = p_profile_id) or
        (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id) )
     order by (repository = full_repo_name) desc, id
     limit 1;
    if repo_id is null then
      insert into public.repositories(
        profile_id, assignment_group_id, assignment_id, repository,
        class_id, synced_handout_sha, is_github_ready
      ) values (
        p_profile_id, p_assignment_group_id, p_assignment_id, full_repo_name,
        p_class_id, p_latest_template_sha, false
      ) on conflict do nothing returning id, archive_generation into repo_id, v_archive_generation;
      if repo_id is null then
        select id, repository, archive_generation
          into repo_id, v_existing_name, v_archive_generation
          from public.repositories
         where repository = full_repo_name
           and assignment_id = p_assignment_id and (
             (p_profile_id is not null and profile_id = p_profile_id) or
             (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id)
           );
        if repo_id is null then
          raise exception 'Repository name % is already used by a different assignment, student or group', full_repo_name;
        end if;
        if strpos(btrim(coalesce(v_existing_name, ''), ' '), '/') > 0 then
          v_org := btrim(split_part(btrim(v_existing_name, ' '), '/', 1), ' ');
          v_repo_name := btrim(substring(btrim(v_existing_name, ' ') from strpos(btrim(v_existing_name, ' '), '/') + 1), ' ');
        elsif btrim(coalesce(v_existing_name, ''), ' ') <> '' then
          v_repo_name := btrim(v_existing_name, ' ');
        end if;
      end if;
    else
      if p_assignment_group_id is not null
         and coalesce(v_archive_generation, 0) > 0
         and v_synced_repo_sha is null
         and not exists (
           select 1 from public.assignment_groups_members where assignment_group_id = p_assignment_group_id
         ) then
        -- The group was emptied and archived (`archive_generation > 0` with `synced_repo_sha IS
        -- NULL`) before this enqueue arrived; do not queue a create_repo for a currently archived
        -- empty group (reprovisioned empty groups with `synced_repo_sha IS NOT NULL` remain
        -- eligible for reconciliation).
        return null;
      end if;
      if strpos(btrim(coalesce(v_existing_name, ''), ' '), '/') > 0 then
        v_org := btrim(split_part(btrim(v_existing_name, ' '), '/', 1), ' ');
        v_repo_name := btrim(substring(btrim(v_existing_name, ' ') from strpos(btrim(v_existing_name, ' '), '/') + 1), ' ');
      elsif btrim(coalesce(v_existing_name, ''), ' ') <> '' then
        v_repo_name := btrim(v_existing_name, ' ');
      end if;
    end if;
  end if;
  -- Emit the versioned `create_repo_v2` method whenever this creation targets a reprovisioned
  -- incarnation (`archive_generation > 0`) OR overlaps any pending/in-flight/DLQ archive for the
  -- same repository name. Pre-deployment workers reject `create_repo_v2`, guaranteeing they can
  -- never adopt a previous incarnation's GitHub repository without enforcing the archive barrier
  -- and generation fence.
  v_norm_target_name := lower(v_org || '/' || v_repo_name);
  if coalesce(v_archive_generation, 0) > 0
     or exists (
       select 1 from pgmq.q_async_calls q
       where q.message->>'method' in ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
         and public._github_archive_msg_full_name(q.message) = v_norm_target_name
     )
     or exists (
       select 1 from pgmq.q_async_calls_low_priority q
       where q.message->>'method' in ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
         and public._github_archive_msg_full_name(q.message) = v_norm_target_name
     )
     or exists (
       select 1 from pgmq.q_async_calls_dlq q
       where q.message->>'method' in ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
         and public._github_archive_msg_full_name(q.message) = v_norm_target_name
     ) then
    v_create_method := 'create_repo_v2';
  end if;
  insert into public.api_gateway_calls(method, status_code, class_id, debug_id)
  values (v_create_method::public.github_async_method, 0, p_class_id, p_debug_id)
  returning id into log_id;
  if repo_id is not null then
    update public.repositories set last_creation_attempt_at = now() where id = repo_id;
  end if;
  v_args := jsonb_build_object(
    'org', v_org,
    'repoName', v_repo_name,
    'templateRepo', p_template_repo,
    'isTemplateRepo', p_is_template_repo,
    'courseSlug', p_course_slug,
    'githubUsernames', p_github_usernames
  );
  if p_creation_method is not null and p_creation_method <> 'template' then
    v_args := v_args || jsonb_build_object('creationMethod', p_creation_method);
  end if;
  if p_source_repo is not null then
    v_args := v_args || jsonb_build_object('sourceRepo', p_source_repo);
  end if;
  if p_branch_protection is not null then
    v_args := v_args || jsonb_build_object('branchProtection', p_branch_protection);
  end if;
  if p_student_team_permission is not null then
    v_args := v_args || jsonb_build_object('studentTeamPermission', p_student_team_permission);
  end if;
  v_envelope := jsonb_build_object(
    'method', v_create_method,
    'class_id', p_class_id,
    'debug_id', p_debug_id,
    'log_id', log_id,
    'repo_id', repo_id,
    'original_enqueued_at', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'args', v_args
  );
  if v_archive_generation is not null then
    v_envelope := v_envelope || jsonb_build_object('archive_generation', v_archive_generation);
  end if;
  select pgmq_public.send('async_calls', v_envelope) into message_id;
  return message_id;
end;
$$;

REVOKE ALL ON FUNCTION public.enqueue_github_create_repo(bigint, text, text, text, text, text[], boolean, text, bigint, uuid, bigint, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_github_create_repo(bigint, text, text, text, text, text[], boolean, text, bigint, uuid, bigint, text, text, text, jsonb, text) TO service_role;

-- Body copied verbatim from 20261223200000_regrade-late-commits-after-extension.sql, routing bulk
-- individual-repository archival jobs to `async_calls_low_priority`.
CREATE OR REPLACE FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_github_org text;
    v_repo record;
    v_org_name text;
    v_repo_name text;
    v_individual_repo_ids bigint[];
    v_submission_ids bigint[];
    v_enqueued integer := 0;
    v_deleted_repos integer := 0;
    v_repositories_skipped_unparseable integer := 0;
    v_skipped_org_mismatch integer := 0;
    v_skipped_org_mismatch_details jsonb := '[]'::jsonb;
    v_forgejo_queued integer := 0;
    v_skipped_not_in_group integer := 0;
    v_kept_message text;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF p_class_id IS NULL OR p_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_student_repositories')) THEN
        RAISE EXCEPTION 'Not authorized to clean up individual repositories in this class'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT github_org INTO v_github_org
    FROM public.classes
    WHERE id = p_class_id;

    PERFORM 1
    FROM public.assignments a
    WHERE a.id = p_assignment_id AND a.class_id = p_class_id
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment not found for this course';
    END IF;

    SELECT coalesce(array_agg(r.id) FILTER (
               WHERE r.git_provider <> 'forgejo' OR membership.found
           ), '{}'),
           count(*) FILTER (WHERE r.git_provider = 'forgejo' AND membership.found IS NULL)::integer
    INTO v_individual_repo_ids, v_skipped_not_in_group
    FROM public.repositories r
    LEFT JOIN LATERAL (
        SELECT true AS found
        FROM public.assignment_groups_members m
        WHERE r.git_provider = 'forgejo'
          AND m.assignment_id = r.assignment_id AND m.profile_id = r.profile_id
        LIMIT 1
        FOR UPDATE OF m
    ) membership ON true
    WHERE r.class_id = p_class_id
      AND r.assignment_id = p_assignment_id
      AND r.assignment_group_id IS NULL
      AND r.profile_id IS NOT NULL;

    IF v_skipped_not_in_group > 0 THEN
        v_kept_message := format(
            'Kept %s Forgejo %s for students who are not in a group.',
            v_skipped_not_in_group,
            CASE WHEN v_skipped_not_in_group = 1 THEN 'repository' ELSE 'repositories' END
        );
    END IF;

    IF cardinality(v_individual_repo_ids) = 0 THEN
        RETURN jsonb_build_object(
            'message', coalesce(v_kept_message, 'No individual repositories found for this assignment.'),
            'summary', jsonb_build_object(
                'repositories_enqueued_for_archive', 0,
                'repositories_deleted', 0,
                'submissions_deleted', 0,
                'repositories_skipped_unparseable', 0,
                'skipped_org_mismatch', 0,
                'skipped_org_mismatch_details', '[]'::jsonb,
                'forgejo_repositories_queued_for_archive', 0,
                'skipped_not_in_group', v_skipped_not_in_group
            )
        );
    END IF;

    SELECT coalesce(array_agg(s.id), '{}')
    INTO v_submission_ids
    FROM public.submissions s
    WHERE s.repository_id = ANY (v_individual_repo_ids);

    -- Lock the individual repository rows in deterministic ID order BEFORE evaluating readiness,
    -- `synced_repo_sha`, and active creation leases so a concurrent creator cannot finish
    -- provisioning and mark a row ready between this check and `delete_repository_rows`.
    FOR v_repo IN
        SELECT r.id, r.repository, r.is_github_ready, r.synced_repo_sha, r.git_provider
        FROM public.repositories r
        WHERE r.id = ANY (v_individual_repo_ids)
        ORDER BY r.id
        FOR UPDATE
    LOOP
        IF v_repo.git_provider = 'forgejo' THEN
            IF v_repo.repository LIKE '%_/_%' THEN
                v_forgejo_queued := v_forgejo_queued + 1;
            END IF;
            CONTINUE;
        END IF;

        IF v_github_org IS NULL OR v_github_org = '' THEN
            RAISE EXCEPTION 'Course has no GitHub organization configured';
        END IF;

        IF v_repo.repository IS NULL OR btrim(v_repo.repository, ' ') = '' THEN
            v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
            CONTINUE;
        END IF;

        DECLARE
            v_repo_parts text[] := string_to_array(btrim(v_repo.repository, ' '), '/');
        BEGIN
            IF cardinality(v_repo_parts) <> 2 THEN
                v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
                CONTINUE;
            END IF;
            v_org_name := btrim(v_repo_parts[1], ' ');
            v_repo_name := btrim(v_repo_parts[2], ' ');
            IF v_org_name !~ '^[A-Za-z0-9._-]+$' OR v_repo_name !~ '^[A-Za-z0-9._-]+$' THEN
                v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
                CONTINUE;
            END IF;
        END;

        IF v_org_name != v_github_org THEN
            v_skipped_org_mismatch := v_skipped_org_mismatch + 1;
            v_skipped_org_mismatch_details := v_skipped_org_mismatch_details || jsonb_build_array(
                jsonb_build_object(
                    'repository', v_repo.repository,
                    'org_name', v_org_name
                )
            );
            CONTINUE;
        END IF;

        -- Archive ready repositories and partially provisioned repositories (`synced_repo_sha`
        -- already persisted after creation on GitHub). Do NOT enqueue an unfenced archive solely
        -- from a `create` lease on an unready row with no baseline: any in-flight creator that
        -- actually creates on GitHub detects the deleted row and enqueues its own
        -- `expected_repo_id`-fenced compensating archive.
        IF coalesce(v_repo.is_github_ready, false)
           OR v_repo.synced_repo_sha IS NOT NULL
        THEN
            PERFORM public.enqueue_github_archive_repo(
                p_class_id,
                v_org_name,
                v_repo_name,
                'cleanup-individual-repos-' || v_repo.id::text,
                'github',
                p_queue_name => 'async_calls_low_priority'
            );
            v_enqueued := v_enqueued + 1;
        END IF;
    END LOOP;

    -- Bulk-cancel any queued `sync_repo_to_handout` jobs for the cleaned-up individual
    -- repositories once per queue (instead of per repository) to avoid quadratic scans.
    IF v_individual_repo_ids IS NOT NULL AND cardinality(v_individual_repo_ids) > 0 THEN
        DECLARE
            v_cancel_main bigint[];
            v_cancel_low bigint[];
            v_cancel_handout bigint[];
        BEGIN
            SELECT array_agg(q.msg_id) INTO v_cancel_main
            FROM pgmq.q_async_calls q
            WHERE q.message->>'method' = 'sync_repo_to_handout'
              AND q.message->'args'->>'repository_id' = ANY (v_individual_repo_ids::text[]);
            IF v_cancel_main IS NOT NULL THEN
                PERFORM pgmq.archive('async_calls', v_cancel_main);
            END IF;

            SELECT array_agg(q.msg_id) INTO v_cancel_low
            FROM pgmq.q_async_calls_low_priority q
            WHERE q.message->>'method' = 'sync_repo_to_handout'
              AND q.message->'args'->>'repository_id' = ANY (v_individual_repo_ids::text[]);
            IF v_cancel_low IS NOT NULL THEN
                PERFORM pgmq.archive('async_calls_low_priority', v_cancel_low);
            END IF;

            SELECT array_agg(q.msg_id) INTO v_cancel_handout
            FROM pgmq.q_handout_sync q
            WHERE q.message->>'method' = 'sync_repo_to_handout'
              AND q.message->'args'->>'repository_id' = ANY (v_individual_repo_ids::text[]);
            IF v_cancel_handout IS NOT NULL THEN
                PERFORM pgmq.archive('handout_sync', v_cancel_handout);
            END IF;
        END;
    END IF;

    IF v_submission_ids IS NOT NULL AND cardinality(v_submission_ids) > 0 THEN
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        WHERE rcr.target_submission_id = ANY (v_submission_ids);

        UPDATE public.grader_results gr
        SET rerun_for_submission_id = NULL
        WHERE gr.rerun_for_submission_id = ANY (v_submission_ids);

        UPDATE public.assignment_leaderboard al
        SET submission_id = NULL
        WHERE al.submission_id = ANY (v_submission_ids);

        UPDATE public.deadline_regrade_candidates drc
        SET current_submission_id = CASE WHEN drc.current_submission_id = ANY (v_submission_ids) THEN NULL ELSE drc.current_submission_id END,
            staged_submission_id = CASE WHEN drc.staged_submission_id = ANY (v_submission_ids) THEN NULL ELSE drc.staged_submission_id END
        WHERE drc.current_submission_id = ANY (v_submission_ids)
           OR drc.staged_submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_regrade_request_comments srrc
        USING public.submission_regrade_requests srr
        WHERE srrc.submission_regrade_request_id = srr.id
          AND srr.submission_id = ANY (v_submission_ids);

        UPDATE public.submission_comments sc
        SET regrade_request_id = NULL
        WHERE sc.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        UPDATE public.submission_file_comments sfc
        SET regrade_request_id = NULL
        WHERE sfc.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        UPDATE public.submission_artifact_comments sac
        SET regrade_request_id = NULL
        WHERE sac.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        DELETE FROM public.submission_regrade_requests
        WHERE submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_artifact_comments sac
        USING public.submission_artifacts sa
        JOIN public.submissions s ON sa.submission_id = s.id
        WHERE sac.submission_artifact_id = sa.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_artifacts sa
        USING public.submissions s
        WHERE sa.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_file_comments sfc
        USING public.submission_files sf
        JOIN public.submissions s ON sf.submission_id = s.id
        WHERE sfc.submission_file_id = sf.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_files sf
        USING public.submissions s
        WHERE sf.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_comments sc
        USING public.submissions s
        WHERE sc.submission_id = s.id
          AND s.id = ANY (v_submission_ids)
          AND sc.regrade_request_id IS NULL;

        DELETE FROM public.grader_result_test_output grto
        USING public.grader_result_tests grt
        JOIN public.grader_results gr ON grt.grader_result_id = gr.id
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grto.grader_result_test_id = grt.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_result_tests grt
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grt.grader_result_id = gr.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_result_output gro
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE gro.grader_result_id = gr.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_results gr
        USING public.submissions s
        WHERE gr.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        UPDATE public.submissions s
        SET grading_review_id = NULL
        WHERE s.id = ANY (v_submission_ids)
          AND s.grading_review_id IS NOT NULL;

        DELETE FROM public.review_assignments ra
        WHERE ra.submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submissions s
        WHERE s.id = ANY (v_submission_ids);
    END IF;

    v_deleted_repos := public.delete_repository_rows(v_individual_repo_ids);

    RETURN jsonb_build_object(
        'message', format(
            'Queued %s individual repositories for archival on GitHub and %s on Forgejo, and removed %s repository row(s) locally.',
            v_enqueued,
            v_forgejo_queued,
            v_deleted_repos
        ) || coalesce(' ' || v_kept_message, ''),
        'summary', jsonb_build_object(
            'repositories_enqueued_for_archive', v_enqueued,
            'repositories_deleted', v_deleted_repos,
            'submissions_deleted', coalesce(cardinality(v_submission_ids), 0)::integer,
            'repositories_skipped_unparseable', v_repositories_skipped_unparseable,
            'skipped_org_mismatch', v_skipped_org_mismatch,
            'skipped_org_mismatch_details', v_skipped_org_mismatch_details,
            'forgejo_repositories_queued_for_archive', v_forgejo_queued,
            'skipped_not_in_group', v_skipped_not_in_group
        )
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint) TO authenticated, service_role;

-- Body copied verbatim from 20261223200000_regrade-late-commits-after-extension.sql, routing bulk
-- assignment-delete repository archival jobs to `async_calls_low_priority` and fencing deletion
-- against per-repository `archive_generation` changes (group leave + reprovisioning during Phase 1).
DROP FUNCTION IF EXISTS public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[]);
CREATE OR REPLACE FUNCTION public.delete_assignment_with_all_data(
    p_assignment_id bigint,
    p_class_id bigint,
    p_enqueue_github_archives boolean DEFAULT false,
    p_expected_repository_ids bigint[] DEFAULT NULL,
    p_expected_repository_generations jsonb DEFAULT NULL,
    p_expected_github_repo_ids jsonb DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_assignment_title text;
    v_git_provider text;
    v_forgejo_names text[];
    v_forgejo_repositories jsonb := '[]'::jsonb;
    v_template_repo text;
    v_grader_repo text;
    v_assignment_group_ids bigint[];
    v_gradebook_column_id bigint;
    v_repository_ids bigint[];
    v_repository_generations jsonb := '{}'::jsonb;
    v_repository_names text[];
    v_in_progress_setup_full_names text[] := ARRAY[]::text[];
    v_create_msg_ids bigint[];
    v_low_create_msg_ids bigint[];
    v_creates_in_flight integer := 0;
    v_creates_with_created_repo integer := 0;
    v_github_repositories jsonb := '[]'::jsonb;
    v_target record;
    v_expected_github_repo_id bigint;
    v_archive_queued_for_target boolean := false;
    v_index integer := 0;
    v_archives_queued integer := 0;
    v_sync_msg_ids bigint[];
    v_low_priority_sync_msg_ids bigint[];
    v_handout_sync_msg_ids bigint[];
    v_syncs_in_flight integer := 0;
    v_syncs_cancelled integer := 0;
BEGIN
    -- Only service_role and postgres may call this (the grants set by
    -- 20261016120000_assignment_delete_atomic_archive.sql, which CREATE OR REPLACE keeps); authorization
    -- of the human behind the request is the calling edge function's job.

    -- Check if assignment exists and belongs to the specified class
    SELECT title, template_repo, git_provider INTO v_assignment_title, v_template_repo, v_git_provider
    FROM public.assignments
    WHERE id = p_assignment_id AND class_id = p_class_id FOR UPDATE; -- Lock the assignment row

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment not found or does not belong to this class'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Check for released submission reviews (safety check)
    IF EXISTS (
        SELECT 1 FROM public.submission_reviews sr
        JOIN public.submissions s ON sr.submission_id = s.id
        WHERE s.assignment_id = p_assignment_id AND sr.released = true
    ) THEN
        RAISE EXCEPTION 'Cannot delete assignment: This assignment has released submission reviews. Delete cannot proceed.'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Read before the autograder row is deleted below.
    SELECT grader_repo INTO v_grader_repo FROM public.autograder WHERE id = p_assignment_id;

    -- Lock this assignment's repository rows before looking at the queue. The only producer of
    -- handout syncs, queue_repository_syncs, locks the same rows (`FOR UPDATE OF r`, ordered by
    -- id, as here) before it enqueues. So a sync press either committed before this point, and
    -- its message is visible to the scan below, or it waits here and, once this transaction
    -- commits, finds the rows deleted and queues nothing. Without this lock it could enqueue
    -- after the scan and a worker could start on a repository this delete is about to archive.
    SELECT array_agg(id ORDER BY id),
           COALESCE(
               jsonb_object_agg(
                   id::text,
                   jsonb_build_object(
                       'archive_generation', archive_generation,
                       'is_github_ready', COALESCE(is_github_ready, false),
                       'reprovisioning', (reprovisioning_started_at IS NOT NULL),
                       'has_synced_repo_sha', (synced_repo_sha IS NOT NULL)
                   )
               ),
               '{}'::jsonb
           )
      INTO v_repository_ids, v_repository_generations
      FROM (
        SELECT id, archive_generation, is_github_ready, reprovisioning_started_at, synced_repo_sha
          FROM public.repositories
         WHERE assignment_id = p_assignment_id
         ORDER BY id
         FOR UPDATE
      ) locked;

    -- The repositories the caller ran its safety checks on (that each holds only template
    -- commits). A row created, reprovisioned (`archive_generation` bumped via leave+rejoin),
    -- newly started reprovisioning (`reprovisioning_started_at` set on rejoin), or flipped to
    -- `is_github_ready = true` since Phase 1 has not been checked, and this call would archive it
    -- or, on the synchronous path, the edge function would DELETE it from GitHub, student work
    -- included. Now that the rows are locked neither the set nor any lifecycle state can change,
    -- so compare both.
    IF p_expected_repository_ids IS NOT NULL
       AND COALESCE(v_repository_ids, ARRAY[]::bigint[])
           IS DISTINCT FROM COALESCE(ARRAY(SELECT DISTINCT u FROM unnest(p_expected_repository_ids) u ORDER BY u), ARRAY[]::bigint[])
    THEN
        RAISE EXCEPTION 'Cannot delete assignment: its repositories changed while the delete was being checked. Try again.'
            USING ERRCODE = 'serialization_failure';
    END IF;

    IF p_expected_repository_generations IS NOT NULL
       AND COALESCE(v_repository_generations, '{}'::jsonb) IS DISTINCT FROM p_expected_repository_generations
    THEN
        RAISE EXCEPTION 'Cannot delete assignment: its repositories changed while the delete was being checked. Try again.'
            USING ERRCODE = 'serialization_failure';
    END IF;

    IF v_repository_ids IS NOT NULL THEN
        WITH raw_markers AS (
            SELECT CASE WHEN sync_data->>'msg_id' ~ '^[0-9]{1,18}$' THEN (sync_data->>'msg_id')::bigint END AS msg_id
              FROM public.repositories
             WHERE id = ANY (v_repository_ids)
               AND sync_data->>'status' = 'in_progress'
        ), markers AS (
            SELECT msg_id FROM raw_markers WHERE msg_id IS NOT NULL
        ), main_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        ), low_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls_low_priority'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls_low_priority q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        ), git_q AS (
            SELECT q.msg_id,
                   q.message->'shadow' IS DISTINCT FROM 'true'::jsonb
                   AND ((q.read_ct > 0 AND q.vt > clock_timestamp())
                        OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)) AS running
              FROM pgmq.q_handout_sync q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        )
        SELECT (SELECT array_agg(msg_id) FROM main_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM low_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM git_q WHERE NOT running),
               (SELECT count(*) FROM main_q WHERE running) + (SELECT count(*) FROM low_q WHERE running)
                 + (SELECT count(*) FROM git_q WHERE running)
          INTO v_sync_msg_ids, v_low_priority_sync_msg_ids, v_handout_sync_msg_ids, v_syncs_in_flight;

        IF v_syncs_in_flight > 0 AND p_enqueue_github_archives THEN
            RAISE EXCEPTION 'Cannot delete assignment: % handout sync(s) for its repositories are running right now. Try again in a few minutes.',
                v_syncs_in_flight
                USING ERRCODE = 'object_in_use';
        END IF;

        IF v_sync_msg_ids IS NOT NULL THEN
            SELECT count(*) INTO v_syncs_cancelled FROM pgmq.delete('async_calls', v_sync_msg_ids);
        END IF;
        IF v_low_priority_sync_msg_ids IS NOT NULL THEN
            v_syncs_cancelled := v_syncs_cancelled
                + (SELECT count(*) FROM pgmq.delete('async_calls_low_priority', v_low_priority_sync_msg_ids));
        END IF;
        IF v_handout_sync_msg_ids IS NOT NULL THEN
            v_syncs_cancelled := v_syncs_cancelled
                + (SELECT count(*) FROM pgmq.delete('handout_sync', v_handout_sync_msg_ids));
        END IF;
    END IF;

    -- Get assignment group IDs for this assignment
    SELECT array_agg(id) INTO v_assignment_group_ids
    FROM public.assignment_groups
    WHERE assignment_id = p_assignment_id;

    -- Get the gradebook column ID for this assignment
    SELECT gradebook_column_id INTO v_gradebook_column_id
    FROM public.assignments
    WHERE id = p_assignment_id;

    -- Start transaction
    BEGIN
        -- Remove gradebook column dependencies first (if this assignment has a gradebook column)
        IF v_gradebook_column_id IS NOT NULL THEN
            UPDATE public.gradebook_columns
            SET dependencies = jsonb_set(
                COALESCE(dependencies, '{}'::jsonb),
                '{gradebook_columns}',
                to_jsonb(
                    array_remove(
                        ARRAY(SELECT jsonb_array_elements_text(COALESCE(dependencies->'gradebook_columns', '[]'::jsonb)))::bigint[],
                        v_gradebook_column_id
                    )
                )
            )
            WHERE class_id = p_class_id
              AND id != v_gradebook_column_id
              AND dependencies IS NOT NULL
              AND dependencies->'gradebook_columns' IS NOT NULL
              AND dependencies->'gradebook_columns' @> to_jsonb(ARRAY[v_gradebook_column_id]::bigint[]);
        END IF;

        -- Delete in order to respect foreign key constraints

        -- Delete submission regrade request comments
        DELETE FROM public.submission_regrade_request_comments srrc
        USING public.submission_regrade_requests srr
        WHERE srrc.submission_regrade_request_id = srr.id AND srr.assignment_id = p_assignment_id;

        -- Handle circular FK constraints: clear regrade_request_id references first
        UPDATE public.submission_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        UPDATE public.submission_file_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        UPDATE public.submission_artifact_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        -- Delete submission regrade requests (now safe after clearing circular FK)
        DELETE FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id;

        -- Delete submission artifact comments first (before submission artifacts)
        DELETE FROM public.submission_artifact_comments sac
        USING public.submission_artifacts sa
        JOIN public.submissions s ON sa.submission_id = s.id
        WHERE sac.submission_artifact_id = sa.id AND s.assignment_id = p_assignment_id;

        -- Delete submission artifacts (before submission files due to FK constraint)
        DELETE FROM public.submission_artifacts sa
        USING public.submissions s
        WHERE sa.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission file comments
        DELETE FROM public.submission_file_comments sfc
        USING public.submission_files sf
        JOIN public.submissions s ON sf.submission_id = s.id
        WHERE sfc.submission_file_id = sf.id AND s.assignment_id = p_assignment_id;

        -- Delete submission files
        DELETE FROM public.submission_files sf
        USING public.submissions s
        WHERE sf.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission comments (only those that don't reference regrade requests)
        DELETE FROM public.submission_comments sc
        USING public.submissions s
        WHERE sc.submission_id = s.id AND s.assignment_id = p_assignment_id
          AND sc.regrade_request_id IS NULL;

        -- Delete grader result test output first (before grader result tests)
        DELETE FROM public.grader_result_test_output grto
        USING public.grader_result_tests grt
        JOIN public.grader_results gr ON grt.grader_result_id = gr.id
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grto.grader_result_test_id = grt.id AND s.assignment_id = p_assignment_id;

        -- Delete grader result tests (before grader results)
        DELETE FROM public.grader_result_tests grt
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grt.grader_result_id = gr.id AND s.assignment_id = p_assignment_id;

        -- Delete grader result output (before grader results)
        DELETE FROM public.grader_result_output gro
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE gro.grader_result_id = gr.id AND s.assignment_id = p_assignment_id;

        -- Delete grader results
        DELETE FROM public.grader_results gr
        USING public.submissions s
        WHERE gr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Clear grading_review_id references before deleting submission reviews
        UPDATE public.submissions
        SET grading_review_id = NULL
        WHERE assignment_id = p_assignment_id AND grading_review_id IS NOT NULL;

        -- Delete review assignments (before submission reviews due to FK constraint)
        DELETE FROM public.review_assignments WHERE assignment_id = p_assignment_id;

        -- Delete submission reviews
        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- A check run can reference a submission even if its own repository will be kept.
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        FROM public.submissions s
        WHERE s.id = rcr.target_submission_id AND s.assignment_id = p_assignment_id;

        -- Delete deadline regrade reviews before deleting submissions and repositories.
        DELETE FROM public.deadline_regrade_candidates WHERE assignment_id = p_assignment_id;
        DELETE FROM public.deadline_regrade_batches WHERE assignment_id = p_assignment_id;

        -- Delete submissions
        DELETE FROM public.submissions WHERE assignment_id = p_assignment_id;

        -- Capture cleanup targets from the locked rows. The shared delete helper fires the
        -- repositories AFTER DELETE trigger, which queues Forgejo rows in the same transaction.
        SELECT array_agg(repository ORDER BY id) FILTER (WHERE git_provider = 'github'),
               array_agg(repository ORDER BY id) FILTER (WHERE git_provider = 'forgejo')
          INTO v_repository_names, v_forgejo_names
          FROM public.repositories
         WHERE id = ANY (v_repository_ids);

        IF v_git_provider = 'github'
           AND v_template_repo IS NOT NULL
           AND EXISTS (
             SELECT 1
             FROM public.assignment_repo_setup
             WHERE assignment_id = p_assignment_id
               AND kind = 'handout'
               AND state = 'in_progress'
           )
        THEN
          v_in_progress_setup_full_names := array_append(
            v_in_progress_setup_full_names,
            lower(btrim(v_template_repo, ' '))
          );
        END IF;

        IF v_grader_repo IS NOT NULL
           AND EXISTS (
             SELECT 1
             FROM public.assignment_repo_setup
             WHERE assignment_id = p_assignment_id
               AND kind = 'solution'
               AND state = 'in_progress'
           )
        THEN
          v_in_progress_setup_full_names := array_append(
            v_in_progress_setup_full_names,
            lower(btrim(v_grader_repo, ' '))
          );
        END IF;

        PERFORM public.delete_repository_rows(v_repository_ids);

        -- Delete assignment group members
        DELETE FROM public.assignment_groups_members WHERE assignment_id = p_assignment_id;

        -- Delete assignment group invitations for this assignment's groups
        IF v_assignment_group_ids IS NOT NULL AND array_length(v_assignment_group_ids, 1) > 0 THEN
            DELETE FROM public.assignment_group_invitations
            WHERE assignment_group_id = ANY(v_assignment_group_ids);
        END IF;

        -- Delete assignment group join requests
        DELETE FROM public.assignment_group_join_request WHERE assignment_id = p_assignment_id;

        -- Delete due date exceptions before the groups: a group's exception
        -- references its group (NO ACTION).
        DELETE FROM public.assignment_due_date_exceptions WHERE assignment_id = p_assignment_id;

        -- Delete assignment groups
        DELETE FROM public.assignment_groups WHERE assignment_id = p_assignment_id;

        -- Clear rubric references in assignments before deleting rubrics
        UPDATE public.assignments
        SET grading_rubric_id = NULL,
            meta_grading_rubric_id = NULL,
            self_review_rubric_id = NULL
        WHERE id = p_assignment_id AND (
            grading_rubric_id IS NOT NULL OR
            meta_grading_rubric_id IS NOT NULL OR
            self_review_rubric_id IS NOT NULL
        );

        -- Delete rubric-related data (in dependency order)
        DELETE FROM public.rubric_checks rc
        USING public.rubric_criteria rcrit
        JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
        JOIN public.rubrics r ON rp.rubric_id = r.id
        WHERE rc.rubric_criteria_id = rcrit.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubric_criteria rcrit
        USING public.rubric_parts rp
        JOIN public.rubrics r ON rp.rubric_id = r.id
        WHERE rcrit.rubric_part_id = rp.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubric_parts rp
        USING public.rubrics r
        WHERE rp.rubric_id = r.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubrics WHERE assignment_id = p_assignment_id;

        -- Delete assignment handout commits (before assignment due to FK constraint)
        DELETE FROM public.assignment_handout_commits WHERE assignment_id = p_assignment_id;

        -- Delete autograder commits (before autograder due to FK constraint)
        DELETE FROM public.autograder_commits ac
        USING public.autograder a
        WHERE ac.autograder_id = a.id AND a.id = p_assignment_id;

        -- Delete autograder regression tests (before autograder due to FK constraint)
        DELETE FROM public.autograder_regression_test art
        USING public.autograder a
        WHERE art.autograder_id = a.id AND a.id = p_assignment_id;

        -- Delete autograder if exists
        DELETE FROM public.autograder WHERE id = p_assignment_id;

        -- Delete gradebook column students (before gradebook column due to FK constraint)
        IF v_gradebook_column_id IS NOT NULL THEN
            DELETE FROM public.gradebook_column_students
            WHERE gradebook_column_id = v_gradebook_column_id;
        END IF;

        -- Delete gradebook column (using the assignment's gradebook_column_id)
        DELETE FROM public.gradebook_columns
        WHERE id = (SELECT gradebook_column_id FROM public.assignments WHERE id = p_assignment_id);

        -- Finally, delete the assignment itself
        DELETE FROM public.assignments
        WHERE id = p_assignment_id AND class_id = p_class_id;

        -- GitHub targets: students, then template, then solution, deduplicated case-insensitively
        -- and routed to `async_calls_low_priority` so bulk assignment deletes never starve
        -- interactive repo creation or grading work on `async_calls`.
        FOR v_target IN
            WITH raw AS (
                SELECT 'student'::text AS kind, name AS value, ord AS ord
                  FROM unnest(COALESCE(v_repository_names, ARRAY[]::text[])) WITH ORDINALITY AS u(name, ord)
                UNION ALL SELECT 'template', v_template_repo, 1000000001 WHERE v_git_provider = 'github'
                UNION ALL SELECT 'solution', v_grader_repo, 1000000002
            ), parts AS (
                SELECT kind, ord, string_to_array(btrim(value, ' '), '/') AS p
                  FROM raw WHERE btrim(value, ' ') <> ''
            ), parsed AS (
                SELECT kind, ord, btrim(p[1], ' ') AS org, btrim(p[2], ' ') AS repo
                  FROM parts WHERE cardinality(p) = 2
            ), valid AS (
                SELECT kind, ord, org, repo, org || '/' || repo AS full_name,
                       row_number() OVER (PARTITION BY lower(org || '/' || repo) ORDER BY ord) AS dup
                  FROM parsed
                 WHERE org ~ '^[A-Za-z0-9._-]+$' AND repo ~ '^[A-Za-z0-9._-]+$'
            )
            SELECT kind, full_name, org, repo
              FROM valid WHERE dup = 1 ORDER BY ord
        LOOP
            v_archive_queued_for_target := false;
            IF p_enqueue_github_archives THEN
                -- Sentinel `0` means Phase 1 confirmed the repository is absent (on an `all`-repos
                -- installation) or already redirected to a recognized archive. Preserve that absence
                -- fence strictly:
                --   * Never enqueue an unconstrained archive that could hit an unrelated repository
                --     appearing later under the same name.
                --   * If repository creation is actively in flight (active lease, in-flight
                --     `create_repo`, or in-progress `assignment_repo_setup`), refuse deletion with
                --     `object_in_use` so the caller retries once creation settles and Phase 1 can
                --     verify any created repository's numeric GitHub ID.
                --   * Otherwise, atomically cancel any idle queued `create_repo` jobs for this name
                --     so nothing can create an orphan after the assignment is deleted.
                IF p_expected_github_repo_ids IS NOT NULL
                   AND coalesce(p_expected_github_repo_ids ->> lower(v_target.full_name), '') = '0'
                THEN
                    WITH main_c AS (
                      SELECT
                        q.msg_id,
                        (q.read_ct > 0 AND q.vt > clock_timestamp()) AS running,
                        coalesce((q.message->>'created_repo_id') ~ '^[1-9][0-9]{0,17}$', false) AS already_created,
                        (
                          (v_repository_ids IS NOT NULL AND (q.message->>'repo_id') = ANY (v_repository_ids::text[]))
                          OR ((q.message->>'repo_id') IS NULL AND (q.message->>'assignment_id') = p_assignment_id::text)
                        ) AS owned_by_delete
                      FROM pgmq.q_async_calls q
                      WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
                        AND lower(btrim(coalesce(q.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(q.message->'args'->>'repoName', ''), ' ')) = lower(v_target.full_name)
                      FOR UPDATE OF q
                    ),
                    low_c AS (
                      SELECT
                        q.msg_id,
                        (q.read_ct > 0 AND q.vt > clock_timestamp()) AS running,
                        coalesce((q.message->>'created_repo_id') ~ '^[1-9][0-9]{0,17}$', false) AS already_created,
                        (
                          (v_repository_ids IS NOT NULL AND (q.message->>'repo_id') = ANY (v_repository_ids::text[]))
                          OR ((q.message->>'repo_id') IS NULL AND (q.message->>'assignment_id') = p_assignment_id::text)
                        ) AS owned_by_delete
                      FROM pgmq.q_async_calls_low_priority q
                      WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
                        AND lower(btrim(coalesce(q.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(q.message->'args'->>'repoName', ''), ' ')) = lower(v_target.full_name)
                      FOR UPDATE OF q
                    )
                    SELECT (SELECT array_agg(msg_id) FROM main_c WHERE owned_by_delete IS TRUE AND NOT running AND NOT already_created),
                           (SELECT array_agg(msg_id) FROM low_c WHERE owned_by_delete IS TRUE AND NOT running AND NOT already_created),
                           (SELECT count(*) FROM main_c WHERE running OR owned_by_delete IS NOT TRUE)
                             + (SELECT count(*) FROM low_c WHERE running OR owned_by_delete IS NOT TRUE),
                           (SELECT count(*) FROM main_c WHERE owned_by_delete IS TRUE AND already_created)
                             + (SELECT count(*) FROM low_c WHERE owned_by_delete IS TRUE AND already_created)
                    INTO v_create_msg_ids, v_low_create_msg_ids, v_creates_in_flight, v_creates_with_created_repo;

                    IF v_creates_with_created_repo > 0 THEN
                        -- A queued retry already created this repository on GitHub (recorded
                        -- `created_repo_id`) after Phase 1 observed it absent; force Phase 1 to
                        -- re-run and verify its commits + capture its numeric GitHub ID.
                        RAISE EXCEPTION 'Cannot delete assignment: repository % was created while deletion was being checked. Try again.',
                            v_target.full_name
                            USING ERRCODE = 'serialization_failure';
                    END IF;

                    IF v_creates_in_flight > 0
                       OR lower(v_target.full_name) = ANY (v_in_progress_setup_full_names)
                       OR public.has_active_github_repo_create_lease(v_target.org, v_target.repo, NULL)
                    THEN
                        RAISE EXCEPTION 'Cannot delete assignment: repository creation for % is currently in flight. Try again in a moment.',
                            v_target.full_name
                            USING ERRCODE = 'object_in_use';
                    END IF;

                    IF v_create_msg_ids IS NOT NULL THEN
                        UPDATE public.api_gateway_calls agc
                        SET status_code = 499,
                            latency_ms = LEAST(
                              2147483647,
                              GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - q.enqueued_at)) * 1000))
                            )::integer,
                            message_processed_at = clock_timestamp()
                        FROM pgmq.q_async_calls q
                        WHERE q.msg_id = ANY (v_create_msg_ids)
                          AND (q.message->>'log_id') ~ '^[0-9]{1,18}$'
                          AND agc.id = (q.message->>'log_id')::bigint
                          AND agc.status_code = 0;
                        PERFORM pgmq.delete('async_calls', v_create_msg_ids);
                    END IF;
                    IF v_low_create_msg_ids IS NOT NULL THEN
                        UPDATE public.api_gateway_calls agc
                        SET status_code = 499,
                            latency_ms = LEAST(
                              2147483647,
                              GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - q.enqueued_at)) * 1000))
                            )::integer,
                            message_processed_at = clock_timestamp()
                        FROM pgmq.q_async_calls_low_priority q
                        WHERE q.msg_id = ANY (v_low_create_msg_ids)
                          AND (q.message->>'log_id') ~ '^[0-9]{1,18}$'
                          AND agc.id = (q.message->>'log_id')::bigint
                          AND agc.status_code = 0;
                        PERFORM pgmq.delete('async_calls_low_priority', v_low_create_msg_ids);
                    END IF;
                ELSE
                    v_expected_github_repo_id := CASE
                        WHEN p_expected_github_repo_ids IS NOT NULL
                             AND (p_expected_github_repo_ids ->> lower(v_target.full_name)) ~ '^[1-9][0-9]{0,17}$'
                        THEN (p_expected_github_repo_ids ->> lower(v_target.full_name))::bigint
                        ELSE NULL
                    END;
                    -- Same debug_id shape as buildAssignmentDeleteArchiveDebugId.
                    PERFORM public.enqueue_github_archive_repo(
                        p_class_id,
                        v_target.org,
                        v_target.repo,
                        format('assignment-delete-%s-%s-%s-%s', p_assignment_id, v_target.kind, v_index + 1,
                               left(regexp_replace(v_target.repo, '[^a-zA-Z0-9_.-]+', '-', 'g'), 80)),
                        -- The GitHub row is already deleted, so the host can't be read back by name.
                        p_git_provider => 'github',
                        p_queue_name => 'async_calls_low_priority',
                        p_expected_repo_id => v_expected_github_repo_id
                    );
                    v_archives_queued := v_archives_queued + 1;
                    v_archive_queued_for_target := true;
                END IF;
            END IF;
            v_github_repositories := v_github_repositories
                || jsonb_build_object(
                     'kind', v_target.kind,
                     'full_name', v_target.full_name,
                     'archive_queued', v_archive_queued_for_target
                   );
            v_index := v_index + 1;
        END LOOP;

        WITH raw AS (
            SELECT 'student'::text AS kind, lower(btrim(name)) AS full_name, ord
              FROM unnest(COALESCE(v_forgejo_names, ARRAY[]::text[])) WITH ORDINALITY AS u(name, ord)
            UNION ALL
            SELECT 'template', lower(btrim(v_template_repo)), 1000000001 WHERE v_git_provider = 'forgejo'
        ), valid AS (
            SELECT kind, full_name, ord,
                   row_number() OVER (PARTITION BY full_name ORDER BY ord) AS dup
              FROM raw
             WHERE full_name ~ '^[a-z0-9._-]+/[a-z0-9._-]+$'
        )
        SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', kind, 'full_name', full_name) ORDER BY ord), '[]'::jsonb)
          INTO v_forgejo_repositories
          FROM valid WHERE dup = 1;

        PERFORM public.queue_forgejo_repo_archives(
            ARRAY(SELECT p_class_id FROM jsonb_array_elements(v_forgejo_repositories)),
            ARRAY(SELECT t->>'full_name' FROM jsonb_array_elements(v_forgejo_repositories) t)
        );

        RETURN jsonb_build_object(
            'success', true,
            'message', format('Assignment "%s" has been successfully deleted along with all related data.', v_assignment_title),
            'assignment_id', p_assignment_id,
            'class_id', p_class_id,
            'github_repositories', v_github_repositories,
            'github_archives_queued', v_archives_queued,
            'forgejo_repositories', v_forgejo_repositories,
            'handout_syncs_cancelled', v_syncs_cancelled
        );

    EXCEPTION
        WHEN OTHERS THEN
            RAISE;
    END;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[], jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[], jsonb, jsonb) TO service_role, postgres;

-- Exact case-insensitive ownership check used by github-async-worker and
-- claim_pending_github_archive_for_repo before running archive_repo_and_lock so delayed
-- low-priority archive jobs never archive an established live repository (including a
-- shared template/grader repo owned by another live assignment or an already-created
-- replacement repository).
--
-- Deliberately distinguishes pending creation from established ownership:
--   * `repositories` rows only count once `is_github_ready = true`, AND empty group
--     repositories (zero members in `assignment_groups_members`, e.g. retained by
--     `assignment-group-leave` when the last member leaves) do NOT count as in use.
--   * `assignments.template_repo` and `autograder.grader_repo` only count when an
--     independent assignment already existed at or before `p_archive_enqueued_at` OR
--     when the repo has already been initialized (`latest_template_sha` /
--     `latest_autograder_sha` is set).
CREATE OR REPLACE FUNCTION public.is_github_repository_in_use(
  p_org text,
  p_repo text,
  p_archive_enqueued_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo_trimmed text := btrim(coalesce(p_repo, ''), ' ');
  v_org_trimmed text := btrim(coalesce(p_org, ''), ' ');
  v_norm_org text;
  v_norm_repo text;
  v_full_name text;
BEGIN
  IF v_repo_trimmed = '' THEN
    RETURN false;
  END IF;

  IF strpos(v_repo_trimmed, '/') > 0 THEN
    v_norm_org := lower(btrim(split_part(v_repo_trimmed, '/', 1), ' '));
    v_norm_repo := lower(btrim(substring(v_repo_trimmed FROM strpos(v_repo_trimmed, '/') + 1), ' '));
    v_full_name := v_norm_org || '/' || v_norm_repo;
  ELSE
    IF v_org_trimmed = '' THEN
      RETURN false;
    END IF;
    v_norm_org := lower(v_org_trimmed);
    v_norm_repo := lower(v_repo_trimmed);
    v_full_name := v_norm_org || '/' || v_norm_repo;
  END IF;

  -- Ready repositories (`is_github_ready = true`) are live regardless of current group member
  -- count (covering instructor-created empty groups at generation 0 and retained empty groups with
  -- submissions). Intentionally archived empty groups always have `is_github_ready = false` (set
  -- atomically by `leave_github_assignment_group` and backfilled by this migration). Also match
  -- legacy bare repository names (stored without `org/`) resolved against `classes.github_org`
  -- using separate predicates so Postgres can use `idx_repositories_github_bare_normalized_repo`.
  RETURN (
    EXISTS (
      SELECT 1
      FROM public.repositories r
      WHERE r.git_provider = 'github'
        AND r.repository IS NOT NULL
        AND coalesce(r.is_github_ready, false) = true
        AND lower(
          CASE
            WHEN strpos(btrim(r.repository, ' '), '/') > 0 THEN
              btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ')
            ELSE btrim(r.repository, ' ')
          END
        ) = v_full_name
    )
    OR EXISTS (
      SELECT 1
      FROM public.repositories r
      JOIN public.classes c ON c.id = r.class_id
      WHERE r.git_provider = 'github'
        AND r.repository IS NOT NULL
        AND coalesce(r.is_github_ready, false) = true
        AND strpos(btrim(r.repository, ' '), '/') = 0
        AND lower(btrim(r.repository, ' ')) = v_norm_repo
        AND c.github_org IS NOT NULL
        AND lower(btrim(c.github_org, ' ')) = v_norm_org
    )
    OR EXISTS (
      SELECT 1
      FROM public.assignments a
      WHERE a.git_provider = 'github'
        AND a.template_repo IS NOT NULL
        AND lower(
          CASE
            WHEN strpos(btrim(a.template_repo, ' '), '/') > 0 THEN
              btrim(split_part(btrim(a.template_repo, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(a.template_repo, ' ') FROM strpos(btrim(a.template_repo, ' '), '/') + 1), ' ')
            ELSE btrim(a.template_repo, ' ')
          END
        ) = v_full_name
        AND (
          p_archive_enqueued_at IS NULL
          OR a.created_at <= p_archive_enqueued_at
          OR a.latest_template_sha IS NOT NULL
          OR NOT EXISTS (
            SELECT 1
            FROM public.assignment_repo_setup ars
            WHERE ars.assignment_id = a.id
              AND ars.kind = 'handout'
              AND ars.state IN ('queued', 'in_progress', 'failed')
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM public.autograder ag
      WHERE ag.grader_repo IS NOT NULL
        AND lower(
          CASE
            WHEN strpos(btrim(ag.grader_repo, ' '), '/') > 0 THEN
              btrim(split_part(btrim(ag.grader_repo, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(ag.grader_repo, ' ') FROM strpos(btrim(ag.grader_repo, ' '), '/') + 1), ' ')
            ELSE btrim(ag.grader_repo, ' ')
          END
        ) = v_full_name
        AND (
          p_archive_enqueued_at IS NULL
          OR ag.created_at <= p_archive_enqueued_at
          OR ag.latest_autograder_sha IS NOT NULL
          OR NOT EXISTS (
            SELECT 1
            FROM public.assignment_repo_setup ars
            WHERE ars.assignment_id = ag.id
              AND ars.kind = 'solution'
              AND ars.state IN ('queued', 'in_progress', 'failed')
          )
        )
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.is_github_repository_in_use(text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_github_repository_in_use(text, text, timestamptz) TO service_role;

-- Returns true iff a live pending DB replacement owner (repositories row with is_github_ready = false
-- and non-empty group, or a newly-created assignment template/grader repo) was created around or after
-- `p_archive_enqueued_at`. Used by `archive_repo_and_lock` so a GitHub repository created after the
-- archive was enqueued is ONLY skipped when a live DB replacement actually exists — never when a
-- late stale `create_repo` from the deleted assignment finished after deletion and left an orphan.
CREATE OR REPLACE FUNCTION public.has_pending_github_repository_replacement(
  p_org text,
  p_repo text,
  p_archive_enqueued_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo_trimmed text := btrim(coalesce(p_repo, ''), ' ');
  v_org_trimmed text := btrim(coalesce(p_org, ''), ' ');
  v_full_name text;
  v_cutoff timestamptz;
BEGIN
  IF v_repo_trimmed = '' OR p_archive_enqueued_at IS NULL THEN
    RETURN false;
  END IF;

  IF strpos(v_repo_trimmed, '/') > 0 THEN
    v_full_name := lower(
      btrim(split_part(v_repo_trimmed, '/', 1), ' ')
      || '/'
      || btrim(substring(v_repo_trimmed FROM strpos(v_repo_trimmed, '/') + 1), ' ')
    );
  ELSE
    IF v_org_trimmed = '' THEN
      RETURN false;
    END IF;
    v_full_name := lower(v_org_trimmed || '/' || v_repo_trimmed);
  END IF;

  v_cutoff := p_archive_enqueued_at - interval '5 seconds';

  RETURN (
    EXISTS (
      SELECT 1
      FROM public.repositories r
      WHERE r.git_provider = 'github'
        AND r.repository IS NOT NULL
        AND lower(
          CASE
            WHEN strpos(btrim(r.repository, ' '), '/') > 0 THEN
              btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ')
            ELSE btrim(r.repository, ' ')
          END
        ) = v_full_name
        AND r.created_at > v_cutoff
        AND (
          r.assignment_group_id IS NULL
          OR r.archive_generation = 0
          OR EXISTS (
            SELECT 1
            FROM public.assignment_groups_members agm
            WHERE agm.assignment_group_id = r.assignment_group_id
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM public.assignments a
      WHERE a.git_provider = 'github'
        AND a.template_repo IS NOT NULL
        AND lower(
          CASE
            WHEN strpos(btrim(a.template_repo, ' '), '/') > 0 THEN
              btrim(split_part(btrim(a.template_repo, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(a.template_repo, ' ') FROM strpos(btrim(a.template_repo, ' '), '/') + 1), ' ')
            ELSE btrim(a.template_repo, ' ')
          END
        ) = v_full_name
        AND a.created_at > v_cutoff
    )
    OR EXISTS (
      SELECT 1
      FROM public.autograder ag
      WHERE ag.grader_repo IS NOT NULL
        AND lower(
          CASE
            WHEN strpos(btrim(ag.grader_repo, ' '), '/') > 0 THEN
              btrim(split_part(btrim(ag.grader_repo, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(ag.grader_repo, ' ') FROM strpos(btrim(ag.grader_repo, ' '), '/') + 1), ' ')
            ELSE btrim(ag.grader_repo, ' ')
          END
        ) = v_full_name
        AND ag.created_at > v_cutoff
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.has_pending_github_repository_replacement(text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_pending_github_repository_replacement(text, text, timestamptz) TO service_role;

-- Immutable expression helper for partial expression indexes on pgmq.q_async_calls and
-- pgmq.q_async_calls_low_priority so `claim_pending_github_archive_for_repo` performs an
-- O(log N) index lookup rather than scanning the entire backlog during interactive repo creation.
CREATE OR REPLACE FUNCTION public._github_archive_msg_full_name(p_message jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $$
  SELECT lower(
    CASE
      WHEN strpos(btrim(coalesce(p_message->'args'->>'repo', ''), ' '), '/') > 0 THEN
        btrim(split_part(btrim(p_message->'args'->>'repo', ' '), '/', 1), ' ')
        || '/'
        || btrim(substring(btrim(p_message->'args'->>'repo', ' ') FROM strpos(btrim(p_message->'args'->>'repo', ' '), '/') + 1), ' ')
      ELSE
        btrim(coalesce(p_message->'args'->>'org', ''), ' ')
        || '/'
        || btrim(coalesce(p_message->'args'->>'repo', ''), ' ')
    END
  );
$$;

REVOKE ALL ON FUNCTION public._github_archive_msg_full_name(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._github_archive_msg_full_name(jsonb) TO service_role;

-- Supporting partial/expression indexes on existing queue and catalog tables are created in the
-- follow-up migration `20261224180050_archive_repo_routing_indexes.sql` so this transaction's
-- `ALTER TABLE public.repositories ADD COLUMN` releases its `ACCESS EXCLUSIVE` lock promptly.

-- Lightweight per-repository creation lease table used by synchronous creation paths
-- (`assignment-create-all-repos`, `github-user-sync`, `autograder-create-repos-for-student`)
-- so `claim_pending_github_archive_for_repo` can serialize replacement creations against
-- in-flight synchronous creations (just like `pgmq.q_async_calls` does for async `create_repo`
-- jobs) until post-create ownership verification and any compensating archive enqueue finish.
CREATE TABLE IF NOT EXISTS public.github_repo_create_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL,
  lease_kind text NOT NULL DEFAULT 'create' CHECK (lease_kind IN ('create', 'create_active', 'permission_sync', 'handout_sync')),
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_github_repo_create_leases_full_name_expires
  ON public.github_repo_create_leases (full_name, expires_at);

ALTER TABLE public.github_repo_create_leases ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.github_repo_create_leases FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.github_repo_create_leases TO service_role;

CREATE OR REPLACE FUNCTION public.acquire_github_repo_create_lease(
  p_org text,
  p_repo text,
  p_started_at timestamptz DEFAULT NULL,
  p_ttl_seconds integer DEFAULT 300,
  p_lease_kind text DEFAULT 'create'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo_trimmed text := btrim(coalesce(p_repo, ''), ' ');
  v_org_trimmed text := btrim(coalesce(p_org, ''), ' ');
  v_lease_kind text := coalesce(nullif(btrim(coalesce(p_lease_kind, ''), ' '), ''), 'create');
  v_full_name text;
  v_lease_id uuid;
BEGIN
  IF v_lease_kind NOT IN ('create', 'create_active', 'permission_sync', 'handout_sync') THEN
    RAISE EXCEPTION 'Invalid github_repo_create_leases.lease_kind: %', v_lease_kind
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_repo_trimmed = '' THEN
    RETURN NULL;
  END IF;

  IF strpos(v_repo_trimmed, '/') > 0 THEN
    v_full_name := lower(
      btrim(split_part(v_repo_trimmed, '/', 1), ' ')
      || '/'
      || btrim(substring(v_repo_trimmed FROM strpos(v_repo_trimmed, '/') + 1), ' ')
    );
  ELSE
    IF v_org_trimmed = '' THEN
      RETURN NULL;
    END IF;
    v_full_name := lower(v_org_trimmed || '/' || v_repo_trimmed);
  END IF;

  -- Serialize `permission_sync` leases per repository so two concurrent permission syncs cannot
  -- read different membership snapshots and apply them to GitHub out of order.
  IF v_lease_kind = 'permission_sync' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('github_perm_sync_lease:' || v_full_name, 0));
  END IF;

  -- Opportunistically prune expired leases for this repository name.
  DELETE FROM public.github_repo_create_leases
  WHERE full_name = v_full_name
    AND expires_at <= clock_timestamp();

  IF v_lease_kind = 'permission_sync'
     AND EXISTS (
       SELECT 1
       FROM public.github_repo_create_leases l
       WHERE l.full_name = v_full_name
         AND l.lease_kind = 'permission_sync'
         AND l.expires_at > clock_timestamp()
     ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.github_repo_create_leases (full_name, lease_kind, started_at, expires_at)
  VALUES (
    v_full_name,
    v_lease_kind,
    coalesce(p_started_at, clock_timestamp()),
    clock_timestamp() + make_interval(secs => GREATEST(30, LEAST(coalesce(p_ttl_seconds, 300), 900)))
  )
  RETURNING id INTO v_lease_id;

  RETURN v_lease_id;
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_github_repo_create_lease(text, text, timestamptz, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_github_repo_create_lease(text, text, timestamptz, integer, text) TO service_role;

DROP FUNCTION IF EXISTS public.renew_github_repo_create_lease(uuid, integer);
CREATE OR REPLACE FUNCTION public.renew_github_repo_create_lease(
  p_lease_id uuid,
  p_ttl_seconds integer DEFAULT 300,
  p_promote_to_active boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_lease_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.github_repo_create_leases
  SET expires_at = clock_timestamp() + make_interval(secs => GREATEST(30, LEAST(coalesce(p_ttl_seconds, 300), 900))),
      lease_kind = CASE
        WHEN coalesce(p_promote_to_active, false) AND lease_kind = 'create' THEN 'create_active'
        ELSE lease_kind
      END
  WHERE id = p_lease_id
    AND expires_at > clock_timestamp();

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.renew_github_repo_create_lease(uuid, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renew_github_repo_create_lease(uuid, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.release_github_repo_create_lease(p_lease_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_lease_id IS NULL THEN
    RETURN false;
  END IF;

  DELETE FROM public.github_repo_create_leases
  WHERE id = p_lease_id;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.release_github_repo_create_lease(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_github_repo_create_lease(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.has_active_github_repo_create_lease(
  p_org text,
  p_repo text,
  p_before timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo_trimmed text := btrim(coalesce(p_repo, ''), ' ');
  v_org_trimmed text := btrim(coalesce(p_org, ''), ' ');
  v_full_name text;
BEGIN
  IF v_repo_trimmed = '' THEN
    RETURN false;
  END IF;

  IF strpos(v_repo_trimmed, '/') > 0 THEN
    v_full_name := lower(
      btrim(split_part(v_repo_trimmed, '/', 1), ' ')
      || '/'
      || btrim(substring(v_repo_trimmed FROM strpos(v_repo_trimmed, '/') + 1), ' ')
    );
  ELSE
    IF v_org_trimmed = '' THEN
      RETURN false;
    END IF;
    v_full_name := lower(v_org_trimmed || '/' || v_repo_trimmed);
  END IF;

  -- Always wait for any active `create_active` (creator already past its archive barrier),
  -- `permission_sync`, or `handout_sync` lease regardless of `p_before`: none of them ever wait
  -- on archival (zero deadlock risk), and waiting unconditionally eliminates the uncommitted-
  -- transaction window where an archive enqueued before cleanup commits has a timestamp earlier
  -- than a concurrent creator or sync that read the still-committed row.
  RETURN EXISTS (
    SELECT 1
    FROM public.github_repo_create_leases l
    WHERE l.full_name = v_full_name
      AND l.expires_at > clock_timestamp()
      AND (
        l.lease_kind IN ('create_active', 'permission_sync', 'handout_sync')
        OR p_before IS NULL
        OR l.started_at < p_before
      )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.has_active_github_repo_create_lease(text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_active_github_repo_create_lease(text, text, timestamptz) TO service_role;

-- Atomically insert a new GitHub group repository row ONLY while the requesting student is still
-- a member of the group, serialized with `leave_github_assignment_group` via the exact same lock
-- order (`assignments FOR SHARE` -> `assignment_groups FOR UPDATE`). Serializes against BOTH
-- `leave_github_assignment_group` (`FOR UPDATE`) and `INSERT INTO assignment_groups_members`
-- (FK `FOR KEY SHARE`) so:
--   1. A stale student request never inserts a generation-0 repository after the last member left.
--   2. When `p_park_if_empty = true` (used by `assignment-group-create`), if the creator already
--      left before this RPC runs, it durably inserts a parked archived row (`archive_generation = 1`,
--      `is_github_ready = false`, `synced_repo_sha = NULL`) and returns 0 rows so no GitHub repo is
--      created while the group is empty, while any subsequent invitee join or instructor move
--      immediately triggers `trg_reprovision_archived_github_group_repo_on_member_add`.
DROP FUNCTION IF EXISTS public.insert_github_group_repository_if_member(bigint, bigint, bigint, uuid, text, text);
DROP FUNCTION IF EXISTS public.insert_github_group_repository_if_member(bigint, bigint, bigint, uuid, text, text, boolean);
CREATE OR REPLACE FUNCTION public.insert_github_group_repository_if_member(
  p_class_id bigint,
  p_assignment_id bigint,
  p_assignment_group_id bigint,
  p_profile_id uuid,
  p_repository text,
  p_synced_handout_sha text DEFAULT NULL,
  p_park_if_empty boolean DEFAULT false
)
RETURNS TABLE (
  id bigint,
  created_at timestamptz,
  inserted boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1
  FROM public.assignments a
  WHERE a.id = p_assignment_id
    AND a.class_id = p_class_id
    AND a.archived_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM public.assignment_groups g
  WHERE g.id = p_assignment_group_id
    AND g.assignment_id = p_assignment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Require at least one remaining group member (not necessarily the original creator, since
  -- an invitee may have already joined before the creator left) under the group FOR UPDATE lock.
  IF NOT EXISTS (
    SELECT 1
    FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = p_assignment_group_id
  ) THEN
    IF p_park_if_empty THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.repositories r
        WHERE r.class_id = p_class_id
          AND r.assignment_id = p_assignment_id
          AND r.assignment_group_id = p_assignment_group_id
          AND r.git_provider = 'github'
      ) THEN
        BEGIN
          INSERT INTO public.repositories (
            class_id,
            assignment_group_id,
            assignment_id,
            repository,
            is_github_ready,
            archive_generation,
            synced_repo_sha,
            synced_handout_sha,
            reprovisioning_started_at
          ) VALUES (
            p_class_id,
            p_assignment_group_id,
            p_assignment_id,
            p_repository,
            false,
            1,
            NULL,
            NULL,
            NULL
          );
        EXCEPTION
          WHEN unique_violation THEN
            IF NOT EXISTS (
              SELECT 1
              FROM public.repositories r
              WHERE r.class_id = p_class_id
                AND r.assignment_id = p_assignment_id
                AND r.assignment_group_id = p_assignment_group_id
                AND r.git_provider = 'github'
                AND lower(btrim(r.repository, ' ')) = lower(btrim(p_repository, ' '))
            ) THEN
              RAISE;
            END IF;
        END;
      END IF;
    END IF;
    RETURN;
  END IF;

  -- Idempotent across concurrent creators for the SAME `(class_id, assignment_id, assignment_group_id)`
  -- while distinguishing the single winning inserter (`inserted = true`) from concurrent callers
  -- (`inserted = false`) so only one synchronous caller races GitHub provisioning. Still raises
  -- `unique_violation` if an unrelated owner holds `p_repository`.
  RETURN QUERY
  SELECT r.id, r.created_at, false
  FROM public.repositories r
  WHERE r.class_id = p_class_id
    AND r.assignment_id = p_assignment_id
    AND r.assignment_group_id = p_assignment_group_id
    AND r.git_provider = 'github'
    AND lower(btrim(r.repository, ' ')) = lower(btrim(p_repository, ' '))
  LIMIT 1;
  IF FOUND THEN
    RETURN;
  END IF;

  BEGIN
    RETURN QUERY
    INSERT INTO public.repositories (
      class_id,
      assignment_group_id,
      assignment_id,
      repository,
      synced_handout_sha
    ) VALUES (
      p_class_id,
      p_assignment_group_id,
      p_assignment_id,
      p_repository,
      p_synced_handout_sha
    )
    RETURNING repositories.id, repositories.created_at, true;
    RETURN;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN QUERY
      SELECT r.id, r.created_at, false
      FROM public.repositories r
      WHERE r.class_id = p_class_id
        AND r.assignment_id = p_assignment_id
        AND r.assignment_group_id = p_assignment_group_id
        AND r.git_provider = 'github'
        AND lower(btrim(r.repository, ' ')) = lower(btrim(p_repository, ' '))
      LIMIT 1;
      IF FOUND THEN
        RETURN;
      END IF;
      RAISE;
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.insert_github_group_repository_if_member(bigint, bigint, bigint, uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insert_github_group_repository_if_member(bigint, bigint, bigint, uuid, text, text, boolean) TO service_role;

-- Legacy retained group-repository backfill runs in the follow-up migration
-- `20261224180100_backfill_legacy_archived_group_repos.sql` so historical `pgmq.a_async_calls`
-- scans never execute while holding the `ACCESS EXCLUSIVE` lock from `ALTER TABLE repositories`.

-- Atomically inspect and claim any pending `archive_repo_and_lock` messages for (p_org, p_repo)
-- across `async_calls` and `async_calls_low_priority` before repository creation runs, so a
-- recreated assignment on `async_calls` never overtakes a pending low-priority archive and
-- adopts deleted repository contents.
--
-- Guards:
--   1. If `p_create_enqueued_at` is set and a matching archive has a newer effective enqueue
--      timestamp (`original_enqueued_at > p_create_enqueued_at`), returns `superseded` without
--      consuming the deletion's archive so a stale `create_repo` cannot undo a newer delete.
--   2. If an independent established live owner still owns the repository
--      (`is_github_repository_in_use(p_org, p_repo, v_latest)`), retires the redundant
--      archive messages (completing their `api_gateway_calls` rows) and returns `none`
--      without touching the shared live repository.
--   3. If any matching archive is currently in flight, returns `in_flight` so creation retries.
--   4. Returns per-message `(msg_id, read_ct)` pairs and the exact `claim_vt` lease timestamp so
--      `extend_claimed_github_archives` and `finish_claimed_github_archives` can renew and fence
--      completion/release against expired or stolen claims.
--   5. When `p_debug_id_prefix` is supplied (e.g. `assignment-delete-<id>-` from synchronous
--      assignment deletion), ONLY claims archive messages carrying that prefix so synchronous
--      deletion can never claim a later replacement assignment's archive job.
--
-- Returns JSONB:
--   { "status": "none" }
--   { "status": "superseded" }
--   { "status": "in_flight" }
--   { "status": "dead_lettered", "enqueued_at": timestamptz }
--   {
--     "status": "claimed",
--     "main_claims": [{ "msg_id": bigint, "read_ct": int }],
--     "low_priority_claims": [{ "msg_id": bigint, "read_ct": int }],
--     "claim_vt": timestamptz,
--     "enqueued_at": timestamptz
--   }
DROP FUNCTION IF EXISTS public.claim_pending_github_archive_for_repo(text, text, timestamptz, text);
CREATE OR REPLACE FUNCTION public.claim_pending_github_archive_for_repo(
  p_org text,
  p_repo text,
  p_create_enqueued_at timestamptz DEFAULT NULL,
  p_debug_id_prefix text DEFAULT NULL,
  p_exclude_lease_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo_trimmed text := btrim(coalesce(p_repo, ''), ' ');
  v_org_trimmed text := btrim(coalesce(p_org, ''), ' ');
  v_full_name text;
  v_main_in_flight boolean := false;
  v_low_in_flight boolean := false;
  v_main_newer boolean := false;
  v_low_newer boolean := false;
  v_dlq_exists boolean := false;
  v_dlq_newer boolean := false;
  v_dlq_latest timestamptz;
  v_main_ids bigint[] := ARRAY[]::bigint[];
  v_low_ids bigint[] := ARRAY[]::bigint[];
  v_main_latest timestamptz;
  v_low_latest timestamptz;
  v_latest timestamptz;
  v_main_expected_ids bigint[] := ARRAY[]::bigint[];
  v_low_expected_ids bigint[] := ARRAY[]::bigint[];
  v_expected_repo_ids bigint[];
  v_claim_vt timestamptz;
  v_main_claims jsonb := '[]'::jsonb;
  v_low_claims jsonb := '[]'::jsonb;
BEGIN
  IF v_repo_trimmed = '' THEN
    RETURN jsonb_build_object('status', 'none');
  END IF;

  IF strpos(v_repo_trimmed, '/') > 0 THEN
    v_full_name := lower(
      btrim(split_part(v_repo_trimmed, '/', 1), ' ')
      || '/'
      || btrim(substring(v_repo_trimmed FROM strpos(v_repo_trimmed, '/') + 1), ' ')
    );
  ELSE
    IF v_org_trimmed = '' THEN
      RETURN jsonb_build_object('status', 'none');
    END IF;
    v_full_name := lower(v_org_trimmed || '/' || v_repo_trimmed);
  END IF;

  -- Serialize with concurrent `requeue_claimed_github_archive` transactions for the same
  -- repository so a READ COMMITTED scan never observes a deleted original before the
  -- replacement message is visible. Non-blocking (`pg_try_advisory_xact_lock`) avoids deadlocks
  -- and signals contention via `in_flight`.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('github_archive:' || v_full_name, 0)) THEN
    RETURN jsonb_build_object('status', 'in_flight');
  END IF;

  -- Check for strictly older active creators (async in `q_async_calls` OR synchronous via
  -- `github_repo_create_leases`) BEFORE scanning archives. Under READ COMMITTED, an older creator
  -- always enqueues any compensating archive BEFORE retiring its message / releasing its lease,
  -- so checking creators first guarantees that either this check sees the older creator (`in_flight`)
  -- or the subsequent archive scan sees its compensating archive with zero snapshot gap.
  IF p_create_enqueued_at IS NOT NULL AND p_debug_id_prefix IS NULL THEN
    IF EXISTS (
      SELECT 1
      FROM pgmq.q_async_calls q
      WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
        AND lower(btrim(coalesce(q.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(q.message->'args'->>'repoName', ''), ' ')) = v_full_name
        AND coalesce(
              CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
                THEN (q.message->>'original_enqueued_at')::timestamptz
              END,
              q.enqueued_at
            ) < p_create_enqueued_at
    ) OR EXISTS (
      SELECT 1
      FROM pgmq.q_async_calls_low_priority q
      WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
        AND lower(btrim(coalesce(q.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(q.message->'args'->>'repoName', ''), ' ')) = v_full_name
        AND coalesce(
              CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
                THEN (q.message->>'original_enqueued_at')::timestamptz
              END,
              q.enqueued_at
            ) < p_create_enqueued_at
    ) OR EXISTS (
      SELECT 1
      FROM public.github_repo_create_leases l
      WHERE l.full_name = v_full_name
        AND l.expires_at > clock_timestamp()
        AND (p_exclude_lease_id IS NULL OR l.id <> p_exclude_lease_id)
        AND (l.lease_kind IN ('create_active', 'permission_sync', 'handout_sync') OR l.started_at < p_create_enqueued_at)
    ) THEN
      RETURN jsonb_build_object('status', 'in_flight');
    END IF;
  END IF;

  BEGIN
    WITH matched AS (
      SELECT
        q.msg_id,
        q.read_ct,
        q.vt,
        coalesce(
          CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
            THEN (q.message->>'original_enqueued_at')::timestamptz
          END,
          q.enqueued_at
        ) AS eff_enqueued_at,
        q.message
      FROM pgmq.q_async_calls q
      WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND public._github_archive_msg_full_name(q.message) = v_full_name
        AND (p_debug_id_prefix IS NULL OR starts_with(coalesce(q.message->>'debug_id', ''), p_debug_id_prefix))
      ORDER BY q.msg_id ASC
      FOR UPDATE OF q NOWAIT
    ),
    expected_ids AS (
      SELECT DISTINCT id_val
      FROM matched m
      CROSS JOIN LATERAL (
        SELECT (m.message->'args'->>'expected_repo_id')::bigint AS id_val
        WHERE (m.message->'args'->>'expected_repo_id') ~ '^[1-9][0-9]{0,17}$'
        UNION ALL
        SELECT elem::bigint AS id_val
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(m.message->'args'->'expected_repo_ids') = 'array'
              THEN m.message->'args'->'expected_repo_ids'
            ELSE '[]'::jsonb
          END
        ) AS elem
        WHERE elem ~ '^[1-9][0-9]{0,17}$'
      ) ids
      WHERE m.vt <= clock_timestamp()
    )
    SELECT
      coalesce(bool_or(vt > clock_timestamp()), false),
      coalesce(bool_or(p_create_enqueued_at IS NOT NULL AND eff_enqueued_at > p_create_enqueued_at), false),
      coalesce(array_agg(msg_id ORDER BY msg_id) FILTER (WHERE vt <= clock_timestamp()), ARRAY[]::bigint[]),
      max(eff_enqueued_at),
      coalesce((SELECT array_agg(id_val ORDER BY id_val) FROM expected_ids), ARRAY[]::bigint[])
    INTO v_main_in_flight, v_main_newer, v_main_ids, v_main_latest, v_main_expected_ids
    FROM matched;

    WITH matched AS (
      SELECT
        q.msg_id,
        q.read_ct,
        q.vt,
        coalesce(
          CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
            THEN (q.message->>'original_enqueued_at')::timestamptz
          END,
          q.enqueued_at
        ) AS eff_enqueued_at,
        q.message
      FROM pgmq.q_async_calls_low_priority q
      WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND public._github_archive_msg_full_name(q.message) = v_full_name
        AND (p_debug_id_prefix IS NULL OR starts_with(coalesce(q.message->>'debug_id', ''), p_debug_id_prefix))
      ORDER BY q.msg_id ASC
      FOR UPDATE OF q NOWAIT
    ),
    expected_ids AS (
      SELECT DISTINCT id_val
      FROM matched m
      CROSS JOIN LATERAL (
        SELECT (m.message->'args'->>'expected_repo_id')::bigint AS id_val
        WHERE (m.message->'args'->>'expected_repo_id') ~ '^[1-9][0-9]{0,17}$'
        UNION ALL
        SELECT elem::bigint AS id_val
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(m.message->'args'->'expected_repo_ids') = 'array'
              THEN m.message->'args'->'expected_repo_ids'
            ELSE '[]'::jsonb
          END
        ) AS elem
        WHERE elem ~ '^[1-9][0-9]{0,17}$'
      ) ids
      WHERE m.vt <= clock_timestamp()
    )
    SELECT
      coalesce(bool_or(vt > clock_timestamp()), false),
      coalesce(bool_or(p_create_enqueued_at IS NOT NULL AND eff_enqueued_at > p_create_enqueued_at), false),
      coalesce(array_agg(msg_id ORDER BY msg_id) FILTER (WHERE vt <= clock_timestamp()), ARRAY[]::bigint[]),
      max(eff_enqueued_at),
      coalesce((SELECT array_agg(id_val ORDER BY id_val) FROM expected_ids), ARRAY[]::bigint[])
    INTO v_low_in_flight, v_low_newer, v_low_ids, v_low_latest, v_low_expected_ids
    FROM matched;
  EXCEPTION
    WHEN lock_not_available THEN
      RETURN jsonb_build_object('status', 'in_flight');
  END;

  -- Also inspect `pgmq.q_async_calls_dlq` so a dead-lettered archive never disappears from the
  -- creation gate and lets a replacement `create_repo` adopt stale contents from an unarchived repo.
  SELECT
    coalesce(count(*) > 0, false),
    coalesce(bool_or(p_create_enqueued_at IS NOT NULL AND eff_enqueued_at > p_create_enqueued_at), false),
    max(eff_enqueued_at)
  INTO v_dlq_exists, v_dlq_newer, v_dlq_latest
  FROM (
    SELECT
      coalesce(
        CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
          THEN (q.message->>'original_enqueued_at')::timestamptz
        END,
        q.enqueued_at
      ) AS eff_enqueued_at
    FROM pgmq.q_async_calls_dlq q
    WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
      AND public._github_archive_msg_full_name(q.message) = v_full_name
      AND (p_debug_id_prefix IS NULL OR starts_with(coalesce(q.message->>'debug_id', ''), p_debug_id_prefix))
  ) dlq_matched;

  IF v_main_newer OR v_low_newer OR v_dlq_newer THEN
    RETURN jsonb_build_object('status', 'superseded');
  END IF;

  IF v_main_in_flight OR v_low_in_flight THEN
    RETURN jsonb_build_object('status', 'in_flight');
  END IF;

  IF v_dlq_exists THEN
    IF NOT public.is_github_repository_in_use(p_org, p_repo, GREATEST(v_main_latest, v_low_latest, v_dlq_latest)) THEN
      RETURN jsonb_build_object('status', 'dead_lettered', 'enqueued_at', v_dlq_latest);
    END IF;
  END IF;

  IF coalesce(cardinality(v_main_ids), 0) = 0 AND coalesce(cardinality(v_low_ids), 0) = 0 THEN
    RETURN jsonb_build_object('status', 'none');
  END IF;

  -- Preserve the newest effective enqueue timestamp across coalesced archive jobs so an older
  -- stale archive cannot cause a newer deletion to be skipped as "recreated after enqueue".
  v_latest := GREATEST(v_main_latest, v_low_latest);
  -- For synchronous deletion claims (`p_debug_id_prefix IS NOT NULL`), also respect any older
  -- active creator or permission-sync lease so synchronous DELETE does not race an in-flight
  -- create_repo or sync_repo_permissions call (leaving cleanup to the background archive job).
  IF p_debug_id_prefix IS NOT NULL
     AND public.has_active_github_repo_create_lease(p_org, p_repo, v_latest) THEN
    RETURN jsonb_build_object('status', 'in_flight');
  END IF;
  v_claim_vt := clock_timestamp() + interval '120 seconds';

  -- Always preserve verified `expected_repo_id` fences when coalescing archive jobs (e.g., an
  -- earlier unconstrained group-leave archive overlapping a verified assignment-deletion archive
  -- for the same repository name) so an unverified occupying repository is never archived blindly.
  SELECT nullif(coalesce(array_agg(DISTINCT x ORDER BY x), ARRAY[]::bigint[]), ARRAY[]::bigint[])
  INTO v_expected_repo_ids
  FROM unnest(v_main_expected_ids || v_low_expected_ids) AS x;

  IF coalesce(cardinality(v_main_ids), 0) > 0 THEN
    WITH updated AS (
      UPDATE pgmq.q_async_calls
      SET vt = v_claim_vt,
          read_ct = read_ct + 1
      WHERE msg_id = ANY (v_main_ids)
      RETURNING msg_id, read_ct
    )
    SELECT coalesce(
      jsonb_agg(jsonb_build_object('msg_id', msg_id, 'read_ct', read_ct) ORDER BY msg_id),
      '[]'::jsonb
    )
    INTO v_main_claims
    FROM updated;
  END IF;

  IF coalesce(cardinality(v_low_ids), 0) > 0 THEN
    WITH updated AS (
      UPDATE pgmq.q_async_calls_low_priority
      SET vt = v_claim_vt,
          read_ct = read_ct + 1
      WHERE msg_id = ANY (v_low_ids)
      RETURNING msg_id, read_ct
    )
    SELECT coalesce(
      jsonb_agg(jsonb_build_object('msg_id', msg_id, 'read_ct', read_ct) ORDER BY msg_id),
      '[]'::jsonb
    )
    INTO v_low_claims
    FROM updated;
  END IF;

  -- If an independent established live owner still references this repository (e.g. a shared
  -- template or grader repo), retire the redundant archive messages cleanly without revoking
  -- or renaming the shared repository.
  IF public.is_github_repository_in_use(p_org, p_repo, v_latest) THEN
    PERFORM public.finish_claimed_github_archives(v_main_claims, v_low_claims, v_claim_vt, true);
    RETURN jsonb_build_object('status', 'none');
  END IF;

  RETURN jsonb_build_object(
    'status', 'claimed',
    'main_claims', v_main_claims,
    'low_priority_claims', v_low_claims,
    'claim_vt', v_claim_vt,
    'enqueued_at', v_latest,
    'expected_repo_ids', CASE WHEN v_expected_repo_ids IS NOT NULL THEN to_jsonb(v_expected_repo_ids) ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_pending_github_archive_for_repo(text, text, timestamptz, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_github_archive_for_repo(text, text, timestamptz, text, uuid) TO service_role;

-- Return all distinct verified `expected_repo_id` values present on overlapping archive messages
-- for `p_org`/`p_repo` across `async_calls`, `async_calls_low_priority`, and `async_calls_dlq`.
-- Background archive workers call this when processing an unfenced archive message so they honor
-- any overlapping ID-fenced archive (matching `claim_pending_github_archive_for_repo`) and never
-- independently pin or archive an unrelated repository occupying the same name.
CREATE OR REPLACE FUNCTION public.get_overlapping_github_archive_expected_repo_ids(
  p_org text,
  p_repo text
)
RETURNS bigint[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo_trimmed text := btrim(coalesce(p_repo, ''), ' ');
  v_org_trimmed text := btrim(coalesce(p_org, ''), ' ');
  v_full_name text;
  v_ids bigint[];
BEGIN
  IF v_repo_trimmed = '' THEN
    RETURN ARRAY[]::bigint[];
  END IF;

  IF strpos(v_repo_trimmed, '/') > 0 THEN
    v_full_name := lower(
      btrim(split_part(v_repo_trimmed, '/', 1), ' ')
      || '/'
      || btrim(substring(v_repo_trimmed FROM strpos(v_repo_trimmed, '/') + 1), ' ')
    );
  ELSE
    IF v_org_trimmed = '' THEN
      RETURN ARRAY[]::bigint[];
    END IF;
    v_full_name := lower(v_org_trimmed || '/' || v_repo_trimmed);
  END IF;

  SELECT coalesce(array_agg(DISTINCT expected_id ORDER BY expected_id), ARRAY[]::bigint[])
  INTO v_ids
  FROM (
    SELECT ids.expected_id
    FROM (
      SELECT q.message
      FROM pgmq.q_async_calls q
      WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND public._github_archive_msg_full_name(q.message) = v_full_name
      UNION ALL
      SELECT q.message
      FROM pgmq.q_async_calls_low_priority q
      WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND public._github_archive_msg_full_name(q.message) = v_full_name
      UNION ALL
      SELECT q.message
      FROM pgmq.q_async_calls_dlq q
      WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND public._github_archive_msg_full_name(q.message) = v_full_name
    ) all_msgs
    CROSS JOIN LATERAL (
      SELECT (all_msgs.message->'args'->>'expected_repo_id')::bigint AS expected_id
      WHERE (all_msgs.message->'args'->>'expected_repo_id') ~ '^[1-9][0-9]{0,17}$'
      UNION ALL
      SELECT elem::bigint AS expected_id
      FROM jsonb_array_elements_text(
        CASE
          WHEN jsonb_typeof(all_msgs.message->'args'->'expected_repo_ids') = 'array'
            THEN all_msgs.message->'args'->'expected_repo_ids'
          ELSE '[]'::jsonb
        END
      ) AS elem
      WHERE elem ~ '^[1-9][0-9]{0,17}$'
    ) ids
  ) overlapping;

  RETURN v_ids;
END;
$$;

REVOKE ALL ON FUNCTION public.get_overlapping_github_archive_expected_repo_ids(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_overlapping_github_archive_expected_repo_ids(text, text) TO service_role;

-- Extend visibility timeout by 120 seconds for an active archive claim during long-running
-- revocations, strictly fenced on (msg_id, read_ct, vt = p_claim_vt, vt > clock_timestamp()).
-- When `p_expected_repo_id` is supplied, atomically stamps `args.expected_repo_id` onto owned
-- archive messages that do not yet carry one so any subsequent redelivery stays fenced to the
-- original immutable GitHub repository ID.
-- Returns the new claim_vt on success, or NULL if ownership was lost / claim expired.
DROP FUNCTION IF EXISTS public.extend_claimed_github_archives(jsonb, jsonb, timestamptz);
CREATE OR REPLACE FUNCTION public.extend_claimed_github_archives(
  p_main_claims jsonb DEFAULT '[]'::jsonb,
  p_low_priority_claims jsonb DEFAULT '[]'::jsonb,
  p_claim_vt timestamptz DEFAULT NULL,
  p_expected_repo_id bigint DEFAULT NULL
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_expected_main_count integer := 0;
  v_expected_low_count integer := 0;
  v_owned_main_ids bigint[] := ARRAY[]::bigint[];
  v_owned_low_ids bigint[] := ARRAY[]::bigint[];
  v_new_claim_vt timestamptz;
BEGIN
  IF p_claim_vt IS NULL OR p_claim_vt <= clock_timestamp() THEN
    RETURN NULL;
  END IF;

  IF jsonb_typeof(coalesce(p_main_claims, '[]'::jsonb)) <> 'array'
     OR jsonb_typeof(coalesce(p_low_priority_claims, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'p_main_claims and p_low_priority_claims must be JSON arrays'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT count(DISTINCT (elem->>'msg_id')::bigint)::integer
  INTO v_expected_main_count
  FROM jsonb_array_elements(coalesce(p_main_claims, '[]'::jsonb)) AS elem;

  SELECT count(DISTINCT (elem->>'msg_id')::bigint)::integer
  INTO v_expected_low_count
  FROM jsonb_array_elements(coalesce(p_low_priority_claims, '[]'::jsonb)) AS elem;

  v_new_claim_vt := clock_timestamp() + interval '120 seconds';

  IF v_expected_main_count = 0 AND v_expected_low_count = 0 THEN
    RETURN v_new_claim_vt;
  END IF;

  IF v_expected_main_count > 0 THEN
    WITH expected AS (
      SELECT DISTINCT
        (elem->>'msg_id')::bigint AS msg_id,
        (elem->>'read_ct')::integer AS read_ct
      FROM jsonb_array_elements(coalesce(p_main_claims, '[]'::jsonb)) AS elem
    ),
    locked AS (
      SELECT q.msg_id
      FROM pgmq.q_async_calls q
      JOIN expected e ON e.msg_id = q.msg_id
      WHERE q.vt = p_claim_vt
        AND q.read_ct = e.read_ct
        AND q.vt > clock_timestamp()
      ORDER BY q.msg_id ASC
      FOR UPDATE OF q
    )
    SELECT coalesce(array_agg(msg_id ORDER BY msg_id), ARRAY[]::bigint[])
    INTO v_owned_main_ids
    FROM locked;
  END IF;

  IF v_expected_low_count > 0 THEN
    WITH expected AS (
      SELECT DISTINCT
        (elem->>'msg_id')::bigint AS msg_id,
        (elem->>'read_ct')::integer AS read_ct
      FROM jsonb_array_elements(coalesce(p_low_priority_claims, '[]'::jsonb)) AS elem
    ),
    locked AS (
      SELECT q.msg_id
      FROM pgmq.q_async_calls_low_priority q
      JOIN expected e ON e.msg_id = q.msg_id
      WHERE q.vt = p_claim_vt
        AND q.read_ct = e.read_ct
        AND q.vt > clock_timestamp()
      ORDER BY q.msg_id ASC
      FOR UPDATE OF q
    )
    SELECT coalesce(array_agg(msg_id ORDER BY msg_id), ARRAY[]::bigint[])
    INTO v_owned_low_ids
    FROM locked;
  END IF;

  IF coalesce(cardinality(v_owned_main_ids), 0) <> v_expected_main_count
     OR coalesce(cardinality(v_owned_low_ids), 0) <> v_expected_low_count THEN
    RETURN NULL;
  END IF;

  IF coalesce(cardinality(v_owned_main_ids), 0) > 0 THEN
    UPDATE pgmq.q_async_calls
    SET vt = v_new_claim_vt,
        message = CASE
          WHEN p_expected_repo_id IS NOT NULL
               AND (message->'args'->>'expected_repo_id') IS NULL
            THEN jsonb_set(
                   jsonb_set(message, '{args,expected_repo_id}', to_jsonb(p_expected_repo_id), true),
                   '{method}',
                   '"archive_repo_and_lock_v2"'::jsonb,
                   true
                 )
          ELSE message
        END
    WHERE msg_id = ANY (v_owned_main_ids);
  END IF;

  IF coalesce(cardinality(v_owned_low_ids), 0) > 0 THEN
    UPDATE pgmq.q_async_calls_low_priority
    SET vt = v_new_claim_vt,
        message = CASE
          WHEN p_expected_repo_id IS NOT NULL
               AND (message->'args'->>'expected_repo_id') IS NULL
            THEN jsonb_set(
                   jsonb_set(message, '{args,expected_repo_id}', to_jsonb(p_expected_repo_id), true),
                   '{method}',
                   '"archive_repo_and_lock_v2"'::jsonb,
                   true
                 )
          ELSE message
        END
    WHERE msg_id = ANY (v_owned_low_ids);
  END IF;

  RETURN v_new_claim_vt;
END;
$$;

REVOKE ALL ON FUNCTION public.extend_claimed_github_archives(jsonb, jsonb, timestamptz, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.extend_claimed_github_archives(jsonb, jsonb, timestamptz, bigint) TO service_role;

-- Archive (on success, finalizing api_gateway_calls metrics) or release visibility timeout
-- (on failure) for archive messages claimed by claim_pending_github_archive_for_repo.
-- Fences every mutation on (msg_id, read_ct, vt = p_claim_vt, vt > clock_timestamp()) so an
-- expired claim can never archive or release messages reclaimed by another worker.
-- Returns true iff all claimed messages were still owned and finalized; false if ownership was lost.
CREATE OR REPLACE FUNCTION public.finish_claimed_github_archives(
  p_main_claims jsonb DEFAULT '[]'::jsonb,
  p_low_priority_claims jsonb DEFAULT '[]'::jsonb,
  p_claim_vt timestamptz DEFAULT NULL,
  p_archive boolean DEFAULT true
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_expected_main_count integer := 0;
  v_expected_low_count integer := 0;
  v_owned_main_ids bigint[] := ARRAY[]::bigint[];
  v_owned_low_ids bigint[] := ARRAY[]::bigint[];
BEGIN
  IF p_claim_vt IS NULL OR p_claim_vt <= clock_timestamp() THEN
    RETURN false;
  END IF;

  IF jsonb_typeof(coalesce(p_main_claims, '[]'::jsonb)) <> 'array'
     OR jsonb_typeof(coalesce(p_low_priority_claims, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'p_main_claims and p_low_priority_claims must be JSON arrays'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT count(DISTINCT (elem->>'msg_id')::bigint)::integer
  INTO v_expected_main_count
  FROM jsonb_array_elements(coalesce(p_main_claims, '[]'::jsonb)) AS elem;

  SELECT count(DISTINCT (elem->>'msg_id')::bigint)::integer
  INTO v_expected_low_count
  FROM jsonb_array_elements(coalesce(p_low_priority_claims, '[]'::jsonb)) AS elem;

  IF v_expected_main_count = 0 AND v_expected_low_count = 0 THEN
    RETURN true;
  END IF;

  IF v_expected_main_count > 0 THEN
    WITH expected AS (
      SELECT DISTINCT
        (elem->>'msg_id')::bigint AS msg_id,
        (elem->>'read_ct')::integer AS read_ct
      FROM jsonb_array_elements(coalesce(p_main_claims, '[]'::jsonb)) AS elem
    ),
    locked AS (
      SELECT q.msg_id
      FROM pgmq.q_async_calls q
      JOIN expected e ON e.msg_id = q.msg_id
      WHERE q.vt = p_claim_vt
        AND q.read_ct = e.read_ct
        AND q.vt > clock_timestamp()
      ORDER BY q.msg_id ASC
      FOR UPDATE OF q
    )
    SELECT coalesce(array_agg(msg_id ORDER BY msg_id), ARRAY[]::bigint[])
    INTO v_owned_main_ids
    FROM locked;
  END IF;

  IF v_expected_low_count > 0 THEN
    WITH expected AS (
      SELECT DISTINCT
        (elem->>'msg_id')::bigint AS msg_id,
        (elem->>'read_ct')::integer AS read_ct
      FROM jsonb_array_elements(coalesce(p_low_priority_claims, '[]'::jsonb)) AS elem
    ),
    locked AS (
      SELECT q.msg_id
      FROM pgmq.q_async_calls_low_priority q
      JOIN expected e ON e.msg_id = q.msg_id
      WHERE q.vt = p_claim_vt
        AND q.read_ct = e.read_ct
        AND q.vt > clock_timestamp()
      ORDER BY q.msg_id ASC
      FOR UPDATE OF q
    )
    SELECT coalesce(array_agg(msg_id ORDER BY msg_id), ARRAY[]::bigint[])
    INTO v_owned_low_ids
    FROM locked;
  END IF;

  IF coalesce(p_archive, true) THEN
    IF coalesce(cardinality(v_owned_main_ids), 0) <> v_expected_main_count
       OR coalesce(cardinality(v_owned_low_ids), 0) <> v_expected_low_count THEN
      RETURN false;
    END IF;

    IF coalesce(cardinality(v_owned_main_ids), 0) > 0 THEN
      UPDATE public.api_gateway_calls agc
      SET status_code = 200,
          latency_ms = LEAST(
            2147483647,
            GREATEST(
              0,
              floor(extract(epoch FROM (
                clock_timestamp() - coalesce(
                  CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
                    THEN (q.message->>'original_enqueued_at')::timestamptz
                  END,
                  q.enqueued_at
                )
              )) * 1000)
            )
          )::integer,
          message_processed_at = clock_timestamp()
      FROM pgmq.q_async_calls q
      WHERE q.msg_id = ANY (v_owned_main_ids)
        AND (q.message->>'log_id') ~ '^[0-9]{1,18}$'
        AND agc.id = (q.message->>'log_id')::bigint;

      PERFORM pgmq.archive('async_calls', v_owned_main_ids);
    END IF;

    IF coalesce(cardinality(v_owned_low_ids), 0) > 0 THEN
      UPDATE public.api_gateway_calls agc
      SET status_code = 200,
          latency_ms = LEAST(
            2147483647,
            GREATEST(
              0,
              floor(extract(epoch FROM (
                clock_timestamp() - coalesce(
                  CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
                    THEN (q.message->>'original_enqueued_at')::timestamptz
                  END,
                  q.enqueued_at
                )
              )) * 1000)
            )
          )::integer,
          message_processed_at = clock_timestamp()
      FROM pgmq.q_async_calls_low_priority q
      WHERE q.msg_id = ANY (v_owned_low_ids)
        AND (q.message->>'log_id') ~ '^[0-9]{1,18}$'
        AND agc.id = (q.message->>'log_id')::bigint;

      PERFORM pgmq.archive('async_calls_low_priority', v_owned_low_ids);
    END IF;

    RETURN true;
  END IF;

  -- Release visibility timeout only for messages still owned by this claim, and restore the
  -- `read_ct` increment added by `claim_pending_github_archive_for_repo` so repeated transient
  -- synchronous drain failures never exhaust the background worker's poison-pill `read_ct` budget.
  IF coalesce(cardinality(v_owned_main_ids), 0) > 0 THEN
    UPDATE pgmq.q_async_calls
    SET vt = clock_timestamp(),
        read_ct = GREATEST(0, read_ct - 1)
    WHERE msg_id = ANY (v_owned_main_ids);
  END IF;

  IF coalesce(cardinality(v_owned_low_ids), 0) > 0 THEN
    UPDATE pgmq.q_async_calls_low_priority
    SET vt = clock_timestamp(),
        read_ct = GREATEST(0, read_ct - 1)
    WHERE msg_id = ANY (v_owned_low_ids);
  END IF;

  RETURN coalesce(cardinality(v_owned_main_ids), 0) = v_expected_main_count
     AND coalesce(cardinality(v_owned_low_ids), 0) = v_expected_low_count;
END;
$$;

REVOKE ALL ON FUNCTION public.finish_claimed_github_archives(jsonb, jsonb, timestamptz, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_claimed_github_archives(jsonb, jsonb, timestamptz, boolean) TO service_role;

-- Atomically requeue (or dead-letter) and archive an owned `archive_repo_and_lock` queue
-- message strictly while `(msg_id, read_ct, vt = p_claim_vt, vt > clock_timestamp())` still
-- holds the lease. Prevents a slow background worker whose visibility timeout expired from
-- sending a duplicate retry/DLQ entry or archiving a message reclaimed by another worker.
-- Returns true iff the claim was still valid and the operation committed; false otherwise.
CREATE OR REPLACE FUNCTION public.requeue_claimed_github_archive(
  p_queue_name text,
  p_msg_id bigint,
  p_read_ct integer,
  p_claim_vt timestamptz,
  p_new_message jsonb DEFAULT NULL,
  p_delay_seconds integer DEFAULT 0,
  p_dest_queue_name text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_dest_queue text := coalesce(p_dest_queue_name, p_queue_name);
  v_full_name text;
  v_locked_id bigint;
  v_orig_message jsonb;
  v_merged_message jsonb;
  v_dlq_class_id bigint;
  v_dlq_log_id bigint;
  v_dlq_retry_count integer;
BEGIN
  IF p_queue_name NOT IN ('async_calls', 'async_calls_low_priority') THEN
    RAISE EXCEPTION 'Invalid source queue name for archive requeue: %', coalesce(p_queue_name, '<null>')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_dest_queue NOT IN ('async_calls', 'async_calls_low_priority', 'async_calls_dlq') THEN
    RAISE EXCEPTION 'Invalid destination queue name for archive requeue: %', coalesce(v_dest_queue, '<null>')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_msg_id IS NULL OR p_read_ct IS NULL OR p_claim_vt IS NULL OR p_claim_vt <= clock_timestamp() THEN
    RETURN false;
  END IF;

  -- Resolve the normalized target repo name and acquire the per-repo advisory transaction lock
  -- before mutating the queue so `claim_pending_github_archive_for_repo` never misses a
  -- replacement message inserted in this transaction.
  IF p_queue_name = 'async_calls' THEN
    SELECT public._github_archive_msg_full_name(q.message)
    INTO v_full_name
    FROM pgmq.q_async_calls q
    WHERE q.msg_id = p_msg_id;
  ELSE
    SELECT public._github_archive_msg_full_name(q.message)
    INTO v_full_name
    FROM pgmq.q_async_calls_low_priority q
    WHERE q.msg_id = p_msg_id;
  END IF;

  IF v_full_name IS NULL AND p_new_message IS NOT NULL THEN
    v_full_name := public._github_archive_msg_full_name(p_new_message);
  END IF;

  IF v_full_name IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('github_archive:' || v_full_name, 0));
  END IF;

  IF p_queue_name = 'async_calls' THEN
    SELECT q.msg_id, q.message
    INTO v_locked_id, v_orig_message
    FROM pgmq.q_async_calls q
    WHERE q.msg_id = p_msg_id
      AND q.read_ct = p_read_ct
      AND q.vt = p_claim_vt
      AND q.vt > clock_timestamp()
    FOR UPDATE;
  ELSE
    SELECT q.msg_id, q.message
    INTO v_locked_id, v_orig_message
    FROM pgmq.q_async_calls_low_priority q
    WHERE q.msg_id = p_msg_id
      AND q.read_ct = p_read_ct
      AND q.vt = p_claim_vt
      AND q.vt > clock_timestamp()
    FOR UPDATE;
  END IF;

  IF v_locked_id IS NULL THEN
    RETURN false;
  END IF;

  IF p_new_message IS NOT NULL THEN
    -- When dead-lettering a claimed archive message, merge onto the original envelope so
    -- operator metadata (`class_id`, `debug_id`, `log_id`, `original_enqueued_at`, and any
    -- `args.expected_repo_id`) is preserved even if the caller only sends conflict details.
    v_merged_message := CASE
      WHEN v_dest_queue = 'async_calls_dlq' AND v_orig_message IS NOT NULL THEN
        (v_orig_message || p_new_message)
        || jsonb_build_object(
             'args',
             coalesce(v_orig_message->'args', '{}'::jsonb) || coalesce(p_new_message->'args', '{}'::jsonb)
           )
        || CASE
             WHEN v_orig_message ? 'original_enqueued_at'
               AND nullif(v_orig_message->>'original_enqueued_at', '') IS NOT NULL
             THEN jsonb_build_object('original_enqueued_at', v_orig_message->'original_enqueued_at')
             ELSE '{}'::jsonb
           END
      ELSE p_new_message
    END;
    PERFORM pgmq.send(v_dest_queue, v_merged_message, GREATEST(0, coalesce(p_delay_seconds, 0)));

    -- Record direct dead-letter moves (such as repository identity conflicts from the worker,
    -- creation drain, or synchronous deletion) in `public.async_worker_dlq_messages` atomically
    -- so operators see them alongside retry-exhausted DLQ messages. Callers that record DLQ rows
    -- themselves (e.g. `sendToDeadLetterQueue`) pass the bare envelope without `error`.
    IF v_dest_queue = 'async_calls_dlq' AND nullif(p_new_message->>'error', '') IS NOT NULL THEN
      v_dlq_class_id := NULL;
      IF (v_merged_message->>'class_id') ~ '^[0-9]{1,18}$' THEN
        SELECT c.id INTO v_dlq_class_id
        FROM public.classes c
        WHERE c.id = (v_merged_message->>'class_id')::bigint;
      END IF;
      v_dlq_log_id := CASE
        WHEN (v_merged_message->>'log_id') ~ '^[0-9]{1,18}$'
        THEN (v_merged_message->>'log_id')::bigint
        ELSE NULL
      END;
      v_dlq_retry_count := CASE
        WHEN (v_merged_message->>'retry_count') ~ '^[0-9]{1,9}$'
        THEN (v_merged_message->>'retry_count')::integer
        ELSE 0
      END;
      INSERT INTO public.async_worker_dlq_messages (
        original_msg_id,
        method,
        envelope,
        error_message,
        error_type,
        retry_count,
        last_error_context,
        class_id,
        debug_id,
        log_id
      ) VALUES (
        p_msg_id,
        coalesce(nullif(v_merged_message->>'method', ''), 'archive_repo_and_lock')::public.github_async_method,
        v_merged_message,
        p_new_message->>'error',
        'ArchiveIdentityConflict',
        v_dlq_retry_count,
        jsonb_build_object(
          'error_message', p_new_message->>'error',
          'error_type', 'ArchiveIdentityConflict',
          'expected_repo_id', v_merged_message->'args'->'expected_repo_id',
          'expected_repo_ids', v_merged_message->'args'->'expected_repo_ids',
          'observed_repo_id', v_merged_message->'args'->'observed_repo_id',
          'failed_at', clock_timestamp()
        ),
        v_dlq_class_id,
        v_merged_message->>'debug_id',
        v_dlq_log_id
      );

      -- Close the gateway tracking row in the same transaction so direct dead-letter moves from
      -- creation drain or synchronous deletion never leave `status_code = 0` pending forever.
      IF v_dlq_log_id IS NOT NULL THEN
        UPDATE public.api_gateway_calls
        SET status_code = 422,
            latency_ms = LEAST(
              2147483647,
              GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - created_at)) * 1000))
            )::integer,
            message_processed_at = clock_timestamp()
        WHERE id = v_dlq_log_id
          AND status_code = 0;
      END IF;
    END IF;
  END IF;

  PERFORM pgmq.archive(p_queue_name, p_msg_id);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.requeue_claimed_github_archive(text, bigint, integer, timestamptz, jsonb, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_claimed_github_archive(text, bigint, integer, timestamptz, jsonb, integer, text) TO service_role;

-- Atomically remove a student from a GitHub assignment group and, if they were the last member,
-- mark the retained repository row unready and enqueue its GitHub archival in the same transaction
-- (mirroring `leave_forgejo_assignment_group`). Locking `assignments FOR SHARE` then
-- `assignment_groups FOR UPDATE` serializes last-member leave against concurrent
-- `assignment-group-join` inserts (whose FK takes `FOR KEY SHARE` on `assignment_groups`), so a
-- concurrent join can never race between marking `is_github_ready = false` and queueing the archive.
CREATE OR REPLACE FUNCTION public.leave_github_assignment_group(p_membership_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_assignment_id bigint;
  v_group_id bigint;
  v_class_org text;
  v_repo record;
  v_trimmed text;
  v_org text;
  v_repo_name text;
  v_archived_count integer := 0;
  v_malformed_count integer := 0;
BEGIN
  SELECT m.assignment_id, m.assignment_group_id
  INTO v_assignment_id, v_group_id
  FROM public.assignment_groups_members m
  WHERE m.id = p_membership_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('removed', false, 'archived', false);
  END IF;

  -- Take the assignment lock first, in the same order as assignment deletion.
  SELECT c.github_org
  INTO v_class_org
  FROM public.assignments a
  JOIN public.classes c ON c.id = a.class_id
  WHERE a.id = v_assignment_id
    AND a.git_provider = 'github'
  FOR SHARE OF a;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('removed', false, 'archived', false);
  END IF;

  -- Serialize last-member transition against concurrent group joins.
  PERFORM 1
  FROM public.assignment_groups g
  WHERE g.id = v_group_id
    AND g.assignment_id = v_assignment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('removed', false, 'archived', false);
  END IF;

  DELETE FROM public.assignment_groups_members m
  WHERE m.id = p_membership_id
    AND m.assignment_group_id = v_group_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('removed', false, 'archived', false);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = v_group_id
  ) THEN
    FOR v_repo IN
      UPDATE public.repositories r
      SET is_github_ready = false,
          synced_repo_sha = NULL,
          synced_handout_sha = NULL,
          desired_handout_sha = NULL,
          sync_data = NULL,
          sync_blocked_at = NULL,
          sync_block_reason = NULL,
          last_creation_attempt_at = NULL,
          reprovisioning_started_at = NULL,
          creation_error = NULL,
          creation_attempts = 0,
          archive_generation = archive_generation + 1
      WHERE r.assignment_group_id = v_group_id
        AND r.git_provider = 'github'
      RETURNING r.id, r.class_id, r.repository
    LOOP
      -- Transactionally cancel any queued `sync_repo_to_handout` jobs targeting the archived
      -- incarnation across all three handout-sync queues so stale jobs queued before last-member
      -- departure can never execute against a later rejoined replacement repository.
      DECLARE
        v_cancel_main bigint[];
        v_cancel_low bigint[];
        v_cancel_handout bigint[];
      BEGIN
        SELECT array_agg(q.msg_id) INTO v_cancel_main
        FROM pgmq.q_async_calls q
        WHERE q.message->>'method' = 'sync_repo_to_handout'
          AND q.message->'args'->>'repository_id' = v_repo.id::text;
        IF v_cancel_main IS NOT NULL THEN
          PERFORM pgmq.archive('async_calls', v_cancel_main);
        END IF;

        SELECT array_agg(q.msg_id) INTO v_cancel_low
        FROM pgmq.q_async_calls_low_priority q
        WHERE q.message->>'method' = 'sync_repo_to_handout'
          AND q.message->'args'->>'repository_id' = v_repo.id::text;
        IF v_cancel_low IS NOT NULL THEN
          PERFORM pgmq.archive('async_calls_low_priority', v_cancel_low);
        END IF;

        SELECT array_agg(q.msg_id) INTO v_cancel_handout
        FROM pgmq.q_handout_sync q
        WHERE q.message->>'method' = 'sync_repo_to_handout'
          AND q.message->'args'->>'repository_id' = v_repo.id::text;
        IF v_cancel_handout IS NOT NULL THEN
          PERFORM pgmq.archive('handout_sync', v_cancel_handout);
        END IF;
      END;

      v_trimmed := btrim(coalesce(v_repo.repository, ''), ' ');
      IF v_trimmed = '' THEN
        UPDATE public.repositories
        SET creation_error = 'Cannot automatically archive empty legacy GitHub repository name after last-member departure; manual cleanup required'
        WHERE id = v_repo.id;
        RAISE WARNING 'leave_github_assignment_group: skipping archive for repository % in group % (empty repository name)', v_repo.id, v_group_id;
        v_malformed_count := v_malformed_count + 1;
        CONTINUE;
      END IF;

      IF strpos(v_trimmed, '/') > 0 THEN
        v_org := btrim(split_part(v_trimmed, '/', 1), ' ');
        v_repo_name := btrim(substring(v_trimmed FROM strpos(v_trimmed, '/') + 1), ' ');
      ELSE
        v_org := btrim(coalesce(v_class_org, ''), ' ');
        v_repo_name := v_trimmed;
      END IF;

      IF NOT (v_org ~ '^[A-Za-z0-9._-]+$' AND v_repo_name ~ '^[A-Za-z0-9._-]+$') THEN
        -- Do NOT block a student from leaving a legacy group whose stored repository name contains
        -- malformed characters or extra slashes: record an actionable cleanup error on the row and
        -- skip dispatching an ambiguous GitHub archive call.
        UPDATE public.repositories
        SET creation_error = format(
              'Cannot automatically archive malformed legacy GitHub repository name %L after last-member departure; manual cleanup required',
              v_repo.repository
            )
        WHERE id = v_repo.id;
        RAISE WARNING 'leave_github_assignment_group: skipping archive for repository % in group % (malformed repository name %)', v_repo.id, v_group_id, v_repo.repository;
        v_malformed_count := v_malformed_count + 1;
        CONTINUE;
      END IF;

      PERFORM public.enqueue_github_archive_repo(
        v_repo.class_id,
        v_org,
        v_repo_name,
        'assignment-group-leave-' || v_group_id::text,
        'github',
        'async_calls'
      );
      v_archived_count := v_archived_count + 1;
    END LOOP;

    RETURN jsonb_build_object(
      'removed', true,
      'archived', v_archived_count > 0,
      'malformed_skipped', v_malformed_count
    );
  END IF;

  RETURN jsonb_build_object('removed', true, 'archived', false);
END;
$$;

REVOKE ALL ON FUNCTION public.leave_github_assignment_group(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leave_github_assignment_group(bigint) TO service_role;

-- Preserve the stored GitHub repository owner (`org/repo`) when scheduling repo creation from
-- an existing `repositories` row (e.g. reconciler retries and group reprovisioning after leave +
-- rejoin) so changing `classes.github_org` later cannot create `new-org/repo` while marking the
-- retained `old-org/repo` row ready.
CREATE OR REPLACE FUNCTION public.enqueue_create_repo_for_repository(p_repository_id bigint)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_creation_method text;
  v_source_repo text;
  v_usernames text[];
  v_repo_org text;
  v_repo_name text;
  v_msg_id bigint;
BEGIN
  SELECT rp.git_provider, rp.id, rp.class_id, rp.assignment_id, rp.profile_id, rp.assignment_group_id, rp.repository,
         a.repo_mode, a.template_repo, a.source_assignment_id, a.latest_template_sha, a.slug AS assignment_slug,
         c.slug AS course_slug, c.github_org,
         jsonb_build_object(
           'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
         ) AS branch_protection
  INTO r
  FROM public.repositories rp
  JOIN public.assignments a ON a.id = rp.assignment_id
  JOIN public.classes c ON c.id = rp.class_id
  WHERE rp.id = p_repository_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Repository % not found', p_repository_id;
  END IF;
  IF r.git_provider <> 'github' THEN
    RETURN NULL;
  END IF;
  IF r.repo_mode IN ('none', 'no_submission') THEN
    RAISE NOTICE 'Repository % assignment repo_mode=%; nothing to enqueue', p_repository_id, r.repo_mode;
    RETURN NULL;
  END IF;

  v_creation_method := CASE WHEN r.repo_mode = 'template_only_staff' THEN 'template' ELSE 'fork' END;
  -- Preserve the stored owner from `r.repository` when present, trimming ASCII spaces around
  -- `/` to match `leave_github_assignment_group` and `is_github_repository_in_use`.
  IF r.repository IS NOT NULL AND strpos(btrim(r.repository, ' '), '/') > 1 THEN
    v_repo_org := btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ');
    v_repo_name := btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ');
  ELSE
    v_repo_org := btrim(coalesce(r.github_org, ''), ' ');
    v_repo_name := btrim(coalesce(r.repository, ''), ' ');
  END IF;

  IF r.assignment_group_id IS NOT NULL THEN
    SELECT array_remove(array_agg(u.github_username), NULL)
    INTO v_usernames
    FROM public.assignment_groups_members agm
    JOIN public.user_roles ur ON ur.private_profile_id = agm.profile_id AND ur.disabled = false
    JOIN public.users u ON u.user_id = ur.user_id
    WHERE agm.assignment_group_id = r.assignment_group_id;

    IF r.repo_mode = 'fork_from_prior_assignment' THEN
      SELECT pr.repository
      INTO v_source_repo
      FROM public.repositories pr
      JOIN public.assignment_groups ag ON ag.id = pr.assignment_group_id
      JOIN public.assignment_groups cur ON cur.id = r.assignment_group_id
      WHERE pr.assignment_id = r.source_assignment_id
        AND ag.name = cur.name
      LIMIT 1;
    ELSE
      v_source_repo := r.template_repo;
    END IF;
  ELSE
    SELECT ARRAY[u.github_username]
    INTO v_usernames
    FROM public.user_roles ur
    JOIN public.users u ON u.user_id = ur.user_id
    WHERE ur.private_profile_id = r.profile_id
      AND ur.disabled = false
      AND u.github_username IS NOT NULL
    LIMIT 1;

    IF r.repo_mode = 'fork_from_prior_assignment' THEN
      SELECT pr.repository
      INTO v_source_repo
      FROM public.repositories pr
      WHERE pr.assignment_id = r.source_assignment_id
        AND pr.profile_id = r.profile_id
      LIMIT 1;
    ELSE
      v_source_repo := r.template_repo;
    END IF;
  END IF;

  IF v_usernames IS NULL THEN
    v_usernames := ARRAY[]::text[];
  END IF;

  IF r.repo_mode = 'fork_from_prior_assignment' AND v_source_repo IS NULL THEN
    UPDATE public.repositories
    SET creation_error = format(
          'No repository found on the source assignment (id %s) to fork from. Create the source repositories first, then use Retry.',
          r.source_assignment_id
        ),
        last_creation_attempt_at = now(),
        updated_at = now()
    WHERE id = p_repository_id;
    RAISE WARNING 'No source repository resolved for repository % (fork_from_prior_assignment); parked for instructor retry', p_repository_id;
    RETURN NULL;
  END IF;

  SELECT public.enqueue_github_create_repo(
    r.class_id,
    v_repo_org,
    v_repo_name,
    coalesce(r.template_repo, v_source_repo),
    r.course_slug,
    v_usernames,
    false, -- p_is_template_repo
    'reconcile-repo-' || p_repository_id || '-' || extract(epoch FROM now())::bigint, -- p_debug_id
    r.assignment_id,
    r.profile_id,
    r.assignment_group_id,
    r.latest_template_sha,
    v_creation_method,
    v_source_repo,
    r.branch_protection,
    NULL -- p_student_team_permission
  ) INTO v_msg_id;

  IF v_msg_id IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE public.repositories
  SET updated_at = now(),
      creation_attempts = creation_attempts + 1,
      last_creation_attempt_at = now(),
      reprovisioning_started_at = CASE
        WHEN archive_generation > 0 THEN COALESCE(reprovisioning_started_at, now())
        ELSE reprovisioning_started_at
      END
  WHERE id = p_repository_id;

  RETURN v_msg_id;
END;
$$;

-- Copied verbatim from `20261124150100_repository_status_forgejo_guards.sql`, handling the new
-- intentionally-archived empty group outcome where `enqueue_create_repo_for_repository` returns
-- NULL without writing a permanent `creation_error` (so a subsequent rejoin can still reprovision
-- automatically via `ensure_group_repo_creation_if_archived`).
CREATE OR REPLACE FUNCTION public.retry_repository_creation(p_repository_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_class_id bigint;
  v_assignment_id bigint;
  v_assignment_group_id bigint;
  v_git_provider text;
  v_msg_id bigint;
  v_is_archived_empty_group boolean := false;
begin
  select class_id, assignment_id, assignment_group_id, git_provider
    into v_class_id, v_assignment_id, v_assignment_group_id, v_git_provider
    from public.repositories
   where id = p_repository_id;
  if not found then
    raise exception 'Repository % not found', p_repository_id;
  end if;
  -- #1010: manage_student_repositories in the repository's own class (loaded above, not passed in).
  if v_class_id not in (select public.user_class_ids_with_capability('manage_student_repositories')) then
    raise exception 'Not authorized to retry repository creation for this class'
      using errcode = 'insufficient_privilege';
  end if;

  -- Acquire canonical lock order (`assignments FOR SHARE` -> `assignment_groups FOR SHARE` ->
  -- `repositories` row lock) BEFORE updating `public.repositories`, matching
  -- `leave_github_assignment_group`, `enqueue_github_create_repo`, and `mark_github_repository_ready`
  -- so concurrent instructor retries and last-member departures never deadlock.
  if v_assignment_id is not null then
    perform 1
      from public.assignments a
     where a.id = v_assignment_id
       for share;
  end if;
  if v_assignment_group_id is not null then
    perform 1
      from public.assignment_groups g
     where g.id = v_assignment_group_id
       for share;
  end if;

  update public.repositories
     set creation_error = null
   where id = p_repository_id;

  if v_git_provider = 'forgejo' then
    -- forgejo-reconciler retries every not-ready Forgejo repo on each pass; the kick starts one now
    -- rather than at the next hourly run. Nothing is queued here, so there is no message id.
    perform public.kick_forgejo_reconciler();
    return null;
  end if;

  -- Check BEFORE invoking `enqueue_create_repo_for_repository`: for an intentionally archived
  -- empty group on a `fork_from_prior_assignment` assignment whose source repository does not
  -- exist yet, calling `enqueue_create_repo_for_repository` first would stamp `creation_error`
  -- on the row and prevent `ensure_group_repo_creation_if_archived` from auto-reprovisioning on rejoin.
  select (
    r.assignment_group_id is not null
    and coalesce(r.archive_generation, 0) > 0
    and r.synced_repo_sha is null
    and not exists (
      select 1
      from public.assignment_groups_members agm
      where agm.assignment_group_id = r.assignment_group_id
    )
  )
  into v_is_archived_empty_group
  from public.repositories r
  where r.id = p_repository_id;

  if coalesce(v_is_archived_empty_group, false) then
    return null;
  end if;

  v_msg_id := public.enqueue_create_repo_for_repository(p_repository_id);

  if v_msg_id is null then
    update public.repositories
       set creation_error = coalesce(
             creation_error,
             'This assignment no longer creates GitHub repositories, so this leftover repository row cannot be created. It can be removed.')
     where id = p_repository_id;
    return null;
  end if;

  update public.repositories
     set creation_attempts = 0
   where id = p_repository_id;

  return v_msg_id;
end;
$function$;

REVOKE ALL ON FUNCTION public.enqueue_create_repo_for_repository(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_create_repo_for_repository(bigint) TO service_role;

-- Coalesce multiple `sync_repo_permissions` enqueues for the same `(class_id, full_name)` inside
-- a single PostgreSQL transaction (for example, moving N students into an existing ready group in
-- `publish_assignment_group_changes` where both the row-level membership trigger and Phase 3 fire
-- for the same repository). Uses an indexed transaction-scoped temp table
-- (`pg_temp._pawtograder_tx_sync_perm_msgs ON COMMIT DELETE ROWS`) verified against
-- `enqueued_txid = pg_current_xact_id()::text` on `pgmq.q_async_calls` so:
--   - N+1 calls inside one transaction produce exactly 1 queued job with the final membership list
--     in O(log N) per enqueue (no quadratic JSON parsing/copying in bulk transactions),
--   - subtransaction rollbacks cleanly roll back both the queue insert and the temp-table entry,
--   - tampering with the temp table cannot suppress a sync or mutate another transaction's message, and
--   - committed jobs from earlier transactions are never touched.
CREATE OR REPLACE FUNCTION public.enqueue_github_sync_repo_permissions(
  p_class_id bigint,
  p_org text,
  p_repo text,
  p_course_slug text,
  p_github_usernames text[],
  p_debug_id text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  log_id bigint;
  message_id bigint;
  v_full_name text := CASE WHEN strpos(p_repo, '/') > 0 THEN p_repo ELSE p_org || '/' || p_repo END;
  v_full_name_lower text := lower(v_full_name);
  v_txid_xid8 xid8 := pg_current_xact_id();
  v_txid text := v_txid_xid8::text;
  v_existing_msg_id bigint;
  v_existing_log_id bigint;
BEGIN
  -- GitHubWrapper treats a supplied owner/name as authoritative, regardless of p_org.
  -- Skip only a name that is on another host and not on GitHub: a name is unique per provider.
  IF EXISTS (
    SELECT 1 FROM public.repositories
    WHERE class_id = p_class_id AND repository = v_full_name AND git_provider <> 'github'
  ) AND NOT EXISTS (
    SELECT 1 FROM public.repositories
    WHERE class_id = p_class_id AND repository = v_full_name AND git_provider = 'github'
  ) THEN
    RETURN NULL;
  END IF;

  IF to_regclass('pg_temp._pawtograder_tx_sync_perm_msgs') IS NULL THEN
    CREATE TEMP TABLE pg_temp._pawtograder_tx_sync_perm_msgs (
      txid xid8 NOT NULL,
      class_id bigint NOT NULL,
      full_name text NOT NULL,
      msg_id bigint NOT NULL,
      PRIMARY KEY (txid, class_id, full_name)
    ) ON COMMIT DELETE ROWS;
  END IF;

  SELECT t.msg_id
  INTO v_existing_msg_id
  FROM pg_temp._pawtograder_tx_sync_perm_msgs t
  WHERE t.txid = v_txid_xid8
    AND t.class_id = p_class_id
    AND t.full_name = v_full_name_lower;

  IF v_existing_msg_id IS NOT NULL THEN
    UPDATE pgmq.q_async_calls q
    SET message = jsonb_build_object(
      'method', 'sync_repo_permissions',
      'class_id', p_class_id,
      'debug_id', p_debug_id,
      'log_id', (q.message->>'log_id')::bigint,
      'enqueued_txid', v_txid,
      'args', jsonb_build_object(
        'org', p_org,
        'repo', p_repo,
        'courseSlug', p_course_slug,
        'githubUsernames', p_github_usernames
      )
    )
    WHERE q.msg_id = v_existing_msg_id
      AND q.message->>'method' = 'sync_repo_permissions'
      AND q.message->>'class_id' = p_class_id::text
      AND q.message->>'enqueued_txid' = v_txid
      AND lower(
        CASE
          WHEN strpos(coalesce(q.message->'args'->>'repo', ''), '/') > 0
            THEN q.message->'args'->>'repo'
          ELSE coalesce(q.message->'args'->>'org', '') || '/' || coalesce(q.message->'args'->>'repo', '')
        END
      ) = v_full_name_lower
    RETURNING (q.message->>'log_id')::bigint INTO v_existing_log_id;

    IF FOUND THEN
      IF v_existing_log_id IS NOT NULL THEN
        UPDATE public.api_gateway_calls
        SET debug_id = p_debug_id
        WHERE id = v_existing_log_id;
      END IF;
      RETURN v_existing_msg_id;
    END IF;
  END IF;

  INSERT INTO public.api_gateway_calls(method, status_code, class_id, debug_id)
  VALUES ('sync_repo_permissions', 0, p_class_id, p_debug_id)
  RETURNING id INTO log_id;

  SELECT pgmq_public.send(
    'async_calls',
    jsonb_build_object(
      'method', 'sync_repo_permissions',
      'class_id', p_class_id,
      'debug_id', p_debug_id,
      'log_id', log_id,
      'enqueued_txid', v_txid,
      'args', jsonb_build_object(
        'org', p_org,
        'repo', p_repo,
        'courseSlug', p_course_slug,
        'githubUsernames', p_github_usernames
      )
    )
  ) INTO message_id;

  INSERT INTO pg_temp._pawtograder_tx_sync_perm_msgs (txid, class_id, full_name, msg_id)
  VALUES (v_txid_xid8, p_class_id, v_full_name_lower, message_id)
  ON CONFLICT (txid, class_id, full_name) DO UPDATE
    SET msg_id = EXCLUDED.msg_id;

  RETURN message_id;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_github_sync_repo_permissions(bigint, text, text, text, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_github_sync_repo_permissions(bigint, text, text, text, text[], text) TO service_role;

-- Preserve the stored GitHub repository owner (`org/repo`) during post-create permission resyncs
-- as well, matching `enqueue_create_repo_for_repository`, so a later change to `classes.github_org`
-- never sends the follow-up permission sync to the wrong organization.
CREATE OR REPLACE FUNCTION public.enqueue_sync_repo_permissions_for_repo(p_repo_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_class_id    bigint;
  v_repository  text;
  v_group_id    bigint;
  v_profile_id  uuid;
  v_course_slug text;
  v_github_org  text;
  v_repo_org    text;
  v_repo_name   text;
  v_usernames   text[];
BEGIN
  SELECT r.class_id, r.repository, r.assignment_group_id, r.profile_id, c.slug, c.github_org
    INTO v_class_id, v_repository, v_group_id, v_profile_id, v_course_slug, v_github_org
  FROM public.repositories r
  JOIN public.classes c ON c.id = r.class_id
  WHERE r.id = p_repo_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_repository := btrim(coalesce(v_repository, ''), ' ');
  IF v_repository = '' THEN
    UPDATE public.repositories
    SET permission_sync_needed_at = NULL
    WHERE id = p_repo_id
      AND permission_sync_needed_at IS NOT NULL;
    RAISE WARNING 'enqueue_sync_repo_permissions_for_repo: clearing permission_sync_needed_at for repository % with empty name', p_repo_id;
    RETURN;
  END IF;

  IF strpos(v_repository, '/') > 0 THEN
    v_repo_org := btrim(split_part(v_repository, '/', 1), ' ');
    v_repo_name := btrim(substring(v_repository FROM strpos(v_repository, '/') + 1), ' ');
    IF v_repo_org = '' OR v_repo_name = '' OR strpos(v_repo_name, '/') > 0 THEN
      UPDATE public.repositories
      SET permission_sync_needed_at = NULL
      WHERE id = p_repo_id
        AND permission_sync_needed_at IS NOT NULL;
      RAISE WARNING 'enqueue_sync_repo_permissions_for_repo: clearing permission_sync_needed_at for repository % with malformed name %', p_repo_id, v_repository;
      RETURN;
    END IF;
  ELSE
    -- Accommodate legacy bare repository names by falling back to the class's GitHub org.
    v_repo_org := btrim(coalesce(v_github_org, ''), ' ');
    v_repo_name := v_repository;
    IF v_repo_org = '' THEN
      -- Class GitHub org is not configured yet; persist (or advance to back of FIFO retry order)
      -- `permission_sync_needed_at` so `reconcile_stuck_repo_creations` retries once the org is
      -- configured without starving newer healthy permission retries.
      UPDATE public.repositories
      SET permission_sync_needed_at = clock_timestamp()
      WHERE id = p_repo_id;
      RAISE WARNING 'enqueue_sync_repo_permissions_for_repo: deferring bare repository % (%) until class % github_org is configured', p_repo_id, v_repository, v_class_id;
      RETURN;
    END IF;
  END IF;

  IF v_group_id IS NOT NULL THEN
    -- Group repo: all confirmed student members of the group.
    SELECT coalesce(array_remove(array_agg(u.github_username), NULL), '{}')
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
    -- Individual repo: the owning student, if confirmed.
    SELECT coalesce(array_remove(array_agg(u.github_username), NULL), '{}')
      INTO v_usernames
    FROM public.user_roles ur
    JOIN public.users u ON u.user_id = ur.user_id
    WHERE ur.private_profile_id = v_profile_id
      AND ur.class_id = v_class_id
      AND ur.disabled = false
      AND ur.github_org_confirmed = true
      AND u.github_username IS NOT NULL
      AND u.github_username <> '';
  END IF;

  PERFORM public.enqueue_github_sync_repo_permissions(
    v_class_id,
    v_repo_org,
    v_repo_name,
    v_course_slug,
    v_usernames,
    'post-create-resync-' || p_repo_id::text
  );

  UPDATE public.repositories
  SET permission_sync_needed_at = NULL
  WHERE id = p_repo_id
    AND permission_sync_needed_at IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_sync_repo_permissions_for_repo(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_sync_repo_permissions_for_repo(bigint) TO postgres, service_role;

-- Exclude intentionally emptied & archived assignment groups (`archive_generation > 0` and
-- 0 members in `assignment_groups_members`) from automatic repo-creation reconciliation so the
-- reconciler never recreates an archived empty-group repository or stamps a false `creation_error`
-- on it while it has no members. Freshly instructor-created empty groups (`archive_generation = 0`)
-- remain eligible for normal provisioning and reconciliation.
CREATE OR REPLACE FUNCTION public.reconcile_stuck_repo_creations(p_stale_minutes integer DEFAULT 15)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r record;
  v_count integer := 0;
  v_max_attempts constant integer := 8;
  v_max_backoff_doublings constant integer := 5; -- caps the interval at 32x p_stale_minutes
  -- Generation-scoped in-flight create keys (`<repo_id>:<archive_generation>`) collected ONCE
  -- per tick across BOTH live queues (`async_calls` and `async_calls_low_priority`), preserving
  -- the full live-queue coverage of `repo_ids_with_queued_create()` while fencing across
  -- archive generations.
  v_inflight_repo_gens text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT rid_gen), ARRAY[]::text[])
  INTO v_inflight_repo_gens
  FROM (
    SELECT (q.message->>'repo_id') || ':' || (
      CASE
        WHEN (q.message->>'archive_generation') ~ '^[0-9]{1,9}$'
          THEN (q.message->>'archive_generation')::integer
        ELSE 0
      END
    )::text AS rid_gen
    FROM pgmq.q_async_calls q
    WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
      AND q.message->>'repo_id' IS NOT NULL
    UNION ALL
    SELECT (q.message->>'repo_id') || ':' || (
      CASE
        WHEN (q.message->>'archive_generation') ~ '^[0-9]{1,9}$'
          THEN (q.message->>'archive_generation')::integer
        ELSE 0
      END
    )::text AS rid_gen
    FROM pgmq.q_async_calls_low_priority q
    WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
      AND q.message->>'repo_id' IS NOT NULL
  ) s;

  UPDATE public.repositories rp
  SET creation_error = format(
        'Repository creation did not succeed after %s automatic attempts. Check the assignment template repository and GitHub org configuration, then use Retry.',
        v_max_attempts
      )
  FROM public.assignments a
  WHERE a.id = rp.assignment_id
    AND rp.is_github_ready = false
    AND rp.git_provider = 'github'
    AND rp.creation_error IS NULL
    AND rp.creation_attempts >= v_max_attempts
    AND (rp.id::text || ':' || rp.archive_generation::text) <> ALL (v_inflight_repo_gens)
    AND rp.updated_at < now() - make_interval(
          mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int
        )
    AND a.archived_at IS NULL
    AND a.repo_mode NOT IN ('none', 'no_submission')
    AND (
      rp.assignment_group_id IS NULL
      OR rp.archive_generation = 0
      OR rp.synced_repo_sha IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = rp.assignment_group_id
      )
    );

  UPDATE public.repositories rp
  SET creation_error = 'Repository creation failed and the job was dead-lettered, so automatic retries have stopped. Check the assignment template repository and GitHub org configuration (a private template needs org permission to be forked), then use Retry.'
  FROM public.assignments a
  WHERE a.id = rp.assignment_id
    AND rp.is_github_ready = false
    AND rp.git_provider = 'github'
    AND rp.creation_error IS NULL
    AND rp.last_creation_attempt_at IS NOT NULL
    AND (rp.id::text || ':' || rp.archive_generation::text) <> ALL (v_inflight_repo_gens)
    AND a.archived_at IS NULL
    AND a.repo_mode NOT IN ('none', 'no_submission')
    AND (
      rp.assignment_group_id IS NULL
      OR rp.archive_generation = 0
      OR rp.synced_repo_sha IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = rp.assignment_group_id
      )
    )
    AND EXISTS (
      SELECT 1
      FROM pgmq.q_async_calls_dlq q
      WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
        AND q.message->>'repo_id' = rp.id::text
        AND q.enqueued_at >= rp.last_creation_attempt_at
        AND CASE
              WHEN (q.message->>'archive_generation') ~ '^[0-9]{1,9}$'
                THEN (q.message->>'archive_generation')::integer
              ELSE 0
            END = rp.archive_generation
    );

  FOR r IN
    SELECT rp.id
    FROM public.repositories rp
    JOIN public.assignments a ON a.id = rp.assignment_id
    JOIN public.classes c ON c.id = rp.class_id
    WHERE rp.is_github_ready = false
      AND rp.git_provider = 'github'
      AND rp.creation_error IS NULL
      AND rp.creation_attempts < v_max_attempts
      AND a.archived_at IS NULL
      AND a.repo_mode NOT IN ('none', 'no_submission')
      AND (
        rp.assignment_group_id IS NULL
        OR rp.archive_generation = 0
        OR rp.synced_repo_sha IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM public.assignment_groups_members agm
          WHERE agm.assignment_group_id = rp.assignment_group_id
        )
      )
      AND (
        public.is_class_active(c.archived, c.end_date)
        OR rp.last_creation_attempt_at > now() - interval '7 days'
      )
      AND (rp.id::text || ':' || rp.archive_generation::text) <> ALL (v_inflight_repo_gens)
      AND rp.updated_at < now() - make_interval(
            mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int
          )
  LOOP
    BEGIN
      PERFORM public.enqueue_create_repo_for_repository(r.id);
      v_count := v_count + 1;
    EXCEPTION
      WHEN OTHERS THEN
        RAISE WARNING 'reconcile: failed to enqueue repository %: %', r.id, SQLERRM;
    END;
  END LOOP;

  -- Durably recover any repositories whose transactional permission-sync enqueue failed during a
  -- group membership change (marked with `permission_sync_needed_at` by the isolated trigger handler
  -- so membership mutations never roll back, even for already-ready repositories).
  FOR r IN
    SELECT rp.id, rp.permission_sync_needed_at
    FROM public.repositories rp
    JOIN public.assignments a ON a.id = rp.assignment_id
    WHERE rp.git_provider = 'github'
      AND rp.permission_sync_needed_at IS NOT NULL
      AND a.archived_at IS NULL
      AND a.repo_mode NOT IN ('none', 'no_submission')
    ORDER BY rp.permission_sync_needed_at ASC
    LIMIT 100
  LOOP
    BEGIN
      PERFORM public.enqueue_sync_repo_permissions_for_repo(r.id);
      -- Defensive guard: if the helper returned without clearing or advancing
      -- `permission_sync_needed_at`, move the row to the back of the FIFO retry order so it can
      -- never starve newer healthy permission retries.
      UPDATE public.repositories
      SET permission_sync_needed_at = clock_timestamp()
      WHERE id = r.id
        AND permission_sync_needed_at IS NOT NULL
        AND permission_sync_needed_at <= r.permission_sync_needed_at;
    EXCEPTION
      WHEN OTHERS THEN
        -- Move failing rows to the back of the FIFO retry order so persistent errors on up to
        -- 100 repositories can never starve newer healthy repositories waiting for permission sync.
        UPDATE public.repositories
        SET permission_sync_needed_at = clock_timestamp()
        WHERE id = r.id
          AND permission_sync_needed_at IS NOT NULL;
        RAISE WARNING 'reconcile: failed to retry permission sync for repository %: %', r.id, SQLERRM;
    END;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_stuck_repo_creations(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_stuck_repo_creations(integer) TO service_role;

-- Returns long-stuck unready GitHub repositories for Sentry alerting in `github-repo-reconciler`,
-- applying the exact same archived-empty-group exclusion as `reconcile_stuck_repo_creations`
-- BEFORE `LIMIT` so intentionally archived empty groups never fire alerts or consume the cap.
CREATE OR REPLACE FUNCTION public.list_stuck_github_repositories(
  p_cutoff timestamptz,
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  id bigint,
  class_id bigint,
  assignment_id bigint,
  repository text,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT rp.id, rp.class_id, rp.assignment_id, rp.repository, rp.created_at
  FROM public.repositories rp
  JOIN public.assignments a ON a.id = rp.assignment_id
  WHERE rp.is_github_ready = false
    AND rp.git_provider = 'github'
    AND (
      CASE
        WHEN rp.archive_generation > 0
          THEN coalesce(rp.reprovisioning_started_at, rp.updated_at)
        ELSE rp.created_at
      END
    ) < p_cutoff
    AND rp.creation_error IS NULL
    AND a.archived_at IS NULL
    AND a.repo_mode NOT IN ('none', 'no_submission')
    AND (
      rp.assignment_group_id IS NULL
      OR rp.archive_generation = 0
      OR rp.synced_repo_sha IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = rp.assignment_group_id
      )
    )
  ORDER BY
    CASE
      WHEN rp.archive_generation > 0
        THEN coalesce(rp.reprovisioning_started_at, rp.updated_at)
      ELSE rp.created_at
    END ASC
  LIMIT GREATEST(1, coalesce(p_limit, 50));
$$;

REVOKE ALL ON FUNCTION public.list_stuck_github_repositories(timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_stuck_github_repositories(timestamptz, integer) TO service_role;

-- Atomically schedule repository re-creation when a student joins a group whose repository was
-- previously archived (`archive_generation > 0`, `is_github_ready = false`), serialized via
-- the same assignment-first lock order as `delete_assignment_with_all_data`,
-- `leave_github_assignment_group`, and `mark_github_repository_ready` (`assignments FOR SHARE` ->
-- `assignment_groups FOR SHARE` -> `repositories FOR UPDATE`), and deduplicated strictly against
-- queued `create_repo` jobs for the CURRENT `archive_generation` (so a stale pre-leave gen-0
-- create still sitting in the queue never suppresses a gen-1 rejoin create, while concurrent
-- gen-1 joins never spawn duplicates).
CREATE OR REPLACE FUNCTION public.ensure_group_repo_creation_if_archived(p_repository_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_assignment_id bigint;
  v_group_id bigint;
  v_assignment_archived_at timestamptz;
  v_assignment_repo_mode text;
  v_repo record;
BEGIN
  SELECT r.assignment_id, r.assignment_group_id
  INTO v_assignment_id, v_group_id
  FROM public.repositories r
  WHERE r.id = p_repository_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Acquire locks in assignment -> group -> repository order to prevent deadlocks with
  -- delete_assignment_with_all_data and enqueue_github_create_repo, and skip retired
  -- (`archived_at IS NOT NULL`) or non-repository assignments.
  SELECT a.archived_at, a.repo_mode
  INTO v_assignment_archived_at, v_assignment_repo_mode
  FROM public.assignments a
  WHERE a.id = v_assignment_id
  FOR SHARE;

  IF NOT FOUND
     OR v_assignment_archived_at IS NOT NULL
     OR v_assignment_repo_mode IN ('none', 'no_submission') THEN
    RETURN false;
  END IF;

  IF v_group_id IS NOT NULL THEN
    PERFORM 1
    FROM public.assignment_groups g
    WHERE g.id = v_group_id
    FOR SHARE;
  END IF;

  SELECT r.id, r.git_provider, r.is_github_ready, r.archive_generation, r.synced_repo_sha, r.assignment_group_id, r.creation_error
  INTO v_repo
  FROM public.repositories r
  WHERE r.id = p_repository_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_repo.git_provider <> 'github'
     OR coalesce(v_repo.is_github_ready, false) = true
     OR coalesce(v_repo.archive_generation, 0) <= 0
     OR v_repo.synced_repo_sha IS NOT NULL
     OR v_repo.creation_error IS NOT NULL THEN
    RETURN false;
  END IF;

  IF v_repo.assignment_group_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = v_repo.assignment_group_id
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pgmq.q_async_calls q
    WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
      AND q.message->>'repo_id' = p_repository_id::text
      AND CASE
            WHEN (q.message->>'archive_generation') ~ '^[0-9]{1,9}$'
              THEN (q.message->>'archive_generation')::integer
            ELSE 0
          END = v_repo.archive_generation
  ) OR EXISTS (
    SELECT 1
    FROM pgmq.q_async_calls_low_priority q
    WHERE q.message->>'method' IN ('create_repo', 'create_repo_v2')
      AND q.message->>'repo_id' = p_repository_id::text
      AND CASE
            WHEN (q.message->>'archive_generation') ~ '^[0-9]{1,9}$'
              THEN (q.message->>'archive_generation')::integer
            ELSE 0
          END = v_repo.archive_generation
  ) THEN
    RETURN false;
  END IF;

  -- Record the start of this reprovisioning generation once (never overwritten by retries) so
  -- `list_stuck_github_repositories` accurately tracks how long a rejoined group has been stuck.
  UPDATE public.repositories
  SET reprovisioning_started_at = COALESCE(reprovisioning_started_at, now())
  WHERE id = p_repository_id
    AND reprovisioning_started_at IS NULL;

  PERFORM public.enqueue_create_repo_for_repository(p_repository_id);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_group_repo_creation_if_archived(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_group_repo_creation_if_archived(bigint) TO service_role;

-- Atomically recover a generation-0 GitHub group repository that `github-async-worker` verified
-- on GitHub to be missing, renamed-redirected, or archived-in-place from a pre-deployment legacy
-- archive. Executes the readiness reset, optional ID-fenced archive enqueue (to free an
-- archived-in-place repository name before recreation), reprovisioning enqueue, and follow-up
-- permission sync in ONE single transaction under the canonical lock order
-- (`assignments FOR SHARE` -> `assignment_groups FOR UPDATE` -> `repositories FOR UPDATE`), so a
-- concurrent archive worker can never observe `is_github_ready = true` and prematurely retire the
-- recovery archive.
DROP FUNCTION IF EXISTS public.recover_legacy_archived_group_repository(bigint, bigint);
CREATE OR REPLACE FUNCTION public.recover_legacy_archived_group_repository(
  p_repository_id bigint,
  p_archived_in_place_repo_id bigint DEFAULT NULL,
  p_archive_enqueued_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo record;
  v_org text;
  v_repo_name text;
  v_norm_full_name text;
BEGIN
  SELECT r.id, r.class_id, r.assignment_id, r.assignment_group_id, r.repository, r.git_provider
  INTO v_repo
  FROM public.repositories r
  WHERE r.id = p_repository_id;

  IF NOT FOUND OR v_repo.git_provider <> 'github' OR v_repo.assignment_group_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM public.assignments a
  WHERE a.id = v_repo.assignment_id
    AND a.archived_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM public.assignment_groups g
  WHERE g.id = v_repo.assignment_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT r.id, r.class_id, r.assignment_id, r.assignment_group_id, r.repository,
         r.is_github_ready, r.archive_generation, r.created_at,
         r.last_creation_attempt_at, r.creation_error
  INTO v_repo
  FROM public.repositories r
  WHERE r.id = p_repository_id
    AND r.git_provider = 'github'
    AND r.assignment_group_id IS NOT NULL
  FOR UPDATE;

  IF NOT FOUND OR coalesce(v_repo.archive_generation, 0) <> 0 THEN
    RETURN false;
  END IF;

  -- Sentinel `0` is used by the rolling-deploy legacy `assignment-group-leave` compatibility path:
  -- only transition the row under `assignment_groups FOR UPDATE` + `repositories FOR UPDATE` if
  -- the group is STILL empty AND no post-archive recreation activity (newer `created_at`, newer
  -- ready `last_creation_attempt_at`, post-archive submissions, or confirmed 2xx `create_repo`)
  -- occurred after `p_archive_enqueued_at` (matching the backfill's safeguards).
  IF p_archived_in_place_repo_id = 0 THEN
    IF p_archive_enqueued_at IS NULL OR v_repo.created_at > p_archive_enqueued_at THEN
      RETURN false;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.assignment_groups_members agm
      WHERE agm.assignment_group_id = v_repo.assignment_group_id
    ) THEN
      RETURN false;
    END IF;

    IF v_repo.last_creation_attempt_at IS NOT NULL
       AND v_repo.last_creation_attempt_at > p_archive_enqueued_at
       AND coalesce(v_repo.is_github_ready, false) = true
       AND v_repo.creation_error IS NULL THEN
      RETURN false;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.submissions s
      WHERE s.assignment_id = v_repo.assignment_id
        AND s.assignment_group_id = v_repo.assignment_group_id
        AND s.created_at > p_archive_enqueued_at
    ) THEN
      RETURN false;
    END IF;

    IF v_repo.repository IS NOT NULL AND btrim(v_repo.repository, ' ') <> '' THEN
      IF strpos(btrim(v_repo.repository, ' '), '/') > 0 THEN
        v_norm_full_name := lower(
          btrim(split_part(btrim(v_repo.repository, ' '), '/', 1), ' ')
          || '/'
          || btrim(substring(btrim(v_repo.repository, ' ') FROM strpos(btrim(v_repo.repository, ' '), '/') + 1), ' ')
        );
      ELSE
        SELECT lower(btrim(c.github_org, ' ') || '/' || btrim(v_repo.repository, ' '))
        INTO v_norm_full_name
        FROM public.classes c
        WHERE c.id = v_repo.class_id
          AND c.github_org IS NOT NULL
          AND btrim(c.github_org, ' ') <> '';
      END IF;

      IF v_norm_full_name IS NOT NULL AND EXISTS (
        SELECT 1
        FROM pgmq.a_async_calls c
        JOIN public.api_gateway_calls gc
          ON (c.message->>'log_id') ~ '^[0-9]{1,18}$'
         AND gc.id = (c.message->>'log_id')::bigint
         AND gc.status_code >= 200
         AND gc.status_code < 300
        WHERE c.archived_at >= p_archive_enqueued_at
          AND c.message->>'method' IN ('create_repo', 'create_repo_v2')
          AND lower(
            btrim(coalesce(c.message->'args'->>'org', ''), ' ')
            || '/'
            || btrim(coalesce(c.message->'args'->>'repoName', ''), ' ')
          ) = v_norm_full_name
          AND coalesce(gc.message_processed_at, c.archived_at) > p_archive_enqueued_at
      ) THEN
        RETURN false;
      END IF;
    END IF;
  END IF;

  UPDATE public.repositories
  SET is_github_ready = false,
      synced_repo_sha = NULL,
      synced_handout_sha = NULL,
      desired_handout_sha = NULL,
      sync_data = NULL,
      sync_blocked_at = NULL,
      sync_block_reason = NULL,
      last_creation_attempt_at = NULL,
      reprovisioning_started_at = NULL,
      creation_error = NULL,
      creation_attempts = 0,
      archive_generation = 1
  WHERE id = v_repo.id;

  IF p_archived_in_place_repo_id IS NOT NULL AND p_archived_in_place_repo_id > 0 AND v_repo.repository IS NOT NULL THEN
    IF strpos(btrim(v_repo.repository, ' '), '/') > 0 THEN
      v_org := btrim(split_part(btrim(v_repo.repository, ' '), '/', 1), ' ');
      v_repo_name := btrim(substring(btrim(v_repo.repository, ' ') FROM strpos(btrim(v_repo.repository, ' '), '/') + 1), ' ');
    ELSE
      SELECT btrim(coalesce(c.github_org, ''), ' ')
      INTO v_org
      FROM public.classes c
      WHERE c.id = v_repo.class_id;
      v_repo_name := btrim(v_repo.repository, ' ');
    END IF;
    IF coalesce(v_org, '') <> '' AND coalesce(v_repo_name, '') <> '' AND strpos(v_repo_name, '/') = 0 THEN
      PERFORM public.enqueue_github_archive_repo(
        v_repo.class_id,
        v_org,
        v_repo_name,
        'recover-archived-in-place-' || v_repo.id::text,
        'github',
        'async_calls',
        NULL,
        p_archived_in_place_repo_id
      );
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_group_id = v_repo.assignment_group_id
  ) THEN
    PERFORM public.ensure_group_repo_creation_if_archived(v_repo.id);
    PERFORM public.enqueue_sync_repo_permissions_for_repo(v_repo.id);
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.recover_legacy_archived_group_repository(bigint, bigint, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_legacy_archived_group_repository(bigint, bigint, timestamptz) TO service_role;

-- Atomically insert the `api_gateway_calls` tracking row and enqueue a `reconcile_sync_pr_merge`
-- job onto `pgmq.q_async_calls` in a single transaction so a queue failure rolls back the tracking
-- row instead of leaving an orphaned pending record.
CREATE OR REPLACE FUNCTION public.enqueue_github_reconcile_sync_pr_merge(
  p_class_id bigint,
  p_repository_id bigint,
  p_repository_full_name text,
  p_expected_github_repo_id bigint,
  p_branch_name text,
  p_pr_number integer,
  p_pr_url text,
  p_merge_sha text,
  p_merged_by text DEFAULT NULL,
  p_merged_at text DEFAULT NULL,
  p_debug_id text DEFAULT NULL,
  p_delay_seconds integer DEFAULT 15
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_log_id bigint;
  v_msg_id bigint;
BEGIN
  INSERT INTO public.api_gateway_calls (method, status_code, class_id, debug_id)
  VALUES ('reconcile_sync_pr_merge', 0, p_class_id, p_debug_id)
  RETURNING id INTO v_log_id;

  SELECT pgmq.send(
    'async_calls',
    jsonb_build_object(
      'method', 'reconcile_sync_pr_merge',
      'class_id', p_class_id,
      'debug_id', p_debug_id,
      'log_id', v_log_id,
      'repo_id', p_repository_id,
      'args', jsonb_build_object(
        'repository_id', p_repository_id,
        'repository_full_name', p_repository_full_name,
        'expected_github_repo_id', p_expected_github_repo_id,
        'branch_name', p_branch_name,
        'pr_number', p_pr_number,
        'pr_url', p_pr_url,
        'merge_sha', p_merge_sha,
        'merged_by', p_merged_by,
        'merged_at', p_merged_at
      )
    ),
    GREATEST(0, coalesce(p_delay_seconds, 15))
  ) INTO v_msg_id;

  RETURN v_msg_id;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_github_reconcile_sync_pr_merge(bigint, bigint, text, bigint, text, integer, text, text, text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_github_reconcile_sync_pr_merge(bigint, bigint, text, bigint, text, integer, text, text, text, text, text, integer) TO service_role;

-- Atomically insert the `api_gateway_calls` tracking row and enqueue a dedicated
-- `verify_legacy_archived_group_repo` message onto `pgmq.q_async_calls` with a short delay
-- (default 60s) so pre-deployment workers during a rolling rollout cannot consume and acknowledge
-- it as an ordinary `sync_repo_permissions` job.
CREATE OR REPLACE FUNCTION public.enqueue_github_verify_legacy_archived_group_repo(
  p_class_id bigint,
  p_repository_id bigint,
  p_org text,
  p_repo text,
  p_course_slug text,
  p_delay_seconds integer DEFAULT 60
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_debug_id text := 'verify-legacy-archived-group-repo-' || p_repository_id::text;
  v_log_id bigint;
  v_msg_id bigint;
BEGIN
  INSERT INTO public.api_gateway_calls (method, status_code, class_id, debug_id)
  VALUES ('verify_legacy_archived_group_repo', 0, p_class_id, v_debug_id)
  RETURNING id INTO v_log_id;

  SELECT pgmq.send(
    'async_calls',
    jsonb_build_object(
      'method', 'verify_legacy_archived_group_repo',
      'class_id', p_class_id,
      'debug_id', v_debug_id,
      'log_id', v_log_id,
      'repo_id', p_repository_id,
      'args', jsonb_build_object(
        'repository_id', p_repository_id,
        'org', p_org,
        'repo', p_repo,
        'courseSlug', p_course_slug
      )
    ),
    GREATEST(0, coalesce(p_delay_seconds, 60))
  ) INTO v_msg_id;

  RETURN v_msg_id;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_github_verify_legacy_archived_group_repo(bigint, bigint, text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_github_verify_legacy_archived_group_repo(bigint, bigint, text, text, text, integer) TO service_role;

-- Database-boundary statement-level triggers so ALL membership insertion/move paths (invitation
-- acceptance, join-request approval, instructor move-student, bulk group publish) transactionally:
--   1. Schedule re-creation when students are added to a group whose GitHub repository was
--      previously archived (`is_github_ready = false`, `archive_generation > 0`, `synced_repo_sha IS NULL`), and
--   2. Durably enqueue a `sync_repo_permissions` job ONCE per affected `(repo_id, archive_generation)`
--      per transaction (deduplicated BEFORE username aggregation via a transaction-local temp table,
--      avoiding quadratic roster aggregation during bulk group publishes) for any archived,
--      provisioning, or ready GitHub group repository inside the exact same transaction as
--      membership insertion.
CREATE OR REPLACE FUNCTION public.reprovision_archived_github_group_repo_on_member_add()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo record;
  v_inserted_repo_id bigint;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS pg_temp._pawtograder_tx_member_add_synced_repos (
    repo_id bigint NOT NULL,
    archive_generation integer NOT NULL,
    PRIMARY KEY (repo_id, archive_generation)
  ) ON COMMIT DELETE ROWS;

  FOR v_repo IN
    SELECT DISTINCT r.id, r.is_github_ready, r.archive_generation, r.synced_repo_sha
    FROM new_rows nr
    JOIN public.repositories r ON r.assignment_group_id = nr.assignment_group_id
    JOIN public.assignments a ON a.id = r.assignment_id
    WHERE nr.assignment_group_id IS NOT NULL
      AND r.git_provider = 'github'
      AND a.archived_at IS NULL
      AND a.repo_mode NOT IN ('none', 'no_submission')
    ORDER BY r.id ASC
  LOOP
    IF coalesce(v_repo.is_github_ready, false) = false
       AND coalesce(v_repo.archive_generation, 0) > 0
       AND v_repo.synced_repo_sha IS NULL THEN
      -- Isolate enqueue failures (e.g. assignment without template_repo yet) so membership
      -- changes never roll back; reconcile_stuck_repo_creations remains the fallback.
      BEGIN
        PERFORM public.ensure_group_repo_creation_if_archived(v_repo.id);
      EXCEPTION
        WHEN OTHERS THEN
          RAISE WARNING 'reprovision_archived_github_group_repo_on_member_add: failed for repository %: %', v_repo.id, SQLERRM;
      END;
    END IF;

    -- Deduplicate per `(repo_id, archive_generation)` BEFORE calling
    -- `enqueue_sync_repo_permissions_for_repo` so sequential single-row inserts into the same
    -- group within one transaction never quadratically re-aggregate group usernames or rewrite
    -- queue messages (the worker always resolves live members from PostgreSQL at execution time).
    INSERT INTO pg_temp._pawtograder_tx_member_add_synced_repos (repo_id, archive_generation)
    VALUES (v_repo.id, coalesce(v_repo.archive_generation, 0))
    ON CONFLICT DO NOTHING
    RETURNING repo_id INTO v_inserted_repo_id;

    IF v_inserted_repo_id IS NOT NULL THEN
      BEGIN
        PERFORM public.enqueue_sync_repo_permissions_for_repo(v_repo.id);
      EXCEPTION
        WHEN OTHERS THEN
          DELETE FROM pg_temp._pawtograder_tx_member_add_synced_repos
          WHERE repo_id = v_repo.id
            AND archive_generation = coalesce(v_repo.archive_generation, 0);
          UPDATE public.repositories
          SET permission_sync_needed_at = COALESCE(permission_sync_needed_at, now())
          WHERE id = v_repo.id;
          RAISE WARNING 'reprovision_archived_github_group_repo_on_member_add: permission sync enqueue failed for repository %: %', v_repo.id, SQLERRM;
      END;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.reprovision_archived_github_group_repo_on_member_add() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reprovision_archived_github_group_repo_on_member_add() TO service_role;

CREATE OR REPLACE FUNCTION public.reprovision_archived_github_group_repo_on_member_move()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_repo record;
  v_inserted_repo_id bigint;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS pg_temp._pawtograder_tx_member_add_synced_repos (
    repo_id bigint NOT NULL,
    archive_generation integer NOT NULL,
    PRIMARY KEY (repo_id, archive_generation)
  ) ON COMMIT DELETE ROWS;

  FOR v_repo IN
    SELECT DISTINCT r.id, r.is_github_ready, r.archive_generation, r.synced_repo_sha
    FROM new_rows nr
    JOIN old_rows orw ON orw.id = nr.id
    JOIN public.repositories r ON r.assignment_group_id = nr.assignment_group_id
    JOIN public.assignments a ON a.id = r.assignment_id
    WHERE nr.assignment_group_id IS NOT NULL
      AND nr.assignment_group_id IS DISTINCT FROM orw.assignment_group_id
      AND r.git_provider = 'github'
      AND a.archived_at IS NULL
      AND a.repo_mode NOT IN ('none', 'no_submission')
    ORDER BY r.id ASC
  LOOP
    IF coalesce(v_repo.is_github_ready, false) = false
       AND coalesce(v_repo.archive_generation, 0) > 0
       AND v_repo.synced_repo_sha IS NULL THEN
      BEGIN
        PERFORM public.ensure_group_repo_creation_if_archived(v_repo.id);
      EXCEPTION
        WHEN OTHERS THEN
          RAISE WARNING 'reprovision_archived_github_group_repo_on_member_move: failed for repository %: %', v_repo.id, SQLERRM;
      END;
    END IF;

    INSERT INTO pg_temp._pawtograder_tx_member_add_synced_repos (repo_id, archive_generation)
    VALUES (v_repo.id, coalesce(v_repo.archive_generation, 0))
    ON CONFLICT DO NOTHING
    RETURNING repo_id INTO v_inserted_repo_id;

    IF v_inserted_repo_id IS NOT NULL THEN
      BEGIN
        PERFORM public.enqueue_sync_repo_permissions_for_repo(v_repo.id);
      EXCEPTION
        WHEN OTHERS THEN
          DELETE FROM pg_temp._pawtograder_tx_member_add_synced_repos
          WHERE repo_id = v_repo.id
            AND archive_generation = coalesce(v_repo.archive_generation, 0);
          UPDATE public.repositories
          SET permission_sync_needed_at = COALESCE(permission_sync_needed_at, now())
          WHERE id = v_repo.id;
          RAISE WARNING 'reprovision_archived_github_group_repo_on_member_add: permission sync enqueue failed for repository %: %', v_repo.id, SQLERRM;
      END;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.reprovision_archived_github_group_repo_on_member_move() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reprovision_archived_github_group_repo_on_member_move() TO service_role;

DROP TRIGGER IF EXISTS trg_reprovision_archived_github_group_repo_on_member_add ON public.assignment_groups_members;
DROP TRIGGER IF EXISTS trg_reprovision_archived_github_group_repo_on_member_move ON public.assignment_groups_members;
CREATE TRIGGER trg_reprovision_archived_github_group_repo_on_member_add
  AFTER INSERT ON public.assignment_groups_members
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reprovision_archived_github_group_repo_on_member_add();

CREATE TRIGGER trg_reprovision_archived_github_group_repo_on_member_move
  AFTER UPDATE ON public.assignment_groups_members
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reprovision_archived_github_group_repo_on_member_move();

-- Atomically mark a GitHub repository row as ready (`is_github_ready = true`), serialized with
-- `leave_github_assignment_group` (same lock order: `assignments FOR SHARE` ->
-- `assignment_groups FOR SHARE` -> `repositories FOR UPDATE`). Checks BOTH the repository's
-- `archive_generation` (so an older create from before a leave+rejoin cycle can never mark a
-- newer incarnation ready) AND active group membership for archived incarnations.
DROP FUNCTION IF EXISTS public.mark_github_repository_ready(bigint, text, text, integer);
CREATE OR REPLACE FUNCTION public.mark_github_repository_ready(
  p_repo_id bigint,
  p_synced_repo_sha text DEFAULT NULL,
  p_synced_handout_sha text DEFAULT NULL,
  p_expected_archive_generation integer DEFAULT NULL,
  p_overwrite_existing_baselines boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_assignment_id bigint;
  v_group_id bigint;
  v_locked_group_id bigint;
  v_locked_archive_generation integer;
  v_locked_synced_repo_sha text;
BEGIN
  SELECT r.assignment_id, r.assignment_group_id
  INTO v_assignment_id, v_group_id
  FROM public.repositories r
  WHERE r.id = p_repo_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Follow the exact lock order of leave_github_assignment_group to prevent deadlocks.
  IF v_group_id IS NOT NULL THEN
    PERFORM 1
    FROM public.assignments a
    WHERE a.id = v_assignment_id
    FOR SHARE;

    PERFORM 1
    FROM public.assignment_groups g
    WHERE g.id = v_group_id
    FOR SHARE;
  END IF;

  SELECT r.assignment_group_id, r.archive_generation, r.synced_repo_sha
  INTO v_locked_group_id, v_locked_archive_generation, v_locked_synced_repo_sha
  FROM public.repositories r
  WHERE r.id = p_repo_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF p_expected_archive_generation IS NOT NULL
     AND v_locked_archive_generation IS DISTINCT FROM p_expected_archive_generation THEN
    RETURN false;
  END IF;

  IF v_locked_group_id IS NOT NULL
     AND coalesce(v_locked_archive_generation, 0) > 0
     AND v_locked_synced_repo_sha IS NULL
     AND NOT EXISTS (
       SELECT 1
       FROM public.assignment_groups_members m
       WHERE m.assignment_group_id = v_locked_group_id
     ) THEN
    RETURN false;
  END IF;

  -- When the row is already marked ready (e.g. an idempotent create_repo retry after post-create
  -- permission enqueue failed, while a handout sync already advanced the repo's baselines),
  -- preserve the existing non-null baselines unless the caller explicitly confirmed a fresh
  -- GitHub repository recreation (`p_overwrite_existing_baselines = true`, e.g. recreating a
  -- deleted repo whose DB row was still marked ready).
  UPDATE public.repositories
  SET is_github_ready = true,
      synced_repo_sha = CASE
        WHEN coalesce(p_overwrite_existing_baselines, false) OR coalesce(is_github_ready, false) = false
          THEN COALESCE(NULLIF(p_synced_repo_sha, ''), synced_repo_sha)
        ELSE COALESCE(synced_repo_sha, NULLIF(p_synced_repo_sha, ''))
      END,
      creation_error = NULL,
      reprovisioning_started_at = NULL,
      synced_handout_sha = CASE
        WHEN coalesce(p_overwrite_existing_baselines, false) OR coalesce(is_github_ready, false) = false
          THEN COALESCE(p_synced_handout_sha, synced_handout_sha)
        ELSE COALESCE(synced_handout_sha, p_synced_handout_sha)
      END
  WHERE id = p_repo_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_github_repository_ready(bigint, text, text, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_github_repository_ready(bigint, text, text, integer, boolean) TO service_role;

-- Stamp `archive_generation` onto every `sync_repo_to_handout` message queued by
-- `queue_repository_syncs` (copied verbatim from `20261222130000_handout_sync_queue_and_routing.sql`
-- with `r.archive_generation` added) so even an already-dequeued in-memory batch envelope is
-- rejected if a group leaves, archives, and rejoins to a newer generation before processing.
create or replace function public.queue_repository_syncs(
    p_repository_ids bigint[],
    p_force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_class_id bigint;
    v_repo_record record;
    v_queued_count integer := 0;
    v_skipped_count integer := 0;
    v_skipped_in_flight_count integer := 0;
    v_skipped_forgejo_count integer := 0;
    v_error_count integer := 0;
    v_errors jsonb[] := '{}';
    v_sync_strategy text;
    v_upstream_repo_full_name text;
    v_sync_already_queued boolean;
    v_claimed_id bigint;
    v_engine_setting jsonb;
    v_route_git boolean := false;
    v_send_shadow boolean := false;
    v_message jsonb;
begin
    if auth.uid() is null then
        raise exception 'Not authenticated';
    end if;

    select r.class_id into v_class_id
    from public.repositories r
    where r.id = any(p_repository_ids)
    limit 1;

    if v_class_id is null then
        raise exception 'No repositories found with provided IDs';
    end if;

    if (select count(distinct r.class_id)
        from public.repositories r
        where r.id = any(p_repository_ids)) > 1 then
        raise exception 'All repositories must belong to the same class';
    end if;

    if not (
        exists (select 1 from public.user_privileges up where up.user_id = auth.uid() and up.role = 'admin')
        or v_class_id in (select public.user_class_ids_with_capability('manage_assignments'))
    ) then
        raise exception 'manage_assignments is required to queue repository syncs for class %', v_class_id;
    end if;

    select s.value into v_engine_setting
    from public.system_settings s
    where s.key = 'handout_sync_engine'
    for share;

    v_route_git := coalesce(v_engine_setting -> 'engine' = '"git"'::jsonb, false);
    v_send_shadow := coalesce(v_engine_setting -> 'engine' = '"rest"'::jsonb, false)
        and coalesce(v_engine_setting -> 'shadow' = 'true'::jsonb, false);

    select count(*) into v_skipped_forgejo_count
    from public.repositories r
    where r.id = any(p_repository_ids)
      and r.git_provider = 'forgejo';

    for v_repo_record in
        select
            r.id,
            r.repository,
            r.profile_id,
            r.assignment_group_id,
            r.archive_generation,
            r.synced_handout_sha,
            r.synced_repo_sha,
            r.desired_handout_sha,
            r.sync_blocked_at,
            r.sync_data,
            r.class_id,
            a.id as assignment_id,
            a.template_repo,
            a.latest_template_sha,
            a.title as assignment_title,
            a.repo_mode,
            a.source_assignment_id
        from public.repositories r
        join public.assignments a on r.assignment_id = a.id
        where r.id = any(p_repository_ids)
          and a.template_repo is not null
          and a.template_repo <> ''
          and a.latest_template_sha is not null
          and r.is_github_ready = true
          and r.git_provider <> 'forgejo'
        order by r.id
        for update of r
    loop
        begin
            v_upstream_repo_full_name := null;
            if v_repo_record.repo_mode = 'template_with_student_forks' then
                v_sync_strategy := 'fork_merge_upstream';
                v_upstream_repo_full_name := v_repo_record.template_repo;
            elsif v_repo_record.repo_mode = 'fork_from_prior_assignment' then
                v_sync_strategy := 'fork_merge_upstream';
                if v_repo_record.assignment_group_id is not null then
                    select prior_r.repository into v_upstream_repo_full_name
                    from public.repositories prior_r
                    join public.assignment_groups prior_ag on prior_ag.id = prior_r.assignment_group_id
                    join public.assignment_groups this_ag on this_ag.id = v_repo_record.assignment_group_id
                    where prior_r.assignment_id = v_repo_record.source_assignment_id
                      and prior_ag.name = this_ag.name
                    limit 1;
                else
                    select prior_r.repository into v_upstream_repo_full_name
                    from public.repositories prior_r
                    where prior_r.assignment_id = v_repo_record.source_assignment_id
                      and prior_r.profile_id = v_repo_record.profile_id
                    limit 1;
                end if;
            else
                v_sync_strategy := 'template_pr';
            end if;

            v_sync_already_queued := false;
            begin
                select exists (
                    select 1
                    from (
                        select q.message
                        from pgmq.q_async_calls q
                        where q.message ->> 'method' = 'sync_repo_to_handout'
                        union all
                        select q.message
                        from pgmq.q_async_calls_low_priority q
                        where q.message ->> 'method' = 'sync_repo_to_handout'
                        union all
                        select q.message
                        from pgmq.q_handout_sync q
                        where q.message ->> 'method' = 'sync_repo_to_handout'
                          and q.message -> 'shadow' is distinct from 'true'::jsonb
                    ) m
                    where m.message -> 'args' ->> 'repository_id' = v_repo_record.id::text
                      and m.message -> 'args' ->> 'to_sha' = v_repo_record.latest_template_sha
                      and coalesce(
                          case when (m.message ->> 'archive_generation') ~ '^[0-9]{1,9}$'
                            then (m.message ->> 'archive_generation')::integer
                          end,
                          0
                      ) = v_repo_record.archive_generation
                ) into v_sync_already_queued;
            exception when others then
                v_sync_already_queued := false;
            end;

            if v_sync_already_queued then
                v_skipped_in_flight_count := v_skipped_in_flight_count + 1;
            elsif p_force or
               v_repo_record.desired_handout_sha is null or
               v_repo_record.desired_handout_sha <> v_repo_record.latest_template_sha or
               v_repo_record.sync_blocked_at is not null then

                v_claimed_id := null;

                update public.repositories
                set desired_handout_sha = v_repo_record.latest_template_sha
                where id = v_repo_record.id
                returning id into v_claimed_id;

                if v_claimed_id is null then
                    v_skipped_count := v_skipped_count + 1;
                else
                    v_message := jsonb_build_object(
                        'method', 'sync_repo_to_handout',
                        'args', jsonb_build_object(
                            'repository_id', v_repo_record.id,
                            'repository_full_name', v_repo_record.repository,
                            'template_repo', v_repo_record.template_repo,
                            'from_sha', v_repo_record.synced_handout_sha,
                            'to_sha', v_repo_record.latest_template_sha,
                            'assignment_title', v_repo_record.assignment_title,
                            'sync_strategy', v_sync_strategy,
                            'upstream_repo_full_name', v_upstream_repo_full_name
                        ),
                        'class_id', v_repo_record.class_id,
                        'repo_id', v_repo_record.id,
                        'archive_generation', v_repo_record.archive_generation
                    );

                    perform pgmq_public.send(
                        case when v_route_git then 'handout_sync' else 'async_calls' end,
                        v_message
                    );

                    if v_send_shadow then
                        begin
                            perform pgmq_public.send(
                                'handout_sync',
                                v_message
                                    || jsonb_build_object('shadow', true)
                                    || jsonb_build_object('args', (v_message -> 'args')
                                        || jsonb_build_object('synced_repo_sha', v_repo_record.synced_repo_sha))
                            );
                        exception when others then
                            raise warning 'queue_repository_syncs: shadow copy for repository % not sent: %',
                                v_repo_record.id, sqlerrm;
                        end;
                    end if;

                    v_queued_count := v_queued_count + 1;
                end if;
            else
                v_skipped_count := v_skipped_count + 1;
            end if;
        exception when others then
            v_error_count := v_error_count + 1;
            v_errors := array_append(v_errors, jsonb_build_object(
                'repository_id', v_repo_record.id,
                'repository', v_repo_record.repository,
                'error', sqlerrm
            ));
        end;
    end loop;

    return jsonb_build_object(
        'success', true,
        'queued_count', v_queued_count,
        'skipped_count', v_skipped_count,
        'skipped_in_flight_count', v_skipped_in_flight_count,
        'skipped_forgejo_count', v_skipped_forgejo_count,
        'error_count', v_error_count,
        'errors', v_errors
    );
end;
$$;

revoke all on function public.queue_repository_syncs(bigint[], boolean) from public, anon;
grant execute on function public.queue_repository_syncs(bigint[], boolean) to authenticated, service_role;

-- Register `reconcile_sync_pr_merge` in `pgmq_public.claim_org_slot_and_read` so durable
-- sync-PR merge retries are charged to their owning GitHub org (via `args.repository_full_name`)
-- rather than draining under the `(unknown-method)` bucket.
-- Copied verbatim from `20261221040100_assignment_repo_setup.sql` with `'reconcile_sync_pr_merge'`
-- added to `v_org_expr`.
create or replace function pgmq_public.claim_org_slot_and_read(
  queue_name text,
  sleep_seconds integer,
  n integer,
  holder text,
  lease_ttl_seconds integer,
  max_per_org integer,
  global_cap integer,
  pin_org text default null
)
returns setof pgmq_public.org_slot_row
language plpgsql
set search_path to ''
as $function$
declare
  v_qtable text := pgmq.format_table_name(queue_name, 'q');
  v_queue text := lower(queue_name);
  v_own_slot int;
  v_own_count int;
  v_pin text := lower(pin_org);
  v_org_expr constant text := $ORG$
        case when q.message->>'method' in (
                  'create_repo', 'create_repo_v2', 'sync_student_team', 'sync_staff_team',
                  'sync_repo_permissions', 'archive_repo_and_lock', 'archive_repo_and_lock_v2', 'fetch_repo_analytics',
                  'rerun_autograder', 'sync_repo_to_handout', 'reconcile_sync_pr_merge',
                  'verify_legacy_archived_group_repo', 'setup_handout_repo', 'setup_solution_repo')
             then lower(coalesce(
                    nullif(q.message->'args'->>'org', ''),
                    nullif(split_part(q.message->'args'->>'repository', '/', 1), ''),
                    nullif(split_part(q.message->'args'->>'repository_full_name', '/', 1), ''),
                    nullif((select c.github_org
                              from public.classes c
                             where c.id::text = q.message->>'class_id'), ''),
                    '(unresolved)'))
             else '(unknown-method)'
        end
  $ORG$;
  v_sql text;
begin
  if holder is null or holder = '' then
    raise exception 'claim_org_slot_and_read: holder must be a non-empty string';
  end if;
  if n is null or n < 1 then
    raise exception 'claim_org_slot_and_read: n must be >= 1 (got %)', n;
  end if;
  if sleep_seconds is null or sleep_seconds < 0 then
    raise exception 'claim_org_slot_and_read: sleep_seconds must be >= 0 (got %)', sleep_seconds;
  end if;
  if lease_ttl_seconds is null or lease_ttl_seconds < 1 then
    raise exception 'claim_org_slot_and_read: lease_ttl_seconds must be >= 1 (got %)', lease_ttl_seconds;
  end if;
  if pin_org is not null and pin_org = '' then
    raise exception 'claim_org_slot_and_read: pin_org must be a non-empty org, or null for no pin';
  end if;

  if max_per_org is null or max_per_org < 1 or global_cap is null or global_cap < 1 then
    return query select 'no_capacity'::text, null::text, null::bigint, null::integer,
                        null::timestamptz, null::timestamptz, null::jsonb;
    return;
  end if;

  if not exists (select 1 from public.async_worker_slots s where s.queue_name = v_queue) then
    raise exception 'claim_org_slot_and_read: no slot pool seeded for queue %, so this queue can '
                    'never drain. Seed public.async_worker_slots in a migration.', v_queue;
  end if;

  perform pg_advisory_xact_lock(1346850129, 0);

  with mine as (
    select s.slot
      from public.async_worker_slots s
     where s.queue_name = v_queue
       and s.holder = claim_org_slot_and_read.holder
     order by s.slot
       for update
  )
  select min(m.slot), count(*) into v_own_slot, v_own_count from mine m;

  if coalesce(v_own_count, 0) > 1 then
    update public.async_worker_slots s
       set org = null, holder = null, claimed_at = null, expires_at = '-infinity'
     where s.queue_name = v_queue
       and s.holder = claim_org_slot_and_read.holder
       and s.slot <> v_own_slot;
  end if;

  v_sql := format($QUERY$
    with demand as (
        select r.org, count(*)::int as ready
          from (
                select r0.org
                  from (
                        select %6$s as org
                          from pgmq.%1$I q
                         where q.vt <= clock_timestamp()
                       ) r0
                 where $7 is null or r0.org = $7
                 limit case when $7 is null then null::bigint
                            else $2::bigint * $3::bigint end
               ) r
         group by 1
    ),
    live as (
        select s.org, s.holder
          from public.async_worker_slots s
         where s.expires_at > clock_timestamp()
    ),
    active as (
        select l.org,
               count(*) filter (where l.holder is distinct from $1)::int as a_others,
               count(*)::int as a_all
          from live l group by 1
    ),
    winner as (
        select d.org
          from demand d
          left join active a on a.org = d.org
         where ($7 is null or d.org = $7)
           and (select count(*) from live l2 where l2.holder is distinct from $1) < $4
           and coalesce(a.a_others, 0) < least(ceil(d.ready::numeric / $2) + coalesce(a.a_all, 0), $3)
         order by coalesce(a.a_others, 0) asc,
                  least(ceil(d.ready::numeric / $2) + coalesce(a.a_all, 0), $3) - coalesce(a.a_others, 0) desc,
                  d.org asc
         limit 1
    ),
    free_slot as (
        select s.queue_name, s.slot
          from public.async_worker_slots s
         where s.queue_name = $5
           and exists (select 1 from winner)
           and case when $6 is null then s.expires_at <= clock_timestamp() else s.slot = $6 end
         order by s.slot asc
         limit 1
         for update of s skip locked
    ),
    claimed as (
        update public.async_worker_slots s
           set org        = (select w.org from winner w),
               holder     = $1,
               claimed_at = clock_timestamp(),
               expires_at = clock_timestamp() + %2$L::interval
          from free_slot f
         where s.queue_name = f.queue_name
           and s.slot = f.slot
        returning s.org
    ),
    picked as (
        select q.msg_id
          from pgmq.%3$I q
         where q.vt <= clock_timestamp()
           and exists (select 1 from claimed)
           and %6$s = (select k.org from claimed k)
         order by q.msg_id asc
         limit $2
         for update of q skip locked
    ),
    drained as (
        update pgmq.%4$I m
           set vt = clock_timestamp() + %5$L::interval,
               read_ct = m.read_ct + 1
          from picked p
         where m.msg_id = p.msg_id
        returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
    )
    select 'claimed'::text, (select k.org from claimed k),
           d.msg_id, d.read_ct, d.enqueued_at, d.vt, d.message
      from drained d
    union all
    select case when exists (select 1 from demand d where $7 is null or d.org = $7)
                then 'no_capacity' else 'no_demand' end,
           null::text, null::bigint, null::integer, null::timestamptz, null::timestamptz, null::jsonb
     where not exists (select 1 from drained)
  $QUERY$,
    v_qtable,
    make_interval(secs => lease_ttl_seconds),
    v_qtable,
    v_qtable,
    make_interval(secs => sleep_seconds),
    v_org_expr
  );

  return query execute v_sql using holder, n, max_per_org, global_cap, v_queue, v_own_slot, v_pin;
end;
$function$;

revoke all on function pgmq_public.claim_org_slot_and_read(text, integer, integer, text, integer, integer, integer, text)
  from public, anon, authenticated;
grant all on function pgmq_public.claim_org_slot_and_read(text, integer, integer, text, integer, integer, integer, text)
  to "service_role";
