# ADR 2: Generalizing `handout-sync-worker` for Forgejo, repo seeding, and rollout

Status: accepted (rev 6 — signed off after GPT-6.3-Astra rev 5 review), December 2026.
Part of the Issue #1278 design series:

- **ADR 1:** [`group-repo-transitions-semantics.md`](./group-repo-transitions-semantics.md)
- **ADR 2 (this document):** Git worker finalization for Forgejo, repo seeding, and rollout
- **ADR 3:** [`assignment-group-archival-and-lineage.md`](./assignment-group-archival-and-lineage.md)
- **ADR 4:** [`group-split-grading-continuity.md`](./group-split-grading-continuity.md)
- **ADR 5:** [`manage-groups-split-merge-ux.md`](./manage-groups-split-merge-ux.md)

## Context

`handout-sync-worker` (`supabase/functions/handout-sync-worker/main.ts`) is a hardened Kubernetes
Deployment (`deno` + `git >= 2.45`, read-only rootfs, no ServiceAccount token, allowlisted
`secretKeyRef`, strict Deno `--allow-net`, and dedicated egress NetworkPolicy). It talks to
PostgreSQL exclusively through PostgREST (`handout-sync-worker.yaml:336-338`) and its Dockerfile
packages only `_shared/`, `github-async-worker/`, and `handout-sync-worker/` (`Dockerfile:104-126`).

Six gaps must be addressed cleanly to serve Forgejo, power Issue #1278 repo seeding, and roll out
safely:

1. **Queue isolation:** `docs/operations/handout-sync-worker.md:121-165`'s emergency rollback replays
   only `sync_repo_to_handout` and then archives _every_ message on `handout_sync`. Sharing that
   queue would silently discard seed jobs during a handout-sync rollback.
2. **Deferred provisioning & lost-wakeup races:** Forgejo creates `repositories` rows lazily in
   `forgejo-reconciler`, unreleased assignments defer creation, and unlinked GitHub users have no
   row. A naive trigger wakeup can race an uncommitted publish transaction and leave jobs stranded.
3. **Cross-worker repo serialization:** Because the worker uses PostgREST (not a persistent DB
   connection), a transaction-scoped PostgreSQL advisory lock cannot span git execution—and handout
   syncs can run concurrently on `async_calls` (REST), `handout_sync` (git), `fork_merge_upstream`,
   or webhook handlers.
4. **Forgejo identity vs transport & credential isolation:** `ForgejoWrapper.ts` uses `FORGEJO_URL`
   for both HTTP requests (`:40, :388`) and `git_accounts.instance_url` identity (`reconcile.ts:39-69`).
   Meanwhile `mintRepoToken()`/`revokeRepoToken()` (`ForgejoWrapper.ts:134-230`) share Coder's token
   namespace and use timestamp-range revocation, so calling them in a worker `finally` block would
   revoke active Coder workspace tokens.
5. **Default branch, fetch depth, redaction, & disk budget:** `runGit.ts` hardcodes `github.com`,
   `https`, `main` (`validate.ts:24-27`), and depth-1 fetches (`engine.ts:847-850`); `redact.ts:81`
   skips secrets `< 8` chars; and `handout-sync-worker.yaml:126-144`'s 2× `maxRepoKib` disk budget
   does not cover source + target + handout/pack headroom.
6. **Rollout, preview images, metrics, & CI:** `.github/workflows/preview.yml:924-960,1295-1298`
   does not build/publish the worker image; `supabase/functions/metrics/index.ts:188-211,240-241`
   hardcodes queue names; `maintenance.sh:100` omits `q_handout_sync`; and CI E2E runs in
   `deploy.yml` `e2e-shard` and `tests/e2e/forgejo-coder/run-e2e.sh`.

## Decision

### 1. Dedicated `repository_seed` pgmq queue & metrics

Create dedicated pgmq queues `repository_seed` and `repository_seed_dlq`, polled by the same
`handout-sync-worker` Deployment alongside `handout_sync` (sharing the concurrency semaphore,
`set_vt_if_claimed` 45s heartbeat, graceful shutdown, and metrics):

- Claim-checked `service_role` RPCs:
  - `pgmq_public.seed_worker_ack(p_msg_id, p_read_ct)`
  - `pgmq_public.seed_worker_requeue(p_msg_id, p_read_ct, p_message, p_delay)`
  - `pgmq_public.seed_worker_dead_letter(p_msg_id, p_read_ct, p_message, p_error)` (atomically
    DLQs, archives, and sets `repository_seed_jobs.status = 'failed'`, `error = p_error`).
- Expose `repository_seed_queue_size`, `repository_seed_dlq_queue_size`,
  `repository_seed_oldest_seconds`, and `repository_seed_dlq_oldest_seconds` in **both**
  `public.get_async_queue_sizes()` AND `supabase/functions/metrics/index.ts:188-241` (updating the
  explicit queue enumeration there!).
- Update `charts/pawtograder/scripts/maintenance.sh:100` (`DRAIN_QUEUES`) to include both
  `q_handout_sync` and `q_repository_seed`.
- **Keep global `system_settings.handout_sync_engine` decoupled:** Do **not** mutate
  `handout_sync_engine` inside a schema migration. Seed jobs always use `repository_seed` when the
  worker is enabled, while handout-sync engine cutover continues to follow
  `docs/operations/handout-sync-worker.md`.

### 2. Durable `public.repository_seed_jobs` schema & race-free wakeup protocol

Create `public.repository_seed_jobs`:

- **Identity & approved recipients (all `ON DELETE NO ACTION` per `AGENTS.md:179-185`):**
  - `id bigint PK`, `class_id bigint NOT NULL`, `assignment_id bigint NOT NULL`,
    `transition_id bigint NOT NULL REFERENCES assignment_group_transitions(id) ON DELETE NO ACTION`,
    `git_provider text NOT NULL CHECK (git_provider IN ('github', 'forgejo'))`.
  - `source_repository_id bigint NOT NULL REFERENCES repositories(id) ON DELETE NO ACTION`.
  - `target_repository_id bigint NULL REFERENCES repositories(id) ON DELETE NO ACTION`.
  - `target_group_id bigint NULL REFERENCES assignment_groups(id) ON DELETE NO ACTION`,
    `target_profile_id uuid NULL REFERENCES profiles(id) ON DELETE NO ACTION`, with CHECK
    `num_nonnulls(target_group_id, target_profile_id) = 1`.
  - **`approved_recipient_profile_ids uuid[] NOT NULL`** (sorted active roster authorized to
    receive the source code; revalidated before git mutation, PR reconciliation, dispatch, and
    activation—ADR 1).
- **Immutable transfer plan & state:**
  - `mode text NOT NULL CHECK (mode IN ('seed_main', 'import_branch'))`
  - `import_mode text NOT NULL DEFAULT 'merge_base' CHECK (import_mode IN ('merge_base', 'orphan_branch'))`
  - `target_branch text NULL`, `source_default_branch text NULL`, `target_default_branch text NULL`
  - `source_submission_id bigint NULL REFERENCES submissions(id) ON DELETE NO ACTION`
  - `source_sha text NULL`, `source_handout_sha text NULL`, `effective_handout_sha text NULL`
  - `expected_target_sha text NULL`, `planned_result_sha text NULL`, `planned_tree_sha text NULL`
  - `backup_branch text NULL`, `result_sha text NULL`, `pr_number integer NULL`, `pr_url text NULL`
  - `seed_ordered_at timestamptz NULL`, `created_at timestamptz NOT NULL DEFAULT now()`,
    `updated_at timestamptz NOT NULL DEFAULT now()`, `completed_at timestamptz NULL`
  - `status text NOT NULL CHECK (status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'completed', 'skipped_unchanged', 'pr_opened', 'pr_merged_modified', 'target_diverged', 'handout_conflict', 'cancelled', 'failed'))`
  - `error text NULL`, `warning text NULL`, `attempts integer NOT NULL DEFAULT 0`
- **Grading dispatch state (ADR 4):**
  - `trigger_submission boolean NOT NULL DEFAULT false`
  - `triggered_by_user_id uuid NULL`, `triggered_by_profile_id uuid NULL REFERENCES profiles(id) ON DELETE NO ACTION`
  - `submission_dispatch_status text NOT NULL DEFAULT 'not_requested' CHECK (submission_dispatch_status IN ('not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed'))`
  - `dispatch_generation integer NOT NULL DEFAULT 0`, `reserved_at timestamptz NULL`,
    `dispatched_at timestamptz NULL`, `claimed_run_id bigint NULL`,
    `claimed_run_attempt integer NULL`,
    `resulting_submission_id bigint NULL REFERENCES submissions(id) ON DELETE NO ACTION`,
    `submission_dispatch_error text NULL`
- **Uniqueness & RLS (separate partial unique indexes avoiding PostgreSQL NULL duplication):**
  - For `seed_main` (at most one active split seed per target):
    - `UNIQUE INDEX uq_active_seed_main_group ON public.repository_seed_jobs (assignment_id, target_group_id) WHERE mode = 'seed_main' AND target_group_id IS NOT NULL AND status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')`
    - `UNIQUE INDEX uq_active_seed_main_profile ON public.repository_seed_jobs (assignment_id, target_profile_id) WHERE mode = 'seed_main' AND target_profile_id IS NOT NULL AND status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')`
  - For `import_branch` (allows multiple concurrent imports into the same merged group, one per
    source repo, with deterministic `target_branch` assigned at publish):
    - `UNIQUE INDEX uq_active_import_group_source ON public.repository_seed_jobs (assignment_id, target_group_id, source_repository_id) WHERE mode = 'import_branch' AND target_group_id IS NOT NULL AND status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')`
  - RLS: readable by class staff (`authorizeforclassgrader(class_id)`) **and** platform admins
    (`EXISTS (SELECT 1 FROM public.user_privileges WHERE user_id = auth.uid() AND role = 'admin')`);
    writable only by `service_role` and `SECURITY DEFINER` RPCs (instructor/admin-only for retries).

**Race-free target wakeup & supersession (eliminating lost wakeups):**

1. **Shared target advisory lock:** Both `publish_assignment_group_transitions` (when inserting a
   seed job and deciding `pending` vs `waiting_for_repo` vs `waiting_for_target`) and the
   `AFTER INSERT OR UPDATE OF is_github_ready ON public.repositories` trigger acquire
   `pg_advisory_xact_lock(hashtextextended('seed_target:' || assignment_id || ':' || git_provider || ':' || coalesce('g:' || assignment_group_id, 'p:' || profile_id), 0))`.
   This serializes concurrent provisioning against publish so a readiness flip can never run unseen
   between publish's check and commit!
2. **Trigger transitions (conditional, deduplicated, readiness-gated):**
   - On `repositories` INSERT with `is_github_ready = false` (e.g., Forgejo reservation row): bind
     `target_repository_id = NEW.id` and update `waiting_for_target → waiting_for_repo` (do NOT
     enqueue yet).
   - On `repositories` INSERT/UPDATE with `is_github_ready = true`: only if `system_settings` key
     `'group_repo_transitions_enabled'` is `true`, atomically
     `UPDATE repository_seed_jobs SET target_repository_id = COALESCE(target_repository_id, NEW.id), status = 'pending' WHERE ... AND status IN ('waiting_for_target', 'waiting_for_repo') RETURNING id`,
     and enqueue onto `repository_seed` **only** for the returned IDs (guaranteeing at most one
     enqueue per readiness transition!).
3. **Dedicated 5-minute `pg_cron` repair sweep (`seed_repair_sweep`):** Do **not** piggyback on
   15-minute `github-repo-reconciler` or hourly `forgejo-reconciler`. Schedule a dedicated 5-minute
   `pg_cron` sweep (also gated on `group_repo_transitions_enabled = true`) that wakes any stranded
   `waiting_for_target`/`waiting_for_repo` job whose target repo is already ready, reconciles any
   `pr_opened` job whose GitHub PR webhook was missed, and marks stale abandoned dispatch
   reservations recoverable (ADR 4).
4. **Source readiness:** Gate source solely on `source.repository IS NOT NULL` (and `ls-remote`
   reachability), never on Forgejo's member-grant-dependent `is_github_ready`.
5. **Transaction-level membership serialization, collaborator lock, & supersession (closes uncommitted-membership & delayed-grant windows!):**
   - **Common transaction-level lock shared by lease acquisition AND ALL membership mutations:**
     - `acquire_repository_git_lease()` acquires the target group row lock (`SELECT ... FROM public.assignment_groups WHERE id = target_group_id FOR UPDATE`, or `pg_advisory_xact_lock(hashtextextended('seed_target:' || ..., 0))` for solo targets) **inside the same transaction** that inserts/updates `repository_git_leases` AND validates `approved_recipient_profile_ids` against live `assignment_groups_members`!
     - A **`BEFORE INSERT OR UPDATE OR DELETE` trigger on `public.assignment_groups_members`**
       (covering ALL writers, including direct instructor table inserts permitted by
       `20250520175719:32-37`!) acquires the same group/solo lock and rejects with a retryable
       conflict (`seed_in_progress`) whenever an active `repository_git_leases` row with
       `operation = 'seed_repo_from_source'` exists for that target repository! Because both sides
       serialize on the same row/advisory lock, an uncommitted membership change can never race
       lease acquisition!
   - When no live seed lease is held and a membership change or archival alters a target's roster,
     automatically mark any `pending | waiting_for_target | waiting_for_repo | pr_opened` seed job
     whose `approved_recipient_profile_ids` no longer matches active membership as
     `status = 'cancelled'` (`error = 'target_membership_changed'`).
   - **Serialize ALL collaborator writers across GitHub and Forgejo against `repository_git_leases`:**
     - Inside the worker, while holding the `repository_git_leases` row and **before** pushing any
       source code, execute an authoritative remote collaborator confirmation on the target repo
       (failing closed if the GitHub staff team lookup fails at `GitHubWrapper.ts:4470-4503` so
       unapproved collaborators can never survive!).
     - Require **every** collaborator writer—`sync_repo_permissions`, `create_repo`
       (`github-async-worker/index.ts:1900-1907`), `github-user-sync/index.ts:674-695`,
       `assignment-create-all-repos/index.ts:483-505,555-581`,
       `autograder-create-repos-for-student/index.ts:932-942`, and
       `forgejo-reconciler/reconcile.ts:321-338`—to acquire a short-lived `repository_git_leases`
       lease (or defer/requeue when a `seed_repo_from_source` lease is active) and re-read
       authoritative live memberships from PostgreSQL under that lease before applying grants!
6. **Terminal ack rule:** Ack the `repository_seed` message only when BOTH git transfer and (if
   requested) grading dispatch reach a durable non-running state (`completed`, `skipped_unchanged`,
   `pr_opened`, `target_diverged`, `handout_conflict`, `cancelled`, `failed`, or
   `submission_dispatch_status IN ('dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed')`).

### 3. Durable cross-worker repository serialization (`public.repository_git_leases`)

Because `handout-sync-worker` connects via PostgREST (so transaction-scoped advisory locks cannot
span git operations) and handout syncs run across REST (`async_calls`), git (`handout_sync`),
`fork_merge_upstream`, and webhooks:

- Create `public.repository_git_leases (repository_id bigint PK REFERENCES repositories(id) ON DELETE NO ACTION, owner_token uuid NOT NULL, operation text NOT NULL, leased_until timestamptz NOT NULL, acquired_at timestamptz NOT NULL)`
  (using `ON DELETE NO ACTION` per `AGENTS.md:181`, explicitly deleting expired/completed lease rows
  inside `delete_repository_rows` and `delete_assignment_with_all_data`, and refusing deletion while
  a live unexpired lease exists!).
- Expose `service_role` RPCs:
  - `acquire_repository_git_lease(p_repository_id, p_owner_token, p_operation, p_ttl_seconds)`
    (succeeds if absent or expired; returns `false` if held by another live owner → caller requeues
    with short jittered delay!).
  - `renew_repository_git_lease(p_repository_id, p_owner_token, p_ttl_seconds)` (extended inside
    the worker's 45s heartbeat loop alongside `set_vt_if_claimed`).
  - `release_repository_git_lease(p_repository_id, p_owner_token)`.
- Adopt this lease in **both** `seed_repo_from_source` and `sync_repo_to_handout` (git worker, REST
  worker, and `fork_merge_upstream`), and fence post-operation `repositories` metadata updates
  (`synced_handout_sha`, `synced_repo_sha`, `desired_handout_sha`) on holding a valid `owner_token`.

### 4. Delete paths & circuit-breaker isolation

- **Assignment & repository deletion (`ON DELETE NO ACTION` preserved):**
  - Update `delete_assignment_with_all_data` (`20261226110000:3155-3221,3381-3413`) to:
    1. Refuse (`55006`) if any `repository_seed_jobs` row for `p_assignment_id` has
       `status IN ('running', 'pr_opened')`, `submission_dispatch_status IN ('reserved', 'dispatched', 'ingesting')`,
       or has an in-flight message in `pgmq.q_repository_seed` (`read_ct > 0 AND vt > clock_timestamp()`).
    2. Delete unclaimed messages in `pgmq.q_repository_seed` matching `repository_seed_jobs.id` for
       `p_assignment_id` (covering both `source_repository_id`, `target_repository_id`, and
       `target_repository_id IS NULL`).
    3. Unlink submission FKs (`UPDATE public.repository_seed_jobs SET source_submission_id = NULL, resulting_submission_id = NULL WHERE assignment_id = p_assignment_id`,
       plus `UPDATE public.submissions SET seed_job_id = NULL WHERE assignment_id = p_assignment_id`
       once PR 3 adds `submissions.seed_job_id`), delete expired/inactive `repository_git_leases`,
       then delete `repository_seed_jobs`, `assignment_group_transitions`, and
       `assignment_group_archive_snapshots` in dependency order before deleting `submissions`,
       `repositories`, and `assignment_groups`.
  - Update `delete_repository_rows`, `cleanup_individual_repositories_for_assignment`, unprovisioned
    repository cleanup (`20261224150000:1442-1469`), and `scripts/CheckDeletePaths.ts` to refuse
    deleting repositories referenced by active/in-flight seed jobs or live leases, unlink circular
    submission FKs on terminal rows, and clean up terminal seed/lease rows cleanly when authorized.
- **Circuit breaker & packaging:**
  - In `github-async-worker/index.ts`, resolve circuit-breaker `org` for `seed_repo_from_source`
    only when `git_provider === 'github'` (`undefined` for Forgejo); refuse `seed_repo_from_source`
    if delivered on `async_calls`.
  - Place all shared seeding, Forgejo transport, and grading-dispatch reservation helpers inside
    `supabase/functions/_shared/` so `images/handout-sync-worker/Dockerfile:104-126` packages them
    cleanly.
  - For push-direct ingestion on `has_autograder = false` assignments (ADR 4), the worker invokes an
    internal Edge Function endpoint through Kong (`SUPABASE_URL/functions/v1/...`, authenticated with
    `EDGE_FUNCTION_SECRET` / `service_role`) rather than downloading GitHub zip/tarballs directly
    from the worker—keeping the worker's Deno `--allow-net` strictly narrow (`kong`,
    `api.github.com`, `forgejo`, `redis`, `sentry`) without exposing archive redirect hosts!

### 5. Generalizing `_shared/gitSync/runGit.ts` & Forgejo credentials

1. **Public identity URL vs internal transport URL:**
   - Keep `FORGEJO_URL` strictly as public instance identity (`git_accounts.instance_url` in
     `reconcile.ts:39-69,286-346`).
   - Add optional `FORGEJO_INTERNAL_URL` as HTTP/git transport base URL used in **both**
     `ForgejoWrapper.ts:40` (API requests) and `ForgejoWrapper.ts:388` (archive downloads) as well
     as `runGit.ts` remotes (defaults to `FORGEJO_URL` when unset).
   - Pass `-c http.followRedirects=false` in `runGit.ts`, validate the exact origin per invocation,
     and allow `http` protocol in `GIT_ALLOW_PROTOCOL` **only** when the configured
     `FORGEJO_INTERNAL_URL` uses `http://`.
2. **Dedicated Forgejo credential & managed worker team (never clobbered by `forgejo-reconciler`!):**
   - Do **not** call Coder's `mintRepoToken()`/`revokeRepoToken()` (`ForgejoWrapper.ts:134-230`),
     and do **not** add the worker account to the class's enrolled staff team (which
     `forgejo-reconciler` overwrites strictly from enrolled staff at `reconcile.ts:632-634` and
     `20261206130000:61-75`!).
   - Provision a dedicated non-admin Forgejo service identity (`FORGEJO_WORKER_USERNAME` /
     `FORGEJO_WORKER_TOKEN`, or per-job token under a dedicated `pawtograder-seed-*` namespace
     revoked by **exact token ID** `DELETE /users/{user}/tokens/{id}` in `try/finally`) belonging to
     a **separate managed Forgejo org team** (`pawtograder-git-worker`, created/reconciled by
     `forgejo-reconciler` alongside `ensureStaffTeam` with `includes_all_repositories: true` and
     `permission: "write"`). Because `includes_all_repositories: true` applies org-wide, the worker
     can always read preserved/archived source repos (even ones that never completed member-grant
     readiness) and write target repos without site-admin rights!
   - Fallback (for clusters without a separate bot user yet): explicit opt-in to admin credentials
     with documented risk acceptance, enforcing minimum secret length (`>= 12` chars) at startup,
     updating `redactSecrets()` (`redact.ts:79-81`) to redact explicit auth headers/credentials of
     any non-empty length while preserving non-empty filtering, and passing raw credential, base64
     payload, and full header into `knownSecrets()`.
   - Update Forgejo's submission suppression (`forgejo-repo-webhook` `isAdminPush` and
     `autograder-create-submission` `event_name === "push"` no-op guard) to recognize **both**
     `FORGEJO_ADMIN_USERNAME` and `FORGEJO_WORKER_USERNAME`.
3. **Hardened git operations & scratch isolation:**
   - Closed provider type (`"github" | "forgejo" | "test_file"`, with `"test_file"` refused when
     `NODE_ENV === "production"`).
   - Scope `GIT_CONFIG_KEY_0` to `http.${remoteOrigin}/.extraheader` per invocation; accept
     Forgejo's owner charset (`[A-Za-z0-9_.-]`, forbidding `.`/`..` and leading `-`).
   - Never cache student repositories in `TemplateCache` (all seed jobs use ephemeral
     `/work/jobs/<job_id>` scratch cleaned up on exit).
   - Generalize `fetch` (supporting full-history fetch without `--depth 1` and resolved default
     branches, not hardcoded `main`), `ls-remote`, and `push` (`validateTransitionBranch` with
     `--force-with-lease`), and add `rev-list`, `merge-base`, and `merge-tree --write-tree`.

### 6. Helm chart, preview images, disk budget, & CI execution

1. **Forgejo Helm & NetworkPolicy (`handout-sync-worker.yaml`, `handout-sync-worker-networkpolicy.yaml`):**
   - Wire `FORGEJO_URL`, `FORGEJO_INTERNAL_URL` (`http://{{ include "pawtograder.forgejo.http" . }}:{{ include "pawtograder.forgejo.servicePort" . }}`),
     `FORGEJO_AUTH_SOURCE_ID`, and `FORGEJO_WORKER_*` / `FORGEJO_ADMIN_*` via `$managedEnv` and
     `secretKeyRef` (using `templates/_helpers.tpl:386-406`). Append the Forgejo internal service
     `host:port` to Deno `--allow-net`.
   - In both plain `NetworkPolicy` and `CiliumNetworkPolicy`, allow egress to
     `pawtograder.forgejo.containerPort` matching **both** `app.kubernetes.io/name: forgejo` AND
     `app.kubernetes.io/instance: {{ .Release.Name }}` (`networkpolicy.yaml:133-165` already admits
     same-release application pods to Forgejo ingress; add an explicit test in `render-guardrails.sh`).
2. **Disk budget for full-history seeding (`handout-sync-worker.yaml:126-144`):**
   - Full-history source + full-history target + handout objects/pack scratch can exceed 2×
     `maxRepoKib`. Update the chart coherence formula and `render-guardrails.sh:998-1010` to budget
     **3× `maxRepoKib`** per concurrent job (e.g., default `workSizeLimit: 32Gi` at `concurrency: 2`
     with `workEvictPercent: 60`, giving `12.8 GiB` headroom ≥ `2 × 3 × 2 GiB = 12 GiB`, or
     `concurrency: 1` on smaller preview overlays).
3. **Preview images, chart gating, & server-side readiness gate:**
   - Update `.github/workflows/preview.yml:924-960,1060,1295-1298` to build and publish
     `handout-sync-worker` with the same PR tag whenever preview overlays enable the worker.
   - Update `.github/workflows/release-images.yml:695-702` so `publish-chart` requires
     `build-handout-sync-worker` when enabled.
   - Update all six shipped example overlays (`values-staging.yaml`, `values-prod.yaml`,
     `values-forgejo-coder.yaml`, `values-preview.yaml`, `values-prod-noeso.yaml`,
     `values-tartangrader.yaml`) while preserving the fail-closed `clusterCIDRs` guardrail in base
     `values.yaml` (base `values.yaml` stays safe for zero-override `helm template`, or overlays
     supply real egress config).
   - Enforce a **server-side feature readiness gate** (`public.system_settings` key
     `'group_repo_transitions_enabled'`, default `false` until worker pods are running) across
     **all four entrypoints**: `publish_assignment_group_transitions`, `retry_repository_seed_job`,
     `retry_repository_seed_dispatch`, and the automatic wakeup trigger / 5-minute `seed_repair_sweep`!
     Update `charts/pawtograder/scripts/maintenance.sh` to disable `group_repo_transitions_enabled`
     (saving its prior state) during `maintenance.sh down` and restore it on `maintenance.sh up` so
     no seed jobs enqueue or wake during maintenance windows.
4. **Local dev & CI E2E:**
   - Add `npm run worker:git` running `handout-sync-worker/main.ts` locally (with test-only bare
     git transport refused when `NODE_ENV === "production"`).
   - Wire worker startup into `.github/workflows/deploy.yml` **`e2e-shard`** (`:307-310,1182`) and
     into **`tests/e2e/forgejo-coder/run-e2e.sh`** + `tests/e2e/forgejo-coder/functions-router.ts`
     (exposing the required endpoints in the isolated compose lane).

## Consequences

- `repository_seed` is completely isolated from `handout_sync` rollbacks and engine cutovers.
- Shared target advisory locks + `repository_git_leases` eliminate both lost wakeups and
  concurrent seed/handout-sync races across PostgREST workers.
- Delegating push-direct ingestion over Kong preserves the worker's minimal `--allow-net` perimeter,
  and dedicated Forgejo credentials isolate worker access from Coder workspace tokens.
