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

import {
  MAX_CSV_ROWS,
  normalizeCsvHeader,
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

  it("rejects duplicate columns, an empty file, an unclosed quote, and too many rows", () => {
    expect(parseAssignmentCsv("student_email,Student Email,grader_email\n").errors[0]).toMatch(/more than once/);
    expect(parseAssignmentCsv("  \n\n").errors).toEqual(["The file is empty"]);
    expect(parseAssignmentCsv('student_email,grader_email\n"a@x.edu,g@x.edu\n').errors[0]).toMatch(
      /Line 2: a quoted value is never closed/
    );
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
    const result = resolveCsvAssignments(
      [
        row("alice@school.edu", "gone@school.edu"),
        row("alice@school.edu", "readonly@school.edu"),
        row("alice@school.edu", "bob@school.edu"),
        row("grader1@school.edu", "prof@school.edu")
      ],
      baseContext()
    );
    expect(result.rows[0]!.errors).toEqual(["gone@school.edu's grader/instructor enrollment is disabled"]);
    expect(result.rows[1]!.errors).toEqual([
      "readonly@school.edu's class role cannot grade submissions (grade_submissions)"
    ]);
    expect(result.rows[2]!.errors).toEqual(["bob@school.edu is not a grader or instructor in this class"]);
    expect(result.rows[3]!.errors).toEqual(["grader1@school.edu is not a student in this class (enrolled as grader)"]);
    expect(result.drafts).toEqual([]);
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
