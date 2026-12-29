# ADR 4: Post-submission splits, pinned commits, run-scoped dispatch reservations, and review continuity

Status: accepted (rev 6 — signed off after GPT-6.3-Astra rev 5 review), December 2026.
Part of the Issue #1278 design series:

- **ADR 1:** [`group-repo-transitions-semantics.md`](./group-repo-transitions-semantics.md)
- **ADR 2:** [`git-worker-forgejo-and-repo-seeding.md`](./git-worker-forgejo-and-repo-seeding.md)
- **ADR 3:** [`assignment-group-archival-and-lineage.md`](./assignment-group-archival-and-lineage.md)
- **ADR 4 (this document):** Post-submission splits, dispatch reservations, and review continuity
- **ADR 5:** [`manage-groups-split-merge-ux.md`](./manage-groups-split-merge-ux.md)

## Context

Issue #1278's primary grading use case is splitting a group **after** submission so graders can
grade each student or subgroup independently. Six verified codebase constraints govern this flow:

1. **Copying branch tip + staff dispatch can grade post-deadline commits** because
   `staff_triggered = true` bypasses deadline, late-token, and #1545 early-finalization guards
   (`autograder-create-submission/index.ts:1232-1236,1283-1284`).
2. **Shared `repository_check_runs.triggered_by` is racy** (`trigger.ts:256-331`, `startCheckRun.ts:16-24`),
   and `GitHubWrapper.dispatchGradingWorkflow()` (`GitHubWrapper.ts:5192-5203,5241-5257`) only
   disables automatic Octokit retries for `preview` tags (not a new `seed` tag) and does not verify
   an existing tag's target SHA.
3. **`submissions_insert_hook_optimized()` (`20261223200000:124-160`) converts submissions into
   staged deadline-regrade previews** (ordinal 0, inactive) whenever an open preview is busy on
   `(repository_id, sha)` and `check_run.triggered_by IS NULL`—which would silently break seed
   submissions unless the SQL insert hook explicitly recognizes seed provenance!
4. **`PushDirectSubmission.ts` has no staff-triggered ingestion contract:** `actorIsStaffOwner`
   alters empty-submission behavior (`:554-560`), `create_push_direct_submission_row` (`20261228120000:1736-1821`)
   omits `submissions.staff_triggered`, same-SHA uniqueness (`20261124120000:56-60`) can collide on
   `skipped_unchanged`, and `complete_submission_ingestion_lease()` returning `true` confirms lease
   completion rather than activation (`20261228120000:2523-2580,2628-2669`).
5. **Admin callers without class `user_roles` have no class profile** (`profiles` has no `user_id`
   column; `SupabaseTypes.d.ts:9121-9137`).
6. **`update_review_assignments_on_submission_deactivation()` (`20261223200000:323-343,446-477`)** is
   a `DEFERRABLE INITIALLY DEFERRED` constraint trigger (`20250904013351:61-65`, `20260303120000:229-234`),
   which fixes same-transaction ordering—but fails on multi-request Edge Function flows
   (`moveStudent.ts:201-223`) and its fallback still moves `review_assignments` onto older inactive
   individual submissions and clears `completed_at`/`completed_by` when a student joins a group!

## Decision

### 1. Pin `source_sha` & `source_submission_id` on post-submission splits

- **Merge (`import_branch`):** Never auto-creates a submission. When merging into an existing group
  that already has an active submission, Manage Groups warns the instructor that incoming members
  will immediately inherit that active submission and its reviews will recompute to include them.
- **Split (`seed_main`):**
  - Default `trigger_submission = true` when the source group has an active submission (`false`
    otherwise).
  - Default `source_submission_id` and `source_sha` to the active submission's `id` and `sha`. If
    the source default branch has newer commits, display both SHAs so the instructor explicitly
    chooses _"Submitted commit (`<sha7>`)"_ (default) vs _"Latest commit (`<head7>`)"_.
  - Record `triggered_by_user_id` (`auth.uid()`, always non-null) and optional
    `triggered_by_profile_id` (populated when the instructor/admin has a class `user_roles` row).

### 2. Monotonic, generation-checked dispatch reservations (`pawtograder-seed`)

1. **Tag format & wrapper updates:**
   - Extend `GradingTagRef` in **`supabase/functions/_shared/GradingTag.ts`** with
     `{ kind: "seed"; jobId: number; generation: number }`, formatting unprefixed tag
     `pawtograder-seed/<jobId>/<generation>/<sha>` (full ref
     `refs/tags/pawtograder-seed/<jobId>/<generation>/<sha>`, verified with `git check-ref-format`).
   - Update `supabase/functions/_shared/RepoPush.ts:159-166,241-245` to ignore
     `refs/tags/pawtograder-seed/*` tag-creation pushes (alongside `submit` and `preview`).
   - Update `GitHubWrapper.dispatchGradingWorkflow()` (`:5192-5203,5241-5257`) to:
     - disable automatic Octokit retries for `kind === "seed"` (matching `preview`), AND
     - verify an existing GitHub tag ref points to the expected `sha` (matching Forgejo's check).
   - Place shared dispatch helpers in `supabase/functions/_shared/gradingDispatch.ts` so
     `images/handout-sync-worker/Dockerfile` packages them cleanly.
2. **Monotonic state machine on `repository_seed_jobs` (all transitions guarded by `WHERE id = p_job_id AND dispatch_generation = p_generation`):**
   ```text
   not_requested / failed / dispatch_uncertain
        │  seed_reserve_grading_dispatch()  [bumps dispatch_generation, clears claimed_run_*]
        ▼
     reserved ────(HTTP 2xx)────▶ dispatched ────(claim)────▶ ingesting ────▶ completed | failed
        │                              │                          ▲
        ├──(workflow races ahead)──────┼──────────────────────────┘ (idempotent retry on same run_id+attempt)
        ├──(definite 4xx)──▶ failed    │
        └──(timeout / 5xx)─▶ dispatch_uncertain (acks pgmq msg; UI polls/retries via new generation)
   ```
   - **Pre-dispatch revalidation:** Before reserving/dispatching, verify `approved_recipient_profile_ids`
     still matches live target membership and `status IN ('completed', 'skipped_unchanged')`.
   - **Check-run linkage (preserving existing manual staff markers!):** Upsert a
     `repository_check_runs` row for `(target_repository_id, result_sha)` using
     `ON CONFLICT (repository_id, sha) DO NOTHING` (never overwriting an existing non-null
     `triggered_by` marker if a staff member independently triggered a manual run on that SHA!).
   - **`reserved → dispatched` write is strictly monotonic:**
     `UPDATE repository_seed_jobs SET submission_dispatch_status = 'dispatched' WHERE id = p_job_id AND dispatch_generation = p_generation AND submission_dispatch_status = 'reserved'`
     so a fast workflow that already reached `'ingesting'` or `'completed'` can **never** be
     regressed!
   - **Ambiguous dispatch, workflow failure, & stale reservation recovery:**
     - On ambiguous HTTP `timeout` / 5xx: transition `reserved → dispatch_uncertain` and **ack**
       the pgmq message so the queue never stalls.
     - Reconcile GitHub `workflow_run` (`conclusion IN ('failure', 'cancelled', 'timed_out')`,
       matching `github-repo-webhook/index.ts:2219-2235`) and Forgejo `action_run_failure` webhooks
       for `pawtograder-seed/<job_id>/<generation>/<sha>` so a workflow that crashes before calling
       `autograder-create-submission` immediately transitions `reserved/dispatched → failed`
       (strictly guarded by `dispatch_generation = p_generation`).
     - In the 5-minute `seed_repair_sweep` and `retry_repository_seed_dispatch`: allow recovering
       abandoned **`reserved`**, **`dispatched`**, or **`ingesting`** reservations once stale
       (checking **`COALESCE(dispatched_at, reserved_at) < now() - interval '15 minutes'`** so a
       pre-dispatch crash where `dispatched_at IS NULL` is still recovered, with no active ingestion
       lease) by incrementing `dispatch_generation` (invalidating any stale tag/run!).
     - Preserve Forgejo's existing ambiguity handling for completion webhooks that omit attempt
       numbers (`forgejo-repo-webhook/actionRun.ts:69-105`).
3. **Explicit provenance & precedence in `autograder-create-submission` & `submissions_insert_hook_optimized`:**
   - Parse `refs/tags/pawtograder-seed/<job_id>/<generation>/<sha>` at the top of ref classification
     in `autograder-create-submission/index.ts`, enforcing strict precedence:
     `regression_rerun > preview > seed > manual_staff > student`.
   - Call atomic RPC `seed_claim_dispatch_run(p_seed_job_id, p_generation, p_repository_id, p_sha, p_run_id, p_run_attempt)`:
     - Validates `(target_repository_id, result_sha, dispatch_generation)` match AND revalidates
       `approved_recipient_profile_ids` against current active membership!
     - Accepts `submission_dispatch_status IN ('reserved', 'dispatched', 'dispatch_uncertain')`
       (writing `claimed_run_id`, `claimed_run_attempt`, `submission_dispatch_status = 'ingesting'`),
       idempotently accepts retries when `submission_dispatch_status = 'ingesting'` and
       `(claimed_run_id, claimed_run_attempt)` match the same run attempt, **AND** idempotently
       admits identical completed attempts when `submission_dispatch_status = 'completed'` and
       `(claimed_run_id, claimed_run_attempt)` match (returning `{ already_completed: true, submission_id: resulting_submission_id }`
       without reopening the reservation, so lost HTTP responses reach the existing
       completed-submission reuse path at `autograder-create-submission/index.ts:2127`!).
     - Authorizes `isStaffTriggeredSubmission = true` (bypasses deadline, late-token, and #1545
       early-finalization checks) **without** consuming or inheriting `repository_check_runs.triggered_by`.
   - **Prevent deadline-regrade preview interference (fixes `submissions_insert_hook_optimized`):**
     - Add `seed_job_id bigint NULL REFERENCES repository_seed_jobs(id) ON DELETE NO ACTION` on
       `public.submissions` (passed via `p_seed_job_id` to `create_submission_with_ingestion_lease`).
     - In `submissions_insert_hook_optimized()` (`20261223200000:124-160`), whenever
       `NEW.seed_job_id IS NOT NULL`, **skip** the open-deadline-regrade-preview auto-staging check
       so a seed submission can never be hijacked into a staged preview with ordinal 0!
   - **Activation, ingestion lease-token fencing, newer-submission fence, & completion verification:**
     - Keep existing boolean `complete_submission_ingestion_lease(...)` unchanged for all unrelated
       callers (including `PrSubmissionFiles.ts:330-345`!). Add a dedicated `service_role` RPC
       `complete_seed_submission_ingestion_lease(p_submission_id, p_lease_token, p_seed_job_id, p_generation, p_run_id, p_run_attempt) RETURNS jsonb`
       returning `{ lease_completed boolean, activated boolean, reason text }`.
     - Inside that single activation transaction (under the submitter advisory lock +
       `submission_ordinal_counters` lock):
       1. Verify **`submission_ingestion_leases.lease_token = p_lease_token`** (preserving
          lease-reclaim fencing at `20261226110000:381-403` and `20261228120000:2510-2521` so a
          reclaimed worker cannot double-complete!), validate `(claimed_run_id, claimed_run_attempt)`
          and `resulting_submission_id` linkage, and support idempotent replay when the same attempt
          already completed (matching `autograder-create-submission/index.ts:1715-1731`).
       2. Revalidate `approved_recipient_profile_ids` against live target membership and check
          `dispatch_generation = p_generation AND claimed_run_id = p_run_id`.
       3. Check whether **any** eligible, activating non-seed submission exists for the same owner
          with `created_at > seed_job.seed_ordered_at` AND
          **`NOT is_staged AND NOT is_not_graded AND (is_active = true OR (ingestion_pending = true AND activate_on_ingestion_complete = true))`**
          (captured **before** the remote git push—and also persisted on the `skipped_unchanged`
          path in ADR 1!—explicitly excluding staged deadline-regrade previews and non-activating
          runs at `20261228120000:2369-2403` while covering both active and activating-pending
          student submissions at `:2553-2589,2631-2651`!). If so, complete the seed submission as
          **inactive** (`activated = false, reason = 'superseded_by_newer_submission'`) and do
          **not** clear the student submission's `activate_on_ingestion_complete`!
       4. Update `repository_seed_jobs` (`resulting_submission_id`, `submission_dispatch_status = 'completed' | 'failed'`)
          strictly guarded by `dispatch_generation = p_generation AND claimed_run_id = p_run_id` so
          a stale generation can never overwrite a newer retry!

### 3. Explicit instructor-triggered push-direct ingestion (`has_autograder = false`)

- Do **not** repurpose `actorIsStaffOwner`.
- Add a dedicated internal Edge Function endpoint (called by `handout-sync-worker` over Kong using
  service auth so the worker never needs archive-download egress in `--allow-net`!) backed by
  `createStaffSeededPushDirectSubmission()` in `_shared/PushDirectSubmission.ts`:
  - Revalidates `approved_recipient_profile_ids` and job generation.
  - Replaces the 9-arg `create_push_direct_submission_row` (explicitly dropping the old signature
    and re-applying grants so there is no overload ambiguity!) to accept
    `p_staff_triggered boolean` and `p_seed_job_id bigint`, persisting
    `submissions.staff_triggered = true` and `submissions.seed_job_id = p_seed_job_id` alongside
    `p_bypass_early_finalization = true`.
  - **Insert inactive first, validate files, THEN activate under lock:** Every newly inserted
    push-direct seed row sets transaction-local `pawtograder.insert_inactive_submission = 'on'`
    inside `create_push_direct_submission_row` so `submissions_insert_hook_optimized`
    (`20261223200000:177-186,249-260`) leaves `is_active = false` and never prematurely demotes an
    existing submission before files are ingested and supersession is checked! After files are
    ingested and validated, call `activate_seed_push_direct_submission(p_seed_job_id, p_generation, p_submission_id) RETURNS jsonb`
    (a `service_role`-only RPC—never user-session-gated `submission_set_active` at
    `20261228120000:1564-1576`!) which checks `dispatch_generation`, `approved_recipient_profile_ids`,
    and `seed_ordered_at` newer-submission (pending + active) supersession under the submitter
    advisory + ordinal-counter locks before activating!
  - **Same-SHA handling (`20261124120000:56-60`):** When `(repository_id, sha)` already has a
    push-direct submission (e.g., `skipped_unchanged`), verify the existing row is eligible
    (`NOT is_not_graded`, `NOT is_staged`, `NOT ingestion_pending`, not rejected, has files) before
    routing it through the exact same `activate_seed_push_direct_submission` RPC!
  - **Head-advance fence:** If a student already pushed a newer commit onto the target default
    branch after `result_sha`, do not overwrite their newer submission; record
    `submission_dispatch_status = 'completed'` with `warning = 'superseded_by_newer_student_push'`
    or link the active student submission cleanly.
  - Returns a structured `{ status: 'completed' | 'failed', activated: boolean, submissionId?, reason? }`
    recorded generation-safely onto `repository_seed_jobs`.

### 4. Protected-branch PR fallback (`status = 'pr_opened'`)

- Never dispatch grading while a seed PR is still unmerged.
- When `github-repo-webhook` observes the `import/split-job-<id>` PR merged with
  `tree(merge_commit_sha) === planned_tree_sha` and unchanged `approved_recipient_profile_ids`
  (ADR 1), it updates `result_sha = merge_commit_sha`, sets `status = 'completed'`, and triggers the
  exact same `seed_reserve_grading_dispatch` flow (or push-direct ingestion for
  `has_autograder = false`).
- If `tree(merge_commit_sha) !== planned_tree_sha`, status becomes `'pr_merged_modified'` and
  grading is **not** dispatched automatically—requiring explicit instructor review.

### 5. Review assignment deactivation fix & authorization

1. **Fix `update_review_assignments_on_submission_deactivation()` (`20261223200000:323-343,446-477`):**
   - In the individual-submission deactivation branch (`OLD.assignment_group_id IS NULL`), check
     whether `EXISTS (SELECT 1 FROM public.assignment_groups_members WHERE assignment_id = OLD.assignment_id AND profile_id = OLD.profile_id)`
     and return early without re-targeting `review_assignments` onto an older inactive individual
     submission or wiping `completed_at`/`completed_by`.
   - Because this trigger is `DEFERRABLE INITIALLY DEFERRED` (`20250904013351:61-65`), moving
     `moveStudent.ts` into a single SQL transaction (ADR 3) AND removing redundant pre-insert
     `UPDATE submissions SET is_active = false` calls in `publish_assignment_group_transitions` and
     `instructor_move_student_between_groups` (relying on `trg_deactivate_individual_on_group_join`
     `AFTER INSERT` on `assignment_groups_members`, and auditing `copy_groups_from_assignment`'s
     deactivation CTE at `20261122210600:324-340` which runs in one transaction!) ensures the
     deferred trigger always observes the final membership!
2. **Existing reviews on archived groups:**
   - Completed reviews and per-student totals stay frozen on the archived group (ADR 3).
   - Canceling incomplete (`completed_at IS NULL`) `review_assignments` on archived source groups
     requires the `manage_review_assignments` capability (`20261226105000:193-228`), checked
     independently in the RPC and UI.

## Consequences

- Generation-checked `pawtograder-seed/<jobId>/<generation>/<sha>` reservations + `submissions.seed_job_id`
  make seed grading immune to `triggered_by` races, duplicate retries, stale generations, and
  deadline-regrade preview hijacking.
- Explicit push-direct staff ingestion over Kong keeps the worker sandbox narrow while persisting
  `staff_triggered = true` and verifying real submission activation.
- Completed individual reviews are never corrupted when a student joins a group.
