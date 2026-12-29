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

1. **Image availability & CI gating:** Confirm the `handout-sync-worker` image tag exists in the target registry. `release-images.yml` pushes to GHCR; production overlays using Harbor must mirror the image and set `handoutSyncWorker.image.repository`. On staging, `deploy-staging` in `.github/workflows/release-images.yml` automatically gates on `build-handout-sync-worker` whenever `values-staging.yaml` enables `handoutSyncWorker` (while remaining non-blocking while disabled).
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
- Because a failed shadow enqueue logs a Postgres `WARNING` without creating a `pgmq.a_handout_sync` row, also confirm zero shadow-enqueue warnings in Postgres logs and verify the count of `handout_sync_shadow_results` rows matches the count of REST `sync_repo_to_handout` jobs processed during the shadow window (accounting for skipped Forgejo and `fork_merge_upstream` repos).
- Matched comparisons (same `from_sha` and `synced_repo_sha` baseline as the REST push) match the pushed tree except for expected `git merge-file` vs `jsdiff` conflict-handling or rename differences.
- On staging, validate a large-binary handout replay, a bulk release (~250 repos), Bot commit attribution (`author.type == committer.type == "Bot"`), no spurious submissions on sync push, pod-kill recovery within 2 min, and `template_is_solution_repo` refusal.

### 2. Cutover to `git`

Because dedupe is per revision, an older REST job still in `async_calls` could overwrite a newer git job's sync state if both queues drain concurrently. `queue_repository_syncs()` acquires a `FOR SHARE` row lock on `public.system_settings (key = 'handout_sync_engine')`, so the `UPDATE` below waits for every open REST enqueue transaction to commit or roll back before returning — guaranteeing no uncommitted REST enqueues can materialize after the zero-depth check:

1. Scale the worker to `0` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=0`) and wait until zero worker pods are running.
2. Switch routing to git (blocks until every open REST `queue_repository_syncs()` transaction finishes; all subsequent syncs queue in `handout_sync`):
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

Helm rollbacks do not change this routing. Rolling the release back to one without the worker while routing is `git` strands queued syncs, so do this section first; see [rollback.md](./rollback.md#before-any-rollback-handout-sync-routed-to-git).

Planned rollback keeps strict engine separation using the same `FOR SHARE` lock guarantee so REST and git never mutate the same repository concurrently:

1. Pause/quiesce new handout sync triggers (or pick a quiet window) and wait for `pgmq.q_handout_sync` to drain to `0`:
   ```sql
   SELECT count(*) FROM pgmq.q_handout_sync
     WHERE message->>'method' = 'sync_repo_to_handout'
       AND message->'shadow' IS DISTINCT FROM 'true'::jsonb;
   ```
2. Scale the worker to `0` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=0`) and wait until zero worker pods remain.
3. Switch routing back to REST (waits for any in-flight `queue_repository_syncs()` transaction that read `"git"` to commit before returning):
   ```sql
   UPDATE public.system_settings
   SET value = '{"engine": "rest", "shadow": false}'::jsonb
   WHERE key = 'handout_sync_engine';
   ```
4. Re-check `pgmq.q_handout_sync` once after the `UPDATE` commits. If any straggler messages landed in the brief gap between step 1 and step 3, replay them onto `async_calls` with the atomic replay block below.

For an emergency rollback when the worker is broken (leaving unprocessed `handout_sync` messages that would otherwise block even forced REST enqueues via cross-queue dedupe and strand advanced `desired_handout_sha` rows):

1. Scale `handout-sync-worker` to `0` (`kubectl scale deploy/pawtograder-handout-sync-worker --replicas=0`) and wait until every worker pod has terminated (shutdown drain can take up to 240s; confirm `kubectl get pods -l app.kubernetes.io/component=handout-sync-worker` shows zero pods before allowing REST to process those repositories).
2. Switch `engine` to `"rest"` (`{"engine": "rest", "shadow": false}`) so `FOR SHARE` flushes any in-flight `"git"` enqueues and all new syncs go to `async_calls`.
3. Atomically archive stale/shadow messages and **replay** every non-superseded, unsynced `handout_sync` message onto `async_calls` (lifting the cross-queue dedupe block and marking affected repos retryable via `sync_blocked_at`; REST reconciles any PR/commit that already reached GitHub before the worker stopped and delivers anything undelivered):

   ```sql
   DO $$
   DECLARE
     v_msg record;
     v_repo_id bigint;
     v_to_sha text;
     v_still_needed boolean;
     v_already_on_rest boolean;
   BEGIN
     FOR v_msg IN
       SELECT msg_id, message
       FROM pgmq.q_handout_sync
       FOR UPDATE
     LOOP
       IF v_msg.message->>'method' = 'sync_repo_to_handout'
          AND v_msg.message->'shadow' IS DISTINCT FROM 'true'::jsonb
          AND (v_msg.message->'args'->>'repository_id') ~ '^[0-9]{1,18}$'
          AND v_msg.message->'args'->>'to_sha' IS NOT NULL THEN
         v_repo_id := (v_msg.message->'args'->>'repository_id')::bigint;
         v_to_sha := v_msg.message->'args'->>'to_sha';

         SELECT EXISTS (
           SELECT 1 FROM public.repositories r
           WHERE r.id = v_repo_id
             AND r.desired_handout_sha = v_to_sha
             AND r.synced_handout_sha IS DISTINCT FROM v_to_sha
         ) INTO v_still_needed;

         IF v_still_needed THEN
           UPDATE public.repositories r
           SET sync_blocked_at = coalesce(r.sync_blocked_at, now()),
               sync_block_reason = coalesce(
                 r.sync_block_reason,
                 'Replayed onto async_calls during emergency rollback from git handout-sync worker'
               )
           WHERE r.id = v_repo_id
             AND r.desired_handout_sha = v_to_sha
             AND r.synced_handout_sha IS DISTINCT FROM v_to_sha;

           SELECT EXISTS (
             SELECT 1 FROM pgmq.q_async_calls q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = v_repo_id::text
               AND q.message->'args'->>'to_sha' = v_to_sha
           ) INTO v_already_on_rest;

           IF NOT v_already_on_rest THEN
             PERFORM pgmq.send('async_calls', v_msg.message - 'shadow' - 'retry_count', 0);
           END IF;
         END IF;
       END IF;

       PERFORM pgmq.archive('handout_sync', v_msg.msg_id);
     END LOOP;
   END $$;
   ```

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
