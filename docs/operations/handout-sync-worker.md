# Handout Sync Worker Operations

Operational guide for deploying, validating, rolling out, monitoring, and rolling back the git-based `handout-sync-worker` Deployment (`supabase/functions/handout-sync-worker/main.ts`).

## Architecture

```text
queue_repository_syncs() ──pgmq.send──▶ handout_sync     ──▶ handout-sync-worker (k8s Deployment)
                                        handout_sync_dlq      deno + git >= 2.45, NOT edge-runtime
                                                              imports processEnvelope()

repository_seed_jobs    ──pgmq.send──▶ repository_seed  ──▶ the same Deployment, same job slots
                                        repository_seed_dlq   GitHub and Forgejo
```

- **Queues:** `handout_sync` and `handout_sync_dlq` (created in `20261222130000_handout_sync_queue_and_routing.sql`, exposed to Prometheus gauges in `20261222130100_handout_sync_queue_metrics.sql`).
- **Engine switch:** One deployment-wide `public.system_settings` row with `key = 'handout_sync_engine'`, value `{"engine": "rest" | "git", "shadow": boolean}` (default `{"engine": "rest", "shadow": false}`). `queue_repository_syncs()` reads it at enqueue time, so flipping it needs no deploy.
- **Queue decides the engine:** Messages on `async_calls` run the legacy REST path in `github-async-worker`; messages on `handout_sync` run `syncRepositoryToHandoutGit` in `handout-sync-worker` (3–5 GitHub REST calls + local bare-repo git operations on `/work`).
- **Forgejo repositories:** Handout syncs skip them before engine selection (`skipped_forgejo_count`). Repository seeds run on both GitHub and Forgejo; see [Repository seeding](#repository-seeding).
- **Per-job runtime defaults (Helm chart `handoutSyncWorker`):**
  - 2 replicas × 2 concurrent jobs (`HANDOUT_SYNC_CONCURRENCY=2`), 512 MiB request / 1 GiB limit, `/work` `emptyDir` `sizeLimit: 32Gi` (LRU template cache eviction at `workEvictPercent: 60`), `maxRepoKib: 2097152` (2 GiB). See [Disk sizing](#disk-sizing).
  - Visibility timeout `120s`, claim-checked heartbeat (`pgmq_public.set_vt_if_claimed`) every `45s`, hard job deadline `900s` (15 min), read cap `maxReadCount: 5` (then moves to `handout_sync_dlq`).
  - Graceful shutdown waits up to `shutdownGraceSeconds: 240` (`terminationGracePeriodSeconds: 300`), aborting remaining git children without archiving so messages redeliver after one VT and converge.
  - Non-root, read-only rootfs (`/work` and `/tmp` only), `automountServiceAccountToken: false`, restricted egress (`NetworkPolicy` with `clusterCIDRs` or `CiliumNetworkPolicy` with `toFQDNs`).

## Prerequisites & Pre-flight Checks

Before enabling `handoutSyncWorker.enabled: true` in a cluster:

1. **Image availability & CI gating:** Confirm the `handout-sync-worker` image tag exists in the target registry. `release-images.yml` pushes to GHCR; production overlays using Harbor must mirror the image and set `handoutSyncWorker.image.repository`. On staging, `deploy-staging` in `.github/workflows/release-images.yml` automatically gates on `build-handout-sync-worker` whenever `values-staging.yaml` enables `handoutSyncWorker` (while remaining non-blocking while disabled). `publish-chart` does the same for every shipped values file, and `preview.yml` builds the image when `values-preview.yaml` enables the worker.
2. **Egress policy:** Set real cluster pod/service CIDRs in `handoutSyncWorker.networkPolicy.clusterCIDRs`, or enable `handoutSyncWorker.networkPolicy.cilium.enabled: true` (add any extra public HTTPS hosts such as Sentry/Upstash to `cilium.extraFQDNs`).
3. **Secrets & Sentry `--allow-net`:** Confirm `handoutSyncWorker.secretSources.github` and `secretSources.sentry` point to the Secrets holding GitHub App credentials and Sentry DSN if they live outside `pawtograder-edge-functions`. Whenever `SENTRY_DSN` is supplied, also set `handoutSyncWorker.allowNet.sentry` (`host:443`, plus `networkPolicy.cilium.extraFQDNs` if Cilium FQDN policy is enabled) so Deno's `--allow-net` permits Sentry uploads.
4. **GitHub App permissions:** Verify via `GET /app/installations` that every student-repo installation has approved `contents: write`, `pull_requests: write`, and `workflows: write`, and every template-repo installation has approved at least `contents: read`.
5. **Post-deploy smoke checks:**
   - Run `NOTIFY pgrst;` after migrations apply.
   - Verify `/healthz` and [`/readyz`](#provider-readiness) return 200 and Prometheus scrapes `:9464/metrics`.
   - Confirm no Kubernetes service account token is mounted:
     ```bash
     kubectl exec deploy/pawtograder-handout-sync-worker -- \
       deno eval 'Deno.statSync("/var/run/secrets/kubernetes.io")'
     # Must fail with NotFound
     ```

## Repository seeding

When an instructor splits or merges groups, a repository seed copies a source repository's work into the new group's repository. Its messages have their own queue, `repository_seed`, and dead-letter queue, `repository_seed_dlq` (`20261231140000_repository_seeding_and_git_leases.sql`).

**Isolation from handout sync.** `handout_sync_engine` doesn't affect seeds, and nothing in this guide's handout-sync rollback reads or writes `repository_seed`: the replay block archives only `handout_sync` messages, and its last check excludes everything else. Keep it that way. A seed message moved to `async_calls` or archived by hand leaves its `repository_seed_jobs` row unfinished. The two queues do share the Deployment, so scaling the worker to `0` for a handout-sync cutover or rollback also pauses seeds. They wait in the queue and resume when it scales back up.

### Readiness gate

Seeding is off until `public.system_settings` has `group_repo_transitions_enabled` set to the JSON boolean `true`. The migration inserts `false`, and any other value counts as off. Turn it on only when all of these hold:

1. The worker is running with at least one replica, and [`/readyz`](#provider-readiness) returns 200.
2. The metrics function exports the four `pawtograder_repository_seed_*` gauges [below](#seed-queue-metrics).
3. On a deployment with Forgejo, the worker account is set up as described next, and it can list the members of each class's staff team.

```sql
UPDATE public.system_settings SET value = 'true'::jsonb, updated_at = now()
WHERE key = 'group_repo_transitions_enabled';
```

### Provider readiness

`/healthz` says that the poll loop turns. `/readyz`, on the same port, also says whether both queues can be read and whether GitHub and Forgejo accept the worker's credentials:

```json
{ "ok": true, "queue_active": true, "providers": { "github": "ready", "forgejo": "off" } }
```

It returns 200 when `ok` is true and 503 otherwise. `ok` needs `queue_active`, GitHub `ready`, and Forgejo `ready` or `off`.

| State          | Meaning                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `ready`        | The host accepted the credentials: `GET /app` as the GitHub App, `GET /user` as the worker's Forgejo account       |
| `off`          | `FORGEJO_URL` is not set                                                                                           |
| `unconfigured` | The worker has no credentials for the host                                                                         |
| `error`        | The host refused them or didn't answer within 10 seconds. The log has `provider check failed` with the HTTP status |

An answer is kept for a minute, or for 10 seconds while a host is not ready. `ready` doesn't prove access to a particular organization or repository. Don't use `/readyz` as a Kubernetes probe, because a restart repairs neither a credential nor an outage of the host.

To stop new seeds, set it back to `'false'::jsonb`. Messages already queued still run; scale the worker to `0` to stop those too. `maintenance.sh down` records the value and turns it off, and `up` restores it ([planned-maintenance.md](./planned-maintenance.md)).

### Forgejo account

With `forgejo.enabled`, the chart sets these on the worker:

| Variable                                                                       | Source                                                                        | Purpose                                                                                                |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `FORGEJO_URL`                                                                  | `forgejo` values                                                              | The instance's public URL, as stored in `git_accounts.instance_url`. The worker doesn't connect to it. |
| `FORGEJO_INTERNAL_URL`                                                         | the release's Forgejo Service, such as `http://pawtograder-forgejo-http:3000` | Where API requests and git remotes go. `--allow-net` and the egress policy allow this address only.    |
| `FORGEJO_WORKER_USERNAME`                                                      | `handoutSyncWorker.secretSources.forgejo`                                     | The account git runs as. The edge functions get it too, so they can ignore the worker's own pushes.    |
| `FORGEJO_WORKER_TOKEN`                                                         | the same Secret                                                               | That account's access token. Only the worker gets it, if the Secret isn't one the edge functions load. |
| `FORGEJO_WORKER_USE_ADMIN`, `FORGEJO_ADMIN_USERNAME`, `FORGEJO_ADMIN_PASSWORD` | `handoutSyncWorker.forgejo.useAdmin: true` and the Forgejo admin Secret       | Fallback when the account isn't set up. The password needs at least 12 characters.                     |

Set up the account once per Forgejo:

1. Create an ordinary account, not a site admin, and a token with the `write:repository`, `read:organization` and `read:user` scopes:
   ```bash
   kubectl exec deploy/pawtograder-forgejo -c forgejo -- forgejo admin user create \
     --username pawtograder-git-worker --random-password \
     --email git-worker@example.edu --must-change-password=false
   kubectl exec deploy/pawtograder-forgejo -c forgejo -- forgejo admin user generate-access-token \
     --username pawtograder-git-worker --token-name git-worker --scopes write:repository,read:organization,read:user --raw
   ```
2. Store both in a Secret of their own, with the keys `FORGEJO_WORKER_USERNAME` and `FORGEJO_WORKER_TOKEN`, and name it in `handoutSyncWorker.secretSources.forgejo`. Left empty, that value means the edge functions' Secret, whose every key the edge functions load. The chart doesn't create this Secret.
3. Restart the worker and the edge functions, then wait for a `forgejo-reconciler` pass (hourly). It creates a `pawtograder-git-worker` team in each class's org and puts the account in it. The team can write code and pull requests in every repository of the org and can't create repositories. Until the account is in the team, Forgejo answers 404 for the org's private repositories.

4. Let the account list the members of each class's staff team, as described next. Without this, every Forgejo seed is refused.

#### Access to team memberships

Before each push of a student's work, the worker lists everybody who can read the target repository, including the members of each team that has access to it. It compares their account ids with `git_accounts.remote_user_id`. A team's name doesn't show who is in it, so the worker never trusts a team it can't read. When Forgejo answers anything but a success for a team's members (401, 403, 404 or a server error), nothing is pushed, and the job's error names the team:

```text
The members of the Forgejo team <team> could not be verified, so nothing is pushed (…)
```

Every approved student needs a `git_accounts` row with a login and an account id, or nothing is pushed. The worker looks up an approved student who isn't a collaborator yet with `GET /users/<login>`, which needs the `read:user` scope. A token made without that scope has to be replaced. Forgejo answers 404 for a student whose profile is private, and the seed then waits until that student is a collaborator.

The job is tried again, up to 5 times, and is then dead-lettered.

Forgejo lists a team's members only to that team's members, the org's owners and site admins, and a token needs the `read:organization` scope for it. The `pawtograder-git-worker` team doesn't give the account access to the staff team's members. Choose one of these:

- Add the account to the `Owners` team of each class's org. It can then administer every repository and team in those orgs.
- Set `useAdmin`, which covers the whole instance.

Don't add the account to a staff team by hand: the next `forgejo-reconciler` pass removes everybody who isn't on the class's staff.

To check the setup, use the worker's token to list the staff team's members. Both requests must return 200:

```bash
curl -fsS -H "Authorization: token $FORGEJO_WORKER_TOKEN" "$FORGEJO_URL/api/v1/repos/<org>/<repo>/teams"
curl -fsS -H "Authorization: token $FORGEJO_WORKER_TOKEN" "$FORGEJO_URL/api/v1/teams/<staff team id>/members"
```

#### Checks at startup

The worker checks these settings when it starts:

- If neither key is set and `useAdmin` is off, it logs a warning and starts. GitHub work is unaffected, and each Forgejo seed fails with an error naming the variables.
- If only one of the two keys is set, or `useAdmin` is on with an admin password shorter than 12 characters, it exits. No GitHub work runs until the settings are fixed.
- If `FORGEJO_URL` is not HTTPS and `FORGEJO_INTERNAL_URL` is unset, it also exits, because the credentials would cross the network unencrypted. The chart sets `FORGEJO_INTERNAL_URL` for its own Forgejo. For any other Forgejo, use an HTTPS address.

`useAdmin` gives the worker a password that can change every repository and user on the instance, so use it only where that is acceptable.

### Disk sizing

A seed can hold its source and its target with full history, plus handout objects and pack scratch: 3 × `maxRepoKib` per job. The chart refuses to render unless

```text
concurrency × 3 × maxRepoKib <= workSizeLimit × (100 − workEvictPercent) %
```

The defaults need 2 × 3 × 2 GiB = 12 GiB, and 40% of `32Gi` is 12.8 GiB. At the same `maxRepoKib` and `workEvictPercent`, 4 jobs need `60Gi` and 8 need `120Gi`. The pod requests `/work` plus `/tmp` as `ephemeral-storage`, so each node needs that much free for every replica on it.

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

### Seed queue metrics

The `metrics` edge function exports four gauges for seeds. The same numbers appear in `pawtograder_queue_depth` and `pawtograder_queue_oldest_message_seconds` under `queue="repository_seed"` and `queue="repository_seed_dlq"`. Sizes count visible messages only, so a running or delayed seed isn't included.

| Metric                                           | Meaning                                            |
| ------------------------------------------------ | -------------------------------------------------- |
| `pawtograder_repository_seed_queue_size`         | Messages waiting in `repository_seed`              |
| `pawtograder_repository_seed_oldest_seconds`     | Age of the oldest message in `repository_seed`     |
| `pawtograder_repository_seed_dlq_queue_size`     | Messages in `repository_seed_dlq`                  |
| `pawtograder_repository_seed_dlq_oldest_seconds` | Age of the oldest message in `repository_seed_dlq` |

The chart's `PawtograderQueueOldestMessageAging` (critical, 20 minutes by default) already covers `repository_seed`. It excludes dead-letter queues, so add a rule for those. Suggested rules, which the chart doesn't ship:

```yaml
- alert: PawtograderRepositorySeedDLQ
  expr: max by (namespace) (pawtograder_repository_seed_dlq_queue_size) > 0
  for: 5m
  labels: { severity: warning }
  annotations:
    summary: A repository seed failed for good. Read its error in repository_seed_jobs.
- alert: PawtograderRepositorySeedAging
  expr: max by (namespace) (pawtograder_repository_seed_oldest_seconds) > 600
  for: 5m
  labels: { severity: warning }
  annotations:
    summary: Seeds have waited over 10 minutes. Check the worker's replicas and /healthz.
```

To see why a seed failed:

```sql
SELECT id, git_provider, status, attempts, error, updated_at
FROM public.repository_seed_jobs WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 20;
```

### Error classification quick reference

- **Org-level retry (pauses org circuit via `requeueWithDelay`):** `network`, `auth_failed` (GitHub 401/403 — check installation permissions/revocation), `remote_repo_not_found`.
- **Per-job redelivery (does not pause org; bounded by `maxReadCount: 5` → DLQ):** `deadline_exceeded`, `disk_full` (evicts template cache), `lease_rejected`, `reset_check_mismatch`, `branch_moved_before_pr`, `output_cap_exceeded`, `output_incomplete`, `spawn_failed`, `git_failed`, `timeout`. The REST sync on the `async_calls` queues also reports `lease_rejected` (the sync branch could not be reset with a compare-and-swap, so it was left alone) and `branch_moved_before_pr`; those queues allow 10 reads.
- **Terminal (`TerminalSyncError` → recorded on repo without pausing org):** `handout_revision_missing`, `handout_base_missing`, `file_too_large` (`GH001`), `student_repo_has_no_main` (the student repo's default branch, whatever its name, is unknown or missing), `non_utf8_path`, `repo_too_large`, `template_is_solution_repo`, `invalid_sync_input`.
- **Liveness fencing:** If a job does not settle after its 15m deadline, the worker fences its DB client, stops its heartbeat, and holds the concurrency slot until it exits. If all slots on a pod become fenced, `/healthz` fails so Kubernetes replaces the pod.

## Running the worker locally

`npm run worker:git` runs `handout-sync-worker/main.ts` under Deno against the Supabase in `.env.local`, with `/work` in a temporary directory. It takes whatever is queued there, including rows a test left behind. It needs Deno and git 2.43 or later. Without them, `npm run worker:git -- --start` builds and runs the production image instead, and `-- --stop` removes it. The `e2e-shard` job in `deploy.yml` uses `--start`, and the Forgejo/Coder lane runs the same image as its `git-worker` service.
