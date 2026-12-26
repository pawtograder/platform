/**
 * The course emails page read enrollments and active submissions with one request each. PostgREST
 * returns at most 1,000 rows per request, and the submissions read covered every assignment in the
 * class, unordered, so in a large course "Not submitted" emailed students who had submitted. These
 * cover the loaders that replace those reads: every page, in id order and by key, one assignment
 * only.
 */
import { renderHook, waitFor } from "@testing-library/react";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  type AudienceAssignment,
  fetchActiveAssignmentSubmissionsWithRecipients,
  fetchClassUserRolesWithEmails,
  notSubmittedRecipients,
  submittedRecipients,
  useActiveAssignmentSubmissionsWithRecipients,
  type SubmissionWithRecipients,
  type UserRoleWithUserDetails
} from "@/lib/emailAudience";

jest.mock("@/lib/bugReport/ingestGate", () => ({
  bugReportIngest: {},
  registerRowSource: jest.fn(),
  unregisterRowSource: jest.fn()
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));
const mockBrowserClient = jest.fn();
jest.mock("@/utils/supabase/client", () => ({ createClient: () => mockBrowserClient() }));

/** PostgREST's usual max_rows: a response never holds more rows than this, whatever the range. */
const MAX_ROWS = 1000;
const CLASS_ID = 1;
const ASSIGNMENT_ID = 7;
const OTHER_ASSIGNMENT_ID = 8;
/** A code assignment that takes submissions: an empty manual stub there is not a submission. */
const ASSIGNMENT: AudienceAssignment = {
  id: ASSIGNMENT_ID,
  assignment_type: "code",
  repo_mode: "template_with_student_forks"
};

/** jsdom has no fetch Response; postgrest-js reads only these fields. */
function jsonResponse(body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { get: () => null },
    text: async () => text
  } as unknown as Response;
}

type Row = Record<string, unknown> & { id: number };

/**
 * A PostgREST stand-in for user_roles and submissions: eq and gt filters, order, offset/limit,
 * max_rows. `afterRequest` runs after each response, to change the data between page reads.
 */
function fakeServer(tables: Record<string, Row[]>, afterRequest?: (requestCount: number) => void) {
  const requests: URL[] = [];
  const client = createClient<Database>("http://localhost:54321", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        requests.push(url);
        const table = url.pathname.split("/").pop() ?? "";
        let rows = [...(tables[table] ?? [])];
        for (const [key, value] of url.searchParams) {
          if (value.startsWith("eq.")) rows = rows.filter((row) => String(row[key]) === value.slice(3));
          if (value.startsWith("gt.")) rows = rows.filter((row) => Number(row[key]) > Number(value.slice(3)));
        }
        const order = url.searchParams.get("order");
        if (order === "id.asc") rows.sort((a, b) => a.id - b.id);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Math.min(Number(url.searchParams.get("limit") ?? MAX_ROWS), MAX_ROWS);
        const page = rows.slice(offset, offset + limit);
        afterRequest?.(requests.length);
        return jsonResponse(page);
      }
    }
  });
  return { client, requests };
}

const userOf = (n: number) => ({ email: `s${n}@example.edu`, user_id: `u${n}` });

/** 1,500 students and one instructor, stored out of id order. */
function enrollments(): Row[] {
  const rows: Row[] = [];
  for (let n = 1500; n >= 1; n--) {
    rows.push({ id: n, class_id: CLASS_ID, role: "student", user_id: `u${n}`, users: userOf(n) });
  }
  rows.push({ id: 2000, class_id: CLASS_ID, role: "instructor", user_id: "u2000", users: userOf(2000) });
  return rows;
}

/**
 * Students 1-1200 submitted assignment 7 alone, and 1201-1203 as a group. Student 1450 has only an
 * inactive submission. Students 1-1500 also submitted assignment 8, ahead of assignment 7 in id
 * order, as an unfiltered class-wide read would have returned them.
 */
function submissions(): Row[] {
  const rows: Row[] = [];
  let id = 1;
  for (let n = 1; n <= 1500; n++) {
    rows.push({
      id: id++,
      class_id: CLASS_ID,
      assignment_id: OTHER_ASSIGNMENT_ID,
      is_active: true,
      user_roles: { users: userOf(n) },
      assignment_groups: null
    });
  }
  for (let n = 1200; n >= 1; n--) {
    rows.push({
      id: id++,
      class_id: CLASS_ID,
      assignment_id: ASSIGNMENT_ID,
      is_active: true,
      user_roles: { users: userOf(n) },
      assignment_groups: null
    });
  }
  rows.push({
    id: id++,
    class_id: CLASS_ID,
    assignment_id: ASSIGNMENT_ID,
    is_active: true,
    user_roles: null,
    assignment_groups: {
      assignment_groups_members: [1201, 1202, 1203].map((n) => ({ user_roles: { users: userOf(n) } }))
    }
  });
  rows.push({
    id: id++,
    class_id: CLASS_ID,
    assignment_id: ASSIGNMENT_ID,
    is_active: false,
    user_roles: { users: userOf(1450) },
    assignment_groups: null
  });
  return rows;
}

describe("email audience loaders", () => {
  it("read every enrollment, page by page in id order, each page after the last id read", async () => {
    const server = fakeServer({ user_roles: enrollments() });
    const roles = await fetchClassUserRolesWithEmails(server.client, CLASS_ID);

    expect(roles).toHaveLength(1501);
    expect(roles.map((role) => role.id)).toEqual([...Array.from({ length: 1500 }, (_, i) => i + 1), 2000]);
    expect(server.requests).toHaveLength(2);
    for (const url of server.requests) {
      expect(url.searchParams.get("order")).toBe("id.asc");
      expect(url.searchParams.get("class_id")).toBe(`eq.${CLASS_ID}`);
    }
    expect(server.requests.map((url) => url.searchParams.get("id"))).toEqual([null, "gt.1000"]);
    expect(server.requests.map((url) => url.searchParams.get("limit"))).toEqual(["1000", "1000"]);
    expect(server.requests.every((url) => !url.searchParams.has("offset"))).toBe(true);
  });

  it("read every active submission of the chosen assignment only, past the first page", async () => {
    const server = fakeServer({ submissions: submissions() });
    const rows = await fetchActiveAssignmentSubmissionsWithRecipients(server.client, CLASS_ID, ASSIGNMENT_ID);

    expect(rows).toHaveLength(1201);
    expect(rows.every((row) => row.assignment_id === ASSIGNMENT_ID && row.is_active)).toBe(true);
    for (const url of server.requests) {
      expect(url.searchParams.get("assignment_id")).toBe(`eq.${ASSIGNMENT_ID}`);
      expect(url.searchParams.get("is_active")).toBe("eq.true");
      expect(url.searchParams.get("order")).toBe("id.asc");
    }
    expect(server.requests).toHaveLength(2);
  });

  it("skip no submission when a student resubmits between page reads", async () => {
    // Assignment 7's active rows are ids 1501-2701. Student 1200's row, id 1501, is on the first
    // page. They resubmit after that page is read: id 1501 goes inactive and id 2703 is added. Read
    // by offset, the second page would start one row late, at id 2502, and skip student 200's id 2501.
    const tables = { user_roles: enrollments(), submissions: submissions() };
    const server = fakeServer(tables, (requestCount) => {
      if (requestCount !== 1) return;
      const resubmitted = tables.submissions.find((row) => row.id === 1501)!;
      expect(resubmitted.user_roles).toEqual({ users: userOf(1200) });
      resubmitted.is_active = false;
      tables.submissions.push({ ...resubmitted, id: 2703, is_active: true });
    });
    const rows = await fetchActiveAssignmentSubmissionsWithRecipients(server.client, CLASS_ID, ASSIGNMENT_ID);

    expect(server.requests).toHaveLength(2);
    expect(rows.map((row) => row.id)).toContain(2501);
    expect(rows.map((row) => row.id)).toContain(2703);
    const roles = await fetchClassUserRolesWithEmails(server.client, CLASS_ID);
    const notSubmitted = notSubmittedRecipients(roles, rows, ASSIGNMENT).map((recipient) => recipient.user_id);
    expect(notSubmitted).toEqual(Array.from({ length: 297 }, (_, i) => `u${1204 + i}`));
  });

  it("email only the students who have not submitted, in a course past one page", async () => {
    const server = fakeServer({ user_roles: enrollments(), submissions: submissions() });
    const roles = await fetchClassUserRolesWithEmails(server.client, CLASS_ID);
    const rows = await fetchActiveAssignmentSubmissionsWithRecipients(server.client, CLASS_ID, ASSIGNMENT_ID);

    const submitted = submittedRecipients(roles, rows, ASSIGNMENT).map((recipient) => recipient.user_id);
    expect(submitted).toHaveLength(1203);
    expect(new Set(submitted).size).toBe(1203);

    const notSubmitted = notSubmittedRecipients(roles, rows, ASSIGNMENT).map((recipient) => recipient.user_id);
    expect(notSubmitted).toHaveLength(297);
    expect(notSubmitted).toEqual(Array.from({ length: 297 }, (_, i) => `u${1204 + i}`));
    expect(notSubmitted).toContain("u1450");
    expect(notSubmitted).not.toContain("u2000");
  });

  it("count only the chosen assignment's active rows when given others", () => {
    const roles = enrollments() as unknown as UserRoleWithUserDetails[];
    const rows = submissions() as unknown as SubmissionWithRecipients[];
    expect(submittedRecipients(roles, rows, ASSIGNMENT)).toHaveLength(1200 + 3);
    expect(notSubmittedRecipients(roles, rows, ASSIGNMENT)).toHaveLength(297);
  });

  describe("who counts as having submitted", () => {
    const role = (n: number, extra: Partial<UserRoleWithUserDetails> = {}) =>
      ({
        id: n,
        class_id: CLASS_ID,
        role: "student",
        disabled: false,
        user_id: `u${n}`,
        users: userOf(n),
        ...extra
      }) as unknown as UserRoleWithUserDetails;
    const submission = (id: number, n: number, submitted_via: string | null) =>
      ({
        id,
        class_id: CLASS_ID,
        assignment_id: ASSIGNMENT_ID,
        is_active: true,
        submitted_via,
        user_roles: { users: userOf(n) },
        assignment_groups: null
      }) as unknown as SubmissionWithRecipients;
    const ids = (recipients: { user_id: string }[]) => recipients.map((recipient) => recipient.user_id);

    // Student 1 pushed, student 2 has a NULL submitted_via, student 3 has only an empty manual stub
    // (from "Grade anyway" or Bulk Assign for all students), and student 4 has nothing.
    const roles = [role(1), role(2), role(3), role(4)];
    const rows = [submission(1, 1, "push"), submission(2, 2, null), submission(3, 3, "manual")];

    it("leave an empty manual stub out of Submitted on a code assignment that takes submissions", () => {
      expect(ids(submittedRecipients(roles, rows, ASSIGNMENT))).toEqual(["u1", "u2"]);
      expect(ids(notSubmittedRecipients(roles, rows, ASSIGNMENT))).toEqual(["u3", "u4"]);
    });

    it("count a manual submission where it is the only kind, as the auto-assign engine does", () => {
      for (const assignment of [
        { ...ASSIGNMENT, repo_mode: "no_submission" },
        { ...ASSIGNMENT, assignment_type: "exam", repo_mode: "none" }
      ] as AudienceAssignment[]) {
        expect(ids(submittedRecipients(roles, rows, assignment))).toEqual(["u1", "u2", "u3"]);
        expect(ids(notSubmittedRecipients(roles, rows, assignment))).toEqual(["u4"]);
      }
    });

    it("email no dropped student, and no staff member, about an assignment", () => {
      const withDropped = [
        ...roles,
        role(5, { disabled: true }),
        role(6, { disabled: true }),
        role(7, { role: "grader" } as Partial<UserRoleWithUserDetails>)
      ];
      const withSubmissions = [...rows, submission(5, 5, "push"), submission(7, 7, "push")];
      expect(ids(submittedRecipients(withDropped, withSubmissions, ASSIGNMENT))).toEqual(["u1", "u2"]);
      expect(ids(notSubmittedRecipients(withDropped, withSubmissions, ASSIGNMENT))).toEqual(["u3", "u4"]);
    });
  });

  it("show no submissions while another assignment's are loading", async () => {
    const server = fakeServer({ submissions: submissions() });
    mockBrowserClient.mockReturnValue(server.client);
    const { result, rerender } = renderHook(
      ({ assignmentId }: { assignmentId: number | undefined }) =>
        useActiveAssignmentSubmissionsWithRecipients(CLASS_ID, assignmentId),
      { initialProps: { assignmentId: ASSIGNMENT_ID as number | undefined } }
    );
    expect(result.current.rows).toBeUndefined();
    await waitFor(() => expect(result.current.rows).toHaveLength(1201));

    rerender({ assignmentId: OTHER_ASSIGNMENT_ID });
    expect(result.current.rows).toBeUndefined();
    await waitFor(() => expect(result.current.rows).toHaveLength(1500));

    rerender({ assignmentId: undefined });
    expect(result.current.rows).toBeUndefined();
    expect(result.current.error).toBeUndefined();
  });
});
