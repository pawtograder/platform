/**
 * @jest-environment node
 */

/**
 * Grader assignment from a CSV of student and grader emails (#1205).
 *
 * `pawtograder reviews assign --csv` and the Bulk Assign Grading CSV import both run this resolver,
 * so these tests pin down what either path does with a file: how emails resolve to submissions and
 * graders, how group members collapse onto one submission, and that every problem is reported
 * against its row instead of the row quietly disappearing.
 */

import { loadCsvResolutionContext } from "@/lib/csvReviewAssignmentContext";
import { findUnreadyActiveSubmissionIds, type ReadinessClient } from "@/supabase/functions/_shared/submissionReadiness";
import {
  flattenExistingCoverage,
  flattenExistingCoverageWithStaleness
} from "@/supabase/functions/cli/utils/reviewAllocation";
import {
  applyCsvWriteSkips,
  MAX_CSV_ROWS,
  MAX_LISTED_EXAMPLES,
  normalizeCsvHeader,
  sampleList,
  parseAssignmentCsv,
  resolveCsvAssignments,
  type CsvAssignmentRow,
  type CsvResolutionContext,
  type CsvRosterEntry
} from "@/supabase/functions/_shared/csvReviewAssignment";

const GRADING_ROLE = 2;
const INSTRUCTOR_ROLE = 1;
const NO_GRADING_ROLE = 3;

function entry(
  private_profile_id: string,
  user_id: string,
  email: string,
  role: string,
  extra: Partial<CsvRosterEntry> = {}
): CsvRosterEntry {
  return {
    private_profile_id,
    user_id,
    email,
    role,
    disabled: false,
    class_role_id: role === "instructor" ? INSTRUCTOR_ROLE : role === "grader" ? GRADING_ROLE : 10,
    name: email.split("@")[0],
    ...extra
  };
}

/**
 * alice: individual submission 101. bob + carol: group 10, submission 102. dave: no submission.
 * erin: dropped. frank: submission 106 not ready. ta: one user, student profile s-ta (submission
 * 105) and grader profile g-ta. g2 has a grading conflict with carol.
 */
function baseContext(overrides: Partial<CsvResolutionContext> = {}): CsvResolutionContext {
  return {
    roster: [
      entry("s-alice", "u-alice", "alice@school.edu", "student"),
      entry("s-bob", "u-bob", "bob@school.edu", "student"),
      entry("s-carol", "u-carol", "carol@school.edu", "student"),
      entry("s-dave", "u-dave", "dave@school.edu", "student"),
      entry("s-erin", "u-erin", "erin@school.edu", "student", { disabled: true }),
      entry("s-frank", "u-frank", "frank@school.edu", "student"),
      entry("s-ta", "u-ta", "ta@school.edu", "student"),
      entry("g-ta", "u-ta", "ta@school.edu", "grader"),
      entry("g1", "u-g1", "grader1@school.edu", "grader"),
      entry("g2", "u-g2", "grader2@school.edu", "grader"),
      entry("i1", "u-i1", "prof@school.edu", "instructor"),
      entry("g-off", "u-off", "gone@school.edu", "grader", { disabled: true }),
      entry("g-ro", "u-ro", "readonly@school.edu", "grader", { class_role_id: NO_GRADING_ROLE })
    ],
    gradingRoleIds: [GRADING_ROLE, INSTRUCTOR_ROLE],
    activeSubmissions: [
      { id: 101, profile_id: "s-alice", assignment_group_id: null },
      { id: 102, profile_id: "s-bob", assignment_group_id: 10 },
      { id: 105, profile_id: "s-ta", assignment_group_id: null },
      { id: 106, profile_id: "s-frank", assignment_group_id: null, not_ready: true }
    ],
    groupMembers: [
      { assignment_group_id: 10, profile_id: "s-bob" },
      { assignment_group_id: 10, profile_id: "s-carol" }
    ],
    gradingConflicts: [{ grader_profile_id: "g2", student_profile_id: "s-carol" }],
    rubricParts: [
      { id: 1, name: "Design" },
      { id: 2, name: "Testing" }
    ],
    existing: [],
    ...overrides
  };
}

let nextLine = 2;
function row(student_email: string, grader_email: string, rubric_part: string | null = null): CsvAssignmentRow {
  return { line: nextLine++, student_email, grader_email, rubric_part };
}
beforeEach(() => {
  nextLine = 2;
});

describe("parseAssignmentCsv", () => {
  it("normalizes header case, whitespace, hyphens and spaces", () => {
    expect(normalizeCsvHeader("  Student Email ")).toBe("student_email");
    expect(normalizeCsvHeader("GRADER-EMAIL")).toBe("grader_email");
    const parsed = parseAssignmentCsv(" Student Email , GRADER-EMAIL \nalice@school.edu,grader1@school.edu\n");
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toEqual([
      { line: 2, student_email: "alice@school.edu", grader_email: "grader1@school.edu", rubric_part: null }
    ]);
  });

  it("accepts columns in any order, with the optional rubric_part", () => {
    const parsed = parseAssignmentCsv(
      "rubric_part,grader_email,student_email\nDesign,grader1@school.edu,alice@school.edu\n,g@x.edu,b@x.edu"
    );
    expect(parsed.rows).toEqual([
      { line: 2, student_email: "alice@school.edu", grader_email: "grader1@school.edu", rubric_part: "Design" },
      { line: 3, student_email: "b@x.edu", grader_email: "g@x.edu", rubric_part: null }
    ]);
  });

  it("strips a BOM, handles CRLF, quoted commas and quotes, and skips blank lines while keeping line numbers", () => {
    const text =
      '﻿student_email,grader_email,rubric_part\r\n\r\n a@x.edu , g@x.edu ,"Design, part ""A"""\r\n,,\r\nb@x.edu,g@x.edu,\r\n';
    const parsed = parseAssignmentCsv(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toEqual([
      { line: 3, student_email: "a@x.edu", grader_email: "g@x.edu", rubric_part: 'Design, part "A"' },
      { line: 5, student_email: "b@x.edu", grader_email: "g@x.edu", rubric_part: null }
    ]);
  });

  it("keeps rows with missing values so they are reported against their line", () => {
    const parsed = parseAssignmentCsv("student_email,grader_email\nalice@school.edu\n");
    expect(parsed.rows).toEqual([{ line: 2, student_email: "alice@school.edu", grader_email: "", rubric_part: null }]);
  });

  it("reports ignored columns", () => {
    const parsed = parseAssignmentCsv("student_email,grader_email,Notes\na@x.edu,g@x.edu,hi");
    expect(parsed.ignored_columns).toEqual(["Notes"]);
    expect(parsed.rows).toHaveLength(1);
  });

  it("rejects a header without the required columns", () => {
    const parsed = parseAssignmentCsv("email,grader\na@x.edu,g@x.edu");
    expect(parsed.rows).toEqual([]);
    expect(parsed.errors[0]).toMatch(/must name student_email and grader_email/);
  });

  it("rejects duplicate columns, an empty file, an unclosed quote, malformed trailing text after quotes, and too many rows", () => {
    expect(parseAssignmentCsv("student_email,Student Email,grader_email\n").errors[0]).toMatch(/more than once/);
    expect(parseAssignmentCsv("  \n\n").errors).toEqual(["The file is empty"]);
    expect(parseAssignmentCsv('student_email,grader_email\n"a@x.edu,g@x.edu\n').errors[0]).toMatch(
      /Line 2: a quoted value is never closed/
    );
    expect(parseAssignmentCsv('student_email,grader_email\n"s1"@x,g@x.edu\n').errors[0]).toMatch(
      /Line 2: unexpected text after a closing quote/
    );
    expect(parseAssignmentCsv('student_email,grader_email\n"s1" , "g@x.edu" \n').errors).toEqual([]);
    const big = "student_email,grader_email\n" + "a@x.edu,g@x.edu\n".repeat(MAX_CSV_ROWS + 1);
    expect(parseAssignmentCsv(big).errors[0]).toMatch(/at most 5000/);
  });
});

describe("resolveCsvAssignments: individual and group submissions", () => {
  it("resolves an individual student to their active submission and the grader to their staff profile", () => {
    const result = resolveCsvAssignments([row("Alice@School.edu ", " GRADER1@school.edu")], baseContext());
    expect(result.rows[0]).toMatchObject({
      status: "ready",
      errors: [],
      student_profile_id: "s-alice",
      assignee_profile_id: "g1",
      submission_id: 101,
      rubric_part_id: null
    });
    expect(result.drafts).toEqual([{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null }]);
  });

  it("resolves any group member to the group's submission and assigns it once", () => {
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "grader1@school.edu")],
      baseContext()
    );
    expect(result.rows.map((r) => r.status)).toEqual(["ready", "duplicate"]);
    expect(result.rows[1]!.submission_id).toBe(102);
    expect(result.rows[1]!.warnings[0]).toMatch(/Same group submission as line 2/);
    expect(result.drafts).toEqual([{ assignee_profile_id: "g1", submission_id: 102, rubric_part_id: null }]);
    expect(result.summary).toMatchObject({ ready: 1, duplicate: 1, error: 0 });
  });

  it("flags both rows when group members are mapped to different graders, and drafts neither", () => {
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "prof@school.edu")],
      baseContext()
    );
    expect(result.rows.map((r) => r.status)).toEqual(["error", "error"]);
    for (const r of result.rows) {
      expect(r.errors.join(" ")).toMatch(/Members of the same group are mapped to different graders/);
    }
    expect(result.drafts).toEqual([]);
  });

  it("allows different graders for different rubric parts of one group submission", () => {
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu", "Design"), row("carol@school.edu", "prof@school.edu", "testing")],
      baseContext()
    );
    expect(result.rows.map((r) => r.status)).toEqual(["ready", "ready"]);
    expect(result.drafts).toEqual([
      { assignee_profile_id: "g1", submission_id: 102, rubric_part_id: 1 },
      { assignee_profile_id: "i1", submission_id: 102, rubric_part_id: 2 }
    ]);
  });

  it("treats a repeated line as a duplicate", () => {
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu"), row("ALICE@school.edu", "grader1@school.edu")],
      baseContext()
    );
    expect(result.rows[1]).toMatchObject({ status: "duplicate", warnings: ["Repeats line 2"] });
    expect(result.drafts).toHaveLength(1);
  });
});

describe("resolveCsvAssignments: per-row errors", () => {
  it("reports unmatched student and grader emails", () => {
    const result = resolveCsvAssignments([row("nobody@school.edu", "ghost@school.edu")], baseContext());
    expect(result.rows[0]!.status).toBe("error");
    expect(result.rows[0]!.errors).toEqual([
      "No one in this class has the email nobody@school.edu",
      "No one in this class has the email ghost@school.edu"
    ]);
    expect(result.drafts).toEqual([]);
  });

  it("reports every problem on a row, not just the first", () => {
    const result = resolveCsvAssignments([row("nobody@school.edu", "not-an-email", "Nope")], baseContext());
    expect(result.rows[0]!.errors).toHaveLength(3);
    expect(result.rows[0]!.errors[1]).toMatch(/not an email address/);
    expect(result.rows[0]!.errors[2]).toMatch(/Rubric part "Nope" is not a part of this rubric/);
  });

  it("reports empty emails", () => {
    const result = resolveCsvAssignments([row("", "")], baseContext());
    expect(result.rows[0]!.errors).toEqual(["student_email is empty", "grader_email is empty"]);
  });

  it("reports students without an active submission, dropped students, and unready submissions", () => {
    const result = resolveCsvAssignments(
      [
        row("dave@school.edu", "grader1@school.edu"),
        row("erin@school.edu", "grader1@school.edu"),
        row("frank@school.edu", "grader1@school.edu")
      ],
      baseContext()
    );
    expect(result.rows[0]!.errors).toEqual(["dave@school.edu has no active submission for this assignment"]);
    expect(result.rows[1]!.errors[0]).toMatch(/student enrollment is disabled/);
    expect(result.rows[2]!.errors[0]).toMatch(/Submission 106 is not ready for grading/);
    expect(result.drafts).toEqual([]);
  });

  it("reports a group with no active submission", () => {
    const context = baseContext({
      activeSubmissions: baseContext().activeSubmissions.filter((s) => s.id !== 102)
    });
    const result = resolveCsvAssignments([row("carol@school.edu", "grader1@school.edu")], context);
    expect(result.rows[0]!.errors).toEqual(["carol@school.edu's group has no active submission for this assignment"]);
  });

  it("rejects graders who cannot be given reviews and students listed as graders", () => {
    const context = baseContext();
    expect(resolveCsvAssignments([row("alice@school.edu", "gone@school.edu")], context).rows[0]!.errors).toEqual([
      "gone@school.edu's grader/instructor enrollment is disabled"
    ]);
    expect(resolveCsvAssignments([row("alice@school.edu", "readonly@school.edu")], context).rows[0]!.errors).toEqual([
      "readonly@school.edu's class role cannot grade submissions (grade_submissions)"
    ]);
    expect(resolveCsvAssignments([row("alice@school.edu", "bob@school.edu")], context).rows[0]!.errors).toEqual([
      "bob@school.edu is not a grader or instructor in this class"
    ]);
    const staffAsStudent = resolveCsvAssignments([row("grader1@school.edu", "prof@school.edu")], context);
    expect(staffAsStudent.rows[0]!.errors).toEqual([
      "grader1@school.edu is not a student in this class (enrolled as grader)"
    ]);
    expect(staffAsStudent.drafts).toEqual([]);
  });

  it("honors grading conflicts with any member of a group", () => {
    const result = resolveCsvAssignments([row("bob@school.edu", "grader2@school.edu")], baseContext());
    expect(result.rows[0]!.status).toBe("error");
    expect(result.rows[0]!.errors[0]).toMatch(/grader2@school.edu has a grading conflict with carol@school.edu/);
  });

  it("honors a grading conflict recorded against another of the grader's profiles", () => {
    const context = baseContext({ gradingConflicts: [{ grader_profile_id: "s-ta", student_profile_id: "s-alice" }] });
    const result = resolveCsvAssignments([row("alice@school.edu", "ta@school.edu")], context);
    expect(result.rows[0]!.errors[0]).toMatch(/grading conflict/);
  });

  it("never assigns a TA who is also enrolled as a student their own submission", () => {
    const result = resolveCsvAssignments([row("ta@school.edu", "ta@school.edu")], baseContext());
    expect(result.rows[0]!.student_profile_id).toBe("s-ta");
    expect(result.rows[0]!.assignee_profile_id).toBe("g-ta");
    expect(result.rows[0]!.errors).toEqual([
      "ta@school.edu would be grading their own submission (they submitted it or are in its group)"
    ]);
    expect(result.drafts).toEqual([]);
  });

  it("never assigns a group member their group's submission", () => {
    const context = baseContext({
      groupMembers: [...baseContext().groupMembers, { assignment_group_id: 10, profile_id: "s-ta" }]
    });
    const result = resolveCsvAssignments([row("bob@school.edu", "ta@school.edu")], context);
    expect(result.rows[0]!.errors[0]).toMatch(/would be grading their own submission/);
  });
});

describe("resolveCsvAssignments: rubric parts", () => {
  it("matches parts by id or case-insensitive name", () => {
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu", "2"), row("bob@school.edu", "grader1@school.edu", " design ")],
      baseContext()
    );
    expect(result.rows.map((r) => [r.rubric_part_id, r.rubric_part_name])).toEqual([
      [2, "Testing"],
      [1, "Design"]
    ]);
  });

  it("reports an ambiguous part name", () => {
    const context = baseContext({
      rubricParts: [
        { id: 1, name: "Style" },
        { id: 7, name: "style" }
      ]
    });
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu", "Style")], context);
    expect(result.rows[0]!.errors).toEqual(['Rubric part "Style" is ambiguous: use one of the ids 1, 7']);
  });

  it("rejects an ambiguous numeric value that matches one part by id and another by name", () => {
    const context = baseContext({
      rubricParts: [
        { id: 10, name: "11" },
        { id: 11, name: "Testing" }
      ]
    });
    const ambiguous = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu", "11")], context);
    expect(ambiguous.drafts).toEqual([]);
    expect(ambiguous.rows[0]!.status).toBe("error");
    expect(ambiguous.rows[0]!.errors[0]).toMatch(/ambiguous_rubric_part:/);
    expect(ambiguous.rows[0]!.errors[0]).toContain('id 11 ("Testing")');
    expect(ambiguous.rows[0]!.errors[0]).toContain('id 10 (named "11")');

    // Explicit id:<n> disambiguates either part cleanly.
    const explicit = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu", "id:10"), row("bob@school.edu", "grader1@school.edu", "id:11")],
      context
    );
    expect(explicit.rows.map((r) => [r.status, r.rubric_part_id, r.rubric_part_name])).toEqual([
      ["ready", 10, "11"],
      ["ready", 11, "Testing"]
    ]);

    // A part whose own name equals its own id is not ambiguous.
    const selfNamed = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu", "11")],
      baseContext({ rubricParts: [{ id: 11, name: "11" }] })
    );
    expect(selfNamed.rows[0]!.status).toBe("ready");
    expect(selfNamed.rows[0]!.rubric_part_id).toBe(11);
  });

  it("rejects whole-rubric and part rows for the same submission", () => {
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu"), row("alice@school.edu", "grader1@school.edu", "Design")],
      baseContext()
    );
    expect(result.rows.map((r) => r.status)).toEqual(["error", "error"]);
    expect(result.rows[0]!.errors[0]).toMatch(/both a whole-rubric row/);
  });
});

describe("resolveCsvAssignments: existing assignments and re-runs", () => {
  it("leaves work the grader already holds alone, so a re-run creates nothing", () => {
    const context = baseContext({
      existing: [{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null }]
    });
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], context);
    expect(result.rows[0]).toMatchObject({ status: "already_assigned", errors: [] });
    expect(result.drafts).toEqual([]);
  });

  it("is idempotent: applying the drafts and resolving the same rows again yields no drafts", () => {
    const rows = [
      row("alice@school.edu", "grader1@school.edu"),
      row("bob@school.edu", "prof@school.edu", "Design"),
      row("carol@school.edu", "prof@school.edu", "Design"),
      row("carol@school.edu", "grader1@school.edu", "Testing"),
      row("nobody@school.edu", "grader1@school.edu")
    ];
    const first = resolveCsvAssignments(rows, baseContext());
    expect(first.drafts).toHaveLength(3);

    const second = resolveCsvAssignments(rows, baseContext({ existing: first.drafts }));
    expect(second.drafts).toEqual([]);
    expect(second.rows.map((r) => r.status)).toEqual([
      "already_assigned",
      "already_assigned",
      "already_assigned",
      "already_assigned",
      "error"
    ]);
  });

  it("refuses to give work held by another grader to a second one", () => {
    const context = baseContext({
      existing: [
        { assignee_profile_id: "g2", submission_id: 101, rubric_part_id: null },
        { assignee_profile_id: "i1", submission_id: 102, rubric_part_id: 1 }
      ]
    });
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu"), row("bob@school.edu", "grader1@school.edu", "Design")],
      context
    );
    expect(result.rows[0]!.errors).toEqual(["Submission 101 is already assigned to grader2@school.edu; use Reassign"]);
    expect(result.rows[1]!.errors).toEqual([
      'Rubric part "Design" of submission 102 is already assigned to prof@school.edu; use Reassign'
    ]);
    expect(result.drafts).toEqual([]);

    // A whole-rubric row would overlap the existing part assignment, even for its holder.
    const whole = resolveCsvAssignments([row("carol@school.edu", "prof@school.edu")], context);
    expect(whole.rows[0]!.errors[0]).toMatch(/already has rubric-part assignments \(Design\)/);
    expect(whole.drafts).toEqual([]);
  });

  it("treats a part as covered by the same grader's whole-rubric assignment", () => {
    const context = baseContext({
      existing: [{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null }]
    });
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu", "Design")], context);
    expect(result.rows[0]!.status).toBe("already_assigned");
    expect(result.drafts).toEqual([]);
  });

  it("marks a group duplicate already assigned when its first row is", () => {
    const context = baseContext({
      existing: [{ assignee_profile_id: "g1", submission_id: 102, rubric_part_id: null }]
    });
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "grader1@school.edu")],
      context
    );
    expect(result.rows.map((r) => r.status)).toEqual(["already_assigned", "already_assigned"]);
  });

  it("fails a group duplicate along with its first row when that row conflicts with existing work", () => {
    const context = baseContext({
      existing: [{ assignee_profile_id: "i1", submission_id: 102, rubric_part_id: null }]
    });
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "grader1@school.edu")],
      context
    );
    expect(result.rows.map((r) => r.status)).toEqual(["error", "error"]);
    expect(result.rows[1]!.errors[0]).toMatch(/already assigned to prof@school.edu/);
  });
});

describe("resolveCsvAssignments: contradictory group mappings with an invalid grader (Codex P2)", () => {
  it("fails both rows when a groupmate's grader also has a grading conflict, so the other is not assigned", () => {
    // g2 has a grading conflict with carol. Leaving carol's row out of the contradiction check let
    // bob's row through, assigning the group to g1 although the file also named g2.
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "grader2@school.edu")],
      baseContext()
    );
    expect(result.drafts).toEqual([]);
    expect(result.rows.map((r) => r.status)).toEqual(["error", "error"]);
    expect(result.rows[0]!.errors.join(" ")).toMatch(/Members of the same group are mapped to different graders/);
    expect(result.rows[1]!.errors.join(" ")).toMatch(/grading conflict/);
    expect(result.rows[1]!.errors.join(" ")).toMatch(/Members of the same group are mapped to different graders/);
  });

  it("fails both rows when the other grader would be grading their own group's submission", () => {
    // carol's row names bob, a member of the same group, who is also on staff.
    const context = baseContext();
    context.roster.push(entry("g-bob", "u-bob", "bob@school.edu", "grader"));
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "bob@school.edu")],
      context
    );
    expect(result.drafts).toEqual([]);
    expect(result.summary).toMatchObject({ ready: 0, error: 2 });
    expect(result.rows[0]!.errors.join(" ")).toMatch(/different graders/);
  });

  it("fails both rows when the contradicting row's submission is not ready", () => {
    const context = baseContext({
      activeSubmissions: baseContext().activeSubmissions.map((sub) =>
        sub.id === 102 ? { ...sub, not_ready: true } : sub
      )
    });
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "prof@school.edu")],
      context
    );
    expect(result.drafts).toEqual([]);
    expect(result.rows.every((r) => r.errors.some((m) => /different graders/.test(m)))).toBe(true);
  });

  it("fails a whole-rubric row alongside an invalid part row for the same submission", () => {
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "grader2@school.edu", "Design")],
      baseContext()
    );
    expect(result.drafts).toEqual([]);
    expect(result.rows[0]!.errors.join(" ")).toMatch(/both a whole-rubric row/);
  });

  it("fails both rows when a groupmate names an unresolved, disabled, ineligible, or ambiguous grader", () => {
    for (const badGrader of ["nobody@school.edu", "gone@school.edu", "readonly@school.edu", "bob@school.edu"]) {
      const result = resolveCsvAssignments(
        [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", badGrader)],
        baseContext()
      );
      expect(result.drafts).toEqual([]);
      expect(result.rows.map((r) => r.status)).toEqual(["error", "error"]);
      expect(result.rows[0]!.errors.join(" ")).toMatch(/Members of the same group are mapped to different graders/);
      expect(result.rows[1]!.errors.join(" ")).toMatch(/Members of the same group are mapped to different graders/);
    }

    // Ambiguous grader email on one groupmate also contradicts a resolved grader on another.
    const ambigContext = baseContext();
    ambigContext.roster.push(
      entry("g-dup-1", "u-dup-1", "dup@school.edu", "grader"),
      entry("g-dup-2", "u-dup-2", "dup@school.edu", "instructor")
    );
    const ambigResult = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "dup@school.edu")],
      ambigContext
    );
    expect(ambigResult.drafts).toEqual([]);
    expect(ambigResult.rows.map((r) => r.status)).toEqual(["error", "error"]);
    expect(ambigResult.rows[0]!.errors.join(" ")).toMatch(/different graders/);
  });

  it("does not add a spurious different-graders error when groupmates name the exact same unresolved grader", () => {
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "nobody@school.edu"), row("carol@school.edu", "NOBODY@school.edu")],
      baseContext()
    );
    expect(result.drafts).toEqual([]);
    expect(result.rows.map((r) => r.status)).toEqual(["error", "error"]);
    for (const r of result.rows) {
      expect(r.errors.join(" ")).not.toMatch(/different graders/);
    }
  });
});

describe("resolveCsvAssignments: existing review deadline & reopen impact", () => {
  it("surfaces due-date changes and reopening completed work when adding a rubric part to an existing review", () => {
    const oldDue = "2026-09-01T23:59:00.000Z";
    const newDue = "2026-09-10T23:59:00.000Z";
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu", "Testing"), row("bob@school.edu", "prof@school.edu", "Testing")],
      baseContext({
        dueDate: newDue,
        existing: [
          {
            assignee_profile_id: "g1",
            submission_id: 101,
            rubric_part_id: 1,
            due_date: oldDue,
            completed_at: "2026-09-02T12:00:00.000Z"
          },
          {
            assignee_profile_id: "i1",
            submission_id: 102,
            rubric_part_id: 1,
            due_date: newDue,
            completed_at: null
          }
        ]
      })
    );
    expect(result.rows.map((r) => r.status)).toEqual(["ready", "ready"]);
    expect(result.drafts).toHaveLength(2);

    // Row 0: different due date AND completed -> flags both reopen and due-date change.
    expect(result.rows[0]).toMatchObject({
      updates_existing_review: true,
      reopens_completed_review: true,
      existing_due_date: oldDue
    });
    expect(result.rows[0]!.warnings.join(" ")).toMatch(
      /Adds to grader1@school\.edu's existing review assignment \(part: Design\)/
    );
    expect(result.rows[0]!.warnings.join(" ")).toMatch(/will reopen that completed review/);
    expect(result.rows[0]!.warnings.join(" ")).toMatch(
      new RegExp(`will change its due date from ${oldDue} to ${newDue}`)
    );

    // Row 1: same due date, not completed -> still notes adding to existing review without false reopen/date change.
    expect(result.rows[1]).toMatchObject({
      updates_existing_review: true,
      reopens_completed_review: false,
      existing_due_date: newDue
    });
    expect(result.rows[1]!.warnings.join(" ")).toMatch(/Adds to prof@school\.edu's existing review assignment/);
    expect(result.rows[1]!.warnings.join(" ")).not.toMatch(/reopen|change its due date/);
  });
});

describe("resolveCsvAssignments: manual placeholder submissions", () => {
  it("excludes manual placeholder stubs by default and allows them with a warning when opted in", () => {
    const context = baseContext({
      activeSubmissions: baseContext().activeSubmissions.map((sub) =>
        sub.id === 101 ? { ...sub, is_manual_placeholder: true } : sub
      )
    });

    const excluded = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], context);
    expect(excluded.drafts).toEqual([]);
    expect(excluded.rows[0]!.status).toBe("error");
    expect(excluded.rows[0]!.errors[0]).toMatch(/manual placeholder stub.*--include-non-submitters/);

    const included = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], {
      ...context,
      includeManualPlaceholders: true
    });
    expect(included.drafts).toEqual([{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null }]);
    expect(included.rows[0]!.status).toBe("ready");
    expect(included.rows[0]!.warnings[0]).toMatch(/manual placeholder stub/);
  });
});

describe("applyCsvWriteSkips: per-row write outcomes", () => {
  it("marks RPC-skipped drafts and their duplicates as errors and updates summary counts", () => {
    const resolution = resolveCsvAssignments(
      [
        row("alice@school.edu", "grader1@school.edu", "Design"),
        row("alice@school.edu", "grader1@school.edu", "Testing"),
        row("bob@school.edu", "grader1@school.edu"),
        row("carol@school.edu", "grader1@school.edu")
      ],
      baseContext()
    );
    expect(resolution.summary).toMatchObject({ ready: 3, duplicate: 1, error: 0 });

    const updated = applyCsvWriteSkips(resolution, {
      alreadyCoveredSlots: [{ submission_id: 101, rubric_part_id: 1 }],
      conflictSubmissionIds: [102]
    });
    // Submission 101 part 1 (Design) was skipped concurrently; part 2 (Testing) succeeded;
    // Submission 102 (bob + carol duplicate) was skipped for a grading conflict.
    expect(updated.rows.map((r) => r.status)).toEqual(["error", "ready", "error", "error"]);
    expect(updated.rows[0]!.errors[0]).toMatch(/already assigned to another grader concurrently/);
    expect(updated.rows[1]!.errors).toEqual([]);
    expect(updated.rows[2]!.errors[0]).toMatch(/grading conflict was recorded before the write/);
    expect(updated.rows[3]!.errors[0]).toMatch(/grading conflict was recorded before the write/);
    expect(updated.summary).toEqual({
      rows: 4,
      ready: 1,
      duplicate: 0,
      already_assigned: 0,
      stale_assignment: 0,
      error: 3
    });
  });

  it("matches conflict/auto-assigned/unready/retarget skips at the individual draft level so sibling parts on the same submission stay ready", () => {
    const resolution = resolveCsvAssignments(
      [
        row("alice@school.edu", "grader1@school.edu", "Design"),
        row("alice@school.edu", "prof@school.edu", "Testing"),
        row("bob@school.edu", "grader1@school.edu", "Design"),
        row("carol@school.edu", "prof@school.edu", "Testing")
      ],
      baseContext()
    );
    expect(resolution.summary).toMatchObject({ ready: 4, error: 0 });

    // Submission 101: only prof (part 2) hit a grading conflict; grader1 (part 1) succeeded.
    // Submission 102: only grader1 (part 1) was skipped by automation; prof (part 2) succeeded.
    const updated = applyCsvWriteSkips(resolution, {
      conflictSlots: [{ submission_id: 101, assignee_profile_id: "i1", rubric_part_id: 2 }],
      conflictSubmissionIds: [101],
      autoAssignedSlots: [{ submission_id: 102, assignee_profile_id: "g1", rubric_part_id: 1 }],
      autoAssignedSubmissionIds: [102],
      unreadySlots: [],
      alreadyCoveredSlots: [],
      retargetRemovedSlots: []
    });

    expect(updated.rows.map((r) => r.status)).toEqual(["ready", "error", "error", "ready"]);
    expect(updated.rows[0]!.errors).toEqual([]);
    expect(updated.rows[1]!.errors[0]).toMatch(/grading conflict was recorded before the write/);
    expect(updated.rows[2]!.errors[0]).toMatch(/grading automation assigned this submission/);
    expect(updated.rows[3]!.errors).toEqual([]);
    expect(updated.summary).toEqual({
      rows: 4,
      ready: 2,
      duplicate: 0,
      already_assigned: 0,
      stale_assignment: 0,
      error: 2
    });
  });
});

describe("resolveCsvAssignments: assignments on superseded submissions (Codex P2)", () => {
  it("reports the grader's stale assignment instead of calling the active submission already assigned", () => {
    // alice resubmitted: g1's review still points at 99, which 101 superseded.
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu")],
      baseContext({
        existing: [{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null, stale_submission_id: 99 }]
      })
    );
    expect(result.rows[0]!.status).toBe("stale_assignment");
    expect(result.rows[0]!.errors.join(" ")).toMatch(/superseded submission 99, not on the current submission 101/);
    expect(result.drafts).toEqual([]);
    expect(result.summary).toMatchObject({ already_assigned: 0, stale_assignment: 1, error: 0 });
  });

  it("still reports active coverage as already assigned", () => {
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu")],
      baseContext({
        existing: [{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null, stale_submission_id: null }]
      })
    );
    expect(result.rows[0]!.status).toBe("already_assigned");
    expect(result.summary).toMatchObject({ already_assigned: 1, stale_assignment: 0 });
  });

  it("does not draft the active submission for another grader while a stale assignment holds the work", () => {
    const result = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu"), row("bob@school.edu", "grader1@school.edu")],
      baseContext({
        existing: [{ assignee_profile_id: "g2", submission_id: 101, rubric_part_id: null, stale_submission_id: 99 }]
      })
    );
    expect(result.rows[0]!.status).toBe("stale_assignment");
    expect(result.rows[0]!.errors.join(" ")).toMatch(
      /still assigned to grader2@school.edu on superseded submission 99/
    );
    expect(result.rows[1]!.status).toBe("ready");
    expect(result.drafts).toEqual([{ assignee_profile_id: "g1", submission_id: 102, rubric_part_id: null }]);
  });

  it("applies rubric-part overlap: a stale part blocks only its own part, a stale whole rubric blocks every part", () => {
    const partOnly = resolveCsvAssignments(
      [
        row("alice@school.edu", "grader1@school.edu", "Design"),
        row("alice@school.edu", "grader1@school.edu", "Testing")
      ],
      baseContext({
        existing: [{ assignee_profile_id: "g2", submission_id: 101, rubric_part_id: 1, stale_submission_id: 99 }]
      })
    );
    expect(partOnly.rows.map((r) => r.status)).toEqual(["stale_assignment", "ready"]);
    expect(partOnly.drafts).toEqual([{ assignee_profile_id: "g1", submission_id: 101, rubric_part_id: 2 }]);

    const whole = resolveCsvAssignments(
      [row("alice@school.edu", "grader1@school.edu", "Testing")],
      baseContext({
        existing: [{ assignee_profile_id: "g2", submission_id: 101, rubric_part_id: null, stale_submission_id: 99 }]
      })
    );
    expect(whole.rows[0]!.status).toBe("stale_assignment");
  });

  it("gives a group duplicate the status of its stale first row", () => {
    const result = resolveCsvAssignments(
      [row("bob@school.edu", "grader1@school.edu"), row("carol@school.edu", "grader1@school.edu")],
      baseContext({
        existing: [{ assignee_profile_id: "g1", submission_id: 102, rubric_part_id: null, stale_submission_id: 98 }]
      })
    );
    expect(result.rows.map((r) => r.status)).toEqual(["stale_assignment", "stale_assignment"]);
    expect(result.drafts).toEqual([]);
  });

  it("keeps the superseded submission id when flattening existing coverage for the CSV resolver", () => {
    const rows = [
      // On the active submission.
      {
        assignee: "g1",
        rawSubmissionId: 101,
        submission: { is_active: true, profile_id: "s-alice", assignment_group_id: null },
        rubricPartIds: []
      },
      // On superseded submission 98 of group 10, whose active submission is 102.
      {
        assignee: "g2",
        rawSubmissionId: 98,
        submission: { is_active: false, profile_id: "s-bob", assignment_group_id: 10 },
        rubricPartIds: [1, 2]
      }
    ];
    const index = new Map([
      ["p:s-alice", 101],
      ["g:10", 102],
      ["p:s-bob", 102]
    ]);
    expect(flattenExistingCoverageWithStaleness(rows, index)).toEqual([
      { assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null, stale_submission_id: null },
      { assignee_profile_id: "g2", submission_id: 102, rubric_part_id: 1, stale_submission_id: 98 },
      { assignee_profile_id: "g2", submission_id: 102, rubric_part_id: 2, stale_submission_id: 98 }
    ]);
    // The --file path's coverage keeps its old shape.
    expect(flattenExistingCoverage(rows, index)).toEqual([
      { assignee_profile_id: "g1", submission_id: 101, rubric_part_id: null },
      { assignee_profile_id: "g2", submission_id: 102, rubric_part_id: 1 },
      { assignee_profile_id: "g2", submission_id: 102, rubric_part_id: 2 }
    ]);
  });

  it("loads stale-aware coverage, review metadata, readiness, and manual placeholders in loadCsvResolutionContext", async () => {
    const tables: Record<string, unknown[]> = {
      user_roles: [
        {
          private_profile_id: "s-alice",
          user_id: "u-alice",
          role: "student",
          disabled: false,
          class_role_id: 10,
          users: { email: "alice@school.edu", name: "Alice" }
        },
        {
          private_profile_id: "s-bob",
          user_id: "u-bob",
          role: "student",
          disabled: false,
          class_role_id: 10,
          users: { email: "bob@school.edu", name: "Bob" }
        },
        {
          private_profile_id: "g1",
          user_id: "u-g1",
          role: "grader",
          disabled: false,
          class_role_id: GRADING_ROLE,
          users: { email: "grader1@school.edu", name: "Grader 1" }
        }
      ],
      submissions: [
        {
          id: 101,
          profile_id: "s-alice",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "upload",
          run_number: 1
        },
        {
          id: 102,
          profile_id: "s-bob",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "manual",
          run_number: 0
        }
      ],
      assignment_groups_members: [],
      grading_conflicts: [],
      rubric_parts: [
        { id: 1, name: "Design" },
        { id: 2, name: "Testing" }
      ],
      review_assignments: [
        {
          assignee_profile_id: "g1",
          submission_id: 99,
          due_date: "2026-09-01T00:00:00.000Z",
          completed_at: "2026-09-02T00:00:00.000Z",
          review_assignment_rubric_parts: [{ rubric_part_id: 1 }],
          submissions: { is_active: false, profile_id: "s-alice", assignment_group_id: null }
        }
      ],
      submission_files: [{ submission_id: 101 }],
      exam_scanned_submissions: [],
      workflow_run_error: []
    };
    const makeChain = (table: string) => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        is: () => builder,
        order: () => builder,
        range: () => Promise.resolve({ data: tables[table] ?? [], error: null }),
        limit: () => builder,
        then: (onFulfilled: (value: { data: unknown[]; error: null }) => unknown) =>
          Promise.resolve({ data: tables[table] ?? [], error: null }).then(onFulfilled)
      };
      return builder;
    };
    const fakeSupabase = {
      from: (table: string) => makeChain(table),
      rpc: () => makeChain("deferred")
    };

    const ctx = await loadCsvResolutionContext(fakeSupabase as never, {
      classId: 1,
      assignmentId: 7,
      rubricId: 3,
      gradingRoleIds: new Set([GRADING_ROLE]),
      assignmentRepoMode: "upload",
      includeManualPlaceholders: false,
      dueDate: "2026-09-10T00:00:00.000Z"
    });
    expect(ctx.existing).toEqual([
      {
        assignee_profile_id: "g1",
        submission_id: 101,
        rubric_part_id: 1,
        stale_submission_id: 99,
        due_date: "2026-09-01T00:00:00.000Z",
        completed_at: "2026-09-02T00:00:00.000Z"
      }
    ]);
    expect(ctx.activeSubmissions).toEqual([
      { id: 101, profile_id: "s-alice", assignment_group_id: null, not_ready: false, is_manual_placeholder: false },
      { id: 102, profile_id: "s-bob", assignment_group_id: null, not_ready: false, is_manual_placeholder: true }
    ]);

    // On a no_submission assignment, manual submissions are NOT treated as placeholder stubs.
    const noSubCtx = await loadCsvResolutionContext(fakeSupabase as never, {
      classId: 1,
      assignmentId: 7,
      rubricId: 3,
      gradingRoleIds: new Set([GRADING_ROLE]),
      assignmentRepoMode: "no_submission"
    });
    expect(noSubCtx.activeSubmissions[1]!.is_manual_placeholder).toBe(false);
  });
});

describe("CSV readiness: the full rules on both paths (Codex P2)", () => {
  /** A client whose lookups report: 201 and 202 have no files; 204's exam scan is not finalized. */
  function readinessClient(): ReadinessClient {
    const answers: Record<string, unknown[]> = {
      submission_files: [{ submission_id: 203 }],
      exam_scanned_submissions: [{ submission_id: 204 }],
      workflow_run_error: [],
      deferred: []
    };
    const chain = (source: string) => {
      const builder = {
        select: () => builder,
        in: () => builder,
        is: () => builder,
        order: () => builder,
        range: () => builder,
        limit: () => builder,
        then: (onFulfilled: (value: { data: unknown[]; error: null }) => unknown) =>
          Promise.resolve({ data: answers[source] ?? [], error: null }).then(onFulfilled)
      };
      return builder;
    };
    return {
      from: (table: string) => chain(table),
      rpc: () => chain("deferred")
    } as unknown as ReadinessClient;
  }

  it("flags an empty upload and an unfinalized exam scan, which ingestion_pending alone misses", async () => {
    const submissions = [
      {
        id: 201,
        profile_id: "s-alice",
        assignment_group_id: null,
        ingestion_pending: false,
        submitted_via: "upload",
        run_number: 1
      },
      {
        id: 202,
        profile_id: "s-bob",
        assignment_group_id: 10,
        ingestion_pending: false,
        submitted_via: "pr",
        run_number: 1
      },
      {
        id: 203,
        profile_id: "s-ta",
        assignment_group_id: null,
        ingestion_pending: false,
        submitted_via: "upload",
        run_number: 1
      },
      {
        id: 204,
        profile_id: "s-frank",
        assignment_group_id: null,
        ingestion_pending: false,
        submitted_via: "manual",
        run_number: 0
      }
    ];
    const unready = await findUnreadyActiveSubmissionIds(readinessClient(), submissions, 7);
    expect([...unready].sort()).toEqual([201, 202, 204]);

    const result = resolveCsvAssignments(
      [
        row("alice@school.edu", "grader1@school.edu"),
        row("bob@school.edu", "grader1@school.edu"),
        row("ta@school.edu", "grader1@school.edu"),
        row("frank@school.edu", "grader1@school.edu")
      ],
      baseContext({
        activeSubmissions: submissions.map((sub) => ({
          id: sub.id,
          profile_id: sub.profile_id,
          assignment_group_id: sub.assignment_group_id,
          not_ready: unready.has(sub.id)
        }))
      })
    );
    expect(result.rows.map((r) => r.status)).toEqual(["error", "error", "ready", "error"]);
    expect(result.rows[0]!.errors.join(" ")).toMatch(/not ready for grading/);
    expect(result.drafts).toEqual([{ assignee_profile_id: "g1", submission_id: 203, rubric_part_id: null }]);
  });

  it("is the function the web page re-exports", async () => {
    const lib = await import("@/lib/gradingAutomation");
    const unready = await lib.findUnreadyActiveSubmissionIds(
      readinessClient() as never,
      [{ id: 201, submitted_via: "upload", ingestion_pending: false, run_number: 1 }],
      7
    );
    expect([...unready]).toEqual([201]);
  });
});

describe("resolveCsvAssignments: ambiguous emails (Codex P1)", () => {
  it("rejects a student email shared by two active students instead of picking the first", () => {
    const context = baseContext();
    context.roster.push(entry("s-alice2", "u-alice2", " ALICE@school.edu ", "student"));
    context.activeSubmissions.push({ id: 107, profile_id: "s-alice2", assignment_group_id: null });
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], context);
    expect(result.drafts).toEqual([]);
    expect(result.rows[0]!.status).toBe("error");
    expect(result.rows[0]!.student_profile_id).toBeNull();
    expect(result.rows[0]!.submission_id).toBeNull();
    expect(result.rows[0]!.errors.join("\n")).toMatch(
      /^ambiguous_student_email: 2 active students .* alice@school\.edu; .*explicit profile-ID manifest/
    );
  });

  it("still resolves a student whose shared email belongs to a dropped enrollment", () => {
    const context = baseContext();
    context.roster.push(entry("s-alice-old", "u-alice-old", "alice@school.edu", "student", { disabled: true }));
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], context);
    expect(result.rows[0]!.status).toBe("ready");
    expect(result.rows[0]!.student_profile_id).toBe("s-alice");
  });

  it("rejects a grader email shared by two eligible staff members instead of picking the first", () => {
    const context = baseContext();
    context.roster.push(entry("g1-dup", "u-g1-dup", "Grader1@School.edu", "instructor"));
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], context);
    expect(result.drafts).toEqual([]);
    expect(result.rows[0]!.status).toBe("error");
    expect(result.rows[0]!.assignee_profile_id).toBeNull();
    expect(result.rows[0]!.errors.join("\n")).toMatch(
      /^ambiguous_grader_email: 2 staff members .* grader1@school\.edu; .*explicit profile-ID manifest/
    );
  });

  it("still resolves a grader whose shared email belongs to a disabled or non-grading staff row", () => {
    const context = baseContext();
    context.roster.push(
      entry("g1-off", "u-g1-off", "grader1@school.edu", "grader", { disabled: true }),
      entry("g1-ro", "u-g1-ro", "grader1@school.edu", "grader", { class_role_id: NO_GRADING_ROLE })
    );
    const result = resolveCsvAssignments([row("alice@school.edu", "grader1@school.edu")], context);
    expect(result.rows[0]!.status).toBe("ready");
    expect(result.rows[0]!.assignee_profile_id).toBe("g1");
  });
});

describe("parseAssignmentCsv: rows wider than the header (Codex P2)", () => {
  it("rejects a row with more values than the header instead of dropping the surplus", () => {
    const parsed = parseAssignmentCsv(
      "student_email,grader_email\nalice@school.edu,grader1@school.edu\nbob@school.edu,grader1@school.edu,Design\n"
    );
    expect(parsed.rows).toEqual([]);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toMatch(/A row has more values than the header's 2 columns \(line 3: 3 values\)/);
  });

  it("counts every overlong row but lists only the first few", () => {
    const parsed = parseAssignmentCsv("student_email,grader_email\n" + "a@x.edu,g@x.edu,extra\n".repeat(10));
    expect(parsed.rows).toEqual([]);
    expect(parsed.errors[0]).toMatch(/^10 rows have more values/);
    expect(parsed.errors[0]).toContain("line 2: 3 values, line 3: 3 values, line 4: 3 values and 7 more");
  });

  it("allows trailing empty values, which change nothing", () => {
    const parsed = parseAssignmentCsv("student_email,grader_email\na@x.edu,g@x.edu,\nb@x.edu,g@x.edu, ,\n");
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
  });
});

describe("contradictory-row diagnostics stay bounded (Codex P2)", () => {
  it("sampleList lists at most MAX_LISTED_EXAMPLES items and counts the rest", () => {
    expect(MAX_LISTED_EXAMPLES).toBe(3);
    expect(sampleList(["a", "b"])).toBe("a, b");
    expect(sampleList(["a", "b", "c"])).toBe("a, b, c");
    expect(sampleList(["a", "b", "c", "d", "e"])).toBe("a, b, c and 2 more");
  });

  it("caps the listing when many rows map one group submission to different graders", () => {
    const rows: CsvAssignmentRow[] = [];
    for (let i = 0; i < 2000; i++) {
      rows.push(
        row(i % 2 === 0 ? "bob@school.edu" : "carol@school.edu", i % 2 === 0 ? "grader1@school.edu" : "prof@school.edu")
      );
    }
    const result = resolveCsvAssignments(rows, baseContext());
    expect(result.drafts).toEqual([]);
    const message = result.rows[0]!.errors.find((e) => e.includes("mapped to different graders"))!;
    expect(message).toMatch(/line 2 .*, line 3 .*, line 4 .* and 1997 more$/);
    expect((message.match(/line \d+/g) ?? []).length).toBe(3);
    // Linear, not quadratic: every row carries one short message.
    const total = result.rows.reduce((sum, r) => sum + r.errors.join("").length, 0);
    expect(total).toBeLessThan(rows.length * 400);
  });

  it("caps the line lists in a whole-rubric vs rubric-part conflict", () => {
    const rows: CsvAssignmentRow[] = [];
    for (let i = 0; i < 6; i++) rows.push(row("alice@school.edu", "grader1@school.edu"));
    for (let i = 0; i < 6; i++) rows.push(row("alice@school.edu", "grader1@school.edu", "Design"));
    const result = resolveCsvAssignments(rows, baseContext());
    const message = result.rows[0]!.errors.find((e) => e.includes("both a whole-rubric row"))!;
    expect(message).toContain("whole-rubric row (line 2, 3, 4 and 3 more)");
    expect(message).toContain("rubric-part rows (line 8, 9, 10 and 3 more)");
  });
});
