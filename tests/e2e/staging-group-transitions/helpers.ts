/**
 * What the live specs share: the run and its manifest, students who push with their own credentials, Manage Groups as
 * an instructor uses it, and waiting for the workers, webhooks and Actions runs that follow.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, type Locator, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { recordRemoteIds, teardown, type TeardownDeps, type TeardownScope } from "./cleanup";
import { cleanupCommand, readRunConfig, type Provider, type RunConfig } from "./config";
import { addUnique, isRunOwnedRepo, ManifestStore, newManifest, upsertRemoteRepo } from "./manifest";
import { githubStudentRoles, loadStagingClass, type StagingClass } from "./preflight";
import {
  createDb,
  delay,
  ForgejoAdmin,
  GithubApp,
  GithubStudent,
  ProviderError,
  must,
  redact,
  secretValues,
  until,
  type Db
} from "./providers";

type Tables = Database["public"]["Tables"];
export type SeedJob = Tables["repository_seed_jobs"]["Row"];
export type Submission = Tables["submissions"]["Row"];
export type Repository = Pick<
  Tables["repositories"]["Row"],
  "id" | "repository" | "assignment_group_id" | "profile_id" | "provisioning_base_sha" | "created_at"
>;
type TestingUtils = typeof import("../TestingUtils");
type TestingUser = import("../TestingUtils").TestingUser;

const MINUTE = 60_000;
/** Provisioning runs on queues that are read each minute, and a retry can follow a rate limit. */
export const REPO_TIMEOUT_MS = 8 * MINUTE;
export const SEED_TIMEOUT_MS = 8 * MINUTE;
/** An Actions run has to be queued, get a runner, grade and report. */
export const GRADING_TIMEOUT_MS = 15 * MINUTE;

// --- The run -----------------------------------------------------------------------------------------------------

export type Student = {
  /** The name that Manage Groups shows. */
  name: string;
  profileId: string;
  userId: string;
  /** Their account on the Git host, which also names their repository and import branch. */
  login: string;
  /** Their own token. Nothing in this file pushes with any other. */
  token: string;
  testingUser: TestingUser;
};

export type Run = {
  config: RunConfig;
  provider: Provider;
  store: ManifestStore;
  db: Db;
  klass: StagingClass;
  app: GithubApp;
  forgejo: ForgejoAdmin | null;
  utils: TestingUtils;
  instructor: TestingUser;
  students: [Student, Student, Student];
  /** Assignments that this spec file created, which its afterAll removes. */
  assignmentIds: number[];
  log: (message: string) => void;
};

/**
 * TestingUtils connects when it is imported, to whatever SUPABASE_URL says, and falls back to .env.local. So the
 * validated target is put in the environment first, and the import waits until then. It also lets `--list` work
 * without any settings.
 */
function loadTestingUtils(config: RunConfig): TestingUtils {
  Object.assign(process.env, {
    SUPABASE_URL: config.apiUrl,
    NEXT_PUBLIC_SUPABASE_URL: config.apiUrl,
    SUPABASE_SERVICE_ROLE_KEY: config.secrets.serviceRoleKey,
    SUPABASE_ANON_KEY: config.secrets.anonKey,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: config.secrets.anonKey,
    NEXT_PUBLIC_PAWTOGRADER_WEB_URL: config.appUrl,
    BASE_URL: config.appUrl
  });
  // Not `import()`: Playwright compiles what is required, and Node would load this file as it is.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../TestingUtils") as TestingUtils;
}

function openManifest(config: RunConfig, klass: StagingClass): ManifestStore {
  if (fs.existsSync(config.manifestPath)) {
    const store = ManifestStore.open(config.manifestPath);
    if (store.manifest.run_tag !== config.runTag || store.manifest.class_id !== klass.id) {
      throw new Error(`${config.manifestPath} belongs to another run`);
    }
    return store;
  }
  return ManifestStore.create(
    config.manifestPath,
    newManifest({
      run_tag: config.runTag,
      class_id: klass.id,
      class_slug: klass.slug,
      provider: config.selection,
      api_url: config.apiUrl,
      forgejo_url: config.forgejoUrl,
      github_org: klass.githubOrg,
      forgejo_org: klass.forgejoOrg
    })
  );
}

/** Validates the target again, then opens the run's manifest and its people. Called from each spec's beforeAll. */
export async function startRun(provider: Provider): Promise<Run> {
  const config = readRunConfig();
  const db = createDb(config.apiUrl, config.secrets.serviceRoleKey);
  const klass = await loadStagingClass(db, config);
  const store = openManifest(config, klass);
  const utils = loadTestingUtils(config);
  const run: Omit<Run, "instructor" | "students"> = {
    config,
    provider,
    store,
    db,
    klass,
    app: new GithubApp(config.secrets.githubApp, klass.githubOrg),
    forgejo: config.secrets.forgejoAdmin ? new ForgejoAdmin(config.forgejoUrl, config.secrets.forgejoAdmin) : null,
    utils,
    assignmentIds: [],
    log: (message) => console.log(`[${provider}] ${redact(message, secretValues(config.secrets))}`)
  };
  const instructor = await syntheticUser(run, "instructor", "instructor");
  const students = provider === "github" ? await githubStudents(run) : await forgejoStudents(run);
  return { ...run, instructor, students };
}

/** Removes this spec's assignments. The users stay for the other spec, and go when the runner script cleans up. */
export async function finishRun(run: Run | undefined): Promise<void> {
  if (run === undefined || run.assignmentIds.length === 0) return;
  if (run.config.keepArtifacts) {
    run.log(`kept ${run.assignmentIds.length} assignments. To remove them:\n  ${cleanupCommand(run.store.path)}`);
    return;
  }
  await teardownOrThrow(run, { assignmentIds: run.assignmentIds, users: false });
}

export async function teardownOrThrow(run: Run, scope: TeardownScope): Promise<void> {
  const deps: TeardownDeps = { db: run.db, github: run.app, forgejo: run.forgejo, env: process.env, log: run.log };
  const { ok, errors } = await teardown(run.store, deps, scope);
  if (!ok) throw new Error(`Teardown failed:\n${errors.join("\n")}\nRun:\n  ${cleanupCommand(run.store.path)}`);
}

async function syntheticUser(
  run: Pick<Run, "config" | "store" | "db" | "klass" | "utils">,
  role: "instructor" | "student",
  suffix: string
): Promise<TestingUser> {
  const name = `${run.config.runTag}-${suffix}`;
  const email = `${name}@pawtograder.net`;
  run.store.update((draft) => addUnique(draft.planned_user_emails, email));
  const user = await run.utils.createUserInClass({
    role,
    class_id: run.klass.id,
    name,
    public_profile_name: `${name}-pseudonym`,
    email,
    // A random password. The default one is public, and this account can sign in on staging.
    useMagicLink: true,
    canary: false
  });
  run.store.update((draft) => addUnique(draft.synthetic_user_ids, user.user_id));
  return user;
}

const three = <T>(list: T[]): [T, T, T] => {
  if (list.length !== 3) throw new Error(`expected 3 students, not ${list.length}`);
  return list as [T, T, T];
};

/** The three persistent GitHub accounts. They stay enrolled, so they aren't in the manifest. */
async function githubStudents(run: Pick<Run, "config" | "db" | "klass">): Promise<[Student, Student, Student]> {
  const enrolled = await githubStudentRoles(run.db, run.klass.id, run.config);
  const profiles = await must(
    "read the students' names",
    run.db
      .from("profiles")
      .select("id, name")
      .in(
        "id",
        enrolled.flatMap(({ role }) => [role.private_profile_id, role.public_profile_id])
      )
  );
  const nameOf = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? "";
  const students = three(
    enrolled.map(({ pat, role }) => ({
      name: nameOf(role.private_profile_id),
      profileId: role.private_profile_id,
      userId: role.user_id,
      login: role.users!.github_username!,
      token: pat,
      testingUser: {
        private_profile_name: nameOf(role.private_profile_id),
        public_profile_name: nameOf(role.public_profile_id),
        email: role.users!.email ?? "",
        user_id: role.user_id,
        private_profile_id: role.private_profile_id,
        public_profile_id: role.public_profile_id,
        class_id: run.klass.id,
        password: ""
      }
    }))
  );
  if (new Set(students.map((student) => student.name)).size !== 3) {
    throw new Error("The GitHub students need different names in the class: Manage Groups is driven by name.");
  }
  return students;
}

/** Enrolls three students, and waits for forgejo-reconciler to make their accounts. */
async function forgejoStudents(
  run: Pick<Run, "config" | "store" | "db" | "klass" | "utils" | "forgejo" | "log">
): Promise<[Student, Student, Student]> {
  const admin = run.forgejo!;
  const students: Student[] = [];
  for (const suffix of ["s1", "s2", "s3"]) {
    const user = await syntheticUser(run, "student", suffix);
    const login = await until(
      `forgejo-reconciler to create the account of ${suffix}`,
      async () => {
        const [account] = await admin.accountsFor(user.user_id);
        // The row is how Pawtograder knows the account, and it can come a moment later.
        const { data } = await run.db
          .from("git_accounts")
          .select("login")
          .eq("user_id", user.user_id)
          .eq("provider", "forgejo")
          .maybeSingle();
        if (account && data?.login) return account.login;
        await run.db.rpc("kick_forgejo_reconciler");
        return null;
      },
      { timeoutMs: REPO_TIMEOUT_MS, intervalMs: 10_000 }
    );
    students.push({
      name: user.private_profile_name,
      profileId: user.private_profile_id,
      userId: user.user_id,
      login,
      // The administrator makes the token, and it then acts only as the student. Token names are unique per account.
      token: await admin.createStudentToken(login, `staging-validation-${Date.now().toString(36)}`),
      testingUser: user
    });
  }
  return three(students);
}

/** A database client signed in as the instructor, for functions that check who is asking. */
export async function instructorClient(run: Run): Promise<Db> {
  return createClient<Database>(run.config.apiUrl, run.config.secrets.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${await run.utils.getAuthTokenForUser(run.instructor)}` } }
  });
}

// --- Assignments and groups --------------------------------------------------------------------------------------

export type LiveAssignment = { id: number; slug: string; handoutRepo: string; graderRepo: string | null };

/**
 * An assignment with its own handout and grader repositories, which Pawtograder sets up. It isn't released, so there are no student
 * repositories until `release`. Form the groups in between.
 */
export async function createAssignment(
  run: Run,
  key: string,
  options: {
    group_config: "groups" | "both";
    has_autograder?: boolean;
    protect_require_pull_request?: boolean;
    due_date?: Date;
  }
): Promise<LiveAssignment> {
  const { db, klass, provider } = run;
  const slug = `${run.config.runTag}-${provider === "github" ? "gh" : "fj"}-${key}`;
  run.store.update((draft) => addUnique(draft.planned_assignment_slugs, slug));
  const settings = await must(
    "create the self-review settings",
    db.from("assignment_self_review_settings").insert({ class_id: klass.id, enabled: false }).select("id").single()
  );
  const hasAutograder = options.has_autograder ?? true;
  const { id } = await must(
    "create the assignment",
    db
      .from("assignments")
      .insert({
        class_id: klass.id,
        title: slug,
        slug,
        git_provider: provider,
        repo_mode: "template_only_staff",
        group_config: options.group_config,
        min_group_size: 1,
        max_group_size: 4,
        allow_student_formed_groups: true,
        has_autograder: hasAutograder,
        // Lets a commit without the files that the grader expects be submitted.
        permit_empty_submissions: true,
        // A student's late push must stay late: with tokens, one could be spent for them.
        max_late_tokens: 0,
        protect_require_pull_request: options.protect_require_pull_request ?? false,
        protect_required_reviewers: 0,
        release_date: daysFromNow(3),
        due_date: options.due_date?.toISOString() ?? daysFromNow(7),
        self_review_setting_id: settings.id,
        skip_repo_setup: false
      })
      .select("id")
      .single()
  );
  run.assignmentIds.push(id);
  run.store.update((draft) =>
    draft.assignments.push({
      assignment_id: id,
      slug,
      provider,
      expected_repository_ids: [],
      handout_repo: null,
      grader_repo: null,
      deleted: false
    })
  );
  if (provider === "forgejo") {
    // The New Assignment page makes this call for a Forgejo assignment. GitHub's handout is queued by the insert.
    const { error } = await db.functions.invoke("assignment-create-handout-repo", {
      body: { assignment_id: id, class_id: klass.id }
    });
    if (error) throw new Error(`create the Forgejo handout: ${error.message}`);
  }
  const ready = await until(
    `the handout and grader repositories of ${slug}`,
    async () => {
      const setup = await must(
        "read the repository setup",
        db.from("assignment_repo_setup").select("kind, state, last_error").eq("assignment_id", id)
      );
      const failed = setup.find((row) => row.state === "failed");
      if (failed) throw new Error(`${failed.kind} setup failed: ${failed.last_error}`);
      if (setup.some((row) => row.state === "queued" || row.state === "in_progress")) return null;
      const row = await must(
        "read the assignment",
        db.from("assignments").select("template_repo, autograder(grader_repo, workflow_sha)").eq("id", id).single()
      );
      const autograder = Array.isArray(row.autograder) ? row.autograder[0] : row.autograder;
      if (!row.template_repo) return null;
      // Without the workflow's hash every submission is refused.
      if (hasAutograder && (!autograder?.grader_repo || !autograder.workflow_sha)) return null;
      return { handoutRepo: row.template_repo, graderRepo: autograder?.grader_repo ?? null };
    },
    { timeoutMs: REPO_TIMEOUT_MS }
  );
  const owner = { run_tag: run.config.runTag, class_slug: klass.slug };
  const handoutOrg = provider === "github" ? klass.githubOrg : klass.forgejoOrg;
  if (!isRunOwnedRepo(ready.handoutRepo, { ...owner, org: handoutOrg })) {
    throw new Error(`${ready.handoutRepo} is not this run's handout`);
  }
  run.store.update((draft) => {
    const entry = draft.assignments.find((assignment) => assignment.assignment_id === id)!;
    entry.handout_repo = ready.handoutRepo;
    entry.grader_repo = ready.graderRepo;
    upsertRemoteRepo(provider === "github" ? draft.remote_github_repos : draft.remote_forgejo_repos, {
      full_name: ready.handoutRepo,
      role: "handout",
      assignment_slug: slug
    });
    if (ready.graderRepo) {
      upsertRemoteRepo(draft.remote_github_repos, {
        full_name: ready.graderRepo,
        role: "grader",
        assignment_slug: slug
      });
    }
  });
  await recordRemoteIds(run.store, { github: run.app, forgejo: run.forgejo }, [slug]);
  run.log(`created ${slug} (${id})`);
  return { id, slug, ...ready };
}

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

/** Moves the release into the past, which creates a repository for each group and, with `both`, each other student. */
export async function release(run: Run, assignment: LiveAssignment): Promise<void> {
  await must(
    "release the assignment",
    run.db
      .from("assignments")
      .update({ release_date: new Date(Date.now() - 5 * MINUTE).toISOString() })
      .eq("id", assignment.id)
      .select("id")
      .single()
  );
}

/** Makes the assignment past due as of now: every commit so far was in time. */
export async function passDueDate(run: Run, assignment: LiveAssignment): Promise<void> {
  const dueDate = new Date(Date.now() - 2_000).toISOString();
  await must(
    "pass the due date",
    run.db.from("assignments").update({ due_date: dueDate }).eq("id", assignment.id).select("id").single()
  );
  // Wait until the remote server's clock is strictly past the recorded due date, rather than sleeping a fixed delay.
  const dueMs = Date.parse(dueDate);
  await until(
    `assignment ${assignment.id} to be past its due date`,
    async () => {
      const response = await fetch(`${run.config.apiUrl}/rest/v1/assignments?id=eq.${assignment.id}&select=due_date`, {
        headers: {
          apikey: run.config.secrets.serviceRoleKey,
          Authorization: `Bearer ${run.config.secrets.serviceRoleKey}`
        },
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) return null;
      const rows = (await response.json()) as Array<{ due_date?: string | null }>;
      const recordedMs = rows[0]?.due_date ? Date.parse(rows[0].due_date) : Number.NaN;
      const serverDateHeader = response.headers.get("date");
      const serverNowMs = serverDateHeader ? Date.parse(serverDateHeader) : Date.now();
      if (!Number.isFinite(recordedMs) || !Number.isFinite(serverNowMs)) return null;
      return serverNowMs > Math.max(dueMs, recordedMs) + 1_000 ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 500 }
  );
}

/** A group made directly in the database, for a scenario that starts from one. */
export async function createGroup(
  run: Run,
  assignment: LiveAssignment,
  name: string,
  members: Student[]
): Promise<number> {
  const scope = { assignment_id: assignment.id, class_id: run.klass.id };
  const group = await must(
    `create the group ${name}`,
    run.db
      .from("assignment_groups")
      .insert({ ...scope, name })
      .select("id")
      .single()
  );
  await must(
    `add the members of ${name}`,
    run.db
      .from("assignment_groups_members")
      .insert(
        members.map((member) => ({
          ...scope,
          assignment_group_id: group.id,
          profile_id: member.profileId,
          added_by: run.instructor.private_profile_id
        }))
      )
      .select("id")
  );
  return group.id;
}

export type GroupRow = Pick<
  Tables["assignment_groups"]["Row"],
  "id" | "name" | "repo_slug" | "archived_at" | "archived_reason"
>;

export async function activeGroup(run: Run, assignment: LiveAssignment, name: string): Promise<GroupRow> {
  return must(
    `read the group ${name}`,
    run.db
      .from("assignment_groups")
      .select("id, name, repo_slug, archived_at, archived_reason")
      .eq("assignment_id", assignment.id)
      .eq("name", name)
      .is("archived_at", null)
      .single()
  );
}

export async function groupById(run: Run, groupId: number): Promise<GroupRow> {
  return must(
    `read the group ${groupId}`,
    run.db
      .from("assignment_groups")
      .select("id, name, repo_slug, archived_at, archived_reason")
      .eq("id", groupId)
      .single()
  );
}

// --- Repositories ------------------------------------------------------------------------------------------------

export type Owner = { group: number } | { student: Student };

const ownerFilter = (owner: Owner) =>
  "group" in owner
    ? (["assignment_group_id", owner.group] as const)
    : (["profile_id", owner.student.profileId] as const);

const REPOSITORY_COLUMNS =
  "id, repository, assignment_group_id, profile_id, provisioning_base_sha, created_at, is_github_ready";

export async function findRepository(run: Run, assignment: LiveAssignment, owner: Owner) {
  const [column, value] = ownerFilter(owner);
  const { data, error } = await run.db
    .from("repositories")
    .select(REPOSITORY_COLUMNS)
    .eq("assignment_id", assignment.id)
    .eq(column, value)
    .maybeSingle();
  if (error) throw new Error(`read the repository: ${error.message}`);
  return data;
}

/**
 * Waits for the repository of a group or student, and for `readers` to be able to use it. Records it in the manifest.
 */
export async function waitForRepoReady(
  run: Run,
  assignment: LiveAssignment,
  owner: Owner,
  readers: Student[]
): Promise<Repository> {
  const label = "group" in owner ? `group ${owner.group}` : owner.student.login;
  const row = await until(
    `the repository of ${label}`,
    async () => {
      const found = await findRepository(run, assignment, owner);
      if (found?.is_github_ready) return found;
      if (run.provider === "forgejo") await run.db.rpc("kick_forgejo_reconciler");
      return null;
    },
    { timeoutMs: REPO_TIMEOUT_MS, intervalMs: 8_000 }
  );
  const org = run.provider === "github" ? run.klass.githubOrg : run.klass.forgejoOrg;
  if (!isRunOwnedRepo(row.repository, { run_tag: run.config.runTag, class_slug: run.klass.slug, org })) {
    throw new Error(`${row.repository} is not this run's repository`);
  }
  run.store.update((draft) => {
    addUnique(
      draft.assignments.find((entry) => entry.assignment_id === assignment.id)!.expected_repository_ids,
      row.id
    );
    upsertRemoteRepo(run.provider === "github" ? draft.remote_github_repos : draft.remote_forgejo_repos, {
      full_name: row.repository,
      role: "student",
      assignment_slug: assignment.slug
    });
  });
  await recordRemoteIds(run.store, { github: run.app, forgejo: run.forgejo }, [assignment.slug]);
  for (const reader of readers) await waitForAccess(run, row.repository, reader);
  return row;
}

/** Access is granted after the repository exists. Someone who isn't yet a member of the organization gets an invitation. */
async function waitForAccess(run: Run, repository: string, student: Student): Promise<void> {
  const org = run.klass.githubOrg;
  await until(
    `${student.login} to have access to ${repository}`,
    async () => {
      if (run.provider === "github") {
        await new GithubStudent(student.token).acceptInvitations((name) =>
          isRunOwnedRepo(name, { run_tag: run.config.runTag, class_slug: run.klass.slug, org })
        );
      }
      return (await canRead(run, repository, student)) ? true : null;
    },
    { timeoutMs: 4 * MINUTE }
  );
}

export async function canRead(run: Run, repository: string, student: Student): Promise<boolean> {
  return withGit(run, student, async (git) => git.canReach(repository));
}

// --- Git, as a student -------------------------------------------------------------------------------------------

const runFile = promisify(execFile);

/** Settings for a git process that knows one student's credential, for one origin, and nothing of this machine's. */
export function gitEnvironment(options: {
  home: string;
  origin: string;
  username: string;
  token: string;
  path: string | undefined;
}): Record<string, string> {
  const credential = Buffer.from(`${options.username}:${options.token}`).toString("base64");
  const settings = [
    // In the environment and not in the arguments, which every process on the machine can read.
    [`http.${options.origin}/.extraheader`, `Authorization: Basic ${credential}`],
    ["credential.helper", ""],
    ["core.hooksPath", "/dev/null"],
    ["init.defaultBranch", "main"],
    ["commit.gpgsign", "false"],
    ["http.followRedirects", "initial"]
  ];
  return {
    PATH: options.path ?? "/usr/bin:/bin",
    HOME: options.home,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ASKPASS: "/bin/false",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(
      settings.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value]
      ])
    )
  };
}

export class StudentGit {
  constructor(
    private readonly origin: string,
    private readonly directory: string,
    private readonly environment: Record<string, string>,
    private readonly secrets: string[]
  ) {}

  private async exec(args: string[], cwd: string): Promise<string> {
    try {
      const { stdout } = await runFile("git", args, {
        cwd,
        env: this.environment as NodeJS.ProcessEnv,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 3 * MINUTE
      });
      return stdout;
    } catch (error) {
      const { stderr, message } = error as { stderr?: string; message: string };
      throw new Error(redact(`git ${args[0]} failed: ${stderr || message}`, this.secrets));
    }
  }

  private url = (repository: string) => `${this.origin}/${repository}.git`;

  async canReach(repository: string): Promise<boolean> {
    try {
      await this.exec(["ls-remote", "--heads", this.url(repository)], this.directory);
      return true;
    } catch {
      return false;
    }
  }

  async clone(repository: string): Promise<Clone> {
    const target = fs.mkdtempSync(path.join(this.directory, "clone-"));
    await this.exec(["clone", "--quiet", this.url(repository), target], this.directory);
    return new Clone(target, (args) => this.exec(args, target));
  }
}

/** A working copy with the repository's whole history. */
export class Clone {
  constructor(
    readonly directory: string,
    readonly git: (args: string[]) => Promise<string>
  ) {}

  private line = async (...args: string[]) => (await this.git(args)).trim();

  head = () => this.line("rev-parse", "HEAD");
  resolve = (ref: string) => this.line("rev-parse", "--verify", `${ref}^{commit}`);
  tree = (ref: string) => this.line("rev-parse", "--verify", `${ref}^{tree}`);
  message = (ref: string) => this.git(["log", "-1", "--format=%B", ref]);
  show = (ref: string, file: string) => this.git(["show", `${ref}:${file}`]);

  async files(ref: string): Promise<string[]> {
    return (await this.git(["ls-tree", "-r", "--name-only", "-z", ref])).split("\0").filter((name) => name !== "");
  }

  async remoteBranches(): Promise<string[]> {
    const refs = await this.git(["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"]);
    return refs.split("\n").filter((name) => name !== "" && name !== "HEAD");
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    // `merge-base --is-ancestor` reports "no" and "no such commit" alike here, so check that both exist first.
    await Promise.all([this.resolve(ancestor), this.resolve(descendant)]);
    return this.git(["merge-base", "--is-ancestor", ancestor, descendant]).then(
      () => true,
      () => false
    );
  }

  async commitFile(student: Student, file: string, content: string, message: string): Promise<string> {
    fs.writeFileSync(path.join(this.directory, file), content);
    await this.git(["add", "--", file]);
    await this.git([...this.identity(student), "commit", "--quiet", "-m", message]);
    return this.head();
  }

  async merge(student: Student, ref: string, message: string): Promise<string> {
    await this.git([...this.identity(student), "merge", "--quiet", "-m", message, ref]);
    return this.head();
  }

  /** An empty commit, for a submission whose files are already there. */
  async commitEmpty(student: Student, message: string): Promise<string> {
    await this.git([...this.identity(student), "commit", "--quiet", "--allow-empty", "-m", message]);
    return this.head();
  }

  push = (ref = "HEAD:refs/heads/main") => this.git(["push", "--quiet", "origin", ref]);

  private identity = (student: Student) => [
    "-c",
    `user.name=${student.login}`,
    "-c",
    `user.email=${student.login}@users.noreply.invalid`
  ];
}

/** Runs `use` with git signed in as `student`, in a directory that is removed afterwards. */
export async function withGit<T>(run: Run, student: Student, use: (git: StudentGit) => Promise<T>): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "staging-1278-"));
  try {
    const origin = run.provider === "github" ? "https://github.com" : run.config.forgejoUrl;
    const environment = gitEnvironment({
      home: directory,
      origin,
      username: student.login,
      token: student.token,
      path: process.env.PATH
    });
    return await use(
      new StudentGit(origin, directory, environment, [student.token, ...secretValues(run.config.secrets)])
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** One student pushes one file to a repository's main branch. */
export const pushFile = (
  run: Run,
  student: Student,
  repository: string,
  file: string,
  content: string,
  message: string
) =>
  withGit(run, student, async (git) => {
    const clone = await git.clone(repository);
    const sha = await clone.commitFile(student, file, content, message);
    await clone.push();
    return sha;
  });

/** The words that make a push to main count as a submission, or not count as one, on each host. */
export const submitMessage = (run: Run, text: string) => (run.provider === "github" ? `${text} #submit` : text);
export const quietMessage = (run: Run, text: string) => (run.provider === "github" ? text : `${text} [skip ci]`);

// --- Submissions and seed jobs -----------------------------------------------------------------------------------

export async function submissionsOf(run: Run, assignment: LiveAssignment, owner?: Owner): Promise<Submission[]> {
  const all = await must(
    "read the submissions",
    run.db.from("submissions").select("*").eq("assignment_id", assignment.id).order("id")
  );
  if (owner === undefined) return all;
  return all.filter((row) =>
    "group" in owner ? row.assignment_group_id === owner.group : row.profile_id === owner.student.profileId
  );
}

/** The grader's result. Throws when grading ended in an error. */
async function graderResult(run: Run, submissionId: number) {
  const { data, error } = await run.db
    .from("grader_results")
    .select("id, score, max_score, errors")
    .eq("submission_id", submissionId)
    .maybeSingle();
  if (error) throw new Error(`read the grader result: ${error.message}`);
  if (data?.errors) throw new Error(`grading submission ${submissionId} failed: ${JSON.stringify(data.errors)}`);
  return data;
}

/** Waits for the submission of `sha` to be active, and graded when the assignment has an autograder. */
export async function waitForSubmission(
  run: Run,
  assignment: LiveAssignment,
  owner: Owner,
  sha: string,
  { graded }: { graded: boolean }
): Promise<Submission> {
  return until(
    `the submission of ${sha.slice(0, 7)}${graded ? " to be graded" : ""}`,
    async () => {
      const found = (await submissionsOf(run, assignment, owner)).find((row) => row.sha === sha && row.is_active);
      if (!found) return null;
      return !graded || (await graderResult(run, found.id)) !== null ? found : null;
    },
    { timeoutMs: GRADING_TIMEOUT_MS, intervalMs: 10_000 }
  );
}

/** Checks that there are no submissions, and that none turns up within `settleMs`. */
export async function assertZeroUnwantedSubmissions(
  run: Run,
  assignment: LiveAssignment,
  { owners, settleMs = 90_000 }: { owners?: Owner[]; settleMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const found = owners
      ? (await Promise.all(owners.map((owner) => submissionsOf(run, assignment, owner)))).flat()
      : await submissionsOf(run, assignment);
    expect(
      found.map((row) => ({ id: row.id, sha: row.sha, seed_job_id: row.seed_job_id })),
      "submissions that nobody asked for"
    ).toEqual([]);
    if (Date.now() >= deadline) return;
    await delay(10_000);
  }
}

export async function seedJobs(run: Run, assignment: LiveAssignment): Promise<SeedJob[]> {
  return must(
    "read the seed jobs",
    run.db.from("repository_seed_jobs").select("*").eq("assignment_id", assignment.id).order("id")
  );
}

export async function seedJob(run: Run, jobId: number): Promise<SeedJob> {
  return must(`read seed job ${jobId}`, run.db.from("repository_seed_jobs").select("*").eq("id", jobId).single());
}

/** The one job that copies to `owner`. */
export async function seedJobTo(run: Run, assignment: LiveAssignment, owner: Owner): Promise<SeedJob> {
  const jobs = (await seedJobs(run, assignment)).filter((job) =>
    "group" in owner ? job.target_group_id === owner.group : job.target_profile_id === owner.student.profileId
  );
  expect(jobs, "copies to this target").toHaveLength(1);
  return jobs[0];
}

/** Waits for the webhook to act on a seed pull request that was merged or closed. */
export async function waitForSeedPrSettled(run: Run, jobId: number, expected: string): Promise<SeedJob> {
  const job = await until(
    `the webhook to settle the pull request of seed job ${jobId}`,
    async () => {
      const current = await seedJob(run, jobId);
      return current.status === "pr_opened" ? null : current;
    },
    { timeoutMs: 5 * MINUTE }
  );
  expect(job.status, `seed job ${jobId}: ${job.error ?? job.warning ?? "no error"}`).toBe(expected);
  return job;
}

const UNFINISHED_JOBS = ["pending", "waiting_for_target", "waiting_for_repo", "running"];

/**
 * Waits until the copy has stopped, and checks that it stopped as `expected`. An open pull request counts as stopped:
 * the worker is done, and a person is next.
 */
export async function waitForSeedJobTerminal(
  run: Run,
  jobId: number,
  expected: string = "completed",
  timeoutMs = SEED_TIMEOUT_MS
): Promise<SeedJob> {
  const job = await until(
    `seed job ${jobId} to finish`,
    async () => {
      const current = await seedJob(run, jobId);
      if (run.provider === "forgejo" && current.status.startsWith("waiting_for_")) {
        await run.db.rpc("kick_forgejo_reconciler");
      }
      return UNFINISHED_JOBS.includes(current.status) ? null : current;
    },
    { timeoutMs }
  );
  expect(job.status, `seed job ${jobId}: ${job.error ?? job.warning ?? "no error"}`).toBe(expected);
  return job;
}

/** Waits for the submission that a split's staff-triggered grading creates to be active, and graded. */
export async function waitForSeedSubmissionActive(
  run: Run,
  jobId: number,
  { graded }: { graded: boolean }
): Promise<Submission> {
  const submission = await until(
    `the submission from seed job ${jobId}`,
    async () => {
      const job = await seedJob(run, jobId);
      if (["failed", "dispatch_uncertain"].includes(job.submission_dispatch_status)) {
        throw new Error(
          `grading for seed job ${jobId}: ${job.submission_dispatch_status}: ${job.submission_dispatch_error}`
        );
      }
      const { data, error } = await run.db
        .from("submissions")
        .select("*")
        .eq("seed_job_id", jobId)
        .eq("is_active", true)
        .maybeSingle();
      if (error) throw new Error(`read the seeded submission: ${error.message}`);
      if (data === null || job.submission_dispatch_status !== "completed") return null;
      return !graded || (await graderResult(run, data.id)) !== null ? data : null;
    },
    { timeoutMs: GRADING_TIMEOUT_MS, intervalMs: 10_000 }
  );
  const job = await seedJob(run, jobId);
  expect(submission).toMatchObject({ seed_job_id: jobId, staff_triggered: true, is_active: true, sha: job.result_sha });
  expect(job.resulting_submission_id).toBe(submission.id);
  return submission;
}

/** Waits for the Actions run of a commit to end, whatever it concluded. */
export async function waitForActionsRun(
  run: Run,
  repository: string,
  sha: string,
  timeoutMs = GRADING_TIMEOUT_MS
): Promise<void> {
  await until(
    `the Actions run of ${sha.slice(0, 7)} in ${repository}`,
    async () => {
      if (run.provider === "github") {
        const runs = await run.app.runs(repository, sha);
        return runs.length > 0 && runs.every((entry) => entry.status === "completed") ? true : null;
      }
      const ended = ["success", "failure", "cancelled", "skipped"];
      const runs = (await run.forgejo!.runs(repository)).filter((entry) => entry.commit_sha === sha);
      return runs.length > 0 && runs.every((entry) => ended.includes(entry.status)) ? true : null;
    },
    { timeoutMs, intervalMs: 10_000 }
  );
}

export async function actionsRunsOf(
  run: Run,
  repository: string,
  sha?: string
): Promise<{ event: string; ref: string }[]> {
  if (run.provider === "github") {
    return (await run.app.runs(repository, sha)).map((entry) => ({ event: entry.event, ref: entry.head_branch ?? "" }));
  }
  return (await run.forgejo!.runs(repository))
    .filter((entry) => sha === undefined || entry.commit_sha === sha)
    .map((entry) => ({ event: entry.event, ref: entry.prettyref }));
}

// --- Grading -----------------------------------------------------------------------------------------------------

/** Grades a submission by hand with one rubric comment, and completes its review without releasing it. */
export async function gradeByHand(run: Run, assignment: LiveAssignment, submission: Submission): Promise<number> {
  const { db, klass } = run;
  const review = await must(
    "read the grading review",
    db.from("submission_reviews").select("id, rubric_id").eq("id", submission.grading_review_id!).single()
  );
  const scope = { class_id: klass.id, assignment_id: assignment.id, rubric_id: review.rubric_id };
  const part = await must(
    "add a rubric part",
    db
      .from("rubric_parts")
      .insert({ ...scope, name: "Live validation", ordinal: 50 })
      .select("id")
      .single()
  );
  const criteria = await must(
    "add a rubric criterion",
    db
      .from("rubric_criteria")
      .insert({ ...scope, rubric_part_id: part.id, name: "Work", ordinal: 50, total_points: 10, is_additive: true })
      .select("id")
      .single()
  );
  const check = await must(
    "add a rubric check",
    db
      .from("rubric_checks")
      .insert({
        ...scope,
        rubric_criteria_id: criteria.id,
        name: "Is present",
        ordinal: 50,
        points: 7,
        is_annotation: false,
        is_comment_required: false,
        is_required: false
      })
      .select("id")
      .single()
  );
  const grader = run.instructor.private_profile_id;
  await must(
    "add the rubric comment",
    db
      .from("submission_comments")
      .insert({
        class_id: klass.id,
        submission_id: submission.id,
        submission_review_id: review.id,
        rubric_check_id: check.id,
        author: grader,
        comment: "Live validation",
        points: 7
      })
      .select("id")
      .single()
  );
  await must(
    "complete the review",
    db
      .from("submission_reviews")
      .update({ grader, completed_by: grader, completed_at: new Date().toISOString() })
      .eq("id", review.id)
      .select("id")
      .single()
  );
  return review.id;
}

/** A review's totals, which an archived group keeps. */
export const reviewTotals = (run: Run, reviewId: number) =>
  must(
    "read the review's totals",
    run.db
      .from("submission_reviews")
      .select("total_score, individual_scores, per_student_grading_totals, released, completed_at")
      .eq("id", reviewId)
      .single()
  );

// --- Manage Groups -----------------------------------------------------------------------------------------------

const visible = (locator: Locator) => locator.filter({ visible: true });

/** Manage Groups as the instructor sees it. Every split and merge in the specs is made here, and not by an RPC. */
export class ManageGroups {
  private constructor(
    private readonly run: Run,
    private readonly page: Page,
    private readonly assignment: LiveAssignment
  ) {}

  static async open(run: Run, page: Page, assignment: LiveAssignment): Promise<ManageGroups> {
    await run.utils.loginAsUser(page, run.instructor, undefined, true, { navigateTo: false });
    const groups = new ManageGroups(run, page, assignment);
    await groups.reload();
    return groups;
  }

  async reload(): Promise<void> {
    await this.run.utils.gotoCourseUrlWhenHeadingVisible(
      this.page,
      `/course/${this.run.klass.id}/manage/assignments/${this.assignment.id}/groups`,
      "Configure Groups"
    );
  }

  private async viewByGroup(): Promise<void> {
    const toggle = this.page.getByRole("checkbox", { name: "View by group" });
    if (await toggle.isChecked()) return;
    await visible(this.page.locator("label").filter({ has: toggle })).click();
    await expect(toggle).toBeChecked();
  }

  /** The row of one group. Names of a run's groups contain each other (beta, beta-1), so this matches the whole name. */
  row(name: string): Locator {
    return visible(this.page.getByRole("row").filter({ has: this.page.getByText(name, { exact: true }) }));
  }

  /** Opens the split dialog, in which the caller checks what it says, and returns it. */
  async startSplit(group: string): Promise<Locator> {
    await this.viewByGroup();
    await this.row(group).first().getByRole("button", { name: "Split Group" }).click();
    const dialog = this.page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Stage split" })).toBeVisible();
    await expect(dialog.getByText(/^Looking up/)).toHaveCount(0);
    return dialog;
  }

  /** Chooses where each student goes. Omit `subgroups` to split into individuals. */
  async chooseSplit(dialog: Locator, subgroups?: { name: string; members: Student[] }[]): Promise<void> {
    if (subgroups === undefined) {
      const individuals = dialog.getByText("Split into individuals", { exact: true });
      await individuals.click();
      return;
    }
    // Without solo work there is nothing to choose between, and no radio buttons.
    const choice = dialog.getByText("Split into subgroups", { exact: true });
    if ((await choice.count()) > 0) await choice.click();
    for (const [index, subgroup] of subgroups.entries()) {
      const name = dialog.getByLabel(`Name of new group ${index + 1}`);
      if ((await name.count()) === 0) await dialog.getByRole("button", { name: "Add another new group" }).click();
      await name.fill(subgroup.name);
      for (const member of subgroup.members) {
        await dialog
          .getByRole("combobox", { name: `Destination of ${member.name}` })
          .selectOption({ label: subgroup.name });
      }
    }
  }

  async setCheckbox(dialog: Locator, name: string | RegExp, checked: boolean): Promise<void> {
    const box = dialog.getByRole("checkbox", { name });
    await expect(box).toBeEnabled();
    if ((await box.isChecked()) !== checked) {
      // `has` looks inside the label, so its locator can't start from the dialog.
      await dialog
        .locator("label")
        .filter({ has: this.page.getByRole("checkbox", { name }) })
        .click();
    }
    await expect(box).toBeChecked({ checked });
  }

  /** One of the two commits that a split can copy. Shown only when the submitted commit isn't the latest. */
  commitChoice = (dialog: Locator, kind: "Submitted" | "Latest", sha: string) =>
    dialog.getByRole("radio", { name: new RegExp(`^${kind} commit \\(\\s*${sha.slice(0, 7)}\\s*\\)$`) });

  /** `Run autograder / create initial submissions`, or without an autograder `Create initial submissions`. */
  gradingCheckbox = (dialog: Locator) => dialog.getByRole("checkbox", { name: /create initial submissions/i });

  setGrading = (dialog: Locator, checked: boolean) => this.setCheckbox(dialog, /create initial submissions/i, checked);

  async stageSplit(dialog: Locator): Promise<void> {
    await dialog.getByRole("button", { name: "Stage split" }).click();
    await expect(this.page.getByTestId("staged-transitions")).toBeVisible();
  }

  /** Selects the groups, and opens the merge dialog with `into` chosen. */
  async startMerge(groups: string[], into: string): Promise<Locator> {
    await this.viewByGroup();
    for (const name of groups) {
      await this.row(name).first().locator("label").filter({ hasText: name }).click();
    }
    await this.page.getByRole("button", { name: "Merge Selected Groups" }).click();
    const dialog = this.page.getByRole("dialog");
    await dialog.getByLabel("Merge into").selectOption({ label: into });
    await expect(dialog.getByText(/^Looking up/)).toHaveCount(0);
    return dialog;
  }

  async stageMerge(dialog: Locator): Promise<void> {
    await dialog.getByRole("button", { name: "Stage merge" }).click();
    await expect(this.page.getByTestId("staged-transitions")).toBeVisible();
  }

  /** Publishes the staged splits and merges, after checking what the confirmation says. */
  async publishTransitions(summary: (string | RegExp)[] = []): Promise<void> {
    const staged = this.page.getByTestId("staged-transitions");
    await staged.getByRole("button", { name: "Publish Changes" }).click();
    const dialog = this.page.getByRole("dialog");
    for (const text of summary) await expect(dialog.getByTestId("transition-summary")).toContainText(text);
    await dialog.getByRole("button", { name: "Confirm and publish" }).click();
    const refusal = dialog.getByText("The changes were not published");
    await expect
      .poll(async () => (await staged.count()) === 0 || (await refusal.count()) > 0, { timeout: 90_000 })
      .toBe(true);
    if ((await refusal.count()) > 0) throw new Error(`The publish was refused: ${await dialog.innerText()}`);
  }

  /** Creates a group, and publishes it. The page offers an import only when a member has a repository. */
  async createGroup(name: string, members: Student[], importWork: boolean): Promise<GroupRow> {
    await this.page.getByRole("button", { name: "Create New Group" }).click();
    const dialog = this.page.getByRole("dialog");
    await dialog.locator('input[name="name"]').fill(name);
    const select = dialog.getByRole("combobox");
    for (const member of members) {
      await select.fill(member.name);
      await this.page.getByRole("option", { name: member.name, exact: true }).click();
    }
    await expect(dialog.getByText(/^Looking up/)).toHaveCount(0);
    const offer = /^Import students' individual repositories/;
    if (importWork || (await dialog.getByRole("checkbox", { name: offer }).count()) > 0) {
      await this.setCheckbox(dialog, offer, importWork);
    }
    const save = dialog.getByRole("button", { name: "Save" });
    await expect(save).toBeEnabled();
    await save.click();
    if (importWork) {
      await this.publishTransitions();
    } else {
      await expect(this.page.getByRole("heading", { name: "Pending Changes" })).toBeVisible();
      await this.page.getByRole("button", { name: "Publish Changes" }).click();
      await expect(this.page.getByText(/Changes published/i).first()).toBeVisible({ timeout: 90_000 });
    }
    return activeGroup(this.run, this.assignment, name);
  }

  /** Waits for a copy's badge to say `text`. It arrives without a reload. */
  async expectBadge(jobId: number, text: string | RegExp, timeoutMs = 120_000): Promise<Locator> {
    const badge = visible(this.page.getByTestId(`seed-job-${jobId}`)).first();
    await expect(badge).toContainText(text, { timeout: timeoutMs });
    return badge;
  }

  /** Opens the Archived Groups tab, and returns the group's row. */
  async archivedGroup(groupId: number): Promise<Locator> {
    await visible(this.page.getByRole("tab", { name: /^Archived Groups \(\d+\)$/ }))
      .first()
      .click();
    const row = visible(this.page.getByTestId(`archived-group-${groupId}`)).first();
    await expect(row).toBeVisible();
    return row;
  }
}

/** Checks that the group is archived as `reason`, with its members recorded and shut out of its repository. */
export async function expectArchived(
  run: Run,
  groupId: number,
  reason: string,
  members: Student[],
  repository: string | null
): Promise<void> {
  const group = await groupById(run, groupId);
  expect(group.archived_at).not.toBeNull();
  expect(group.archived_reason).toBe(reason);
  const snapshots = await must(
    "read the archive snapshot",
    run.db
      .from("assignment_group_archive_snapshots")
      .select("former_member_profile_ids, archived_reason")
      .eq("assignment_group_id", groupId)
  );
  expect(snapshots).toHaveLength(1);
  expect([...snapshots[0].former_member_profile_ids].sort()).toEqual(members.map((m) => m.profileId).sort());
  if (repository === null) return;
  const host = run.provider === "github" ? run.app : run.forgejo!;
  const logins = members.map((member) => member.login.toLowerCase());
  await until(
    `the members to lose access to ${repository}`,
    async () => {
      const collaborators = await host.directCollaborators(repository);
      return collaborators.some((login) => logins.includes(login.toLowerCase())) ? null : true;
    },
    { timeoutMs: REPO_TIMEOUT_MS, intervalMs: 10_000 }
  );
}

// --- GitHub only -------------------------------------------------------------------------------------------------

/** Pushes a new version of the handout, and waits for the webhook to record it. Returns its commit. */
export async function advanceHandout(
  run: Run,
  assignment: LiveAssignment,
  file: string,
  content: string
): Promise<string> {
  const sha = await run.app.commitHandoutFile(assignment.handoutRepo, file, content, `Update ${file}`);
  await until(
    "the webhook to record the new handout",
    async () => {
      const row = await must(
        "read the handout's commit",
        run.db.from("assignments").select("latest_template_sha").eq("id", assignment.id).single()
      );
      return row.latest_template_sha === sha ? true : null;
    },
    { timeoutMs: 5 * MINUTE }
  );
  return sha;
}

/** The handout version that a repository has, and the sync that is on its way. */
export const handoutState = (run: Run, repositoryId: number) =>
  must(
    "read the repository's handout version",
    run.db
      .from("repositories")
      .select("synced_handout_sha, desired_handout_sha, synced_repo_sha, sync_data")
      .eq("id", repositoryId)
      .single()
  );

/** Syncs repositories to the newest handout, as an instructor does from the Repositories page. */
export async function syncToLatestHandout(
  run: Run,
  assignment: LiveAssignment,
  repositoryIds: number[]
): Promise<void> {
  const { error } = await (
    await instructorClient(run)
  ).rpc("queue_repository_syncs", { p_repository_ids: repositoryIds });
  if (error) throw new Error(`queue the handout sync: ${error.message}`);
  const { latest_template_sha: latest } = await must(
    "read the handout's commit",
    run.db.from("assignments").select("latest_template_sha").eq("id", assignment.id).single()
  );
  for (const id of repositoryIds) {
    await until(
      `repository ${id} to get the new handout`,
      async () => ((await handoutState(run, id)).synced_handout_sha === latest ? true : null),
      { timeoutMs: REPO_TIMEOUT_MS, intervalMs: 10_000 }
    );
  }
}

/** Repositories that are created from now on only take changes to main through a pull request. */
export async function requirePullRequests(run: Run, assignment: LiveAssignment): Promise<void> {
  await must(
    "require pull requests",
    run.db
      .from("assignments")
      .update({ protect_require_pull_request: true, protect_required_reviewers: 0 })
      .eq("id", assignment.id)
      .select("id")
      .single()
  );
}

/** A student merges a seed pull request. GitHub needs a moment to work out that one can be merged. */
export async function mergeSeedPull(run: Run, student: Student, job: SeedJob, headSha: string): Promise<string> {
  const repository = await must(
    "read the target's repository",
    run.db.from("repositories").select("repository").eq("id", job.target_repository_id!).single()
  );
  const github = new GithubStudent(student.token);
  return until(
    `${repository.repository}#${job.pr_number} to be merged`,
    async () => {
      try {
        return await github.mergePull(repository.repository, job.pr_number!, headSha);
      } catch (error) {
        // 405: not mergeable yet. 409: GitHub has not seen the newest push.
        if (error instanceof ProviderError && [405, 409].includes(error.status)) return null;
        throw error;
      }
    },
    { timeoutMs: 3 * MINUTE }
  );
}
