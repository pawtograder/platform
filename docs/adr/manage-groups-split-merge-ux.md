# ADR 5: Manage Groups split/merge staging UX, atomic transition RPC, observability, and PR stack

Status: accepted (rev 6 — signed off after GPT-6.3-Astra rev 5 review), December 2026.
Part of the Issue #1278 design series:

- **ADR 1:** [`group-repo-transitions-semantics.md`](./group-repo-transitions-semantics.md)
- **ADR 2:** [`git-worker-forgejo-and-repo-seeding.md`](./git-worker-forgejo-and-repo-seeding.md)
- **ADR 3:** [`assignment-group-archival-and-lineage.md`](./assignment-group-archival-and-lineage.md)
- **ADR 4:** [`group-split-grading-continuity.md`](./group-split-grading-continuity.md)
- **ADR 5 (this document):** Manage Groups UX, atomic transition RPC, observability, and PR stack

## Context

Manage Groups (`app/course/[course_id]/manage/assignments/[assignment_id]/groups/`) currently
stages flat `groupsToCreate` and `movesToFulfill` arrays in `GroupManagementContext.tsx:42-128` and
publishes them via `publish_assignment_group_changes`, which wraps every move and created group in
`exception when others` (`20261224150000:748-933`) to allow partial success.

Six constraints from the codebase shape the UX and RPC architecture:

1. **Partial success corrupts multi-step transitions.** A split or merge must succeed or roll back
   atomically as one plan, and lost-response retries need idempotency (`client_transition_id`).
2. **Mixed staging cannot be atomic across two RPC calls.** Staging ordinary moves alongside
   transitions would require either two RPCs (non-atomic) or one unified atomic publish contract.
3. **Authorization boundaries:** `publish_assignment_group_changes:703-721` is strictly
   instructor/admin-only (distinct from delegable `manage_groups` and `publish_groups` in
   `capabilityCatalog.ts:30-47`). Repo seeding and staff-triggered grading must remain strictly
   instructor/admin-only in v1.
4. **Intermediate membership triggers spawn stray solo repos:** Deleting a membership before
   inserting into a new group fires `trigger_sync_repos_on_assignment_groups_members_change`
   (`20260417130001:249-259`), and GitHub `sync_repo_permissions` envelopes carry static roster
   snapshots that can arrive out of order (`github-async-worker/index.ts:2183-2202`).
5. **Server-side readiness gating:** Hiding checkboxes in the UI does not prevent direct RPC calls
   or stale browser tabs from enqueueing `repository_seed` jobs when the worker is disabled or
   during maintenance.
6. **`refreshGroupsAfterWrite.ts:20-26` only refreshes `assignmentGroupsWithMembers`**, omitting
   transitions and seed jobs.

## Decision

### 1. Dedicated atomic RPC: `public.publish_assignment_group_transitions`

Keep existing 4-argument `publish_assignment_group_changes` signature unchanged for legacy ordinary
moves/bulk creates (zero PostgreSQL overload ambiguity, zero breaking change for existing callers;
its Phase 2b dissolution body is updated in PR 1 to invoke the shared archival helper per ADR 3).
Add a dedicated, strictly **all-or-nothing atomic** RPC:

```sql
public.publish_assignment_group_transitions(
  p_class_id bigint,
  p_assignment_id bigint,
  p_transitions jsonb
) RETURNS jsonb
```

Each transition entry includes:

- `client_transition_id` (UUID) + `request_fingerprint` (hash of normalized plan for idempotent
  lost-response retries via `UNIQUE (assignment_id, client_transition_id)` — returning the
  previously committed result if the fingerprint matches, or `409`/conflict if reused with a
  different plan!).
- `transition_type` (`'split_to_individuals' | 'split_to_groups' | 'merge_to_group' | 'move_with_import'`)
- `source_group_ids`, `expected_source_rosters` (exact member sets per source group),
  `expected_target_rosters` (for existing destination groups), `expected_active_submission_ids`
  (map covering **both** source owners AND existing destination group/profile owners →
  `expected_active_submission_id | null`, kept separate from the selected transfer commit so a
  destination group cannot acquire a different active submission between preview and commit without
  renewed instructor confirmation!)
- Target specs (new subgroup names + member lists, existing target group ID, or solo profile IDs),
  **`sources` array** of per-source transfer specs:
  `{ source_repository_id, selected_sha, selection_mode: 'active_submission' | 'default_branch_head', source_submission_id?, target_destinations[] }`,
  `preview_target_shas` (for pre-existing solo/group targets), and options (`seed_repos`,
  `trigger_submissions`, `cancel_incomplete_reviews`, `allow_replace_solo_profiles`).
- **Batch conflict validation:** Reject the entire batch upfront if two transitions in
  `p_transitions` reference overlapping students, overlapping source groups, or conflicting target
  group names/IDs.

The exact fields are listed at `_normalize_group_transitions` in
`20261231160000_publish_assignment_group_transitions.sql`. An unknown field is refused, also inside
`new_groups`, `sources`, and `target_destinations`. Three rules bind the page:

- Every source group must contribute a student who moves. A group whose members all stay is refused, so
  its work can't be handed to others.
- `source_submission_id` is required with `active_submission` and refused with `default_branch_head`.
- `preview_target_shas` needs an entry, `"group:<id>"` or `"profile:<uuid>"`, for every existing group
  and student that something is copied to. It is the head of the default branch, or `null` when there is
  no repository, or one that isn't ready and has no head. A ready repository with `null` is refused as
  stale, because the lookup must have failed or the repository is new. When `repository-head-info`
  returns an `error` for a target, the page must ask again and not send `null`.

**Atomic execution order inside `publish_assignment_group_transitions`:**

1. **Strict authorization & server-side feature readiness:**
   - Require **instructor or admin** (`user_privileges.role = 'admin' OR (class_id = p_class_id AND role = 'instructor')`,
     matching `publish_assignment_group_changes:703-721`)—never delegable via `manage_groups`.
   - If any transition sets `cancel_incomplete_reviews = true`, also require
     `manage_review_assignments` in the class (`20261226105000:193-228`). Platform administrators are
     not exempt.
   - If any transition sets `seed_repos = true`, verify `system_settings` key
     `'group_repo_transitions_enabled'` is `true` (server-side gate!), `assignment.repo_mode IN ('template_only_staff', 'template_with_student_forks')`,
     and—if `trigger_submissions = true`—`assignment.submission_mode = 'push'`.
   - Record `v_actor_user_id := auth.uid()` (always non-null) and optional
     `v_actor_profile_id` from `user_roles WHERE user_id = auth.uid() AND class_id = p_class_id AND role IN ('instructor', 'admin')`.
2. **Idempotency check:** If all `client_transition_id`s already exist in
   `assignment_group_transitions` with matching `request_fingerprint`, return the recorded result
   idempotently; if partially present or mismatched fingerprint, abort with conflict. The page makes up
   the fingerprint, so the database also compares a digest of the normalized plan that it computes
   itself (`options._request_digest`). A plan that was edited under the same ID and fingerprint is a
   conflict. This comes after
   the assignment lock and an advisory lock per assignment, so the second of two simultaneous
   publishes sees the first, and before the feature gate and the assignment's settings, so a retry
   still gets its recorded result when either has changed since.
3. **Consistent lock ordering (including submitter activation locks!) & full upfront validation:**
   - Lock `assignments FOR SHARE`, then every active `assignment_groups` row of the assignment in
     ascending `id` order `FOR NO KEY UPDATE` (as the other group writers do; `FOR UPDATE` would
     deadlock with graders, who hold `FOR KEY SHARE`), the group name lock, the target seed locks
     (`seed_target:...`, ADR 2), the repositories, their leases, and the affected seed jobs.
   - Then take the submitter locks (`pg_advisory_xact_lock` + `submission_ordinal_counters`) of all
     source and target owners, BEFORE validating `expected_active_submission_ids`, so a concurrent
     ingestion can't change the active submission between preview validation and commit. With them come
     the locks that archiving and the deferred review and gradebook triggers need. Other writers take
     these in different orders, so no fixed order is free of deadlocks: `_lock_transition_submitters`
     waits for each only briefly, gives all of them up when one is taken, and tries again.
   - A publish waits for locks for five seconds in all, counted from its start. Each wait is shorter than
     `deadlock_timeout`. After one that was too long, or a deadlock, the publish gives up every lock,
     including the assignment's and the groups', and starts again from the first. After five seconds it
     fails with a retryable `55P03` (`busy`).
   - Validate everything upfront:
     - All source and existing target groups belong to `(p_class_id, p_assignment_id)` and have
       `archived_at IS NULL`.
     - Every affected student is an active, non-disabled enrolled student in `p_class_id`. That includes
       the current members of a destination group. The error names a student only if their profile is in
       this class.
     - `group_config = 'groups'` rejects **any** individual target regardless of `transition_type`!
     - `expected_source_rosters`, `expected_target_rosters`, and `expected_active_submission_ids`
       match live DB state (rejecting stale previews cleanly so the UI reloads!).
     - Every entry in `sources` references a repository belonging to the source groups/students and
       `p_assignment_id`: when `selection_mode = 'active_submission'`, `source_submission_id` must
       match the current active submission and `selected_sha = submission.sha`; when
       `selection_mode = 'default_branch_head'`, `selected_sha` is allowed to differ from the active
       submission's SHA (while still validating `expected_active_submission_ids`!).
     - New group names pass validation and active-name uniqueness.
   - **Any failure rolls back the entire transaction.**
4. **Suppress intermediate repo sync & apply membership changes:**
   - Set internal transaction-local suppression flags inside the `SECURITY DEFINER` RPC
     (`sync_repos_after_assignment_group_change` recognizes the internal RPC suppression flag
     separately from caller-level `manage_groups`). The existing `pawtograder.suppress_repo_sync`
     setting already works for every instructor and platform administrator, so the trigger is unchanged.
   - Snapshot pre-mutation `snapshot_members` per source group.
   - Create new target groups (trigger assigns permanent `repo_slug`, ADR 3).
   - Delete departing `assignment_groups_members` rows and insert new `assignment_groups_members`
     rows (`added_by = v_actor_profile_id` [nullable for unenrolled platform admins, ADR 3],
     `added_by_user_id = v_actor_user_id`), without pre-deactivating individual submissions—relying
     on `trg_deactivate_individual_on_group_join` `AFTER INSERT` + deferred review trigger fix,
     ADR 4!
   - Reject with retryable conflict (`seed_in_progress`) if any target repo holds an active
     `repository_git_leases` seed lease; otherwise cancel any prior `pending | waiting_* | pr_opened`
     `repository_seed_jobs` whose `approved_recipient_profile_ids` are invalidated by these
     membership changes (ADR 2).
5. **Insert lineage & `repository_seed_jobs`:**
   - Insert `assignment_group_transitions` rows (`actor_user_id`, `actor_profile_id`,
     `client_transition_id`, `request_fingerprint`, `snapshot_members`).
   - Insert `repository_seed_jobs` rows with immutable `approved_recipient_profile_ids` (sorted
     final member list of target group, or `[target_profile_id]` for individual targets), pinned
     `source_sha`/`source_submission_id`, `expected_target_sha` (from `preview_target_shas` when
     target repo already existed), and `status`:
     - `'pending'` (and enqueue onto `pgmq` queue `'repository_seed'`) if target repo already exists
       and `is_github_ready = true`,
     - `'waiting_for_repo'` if target repo exists with `is_github_ready = false`,
     - `'waiting_for_target'` if `target_repository_id IS NULL`.
   - If `cancel_incomplete_reviews = true`, delete only incomplete (`completed_at IS NULL`)
     `review_assignments` on archived source groups.
6. **Soft-archive or dissolve emptied source groups:**
   - Call `dissolve_or_archive_empty_assignment_group(v_empty_gid, v_reason, v_former_member_ids, v_actor_user_id)`
     (ADR 3) for every emptied source group, creating `assignment_group_archive_snapshots` so
     historical grading totals remain frozen at commit time.
7. **Single final provisioning & authoritative permission reconciliation:**
   - Clear repo-sync suppression and reconcile **every** affected entity once against final
     memberships:
     - newly created groups,
     - existing destination groups,
     - surviving source groups (that kept a subset of members!),
     - newly archived source groups (revoking all former student collaborators → `[]`),
     - newly solo students on `group_config = 'both'`.
   - On Forgejo the membership triggers write the revocations and mark repositories as not ready in the
     same transaction. Their requests to start `forgejo-reconciler` are put off and become one at the
     end. That start is best effort: when it fails, the publish still commits, and the reconciler's
     hourly run does the same work.
   - **Authoritative permission sync (fixing out-of-order roster snapshot races):** Serialize
     **all** collaborator writers (`sync_repo_permissions`, `create_repo` at
     `github-async-worker/index.ts:1900-1907`, `github-user-sync/index.ts:674-695`,
     `assignment-create-all-repos/index.ts:483-505,555-581`,
     `autograder-create-repos-for-student/index.ts:932-942`, and
     `forgejo-reconciler/reconcile.ts:321-338`) against `repository_git_leases` and re-resolve the
     authoritative current active memberships from PostgreSQL under the lease before applying
     collaborators!

### 2. Mutually exclusive staging in `GroupManagementContext.tsx` (no split two-RPC publish)

To eliminate drift between three parallel mutable arrays and prevent non-atomic two-RPC publishes:

- Manage Groups staging operates in one clean mode at a time:
  - **Standard staging** (`movesToFulfill` + `groupsToCreate` → `publish_assignment_group_changes`)
  - **Transition staging** (`stagedTransitions: StagedGroupTransition[]` → `publish_assignment_group_transitions`)
- If an instructor opens Split Group or Merge Groups while ordinary staged edits exist (or vice
  versa), prompt them to either publish or clear their existing staged edits first (mutually
  exclusive staging modes!).
- Inside Transition staging, `stagedTransitions` is the **single source of truth**—`modProfiles`,
  table preview badges, and the pre-publish confirmation summary are all pure derivations from
  `stagedTransitions`. Each `StagedGroupTransition` carries a stable `clientTransitionId`.
- **Split Group modal** (active group row):
  - `group_config = 'both'`: _"Split into individuals"_ or _"Split into subgroups"_ (including keep
    subset + carve out).
  - `group_config = 'groups'`: _"Split into subgroups"_ only (warns below `min_group_size` with
    instructor override).
  - Supported `repo_mode` (`template_only_staff`, `template_with_student_forks`) when feature gate
    is enabled:
    - Copy repo checkbox (default ON), pinned commit picker when source `main` is ahead of active
      submission (_"Submitted commit (`<sha7>`)"_ default vs _"Latest commit (`<head7>`)"_),
      optional grading checkbox (default ON if source has active submission), diverged solo-repo
      backup warning with per-student opt-out, and incomplete-review warning with
      `manage_review_assignments`-gated cancel checkbox.
- **Merge Groups / Form Group with Work:**
  - Multi-select 2+ active groups in `TableByGroups` → _"Merge Selected Groups"_ into an existing
    selected group (explicitly warning if that target group already has an active submission!) or a
    new group.
  - `CreateNewGroup` (`group_config = 'both'`): when any selected ungrouped student has a ready
    individual repo, offer transitioning directly through `stagedTransitions` with _"Import
    students' individual repositories as `import/<username>` branches"_ (default ON).
- **Pre-publish confirmation modal & provider-aware head resolution:** Extend
  `repository-list-commits/index.ts:35-43` (or add a provider-aware `repository-head-info`
  endpoint supporting both GitHub and Forgejo via `GitProvider` / `ForgejoWrapper`) so previewing
  default-branch heads and diverged solo repos works identically on both providers. Confirmation
  displays exact groups to archive, repos to create/seed, per-source pinned SHAs, branches to
  import, grading dispatches, solo-repo backups, and affected reviews.
  - When an existing target's members changed after the merge was staged, the modal names everyone who will be in
    the group and who was added. Publishing waits until the instructor confirms that list, and a further change
    needs another confirmation.
  - Import branches are previewed as the RPC allocates them: from the student's login on the assignment's git host,
    or the repository's name without one. A name that an earlier import into the group has gets `-job-<number>`,
    and the number exists only after the publish.

### 3. Live observability, refresh, & independent retries

- Update `groups/refreshGroupsAfterWrite.ts:20-26` to refresh `assignmentGroupsWithMembers`,
  `assignment_group_transitions`, and `repository_seed_jobs` together after publish.
- Broadcast `assignment_group_transitions` and `repository_seed_jobs` changes on `class:<id>:staff`.
- Surface distinct status badges on Manage Groups (active + Archived Groups tabs) and
  `manage/assignments/[assignment_id]/repositories/page.tsx`:
  - `Waiting for repo…` (`waiting_for_target` / `waiting_for_repo`)
  - `Copying repo…` / `Importing branches…` (`pending` / `running`)
  - `Copied from <group>` / `Branches imported: alice, bob` (`completed`)
  - `PR opened — merge required` (`pr_opened`, with direct PR link)
  - `PR merged with edits — manual grading review needed` (`pr_merged_modified`)
  - `Target changed — manual review needed` (`target_diverged`)
  - `Handout mismatch — sync source/target first` (`handout_conflict`)
  - `Cancelled (membership changed)` (`cancelled`)
  - `Grading: Reserved / Dispatched / Uncertain / Ingesting / Complete / Failed`
- The page reads the gate through `group_repo_transitions_enabled(p_class_id)`, because instructors can't
  read `system_settings`. It answers only instructors of the class and platform administrators. While it is off, splits and merges change only the groups, and no retry is shown.
- **Instructor/admin-only independent retry RPCs (both enforce `group_repo_transitions_enabled = true`):**
  - `retry_repository_seed_job(p_seed_job_id)` — re-enqueues failed git transfer while preserving
    immutable `expected_target_sha` / `planned_result_sha` and revalidating
    `approved_recipient_profile_ids`.
  - `retry_repository_seed_dispatch(p_seed_job_id)` — retries failed, uncertain, or stale
    (`reserved`/`dispatched`/`ingesting` >15 min) grading dispatch _only_ (bumping
    `dispatch_generation`, never re-running git push!).
  - `get_assignment_seed_job_retry_eligibility(p_class_id, p_assignment_id)` — says for every copy of the
    assignment which of the two retries would be accepted now, with the same roles and conditions. The page
    can't see leases, claims and current recipients, so it asks when the copies change and once a minute while one
    could be retried. The retries check again under locks.

### 4. Independently deployable 4-PR stack & required acceptance tests

Each PR in the stack is self-contained, builds and passes all tests independently, and never
references tables or behaviors introduced in a later PR:

1. **PR 1 — Group archival, stored `repo_slug`, transactional dissolution, historical grading &
   review-deactivation fix (`ADR 3` + `ADR 4 §5`):**
   - `assignment_groups` (`archived_at`, `archived_reason`, `repo_slug` two-pass backfill & total
     allocator rejecting caller-supplied slugs), `assignment_groups_members` nullable `added_by` +
     `added_by_user_id`, `repositories.fork_upstream_repository`,
     `assignment_group_archive_snapshots` (staff + admin RLS), `assignment_group_transitions`.
   - `copy_groups_from_assignment` partial-index + `FOR SHARE` + ordered locking fix; legacy Edge
     Function routing; `publish_assignment_group_changes` Phase 2b & `copy_groups_from_assignment`
     dissolution bodies updated to call `dissolve_or_archive_empty_assignment_group`.
   - Transactional `leave_assignment_group` & `instructor_move_student_between_groups` RPCs
     (`FOR NO KEY UPDATE` membership lock, delete-then-insert moves, no `repository_seed_jobs`
     reference yet!).
   - `delete_assignment_with_all_data` & `scripts/CheckDeletePaths.ts` updated in PR 1 for
     `assignment_group_archive_snapshots` and `assignment_group_transitions`!
   - `_grade_targets_for_submission` historical snapshot preservation + DB write immutability &
     central `_submission_review_recompute_scores` short-circuit +
     `update_review_assignments_on_submission_deactivation()` fix.
   - Complete `archived_at IS NULL` consumer audit + Archived Groups tab in Manage Groups.
2. **PR 2 — Seed storage, `handout-sync-worker` Forgejo transport, `repository_seed` queue, git
   engine & Helm/CI (`ADR 1`, `ADR 2`):**
   - `repositories.provisioning_base_sha` & verified `provisioning_handout_sha` across all creation
     paths.
   - `repository_seed_jobs` (separate partial active-job unique indexes, `seed_ordered_at`,
     `effective_handout_sha`, `reserved_at`, `completed_at`), `repository_git_leases`
     (`ON DELETE NO ACTION`), `repository_seed` + `repository_seed_dlq` queues, readiness-gated
     wakeup trigger + dedicated 5-minute `pg_cron` `seed_repair_sweep`,
     `dissolve_or_archive_empty_assignment_group` & delete-path extensions (`CheckDeletePaths.ts`
     for `repository_seed_jobs` + `repository_git_leases`; reverse `submissions.seed_job_id`
     unlinking arrives with that column in PR 3), `metrics/index.ts`, `maintenance.sh` (queues +
     `group_repo_transitions_enabled` pause/restore).
   - `runGit.ts` Forgejo/branch/ancestry/merge-tree extensions + `seedRepo.ts` bare-repo engine
     (attempt scratch isolation, deterministic rebuild, `state: "all"` PR lookup, confirmed remote
     collaborators) + dedicated Forgejo `pawtograder-git-worker` org team (`includes_all_repositories: true`)
     - `FORGEJO_INTERNAL_URL` separation + authoritative roster lookup across `sync_repo_permissions`,
       `create_repo`, and `github-user-sync` + `enqueue_post_seed_handout_sync` + sync-PR webhook
       lease fencing.
   - Helm Forgejo wiring, 3× disk budget guardrail, overlays, `preview.yml` + `release-images.yml`
     worker image gating, `render-guardrails.sh`, local `npm run worker:git`, and CI `e2e-shard` /
     `tests/e2e/forgejo-coder/run-e2e.sh` wiring.
3. **PR 3 — Grading continuity, dispatch reservations, push-direct ingestion & seed PR
   reconciliation (`ADR 4` + `ADR 1 §4.B.5`, behind feature gate):**
   - `GradingTag.ts` `pawtograder-seed` tag, `RepoPush.ts` tag ignore, `GitHubWrapper.ts` retry
     disable + tag SHA check, `_shared/gradingDispatch.ts`, `ON CONFLICT DO NOTHING` check-run
     upsert.
   - `submissions.seed_job_id` (plus reverse circular-FK unlinking in `delete_assignment_with_all_data`
     and `cleanup_individual_repositories_for_assignment`), monotonic dispatch reservation RPCs,
     `workflow_run` / `action_run_failure` reconciliation, stale-reservation recovery (via
     `COALESCE(dispatched_at, reserved_at)`), `autograder-create-submission` precedence &
     `submissions_insert_hook_optimized` seed bypass, `complete_seed_submission_ingestion_lease`
     (with `p_lease_token` fencing, same-attempt replay, and `seed_ordered_at` pending+active
     newer-submission fence, preserving boolean `complete_submission_ingestion_lease`).
   - Explicit staff push-direct ingestion Edge Function (invoked via Kong) + updated
     `create_push_direct_submission_row` (inserting inactive via `pawtograder.insert_inactive_submission = 'on'`)
     - `service_role` `activate_seed_push_direct_submission`.
   - `github-repo-webhook` `import/split-job-*` merge/close reconciliation (with `planned_tree_sha`
     verification) + missed-webhook PR sweep + `retry_repository_seed_job` /
     `retry_repository_seed_dispatch`.
4. **PR 4 — Atomic `publish_assignment_group_transitions` RPC, Manage Groups Split/Merge UX, &
   live staging validation harness (`ADR 5` + [`group-repo-transitions-validation-plan.md`](./group-repo-transitions-validation-plan.md)):**
   - `publish_assignment_group_transitions` RPC (idempotency, locking, stale-preview checks,
     server-side readiness gate, authoritative reconciliation).
   - Mutually exclusive transition staging in `GroupManagementContext.tsx`, Split/Merge modals,
     pre-publish confirmation, `refreshGroupsAfterWrite.ts` update, live status/retry UI, live
     staging validation script (`scripts/validate-group-repo-transitions-staging.sh`), and enabling
     the feature gate once readiness checks pass.

#### Required acceptance test matrix (verified across PRs 1–4 before enabling feature gate)

- **Migration & `repo_slug`:** Separator-only names (`---`), grandfathered sanitizer collisions,
  renamed groups, archived case variants, suffix collisions (`blue-42`), and pending-archive name
  reservation.
- **Copy & concurrency:** Re-copying identical names, opposite-direction concurrent copies,
  concurrent archive vs join/rename.
- **Historical grading:** Completed and incomplete per-student reviews on archived groups, rubric
  edits & comments after archive, gradebook recalculation for departing students, grader conflict
  checks.
- **Git semantics:** Different template roots, shared forks, multiple roots, non-`main` default
  branches, H1→H2 and H2→H1 handout mismatches (fail-closed `handout_conflict` + fork H1→H2
  reconciliation), post-seed handout sync delivery (`desired_handout_sha = NULL`).
- **Crash & retry:** Crash after backup push, after default-branch push (followed by student commit
  before retry), after PR creation, after dispatch acceptance, and after ingestion claim.
- **PR fallback:** Modified import branch (`pr_merged_modified`), advanced base, squash merge,
  closed-unmerged PR, duplicate webhook, missed webhook sweep.
- **Queue & wakeup:** Target readiness racing publish commit, simultaneous wakeups, duplicate
  messages, expired claims, and membership supersession (`cancelled`).
- **Authorization:** Delegated `manage_groups` TA rejected, platform admin without class enrollment
  attributed via `actor_user_id`, `manage_review_assignments` required for review cancel, changed
  target roster rejected.
- **Grading & activation:** Same-SHA deadline-regrade preview alongside seed run, regression rerun
  precedence, missing check run, duplicate run attempt retry, stale generation ignored, newer
  student submission before seed ingestion, unchanged push-direct SHA, failed ingestion rollback.
- **Deployment:** All six Helm overlays, plain + Cilium NetworkPolicies, Forgejo ingress/egress,
  `preview.yml` worker image build, `maintenance.sh` drain queues, and worker-disabled server-side
  rejection.

## Consequences

- Every PR in the 4-PR stack is independently buildable, testable, and reviewable without forward
  dependencies.
- Mutually exclusive staging + atomic `publish_assignment_group_transitions` + `client_transition_id`
  eliminate partial-success split corruption and lost-response duplicates.
- Authoritative permission sync, server-side readiness gating, and roster revalidation close every
  async window between membership commit and external git/CI execution.
