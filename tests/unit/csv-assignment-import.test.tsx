/**
 * Behavioral tests for the Bulk Assign Grading CSV import component (`CsvAssignmentImport.tsx`).
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import CsvAssignmentImport from "@/app/course/[course_id]/manage/assignments/[assignment_id]/reviews/bulk-assign/CsvAssignmentImport";
import { MAX_CSV_FILE_BYTES, type CsvResolutionContext } from "@/supabase/functions/_shared/csvReviewAssignment";
import type { Rubric } from "@/utils/supabase/DatabaseTypes";

const mockRpc = jest.fn();
const mockLoadContext = jest.fn();

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: mockRpc })
}));

jest.mock("@/lib/csvReviewAssignmentContext", () => ({
  loadCsvResolutionContext: (...args: unknown[]) => mockLoadContext(...args)
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    create: jest.fn(),
    success: jest.fn(),
    error: jest.fn()
  }
}));

jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn()
}));

const RUBRIC = { id: 5, name: "Grading Rubric" } as unknown as Rubric;
const GRADING_ROLES = new Set([2]);

function baseContext(overrides: Partial<CsvResolutionContext> = {}): CsvResolutionContext {
  return {
    roster: [
      {
        private_profile_id: "s-alice",
        user_id: "u-alice",
        email: "alice@school.edu",
        role: "student",
        disabled: false,
        class_role_id: 10,
        name: "Alice"
      },
      {
        private_profile_id: "g1",
        user_id: "u-g1",
        email: "grader1@school.edu",
        role: "grader",
        disabled: false,
        class_role_id: 2,
        name: "Grader 1"
      }
    ],
    gradingRoleIds: GRADING_ROLES,
    activeSubmissions: [
      {
        id: 101,
        profile_id: "s-alice",
        assignment_group_id: null,
        not_ready: false,
        is_manual_placeholder: false
      }
    ],
    groupMembers: [],
    gradingConflicts: [],
    rubricParts: [
      { id: 1, name: "Design" },
      { id: 2, name: "Testing" }
    ],
    existing: [],
    dueDate: "2026-09-10T23:59:00.000Z",
    includeManualPlaceholders: false,
    ...overrides
  };
}

function makeCsvFile(contents: string, name = "graders.csv"): File {
  const file = new File([contents], name, { type: "text/csv" });
  Object.defineProperty(file, "text", { value: jest.fn().mockResolvedValue(contents) });
  return file;
}

describe("CsvAssignmentImport", () => {
  beforeEach(() => {
    mockRpc.mockReset();
    mockLoadContext.mockReset();
  });

  it("rejects oversized CSV files before reading their contents", async () => {
    const onAssigned = jest.fn();
    render(
      <ChakraProvider value={defaultSystem}>
        <CsvAssignmentImport
          classId={1}
          assignmentId={7}
          assignmentRepoMode="upload"
          rubric={RUBRIC}
          gradingRoleIds={GRADING_ROLES}
          rolesReady={true}
          timeZone="UTC"
          defaultDueDate="2026-09-10T23:59:00.000Z"
          onAssigned={onAssigned}
        />
      </ChakraProvider>
    );

    const textSpy = jest.fn().mockResolvedValue("student_email,grader_email\n");
    const bigFile = new File(["x"], "huge.csv", { type: "text/csv" });
    Object.defineProperty(bigFile, "size", { value: MAX_CSV_FILE_BYTES + 1 });
    Object.defineProperty(bigFile, "text", { value: textSpy });

    const input = screen.getByLabelText("CSV file") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [bigFile] } });

    await waitFor(() => {
      expect(screen.getByText(/The CSV file is too large/)).toBeInTheDocument();
    });
    expect(textSpy).not.toHaveBeenCalled();
    expect(mockLoadContext).not.toHaveBeenCalled();
  });

  it("shows existing-review reopen/deadline warning, passes p_skip_covered_slots: true, and invokes onAssigned", async () => {
    const onAssigned = jest.fn();
    mockLoadContext.mockResolvedValue(
      baseContext({
        existing: [
          {
            assignee_profile_id: "g1",
            submission_id: 101,
            rubric_part_id: 1,
            stale_submission_id: null,
            due_date: "2026-09-01T23:59:00.000Z",
            completed_at: "2026-09-02T10:00:00.000Z"
          }
        ]
      })
    );
    mockRpc.mockResolvedValue({
      data: { success: true, assignments_created: 0, assignments_updated: 1, skipped_already_covered: 0 },
      error: null
    });

    render(
      <ChakraProvider value={defaultSystem}>
        <CsvAssignmentImport
          classId={1}
          assignmentId={7}
          assignmentRepoMode="upload"
          rubric={RUBRIC}
          gradingRoleIds={GRADING_ROLES}
          rolesReady={true}
          timeZone="UTC"
          defaultDueDate="2026-09-10T23:59:00.000Z"
          onAssigned={onAssigned}
        />
      </ChakraProvider>
    );

    const file = makeCsvFile("student_email,grader_email,rubric_part\nalice@school.edu,grader1@school.edu,Testing\n");
    fireEvent.change(screen.getByLabelText("CSV file"), { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText(/Some rows update existing review assignments/)).toBeInTheDocument();
      expect(screen.getByText("Will reopen completed")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Assign 1 review\(s\)/ }));

    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith(
        "bulk_assign_reviews",
        expect.objectContaining({
          p_class_id: 1,
          p_assignment_id: 7,
          p_rubric_id: 5,
          p_skip_covered_slots: true
        })
      );
      expect(onAssigned).toHaveBeenCalledTimes(1);
    });
  });

  it("paginates previews with more than 50 rows", async () => {
    const roster = [
      {
        private_profile_id: "g1",
        user_id: "u-g1",
        email: "grader1@school.edu",
        role: "grader",
        disabled: false,
        class_role_id: 2,
        name: "Grader 1"
      }
    ];
    const activeSubmissions = [];
    const lines = ["student_email,grader_email"];
    for (let i = 1; i <= 55; i++) {
      roster.push({
        private_profile_id: `s-${i}`,
        user_id: `u-${i}`,
        email: `s${i}@school.edu`,
        role: "student",
        disabled: false,
        class_role_id: 10,
        name: `Student ${i}`
      });
      activeSubmissions.push({
        id: 1000 + i,
        profile_id: `s-${i}`,
        assignment_group_id: null,
        not_ready: false,
        is_manual_placeholder: false
      });
      lines.push(`s${i}@school.edu,grader1@school.edu`);
    }
    mockLoadContext.mockResolvedValue(baseContext({ roster, activeSubmissions }));

    render(
      <ChakraProvider value={defaultSystem}>
        <CsvAssignmentImport
          classId={1}
          assignmentId={7}
          assignmentRepoMode="upload"
          rubric={RUBRIC}
          gradingRoleIds={GRADING_ROLES}
          rolesReady={true}
          timeZone="UTC"
          defaultDueDate="2026-09-10T23:59:00.000Z"
          onAssigned={jest.fn()}
        />
      </ChakraProvider>
    );

    const file = makeCsvFile(lines.join("\n"));
    fireEvent.change(screen.getByLabelText("CSV file"), { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText(/Showing 1–50 of 55 rows \(Page 1 of 2\)/)).toBeInTheDocument();
    });
    expect(screen.getByText("s1@school.edu")).toBeInTheDocument();
    expect(screen.queryByText("s55@school.edu")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() => {
      expect(screen.getByText(/Showing 51–55 of 55 rows \(Page 2 of 2\)/)).toBeInTheDocument();
    });
    expect(screen.getByText("s55@school.edu")).toBeInTheDocument();
    expect(screen.queryByText("s1@school.edu")).not.toBeInTheDocument();
  });

  it("excludes manual placeholder stubs by default and enables them when toggled", async () => {
    mockLoadContext.mockImplementation((_supabase: unknown, opts: { includeManualPlaceholders?: boolean }) =>
      Promise.resolve(
        baseContext({
          activeSubmissions: [
            {
              id: 101,
              profile_id: "s-alice",
              assignment_group_id: null,
              not_ready: false,
              is_manual_placeholder: true
            }
          ],
          includeManualPlaceholders: Boolean(opts.includeManualPlaceholders)
        })
      )
    );

    render(
      <ChakraProvider value={defaultSystem}>
        <CsvAssignmentImport
          classId={1}
          assignmentId={7}
          assignmentRepoMode="upload"
          rubric={RUBRIC}
          gradingRoleIds={GRADING_ROLES}
          rolesReady={true}
          timeZone="UTC"
          defaultDueDate="2026-09-10T23:59:00.000Z"
          onAssigned={jest.fn()}
        />
      </ChakraProvider>
    );

    const file = makeCsvFile("student_email,grader_email\nalice@school.edu,grader1@school.edu\n");
    fireEvent.change(screen.getByLabelText("CSV file"), { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText(/Submission 101 is a manual placeholder stub/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Assign 0 review\(s\)/ })).toBeDisabled();
    });

    fireEvent.click(screen.getByRole("checkbox", { name: /Include manual placeholder stubs/ }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Assign 1 review\(s\)/ })).not.toBeDisabled();
    });
  });

  it("resets the file input value after selection so a corrected CSV at the same path can be re-selected", async () => {
    mockLoadContext.mockResolvedValue(baseContext());

    render(
      <ChakraProvider value={defaultSystem}>
        <CsvAssignmentImport
          classId={1}
          assignmentId={7}
          assignmentRepoMode="upload"
          rubric={RUBRIC}
          gradingRoleIds={GRADING_ROLES}
          rolesReady={true}
          timeZone="UTC"
          defaultDueDate="2026-09-10T23:59:00.000Z"
          onAssigned={jest.fn()}
        />
      </ChakraProvider>
    );

    const input = screen.getByLabelText("CSV file") as HTMLInputElement;
    const badFile = makeCsvFile("student_email,grader_email\nalice@school.edu,nobody@school.edu\n", "graders.csv");
    fireEvent.change(input, { target: { files: [badFile] } });

    expect(input.value).toBe("");
    await waitFor(() => {
      expect(screen.getByText(/No one in this class has the email nobody@school\.edu/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Assign 0 review\(s\)/ })).toBeDisabled();
    });

    // Re-selecting an edited file with the exact same filename re-parses and updates the preview.
    const fixedFile = makeCsvFile("student_email,grader_email\nalice@school.edu,grader1@school.edu\n", "graders.csv");
    fireEvent.change(input, { target: { files: [fixedFile] } });

    expect(input.value).toBe("");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Assign 1 review\(s\)/ })).not.toBeDisabled();
    });
  });
});
