/**
 * Group deadlines in useAssignmentDueDate. A group's deadline is the latest of its active members'
 * (each member's due date plus their own exceptions, floored at zero) plus the group's exceptions,
 * or the moment of a group early finalization in force. calculate_final_due_date is authoritative;
 * the local computation stands in while it loads, and every consumer of one group shares one request.
 *
 * Fixture: due 2026-10-20T01:00Z, no lab scheduling. Group 5 has members m1 (+3h of their own),
 * m2 (finalized on their own, -10h) and m3 (disabled, +20h), and a +2h group exception. Only rows
 * finalize_submission_early wrote are flagged is_early_finalization. Rows are written by "staff"
 * unless a test names a student as creator_id.
 */
import { act, renderHook, waitFor } from "@testing-library/react";

const DUE_ISO = "2026-10-20T01:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const at = (hoursAfterDue: number) => new Date(Date.parse(DUE_ISO) + hoursAfterDue * HOUR).toISOString();

const exception = (
  id: number,
  fields: {
    student_id?: string;
    assignment_group_id?: number;
    hours: number;
    created_at?: string;
    is_early_finalization?: boolean;
    creator_id?: string;
  }
) => ({
  id,
  class_id: 1,
  assignment_id: 1,
  student_id: fields.student_id ?? null,
  assignment_group_id: fields.assignment_group_id ?? null,
  hours: fields.hours,
  minutes: 0,
  tokens_consumed: 0,
  is_early_finalization: fields.is_early_finalization ?? false,
  created_at: fields.created_at ?? "2026-10-01T00:00:00Z",
  creator_id: fields.creator_id ?? "staff"
});
const BASE_EXCEPTIONS = [
  exception(10, { assignment_group_id: 5, hours: 2 }),
  exception(11, { student_id: "m1", hours: 3 }),
  exception(12, { student_id: "m2", hours: -10, is_early_finalization: true }),
  exception(13, { student_id: "m3", hours: 20 })
];
let exceptionRows: ReturnType<typeof exception>[] = BASE_EXCEPTIONS;

const roles = [
  { private_profile_id: "m1", disabled: false, lab_section_id: null },
  { private_profile_id: "m2", disabled: false, lab_section_id: null },
  { private_profile_id: "m3", disabled: true, lab_section_id: null }
];
const groups = [{ id: 5, assignment_groups_members: ["m1", "m2", "m3"].map((profile_id) => ({ profile_id })) }];

type FakeTable = { key: string };
const fakeController = {
  labSections: { key: "labSections" },
  labSectionMeetings: { key: "labSectionMeetings" },
  userRolesWithProfiles: { key: "userRolesWithProfiles" },
  assignmentDueDateExceptions: { key: "assignmentDueDateExceptions" },
  assignmentGroupsWithMembers: { key: "assignmentGroupsWithMembers" },
  getStudentLabSectionId: () => null
};
const tableRows = (table: FakeTable): unknown[] => {
  const rows: Record<string, unknown[]> = {
    userRolesWithProfiles: roles,
    assignmentGroupsWithMembers: groups,
    assignmentDueDateExceptions: exceptionRows
  };
  return rows[table.key] ?? [];
};

jest.mock("@/lib/TableController", () => ({
  ...jest.requireActual("@/lib/TableController"),
  useTableControllerTableValues: (table: FakeTable) => tableRows(table),
  useListTableControllerValues: (table: FakeTable, predicate: (row: unknown) => boolean) =>
    tableRows(table).filter(predicate),
  useIsTableControllerReady: () => true
}));
const rpc = jest.fn();
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: (...args: unknown[]) => rpc(...args) })
}));
jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "1" }), useRouter: () => ({}) }));

import {
  activeEarlyFinalizationAt,
  CourseContext,
  CourseController,
  CourseControllerContext,
  useAssignmentDueDate
} from "@/hooks/useCourseController";
import type { Course } from "@/utils/supabase/DatabaseTypes";

const course = { id: 1, time_zone: "America/New_York" } as unknown as Course;
const Providers = ({ children }: { children: React.ReactNode }) => (
  <CourseContext.Provider value={course}>
    <CourseControllerContext.Provider value={fakeController as unknown as CourseController}>
      {children}
    </CourseControllerContext.Provider>
  </CourseContext.Provider>
);
const assignment = { id: 1, due_date: DUE_ISO, minutes_due_after_lab: null };
const iso = (date: Date | undefined) => new Date(date!.getTime()).toISOString();

beforeEach(() => {
  exceptionRows = BASE_EXCEPTIONS;
  rpc.mockReset();
  rpc.mockReturnValue(new Promise(() => {})); // still loading
});

describe("activeEarlyFinalizationAt", () => {
  // s1 finalized; staff reopen unless a test says otherwise.
  const negative = (id: number, created_at: string) => ({
    id,
    hours: -1,
    minutes: 0,
    created_at,
    is_early_finalization: true,
    creator_id: "s1"
  });
  const positive = (id: number, created_at: string, creator_id = "staff") => ({
    id,
    hours: 1,
    minutes: 0,
    created_at,
    is_early_finalization: false,
    creator_id
  });
  const submitters = ["s1"];

  test("orders by instant, not by the timestamp string", () => {
    // 05:00+05:00 is 00:00Z, before the 01:00Z extension, though it sorts after it as a string.
    expect(
      activeEarlyFinalizationAt(
        [negative(1, "2026-10-02T05:00:00+05:00"), positive(2, "2026-10-02T01:00:00Z")],
        submitters
      )
    ).toBeNull();
  });

  test("a staff-entered negative exception is not a finalization", () => {
    expect(
      activeEarlyFinalizationAt([{ ...negative(1, "2026-10-02T00:00:00Z"), is_early_finalization: false }], submitters)
    ).toBeNull();
  });

  test("breaks a tie on the same instant by id", () => {
    const sameInstant = ["2026-10-02T00:00:00+00:00", "2026-10-02T00:00:00.000Z"];
    expect(activeEarlyFinalizationAt([negative(2, sameInstant[0]), positive(1, sameInstant[1])], submitters)).toEqual(
      new Date(sameInstant[0])
    );
    expect(
      activeEarlyFinalizationAt([negative(1, sameInstant[0]), positive(2, sameInstant[1])], submitters)
    ).toBeNull();
  });

  test("a student's own late token after the finalization does not reopen it", () => {
    const finalizedAt = "2026-10-02T00:00:00Z";
    // A token row the student wrote (creator s1), dated after the finalization: even a client-chosen
    // created_at in 2099, which the server no longer accepts, would not reopen.
    expect(
      activeEarlyFinalizationAt([negative(1, finalizedAt), positive(2, "2099-01-01T00:00:00Z", "s1")], submitters)
    ).toEqual(new Date(finalizedAt));
    expect(
      activeEarlyFinalizationAt([negative(1, finalizedAt), positive(2, "2026-10-03T00:00:00Z", "staff")], submitters)
    ).toBeNull();
  });
});

describe("useAssignmentDueDate for a student", () => {
  test("a finalized student's deadline is the finalization, even when the schedule is now earlier", () => {
    // s9 finalized an hour before the due date (-1h), then the due date moved 2 hours earlier,
    // so the schedule plus exceptions (-3h net) now lands before the finalization.
    const finalizedAt = at(-1);
    exceptionRows = [
      exception(20, {
        student_id: "s9",
        hours: -3,
        created_at: finalizedAt,
        is_early_finalization: true,
        creator_id: "s9"
      })
    ];
    const result = renderHook(() => useAssignmentDueDate(assignment, { studentPrivateProfileId: "s9" }), {
      wrapper: Providers
    }).result;
    expect(result.current.isFinalizedEarly).toBe(true);
    expect(iso(result.current.dueDate)).toBe(finalizedAt);
  });
});

describe("useAssignmentDueDate for a group", () => {
  const renderGroupDueDate = (studentPrivateProfileId?: string) =>
    renderHook(() => useAssignmentDueDate(assignment, { studentPrivateProfileId, assignmentGroupId: 5 }), {
      wrapper: Providers
    }).result;

  test("falls back to the latest active member's deadline while the server value loads", () => {
    const result = renderGroupDueDate("m2");
    // m1: +3h own +2h group. m2's own finalization floors at zero; disabled m3 does not count.
    expect(iso(result.current.dueDate)).toBe(at(5));
    expect(result.current.hoursExtended).toBe(5);
    expect(result.current.isFinalizedEarly).toBe(false);
    expect(result.current.isGroupDueDateLoading).toBe(true);
    expect(result.current.isGroupTokensLoading).toBe(true);
  });

  test("only a group finalization caps the group's deadline", () => {
    const finalizedAt = at(-24);
    exceptionRows = [
      ...BASE_EXCEPTIONS,
      exception(14, { assignment_group_id: 5, hours: -1, created_at: finalizedAt, is_early_finalization: true })
    ];
    const result = renderGroupDueDate("m1");
    expect(result.current.isFinalizedEarly).toBe(true);
    expect(iso(result.current.dueDate)).toBe(finalizedAt);
    // Uncapped (m1: +3h own, +1h net group) less the group's exceptions, which the Adjust Due Date
    // dialog adds back to measure a reopening extension from.
    expect(iso(result.current.effectiveDueDate)).toBe(at(3));
  });

  test("a staff-entered negative group exception shortens the deadline without finalizing", () => {
    exceptionRows = [...BASE_EXCEPTIONS, exception(14, { assignment_group_id: 5, hours: -1, created_at: at(-24) })];
    const result = renderGroupDueDate("m1");
    expect(result.current.isFinalizedEarly).toBe(false);
    expect(result.current.hasReopenedFinalization).toBe(false);
    // m1: +3h own, +2h - 1h group.
    expect(iso(result.current.dueDate)).toBe(at(4));
  });

  test("a member's own late token after a group finalization does not reopen it", () => {
    const finalizedAt = at(-24);
    exceptionRows = [
      ...BASE_EXCEPTIONS,
      exception(14, { assignment_group_id: 5, hours: -1, created_at: finalizedAt, is_early_finalization: true }),
      exception(15, { assignment_group_id: 5, hours: 24, created_at: at(-12), creator_id: "m1" })
    ];
    const result = renderGroupDueDate("m1");
    expect(result.current.isFinalizedEarly).toBe(true);
    expect(iso(result.current.dueDate)).toBe(finalizedAt);
  });

  test("a later group extension reopens a group finalization", () => {
    exceptionRows = [
      ...BASE_EXCEPTIONS,
      exception(14, { assignment_group_id: 5, hours: -1, created_at: at(-24), is_early_finalization: true }),
      exception(15, { assignment_group_id: 5, hours: 6, created_at: at(-12) })
    ];
    const result = renderGroupDueDate("m1");
    expect(result.current.isFinalizedEarly).toBe(false);
    expect(result.current.hasReopenedFinalization).toBe(true);
    // m1: +3h own, +2h - 1h + 6h group.
    expect(iso(result.current.dueDate)).toBe(at(10));
  });

  test("consumers of one group share one request and show the server's deadline", async () => {
    let resolveDueDate: (value: { data: string; error: null }) => void = () => {};
    rpc.mockImplementation((name: string) =>
      name === "calculate_final_due_date"
        ? new Promise((resolve) => (resolveDueDate = resolve))
        : Promise.resolve({ data: 1, error: null })
    );
    const first = renderGroupDueDate("m1");
    const second = renderGroupDueDate("m2");
    expect(rpc.mock.calls.filter(([name]) => name === "calculate_final_due_date")).toHaveLength(1);
    expect(rpc).toHaveBeenCalledWith("calculate_final_due_date", {
      assignment_id_param: 1,
      student_profile_id_param: null,
      assignment_group_id_param: 5
    });

    await act(async () => resolveDueDate({ data: at(7), error: null }));
    await waitFor(() => expect(second.current.isGroupDueDateLoading).toBe(false));
    for (const result of [first, second]) {
      expect(iso(result.current.dueDate)).toBe(at(7));
      expect(result.current.lateTokensConsumed).toBe(1);
      // The server's deadline is not the local +5h, so no local extension is claimed for it.
      expect(result.current.hoursExtended).toBe(0);
    }
  });
});
