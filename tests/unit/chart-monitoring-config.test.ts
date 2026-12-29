import { readFileSync } from "fs";
import { join } from "path";

// Static checks on the Helm chart's monitoring config. They need neither helm nor a cluster.
// charts/pawtograder/tests/render-guardrails.sh covers rendering behaviour in the chart-guardrails
// CI job.

const chartDir = join(__dirname, "..", "..", "charts", "pawtograder");
const read = (...parts: string[]) => readFileSync(join(chartDir, ...parts), "utf8");

type Target = { expr?: string; refId?: string };
type Panel = {
  title?: string;
  type?: string;
  targets?: Target[];
  panels?: Panel[];
  fieldConfig?: { defaults?: { unit?: string } };
};
type Dashboard = {
  panels: Panel[];
  templating: { list: { name: string; query?: string | { query?: string } }[] };
};

function allPanels(panels: Panel[]): Panel[] {
  return panels.flatMap((p) => [p, ...allPanels(p.panels ?? [])]);
}

// Metric names in a PromQL expression: an identifier directly followed by `{`, `[` or `)`,
// or one standing alone. Only the families this test cares about are matched, so PromQL
// functions and label names are never picked up.
function metricNames(expr: string, prefix: RegExp): string[] {
  return [...expr.matchAll(new RegExp(`\\b(${prefix.source}[a-z0-9_]*)`, "g"))].map((m) => m[1]);
}

// #951: five panels and $fn queried deno_http_* series that nothing produces. The demuxer in
// charts/pawtograder/images/edge-functions/main.ts now emits pawtograder_edge_* (shipped in #952),
// and the dashboard reads those. These checks keep it from querying a series nothing emits again.
describe("edge-functions dashboard (#951)", () => {
  const raw = read("dashboards", "edge-functions.json");
  const dashboard = JSON.parse(raw) as Dashboard;
  const panels = allPanels(dashboard.panels);
  const exprs = panels.flatMap((p) => (p.targets ?? []).map((t) => ({ panel: p, expr: t.expr ?? "" })));
  const demuxer = readFileSync(join(chartDir, "images", "edge-functions", "main.ts"), "utf8");

  it("parses and has Prometheus queries to check", () => {
    expect(panels.length).toBeGreaterThan(0);
    expect(exprs.filter((e) => e.expr.includes("pawtograder_edge_")).length).toBeGreaterThan(0);
  });

  it("does not reference any deno_* series", () => {
    expect(raw).not.toMatch(/deno_http_/);
    const denoQueries = exprs.filter((e) => /\bdeno_[a-z_]+/.test(e.expr)).map((e) => e.panel.title);
    expect(denoQueries).toEqual([]);
  });

  it("only queries pawtograder_edge_* families the demuxer emits", () => {
    const queried = new Set<string>();
    for (const { expr } of exprs) {
      for (const name of metricNames(expr, /pawtograder_edge_/)) {
        queried.add(name.replace(/_(bucket|sum|count)$/, ""));
      }
    }
    for (const v of dashboard.templating.list) {
      const q = typeof v.query === "string" ? v.query : (v.query?.query ?? "");
      for (const name of metricNames(q, /pawtograder_edge_/)) queried.add(name);
    }
    expect(queried.size).toBeGreaterThan(0);
    const missing = [...queried].filter((name) => !demuxer.includes(`"${name}`) && !demuxer.includes(`${name} `));
    expect(missing).toEqual([]);
  });

  it("builds $fn from a series that carries a function label", () => {
    const fn = dashboard.templating.list.find((v) => v.name === "fn");
    expect(fn).toBeDefined();
    const q = typeof fn!.query === "string" ? fn!.query : (fn!.query?.query ?? "");
    expect(q).toMatch(/^label_values\(pawtograder_edge_requests_total\{[^}]*\}, function\)$/);
    expect(demuxer).toMatch(/pawtograder_edge_requests_total\{function=/);
  });

  it("gives every latency panel the unit its series is measured in", () => {
    const wrong: string[] = [];
    for (const { panel, expr } of exprs) {
      const unit = panel.fieldConfig?.defaults?.unit;
      if (/_seconds_bucket\b/.test(expr) && unit !== "s") wrong.push(`${panel.title}: seconds series, unit ${unit}`);
      if (/_ms_bucket\b/.test(expr)) {
        const converted = /\/\s*1000\b/.test(expr);
        const want = converted ? "s" : "ms";
        if (unit !== want) wrong.push(`${panel.title}: millisecond series, unit ${unit}, want ${want}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

// #1025: every monitoring.prometheusRules threshold is interpolated verbatim into PromQL or a
// `for:` duration, so validations.yaml has to shape-check (and refuse empty for) each of them.
// render-guardrails.sh shows the refusal works when helm renders the chart. This test is the
// helm-free tripwire for a threshold added to values.yaml without being added to the validator.
describe("prometheusRules threshold validation coverage (#1025)", () => {
  const values = read("values.yaml");
  const validations = read("templates", "validations.yaml");

  const block = values.split("\n");
  const start = block.findIndex((l) => l === "  prometheusRules:");
  const end = block.findIndex((l, i) => i > start && /^ {2}[A-Za-z]/.test(l));
  const entries = block
    .slice(start + 1, end)
    .map((l) => l.match(/^ {4}([A-Za-z0-9]+):\s*(\S+)/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ key: m[1], value: m[2] }));
  const numericKeys = entries.filter((e) => /^[0-9]+(\.[0-9]+)?$/.test(e.value)).map((e) => e.key);
  const durationKeys = entries.filter((e) => /^([0-9]+(ms|[smhdwy]))+$/.test(e.value)).map((e) => e.key);

  // The two `range $k := (list ...)` loops: the first is the plain-number loop, the second durations.
  const loops = [...validations.matchAll(/\{\{- range \$k := \(list ([^)]*)\) -\}\}/g)].map((m) =>
    [...m[1].matchAll(/"([A-Za-z0-9]+)"/g)].map((k) => k[1])
  );
  const numberLoop = loops.find((l) => l.includes("queueOldestSeconds")) ?? [];
  const durationLoop = loops.find((l) => l.includes("discordCircuitOpenFor")) ?? [];

  it("finds the thresholds in values.yaml", () => {
    expect(numericKeys.length).toBeGreaterThanOrEqual(23);
    expect(durationKeys.length).toBeGreaterThanOrEqual(3);
    expect(numericKeys).toEqual(expect.arrayContaining(["handoutSyncDlqGrowthPerHour", "handoutSyncWorkUsageRatio"]));
  });

  it("shape-checks every numeric threshold", () => {
    expect(numericKeys.filter((k) => !numberLoop.includes(k))).toEqual([]);
  });

  it("shape-checks every duration threshold", () => {
    expect(durationKeys.filter((k) => !durationLoop.includes(k))).toEqual([]);
  });

  it("no longer skips empty values in the threshold checks", () => {
    const section = validations.slice(
      validations.indexOf("PROMETHEUS RULE THRESHOLDS."),
      validations.indexOf("Validate every enabled /dev/shm sizeLimit")
    );
    expect(section.length).toBeGreaterThan(0);
    expect(section).not.toMatch(/ne \$[A-Za-z]*[Rr]aw ""/);
    expect(section).not.toMatch(/ne \$v ""/);
  });
});
