/**
 * @jest-environment node
 */

/**
 * Exit status and file-safety contracts of `pawtograder gradebook` commands, driven through
 * their yargs builders with the API mocked:
 *   - `export -o` replaces the destination only after a complete stream (end record received).
 *   - `columns validate-expression --json` fails the exit status when the expression is invalid.
 *   - The shared `--wait` waiter reports a recalculation timeout and fails the exit status,
 *     while the command keeps its result.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import yargs from "yargs";

jest.mock("@/cli/utils/api", () => ({ apiCall: jest.fn() }));
jest.mock("@/cli/utils/streamApi", () => ({ streamApiCall: jest.fn() }));

import { apiCall } from "@/cli/utils/api";
import { streamApiCall } from "@/cli/utils/streamApi";
import { builder as gradebookBuilder } from "../../cli/commands/gradebook/index";
import { waitForRecalc } from "../../cli/commands/gradebook/helpers";

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>;
const streamMock = streamApiCall as jest.MockedFunction<typeof streamApiCall>;

class ExitCalled extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

async function runGradebook(argv: string[]): Promise<void> {
  const y = yargs(argv).exitProcess(false).fail(false);
  gradebookBuilder(y);
  try {
    await y.parseAsync();
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
  }
}

describe("gradebook command outcomes", () => {
  let dir: string;
  let stdout: string[];
  let stderr: string[];
  let exitCode: number | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gb-cli-"));
    stdout = [];
    stderr = [];
    exitCode = undefined;
    process.exitCode = undefined;
    jest.spyOn(console, "log").mockImplementation((...a: unknown[]) => void stdout.push(a.join(" ")));
    jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => void stderr.push(a.join(" ")));
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code;
      throw new ExitCalled(code);
    }) as never);
    apiCallMock.mockReset();
    streamMock.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function streamOf(records: Array<Record<string, unknown>>, failAfter = false) {
    return async function* () {
      for (const r of records) yield r;
      if (failAfter) throw new Error("connection reset");
    };
  }

  const metadata = { kind: "metadata", columns: [{ slug: "hw-1", name: "HW 1" }] };
  const row = {
    kind: "student_row",
    student: { name: "Alice", email: "a@x.edu", sid: 1, class_section: null, lab_section: null, tags: [] },
    cells: { "hw-1": 90 }
  };

  it("export -o keeps the previous file when the stream ends without an end record", async () => {
    const out = path.join(dir, "grades.csv");
    fs.writeFileSync(out, "previous complete export\n");
    streamMock.mockImplementation(streamOf([metadata, row]));

    await runGradebook(["export", "-c", "1", "-o", out]);

    expect(exitCode).toBe(1);
    expect(fs.readFileSync(out, "utf-8")).toBe("previous complete export\n");
    expect(fs.readdirSync(dir)).toEqual(["grades.csv"]);
  });

  it("export -o keeps the previous file when the stream errors midway", async () => {
    const out = path.join(dir, "grades.csv");
    fs.writeFileSync(out, "previous complete export\n");
    streamMock.mockImplementation(streamOf([metadata, row], true));

    await runGradebook(["export", "-c", "1", "-o", out]);

    expect(exitCode).toBe(1);
    expect(fs.readFileSync(out, "utf-8")).toBe("previous complete export\n");
    expect(fs.readdirSync(dir)).toEqual(["grades.csv"]);
  });

  it("export -o replaces the file after a complete stream", async () => {
    const out = path.join(dir, "grades.csv");
    fs.writeFileSync(out, "previous complete export\n");
    streamMock.mockImplementation(
      streamOf([metadata, row, { kind: "end", counts: { students: 1, columns: 1, cells: 1 } }])
    );

    await runGradebook(["export", "-c", "1", "-o", out]);

    expect(process.exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    const text = fs.readFileSync(out, "utf-8");
    expect(text).toContain("HW 1");
    expect(text).toContain("Alice,a@x.edu,1,,,,90");
    expect(fs.readdirSync(dir)).toEqual(["grades.csv"]);
  });

  it("export -o writes the file owner-only (0600), even over a wider existing file", async () => {
    const out = path.join(dir, "grades.csv");
    fs.writeFileSync(out, "previous\n", { mode: 0o644 });
    streamMock.mockImplementation(
      streamOf([metadata, row, { kind: "end", counts: { students: 1, columns: 1, cells: 1 } }])
    );
    const oldUmask = process.umask(0o022);
    try {
      await runGradebook(["export", "-c", "1", "-o", out]);
    } finally {
      process.umask(oldUmask);
    }

    expect(exitCode).toBeUndefined();
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
  });

  describe("import", () => {
    const S1 = "11111111-1111-4111-8111-111111111111";
    const roster = {
      students: [{ student_id: S1, name: "Alice", email: "a@x.edu", sid: 10001, disabled: false }],
      columns: [{ id: 10, slug: "hw-1", name: "HW 1", max_score: 100, is_calculated: false }]
    };
    const okResult = {
      result: {
        total_input: 1,
        matched: 1,
        changed: 1,
        unchanged: 0,
        not_found: 0,
        conflicts: 0,
        skipped_not_missing: 0,
        enqueued: 1,
        preview: [],
        conflict_rows: [],
        current: [{ gradebook_column_id: 10, student_id: S1, values: { score: 1, is_missing: false } }]
      }
    };

    function writeCsv(lines: string[]): string {
      const file = path.join(dir, "in.csv");
      fs.writeFileSync(file, lines.join("\n"));
      return file;
    }

    it.each([[false], [true]])(
      "refuses duplicate targets in a column it would create before creating it (dry run: %s)",
      async (dryRun) => {
        apiCallMock.mockImplementation(async (command: string) => {
          if (command === "gradebook.roster") return roster;
          throw new Error(`unexpected call ${command}`);
        });
        const file = writeCsv(["SID,hw-1,Quiz", "10001,5,1", "10001,,2"]);

        await runGradebook([
          "import",
          "-c",
          "1",
          "--file",
          file,
          "--create-missing-columns",
          ...(dryRun ? ["--dry-run"] : [])
        ]);

        expect(exitCode).toBe(1);
        expect(stderr.join("\n")).toMatch(/targeted more than once[\s\S]*new column quiz/);
        expect(apiCallMock.mock.calls.map((c) => c[0])).toEqual(["gradebook.roster"]);
      }
    );

    it("--wait --json keeps the import result when polling fails, and exits nonzero", async () => {
      apiCallMock.mockImplementation(async (command: string) => {
        if (command === "gradebook.roster") return roster;
        if (command === "gradebook.cells.bulk_update") return okResult;
        if (command === "gradebook.recalc.status") throw new Error("Permission denied: token expired");
        throw new Error(`unexpected call ${command}`);
      });
      const file = writeCsv(["SID,hw-1", "10001,5"]);

      await runGradebook(["import", "-c", "1", "--file", file, "--wait", "--json"]);

      expect(exitCode).toBeUndefined();
      const payload = JSON.parse(stdout.join("\n"));
      expect(payload.result).toMatchObject({ changed: 1, chunks_completed: 1 });
      expect(payload.wait_error).toBe("Permission denied: token expired");
      expect(payload.wait).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stderr.join("\n")).toMatch(/Waiting for recalculation failed: Permission denied/);
    });

    it("--wait text output keeps the import summary when polling fails", async () => {
      apiCallMock.mockImplementation(async (command: string) => {
        if (command === "gradebook.roster") return roster;
        if (command === "gradebook.cells.bulk_update") return okResult;
        if (command === "gradebook.recalc.status") throw new Error("Permission denied: token expired");
        throw new Error(`unexpected call ${command}`);
      });
      const file = writeCsv(["SID,hw-1", "10001,5"]);

      await runGradebook(["import", "-c", "1", "--file", file, "--wait"]);

      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      const text = stdout.join("\n");
      expect(text).toMatch(/checking recalculation status failed/);
      expect(text).toMatch(/changed=1/);
    });
  });

  describe("cells set", () => {
    const base = {
      total_input: 2500,
      matched: 2500,
      changed: 2500,
      unchanged: 0,
      not_found: 0,
      conflicts: 0,
      skipped_not_missing: 0,
      enqueued: 0,
      released_changed: 0,
      preview: [],
      conflict_rows: []
    };

    it("keeps the committed counts when a later batch fails, and exits nonzero", async () => {
      apiCallMock.mockResolvedValue({
        column: { id: 10, slug: "hw-1", name: "HW 1" },
        result: {
          ...base,
          enqueued: 2500,
          incomplete: true,
          failure: { batch: 2, batches: 3, error: "connection reset", uncertain_cells: 2500, unattempted_cells: 1 }
        }
      });

      await runGradebook(["cells", "set", "-c", "1", "--column", "hw-1", "--all-students", "--score", "5", "--yes"]);

      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stdout.join("\n")).toMatch(/Partially updated "hw-1": matched=2500, changed=2500/);
      expect(stderr.join("\n")).toMatch(
        /Batch 2 of 3 failed: connection reset[\s\S]*2500 cell\(s\) may or may not have been written, and 1 later cell\(s\) were not sent/
      );
    });

    it("reports a failed first batch as uncertain, not as unwritten", async () => {
      apiCallMock.mockResolvedValue({
        column: { id: 10, slug: "hw-1", name: "HW 1" },
        result: {
          ...base,
          matched: 0,
          changed: 0,
          incomplete: true,
          failure: { batch: 1, batches: 2, error: "connection reset", uncertain_cells: 2500, unattempted_cells: 1 }
        }
      });

      await runGradebook(["cells", "set", "-c", "1", "--column", "hw-1", "--all-students", "--score", "5", "--yes"]);

      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stdout.join("\n")).toMatch(/Update failed "hw-1"/);
      const err = stderr.join("\n");
      expect(err).toMatch(/Batch 1 of 2 failed: connection reset\. No earlier batch was written\./);
      expect(err).toMatch(/2500 cell\(s\) may or may not have been written, and 1 later cell\(s\) were not sent/);
      expect(err).not.toMatch(/earlier batches, which were written/);
      expect(err).toMatch(/overwrites any edit made to these cells since this run/);
      expect(err).not.toMatch(/is safe/);
    });

    it("reports missing target cells (not_found) and exits nonzero in text and json modes", async () => {
      apiCallMock.mockResolvedValue({
        column: { id: 10, slug: "hw-1", name: "HW 1" },
        result: {
          ...base,
          total_input: 2,
          matched: 1,
          changed: 1,
          not_found: 1,
          not_found_rows: [
            {
              gradebook_column_id: 10,
              student_id: "11111111-1111-4111-8111-111111111111",
              student_email: "missing@x.edu"
            }
          ]
        }
      });

      await runGradebook([
        "cells",
        "set",
        "-c",
        "1",
        "--column",
        "hw-1",
        "--student",
        "a@x.edu,missing@x.edu",
        "--score",
        "5"
      ]);

      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stdout.join("\n")).toMatch(/not_found=1/);
      expect(stdout.join("\n")).toMatch(/1 cell\(s\) had no gradebook cell to update[\s\S]*missing@x\.edu/);

      stdout.length = 0;
      stderr.length = 0;
      process.exitCode = undefined;

      await runGradebook([
        "cells",
        "set",
        "-c",
        "1",
        "--column",
        "hw-1",
        "--student",
        "a@x.edu,missing@x.edu",
        "--score",
        "5",
        "--json"
      ]);
      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(stdout.join("\n")).result.not_found).toBe(1);
    });

    it("--wait keeps a partial result when polling fails", async () => {
      apiCallMock.mockImplementation(async (command: string) => {
        if (command === "gradebook.cells.bulk_update")
          return {
            column: { id: 10, slug: "hw-1", name: "HW 1" },
            result: {
              ...base,
              enqueued: 2500,
              incomplete: true,
              failure: { batch: 2, batches: 2, error: "boom", uncertain_cells: 1, unattempted_cells: 0 }
            }
          };
        if (command === "gradebook.recalc.status") throw new Error("Permission denied: token expired");
        throw new Error(`unexpected call ${command}`);
      });

      await runGradebook([
        "cells",
        "set",
        "-c",
        "1",
        "--column",
        "hw-1",
        "--all-students",
        "--score",
        "5",
        "--yes",
        "--wait"
      ]);

      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stdout.join("\n")).toMatch(/Partially updated "hw-1"/);
      expect(stderr.join("\n")).toMatch(/Waiting for recalculation failed: Permission denied/);
    });

    it("--wait polls after a release-only change, which enqueues through a trigger", async () => {
      apiCallMock.mockImplementation(async (command: string) => {
        if (command === "gradebook.cells.bulk_update")
          return {
            column: { id: 10, slug: "hw-1", name: "HW 1" },
            result: { ...base, changed: 1, released_changed: 1 }
          };
        if (command === "gradebook.recalc.status") return { summary: { pending: 0, recalculating: 0, dirty: 0 } };
        throw new Error(`unexpected call ${command}`);
      });

      await runGradebook([
        "cells",
        "set",
        "-c",
        "1",
        "--column",
        "hw-1",
        "--student",
        "a@x.edu",
        "--released",
        "--wait"
      ]);

      expect(apiCallMock.mock.calls.map((c) => c[0])).toContain("gradebook.recalc.status");
    });
  });

  describe("schema apply", () => {
    it("prints planner warnings and says nothing was applied when the plan has zero operations", async () => {
      const file = path.join(dir, "schema.yml");
      fs.writeFileSync(file, "columns: []\n");
      const warning = 'Skipping score_expression change on "quiz-standing": it is a topic standing column';
      apiCallMock.mockResolvedValue({ applied: false, diff: { total_operations: 0, warnings: [warning] } });

      await runGradebook(["schema", "apply", "-c", "1", "--file", file, "--yes"]);

      const text = stdout.join("\n");
      expect(text).toContain(warning);
      expect(text).toMatch(/No changes were applied \(0 operations\)/);
      expect(text).not.toMatch(/already matches/);
    });

    it("still reports a match when there are zero operations and no warnings", async () => {
      const file = path.join(dir, "schema.yml");
      fs.writeFileSync(file, "columns: []\n");
      apiCallMock.mockResolvedValue({ applied: false, diff: { total_operations: 0, warnings: [] } });

      await runGradebook(["schema", "apply", "-c", "1", "--file", file, "--yes"]);

      expect(stdout.join("\n")).toMatch(/already matches schema/);
    });

    it("--wait keeps a refresh-only apply's result when polling fails, and exits nonzero", async () => {
      const file = path.join(dir, "schema.yml");
      fs.writeFileSync(file, "columns: []\n");
      apiCallMock.mockImplementation(async (command: string) => {
        if (command === "gradebook.schema.apply")
          return { applied: true, diff: { total_operations: 0, warnings: [] }, dependency_refresh: ["final"] };
        if (command === "gradebook.recalc.status") throw new Error("Permission denied: token expired");
        throw new Error(`unexpected call ${command}`);
      });

      await runGradebook(["schema", "apply", "-c", "1", "--file", file, "--yes", "--wait"]);

      expect(exitCode).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stdout.join("\n")).toMatch(/Refresh stored dependencies: final/);
      expect(stderr.join("\n")).toMatch(/schema was applied, but waiting for recalculation failed: Permission denied/);
    });

    it("previews automatic grouping alongside the feature change", async () => {
      const file = path.join(dir, "schema.yml");
      fs.writeFileSync(file, "columns: []\n");
      apiCallMock.mockResolvedValue({
        applied: false,
        auto_group: true,
        diff: {
          total_operations: 1,
          warnings: [],
          feature_changes: [{ feature: "gradebook-column-groups", from: false, to: true }]
        }
      });

      await runGradebook(["schema", "apply", "-c", "1", "--file", file, "--dry-run"]);

      const text = stdout.join("\n");
      expect(text).toMatch(/Feature gradebook-column-groups: false -> true/);
      expect(text).toMatch(/Auto-create column groups/);
    });
  });

  it("gradebook update prints planner warnings and dependency refreshes after a live prefix change", async () => {
    apiCallMock.mockResolvedValue({
      dry_run: false,
      updated: true,
      changes: { expression_prefix: { from: "", to: 'x = gradebook_columns("hw-1")' } },
      dependency_refresh: ["total"],
      warnings: ['expression_prefix reads "hw-1", but rule-managed standing column(s) "topic" store only ...'],
      gradebook: {}
    });

    await runGradebook(["update", "-c", "1", "--expression-prefix", 'x = gradebook_columns("hw-1")']);

    const out = [...stdout, ...stderr].join("\n");
    expect(out).toContain("Updated expression_prefix");
    expect(out).toContain("Refreshed stored dependencies: total");
    expect(out).toContain('expression_prefix reads "hw-1"');
  });

  it("columns validate-expression --json exits nonzero for an invalid expression", async () => {
    const invalid = {
      valid: false,
      score_expression: { valid: false, parseError: "Unexpected end", dependencyErrors: [] },
      render_expression: { valid: true, error: null },
      evaluations: []
    };
    apiCallMock.mockResolvedValue(invalid);

    await runGradebook(["columns", "validate-expression", "-c", "1", "--score-expression", "1 +", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toEqual(invalid);
    expect(process.exitCode).toBe(1);
  });

  it("columns validate-expression --json exits zero for a valid expression", async () => {
    apiCallMock.mockResolvedValue({
      valid: true,
      score_expression: { valid: true, parseError: null, dependencyErrors: [] },
      render_expression: { valid: true, error: null },
      evaluations: []
    });

    await runGradebook(["columns", "validate-expression", "-c", "1", "--score-expression", "1 + 1", "--json"]);

    expect(process.exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  describe("waitForRecalc", () => {
    it("reports a timeout on stderr and fails the exit status", async () => {
      apiCallMock.mockResolvedValue({ status: { pending_count: 4 } });
      const outcome = await waitForRecalc("1", { timeoutSeconds: 0.001, quiet: true });
      expect(outcome).toMatchObject({ settled: false, timed_out: true, status: { pending_count: 4 } });
      expect(process.exitCode).toBe(1);
      expect(stderr.join("\n")).toMatch(
        /Changes were written, but recalculation did not settle.*4 row\(s\) still pending/
      );
      expect(stdout).toEqual([]);
    });

    it("leaves the exit status alone when recalculation settles", async () => {
      apiCallMock.mockResolvedValue({ status: { pending_count: 0 } });
      const outcome = await waitForRecalc("1", { timeoutSeconds: 1, quiet: true });
      expect(outcome).toMatchObject({ settled: true, timed_out: false });
      expect(process.exitCode).toBeUndefined();
    });

    it("lets the caller own the timeout with reportTimeout: false", async () => {
      apiCallMock.mockResolvedValue({ status: { pending_count: 2 } });
      const outcome = await waitForRecalc("1", { timeoutSeconds: 0.001, quiet: true, reportTimeout: false });
      expect(outcome.timed_out).toBe(true);
      expect(process.exitCode).toBeUndefined();
      expect(stderr).toEqual([]);
    });

    it("recalc trigger --wait --json keeps the result, marks the timeout, and fails the exit status", async () => {
      apiCallMock.mockImplementation(async (command: string) =>
        command === "gradebook.recalc.trigger"
          ? { enqueued_rows: 3, students_count: 1 }
          : { status: { pending_count: 3 } }
      );

      await runGradebook(["recalc", "trigger", "-c", "1", "--all", "--wait", "--wait-timeout", "0.001", "--json"]);

      const payload = JSON.parse(stdout.join("\n"));
      expect(payload.enqueued_rows).toBe(3);
      expect(payload.wait).toMatchObject({ settled: false, timed_out: true });
      expect(process.exitCode).toBe(1);
    });
  });

  it("columns create rejects combining --released with --instructor-only", async () => {
    await runGradebook([
      "columns",
      "create",
      "-c",
      "1",
      "--name",
      "Bad Col",
      "--slug",
      "bad-col",
      "--released",
      "--instructor-only"
    ]);

    expect(exitCode).toBe(1);
    expect(apiCallMock).not.toHaveBeenCalled();
    expect(stderr.join("\n")).toMatch(/--released.*--instructor-only/);
  });

  it("server-side handleColumnsCreate rejects released + instructor_only together", () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, "../../supabase/functions/cli/commands/gradebook.ts"),
      "utf-8"
    );
    const fnStart = serverSrc.indexOf("async function handleColumnsCreate(");
    const fnEnd = serverSrc.indexOf("async function handleColumnsUpdate(", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = serverSrc.slice(fnStart, fnEnd);
    const guardIdx = body.indexOf("if (released && instructorOnly)");
    const dryRunIdx = body.indexOf("if (dryRun)");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(dryRunIdx).toBeGreaterThan(guardIdx);
    expect(body.slice(guardIdx, dryRunIdx)).toMatch(/CLICommandError\([^)]*400\)/);
  });
});
