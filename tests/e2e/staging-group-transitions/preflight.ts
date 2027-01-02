/**
 * Checks everything a live run depends on, before it creates anything. Reads only, apart from one message on the seed
 * queue that names a job that doesn't exist, which the worker drops.
 */
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { sessionCookieOptions } from "@/utils/channels";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  assertIsolatedClass,
  assertStagingClassTarget,
  persistentGithubLogins,
  providersOf,
  readRunConfig,
  StagingTargetError,
  type ClassGuardInput,
  type Provider,
  type RunConfig
} from "./config";
import { findManifestByTag } from "./manifest";
import {
  createDb,
  delay,
  ForgejoAdmin,
  GithubApp,
  GithubStudent,
  must,
  redact,
  secretValues,
  until,
  type Db
} from "./providers";

export type StagingClass = {
  id: number;
  slug: string;
  name: string | null;
  githubOrg: string;
  forgejoOrg: string;
  solutionTemplateRepo: string | null;
};

/** With `warning`, the check could not be made and the run goes on. */
export type CheckResult = { name: string; ok: boolean; detail: string; warning?: true };
type Outcome = string | { warning: string };
export type RunCheck = (name: string, run: () => Promise<Outcome>) => Promise<boolean>;

/** What the runner script reads from Kubernetes with --namespace. */
export type WorkerInfo = { readyReplicas: number; image: string; imageId: string; envNames: string[] };

export function parseWorkerInfo(env: Readonly<Record<string, string | undefined>>): WorkerInfo | null {
  if (env.STAGING_WORKER_READY_REPLICAS === undefined) return null;
  return {
    // Kubernetes leaves the field out when none is ready.
    readyReplicas: Number(env.STAGING_WORKER_READY_REPLICAS || "0"),
    image: env.STAGING_WORKER_IMAGE ?? "",
    imageId: env.STAGING_WORKER_IMAGE_ID ?? "",
    envNames: (env.STAGING_WORKER_ENV_NAMES ?? "").split(/\s+/).filter((name) => name !== "")
  };
}

/** Problems with the worker's Deployment. Which variables it has, never their values. */
export function workerInfoProblems(info: WorkerInfo, providers: Provider[]): string[] {
  const problems: string[] = [];
  if (!(info.readyReplicas >= 1)) problems.push("no replica is ready");
  const needed = [
    "GITHUB_APP_ID",
    "GITHUB_PRIVATE_KEY_STRING",
    ...(providers.includes("forgejo") ? ["FORGEJO_URL"] : [])
  ];
  const missing = needed.filter((name) => !info.envNames.includes(name));
  // It uses its own Forgejo token, or the administrator's credentials where it has none.
  if (
    providers.includes("forgejo") &&
    !["FORGEJO_WORKER_TOKEN", "FORGEJO_ADMIN_PASSWORD"].some((name) => info.envNames.includes(name))
  ) {
    missing.push("FORGEJO_WORKER_TOKEN or FORGEJO_ADMIN_PASSWORD");
  }
  if (missing.length > 0) problems.push(`it has no ${missing.join(", ")}`);
  return problems;
}

/**
 * What the worker's /readyz says about its own credentials (docs/operations/handout-sync-worker.md). The runner script
 * asks for it inside the pod, because nothing outside the cluster can reach it.
 */
export function providerReadiness(env: Readonly<Record<string, string | undefined>>, providers: Provider[]): Outcome {
  if (env.STAGING_WORKER_READYZ === undefined) {
    return {
      warning:
        "not checked. Pass --namespace to ask the worker whether its GitHub and Forgejo credentials work. " +
        "The seed queue canary doesn't use them"
    };
  }
  let answer: { queue_active?: unknown; providers?: Partial<Record<Provider, unknown>> } | null = null;
  try {
    answer = JSON.parse(env.STAGING_WORKER_READYZ);
  } catch {
    // Reported below, with every other answer that isn't one.
  }
  if (typeof answer !== "object" || answer === null || typeof answer.providers !== "object" || !answer.providers) {
    throw new Error(
      "the worker's /readyz gave no usable answer. Its image may be older than /readyz, or you may not exec into its pod"
    );
  }
  const states = providers.map((provider) => [provider, answer.providers?.[provider] ?? "missing"] as const);
  const problems = [
    ...states.filter(([, state]) => state !== "ready").map(([provider, state]) => `${provider} is ${state}`),
    ...(answer.queue_active === true ? [] : ["it can't read its queues"])
  ];
  if (problems.length > 0) throw new Error(`the worker isn't ready: ${problems.join("; ")}`);
  return `the worker signed in to ${providers.join(" and ")}`;
}

/** The checks of the worker. That it reads its queue and that its credentials work are separate facts. */
export async function checkWorker(
  check: RunCheck,
  env: Readonly<Record<string, string | undefined>>,
  providers: Provider[],
  canary: () => Promise<string>
): Promise<void> {
  const worker = parseWorkerInfo(env);
  if (worker !== null) {
    await check("Worker deployment", async () => {
      const problems = workerInfoProblems(worker, providers);
      if (problems.length > 0) throw new Error(`pawtograder-handout-sync-worker: ${problems.join("; ")}`);
      return `${worker.readyReplicas} ready, ${worker.image}`;
    });
  }
  await check("Worker provider readiness", async () => providerReadiness(env, providers));
  await check("Seed queue consumption", canary);
}

/** Runs checks and collects their results. `clean` removes secrets from an error. */
export function checkRecorder(clean: (message: string) => string, report: (result: CheckResult) => void = () => {}) {
  const results: CheckResult[] = [];
  const check: RunCheck = async (name, run) => {
    let result: CheckResult;
    try {
      const outcome = await run();
      result =
        typeof outcome === "string"
          ? { name, ok: true, detail: outcome }
          : { name, ok: true, warning: true, detail: outcome.warning };
    } catch (error) {
      result = { name, ok: false, detail: clean((error as Error).message) };
    }
    results.push(result);
    report(result);
    return result.ok;
  };
  return { results, check };
}

export function hasCloudWorkspaces(features: unknown): boolean {
  return (
    Array.isArray(features) &&
    features.some(
      (feature: unknown) =>
        typeof feature === "object" &&
        feature !== null &&
        (feature as { name?: unknown }).name === "cloud-workspaces" &&
        (feature as { enabled?: unknown }).enabled === true
    )
  );
}

/** The class, if it is an isolated staging class in allowed organizations. Every spec calls this again. */
export async function loadStagingClass(
  db: Db,
  config: Pick<RunConfig, "classId" | "apiUrl" | "runTag">,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<StagingClass & { features: unknown }> {
  const { data: row, error } = await db
    .from("classes")
    .select("id, slug, name, archived, is_demo, github_org, forgejo_org, features, solution_template_repo")
    .eq("id", config.classId)
    .maybeSingle();
  if (error) throw new Error(`Could not read class ${config.classId}: ${error.message}`);
  if (row === null) throw new StagingTargetError(`There is no class ${config.classId} on ${config.apiUrl}.`);
  const { slug, githubOrg, forgejoOrg } = assertStagingClassTarget(row, env);

  const assignments = await must(
    "read the class's assignments",
    db.from("assignments").select("id, slug, archived_at").eq("class_id", row.id)
  );
  const roles = await must(
    "read the class's students",
    db
      .from("user_roles")
      .select("user_id, users(email, github_username)")
      .eq("class_id", row.id)
      .eq("role", "student")
      .eq("disabled", false)
  );
  const input: ClassGuardInput = {
    slug,
    archived: row.archived,
    assignments,
    students: roles.map((role) => ({
      user_id: role.user_id,
      email: role.users?.email ?? null,
      github_username: role.users?.github_username ?? null
    }))
  };
  assertIsolatedClass(input, {
    runTag: config.runTag,
    allowedGithubLogins: persistentGithubLogins(env),
    findManifest: (tag) => findManifestByTag(tag)
  });
  return {
    id: row.id,
    slug,
    name: row.name,
    githubOrg,
    forgejoOrg,
    solutionTemplateRepo: row.solution_template_repo,
    features: row.features
  };
}

async function checkTransitionsEnabled(db: Db): Promise<string> {
  const { data, error } = await db
    .from("system_settings")
    .select("value")
    .eq("key", "group_repo_transitions_enabled")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data?.value !== true) {
    throw new Error(
      "system_settings.group_repo_transitions_enabled is not true. Deploy handoutSyncWorker.enabled: true first " +
        "(in the staging Helm values), then turn the setting on."
    );
  }
  return "on";
}

async function checkGithubOrg(app: GithubApp, klass: StagingClass): Promise<string> {
  await app.installationToken();
  const template = klass.solutionTemplateRepo;
  // The worker copies the grader template into this organization, so a class's own one has to be readable.
  if (template && template.split("/")[0].toLowerCase() === klass.githubOrg.toLowerCase()) {
    if ((await app.repo(template)) === null) throw new Error(`the solution template ${template} can't be read`);
  }
  return `the App is installed on ${klass.githubOrg}`;
}

async function checkGithubStudents(config: RunConfig, db: Db, klass: StagingClass): Promise<string> {
  for (const [index, { login, pat }] of config.secrets.githubStudents.entries()) {
    const label = `student ${index + 1} (${login})`;
    if (/^gh[su]_/.test(pat)) throw new Error(`${label}: that is a GitHub App token, not a personal access token`);
    const student = new GithubStudent(pat);
    const who = await student.whoami();
    if (who.type !== "User" || who.login.endsWith("[bot]")) throw new Error(`${label}: the token is a bot's`);
    if (who.login.toLowerCase() !== login.toLowerCase()) {
      throw new Error(`${label}: the token belongs to ${who.login}`);
    }
    if ((await student.orgMembership(klass.githubOrg)) !== "active") {
      throw new Error(`${label} is not an active member of ${klass.githubOrg} (the token needs read:org to say so)`);
    }
  }
  await githubStudentRoles(db, klass.id, config);
  return "3 accounts, each a member with their own token";
}

/** The enrollments of the three GitHub accounts. `github_username` isn't unique, so they are matched in the class. */
export async function githubStudentRoles(db: Db, classId: number, config: RunConfig) {
  const roles = await must(
    "read the GitHub students' enrollments",
    db
      .from("user_roles")
      .select("user_id, private_profile_id, public_profile_id, github_org_confirmed, users(email, github_username)")
      .eq("class_id", classId)
      .eq("role", "student")
      .eq("disabled", false)
  );
  return config.secrets.githubStudents.map(({ login, pat }) => {
    const matches = roles.filter((role) => role.users?.github_username?.toLowerCase() === login.toLowerCase());
    if (matches.length !== 1) {
      throw new Error(`${login} has ${matches.length} enrollments as a student of class ${classId}. It needs one.`);
    }
    if (matches[0].github_org_confirmed !== true) {
      throw new Error(`${login} has not joined the class's GitHub organization, according to Pawtograder`);
    }
    return { login, pat, role: matches[0] };
  });
}

async function checkForgejo(admin: ForgejoAdmin, klass: StagingClass & { features: unknown }): Promise<string> {
  if (!hasCloudWorkspaces(klass.features)) {
    throw new Error(
      `class ${klass.id} does not have the cloud-workspaces feature on (Course Settings → Feature Flags)`
    );
  }
  const version = await admin.version();
  if (!(await admin.isAdmin())) throw new Error("the Forgejo credentials are not an administrator's");
  const runners = await admin.onlineRunners(klass.forgejoOrg);
  const usable = runners.filter((runner) => runner.labels.some((label) => label.split(":")[0] === "ubuntu-latest"));
  if (usable.length === 0) {
    throw new Error(`no Actions runner with the label ubuntu-latest is online (${runners.length} online in all)`);
  }
  return `version ${version}, ${usable.length} runner(s) online`;
}

/**
 * Proves that a worker is reading the seed queue. The message names a seed job that can't exist, so the worker looks it
 * up, finds nothing and drops the message: no repository is touched. This is stronger than /healthz, which only says that the
 * poll loop is alive. It says nothing about the worker's GitHub and Forgejo credentials: see providerReadiness.
 */
export async function runSeedCanary(db: Db, timeoutMs = 120_000): Promise<string> {
  const queue = db.schema("pgmq_public");
  const before = await must("read the queue sizes", db.rpc("get_async_queue_sizes").single());
  // Far above any id that the sequence will reach, and a fresh one each time.
  const jobId = Number.MAX_SAFE_INTEGER - Math.floor(Math.random() * 1_000_000_000);
  const sent = await must(
    "send the canary",
    queue.rpc("send", {
      queue_name: "repository_seed",
      message: { method: "seed_repo_from_source", seed_job_id: jobId, args: { seed_job_id: jobId } },
      sleep_seconds: 0
    })
  );
  const messageId = Number(Array.isArray(sent) ? sent[0] : sent);
  if (!Number.isSafeInteger(messageId)) throw new Error("the queue returned no message id for the canary");

  const startedAt = Date.now();
  let claimed = false;
  try {
    // Succeeds only while the message is there, unread. Setting its visibility to one second changes nothing for a reader.
    await until(
      "a worker to read the seed queue",
      async () => {
        const unread = await must(
          "look at the canary",
          queue.rpc("seed_worker_set_vt", { p_msg_id: messageId, p_read_ct: 0, p_vt: 1 })
        );
        return unread ? null : true;
      },
      { timeoutMs, intervalMs: 3_000 }
    );
    claimed = true;
  } finally {
    // Don't leave it for a worker that is started later.
    if (!claimed) await queue.rpc("delete", { queue_name: "repository_seed", message_id: messageId });
  }
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  await delay(3_000);
  const after = await must("read the queue sizes", db.rpc("get_async_queue_sizes").single());
  if (after.repository_seed_dlq_queue_size > before.repository_seed_dlq_queue_size) {
    throw new Error("the worker read the canary and dead-lettered it, or another seed job failed meanwhile");
  }
  return `a worker read the seed queue within ${seconds} s`;
}

/** Signs in with a magic link and opens the app with the session, as the specs do. */
export async function checkInstructorLogin(config: RunConfig, db: Db, klass: StagingClass): Promise<string> {
  const instructors = await must(
    "find an instructor",
    db
      .from("user_roles")
      .select("users(email)")
      .eq("class_id", klass.id)
      .eq("role", "instructor")
      .eq("disabled", false)
      .limit(20)
  );
  const email = instructors.map((row) => row.users?.email).find((value) => value);
  if (!email) throw new Error(`class ${klass.id} has no instructor to sign in as. Enroll one.`);
  const { data: link, error } = await db.auth.admin.generateLink({ email, type: "magiclink" });
  if (error) throw new Error(`could not make a magic link: ${error.message}`);
  const cookies = new Map<string, string>();
  const browser = createServerClient<Database>(config.apiUrl, config.secrets.anonKey, {
    ...sessionCookieOptions(),
    cookies: {
      getAll: () => [...cookies].map(([name, value]) => ({ name, value })),
      setAll: (all) => all.forEach(({ name, value }) => cookies.set(name, value))
    }
  });
  const { data: session, error: verifyError } = await browser.auth.verifyOtp({
    token_hash: link.properties.hashed_token,
    type: "magiclink"
  });
  if (verifyError || !session.session)
    throw new Error(`the magic link was refused: ${verifyError?.message ?? "no session"}`);
  try {
    if (cookies.size === 0) await browser.auth.setSession(session.session);
    const response = await fetch(`${config.appUrl}/course/${klass.id}/manage/assignments`, {
      headers: { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") },
      redirect: "manual",
      signal: AbortSignal.timeout(60_000)
    });
    if (response.status !== 200) {
      const location = response.headers.get("location");
      throw new Error(
        `${config.appUrl} answered ${response.status}${location ? ` to ${location.split("?")[0]}` : ""} for a signed-in instructor`
      );
    }
  } finally {
    // Only this session: the instructor may be signed in elsewhere.
    await createClient<Database>(config.apiUrl, config.secrets.serviceRoleKey, {
      auth: { persistSession: false }
    }).auth.admin.signOut(session.session.access_token, "local");
  }
  return "a magic-link session opens Manage Assignments";
}

export async function runPreflight(
  config: RunConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
  report: (result: CheckResult) => void = () => {}
): Promise<CheckResult[]> {
  const db = createDb(config.apiUrl, config.secrets.serviceRoleKey);
  const providers = providersOf(config.selection);
  const { results, check } = checkRecorder((message) => redact(message, secretValues(config.secrets)), report);

  let klass: (StagingClass & { features: unknown }) | undefined;
  await check("Isolated staging class", async () => {
    klass = await loadStagingClass(db, config, env);
    return `${klass.slug} (${klass.id}), ${klass.githubOrg} on GitHub and ${klass.forgejoOrg} on Forgejo`;
  });
  // Nothing else means anything for the wrong class.
  if (klass === undefined) return results;
  const target = klass;

  await check("Transitions setting", () => checkTransitionsEnabled(db));
  const app = new GithubApp(config.secrets.githubApp, target.githubOrg);
  await check("GitHub App", () => checkGithubOrg(app, target));
  if (providers.includes("github")) {
    await check("GitHub students", () => checkGithubStudents(config, db, target));
  }
  if (providers.includes("forgejo")) {
    await check("Forgejo", () =>
      checkForgejo(new ForgejoAdmin(config.forgejoUrl, config.secrets.forgejoAdmin!), target)
    );
  }
  await checkWorker(check, env, providers, () => runSeedCanary(db));
  await check("Instructor sign-in", () => checkInstructorLogin(config, db, target));
  return results;
}

async function main(): Promise<number> {
  let config: RunConfig;
  try {
    config = readRunConfig();
  } catch (error) {
    if (!(error instanceof StagingTargetError)) throw error;
    console.error(`Preflight refused: ${error.message}`);
    return 1;
  }
  const results = await runPreflight(config, process.env, ({ name, ok, warning, detail }) => {
    console.log(`[preflight] ${!ok ? "FAIL" : warning ? "WARN" : "ok  "} ${name}: ${detail}`);
  });
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) console.error(`[preflight] ${failed.length} check(s) failed. Nothing was created.`);
  return failed.length > 0 ? 1 : 0;
}

if (/[\\/]staging-group-transitions[\\/]preflight\.ts$/.test(process.argv[1] ?? "")) {
  void main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Preflight failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  );
}
