-- Count submissions without a repository_check_run_id (e.g., push-direct Forgejo/GitHub,
-- upload, manual, or PR submissions) in skipped_count/skipped_submissions instead of silently
-- filtering them out of enqueue_autograder_reruns.

CREATE OR REPLACE FUNCTION public.enqueue_autograder_reruns(
  p_submission_ids bigint[],
  p_class_id bigint,
  p_grader_sha text DEFAULT NULL,
  p_auto_promote boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_submission RECORD;
  v_user_role TEXT;
  v_enqueued_count INTEGER := 0;
  v_failed_count INTEGER := 0;
  v_skipped_count INTEGER := 0;
  v_failed_submissions jsonb := '[]'::jsonb;
  v_skipped_submissions jsonb := '[]'::jsonb;
  v_envelope jsonb;
  v_log_id bigint;
  v_repo_pending timestamptz;
  v_user_id uuid;
BEGIN
  -- Get the current user from auth context
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'User not authenticated'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Verify user has instructor or grader role for this class
  SELECT role INTO v_user_role
  FROM public.user_roles
  WHERE user_id = v_user_id
    AND class_id = p_class_id
    AND role IN ('instructor', 'grader')
    AND disabled = false
  LIMIT 1;

  IF v_user_role IS NULL THEN
    RAISE EXCEPTION 'User does not have permission to rerun autograder for this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Get the private_profile_id for the triggered_by field
  DECLARE
    v_private_profile_id TEXT;
  BEGIN
    SELECT private_profile_id INTO v_private_profile_id
    FROM public.user_roles
    WHERE user_id = v_user_id
      AND class_id = p_class_id
      AND role IN ('instructor', 'grader')
      AND disabled = false
    LIMIT 1;

    IF v_private_profile_id IS NULL THEN
      RAISE EXCEPTION 'Could not find private profile for user'
        USING ERRCODE = 'data_exception';
    END IF;

    -- Process each submission
    FOR v_submission IN
      SELECT
        s.id,
        s.repository,
        s.sha,
        s.repository_check_run_id,
        s.class_id,
        s.repository_id
      FROM public.submissions s
      WHERE s.id = ANY(p_submission_ids)
        AND s.class_id = p_class_id
    LOOP
      BEGIN
        -- Submissions without a grading check run (e.g., push-direct Forgejo/GitHub, upload,
        -- manual, or PR submissions) have no Actions workflow run to re-dispatch. Record them
        -- in skipped_count/skipped_submissions instead of silently dropping them.
        IF v_submission.repository_check_run_id IS NULL THEN
          v_skipped_count := v_skipped_count + 1;
          v_skipped_submissions := v_skipped_submissions || jsonb_build_object(
            'submission_id', v_submission.id,
            'repository', v_submission.repository,
            'reason', 'no_check_run'
          );
          CONTINUE;
        END IF;

        IF v_submission.repository_id IS NULL THEN
          v_skipped_count := v_skipped_count + 1;
          v_skipped_submissions := v_skipped_submissions || jsonb_build_object(
            'submission_id', v_submission.id,
            'repository', v_submission.repository,
            'reason', 'no_repository'
          );
          CONTINUE;
        END IF;

        -- Atomically set the rerun_queued_at timestamp only if not already set
        -- This prevents race conditions where multiple requests try to enqueue the same repo
        UPDATE public.repositories
        SET rerun_queued_at = NOW()
        WHERE id = v_submission.repository_id
          AND rerun_queued_at IS NULL;

        -- If no row was updated, another process already set the timestamp
        IF NOT FOUND THEN
          -- Get the existing queued_at timestamp for the skip message
          SELECT rerun_queued_at INTO v_repo_pending
          FROM public.repositories
          WHERE id = v_submission.repository_id;

          -- Skip this submission - already has a pending rerun
          v_skipped_count := v_skipped_count + 1;
          v_skipped_submissions := v_skipped_submissions || jsonb_build_object(
            'submission_id', v_submission.id,
            'repository', v_submission.repository,
            'reason', 'pending_rerun',
            'queued_at', v_repo_pending
          );
          CONTINUE;
        END IF;

        -- Create log entry for metrics tracking
        INSERT INTO public.api_gateway_calls (method, status_code, class_id)
        VALUES ('rerun_autograder'::public.github_async_method, 0, v_submission.class_id)
        RETURNING id INTO v_log_id;

        -- Build the envelope for the async worker
        v_envelope := jsonb_build_object(
          'method', 'rerun_autograder',
          'args', jsonb_build_object(
            'submission_id', v_submission.id,
            'repository', v_submission.repository,
            'sha', v_submission.sha,
            'repository_check_run_id', v_submission.repository_check_run_id,
            'triggered_by', v_private_profile_id,
            'repository_id', v_submission.repository_id,
            'grader_sha', p_grader_sha,
            'auto_promote', p_auto_promote,
            'target_submission_id', v_submission.id
          ),
          'class_id', v_submission.class_id,
          'log_id', v_log_id,
          'retry_count', 0
        );

        -- Enqueue the message
        PERFORM pgmq_public.send(
          queue_name := 'async_calls',
          message := v_envelope,
          sleep_seconds := 0
        );

        v_enqueued_count := v_enqueued_count + 1;

      EXCEPTION WHEN OTHERS THEN
        -- Clear the rerun_queued_at timestamp since the operation failed
        -- This prevents the repo from being stuck in a pending state
        BEGIN
          UPDATE public.repositories
          SET rerun_queued_at = NULL
          WHERE id = v_submission.repository_id;
        EXCEPTION WHEN OTHERS THEN
          -- If cleanup fails, log it but don't prevent error recording
          -- The timestamp will eventually need manual cleanup
          NULL;
        END;

        -- Record the failure
        v_failed_count := v_failed_count + 1;
        v_failed_submissions := v_failed_submissions || jsonb_build_object(
          'submission_id', v_submission.id,
          'error', SQLERRM
        );
      END;
    END LOOP;
  END;

  -- Return summary
  RETURN jsonb_build_object(
    'enqueued_count', v_enqueued_count,
    'failed_count', v_failed_count,
    'skipped_count', v_skipped_count,
    'failed_submissions', v_failed_submissions,
    'skipped_submissions', v_skipped_submissions,
    'total_requested', COALESCE(array_length(p_submission_ids, 1), 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_autograder_reruns(bigint[], bigint, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_autograder_reruns(bigint[], bigint, text, boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.enqueue_autograder_reruns IS
'Enqueues autograder rerun requests for processing by the github-async-worker.
Uses auth.uid() to get the current user and validates they have instructor or grader permissions.
Counts submissions without a repository_check_run_id or repository_id in skipped_count/skipped_submissions
rather than silently dropping them. Returns a summary of enqueued, skipped, and failed requests.';
