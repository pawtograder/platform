# ADR 1: Group split and merge transition topology and git semantics

Status: accepted (rev 6 — signed off after GPT-6.3-Astra rev 5 review), December 2026.
Part of the Issue #1278 design series:

- **ADR 1 (this document):** Transition topology and git semantics
- **ADR 2:** [`git-worker-forgejo-and-repo-seeding.md`](./git-worker-forgejo-and-repo-seeding.md)
- **ADR 3:** [`assignment-group-archival-and-lineage.md`](./assignment-group-archival-and-lineage.md)
- **ADR 4:** [`group-split-grading-continuity.md`](./group-split-grading-continuity.md)
- **ADR 5:** [`manage-groups-split-merge-ux.md`](./manage-groups-split-merge-ux.md)

## Context

When an instructor splits a group or regroups students on a group assignment, Pawtograder provisions
fresh repositories from the handout template (or reuses an untouched prior individual repository),
discarding committed work from their previous repository.

Six existing codebase invariants constrain how git transfers must work:

1. **Template-generated repositories have unrelated root SHAs.** Under `template_only_staff`
   (GitHub `POST /repos/{template}/generate` and Forgejo `ensureRepoFromTemplate`), each repository
   gets a distinct root SHA, so naive cross-repo branch pushes fail `git merge` and block Pull
   Requests.
2. **Default GitHub branch protection blocks force-pushes.** `applyBranchProtectionRuleset()`
   (`supabase/functions/_shared/GitHubWrapper.ts:2556-2575`) sets `blockForcePush: true` with
   `bypass_actors: []`.
3. **Default branch names are not always `main`.** `GitHubWrapper.ts:2089-2110` resolves the actual
   `default_branch` per repository.
4. **Pre-existing individual repositories persist on `group_config = 'both'`** with
   `UNIQUE (git_provider, repository)` and `submissions.repository_id ON DELETE NO ACTION`.
5. **Post-#1537 `group_config = 'groups'` assignments forbid individual repositories.**
6. **Handout synchronization couples `synced_handout_sha`, `synced_repo_sha`, `desired_handout_sha`,
   and `sync_blocked_at`.** `queue_repository_syncs()` (`20261222130000:470-489`) only queues an
   ordinary sync when `p_force OR desired_handout_sha IS NULL OR desired_handout_sha <> latest_template_sha OR sync_blocked_at IS NOT NULL`,
   and `github-async-worker/index.ts:3138-3155` requires `synced_handout_sha` and `synced_repo_sha`
   to move together.

## Core End-to-End Invariant

Across the boundary between the committed membership transaction and asynchronous git/CI operations,
every seed job binds and continuously revalidates four facts:

1. **Approved source:** immutable `(source_repository_id, source_sha, source_submission_id, source_handout_sha)`.
2. **Approved recipients:** immutable sorted `approved_recipient_profile_ids uuid[]` matching the
   current active membership of `target_group_id` (or solo `target_profile_id`) before git mutation,
   PR reconciliation, grading dispatch, and submission activation.
3. **Approved Git tree:** immutable `planned_tree_sha` (verified before push and on any seed-PR
   merge before authorizing staff-triggered grading).
4. **Approved submission:** explicit generation-checked run reservation and activation verification
   (ADR 4).

## Decision

### 1. Scope: instructor/admin-only via Manage Groups; supported `repo_mode` values

- Repo content transfers on split and merge are **instructor/admin-only**, initiated exclusively
  through Manage Groups (`publish_assignment_group_transitions`, ADR 5). Delegated `manage_groups`
  TAs and student self-service endpoints (`assignment-group-create`, `join`, `approve-request`,
  `leave`) never trigger repo seeding or staff-triggered grading.
- **Supported `repo_mode` values in v1:** `template_only_staff` and `template_with_student_forks`.
- **Unsupported `repo_mode` values in v1:** `none`, `no_submission`, and
  `fork_from_prior_assignment` (Manage Groups hides/disables seeding and the RPC rejects
  `seed_repos = true` for these modes).
- **Transferred git scope:** Transfers copy the **pinned commit's working tree and reachable commit
  history** from the source default branch. Other source branches, tags, Git LFS objects, and
  external submodules are out of scope.

### 2. Two git primitives cover every instructor transition path

| Instructor transition                           | Valid `group_config` | Target repos                                | Git primitive                                    |
| ----------------------------------------------- | -------------------- | ------------------------------------------- | ------------------------------------------------ |
| Split Group → Individuals                       | `both`               | Each departing student's individual repo    | `seed_main` from pinned source commit            |
| Split Group → Subgroups (new groups)            | `groups`, `both`     | Each new subgroup's repo                    | `seed_main` from pinned source commit            |
| Split Group → Keep subset + carve out           | `groups`, `both`     | Newly split-off individual(s) / subgroup(s) | `seed_main` from pinned source commit            |
| Merge Individuals → New Group                   | `both`               | New group repo                              | `import_branch` per student with work            |
| Merge Groups → New or Existing Group            | `groups`, `both`     | Target group repo                           | `import_branch` per contributing group with work |
| Move Individual / Group member → Existing Group | `both` / `groups`    | Existing destination group repo             | `import_branch` (opt-in)                         |

### 3. Pinning `source_sha`, handout provenance, and verified `provisioning_base_sha`

1. **Pin `source_sha` & `source_handout_sha` at transition publish time:**
   - On a **Split** where the source group has an active submission and `trigger_submission = true`,
     default `source_submission_id` and `source_sha` to the active submission's `id` and `sha`. If
     the source default branch head is newer, Manage Groups shows both SHAs so the instructor
     explicitly picks _"Submitted commit (`<sha7>`)"_ (default) or _"Latest commit (`<head7>`)"_.
   - For pre-submission splits and merges, Manage Groups resolves and passes the previewed source
     default branch head SHA (validated by the RPC/worker; persisted immutably as `source_sha`
     before any remote mutation).
   - **Verified handout provenance (`verified_handout_sha`):** Add
     `verified_handout_sha text NULL` on `public.repositories`, written **only** when (a) a newly
     created repository's initial tree SHA is verified to equal the handout commit's tree SHA
     (setting `provisioning_base_sha`, `provisioning_handout_sha`, `verified_handout_sha`, AND
     `synced_repo_sha` on **both** GitHub and Forgejo fresh-creation paths, including
     `forgejo-reconciler/reconcile.ts:215-219` and `20261118140200_forgejo_group_repos.sql:225-231`),
     OR (b) a subsequent handout sync explicitly verifies and delivers that handout revision. Never
     treat optimistic, unverified `synced_handout_sha` values written by legacy provisioning paths
     (`20261224150000:148-150`, `github-async-worker:1915-1933`, `github-user-sync:570-598`) as
     trusted provenance!
   - **Handout provenance of the pinned commit (`source_handout_sha`):** Let
     `v_ref_sha := COALESCE(source_repo.synced_repo_sha, source_repo.provisioning_base_sha)`.
     `source_handout_sha` equals `source_repo.verified_handout_sha` ONLY when
     `source_repo.verified_handout_sha IS NOT NULL` AND `v_ref_sha IS NOT NULL` AND
     (`source_sha === v_ref_sha` OR `git merge-base --is-ancestor v_ref_sha source_sha`). Otherwise
     fall back to `source_repo.provisioning_handout_sha` if
     `source_sha === source_repo.provisioning_base_sha`, else `NULL` (unknown)—never falsely
     attribute an unverified or newer handout SHA to an older commit!
     The RPC has no git history, so it fills in `source_handout_sha` only when the SHAs are equal. The
     worker derives it otherwise, in its first attempt (`#deriveSourceHandout` in
     `_shared/gitSync/seedRepo.ts`), and saves it with the plan. A retry uses the saved value, also when
     it is `NULL`.
   - **`verified_handout_sha` belongs to `synced_repo_sha`:** `update_repository_metadata_with_lease`
     clears `verified_handout_sha` when it writes a new `synced_repo_sha` without a verified handout, e.g.
     after GitHub merged another upstream revision than the one that was asked for. Copies of that
     repository then have an unknown handout, not the one from before the sync.
2. **Verified immutable `repositories.provisioning_base_sha`:**
   - Add `provisioning_base_sha text NULL` and `provisioning_handout_sha text NULL` to
     `public.repositories`.
   - Write `provisioning_base_sha` **only** when a brand-new repository is freshly generated from
     the handout (GitHub `createRepo` returning fresh creation — NOT when adopting an existing
     nonempty repo at `GitHubWrapper.ts:2348-2417`; Forgejo `ensureRepoFromTemplate` returning HTTP
     `201 Created` with initial head SHA queried immediately — NOT on HTTP `409 Conflict` adoption
     at `ForgejoWrapper.ts:534-547`).
   - Write `provisioning_handout_sha` **only** when the freshly provisioned repository's initial
     tree SHA is verified to equal the handout commit's tree SHA (never blindly copying
     `assignment.latest_template_sha` after creation, since the template can advance mid-creation
     at `github-async-worker/index.ts:1909-1949`). Leave `provisioning_handout_sha = NULL` whenever
     that tree match cannot be verified.
   - Wire all provisioning entrypoints: `github-async-worker/index.ts`, `assignment-create-all-repos/index.ts`,
     `github-user-sync/index.ts`, `autograder-create-repos-for-student/index.ts`, and
     `forgejo-reconciler/reconcile.ts`. Leave both columns `NULL` whenever adoption makes
     provenance uncertain. Never overwrite them on subsequent handout syncs.

### 4. Exact git graph semantics & retry safety

Let `source_branch` and `target_branch` be the resolved default branches of source and target
(never hardcoded to `main`), `S_sha` be the pinned `source_sha` fetched with **full history**
(never `--depth 1`), and `T_head` be the target default branch SHA.

#### A. Untouched-source detection

- Source is considered untouched only when provenance is verified:
  - `source.provisioning_base_sha IS NOT NULL` and `S_sha === source.provisioning_base_sha` (or
    `tree(S_sha) === tree(source.provisioning_base_sha)` with no commits beyond it), OR
  - `source.provisioning_base_sha IS NULL` and `source_handout_sha IS NOT NULL` and
    `tree(S_sha) === tree(source_handout_sha)` (verified against template repo).
- When provenance is unknown (`provisioning_base_sha IS NULL` and `source_handout_sha IS NULL`),
  treat the source as potentially containing student work (never silently skip).
- **When untouched:**
  - `import_branch`: mark `skipped_unchanged` and push no branch.
  - `seed_main`: if `tree(S_sha) === tree(T_head)`, mark git transfer `skipped_unchanged`; if
    `trigger_submission = true`, still persist `seed_ordered_at = now()`, `result_sha = T_head`,
    and `planned_tree_sha = tree(T_head)` and proceed with staff-triggered grading dispatch (ADR 4).

#### B. `seed_main` (Split — strict fast-forward, complete pre-mutation plan)

1. **Early target divergence guard (pre-existing target repos):**
   - For targets whose repository already existed at publish preview (e.g., pre-existing solo repo
     on `both`), Manage Groups captures and passes `preview_target_sha` into the RPC, which persists
     `expected_target_sha = preview_target_sha` at publish time! If a student pushes between
     instructor preview and worker execution, `current_head !== expected_target_sha` is caught
     immediately (`status = 'target_diverged'`) rather than silently overwriting the student's
     intervening commit.
   - For newly provisioned targets (`expected_target_sha IS NULL` at publish), the worker observes
     `T_head` once target readiness is reached (verifying `T_head === target.provisioning_base_sha`
     when known, else failing `target_diverged` if a student already pushed before seeding!).
   - `import_branch` has the same guard when `expected_target_sha` was set at publish: an import that is
     not planned yet stops with `target_diverged` when the target has moved. The worker never replaces a
     value set at publish. Once the import is planned, later pushes to the target don't stop it, because an
     import replaces nothing. Without an approved commit, the import goes onto the current head.
2. **Pre-existing diverged solo repo (`group_config = 'both'`):**
   - Only allowed when the instructor confirmed `allow_replace_solo_profiles` for that student in
     the Split modal.
   - Deterministic backup ref: `backup_branch = 'archive/pre-split-job-' || seed_job_id`.
   - Recovery guidance displayed in UI/docs: `git checkout <backup_branch> -- <path>` or
     `git cherry-pick <sha>` (explicitly not `git merge`, since `T_head` becomes parent 1 of `C`).
3. **Deterministic seed commit `C` & handout reconciliation (including fork mode):**
   - Author/committer: `Pawtograder <noreply@pawtograder.com>`, timestamp = `seed_job.created_at`.
   - **Target tree selection:**
     - Let `target_verified_handout = target.verified_handout_sha ?? target.provisioning_handout_sha`
       (never consulting unverified optimistic `target.synced_handout_sha`!). The fallback holds only while
       `synced_repo_sha` is `NULL` or `provisioning_base_sha`. After a later sync that was not verified, the
       target's handout is unknown, and fork mode stops with `handout_conflict`.
     - If `source_handout_sha` and `target_verified_handout` are equal (or target is on same/unknown
       handout in template mode), `seed_tree = tree(S_sha)`.
     - **Fork-mode H1→H2 edge case (`repo_mode = 'template_with_student_forks'`):** If `target`
       already contains newer verified handout `H2 = target_verified_handout` while `S_sha` is on
       older `H1 = source_handout_sha`, a raw two-parent commit with `tree(S_sha)` would leave `H2`
       as an ancestor of `C` while replacing its files with `H1`, causing GitHub's
       `mergeForkUpstream` to think `H2` is already merged! Therefore, in fork mode when
       `source_handout_sha = H1 !== H2 = target_verified_handout`, compute
       `git merge-tree --write-tree --merge-base=H1 H2 S_sha` in the bare repo: if exit 0, use the
       merged `H2`-updated tree (and set `effective_handout_sha = H2`); if exit 1 (conflict) or
       unavailable, fail closed with `status = 'handout_conflict'` so the instructor can sync the
       source repo first.
   - **Parents:**
     - If `git merge-base --is-ancestor T_head S_sha` is true (fork-mode untouched target) and
       `seed_tree === tree(S_sha)`: `C = git commit-tree <seed_tree> -p <S_sha>`.
     - Otherwise: `C = git commit-tree <seed_tree> -p <T_head> -p <S_sha>`.
   - Assert `git merge-base --is-ancestor T_head C` before pushing (do not rely on
     `--force-with-lease` alone to guarantee fast-forward ancestry).
   - Commit message carries `[skip ci]` (ONLY on `seed_main`, never on `import_branch`) and
     provenance trailers (`Pawtograder-Transition-Id`, `Pawtograder-Seed-Job-Id`,
     `Pawtograder-Source-Repo`, `Pawtograder-Source-Sha`).
4. **Persist the complete deterministic reconstruction plan BEFORE ANY remote mutation (including backup push):**
   - Persist **all** deterministic reconstruction inputs—`(source_sha, source_handout_sha, expected_target_sha, effective_handout_sha, planned_result_sha = C, planned_tree_sha = seed_tree, backup_branch, seed_ordered_at = now())`—via
     conditional `UPDATE ... WHERE planned_result_sha IS NULL` before touching the remote. (The
     job's immutable `created_at` is the deterministic commit timestamp.)
   - **Attempt-specific scratch isolation:** Every worker attempt runs in its own scratch directory
     `/work/jobs/<job_id>-<attempt_uuid>` (matching `gitSync/engine.ts:358-365`).
   - **Backup step (when `backup_branch IS NOT NULL`):** check `ls-remote` for `backup_branch`: if
     absent, push `expected_target_sha:refs/heads/<backup_branch>` with empty lease; if already
     present, verify it equals `expected_target_sha` (fail with conflict if it points elsewhere!).
   - **Retry / crash recovery (including crash after backup push or pod replacement):**
     - Re-fetch source and target into fresh attempt scratch so all remote objects exist locally.
     - Revalidate `approved_recipient_profile_ids` against live DB membership and confirm remote
       collaborators match before pushing (ADR 2).
     - If a crash occurred after backup push (or pod replacement) before `C` reached the remote,
       **deterministically rebuild `C`** from the persisted inputs (`source_sha`,
       `expected_target_sha`, `effective_handout_sha`, `created_at`) and assert
       `rebuilt_sha === planned_result_sha` before pushing!
     - Check `current_head === planned_result_sha` OR
       `git merge-base --is-ancestor planned_result_sha current_head`: if true, the prior push
       already landed (possibly with newer student commits on top) → reconcile `result_sha = planned_result_sha`,
       finalize sync metadata if not yet applied, and continue to dispatch without pushing!
     - Else if `current_head !== expected_target_sha`: stop immediately with
       `status = 'target_diverged'` (never recompute a seed against a newer target head!).
     - Else push `planned_result_sha:refs/heads/<target_branch>` with
       `--force-with-lease=refs/heads/<target_branch>:<expected_target_sha>`.
5. **Protected-branch PR fallback (`protect_require_pull_request = true`):**
   - Do **not** add a global `Integration` bypass actor to managed GitHub rulesets.
   - Before opening a PR (or retrying after a crash where `pr_number` was not yet persisted), query
     GitHub PRs with **`state: "all"`** (open, closed, and merged!) filtered by head branch
     `import/split-job-<seed_job_id>` so an immediately merged (including squash-merged!) or closed
     PR is reconciled accurately rather than opening a duplicate PR or re-pushing.
   - If direct push to `target_branch` fails with `GH006`/`GH013` and no PR exists yet, push
     `planned_result_sha` to `refs/heads/import/split-job-<seed_job_id>` and open a Pull Request
     into `target_branch`, recording `status = 'pr_opened'`, `pr_number`, `pr_url`.
   - **Verified PR webhook reconciliation (`github-repo-webhook`):**
     - Handle `pull_request` `closed` events for `import/split-job-<id>` in a dedicated handler
       **before** the existing `sync-to-*` `if (!merged) return` guard (`github-repo-webhook/index.ts:2754-2788`).
     - If `merged === false`: transition job from `'pr_opened'` to `'failed'` (`"Seed PR closed without merging"`).
     - If `merged === true`: validate `(git_provider = 'github', repository_id, pr_number, head.repo.full_name === repo, head.ref === 'import/split-job-' + job_id, base.ref === target_default_branch)`,
       revalidate `approved_recipient_profile_ids`, AND verify `tree(merge_commit_sha) === planned_tree_sha`!
       - If `tree(merge_commit_sha) === planned_tree_sha`: transition to `'completed'`, record
         `result_sha = merge_commit_sha`, update handout sync metadata, and enqueue/trigger grading
         if `trigger_submission = true`.
       - If `tree(merge_commit_sha) !== planned_tree_sha` (someone edited the PR branch or resolved
         conflicts during merge): transition to **`'pr_merged_modified'`** and **do NOT**
         auto-dispatch staff-triggered grading (surface to instructor for manual review/trigger).
     - Suppress ordinary push-direct ingestion for the merge push of an active `import/split-job-*`
       PR (`RepoPush.ts` / `PushDirectSubmission.ts`) so a human PR merge cannot race the seed PR
       reconciliation handler, and add a periodic reconciliation sweep for open seed PRs in case a
       webhook delivery is missed.
6. **Post-seed handout sync metadata (fixes `queue_repository_syncs` suppression bug & keeps `verified_handout_sha` accurate!):**
   - After `seed_main` lands `result_sha` (fenced by the repo lease owner token, ADR 2), update the
     target `repositories` row atomically:
     - `synced_handout_sha = effective_handout_sha` (either verified `source_handout_sha`, or `H2`
       if fork H1→H2 merge-tree succeeded, or `NULL` if unknown)
     - `verified_handout_sha = effective_handout_sha` (atomically updated when verified, or cleared
       to `NULL` when `effective_handout_sha` is unknown so stale pre-seed provenance never
       survives!)
     - `synced_repo_sha = result_sha`
     - **`desired_handout_sha`**:
       - If `effective_handout_sha IS NOT NULL AND effective_handout_sha = assignment.latest_template_sha`:
         set `desired_handout_sha = effective_handout_sha` (already up to date).
       - **Otherwise** (source was on older `H1` while assignment is on `H2`, or handout unknown):
         set **`desired_handout_sha = NULL`** (so `queue_repository_syncs()` at
         `20261222130000:470-489` **will** pick it up via `desired_handout_sha IS NULL` instead of
         skipping it!) AND on GitHub call a dedicated `service_role` SQL helper
         `enqueue_post_seed_handout_sync(p_repository_id)` (bypassing `queue_repository_syncs`'s
         instructor caller-auth check safely!) after releasing the repo lease. On Forgejo (which
         `queue_repository_syncs` excludes), leaving `desired_handout_sha = NULL` flags the repo as
         needing handout reconciliation without calling the GitHub-only sync queue.
     - `sync_blocked_at = NULL`, `sync_block_reason = NULL`, `sync_data = NULL`.
   - Also fence `github-repo-webhook/index.ts:2861-2892` (`sync-to-*` PR merge metadata update)
     against active `repository_git_leases` and expected `synced_repo_sha` so a late sync-PR
     webhook cannot overwrite post-seed sync metadata.

#### C. `import_branch` (Merge / Regroup — fail-closed on handout conflicts, NEVER `[skip ci]`)

1. **Branch naming:** `import/<sanitized-slug>` (student git login for individual sources, or
   `import/group-<sanitized-group-name>` for group sources; disambiguated with `-job-<seed_job_id>`
   if ref exists from another job, persisted as immutable `target_branch` before pushing).
2. **NEVER include `[skip ci]` on `import_branch` commits** (so fast-forwarding `import/<slug>` into
   `main` on Forgejo still triggers grading normally).
3. **Baseline matrix (fail-closed — `T_base` is ALWAYS handout-only `provisioning_base_sha`, NEVER post-student `synced_repo_sha`!):**
   Because `synced_repo_sha` can include target student commits made prior to a handout sync
   (`handoutSyncPush.ts:110-117`, `github-async-worker/index.ts:3173-3176`), parenting an import
   commit on `synced_repo_sha` would cause merging `import/<slug>` to fast-forward and **delete
   target-only student files**. Therefore:

   - `T_base = target.provisioning_base_sha` (guaranteed handout-only, zero target student commits).
   - `H_orig = target.provisioning_handout_sha` (verified handout tree at `T_base`).
   - `T_H = target.verified_handout_sha ?? target.provisioning_handout_sha` (verified currently
     delivered handout on target—never trusting unverified optimistic `synced_handout_sha`!).
   - `S_H = source_handout_sha` (verified handout on pinned `S_sha`).

   | Case                                                                                                                                                                                          | Condition                                                                                                                                        | Action                                                                                                                                                                                                                                                                                                                    |
   | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Already integrated                                                                                                                                                                            | `is_ancestor(S_sha, T_head)`                                                                                                                     | Mark `skipped_unchanged` (nothing new to merge).                                                                                                                                                                                                                                                                          |
   | Shared fork ancestry                                                                                                                                                                          | `T_base IS NOT NULL AND is_ancestor(T_base, S_sha)`                                                                                              | Push `S_sha` directly to `refs/heads/<target_branch>`.                                                                                                                                                                                                                                                                    |
   | Same or compatible handout on handout-only `T_base`                                                                                                                                           | `T_base IS NOT NULL AND H_orig IS NOT NULL AND S_H IS NOT NULL` AND (`S_H = H_orig` OR (`S_H = T_H` where target already synced `H_orig → T_H`)) | Build `C = commit-tree <tree(S_sha)> -p <T_base> -p <S_sha>`. Because `merge-base(T_head, C) = T_base` (handout-only!), any target-only student files added before or after a handout sync are preserved cleanly in Git's 3-way merge, and identical `H_orig → T_H` handout updates on both sides merge without conflict! |
   | New target at `H2`, source still on older `H1`                                                                                                                                                | `T_base IS NOT NULL`, `H_orig = H2`, `S_H = H1`, `H1` & `H2` available                                                                           | Run `git merge-tree --write-tree --merge-base=H1 H2 S_sha`. If exit `0` → build `C = commit-tree <M_tree> -p <T_base> -p <S_sha>` (preserving any target-only files via handout-only `T_base`!). If exit `1` (conflict) or operational error → **fail closed** (`status = 'handout_conflict'`).                           |
   | Source newer handout (`S_H = H2`), target still on older `T_H = H1`                                                                                                                           | Target has not synced to `H2` yet                                                                                                                | **Fail closed** (`status = 'handout_conflict'`): prompt instructor to sync target repo to `H2` first, then retry!                                                                                                                                                                                                         |
   | Unknown / unverified baseline (`T_base IS NULL`, `H_orig IS NULL`, `S_H IS NULL`, or `T_H IS NULL` on unrelated histories, including newly created targets whose provenance was not verified) | Legacy/adopted/unverified repo                                                                                                                   | **Fail closed** (`status = 'handout_conflict'`) unless target has a single commit with identical tree to `S_sha` or instructor explicitly opts into an orphan/unparented branch `S_sha` (`import_mode = 'orphan_branch'`).                                                                                                |

   - Note: `git blame` on unchanged lines in a two-parent synthetic commit can attribute lines to
     target ancestry; full student commit history remains reachable via parent 2.

## Consequences

- Approved source, approved recipients, approved tree, and resulting submission stay cryptographically
  linked across retries, crashes, and protected-branch PR merges.
- Post-seed handout metadata (`desired_handout_sha = NULL` when behind `latest_template_sha`)
  guarantees subsequent handout syncs never silently skip a seeded repository.
- Failing closed into `handout_conflict` (instead of silently parenting an H1 tree on H2) makes it
  impossible for a merge import to silently revert instructor handout fixes.
