# Validation Plan: Group Split & Merge Repo Transitions (Issue #1278)

Status: accepted (rev 3 — signed off after GPT-6.3-Astra rev 5 review), December 2026. Companion to
the Issue #1278 ADR series:

- **ADR 1:** [`group-repo-transitions-semantics.md`](./group-repo-transitions-semantics.md)
- **ADR 2:** [`git-worker-forgejo-and-repo-seeding.md`](./git-worker-forgejo-and-repo-seeding.md)
- **ADR 3:** [`assignment-group-archival-and-lineage.md`](./assignment-group-archival-and-lineage.md)
- **ADR 4:** [`group-split-grading-continuity.md`](./group-split-grading-continuity.md)
- **ADR 5:** [`manage-groups-split-merge-ux.md`](./manage-groups-split-merge-ux.md)

## Overview

Validation runs across four tiers, culminating in a manually triggered **live staging E2E suite**
(`scripts/validate-group-repo-transitions-staging.sh --class-id <class_id>`) that exercises **live
GitHub** (real GitHub repos, real branch-protection rulesets, real GitHub Actions `grade.yml` +
OIDC, real webhooks) and **live Forgejo** (real staging Forgejo repos, real Forgejo Actions
`grade.yml` + OIDC, real `forgejo-reconciler`, real `handout-sync-worker` pods, real webhooks)
end-to-end against a designated staging class.

| Tier                      | Environment                                                                                                | Trigger                                          | Providers covered                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------- |
| **Tier 1**                | Local SQL (`deploy.yml:736-805`), Jest, Deno (`runGit` bare-git fixtures)                                  | Every PR (`lint.yml` + `deploy.yml`)             | Local bare git + Postgres + unit mocks                          |
| **Tier 2**                | Local E2E (`deploy.yml` `e2e-shard`) + isolated Forgejo compose (`forgejo-coder-e2e.yml`, manual dispatch) | Every PR (`e2e-shard`) + manual Forgejo dispatch | Local bare-git transport + isolated Forgejo compose             |
| **Tier 3**                | Helm + static guards (`render-guardrails.sh`, `CheckDeletePaths.ts`, `CheckFunctionGrants.ts`)             | Every PR                                         | All 6 chart overlays + plain/Cilium NetworkPolicies             |
| **Tier 4 (Live Staging)** | Deployed staging cluster (`staging.pawtograder.net`)                                                       | Manual script with `--class-id <id>`             | **Live GitHub + Live Forgejo + Live K8s `handout-sync-worker`** |

---

## Tier 1–3 Summary (Automated PR Gates)

Each PR in the 4-PR stack (ADR 5 §4) ships its automated coverage before merge:

- **SQL tests (`tests/sql/`):**
  - `repo_slug` migration backfill on separator-only names (`---`), grandfathered sanitizer
    collisions, case variants, existing repo slug extraction, suffix collisions (`blue-42`), and
    pending-archive name reservation.
  - `copy_groups_from_assignment` exact-name upsert with `WHERE archived_at IS NULL`, opposite-direction
    concurrent copies (deadlock-free ordered locks), and concurrent archive vs join/rename.
  - Historical grading: `_grade_targets_for_submission` with `assignment_group_archive_snapshots`,
    frozen per-student totals on archived groups, rubric edits/comments after archive, grader
    conflict checks, and student RLS isolation (students cannot read archived rosters).
  - `update_review_assignments_on_submission_deactivation()` when joining a group (no mis-targeting
    older inactive individual submissions or wiping `completed_at`).
  - `repository_seed_jobs` wakeup trigger vs concurrent publish lock, duplicate-enqueue dedupe,
    membership supersession (`cancelled`), `repository_git_leases`, and all delete paths
    (`delete_assignment_with_all_data`, `delete_repository_rows`,
    `cleanup_individual_repositories_for_assignment`, `scripts/CheckDeletePaths.ts`).
  - Authorization: delegated `manage_groups` TA rejected from `publish_assignment_group_transitions`
    and retry RPCs; platform admin without class enrollment attributed via `actor_user_id`;
    `manage_review_assignments` required for incomplete-review cancellation; server-side
    `group_repo_transitions_enabled` gate.
  - Grading reservation state machine: monotonic transitions (`reserved → dispatched → ingesting → completed`),
    idempotent same-run retry, stale generation rejection, and `submissions_insert_hook_optimized`
    seed bypass alongside an open deadline-regrade preview on the same `(repository_id, sha)`.
- **Deno worker tests (`supabase/functions/_shared/gitSync/` & `handout-sync-worker/`):**
  - Real local bare git repos covering `seed_main` (template distinct roots, fork shared ancestry,
    non-`main` default branch `master`, pre-existing diverged solo repo with backup verification),
    `import_branch` (matching handout, fork ancestry, H1→H2 clean `merge-tree`, H1→H2 conflicting
    fail-closed `handout_conflict`, H2→H1 fail-closed `handout_conflict`, unknown-baseline
    `orphan_branch` opt-in, zero `[skip ci]` on `import_branch`).
  - Crash-recovery matrix: crash after backup push, crash after default-branch push + intervening
    student commit before retry (`is_ancestor` reconcile, never overwriting student work), crash
    before push + intervening student commit (`target_diverged`), crash after PR creation
    (idempotent existing-PR reuse), and pod replacement with empty `/work` scratch.
  - Security & redaction: Forgejo `< 8`-char secret rejection/redaction, `http.followRedirects=false`,
    origin scoping across GitHub vs Forgejo, `"test_file"` refusal when `NODE_ENV=production`.
- **Helm & static checks:**
  - `charts/pawtograder/tests/render-guardrails.sh` covering all 6 overlays, Forgejo internal
    service `--allow-net` + plain/Cilium egress + Forgejo ingress, and updated 3× `maxRepoKib` disk
    budget.
  - `npm run check:delete-paths`, `npm run check:function-grants`, `npm run typecheck:functions`,
    `npm run test:functions`, `npx tsc --noEmit`, `npm run lint`.

---

## Tier 4: Live Staging Validation Script (Real GitHub + Real Forgejo)

### 1. Invocation & CLI interface

Deliver a manual validation runner script and dedicated Playwright spec suite:

- **Script:** `scripts/validate-group-repo-transitions-staging.sh`
- **Playwright config:** `playwright.staging-group-transitions.config.ts` (serial execution with
  generous CI/Actions wait timeouts, trace + HTML report artifact output). Explicitly exclude
  `tests/e2e/staging-group-transitions/**` in default `playwright.config.ts:56-74` (`testIgnore`)
  so staging specs never run under local CI E2E discovery.
- **Specs:** `tests/e2e/staging-group-transitions/`
  - `preflight.ts` — target class, worker pod, feature-gate, and provider health checks
  - `github-live.spec.ts` — live GitHub E2E scenarios
  - `forgejo-live.spec.ts` — live Forgejo E2E scenarios
  - `cleanup.ts` — guaranteed teardown of created test assignments, repos, and test users

**Usage:**

```bash
# Authenticate OpenBao (or pass --namespace to pull secrets from k8s like run-remote.sh)
export BAO_ADDR=https://bao.work.ripley.cloud
bao login

# Run BOTH live GitHub and live Forgejo suites against staging class 42
./scripts/validate-group-repo-transitions-staging.sh \
  --class-id 42 \
  --provider both

# Run a single provider or keep created assignments/repos for manual inspection
./scripts/validate-group-repo-transitions-staging.sh \
  --class-id 42 \
  --provider github \
  --scenario split-post-submission \
  --keep-artifacts

# Override URLs / pull secrets from a specific Kubernetes namespace instead of OpenBao
./scripts/validate-group-repo-transitions-staging.sh \
  --class-id 42 \
  --namespace pawtograder-staging \
  --app-url https://staging.pawtograder.net \
  --api-url https://api.staging.pawtograder.net \
  --forgejo-url https://git.staging.pawtograder.net
```

### 2. Safety & isolation rules (dedicated isolated staging test class required!)

Enrolling synthetic test students in a shared class that contains unrelated assignments triggers
background GitHub/Forgejo repository provisioning (`20261224170000:121-146`,
`20261118140200:81-104`) and manual submission creation (`20261224170000:359-377`) on those
pre-existing assignments. Therefore:

1. **Dedicated empty isolated staging test class required:** `--class-id` MUST point to an
   explicitly designated staging test class (`e2e-staging-*` slug/marker) containing **zero**
   pre-existing active assignments or unrelated student enrollments (never allowing leftover
   fixtures from a prior run, because enrolling new synthetic students provisions repos for every
   released assignment in the class per `20261118140200:81-101`). If leftover assignments from an
   earlier `--keep-artifacts` run exist, fail fast and print the exact `--cleanup-manifest <path>`
   command required before starting a fresh run.
2. **Hard host, org, & origin validation:** Validate all endpoint origins (`--app-url`, `--api-url`,
   `--forgejo-url`), target `classes.github_org`, and `classes.forgejo_org` against an explicit
   staging allowlist before any mutation (refusing production hosts unconditionally).
   `--cleanup-manifest` makes the same checks, of the manifest and of the class as it is now.
3. **Run-owned fixtures & real student credentials:**
   - Every run generates a unique run tag `e2e-1278-<YYYYMMDD-HHMMSS>-<short-rand>`. Every
     assignment, handout repo, grader/solution repo, group, and synthetic student enrollment is
     exclusively owned by this run!
   - **GitHub lane:** Uses 3 dedicated staging test GitHub user accounts (enrolled in the isolated
     test class and members of its `github_org`) with **student PATs** (NOT GitHub App installation
     tokens, which `handoutSyncPush.ts:129-142` classifies as bot pushes and skips for push-direct
     and student-attribution tests!).
   - **Forgejo lane:** Dynamically provisions 3 synthetic test students (`e2e-1278-<tag>-s1..s3`)
     in the isolated test class; `forgejo-reconciler` provisions their Forgejo accounts, and the
     harness pushes student commits with per-student Forgejo credentials (never admin creds!).
4. **Incremental ownership-verified manifest & safe teardown (`trap` + `afterAll`):**
   - Persist `test-results/staging-1278-<tag>/manifest.json` **incrementally from the very first
     mutation** (recording `run_tag`, `class_id`, every created `assignment_id`, `repository_id`,
     remote GitHub/Forgejo repo full names, handout/grader repos, and synthetic `user_id`s).
   - Before deleting anything, cleanup verifies that every assignment ID, repository ID, and remote
     repo name matches the manifest's `run_tag` ownership and expected repository sets. This comes before the
     first change to the assignment and again right before the delete. It includes the handout and grader the
     assignment refers to, because the delete RPC archives whatever those are.
   - A remote repository is bound to its numeric ID while its original name still finds it. Cleanup refuses an
     ID that finds anything but that repository, under its original name or the name archiving gives it.
   - Teardown settles/closes any open seed PRs, waits for in-flight jobs to become terminal,
     unreleases any released reviews (since `delete_assignment_with_all_data` refuses released
     reviews at `20261226110000:3021-3026`), and calls `delete_assignment_with_all_data` passing
     **`p_expected_repository_ids`** AND **`p_enqueue_github_archives = true`** (matching
     `assignment-delete/index.ts:309-314`!), then verifies asynchronous GitHub/Forgejo archive
     completion and deletes run-owned handout/grader repos. On any teardown failure, preserve
     `manifest.json` and exit non-zero so `--cleanup-manifest <path>` can finish cleanup safely.

### 3. Preflight checks (fail fast with actionable diagnostics)

Before creating any assignment, `preflight.ts` asserts:

1. Target `--class-id` exists in staging DB, passes the dedicated isolated-test-class guard, and
   matches staging origin/org allowlists:
   - If `--provider` includes `github`: `classes.github_org` is set, GitHub App installation is
     reachable, and 3 student test GitHub accounts + PATs are configured and org members.
   - If `--provider` includes `forgejo`: `classes.features` enables `cloud-workspaces`,
     `FORGEJO_URL` + worker credentials + Forgejo Actions runner are online, **AND GitHub
     grader-repository access is available** (since Forgejo assignments still host their solution /
     grader repo on GitHub per `assignmentRepoSetup.ts:1018-1038`!).
2. `public.system_settings` key `'group_repo_transitions_enabled'` is `true` (note: staging's
   `values-staging.yaml:410-412` must have `handoutSyncWorker.enabled: true` deployed first!).
3. **Seed-specific worker canary (not `/healthz` alone!):** `/healthz` (`handout-sync-worker/main.ts:25-29`)
   only proves poll-loop liveness. Preflight verifies `deploy/pawtograder-handout-sync-worker` has
   `readyReplicas >= 1` (when `--namespace` is passed) AND runs a lightweight canary check proving
   the worker is actively draining `pgmq.q_repository_seed`. The canary names a job that doesn't exist, so
   it says nothing about credentials. A separate check reads the worker's `/readyz` inside its pod (with
   `--namespace`) and fails unless each requested provider is `ready`. Without `--namespace` it only warns.
4. Instructor magic-link session login succeeds against `--app-url`.

### 4. Live E2E Scenario Matrix (Executed on BOTH Live GitHub and Live Forgejo)

Each scenario drives the **real Manage Groups browser UI** in Playwright, pushes **real git
commits** to live GitHub / Forgejo repositories, waits for **real `handout-sync-worker` pods** and
**real webhooks / Actions runners**, and inspects both the **cloned remote git repositories** and
the **Pawtograder database + UI**.

| ID      | Scenario                                                                                                                                 | Providers       | Key Live Assertions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1**  | **Split group → individuals (pre-submission, `group_config = 'both'`, `has_autograder = true`)**                                         | GitHub, Forgejo | 1. Group `alpha` commits `fileA.txt` (2 commits) without submitting (on GitHub: commit messages without `#submit`; on Forgejo: push with `[skip ci]` so Forgejo's `on: push` workflow does not auto-submit, explicitly asserting 0 submissions exist on `alpha`).<br>2. Instructor uses Manage Groups **Split Group → Individuals** (`seed_repos = true`, `trigger_submissions = false`).<br>3. Verify `alpha` is soft-archived (`archived_at IS NOT NULL`, `archived_reason = 'split'`), collaborators revoked on `alpha`'s remote repo, and `assignment_group_archive_snapshots` records former members.<br>4. Clone both students' new individual repos: assert `fileA.txt` matches byte-for-byte, **full 2-commit history is reachable**, seed commit is a strict fast-forward (`protect_block_force_push = true` on GitHub), and **zero unwanted submissions or Forgejo `on: push` CI runs** were created!<br>5. Verify Archived Groups tab shows `alpha`, former members, and repo link; verify student `JoinGroupButton` does NOT list `alpha`.                                                                                                                                                                      |
| **L2**  | **Split group → subgroups (post-submission, past due date + late commit on `main`, `group_config = 'groups'`, `has_autograder = true`)** | GitHub, Forgejo | 1. Group `beta` submits commit `S1` (passes autograder, `is_active = true`), instructor adds a graded rubric comment on `S1`, due date passes (and/or early finalization is set), then student pushes a late commit `S2` onto `beta`'s `main` (asserting `S2` does NOT become an active submission on GitHub or Forgejo!).<br>2. Instructor opens **Split Group → Subgroups** (`beta-1`, `beta-2`): assert modal detects `S2 != S1` and defaults to _"Submitted commit (`S1`)"_ with _"Run autograder"_ ON.<br>3. Publish: assert `beta` is archived, its **historical per-student grading totals remain intact**, AND releasing grades for the assignment succeeds without aborting on `beta`'s frozen review.<br>4. Wait for real `handout-sync-worker` + **real GitHub Actions / Forgejo Actions `pawtograder-seed/...` run** + OIDC `autograder-create-submission` + `autograder-submit-feedback`.<br>5. Assert BOTH `beta-1` and `beta-2` repos have `tree === tree(S1)` (**NOT `S2`!**), both receive **fresh, active, autograded `submissions`** (`staff_triggered = true`, `seed_job_id` set, bypassing due date & early finalization!), and both appear as independently gradeable rows in `assignmentsTable.tsx`! |
| **L3**  | **Split group → individuals with pre-existing diverged solo repo (`group_config = 'both'`)**                                             | GitHub, Forgejo | 1. Ensure Student 1's solo repo is provisioned FIRST; Student 1 pushes `solo.txt` with real student credentials before joining `gamma`. Group `gamma` pushes `group.txt`.<br>2. Instructor splits `gamma → individuals`: assert Split modal displays diverged solo-repo backup warning.<br>3. Publish & clone Student 1's individual repo: assert `main` now has `group.txt` (strict fast-forward), and `refs/heads/archive/pre-split-job-<id>` exists on remote with `solo.txt` intact!                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **L4**  | **Merge individuals → new group (`group_config = 'both'`)**                                                                              | GitHub, Forgejo | 1. Ensure all 3 solo repos are provisioned FIRST. Student 1 commits `alice.txt` (student credentials); Student 2 commits `bob.txt` (student credentials); Student 3 leaves solo repo untouched.<br>2. Instructor creates new group `merged-team` via Manage Groups with _"Import individual repos as branches"_ ON.<br>3. Clone `merged-team` remote repo: assert `main` stays at handout, `import/<s1>` and `import/<s2>` branches exist (NO branch for untouched Student 3!), **neither branch carries `[skip ci]`**, and both preserve full student commit history.<br>4. Student runs real `git merge import/<s1>` (clean fast-forward) then `git merge import/<s2>` (clean 3-way merge, both `alice.txt` and `bob.txt` present!), pushes to `main` with student credentials (`#submit` on GitHub; normal push on Forgejo): assert **real CI grading triggers and succeeds**!                                                                                                                                                                                                                                                                                                                                           |
| **L5**  | **Merge two groups → existing group + target-work-before-handout-sync regression (`group_config = 'groups'`)**                           | GitHub, Forgejo | 1. Group `g1` commits `target-only.txt` (and submits); on GitHub, advance handout `H1 → H2` and sync BOTH `g1` and `g2` to `H2` (so `g1.synced_repo_sha` contains `target-only.txt` + `H2`!). Group `g2` commits `g2.txt`.<br>2. Instructor merges `g2` into `g1` via **Merge Selected Groups**: assert modal warns that `g1` has an active submission.<br>3. Clone `g1`: assert `g1`'s `main` is untouched (`target-only.txt` intact), `import/group-g2` exists parented on handout-only `T_base`, and `git merge import/group-g2` performs a true 3-way merge preserving **BOTH `target-only.txt` AND `g2.txt`** (proving Blocker 2 regression does not delete `target-only.txt`!).<br>4. Verify `g2` is soft-archived and visible in Archived Groups.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **L6**  | **Archived group-name reuse (`repo_slug` separation, standalone-capable)**                                                               | GitHub, Forgejo | 1. Self-contained setup: creates and archives its own `reuse-alpha` group (with repo kept) so `--scenario L6` runs cleanly standalone.<br>2. Instructor creates a **new** active group also named `reuse-alpha` on the same assignment.<br>3. Assert creation succeeds, new `reuse-alpha` gets a distinct `repo_slug` (`reuse-alpha-<id>`), its remote repo provisions cleanly without colliding with archived `reuse-alpha`'s repo, and `copy_groups_from_assignment` into a second assignment copies only active `reuse-alpha` cleanly!                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **L7**  | **Protected-branch PR fallback (`protect_require_pull_request = true`, `required_reviewers = 0`)**                                       | GitHub          | 1. Create assignment, establish initial submission on `pr-group` (either BEFORE enabling `protect_require_pull_request = true`, or via a student PR workflow since managed rulesets have no bypass actors!), then ensure `protect_require_pull_request = true` is active on target repos.<br>2. Split `pr-group` post-submission (`trigger_submissions = true`).<br>3. Assert worker opens a real GitHub PR from `import/split-job-<id>` → `main`, UI shows `PR opened — merge required` with live PR link, and no grading is dispatched yet.<br>4. Merge Target 1's PR on GitHub (unmodified tree): assert real `github-repo-webhook` reconciles job → `completed`, verifies `tree === planned_tree_sha`, and dispatches real GitHub Actions grading automatically!<br>5. On Target 2's PR, push an extra edit to `import/split-job-<id>` before merging → assert webhook transitions job to **`pr_merged_modified`** and **refuses** to auto-dispatch staff-triggered grading!                                                                                                                                                                                                                                            |
| **L8**  | **Repo-only / push-direct split (`has_autograder = false`, post-submission)**                                                            | GitHub, Forgejo | 1. Group submits via push-direct using **real student credentials** (not GitHub App token, which `handoutSyncPush.ts:129-142` skips!) on a `has_autograder = false` assignment; due date passes.<br>2. Instructor splits with _"Create initial submissions"_ ON.<br>3. Assert worker invokes push-direct ingestion via Kong, inserts inactive → validates files → activates via `activate_seed_push_direct_submission`, creating active `submissions` rows (`staff_triggered = true`, `seed_job_id` set) with files populated, and marks `submission_dispatch_status = 'completed'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **L9**  | **Handout version mismatch (H1→H2) & post-seed handout sync**                                                                            | GitHub          | 1. Assignment handout advances from `H1` to `H2` after group `old-handout` was provisioned on `H1` (without syncing `old-handout` yet).<br>2. Split `old-handout`: assert post-seed `enqueue_post_seed_handout_sync` durably enqueues and eventually delivers the `H1 → H2` sync PR onto the seeded target repo (asserting durable enqueue + eventual delivery rather than racing a transient `desired_handout_sha = NULL` snapshot!).<br>3. Merge an `H1` solo repo with a conflicting handout file edit into an `H2` group: assert worker **fails closed** into `handout_conflict` rather than silently reverting `H2` files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **L10** | **Live Forgejo lazy provisioning (`waiting_for_target` wakeup)**                                                                         | Forgejo         | 1. Split a Forgejo group into a brand-new subgroup whose Forgejo repo does not exist yet.<br>2. Assert `repository_seed_jobs` records the lazy-provisioning lifecycle (verifying via DB audit/state transitions—or by observing `target_repository_id` initially `NULL` before `forgejo-reconciler` runs—so transient `waiting_for_target → pending` states are never missed by polling), `forgejo-reconciler` provisions the repo and sets `is_github_ready = true`, DB trigger automatically wakes the job on `repository_seed`, and `handout-sync-worker` completes the copy!                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **L11** | **Ownership-verified teardown & deletion guard (`delete_assignment_with_all_data`)**                                                     | GitHub, Forgejo | 1. Teardown verifies manifest ownership, settles any open seed PRs/in-flight jobs, unreleases any released reviews, and deletes all run-owned assignments via `delete_assignment_with_all_data` with `p_expected_repository_ids` and `p_enqueue_github_archives = true`: assert zero FK (`23503`) violations across `repository_seed_jobs`, `repository_git_leases`, `assignment_group_transitions`, `assignment_group_archive_snapshots`, and `submissions.seed_job_id`, and verify remote GitHub/Forgejo archive completion.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 5. Output & Sign-off Report

At the end of every staging run, `validate-group-repo-transitions-staging.sh` writes a structured
summary to `test-results/staging-1278-<tag>/summary.md` (and prints a concise table to stdout) with:

- Target class ID, staging URLs, worker pod version/SHA, and run tag
- Pass/fail status and duration for L1–L11 across GitHub and Forgejo
- Links to Playwright HTML report, traces, and (if `--keep-artifacts`) created assignment/PR/repo URLs
- Teardown verification confirming zero leaked assignments, repos, or synthetic enrollments.
