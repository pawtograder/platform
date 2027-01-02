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
   failed / dispatch_uncertain ──retry_repository_seed_dispatch()──▶ not_requested
   not_requested
        │  seed_reserve_grading_dispatch()  [bumps dispatch_generation, clears claimed_run_*]
        ▼
     reserved ────(HTTP 2xx)────▶ dispatched ────(claim)────▶ ingesting ────▶ completed | failed
        │                              │                          ▲
        ├──(workflow races ahead)──────┼──────────────────────────┘ (idempotent retry on same run_id+attempt)
        ├──(definite 4xx)──▶ failed    │
        └──(timeout / 5xx)─▶ dispatch_uncertain (acks pgmq msg; UI polls/retries via new generation)
   ```
   - **Reservation only from `not_requested`:** A pgmq message can be delivered again after a failed or uncertain
     dispatch. The worker acks such a message without sending anything. Only an instructor's
     `retry_repository_seed_dispatch` makes the job reservable again.
   - **Recording the outcome:** The worker retries the write that follows a dispatch. If it still fails, the message goes
     back into the queue with only the outcome to record, and never dispatches again. A write that changes no row is
     different: the run is already further, or belongs to an older generation.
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
          A submission of **another seed job** supersedes this one only if that job was ordered later
          and its submission is active. When the row was created does not matter, because an earlier
          seed can be graded after a later one.
          A choice of an existing submission since `seed_ordered_at` supersedes the seed too (see the
          promotion-version fence in section 3).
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
    ingested and validated, call `activate_seed_push_direct_submission(p_seed_job_id, p_generation, p_submission_id, p_expected_promotion_version, p_claim_token) RETURNS jsonb`
    (a `service_role`-only RPC—never user-session-gated `submission_set_active` at
    `20261228120000:1564-1576`!) which checks `dispatch_generation`, `approved_recipient_profile_ids`,
    and `seed_ordered_at` newer-submission (pending + active) supersession under the submitter
    advisory + ordinal-counter locks before activating!
  - **Same-SHA handling (`20261124120000:56-60`):** When `(repository_id, sha)` already has a
    push-direct submission (e.g., `skipped_unchanged`), verify the existing row is eligible
    (`NOT is_not_graded`, `NOT is_staged`, `NOT ingestion_pending`, not rejected, has files) before
    routing it through the exact same `activate_seed_push_direct_submission` RPC!
  - **Claim:** The request first calls `seed_claim_push_direct_ingestion(p_seed_job_id, p_generation, p_claim_token)`,
    which moves the job to `ingesting`. Creating the row, activating it and removing it all need the same generation and
    token. The row stays `ingestion_pending` until it is activated, so nothing else can choose it before. A claim counts
    as live for 10 minutes: until then neither the sweep nor an instructor's retry takes the job over. That also holds
    for `dispatch_uncertain`, which only says that the git worker stopped waiting for the request.
  - **Same commit, unusable submission:** An ordinary push of `result_sha` may have left a submission that was rejected or
    never finished. `seed_retire_stale_push_direct_submission` removes it. In one transaction, it checks the claim and the
    recipients again, makes the submission that it displaced active again if none is active, and queues its files for
    deletion. The caller removes files from storage only when it returns `ok`. An active submission is never removed: the
    dispatch then fails, and staff can retry once another submission is active.
  - **Cleanup:** `cleanup_failed_seed_push_direct_submission` removes the row of a failed request and records the error in
    one transaction. It refuses a request that has lost its claim, because a retry may have made a new row for the same
    commit. Claiming, creating and activating each check the recipients again.
  - **Promotion-version fence:** A force push or `submission_set_active` can activate a submission that is older than the
    seed, so `created_at` does not show it. Both record the choice in `push_direct_promotion_versions`
    (`student_promotion_version`, `student_promoted_at`), also when the student pushes back to the commit of a seed that is
    already active. Activating a seed increases only `version`, so an earlier seed
    never counts as a choice of the target. A seed stays inactive (`superseded_by_newer_submission`) if
    `student_promoted_at` is later than its `seed_ordered_at`, or if `student_promotion_version` has grown since the
    caller read it. The caller reads it, then checks that the branch head is still `result_sha`, then activates. If the
    head can't be read, the caller does not assume that it matches: the seed then replaces no submission of the target's.
    A push counts from when it was made (`p_pushed_at`), not from when its webhook came, and only once
    (`p_push_event_id`, kept in `student_push_event_ids`). A late second delivery must not look like a choice made after
    a newer seed. Forgejo's payload has no push time, so there the first delivery counts from its arrival. If it also
    lacks `repository.updated_at`, the id starts with `unstamped:` and a later push of the same commits has the same id.
    Such an id is kept in `unstamped_push_events`, and only until the branch has left its commit, so that going from B to
    A, to B and to A again makes A active. A push to a submission that is already active is recorded too, because staff can have
    activated it by hand, and the push delivered again must not undo their next choice. A push that creates a
    submission is recorded with it (`create_push_direct_submission_row`). This increases `version`, but does not change
    `student_promotion_version` or `student_promoted_at`. Delivered again, it can't undo a later manual selection or a later seed. If no seed made
    the active submission, a push to it is recorded with its id, but not as a choice: `student_promoted_at` stays the
    same, because it may be a second delivery of the push that created a submission before these columns existed. Both
    `version` and `student_promotion_version` increase. A seed that read `student_promotion_version` before the push and
    found the branch at its own commit is then superseded. A seed that reads it after the push is not.
    If the webhook finds the pushed submission active, it passes `p_record_only` on every attempt, and
    `promote_push_direct_submission` normally only records the push. Another submission can become active while the
    webhook runs. The webhook can't tell why without a race, so the function decides under the lock that every activation
    takes. `submission_set_active` stores what it activated in `last_manually_selected_submission_id`.
    `_activate_seed_submission`, a push that creates a graded submission, and a promotion that activates one set it to
    null. If the active submission is the one in that column, it stays, also when it is a seed's that staff selected by
    hand. The push is then recorded without a choice, so that its redelivery is a `duplicate`. Otherwise the branch head
    is still the commit of the pushed submission, and no person selected what replaced it. The function activates the
    pushed submission again and records a choice. This covers a seed's activation and pushes that arrive out of order:
    the student pushes B and then goes back to A, but B's webhook creates its submission only after A's webhook found A
    active. It also covers the case that no submission is active.
    Two deliveries of one push can overlap. The first finds the pushed submission active, staff select another one, and
    the second finds the pushed one inactive and reaches the function first, without `p_record_only`. The first delivery
    therefore notes the push in the same transaction that finds its submission active:
    `lookup_push_direct_submission_for_event` holds the lock that every activation takes, so nobody can select another
    submission between the two. It stores the id in `record_only_push_events`, and the promotion function treats every
    delivery of such a push as if it had `p_record_only`. It does the same for a push whose `p_pushed_at` is earlier than
    `last_manually_selected_at`, if the submission selected then is still active. The lookup notes nothing if the push
    would not be recorded: it is late, the submitter finalized early, the push is recorded already, or the submission is
    inactive, staged, still being ingested or rejected.
    A new note also increases `version`. A promotion that read the version earlier is then `superseded` and checks the
    branch head again, because the branch may have moved to the noted push since. Noting the same push twice increases it
    once.
    `record_only_push_events` maps each noted id to the `version` that noting it produced, and keeps the 100 with the
    highest version. Recording a push removes its own id. An id that starts with `unstamped:` must also go once the
    branch has left that push, because a later push can have the same one. The version tells when that is. A webhook
    reads `version` before it checks the branch head, and passes it as `p_expected_promotion_version` to
    `promote_push_direct_submission` or `create_push_direct_submission_row`. Both remove the `unstamped:` ids of
    pushes to other commits with a version up to that one: they were noted before the branch was seen at this commit. An
    id with a higher version can belong to a push that came after the head check, so it stays. The id of another push to
    the same commit (`split_part(key, ':', 3)`) also stays, whatever its version. Seeing the branch at A after B to A does
    not show that it has left C to A, and a second delivery of C to A must still not undo a manual selection. It does not matter whether the function activates
    anything, because staff may have selected the pushed submission before its webhook runs.
    Both functions also refuse a push if `version` has changed since the webhook read it. `promote_push_direct_submission`
    returns `superseded`, and `create_push_direct_submission_row` returns -1 before it writes anything. The webhook then
    reads `version` and the branch head again, and tries again if the branch is still at the pushed commit. Creation is
    tried four times. After that the webhook fails, and the host can deliver the push again. Creation needs this check because of
    pushes that arrive out of order. Suppose that A is active, and that A to B, C to B and B to C all read version 0. A to B
    inserts B with version 1. If B to C then inserted C with the version that it read, the record of A to B would stay. C to
    B would lose its insert and be recorded beside it, and the student's next push from C to B would be a `duplicate`, with
    C still active. Instead B to C is refused, reads version 1, inserts C and removes every `unstamped:` id of a push to B.
    A seed and a NOT-GRADED push record nothing when they create a submission, so their version is not compared. Without a
    version, `create_push_direct_submission_row` refuses nothing, and removes every `unstamped:` id of a push to another
    commit.
    Two deliveries can both find no submission of a commit, and both call `create_push_direct_submission_row`. The second
    is refused if the first has raised `version` since it was read, and its next insert then fails on the unique index. The function does not raise this, except for a seed. It returns 0 and changes
    no submission, `version`, `student_promotion_version`, `student_promoted_at` or manual selection. It still removes
    ids by the rule above, because other pushes may have been recorded since the first delivery inserted. Suppose that
    a second delivery of A to B waits while the first one inserts B, and B to A is recorded. The branch is at B again when
    the second delivery tries again. It then knows that the branch has left A since. Without this, the next push from B to A
    could be a `duplicate`, and B would stay active. The second delivery always adds its own id if it
    is stamped, because no later push can have a stamped id. It adds an `unstamped:` id only while
    `unstamped_push_events` still has an id of a push to B. The two deliveries can be of different pushes, A to B and C to
    B. If the id of C to B were dropped, its redelivery would undo a manual selection of A. If no id of a push to B is
    left, the student has pushed away from B since, and adding the id would make the next push from C to B a `duplicate`.
    The id is stored with the highest `version` of those ids, or with the one that the delivery read if that is higher, so
    the next push away from B removes them all. A note of that id stays as well. NULL still means that an early finalization
    blocked the push.
    `unstamped_push_events` works the same way for pushes that are recorded. It maps each `unstamped:` id to the
    `version` that recording it produced (or the one above, after a lost insert), keeps the 100 with the highest version, and loses ids by the same rule
    (`_prune_unstamped_push_events`). One last id would not be enough. B's webhook can insert its submission after the
    push back to A was recorded, and B to A and C to A can both be recorded while the branch stays at A. In each case, a
    second delivery of a push to A must not undo a manual selection.
    A `duplicate` also removes the ids that its head check shows to be obsolete, from both columns, and changes nothing
    else. Suppose that A to B was recorded, staff select A, and B to A is noted but not recorded before the branch is at B
    again. That second move from A to B has the id of the first. It is a `duplicate`, and the note of B to A must still
    go, or the next push back to A would not count.
    A promotion of the submission that is active already leaves `last_manually_selected_submission_id` and its time, so a
    late delivery can't make a manual selection look like something else.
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
- A push to the default branch is classified as a seed's merge from GitHub's metadata of the pull request (repository, head
  branch, merge commit), because students and whoever merges can edit the files and the message of the commit. A job
  matches only its own `pr_number`. A job that has none yet matches by branch, also when
  the number is in `pr_closed_numbers`: a merged one was reopened after the retry, and the worker takes it as well.
  The commit is recorded with `created_by = 'manual trigger: group split merge'`, so deadline regrades skip it. The
  classification runs before the push is graded or creates a submission. The commits of a push that the worker makes itself
  are recorded with `created_by = 'manual trigger: group split'` for the same reason (`isDirectSeedPush`).
- Where force pushes are allowed, a student can go back from the merge to its parent and then push the merge again.
  That last push is a fast-forward, and GitHub names the same pull request for it, but it is the student's own push.
  Only the time of the push (`repository.pushed_at`) tells it from the merge. GitHub moves the branch before it sets
  the pull request's `merged_at`, usually by 0 to 2 seconds, so the merge's own push is in
  `[merged_at - 15 s, merged_at]`. A push from a later second is the student's, in whatever order the deliveries arrive.
  For a push in that window, two records decide:
  - `pr_merge_pushed_at` is the time of the merge's own push, saved when it first arrives. A push with another time is not
    the merge.
  - `pr_merge_left_by_sha` maps each commit that a push moved the branch off to the earliest time of such a push. If it has
    the merge commit, only a push from before that time is the merge. The commit did not exist before the merge, so this
    also holds for a time before `merged_at`. A force push off any other commit is saved under that commit and says
    nothing about the merge. A push without a time is the student's once the merge commit is in the map.
- `record_seed_merge_branch_left` saves every force push, because one can arrive before the merge is recorded, and an
  ordinary push only if it leaves the recorded merge or result. A job that has a `pr_number` gets them whatever its
  status, because `findSeedMergePush` matches a failed job by its number too. It keeps the earliest time of each commit:
  the merge's own push is older than the first push off the merge, and no push back is. With a later time, a second force
  push off the merge would let an earlier push back pass for the merge. It keeps at most 20 commits, those with the
  latest of these times, and never drops the recorded merge or result for a newer one.
- `claim_seed_merge_push` saves the merge's commit and time, and checks `pr_merge_left_by_sha` in the same `UPDATE`, so a
  force push that is recorded at the same time can't be missed. Both records are read after GitHub has named the pull
  request, and `recordSeedMergePush` reads them again before and after the claim, because another delivery can write them
  in between.
- With a merge M, a force push D off it and a push back R, all no later than `merged_at`, every order of deliveries in
  which M or D comes before R is classified correctly. A second force push off M changes nothing, whenever it arrives,
  and neither does another delivery of R. If R comes before both, nothing that Pawtograder or GitHub has
  recorded tells it from M: the commit, the pull request and the window are the same. R then counts as the merge, and M,
  which has another time, as the student's push. This takes a force push and a push back between the merge and the second
  of `merged_at`. The same limit applies to a push back without a time that comes before D.
- GitHub's times are whole seconds. When M and D share a second, M counts as the student's push if it is delivered, or
  delivered again, after D. An extra submission can be put right, and a missing one is not noticed.
- The merge is reconciled under the repository's git lease. The default branch is read then, not taken from the webhook.
  The pull request must have been merged into the branch the seed was planned for (`p_base_branch`), and the merge
  commit must be in that branch's first-parent history. When GitHub's comparison leaves out the commits that would tell,
  the job stays `pr_opened` and is tried again. If a handout sync has already moved the repository on, its
  metadata stays.
- A webhook that says the pull request closed without merging can arrive after someone reopened it. The pull request is
  therefore read again under the lease: an open one leaves the job `pr_opened`, and a merged one is reconciled as merged.
- `post_seed_handout_sync_pending` is set in the transaction that completes the job, and cleared in the one that queues
  the handout sync. If the reconciler dies in between, `seed_repair_sweep` queues it.
- A retry of a job whose pull request was closed opens another one. `pr_closed_numbers` keeps the old numbers, so that
  the worker doesn't take the closed pull request for the current one.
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
