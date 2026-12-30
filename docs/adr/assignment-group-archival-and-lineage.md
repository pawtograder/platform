# ADR 3: Assignment group soft-archival, name reuse via stored `repo_slug`, transactional dissolution, and historical grading preservation

Status: accepted (rev 6 — signed off after GPT-6.3-Astra rev 5 review), December 2026.
Part of the Issue #1278 design series:

- **ADR 1:** [`group-repo-transitions-semantics.md`](./group-repo-transitions-semantics.md)
- **ADR 2:** [`git-worker-forgejo-and-repo-seeding.md`](./git-worker-forgejo-and-repo-seeding.md)
- **ADR 3 (this document):** Group soft-archival, stored `repo_slug`, transactional dissolution, and
  historical grading preservation
- **ADR 4:** [`group-split-grading-continuity.md`](./group-split-grading-continuity.md)
- **ADR 5:** [`manage-groups-split-merge-ux.md`](./manage-groups-split-merge-ux.md)

## Context

Issue #1278 highlights a key operational gap when groups are split or dissolved:

> _"If the splitting is done before grading but after submission, the students show up with the new
> empty repos and the older repos must be manually searched for by the TA. If random group names are
> used finding them is quite difficult. The Groups page also does not show groups that are no longer
> active."_

Supporting **archived group-name reuse** alongside soft-archival requires solving seven verified
database and codebase constraints:

1. **Logical `name` vs physical `repo_slug`:** Existing rows include grandfathered collisions and
   separator-only names (`---`) on `none`/`no_submission` assignments (`20260816120000:1167-1308`),
   Forgejo lowercases repo names (`20261118140200:28-32`), `blue-42` can collide with a suffix, and
   asynchronous GitHub/Forgejo archival can leave a remote repo temporarily alive after DB row
   deletion (`GitHubWrapper.ts:2348-2389`, `ForgejoWrapper.ts:531-547`).
2. **`copy_groups_from_assignment` upsert & lock order:** The RPC uses `ON CONFLICT (assignment_id, name)`
   and `FOR KEY SHARE` (`20261122210600:293-322`), which relies on `BEFORE INSERT` allowing
   byte-identical active names to reach conflict arbitration (`20260816120000:1233-1260`) and can
   deadlock on opposite-direction copies under `FOR SHARE` unless assignments are locked in global
   order.
3. **Downstream fork lineage:** Matching prior-assignment groups purely by name can silently change
   an existing downstream assignment's fork upstream if the upstream group is archived and its name
   reused.
4. **Historical grading targets:** The actual grading-target helper is
   `public._grade_targets_for_submission(p_submission_id bigint)` (`20260322100000:21-49`), consumed
   across score recomputation, comment validation, completion/release, completion blocking, grader
   conflicts (`20261225110000:1829-1853`), and `components/ui/rubric-sidebar.tsx:2467-2610`.
   Meanwhile `assignment_groups_members_recompute_grading_reviews` (`20261213120100:597-669`)
   recomputes reviews from current membership, wiping historical per-student totals when a group is
   emptied.
5. **Student SELECT policy on `assignment_groups`:** Enrolled users can read `assignment_groups`
   rows (`20250917002948:1172-1182`), so storing archived former-member rosters directly on
   `assignment_groups` would expose archived rosters to non-staff students.
6. **Lifecycle triggers & direct writes:** `assignment_groups_keep_assignment_and_class` only fires
   on `UPDATE OF assignment_id, class_id` (`20261122210600:95-98`), and direct instructor `INSERT`
   is permitted (`20260222000000:170-179`).
7. **Non-transactional dissolution & unhandled FK:** `assignment-group-leave` and `moveStudent.ts`
   run across separate requests without checking submissions or `assignment_due_date_exceptions`.

## Decision

### 1. Schema: `archived_at`, `archived_reason`, immutable `repo_slug`, & staff-only archive snapshots

Add three columns to `public.assignment_groups`:

- `archived_at timestamptz NULL`
- `archived_reason text NULL CHECK (archived_reason IN ('split', 'merged', 'dissolved', 'empty'))`
- `repo_slug text NULL` (NOT NULL enforced via trigger for repo-provisioning assignments; nullable
  only if an assignment is `none`/`no_submission` with an un-sanitizable name—or deterministically
  populated for every row via the total allocator below so `repo_slug text NOT NULL` never aborts
  migration!)

Create a **staff-only** companion table `public.assignment_group_archive_snapshots` (keeping
archived former-member rosters strictly inaccessible to students under `assignment_groups`'s
enrolled-user SELECT policy!):

- Columns: `assignment_group_id bigint PK REFERENCES assignment_groups(id) ON DELETE NO ACTION`,
  `class_id bigint NOT NULL`, `assignment_id bigint NOT NULL`,
  `former_member_profile_ids uuid[] NOT NULL`, `archived_at timestamptz NOT NULL`,
  `archived_reason text NOT NULL`, `actor_user_id uuid NULL`, `created_at timestamptz NOT NULL`.
- RLS: readable only by class staff (`authorizeforclassgrader(class_id)`) **and** platform admins
  (`EXISTS (SELECT 1 FROM public.user_privileges WHERE user_id = auth.uid() AND role = 'admin')`);
  writable only by `SECURITY DEFINER` lifecycle RPCs.

Also add `public.repositories.fork_upstream_repository text NULL` (persisting the resolved upstream
repo when a fork is created so reusing an archived upstream group's name never silently retargets
existing downstream forks!).

### 2. Total, deterministic, collision-safe `repo_slug` allocator & backfill

1. **Canonical case-insensitive uniqueness:**
   - Enforce **`UNIQUE INDEX unique_assignment_group_repo_slug_lower ON public.assignment_groups (assignment_id, LOWER(repo_slug))`**
     (non-partial! Permanent across active and archived rows, matching Forgejo's case-insensitivity).
   - Replace `unique_assignment_group_name` and `unique_assignment_groups_name_assignment_id` with
     partial unique indexes scoped to active groups:
     - `unique_active_assignment_group_name`: `UNIQUE INDEX (assignment_id, name) WHERE archived_at IS NULL`
     - `unique_active_assignment_group_name_lower`: `UNIQUE INDEX (assignment_id, LOWER(name)) WHERE archived_at IS NULL`
2. **Two-pass migration backfill (preserving every existing physical repository slug first!):**
   - **Pass 1 (reserve all existing physical slugs FIRST):** Scan every `assignment_groups` row that
     already has a row in `public.repositories` (ordered by `(assignment_id, id)`). Extract its
     exact existing physical slug using the actual repo-naming prefix
     `<org>/<course_slug>-<assignment_slug>-group-<existing_slug>` (matching
     `20261224170000:238-253` and `20261118140200:28-32` — NOT `%/-group-`!) and persist
     `repo_slug = <existing_slug>` before touching any unprovisioned group! This guarantees an
     earlier unprovisioned group can never steal a physical slug already owned by a later
     provisioned group.
   - **Pass 2 (allocate remaining unprovisioned groups):** Process remaining rows (`WHERE repo_slug IS NULL`,
     ordered by `(assignment_id, id)`): compute `v_base := public.try_sanitize_repo_name_component(name)`
     (returning `NULL` for separator-only names like `---`, falling back to `'group-' || id::text`),
     and run the deterministic collision loop against all Pass 1 reserved slugs and previously
     allocated Pass 2 slugs.
   - Once every row is populated, set `repo_slug SET NOT NULL` and create
     `unique_assignment_group_repo_slug_lower`.
3. **Deterministic collision-safe allocator (`BEFORE INSERT` in `validate_assignment_group_name`):**
   - Advisory-lock `NEW.assignment_id`.
   - **Always ignore/overwrite any caller-supplied `NEW.repo_slug` on INSERT** so direct instructor
     inserts cannot bypass collision allocation.
   - **Preserve `copy_groups_from_assignment` upsert compatibility:**
     - Reject _case/sanitizer-only_ collisions against active (`archived_at IS NULL`) groups (as
       `20260816120000:1233-1260` does today), while allowing an **exact byte-identical active
       `name`** to pass through to `ON CONFLICT (assignment_id, name) WHERE archived_at IS NULL DO UPDATE`
       (which retains the existing row's immutable `repo_slug` during mentor update!).
     - Compute the exact remaining length budget for **each candidate** from the full repository
       name (`100 - length(course_slug) - 1 - length(assignment_slug) - length('-group-') - length(suffix)`),
       where `suffix` is `''`, `'-' || NEW.id::text`, or `'-' || NEW.id::text || '-' || v_counter::text`
       (using the actual `bigint` ID and counter length, not a fixed 12-char assumption!). Reject
       with a clear validation error if the course+assignment prefix leaves `< 1` character for a
       valid slug (and update `GitHubWrapper.ts:3071-3079` `archiveRepoAndLock` to cap/hash
       `archived-<ts>-<name>` to 100 chars, matching Forgejo's `archivedRepoName`!). Loop candidates
       until `LOWER(candidate)` is absent from:
       - `public.assignment_groups (assignment_id, LOWER(repo_slug))` (active + archived),
       - `public.repositories` for the assignment/class (active + preserved), AND
       - pending remote archives (`forgejo_repo_archives WHERE archived_at IS NULL` and
         `pgmq.q_async_calls` / `q_async_calls_low_priority` `archive_repo_and_lock` messages for
         the class org—preventing adoption of an un-archived remote repo!).
   - **`repo_slug` is immutable once inserted** (renaming a group's display `name` never alters its
     physical `repo_slug`).
4. **Complete single-source-of-truth repo-naming & fork-lookup update (all 12 verified callsites):**
   Update every group repo-name constructor to read `ag.repo_slug` (and fork-source lookups to
   use `r.fork_upstream_repository` for existing forks and `ag.archived_at IS NULL` for new forks). A
   recorded upstream is authoritative: when that repository is gone or failed, the fork is parked with
   an error and never falls back to the group that has the name now:
   - `M/20261224170000_groups_only_no_individual_repos.sql:185-215,245` (`create_all_repos_for_assignment_internal`)
   - `M/20261224150000_assignment_repo_source_guards.sql:617-620,848-868,891` (`publish_assignment_group_changes` & retry lookup)
   - `M/20261118140200_forgejo_group_repos.sql:29-52,212-231` (`forgejo_group_repos_needed`, `save_forgejo_group_repo`)
   - `M/20261222130000_handout_sync_queue_and_routing.sql:394-407` (`queue_repository_syncs`)
   - `F/assignment-create-all-repos/index.ts:307-317,355-364,414-425`
   - `F/_shared/assignmentRepoSource.ts:29-39` & `F/_shared/repoCreationStrategy.ts:157-165`
   - `F/autograder-create-repos-for-student/index.ts:48-58,480`
   - `F/github-user-sync/index.ts:360`
   - `F/assignment-group-create/index.ts:85-90,150-165,280`
   - `F/assignment-group-instructor-create/index.ts:68-73,92-107,147`
   - `publish_assignment_group_transitions` (PR 4)

### 3. Fixing `copy_groups_from_assignment` & deadlock-free locking

- In `public.copy_groups_from_assignment(p_class_id, p_source_assignment_id, p_target_assignment_id)`:
  - Acquire assignment-pair advisory locks in globally consistent order
    (`LEAST(p_source_assignment_id, p_target_assignment_id)` then
    `GREATEST(p_source_assignment_id, p_target_assignment_id)`) before taking **`FOR SHARE`** on
    active source groups (`archived_at IS NULL`)—preventing opposite-direction copy deadlocks!
  - Filter source and target joins strictly by `archived_at IS NULL`.
  - Use `ON CONFLICT (assignment_id, name) WHERE archived_at IS NULL DO UPDATE SET mentor_profile_id = EXCLUDED.mentor_profile_id`
    (preserving target's immutable `repo_slug`).
  - Route the legacy `assignment-group-copy-groups-from-assignment/index.ts` Edge Function through
    the authenticated caller client (`userSupabase.rpc("copy_groups_from_assignment", ...)` at
    line 16), preserving caller authorization and attribution.

### 4. Lifecycle protection, concurrency, transactional dissolution & backfill

1. **Insert + Update lifecycle guard (`BEFORE INSERT OR UPDATE` on `assignment_groups`):**
   - Replace the narrow `UPDATE OF assignment_id, class_id` trigger (`20261122210600:95-98`) with a
     full-row `BEFORE INSERT OR UPDATE` trigger enforcing:
     - `assignment_id` and `class_id` are immutable on UPDATE.
     - Direct non-RPC `INSERT` cannot set `archived_at` or `archived_reason` (must be `NULL`).
     - Direct non-RPC `UPDATE` cannot modify `archived_at`, `archived_reason`, or `repo_slug`.
     - Lifecycle mutations only execute inside `SECURITY DEFINER` RPCs (verified via caller role +
       internal `current_setting` guard, never trusting a client-settable GUC as authorization!).
2. **Deadlock-free guard against joining archived groups (matching Forgejo lock strength!):**
   - `BEFORE INSERT OR UPDATE` trigger on `assignment_groups_members` locks the target
     `assignment_groups` row with **`FOR NO KEY UPDATE`** (matching
     `20261118140200_forgejo_group_repos.sql:119-127,240-248`, which acquires `FOR NO KEY UPDATE`
     after membership insertion—preventing two concurrent Forgejo joins from acquiring `FOR SHARE`
     and deadlocking on upgrade!) before checking `archived_at IS NOT NULL`.
   - `BEFORE INSERT OR UPDATE` triggers on `assignment_group_invitations` and
     `assignment_group_join_request` (which never invoke Forgejo membership triggers) lock the
     target `assignment_groups` row `FOR SHARE` before checking `archived_at IS NOT NULL`. An update
     that only rejects or withdraws a join request checks `archived_at` without a lock: it already
     holds the request row, which approval and archival lock after the group.
3. **Consistent lock ordering & move ordering across ALL group writers:**
   - Lock `assignments FOR SHARE` → affected `assignment_groups FOR UPDATE ORDER BY id` across
     `publish_assignment_group_changes`, `publish_assignment_group_transitions`,
     `leave_assignment_group`, `instructor_move_student_between_groups`, and
     `copy_groups_from_assignment`.
   - **Group-to-group moves ALWAYS execute transactional DELETE-then-INSERT** (respecting
     `UNIQUE (assignment_id, profile_id)` at `20251022011101:128-131`) with
     `pawtograder.suppress_repo_sync = 'on'` and without pre-deactivating individual submissions
     (solo→group relies on `trg_deactivate_individual_on_group_join` `AFTER INSERT` + deferred
     review trigger fix, ADR 4!).
   - **Update legacy dissolution bodies in PR 1:** Preserve the existing 4-arg signature of
     `publish_assignment_group_changes` (`20261224150000:936-994`) and `copy_groups_from_assignment`
     (`20261122210600:371-428`), while updating **both** of their empty-group dissolution loops to
     capture `former_member_profile_ids` and invoke `dissolve_or_archive_empty_assignment_group`!
   - **Update `delete_assignment_with_all_data` & expand `scripts/CheckDeletePaths.ts` in PR 1**
     so deleting an assignment with archived groups cleanly deletes
     `assignment_group_archive_snapshots` and `assignment_group_transitions` before
     `assignment_groups` (no `23503` FK violation!), and `CheckDeletePaths.ts` (currently tracking
     only FKs into `repositories` and `submissions` at `:319-369`) also asserts cleanup for FKs into
     `assignment_groups`!
   - **Platform-admin membership attribution & notification fallback:** Make
     `assignment_groups_members.added_by` nullable (`DROP NOT NULL`) and add `added_by_user_id uuid NULL`
     (populated from `auth.uid()`) so unenrolled platform admins can insert memberships cleanly, AND
     update `notification_assignment_group_member_trigger` (`20260311000000:28-36`) and
     `components/notifications/notification-teaser.tsx:357` to render `"an administrator"` whenever
     `added_by IS NULL` (never `"added by null"`!).
4. **Shared transactional helper `public.dissolve_or_archive_empty_assignment_group(p_group_id, p_reason, p_former_member_ids, p_actor_user_id)`:**
   - **Soft-archive** (`archived_at = now()`, `archived_reason = p_reason`, plus insert into
     `assignment_group_archive_snapshots`) whenever the emptied group has **any** of:
     - any `submissions` row (`assignment_group_id = p_group_id` or via `repositories.id`),
     - any `assignment_group_transitions` row referencing it,
     - any `repository_seed_jobs` row referencing it or its repository (added in PR 2),
     - any `assignment_due_date_exceptions` row (#1545), or
     - any other repository whose `fork_upstream_repository` names one of the group's repositories.
     - Revoke all student collaborators (`enqueue_github_sync_repo_permissions` with `[]` /
       `forgejo_group_repo_revocations`), delete pending invitations & join requests, and keep the
       repository intact.
   - **Hard-delete** only when none of the above exist: delete invitations & join requests, archive
     & delete repository (`enqueue_github_archive_repo` / Forgejo delete-trigger +
     `delete_repository_rows`), and delete `assignment_groups`.
5. **Transactional leave & move RPCs:**
   - Unify `assignment-group-leave/index.ts` (GitHub + Forgejo) onto one transactional RPC
     `leave_assignment_group(p_membership_id)` that locks assignment → group, captures
     `p_former_member_ids`, deletes membership, and calls `dissolve_or_archive_empty_assignment_group`
     (fixing the submission-destroying leave bug!).
   - Move `assignment-group-instructor-move-student/moveStudent.ts` into a transactional RPC
     `instructor_move_student_between_groups(...)` using the same locking, helper, and
     transactional delete-then-insert move order (suppressing intermediate repo sync and relying on
     `trg_deactivate_individual_on_group_join` `AFTER INSERT` for solo→group, ADR 4).
6. **Migration backfill for pre-existing 0-member groups:**
   - Mark pre-existing 0-member `assignment_groups` with submissions or due-date exceptions as
     `archived_at = now(), archived_reason = 'empty'`.
   - Best-effort populate `assignment_group_archive_snapshots.former_member_profile_ids` from
     `public.audit` using its actual columns (`"table" = 'assignment_groups_members'`,
     `old IS NOT NULL AND new IS NULL`, `(old->>'assignment_group_id')::bigint`), falling back to
     `'{}'::uuid[]` (rendered as _"Former members not recorded"_ when audit retention has rolled).

### 5. Historical grading preservation (exact consumers & semantics)

Define clear, explicit boundaries between **historical archived reviews** and **live gradebook
ownership**:

- **Archived reviews are immutable historical snapshots (enforced at DB write AND central recompute boundaries!):**
  - Update `public._grade_targets_for_submission(p_submission_id bigint)` (`20260322100000:21-49`):
    when a submission belongs to a group with `archived_at IS NOT NULL`, resolve targets from
    `assignment_group_archive_snapshots.former_member_profile_ids` instead of (empty)
    `assignment_groups_members`.
  - **Enforce write immutability in DB triggers & exclude archived groups from assignment-wide release/bulk writers:**
    - Add `BEFORE INSERT OR UPDATE OR DELETE` guards on `submission_reviews`,
      `submission_file_comments`, `submission_comments`, `submission_artifact_comments`, and
      `submission_regrade_requests` rejecting mutations to any submission belonging to an archived
      group (`archived_at IS NOT NULL`, unless executed by assignment/class cascade deletion)—preventing
      authorized graders (`20261207120100:762-790`) from mutating frozen historical reviews!
    - **Exclude archived groups (`ag.archived_at IS NULL`) from all assignment-wide release,
      unrelease, and bulk review writers** so a frozen archived review can NEVER abort releasing
      live grades for the rest of the assignment:
      - `release_all_grading_reviews_for_assignment` / `unrelease_all_grading_reviews_for_assignment`
        (`20260811130000_release_grading_review_only.sql:119-159`)
      - `release_code_walk_reviews_for_assignment` / `unrelease_code_walk_reviews_for_assignment`
        (`20261020120000_release_code_walk_reviews_for_assignment.sql:43,75`)
      - Release authorization / bulk review policies (`20261207120100:198-218`) and bulk review
        assigners.
      - Include explicit SQL tests releasing and unreleasing live reviews on an assignment that also
        contains frozen archived-group reviews!
  - **Short-circuit central recomputation:** In `_submission_review_recompute_scores`
    (`20261213120100:729-766`) AND `_recompute_grading_reviews_after_group_membership_change()`
    (`20261213120100:597-669`), return early without mutating `submission_reviews` whenever the
    submission's group has `archived_at IS NOT NULL` (protecting archived reviews even when
    assignment rubric totals are edited later!). Still execute the second loop of
    `_recompute_grading_reviews_after_group_membership_change()` (`enqueue_gradebook_row_recalculation`)
    for every departed or moved student so their active gradebook row updates immediately.
  - Update all verified consumers of `_grade_targets_for_submission` / group membership for
    archived submissions:
    - Score calculation & rubric recomputation (`20261213120100:120-125,407-440,672-762,1068-1080`)
    - Comment target validation (`20261213120100:451-515`)
    - Completion validation (`20261213120200:104,178,495,750`)
    - Grader conflict checks (`20261225110000:1829-1853`) — check `former_member_profile_ids` so
      conflicts remain enforced on archived-group submissions!
    - Rubric sidebar (`components/ui/rubric-sidebar.tsx:2467-2479,2570-2610`) — display historical
      member names from `assignment_group_archive_snapshots` in read-only/historical banner mode for
      archived groups.
  - **Current gradebook views (`20261213120100:1093-1106`) and student RLS continue using current
    `assignment_groups_members` only**, so archived group submissions never double-count alongside
    new split submissions or leak to former members via live RLS.
  - Documented limitation: `former_member_profile_ids` captures the last active roster at archival
    time (it cannot retroactively reconstruct members who left in an earlier transaction before
    archival).

### 6. Transition lineage (`public.assignment_group_transitions`) & complete `archived_at IS NULL` audit

- Create `public.assignment_group_transitions` (`id`, `class_id`, `assignment_id`,
  `client_transition_id uuid`, `request_fingerprint text`, `transition_type`, `actor_user_id uuid NOT NULL`,
  `actor_profile_id uuid NULL`, `source_group_ids bigint[]`, `target_group_ids bigint[]`,
  `affected_profile_ids uuid[]`, `snapshot_members jsonb`, `options jsonb`, `created_at`), with
  `UNIQUE (assignment_id, client_transition_id)` for idempotent lost-response retries, staff +
  platform-admin RLS (`authorizeforclassgrader(class_id) OR EXISTS (SELECT 1 FROM public.user_privileges WHERE user_id = auth.uid() AND role = 'admin')`),
  and `class:<id>:staff` realtime broadcast.
- Keep `useCourseController` able to resolve archived groups for historical views, while explicitly
  filtering `archived_at IS NULL` in **every** active-group consumer:
  - **SQL:** `publish_assignment_group_changes` (name check, Phase 2b, fork lookup),
    `copy_groups_from_assignment`, `create_all_repos_for_assignment_internal`,
    `forgejo_group_repos_needed`, `queue_repository_syncs`, `create_all_manual_submissions_for_assignment`,
    `20260530120200:2215-2237`, `grade_students_without_submissions` (`20260707120000:190-203,283-299`),
    release-date clearing guard (`20261031120000:774-788`), config health counts
    (`20261224150000:1373-1376`), repository requeue (`20261226100000:995-1062,1221-1245`).
  - **Edge Functions & CLI:** `assignment-group-create`, `assignment-group-instructor-create`,
    `assignment-group-join`, `assignment-group-approve-request`, `cli/commands/repos.ts:99-129`,
    `cli/commands/assessment.ts:1107`, `cli/commands/reviews.ts:590-620,742,1195`.
  - **Frontend:** `manageGroupWidget.tsx` (`JoinGroupButton`), `groups/page.tsx` (active views +
    dedicated **Archived Groups** tab), `repositories/page.tsx` (archived badge),
    `createSubmissionForStudentDialog.tsx:40-58`, `reviews/assignReviewModal.tsx:187-204,283`,
    `reviews/bulk-assign/page.tsx:251,1037,1242`, `useCourseController.tsx:1110-1125`,
    `useAssignment.tsx:466` (exclude archived groups from active submission pools unless archived
    filter is enabled!), `lib/ssrUtils.ts:509,646`, `regrade-late-commits/page.tsx:124`,
    `ReviewsTable.tsx`, and emails / due-date-exceptions pages.

## Consequences

- Full archived group-name reuse works safely across GitHub and Forgejo with zero migration breaks
  on separator-only/grandfathered rows, zero copy deadlocks, and zero silent fork retargeting.
- Archived rosters live in a staff-only snapshot table, preserving historical per-student grading
  and grader-conflict checks without exposing archived rosters through student group RLS.
- Every dissolution path is atomic and locked in consistent assignment → group order.
