# AGENTS.md

## Before you open or update a pull request

These checks are yours to run. Report what you found in the PR description, and never report a result you didn't produce in this session. The rules behind them are in [`CONTRIBUTING.md`](./CONTRIBUTING.md).

1. **Migration version.** If you add a migration, run the check in [`supabase/migrations/AGENTS.md`](./supabase/migrations/AGENTS.md) and pick a version no other PR uses.
2. **Tests you claim.** Run every test the PR description says passes, and paste the command and its summary line.
3. **Type check and lint.** Run `npx tsc --noEmit` and `npm run lint`, and report any new errors.
4. **Overlapping PRs.** List the open PRs that touch the same files, and put them in the PR description under "Touches."
5. **Size.** If you think a reviewer couldn't do their part in about 20 minutes (sections 4 and 6 of `CONTRIBUTING.md`), tell your human and suggest options to raise with the reviewer, such as a stack or a walkthrough. Don't decide it yourself. Splitting isn't free: each PR adds a CI run, a review round and rebases, so propose a few PRs that each make sense on their own, never a string of tiny ones. A very large PR has the opposite problem: it can exceed what CodeRabbit will review. Once they've agreed on an approach, note it in the PR description. Ask your human what documentation would help them and a reviewer follow the change. If they are uncertain, encourage them to reach out to the project maintainers to discuss the best approach before proceeding.
6. **Review threads.** You may reply to bot reviewers (CodeRabbit, Codex) and resolve their threads: fix the finding, or say why not. For a human reviewer, draft the reply, show it to your human, and remind them that the reply is theirs to stand behind. Reviews work the same way: cover the code-level issues, and list any architecture, UX or requirements questions for your human to judge rather than ruling on them. Start every draft with the Agent line from section 6 of `CONTRIBUTING.md`, and post, resolve or submit nothing your human hasn't read and approved.
7. **Escalate, don't loop.** If a human reviewer's concern is still open after one round of replies, don't draft another reply. Tell your human to set up a call with the reviewer, and offer to prepare what they'll need to show.

## Cursor Cloud specific instructions

### Overview

Pawtograder is a Next.js 15 + Supabase course operations platform (autograder, hand-grading, office hours, Q&A, gradebook). The codebase is a single Next.js application backed by a local Supabase instance (PostgreSQL, Auth, Realtime, Storage, Edge Functions) running in Docker.

### Starting services

1. **Docker daemon**: `sudo dockerd &>/tmp/dockerd.log &` — wait a few seconds, then verify with `docker info`. If `docker` commands fail with `permission denied ... /var/run/docker.sock`, prefer the least-privilege fix:
   - Make sure the socket is group-owned by `docker` and add your user to that group, then re-load the group membership for the current shell:
     ```bash
     sudo chown root:docker /var/run/docker.sock
     sudo usermod -aG docker "$USER"
     newgrp docker   # or: log out and back in to pick up the new group
     ```
   - Only as a last-resort temporary workaround on an ephemeral Cloud Agent VM (where the user is already root-equivalent and there is no other tenant on the machine) you may run `sudo chmod 666 /var/run/docker.sock`. **Do not use this on shared or persistent hosts**: it grants every local user full Docker daemon access, which is equivalent to root on the host.
2. **Supabase — ALWAYS START FROM A FRESH DB, NEVER RESTORE A BACKUP**:
   - `npx supabase start` restores from the previously-saved docker volume by default. In a Cloud Agent VM that volume is typically stale (snapshotted at some older schema version) and will be missing dozens of newer migrations — tests then fail with errors like `column ... does not exist`, `no partition of relation "audit" found for row`, or `Could not find the '...' column ... in the schema cache`.
   - **Correct sequence (do this every time before E2E):**
     1. If Supabase is already running, stop it WITHOUT a backup: `npx supabase stop --no-backup` (this deletes the stale volume).
     2. Also delete any leftover project volumes just to be safe: `docker volume ls --filter label=com.supabase.cli.project=pawtograder-platform -q | xargs -r docker volume rm`.
     3. Start fresh: `npx supabase start` — this will run every migration in `supabase/migrations/` against an empty DB.
   - **Storage RLS policies & the Supabase CLI version (IMPORTANT — pinned to `2.105.0`)**: storage bucket policies (avatars, uploads, submission-files) live **inline** in their migrations as plain `CREATE POLICY ... ON storage.objects`; no post-start superuser step is needed. This requires the pinned CLI: `supabase` is pinned to `2.105.0` in `package.json` (matching `.github/workflows/deploy.yml`), and `npx supabase` resolves that local devDep — don't run a globally-installed older CLI. On **older CLIs (e.g. 2.77.0)**, `supabase db reset` fails partway with `ERROR: must be owner of table objects` on the _later_ storage-policy migrations (e.g. `20260530120200`, `20260217000000`) while _earlier_ ones (avatars/uploads) succeed in the same run. Root cause is a race between the CLI's migration runner and the storage container re-owning `storage.objects` to `supabase_storage_admin` mid-reset — not the policy SQL itself (the same statement run interactively as `postgres` succeeds). CLI `2.105.0` applies all of them cleanly in both `supabase start` and `db reset`. If you hit `must be owner` on a fresh start, you're on the wrong CLI version — `rm -rf node_modules/.bin/supabase && npm install` (or `npm install supabase@2.105.0 -D`).
   - **Audit partitions**: The partitioned `public.audit` table only has partitions for a narrow date range out of migrations. If the current date is outside that range, inserts fail with `no partition of relation "audit" found for row`. After starting Supabase, run `docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -c "SELECT public.audit_maintain_partitions();"` to create today's partition (and the next 7 days).
   - **Sanity check the schema is current** before running E2E: the newest row of `supabase_migrations.schema_migrations` should match the newest file under `supabase/migrations/` (e.g. `20260413234500`). If it doesn't, the DB was restored from a backup — redo the stop/restart-without-backup sequence above.
3. **Configure `.env.local`**: After `supabase start`, get keys with `npx supabase status -o env` and set `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL`, and `ENABLE_SIGNUPS=true`.
   - There are **two modes** for `NEXT_PUBLIC_PAWTOGRADER_WEB_URL`. Pick one and keep it consistent across `.env.local`, the build step, and the test runner — mismatches cause silent magic-link / auth-redirect failures:
     - **Dev mode (port 3000)** — for `npm run dev` and iterative single-test runs via `npm run test:e2e:local`. Put `NEXT_PUBLIC_PAWTOGRADER_WEB_URL=http://localhost:3000` in `.env.local`. Playwright's `BASE_URL` defaults to `http://localhost:3000` in this mode.
     - **Prod E2E mode (port 3001)** — required for full-suite runs. Because Next.js **inlines `NEXT_PUBLIC_*` at build time**, you must `export NEXT_PUBLIC_PAWTOGRADER_WEB_URL=http://localhost:3001` _before_ `npm run build`. Exporting it only when running Playwright (or only in `.env.local` at runtime) does **not** update an already-built bundle. Keep the same value in `.env.local` while iterating (so `supabase functions serve` picks it up) and run the tests with `BASE_URL=http://localhost:3001 npx playwright test ...` and the prod server on `PORT=3001 npm run start`.
4. **Edge Functions (recommended for local E2E/prod-mode testing)**: `npx supabase functions serve --env-file .env.local` — serves local functions at `http://127.0.0.1:54321/functions/v1/*`.
   - Required when testing flows that invoke `autograder-create-submission`, `autograder-submit-feedback`, webhooks, or async workers.
5. **Next.js dev server (iterative dev only)**: `npm run dev` — serves at `http://localhost:3000`. Do NOT use `next dev` for E2E runs; use the prod build on port 3001 (see below). `next dev` is dramatically slower per-request and causes widespread Playwright timeouts during full-suite runs.

### Seeding the database

Run `npm run seed` to create a test class with students, assignments, and login credentials. The output includes instructor/grader/student emails (all with password `change-it`). The instructor dashboard is at `/course/<class_id>`.

Every template also seeds the exam and quiz scenarios in `scripts/examTemplates.ts`: paper exams with generated or uploaded templates, scan batches in each state, finalized and graded submissions, and in-app quizzes with autograded attempts. `--exams none` skips them, `--exams midterm-1,quiz-1` picks some, and `--exam-scans <n>` caps how many students get scanned papers per exam. Page images are rendered with sharp and need a system font to show text.

### Before committing

**Always** run `npm run format` before committing. This runs Prettier on the entire codebase. CI will reject unformatted code.

### Lint / Test / Build

- **Lint**: `npm run lint` (ESLint + Prettier). See `package.json` scripts.
- **Unit tests**: `npm test` (Jest). Note: `jest.setup.ts` must exist (import `@testing-library/jest-dom`). The existing test has a pre-existing issue with `Request` not being defined in jsdom.
- **E2E — prod build (REQUIRED for full-suite runs)**: Always use a production build + `next start` for E2E, not `next dev`. `next dev` in this environment causes widespread Playwright timeouts across the full suite (first-hit compile cost on every route).
  - Never run `next dev` and `next start` at the same time. Stop all dev servers before prod E2E runs.
  - Export `NEXT_PUBLIC_PAWTOGRADER_WEB_URL` to match the prod server port **before** building — `npm run build` bakes the value into the bundle, and changing the env at runtime will not update an existing `.next` output. Re-export and rebuild from a clean `.next` directory whenever you switch modes: `export NEXT_PUBLIC_PAWTOGRADER_WEB_URL=http://localhost:3001 && rm -rf .next && npm run build`
  - Start only the prod server: `PORT=3001 npm run start`
  - Run Playwright with matching **`BASE_URL`**: `BASE_URL=http://localhost:3001 npx playwright test ...` (the **built** app URL comes from the build step above; Playwright only needs `BASE_URL` to match where `next start` listens).
- **E2E — dev-mode (only for rapid iteration on a single test)**: With local Supabase running and `npm run dev` (port 3000), run **`npm run test:e2e:local`** — it sets `BASE_URL=http://localhost:3000` to match the dev server (`playwright.config.ts`). Ensure **`SUPABASE_URL`**, **`SUPABASE_ANON_KEY`**, and **`SUPABASE_SERVICE_ROLE_KEY`** are in `.env.local` or exported: `tests/e2e/TestingUtils.ts` loads `.env.local` via dotenv and uses those values (plus the service role for the admin client) for setup and auth helpers. Do not use this mode for running the whole suite.
- **GitHub App credentials are not required locally** — E2E tests set `E2E_ENABLE=true` and use the Edge Functions' E2E bypass instead of making real GitHub calls. Dummy `GITHUB_APP_ID=1` / `GITHUB_PRIVATE_KEY_STRING` values are enough; the Edge Function runtime just needs _some_ RSA key to initialize its GitHub App client at module load. If you see `Circuit breaker active` errors, something is wrong with the E2E bypass (or you're hitting the real GitHub path), not a missing-credentials issue. To clear a tripped breaker after fixing the root cause: `docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -c "UPDATE public.github_circuit_breakers SET state='closed', open_until=now() WHERE state='open';"`.
- **E2E prerequisites — Edge Functions and secrets**: Several E2E tests invoke Supabase Edge Functions (e.g. `autograder-create-submission`, `autograder-submit-feedback`). For these to work locally:
  1. **Serve Edge Functions**: `npx supabase functions serve --env-file .env.local`
  2. **`.env.local` must contain** (in addition to Supabase keys):
     - `E2E_ENABLE=true` — enables the E2E testing bypass in Edge Functions
     - `END_TO_END_SECRET=not-a-secret` — shared secret between the test runner and Edge Functions
     - `EDGE_FUNCTION_SECRET=some-secret-value` — must match the value stored in the Supabase DB vault (`vault.secrets` table, name `edge-function-secret`). The local Supabase seed sets this to `some-secret-value`.
     - `GITHUB_APP_ID=1` and `GITHUB_PRIVATE_KEY_STRING` (any valid RSA private key) — required for the Edge Function runtime to boot (the GitHub App client initializes at module load). E2E tests bypass GitHub auth, so dummy values work.
  3. **No need to run `npm run seed`** before E2E tests — tests create their own fixtures. Seeding is only needed for manual browser testing.
  4. You can verify Edge Functions are working: `curl http://127.0.0.1:54321/functions/v1/autograder-create-submission` should return `{"error":{"recoverable":false,"message":"No token provided","details":"No token provided"}}` (not `WORKER_ERROR`).
- **Build**: `npm run build` (requires ~8 GB memory via `NODE_OPTIONS=--max-old-space-size=8000`).
- **Format**: `npm run format` (Prettier auto-fix).

### Bug reporter test tiers

The bug reporter (`lib/bugReport/`) has three CI tiers. Test IDs such as F7 and K1 are the ones the spec and the specs' titles use.

| Tier    | Where                                                                                                                                                                                                  | What runs                                                                                                                                                                                                                                                                                          | Sentry                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| PR      | `lint.yml` (Jest, `tests/unit/bugReport*`), `lint.yml` deno job (`npm run test:functions`, which includes the purge unit tests), `deploy.yml` e2e-local (`tests/e2e/bugReport/` with every other spec) | Every PR. The e2e build has `E2E_ENABLE=true` (test hooks, harness pages) and the `ci-fast` profile                                                                                                                                                                                                | None. `captureTunnel` answers `/api/tunnel` locally; G1 uses a stub DSN |
| Nightly | `bug-reporter-nightly.yml`                                                                                                                                                                             | Daily, on dispatch, and on PRs labeled `bug-reporter-full`. Lane `sentry`: F8 smoke, then F7 and H1-H3. Lane `local`: K1-K3, then the taint trace over the whole suite (I1-I4)                                                                                                                     | Real dev Sentry in the `sentry` lane only                               |
| Release | `bug-reporter-release.yml`                                                                                                                                                                             | PRs that change a `@sentry/*` or `@sentry-internal/*` version (Renovate groups them and adds the `bug-reporter-release` label), promotion PRs from `staging` into `main`, staging pushes that change those versions or the Sentry wiring, and dispatch. Runs F8, F7, and the ADR 8 contract checks | Real dev Sentry                                                         |

Both Sentry tiers build with `SENTRY_BUILD_PROFILE=full` and are gated by `_trust-gate.yml`, like e2e-local. If F8 fails, the run reports a Sentry infrastructure fault and skips the rest of its lane. The taint trace posts the diff of `lib/bugReport/generated/` in the job summary and as an artifact for review, and never commits. Reports, measurements, and Playwright HTML reports are uploaded as artifacts.

Repository secrets the Sentry tiers need: `SENTRY_URL`, `SENTRY_ORG`, `SENTRY_AUTH_TOKEN`, and `NEXT_PUBLIC_SENTRY_DSN` for the dev Sentry (human task HU2), and `SENTRY_PURGE_TOKEN` for H1-H3 (HU3; those tests are skipped without it). The optional repository variable `SENTRY_PROJECT` defaults to `pawtograder-web`.

To run a nightly group locally, build with `SENTRY_BUILD_PROFILE=full E2E_ENABLE=true` (plus the Sentry variables for F7 and F8) and use `scripts/bugReport/ci-playwright.sh <group> <playwright args>`, which the workflows use too. The K tests need `BUG_REPORT_NIGHTLY=1`; the trace needs `BUG_REPORT_TRACE=1` (see `lib/bugReport/PRIVACY_REVIEW.md`).

### Operator CLI

`npm run cli -- <command>` (entry `cli/index.ts`) drives course operations through the `cli` Edge Function. Every command POSTs `{ command, params }` to that one function, which dispatches through the registry in `supabase/functions/cli/router.ts`.

The same source ships to npm as [`@pawtograder/cli`](https://www.npmjs.com/package/@pawtograder/cli), so instructors can run `npx @pawtograder/cli <command>` without a checkout. See [`packages/cli/`](./packages/cli/) for the packaging and release process; `npm run cli:build` builds and smoke-tests the published bundle locally.

Requires **`pawtograder login`** with an API token from Settings → API Tokens: `cli:read` for the read commands, `cli:write` for the ones that mutate. Point `--url` at the deployment's **API gateway origin** (`https://api.<hostname>`), not the web host — the web host serves the app, not the function.

Read commands:

| Command                                                                                                                                                                                   | Purpose                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `classes list` / `classes show <id>`                                                                                                                                                      | Classes visible to the token.                                                                                                                                        |
| `assignments list` / `assignments show <id>`                                                                                                                                              | Assignments in a class.                                                                                                                                              |
| `submissions list -c <class> -a <assignment>`                                                                                                                                             | Roster with active submission, autograder and total scores.                                                                                                          |
| `reviews list -c <class> -a <assignment>`                                                                                                                                                 | Review assignments, with rubric parts and completion state.                                                                                                          |
| `discussions list -c <class>`                                                                                                                                                             | Discussion topics with thread, question, and unanswered counts.                                                                                                      |
| `help-requests list -c <class> [--status active]`                                                                                                                                         | Office-hours help queue.                                                                                                                                             |
| `rubrics list` / `rubrics export`                                                                                                                                                         | Rubrics, and YAML export.                                                                                                                                            |
| `flashcards list`                                                                                                                                                                         | Flashcard decks.                                                                                                                                                     |
| `repos list -c <class> -a <assignment>`                                                                                                                                                   | Student repos + assignment summary (metadata only).                                                                                                                  |
| `exams list -c <class>` / `exams questions -c <class> -a <assignment>`                                                                                                                    | Paper exams; each question with its grading rubric check IDs.                                                                                                        |
| `exams scans status -c <class> --batch <id>`                                                                                                                                              | Scan batch state, pages uploaded, and match counts.                                                                                                                  |
| `gradebook info` / `export` / `schema export\|simulate` / `policy get\|validate\|test` / `history` / `columns` (`test-expression`) / `groups` / `topics` / `cells list` / `recalc status` | Inspect, simulate, and test draft gradebook schemas, expressions, and grading policies with synthetic or live samples (read-only), or stream-export CSV/JSON/NDJSON. |
| `submissions export` / `assessment export` / `assessment deanonymize`                                                                                                                     | Bulk data dumps (streaming NDJSON; PII-gated).                                                                                                                       |

Every `list` command accepts `--json` for machine-readable output.

Write commands:

| Command                                                                                                                                                                                                         | Purpose                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `assignments copy` / `assignments delete`                                                                                                                                                                       | Copy an assignment between classes; delete one.                                                                                                                                |
| `reviews assign -c <class> -a <assignment> --due-date <date>`                                                                                                                                                   | Create review assignments, balanced round-robin over class staff.                                                                                                              |
| `help-requests close --id <id>`                                                                                                                                                                                 | Close or resolve a help request (instructor only).                                                                                                                             |
| `rubrics import` / `flashcards copy` / `surveys copy`                                                                                                                                                           | Import a rubric; copy decks or surveys between classes.                                                                                                                        |
| `submissions comments import\|sync` / `submissions artifacts import`                                                                                                                                            | Batch comment and artifact ingestion.                                                                                                                                          |
| `exams scans upload` / `process` / `finalize [--dry-run]`                                                                                                                                                       | The exam Scans page steps, except confirming matches.                                                                                                                          |
| `gradebook update` / `features` / `import` / `schema apply` / `policy set\|clear` / `columns` (`lock\|unlock`, scales, pinning) / `groups` (`update` rollups) / `topics` / `cells set` / `recalc trigger\|wait` | Full gradebook structure, scales, grading policy, bulk score import, declarative YAML/JSON sync, and recalc control (requires `manage_gradebook`; `--yes` on destructive ops). |

`reviews assign` allocates round-robin across active graders and instructors, honoring `grading_conflicts` and never assigning someone their own submission — including for explicit `--file` manifests, which are validated against the same exclusions. Pass `--by-part` to fan out per rubric part, `--file <manifest.json>` to supply explicit `{assignee_profile_id, submission_id, rubric_part_id}` triples, or `--csv <file>` with `student_email,grader_email[,rubric_part]` rows (resolved by `supabase/functions/_shared/csvReviewAssignment.ts`, which the Bulk Assign Grading page's CSV import also uses). `--dry-run` shows the plan without writing. `classes roster -c <class> [--role grader]` lists private profile ids and emails for building manifests.

A bare `--due-date` is interpreted as the end of that day **in the class's time zone**, not UTC. Append `T17:00` for a specific time, or pass an explicit offset.

Local git commands run **SSH git on your machine**, not in the Edge Function, and need a writable `--workdir`:

| Command                                                                                                                      | Purpose                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `npm run cli -- repos sync-grade-workflow --class <id> --assignment <id> --workdir <path>`                                   | Fetch context + sync `grade.yml` from handout to student repos.              |
| `npm run cli -- repos copy-after-source-due --class <id> --source-assignment <id> --target-assignment <id> --workdir <path>` | After source due date, copy files from source repo to target repo per group. |

Convenience: `npm run cli:repos -- …` (same as `npm run cli -- repos …`). Add `--dry-run` to preview local mutations.

### Key ports

| Service                  | Port  |
| ------------------------ | ----- |
| Next.js dev server       | 3000  |
| Supabase API             | 54321 |
| Supabase DB (PostgreSQL) | 54322 |
| Supabase Studio          | 54323 |
| Mailpit (email testing)  | 54324 |

### Notes

- The staging Supabase backend (`.env.local.staging`) has signups disabled; use local Supabase for full dev.
- Docker in this cloud VM requires `fuse-overlayfs` storage driver and `iptables-legacy`. These are configured during initial setup.
- Edge Functions should be started with `.env.local` when needed: `npx supabase functions serve --env-file .env.local`.

### Errors from refine updates and deletes

`lib/refineDataProvider.ts` wraps the refine Supabase data provider. When RLS refuses an `update` or `deleteOne`, PostgREST changes 0 rows and returns no error. The wrapper then throws an `Error` with `statusCode: 403` and a plain message meant for the user (no table name or id). Deleting a row that is already gone (another tab, a double click) still succeeds: when `deleteOne` changes nothing, the wrapper selects the row and throws only if the session can still see it. So a refused delete of a row the session can no longer read, such as one seen on a stale page before a capability was removed, still reports success. `updateMany` and `deleteMany` are not wrapped.

refine never shows these errors itself. The `notificationProvider` in `components/ui/provider.tsx` is turned off, so the `successNotification` and `errorNotification` options of refine hooks do nothing, and `PopConfirm` only logs a rejected `onConfirm` to the console. Every call to `useUpdate` or `useDelete` has to report failures itself:

- `mutateAsync`: wrap it in `try`/`catch` and call `toaster.error` in the `catch`.
- `mutate`: pass `onError` in the second argument and call `toaster.error` there.

To tell an RLS refusal apart from other errors, for example to show a permission message, call `isRefusedWriteError(error)` from `lib/refineDataProvider.ts` instead of checking `statusCode`. Other PostgREST errors carry their Postgres code in `statusCode`, so an RLS violation on insert arrives as 42501 and is not one of these refusals.

### Deleting repositories and submissions

We prefer failing safe to failing dangerously, so foreign keys into `repositories` and `submissions` are `NO ACTION`, not `ON DELETE CASCADE`. A submission carries grades, reviews, comments and regrade requests. A cascade would delete them without anyone deciding to. With `NO ACTION`, a delete path that misses a child table raises 23503 and rolls back. The cost is that every delete path has to clear its child tables explicitly, and has to be updated by hand whenever a new child table appears.

- **Adding a table that references `submissions` or `repositories`** (for example, when the create-submission workflow starts recording something new per submission): make the foreign key `NO ACTION`. Then check every delete path. In SQL these are `delete_repository_rows`, `cleanup_individual_repositories_for_assignment` and `delete_assignment_with_all_data`. In TypeScript they are the rollbacks `safeCleanupRejectedSubmission` (`autograder-create-submission`) and `cleanupPushDirectSubmission` (`_shared/PushDirectSubmission.ts`, used by both push webhooks). A rollback only clears the rows the create-submission path writes, so add the new table there if create-submission writes it. Finally, record the key in `FOREIGN_KEYS` in `scripts/CheckDeletePaths.ts`.
- **Deleting a repository**: call `public.delete_repository_rows(ids)`, from SQL or as a service-role RPC. Do not delete the row directly. The function clears check runs and workflow telemetry, but never submissions, so a repository that still has a submission cannot be deleted by accident.
- **Deleting submissions**: do it only in a registered path, and throw on any delete error. Never ignore one.

`npm run check:delete-paths` (CI runs it after the migrations) fails on a new or changed foreign key into either table. It also fails when a registered SQL path does not clear a `NO ACTION` child table, and when any other SQL function or source file deletes from either table directly. It cannot check the TypeScript rollbacks, so review those by hand.

### Async worker message formats

Worker message formats (`supabase/functions/_shared/GitHubAsyncTypes.ts` and `pgmq` payloads) change additively only so rolling deploys between migrations and workers stay safe:

- New envelope or `args` fields must be optional and default safely when absent.
- Old workers must be able to ignore unknown fields without failing.
- Method names are never renamed or versioned (no `*_v2` methods).

### GitHub App webhook subscription (ACTION REQUIRED for deployment ingestion)

The App-level webhook event subscription lives in the **GitHub App settings UI**, not in this repo
(there is no app manifest/IaC). The authoritative list of events Pawtograder handlers expect is
`GITHUB_APP_WEBHOOK_EVENTS` in `supabase/functions/github-repo-configure-webhook/index.ts`. When you add
a handler in `github-repo-webhook/index.ts`, add the event there **and** subscribe the App to it.

**Deployment ingestion (`github_deployments`, PR-submission-mode Phase 4)** needs the App subscribed to
**Deployment** and **Deployment status** — until then no `deployment_status` deliveries arrive and the
table stays empty (the ingestion code + table are already in place). To enable (needs org/App admin):

1. GitHub → the org's **Pawtograder GitHub App** → **Settings** → **Permissions & events**.
2. Ensure the **Deployments** repository permission is granted (Read-only is enough), then under
   **Subscribe to events** check **Deployment** and **Deployment status**. Save (re-accept the permission
   prompt on installations if shown).
3. **Verify:** trigger a deployment on a tracked repo (or replay a `deployment_status` delivery from the
   App's **Advanced → Recent Deliveries**), then confirm a row lands:
   `docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -c "select repository_name, environment, state from public.github_deployments order by id desc limit 5;"`
   (locally) or query `github_deployments` on the target environment.
