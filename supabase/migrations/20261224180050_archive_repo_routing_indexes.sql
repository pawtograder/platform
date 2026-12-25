-- Build supporting partial/expression indexes in a separate migration transaction (after
-- `20261224180000_archive_repo_low_priority_routing.sql` commits and releases its `ACCESS EXCLUSIVE`
-- lock from `ALTER TABLE public.repositories ADD COLUMN`) so queue and table scans never hold a
-- table-wide exclusive lock on `public.repositories`.

CREATE INDEX IF NOT EXISTS idx_q_async_calls_archive_target
  ON pgmq.q_async_calls (public._github_archive_msg_full_name(message))
  WHERE message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2');

CREATE INDEX IF NOT EXISTS idx_q_async_calls_low_priority_archive_target
  ON pgmq.q_async_calls_low_priority (public._github_archive_msg_full_name(message))
  WHERE message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2');

CREATE INDEX IF NOT EXISTS idx_q_async_calls_dlq_archive_target
  ON pgmq.q_async_calls_dlq (public._github_archive_msg_full_name(message))
  WHERE message->>'method' IN ('archive_repo_and_lock', 'archive_repo_and_lock_v2');

CREATE INDEX IF NOT EXISTS idx_q_async_calls_create_target
  ON pgmq.q_async_calls (
    lower(btrim(coalesce(message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(message->'args'->>'repoName', ''), ' '))
  )
  WHERE message->>'method' IN ('create_repo', 'create_repo_v2');

CREATE INDEX IF NOT EXISTS idx_q_async_calls_low_priority_create_target
  ON pgmq.q_async_calls_low_priority (
    lower(btrim(coalesce(message->'args'->>'org', ''), ' ') || '/' || btrim(coalesce(message->'args'->>'repoName', ''), ' '))
  )
  WHERE message->>'method' IN ('create_repo', 'create_repo_v2');

-- Partial expression indexes matching the component-normalized lookups in
-- `is_github_repository_in_use` and `has_pending_github_repository_replacement`, so bulk archival
-- never falls back to sequential scans on repositories / assignments / autograder and matches
-- names with spaces around `/` (e.g. `Org / repo`) identically to `parseGitHubRepoFullName`.
CREATE INDEX IF NOT EXISTS idx_repositories_github_normalized_repo
  ON public.repositories (
    lower(
      CASE
        WHEN strpos(btrim(repository, ' '), '/') > 0 THEN
          btrim(split_part(btrim(repository, ' '), '/', 1), ' ')
          || '/'
          || btrim(substring(btrim(repository, ' ') FROM strpos(btrim(repository, ' '), '/') + 1), ' ')
        ELSE btrim(repository, ' ')
      END
    )
  )
  WHERE git_provider = 'github' AND repository IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_repositories_github_bare_normalized_repo
  ON public.repositories (lower(btrim(repository, ' ')))
  WHERE git_provider = 'github' AND repository IS NOT NULL AND strpos(btrim(repository, ' '), '/') = 0;

CREATE INDEX IF NOT EXISTS idx_assignments_github_normalized_template_repo
  ON public.assignments (
    lower(
      CASE
        WHEN strpos(btrim(template_repo, ' '), '/') > 0 THEN
          btrim(split_part(btrim(template_repo, ' '), '/', 1), ' ')
          || '/'
          || btrim(substring(btrim(template_repo, ' ') FROM strpos(btrim(template_repo, ' '), '/') + 1), ' ')
        ELSE btrim(template_repo, ' ')
      END
    )
  )
  WHERE git_provider = 'github' AND template_repo IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_autograder_normalized_grader_repo
  ON public.autograder (
    lower(
      CASE
        WHEN strpos(btrim(grader_repo, ' '), '/') > 0 THEN
          btrim(split_part(btrim(grader_repo, ' '), '/', 1), ' ')
          || '/'
          || btrim(substring(btrim(grader_repo, ' ') FROM strpos(btrim(grader_repo, ' '), '/') + 1), ' ')
        ELSE btrim(grader_repo, ' ')
      END
    )
  )
  WHERE grader_repo IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_repositories_github_permission_sync_needed
  ON public.repositories (permission_sync_needed_at)
  WHERE git_provider = 'github' AND permission_sync_needed_at IS NOT NULL;
