/**
 * `seedRepo` against real bare repositories over file://.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all _shared/gitSync/seedRepo.test.ts
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@^1";
import { GitSyncError, InvalidSyncInputError } from "./errors.ts";
import {
  importBranchFor,
  isFatalSeedError,
  SeedRecipientsChangedError,
  type SeedJob,
  type SeedMetadata,
  type SeedPlan,
  type SeedPullRequest,
  seedRepo,
  type SeedRepoInput,
  type SeedStep
} from "./seedRepo.ts";
import { type FixtureRepo, GitFixture, listTree, shouldSkipRealGit, text } from "./testFixtures.ts";

const SKIP = await shouldSkipRealGit("seedRepo.test.ts");

const HANDOUT = "org/handout";
const SOURCE = "org/hw1-team";
const TARGET = "org/hw1-alice";
const JOB_ID = 77;
const CREATED_AT = "2026-12-01T10:20:30.987654+00:00";

const lines = (...changes: Array<[number, string]>) => {
  const out = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  for (const [n, value] of changes) out[n - 1] = value;
  return out.join("\n") + "\n";
};
const V1 = { "main.py": lines(), "README.md": "v1\n" };
const V2 = { "main.py": lines([1, "handout fix"]), "README.md": "v2\n" };
/** Edits a line far from the handout's change, so it merges cleanly with V2. */
const WORK = { ...V1, "main.py": lines([12, "student work"]), "answer.py": "42\n" };
/** Edits the line the handout changes. */
const CLASHING = { ...V1, "main.py": lines([1, "student work"]) };

interface Options {
  mode?: SeedJob["mode"];
  /** Student repos share history with the handout. */
  fork?: boolean;
  /** Handout version each repo starts from. */
  sourceAt?: 1 | 2;
  targetAt?: 1 | 2;
  sourceWork?: Record<string, string> | null;
  targetWork?: Record<string, string> | null;
  job?: Partial<SeedJob>;
  targetDefault?: string;
}

class Lab {
  metadata: SeedMetadata[] = [];
  events: string[] = [];
  prs: SeedPullRequest[] = [];
  opened: Array<{ head: string; base: string }> = [];
  crashAfter: SeedStep | null = null;
  onStep: ((step: SeedStep) => void | Promise<void>) | null = null;
  leaseHeld = true;
  confirm: () => Promise<void> = () => Promise.resolve();
  recipients: () => Promise<void> = () => Promise.resolve();
  assertHeld: () => void = () => {};
  /** Runs before the source is fetched. */
  beforeSource: () => Promise<unknown> = () => Promise.resolve();
  /** Numbers of the pull requests read one by one. */
  readPrs: number[] = [];
  /** Runs when a pull request is read by its number. */
  onReadPr: () => Promise<unknown> = () => Promise.resolve();

  constructor(
    readonly fx: GitFixture,
    readonly handout: FixtureRepo,
    readonly source: FixtureRepo,
    readonly target: FixtureRepo,
    readonly h: { 1: string; 2: string },
    readonly shas: { sourceBase: string; targetBase: string; S: string; T: string },
    readonly input: SeedRepoInput
  ) {}

  get job() {
    return this.input.job;
  }

  /** Nothing is known about the handout under the source's files, as for a repository from before this was recorded. */
  forgetSourceHandout() {
    this.job.source_handout_sha = null;
    Object.assign(this.input.source, { provisioningHandoutSha: null, verifiedHandoutSha: null });
  }

  /** One attempt. What `persistPlan` and `updateMetadata` write is seen by the next one. */
  run() {
    return seedRepo(
      this.input,
      {
        credentialsFor: async (role) => {
          if (role === "source") await this.beforeSource();
          return {};
        },
        persistPlan: (plan: SeedPlan) => {
          if (this.job.planned_result_sha !== null) return Promise.resolve(false);
          Object.assign(this.job, plan);
          return Promise.resolve(true);
        },
        confirmCollaborators: async () => {
          this.events.push("confirm");
          await this.confirm();
        },
        confirmRecipients: () => this.recipients(),
        getPullRequest: async (number) => {
          this.readPrs.push(number);
          await this.onReadPr();
          const pr = this.prs.find((p) => p.number === number);
          if (!pr) throw new Error(`no pull request ${number}`);
          return pr;
        },
        findPullRequests: (head, base) => {
          assertEquals(head, `import/split-job-${JOB_ID}`);
          assertEquals(base, this.input.job.target_branch ?? base);
          this.events.push("find_prs");
          return Promise.resolve(this.prs);
        },
        openPullRequest: ({ head, base }) => {
          this.opened.push({ head, base });
          const pr: SeedPullRequest = {
            number: 4 + this.opened.length,
            url: `https://x/${4 + this.opened.length}`,
            base,
            headRef: head,
            headRepoFullName: TARGET,
            state: "open",
            merged: false,
            mergeCommitSha: null
          };
          this.prs.push(pr);
          return Promise.resolve(pr);
        },
        updateMetadata: (m) => {
          if (!this.leaseHeld) return Promise.resolve(false);
          this.metadata.push(m);
          this.input.target.syncedRepoSha = m.syncedRepoSha;
          this.input.target.verifiedHandoutSha = m.handoutSha;
          return Promise.resolve(true);
        }
      },
      {
        jobsDir: this.fx.jobsDir,
        remote: this.fx.remote(),
        assertHeld: () => this.assertHeld(),
        gitLog: () => {},
        testOnly: {
          git: {
            onSpawn: (argv) => assert(!argv.some((a) => a.startsWith("--depth")), "seeding never fetches shallow")
          },
          afterStep: async (step) => {
            this.events.push(step);
            if (this.onStep) await this.onStep(step);
            if (step === this.crashAfter) throw new Error(`crash after ${step}`);
          }
        }
      }
    );
  }

  async crash(step: SeedStep) {
    this.crashAfter = step;
    await assertRejects(() => this.run(), Error, `crash after ${step}`);
    this.crashAfter = null;
    this.events = [];
  }

  main() {
    return this.target.ref(`refs/heads/${this.targetDefault}`);
  }
  targetDefault = "main";

  async parents(sha: string): Promise<string[]> {
    return text(await this.target.git(["rev-list", "--parents", "-n1", sha]))
      .split(" ")
      .slice(1);
  }
  async message(sha: string): Promise<string> {
    return text(await this.target.git(["log", "-1", "--format=%B", sha]));
  }
  /** Refuses pushes to the default branch, as a GitHub ruleset does. */
  async protect(code: "GH006" | "GH013" = "GH013") {
    const hook = `${this.target.gitDir}/hooks/update`;
    await Deno.mkdir(`${this.target.gitDir}/hooks`, { recursive: true });
    await Deno.writeTextFile(
      hook,
      `#!/bin/sh\nif [ "$1" = refs/heads/main ]; then echo "error: ${code}: refused" >&2; exit 1; fi\n`
    );
    await Deno.chmod(hook, 0o755);
  }
}

async function lab(opts: Options, fn: (lab: Lab) => Promise<void>) {
  await GitFixture.with(async (fx) => {
    const targetDefault = opts.targetDefault ?? "main";
    const handout = await fx.createRepo(HANDOUT);
    const h1 = await handout.commitOn("main", V1);
    const h2 = await handout.commitOn("main", V2, { date: "1700000100 +0000" });
    const h = { 1: h1, 2: h2 };
    const versions = { 1: V1, 2: V2 };

    const start = async (name: string, at: 1 | 2, branch: string) => {
      const repo = await fx.createRepo(name, { defaultBranch: branch });
      if (opts.fork) {
        await repo.git(["fetch", "-q", handout.gitDir, `${h[at]}:refs/heads/${branch}`]);
        return { repo, base: h[at] };
      }
      const base = await repo.commitOn(branch, versions[at], { message: `Initial commit of ${name}\n` });
      return { repo, base };
    };
    const sourceAt = opts.sourceAt ?? 1;
    const targetAt = opts.targetAt ?? 1;
    // The source's default branch is never main, so a hardcoded name would fail every test.
    const source = await start(SOURCE, sourceAt, "trunk");
    const target = await start(TARGET, targetAt, targetDefault);
    const sourceWork = opts.sourceWork === undefined ? WORK : opts.sourceWork;
    const S = sourceWork ? await source.repo.commitOn("trunk", sourceWork, { message: "student\n" }) : source.base;
    const T = opts.targetWork
      ? await target.repo.commitOn(targetDefault, opts.targetWork, { message: "solo work\n" })
      : target.base;

    const input: SeedRepoInput = {
      job: {
        id: JOB_ID,
        transition_id: 9,
        git_provider: "github",
        mode: opts.mode ?? "seed_main",
        import_mode: "merge_base",
        created_at: CREATED_AT,
        target_branch: null,
        target_default_branch: null,
        source_sha: S,
        source_handout_sha: h[sourceAt],
        effective_handout_sha: null,
        expected_target_sha: null,
        planned_result_sha: null,
        planned_tree_sha: null,
        backup_branch: null,
        pr_number: null,
        pr_closed_numbers: [],
        trigger_submission: false,
        ...opts.job
      },
      source: {
        repository: SOURCE,
        provisioningBaseSha: source.base,
        provisioningHandoutSha: h[sourceAt],
        verifiedHandoutSha: h[sourceAt],
        syncedRepoSha: source.base
      },
      target: {
        repository: TARGET,
        provisioningBaseSha: target.base,
        provisioningHandoutSha: h[targetAt],
        verifiedHandoutSha: h[targetAt],
        syncedRepoSha: target.base
      },
      handoutRepository: HANDOUT,
      latestHandoutSha: h2,
      forkMode: opts.fork ?? false,
      sourceName: "Team Ünion"
    };
    const l = new Lab(
      fx,
      handout,
      source.repo,
      target.repo,
      h,
      {
        sourceBase: source.base,
        targetBase: target.base,
        S,
        T
      },
      input
    );
    l.targetDefault = targetDefault;
    await fn(l);
    // A job refused before any git work never makes the directory.
    const left = await listTree(fx.jobsDir).catch((e) => {
      if (e instanceof Deno.errors.NotFound) return [];
      throw e;
    });
    assertEquals(left, [], "every scratch directory is removed");
  }, "seed-");
}

const gitTest = (name: string, opts: Options, fn: (lab: Lab) => Promise<void>) =>
  Deno.test({ name, ignore: SKIP, fn: () => lab(opts, fn) });

// ---------------------------------------------------------------------------------------------
// Untouched sources
// ---------------------------------------------------------------------------------------------

gitTest("untouched: seed_main skips when both sides hold the same handout", { sourceWork: null }, async (l) => {
  const out = await l.run();
  assertEquals(out, {
    status: "skipped_unchanged",
    resultSha: l.shas.T,
    plannedTreeSha: await l.target.treeOf(l.shas.T),
    needsHandoutSync: false
  });
  assertEquals(l.events, []);
  assertEquals(await l.main(), l.shas.T);
});

gitTest(
  "untouched: seed_main still orders the submission when one was requested",
  { sourceWork: null, job: { trigger_submission: true } },
  async (l) => {
    const out = await l.run();
    assertEquals(out.status, "skipped_unchanged");
    assert(out.seedOrderedAt && !Number.isNaN(Date.parse(out.seedOrderedAt)));
    assertEquals(out.resultSha, l.shas.T);
  }
);

gitTest(
  "untouched: seed_main proceeds when the target is on another handout",
  { sourceWork: null, targetAt: 2 },
  async (l) => {
    const out = await l.run();
    assertEquals(out.status, "completed");
    assertEquals(await l.target.treeOf(out.resultSha!), await l.source.treeOf(l.shas.S));
  }
);

gitTest("untouched: import_branch pushes nothing", { mode: "import_branch", sourceWork: null }, async (l) => {
  const before = await l.target.refs();
  assertEquals(await l.run(), { status: "skipped_unchanged", needsHandoutSync: false });
  assertEquals(await l.target.refs(), before);
});

gitTest(
  "untouched: without a base sha, the handout's own tree decides",
  { mode: "import_branch", sourceWork: null },
  async (l) => {
    l.input.source.provisioningBaseSha = null;
    assertEquals((await l.run()).status, "skipped_unchanged");
  }
);

gitTest(
  "untouched: unknown provenance is never skipped, and neither is a revert back to the handout",
  { sourceWork: null },
  async (l) => {
    l.input.source.provisioningBaseSha = null;
    l.forgetSourceHandout();
    assertEquals((await l.run()).status, "completed");
  }
);

gitTest("untouched: commits that end at the handout's files are still work", { sourceWork: WORK }, async (l) => {
  l.job.source_sha = await l.source.commitOn("trunk", V1, { message: "revert\n" });
  const out = await l.run();
  assertEquals(out.status, "completed");
  assertEquals((await l.parents(out.resultSha!))[1], l.job.source_sha);
});

// ---------------------------------------------------------------------------------------------
// seed_main
// ---------------------------------------------------------------------------------------------

gitTest("seed_main: a two-parent fast-forward with the source's files", { targetDefault: "master" }, async (l) => {
  const out = await l.run();
  const C = (await l.main())!;
  assertEquals(out.status, "completed");
  assertEquals(out.resultSha, C);
  assertEquals(await l.parents(C), [l.shas.T, l.shas.S]);
  assertEquals(await l.target.treeOf(C), await l.source.treeOf(l.shas.S));
  assertEquals(
    text(await l.target.git(["log", "-1", "--format=%an <%ae> %at|%cn <%ce> %ct", C])),
    "Pawtograder <noreply@pawtograder.com> 1796120430|Pawtograder <noreply@pawtograder.com> 1796120430"
  );
  assertEquals(
    await l.message(C),
    `Start from ${SOURCE} [skip ci]\n\nPawtograder-Transition-Id: 9\nPawtograder-Seed-Job-Id: 77\n` +
      `Pawtograder-Source-Repo: ${SOURCE}\nPawtograder-Source-Sha: ${l.shas.S}`
  );
  // A new target needs no backup, and the plan is saved before the check that precedes the push.
  assertEquals(l.job.backup_branch, null);
  assertEquals(l.job.target_branch, "master");
  assertEquals(l.events, ["plan", "confirm", "collaborators", "push", "metadata"]);
  assertEquals(l.job.planned_result_sha, C);
  assertEquals(l.job.expected_target_sha, l.shas.T);
  assert(l.job.source_sha && (l.job as unknown as SeedPlan).seed_ordered_at);
});

gitTest("seed_main: behind the latest handout, the target is left wanting a sync", {}, async (l) => {
  const out = await l.run();
  assertEquals(l.metadata, [{ syncedRepoSha: out.resultSha!, handoutSha: l.h[1], desiredHandoutSha: null }]);
  assertEquals(out.needsHandoutSync, true);
});

gitTest(
  "seed_main: on the latest handout, no sync is needed",
  { sourceAt: 2, sourceWork: { ...V2, a: "1" } },
  async (l) => {
    const out = await l.run();
    assertEquals(l.metadata, [{ syncedRepoSha: out.resultSha!, handoutSha: l.h[2], desiredHandoutSha: l.h[2] }]);
    assertEquals(out.needsHandoutSync, false);
  }
);

gitTest("seed_main: an unknown handout clears the old provenance", {}, async (l) => {
  l.forgetSourceHandout();
  const out = await l.run();
  assertEquals(l.metadata, [{ syncedRepoSha: out.resultSha!, handoutSha: null, desiredHandoutSha: null }]);
  assertEquals(out.needsHandoutSync, true);
});

gitTest("seed_main: losing the lease before the metadata write is retryable", {}, async (l) => {
  l.leaseHeld = false;
  const e = await assertRejects(() => l.run(), GitSyncError, "lease");
  assertEquals(e.retryable, true);
  l.leaseHeld = true;
  assertEquals((await l.run()).status, "completed");
  assertEquals(l.metadata.length, 1);
});

gitTest(
  "seed_main: a new target the student already pushed to has diverged",
  { targetWork: { ...V1, x: "1" } },
  async (l) => {
    const out = await l.run();
    assertEquals(out.status, "target_diverged");
    assertEquals(l.events, []);
    assertEquals(await l.main(), l.shas.T);
  }
);

gitTest("seed_main: a head other than the previewed one has diverged", { targetWork: { ...V1, x: "1" } }, async (l) => {
  l.job.expected_target_sha = l.shas.targetBase;
  assertEquals((await l.run()).status, "target_diverged");
});

gitTest(
  "seed_main: a solo repo with work is backed up first",
  { targetWork: { ...V1, "solo.py": "1\n" } },
  async (l) => {
    l.job.expected_target_sha = l.shas.T;
    const out = await l.run();
    assertEquals(out.status, "completed");
    assertEquals(l.events, ["plan", "confirm", "collaborators", "backup", "push", "metadata"]);
    assertEquals(await l.target.ref(`refs/heads/archive/pre-split-job-${JOB_ID}`), l.shas.T);
    assertEquals(await l.parents(out.resultSha!), [l.shas.T, l.shas.S]);
    assertEquals((await l.target.lsTree(out.resultSha!))["solo.py"], undefined);
  }
);

gitTest(
  "seed_main: a backup branch that points elsewhere stops the seed",
  { targetWork: { ...V1, x: "1" } },
  async (l) => {
    l.job.expected_target_sha = l.shas.T;
    await l.target.setRef(`refs/heads/archive/pre-split-job-${JOB_ID}`, l.shas.targetBase);
    const out = await l.run();
    assertEquals(out.status, "target_diverged");
    assertStringIncludes(out.error!, "backup branch");
    assertEquals(await l.main(), l.shas.T);
  }
);

gitTest(
  "seed_main: failed collaborator confirmation pushes nothing, backup included",
  { targetWork: { ...V1, x: "1" } },
  async (l) => {
    l.job.expected_target_sha = l.shas.T;
    const before = await l.target.refs();
    l.confirm = () => Promise.reject(new Error("staff team lookup failed"));
    await assertRejects(() => l.run(), Error, "staff team lookup failed");
    assertEquals(await l.target.refs(), before);
  }
);

for (const mode of ["seed_main", "import_branch"] as const) {
  for (const missing of [null, ""]) {
    gitTest(`${mode}: a job with ${JSON.stringify(missing)} as its source sha is refused`, { mode }, async (l) => {
      l.job.source_sha = missing;
      const before = await l.target.refs();
      const e = await assertRejects(() => l.run(), InvalidSyncInputError, "source_sha");
      assertEquals(isFatalSeedError(e), true);
      assertEquals([l.events, l.job.planned_result_sha, await l.target.refs()], [[], null, before]);
    });
  }
}

gitTest("a source sha that only the target has is not the source's", { fork: true, targetAt: 2 }, async (l) => {
  // H2 is in the target's history. The source, which is on H1, can't serve it.
  l.job.source_sha = l.h[2];
  const before = await l.target.refs();
  await assertRejects(() => l.run(), GitSyncError);
  assertEquals([l.events, await l.target.refs()], [[], before]);
});

gitTest(
  "a starting commit that only the target has doesn't prove the source untouched",
  { fork: true, mode: "import_branch", targetAt: 2 },
  async (l) => {
    // Same files as the target's base, but recorded for the source by mistake.
    l.job.source_sha = await l.source.commitOn("trunk", V2, { message: "student\n" });
    l.input.source.provisioningBaseSha = l.h[2];
    assertEquals((await l.run()).status !== "skipped_unchanged", true);
  }
);

gitTest("seed_main: no approved commit and no starting commit is a divergence", {}, async (l) => {
  l.input.target.provisioningBaseSha = null;
  const before = await l.target.refs();
  const out = await l.run();
  assertEquals(out.status, "target_diverged");
  assertStringIncludes(out.error!, "neither");
  assertEquals([l.events, l.job.planned_result_sha, await l.target.refs()], [[], null, before]);
});

gitTest("seed_main: an approved commit is enough without a starting commit", {}, async (l) => {
  l.input.target.provisioningBaseSha = null;
  l.job.expected_target_sha = l.shas.T;
  assertEquals((await l.run()).status, "completed");
});

for (const mode of ["seed_main", "import_branch"] as const) {
  gitTest(
    `${mode}: recipients that changed cancel the job, and nothing of the source is pushed`,
    { mode },
    async (l) => {
      const before = await l.target.refs();
      const changed = () => Promise.reject(new SeedRecipientsChangedError());
      // Seen while the collaborators are checked, and only right before the push.
      for (const [confirm, recipients] of [
        [changed, () => Promise.resolve()],
        [() => Promise.resolve(), changed]
      ]) {
        Object.assign(l, { confirm, recipients });
        const out = await l.run();
        assertEquals(out, { status: "cancelled", error: "target_membership_changed", needsHandoutSync: false });
        assertEquals(await l.target.refs(), before);
      }
    }
  );

  gitTest(`${mode}: a lost lease stops the push, and one lost during it is not a success`, { mode }, async (l) => {
    const before = await l.target.refs();
    l.assertHeld = () => {
      throw new Error("lease lost");
    };
    await assertRejects(() => l.run(), Error, "lease lost");
    assertEquals(await l.target.refs(), before);
    let checks = 0;
    l.assertHeld = () => {
      if (++checks === 2) throw new Error("lease lost");
    };
    await assertRejects(() => l.run(), Error, "lease lost");
    assertEquals([l.events.includes("push"), l.metadata], [false, []]);
    // The next attempt finds its own commit.
    l.assertHeld = () => {};
    assertEquals((await l.run()).status, "completed");
  });
}

for (const mode of ["seed_main", "import_branch"] as const) {
  gitTest(`${mode}: a default branch renamed after the plan is a divergence`, { mode }, async (l) => {
    await l.crash("plan");
    await l.target.git(["branch", "-m", "main", "trunk"]);
    await l.target.git(["symbolic-ref", "HEAD", "refs/heads/trunk"]);
    const before = await l.target.refs();
    const out = await l.run();
    assertEquals(out.status, "target_diverged");
    assertStringIncludes(out.error!, "from main to trunk");
    assertEquals([l.events, await l.target.refs()], [[], before]);
  });
}

gitTest("seed_main: an empty target is retried", {}, async (l) => {
  await l.target.deleteRef("refs/heads/main");
  const e = await assertRejects(() => l.run(), GitSyncError, "no default branch");
  assertEquals(isFatalSeedError(e), false);
});

// Fork mode

gitTest("fork: an untouched target gets one parent", { fork: true }, async (l) => {
  const out = await l.run();
  assertEquals(await l.parents(out.resultSha!), [l.shas.S]);
  assertEquals(l.job.backup_branch, null);
});

gitTest(
  "fork: a newer handout in the target is merged into the source's files",
  { fork: true, targetAt: 2 },
  async (l) => {
    const out = await l.run();
    assertEquals(out.status, "completed");
    assertEquals(await l.parents(out.resultSha!), [l.h[2], l.shas.S]);
    assertEquals(await l.target.show(out.resultSha!, "main.py"), lines([1, "handout fix"], [12, "student work"]));
    assertEquals(await l.target.show(out.resultSha!, "README.md"), "v2\n");
    assertEquals(l.job.effective_handout_sha, l.h[2]);
    assertEquals(l.metadata, [{ syncedRepoSha: out.resultSha!, handoutSha: l.h[2], desiredHandoutSha: l.h[2] }]);
    assertEquals(out.needsHandoutSync, false);
  }
);

gitTest("fork: a handout conflict fails closed", { fork: true, targetAt: 2, sourceWork: CLASHING }, async (l) => {
  const out = await l.run();
  assertEquals(out.status, "handout_conflict");
  assertEquals(l.events, []);
  assertEquals(l.job.planned_result_sha, null);
});

gitTest(
  "fork: an unknown handout on a target the source doesn't contain fails closed",
  { fork: true, targetAt: 2 },
  async (l) => {
    l.input.target.verifiedHandoutSha = null;
    l.input.target.provisioningHandoutSha = null;
    assertEquals((await l.run()).status, "handout_conflict");
  }
);

gitTest(
  "fork: a source on the newer handout keeps its files",
  { fork: true, sourceAt: 2, sourceWork: { ...V2, a: "1" }, targetWork: { ...V1, solo: "1" } },
  async (l) => {
    l.job.expected_target_sha = l.shas.T;
    const out = await l.run();
    assertEquals(await l.target.treeOf(out.resultSha!), await l.source.treeOf(l.shas.S));
    assertEquals(l.metadata[0].handoutSha, l.h[2]);
  }
);

// Crash recovery

for (const step of ["plan", "backup", "push", "metadata"] as const) {
  gitTest(
    `crash after ${step}: the retry converges on the planned commit`,
    { targetWork: { ...V1, x: "1" } },
    async (l) => {
      l.job.expected_target_sha = l.shas.T;
      await l.crash(step);
      const planned = l.job.planned_result_sha!;
      const out = await l.run();
      assertEquals([out.status, out.resultSha, await l.main()], ["completed", planned, planned]);
      assertEquals(await l.target.ref(`refs/heads/archive/pre-split-job-${JOB_ID}`), l.shas.T);
      assertEquals(l.metadata.length, 1, "the metadata is written exactly once");
      assertEquals(l.events.includes("push"), step === "plan" || step === "backup");
      assertEquals(out.needsHandoutSync, true);
    }
  );
}

gitTest("crash after push: student commits on top are kept", {}, async (l) => {
  await l.crash("push");
  const top = await l.target.commitOn("main", { ...WORK, later: "1" });
  const out = await l.run();
  assertEquals([out.status, out.resultSha], ["completed", l.job.planned_result_sha]);
  assertEquals(await l.main(), top);
  assertEquals(l.metadata.length, 1);
});

gitTest("crash after metadata: a handout sync that ran since is not undone", {}, async (l) => {
  await l.crash("metadata");
  l.input.target.syncedRepoSha = await l.target.commitOn("main", { ...WORK, "README.md": "v2\n" });
  assertEquals((await l.run()).status, "completed");
  assertEquals(l.metadata.length, 1);
});

gitTest("crash after plan: a student push since then is a divergence, never a new plan", {}, async (l) => {
  await l.crash("plan");
  const planned = l.job.planned_result_sha;
  const pushed = await l.target.commitOn("main", { ...V1, x: "1" });
  assertEquals((await l.run()).status, "target_diverged");
  assertEquals(await l.main(), pushed);
  assertEquals(l.job.planned_result_sha, planned);
});

gitTest("crash after plan: a merged fork tree is rebuilt", { fork: true, targetAt: 2 }, async (l) => {
  await l.crash("plan");
  const out = await l.run();
  assertEquals([out.status, await l.main()], ["completed", l.job.planned_result_sha]);
});

gitTest("a plan that can't be rebuilt fails without pushing", {}, async (l) => {
  await l.crash("plan");
  l.job.created_at = "2026-12-02T00:00:00Z";
  const out = await l.run();
  assertEquals(out.status, "failed");
  assertStringIncludes(out.error!, "could not be rebuilt");
  assertEquals(await l.main(), l.shas.T);
  assertEquals(l.events, ["find_prs"]);
});

gitTest("a plan saved by another attempt is retried, not overwritten", {}, async (l) => {
  const other = { ...l.job };
  const racing = seedRepo(
    { ...l.input, job: other },
    {
      credentialsFor: () => Promise.resolve({}),
      persistPlan: () => Promise.resolve(false),
      confirmCollaborators: () => Promise.reject(new Error("unreachable")),
      confirmRecipients: () => Promise.reject(new Error("unreachable")),
      getPullRequest: () => Promise.reject(new Error("unreachable")),
      findPullRequests: () => Promise.resolve([]),
      openPullRequest: () => Promise.reject(new Error("unreachable")),
      updateMetadata: () => Promise.reject(new Error("unreachable"))
    },
    { jobsDir: l.fx.jobsDir, remote: l.fx.remote(), gitLog: () => {} }
  );
  assertEquals((await assertRejects(() => racing, GitSyncError, "another attempt")).retryable, true);
});

// Protected branches

for (const code of ["GH006", "GH013"] as const) {
  gitTest(`protected: ${code} opens a pull request`, {}, async (l) => {
    await l.protect(code);
    const out = await l.run();
    assertEquals(out, {
      status: "pr_opened",
      pullRequest: { number: 5, url: "https://x/5" },
      needsHandoutSync: false
    });
    assertEquals(l.opened, [{ head: `import/split-job-${JOB_ID}`, base: "main" }]);
    assertEquals(await l.target.ref(`refs/heads/import/split-job-${JOB_ID}`), l.job.planned_result_sha);
    assertEquals(l.metadata, []);
    // Looked for before opening.
    assertEquals(l.events, ["plan", "confirm", "collaborators", "find_prs", "pr_branch"]);
  });
}

gitTest("protected: a retry finds the open pull request", {}, async (l) => {
  await l.protect();
  await l.run();
  assertEquals((await l.run()).status, "pr_opened");
  assertEquals(l.opened.length, 1);
});

gitTest("protected: a crash before the pull request opens reuses the branch", {}, async (l) => {
  await l.protect();
  await l.crash("pr_branch");
  assertEquals((await l.run()).status, "pr_opened");
  assertEquals(l.opened.length, 1);
});

gitTest("protected: someone else's import/split-job branch is not overwritten", {}, async (l) => {
  await l.protect();
  await l.target.setRef(`refs/heads/import/split-job-${JOB_ID}`, l.shas.T);
  assertEquals((await l.run()).status, "target_diverged");
  assertEquals(l.opened, []);
});

for (const squash of [false, true]) {
  gitTest(`protected: a ${squash ? "squash-" : ""}merged pull request completes the job`, {}, async (l) => {
    await l.protect();
    await l.run();
    const merge = await l.target.commit(WORK, { parents: squash ? [l.shas.T] : [l.shas.T, l.job.planned_result_sha!] });
    await l.target.setRef("refs/heads/main", merge);
    l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
    const out = await l.run();
    assertEquals([out.status, out.resultSha, out.pullRequest?.number], ["completed", merge, 5]);
    assertEquals(l.metadata[0].syncedRepoSha, merge);
    assertEquals(l.opened.length, 1);
  });
}

gitTest("protected: a recorded pull request is the one that counts", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_number = 5;
  l.events = [];
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  await l.target.setRef("refs/heads/main", merge);
  const recorded: SeedPullRequest = { ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge };
  // A search would prefer the newer one.
  l.prs = [{ ...recorded, number: 6, mergeCommitSha: l.shas.T }, recorded];
  const out = await l.run();
  assertEquals([out.status, out.resultSha, out.pullRequest?.number], ["completed", merge, 5]);
  assertEquals([l.readPrs, l.events.includes("find_prs")], [[5], false]);
});

gitTest("protected: a recorded pull request that merges into another branch now is a divergence", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_number = 5;
  l.prs = [{ ...l.prs[0], base: "dev" }];
  assertEquals((await l.run()).status, "target_diverged");
  assertEquals(l.metadata, []);
});

for (const [what, change] of [
  ["a fork", { headRepoFullName: "org/fork" }],
  ["a repository that is gone", { headRepoFullName: null }],
  ["another branch", { headRef: "feature" }]
] as [string, Partial<SeedPullRequest>][]) {
  gitTest(`protected: a recorded pull request from ${what} is a divergence, merged or not`, {}, async (l) => {
    await l.protect();
    await l.run();
    l.job.pr_number = 5;
    const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
    await l.target.setRef("refs/heads/main", merge);
    for (const state of [{}, { state: "closed" as const, merged: true, mergeCommitSha: merge }]) {
      l.prs = [{ ...l.prs[0], ...state, ...change }];
      assertEquals((await l.run()).status, "target_diverged");
    }
    assertEquals(l.metadata, []);
  });
}

gitTest("protected: the target's name is matched in any case", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_number = 5;
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  await l.target.setRef("refs/heads/main", merge);
  const headRepoFullName = TARGET.toUpperCase();
  l.prs = [{ ...l.prs[0], headRepoFullName, state: "closed", merged: true, mergeCommitSha: merge }];
  assertEquals((await l.run()).status, "completed");
});

gitTest("protected: a default branch reset after the merge is a divergence, not a completed seed", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_number = 5;
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  // Still fetchable, as on GitHub, but the branch is back where it was.
  await l.target.setRef("refs/pull/5/merge", merge);
  await l.target.setRef("refs/heads/main", merge);
  await l.target.setRef("refs/heads/main", l.shas.T);
  l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
  const out = await l.run();
  assertEquals([out.status, out.pullRequest?.number, out.needsHandoutSync], ["target_diverged", 5, false]);
  assertStringIncludes(out.error!, `the merge ${merge} of pull request 5 is not on main`);
  assertEquals(l.metadata, []);
});

gitTest("protected: a default branch reset while the job recovers is a divergence", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_number = 5;
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  await l.target.setRef("refs/pull/5/merge", merge);
  // The head read at the start still holds the merge.
  await l.target.setRef("refs/heads/main", merge);
  l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
  l.onReadPr = () => l.target.setRef("refs/heads/main", l.shas.T);
  const out = await l.run();
  assertEquals([out.status, out.pullRequest?.number], ["target_diverged", 5]);
  assertStringIncludes(out.error!, `is not on main at ${l.shas.T}`);
  assertEquals(l.metadata, []);
});

gitTest("protected: a merge that lands after the head was read completes the job", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_number = 5;
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
  l.onReadPr = () => l.target.setRef("refs/heads/main", merge);
  assertEquals((await l.run()).status, "completed");
  assertEquals(l.metadata[0].syncedRepoSha, merge);
});

for (const [what, merged] of [
  ["the merge", true],
  ["the planned commit, without a pull request,", false]
] as const) {
  gitTest(`protected: ${what} that is on main only through a second parent is a divergence`, {}, async (l) => {
    await l.protect();
    await l.run();
    const planned = l.job.planned_result_sha!;
    const merge = await l.target.commit(WORK, { parents: [l.shas.T, planned] });
    // main was reset to before the merge, and a later commit brought the old line back in from the side.
    const other = await l.target.commit(V1, { parents: [l.shas.T], message: "after the reset\n" });
    const side = await l.target.commit(V1, { parents: [other, merged ? merge : planned], message: "bring back\n" });
    await l.target.setRef("refs/heads/main", side);
    if (merged) {
      l.job.pr_number = 5;
      l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
    } else {
      l.prs = [];
    }
    const out = await l.run();
    assertEquals([out.status, out.resultSha, l.metadata], ["target_diverged", undefined, []]);
  });
}

for (const [label, state, status] of [
  ["open", {}, "pr_opened"],
  ["closed", { state: "closed" as const }, "failed"]
] as const) {
  for (const recorded of [true, false]) {
    gitTest(
      `protected: ${recorded ? "a recorded" : "an unrecorded"} pull request that is ${label} decides, wherever its commit is`,
      {},
      async (l) => {
        await l.protect();
        await l.run();
        const planned = l.job.planned_result_sha!;
        l.job.pr_number = recorded ? 5 : null;
        l.prs = [{ ...l.prs[0], ...state }];
        for (const parents of [[l.shas.T, planned], [planned]]) {
          await l.target.setRef("refs/heads/main", await l.target.commit(WORK, { parents }));
          const out = await l.run();
          assertEquals([out.status, l.metadata], [status, []]);
        }
      }
    );
  }
}

gitTest("protected: a pull request edited before its merge is reported, not completed", {}, async (l) => {
  await l.protect();
  await l.run();
  const merge = await l.target.commit({ ...WORK, extra: "1" }, { parents: [l.shas.T, l.job.planned_result_sha!] });
  await l.target.setRef("refs/heads/main", merge);
  l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
  assertEquals((await l.run()).status, "pr_merged_modified");
  assertEquals(l.metadata, []);
});

gitTest("protected: a pull request closed without merging fails the job", {}, async (l) => {
  await l.protect();
  await l.run();
  l.prs = [{ ...l.prs[0], state: "closed", merged: false, mergeCommitSha: null }];
  const out = await l.run();
  assertEquals([out.status, out.error], ["failed", "Seed PR closed without merging"]);
  assertEquals(l.opened.length, 1);
});

gitTest("protected: an instructor's retry of a closed pull request opens another", {}, async (l) => {
  await l.protect();
  await l.run();
  l.prs = [{ ...l.prs[0], state: "closed" }];
  assertEquals((await l.run()).status, "failed");
  // What retry_repository_seed_job does.
  Object.assign(l.job, { pr_number: null, pr_closed_numbers: [5] });
  const out = await l.run();
  assertEquals([out.status, out.pullRequest?.number, l.opened.length], ["pr_opened", 6, 2]);
  // Once it is recorded, or if that was lost, the next attempt finds the new one.
  assertEquals((await l.run()).pullRequest?.number, 6);
  l.job.pr_number = 6;
  assertEquals([(await l.run()).status, l.opened.length], ["pr_opened", 2]);
  // Closing that one is a decision of its own.
  l.prs = l.prs.map((pr) => ({ ...pr, state: "closed" }));
  assertEquals((await l.run()).status, "failed");
  assertEquals(l.opened.length, 2);
});

gitTest("protected: a pull request that was reopened or merged after all still counts", {}, async (l) => {
  await l.protect();
  await l.run();
  l.job.pr_closed_numbers = [5];
  assertEquals([(await l.run()).pullRequest?.number, l.opened.length], [5, 1]);
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  await l.target.setRef("refs/heads/main", merge);
  l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
  const out = await l.run();
  assertEquals([out.status, out.resultSha, l.opened.length], ["completed", merge, 1]);
});

gitTest("protected: Forgejo has no pull request fallback", { job: { git_provider: "forgejo" } }, async (l) => {
  await l.protect();
  assertEquals((await l.run()).status, "failed");
  assertEquals(l.opened, []);
  assertEquals(l.events.includes("find_prs"), false);
});

// ---------------------------------------------------------------------------------------------
// import_branch
// ---------------------------------------------------------------------------------------------

const IMPORT = { mode: "import_branch" as const };
const BRANCH = "refs/heads/import/team-u-nion";

/** Merges the import branch into the target's head as an instructor would, and returns its files. */
async function mergeInto(l: Lab, branch: string): Promise<Record<string, string>> {
  const r = await l.target.git(["merge-tree", "--write-tree", "refs/heads/main", branch], { allowFail: true });
  assertEquals(r.code, 0, "the import merges cleanly");
  return await l.target.lsTree(text(r));
}

gitTest(
  "import: the same handout is parented on the handout-only base",
  { ...IMPORT, targetWork: { ...V1, "mine.py": "1\n" } },
  async (l) => {
    // synced_repo_sha includes the target student's commit, so building on it would delete mine.py.
    l.input.target.syncedRepoSha = l.shas.T;
    const out = await l.run();
    assertEquals(
      [out.status, out.targetBranch, l.job.target_branch],
      ["completed", "import/team-u-nion", "import/team-u-nion"]
    );
    const C = (await l.target.ref(BRANCH))!;
    assertEquals(await l.parents(C), [l.shas.targetBase, l.shas.S]);
    assertEquals((await l.message(C)).includes("[skip ci]"), false);
    assertEquals(await l.main(), l.shas.T, "the default branch is untouched");
    const merged = await mergeInto(l, BRANCH);
    assert(merged["mine.py"] && merged["answer.py"]);
    assertEquals(l.metadata, []);
    assertEquals(out.needsHandoutSync, false);
  }
);

gitTest(
  "import: the source is on the handout the target has since synced to",
  { ...IMPORT, sourceAt: 2, sourceWork: { ...V2, "answer.py": "42\n" }, targetWork: { ...V2, "mine.py": "1\n" } },
  async (l) => {
    l.input.target.verifiedHandoutSha = l.h[2];
    assertEquals((await l.run()).status, "completed");
    assertEquals(await l.parents((await l.target.ref(BRANCH))!), [l.shas.targetBase, l.shas.S]);
    const merged = await mergeInto(l, BRANCH);
    assert(merged["mine.py"] && merged["answer.py"]);
  }
);

gitTest("import: an older source gets the target's newer handout merged in", { ...IMPORT, targetAt: 2 }, async (l) => {
  assertEquals((await l.run()).status, "completed");
  const C = (await l.target.ref(BRANCH))!;
  assertEquals(await l.parents(C), [l.shas.targetBase, l.shas.S]);
  assertEquals(await l.target.show(C, "main.py"), lines([1, "handout fix"], [12, "student work"]));
  assertEquals(l.job.effective_handout_sha, l.h[2]);
});

gitTest(
  "import: an older source that conflicts fails closed",
  { ...IMPORT, targetAt: 2, sourceWork: CLASHING },
  async (l) => {
    assertEquals((await l.run()).status, "handout_conflict");
    assertEquals(await l.target.ref(BRANCH), null);
  }
);

gitTest(
  "import: a source on a newer handout fails closed",
  { ...IMPORT, sourceAt: 2, sourceWork: { ...V2, a: "1" } },
  async (l) => {
    const out = await l.run();
    assertEquals(out.status, "handout_conflict");
    assertStringIncludes(out.error!, "sync the target");
  }
);

gitTest("import: shared fork history pushes the source commit itself", { ...IMPORT, fork: true }, async (l) => {
  assertEquals((await l.run()).status, "completed");
  assertEquals(await l.target.ref(BRANCH), l.shas.S);
});

gitTest("import: work already in the target is skipped", { ...IMPORT, fork: true }, async (l) => {
  await l.target.git(["fetch", "-q", l.source.gitDir, `${l.shas.S}:refs/heads/main`]);
  assertEquals((await l.run()).status, "skipped_unchanged");
});

for (const [label, clear] of [
  ["base commit", (l: Lab) => (l.input.target.provisioningBaseSha = null)],
  [
    "original handout",
    (l: Lab) => ((l.input.target.provisioningHandoutSha = null), (l.input.target.verifiedHandoutSha = null))
  ],
  ["source handout", (l: Lab) => l.forgetSourceHandout()]
] as const) {
  gitTest(`import: an unknown ${label} fails closed, even with synced_repo_sha set`, IMPORT, async (l) => {
    clear(l);
    assertEquals((await l.run()).status, "handout_conflict");
    assertEquals(await l.target.ref(BRANCH), null);
  });
}

gitTest("import: a base commit no longer in the target's history is not trusted", IMPORT, async (l) => {
  const rewritten = await l.target.commit({ ...V1, x: "1" }, { message: "rewritten\n" });
  await l.target.setRef("refs/heads/main", rewritten);
  assertEquals((await l.run()).status, "handout_conflict");
});

gitTest("import: an unverified target of one commit with the same files is accepted", IMPORT, async (l) => {
  const only = await l.target.commit(WORK, { message: "only\n" });
  await l.target.setRef("refs/heads/main", only);
  l.input.target.provisioningBaseSha = null;
  assertEquals((await l.run()).status, "completed");
  assertEquals(await l.parents((await l.target.ref(BRANCH))!), [only, l.shas.S]);
});

gitTest(
  "import: orphan_branch pushes the source commit unparented",
  { ...IMPORT, job: { import_mode: "orphan_branch" } },
  async (l) => {
    l.input.target.provisioningBaseSha = null;
    l.forgetSourceHandout();
    assertEquals((await l.run()).status, "completed");
    assertEquals(await l.target.ref(BRANCH), l.shas.S);
  }
);

gitTest("import: a name another job took is disambiguated and saved", IMPORT, async (l) => {
  await l.target.setRef(BRANCH, l.shas.T);
  const out = await l.run();
  assertEquals([out.targetBranch, l.job.target_branch], ["import/team-u-nion-job-77", "import/team-u-nion-job-77"]);
  assertEquals(await l.target.ref(BRANCH), l.shas.T);
});

for (const step of ["plan", "push"] as const) {
  for (const targetAt of [1, 2] as const) {
    gitTest(`import: crash after ${step} on handout ${targetAt} converges`, { ...IMPORT, targetAt }, async (l) => {
      await l.crash(step);
      // The target may be synced between attempts. The saved plan doesn't depend on that.
      l.input.target.verifiedHandoutSha = l.h[2];
      const out = await l.run();
      assertEquals([out.status, await l.target.ref(BRANCH)], ["completed", l.job.planned_result_sha]);
      assertEquals(l.events.includes("push"), step === "plan");
    });
  }
}

gitTest("import: crash after push, then merged and the branch deleted", IMPORT, async (l) => {
  await l.crash("push");
  const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
  await l.target.setRef("refs/heads/main", merge);
  await l.target.deleteRef(BRANCH);
  assertEquals((await l.run()).status, "completed");
  assertEquals(await l.target.ref(BRANCH), null);
});

gitTest("import: a target that moved after the publish is not imported into", IMPORT, async (l) => {
  const approved = l.shas.T;
  l.job.expected_target_sha = approved;
  await l.target.commitOn("main", { ...V1, "mine.py": "1\n" }, { message: "pushed since\n" });
  const before = await l.target.refs();
  const out = await l.run();
  assertEquals(out.status, "target_diverged");
  assertStringIncludes(out.error!, approved);
  assertEquals([l.job.expected_target_sha, l.job.planned_result_sha], [approved, null]);
  assertEquals([l.events, await l.target.refs()], [[], before]);
});

gitTest("import: the approved commit stays once the import is planned", IMPORT, async (l) => {
  const approved = l.shas.T;
  l.job.expected_target_sha = approved;
  await l.crash("plan");
  // Planned for the approved commit. An import replaces nothing, so what is pushed from here on doesn't stop it.
  await l.target.commitOn("main", { ...V1, "mine.py": "1\n" }, { message: "pushed since\n" });
  assertEquals([(await l.run()).status, l.job.expected_target_sha], ["completed", approved]);
});

gitTest("import: a planned branch someone else moved is left alone", IMPORT, async (l) => {
  await l.crash("plan");
  await l.target.setRef(BRANCH, l.shas.T);
  assertEquals((await l.run()).status, "target_diverged");
  assertEquals(await l.target.ref(BRANCH), l.shas.T);
});

// ---------------------------------------------------------------------------------------------
// The handout under the approved commit (ADR 1 §3.1)
// ---------------------------------------------------------------------------------------------

const UNKNOWN = { job: { source_handout_sha: null } };

/** The source syncs to H2 on top of the student's commit, and the student goes on. */
async function syncSource(l: Lab) {
  const synced = await l.source.commitOn(
    "trunk",
    { ...WORK, "main.py": lines([1, "handout fix"], [12, "student work"]), "README.md": "v2\n" },
    { message: "sync\n" }
  );
  Object.assign(l.input.source, { syncedRepoSha: synced, verifiedHandoutSha: l.h[2] });
  const later = await l.source.commitOn(
    "trunk",
    { ...WORK, "main.py": lines([1, "handout fix"], [12, "student work"]), "README.md": "v2\n", "later.py": "1\n" },
    { message: "later\n" }
  );
  return { synced, later };
}

for (const targetAt of [1, 2] as const) {
  gitTest(
    `provenance: student commits on the starting commit are on its handout, and import onto handout ${targetAt}`,
    { ...IMPORT, ...UNKNOWN, targetAt, targetWork: { ...(targetAt === 1 ? V1 : V2), "mine.py": "1\n" } },
    async (l) => {
      const out = await l.run();
      assertEquals([out.status, l.job.source_handout_sha], ["completed", l.h[1]], out.error);
      assertEquals(l.job.effective_handout_sha, l.h[targetAt]);
      assertEquals(await l.parents((await l.target.ref(BRANCH))!), [l.shas.targetBase, l.shas.S]);
      const merged = await mergeInto(l, BRANCH);
      assert(merged["mine.py"] && merged["answer.py"]);
      const C = (await l.target.ref(BRANCH))!;
      const main = targetAt === 1 ? lines([12, "student work"]) : lines([1, "handout fix"], [12, "student work"]);
      assertEquals(await l.target.show(C, "main.py"), main);
    }
  );
}

gitTest("provenance: a repository that was never synced counts from its starting commit", UNKNOWN, async (l) => {
  l.input.source.syncedRepoSha = null;
  assertEquals([(await l.run()).status, l.job.source_handout_sha], ["completed", l.h[1]]);
  assertEquals(l.metadata[0].handoutSha, l.h[1]);
});

gitTest(
  "provenance: a fork split merges the target's newer handout in",
  { ...UNKNOWN, fork: true, targetAt: 2 },
  async (l) => {
    assertEquals((await l.run()).status, "completed");
    assertEquals([l.job.source_handout_sha, l.job.effective_handout_sha], [l.h[1], l.h[2]]);
    assertEquals(await l.target.show((await l.main())!, "main.py"), lines([1, "handout fix"], [12, "student work"]));
  }
);

for (const which of ["synced", "later"] as const) {
  gitTest(`provenance: after a sync, the ${which} commit is on the new handout`, UNKNOWN, async (l) => {
    l.job.source_sha = (await syncSource(l))[which];
    assertEquals([(await l.run()).status, l.job.source_handout_sha], ["completed", l.h[2]]);
  });
}

gitTest("provenance: a commit from before the last sync has an unknown handout", UNKNOWN, async (l) => {
  await syncSource(l);
  assertEquals(l.job.source_sha, l.shas.S);
  const out = await l.run();
  assertEquals([out.status, l.job.source_handout_sha, l.job.effective_handout_sha], ["completed", null, null]);
  // Nothing newer than it is claims to be there, so the target is synced again.
  assertEquals([l.metadata[0].handoutSha, out.needsHandoutSync], [null, true]);
});

gitTest("provenance: so an import of it fails closed", { ...IMPORT, ...UNKNOWN }, async (l) => {
  await syncSource(l);
  assertEquals((await l.run()).status, "handout_conflict");
  assertEquals([await l.target.ref(BRANCH), l.job.source_handout_sha], [null, null]);
});

gitTest("provenance: the starting commit keeps its handout after a sync", { ...UNKNOWN, targetAt: 2 }, async (l) => {
  await syncSource(l);
  l.job.source_sha = l.shas.sourceBase;
  assertEquals([(await l.run()).status, l.job.source_handout_sha], ["completed", l.h[1]]);
});

gitTest("provenance: a repository without any is unknown", UNKNOWN, async (l) => {
  l.forgetSourceHandout();
  assertEquals([(await l.run()).status, l.job.source_handout_sha], ["completed", null]);
});

gitTest("provenance: a reference on another line of history says nothing about the commit", UNKNOWN, async (l) => {
  // The last sync went onto a branch beside the approved commit, which a later merge brought in next to it.
  const beside = await l.source.commit({ ...V2, "x.py": "1\n" }, { parents: [l.shas.sourceBase], message: "sync\n" });
  const work = await l.source.commit({ ...WORK, "y.py": "1\n" }, { parents: [l.shas.S], message: "work\n" });
  await l.source.setRef("refs/heads/beside", beside);
  await l.source.setRef("refs/heads/trunk", work);
  l.job.source_sha = work;
  Object.assign(l.input.source, { syncedRepoSha: beside, verifiedHandoutSha: l.h[2] });
  // Only the approved commit's history is fetched, so the reference is put into the worker's repository by hand. Being
  // there must not be enough.
  let isThere = false;
  l.beforeSource = async () => {
    for await (const { name } of Deno.readDir(l.fx.jobsDir)) {
      await l.source.git(["push", "-q", `${l.fx.jobsDir}/${name}`, `${beside}:refs/heads/beside`]);
      isThere = true;
    }
  };
  assertEquals([(await l.run()).status, l.job.source_handout_sha], ["completed", null]);
  assert(isThere);
});

gitTest(
  "provenance: an import retries from the unknown handout that was saved",
  { ...IMPORT, ...UNKNOWN },
  async (l) => {
    l.forgetSourceHandout();
    l.job.import_mode = "orphan_branch";
    await l.crash("plan");
    const planned = l.job.planned_result_sha;
    assertEquals([l.job.source_handout_sha, planned], [null, l.shas.S]);
    Object.assign(l.input.source, { syncedRepoSha: l.shas.S, verifiedHandoutSha: l.h[2] });
    const out = await l.run();
    assertEquals([out.status, out.resultSha, l.job.source_handout_sha], ["completed", planned, null]);
  }
);

gitTest(
  "provenance: an import retries from the handout that was derived and saved, whatever the source says by then",
  { ...IMPORT, ...UNKNOWN, targetAt: 2 },
  async (l) => {
    await l.crash("plan");
    const planned = l.job.planned_result_sha;
    assertEquals([l.job.source_handout_sha, l.job.effective_handout_sha], [l.h[1], l.h[2]]);
    // Derived again it would be H2, and then the handout's change would not be merged in.
    Object.assign(l.input.source, { syncedRepoSha: l.shas.S, verifiedHandoutSha: l.h[2] });
    const out = await l.run();
    assertEquals([out.status, out.resultSha, await l.target.ref(BRANCH)], ["completed", planned, planned]);
    assertEquals(l.job.source_handout_sha, l.h[1]);
  }
);

for (const known of [true, false]) {
  gitTest(
    `provenance: a fork synced to an unverified handout gets no files of ${known ? "a known" : "another unknown"} one`,
    { fork: true, ...(known ? {} : UNKNOWN) },
    async (l) => {
      // A sync that could not be verified clears verified_handout_sha. The target may hold newer handout changes, which
      // the source's files would revert. That both handouts are unknown doesn't make them the same.
      if (!known) l.forgetSourceHandout();
      const synced = await l.target.commitOn("main", V2, { message: "sync\n" });
      l.job.expected_target_sha = synced;
      Object.assign(l.input.target, { syncedRepoSha: synced, verifiedHandoutSha: null });
      assertEquals((await l.run()).status, "handout_conflict");
      assertEquals(await l.main(), synced);
      assertEquals([l.job.planned_result_sha, l.job.planned_tree_sha], [null, null]);
    }
  );
}

gitTest("provenance: the handout that was known at the publish is kept", {}, async (l) => {
  l.input.source.verifiedHandoutSha = l.h[2];
  await l.run();
  assertEquals(l.job.source_handout_sha, l.h[1]);
});

for (const known of [true, false]) {
  gitTest(
    `provenance: a retry rebuilds from the ${known ? "" : "un"}known handout that was saved`,
    { ...UNKNOWN, ...(known ? { fork: true, targetAt: 2 as const } : {}) },
    async (l) => {
      if (!known) l.forgetSourceHandout();
      await l.crash("plan");
      const saved = known ? l.h[1] : null;
      assertEquals(l.job.source_handout_sha, saved);
      // The source was synced since. Derived again, the handout would be another one.
      Object.assign(l.input.source, { syncedRepoSha: l.shas.S, verifiedHandoutSha: l.h[2] });
      const out = await l.run();
      assertEquals([out.status, out.resultSha], ["completed", l.job.planned_result_sha]);
      assertEquals([l.job.source_handout_sha, await l.main()], [saved, l.job.planned_result_sha]);
    }
  );
}

// ---------------------------------------------------------------------------------------------

Deno.test("import branch names are slugs, and never take the fallback's prefix", () => {
  assertEquals(importBranchFor("Alice_B.", 3, false), "import/alice-b");
  assertEquals(importBranchFor("group-Team #1!", 3, false), "import/group-team-1");
  assertEquals(importBranchFor("日本", 3, false), "import/source");
  assertEquals(importBranchFor("split-job-9", 3, false), "import/student-split-job-9");
  assertEquals(importBranchFor("x".repeat(300), 3, true), `import/${"x".repeat(80)}-job-3`);
  assertEquals(importBranchFor("../../etc", 3, true), "import/etc-job-3");
});

gitTest("invalid input is fatal", {}, async (l) => {
  l.job.source_sha = "HEAD";
  const e = await assertRejects(() => l.run(), InvalidSyncInputError);
  assertEquals(isFatalSeedError(e), true);
});

// ---------------------------------------------------------------------------------------------
// PR #1572 review regressions (High #4, High #5, Medium #14)
// ---------------------------------------------------------------------------------------------

gitTest("seed_main: a default branch switch during collaborator sync diverges before pushing", {}, async (l) => {
  l.confirm = async () => {
    await l.target.setRef("refs/heads/trunk", l.shas.T);
    await l.target.git(["symbolic-ref", "HEAD", "refs/heads/trunk"]);
  };
  const out = await l.run();
  assertEquals([out.status, out.resultSha, out.needsHandoutSync], ["target_diverged", undefined, false]);
  assertEquals(l.metadata, []);
  assertEquals(await l.target.ref("refs/heads/main"), l.shas.T, "old default branch was not pushed to");
  assertEquals(await l.target.ref("refs/heads/trunk"), l.shas.T, "new default branch was not pushed to");
});

gitTest("seed_main: a default branch switch right after push diverges without recording metadata", {}, async (l) => {
  l.onStep = async (step) => {
    if (step !== "push") return;
    await l.target.setRef("refs/heads/trunk", l.shas.T);
    await l.target.git(["symbolic-ref", "HEAD", "refs/heads/trunk"]);
  };
  const out = await l.run();
  assertEquals([out.status, out.resultSha, out.needsHandoutSync], ["target_diverged", undefined, false]);
  assertEquals(l.metadata, []);
});

gitTest("seed_main: a default branch reset right after push diverges without recording metadata", {}, async (l) => {
  l.onStep = async (step) => {
    if (step !== "push") return;
    await l.target.setRef("refs/heads/main", l.shas.T);
  };
  const out = await l.run();
  assertEquals([out.status, out.resultSha, out.needsHandoutSync], ["target_diverged", undefined, false]);
  assertEquals(l.metadata, []);
});

gitTest(
  "fork: a target fast-forwarded to a newer handout outside Pawtograder merges instead of reverting",
  { fork: true, sourceAt: 1, targetAt: 1 },
  async (l) => {
    // Both DB rows still record H1, while the target fork was fast-forwarded to H2 externally.
    await l.target.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/main`]);
    l.job.expected_target_sha = l.h[2];
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    assertEquals(await l.target.show(out.resultSha!, "README.md"), "v2\n");
    assertEquals(await l.target.show(out.resultSha!, "main.py"), lines([1, "handout fix"], [12, "student work"]));
    assertEquals(l.job.effective_handout_sha, l.h[2]);
    assertEquals(l.metadata, [{ syncedRepoSha: out.resultSha!, handoutSha: l.h[2], desiredHandoutSha: l.h[2] }]);
    assertEquals(out.needsHandoutSync, false);
  }
);

gitTest(
  "fork: a target fast-forwarded to a newer handout outside Pawtograder fails closed on conflict",
  { fork: true, sourceAt: 1, targetAt: 1, sourceWork: CLASHING },
  async (l) => {
    await l.target.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/main`]);
    l.job.expected_target_sha = l.h[2];
    const out = await l.run();
    assertEquals(out.status, "handout_conflict");
    assertEquals(await l.main(), l.h[2]);
    assertEquals(l.metadata, []);
  }
);

gitTest(
  "fork: a target with solo work on top of an outside handout update merges instead of reverting",
  { fork: true, sourceAt: 1, targetAt: 1 },
  async (l) => {
    await l.target.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/main`]);
    const solo = await l.target.commitOn("main", { ...V2, "solo.py": "1\n" }, { message: "solo\n" });
    l.job.expected_target_sha = solo;
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    assertEquals(await l.target.show(out.resultSha!, "README.md"), "v2\n");
    assertEquals(await l.target.show(out.resultSha!, "main.py"), lines([1, "handout fix"], [12, "student work"]));
    assertEquals(l.job.effective_handout_sha, l.h[2]);
  }
);

gitTest(
  "crash after push: retry succeeds without fetching the source repo when source is unavailable",
  {},
  async (l) => {
    await l.crash("push");
    const planned = l.job.planned_result_sha!;
    l.beforeSource = () => Promise.reject(new Error("source repository is unavailable"));
    const out = await l.run();
    assertEquals([out.status, out.resultSha, await l.main()], ["completed", planned, planned]);
    assertEquals(l.metadata.length, 1);
  }
);

gitTest(
  "protected: retry after PR merged succeeds without fetching the source repo when source is unavailable",
  {},
  async (l) => {
    await l.protect();
    await l.run();
    const merge = await l.target.commit(WORK, { parents: [l.shas.T, l.job.planned_result_sha!] });
    await l.target.setRef("refs/heads/main", merge);
    l.prs = [{ ...l.prs[0], state: "closed", merged: true, mergeCommitSha: merge }];
    l.beforeSource = () => Promise.reject(new Error("source repository is unavailable"));
    const out = await l.run();
    assertEquals([out.status, out.resultSha, out.pullRequest?.number], ["completed", merge, 5]);
    assertEquals(l.metadata[0].syncedRepoSha, merge);
  }
);

gitTest(
  "import: crash after push succeeds without fetching the source repo when source is unavailable",
  IMPORT,
  async (l) => {
    await l.crash("push");
    const planned = l.job.planned_result_sha!;
    l.beforeSource = () => Promise.reject(new Error("source repository is unavailable"));
    const out = await l.run();
    assertEquals([out.status, out.resultSha, await l.target.ref(BRANCH)], ["completed", planned, planned]);
  }
);

gitTest(
  "fork: stale metadata on both sides where H3 reverts H2 preserves H3 instead of restoring H2",
  { fork: true, sourceWork: null },
  async (l) => {
    const h3 = await l.handout.commitOn("main", V1, { message: "undo H2\n" });
    l.input.latestHandoutSha = h3;
    await l.source.git(["fetch", "-q", l.handout.gitDir, `${h3}:refs/heads/trunk`]);
    l.job.source_sha = await l.source.commitOn("trunk", WORK, { message: "on H3\n" });
    l.job.source_handout_sha = null;
    await l.target.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/main`]);
    l.job.expected_target_sha = await l.target.commitOn("main", { ...V2, "solo.py": "1\n" }, { message: "on H2\n" });
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    assertEquals(text(await l.target.git(["merge-base", out.resultSha!, h3])), h3);
    assertEquals(await l.target.show(out.resultSha!, "README.md"), "v1\n");
    assertEquals(l.job.source_handout_sha, h3);
    assertEquals(l.job.effective_handout_sha, h3);
  }
);

gitTest(
  "fork: stale metadata on both sides saves resolved base for crash-after-plan reconstruction",
  { fork: true, sourceWork: null },
  async (l) => {
    const h3 = await l.handout.commitOn(
      "main",
      { ...V2, "README.md": "v3\n", "main.py": lines([1, "handout fix v3"]) },
      { message: "H3\n" }
    );
    l.input.latestHandoutSha = h3;
    // Source advanced to H2 outside Pawtograder (DB still says H1), then added student work on line 12.
    await l.source.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/trunk`]);
    l.job.source_sha = await l.source.commitOn(
      "trunk",
      { ...V2, "main.py": lines([1, "handout fix"], [12, "student work"]), "answer.py": "42\n" },
      { message: "on H2\n" }
    );
    l.job.source_handout_sha = null;
    // Target advanced to H3 + solo commit outside Pawtograder (DB still says H1).
    await l.target.git(["fetch", "-q", l.handout.gitDir, `${h3}:refs/heads/main`]);
    l.job.expected_target_sha = await l.target.commitOn(
      "main",
      { ...V2, "README.md": "v3\n", "main.py": lines([1, "handout fix v3"]), "solo.py": "1\n" },
      { message: "on H3\n" }
    );
    await l.crash("plan");
    assertEquals(l.job.source_handout_sha, l.h[2]);
    assertEquals(l.job.effective_handout_sha, h3);
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    assertEquals(await l.target.show(out.resultSha!, "README.md"), "v3\n");
    assertEquals(await l.target.show(out.resultSha!, "main.py"), lines([1, "handout fix v3"], [12, "student work"]));
  }
);

gitTest(
  "fork: ambiguous handout history on the source stops with handout_conflict",
  { fork: true, sourceWork: null },
  async (l) => {
    // Two incomparable handout branches merged into the handout default branch, and both merged into source.
    const branchA = await l.handout.commit(
      { ...V1, "a.txt": "a\n" },
      { parents: [l.h[1]], message: "handout branch A\n" }
    );
    const branchB = await l.handout.commit(
      { ...V1, "b.txt": "b\n" },
      { parents: [l.h[1]], message: "handout branch B\n" }
    );
    const tip = await l.handout.commit(
      { ...V1, "a.txt": "a\n", "b.txt": "b\n" },
      { parents: [branchA, branchB], message: "merge A and B\n" }
    );
    await l.handout.setRef("refs/heads/main", tip);
    l.input.latestHandoutSha = tip;
    await l.source.git(["fetch", "-q", l.handout.gitDir, `${branchA}:refs/heads/ha`, `${branchB}:refs/heads/hb`]);
    l.job.source_sha = await l.source.commit(
      { ...V1, "a.txt": "a\n", "b.txt": "b\n", "answer.py": "42\n" },
      { parents: [branchA, branchB], message: "source merges both handout branches\n" }
    );
    await l.source.setRef("refs/heads/trunk", l.job.source_sha);
    l.job.source_handout_sha = null;
    l.job.expected_target_sha = await l.target.commitOn("main", { ...V1, "solo.py": "1\n" }, { message: "solo\n" });
    const out = await l.run();
    assertEquals(out.status, "handout_conflict");
    assertEquals(l.metadata, []);
  }
);

gitTest(
  "fork: ancestor fast path resolves actual source handout instead of persisting stale H1 provenance",
  { fork: true, sourceWork: null, targetAt: 1 },
  async (l) => {
    // Target stays at H1 (ancestor of source); source advanced to H2 + student work outside Pawtograder (DB still says H1).
    await l.source.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/trunk`]);
    l.job.source_sha = await l.source.commitOn(
      "trunk",
      { ...V2, "main.py": lines([1, "handout fix"], [12, "student work"]), "answer.py": "42\n" },
      { message: "on H2\n" }
    );
    l.job.source_handout_sha = null;
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    assertEquals(l.job.source_handout_sha, l.h[2]);
    assertEquals(l.job.effective_handout_sha, l.h[2]);
    assertEquals(l.metadata[0].handoutSha, l.h[2]);
  }
);

gitTest(
  "import: stale source metadata where source advanced to H2 and target is at H3 (reverting H2) preserves H3",
  { ...IMPORT, sourceWork: null },
  async (l) => {
    const h3 = await l.handout.commitOn("main", V1, { message: "undo H2\n" });
    l.input.latestHandoutSha = h3;
    // Source descends from H1 -> H2 + student work, while DB still records H1.
    await l.source.git(["fetch", "-q", l.handout.gitDir, `+${l.h[2]}:refs/heads/trunk`]);
    l.job.source_sha = await l.source.commitOn("trunk", { ...V2, "answer.py": "42\n" }, { message: "on H2\n" });
    l.job.source_handout_sha = null;
    l.input.source.provisioningBaseSha = l.h[1];
    l.input.source.provisioningHandoutSha = l.h[1];
    l.input.source.verifiedHandoutSha = l.h[1];
    l.input.source.syncedRepoSha = l.h[1];
    // Target was provisioned at H3 (non-fork separate commit with V1 files).
    const tBase = await l.target.commit(V1, { message: "target H3\n" });
    await l.target.setRef("refs/heads/main", tBase);
    l.input.target.provisioningBaseSha = tBase;
    l.input.target.provisioningHandoutSha = h3;
    l.input.target.verifiedHandoutSha = h3;
    l.job.expected_target_sha = tBase;
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    const C = (await l.target.ref(BRANCH))!;
    assertEquals(await l.target.show(C, "README.md"), "v1\n");
    assertEquals(l.job.source_handout_sha, l.h[2]);
    assertEquals(l.job.effective_handout_sha, h3);
  }
);

gitTest(
  "fork: verified H3 reverts H2 and current handout switched lines chooses H2 base and preserves v1",
  { fork: true, sourceWork: null },
  async (l) => {
    const h3 = await l.handout.commitOn("main", V1, { message: "undo H2\n" });
    await l.source.git(["fetch", "-q", l.handout.gitDir, `${l.h[2]}:refs/heads/trunk`]);
    l.job.source_sha = await l.source.commitOn("trunk", { ...V2, "answer.py": "42\n" }, { message: "on H2\n" });
    l.job.source_handout_sha = null;
    await l.target.git(["fetch", "-q", l.handout.gitDir, `${h3}:refs/heads/main`]);
    l.job.expected_target_sha = h3;
    Object.assign(l.input.target, { syncedRepoSha: h3, verifiedHandoutSha: h3 });
    await l.handout.setRef("refs/heads/main", l.h[1]);
    l.input.latestHandoutSha = await l.handout.commitOn(
      "main",
      { ...V1, "other.txt": "A\n" },
      { message: "new history, still v1\n" }
    );
    const out = await l.run();
    assertEquals(out.status, "completed", out.error);
    assertEquals(text(await l.target.git(["merge-base", out.resultSha!, h3])), h3);
    assertEquals(l.job.source_handout_sha, l.h[2]);
    assertEquals(l.job.effective_handout_sha, h3);
    assertEquals(await l.target.show(out.resultSha!, "README.md"), "v1\n");
    assertEquals(await l.target.show(out.resultSha!, "answer.py"), "42\n");
  }
);

gitTest("import: matching verified H1 template succeeds when handout repository is inaccessible", IMPORT, async (l) => {
  l.input.handoutRepository = "cs101/gone";
  const out = await l.run();
  assertEquals(out.status, "completed", out.error);
});
