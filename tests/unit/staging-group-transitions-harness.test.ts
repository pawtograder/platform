/**
 * @jest-environment node
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import playwrightConfig from "@/playwright.config";
import stagingConfig from "@/playwright.staging-group-transitions.config";
import {
  assertIsolatedClass,
  assertRunTag,
  assertStagingClassTarget,
  assertStagingForgejoOrg,
  assertStagingGithubOrg,
  assertStagingNamespace,
  assertStagingOrigin,
  isProductionHost,
  missingSecrets,
  readRunConfig,
  type ClassGuardInput
} from "@/tests/e2e/staging-group-transitions/config";
import { runCleanup, teardown, type TeardownDeps } from "@/tests/e2e/staging-group-transitions/cleanup";
import {
  gitEnvironment,
  passDueDate,
  StudentGit,
  type Run,
  type Student
} from "@/tests/e2e/staging-group-transitions/helpers";
import {
  assertDeletableRepo,
  bindRemoteIdentity,
  isArchivedNameOf,
  isRunOwnedRepo,
  manifestOwnershipProblems,
  ManifestStore,
  newManifest,
  parseManifest,
  serializeManifest,
  verifyAssignmentOwnership,
  verifyUserOwnership,
  type Manifest,
  type RemoteRepo
} from "@/tests/e2e/staging-group-transitions/manifest";
import {
  checkRecorder,
  checkWorker,
  hasCloudWorkspaces,
  loadStagingClass,
  parseWorkerInfo,
  workerInfoProblems
} from "@/tests/e2e/staging-group-transitions/preflight";
import { cappedArchivedName } from "@/supabase/functions/_shared/repoNames";
import { redact } from "@/tests/e2e/staging-group-transitions/providers";
import {
  formatSummary,
  readScenarioResults,
  SCENARIOS,
  type SummaryInput
} from "@/tests/e2e/staging-group-transitions/report";

// Some tests start git or the runner script many times, which takes longer on a busy machine.
jest.setTimeout(30_000);

const TAG = "e2e-1278-20270101-120000-abc123";
const OTHER_TAG = "e2e-1278-20261231-120000-def456";
const HARNESS = path.join(process.cwd(), "tests/e2e/staging-group-transitions");
const SCRIPT = path.join(process.cwd(), "scripts/validate-group-repo-transitions-staging.sh");

const scratch: string[] = [];
const scratchDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "staging-harness-"));
  scratch.push(dir);
  return dir;
};
afterAll(() => scratch.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

describe("origin allowlist", () => {
  it.each([
    "https://pawtograder.com",
    "https://app.pawtograder.com",
    "https://api.pawtograder.com",
    "https://APP.Pawtograder.com.",
    "https://app.pawtograder.com:8443",
    "https://staging.pawtograder.com",
    "https://pawtograder.net",
    "https://app.pawtograder.net",
    "https://api.pawtograder.net"
  ])("refuses production: %s, also when it is listed", (origin) => {
    expect(() => assertStagingOrigin("--app-url", origin)).toThrow(/production host/);
    expect(() => assertStagingOrigin("--app-url", origin, origin)).toThrow(/production host/);
  });

  it.each([
    "https://staging.pawtograder.net.evil.com",
    "https://evilstaging.pawtograder.net.example",
    "https://example.com",
    "https://127.0.0.1.example.com"
  ])("refuses a host that only looks like staging: %s", (origin) => {
    expect(() => assertStagingOrigin("--app-url", origin)).toThrow(/not a staging origin/);
  });

  it.each([
    ["https://user:secret@staging.pawtograder.net", /username or password/],
    ["https://staging.pawtograder.net/path", /without a path/],
    ["http://staging.pawtograder.net", /must use https/],
    ["ftp://staging.pawtograder.net", /http/],
    ["staging.pawtograder.net", /not a URL/]
  ])("refuses %s", (origin, message) => {
    expect(() => assertStagingOrigin("--app-url", origin)).toThrow(message);
  });

  it("does not repeat a password in its message", () => {
    expect(() => assertStagingOrigin("--app-url", "https://user:hunter22@example.com")).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("hunter22") })
    );
  });

  it.each([
    ["https://staging.pawtograder.net", "https://staging.pawtograder.net"],
    ["https://api.staging.pawtograder.net/", "https://api.staging.pawtograder.net"],
    ["https://GIT.staging.pawtograder.net.", "https://git.staging.pawtograder.net"],
    ["http://127.0.0.1:54321", "http://127.0.0.1:54321"],
    ["http://localhost:3001", "http://localhost:3001"]
  ])("accepts %s", (origin, canonical) => {
    expect(assertStagingOrigin("--app-url", origin)).toBe(canonical);
  });

  it("accepts a listed origin exactly, and not its subdomains or other ports", () => {
    const allowed = "https://preview.example.org, https://other.example.org:8443";
    expect(assertStagingOrigin("--app-url", "https://preview.example.org", allowed)).toBe(
      "https://preview.example.org"
    );
    expect(assertStagingOrigin("--app-url", "https://other.example.org:8443", allowed)).toBeTruthy();
    expect(() => assertStagingOrigin("--app-url", "https://a.preview.example.org", allowed)).toThrow();
    expect(() => assertStagingOrigin("--app-url", "https://other.example.org", allowed)).toThrow();
  });

  it("tells staging's hosts from production's", () => {
    expect(isProductionHost("staging.pawtograder.net")).toBe(false);
    expect(isProductionHost("api.staging.pawtograder.net")).toBe(false);
    expect(isProductionHost("notpawtograder.com")).toBe(false);
  });
});

describe("organizations, namespaces and run tags", () => {
  it("allows only staging GitHub organizations", () => {
    expect(assertStagingGithubOrg("Pawtograder-Playground")).toBe("Pawtograder-Playground");
    expect(assertStagingGithubOrg("course-staging", "course-staging")).toBe("course-staging");
    expect(() => assertStagingGithubOrg("neu-cs2100")).toThrow(/not a staging organization/);
    expect(() => assertStagingGithubOrg(null)).toThrow(/no github_org/);
  });

  it("allows only staging Forgejo organizations", () => {
    expect(assertStagingForgejoOrg("E2E-Staging-Groups")).toBe("e2e-staging-groups");
    expect(assertStagingForgejoOrg("sandbox", "sandbox")).toBe("sandbox");
    expect(() => assertStagingForgejoOrg("cs2100")).toThrow(/not a staging organization/);
    expect(() => assertStagingForgejoOrg("")).toThrow();
  });

  it("reads secrets from staging namespaces only", () => {
    expect(assertStagingNamespace("pawtograder-staging")).toBe("pawtograder-staging");
    expect(assertStagingNamespace("preview-7", "preview-7")).toBe("preview-7");
    expect(() => assertStagingNamespace("pawtograder")).toThrow(/not a staging namespace/);
    expect(() => assertStagingNamespace("pawtograder-prod", "pawtograder-prod")).toThrow(/production namespace/);
    expect(() => assertStagingNamespace("a b; rm -rf /")).toThrow(/not a Kubernetes namespace/);
  });

  it("accepts only complete run tags", () => {
    expect(assertRunTag(TAG)).toBe(TAG);
    for (const bad of ["", "e2e-1278-", `${TAG}-x`, "e2e-1278-20270101-120000-XYZ123", `${TAG}%`]) {
      expect(() => assertRunTag(bad)).toThrow(/Not a run tag/);
    }
  });
});

describe("class guard", () => {
  const empty: ClassGuardInput = {
    slug: "e2e-staging-groups",
    archived: false,
    assignments: [],
    students: []
  };
  const student = (email: string | null, github_username: string | null = null) => ({
    user_id: "u1",
    email,
    github_username
  });
  const guard =
    (input: Partial<ClassGuardInput>, manifest: string | null = null, runTag?: string) =>
    () =>
      assertIsolatedClass(
        { ...empty, ...input },
        { runTag, allowedGithubLogins: ["GH-Student-1"], findManifest: () => manifest }
      );

  it("accepts an empty staging class, with the persistent GitHub students", () => {
    expect(guard({})).not.toThrow();
    expect(guard({ students: [student("someone@example.com", "gh-student-1")] })).not.toThrow();
  });

  it("refuses a class that wasn't made for this, or that is outside the staging organizations", () => {
    const target = {
      slug: "e2e-staging-groups",
      is_demo: false,
      github_org: "pawtograder-playground",
      forgejo_org: null as string | null
    };
    const check =
      (over: Partial<Parameters<typeof assertStagingClassTarget>[0]>, env = {}) =>
      () =>
        assertStagingClassTarget({ ...target, ...over }, env);
    expect(check({})()).toEqual({
      slug: "e2e-staging-groups",
      githubOrg: "pawtograder-playground",
      forgejoOrg: "e2e-staging-groups"
    });
    expect(check({ slug: "cs2100-spring" })).toThrow(/does not start with e2e-staging-/);
    expect(check({ slug: null })).toThrow(/does not start with/);
    expect(check({ is_demo: true })).toThrow(/demo class/);
    expect(check({ github_org: "neu-cs2100" })).toThrow(/GitHub organization neu-cs2100 is not/);
    expect(check({ forgejo_org: "cs2100" })).toThrow(/Forgejo organization cs2100 is not/);
    expect(check({ forgejo_org: "sandbox" }, { STAGING_ALLOWED_FORGEJO_ORGS: "sandbox" })).not.toThrow();
    expect(guard({ archived: true })).toThrow(/archived/);
  });

  it("refuses unrelated assignments and students, and has no command for them", () => {
    expect(guard({ assignments: [{ id: 7, slug: "hw1", archived_at: null }] })).toThrow(
      /assignment 7 \(hw1\)[^]*Use an empty class/
    );
    expect(guard({ students: [student("real@example.com", "someone-else")] })).toThrow(/student enrollment u1/);
    expect(guard({ assignments: [{ id: 7, slug: "hw1", archived_at: "2026-01-01" }] })).not.toThrow();
  });

  it("prints the exact cleanup command for an earlier run's leftovers", () => {
    const file = `test-results/staging-1278-${OTHER_TAG}/manifest.json`;
    const command = `./scripts/validate-group-repo-transitions-staging.sh --cleanup-manifest ${file}`;
    const leftovers = { assignments: [{ id: 9, slug: `${OTHER_TAG}-gh-l1`, archived_at: null }] };
    expect(guard(leftovers, file, TAG)).toThrow(command);
    // Also when the manifest is on another machine, or only a student is left.
    expect(guard(leftovers, null, TAG)).toThrow(command);
    expect(guard({ students: [student(`${OTHER_TAG}-s1@pawtograder.net`)] }, file, TAG)).toThrow(command);
  });

  it("allows this run's own fixtures, for a worker that restarts", () => {
    const own = {
      assignments: [{ id: 9, slug: `${TAG}-gh-l1`, archived_at: null }],
      students: [student(`${TAG}-s1@pawtograder.net`)]
    };
    expect(guard(own, null, TAG)).not.toThrow();
    expect(guard(own, null, OTHER_TAG)).toThrow(/not empty/);
  });
});

describe("settings", () => {
  const secrets = {
    SUPABASE_SERVICE_ROLE_KEY: "service",
    SUPABASE_ANON_KEY: "anon",
    GITHUB_APP_ID: "1",
    GITHUB_PRIVATE_KEY_STRING: "line1\\nline2"
  };
  const forgejo = { FORGEJO_ADMIN_USERNAME: "admin", FORGEJO_ADMIN_PASSWORD: "password" };

  it("names what each provider is missing, and needs no student tokens to clean up", () => {
    expect(missingSecrets(secrets, "forgejo")).toEqual(["FORGEJO_ADMIN_USERNAME", "FORGEJO_ADMIN_PASSWORD"]);
    expect(missingSecrets(secrets, "github")).toHaveLength(6);
    expect(missingSecrets(secrets, "github", { cleanupOnly: true })).toEqual([]);
    expect(missingSecrets({ ...secrets, ...forgejo }, "forgejo")).toEqual([]);
  });

  it("checks the target before anything else", () => {
    expect(() => readRunConfig({ STAGING_APP_URL: "https://app.pawtograder.com" })).toThrow(/production host/);
  });

  it("reads a run's settings", () => {
    const config = readRunConfig({
      ...secrets,
      ...forgejo,
      STAGING_PROVIDER: "forgejo",
      STAGING_CLASS_ID: "42",
      STAGING_RUN_TAG: TAG
    });
    expect(config).toMatchObject({
      classId: 42,
      apiUrl: "https://api.staging.pawtograder.net",
      manifestPath: `test-results/staging-1278-${TAG}/manifest.json`,
      keepArtifacts: false
    });
    expect(config.secrets.githubApp.privateKey).toBe("line1\nline2");
  });

  it("removes secrets from messages, also as a basic credential", () => {
    const header = Buffer.from("student:tok/en123").toString("base64");
    const text = `tok/en123 ${encodeURIComponent("tok/en123")} ${Buffer.from("tok/en123").toString("base64")}`;
    expect(redact(text, ["tok/en123"])).toBe("[redacted] [redacted] [redacted]");
    expect(redact(`Basic ${header}`, ["student:tok/en123"])).toBe("Basic [redacted]");
  });
});

const sampleManifest = (): Manifest => ({
  ...newManifest(
    {
      run_tag: TAG,
      class_id: 42,
      class_slug: "e2e-staging-groups",
      provider: "both",
      api_url: "https://api.staging.pawtograder.net",
      forgejo_url: "https://git.staging.pawtograder.net",
      github_org: "pawtograder-playground",
      forgejo_org: "e2e-staging-groups"
    },
    new Date("2027-01-01T12:00:00Z")
  ),
  planned_assignment_slugs: [`${TAG}-gh-l1`],
  assignments: [
    {
      assignment_id: 9,
      slug: `${TAG}-gh-l1`,
      provider: "github",
      expected_repository_ids: [101],
      handout_repo: `pawtograder-playground/e2e-staging-groups-handout-${TAG}-gh-l1`,
      grader_repo: `pawtograder-playground/e2e-staging-groups-solution-${TAG}-gh-l1`,
      deleted: false
    }
  ]
});

describe("manifest", () => {
  it("survives a round trip, and refuses a broken or foreign one", () => {
    const manifest = sampleManifest();
    expect(parseManifest(serializeManifest(manifest))).toEqual(manifest);
    expect(() => parseManifest("{")).toThrow(/not JSON/);
    expect(() => parseManifest(JSON.stringify({ ...manifest, class_id: "42", assignments: {} }))).toThrow(
      /class_id, assignments/
    );
    expect(() => parseManifest(JSON.stringify({ ...manifest, run_tag: "e2e-1278" }))).toThrow(/Not a run tag/);
    expect(() =>
      parseManifest(JSON.stringify({ ...manifest, assignments: [{ ...manifest.assignments[0], slug: "hw1" }] }))
    ).toThrow(/Not owned by run/);
  });

  it("writes each change whole, readable by its owner only, and leaves no temporary file", () => {
    const file = path.join(scratchDir(), "run", "manifest.json");
    const store = ManifestStore.create(file, sampleManifest());
    store.update((draft) => draft.assignments[0].expected_repository_ids.push(102));
    expect(ManifestStore.open(file).manifest.assignments[0].expected_repository_ids).toEqual([101, 102]);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["manifest.json"]);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    expect(() => ManifestStore.create(file, sampleManifest())).toThrow(/already a manifest/);
  });

  it("keeps the last good version when a change is refused", () => {
    const file = path.join(scratchDir(), "manifest.json");
    const store = ManifestStore.create(file, sampleManifest());
    expect(() =>
      store.update((draft) => {
        draft.assignments[0].handout_repo = "pawtograder-playground/cs2100-handout-hw1";
      })
    ).toThrow(/Not owned/);
    expect(store.manifest).toEqual(sampleManifest());
    expect(ManifestStore.open(file).manifest).toEqual(sampleManifest());
  });
});

describe("ownership", () => {
  const owner = { run_tag: TAG, class_slug: "e2e-staging-groups", org: "pawtograder-playground" };

  it.each([
    [`pawtograder-playground/e2e-staging-groups-${TAG}-gh-l1-alpha`, true],
    [`Pawtograder-Playground/e2e-staging-groups-handout-${TAG}-gh-l1`, true],
    [`pawtograder-playground/e2e-staging-groups-solution-${TAG}-gh-l1`, true],
    // Another organization, class or run, a longer tag, and the tag somewhere else in the name.
    [`other-org/e2e-staging-groups-${TAG}-gh-l1-alpha`, false],
    [`pawtograder-playground/cs2100-${TAG}-gh-l1-alpha`, false],
    [`pawtograder-playground/e2e-staging-groups-${OTHER_TAG}-gh-l1-alpha`, false],
    [`pawtograder-playground/e2e-staging-groups-${TAG}9-gh-l1`, false],
    [`pawtograder-playground/e2e-staging-groups-hw1-${TAG}`, false],
    [`pawtograder-playground/e2e-staging-groups-${TAG}-x/extra`, false]
  ])("%s is the run's: %s", (name, expected) => {
    expect(isRunOwnedRepo(name, owner)).toBe(expected);
  });

  it("owns nothing without an organization", () => {
    expect(isRunOwnedRepo(`null/e2e-staging-groups-${TAG}-x`, { ...owner, org: null })).toBe(false);
  });

  it("finds a pull request or repository that isn't the run's", () => {
    const manifest = sampleManifest();
    expect(manifestOwnershipProblems(manifest)).toEqual([]);
    manifest.open_seed_prs.push({
      repository: `pawtograder-playground/e2e-staging-groups-${TAG}-gh-l7-pr-1`,
      number: 3,
      branch: "main",
      seed_job_id: 5
    });
    manifest.remote_forgejo_repos.push({
      full_name: "e2e-staging-groups/someone-elses",
      role: "student",
      assignment_slug: `${TAG}-fj-l1`,
      identity: null,
      state: "live"
    });
    expect(manifestOwnershipProblems(manifest)).toHaveLength(2);
  });

  const row = {
    id: 9,
    class_id: 42,
    slug: `${TAG}-gh-l1`,
    git_provider: "github",
    template_repo: null as string | null,
    grader_repo: null as string | null
  };
  const repository = (id: number, name: string) => ({
    id,
    assignment_id: 9,
    class_id: 42,
    repository: `pawtograder-playground/${name}`,
    git_provider: "github"
  });

  it("returns every run-owned repository, including one the manifest lacks", () => {
    const repositories = [102, 101].map((id) => repository(id, `e2e-staging-groups-${TAG}-gh-l1-r${id}`));
    expect(verifyAssignmentOwnership(sampleManifest(), 9, row, repositories)).toEqual([101, 102]);
  });

  it("refuses to delete anything that doesn't match", () => {
    const manifest = sampleManifest();
    const check =
      (assignmentId: number, observed: typeof row, repositories = [] as ReturnType<typeof repository>[]) =>
      () =>
        verifyAssignmentOwnership(manifest, assignmentId, observed, repositories);
    expect(check(10, { ...row, id: 10 })).toThrow(/doesn't list it/);
    expect(check(9, { ...row, class_id: 1 })).toThrow(/belongs to class 1/);
    expect(check(9, { ...row, slug: "hw1" })).toThrow(/not this run's/);
    expect(check(9, { ...row, git_provider: "forgejo" })).toThrow(/it is on forgejo/);
    expect(check(9, row, [repository(101, "e2e-staging-groups-hw1-alpha")])).toThrow(/repository 101/);
    expect(check(9, row, [{ ...repository(101, `e2e-staging-groups-${TAG}-gh-l1-a`), assignment_id: 8 }])).toThrow();
  });

  it("deletes only users whose email carries the tag", () => {
    const user = (email: string | null) => () => verifyUserOwnership(sampleManifest(), { user_id: "u1", email });
    expect(user(`${TAG}-s1@pawtograder.net`)).not.toThrow();
    for (const email of ["real@example.com", `${OTHER_TAG}-s1@pawtograder.net`, `x${TAG}-s1@pawtograder.net`, null]) {
      expect(user(email)).toThrow(/does not carry the run tag/);
    }
  });
});

const ORG = "pawtograder-playground";
const SLUG = `${TAG}-gh-l1`;
const HANDOUT = `${ORG}/e2e-staging-groups-handout-${SLUG}`;
const GRADER = `${ORG}/e2e-staging-groups-solution-${SLUG}`;
const STUDENT = `${ORG}/e2e-staging-groups-${SLUG}-alpha`;
const archivedName = (fullName: string) => {
  const [org, name] = fullName.split("/");
  return `${org}/${cappedArchivedName(name, new Date("2027-01-01T13:00:00.123Z"))}`;
};

describe("the identity of a remote repository", () => {
  const remote = (full_name: string): RemoteRepo => ({
    full_name,
    role: full_name === GRADER ? "grader" : "handout",
    assignment_slug: SLUG,
    identity: null,
    state: "live"
  });

  it("recognizes the name that archiving gives a repository, also one that is cut short", () => {
    const long = `${HANDOUT}-split-post-submission`;
    expect(archivedName(long).split("/")[1]).toHaveLength(100);
    expect(isArchivedNameOf(archivedName(long), long)).toBe(true);
    expect(isArchivedNameOf(archivedName(HANDOUT), HANDOUT)).toBe(true);
    expect(isArchivedNameOf(`${ORG}/archived-2027-01-01T13-00-00-123Z-short`, `${ORG}/short`)).toBe(true);
    // The retry after a name collision.
    expect(isArchivedNameOf(`${ORG}/archived-2027-01-01T13-00-00-123Z-short-a1b2c3`, `${ORG}/short`)).toBe(true);
    expect(isArchivedNameOf(`${ORG}/archived-2027-01-01T13-00-00-123Z-short-a1b2c`, `${ORG}/short`)).toBe(false);
    expect(isArchivedNameOf(`${ORG}/archived-2027-01-01T13-00-00-123Z-other-a1b2c3`, `${ORG}/short`)).toBe(false);
    // Another assignment of the same run is cut to the same beginning. Only the hash tells them apart.
    expect(isArchivedNameOf(archivedName(`${long}0`), long)).toBe(false);
    expect(isArchivedNameOf(archivedName(HANDOUT).replace(ORG, "other-org"), HANDOUT)).toBe(false);
    expect(isArchivedNameOf(`${ORG}/archived-${TAG}`, HANDOUT)).toBe(false);
  });

  it("binds a name to one id, and refuses another name or id", () => {
    const repo = remote(HANDOUT);
    const owner = { run_tag: TAG, provider: "github" } as const;
    expect(() => bindRemoteIdentity(repo, owner, { id: 7, full_name: `${ORG}/cs2100` })).toThrow(
      /Refusing repository 7/
    );
    expect(repo.identity).toBeNull();
    bindRemoteIdentity(repo, owner, { id: 7, full_name: HANDOUT });
    expect(repo.identity).toEqual({
      remote_id: 7,
      original_full_name: HANDOUT,
      provider: "github",
      org: ORG,
      run_tag: TAG
    });
    expect(() => bindRemoteIdentity(repo, owner, { id: 8, full_name: HANDOUT })).toThrow(/its id is 8/);
  });

  it("refuses a manifest whose identity is of another repository, provider or run, or is used twice", () => {
    const identity = { remote_id: 7, original_full_name: HANDOUT, provider: "github", org: ORG, run_tag: TAG } as const;
    const problems = (...repos: RemoteRepo[]) =>
      manifestOwnershipProblems({ ...sampleManifest(), remote_github_repos: repos });
    expect(problems({ ...remote(HANDOUT), identity })).toEqual([]);
    for (const change of [{ original_full_name: GRADER }, { provider: "forgejo" as const }, { run_tag: OTHER_TAG }]) {
      expect(problems({ ...remote(HANDOUT), identity: { ...identity, ...change } })).toHaveLength(1);
    }
    expect(
      problems(
        { ...remote(HANDOUT), identity },
        { ...remote(GRADER), identity: { ...identity, original_full_name: GRADER } }
      )
    ).toEqual([`the recorded identity of ${GRADER}`]);
  });

  const FORGEJO_HANDOUT = HANDOUT.replace(ORG, "e2e-staging-groups");
  it.each<[string, RemoteRepo["role"], string, "github" | "forgejo", boolean]>([
    ["a handout", "handout", HANDOUT, "github", true],
    ["a handout in other case", "handout", HANDOUT.toUpperCase(), "github", true],
    ["a grader", "grader", GRADER, "github", true],
    ["a student's", "student", STUDENT, "github", true],
    ["a student's called a handout", "handout", STUDENT, "github", false],
    ["a student's called a grader", "grader", STUDENT, "github", false],
    ["a grader called a handout", "handout", GRADER, "github", false],
    ["a handout called a grader", "grader", HANDOUT, "github", false],
    ["a handout called a student's", "student", HANDOUT, "github", false],
    ["a grader called a student's", "student", GRADER, "github", false],
    ["the handout of another assignment", "handout", `${HANDOUT}-other`, "github", false],
    ["a handout on the host that the assignment isn't on", "handout", FORGEJO_HANDOUT, "forgejo", false],
    ["a grader on Forgejo", "grader", GRADER.replace(ORG, "e2e-staging-groups"), "forgejo", false]
  ])("checks the role against the name: %s", (_, role, full_name, provider, isValid) => {
    const manifest = sampleManifest();
    const list = provider === "github" ? manifest.remote_github_repos : manifest.remote_forgejo_repos;
    list.push({ ...remote(full_name), role });
    const problems = isValid ? [] : [`the role of ${full_name} (${role})`];
    expect(manifestOwnershipProblems(manifest)).toEqual(problems);
    const parse = () => parseManifest(serializeManifest(manifest));
    if (isValid) expect(parse).not.toThrow();
    else expect(parse).toThrow(/the role of/);

    const deletable = () => assertDeletableRepo(manifest, list[0], provider);
    if (isValid && role !== "student") expect(deletable).not.toThrow();
    else expect(deletable).toThrow(/Refusing to delete/);
  });

  it("takes the handout of an assignment that was only planned to be on either host, and its grader on GitHub", () => {
    const planned = (role: RemoteRepo["role"], full_name: string) => ({ ...remote(full_name), role });
    const manifest = {
      ...sampleManifest(),
      assignments: [],
      remote_github_repos: [planned("grader", GRADER)],
      remote_forgejo_repos: [planned("handout", FORGEJO_HANDOUT)]
    };
    expect(manifestOwnershipProblems(manifest)).toEqual([]);
  });
});

type Row = Record<string, unknown>;
/** As much of the database client as the harness uses. `changes` has every write and every function call. */
function fakeDb(tables: Record<string, Row[]>, onRpc: (name: string) => void = () => {}) {
  const changes: string[] = [];
  const from = (table: string) => {
    let rows = tables[table] ?? [];
    const keep = (test: (row: Row) => boolean) => {
      rows = rows.filter(test);
      return chain;
    };
    const first = async () => ({ data: rows[0] ?? null, error: null });
    const chain: Record<string, unknown> = {
      select: () => chain,
      order: () => chain,
      not: (column: string) => keep((row) => row[column] !== null),
      eq: (column: string, value: unknown) => keep((row) => row[column] === value),
      in: (column: string, values: unknown[]) => keep((row) => values.includes(row[column])),
      like: (column: string, pattern: string) =>
        keep((row) => String(row[column]).startsWith(pattern.replace(/%$/, ""))),
      update: () => {
        changes.push(`update ${table}`);
        return chain;
      },
      single: first,
      maybeSingle: first,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve)
    };
    return chain;
  };
  const rpc = async (name: string) => {
    changes.push(name);
    onRpc(name);
    return { data: { success: true }, error: null };
  };
  return { db: { from, rpc } as unknown as TeardownDeps["db"], changes };
}

describe("teardown", () => {
  type Remote = { id: number; full_name: string; archived: boolean };
  /** A run with one assignment, one student repository, an open pull request and a released review. */
  function setUp({
    assignment = {},
    klass = {},
    manifest = {}
  }: { assignment?: Row; klass?: Row; manifest?: Partial<Manifest> } = {}) {
    const tables: Record<string, Row[]> = {
      classes: [{ id: 42, slug: "e2e-staging-groups", is_demo: false, github_org: ORG, forgejo_org: null, ...klass }],
      assignments: [
        {
          id: 9,
          class_id: 42,
          slug: SLUG,
          git_provider: "github",
          template_repo: HANDOUT,
          autograder: { grader_repo: GRADER },
          ...assignment
        }
      ],
      repositories: [
        { id: 101, assignment_id: 9, class_id: 42, repository: STUDENT, git_provider: "github", is_github_ready: true }
      ],
      submissions: [{ id: 501, assignment_id: 9, assignment_group_id: null }],
      submission_reviews: [{ id: 601, submission_id: 501, released: true }]
    };
    let remotes: Remote[] = [STUDENT, HANDOUT, GRADER].map((full_name, i) => ({
      id: i + 1,
      full_name,
      archived: false
    }));
    const { db, changes } = fakeDb(tables, (name) => {
      if (name !== "delete_assignment_with_all_data") return;
      tables.assignments = [];
      tables.repositories = [];
      remotes = remotes.map((repo) => ({ ...repo, full_name: archivedName(repo.full_name), archived: true }));
    });
    const observe = (repo: Remote | undefined) => (repo ? { ...repo, name: repo.full_name.split("/")[1] } : null);
    const github = {
      repo: async (name: string) =>
        // As GitHub does, a name still finds the repository after it was renamed.
        observe(remotes.find((repo) => repo.full_name === name || repo.full_name === archivedName(name))),
      repoById: async (id: number) => observe(remotes.find((repo) => repo.id === id)),
      openSeedPulls: async (name: string) => (name === STUDENT ? [{ number: 3 }] : []),
      closePull: async (name: string) => void changes.push(`close a pull request of ${name}`),
      deleteRepo: async (name: string) => {
        changes.push(`delete ${name}`);
        remotes = remotes.filter((repo) => repo.full_name !== name);
      }
    };
    const store = ManifestStore.create(path.join(scratchDir(), "manifest.json"), { ...sampleManifest(), ...manifest });
    const deps: TeardownDeps = {
      db,
      github: github as unknown as TeardownDeps["github"],
      forgejo: null,
      env: {},
      log: () => {}
    };
    return {
      changes,
      store,
      deps,
      tables,
      setRemotes: (next: Remote[]) => (remotes = next),
      run: () => teardown(store, deps, { users: false })
    };
  }
  const withAssignment = (change: Partial<Manifest["assignments"][number]>) => ({
    assignments: [{ ...sampleManifest().assignments[0], ...change }]
  });
  const bound = (full_name: string, remote_id: number, role: RemoteRepo["role"] = "handout"): RemoteRepo => ({
    full_name,
    role,
    assignment_slug: SLUG,
    identity: { remote_id, original_full_name: full_name, provider: "github", org: ORG, run_tag: TAG },
    state: "live"
  });

  it("closes, unreleases, deletes, and then removes the archived handout and grader", async () => {
    const { run, changes, store } = setUp();
    expect(await run()).toEqual({ ok: true, errors: [] });
    expect(changes).toEqual([
      `close a pull request of ${STUDENT}`,
      "update submission_reviews",
      "delete_assignment_with_all_data",
      `delete ${archivedName(HANDOUT)}`,
      `delete ${archivedName(GRADER)}`
    ]);
    const { assignments, remote_github_repos } = store.manifest;
    expect(assignments[0].deleted).toBe(true);
    expect(remote_github_repos.map((repo) => [repo.role, repo.state, repo.identity?.remote_id])).toEqual([
      ["student", "archived", 1],
      ["handout", "deleted", 2],
      ["grader", "deleted", 3]
    ]);
  });

  it.each([
    ["in another class", { class_id: 7, slug: "hw1" }, /belongs to class 7/],
    ["of someone else in this class", { slug: "hw1" }, /its slug is hw1/]
  ])("changes nothing when the manifest names an assignment %s", async (_, assignment, message) => {
    const { run, changes, store } = setUp({ assignment });
    const { ok, errors } = await run();
    expect(ok).toBe(false);
    expect(errors[0]).toMatch(message);
    expect(changes).toEqual([]);
    expect(store.manifest.assignments[0].deleted).toBe(false);
  });

  it.each([
    ["handout", { template_repo: `${ORG}/shared-handout` }],
    // The right owner, but the repository of another assignment.
    ["handout", { template_repo: `${HANDOUT}-other` }],
    ["grader", { autograder: { grader_repo: `${ORG}/shared-solution` } }],
    ["grader", { autograder: [{ grader_repo: GRADER.replace(ORG, "neu-cs2100") }] }]
  ])("changes nothing when the %s repository isn't the run's: %j", async (kind, assignment) => {
    const { run, changes } = setUp({ assignment });
    const { ok, errors } = await run();
    expect(ok).toBe(false);
    expect(errors.join()).toMatch(new RegExp(`assignment 9: its ${kind} repository is`));
    expect(changes).toEqual([]);
  });

  it("checks once more right before the delete", async () => {
    const { run, changes, tables } = setUp();
    const submissions = tables.submissions;
    // The grader is pointed elsewhere while the reviews are being unreleased.
    Object.defineProperty(tables, "submissions", {
      get: () => {
        tables.assignments[0].autograder = { grader_repo: `${ORG}/shared-solution` };
        return submissions;
      }
    });
    const { errors } = await run();
    expect(errors.join()).toMatch(/Refusing to delete assignment 9: its grader repository/);
    expect(changes).not.toContain("delete_assignment_with_all_data");
  });

  it.each([
    ["live", /Refusing repository 77/],
    ["archived", /Refusing repository 77/]
  ] as const)("never deletes an unrelated repository that a recorded id finds (%s)", async (state, message) => {
    const { run, changes, setRemotes } = setUp({
      assignment: { id: 1000, class_id: 1 },
      manifest: { ...withAssignment({ deleted: true }), remote_github_repos: [{ ...bound(HANDOUT, 77), state }] }
    });
    setRemotes([
      { id: 77, full_name: `${ORG}/archived-2027-01-01T13-00-00-123Z-someone-elses-handout`, archived: true }
    ]);
    const { ok, errors } = await run();
    expect(ok).toBe(false);
    expect(errors.join()).toMatch(message);
    expect(changes).toEqual([]);
  });

  it.each(["handout", "grader"] as const)("never deletes a student's repository called a %s", async (role) => {
    const mislabeled = {
      ...withAssignment({ deleted: true }),
      remote_github_repos: [{ ...bound(STUDENT, 1, role), state: "archived" as const }]
    };
    // Neither when the manifest is read,
    const file = path.join(scratchDir(), "manifest.json");
    fs.writeFileSync(file, serializeManifest({ ...sampleManifest(), ...mislabeled }));
    expect(() => ManifestStore.open(file)).toThrow(/Not owned by run .*the role of/);
    // nor when it is updated,
    const { run, changes, setRemotes, store } = setUp({
      assignment: { id: 1000, class_id: 1 },
      manifest: withAssignment({ deleted: true })
    });
    setRemotes([{ id: 1, full_name: archivedName(STUDENT), archived: true }]);
    expect(() => store.update((draft) => void draft.remote_github_repos.push(bound(STUDENT, 1, role)))).toThrow(
      /the role of/
    );
    // nor in a cleanup whose manifest was never checked.
    store.update = (change) => change(store.manifest);
    Object.assign(store.manifest, structuredClone(mislabeled));
    const { ok, errors } = await run();
    expect(ok).toBe(false);
    expect(errors.join()).toMatch(/Refusing the role of/);
    expect(changes).toEqual([]);
  });

  it("waits until Forgejo has locked a repository, and not only renamed it", async () => {
    const forgejoOrg = "e2e-staging-groups";
    const student = STUDENT.replace(ORG, forgejoOrg);
    const { store, deps } = setUp({
      assignment: { id: 1000, class_id: 1 },
      manifest: {
        ...withAssignment({
          deleted: true,
          provider: "forgejo",
          handout_repo: HANDOUT.replace(ORG, forgejoOrg)
        }),
        remote_forgejo_repos: [
          {
            ...bound(student, 1, "student"),
            identity: { remote_id: 1, original_full_name: student, provider: "forgejo", org: forgejoOrg, run_tag: TAG }
          }
        ]
      }
    });
    const [full_name, name] = [archivedName(student), archivedName(student).split("/")[1]];
    let archived = false;
    const repoById = jest.fn(async () => ({ id: 1, full_name, name, archived }));
    const deleteRepo = jest.fn();
    deps.github = { repo: async () => null } as unknown as TeardownDeps["github"];
    deps.forgejo = { repo: async () => null, repoById, deleteRepo } as unknown as TeardownDeps["forgejo"];
    const state = () => store.manifest.remote_forgejo_repos[0].state;

    jest.useFakeTimers();
    try {
      const result = teardown(store, deps, { users: false });
      await jest.advanceTimersByTimeAsync(1_000);
      // Once to check its identity, and once to see whether it is archived.
      expect(repoById).toHaveBeenCalledTimes(2);
      expect(state()).toBe("live");
      archived = true;
      await jest.advanceTimersByTimeAsync(15_000);
      expect(await result).toEqual({ ok: true, errors: [] });
    } finally {
      jest.useRealTimers();
    }
    expect(repoById).toHaveBeenCalledTimes(3);
    expect(state()).toBe("archived");
    expect(deleteRepo).not.toHaveBeenCalled();
  });

  it("waits until GitHub has locked a repository, and deletes nothing that is only renamed", async () => {
    const { run, changes, setRemotes, store } = setUp({
      assignment: { id: 1000, class_id: 1 },
      manifest: { ...withAssignment({ deleted: true }), remote_github_repos: [bound(HANDOUT, 2)] }
    });
    const handout = { id: 2, full_name: archivedName(HANDOUT) };
    setRemotes([{ ...handout, archived: false }]);
    const state = () => store.manifest.remote_github_repos[0].state;
    jest.useFakeTimers();
    try {
      const result = run();
      await jest.advanceTimersByTimeAsync(60_000);
      expect([state(), changes]).toEqual(["live", []]);
      setRemotes([{ ...handout, archived: true }]);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(await result).toEqual({ ok: true, errors: [] });
    } finally {
      jest.useRealTimers();
    }
    expect([state(), changes]).toEqual(["deleted", [`delete ${archivedName(HANDOUT)}`]]);
  });

  it("refuses to delete a repository recorded as archived that isn't locked", async () => {
    const { run, changes, setRemotes } = setUp({
      assignment: { id: 1000, class_id: 1 },
      manifest: {
        ...withAssignment({ deleted: true }),
        remote_github_repos: [{ ...bound(HANDOUT, 2), state: "archived" }]
      }
    });
    setRemotes([{ id: 2, full_name: archivedName(HANDOUT), archived: false }]);
    const { ok, errors } = await run();
    expect(ok).toBe(false);
    expect(errors.join()).toMatch(/refusing to delete .*not archived/);
    expect(changes).toEqual([]);
  });

  describe("a student's repository that a resumed manifest says is archived", () => {
    const resume = (archived: boolean) => {
      const teardown = setUp({
        assignment: { id: 1000, class_id: 1 },
        manifest: {
          ...withAssignment({ deleted: true }),
          remote_github_repos: [{ ...bound(STUDENT, 1, "student"), state: "archived" }]
        }
      });
      const setArchived = (archived: boolean) =>
        teardown.setRemotes([{ id: 1, full_name: archivedName(STUDENT), archived }]);
      setArchived(archived);
      return { ...teardown, setArchived, state: () => teardown.store.manifest.remote_github_repos[0].state };
    };

    it("is accepted when the host says so, too", async () => {
      const { run, state, changes } = resume(true);
      expect(await run()).toEqual({ ok: true, errors: [] });
      expect([state(), changes]).toEqual(["archived", []]);
    });

    it("fails the teardown when it stays unlocked", async () => {
      const { run, state, changes } = resume(false);
      jest.useFakeTimers();
      try {
        const result = run();
        await jest.advanceTimersByTimeAsync(16 * 60_000);
        const { ok, errors } = await result;
        expect(ok).toBe(false);
        expect(errors.join()).toMatch(new RegExp(`${STUDENT}: Timed out .* to be archived`));
      } finally {
        jest.useRealTimers();
      }
      expect([state(), changes]).toEqual(["live", []]);
    });

    it("is waited for until it is locked again", async () => {
      const { run, state, setArchived } = resume(false);
      jest.useFakeTimers();
      try {
        const result = run();
        await jest.advanceTimersByTimeAsync(1_000);
        expect(state()).toBe("live");
        setArchived(true);
        await jest.advanceTimersByTimeAsync(15_000);
        expect(await result).toEqual({ ok: true, errors: [] });
      } finally {
        jest.useRealTimers();
      }
      expect(state()).toBe("archived");
    });
  });

  it("finds a repository that was archived before its id was recorded", async () => {
    const { run, changes, setRemotes } = setUp({
      assignment: { id: 1000, class_id: 1 },
      manifest: withAssignment({ deleted: true })
    });
    setRemotes([{ id: 2, full_name: archivedName(HANDOUT), archived: true }]);
    expect(await run()).toEqual({ ok: true, errors: [] });
    expect(changes).toEqual([`delete ${archivedName(HANDOUT)}`]);
  });

  it.each([
    [{ github_org: "neu-cs2100" }, /GitHub organization neu-cs2100/],
    [{ forgejo_org: "cs2100" }, /Forgejo organization cs2100/],
    [{ forgejo_org: "e2e-staging-other" }, /not what the run used/],
    [{ slug: "cs2100" }, /does not start with e2e-staging-/]
  ])("changes nothing when the class is now %j", async (klass, message) => {
    const { run, changes } = setUp({ klass });
    const { errors } = await run();
    expect(errors.join()).toMatch(message);
    expect(changes).toEqual([]);
  });

  it.each([
    [{ class_slug: "cs2100" }, /does not start with e2e-staging-/],
    [{ github_org: "neu-cs2100" }, /GitHub organization neu-cs2100/],
    [{ forgejo_org: "cs2100" }, /Forgejo organization cs2100/]
  ])("refuses --cleanup-manifest for %j before it reads a secret", async (change, message) => {
    const file = path.join(scratchDir(), "manifest.json");
    ManifestStore.create(file, { ...sampleManifest(), planned_assignment_slugs: [], assignments: [], ...change });
    await expect(runCleanup(file, {})).rejects.toThrow(message);
  });
});

describe("preflight checks", () => {
  const WORKER = {
    STAGING_WORKER_READY_REPLICAS: "1",
    STAGING_WORKER_ENV_NAMES:
      "GITHUB_APP_ID GITHUB_PRIVATE_KEY_STRING FORGEJO_URL FORGEJO_WORKER_TOKEN HANDOUT_SYNC_METRICS_PORT"
  };
  const readyz = (github: string, forgejo: string, queue_active = true) => ({
    ...WORKER,
    STAGING_WORKER_READYZ: JSON.stringify({ ok: false, queue_active, providers: { github, forgejo } })
  });
  const workerChecks = async (env: Record<string, string>, providers: ("github" | "forgejo")[]) => {
    const { results, check } = checkRecorder((message) => message);
    await checkWorker(check, env, providers, async () => "a worker read the seed queue");
    return Object.fromEntries(results.map(({ name, ...result }) => [name, result]));
  };

  it.each([
    ["error", "ready", ["github"], /github is error/],
    ["unconfigured", "ready", ["github", "forgejo"], /github is unconfigured/],
    ["ready", "unconfigured", ["forgejo"], /forgejo is unconfigured/],
    ["ready", "error", ["forgejo"], /forgejo is error/],
    // The deployment has no Forgejo, which is fine for the worker but not for this run.
    ["ready", "off", ["github", "forgejo"], /forgejo is off/]
  ] as const)(
    "fails for github %s and forgejo %s although the queue is read",
    async (github, forgejo, needed, message) => {
      const results = await workerChecks(readyz(github, forgejo), [...needed]);
      expect(results["Seed queue consumption"].ok).toBe(true);
      expect(results["Worker provider readiness"]).toEqual({ ok: false, detail: expect.stringMatching(message) });
    }
  );

  it("passes when the requested providers are ready, whatever the other is", async () => {
    for (const [env, providers] of [
      [readyz("ready", "off"), ["github"]],
      [readyz("ready", "ready"), ["github", "forgejo"]]
    ] as const) {
      const results = await workerChecks(env, [...providers]);
      expect(Object.values(results).map((result) => result.ok)).toEqual([true, true, true]);
      expect(results["Worker provider readiness"].warning).toBeUndefined();
    }
  });

  it("fails when /readyz gave no answer, and warns when nobody asked", async () => {
    for (const answer of ["", "null", "not found", "{}"]) {
      const results = await workerChecks({ ...WORKER, STAGING_WORKER_READYZ: answer }, ["github"]);
      expect(results["Worker provider readiness"]).toEqual({
        ok: false,
        detail: expect.stringContaining("no usable answer")
      });
    }
    expect((await workerChecks(readyz("ready", "off", false), ["github"]))["Worker provider readiness"].ok).toBe(false);
    expect((await workerChecks({}, ["github"]))["Worker provider readiness"]).toEqual({
      ok: true,
      warning: true,
      detail: expect.stringContaining("--namespace")
    });
  });

  it("accepts a class with the three GitHub students for a Forgejo run that has only their logins", async () => {
    const logins = ["gh-one", "gh-two", "gh-three"];
    const { db } = fakeDb({
      classes: [
        {
          id: 42,
          slug: "e2e-staging-groups",
          name: "Groups",
          archived: false,
          is_demo: false,
          github_org: ORG,
          forgejo_org: null,
          features: [],
          solution_template_repo: null
        }
      ],
      user_roles: logins.map((github_username, i) => ({
        class_id: 42,
        role: "student",
        disabled: false,
        user_id: `u${i}`,
        users: { email: `${github_username}@example.com`, github_username }
      }))
    });
    const env = {
      SUPABASE_SERVICE_ROLE_KEY: "service",
      SUPABASE_ANON_KEY: "anon",
      GITHUB_APP_ID: "1",
      GITHUB_PRIVATE_KEY_STRING: "key",
      FORGEJO_ADMIN_USERNAME: "admin",
      FORGEJO_ADMIN_PASSWORD: "password",
      STAGING_PROVIDER: "forgejo",
      STAGING_CLASS_ID: "42",
      STAGING_RUN_TAG: TAG
    };
    const withLogins = {
      ...env,
      ...Object.fromEntries(logins.map((login, i) => [`STAGING_GH_STUDENT${i + 1}_LOGIN`, login]))
    };
    await expect(loadStagingClass(db, readRunConfig(withLogins), withLogins)).resolves.toMatchObject({ id: 42 });
    await expect(loadStagingClass(db, readRunConfig(env), env)).rejects.toThrow(/not empty/);
  });

  it("reads the cloud-workspaces feature", () => {
    expect(hasCloudWorkspaces([{ name: "cloud-workspaces", enabled: true }])).toBe(true);
    expect(hasCloudWorkspaces([{ name: "cloud-workspaces", enabled: false }])).toBe(false);
    expect(hasCloudWorkspaces(null)).toBe(false);
  });

  it("checks the worker only when Kubernetes was asked", () => {
    expect(parseWorkerInfo({})).toBeNull();
    const info = parseWorkerInfo({
      STAGING_WORKER_READY_REPLICAS: "",
      STAGING_WORKER_IMAGE: "ghcr.io/worker:1",
      STAGING_WORKER_ENV_NAMES: "GITHUB_APP_ID GITHUB_PRIVATE_KEY_STRING FORGEJO_URL"
    })!;
    expect(workerInfoProblems(info, ["github"])).toEqual(["no replica is ready"]);
    expect(workerInfoProblems({ ...info, readyReplicas: 2 }, ["github"])).toEqual([]);
    expect(workerInfoProblems({ ...info, readyReplicas: 2 }, ["forgejo"])).toEqual([
      "it has no FORGEJO_WORKER_TOKEN or FORGEJO_ADMIN_PASSWORD"
    ]);
  });
});

describe("git as a student", () => {
  it("puts the credential in the environment, for one origin, and ignores this machine's settings", () => {
    const environment = gitEnvironment({
      home: "/tmp/home",
      origin: "https://github.com",
      username: "student",
      token: "token",
      path: "/usr/bin"
    });
    expect(environment).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: "/tmp/home",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("student:token").toString("base64")}`
    });
    expect(Object.keys(environment).filter((name) => name.startsWith("GIT_CONFIG_KEY_"))).toHaveLength(
      Number(environment.GIT_CONFIG_COUNT)
    );
  });

  it("clones, commits, merges and pushes", async () => {
    const root = scratchDir();
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", path.join(root, "org/repo.git")]);
    const environment = gitEnvironment({
      home: root,
      origin: "https://example.invalid",
      username: "s",
      token: "t",
      path: process.env.PATH
    });
    const git = new StudentGit(`file://${root}`, root, environment, ["hidden-token"]);
    const student = { login: "s1" } as Student;

    const first = await git.clone("org/repo");
    const base = await first.commitFile(student, "base.txt", "base\n", "Base");
    await first.push();
    await first.commitFile(student, "side.txt", "side\n", "Side");
    await first.push("HEAD:refs/heads/import/side");

    const clone = await git.clone("org/repo");
    expect(await clone.head()).toBe(base);
    expect((await clone.remoteBranches()).sort()).toEqual(["import/side", "main"]);
    await clone.commitFile(student, "main.txt", "main\n", "Main");
    const before = await clone.head();
    await clone.merge(student, "origin/import/side", "Merge #submit");
    expect((await clone.files("HEAD")).sort()).toEqual(["base.txt", "main.txt", "side.txt"]);
    expect(await clone.message("HEAD")).toContain("#submit");
    expect(await clone.isAncestor(before, "HEAD")).toBe(true);
    expect(await clone.isAncestor("HEAD", before)).toBe(false);
    await expect(clone.isAncestor("0".repeat(40), "HEAD")).rejects.toThrow(/git rev-parse failed/);
    expect(await clone.show("HEAD", "side.txt")).toBe("side\n");
    expect(await git.canReach("org/missing")).toBe(false);
    await expect(git.clone("org/hidden-token")).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("hidden-token") })
    );
  });

  it("passDueDate polls until the remote clock is strictly past the recorded due_date", async () => {
    let writtenDueDate = "";
    let polls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => {
      polls++;
      const dueMs = Date.parse(writtenDueDate);
      // First poll reports a lagging server clock still behind due_date; second poll is past due_date + 1 s.
      const serverDate = new Date(polls === 1 ? dueMs - 1_000 : dueMs + 3_000).toUTCString();
      return new Response(JSON.stringify([{ due_date: writtenDueDate }]), {
        status: 200,
        headers: { "Content-Type": "application/json", Date: serverDate }
      });
    }) as typeof fetch;
    try {
      const db = {
        from: () => ({
          update: (values: { due_date: string }) => {
            writtenDueDate = values.due_date;
            return {
              eq: () => ({
                select: () => ({
                  single: () => Promise.resolve({ data: { id: 99 }, error: null })
                })
              })
            };
          }
        })
      };
      const fakeRun = {
        config: { apiUrl: "https://api.staging.pawtograder.net", secrets: { serviceRoleKey: "srk" } },
        db
      } as unknown as Run;
      await passDueDate(fakeRun, { id: 99, slug: "hw1", handoutRepo: "org/h", graderRepo: null });
      expect(polls).toBe(2);
      expect(Number.isFinite(Date.parse(writtenDueDate))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("summary", () => {
  const spec = (title: string, file: string, ...statuses: string[]) => ({
    title,
    file,
    tests: [{ results: statuses.map((status) => ({ status, duration: 61_000 })) }]
  });
  const report = {
    suites: [
      {
        specs: [spec("L1 split-individuals: x", "github-live.spec.ts", "passed")],
        suites: [{ specs: [spec("L10 lazy-provisioning: x", "forgejo-live.spec.ts", "timedOut")] }]
      },
      {
        specs: [
          spec("L11 teardown: x", "github-live.spec.ts", "skipped"),
          spec("L2 not started", "github-live.spec.ts")
        ]
      }
    ]
  };
  const input = (change: Partial<SummaryInput> = {}): SummaryInput => ({
    runTag: TAG,
    classId: 42,
    selection: "both",
    appUrl: "https://staging.pawtograder.net",
    apiUrl: "https://api.staging.pawtograder.net",
    forgejoUrl: "https://git.staging.pawtograder.net",
    worker: { image: "ghcr.io/worker:1", sha: "deadbeef" },
    results: readScenarioResults(report),
    runErrors: [],
    manifest: sampleManifest(),
    manifestPath: `test-results/staging-1278-${TAG}/manifest.json`,
    reportDir: "r",
    artifactsDir: "a",
    keepArtifacts: false,
    ...change
  });

  it("reads nested results, and counts a timeout as a failure", () => {
    expect(readScenarioResults(report)).toEqual([
      { provider: "github", id: "L1", status: "passed", durationMs: 61_000 },
      { provider: "forgejo", id: "L10", status: "failed", durationMs: 61_000 },
      { provider: "github", id: "L11", status: "skipped", durationMs: 61_000 }
    ]);
    expect(readScenarioResults({})).toEqual([]);
  });

  it("has a row for each scenario, with what didn't run", () => {
    const summary = formatSummary(input());
    expect(summary).toContain("| Worker SHA | deadbeef |");
    expect(summary).toContain("| L1 | passed (1 min 1 s) | not run |");
    expect(summary).toContain("| L7 | not run | n/a |");
    expect(summary).toContain("| L10 | n/a | failed (1 min 1 s) |");
    expect(summary).toContain("| L11 | skipped | not run |");
    const github = formatSummary(input({ selection: "github", worker: null }));
    expect(github).not.toContain("| L10 |");
    expect(github).toContain("not checked (no --namespace)");
  });

  it("claims nothing is left only when the teardown completed", () => {
    const command = `--cleanup-manifest test-results/staging-1278-${TAG}/manifest.json`;
    const manifest = sampleManifest();
    const done = { ...manifest, assignments: [{ ...manifest.assignments[0], deleted: true }] };
    const completed = formatSummary(input({ manifest: { ...done, teardown_status: "completed" } }));
    expect(completed).toContain("- Assignments left: 0 (of 1)");
    expect(completed).not.toContain(command);

    const failed = formatSummary(
      input({ manifest: { ...manifest, teardown_status: "failed", teardown_errors: ["a | b\nc"] } })
    );
    expect(failed).toContain("**Not complete (failed).**");
    expect(failed).toContain(command);
    expect(failed).toContain("- a \\| b c");

    const kept = formatSummary(input({ keepArtifacts: true }));
    expect(kept).toContain("Not done (`--keep-artifacts`)");
    expect(kept).toContain(command);
    expect(kept).toContain("/course/42/manage/assignments/9");
    expect(formatSummary(input({ manifest: null }))).toContain("Nothing was created");
  });

  it("lists the scenarios that the specs have", () => {
    for (const provider of ["github", "forgejo"] as const) {
      const source = fs.readFileSync(path.join(HARNESS, `${provider}-live.spec.ts`), "utf8");
      const ids = [...source.matchAll(/^test\("(L\d+) [a-z-]+: /gm)].map((match) => match[1]);
      expect(ids).toEqual(SCENARIOS[provider]);
    }
  });
});

describe("configuration", () => {
  const PATTERN = "**/staging-group-transitions/**";

  it("keeps the live specs out of every project of the default Playwright config", () => {
    expect(playwrightConfig.testIgnore).toContain(PATTERN);
    // A project's own testIgnore replaces the shared one.
    for (const project of playwrightConfig.projects ?? []) {
      if (project.testIgnore !== undefined) expect(project.testIgnore).toContain(PATTERN);
    }
  });

  it("runs the live specs one at a time, once, outside the directory with the manifest", () => {
    expect(stagingConfig).toMatchObject({
      testDir: "./tests/e2e/staging-group-transitions",
      fullyParallel: false,
      workers: 1,
      retries: 0,
      timeout: 600_000
    });
    expect(stagingConfig.projects?.map((project) => project.name)).toEqual(["chromium"]);
    expect(stagingConfig.outputDir).not.toBe("test-results");
  });
});

describe("runner script", () => {
  const run = (...args: string[]) => {
    try {
      // No PATH entry for bao or kubectl matters: every case here ends before the script looks for them.
      const stdout = execFileSync(SCRIPT, args, {
        encoding: "utf8",
        stdio: "pipe",
        env: { ...process.env, STAGING_ALLOWED_ORIGINS: "" }
      });
      return { status: 0, output: stdout };
    } catch (error) {
      const { status, stdout, stderr } = error as { status: number; stdout: string; stderr: string };
      return { status, output: `${stdout}${stderr}` };
    }
  };

  it("loads the GitHub logins, and no PAT, for a Forgejo run", () => {
    // A kubectl that finds only the first login, and writes down what it was asked for.
    const bin = scratchDir();
    const log = path.join(bin, "log");
    fs.writeFileSync(
      path.join(bin, "kubectl"),
      `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in *STUDENT1_LOGIN*) printf Z2gtb25l ;; *) exit 1 ;; esac\n`,
      { mode: 0o755 }
    );
    const names = [1, 2, 3].map((n) => `STAGING_GH_STUDENT${n}`);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` } as NodeJS.ProcessEnv;
    for (const name of names) for (const field of ["LOGIN", "PAT"]) delete env[`${name}_${field}`];
    for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"]) delete env[name];
    const args = ["--class-id", "1", "--namespace", "pawtograder-staging", "--provider", "forgejo"];
    const { status, stderr } = spawnSync(SCRIPT, args, { encoding: "utf8", env });
    // It stops at the secrets that it does need.
    expect(status).toBe(1);
    const missing = stderr.split("\n").find((line) => line.startsWith("error: these secrets are missing"));
    expect(missing).toContain("SUPABASE_SERVICE_ROLE_KEY");
    expect(missing).not.toContain("STAGING_GH_STUDENT");
    expect(stderr).toContain("note: not found: STAGING_GH_STUDENT2_LOGIN STAGING_GH_STUDENT3_LOGIN.");
    const asked = fs.readFileSync(log, "utf8");
    for (const name of names) expect(asked).toContain(`${name}_LOGIN`);
    expect(asked).not.toContain("_PAT");
  });

  it("parses, and prints its help", () => {
    execFileSync("bash", ["-n", SCRIPT]);
    const { status, output } = run("--help");
    expect(status).toBe(0);
    for (const flag of [
      "--class-id",
      "--provider",
      "--scenario",
      "--keep-artifacts",
      "--cleanup-manifest",
      "--namespace"
    ]) {
      expect(output).toContain(flag);
    }
  });

  it.each([
    [["--app-url", "https://app.pawtograder.com"], /production host/],
    [["--class-id", "1", "--api-url", "https://api.pawtograder.com"], /production host/],
    [["--class-id", "1", "--forgejo-url", "https://example.com"], /not a staging origin/],
    [["--class-id", "1", "--namespace", "pawtograder"], /not a staging namespace/],
    [["--class-id", "1; id"], /must be a number/],
    [[], /--class-id <id> is required/],
    [["--class-id", "1", "--provider", "gitlab"], /--provider must be/],
    [["--cleanup-manifest", "/nonexistent/manifest.json"], /no manifest/]
  ])("refuses %j", (args, message) => {
    const { status, output } = run(...args);
    expect(status).not.toBe(0);
    expect(output).toMatch(message);
  });
});
