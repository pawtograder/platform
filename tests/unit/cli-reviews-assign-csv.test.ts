/**
 * @jest-environment node
 */

/**
 * `pawtograder reviews assign --csv` / `--file`, driven through the yargs builder with the API
 * mocked (#1205, Codex P1s):
 *   - a bare or empty `--csv` / `--file` is a validation error, not a silent fall-through to
 *     round-robin allocation across the whole class;
 *   - `--csv` is sent to `reviews.assign_csv`, which a deployment from before CSV support rejects as
 *     an unknown command, instead of as a `csv` parameter on `reviews.assign`, which it ignored.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import yargs from "yargs";

jest.mock("@/cli/utils/api", () => ({ apiCall: jest.fn() }));

import { apiCall } from "@/cli/utils/api";
import { CLIError } from "@/cli/utils/logger";
import { builder as reviewsBuilder, countSkippedDrafts } from "../../cli/commands/reviews/index";

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>;

class ExitCalled extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

const BASE = ["reviews", "assign", "-c", "cs101", "-a", "hw1", "--due-date", "2026-09-01T12:00:00Z"];

/** A dry-run response with every field the command prints. */
function dryRunResponse(csv: unknown = null) {
  return {
    dry_run: true,
    assignment: { id: 1, slug: "hw1", title: "HW 1" },
    rubric_id: 5,
    due_date: "2026-09-01T12:00:00Z",
    drafts: [],
    load: [],
    skipped_already_assigned: 0,
    submissions_excluded: { stubs: 0, dropped_students: 0, ingestion_pending: 0 },
    retargeted_stale: 0,
    stale_collisions: 0,
    stale_skipped: [],
    unassignable: [],
    csv
  };
}

describe("reviews assign --csv / --file", () => {
  let dir: string;
  let output: string[];
  let exitCode: number | undefined;

  async function run(argv: string[]): Promise<Error | null> {
    const y = yargs(argv).exitProcess(false).fail(false);
    // The real CLI registers `reviews` as a command module; the test parses its builder directly.
    y.command("reviews <action>", "", reviewsBuilder);
    try {
      await y.parseAsync();
      return null;
    } catch (err) {
      if (err instanceof ExitCalled) return null;
      return err as Error;
    }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviews-csv-"));
    output = [];
    exitCode = undefined;
    process.exitCode = undefined;
    const capture = (...a: unknown[]) => void output.push(a.join(" "));
    jest.spyOn(console, "log").mockImplementation(capture);
    jest.spyOn(console, "error").mockImplementation(capture);
    jest.spyOn(console, "warn").mockImplementation(capture);
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code;
      throw new ExitCalled(code);
    }) as never);
    apiCallMock.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["bare --csv", ["--csv"]],
    ['--csv ""', ["--csv", ""]],
    ["whitespace --csv", ["--csv", "   "]],
    ["bare --file", ["--file"]],
    ['--file ""', ["--file", ""]],
    ["bare --csv with --dry-run", ["--csv", "--dry-run"]]
  ])("rejects %s without calling the API", async (_label, extra) => {
    const err = await run([...BASE, ...extra]);
    expect(err?.message).toMatch(/^--(csv|file) needs a file path$/);
    expect(apiCallMock).not.toHaveBeenCalled();
  });

  it("sends --csv to reviews.assign_csv, never to reviews.assign", async () => {
    const file = path.join(dir, "graders.csv");
    fs.writeFileSync(file, "student_email,grader_email\nalice@school.edu,ta@school.edu\n");
    apiCallMock.mockResolvedValue(
      dryRunResponse({
        rows: [],
        summary: { rows: 0, ready: 0, duplicate: 0, already_assigned: 0, stale_assignment: 0, error: 0 },
        ignored_columns: []
      })
    );

    expect(await run([...BASE, "--csv", file, "--dry-run"])).toBeNull();

    expect(apiCallMock).toHaveBeenCalledTimes(1);
    const [command, params] = apiCallMock.mock.calls[0]!;
    expect(command).toBe("reviews.assign_csv");
    expect(params).toMatchObject({
      class: "cs101",
      assignment: "hw1",
      dry_run: true,
      csv: "student_email,grader_email\nalice@school.edu,ta@school.edu\n"
    });
    expect(params).not.toHaveProperty("by_part");
    expect(params).not.toHaveProperty("graders");
  });

  it("keeps round-robin and --file on reviews.assign", async () => {
    apiCallMock.mockResolvedValue(dryRunResponse());
    expect(await run([...BASE, "--dry-run"])).toBeNull();
    const manifest = path.join(dir, "drafts.json");
    fs.writeFileSync(manifest, "[]");
    expect(await run([...BASE, "--file", manifest, "--dry-run"])).toBeNull();
    expect(apiCallMock.mock.calls.map(([command]) => command)).toEqual(["reviews.assign", "reviews.assign"]);
    expect(apiCallMock.mock.calls.every(([, params]) => !("csv" in (params as object)))).toBe(true);
  });

  it("explains an older server that has no reviews.assign_csv, and does not retry on reviews.assign", async () => {
    const file = path.join(dir, "graders.csv");
    fs.writeFileSync(file, "student_email,grader_email\nalice@school.edu,ta@school.edu\n");
    apiCallMock.mockRejectedValue(new CLIError("API error: Unknown command: reviews.assign_csv"));

    await run([...BASE, "--csv", file]);

    expect(apiCallMock).toHaveBeenCalledTimes(1);
    expect(apiCallMock.mock.calls[0]![0]).toBe("reviews.assign_csv");
    expect(exitCode).toBe(1);
    expect(output.join("\n")).toMatch(/does not support --csv yet .*Nothing was assigned/);
  });

  it("fails the exit status when a row's work is still assigned on a superseded submission", async () => {
    const file = path.join(dir, "graders.csv");
    fs.writeFileSync(file, "student_email,grader_email\nalice@school.edu,ta@school.edu\n");
    apiCallMock.mockResolvedValue(
      dryRunResponse({
        rows: [
          {
            line: 2,
            student_email: "alice@school.edu",
            grader_email: "ta@school.edu",
            rubric_part: null,
            status: "stale_assignment",
            errors: ["ta@school.edu holds this work on superseded submission 99, not on the current submission 101."],
            warnings: [],
            submission_id: 101,
            rubric_part_name: null
          }
        ],
        summary: { rows: 1, ready: 0, duplicate: 0, already_assigned: 0, stale_assignment: 1, error: 0 },
        ignored_columns: []
      })
    );

    await run([...BASE, "--csv", file, "--dry-run"]);

    expect(process.exitCode).toBe(1);
    const text = output.join("\n");
    expect(text).toMatch(/on a superseded submission: 1/);
    expect(text).toMatch(/line 2: ta@school.edu holds this work on superseded submission 99/);
  });
  describe("drafts bulk_assign_reviews skipped at write time (Codex P2)", () => {
    const cleanCsv = {
      rows: [],
      summary: { rows: 1, ready: 1, duplicate: 0, already_assigned: 0, stale_assignment: 0, error: 0 },
      ignored_columns: []
    };

    function writtenResponse(skipped: Record<string, unknown>) {
      return {
        ...dryRunResponse(cleanCsv),
        dry_run: false,
        drafts: [{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null }],
        load: [{ assignee_profile_id: "g1", count: 1 }],
        retarget_unverified: [],
        skipped_conflicts: 0,
        skipped_auto_assigned: 0,
        skipped_auto_assigned_submission_ids: [],
        skipped_retargets: 0,
        skipped_unready: 0,
        skipped_unready_submission_ids: [],
        result: {
          assignments_created: 0,
          assignments_updated: 0,
          parts_created: 0,
          submission_reviews_created: 0
        },
        ...skipped
      };
    }

    it("counts every skipped-draft field the server reports", () => {
      expect(countSkippedDrafts({})).toBe(0);
      expect(
        countSkippedDrafts({ skipped_conflicts: 1, skipped_auto_assigned: 2, skipped_unready: 3, skipped_retargets: 4 })
      ).toBe(10);
    });

    it.each([
      ["skipped_conflicts", { skipped_conflicts: 1 }],
      ["skipped_auto_assigned", { skipped_auto_assigned: 1, skipped_auto_assigned_submission_ids: [101] }],
      ["skipped_unready", { skipped_unready: 1, skipped_unready_submission_ids: [101] }],
      ["skipped_retargets", { skipped_retargets: 1 }]
    ])("fails the exit status on %s with human output", async (_label, skipped) => {
      const file = path.join(dir, "graders.csv");
      fs.writeFileSync(file, "student_email,grader_email\nalice@school.edu,grader1@school.edu\n");
      apiCallMock.mockResolvedValue(writtenResponse(skipped));

      expect(await run([...BASE, "--csv", file])).toBeNull();

      expect(process.exitCode).toBe(1);
      expect(output.join("\n")).toMatch(/1 planned CSV assignment\(s\) were skipped when written/);
    });

    it("fails the exit status on a skipped draft with --json output", async () => {
      const file = path.join(dir, "graders.csv");
      fs.writeFileSync(file, "student_email,grader_email\nalice@school.edu,grader1@school.edu\n");
      apiCallMock.mockResolvedValue(writtenResponse({ skipped_unready: 2, skipped_unready_submission_ids: [101] }));

      expect(await run([...BASE, "--csv", file, "--json"])).toBeNull();

      expect(process.exitCode).toBe(1);
      expect(JSON.parse(output.join("\n")).skipped_unready).toBe(2);
    });

    it("leaves the exit status alone when the CSV was written in full", async () => {
      const file = path.join(dir, "graders.csv");
      fs.writeFileSync(file, "student_email,grader_email\nalice@school.edu,grader1@school.edu\n");
      apiCallMock.mockResolvedValue(writtenResponse({}));

      expect(await run([...BASE, "--csv", file])).toBeNull();

      expect(process.exitCode).toBeUndefined();
      expect(exitCode).toBeUndefined();
    });
  });
});
