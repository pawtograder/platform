import { readFileSync } from "fs";
import path from "path";
import { graderResultIndicatesFailure } from "@/lib/graderResultStatus";
import { formatLatestSubmissionLabel, hasRecordedAutograderScore } from "@/lib/studentGradeLabels";

/**
 * The Grade tab decides whether an autograder run failed from grader_results.errors with
 * graderResultIndicatesFailure. The student dashboard RPC computes the same answer in SQL
 * (public._grader_result_errors_indicate_failure) and returns only that boolean,
 * grader_run_failed. Both rules are tested against ONE list of cases, kept in the SQL test
 * (tests/sql/self-review-status-and-hand-grading.sql), which runs the SQL rule over it.
 */
type Case = { name: string; errors: unknown; failed: boolean };

function sharedCases(): Case[] {
  const sql = readFileSync(path.join(__dirname, "..", "sql", "self-review-status-and-hand-grading.sql"), "utf8");
  const match = sql.match(
    /-- BEGIN grader-run-failed cases\n\$cases\$\n([\s\S]*?)\n\$cases\$\n-- END grader-run-failed cases/
  );
  if (!match) throw new Error("grader-run-failed cases block not found in the SQL test");
  return JSON.parse(match[1]) as Case[];
}

const cases = sharedCases();

describe("grader run failed: one rule for the Grade tab and the dashboard", () => {
  it("has the cases that matter", () => {
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(cases.some((c) => c.failed === false && c.errors !== null)).toBe(true);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    // The Grade tab's rule on the raw errors.
    expect(graderResultIndicatesFailure(c.errors)).toBe(c.failed);

    // Both surfaces then agree on whether the score is real: the Grade tab passes errors, the
    // dashboard passes the SQL rule's boolean.
    const fromErrors = hasRecordedAutograderScore(
      { id: 1, score: 25, max_score: 50, errors: c.errors },
      { has_autograder: true }
    );
    const fromFlag = hasRecordedAutograderScore(
      { id: 1, score: 25, max_score: 50, run_failed: c.failed },
      { has_autograder: true }
    );
    expect(fromFlag).toBe(fromErrors);
    expect(fromErrors).toBe(!c.failed);

    expect(
      formatLatestSubmissionLabel({
        submission_id: 1,
        submission_ordinal: 1,
        submission_is_active: true,
        total_points: 100,
        grading_total_score: null,
        grader_result_id: 1,
        grader_result_score: 25,
        grader_result_max_score: 50,
        grader_run_failed: c.failed,
        has_autograder: true
      })
    ).toBe(c.failed ? "#1 (Pending)" : "#1 (25/50)");
  });
});
