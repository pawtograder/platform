# Handout Sync Worker Operations

Operational guide for deploying, validating, rolling out, monitoring, and rolling back the git-based `handout-sync-worker` Deployment (`supabase/functions/handout-sync-worker/main.ts`).

## Architecture

```text
queue_repository_syncs() ──pgmq.send──▶ handout_sync     ──▶ handout-sync-worker (k8s Deployment)
                                        handout_sync_dlq      deno + git >= 2.45, NOT edge-runtime
                                                              imports processEnvelope()
```

- **Queues:** `handout_sync` and `handout_sync_dlq` (created in `20261222130000_handout_sync_queue_and_routing.sql`, exposed to Prometheus gauges in `20261222130100_handout_sync_queue_metrics.sql`).
- **Engine switch:** One deployment-wide `public.system_settings` row with `key = 'handout_sync_engine'`, value `{"engine": "rest" | "git", "shadow": boolean}` (default `{"engine": "rest", "shadow": false}`). `queue_repository_syncs()` reads it at enqueue time, so flipping it needs no deploy.
- **Queue decides the engine:** Messages on `async_calls` run the legacy REST path in `github-async-worker`; messages on `handout_sync` run `syncRepositoryToHandoutGit` in `handout-sync-worker` (3–5 GitHub REST calls + local bare-repo git operations on `/work`).
- **Forgejo repositories:** Skipped before engine selection (`skipped_forgejo_count`); the git worker speaks GitHub only.
- **Per-job runtime defaults (Helm chart `handoutSyncWorker`):**
  - 2 replicas × 2 concurrent jobs (`HANDOUT_SYNC_CONCURRENCY=2`), 512 MiB request / 1 GiB limit, `/work` `emptyDir` `sizeLimit: 20Gi` (LRU template cache eviction at `workEvictPercent: 60`), `maxRepoKib: 2097152` (2 GiB).
  - Visibility timeout `120s`, claim-checked heartbeat (`pgmq_public.set_vt_if_claimed`) every `45s`, hard job deadline `900s` (15 min), read cap `maxReadCount: 5` (then moves to `handout_sync_dlq`).
  - Graceful shutdown waits up to `shutdownGraceSeconds: 240` (`terminationGracePeriodSeconds: 300`), aborting remaining git children without archiving so messages redeliver after one VT and converge.
  - Non-root, read-only rootfs (`/work` and `/tmp` only), `automountServiceAccountToken: false`, restricted egress (`NetworkPolicy` with `clusterCIDRs` or `CiliumNetworkPolicy` with `toFQDNs`).

## Prerequisites & Pre-flight Checks

Before enabling `handoutSyncWorker.enabled: true` in a cluster:

1. **Image availability & CI gating:** Confirm the `handout-sync-worker` image tag exists in the target registry. `release-images.yml` pushes to GHCR; production overlays using Harbor must mirror the image and set `handoutSyncWorker.image.repository`. When flipping `handoutSyncWorker.enabled: true` in `values-staging.yaml`, also add `build-handout-sync-worker` to `deploy-staging.needs` in `.github/workflows/release-images.yml` so subsequent commits cannot roll out an unavailable worker tag.
2. **Egress policy:** Set real cluster pod/service CIDRs in `handoutSyncWorker.networkPolicy.clusterCIDRs`, or enable `handoutSyncWorker.networkPolicy.cilium.enabled: true` (add any extra public HTTPS hosts such as Sentry/Upstash to `cilium.extraFQDNs`).
3. **Secrets & Sentry `--allow-net`:** Confirm `handoutSyncWorker.secretSources.github` and `secretSources.sentry` point to the Secrets holding GitHub App credentials and Sentry DSN if they live outside `pawtograder-edge-functions`. Whenever `SENTRY_DSN` is supplied, also set `handoutSyncWorker.allowNet.sentry` (`host:443`, plus `networkPolicy.cilium.extraFQDNs` if Cilium FQDN policy is enabled) so Deno's `--allow-net` permits Sentry uploads.
4. **GitHub App permissions:** Verify via `GET /app/installations` that every student-repo installation has approved `contents: write`, `pull_requests: write`, and `workflows: write`, and every template-repo installation has approved at least `contents: read`.
5. **Post-deploy smoke checks:**
   - Run `NOTIFY pgrst;` after migrations apply.
   - Verify `/healthz` returns 200 and Prometheus scrapes `:9464/metrics`.
   - Confirm no Kubernetes service account token is mounted:
     ```bash
     kubectl exec deploy/pawtograder-handout-sync-worker -- \
       deno eval 'Deno.statSync("/var/run/secrets/kubernetes.io")'
     # Must fail with NotFound
     ```

## Rollout Procedure

### 1. Shadow mode (no git pushes)

Enable the Deployment (`handoutSyncWorker.enabled: true`, `replicas: 2`) and turn on shadow mode while keeping REST authoritative:

```sql
UPDATE public.system_settings
SET value = '{"engine": "rest", "shadow": true}'::jsonb
WHERE key = 'handout_sync_engine';
```

In shadow mode, `queue_repository_syncs()` sends the real job to `async_calls` and a tagged shadow copy to `handout_sync`. The worker plans through tree-building without pushing and records `{ predicted_tree, unresolved }` in `public.handout_sync_shadow_results`.

Verify before cutover:

- Every processed shadow message in `pgmq.a_handout_sync` has a matching `handout_sync_shadow_results` row with `error IS NULL`.
- Matched comparisons (same `from_sha` and `synced_repo_sha` baseline as the REST push) match the pushed tree except for expected `git merge-file` vs `jsdiff` conflict-handling or rename differences.
- On staging, validate a large-binary handout replay, a bulk release (~250 repos), Bot commit attribution (`author.type == committer.type == "Bot"`), no spurious submissions on sync push, pod-kill recovery within 2 min, and `template_is_solution_repo` refusal.

### 2. Cutover to `git`

Because dedupe is per revision, an older REST job still in `async_calls` could overwrite a newer git job's sync state if both queues drain concurrently. Always drain `async_calls` first:

1. Scale the worker to `0` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=0`).
2. Switch routing to git (new syncs now queue in `handout_sync`):
   ```sql
   UPDATE public.system_settings
   SET value = '{"engine": "git", "shadow": false}'::jsonb
   WHERE key = 'handout_sync_engine';
   ```
3. Wait until `async_calls` and `async_calls_low_priority` hold **zero** `sync_repo_to_handout` messages (pending or in flight, ignoring `vt`):
   ```sql
   SELECT 'async_calls' AS queue, count(*) FROM pgmq.q_async_calls
     WHERE message->>'method' = 'sync_repo_to_handout'
   UNION ALL
   SELECT 'async_calls_low_priority', count(*) FROM pgmq.q_async_calls_low_priority
     WHERE message->>'method' = 'sync_repo_to_handout';
   ```
4. Scale the worker back to `2` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=2`).

> **Important:** Outside the brief drain window above, never leave `engine: "git"` active with `replicas: 0`. Syncs will queue indefinitely and assignment deletion can refuse (`55006`) while a stale marker matches a queued `handout_sync` message.

### 3. Rollback to `rest`

Planned rollback keeps the same strict engine separation so REST and git never execute syncs concurrently for the same repository:

1. Pause/quiesce new handout sync triggers (or wait for a quiet window) and let `pgmq.q_handout_sync` drain completely to `0` while `handout-sync-worker` finishes all in-flight jobs:
   ```sql
   SELECT count(*) FROM pgmq.q_handout_sync
     WHERE message->>'method' = 'sync_repo_to_handout'
       AND message->'shadow' IS DISTINCT FROM 'true'::jsonb;
   ```
2. Scale the worker to `0` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=0`).
3. Switch routing back to REST:
   ```sql
   UPDATE public.system_settings
   SET value = '{"engine": "rest", "shadow": false}'::jsonb
   WHERE key = 'handout_sync_engine';
   ```

For an emergency rollback when the worker is broken:

1. Scale `handout-sync-worker` to `0` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=0`) and wait until every worker pod has terminated (shutdown drain can take up to 240s, so confirm `kubectl get pods -l app.kubernetes.io/component=handout-sync-worker` shows zero pods before allowing REST retries to run concurrently with an exiting git job).
2. Switch `engine` to `"rest"` (`{"engine": "rest", "shadow": false}`).
3. Before clearing any unprocessed non-shadow messages in `pgmq.q_handout_sync`, mark only non-superseded, unsynced repositories retryable while preserving any existing terminal block reason (clearing the queue alone leaves `desired_handout_sha = latest_template_sha` with `sync_blocked_at IS NULL`, which causes non-forced syncs to skip them):
   ```sql
   WITH queued AS (
     SELECT DISTINCT
       (message->'args'->>'repository_id')::bigint AS repo_id,
       message->'args'->>'to_sha' AS to_sha
     FROM pgmq.q_handout_sync
     WHERE message->>'method' = 'sync_repo_to_handout'
       AND message->'shadow' IS DISTINCT FROM 'true'::jsonb
       AND (message->'args'->>'repository_id') ~ '^[0-9]{1,18}$'
       AND message->'args'->>'to_sha' IS NOT NULL
   )
   UPDATE public.repositories r
   SET sync_blocked_at = coalesce(r.sync_blocked_at, now()),
       sync_block_reason = coalesce(
         r.sync_block_reason,
         'Emergency rollback from git handout-sync worker; retry via REST'
       )
   FROM queued q
   WHERE r.id = q.repo_id
     AND r.desired_handout_sha = q.to_sha
     AND r.synced_handout_sha IS DISTINCT FROM q.to_sha;
   ```
4. Purge or archive the remaining `pgmq.q_handout_sync` messages, then trigger a handout sync (or call `queue_repository_syncs` with `p_force => true`) so REST picks up every affected repository.

## Monitoring, Alerts & Triage

Metrics are exposed by the worker at `:9464/metrics` and queue gauges by the `metrics` edge function.

| Alert                                | Severity | Condition                                                                                                        | First Triage                                                                                                                                                                                                |
| ------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PawtograderHandoutSyncQueueAging`   | warning  | `pawtograder_queue_oldest_message_seconds{queue="handout_sync"} > 1800` for 10m while drain rate `< 0.5 msg/min` | Usually one oversized/slow repo hitting the 900s deadline across retries (~85m total before DLQ). Check worker logs for `deadline_exceeded` and verify Deployment ready replicas.                           |
| `PawtograderHandoutSyncQueueAging`   | critical | `> 5400s` for 4m while drain rate `< 0.5 msg/min`                                                                | Longer than any single message can retry before DLQ — worker is stopped, crash-looping, or `engine: "git"` was set with `replicas: 0`. Check pod status and `/healthz`.                                     |
| `PawtograderHandoutSyncDLQGrowing`   | warning  | `delta(pawtograder_queue_depth{queue="handout_sync_dlq"}[1h:5m]) > 3` for 5m                                     | Inspect `SELECT msg_id, read_ct, enqueued_at, message FROM pgmq.q_handout_sync_dlq ORDER BY msg_id DESC LIMIT 20;` — each row records the last error.                                                       |
| `PawtograderHandoutSyncWorkDiskHigh` | warning  | `pawtograder_handout_sync_work_bytes / pawtograder_handout_sync_work_limit_bytes > 0.85` for 10m                 | LRU cache eviction triggers at 60%, so sustained >85% means active job scratch is oversized (a repo slipped past `maxRepoKib`). Identify the pod/repo from logs; at 100% kubelet evicts and jobs redeliver. |

### Error classification quick reference

- **Org-level retry (pauses org circuit via `requeueWithDelay`):** `network`, `auth_failed` (GitHub 401/403 — check installation permissions/revocation), `remote_repo_not_found`.
- **Per-job redelivery (does not pause org; bounded by `maxReadCount: 5` → DLQ):** `deadline_exceeded`, `disk_full` (evicts template cache), `lease_rejected`, `reset_check_mismatch`, `branch_moved_before_pr`, `output_cap_exceeded`, `output_incomplete`, `spawn_failed`, `git_failed`, `timeout`.
- **Terminal (`TerminalSyncError` → recorded on repo without pausing org):** `handout_revision_missing`, `handout_base_missing`, `file_too_large` (`GH001`), `student_repo_has_no_main`, `non_utf8_path`, `repo_too_large`, `template_is_solution_repo`, `invalid_sync_input`.
- **Liveness fencing:** If a job does not settle after its 15m deadline, the worker fences its DB client, stops its heartbeat, and holds the concurrency slot until it exits. If all slots on a pod become fenced, `/healthz` fails so Kubernetes replaces the pod.
