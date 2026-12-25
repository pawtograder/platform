-- Regression checks for bulk archive_repo_and_lock low-priority queue routing.
-- Runs inside a rolled-back transaction so the database is left untouched.

BEGIN;

CREATE FUNCTION pg_temp.ok(cond boolean, label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT COALESCE(cond, false) THEN
    RAISE EXCEPTION 'FAIL: %', label;
  END IF;
END;
$$;

DO $$
DECLARE
  v_class_id bigint := 994401;
  v_inst_uid uuid := gen_random_uuid();
  v_stu_uid uuid := gen_random_uuid();
  v_inst_priv uuid := gen_random_uuid();
  v_inst_pub uuid := gen_random_uuid();
  v_stu_priv uuid := gen_random_uuid();
  v_stu_pub uuid := gen_random_uuid();
  v_srs_id bigint;
  v_assign_del_id bigint;
  v_assign_clean_id bigint;
  v_msg_default bigint;
  v_msg_low bigint;
  v_invalid_rejected boolean := false;
  v_del_result jsonb;
  v_clean_result jsonb;
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES
    (v_inst_uid, 'archive-inst@example.com'),
    (v_stu_uid, 'archive-stu@example.com');

  INSERT INTO public.users (user_id, email, name)
  VALUES
    (v_inst_uid, 'archive-inst@example.com', 'Archive Inst'),
    (v_stu_uid, 'archive-stu@example.com', 'Archive Stu')
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.classes (id, name, slug, time_zone, github_org)
  VALUES (v_class_id, 'Archive Routing Test', 'archive-routing-994401', 'America/New_York', 'archive-test-org');

  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES
    (v_inst_priv, v_class_id, true, 'inst-priv'),
    (v_inst_pub, v_class_id, false, 'inst-pub'),
    (v_stu_priv, v_class_id, true, 'stu-priv'),
    (v_stu_pub, v_class_id, false, 'stu-pub');

  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
  VALUES
    (v_inst_uid, v_class_id, 'instructor', v_inst_priv, v_inst_pub, false),
    (v_stu_uid, v_class_id, 'student', v_stu_priv, v_stu_pub, false);

  -- 1) Single-repo default routes to async_calls
  v_msg_default := public.enqueue_github_archive_repo(
    v_class_id, 'archive-test-org', 'single-repo-default', 'single-default-debug', 'github'
  );
  PERFORM pg_temp.ok(
    v_msg_default IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM pgmq.q_async_calls
      WHERE msg_id = v_msg_default
        AND message->>'method' = 'archive_repo_and_lock_v2'
        AND message->>'debug_id' = 'single-default-debug'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pgmq.q_async_calls_low_priority
      WHERE message->>'debug_id' = 'single-default-debug'
    ),
    'enqueue_github_archive_repo defaults to async_calls'
  );

  -- 2) Explicit async_calls_low_priority routes to async_calls_low_priority
  v_msg_low := public.enqueue_github_archive_repo(
    v_class_id, 'archive-test-org', 'explicit-low-repo', 'explicit-low-debug', 'github', 'async_calls_low_priority'
  );
  PERFORM pg_temp.ok(
    v_msg_low IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM pgmq.q_async_calls_low_priority
      WHERE msg_id = v_msg_low
        AND message->>'method' = 'archive_repo_and_lock_v2'
        AND message->>'debug_id' = 'explicit-low-debug'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pgmq.q_async_calls
      WHERE message->>'debug_id' = 'explicit-low-debug'
    ),
    'enqueue_github_archive_repo routes to async_calls_low_priority when requested'
  );

  -- 3) Unknown queue names are rejected
  BEGIN
    PERFORM public.enqueue_github_archive_repo(
      v_class_id, 'archive-test-org', 'bad-queue-repo', 'bad-queue-debug', 'github', 'unseeded_queue'
    );
  EXCEPTION
    WHEN invalid_parameter_value THEN
      v_invalid_rejected := true;
  END;
  PERFORM pg_temp.ok(v_invalid_rejected, 'enqueue_github_archive_repo rejects invalid queue names');

  -- 4) delete_assignment_with_all_data routes all GitHub archive jobs to async_calls_low_priority
  INSERT INTO public.assignment_self_review_settings (class_id, enabled)
  VALUES (v_class_id, false)
  RETURNING id INTO v_srs_id;

  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, template_repo, git_provider, skip_repo_setup
  ) VALUES (
    v_class_id, 'Bulk Delete Routing', 'bulk-delete-routing', 'desc',
    now() - interval '2 days', now() + interval '5 days', 100, 0,
    'individual', v_srs_id, 'archive-test-org/hw-template', 'github', true
  )
  RETURNING id INTO v_assign_del_id;

  INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository, git_provider, is_github_ready)
  VALUES (v_class_id, v_assign_del_id, v_stu_priv, 'archive-test-org/hw_stu_1', 'github', true);

  -- Live ownership guard matches case-insensitively and treats '_' literally (not as LIKE wildcard)
  PERFORM pg_temp.ok(
    public.is_github_repository_in_use('ARCHIVE-TEST-ORG', 'HW_STU_1') = true
    AND public.is_github_repository_in_use('ignored-org', 'archive-test-org/hw-template') = true
    AND public.is_github_repository_in_use('archive-test-org', 'hwXstuX1') = false,
    'is_github_repository_in_use detects live student/template repos without wildcard false positives'
  );

  v_del_result := public.delete_assignment_with_all_data(v_assign_del_id, v_class_id, true);

  PERFORM pg_temp.ok(
    public.is_github_repository_in_use('archive-test-org', 'hw_stu_1') = false
    AND public.is_github_repository_in_use('archive-test-org', 'hw-template') = false,
    'is_github_repository_in_use returns false once assignment and repositories are deleted'
  );

  PERFORM pg_temp.ok(
    (v_del_result->>'success')::boolean = true
    AND (v_del_result->>'github_archives_queued')::integer = 2
    AND (
      SELECT count(*) FROM pgmq.q_async_calls_low_priority
      WHERE message->>'method' = 'archive_repo_and_lock_v2'
        AND message->>'debug_id' LIKE ('assignment-delete-' || v_assign_del_id::text || '-%')
    ) = 2
    AND (
      SELECT count(*) FROM pgmq.q_async_calls
      WHERE message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND message->>'debug_id' LIKE ('assignment-delete-' || v_assign_del_id::text || '-%')
    ) = 0,
    'delete_assignment_with_all_data enqueues archive_repo_and_lock jobs to async_calls_low_priority'
  );

  -- 5) cleanup_individual_repositories_for_assignment routes archive jobs to async_calls_low_priority
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, git_provider, skip_repo_setup
  ) VALUES (
    v_class_id, 'Bulk Cleanup Routing', 'bulk-cleanup-routing', 'desc',
    now() - interval '2 days', now() + interval '5 days', 100, 0,
    'groups', v_srs_id, 'github', true
  )
  RETURNING id INTO v_assign_clean_id;

  INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository, git_provider, is_github_ready)
  VALUES (v_class_id, v_assign_clean_id, v_stu_priv, 'archive-test-org/hw-clean-stu-1', 'github', true);

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_inst_uid::text, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_inst_uid::text, true);
  v_clean_result := public.cleanup_individual_repositories_for_assignment(v_class_id, v_assign_clean_id);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  PERFORM pg_temp.ok(
    (v_clean_result->'summary'->>'repositories_enqueued_for_archive')::integer = 1
    AND (
      SELECT count(*) FROM pgmq.q_async_calls_low_priority
      WHERE message->>'method' = 'archive_repo_and_lock_v2'
        AND message->>'debug_id' LIKE 'cleanup-individual-repos-%'
        AND message->'args'->>'repo' = 'hw-clean-stu-1'
    ) = 1
    AND (
      SELECT count(*) FROM pgmq.q_async_calls
      WHERE message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
        AND message->>'debug_id' LIKE 'cleanup-individual-repos-%'
        AND message->'args'->>'repo' = 'hw-clean-stu-1'
    ) = 0,
    'cleanup_individual_repositories_for_assignment enqueues archive_repo_and_lock jobs to async_calls_low_priority'
  );

  -- 6) Retained empty-group repository (assignment-group-leave last-member path) is NOT treated as in use,
  --    while a populated group repository IS treated as in use.
  DECLARE
    v_grp_id bigint;
    v_grp_repo_id bigint;
    v_claim_first jsonb;
    v_claim_second jsonb;
    v_claim_after_release jsonb;
    v_claim_after_archive jsonb;
    v_claimed_low_ids bigint[];
  BEGIN
    INSERT INTO public.assignment_groups (class_id, assignment_id, name)
    VALUES (v_class_id, v_assign_clean_id, 'Empty Leave Group')
    RETURNING id INTO v_grp_id;

    INSERT INTO public.repositories (class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready)
    VALUES (v_class_id, v_assign_clean_id, v_grp_id, 'archive-test-org/hw-empty-grp', 'github', true)
    RETURNING id INTO v_grp_repo_id;

    -- Ready empty groups (e.g. instructor-created empty group or retained empty group with
    -- submissions) MUST remain protected by is_github_repository_in_use until archived.
    PERFORM pg_temp.ok(
      public.is_github_repository_in_use('archive-test-org', 'hw-empty-grp') = true,
      'is_github_repository_in_use protects ready repositories belonging to empty groups'
    );

    -- Intentionally archived empty groups have is_github_ready = false, so they do not block archival.
    UPDATE public.repositories
    SET is_github_ready = false, archive_generation = 1
    WHERE id = v_grp_repo_id;

    PERFORM pg_temp.ok(
      public.is_github_repository_in_use('archive-test-org', 'hw-empty-grp') = false,
      'is_github_repository_in_use returns false for archived empty-group repository (is_github_ready = false)'
    );

    UPDATE public.repositories
    SET is_github_ready = true, archive_generation = 0
    WHERE id = v_grp_repo_id;

    INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
    VALUES (v_class_id, v_assign_clean_id, v_grp_id, v_stu_priv, v_inst_priv);

    PERFORM pg_temp.ok(
      public.is_github_repository_in_use('archive-test-org', 'hw-empty-grp') = true,
      'is_github_repository_in_use returns true once a group has an active member'
    );

    -- 7) Pending-creation row (is_github_ready = false) does NOT block archival;
    --    claim_pending_github_archive_for_repo refuses stale creations superseded by newer archives,
    --    retires redundant archives on shared live templates, and finish_claimed_github_archives
    --    completes api_gateway_calls metrics.
    DECLARE
      v_pending_repo_id bigint;
      v_shared_a_id bigint;
      v_shared_msg_id bigint;
      v_shared_claim jsonb;
      v_superseded_claim jsonb;
      v_clean_log_id bigint;
    BEGIN
      INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository, git_provider, is_github_ready)
      VALUES (v_class_id, v_assign_clean_id, v_stu_priv, 'archive-test-org/hw-pending-create', 'github', false)
      RETURNING id INTO v_pending_repo_id;

      PERFORM pg_temp.ok(
        public.is_github_repository_in_use('archive-test-org', 'hw-pending-create') = false,
        'is_github_repository_in_use returns false for pending creation row with is_github_ready = false'
      );

      PERFORM pg_temp.ok(
        (public.claim_pending_github_archive_for_repo('archive-test-org', 'no-pending-archive')->>'status') = 'none',
        'claim_pending_github_archive_for_repo returns none when no archive is queued'
      );

      -- Stale creation enqueued BEFORE the pending archive is rejected as superseded without consuming the archive
      v_superseded_claim := public.claim_pending_github_archive_for_repo(
        'archive-test-org', 'hw-clean-stu-1', now() - interval '10 minutes'
      );
      PERFORM pg_temp.ok(
        v_superseded_claim->>'status' = 'superseded',
        'claim_pending_github_archive_for_repo returns superseded for stale create_repo older than pending archive'
      );

      -- Shared live template owned by an existing assignment created before the archive is protected
      INSERT INTO public.assignments (
        class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
        group_config, self_review_setting_id, template_repo, git_provider, skip_repo_setup, created_at
      ) VALUES (
        v_class_id, 'Shared Template Owner', 'shared-template-owner', 'desc',
        now() - interval '5 days', now() + interval '5 days', 100, 0,
        'individual', v_srs_id, 'archive-test-org/shared-template', 'github', true, now() - interval '1 hour'
      )
      RETURNING id INTO v_shared_a_id;

      v_shared_msg_id := public.enqueue_github_archive_repo(
        v_class_id, 'archive-test-org', 'shared-template', 'shared-template-debug', 'github', 'async_calls_low_priority'
      );
      v_shared_claim := public.claim_pending_github_archive_for_repo(
        'archive-test-org', 'shared-template', now() + interval '1 minute'
      );
      PERFORM pg_temp.ok(
        v_shared_claim->>'status' = 'none'
        AND NOT EXISTS (SELECT 1 FROM pgmq.q_async_calls_low_priority WHERE msg_id = v_shared_msg_id)
        AND (SELECT status_code FROM public.api_gateway_calls WHERE debug_id = 'shared-template-debug') = 200,
        'claim_pending_github_archive_for_repo protects shared live template and completes gateway metric'
      );

      SELECT (message->>'log_id')::bigint INTO v_clean_log_id
      FROM pgmq.q_async_calls_low_priority
      WHERE message->>'method' = 'archive_repo_and_lock_v2'
        AND message->'args'->>'repo' = 'hw-clean-stu-1'
      LIMIT 1;

      v_claim_first := public.claim_pending_github_archive_for_repo(
        'ARCHIVE-TEST-ORG', 'HW-CLEAN-STU-1', now() + interval '1 minute'
      );
      PERFORM pg_temp.ok(
        v_claim_first->>'status' = 'claimed'
        AND jsonb_array_length(v_claim_first->'low_priority_claims') = 1
        AND v_claim_first->>'claim_vt' IS NOT NULL
        AND v_claim_first->>'enqueued_at' IS NOT NULL,
        'claim_pending_github_archive_for_repo claims pending low-priority archive case-insensitively'
      );

      -- Second concurrent claim sees it as in_flight while VT is held
      v_claim_second := public.claim_pending_github_archive_for_repo(
        'archive-test-org', 'hw-clean-stu-1', now() + interval '1 minute'
      );
      PERFORM pg_temp.ok(
        v_claim_second->>'status' = 'in_flight',
        'claim_pending_github_archive_for_repo reports in_flight while another caller holds the claim'
      );

      -- Stale / wrong claim_vt cannot finalize or release an active claim
      PERFORM pg_temp.ok(
        public.finish_claimed_github_archives(
          '[]'::jsonb,
          v_claim_first->'low_priority_claims',
          now() - interval '1 second',
          true
        ) = false
        AND public.finish_claimed_github_archives(
          '[]'::jsonb,
          v_claim_first->'low_priority_claims',
          (v_claim_first->>'claim_vt')::timestamptz + interval '1 second',
          true
        ) = false,
        'finish_claimed_github_archives rejects expired or mismatched claim_vt without mutating queue'
      );

      -- Releasing on failure with valid claim fence makes it claimable again immediately
      PERFORM pg_temp.ok(
        public.finish_claimed_github_archives(
          '[]'::jsonb,
          v_claim_first->'low_priority_claims',
          (v_claim_first->>'claim_vt')::timestamptz,
          false
        ) = true,
        'finish_claimed_github_archives(p_archive=false) releases owned claimed messages'
      );
      v_claim_after_release := public.claim_pending_github_archive_for_repo(
        'archive-test-org', 'hw-clean-stu-1', now() + interval '1 minute'
      );
      PERFORM pg_temp.ok(
        v_claim_after_release->>'status' = 'claimed'
        AND ((v_claim_after_release->'low_priority_claims'->0->>'read_ct')::integer =
             (v_claim_first->'low_priority_claims'->0->>'read_ct')::integer)
        AND (v_claim_after_release->>'claim_vt')::timestamptz > (v_claim_first->>'claim_vt')::timestamptz,
        're-claiming after release succeeds with restored read_ct and a strictly newer claim_vt'
      );

      -- Old claim token from the first claim cannot archive after re-claim incremented read_ct
      PERFORM pg_temp.ok(
        public.finish_claimed_github_archives(
          '[]'::jsonb,
          v_claim_first->'low_priority_claims',
          (v_claim_first->>'claim_vt')::timestamptz,
          true
        ) = false,
        'finish_claimed_github_archives rejects stale read_ct after message was reclaimed'
      );

      -- Archiving on success removes it from the active queue AND marks api_gateway_calls status_code=200
      PERFORM pg_temp.ok(
        public.finish_claimed_github_archives(
          '[]'::jsonb,
          v_claim_after_release->'low_priority_claims',
          (v_claim_after_release->>'claim_vt')::timestamptz,
          true
        ) = true,
        'finish_claimed_github_archives(p_archive=true) returns true for valid owned claim'
      );
      v_claim_after_archive := public.claim_pending_github_archive_for_repo(
        'archive-test-org', 'hw-clean-stu-1', now() + interval '1 minute'
      );
      PERFORM pg_temp.ok(
        v_claim_after_archive->>'status' = 'none'
        AND (SELECT status_code = 200 AND message_processed_at IS NOT NULL FROM public.api_gateway_calls WHERE id = v_clean_log_id),
        'finish_claimed_github_archives(p_archive=true) archives claimed messages and completes api_gateway_calls'
      );

      -- 8) Coalescing multiple queued archives preserves the NEWEST original_enqueued_at timestamp
      DECLARE
        v_older_msg bigint;
        v_newer_msg bigint;
        v_older_ts timestamptz := now() - interval '30 minutes';
        v_newer_ts timestamptz := now() - interval '2 minutes';
        v_coalesced_claim jsonb;
      BEGIN
        v_older_msg := public.enqueue_github_archive_repo(
          v_class_id, 'archive-test-org', 'hw-coalesced-ts', 'coalesced-older', 'github', 'async_calls_low_priority'
        );
        v_newer_msg := public.enqueue_github_archive_repo(
          v_class_id, 'archive-test-org', 'hw-coalesced-ts', 'coalesced-newer', 'github', 'async_calls'
        );
        UPDATE pgmq.q_async_calls_low_priority
        SET message = jsonb_set(message, '{original_enqueued_at}', to_jsonb(v_older_ts))
        WHERE msg_id = v_older_msg;
        UPDATE pgmq.q_async_calls
        SET message = jsonb_set(message, '{original_enqueued_at}', to_jsonb(v_newer_ts))
        WHERE msg_id = v_newer_msg;

        v_coalesced_claim := public.claim_pending_github_archive_for_repo(
          'archive-test-org', 'hw-coalesced-ts', now()
        );
        PERFORM pg_temp.ok(
          v_coalesced_claim->>'status' = 'claimed'
          AND jsonb_array_length(v_coalesced_claim->'main_claims') = 1
          AND jsonb_array_length(v_coalesced_claim->'low_priority_claims') = 1
          AND (v_coalesced_claim->>'enqueued_at')::timestamptz = v_newer_ts,
          'claim_pending_github_archive_for_repo preserves the newest effective enqueue timestamp across coalesced queues'
        );

        PERFORM pg_temp.ok(
          public.finish_claimed_github_archives(
            v_coalesced_claim->'main_claims',
            v_coalesced_claim->'low_priority_claims',
            (v_coalesced_claim->>'claim_vt')::timestamptz,
            true
          ) = true,
          'finish_claimed_github_archives archives coalesced main + low-priority claims atomically'
        );
      END;

      -- 9) Partial expression indexes exist on both pgmq queues, p_debug_id_prefix scopes claims
      --    strictly to the originating assignment deletion, extend_claimed_github_archives renews
      --    active leases, and has_pending_github_repository_replacement distinguishes orphans from
      --    live pending replacements.
      DECLARE
        v_prefix_msg bigint;
        v_wrong_prefix_claim jsonb;
        v_right_prefix_claim jsonb;
        v_extended_vt timestamptz;
        v_old_vt timestamptz;
      BEGIN
        PERFORM pg_temp.ok(
          EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = 'pgmq' AND tablename = 'q_async_calls' AND indexname = 'idx_q_async_calls_archive_target'
          )
          AND EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = 'pgmq' AND tablename = 'q_async_calls_low_priority' AND indexname = 'idx_q_async_calls_low_priority_archive_target'
          )
          AND EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = 'pgmq' AND tablename = 'q_async_calls_dlq' AND indexname = 'idx_q_async_calls_dlq_archive_target'
          )
          AND EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'repositories' AND indexname = 'idx_repositories_github_normalized_repo'
          )
          AND EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'assignments' AND indexname = 'idx_assignments_github_normalized_template_repo'
          )
          AND EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'autograder' AND indexname = 'idx_autograder_normalized_grader_repo'
          ),
          'partial expression indexes exist on both pgmq queues and normalized repo ownership tables'
        );

        PERFORM pg_temp.ok(
          public.has_pending_github_repository_replacement('archive-test-org', 'hw-stale-orphan', now() - interval '1 minute') = false
          AND public.has_pending_github_repository_replacement('archive-test-org', 'hw-pending-create', now() - interval '1 minute') = true,
          'has_pending_github_repository_replacement returns false for orphan and true for live pending replacement'
        );

        v_prefix_msg := public.enqueue_github_archive_repo(
          v_class_id, 'archive-test-org', 'hw-prefix-test', 'assignment-delete-777-student-1', 'github', 'async_calls_low_priority'
        );
        v_wrong_prefix_claim := public.claim_pending_github_archive_for_repo(
          'archive-test-org', 'hw-prefix-test', NULL, 'assignment-delete-888-'
        );
        PERFORM pg_temp.ok(
          v_wrong_prefix_claim->>'status' = 'none',
          'claim_pending_github_archive_for_repo ignores archives whose debug_id does not match p_debug_id_prefix'
        );

        v_right_prefix_claim := public.claim_pending_github_archive_for_repo(
          'archive-test-org', 'hw-prefix-test', NULL, 'assignment-delete-777-'
        );
        PERFORM pg_temp.ok(
          v_right_prefix_claim->>'status' = 'claimed'
          AND jsonb_array_length(v_right_prefix_claim->'low_priority_claims') = 1,
          'claim_pending_github_archive_for_repo claims matching p_debug_id_prefix archive'
        );

        v_old_vt := (v_right_prefix_claim->>'claim_vt')::timestamptz;
        v_extended_vt := public.extend_claimed_github_archives(
          '[]'::jsonb,
          v_right_prefix_claim->'low_priority_claims',
          v_old_vt
        );
        PERFORM pg_temp.ok(
          v_extended_vt IS NOT NULL AND v_extended_vt >= v_old_vt,
          'extend_claimed_github_archives renews active claim lease and returns new claim_vt'
        );

        -- Old claim_vt is rejected after renewal; new extended claim_vt succeeds
        PERFORM pg_temp.ok(
          public.extend_claimed_github_archives('[]'::jsonb, v_right_prefix_claim->'low_priority_claims', v_old_vt) IS NULL
          AND public.finish_claimed_github_archives('[]'::jsonb, v_right_prefix_claim->'low_priority_claims', v_old_vt, true) = false
          AND public.finish_claimed_github_archives('[]'::jsonb, v_right_prefix_claim->'low_priority_claims', v_extended_vt, true) = true,
          'old claim_vt is rejected after renewal and renewed claim_vt finalizes cleanly'
        );

        -- 10) leave_github_assignment_group atomically marks last-member group repo unready and
        --     enqueues archive, AND reconcile_stuck_repo_creations excludes empty group repos.
        DECLARE
          v_assign_leave_id bigint;
          v_leave_grp_id bigint;
          v_leave_repo_id bigint;
          v_leave_mem_id bigint;
          v_leave_res jsonb;
          v_reconciled integer;
        BEGIN
          INSERT INTO public.assignments (
            class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
            group_config, self_review_setting_id, git_provider, skip_repo_setup
          ) VALUES (
            v_class_id, 'Atomic Leave Routing', 'atomic-leave-routing', 'desc',
            now() - interval '2 days', now() + interval '5 days', 100, 0,
            'groups', v_srs_id, 'github', true
          )
          RETURNING id INTO v_assign_leave_id;

          INSERT INTO public.assignment_groups (class_id, assignment_id, name)
          VALUES (v_class_id, v_assign_leave_id, 'Atomic Leave Group')
          RETURNING id INTO v_leave_grp_id;

          INSERT INTO public.repositories (
            class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready, synced_repo_sha, updated_at
          ) VALUES (
            v_class_id, v_assign_leave_id, v_leave_grp_id, 'archive-test-org/hw-atomic-leave', 'github', true, 'prevsha123', now() - interval '2 hours'
          )
          RETURNING id INTO v_leave_repo_id;

          INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
          VALUES (v_class_id, v_assign_leave_id, v_leave_grp_id, v_stu_priv, v_inst_priv)
          RETURNING id INTO v_leave_mem_id;

          v_leave_res := public.leave_github_assignment_group(v_leave_mem_id);
          PERFORM pg_temp.ok(
            (v_leave_res->>'removed')::boolean = true
            AND (v_leave_res->>'archived')::boolean = true
            AND (SELECT is_github_ready = false AND synced_repo_sha IS NULL FROM public.repositories WHERE id = v_leave_repo_id)
            AND EXISTS (
              SELECT 1 FROM pgmq.q_async_calls
              WHERE message->>'method' = 'archive_repo_and_lock_v2'
                AND message->>'debug_id' = ('assignment-group-leave-' || v_leave_grp_id::text)
                AND message->'args'->>'repo' = 'hw-atomic-leave'
            ),
            'leave_github_assignment_group atomically marks repo unready, clears synced_repo_sha, and enqueues archive when last member leaves'
          );

          -- Backdate updated_at and created_at so reconciler & alert RPC would pick it up if empty
          -- archived groups weren't excluded
          UPDATE public.repositories
          SET updated_at = now() - interval '2 hours',
              created_at = now() - interval '6 hours'
          WHERE id = v_leave_repo_id;

          v_reconciled := public.reconcile_stuck_repo_creations(15);
          PERFORM pg_temp.ok(
            NOT EXISTS (
              SELECT 1 FROM pgmq.q_async_calls
              WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                AND (message->>'repo_id')::bigint = v_leave_repo_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM public.list_stuck_github_repositories(now() - interval '1 hour', 50) s
              WHERE s.id = v_leave_repo_id
            ),
            'reconcile_stuck_repo_creations and list_stuck_github_repositories exclude archived empty-group repositories'
          );

          -- mark_github_repository_ready refuses to mark an emptied group repo ready, refuses
          -- stale archive_generation even AFTER a student rejoins, and succeeds with the matching
          -- generation; ensure_group_repo_creation_if_archived deduplicates concurrent joins.
          DECLARE
            v_marked_empty boolean;
            v_marked_stale_gen boolean;
            v_marked_ready boolean;
            v_enqueued_first boolean;
            v_enqueued_second boolean;
          BEGIN
            PERFORM pg_temp.ok(
              (SELECT archive_generation = 1 FROM public.repositories WHERE id = v_leave_repo_id),
              'leave_github_assignment_group increments archive_generation on last-member departure'
            );

            v_marked_empty := public.mark_github_repository_ready(v_leave_repo_id, 'deadbeef', 'handoutsha', 1);
            PERFORM pg_temp.ok(
              v_marked_empty = false
              AND (SELECT is_github_ready = false FROM public.repositories WHERE id = v_leave_repo_id),
              'mark_github_repository_ready refuses to mark an archived empty group repository ready'
            );

            -- Seed a stale gen-0 create_repo BEFORE rejoining so we prove BOTH the AFTER INSERT
            -- trigger and ensure_group_repo_creation_if_archived ignore stale gen-0 creates and
            -- deduplicate subsequent gen-1 joins.
            UPDATE public.assignments SET template_repo = 'archive-test-org/leave-tpl' WHERE id = v_assign_leave_id;
            PERFORM pgmq.send(
              'async_calls',
              jsonb_build_object(
                'method', 'create_repo',
                'repo_id', v_leave_repo_id,
                'archive_generation', 0,
                'args', jsonb_build_object('org', 'archive-test-org', 'repoName', 'hw-atomic-leave')
              )
            );

            INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
            VALUES (v_class_id, v_assign_leave_id, v_leave_grp_id, v_stu_priv, v_inst_priv);

            -- Stale generation 0 create_repo cannot mark generation 1 ready even after a student rejoined!
            v_marked_stale_gen := public.mark_github_repository_ready(v_leave_repo_id, 'oldsha', 'handoutsha', 0);
            PERFORM pg_temp.ok(
              v_marked_stale_gen = false
              AND (SELECT is_github_ready = false FROM public.repositories WHERE id = v_leave_repo_id),
              'mark_github_repository_ready rejects stale archive_generation across leave+rejoin cycle'
            );

            -- The AFTER INSERT trigger already enqueued exactly one gen-1 create_repo despite the
            -- stale gen-0 message, so explicit ensure_group_repo_creation_if_archived deduplicates.
            v_enqueued_first := public.ensure_group_repo_creation_if_archived(v_leave_repo_id);
            v_enqueued_second := public.ensure_group_repo_creation_if_archived(v_leave_repo_id);
            PERFORM pg_temp.ok(
              v_enqueued_first = false
              AND v_enqueued_second = false
              AND (
                SELECT count(*) FROM pgmq.q_async_calls
                WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                  AND (message->>'repo_id')::bigint = v_leave_repo_id
                  AND (message->>'archive_generation')::integer = 1
              ) = 1,
              'trigger and ensure_group_repo_creation_if_archived ignore stale gen-0 creates and deduplicate gen-1 joins'
            );

            v_marked_ready := public.mark_github_repository_ready(v_leave_repo_id, 'deadbeef', 'handoutsha', 1);
            PERFORM pg_temp.ok(
              v_marked_ready = true
              AND (SELECT is_github_ready = true AND synced_repo_sha = 'deadbeef' FROM public.repositories WHERE id = v_leave_repo_id),
              'mark_github_repository_ready marks group repository ready for matching archive_generation once group has active members'
            );

            -- Parked creation_error on an unready archived group repo must NOT be auto-requeued
            UPDATE public.repositories
            SET is_github_ready = false, creation_error = 'template repo missing'
            WHERE id = v_leave_repo_id;
            DELETE FROM pgmq.q_async_calls
            WHERE message->>'method' IN ('create_repo', 'create_repo_v2') AND (message->>'repo_id')::bigint = v_leave_repo_id;
            PERFORM pg_temp.ok(
              public.ensure_group_repo_creation_if_archived(v_leave_repo_id) = false,
              'ensure_group_repo_creation_if_archived respects parked creation_error'
            );

            -- Stale gen-0 DLQ entry must NOT park a gen-1 repository during reconciliation
            UPDATE public.repositories
            SET is_github_ready = false, creation_error = NULL, last_creation_attempt_at = now() - interval '1 hour', updated_at = now() - interval '2 hours'
            WHERE id = v_leave_repo_id;
            PERFORM pgmq.send(
              'async_calls_dlq',
              jsonb_build_object(
                'method', 'create_repo',
                'repo_id', v_leave_repo_id,
                'archive_generation', 0,
                'args', jsonb_build_object('org', 'archive-test-org', 'repoName', 'hw-atomic-leave')
              )
            );
            PERFORM public.reconcile_stuck_repo_creations(15);
            PERFORM pg_temp.ok(
              (SELECT creation_error IS NULL FROM public.repositories WHERE id = v_leave_repo_id),
              'reconcile_stuck_repo_creations ignores stale gen-0 DLQ entries when reconciling gen-1'
            );

            -- Strictly older queued create_repo OR active synchronous create lease blocks
            -- replacement claim as in_flight; releasing the lease unblocks it.
            PERFORM pgmq.send(
              'async_calls',
              jsonb_build_object(
                'method', 'create_repo',
                'original_enqueued_at', (now() - interval '5 minutes'),
                'args', jsonb_build_object('org', 'archive-test-org', 'repoName', 'hw-older-create-in-flight')
              )
            );
            PERFORM pg_temp.ok(
              (public.claim_pending_github_archive_for_repo('archive-test-org', 'hw-older-create-in-flight', now())->>'status') = 'in_flight',
              'claim_pending_github_archive_for_repo returns in_flight while a strictly older create_repo is still queued'
            );

            DECLARE
              v_sync_lease uuid;
            BEGIN
              v_sync_lease := public.acquire_github_repo_create_lease(
                'archive-test-org', 'hw-sync-lease-test', now() - interval '2 minutes', 300
              );
              PERFORM pg_temp.ok(
                v_sync_lease IS NOT NULL
                AND (public.claim_pending_github_archive_for_repo('archive-test-org', 'hw-sync-lease-test', now())->>'status') = 'in_flight'
                AND public.release_github_repo_create_lease(v_sync_lease) = true
                AND (public.claim_pending_github_archive_for_repo('archive-test-org', 'hw-sync-lease-test', now())->>'status') = 'none',
                'synchronous create lease blocks replacement claims as in_flight until released'
              );
            END;

            -- For archived generations awaiting recreation (archive_generation > 0 AND
            -- synced_repo_sha IS NULL), list_stuck_github_repositories measures against
            -- reprovisioning_started_at rather than original created_at.
            UPDATE public.repositories
            SET is_github_ready = false, creation_error = NULL,
                synced_repo_sha = NULL,
                created_at = now() - interval '48 hours',
                reprovisioning_started_at = now() - interval '5 minutes',
                last_creation_attempt_at = now() - interval '5 minutes',
                updated_at = now() - interval '5 minutes'
            WHERE id = v_leave_repo_id;
            PERFORM pg_temp.ok(
              NOT EXISTS (
                SELECT 1 FROM public.list_stuck_github_repositories(now() - interval '4 hours', 50) s
                WHERE s.id = v_leave_repo_id
              ),
              'list_stuck_github_repositories measures archived generations from current provisioning attempt, not original created_at'
            );

            UPDATE public.repositories
            SET is_github_ready = true, creation_error = NULL
            WHERE id = v_leave_repo_id;
          END;

          -- 11) Old archive message (>30 days) clamps latency_ms to int4 max without overflow
          DECLARE
            v_old_msg bigint;
            v_old_claim jsonb;
            v_old_finished boolean;
          BEGIN
            v_old_msg := public.enqueue_github_archive_repo(
              v_class_id, 'archive-test-org', 'hw-very-old', 'very-old-debug', 'github', 'async_calls_low_priority',
              now() - interval '40 days'
            );
            v_old_claim := public.claim_pending_github_archive_for_repo(
              'archive-test-org', 'hw-very-old', now()
            );
            v_old_finished := public.finish_claimed_github_archives(
              v_old_claim->'main_claims',
              v_old_claim->'low_priority_claims',
              (v_old_claim->>'claim_vt')::timestamptz,
              true
            );
            PERFORM pg_temp.ok(
              v_old_claim->>'status' = 'claimed'
              AND v_old_finished = true
              AND (SELECT latency_ms = 2147483647 AND status_code = 200 FROM public.api_gateway_calls WHERE debug_id = 'very-old-debug'),
              'finish_claimed_github_archives clamps >24.9 day archive latency_ms to int4 max without overflow'
            );
          END;

          -- 12) requeue_claimed_github_archive fences retries and DLQ against expired/reclaimed leases
          DECLARE
            v_req_msg bigint;
            v_req_claim jsonb;
            v_req_vt timestamptz;
            v_req_read_ct integer;
            v_stale_requeue boolean;
            v_valid_requeue boolean;
            v_dlq_msg bigint;
            v_dlq_claim jsonb;
            v_dlq_ok boolean;
          BEGIN
            v_req_msg := public.enqueue_github_archive_repo(
              v_class_id, 'archive-test-org', 'hw-requeue-fence', 'requeue-fence-debug', 'github', 'async_calls_low_priority'
            );
            v_req_claim := public.claim_pending_github_archive_for_repo(
              'archive-test-org', 'hw-requeue-fence', NULL
            );
            PERFORM pg_temp.ok(
              v_req_claim->>'status' = 'claimed',
              'claim_pending_github_archive_for_repo claims hw-requeue-fence'
            );
            v_req_vt := (v_req_claim->>'claim_vt')::timestamptz;
            v_req_read_ct := ((v_req_claim->'low_priority_claims'->0)->>'read_ct')::integer;

            -- Wrong vt or expired vt must fail without sending a duplicate or archiving
            v_stale_requeue := public.requeue_claimed_github_archive(
              'async_calls_low_priority',
              v_req_msg,
              v_req_read_ct,
              v_req_vt - interval '5 seconds',
              jsonb_build_object('method', 'archive_repo_and_lock', 'retry_count', 1, 'args', jsonb_build_object('org', 'archive-test-org', 'repo', 'hw-requeue-fence')),
              30
            );
            PERFORM pg_temp.ok(
              v_stale_requeue = false
              AND EXISTS (SELECT 1 FROM pgmq.q_async_calls_low_priority WHERE msg_id = v_req_msg)
              AND (SELECT count(*) FROM pgmq.q_async_calls_low_priority WHERE message->'args'->>'repo' = 'hw-requeue-fence') = 1,
              'requeue_claimed_github_archive rejects stale vt without duplicating or archiving'
            );

            -- Valid claim atomically requeues and archives original
            v_valid_requeue := public.requeue_claimed_github_archive(
              'async_calls_low_priority',
              v_req_msg,
              v_req_read_ct,
              v_req_vt,
              jsonb_build_object('method', 'archive_repo_and_lock', 'retry_count', 1, 'args', jsonb_build_object('org', 'archive-test-org', 'repo', 'hw-requeue-fence')),
              30
            );
            PERFORM pg_temp.ok(
              v_valid_requeue = true
              AND NOT EXISTS (SELECT 1 FROM pgmq.q_async_calls_low_priority WHERE msg_id = v_req_msg)
              AND EXISTS (
                SELECT 1 FROM pgmq.q_async_calls_low_priority
                WHERE message->'args'->>'repo' = 'hw-requeue-fence'
                  AND (message->>'retry_count')::integer = 1
              ),
              'requeue_claimed_github_archive atomically requeues and archives owned claim'
            );

            -- DLQ path via p_dest_queue_name = async_calls_dlq, plus DLQ creation gate
            v_dlq_msg := public.enqueue_github_archive_repo(
              v_class_id, 'archive-test-org', 'hw-dlq-fence', 'dlq-fence-debug', 'github', 'async_calls',
              now() - interval '10 minutes'
            );
            v_dlq_claim := public.claim_pending_github_archive_for_repo(
              'archive-test-org', 'hw-dlq-fence', NULL
            );
            PERFORM pg_temp.ok(
              v_dlq_claim->>'status' = 'claimed',
              'claim_pending_github_archive_for_repo claims hw-dlq-fence before dead-lettering'
            );
            v_dlq_ok := public.requeue_claimed_github_archive(
              'async_calls',
              v_dlq_msg,
              ((v_dlq_claim->'main_claims'->0)->>'read_ct')::integer,
              (v_dlq_claim->>'claim_vt')::timestamptz,
              jsonb_build_object(
                'method', 'archive_repo_and_lock',
                'retry_count', 5,
                'original_enqueued_at', (now() - interval '10 minutes'),
                'args', jsonb_build_object('org', 'archive-test-org', 'repo', 'hw-dlq-fence')
              ),
              0,
              'async_calls_dlq'
            );
            PERFORM pg_temp.ok(
              v_dlq_ok = true
              AND NOT EXISTS (SELECT 1 FROM pgmq.q_async_calls WHERE msg_id = v_dlq_msg)
              AND EXISTS (
                SELECT 1 FROM pgmq.q_async_calls_dlq
                WHERE message->'args'->>'repo' = 'hw-dlq-fence'
              ),
              'requeue_claimed_github_archive atomically dead-letters and archives owned claim'
            );

            -- Dead-lettered earlier archive blocks replacement creation (dead_lettered), while
            -- dead-lettered newer archive still supersedes an older create_repo (superseded)
            PERFORM pg_temp.ok(
              (public.claim_pending_github_archive_for_repo('archive-test-org', 'hw-dlq-fence', now())->>'status') = 'dead_lettered'
              AND (public.claim_pending_github_archive_for_repo('archive-test-org', 'hw-dlq-fence', now() - interval '20 minutes')->>'status') = 'superseded',
              'claim_pending_github_archive_for_repo reports dead_lettered for older DLQ archive and superseded for newer DLQ archive'
            );

            -- 13) DB trigger automatically reprovisions an archived group repository on ANY
            --     membership insert (e.g. instructor move-student) without an explicit RPC call
            DECLARE
              v_assign_trig_id bigint;
              v_trig_grp_id bigint;
              v_trig_repo_id bigint;
              v_trig_mem_id bigint;
            BEGIN
              INSERT INTO public.assignments (
                class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
              ) VALUES (
                v_class_id, 'Trigger Reprov Assignment', 'trigger-reprov-assignment', 'desc',
                now() - interval '2 days', now() + interval '5 days', 100, 0,
                'groups', v_srs_id, 'github', true, 'archive-test-org/trig-tpl'
              )
              RETURNING id INTO v_assign_trig_id;

              INSERT INTO public.assignment_groups (class_id, assignment_id, name)
              VALUES (v_class_id, v_assign_trig_id, 'Trigger Reprovision Group')
              RETURNING id INTO v_trig_grp_id;

              INSERT INTO public.repositories (
                class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready
              ) VALUES (
                v_class_id, v_assign_trig_id, v_trig_grp_id, 'archive-test-org/hw-trigger-reprov', 'github', true
              )
              RETURNING id INTO v_trig_repo_id;

              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
              VALUES (v_class_id, v_assign_trig_id, v_trig_grp_id, v_stu_priv, v_inst_priv)
              RETURNING id INTO v_trig_mem_id;

              -- Last member leaves -> archive_generation becomes 1, is_github_ready becomes false
              PERFORM public.leave_github_assignment_group(v_trig_mem_id);

              -- Instructor moves student back in via raw INSERT (like moveStudent.ts) ->
              -- AFTER INSERT trigger automatically schedules gen-1 create_repo!
              INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
              VALUES (v_class_id, v_assign_trig_id, v_trig_grp_id, v_stu_priv, v_inst_priv);

              PERFORM pg_temp.ok(
                EXISTS (
                  SELECT 1 FROM pgmq.q_async_calls
                  WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                    AND (message->>'repo_id')::bigint = v_trig_repo_id
                    AND (message->>'archive_generation')::integer = 1
                ),
                'AFTER INSERT trigger on assignment_groups_members automatically schedules create_repo for archived group repos'
              );

              -- 14) Retired assignments (archived_at IS NOT NULL) are excluded from trigger
              --     reprovisioning, ensure_group_repo_creation_if_archived,
              --     reconcile_stuck_repo_creations, and list_stuck_github_repositories.
              DECLARE
                v_retired_assign_id bigint;
                v_retired_grp_id bigint;
                v_retired_repo_id bigint;
                v_retired_mem_id bigint;
              BEGIN
                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                ) VALUES (
                  v_class_id, 'Retired Reprov Assignment', 'retired-reprov-assignment', 'desc',
                  now() - interval '5 days', now() - interval '1 day', 100, 0,
                  'groups', v_srs_id, 'github', true, 'archive-test-org/retired-tpl'
                )
                RETURNING id INTO v_retired_assign_id;

                INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                VALUES (v_class_id, v_retired_assign_id, 'Retired Reprovision Group')
                RETURNING id INTO v_retired_grp_id;

                INSERT INTO public.repositories (
                  class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready
                ) VALUES (
                  v_class_id, v_retired_assign_id, v_retired_grp_id, 'archive-test-org/hw-retired-reprov', 'github', true
                )
                RETURNING id INTO v_retired_repo_id;

                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_retired_assign_id, v_retired_grp_id, v_stu_priv, v_inst_priv)
                RETURNING id INTO v_retired_mem_id;

                PERFORM public.leave_github_assignment_group(v_retired_mem_id);

                -- Retire the assignment and backdate updated_at so it would otherwise look stale
                UPDATE public.assignments
                SET archived_at = now() - interval '2 days'
                WHERE id = v_retired_assign_id;

                UPDATE public.repositories
                SET updated_at = now() - interval '2 days'
                WHERE id = v_retired_repo_id;

                -- Re-adding a member must NOT trigger reprovisioning for a retired assignment
                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_retired_assign_id, v_retired_grp_id, v_stu_priv, v_inst_priv);

                PERFORM pg_temp.ok(
                  public.ensure_group_repo_creation_if_archived(v_retired_repo_id) = false
                  AND NOT EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls
                    WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                      AND (message->>'repo_id')::bigint = v_retired_repo_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls_low_priority
                    WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                      AND (message->>'repo_id')::bigint = v_retired_repo_id
                  ),
                  'retired assignments are skipped by membership trigger and ensure_group_repo_creation_if_archived'
                );

                PERFORM public.reconcile_stuck_repo_creations(15);
                PERFORM pg_temp.ok(
                  NOT EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls
                    WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                      AND (message->>'repo_id')::bigint = v_retired_repo_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM public.list_stuck_github_repositories(now() - interval '1 hour', 200) s
                    WHERE s.id = v_retired_repo_id
                  ),
                  'reconcile_stuck_repo_creations and list_stuck_github_repositories exclude retired assignments'
                );
              END;

              -- 15) Delayed archive retries (read_ct = 0, vt > clock_timestamp()) are treated as
              --     in_flight by claim_pending_github_archive_for_repo so inline drains honor
              --     rate-limit / circuit-breaker backoff instead of prematurely re-executing them.
              DECLARE
                v_delay_msg bigint;
                v_delay_claim jsonb;
                v_delay_requeue_ok boolean;
              BEGIN
                v_delay_msg := public.enqueue_github_archive_repo(
                  v_class_id, 'archive-test-org', 'hw-delayed-retry',
                  'delayed-retry-test', 'github', 'async_calls',
                  now() - interval '5 minutes'
                );
                v_delay_claim := public.claim_pending_github_archive_for_repo(
                  'archive-test-org', 'hw-delayed-retry', NULL
                );
                PERFORM pg_temp.ok(
                  v_delay_claim->>'status' = 'claimed',
                  'fresh delay=0 archive is immediately claimable'
                );

                v_delay_requeue_ok := public.requeue_claimed_github_archive(
                  'async_calls',
                  v_delay_msg,
                  1,
                  (v_delay_claim->>'claim_vt')::timestamptz,
                  jsonb_build_object(
                    'method', 'archive_repo_and_lock',
                    'retry_count', 1,
                    'original_enqueued_at', (now() - interval '5 minutes'),
                    'args', jsonb_build_object('org', 'archive-test-org', 'repo', 'hw-delayed-retry')
                  ),
                  60,
                  'async_calls'
                );
                PERFORM pg_temp.ok(
                  v_delay_requeue_ok = true
                  AND (public.claim_pending_github_archive_for_repo('archive-test-org', 'hw-delayed-retry', now())->>'status') = 'in_flight',
                  'claim_pending_github_archive_for_repo honors delayed retry vt even when read_ct = 0'
                );
              END;

              -- 16) Reprovisioning a retained group repo preserves its stored GitHub owner even
              --     after classes.github_org changes, preventing org mismatch on recreate.
              DECLARE
                v_org_assign_id bigint;
                v_org_grp_id bigint;
                v_org_repo_id bigint;
                v_org_mem_id bigint;
              BEGIN
                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                ) VALUES (
                  v_class_id, 'Org Preserve Assignment', 'org-preserve-assignment', 'desc',
                  now() - interval '2 days', now() + interval '5 days', 100, 0,
                  'groups', v_srs_id, 'github', true, 'archive-test-org/org-tpl'
                )
                RETURNING id INTO v_org_assign_id;

                INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                VALUES (v_class_id, v_org_assign_id, 'Org Preserve Group')
                RETURNING id INTO v_org_grp_id;

                INSERT INTO public.repositories (
                  class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready
                ) VALUES (
                  v_class_id, v_org_assign_id, v_org_grp_id, 'archive-test-org/hw-org-preserve', 'github', true
                )
                RETURNING id INTO v_org_repo_id;

                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_org_assign_id, v_org_grp_id, v_stu_priv, v_inst_priv)
                RETURNING id INTO v_org_mem_id;

                PERFORM public.leave_github_assignment_group(v_org_mem_id);

                -- Simulate class migrating to a different GitHub organization
                UPDATE public.classes
                SET github_org = 'migrated-github-org'
                WHERE id = v_class_id;

                -- Rejoin triggers reprovisioning: must target the stored owner 'archive-test-org'
                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_org_assign_id, v_org_grp_id, v_stu_priv, v_inst_priv);

                PERFORM pg_temp.ok(
                  EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls
                    WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                      AND (message->>'repo_id')::bigint = v_org_repo_id
                      AND message->'args'->>'org' = 'archive-test-org'
                      AND message->'args'->>'repoName' = 'hw-org-preserve'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls
                    WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                      AND (message->>'repo_id')::bigint = v_org_repo_id
                      AND message->'args'->>'org' = 'migrated-github-org'
                  ),
                  'reprovisioning preserves stored repository owner even if classes.github_org changed'
                );

                -- Post-create permission resync must also target the stored owner 'archive-test-org'
                PERFORM public.enqueue_sync_repo_permissions_for_repo(v_org_repo_id);
                PERFORM pg_temp.ok(
                  EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls
                    WHERE message->>'method' = 'sync_repo_permissions'
                      AND message->>'debug_id' = 'post-create-resync-' || v_org_repo_id::text
                      AND message->'args'->>'org' = 'archive-test-org'
                      AND message->'args'->>'repo' = 'hw-org-preserve'
                  ),
                  'enqueue_sync_repo_permissions_for_repo preserves stored repository owner after class org change'
                );
              END;

              -- 17) renew_github_repo_create_lease extends an active lease and refuses to
              --     resurrect an expired lease.
              DECLARE
                v_lease_id uuid;
                v_initial_exp timestamptz;
                v_renewed_exp timestamptz;
                v_renew_active boolean;
                v_renew_expired boolean;
              BEGIN
                v_lease_id := public.acquire_github_repo_create_lease(
                  'archive-test-org', 'hw-lease-renew', now(), 60
                );
                SELECT expires_at INTO v_initial_exp
                FROM public.github_repo_create_leases
                WHERE id = v_lease_id;

                v_renew_active := public.renew_github_repo_create_lease(v_lease_id, 300);
                SELECT expires_at INTO v_renewed_exp
                FROM public.github_repo_create_leases
                WHERE id = v_lease_id;

                PERFORM pg_temp.ok(
                  v_renew_active = true AND v_renewed_exp > v_initial_exp,
                  'renew_github_repo_create_lease extends active lease expiration'
                );

                -- Force expiry and verify renewal returns false without resurrecting the lease
                UPDATE public.github_repo_create_leases
                SET expires_at = clock_timestamp() - interval '1 second'
                WHERE id = v_lease_id;

                v_renew_expired := public.renew_github_repo_create_lease(v_lease_id, 300);
                PERFORM pg_temp.ok(
                  v_renew_expired = false,
                  'renew_github_repo_create_lease refuses to resurrect an expired lease'
                );

                PERFORM public.release_github_repo_create_lease(v_lease_id);
              END;

              -- 18) Releasing a synchronous archive claim via finish_claimed_github_archives(..., false)
              --     restores read_ct so repeated transient drain failures do not exhaust poison-pill budget.
              DECLARE
                v_rel_msg bigint;
                v_rel_claim jsonb;
                v_rel_ok boolean;
              BEGIN
                v_rel_msg := public.enqueue_github_archive_repo(
                  v_class_id, 'archive-test-org', 'hw-release-read-ct',
                  'release-read-ct-test', 'github', 'async_calls_low_priority'
                );
                v_rel_claim := public.claim_pending_github_archive_for_repo(
                  'archive-test-org', 'hw-release-read-ct', NULL
                );
                v_rel_ok := public.finish_claimed_github_archives(
                  v_rel_claim->'main_claims',
                  v_rel_claim->'low_priority_claims',
                  (v_rel_claim->>'claim_vt')::timestamptz,
                  false
                );
                PERFORM pg_temp.ok(
                  v_rel_claim->>'status' = 'claimed'
                  AND v_rel_ok = true
                  AND (SELECT read_ct = 0 FROM pgmq.q_async_calls_low_priority WHERE msg_id = v_rel_msg),
                  'finish_claimed_github_archives(..., false) restores read_ct on explicit claim release'
                );
              END;

              -- 19) leave_github_assignment_group rejects invalid stored GitHub repository names
              --     atomically, clears stale handout sync state on valid archival, and
              --     reconcile_stuck_repo_creations distinguishes currently-archived empty groups
              --     (synced_repo_sha IS NULL) from reprovisioned empty groups (synced_repo_sha IS NOT NULL).
              DECLARE
                v_bad_assign_id bigint;
                v_bad_grp_id bigint;
                v_bad_repo_id bigint;
                v_bad_mem_id bigint;
                v_bad_raised boolean := false;
                v_sync_grp_id bigint;
                v_sync_repo_id bigint;
                v_sync_mem_id bigint;
              BEGIN
                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                ) VALUES (
                  v_class_id, 'Invalid & Sync State Assignment', 'invalid-sync-state-assignment', 'desc',
                  now() - interval '2 days', now() + interval '5 days', 100, 0,
                  'groups', v_srs_id, 'github', true, 'archive-test-org/sync-tpl'
                )
                RETURNING id INTO v_bad_assign_id;

                INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                VALUES (v_class_id, v_bad_assign_id, 'Invalid Repo Name Group')
                RETURNING id INTO v_bad_grp_id;

                INSERT INTO public.repositories (
                  class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready
                ) VALUES (
                  v_class_id, v_bad_assign_id, v_bad_grp_id, 'archive-test-org/bad/extra-slash', 'github', true
                )
                RETURNING id INTO v_bad_repo_id;

                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_bad_assign_id, v_bad_grp_id, v_stu_priv, v_inst_priv)
                RETURNING id INTO v_bad_mem_id;

                DECLARE
                  v_bad_leave_res jsonb;
                BEGIN
                  v_bad_leave_res := public.leave_github_assignment_group(v_bad_mem_id);

                  PERFORM pg_temp.ok(
                    (v_bad_leave_res->>'removed')::boolean = true
                    AND (v_bad_leave_res->>'malformed_skipped')::integer = 1
                    AND NOT EXISTS (SELECT 1 FROM public.assignment_groups_members WHERE id = v_bad_mem_id)
                    AND EXISTS (
                      SELECT 1 FROM public.repositories
                      WHERE id = v_bad_repo_id
                        AND is_github_ready = false
                        AND archive_generation = 1
                        AND creation_error LIKE '%malformed legacy GitHub repository name%'
                    ),
                    'leave_github_assignment_group allows student departure and records actionable creation_error when stored GitHub repository name is malformed'
                  );
                END;

                -- Clean up invalid test membership so student can join a valid group on the same assignment
                DELETE FROM public.assignment_groups_members WHERE id = v_bad_mem_id;

                INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                VALUES (v_class_id, v_bad_assign_id, 'Sync Reset Group')
                RETURNING id INTO v_sync_grp_id;

                INSERT INTO public.repositories (
                  class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready,
                  synced_repo_sha, synced_handout_sha, desired_handout_sha, sync_data, sync_blocked_at, sync_block_reason
                ) VALUES (
                  v_class_id, v_bad_assign_id, v_sync_grp_id, 'archive-test-org/hw-sync-reset', 'github', true,
                  'sha-old', 'handout-old', 'handout-new', '{"pr_number": 42, "pr_state": "open"}'::jsonb,
                  now(), 'merge conflict'
                )
                RETURNING id INTO v_sync_repo_id;

                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_bad_assign_id, v_sync_grp_id, v_stu_priv, v_inst_priv)
                RETURNING id INTO v_sync_mem_id;

                PERFORM public.leave_github_assignment_group(v_sync_mem_id);

                PERFORM pg_temp.ok(
                  EXISTS (
                    SELECT 1 FROM public.repositories
                    WHERE id = v_sync_repo_id
                      AND is_github_ready = false
                      AND archive_generation = 1
                      AND synced_repo_sha IS NULL
                      AND synced_handout_sha IS NULL
                      AND desired_handout_sha IS NULL
                      AND sync_data IS NULL
                      AND sync_blocked_at IS NULL
                      AND sync_block_reason IS NULL
                  ),
                  'leave_github_assignment_group clears stale handout sync state alongside readiness and SHA'
                );

                -- Simulate reprovisioned gen-1 repo (synced_repo_sha IS NOT NULL) later left empty
                -- with is_github_ready = false: must STILL be eligible for reconciliation.
                -- Note: set_updated_at_on_repositories overwrites updated_at = now() on UPDATE, so
                -- pass p_stale_minutes = -1 to trigger immediate reconciliation in this transaction.
                UPDATE public.repositories
                SET synced_repo_sha = 'sha-reprovisioned'
                WHERE id = v_sync_repo_id;

                PERFORM public.reconcile_stuck_repo_creations(-1);
                PERFORM pg_temp.ok(
                  EXISTS (
                    SELECT 1 FROM pgmq.q_async_calls
                    WHERE message->>'method' IN ('create_repo', 'create_repo_v2')
                      AND (message->>'repo_id')::bigint = v_sync_repo_id
                      AND (message->>'archive_generation')::integer = 1
                  ),
                  'reconcile_stuck_repo_creations reconciles reprovisioned empty groups with synced_repo_sha IS NOT NULL'
                );
              END;

              -- 20) Newly linked shared template (without pending assignment_repo_setup) is protected
              --     by is_github_repository_in_use even when latest_template_sha IS NULL, AND
              --     list_stuck_github_repositories measures gen>0 stuckness from reprovisioning_started_at
              --     rather than last_creation_attempt_at so retries do not reset the 12h alert clock.
              DECLARE
                v_linked_assign_id bigint;
                v_pending_setup_assign_id bigint;
              BEGIN
                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, template_repo, git_provider, skip_repo_setup
                ) VALUES (
                  v_class_id, 'Linked Shared Template', 'linked-shared-template', 'desc',
                  now() - interval '1 day', now() + interval '5 days', 100, 0,
                  'individual', v_srs_id, 'archive-test-org/newly-linked-shared-tpl', 'github', true
                )
                RETURNING id INTO v_linked_assign_id;

                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, template_repo, git_provider, skip_repo_setup
                ) VALUES (
                  v_class_id, 'Pending Setup Template', 'pending-setup-template', 'desc',
                  now() - interval '1 day', now() + interval '5 days', 100, 0,
                  'individual', v_srs_id, 'archive-test-org/pending-setup-tpl', 'github', true
                )
                RETURNING id INTO v_pending_setup_assign_id;

                INSERT INTO public.assignment_repo_setup (class_id, assignment_id, kind, state)
                VALUES (v_class_id, v_pending_setup_assign_id, 'handout', 'queued')
                ON CONFLICT (assignment_id, kind) DO UPDATE SET state = 'queued';

                PERFORM pg_temp.ok(
                  public.is_github_repository_in_use('archive-test-org', 'newly-linked-shared-tpl', now() - interval '1 hour') = true
                  AND public.is_github_repository_in_use('archive-test-org', 'pending-setup-tpl', now() - interval '1 hour') = false,
                  'is_github_repository_in_use protects newly linked shared templates while still allowing pending setup archives'
                );

                -- Simulate a rejoined gen-1 group whose reprovisioning started 15 hours ago but
                -- whose latest retry updated last_creation_attempt_at and updated_at 5 minutes ago.
                UPDATE public.repositories
                SET reprovisioning_started_at = now() - interval '15 hours',
                    last_creation_attempt_at = now() - interval '5 minutes',
                    updated_at = now() - interval '5 minutes'
                WHERE id = v_trig_repo_id;

                PERFORM pg_temp.ok(
                  EXISTS (
                    SELECT 1 FROM public.list_stuck_github_repositories(now() - interval '12 hours', 200) s
                    WHERE s.id = v_trig_repo_id
                  ),
                  'list_stuck_github_repositories alerts on gen>0 reprovisioning stuck >12h even after recent retry'
                );
              END;

              -- 21) has_active_github_repo_create_lease detects active older creation leases for
              --     background archival serialization, and insert_github_group_repository_if_member
              --     blocks stale student-initiated inserts after last-member leave.
              DECLARE
                v_bg_lease uuid;
                v_fence_assign_id bigint;
                v_fence_grp_id bigint;
                v_fence_mem_id bigint;
                v_ins_before_leave bigint;
                v_ins_after_leave bigint;
              BEGIN
                v_bg_lease := public.acquire_github_repo_create_lease(
                  'archive-test-org', 'hw-bg-lease-check', now() - interval '2 minutes', 300
                );
                PERFORM pg_temp.ok(
                  public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now()) = true
                  AND public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now() - interval '5 minutes') = false,
                  'has_active_github_repo_create_lease detects active older creation leases'
                );
                PERFORM pg_temp.ok(
                  public.release_github_repo_create_lease(v_bg_lease) = true,
                  'release_github_repo_create_lease releases active lease'
                );
                PERFORM pg_temp.ok(
                  public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now()) = false,
                  'has_active_github_repo_create_lease clears after release'
                );

                -- Permission-sync leases serialize per repository AND block archival regardless of
                -- p_before; handout_sync leases coexist with permission_sync while also blocking
                -- archival unconditionally.
                v_bg_lease := public.acquire_github_repo_create_lease(
                  'archive-test-org', 'hw-bg-lease-check', now() + interval '5 minutes', 300, 'permission_sync'
                );
                PERFORM pg_temp.ok(
                  v_bg_lease IS NOT NULL
                  AND public.acquire_github_repo_create_lease(
                    'archive-test-org', 'hw-bg-lease-check', NULL, 300, 'permission_sync'
                  ) IS NULL,
                  'concurrent permission_sync lease for same repository is rejected until released'
                );
                DECLARE
                  v_handout_lease uuid;
                BEGIN
                  v_handout_lease := public.acquire_github_repo_create_lease(
                    'archive-test-org', 'hw-bg-lease-check', now() + interval '5 minutes', 300, 'handout_sync'
                  );
                  PERFORM pg_temp.ok(
                    v_handout_lease IS NOT NULL
                    AND public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now() - interval '10 minutes') = true,
                    'handout_sync lease coexists with permission_sync and blocks has_active_github_repo_create_lease'
                  );
                  PERFORM pg_temp.ok(
                    public.release_github_repo_create_lease(v_bg_lease) = true
                    AND public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now() - interval '10 minutes') = true,
                    'handout_sync lease continues blocking archival after permission_sync lease releases'
                  );
                  PERFORM pg_temp.ok(
                    public.release_github_repo_create_lease(v_handout_lease) = true
                    AND public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now() - interval '10 minutes') = false,
                    'all leases clear after release'
                  );

                  -- Promoting a 'create' lease to 'create_active' blocks archival unconditionally regardless of p_before
                  DECLARE
                    v_create_lease uuid;
                  BEGIN
                    v_create_lease := public.acquire_github_repo_create_lease(
                      'archive-test-org', 'hw-bg-lease-check', now() + interval '5 minutes', 300, 'create'
                    );
                    PERFORM pg_temp.ok(
                      public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now() - interval '10 minutes') = false,
                      'unpromoted future create lease does not block older archive'
                    );
                    PERFORM pg_temp.ok(
                      public.renew_github_repo_create_lease(v_create_lease, 300, true) = true,
                      'renew_github_repo_create_lease promotes create lease to create_active'
                    );
                    PERFORM pg_temp.ok(
                      public.has_active_github_repo_create_lease('archive-test-org', 'hw-bg-lease-check', now() - interval '10 minutes') = true,
                      'promoted create_active lease blocks archival unconditionally regardless of p_before'
                    );
                    PERFORM public.release_github_repo_create_lease(v_create_lease);
                  END;
                END;

                INSERT INTO public.assignments (
                  class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                  group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                ) VALUES (
                  v_class_id, 'Insert Fence Assignment', 'insert-fence-assignment', 'desc',
                  now() - interval '2 days', now() + interval '5 days', 100, 0,
                  'groups', v_srs_id, 'github', true, 'archive-test-org/fence-tpl'
                )
                RETURNING id INTO v_fence_assign_id;

                INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                VALUES (v_class_id, v_fence_assign_id, 'Insert Fence Group')
                RETURNING id INTO v_fence_grp_id;

                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_fence_assign_id, v_fence_grp_id, v_stu_priv, v_inst_priv)
                RETURNING id INTO v_fence_mem_id;

                -- Remove student before any repository row exists, then attempt stale insert
                PERFORM public.leave_github_assignment_group(v_fence_mem_id);

                SELECT r.id INTO v_ins_after_leave
                FROM public.insert_github_group_repository_if_member(
                  v_class_id, v_fence_assign_id, v_fence_grp_id, v_stu_priv,
                  'archive-test-org/hw-insert-after-leave', NULL
                ) r;

                -- Re-add student and confirm insert succeeds while member
                INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                VALUES (v_class_id, v_fence_assign_id, v_fence_grp_id, v_stu_priv, v_inst_priv);

                SELECT r.id INTO v_ins_before_leave
                FROM public.insert_github_group_repository_if_member(
                  v_class_id, v_fence_assign_id, v_fence_grp_id, v_stu_priv,
                  'archive-test-org/hw-insert-while-member', NULL
                ) r;

                PERFORM pg_temp.ok(
                  v_ins_after_leave IS NULL
                  AND NOT EXISTS (SELECT 1 FROM public.repositories WHERE repository = 'archive-test-org/hw-insert-after-leave')
                  AND v_ins_before_leave IS NOT NULL,
                  'insert_github_group_repository_if_member refuses insert after departure and succeeds while member'
                );

                -- 22) Transaction-local coalescing of sync_repo_permissions across bulk member inserts,
                --     subtransactions (matching publish_assignment_group_changes), and GUC tamper resistance.
                DECLARE
                  v_stu2_uid uuid := gen_random_uuid();
                  v_stu2_priv uuid := gen_random_uuid();
                  v_stu2_pub uuid := gen_random_uuid();
                  v_dedup_assign_id bigint;
                  v_dedup_grp_id bigint;
                  v_dedup_repo_id bigint;
                  v_msg_batch_1 bigint;
                  v_msg_batch_2 bigint;
                  v_dedup_msg_count integer;
                  v_dedup_log_count integer;
                  v_dedup_final_debug text;
                  v_dedup_final_users jsonb;
                  v_tamper_msg_id bigint;
                BEGIN
                  INSERT INTO auth.users (id, email)
                  VALUES (v_stu2_uid, 'archive-stu2@example.com');
                  INSERT INTO public.users (user_id, email, name, github_username)
                  VALUES (v_stu2_uid, 'archive-stu2@example.com', 'Archive Stu 2', 'stu2-gh')
                  ON CONFLICT (user_id) DO UPDATE SET github_username = EXCLUDED.github_username;
                  UPDATE public.users SET github_username = 'stu1-gh' WHERE user_id = v_stu_uid;
                  UPDATE public.user_roles SET github_org_confirmed = true WHERE user_id = v_stu_uid AND class_id = v_class_id;

                  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
                  VALUES
                    (v_stu2_priv, v_class_id, true, 'stu2-priv'),
                    (v_stu2_pub, v_class_id, false, 'stu2-pub');
                  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled, github_org_confirmed)
                  VALUES (v_stu2_uid, v_class_id, 'student', v_stu2_priv, v_stu2_pub, false, true);

                  INSERT INTO public.assignments (
                    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                    group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                  ) VALUES (
                    v_class_id, 'Dedup Perm Sync Assignment', 'dedup-perm-sync-assignment', 'desc',
                    now() - interval '2 days', now() + interval '5 days', 100, 0,
                    'groups', v_srs_id, 'github', true, 'archive-test-org/dedup-tpl'
                  )
                  RETURNING id INTO v_dedup_assign_id;

                  INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                  VALUES (v_class_id, v_dedup_assign_id, 'Dedup Group')
                  RETURNING id INTO v_dedup_grp_id;

                  INSERT INTO public.repositories (
                    class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready, synced_repo_sha
                  ) VALUES (
                    v_class_id, v_dedup_assign_id, v_dedup_grp_id, 'archive-test-org/hw-dedup-group', 'github', true, 'sha-dedup-1'
                  )
                  RETURNING id INTO v_dedup_repo_id;

                  -- Simulate two subtransaction member inserts (as in publish_assignment_group_changes Phase 1)
                  BEGIN
                    INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                    VALUES (v_class_id, v_dedup_assign_id, v_dedup_grp_id, v_stu_priv, v_inst_priv);
                  EXCEPTION WHEN OTHERS THEN
                    RAISE;
                  END;

                  BEGIN
                    INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                    VALUES (v_class_id, v_dedup_assign_id, v_dedup_grp_id, v_stu2_priv, v_inst_priv);
                  EXCEPTION WHEN OTHERS THEN
                    RAISE;
                  END;

                  -- Simulate Phase 3 batch-publish sync call in the same transaction
                  v_msg_batch_1 := public.enqueue_github_sync_repo_permissions(
                    v_class_id,
                    'archive-test-org',
                    'hw-dedup-group',
                    'archive-routing-994401',
                    ARRAY['stu1-gh', 'stu2-gh'],
                    'batch-publish-dedup-final'
                  );

                  SELECT count(*),
                         max(q.message->>'debug_id'),
                         (array_agg(q.message->'args'->'githubUsernames'))[1]
                  INTO v_dedup_msg_count, v_dedup_final_debug, v_dedup_final_users
                  FROM pgmq.q_async_calls q
                  WHERE q.message->>'method' = 'sync_repo_permissions'
                    AND q.message->>'class_id' = v_class_id::text
                    AND q.message->'args'->>'repo' = 'hw-dedup-group';

                  SELECT count(*)
                  INTO v_dedup_log_count
                  FROM public.api_gateway_calls
                  WHERE class_id = v_class_id
                    AND method = 'sync_repo_permissions'
                    AND debug_id IN ('post-create-resync-' || v_dedup_repo_id::text, 'batch-publish-dedup-final');

                  PERFORM pg_temp.ok(
                    v_dedup_msg_count = 1
                    AND v_dedup_log_count = 1
                    AND v_dedup_final_debug = 'batch-publish-dedup-final'
                    AND v_dedup_final_users = '["stu1-gh","stu2-gh"]'::jsonb,
                    'bulk member inserts + batch publish coalesce into exactly 1 sync_repo_permissions job with final members'
                  );

                  -- Tampering with the transaction-scoped temp table cannot suppress a fresh repo sync
                  INSERT INTO pg_temp._pawtograder_tx_sync_perm_msgs (txid, class_id, full_name, msg_id)
                  VALUES (pg_current_xact_id(), v_class_id, 'archive-test-org/hw-tamper-check', v_msg_batch_1)
                  ON CONFLICT (txid, class_id, full_name) DO UPDATE SET msg_id = EXCLUDED.msg_id;
                  v_tamper_msg_id := public.enqueue_github_sync_repo_permissions(
                    v_class_id,
                    'archive-test-org',
                    'hw-tamper-check',
                    'archive-routing-994401',
                    ARRAY['stu1-gh'],
                    'tamper-check-debug'
                  );
                  v_msg_batch_2 := public.enqueue_github_sync_repo_permissions(
                    v_class_id,
                    'archive-test-org',
                    'hw-tamper-check',
                    'archive-routing-994401',
                    ARRAY['stu1-gh', 'stu2-gh'],
                    'tamper-check-final'
                  );
                  PERFORM pg_temp.ok(
                    v_tamper_msg_id IS NOT NULL
                    AND v_tamper_msg_id <> v_msg_batch_1
                    AND v_msg_batch_2 = v_tamper_msg_id
                    AND EXISTS (
                      SELECT 1 FROM pgmq.q_async_calls
                      WHERE msg_id = v_tamper_msg_id
                        AND message->>'debug_id' = 'tamper-check-final'
                    ),
                    'forged tx_sync_perm_msgs entry pointing at another repo cannot suppress enqueue_github_sync_repo_permissions'
                  );

                  -- In-flight provisioning group repository (is_github_ready = false, archive_generation = 0)
                  -- also receives a durable transactional sync_repo_permissions job on member add so a
                  -- synchronous creator finishing right after member insert cannot strand the new member.
                  DECLARE
                    v_prov_assign_id bigint;
                    v_prov_grp_id bigint;
                  BEGIN
                    INSERT INTO public.assignments (
                      class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                      group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                    ) VALUES (
                      v_class_id, 'Provisioning Perm Sync Assignment', 'prov-perm-sync-assignment', 'desc',
                      now() - interval '2 days', now() + interval '5 days', 100, 0,
                      'groups', v_srs_id, 'github', true, 'archive-test-org/prov-tpl'
                    )
                    RETURNING id INTO v_prov_assign_id;

                    INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                    VALUES (v_class_id, v_prov_assign_id, 'Provisioning Group')
                    RETURNING id INTO v_prov_grp_id;

                    INSERT INTO public.repositories (
                      class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready, archive_generation, synced_repo_sha
                    ) VALUES (
                      v_class_id, v_prov_assign_id, v_prov_grp_id, 'archive-test-org/hw-provisioning-group', 'github', false, 0, NULL
                    );

                    INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                    VALUES (v_class_id, v_prov_assign_id, v_prov_grp_id, v_stu_priv, v_inst_priv);

                    PERFORM pg_temp.ok(
                      EXISTS (
                        SELECT 1 FROM pgmq.q_async_calls q
                        WHERE q.message->>'method' = 'sync_repo_permissions'
                          AND q.message->>'class_id' = v_class_id::text
                          AND q.message->'args'->>'repo' = 'hw-provisioning-group'
                          AND q.message->'args'->'githubUsernames' = '["stu1-gh"]'::jsonb
                      ),
                      'member add on in-flight provisioning group repo durably enqueues sync_repo_permissions'
                    );

                    -- Creator leaves after invitee joins: insert_github_group_repository_if_member still
                    -- inserts because the group remains non-empty under the FOR SHARE lock.
                    DECLARE
                      v_swap_grp_id bigint;
                      v_swap_creator_mem bigint;
                      v_swap_repo_id bigint;
                      v_stamp_msg bigint;
                      v_stamp_claim jsonb;
                      v_stamp_vt timestamptz;
                    BEGIN
                      INSERT INTO public.assignment_groups (class_id, assignment_id, name)
                      VALUES (v_class_id, v_prov_assign_id, 'Invitee Keeps Group')
                      RETURNING id INTO v_swap_grp_id;

                      INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                      VALUES (v_class_id, v_prov_assign_id, v_swap_grp_id, v_stu2_priv, v_inst_priv)
                      RETURNING id INTO v_swap_creator_mem;

                      -- Invitee joins (use instructor profile as second member for this assignment test)
                      INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
                      VALUES (v_class_id, v_prov_assign_id, v_swap_grp_id, v_inst_priv, v_inst_priv);

                      -- Creator leaves before repository row insert runs
                      PERFORM public.leave_github_assignment_group(v_swap_creator_mem);

                      SELECT r.id INTO v_swap_repo_id
                      FROM public.insert_github_group_repository_if_member(
                        v_class_id, v_prov_assign_id, v_swap_grp_id, v_stu2_priv,
                        'archive-test-org/hw-invitee-keeps-group', NULL
                      ) r;

                      PERFORM pg_temp.ok(
                        v_swap_repo_id IS NOT NULL,
                        'insert_github_group_repository_if_member preserves provisioning when creator left but invitee remains'
                      );

                      -- Concurrent duplicate insert for the same group & repository is idempotent and reports inserted = false
                      DECLARE
                        v_swap_repo_id_dup bigint;
                        v_swap_repo_inserted_dup boolean;
                      BEGIN
                        SELECT r.id, r.inserted INTO v_swap_repo_id_dup, v_swap_repo_inserted_dup
                        FROM public.insert_github_group_repository_if_member(
                          v_class_id, v_prov_assign_id, v_swap_grp_id, v_inst_priv,
                          'archive-test-org/hw-invitee-keeps-group', NULL
                        ) r;
                        PERFORM pg_temp.ok(
                          v_swap_repo_id_dup = v_swap_repo_id AND v_swap_repo_inserted_dup = false,
                          'insert_github_group_repository_if_member is idempotent and returns inserted = false for concurrent creators'
                        );
                      END;

                      -- extend_claimed_github_archives stamps p_expected_repo_id onto owned archive messages
                      v_stamp_msg := public.enqueue_github_archive_repo(
                        v_class_id, 'archive-test-org', 'hw-stamp-expected-id', 'assignment-delete-999-stamp', 'github', 'async_calls_low_priority'
                      );
                      v_stamp_claim := public.claim_pending_github_archive_for_repo(
                        'archive-test-org', 'hw-stamp-expected-id', NULL, 'assignment-delete-999-'
                      );
                      v_stamp_vt := public.extend_claimed_github_archives(
                        v_stamp_claim->'main_claims',
                        v_stamp_claim->'low_priority_claims',
                        (v_stamp_claim->>'claim_vt')::timestamptz,
                        88776655
                      );
                      PERFORM pg_temp.ok(
                        v_stamp_vt IS NOT NULL
                        AND EXISTS (
                          SELECT 1 FROM pgmq.q_async_calls_low_priority q
                          WHERE q.msg_id = v_stamp_msg
                            AND q.message->>'method' = 'archive_repo_and_lock_v2'
                            AND (q.message->'args'->>'expected_repo_id')::bigint = 88776655
                        ),
                        'extend_claimed_github_archives atomically stamps expected_repo_id and upgrades method to archive_repo_and_lock_v2'
                      );

                      -- Dead-lettering a claimed archive message merges onto the original envelope,
                      -- preserving class_id, debug_id, log_id, expected_repo_id, and original_enqueued_at.
                      DECLARE
                        v_dlq_ok boolean;
                        v_dlq_msg jsonb;
                      BEGIN
                        v_dlq_ok := public.requeue_claimed_github_archive(
                          'async_calls_low_priority',
                          v_stamp_msg,
                          (v_stamp_claim->'low_priority_claims'->0->>'read_ct')::integer,
                          v_stamp_vt,
                          jsonb_build_object(
                            'method', 'archive_repo_and_lock',
                            'args', jsonb_build_object('org', 'archive-test-org', 'repo', 'hw-stamp-expected-id', 'observed_repo_id', 99887766),
                            'error', 'identity mismatch conflict'
                          ),
                          0,
                          'async_calls_dlq'
                        );
                        SELECT q.message INTO v_dlq_msg
                        FROM pgmq.q_async_calls_dlq q
                        WHERE q.message->'args'->>'repo' = 'hw-stamp-expected-id'
                        ORDER BY q.msg_id DESC
                        LIMIT 1;
                        PERFORM pg_temp.ok(
                          v_dlq_ok = true
                          AND v_dlq_msg IS NOT NULL
                          AND (v_dlq_msg->>'class_id')::bigint = v_class_id
                          AND v_dlq_msg->>'debug_id' = 'assignment-delete-999-stamp'
                          AND v_dlq_msg ? 'log_id'
                          AND (v_dlq_msg->'args'->>'expected_repo_id')::bigint = 88776655
                          AND (v_dlq_msg->'args'->>'observed_repo_id')::bigint = 99887766
                          AND v_dlq_msg->>'error' = 'identity mismatch conflict'
                          AND EXISTS (
                            SELECT 1 FROM public.async_worker_dlq_messages d
                            WHERE d.original_msg_id = v_stamp_msg
                              AND d.class_id = v_class_id
                              AND d.debug_id = 'assignment-delete-999-stamp'
                              AND d.error_type = 'ArchiveIdentityConflict'
                              AND d.error_message = 'identity mismatch conflict'
                          ),
                          'requeue_claimed_github_archive to async_calls_dlq preserves original envelope metadata, expected_repo_id, and records async_worker_dlq_messages'
                        );
                      END;

                      -- Coalescing an unconstrained archive (e.g., group leave) with a constrained
                      -- archive (e.g., assignment deletion with expected_repo_id) preserves the
                      -- verified expected_repo_ids fence instead of discarding it.
                      DECLARE
                        v_mixed_claim jsonb;
                      BEGIN
                        PERFORM public.enqueue_github_archive_repo(
                          v_class_id, 'archive-test-org', 'hw-mixed-fence', 'group-leave-mixed', 'github', 'async_calls'
                        );
                        PERFORM public.enqueue_github_archive_repo(
                          v_class_id, 'archive-test-org', 'hw-mixed-fence', 'assignment-delete-mixed', 'github', 'async_calls_low_priority', NULL, 44556677
                        );
                        v_mixed_claim := public.claim_pending_github_archive_for_repo(
                          'archive-test-org', 'hw-mixed-fence', now() + interval '1 minute'
                        );
                        PERFORM pg_temp.ok(
                          v_mixed_claim->>'status' = 'claimed'
                          AND v_mixed_claim->'expected_repo_ids' = '[44556677]'::jsonb,
                          'claim_pending_github_archive_for_repo preserves expected_repo_ids when unconstrained and constrained archives coalesce'
                        );
                      END;

                      -- delete_assignment_with_all_data preserves the sentinel '0' absence fence:
                      --   1. Refuses deletion with object_in_use when creation is actively in flight
                      --      (active create lease), so the caller retries after creation settles.
                      --   2. Cancels idle queued create_repo jobs and skips enqueueing an unconstrained
                      --      archive for absent sentinel '0' targets, while still enqueueing unmapped
                      --      handout repositories.
                      DECLARE
                        v_abs_assign_id bigint;
                        v_abs_unready_id bigint;
                        v_abs_ready_id bigint;
                        v_abs_create_msg bigint;
                        v_abs_lease uuid;
                        v_abs_blocked boolean := false;
                        v_abs_del_result jsonb;
                      BEGIN
                        INSERT INTO public.assignments (
                          class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
                          group_config, self_review_setting_id, git_provider, skip_repo_setup, template_repo
                        ) VALUES (
                          v_class_id, 'Absent Sentinel Test', 'absent-sentinel-test', 'desc',
                          now() + interval '2 days', now() + interval '5 days', 100, 0,
                          'individual', v_srs_id, 'github', true, 'archive-test-org/hw-absent-handout'
                        )
                        RETURNING id INTO v_abs_assign_id;

                        INSERT INTO public.repositories (
                          class_id, assignment_id, profile_id, repository, git_provider, is_github_ready, archive_generation
                        ) VALUES
                          (v_class_id, v_abs_assign_id, v_stu_priv, 'archive-test-org/hw-absent-creating', 'github', false, 0)
                        RETURNING id INTO v_abs_unready_id;

                        INSERT INTO public.repositories (
                          class_id, assignment_id, profile_id, repository, git_provider, is_github_ready, archive_generation
                        ) VALUES
                          (v_class_id, v_abs_assign_id, v_stu2_priv, 'archive-test-org/hw-absent-ready', 'github', true, 0)
                        RETURNING id INTO v_abs_ready_id;

                        -- Enqueue an idle owned create_repo job and take an active create lease for hw-absent-creating.
                        v_abs_create_msg := public.enqueue_github_create_repo(
                          v_class_id, 'archive-test-org', 'hw-absent-creating', 'archive-test-org/hw-absent-handout',
                          'archive-routing-994401', ARRAY['stu1-gh'],
                          p_debug_id => 'absent-create-debug',
                          p_assignment_id => v_abs_assign_id,
                          p_profile_id => v_stu_priv
                        );
                        v_abs_lease := public.acquire_github_repo_create_lease(
                          'archive-test-org', 'hw-absent-creating', now(), 300, 'create_active'
                        );

                        BEGIN
                          PERFORM public.delete_assignment_with_all_data(
                            v_abs_assign_id,
                            v_class_id,
                            true,
                            ARRAY[v_abs_unready_id, v_abs_ready_id],
                            jsonb_build_object(
                              v_abs_unready_id::text, jsonb_build_object('archive_generation', 0, 'is_github_ready', false, 'reprovisioning', false, 'has_synced_repo_sha', false),
                              v_abs_ready_id::text, jsonb_build_object('archive_generation', 0, 'is_github_ready', true, 'reprovisioning', false, 'has_synced_repo_sha', false)
                            ),
                            jsonb_build_object(
                              'archive-test-org/hw-absent-creating', 0,
                              'archive-test-org/hw-absent-ready', 0
                            )
                          );
                        EXCEPTION
                          WHEN object_in_use THEN
                            v_abs_blocked := true;
                        END;

                        PERFORM pg_temp.ok(
                          v_abs_blocked = true,
                          'delete_assignment_with_all_data refuses deletion with object_in_use when absent sentinel target has active create lease'
                        );

                        -- Once the active lease releases, deletion succeeds, cancels the idle queued
                        -- create_repo job, skips unconstrained archives for both absent targets, and
                        -- still enqueues the unmapped handout repo.
                        PERFORM public.release_github_repo_create_lease(v_abs_lease);

                        v_abs_del_result := public.delete_assignment_with_all_data(
                          v_abs_assign_id,
                          v_class_id,
                          true,
                          ARRAY[v_abs_unready_id, v_abs_ready_id],
                          jsonb_build_object(
                            v_abs_unready_id::text, jsonb_build_object('archive_generation', 0, 'is_github_ready', false, 'reprovisioning', false, 'has_synced_repo_sha', false),
                            v_abs_ready_id::text, jsonb_build_object('archive_generation', 0, 'is_github_ready', true, 'reprovisioning', false, 'has_synced_repo_sha', false)
                          ),
                          jsonb_build_object(
                            'archive-test-org/hw-absent-creating', 0,
                            'archive-test-org/hw-absent-ready', 0
                          )
                        );

                        PERFORM pg_temp.ok(
                          NOT EXISTS (
                            SELECT 1 FROM pgmq.q_async_calls q
                            WHERE q.msg_id = v_abs_create_msg
                          )
                          AND EXISTS (
                            SELECT 1 FROM public.api_gateway_calls agc
                            WHERE agc.class_id = v_class_id
                              AND agc.debug_id = 'absent-create-debug'
                              AND agc.status_code = 499
                              AND agc.message_processed_at IS NOT NULL
                          )
                          AND NOT EXISTS (
                            SELECT 1 FROM pgmq.q_async_calls_low_priority q
                            WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
                              AND q.message->'args'->>'repo' IN ('hw-absent-creating', 'hw-absent-ready')
                          )
                          AND EXISTS (
                            SELECT 1 FROM pgmq.q_async_calls_low_priority q
                            WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
                              AND q.message->'args'->>'repo' = 'hw-absent-handout'
                          )
                          AND EXISTS (
                            SELECT 1 FROM jsonb_array_elements(v_abs_del_result->'github_repositories') t
                            WHERE t->>'full_name' = 'archive-test-org/hw-absent-handout'
                              AND (t->>'archive_queued')::boolean = true
                          )
                          AND EXISTS (
                            SELECT 1 FROM jsonb_array_elements(v_abs_del_result->'github_repositories') t
                            WHERE t->>'full_name' = 'archive-test-org/hw-absent-creating'
                              AND (t->>'archive_queued')::boolean = false
                          ),
                          'delete_assignment_with_all_data cancels idle create_repo, preserves absence fence for sentinel 0 targets, and enqueues unmapped handout'
                        );
                      END;

                      -- mark_github_repository_ready with NULL p_synced_repo_sha preserves existing baseline (adoption)
                      PERFORM pg_temp.ok(
                        public.mark_github_repository_ready(v_swap_repo_id, NULL, NULL, 0) = true,
                        'mark_github_repository_ready returns true on adoption with NULL p_synced_repo_sha'
                      );
                      PERFORM pg_temp.ok(
                        EXISTS (
                          SELECT 1 FROM public.repositories r
                          WHERE r.id = v_swap_repo_id
                            AND r.is_github_ready = true
                            AND r.synced_repo_sha IS NULL
                        ),
                        'mark_github_repository_ready preserves NULL synced_repo_sha on adoption without clobbering baseline'
                      );

                      -- Already-ready row with newer baselines is NOT regressed by an idempotent retry,
                      -- while an explicit fresh recreation (p_overwrite_existing_baselines = true) refreshes both.
                      UPDATE public.repositories
                      SET synced_repo_sha = 'newer-repo-sha', synced_handout_sha = 'newer-handout-sha'
                      WHERE id = v_swap_repo_id;
                      PERFORM public.mark_github_repository_ready(v_swap_repo_id, 'older-repo-sha', 'older-handout-sha', 0, false);
                      PERFORM pg_temp.ok(
                        EXISTS (
                          SELECT 1 FROM public.repositories r
                          WHERE r.id = v_swap_repo_id
                            AND r.synced_repo_sha = 'newer-repo-sha'
                            AND r.synced_handout_sha = 'newer-handout-sha'
                        ),
                        'mark_github_repository_ready preserves newer synced baselines on an idempotent retry'
                      );
                      PERFORM public.mark_github_repository_ready(v_swap_repo_id, 'fresh-recreated-repo-sha', 'fresh-recreated-handout-sha', 0, true);
                      PERFORM pg_temp.ok(
                        EXISTS (
                          SELECT 1 FROM public.repositories r
                          WHERE r.id = v_swap_repo_id
                            AND r.synced_repo_sha = 'fresh-recreated-repo-sha'
                            AND r.synced_handout_sha = 'fresh-recreated-handout-sha'
                        ),
                        'mark_github_repository_ready refreshes baselines when p_overwrite_existing_baselines is true'
                      );

                      -- delete_assignment_with_all_data rejects when archive_generation changed since Phase 1
                      -- even though the repository row ID set is unchanged.
                      DECLARE
                        v_gen_mismatch_rejected boolean := false;
                      BEGIN
                        UPDATE public.repositories SET archive_generation = 2 WHERE id = v_swap_repo_id;
                        BEGIN
                          PERFORM public.delete_assignment_with_all_data(
                            v_prov_assign_id,
                            v_class_id,
                            true,
                            ARRAY(SELECT id FROM public.repositories WHERE assignment_id = v_prov_assign_id ORDER BY id),
                            jsonb_build_object(v_swap_repo_id::text, 0)
                          );
                        EXCEPTION
                          WHEN serialization_failure THEN
                            v_gen_mismatch_rejected := true;
                        END;
                        PERFORM pg_temp.ok(
                          v_gen_mismatch_rejected,
                          'delete_assignment_with_all_data rejects stale archive_generation even when repository IDs match'
                        );
                      END;
                    END;
                  END;
                END;
              END;
            END;
          END;
        END;
      END;
    END;
  END;
END $$;

ROLLBACK;
\echo archive-repo-low-priority-routing: all checks passed
