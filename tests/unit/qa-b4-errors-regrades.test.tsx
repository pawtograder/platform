/**
 * Unit tests for QA B4-PR 6:
 * - I-4: Expected 42501 refusals in rubric save & group mentor update stay out of Sentry
 * - I-5: Refused assignment edit fires a single toast; settings failure says "updating", not "creating"
 * - I-7: Manage gradebook layout renders NoAccessPage via RequireClassCapability instead of silent redirect
 * - K-2: Resolved/escalated regrades on deleted rubric checks counted & flagged in dialogs and tables
 * - K-3: Singular vs plural grammar in ConfirmRubricCheckDeleteDialog
 * - K-5: StudentSummaryTrigger uses student display name (never raw UUID) for aria-label
 */
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";

// --- Mocks ---
const mockToasterCreate = jest.fn();
const mockToasterError = jest.fn();
const mockToasterSuccess = jest.fn();
const mockToasterWarning = jest.fn();

jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    create: (...args: unknown[]) => mockToasterCreate(...args),
    error: (...args: unknown[]) => mockToasterError(...args),
    success: (...args: unknown[]) => mockToasterSuccess(...args),
    warning: (...args: unknown[]) => mockToasterWarning(...args)
  }
}));

const mockRedirect = jest.fn();
jest.mock("next/navigation", () => ({
  redirect: (...args: unknown[]) => mockRedirect(...args),
  useParams: () => ({ course_id: "159", assignment_id: "105" }),
  useRouter: () => ({ push: jest.fn() })
}));
// The assignment editor reads the instructor flag for its late-commit re-grade prompt.
jest.mock("@/hooks/useClassProfiles", () => ({
  ...jest.requireActual("@/hooks/useClassProfiles"),
  useIsInstructor: () => true
}));

const mockUserHasClassCapability = jest.fn();
jest.mock("@/lib/ssrUtils", () => ({
  userHasClassCapability: (...args: unknown[]) => mockUserHasClassCapability(...args)
}));

const mockServerRpc = jest.fn();
jest.mock("@/utils/supabase/server", () => ({
  createClient: jest.fn(async () => ({
    rpc: (...args: unknown[]) => mockServerRpc(...args)
  }))
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: jest.fn(() => ({
    // The edit page reads the handout again before it saves an assignment that had none.
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
    rpc: jest.fn(async () => ({ data: null, error: null }))
  }))
}));

const mockRevalidateServerCaches = jest.fn(async () => undefined);
jest.mock("@/hooks/useRevalidateServerCaches", () => ({
  useRevalidateServerCaches: () => mockRevalidateServerCaches
}));

const mockGithubRepoConfigureWebhook = jest.fn(async () => ({}));
const mockAssignmentSyncAutograderWorkflow = jest.fn(async () => ({}));
jest.mock("@/lib/edgeFunctions", () => ({
  githubRepoConfigureWebhook: (...args: unknown[]) => mockGithubRepoConfigureWebhook(...args),
  assignmentSyncAutograderWorkflow: (...args: unknown[]) => mockAssignmentSyncAutograderWorkflow(...args)
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useStaffErrorRole: () => "grader"
}));

const mockFormOnFinish = jest.fn();
const mockUpdateAsync = jest.fn();
let mockQueryData: Record<string, unknown> = {
  id: 105,
  title: "HW 1",
  self_review_setting_id: 63,
  has_autograder: false,
  git_provider: "github",
  assignment_type: "code",
  repo_mode: "template_only_staff"
};
jest.mock("@refinedev/react-hook-form", () => ({
  useForm: () => ({
    reset: jest.fn(),
    setValue: jest.fn(),
    watch: jest.fn(() => ({})),
    getValues: jest.fn(),
    formState: { dirtyFields: {} },
    refineCore: {
      query: { data: { data: mockQueryData }, error: null },
      queryResult: { data: { data: mockQueryData } },
      onFinish: (...args: unknown[]) => mockFormOnFinish(...args)
    }
  })
}));

jest.mock("@refinedev/core", () => ({
  useOne: () => ({
    data: { data: { id: 63, enabled: true, deadline_offset: 24, allow_early: false, release_at: null } },
    isFetched: true
  }),
  useUpdate: () => ({
    mutate: jest.fn(),
    mutateAsync: (...args: unknown[]) => mockUpdateAsync(...args)
  })
}));

jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/RepoSetupStatus", () => ({
  RetrySetupButton: () => null,
  useAssignmentRepoSetup: () => ({ rows: {}, rowsLoaded: true, checks: null, checksError: null })
}));
jest.mock("@/app/course/[course_id]/manage/assignments/new/form", () => {
  return function MockAssignmentForm({ onSubmit }: { onSubmit: (values: Record<string, unknown>) => void }) {
    return (
      <button
        type="button"
        onClick={() =>
          onSubmit({
            title: "Edited Title",
            eval_config: "use_eval",
            deadline_offset: 48,
            allow_early: true,
            self_review_release_at: null,
            assignment_type: "code",
            repo_mode: "template_only_staff",
            template_repo: mockQueryData.template_repo ?? null,
            has_autograder: false
          })
        }
      >
        Save Assignment
      </button>
    );
  };
});

jest.mock("@/app/course/[course_id]/manage/gradebook/GradebookLayoutClient", () => {
  return function MockGradebookLayoutClient({
    children,
    initialGradebookRecords
  }: {
    children: React.ReactNode;
    initialGradebookRecords?: unknown;
  }) {
    return (
      <div data-testid="gradebook-layout-client" data-records={JSON.stringify(initialGradebookRecords)}>
        {children}
      </div>
    );
  };
});

// StudentSummaryTrigger mocks
let mockFindTableValue: unknown = undefined;
let mockUserProfile: { name: string; real_name?: string } | undefined = undefined;
jest.mock("@/hooks/useCourseController", () => ({
  useCourse: () => ({ id: 159, time_zone: "America/New_York" }),
  useCourseController: () => ({
    userRolesWithProfiles: {}
  }),
  useClassSections: () => [],
  useLabSections: () => []
}));
jest.mock("@/lib/TableController", () => ({
  useFindTableControllerValue: () => mockFindTableValue
}));
jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: () => mockUserProfile
}));

// Imports under test
import EditAssignment from "@/app/course/[course_id]/manage/assignments/[assignment_id]/edit/page";
import ManageGradebookLayout from "@/app/course/[course_id]/manage/gradebook/layout";
import { ConfirmRubricCheckDeleteDialog } from "@/components/rubric-editor/ConfirmRubricCheckDeleteDialog";
import { DeletedChecksReportDialog } from "@/components/rubric-editor/DeletedChecksReportDialog";
import {
  isRubricCheckDeletedForRegrade,
  REMOVED_RUBRIC_CHECK_LABEL,
  RubricCheckRemovedBadge,
  StatusCell
} from "@/components/regrade-requests/InstructorRegradeTableShared";
import StudentRegradeRequestsTable from "@/app/course/[course_id]/RegradeRequestsTable";
import StudentSummaryTrigger from "@/components/ui/student-summary";
import type { RubricCheckDeletionPreview, DeletedRubricChecksReport } from "@/lib/rubric/deletionReport";
import type { RegradeRequestWithDetails } from "@/utils/supabase/DatabaseTypes";

function renderWithChakra(ui: React.ReactElement) {
  return render(<ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>);
}

const repoRoot = path.resolve(__dirname, "../..");

beforeEach(() => {
  jest.clearAllMocks();
  mockFindTableValue = undefined;
  mockUserProfile = undefined;
  mockQueryData = {
    id: 105,
    title: "HW 1",
    self_review_setting_id: 63,
    has_autograder: false,
    git_provider: "github",
    assignment_type: "code",
    repo_mode: "repo"
  };
});

describe("I-4: Expected 42501 refusals stay out of Sentry", () => {
  it("rubric/page.tsx handleSaveError uses reportUnexpectedError with expected 42501 and preserves PostgREST errors", () => {
    const src = fs.readFileSync(
      path.join(repoRoot, "app/course/[course_id]/manage/assignments/[assignment_id]/rubric/page.tsx"),
      "utf8"
    );
    const fnStart = src.indexOf("const handleSaveError = useCallback(");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("const handleSaveSuccess = useCallback(", fnStart);
    const handleSaveErrorSrc = src.slice(fnStart, fnEnd);

    expect(handleSaveErrorSrc).toContain("reportUnexpectedError");
    expect(handleSaveErrorSrc).toContain('expected: ["42501"]');
    expect(handleSaveErrorSrc).not.toContain("Sentry.captureException");
    // Ensure RPC error sites preserve PostgREST error objects (and their .code) instead of wrapping in new Error(message)
    expect(src).not.toContain("throw new Error(previewError.message)");
    expect(src).not.toContain("throw new Error(retryError.message)");
    expect(src).not.toContain("throw new Error(error.message)");
  });

  it("groups/page.tsx updateMentor uses reportUnexpectedError with expected 42501 instead of Sentry.captureException", () => {
    const src = fs.readFileSync(
      path.join(repoRoot, "app/course/[course_id]/manage/assignments/[assignment_id]/groups/page.tsx"),
      "utf8"
    );
    const fnStart = src.indexOf("const updateMentor = async");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("const exportToCSV =", fnStart);
    const updateMentorSrc = src.slice(fnStart, fnEnd);

    expect(updateMentorSrc).toContain("reportUnexpectedError");
    expect(updateMentorSrc).toContain('expected: ["42501"]');
    expect(updateMentorSrc).not.toContain("Sentry.captureException");
  });
});

describe("I-5: EditAssignment error toasts", () => {
  it("emits only one error toast on a refused assignment edit and does not attempt self review settings update", async () => {
    mockFormOnFinish.mockRejectedValueOnce(new Error("You don't have permission to update this assignment."));

    renderWithChakra(<EditAssignment />);
    fireEvent.click(screen.getByRole("button", { name: "Save Assignment" }));

    await waitFor(() => {
      expect(mockToasterCreate).toHaveBeenCalledTimes(1);
    });
    expect(mockToasterCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Update Error",
        type: "error"
      })
    );
    expect(mockFormOnFinish).toHaveBeenCalledTimes(1);
    expect(mockToasterError).not.toHaveBeenCalled();
    expect(mockUpdateAsync).not.toHaveBeenCalled();
  });

  it("shows 'Error updating self review settings' (not 'creating') and still finishes workflow sync if only settings fail", async () => {
    mockQueryData = {
      ...mockQueryData,
      template_repo: "org/hw1-handout",
      has_autograder: true
    };
    mockFormOnFinish.mockResolvedValueOnce({ data: { updated_at: "2026-12-16T00:00:00Z" } });
    mockUpdateAsync.mockRejectedValueOnce({ code: "42501", message: "permission denied" });

    renderWithChakra(<EditAssignment />);
    fireEvent.click(screen.getByRole("button", { name: "Save Assignment" }));

    await waitFor(() => {
      expect(mockToasterError).toHaveBeenCalledTimes(1);
    });
    expect(mockToasterError).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Error updating self review settings"
      })
    );
    expect(mockGithubRepoConfigureWebhook).toHaveBeenCalledTimes(1);
    expect(mockAssignmentSyncAutograderWorkflow).toHaveBeenCalledTimes(1);
    expect(mockToasterCreate).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Assignment Updated" }));
  });
});

describe("I-7: ManageGradebookLayout renders NoAccessPage via RequireClassCapability", () => {
  async function invokeAsyncComponent(element: React.ReactElement): Promise<React.ReactElement> {
    const fn = element.type as (props: Record<string, unknown>) => Promise<React.ReactElement>;
    return fn(element.props as Record<string, unknown>);
  }

  it("renders NoAccessPage without redirecting or fetching gradebook records when manage_gradebook is missing", async () => {
    mockUserHasClassCapability.mockResolvedValueOnce(false);

    const tree = await ManageGradebookLayout({
      params: Promise.resolve({ course_id: "159" }),
      children: <div>Gradebook content</div>
    });
    // Resolve RequireClassCapability (async server component), then let React render NoAccessPage
    const resolved = await invokeAsyncComponent(tree);
    renderWithChakra(resolved);

    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockServerRpc).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "You do not have access to this page" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Course Home" })).toHaveAttribute("href", "/course/159");
    expect(screen.queryByText("Gradebook content")).not.toBeInTheDocument();
  });

  it("fetches initial gradebook records and renders children when manage_gradebook is held", async () => {
    mockUserHasClassCapability.mockResolvedValueOnce(true);
    mockServerRpc.mockResolvedValueOnce({ data: [{ student_id: "s1" }], error: null });

    const tree = await ManageGradebookLayout({
      params: Promise.resolve({ course_id: "159" }),
      children: <div>Gradebook content</div>
    });
    // Resolve RequireClassCapability -> fragment -> GradebookLayoutWithData
    const afterGate = await invokeAsyncComponent(tree);
    const childEl = (afterGate.props as { children: React.ReactElement }).children;
    const resolved = await invokeAsyncComponent(childEl);
    renderWithChakra(resolved);

    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockServerRpc).toHaveBeenCalledWith("get_gradebook_records_for_all_students", { p_class_id: 159 });
    expect(screen.getByTestId("gradebook-layout-client")).toBeInTheDocument();
    expect(screen.getByText("Gradebook content")).toBeInTheDocument();
  });
});

describe("K-2 & K-3: ConfirmRubricCheckDeleteDialog, DeletedChecksReportDialog, RegradeRequestsTable, and migration", () => {
  const singleCheckPreview: RubricCheckDeletionPreview = {
    previewed_at: "2026-12-16T01:00:00Z",
    checks: [
      {
        check_id: 537,
        check_name: "QA K Keep Me",
        check_points: 3,
        criterion_id: 10,
        criterion_name: "Correctness",
        part_id: 1,
        part_name: "Part 1",
        submission_count: 1,
        comment_count: 1,
        released_submission_count: 1,
        active_regrade_request_count: 2,
        open_regrade_request_count: 1,
        escalated_regrade_request_count: 1,
        resolved_regrade_request_count: 1,
        bare_regrade_request_count: 0,
        applications: [
          {
            submission_id: 2077,
            submission_ordinal: 1,
            is_active: true,
            student_or_group_name: "Student One",
            is_group: false,
            submission_review_id: 900,
            review_released: true,
            grader_profile_id: "grader-1",
            grader_name: "Grader One",
            grader_email: "grader1@example.edu",
            comment_id: 701,
            comment_type: "submission",
            file_name: null,
            line: null,
            artifact_name: null,
            points: 8,
            comment_text: "Updated via regrade",
            created_at: "2026-12-16T00:00:00Z",
            regrade_request: {
              regrade_request_id: 213,
              status: "resolved",
              initial_points: 3,
              resolved_points: 8,
              closed_points: null
            }
          }
        ],
        bare_regrade_requests: []
      }
    ]
  };

  it("uses singular grammar for a single check (K-3) and displays open, escalated, and resolved regrade impacts (K-2)", () => {
    renderWithChakra(
      <ConfirmRubricCheckDeleteDialog
        open={true}
        preview={singleCheckPreview}
        courseId={161}
        assignmentId={106}
        isSubmitting={false}
        isRefreshing={false}
        onRefresh={jest.fn()}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    );

    expect(screen.getByText(/Deleting this rubric check will soft-delete/)).toBeInTheDocument();
    expect(screen.queryByText(/Deleting these rubric check\b/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/1 open regrade request linked to this check will be automatically resolved/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/linked to these check\b/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/1 escalated regrade request linked to this check will remain escalated/)
    ).toBeInTheDocument();
    expect(screen.getByText(/1 resolved regrade decision linked to this check will be undone/)).toBeInTheDocument();
    expect(screen.getByText("1 open regrade")).toBeInTheDocument();
    expect(screen.getByText("1 escalated regrade")).toBeInTheDocument();
    expect(screen.getByText("1 resolved regrade")).toBeInTheDocument();
    expect(screen.getByText("Regrade resolved (+5 pts, 3 → 8)")).toBeInTheDocument();
  });

  it("uses plural grammar when deleting multiple checks (K-3)", () => {
    const multiPreview: RubricCheckDeletionPreview = {
      previewed_at: "2026-12-16T01:00:00Z",
      checks: [
        singleCheckPreview.checks[0],
        {
          ...singleCheckPreview.checks[0],
          check_id: 538,
          check_name: "Second Check"
        }
      ]
    };

    renderWithChakra(
      <ConfirmRubricCheckDeleteDialog
        open={true}
        preview={multiPreview}
        courseId={161}
        assignmentId={106}
        isSubmitting={false}
        isRefreshing={false}
        onRefresh={jest.fn()}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    );

    expect(screen.getByText(/Deleting these rubric checks will soft-delete/)).toBeInTheDocument();
    expect(
      screen.getByText(/2 open regrade requests linked to these checks will be automatically resolved/)
    ).toBeInTheDocument();
  });

  it("shows undone regrade decisions in DeletedChecksReportDialog (K-2)", () => {
    const report: DeletedRubricChecksReport = {
      deleted_at: "2026-12-16T01:05:00Z",
      rubric_id: 42,
      rubric_name: "Grading Rubric",
      checks: singleCheckPreview.checks
    };

    renderWithChakra(
      <DeletedChecksReportDialog
        open={true}
        report={report}
        courseId={161}
        assignmentId={106}
        assignmentTitle="HW 1"
        onClose={jest.fn()}
      />
    );

    expect(screen.getByText("3 regrades affected")).toBeInTheDocument();
    expect(screen.getByText(/1 resolved regrade decision was undone/)).toBeInTheDocument();
    expect(screen.getByText("Regrade resolved (+5 pts, 3 → 8)")).toBeInTheDocument();
  });

  it("flags deleted rubric checks in instructor StatusCell/RubricCheckRemovedBadge and student RegradeRequestsTable", () => {
    expect(
      isRubricCheckDeletedForRegrade({
        resolution_reason: "rubric_check_deleted",
        rubric_check_id: null,
        submission_comments: [{ rubric_check_id: null, deleted_at: "2026-12-16T00:00:00Z" }]
      })
    ).toBe(true);

    // Even before migration backfill (resolution_reason = 'grader'), a soft-deleted comment with NULL rubric_check_id is detected
    expect(
      isRubricCheckDeletedForRegrade({
        resolution_reason: "grader",
        rubric_check_id: null,
        submission_comments: [{ rubric_check_id: null, deleted_at: "2026-12-16T00:00:00Z" }]
      })
    ).toBe(true);

    // Normal comment with rubric_check_id is NOT flagged
    expect(
      isRubricCheckDeletedForRegrade({
        resolution_reason: "grader",
        rubric_check_id: 10,
        submission_comments: [{ rubric_check_id: 10, deleted_at: null }]
      })
    ).toBe(false);

    // Soft-deleted general (checkless) comment auto-resolved with comment_deleted is NOT misclassified as removed check
    expect(
      isRubricCheckDeletedForRegrade({
        resolution_reason: "comment_deleted",
        rubric_check_id: null,
        submission_comments: [{ rubric_check_id: null, deleted_at: "2026-12-16T00:00:00Z" }]
      })
    ).toBe(false);

    const { rerender } = renderWithChakra(
      <div>
        <StatusCell status="resolved" resolutionReason="rubric_check_deleted" isRubricCheckDeleted={true} />
        <RubricCheckRemovedBadge />
      </div>
    );
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.getByText("Action needed")).toBeInTheDocument();
    expect(screen.getByText(REMOVED_RUBRIC_CHECK_LABEL)).toBeInTheDocument();

    // Closed by instructor should NOT show "Action needed", while RubricCheckRemovedBadge still renders
    rerender(
      <ChakraProvider value={defaultSystem}>
        <StatusCell status="closed" resolutionReason="instructor" isRubricCheckDeleted={true} />
      </ChakraProvider>
    );
    expect(screen.getByText("Closed")).toBeInTheDocument();
    expect(screen.queryByText("Action needed")).not.toBeInTheDocument();

    const studentRow = {
      id: 213,
      submission_id: 2077,
      assignment_id: 106,
      status: "resolved",
      resolution_reason: "rubric_check_deleted",
      initial_points: 3,
      resolved_points: 8,
      closed_points: null,
      created_at: "2026-12-16T00:00:00Z",
      last_updated_at: "2026-12-16T01:00:00Z",
      assignments: { title: "HW 1" },
      submissions: { ordinal: 1 },
      submission_file_comments: [],
      submission_artifact_comments: [],
      submission_comments: [{ rubric_checks: null }]
    } as unknown as RegradeRequestWithDetails;

    renderWithChakra(<StudentRegradeRequestsTable regradeRequests={[studentRow]} courseId={161} />);
    expect(screen.getByText("Removed rubric check")).toBeInTheDocument();
    expect(screen.getByText("Action needed")).toBeInTheDocument();
  });

  it("migration 20261217060000 preserves SECURITY DEFINER, search_path, and REVOKE/GRANT", () => {
    const sql = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/20261217060000_rubric_check_delete_regrade_visibility.sql"),
      "utf8"
    );
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public._collect_rubric_check_usage(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.preview_rubric_check_deletions(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.update_rubric_full_with_report(");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path TO 'public'");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public._collect_rubric_check_usage(bigint, bigint, bigint[]) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public._collect_rubric_check_usage(bigint, bigint, bigint[]) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.preview_rubric_check_deletions(bigint, bigint[]) FROM PUBLIC, anon;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.preview_rubric_check_deletions(bigint, bigint[]) TO authenticated, service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[]) FROM PUBLIC, anon;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[]) TO authenticated, service_role;"
    );
    expect(sql).toContain("resolved_regrade_request_count");
    expect(sql).toContain("closed_regrade_request_count");
    expect(sql).toContain("escalated_regrade_request_count");
    expect(sql).toContain("comment_regrades AS (");
    expect(sql).toContain("comment_regrade:");
    expect(sql).toContain("v_affected_comment_regrade_ids");
  });
});

describe("K-5: StudentSummaryTrigger accessible name", () => {
  const uuid = "9f44fe00-0cb3-43e4-aaae-c573aaea8392";

  it("uses the student's display name from userRole and never exposes the raw UUID", () => {
    mockFindTableValue = {
      private_profile_id: uuid,
      profiles: { name: "Jane Doe", short_name: "Jane" }
    };

    renderWithChakra(<StudentSummaryTrigger student_id={uuid} course_id={161} />);
    const link = screen.getByRole("link", { name: "Open student summary for Jane Doe in new tab" });
    expect(link).toBeInTheDocument();
    expect(link.getAttribute("aria-label")).not.toContain(uuid);
  });

  it("falls back to useUserProfile display name when userRole is not loaded", () => {
    mockFindTableValue = undefined;
    mockUserProfile = { name: "Fallback Student" };

    renderWithChakra(<StudentSummaryTrigger student_id={uuid} course_id={161} />);
    const link = screen.getByRole("link", { name: "Open student summary for Fallback Student in new tab" });
    expect(link).toBeInTheDocument();
    expect(link.getAttribute("aria-label")).not.toContain(uuid);
  });

  it("falls back gracefully without UUID when no profile name is available", () => {
    mockFindTableValue = undefined;
    mockUserProfile = undefined;

    renderWithChakra(<StudentSummaryTrigger student_id={uuid} course_id={161} />);
    const link = screen.getByRole("link", { name: "Open student summary in new tab" });
    expect(link).toBeInTheDocument();
    expect(link.getAttribute("aria-label")).not.toContain(uuid);
  });
});
