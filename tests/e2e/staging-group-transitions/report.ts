/** The run's summary.md: what it ran against, how each scenario went, and whether anything is left. */
import fs from "node:fs";
import path from "node:path";
import { cleanupCommand, parseProviderSelection, providersOf, type Provider, type ProviderSelection } from "./config";
import { ManifestStore, type Manifest } from "./manifest";

export const SCENARIOS: Record<Provider, readonly string[]> = {
  github: ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9", "L11"],
  forgejo: ["L1", "L2", "L3", "L4", "L5", "L6", "L8", "L10", "L11"]
};
const ALL_SCENARIOS = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9", "L10", "L11"];

export type ScenarioStatus = "passed" | "failed" | "skipped";
export type ScenarioResult = { provider: Provider; id: string; status: ScenarioStatus; durationMs: number };

type JsonResult = { status?: string; duration?: number };
type JsonSpec = { title: string; file: string; tests?: { results?: JsonResult[] }[] };
type JsonSuite = { specs?: JsonSpec[]; suites?: JsonSuite[] };
export type JsonReport = { suites?: JsonSuite[]; errors?: { message?: string }[] };

/** Reads Playwright's JSON report. Errors outside a test, such as a failed beforeAll's, are in `errors`. */
export function readScenarioResults(report: JsonReport): ScenarioResult[] {
  const specs: JsonSpec[] = [];
  const collect = (suite: JsonSuite) => {
    specs.push(...(suite.specs ?? []));
    suite.suites?.forEach(collect);
  };
  report.suites?.forEach(collect);
  return specs.flatMap((spec) => {
    const id = /^(L\d+)\b/.exec(spec.title)?.[1];
    const provider = /(github|forgejo)-live\.spec\.ts$/.exec(spec.file)?.[1] as Provider | undefined;
    const results = (spec.tests ?? []).flatMap((entry) => entry.results ?? []);
    if (!id || !provider || results.length === 0) return [];
    const last = results[results.length - 1].status;
    // A timeout and an interruption are failures too.
    const status = last === "passed" || last === "skipped" ? last : "failed";
    return [{ provider, id, status, durationMs: results.reduce((sum, result) => sum + (result.duration ?? 0), 0) }];
  });
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export type SummaryInput = {
  runTag: string;
  classId: number;
  selection: ProviderSelection;
  appUrl: string;
  apiUrl: string;
  forgejoUrl: string;
  /** Known only with --namespace. */
  worker: { image: string; sha: string } | null;
  results: ScenarioResult[];
  runErrors: string[];
  /** Null when the run stopped before it created anything. */
  manifest: Manifest | null;
  manifestPath: string;
  reportDir: string;
  artifactsDir: string;
  keepArtifacts: boolean;
};

/** One line of a table or list: a `|` or a line break in an error would end the cell. */
const inline = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();

function resultCell(input: SummaryInput, provider: Provider, id: string): string {
  if (!SCENARIOS[provider].includes(id)) return "n/a";
  const result = input.results.find((entry) => entry.provider === provider && entry.id === id);
  if (!result) return "not run";
  return result.status === "skipped" ? "skipped" : `${result.status} (${formatDuration(result.durationMs)})`;
}

function teardownLines(input: SummaryInput): string[] {
  const { manifest } = input;
  if (manifest === null) return ["Nothing was created, so there was nothing to remove."];
  const live = manifest.assignments.filter((entry) => !entry.deleted).length;
  const repos = [...manifest.remote_github_repos, ...manifest.remote_forgejo_repos];
  const leaked = repos.filter((repo) => repo.state === "live").length;
  const count = (state: string) => repos.filter((repo) => repo.state === state).length;
  if (manifest.teardown_status === "completed") {
    return [
      "Complete. Checked in the database and on both hosts:",
      "",
      `- Assignments left: ${live} (of ${manifest.assignments.length})`,
      `- Repositories left live: ${leaked} (${count("archived")} archived, ${count("deleted")} deleted)`,
      `- Synthetic enrollments left: 0 (of ${manifest.synthetic_user_ids.length} users)`
    ];
  }
  const command = ["```bash", cleanupCommand(input.manifestPath), "```"];
  if (input.keepArtifacts && manifest.teardown_status !== "failed") {
    const host = (repo: { full_name: string }) =>
      manifest.remote_forgejo_repos.some((entry) => entry.full_name === repo.full_name)
        ? input.forgejoUrl
        : "https://github.com";
    return [
      `Not done (\`--keep-artifacts\`). ${live} assignments and ${manifest.synthetic_user_ids.length} synthetic users are left. ` +
        "To remove them:",
      "",
      ...command,
      "",
      ...manifest.assignments
        .filter((entry) => !entry.deleted)
        .map(
          (entry) =>
            `- ${input.appUrl}/course/${input.classId}/manage/assignments/${entry.assignment_id} (${entry.slug})`
        ),
      ...manifest.open_seed_prs.map((pr) => `- https://github.com/${pr.repository}/pull/${pr.number}`),
      ...repos.filter((repo) => repo.state === "live").map((repo) => `- ${host(repo)}/${repo.full_name}`)
    ];
  }
  return [
    `**Not complete (${manifest.teardown_status}).** ${live} assignments may be left. Run:`,
    "",
    ...command,
    ...(manifest.teardown_errors.length > 0
      ? ["", ...manifest.teardown_errors.map((error) => `- ${inline(error)}`)]
      : [])
  ];
}

export function formatSummary(input: SummaryInput): string {
  const providers = providersOf(input.selection);
  const names: Record<Provider, string> = { github: "GitHub", forgejo: "Forgejo" };
  const relevant = ALL_SCENARIOS.filter((id) => providers.some((provider) => SCENARIOS[provider].includes(id)));
  return [
    `# Group transitions on staging: ${input.runTag}`,
    "",
    "| Setting | Value |",
    "| --- | --- |",
    `| Class | ${input.classId} |`,
    `| App | ${input.appUrl} |`,
    `| API | ${input.apiUrl} |`,
    `| Forgejo | ${input.forgejoUrl} |`,
    `| Worker image | ${input.worker ? inline(input.worker.image) || "unknown" : "not checked (no --namespace)"} |`,
    `| Worker SHA | ${input.worker ? inline(input.worker.sha) || "unknown" : "not checked (no --namespace)"} |`,
    `| Run tag | ${input.runTag} |`,
    "",
    "## Scenarios",
    "",
    `| ID | ${providers.map((provider) => names[provider]).join(" | ")} |`,
    `| --- | ${providers.map(() => "---").join(" | ")} |`,
    ...relevant.map((id) => `| ${id} | ${providers.map((provider) => resultCell(input, provider, id)).join(" | ")} |`),
    ...(input.runErrors.length > 0
      ? ["", "Errors outside a scenario:", "", ...input.runErrors.map((error) => `- ${inline(error).slice(0, 500)}`)]
      : []),
    "",
    "## Files",
    "",
    `- HTML report: ${input.reportDir}/index.html`,
    `- Traces and screenshots of failures: ${input.artifactsDir}`,
    `- Manifest: ${input.manifest ? input.manifestPath : "none"}`,
    "",
    "## Teardown",
    "",
    ...teardownLines(input),
    ""
  ].join("\n");
}

function main(env: NodeJS.ProcessEnv): number {
  const runDir = env.STAGING_RUN_DIR;
  if (!runDir || !env.STAGING_RUN_TAG) {
    console.error("report.ts is run by scripts/validate-group-repo-transitions-staging.sh");
    return 2;
  }
  const manifestPath = path.join(runDir, "manifest.json");
  const jsonPath = env.STAGING_E2E_JSON_REPORT ?? path.join(runDir, "results.json");
  const report: JsonReport = fs.existsSync(jsonPath)
    ? (JSON.parse(fs.readFileSync(jsonPath, "utf8")) as JsonReport)
    : {};
  const summary = formatSummary({
    runTag: env.STAGING_RUN_TAG,
    classId: Number(env.STAGING_CLASS_ID),
    selection: parseProviderSelection(env.STAGING_PROVIDER || "both"),
    appUrl: env.STAGING_APP_URL ?? "",
    apiUrl: env.STAGING_API_URL ?? "",
    forgejoUrl: env.STAGING_FORGEJO_URL ?? "",
    worker:
      env.STAGING_WORKER_IMAGE === undefined
        ? null
        : { image: env.STAGING_WORKER_IMAGE, sha: env.STAGING_WORKER_SHA || env.STAGING_WORKER_IMAGE_ID || "" },
    results: readScenarioResults(report),
    runErrors: (report.errors ?? []).map((error) => error.message ?? "unknown error"),
    manifest: fs.existsSync(manifestPath) ? ManifestStore.open(manifestPath).manifest : null,
    manifestPath,
    reportDir: env.STAGING_E2E_REPORT_DIR ?? "",
    artifactsDir: env.STAGING_E2E_OUTPUT_DIR ?? "",
    keepArtifacts: env.STAGING_KEEP_ARTIFACTS === "1"
  });
  fs.writeFileSync(path.join(runDir, "summary.md"), summary);
  console.log(summary);
  return 0;
}

if (/[\\/]staging-group-transitions[\\/]report\.ts$/.test(process.argv[1] ?? "")) {
  process.exitCode = main(process.env);
}
