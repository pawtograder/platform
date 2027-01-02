/**
 * Removes what one run created, and nothing else. `cleanup.ts --manifest <path>` does the whole run. The specs' afterAll
 * hooks call `teardown` for their own assignments.
 *
 * Each step checks the run tag again on the row or repository it is about to remove. Any failure keeps the manifest,
 * so the same command can be run again: it skips what is already gone.
 */
import {
  assertStagingClassTarget,
  cleanupCommand,
  readSecrets,
  readTarget,
  StagingTargetError,
  type Env,
  type Provider,
  type Secrets
} from "./config";
import {
  addUnique,
  assertDeletableRepo,
  assignmentRepoNames,
  bindRemoteIdentity,
  carriesRunTag,
  isRunOwnedRepo,
  ManifestError,
  ManifestStore,
  remoteRoleProblem,
  unexpectedAssignmentRepos,
  upsertRemoteRepo,
  verifyAssignmentOwnership,
  verifyRemoteIdentity,
  verifyUserOwnership,
  type Manifest,
  type ManifestAssignment,
  type ObservedAssignment,
  type RemoteRepo
} from "./manifest";
import { createDb, delay, ForgejoAdmin, GithubApp, must, redact, secretValues, until, type Db } from "./providers";

export type TeardownDeps = {
  db: Db;
  github: GithubApp | null;
  forgejo: ForgejoAdmin | null;
  /** For the allowed organizations. */
  env: Env;
  log: (message: string) => void;
};

export type TeardownScope = {
  /** Only these assignments. Every assignment of the run when it is absent. */
  assignmentIds?: number[];
  /** Also remove the run's synthetic users, and check that nothing at all is left. */
  users: boolean;
};

const SETTLE_TIMEOUT_MS = 20 * 60_000;
/** Shorter than SETTLE_TIMEOUT_MS, so a worker that stopped can't block the cleanup for good. */
const CREATION_STALE_MS = 15 * 60_000;
const ARCHIVE_TIMEOUT_MS = 15 * 60_000;
const IN_FLIGHT_DISPATCHES = ["reserved", "dispatched", "ingesting"];

/** PostgREST `like` treats _ and % as wildcards. Run tags contain neither. */
const taggedRows = (runTag: string) => `${runTag}-%`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function teardownDeps(
  manifest: Manifest,
  target: { apiUrl: string; forgejoUrl: string },
  secrets: Secrets,
  env: Env,
  log: (message: string) => void
): TeardownDeps {
  if (manifest.api_url !== target.apiUrl || manifest.forgejo_url !== target.forgejoUrl) {
    throw new ManifestError(
      `The manifest is from ${manifest.api_url} and ${manifest.forgejo_url}, not ${target.apiUrl} and ` +
        `${target.forgejoUrl}. Pass the same --api-url and --forgejo-url.`
    );
  }
  return {
    db: createDb(target.apiUrl, secrets.serviceRoleKey),
    github: manifest.github_org === null ? null : new GithubApp(secrets.githubApp, manifest.github_org),
    forgejo: secrets.forgejoAdmin ? new ForgejoAdmin(target.forgejoUrl, secrets.forgejoAdmin) : null,
    env,
    log: (message) => log(redact(message, secretValues(secrets)))
  };
}

// --- Finding what the run owns -----------------------------------------------------------------------------------

/** Throws unless the class is still a staging test class in the allowed organizations, and the one that the run used. */
export async function verifyClass(manifest: Manifest, deps: TeardownDeps): Promise<void> {
  const row = await must(
    "read the class",
    deps.db.from("classes").select("slug, is_demo, github_org, forgejo_org").eq("id", manifest.class_id).single()
  );
  const { slug, githubOrg, forgejoOrg } = assertStagingClassTarget(row, deps.env);
  if (slug !== manifest.class_slug || githubOrg !== manifest.github_org || forgejoOrg !== manifest.forgejo_org) {
    throw new ManifestError(
      `Class ${manifest.class_id} is now ${slug} in ${githubOrg} and ${forgejoOrg}, not what the run used.`
    );
  }
}

const ASSIGNMENT_COLUMNS = "id, class_id, slug, git_provider, template_repo, autograder(grader_repo)";
type AssignmentRow = Omit<ObservedAssignment, "grader_repo"> & {
  autograder: { grader_repo: string | null } | { grader_repo: string | null }[] | null;
};
function observed({ autograder, ...row }: AssignmentRow): ObservedAssignment {
  const grader = Array.isArray(autograder) ? autograder[0] : autograder;
  return { ...row, grader_repo: grader?.grader_repo ?? null };
}

/**
 * Adds the run's rows that the manifest lacks: an insert whose id was never written down, and the repositories that
 * Pawtograder created in the background. Throws when one of the run's assignments refers to a repository that isn't
 * the run's. Leaving it out of the manifest would hide it from whoever reads that, and the delete would archive it.
 */
export async function refreshManifest(store: ManifestStore, deps: TeardownDeps): Promise<void> {
  await verifyClass(store.manifest, deps);
  const { run_tag, class_id, class_slug, github_org, forgejo_org } = store.manifest;
  const rows: AssignmentRow[] = await must(
    "find the run's assignments",
    deps.db.from("assignments").select(ASSIGNMENT_COLUMNS).eq("class_id", class_id).like("slug", taggedRows(run_tag))
  );
  const assignments = rows.map(observed);
  const repositories =
    assignments.length === 0
      ? []
      : await must(
          "find the run's repositories",
          deps.db
            .from("repositories")
            .select("id, assignment_id, repository, git_provider")
            .eq("class_id", class_id)
            .in(
              "assignment_id",
              assignments.map((assignment) => assignment.id)
            )
            .order("id")
        );
  const foreign = [
    ...assignments.flatMap((assignment) =>
      unexpectedAssignmentRepos(store.manifest, assignment).map((problem) => `assignment ${assignment.id}: ${problem}`)
    ),
    ...repositories
      .filter(({ repository, git_provider }) => {
        const org = git_provider === "forgejo" ? forgejo_org : github_org;
        return !isRunOwnedRepo(repository, { run_tag, class_slug, org });
      })
      .map((row) => `assignment ${row.assignment_id}: repository ${row.id} (${row.repository}) is not this run's`)
  ];
  if (foreign.length > 0) throw new ManifestError(`Refusing to clean up: ${foreign.join("; ")}.`);

  store.update((draft) => {
    for (const row of assignments) {
      const provider: Provider = row.git_provider === "forgejo" ? "forgejo" : "github";
      let entry = draft.assignments.find((candidate) => candidate.assignment_id === row.id);
      if (!entry) {
        entry = {
          assignment_id: row.id,
          slug: row.slug!,
          provider,
          expected_repository_ids: [],
          handout_repo: null,
          grader_repo: null,
          deleted: false
        };
        draft.assignments.push(entry);
      }
      entry.handout_repo ??= row.template_repo;
      entry.grader_repo ??= row.grader_repo;
      for (const repository of repositories.filter((candidate) => candidate.assignment_id === row.id)) {
        addUnique(entry.expected_repository_ids, repository.id);
        upsertRemoteRepo(
          repository.git_provider === "forgejo" ? draft.remote_forgejo_repos : draft.remote_github_repos,
          { full_name: repository.repository, role: "student", assignment_slug: entry.slug }
        );
      }
    }
    // Setup may have created either of these without recording it.
    for (const slug of draft.planned_assignment_slugs) {
      const provider = draft.assignments.find((candidate) => candidate.slug === slug)?.provider ?? "github";
      const { handout, grader } = assignmentRepoNames(draft, slug, provider);
      if (handout !== null) {
        upsertRemoteRepo(provider === "forgejo" ? draft.remote_forgejo_repos : draft.remote_github_repos, {
          full_name: handout,
          role: "handout",
          assignment_slug: slug
        });
      }
      if (grader !== null) {
        upsertRemoteRepo(draft.remote_github_repos, { full_name: grader, role: "grader", assignment_slug: slug });
      }
    }
  });
}

/**
 * Binds each repository to its id while its name still finds it, because archiving renames it. One that is bound
 * already is looked up by its id, and has to be the same repository still. Throws when a host returns any other.
 */
export async function recordRemoteIds(
  store: ManifestStore,
  deps: Pick<TeardownDeps, "github" | "forgejo">,
  slugs: string[]
): Promise<void> {
  const { run_tag } = store.manifest;
  for (const [list, provider, host] of hosts(deps)) {
    if (host === null) continue;
    for (const repo of store.manifest[list].filter((entry) => slugs.includes(entry.assignment_slug))) {
      if (repo.state === "deleted" || repo.state === "absent") continue;
      if (repo.identity !== null) {
        const current = await host.repoById(repo.identity.remote_id);
        if (current !== null) verifyRemoteIdentity(repo, current);
        continue;
      }
      // Follows the redirect of a rename, so this can be the archived repository, or one that isn't ours.
      const found = await host.repo(repo.full_name);
      if (found === null) continue;
      store.update((draft) =>
        bindRemoteIdentity(
          draft[list].find((entry) => entry.full_name === repo.full_name)!,
          { run_tag, provider },
          found
        )
      );
    }
  }
}

const hosts = (deps: Pick<TeardownDeps, "github" | "forgejo">) =>
  [
    ["remote_github_repos", "github", deps.github],
    ["remote_forgejo_repos", "forgejo", deps.forgejo]
  ] as const;

// --- Before the delete -------------------------------------------------------------------------------------------

async function closeSeedPulls(store: ManifestStore, deps: TeardownDeps, entry: ManifestAssignment): Promise<void> {
  const app = deps.github;
  if (app === null || entry.provider !== "github") return;
  const jobs = await must(
    "read the assignment's open seed pull requests",
    deps.db
      .from("repository_seed_jobs")
      .select("id, pr_number, repositories!repository_seed_jobs_target_repository_id_fkey(repository)")
      .eq("assignment_id", entry.assignment_id)
      .eq("status", "pr_opened")
  );
  const { run_tag, class_slug, github_org } = store.manifest;
  store.update((draft) => {
    for (const job of jobs) {
      const repository = job.repositories?.repository;
      if (!repository || job.pr_number === null) continue;
      if (draft.open_seed_prs.some((pr) => pr.repository === repository && pr.number === job.pr_number)) continue;
      draft.open_seed_prs.push({
        repository,
        number: job.pr_number,
        branch: `import/split-job-${job.id}`,
        seed_job_id: job.id
      });
    }
  });
  // Without an identity there is no repository yet, or none that is known to be the run's.
  const student = store.manifest.remote_github_repos.filter(
    (repo) =>
      repo.role === "student" && repo.assignment_slug === entry.slug && repo.state === "live" && repo.identity !== null
  );
  for (const repo of student) {
    if (!isRunOwnedRepo(repo.full_name, { run_tag, class_slug, org: github_org })) continue;
    for (const pull of await app.openSeedPulls(repo.full_name)) {
      deps.log(`closing ${repo.full_name}#${pull.number}`);
      await app.closePull(repo.full_name, pull.number);
    }
  }
  store.update((draft) => {
    const names = student.map((repo) => repo.full_name.toLowerCase());
    draft.open_seed_prs = draft.open_seed_prs.filter((pr) => !names.includes(pr.repository.toLowerCase()));
  });
}

/** What still has to finish before the assignment can be deleted. Queued seed jobs don't: the delete cancels them. */
async function unsettledWork(deps: TeardownDeps, assignmentId: number): Promise<string[]> {
  const [jobs, setup, creating] = await Promise.all([
    must(
      "read the seed jobs",
      deps.db
        .from("repository_seed_jobs")
        .select("id, status, submission_dispatch_status")
        .eq("assignment_id", assignmentId)
    ),
    must(
      "read the handout and grader setup",
      deps.db.from("assignment_repo_setup").select("kind, state").eq("assignment_id", assignmentId)
    ),
    must(
      "read the repositories that are being created",
      deps.db
        .from("repositories")
        .select("id, creation_error, created_at, last_creation_attempt_at")
        .eq("assignment_id", assignmentId)
        .eq("is_github_ready", false)
    )
  ]);
  return [
    ...jobs
      .filter((job) => ["running", "pr_opened"].includes(job.status))
      .map((job) => `seed job ${job.id} is ${job.status}`),
    ...jobs
      .filter((job) => IN_FLIGHT_DISPATCHES.includes(job.submission_dispatch_status))
      .map((job) => `grading for seed job ${job.id} is ${job.submission_dispatch_status}`),
    ...setup
      .filter((row) => row.state === "queued" || row.state === "in_progress")
      .map((row) => `${row.kind} setup is ${row.state}`),
    // A repository that appears after the delete would be nobody's. One that nothing has worked on for this long won't.
    ...creating
      .filter((row) => row.creation_error === null)
      .filter((row) => Date.now() - Date.parse(row.last_creation_attempt_at ?? row.created_at) < CREATION_STALE_MS)
      .map((row) => `repository ${row.id} is being created`)
  ];
}

/**
 * A released review stops the delete. The reviews of archived groups are frozen and don't, and changing one is refused,
 * so those are left alone.
 */
async function unreleaseReviews(deps: TeardownDeps, assignmentId: number): Promise<void> {
  const [submissions, archived] = await Promise.all([
    must(
      "read the submissions",
      deps.db.from("submissions").select("id, assignment_group_id").eq("assignment_id", assignmentId)
    ),
    must(
      "read the archived groups",
      deps.db.from("assignment_groups").select("id").eq("assignment_id", assignmentId).not("archived_at", "is", null)
    )
  ]);
  const frozen = new Set(archived.map((group) => group.id));
  const ids = submissions
    .filter((submission) => submission.assignment_group_id === null || !frozen.has(submission.assignment_group_id))
    .map((submission) => submission.id);
  if (ids.length === 0) return;
  await must(
    "unrelease the reviews",
    deps.db
      .from("submission_reviews")
      .update({ released: false })
      .in("submission_id", ids)
      .eq("released", true)
      .select("id")
  );
}

// --- The delete --------------------------------------------------------------------------------------------------

/**
 * Reads the class, the assignment and all of its repositories again, and returns the repository ids that the delete may
 * expect. Null when the assignment is gone. Throws when any of them isn't this run's.
 */
async function verifyBeforeChange(
  manifest: Manifest,
  deps: TeardownDeps,
  assignmentId: number
): Promise<number[] | null> {
  await verifyClass(manifest, deps);
  const { data: row, error } = await deps.db
    .from("assignments")
    .select(ASSIGNMENT_COLUMNS)
    .eq("id", assignmentId)
    .eq("class_id", manifest.class_id)
    .maybeSingle();
  if (error) throw new Error(`read assignment ${assignmentId}: ${error.message}`);
  if (row === null) {
    const elsewhere = await must(
      "look for the assignment in other classes",
      deps.db.from("assignments").select("class_id").eq("id", assignmentId)
    );
    if (elsewhere.length === 0) return null;
    throw new ManifestError(
      `Refusing to delete assignment ${assignmentId}: it belongs to class ${elsewhere[0].class_id}.`
    );
  }
  const repositories = await must(
    "read the assignment's repositories",
    deps.db
      .from("repositories")
      .select("id, assignment_id, class_id, repository, git_provider")
      .eq("assignment_id", assignmentId)
  );
  return verifyAssignmentOwnership(manifest, assignmentId, observed(row), repositories);
}

async function deleteAssignment(store: ManifestStore, deps: TeardownDeps, assignmentId: number): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let reported = "";
  for (;;) {
    await refreshManifest(store, deps);
    const entry = store.manifest.assignments.find((candidate) => candidate.assignment_id === assignmentId)!;
    // Before anything is changed: a manifest can name the wrong assignment.
    if ((await verifyBeforeChange(store.manifest, deps, assignmentId)) === null) break;

    await recordRemoteIds(store, deps, [entry.slug]);
    await closeSeedPulls(store, deps, entry);
    let waiting = await unsettledWork(deps, assignmentId);
    if (waiting.length === 0) {
      await unreleaseReviews(deps, assignmentId);
      // Again: the delete archives whatever the rows say at that moment, and the steps above took a while.
      const expected = await verifyBeforeChange(store.manifest, deps, assignmentId);
      if (expected === null) break;
      const { data, error } = await deps.db.rpc("delete_assignment_with_all_data", {
        p_assignment_id: assignmentId,
        p_class_id: store.manifest.class_id,
        p_expected_repository_ids: expected,
        p_enqueue_github_archives: true
      });
      if (!error) {
        const result = data as { success?: boolean; message?: string } | null;
        if (!result?.success) throw new Error(`delete assignment ${assignmentId}: ${result?.message ?? "refused"}`);
        deps.log(`deleted assignment ${assignmentId} (${entry.slug}) with ${expected.length} repositories`);
        break;
      }
      // 55006: a job is running. 40001: a repository appeared since it was read. Both pass.
      if (error.code !== "55006" && error.code !== "40001") {
        throw new Error(`delete assignment ${assignmentId}: ${error.message} (${error.code})`);
      }
      waiting = [error.message];
    }
    if (Date.now() > deadline) {
      throw new Error(`assignment ${assignmentId} did not settle: ${waiting.join("; ")}`);
    }
    const message = waiting.join("; ");
    if (message !== reported) deps.log(`waiting for assignment ${assignmentId}: ${message}`);
    reported = message;
    await delay(10_000);
  }
  store.update((draft) => {
    draft.assignments.find((candidate) => candidate.assignment_id === assignmentId)!.deleted = true;
  });
}

/** Rows that should have gone with the assignment. Empty is what L11 asserts. */
export async function leftoverRows(db: Db, assignmentId: number): Promise<string[]> {
  const tables = [
    "assignments",
    "assignment_groups",
    "assignment_groups_members",
    "assignment_group_transitions",
    "assignment_group_archive_snapshots",
    "repository_seed_jobs",
    "repositories",
    "submissions"
  ] as const;
  const counts = await Promise.all(
    tables.map(async (table) => {
      const { count, error } = await db
        .from(table)
        .select("*", { count: "exact", head: true })
        .eq(table === "assignments" ? "id" : "assignment_id", assignmentId);
      if (error) throw new Error(`count ${table}: ${error.message}`);
      return [table, count ?? 0] as const;
    })
  );
  return counts.filter(([, count]) => count > 0).map(([table, count]) => `${count} in ${table}`);
}

// --- The remote repositories -------------------------------------------------------------------------------------

/**
 * Pawtograder renames a repository and then locks it, in separate steps, on GitHub and on Forgejo. The new name alone
 * doesn't say that nobody can push any more.
 */
const isArchived = (repo: { archived: boolean }) => repo.archived === true;

/** Waits for each repository to be archived, then deletes the handout and grader, which hold no student's work. */
async function settleRemoteRepos(store: ManifestStore, deps: TeardownDeps, slugs: string[]): Promise<string[]> {
  const errors: string[] = [];
  const deadline = Date.now() + ARCHIVE_TIMEOUT_MS;
  for (const [list, provider, host] of hosts(deps)) {
    const repos = store.manifest[list].filter(
      (repo) => slugs.includes(repo.assignment_slug) && !["deleted", "absent"].includes(repo.state)
    );
    if (repos.length === 0) continue;
    if (host === null) {
      errors.push(`no credentials to check ${repos.length} repositories in ${list}`);
      continue;
    }
    for (const repo of repos) {
      const setState = (state: RemoteRepo["state"]) =>
        store.update((draft) => {
          draft[list].find((entry) => entry.full_name === repo.full_name)!.state = state;
        });
      try {
        // Only the role says which repositories are deleted below.
        const roleProblem = remoteRoleProblem(store.manifest, repo, provider);
        if (roleProblem !== null) throw new ManifestError(`Refusing ${roleProblem}.`);
        let bound = repo;
        if (repo.identity === null) {
          const found = await host.repo(repo.full_name);
          if (found === null) {
            setState("absent");
            continue;
          }
          bound = structuredClone(repo);
          bindRemoteIdentity(bound, { run_tag: store.manifest.run_tag, provider }, found);
          store.update((draft) => {
            draft[list].find((entry) => entry.full_name === repo.full_name)!.identity = bound.identity;
          });
        }
        const id = bound.identity!.remote_id;
        /** The repository with this id, which has to be this one each time. */
        const read = async () => {
          const current = await host.repoById(id);
          if (current !== null) verifyRemoteIdentity(bound, current);
          return current;
        };
        // A student's repository is checked again when a resumed manifest says it is archived: nothing below does, and
        // it may have been unlocked since, or recorded too early. The others are checked before they are deleted.
        if (repo.state === "live" || repo.role === "student") {
          let recordedState = repo.state;
          const state = await until(
            `${repo.full_name} to be archived`,
            async () => {
              const current = await read();
              if (current === null) return "deleted" as const;
              if (isArchived(current)) return "archived" as const;
              if (recordedState === "archived") {
                setState("live");
                recordedState = "live";
              }
              if (host instanceof ForgejoAdmin) await deps.db.rpc("kick_forgejo_reconciler");
              return null;
            },
            { timeoutMs: Math.max(deadline - Date.now(), 1), intervalMs: 15_000 }
          );
          setState(state);
          if (state === "deleted") continue;
        }
        if (repo.role === "student") continue;
        const current = await read();
        if (current !== null) {
          if (!isArchived(current)) {
            throw new Error(`refusing to delete ${current.full_name}, which is not archived`);
          }
          assertDeletableRepo(store.manifest, bound, provider);
          await host.deleteRepo(current.full_name);
          if ((await host.repoById(id)) !== null)
            throw new Error(`${current.full_name} is still there after its delete`);
        }
        setState("deleted");
      } catch (error) {
        errors.push(`${repo.full_name}: ${messageOf(error)}`);
      }
    }
  }
  return errors;
}

// --- The synthetic users -----------------------------------------------------------------------------------------

/** What an enrollment leaves behind that points at a profile. Assignment data is gone by now. */
const PROFILE_REFERENCES = [
  ["gradebook_column_students", "student_id"],
  ["tags", "profile_id"]
] as const;
/** The same, for the user. */
const USER_REFERENCES = [
  ["notifications", "user_id"],
  ["emails", "user_id"],
  ["tags", "creator_id"],
  ["discussion_thread_watchers", "user_id"],
  ["discussion_thread_read_status", "user_id"],
  ["forgejo_repo_tokens", "user_id"]
] as const;

export async function removeSyntheticUser(manifest: Manifest, deps: TeardownDeps, userId: string): Promise<void> {
  const { db } = deps;
  const { data: authUser, error: authError } = await db.auth.admin.getUserById(userId);
  if (authError && authError.status !== 404) throw new Error(`read the user: ${authError.message}`);
  const { data: row, error: rowError } = await db
    .from("users")
    .select("user_id, email")
    .eq("user_id", userId)
    .maybeSingle();
  if (rowError) throw new Error(`read the user: ${rowError.message}`);
  if (!authUser?.user && row === null) return;
  // Each record of them that is left has to carry the tag.
  if (authUser?.user) verifyUserOwnership(manifest, { user_id: userId, email: authUser.user.email ?? null });
  if (row !== null) verifyUserOwnership(manifest, row);

  // A new account is also enrolled in the demo class, so this covers every class.
  const roles = await must(
    "read the enrollments",
    db.from("user_roles").select("id, private_profile_id, public_profile_id").eq("user_id", userId)
  );
  const profiles = roles.flatMap((role) => [role.private_profile_id, role.public_profile_id]);
  const run = async (what: string, query: PromiseLike<{ error: { message: string; code?: string } | null }>) => {
    const { error } = await query;
    if (error) throw new Error(`${what}: ${error.message} (${error.code})`);
  };

  if (deps.forgejo) {
    for (const account of await deps.forgejo.accountsFor(userId)) await deps.forgejo.deleteAccount(account.login);
  }
  for (const [table, column] of PROFILE_REFERENCES) {
    if (profiles.length > 0)
      await run(
        `delete from ${table}`,
        db
          .from(table)
          .delete()
          .in(column as never, profiles)
      );
  }
  await run("delete the enrollments", db.from("user_roles").delete().eq("user_id", userId));
  for (const [table, column] of USER_REFERENCES) {
    await run(
      `delete from ${table}`,
      db
        .from(table)
        .delete()
        .eq(column as never, userId)
    );
  }
  // Once more: removing an enrollment can write rows of its own.
  for (const [table, column] of PROFILE_REFERENCES) {
    if (profiles.length > 0)
      await run(
        `delete from ${table}`,
        db
          .from(table)
          .delete()
          .in(column as never, profiles)
      );
  }
  if (profiles.length > 0) await run("delete the profiles", db.from("profiles").delete().in("id", profiles));
  await run("delete the user", db.from("users").delete().eq("user_id", userId));
  const { error } = await db.auth.admin.deleteUser(userId);
  if (error && error.status !== 404) throw new Error(`delete the account: ${error.message}`);
}

async function findSyntheticUsers(store: ManifestStore, deps: TeardownDeps): Promise<void> {
  const tagged = await must(
    "find the run's users",
    deps.db.from("users").select("user_id, email").like("email", taggedRows(store.manifest.run_tag))
  );
  const found = tagged.filter((user) => carriesRunTag(user.email, store.manifest.run_tag)).map((user) => user.user_id);
  store.update((draft) => addUnique(draft.synthetic_user_ids, ...found));
}

// --- All of it ---------------------------------------------------------------------------------------------------

export type TeardownResult = { ok: boolean; errors: string[] };

/** What is left of the run in the database. */
export async function findLeaks(manifest: Manifest, deps: TeardownDeps): Promise<string[]> {
  const pattern = taggedRows(manifest.run_tag);
  const [assignments, users] = await Promise.all([
    must("check for assignments", deps.db.from("assignments").select("id").like("slug", pattern)),
    must("check for users", deps.db.from("users").select("user_id").like("email", pattern))
  ]);
  const roles =
    manifest.synthetic_user_ids.length === 0
      ? []
      : await must(
          "check for enrollments",
          deps.db.from("user_roles").select("id").in("user_id", manifest.synthetic_user_ids)
        );
  const live = [...manifest.remote_github_repos, ...manifest.remote_forgejo_repos].filter(
    (repo) => repo.state === "live" || (repo.role !== "student" && repo.state === "archived")
  );
  return [
    ...assignments.map((row) => `assignment ${row.id}`),
    ...users.map((row) => `user ${row.user_id}`),
    ...roles.map((row) => `enrollment ${row.id}`),
    ...live.map((repo) => `repository ${repo.full_name}`)
  ];
}

export async function teardown(
  store: ManifestStore,
  deps: TeardownDeps,
  scope: TeardownScope
): Promise<TeardownResult> {
  const errors: string[] = [];
  store.update((draft) => {
    draft.teardown_status = "in_progress";
    draft.teardown_errors = [];
  });
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      errors.push(`${what}: ${messageOf(error)}`);
      deps.log(`FAILED ${what}: ${messageOf(error)}`);
    }
  };

  await attempt("find what the run created", () => refreshManifest(store, deps));
  if (errors.length === 0) {
    const targets = store.manifest.assignments.filter(
      (entry) => scope.assignmentIds === undefined || scope.assignmentIds.includes(entry.assignment_id)
    );
    for (const entry of targets) {
      if (!entry.deleted) {
        await attempt(`delete assignment ${entry.assignment_id}`, () =>
          deleteAssignment(store, deps, entry.assignment_id)
        );
      }
    }
    const deleted = store.manifest.assignments.filter((entry) => entry.deleted).map((entry) => entry.slug);
    const planned = scope.assignmentIds === undefined ? store.manifest.planned_assignment_slugs : [];
    const wanted = targets.map((entry) => entry.slug);
    const undeleted = store.manifest.assignments.filter((entry) => !entry.deleted).map((entry) => entry.slug);
    const slugs = [...new Set([...deleted.filter((slug) => wanted.includes(slug)), ...planned])].filter(
      (slug) => !undeleted.includes(slug)
    );
    await attempt("record the remote repositories", () => recordRemoteIds(store, deps, slugs));
    for (const error of await settleRemoteRepos(store, deps, slugs)) {
      errors.push(error);
      deps.log(`FAILED ${error}`);
    }
  }

  // A user's profile is referenced by their submissions, so nobody goes while an assignment is left.
  if (scope.users && errors.length === 0) {
    await attempt("find the run's users", () => findSyntheticUsers(store, deps));
    for (const userId of store.manifest.synthetic_user_ids) {
      await attempt(`remove user ${userId}`, () => removeSyntheticUser(store.manifest, deps, userId));
    }
    await attempt("check for leaks", async () => {
      const leaks = await findLeaks(store.manifest, deps);
      if (leaks.length > 0) throw new Error(`left behind: ${leaks.join(", ")}`);
    });
  }

  store.update((draft) => {
    draft.teardown_errors = errors;
    draft.teardown_status = errors.length > 0 ? "failed" : scope.users ? "completed" : "pending";
  });
  return { ok: errors.length === 0, errors };
}

// --- The command -------------------------------------------------------------------------------------------------

export async function runCleanup(manifestPath: string, env: Env): Promise<number> {
  const store = ManifestStore.open(manifestPath);
  if (store.manifest.teardown_status === "completed") {
    console.log(`The run ${store.manifest.run_tag} is already cleaned up.`);
    return 0;
  }
  const target = readTarget(env);
  // What the manifest says is checked before anything is contacted. verifyClass checks the class itself.
  const { class_slug, github_org, forgejo_org } = store.manifest;
  assertStagingClassTarget({ slug: class_slug, is_demo: false, github_org, forgejo_org }, env);
  const secrets = readSecrets(env, store.manifest.provider, { cleanupOnly: true });
  const deps = teardownDeps(store.manifest, target, secrets, env, (message) => console.log(`[cleanup] ${message}`));
  const { ok, errors } = await teardown(store, deps, { users: true });
  if (ok) {
    console.log(`[cleanup] ${store.manifest.run_tag} is gone: no assignments, live repositories or enrollments left.`);
    return 0;
  }
  console.error(`[cleanup] ${errors.length} step(s) failed. The manifest is kept. Run this again:`);
  console.error(`  ${cleanupCommand(manifestPath)}`);
  return 1;
}

async function main(argv: string[]): Promise<number> {
  if (argv.length !== 2 || argv[0] !== "--manifest") {
    console.error("usage: cleanup.ts --manifest <path>");
    return 2;
  }
  try {
    return await runCleanup(argv[1], process.env);
  } catch (error) {
    if (!(error instanceof StagingTargetError) && !(error instanceof ManifestError)) throw error;
    console.error(`Cleanup refused: ${error.message}`);
    return 1;
  }
}

if (/[\\/]staging-group-transitions[\\/]cleanup\.ts$/.test(process.argv[1] ?? "")) {
  void main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Cleanup failed: ${messageOf(error)}`);
      process.exitCode = 1;
    }
  );
}
