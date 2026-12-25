-- Backfill retained GitHub group repositories that had legacy `archive_repo_and_lock` jobs
-- queued, dead-lettered, or completed before deployment (when `assignment-group-leave` enqueued
-- archival without clearing `is_github_ready` or `synced_repo_sha`).
--
-- Split into its own migration transaction (after `20261224180000_archive_repo_low_priority_routing.sql`)
-- so `ALTER TABLE public.repositories` does NOT hold an `ACCESS EXCLUSIVE` lock during queue scans:
--   1. Block 1 handles ONLY pending/in-flight/DLQ archives (`q_async_calls`, `q_async_calls_low_priority`,
--      `q_async_calls_dlq`) for currently empty or unready/errored generation-0 GitHub group rows,
--      where an archive job is already queued.
--   2. Block 2 handles ALL completed historical 2xx archives (for both active and empty/unready/errored
--      generation-0 GitHub group rows) by queueing `verify_legacy_archived_group_repo` so the worker
--      verifies GitHub directly before resetting the row or queueing an ID-fenced lock/archive job —
--      never enqueueing an unrestricted archive that could touch a synchronously recreated repository.

DO $$
DECLARE
  v_min_created_at timestamptz;
  v_candidate_names text[];
BEGIN
  -- Bound the pending/DLQ scan strictly to generation-0 GitHub group repositories that are currently
  -- empty OR already unready/errored. Active healthy groups are intentionally excluded so a stale
  -- pending/DLQ archive never disables a live group repo or defeats `is_github_repository_in_use`.
  -- Normalize legacy bare repository names (stored without `org/`) via `classes.github_org`.
  SELECT
    min(r.created_at),
    coalesce(
      array_agg(
        DISTINCT CASE
          WHEN strpos(btrim(r.repository, ' '), '/') > 0 THEN
            lower(
              btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ')
              || '/'
              || btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ')
            )
          WHEN c.github_org IS NOT NULL AND btrim(c.github_org, ' ') <> '' THEN
            lower(btrim(c.github_org, ' ') || '/' || btrim(r.repository, ' '))
          ELSE NULL
        END
      ) FILTER (
        WHERE strpos(btrim(r.repository, ' '), '/') > 0
           OR (c.github_org IS NOT NULL AND btrim(c.github_org, ' ') <> '')
      ),
      ARRAY[]::text[]
    )
  INTO v_min_created_at, v_candidate_names
  FROM public.repositories r
  LEFT JOIN public.classes c ON c.id = r.class_id
  WHERE r.git_provider = 'github'
    AND r.assignment_group_id IS NOT NULL
    AND r.repository IS NOT NULL
    AND r.archive_generation = 0
    AND (
      NOT EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = r.assignment_group_id
      )
      OR coalesce(r.is_github_ready, false) = false
      OR r.creation_error IS NOT NULL
    );

  IF v_min_created_at IS NULL OR coalesce(cardinality(v_candidate_names), 0) = 0 THEN
    RETURN;
  END IF;

  -- Recover retained group repositories whose legacy `archive_repo_and_lock` is still pending in
  -- `q_async_calls` / `q_async_calls_low_priority` or dead-lettered in `q_async_calls_dlq`.
  -- Executed as a single atomic UPDATE fenced by repository row ID (`r.id`) so a concurrent
  -- delete+recreate under READ COMMITTED can never touch a replacement repository.
  WITH archive_events AS (
    SELECT
      public._github_archive_msg_full_name(q.message) AS full_name,
      CASE WHEN (q.message->>'class_id') ~ '^[0-9]{1,18}$'
        THEN (q.message->>'class_id')::bigint
      END AS class_id,
      coalesce(
        CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
          THEN (q.message->>'original_enqueued_at')::timestamptz
        END,
        gc.created_at,
        CASE WHEN coalesce(
               CASE WHEN (q.message->>'retry_count') ~ '^[0-9]{1,9}$'
                 THEN (q.message->>'retry_count')::integer
               END,
               0
             ) = 0
          THEN q.enqueued_at
          ELSE NULL
        END
      ) AS enqueued_at,
      coalesce(
        CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
          THEN (q.message->>'original_enqueued_at')::timestamptz
        END,
        gc.created_at,
        q.enqueued_at
      ) AS event_at
    FROM pgmq.q_async_calls q
    LEFT JOIN public.api_gateway_calls gc
      ON (q.message->>'log_id') ~ '^[0-9]{1,18}$'
     AND gc.id = (q.message->>'log_id')::bigint
    WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
      AND public._github_archive_msg_full_name(q.message) = ANY (v_candidate_names)
      AND NOT starts_with(coalesce(q.message->>'debug_id', ''), 'assignment-delete-')
      AND NOT starts_with(coalesce(q.message->>'debug_id', ''), 'cleanup-individual-repos-')
    UNION ALL
    SELECT
      public._github_archive_msg_full_name(q.message) AS full_name,
      CASE WHEN (q.message->>'class_id') ~ '^[0-9]{1,18}$'
        THEN (q.message->>'class_id')::bigint
      END AS class_id,
      coalesce(
        CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
          THEN (q.message->>'original_enqueued_at')::timestamptz
        END,
        gc.created_at,
        CASE WHEN coalesce(
               CASE WHEN (q.message->>'retry_count') ~ '^[0-9]{1,9}$'
                 THEN (q.message->>'retry_count')::integer
               END,
               0
             ) = 0
          THEN q.enqueued_at
          ELSE NULL
        END
      ) AS enqueued_at,
      coalesce(
        CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
          THEN (q.message->>'original_enqueued_at')::timestamptz
        END,
        gc.created_at,
        q.enqueued_at
      ) AS event_at
    FROM pgmq.q_async_calls_low_priority q
    LEFT JOIN public.api_gateway_calls gc
      ON (q.message->>'log_id') ~ '^[0-9]{1,18}$'
     AND gc.id = (q.message->>'log_id')::bigint
    WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
      AND public._github_archive_msg_full_name(q.message) = ANY (v_candidate_names)
      AND NOT starts_with(coalesce(q.message->>'debug_id', ''), 'assignment-delete-')
      AND NOT starts_with(coalesce(q.message->>'debug_id', ''), 'cleanup-individual-repos-')
    UNION ALL
    SELECT
      public._github_archive_msg_full_name(q.message) AS full_name,
      CASE WHEN (q.message->>'class_id') ~ '^[0-9]{1,18}$'
        THEN (q.message->>'class_id')::bigint
      END AS class_id,
      coalesce(
        CASE WHEN (q.message->>'original_enqueued_at') IS NOT NULL
          THEN (q.message->>'original_enqueued_at')::timestamptz
        END,
        gc.created_at,
        CASE WHEN coalesce(
               CASE WHEN (q.message->>'retry_count') ~ '^[0-9]{1,9}$'
                 THEN (q.message->>'retry_count')::integer
               END,
               0
             ) = 0
          THEN q.enqueued_at
          ELSE NULL
        END
      ) AS enqueued_at,
      coalesce(gc.message_processed_at, q.enqueued_at) AS event_at
    FROM pgmq.q_async_calls_dlq q
    LEFT JOIN public.api_gateway_calls gc
      ON (q.message->>'log_id') ~ '^[0-9]{1,18}$'
     AND gc.id = (q.message->>'log_id')::bigint
    WHERE q.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
      AND public._github_archive_msg_full_name(q.message) = ANY (v_candidate_names)
      AND NOT starts_with(coalesce(q.message->>'debug_id', ''), 'assignment-delete-')
      AND NOT starts_with(coalesce(q.message->>'debug_id', ''), 'cleanup-individual-repos-')
  ),
  latest_archives AS (
    SELECT
      ae.full_name,
      ae.class_id,
      max(ae.enqueued_at) AS enqueued_at,
      max(ae.event_at) AS event_at
    FROM archive_events ae
    GROUP BY ae.full_name, ae.class_id
  ),
  latest_creates AS (
    SELECT
      lower(btrim(coalesce(c.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(c.message->'args'->>'repoName', ''), ' ')) AS full_name,
      max(coalesce(gc.message_processed_at, c.archived_at)) AS created_at
    FROM pgmq.a_async_calls c
    JOIN public.api_gateway_calls gc
      ON (c.message->>'log_id') ~ '^[0-9]{1,18}$'
     AND gc.id = (c.message->>'log_id')::bigint
     AND gc.status_code >= 200
     AND gc.status_code < 300
    WHERE c.archived_at >= v_min_created_at
      AND c.message->>'method' IN ('create_repo', 'create_repo_v2')
      AND lower(btrim(coalesce(c.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(c.message->'args'->>'repoName', ''), ' ')) = ANY (v_candidate_names)
    GROUP BY 1
  ),
  matched AS (
    SELECT
      r.id,
      max(la.event_at) AS event_at
    FROM public.repositories r
    LEFT JOIN public.classes c ON c.id = r.class_id
    JOIN latest_archives la
      ON la.full_name = CASE
           WHEN strpos(btrim(r.repository, ' '), '/') > 0 THEN
             lower(
               btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ')
               || '/'
               || btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ')
             )
           WHEN c.github_org IS NOT NULL AND btrim(c.github_org, ' ') <> '' THEN
             lower(btrim(c.github_org, ' ') || '/' || btrim(r.repository, ' '))
           ELSE NULL
         END
     AND (la.class_id IS NULL OR la.class_id = r.class_id)
     AND la.enqueued_at IS NOT NULL
     AND la.enqueued_at >= r.created_at
     AND la.event_at IS NOT NULL
    LEFT JOIN latest_creates lc
      ON lc.full_name = la.full_name
    WHERE r.git_provider = 'github'
      AND r.assignment_group_id IS NOT NULL
      AND r.repository IS NOT NULL
      AND r.archive_generation = 0
      AND (
        NOT EXISTS (
          SELECT 1
          FROM public.assignment_groups_members agm
          WHERE agm.assignment_group_id = r.assignment_group_id
        )
        OR coalesce(r.is_github_ready, false) = false
        OR r.creation_error IS NOT NULL
      )
      AND NOT (
        r.last_creation_attempt_at IS NOT NULL
        AND r.last_creation_attempt_at > la.event_at
        AND coalesce(r.is_github_ready, false) = true
        AND r.creation_error IS NULL
      )
      AND (lc.created_at IS NULL OR lc.created_at <= la.event_at)
      AND NOT EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.assignment_id = r.assignment_id
          AND s.assignment_group_id = r.assignment_group_id
          AND s.created_at > la.event_at
      )
    GROUP BY r.id
  )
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
      archive_generation = GREATEST(r.archive_generation, 1)
  FROM matched m
  WHERE r.id = m.id
    AND r.git_provider = 'github'
    AND r.assignment_group_id IS NOT NULL
    AND r.archive_generation = 0
    AND (
      NOT EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = r.assignment_group_id
      )
      OR coalesce(r.is_github_ready, false) = false
      OR r.creation_error IS NOT NULL
    )
    AND NOT (
      r.last_creation_attempt_at IS NOT NULL
      AND r.last_creation_attempt_at > m.event_at
      AND coalesce(r.is_github_ready, false) = true
      AND r.creation_error IS NULL
    );
END;
$$;

-- For ALL generation-0 GitHub group repositories (both active and empty/unready/errored) that had
-- a confirmed 2xx historical `archive_repo_and_lock` (and no post-archive `create_repo`,
-- `last_creation_attempt_at`, or submissions), SQL alone cannot distinguish a synchronously
-- recreated repository from an unrepaired renamed/missing legacy archive. Queue a one-shot GitHub
-- verification job (`verify-legacy-archived-group-repo-<id>`) so `github-async-worker` checks
-- GitHub directly: live exact-name repositories are preserved untouched, while confirmed
-- missing/renamed/archived repositories are reset and any unlocked legacy redirect is locked via
-- an `expected_repo_id`-fenced archive job.
DO $$
DECLARE
  v_active_min_created_at timestamptz;
  v_active_candidate_names text[];
  v_verify record;
  v_org text;
  v_repo_name text;
BEGIN
    SELECT
      min(r.created_at),
      coalesce(
        array_agg(
          DISTINCT CASE
            WHEN strpos(btrim(r.repository, ' '), '/') > 0 THEN
              lower(
                btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ')
                || '/'
                || btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ')
              )
            WHEN c.github_org IS NOT NULL AND btrim(c.github_org, ' ') <> '' THEN
              lower(btrim(c.github_org, ' ') || '/' || btrim(r.repository, ' '))
            ELSE NULL
          END
        ) FILTER (
          WHERE strpos(btrim(r.repository, ' '), '/') > 0
             OR (c.github_org IS NOT NULL AND btrim(c.github_org, ' ') <> '')
        ),
        ARRAY[]::text[]
      )
    INTO v_active_min_created_at, v_active_candidate_names
    FROM public.repositories r
    JOIN public.assignments a ON a.id = r.assignment_id
    JOIN public.classes c ON c.id = r.class_id
    WHERE r.git_provider = 'github'
      AND r.assignment_group_id IS NOT NULL
      AND r.repository IS NOT NULL
      AND r.archive_generation = 0
      AND a.archived_at IS NULL
      AND a.repo_mode NOT IN ('none', 'no_submission');

    IF v_active_min_created_at IS NOT NULL AND coalesce(cardinality(v_active_candidate_names), 0) > 0 THEN
      FOR v_verify IN
        WITH completed_archives AS (
          SELECT
            public._github_archive_msg_full_name(a.message) AS full_name,
            CASE WHEN (a.message->>'class_id') ~ '^[0-9]{1,18}$'
              THEN (a.message->>'class_id')::bigint
            END AS class_id,
            max(
              coalesce(
                CASE WHEN (a.message->>'original_enqueued_at') IS NOT NULL
                  THEN (a.message->>'original_enqueued_at')::timestamptz
                END,
                gc.created_at,
                CASE WHEN coalesce(
                       CASE WHEN (a.message->>'retry_count') ~ '^[0-9]{1,9}$'
                         THEN (a.message->>'retry_count')::integer
                       END,
                       0
                     ) = 0
                  THEN a.enqueued_at
                  ELSE NULL
                END
              )
            ) AS enqueued_at,
            max(coalesce(gc.message_processed_at, a.archived_at)) AS completed_at
          FROM pgmq.a_async_calls a
          JOIN public.api_gateway_calls gc
            ON (a.message->>'log_id') ~ '^[0-9]{1,18}$'
           AND gc.id = (a.message->>'log_id')::bigint
           AND gc.status_code >= 200
           AND gc.status_code < 300
          WHERE a.archived_at >= v_active_min_created_at
            AND a.message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2')
            AND public._github_archive_msg_full_name(a.message) = ANY (v_active_candidate_names)
            AND NOT starts_with(coalesce(a.message->>'debug_id', ''), 'assignment-delete-')
            AND NOT starts_with(coalesce(a.message->>'debug_id', ''), 'cleanup-individual-repos-')
          GROUP BY 1, 2
        ),
        latest_creates AS (
          SELECT
            lower(btrim(coalesce(c.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(c.message->'args'->>'repoName', ''), ' ')) AS full_name,
            max(coalesce(gc.message_processed_at, c.archived_at)) AS created_at
          FROM pgmq.a_async_calls c
          JOIN public.api_gateway_calls gc
            ON (c.message->>'log_id') ~ '^[0-9]{1,18}$'
           AND gc.id = (c.message->>'log_id')::bigint
           AND gc.status_code >= 200
           AND gc.status_code < 300
          WHERE c.archived_at >= v_active_min_created_at
            AND c.message->>'method' IN ('create_repo', 'create_repo_v2')
            AND lower(btrim(coalesce(c.message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(c.message->'args'->>'repoName', ''), ' ')) = ANY (v_active_candidate_names)
          GROUP BY 1
        )
        SELECT DISTINCT ON (r.id)
          r.id,
          r.class_id,
          r.assignment_group_id,
          r.repository,
          c.slug AS course_slug,
          c.github_org AS class_github_org
        FROM public.repositories r
        JOIN public.assignments a ON a.id = r.assignment_id
        JOIN public.classes c ON c.id = r.class_id
        JOIN completed_archives ca
          ON ca.full_name = CASE
               WHEN strpos(btrim(r.repository, ' '), '/') > 0 THEN
                 lower(
                   btrim(split_part(btrim(r.repository, ' '), '/', 1), ' ')
                   || '/'
                   || btrim(substring(btrim(r.repository, ' ') FROM strpos(btrim(r.repository, ' '), '/') + 1), ' ')
                 )
               WHEN c.github_org IS NOT NULL AND btrim(c.github_org, ' ') <> '' THEN
                 lower(btrim(c.github_org, ' ') || '/' || btrim(r.repository, ' '))
               ELSE NULL
             END
         AND (ca.class_id IS NULL OR ca.class_id = r.class_id)
         AND ca.enqueued_at IS NOT NULL
         AND ca.enqueued_at >= r.created_at
         AND ca.completed_at IS NOT NULL
        LEFT JOIN latest_creates lc
          ON lc.full_name = ca.full_name
        WHERE r.git_provider = 'github'
          AND r.assignment_group_id IS NOT NULL
          AND r.repository IS NOT NULL
          AND (
            strpos(btrim(r.repository, ' '), '/') > 1
            OR (
              strpos(btrim(r.repository, ' '), '/') = 0
              AND c.github_org IS NOT NULL
              AND btrim(c.github_org, ' ') <> ''
            )
          )
          AND r.archive_generation = 0
          AND a.archived_at IS NULL
          AND a.repo_mode NOT IN ('none', 'no_submission')
          AND NOT (
            r.last_creation_attempt_at IS NOT NULL
            AND r.last_creation_attempt_at > ca.completed_at
            AND coalesce(r.is_github_ready, false) = true
            AND r.creation_error IS NULL
          )
          AND (lc.created_at IS NULL OR lc.created_at <= ca.completed_at)
          AND NOT EXISTS (
            SELECT 1
            FROM public.submissions s
            WHERE s.assignment_id = r.assignment_id
              AND s.assignment_group_id = r.assignment_group_id
              AND s.created_at > ca.completed_at
          )
        ORDER BY r.id
      LOOP
        IF strpos(btrim(v_verify.repository, ' '), '/') > 0 THEN
          v_org := btrim(split_part(btrim(v_verify.repository, ' '), '/', 1), ' ');
          v_repo_name := btrim(substring(btrim(v_verify.repository, ' ') FROM strpos(btrim(v_verify.repository, ' '), '/') + 1), ' ');
        ELSE
          v_org := btrim(coalesce(v_verify.class_github_org, ''), ' ');
          v_repo_name := btrim(v_verify.repository, ' ');
        END IF;
        IF v_org <> '' AND v_repo_name <> '' AND strpos(v_repo_name, '/') = 0 AND v_verify.course_slug IS NOT NULL THEN
          -- Enqueue on the dedicated `verify_legacy_archived_group_repo` method with a 60-second
          -- delay so pre-deployment workers during a rolling rollout cannot consume and acknowledge
          -- it as an ordinary `sync_repo_permissions` job.
          PERFORM public.enqueue_github_verify_legacy_archived_group_repo(
            v_verify.class_id,
            v_verify.id,
            v_org,
            v_repo_name,
            v_verify.course_slug,
            60
          );
        END IF;
      END LOOP;
    END IF;
END;
$$;
