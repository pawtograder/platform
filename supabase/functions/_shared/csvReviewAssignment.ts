/**
 * Grader assignment from a CSV of student and grader emails (#1205).
 *
 * `pawtograder reviews assign --csv` and the CSV import on the Bulk Assign Grading page both use
 * this module, so a file resolves to the same assignments and the same per-row problems on
 * either path. Each caller loads a {@link CsvResolutionContext} with its own client (the Edge
 * Function with the service-role client after checking `manage_review_assignments`, the page with
 * the staff member's own client) and hands it here. The resulting drafts are written through
 * `bulk_assign_reviews` on both paths.
 *
 * The module has no imports, so it runs under Deno, Next.js and Jest alike. Readiness of the
 * active submissions is decided by both callers with `findUnreadyActiveSubmissionIds`
 * (`./submissionReadiness.ts`), the rules `bulk_assign_reviews` applies.
 *
 * File format: a header row naming `student_email` and `grader_email`, optionally `rubric_part`
 * (a rubric part name or id). Header names ignore case, surrounding whitespace, and the
 * difference between spaces, hyphens and underscores. A row with no `rubric_part` assigns the
 * whole rubric.
 */

/** Rows accepted in one file. A class roster is far below this. */
export const MAX_CSV_ROWS = 5000;

export interface CsvAssignmentRow {
  /** 1-based line number in the file, counting the header, for messages. */
  line: number;
  student_email: string;
  grader_email: string;
  /** Rubric part name or id, or null for the whole rubric. */
  rubric_part: string | null;
}

export interface ParsedAssignmentCsv {
  rows: CsvAssignmentRow[];
  /** Problems with the file as a whole (missing header, too many rows). Nothing resolves when set. */
  errors: string[];
  /** Columns that were present but ignored. */
  ignored_columns: string[];
}

/** One field-split record, with the line it started on. */
interface RawRecord {
  line: number;
  fields: string[];
}

/** RFC 4180 records: quoted fields may hold commas, doubled quotes and line breaks. */
function splitCsvRecords(text: string): { records: RawRecord[]; unterminatedQuoteLine: number | null } {
  const records: RawRecord[] = [];
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let quoteStartLine = 1;
  let fieldStarted = false;

  const endRecord = () => {
    fields.push(field);
    records.push({ line: recordLine, fields });
    fields = [];
    field = "";
    fieldStarted = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.trim() === "") {
      // An opening quote, possibly after stray spaces, which are dropped with it.
      field = "";
      inQuotes = true;
      fieldStarted = true;
      quoteStartLine = line;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
      fieldStarted = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes) return { records, unterminatedQuoteLine: quoteStartLine };
  if (fieldStarted || field !== "" || fields.length > 0) endRecord();
  return { records, unterminatedQuoteLine: null };
}

/** `Student Email`, ` student-email `, and `STUDENT_EMAIL` all name the same column. */
export function normalizeCsvHeader(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/** Emails are compared trimmed and case-insensitively. */
export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

/** Examples listed in one message before the rest are counted, so a large file cannot blow up a message. */
export const MAX_LISTED_EXAMPLES = 3;

/** `a, b, c and 4 more`: at most {@link MAX_LISTED_EXAMPLES} items, then a count of the rest. */
export function sampleList(items: string[], limit: number = MAX_LISTED_EXAMPLES): string {
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} and ${items.length - limit} more`;
}

/**
 * Parses `student_email,grader_email[,rubric_part]`. Blank lines are skipped. Row values are
 * trimmed; empty values are kept so the resolver can report them against their line.
 */
export function parseAssignmentCsv(text: string): ParsedAssignmentCsv {
  const errors: string[] = [];
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const { records, unterminatedQuoteLine } = splitCsvRecords(stripped);
  if (unterminatedQuoteLine !== null) {
    return {
      rows: [],
      errors: [`Line ${unterminatedQuoteLine}: a quoted value is never closed`],
      ignored_columns: []
    };
  }

  const nonBlank = records.filter((record) => record.fields.some((value) => value.trim() !== ""));
  if (nonBlank.length === 0) {
    return { rows: [], errors: ["The file is empty"], ignored_columns: [] };
  }

  const [header, ...body] = nonBlank;
  const columns = header!.fields.map(normalizeCsvHeader);
  const indexOf = (name: string) => columns.indexOf(name);

  const duplicates = [...new Set(columns.filter((name, i) => name !== "" && columns.indexOf(name) !== i))];
  if (duplicates.length > 0) {
    errors.push(`The header names these columns more than once: ${duplicates.join(", ")}`);
  }
  const studentIndex = indexOf("student_email");
  const graderIndex = indexOf("grader_email");
  const partIndex = indexOf("rubric_part");
  if (studentIndex < 0 || graderIndex < 0) {
    const missing = [studentIndex < 0 ? "student_email" : null, graderIndex < 0 ? "grader_email" : null].filter(
      (name): name is string => name !== null
    );
    errors.push(
      `The header row must name ${missing.join(" and ")} (found: ${
        header!.fields.map((h) => h.trim()).join(", ") || "nothing"
      }). Expected student_email,grader_email[,rubric_part]`
    );
  }
  if (body.length > MAX_CSV_ROWS) {
    errors.push(`The file has ${body.length} rows; at most ${MAX_CSV_ROWS} are accepted at once`);
  }

  const known = new Set(["student_email", "grader_email", "rubric_part"]);
  const ignored_columns = header!.fields
    .map((raw, i) => ({ raw: raw.trim(), name: columns[i]! }))
    .filter((column) => column.name !== "" && !known.has(column.name))
    .map((column) => column.raw);

  // A row with more values than the header has columns is misaligned (an unquoted comma in a value,
  // or a column the header does not name). Dropping the surplus could turn a rubric-part row into a
  // whole-rubric assignment, so the file is rejected. Trailing empty values, as some spreadsheet
  // exports write, change nothing and are allowed.
  const overlong = body.filter((record) =>
    record.fields.slice(header!.fields.length).some((value) => value.trim() !== "")
  );
  if (overlong.length > 0) {
    errors.push(
      `${overlong.length === 1 ? "A row has" : `${overlong.length} rows have`} more values than the header's ` +
        `${header!.fields.length} columns (${sampleList(
          overlong.map((record) => `line ${record.line}: ${record.fields.length} values`)
        )}). Quote values that contain commas, or name every column in the header`
    );
  }

  if (errors.length > 0) return { rows: [], errors, ignored_columns };

  const valueAt = (fields: string[], index: number) => (index >= 0 ? (fields[index] ?? "").trim() : "");
  const rows = body.map((record) => {
    const part = valueAt(record.fields, partIndex);
    return {
      line: record.line,
      student_email: valueAt(record.fields, studentIndex),
      grader_email: valueAt(record.fields, graderIndex),
      rubric_part: part === "" ? null : part
    };
  });
  return { rows, errors, ignored_columns };
}

// ── Resolution ────────────────────────────────────────────────────────────────

/** One `user_roles` row of the class, with the user's email. Include disabled rows. */
export interface CsvRosterEntry {
  private_profile_id: string;
  user_id: string;
  email: string | null;
  role: string;
  disabled: boolean;
  class_role_id: number | null;
  name?: string | null;
}

/** An active submission of the assignment. */
export interface CsvActiveSubmission {
  id: number;
  profile_id: string | null;
  assignment_group_id: number | null;
  /**
   * The submission cannot be graded yet. Both callers set this from `findUnreadyActiveSubmissionIds`
   * (`ingestion_pending`, an upload or pull request with no files, a push-direct run with a workflow
   * error, an unfinalized exam scan, a newer submission still syncing), the rules
   * `bulk_assign_reviews` applies when it skips a draft.
   */
  not_ready?: boolean;
}

/** An existing assignment, in active submission ids, one entry per rubric part (null = whole rubric). */
export interface CsvExistingAssignment {
  assignee_profile_id: string;
  /** The owner's active submission. */
  submission_id: number;
  rubric_part_id: number | null;
  /**
   * Set when the review assignment still points at a superseded submission: that submission's id.
   * `submission_id` is then the owner's active submission it was mapped onto. Absent or null when
   * the assignment is on the active submission.
   */
  stale_submission_id?: number | null;
}

export interface CsvResolutionContext {
  roster: CsvRosterEntry[];
  /** Class roles holding `grade_submissions`; `bulk_assign_reviews` accepts only staff on one. */
  gradingRoleIds: Iterable<number>;
  /** Active submissions of the assignment. */
  activeSubmissions: CsvActiveSubmission[];
  /** Members of this assignment's groups. */
  groupMembers: Array<{ assignment_group_id: number; profile_id: string }>;
  gradingConflicts: Array<{ grader_profile_id: string; student_profile_id: string }>;
  /** Parts of the rubric being assigned. */
  rubricParts: Array<{ id: number; name: string }>;
  /**
   * Existing assignments for the rubric, remapped onto active submissions, with the superseded
   * submission kept in `stale_submission_id` for those that still point at one.
   */
  existing: CsvExistingAssignment[];
}

/**
 * `ready`: drafted. `duplicate`: the same work as an earlier row (another member of the same group
 * mapped to the same grader, or a repeated line), so nothing more is drafted. `already_assigned`:
 * the grader already holds this work on the active submission, so re-running a file changes
 * nothing. `stale_assignment`: not drafted, because a review assignment for this work still points
 * at a superseded submission (see `errors`). `bulk_assign_reviews` moves such an assignment only
 * when a draft names the superseded submission, so a draft for the active one would leave it in
 * place: the same grader would hold the work twice, or two graders would. It needs repair first.
 * `error`: not drafted; see `errors`.
 */
export type CsvRowStatus = "ready" | "duplicate" | "already_assigned" | "stale_assignment" | "error";

export interface CsvRowResult {
  line: number;
  student_email: string;
  grader_email: string;
  rubric_part: string | null;
  status: CsvRowStatus;
  errors: string[];
  warnings: string[];
  student_profile_id: string | null;
  student_name: string | null;
  assignee_profile_id: string | null;
  grader_name: string | null;
  submission_id: number | null;
  assignment_group_id: number | null;
  rubric_part_id: number | null;
  rubric_part_name: string | null;
}

export interface CsvDraft {
  assignee_profile_id: string;
  submission_id: number;
  rubric_part_id: number | null;
}

export interface CsvResolution {
  rows: CsvRowResult[];
  /** What to send to `bulk_assign_reviews`: one per distinct (submission, rubric part). */
  drafts: CsvDraft[];
  summary: {
    rows: number;
    ready: number;
    duplicate: number;
    already_assigned: number;
    stale_assignment: number;
    error: number;
  };
}

const STAFF_ROLES = new Set(["grader", "instructor"]);
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+$/;

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Resolves each row to (submission, grader, rubric part) and validates it against the same rules
 * as the round-robin and `--file` paths: the grader must be an active grader or instructor whose
 * role holds `grade_submissions`; nobody grades their own or their group's submission (checked per
 * user, so a TA also enrolled as a student is caught under either profile); grading conflicts are
 * honored; the submission must be active and ready; and no row may narrow, duplicate, or contradict
 * existing work. Every problem with a row is reported, not just the first.
 */
export function resolveCsvAssignments(rows: CsvAssignmentRow[], context: CsvResolutionContext): CsvResolution {
  const gradingRoleIds = new Set(context.gradingRoleIds);

  const rosterByEmail = new Map<string, CsvRosterEntry[]>();
  const userByProfile = new Map<string, string>();
  const profilesByUser = new Map<string, string[]>();
  const rosterByProfile = new Map<string, CsvRosterEntry>();
  for (const entry of context.roster) {
    const email = normalizeEmail(entry.email);
    if (email) push(rosterByEmail, email, entry);
    rosterByProfile.set(entry.private_profile_id, entry);
    if (entry.user_id) {
      userByProfile.set(entry.private_profile_id, entry.user_id);
      push(profilesByUser, entry.user_id, entry.private_profile_id);
    }
  }
  const siblingProfiles = (profileId: string): string[] => {
    const userId = userByProfile.get(profileId);
    return userId ? (profilesByUser.get(userId) ?? [profileId]) : [profileId];
  };
  const describe = (profileId: string): string => {
    const entry = rosterByProfile.get(profileId);
    return entry?.email ?? entry?.name ?? profileId;
  };

  const groupByMember = new Map<string, number>();
  const membersByGroup = new Map<number, string[]>();
  for (const member of context.groupMembers) {
    groupByMember.set(member.profile_id, member.assignment_group_id);
    push(membersByGroup, member.assignment_group_id, member.profile_id);
  }

  const submissionByGroup = new Map<number, CsvActiveSubmission>();
  const individualSubmissionByProfile = new Map<string, CsvActiveSubmission>();
  const submissionById = new Map<number, CsvActiveSubmission>();
  for (const submission of context.activeSubmissions) {
    submissionById.set(submission.id, submission);
    if (submission.assignment_group_id != null) submissionByGroup.set(submission.assignment_group_id, submission);
    else if (submission.profile_id) individualSubmissionByProfile.set(submission.profile_id, submission);
  }

  const conflictGradersByStudent = new Map<string, Set<string>>();
  for (const conflict of context.gradingConflicts) {
    const set = conflictGradersByStudent.get(conflict.student_profile_id) ?? new Set<string>();
    set.add(conflict.grader_profile_id);
    conflictGradersByStudent.set(conflict.student_profile_id, set);
  }

  const partsById = new Map(context.rubricParts.map((part) => [part.id, part]));
  const partsByName = new Map<string, Array<{ id: number; name: string }>>();
  for (const part of context.rubricParts) push(partsByName, part.name.trim().toLowerCase(), part);

  /** The profiles whose work a submission is: its submitter and every member of its group. */
  const submissionOwners = (submission: CsvActiveSubmission): string[] => {
    const owners = new Set<string>();
    if (submission.profile_id) owners.add(submission.profile_id);
    if (submission.assignment_group_id != null) {
      for (const member of membersByGroup.get(submission.assignment_group_id) ?? []) owners.add(member);
    }
    return [...owners];
  };

  const results: CsvRowResult[] = rows.map((row) => {
    const result: CsvRowResult = {
      line: row.line,
      student_email: row.student_email,
      grader_email: row.grader_email,
      rubric_part: row.rubric_part,
      status: "error",
      errors: [],
      warnings: [],
      student_profile_id: null,
      student_name: null,
      assignee_profile_id: null,
      grader_name: null,
      submission_id: null,
      assignment_group_id: null,
      rubric_part_id: null,
      rubric_part_name: null
    };

    // Student → enrollment → active submission.
    const studentEmail = normalizeEmail(row.student_email);
    if (!studentEmail) {
      result.errors.push("student_email is empty");
    } else if (!LOOKS_LIKE_EMAIL.test(studentEmail)) {
      result.errors.push(`student_email "${row.student_email}" is not an email address`);
    } else {
      const entries = rosterByEmail.get(studentEmail) ?? [];
      const students = entries.filter((entry) => entry.role === "student");
      const activeStudents = students.filter((entry) => !entry.disabled);
      const activeStudent = activeStudents[0];
      const activeStudentProfiles = new Set(activeStudents.map((entry) => entry.private_profile_id));
      if (entries.length === 0) {
        result.errors.push(`No one in this class has the email ${row.student_email}`);
      } else if (students.length === 0) {
        result.errors.push(
          `${row.student_email} is not a student in this class (enrolled as ${[...new Set(entries.map((e) => e.role))].join(", ")})`
        );
      } else if (!activeStudent) {
        result.errors.push(`${row.student_email}'s student enrollment is disabled (dropped)`);
      } else if (activeStudentProfiles.size > 1) {
        // users.email is not unique: picking one of the matches would assign a grader to the wrong
        // student's submission.
        result.errors.push(
          `ambiguous_student_email: ${activeStudentProfiles.size} active students in this class have the email ` +
            `${row.student_email}; assign this student with an explicit profile-ID manifest ` +
            "(pawtograder reviews assign --file) instead"
        );
      } else {
        result.student_profile_id = activeStudent.private_profile_id;
        result.student_name = activeStudent.name ?? null;
        const groupId = groupByMember.get(activeStudent.private_profile_id) ?? null;
        const submission =
          (groupId != null ? submissionByGroup.get(groupId) : undefined) ??
          individualSubmissionByProfile.get(activeStudent.private_profile_id);
        if (!submission) {
          result.errors.push(
            groupId != null
              ? `${row.student_email}'s group has no active submission for this assignment`
              : `${row.student_email} has no active submission for this assignment`
          );
        } else {
          result.submission_id = submission.id;
          result.assignment_group_id = submission.assignment_group_id;
          if (submission.not_ready) {
            result.errors.push(
              `Submission ${submission.id} is not ready for grading yet (its files are still syncing, missing, ` +
                "or were rejected)"
            );
          }
        }
      }
    }

    // Grader → assignable staff profile.
    const graderEmail = normalizeEmail(row.grader_email);
    if (!graderEmail) {
      result.errors.push("grader_email is empty");
    } else if (!LOOKS_LIKE_EMAIL.test(graderEmail)) {
      result.errors.push(`grader_email "${row.grader_email}" is not an email address`);
    } else {
      const entries = rosterByEmail.get(graderEmail) ?? [];
      const staff = entries.filter((entry) => STAFF_ROLES.has(entry.role));
      const active = staff.filter((entry) => !entry.disabled);
      const eligibleEntries = active.filter(
        (entry) => entry.class_role_id != null && gradingRoleIds.has(entry.class_role_id)
      );
      const eligible = eligibleEntries[0];
      const eligibleProfiles = new Set(eligibleEntries.map((entry) => entry.private_profile_id));
      if (entries.length === 0) {
        result.errors.push(`No one in this class has the email ${row.grader_email}`);
      } else if (staff.length === 0) {
        result.errors.push(`${row.grader_email} is not a grader or instructor in this class`);
      } else if (active.length === 0) {
        result.errors.push(`${row.grader_email}'s grader/instructor enrollment is disabled`);
      } else if (!eligible) {
        result.errors.push(`${row.grader_email}'s class role cannot grade submissions (grade_submissions)`);
      } else if (eligibleProfiles.size > 1) {
        result.errors.push(
          `ambiguous_grader_email: ${eligibleProfiles.size} staff members who can grade in this class have the ` +
            `email ${row.grader_email}; assign their work with an explicit profile-ID manifest ` +
            "(pawtograder reviews assign --file) instead"
        );
      } else {
        result.assignee_profile_id = eligible.private_profile_id;
        result.grader_name = eligible.name ?? null;
      }
    }

    // Rubric part, by id or by name.
    if (row.rubric_part !== null) {
      const raw = row.rubric_part.trim();
      const byId = /^\d+$/.test(raw) ? partsById.get(Number(raw)) : undefined;
      const byName = partsByName.get(raw.toLowerCase()) ?? [];
      if (byId) {
        result.rubric_part_id = byId.id;
        result.rubric_part_name = byId.name;
      } else if (byName.length === 1) {
        result.rubric_part_id = byName[0]!.id;
        result.rubric_part_name = byName[0]!.name;
      } else if (byName.length > 1) {
        result.errors.push(
          `Rubric part "${raw}" is ambiguous: use one of the ids ${byName.map((part) => part.id).join(", ")}`
        );
      } else {
        result.errors.push(`Rubric part "${raw}" is not a part of this rubric`);
      }
    }

    // Self-review and grading conflicts, per user rather than per profile.
    if (result.submission_id !== null && result.assignee_profile_id !== null) {
      const submission = submissionById.get(result.submission_id)!;
      const graderProfiles = new Set(siblingProfiles(result.assignee_profile_id));
      const owners = submissionOwners(submission);
      if (owners.some((owner) => siblingProfiles(owner).some((profile) => graderProfiles.has(profile)))) {
        result.errors.push(
          `${row.grader_email} would be grading their own submission (they submitted it or are in its group)`
        );
      }
      const conflicted = owners.filter((owner) =>
        siblingProfiles(owner).some((profile) =>
          [...(conflictGradersByStudent.get(profile) ?? [])].some((grader) => graderProfiles.has(grader))
        )
      );
      if (conflicted.length > 0) {
        result.errors.push(
          `${row.grader_email} has a grading conflict with ${conflicted.map(describe).join(", ")} on this submission`
        );
      }
    }

    if (result.errors.length === 0) result.status = "ready";
    return result;
  });

  // ── Rows against each other ────────────────────────────────────────────────
  // Every row that resolved a submission, a grader, and its rubric part takes part, including rows
  // that already failed for another reason (a grading conflict, self-review, an unready
  // submission). Leaving those out let one member of a group get a grader while the file named a
  // different one for a groupmate: the file contradicts itself, so neither row is assigned.
  const slotKey = (submissionId: number, partId: number | null) => `${submissionId}:${partId ?? "whole"}`;
  const candidates = results.filter(
    (r) =>
      r.submission_id !== null &&
      r.assignee_profile_id !== null &&
      (r.rubric_part === null || r.rubric_part_id !== null)
  );

  const bySlot = new Map<string, CsvRowResult[]>();
  const wholeRowsBySubmission = new Map<number, CsvRowResult[]>();
  const partRowsBySubmission = new Map<number, CsvRowResult[]>();
  for (const row of candidates) {
    push(bySlot, slotKey(row.submission_id!, row.rubric_part_id), row);
    push(row.rubric_part_id === null ? wholeRowsBySubmission : partRowsBySubmission, row.submission_id!, row);
  }

  // Two graders named for the same work: typically two members of one group mapped differently.
  for (const slotRows of bySlot.values()) {
    const assignees = new Set(slotRows.map((r) => r.assignee_profile_id));
    if (assignees.size <= 1) continue;
    const isGroup = slotRows[0]!.assignment_group_id != null;
    const listing = sampleList(slotRows.map((r) => `line ${r.line} (${r.student_email} → ${r.grader_email})`));
    for (const row of slotRows) {
      row.errors.push(
        `${isGroup ? "Members of the same group" : "Rows for the same submission"} are mapped to different graders` +
          `${row.rubric_part_id !== null ? ` for rubric part "${row.rubric_part_name}"` : ""}: ${listing}`
      );
      row.status = "error";
    }
  }

  // A whole-rubric row and a part row for one submission: the RPC would narrow the whole-rubric
  // assignment to the part, or give the work to two graders.
  for (const [submissionId, wholeRows] of wholeRowsBySubmission) {
    const partRows = partRowsBySubmission.get(submissionId) ?? [];
    if (partRows.length === 0) continue;
    const message =
      `Submission ${submissionId} has both a whole-rubric row (line ${sampleList(wholeRows.map((r) => String(r.line)))}) ` +
      `and rubric-part rows (line ${sampleList(partRows.map((r) => String(r.line)))}); assign either the whole rubric or parts`;
    for (const row of [...wholeRows, ...partRows]) {
      row.errors.push(message);
      row.status = "error";
    }
  }

  // ── Rows against existing work ─────────────────────────────────────────────
  const existingWhole = new Map<number, Set<string>>();
  const existingParts = new Map<number, Map<number, Set<string>>>();
  /** Assignments still on a superseded submission, by the active submission they belong to. */
  const staleBySubmission = new Map<number, CsvExistingAssignment[]>();
  for (const e of context.existing) {
    if (e.stale_submission_id != null && e.stale_submission_id !== e.submission_id) {
      push(staleBySubmission, e.submission_id, e);
      continue;
    }
    if (e.rubric_part_id === null) {
      const set = existingWhole.get(e.submission_id) ?? new Set<string>();
      set.add(e.assignee_profile_id);
      existingWhole.set(e.submission_id, set);
    } else {
      const parts = existingParts.get(e.submission_id) ?? new Map<number, Set<string>>();
      const set = parts.get(e.rubric_part_id) ?? new Set<string>();
      set.add(e.assignee_profile_id);
      parts.set(e.rubric_part_id, set);
      existingParts.set(e.submission_id, parts);
    }
  }
  const names = (ids: Iterable<string>) => [...ids].map(describe).join(", ");
  const partName = (id: number) => partsById.get(id)?.name ?? String(id);

  const drafts: CsvDraft[] = [];
  const primaryBySlot = new Map<string, CsvRowResult>();
  for (const row of results) {
    if (row.status !== "ready") continue;
    const submissionId = row.submission_id!;
    const assignee = row.assignee_profile_id!;
    const key = slotKey(submissionId, row.rubric_part_id);

    const primary = primaryBySlot.get(key);
    if (primary) {
      row.status = primary.status === "already_assigned" ? "already_assigned" : "duplicate";
      row.warnings.push(
        row.student_email.trim().toLowerCase() === primary.student_email.trim().toLowerCase()
          ? `Repeats line ${primary.line}`
          : `Same ${row.assignment_group_id != null ? "group " : ""}submission as line ${primary.line} ` +
              `(${primary.student_email}), already mapped to this grader`
      );
      continue;
    }
    primaryBySlot.set(key, row);

    const wholeHolders = existingWhole.get(submissionId);
    const partHolders = existingParts.get(submissionId);
    if (row.rubric_part_id === null) {
      if (wholeHolders?.has(assignee)) {
        row.status = "already_assigned";
        row.warnings.push(`${row.grader_email} is already assigned this submission`);
      } else if (wholeHolders && wholeHolders.size > 0) {
        row.errors.push(`Submission ${submissionId} is already assigned to ${names(wholeHolders)}; use Reassign`);
      } else if (partHolders && partHolders.size > 0) {
        row.errors.push(
          `Submission ${submissionId} already has rubric-part assignments (${[...partHolders.keys()]
            .map(partName)
            .join(", ")}); a whole-rubric assignment would overlap them`
        );
      }
    } else {
      const holders = partHolders?.get(row.rubric_part_id);
      if (wholeHolders?.has(assignee)) {
        row.status = "already_assigned";
        row.warnings.push(`${row.grader_email} already holds the whole rubric for this submission`);
      } else if (wholeHolders && wholeHolders.size > 0) {
        row.errors.push(
          `Submission ${submissionId} is already assigned to ${names(wholeHolders)} for the whole rubric; use Reassign`
        );
      } else if (holders?.has(assignee)) {
        row.status = "already_assigned";
        row.warnings.push(`${row.grader_email} is already assigned rubric part "${row.rubric_part_name}"`);
      } else if (holders && holders.size > 0) {
        row.errors.push(
          `Rubric part "${row.rubric_part_name}" of submission ${submissionId} is already assigned to ` +
            `${names(holders)}; use Reassign`
        );
      }
    }

    if (row.errors.length > 0) {
      row.status = "error";
      continue;
    }

    // Work the active submission does not hold but a superseded one still does. Comparing in active
    // ids alone called this `already_assigned` (same grader), leaving the grader on the obsolete
    // submission, or `use Reassign` (another grader). Drafting the active submission is no better:
    // bulk_assign_reviews retargets only assignments its drafts name, so the stale one would stay.
    if (row.status === "ready") {
      const overlapping = (staleBySubmission.get(submissionId) ?? []).filter(
        (e) => row.rubric_part_id === null || e.rubric_part_id === null || e.rubric_part_id === row.rubric_part_id
      );
      if (overlapping.length > 0) {
        const staleIds = [...new Set(overlapping.map((e) => e.stale_submission_id!))].join(", ");
        const holders = new Set(overlapping.map((e) => e.assignee_profile_id));
        const repair =
          "Delete or reassign that assignment on the assignment's Manage Review Assignments page " +
          "(All Assignments tab), then import the CSV again";
        row.status = "stale_assignment";
        row.errors.push(
          holders.size === 1 && holders.has(assignee)
            ? `${row.grader_email} holds this work on superseded submission ${staleIds}, not on the current ` +
                `submission ${submissionId}. ${repair}`
            : `This work is still assigned to ${names(holders)} on superseded submission ${staleIds}, not on the ` +
                `current submission ${submissionId}. ${repair}`
        );
        continue;
      }
      drafts.push({ assignee_profile_id: assignee, submission_id: submissionId, rubric_part_id: row.rubric_part_id });
    }
  }

  // A later row deduplicated against a primary that then failed an existing-work check shares its
  // fate: it named the same work.
  for (const row of results) {
    if (row.status !== "duplicate") continue;
    const primary = primaryBySlot.get(slotKey(row.submission_id!, row.rubric_part_id));
    if (primary && (primary.status === "error" || primary.status === "stale_assignment")) {
      row.status = primary.status;
      row.errors.push(...primary.errors.filter((message) => !row.errors.includes(message)));
    }
  }

  const summary = { rows: results.length, ready: 0, duplicate: 0, already_assigned: 0, stale_assignment: 0, error: 0 };
  for (const row of results) summary[row.status]++;
  return { rows: results, drafts, summary };
}
