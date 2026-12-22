/**
 * Regression tests for #1051 (wrong self-review due date on the student Assignments dashboard)
 * and #527 (self-review not showing up as submitted on the Assignments tab, including group
 * assignments).
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import {
  isSelfReviewDashboardSubmitted,
  resolveSelfReviewDashboardDueDate,
  SelfReviewDueDate
} from "@/components/ui/assignment-due-date";
import StudentAssignmentsList from "@/app/course/[course_id]/assignments/studentAssignmentsList";
import type { AssignmentsForStudentDashboard } from "@/lib/studentGradeLabels";

const mockRpc = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "10" })
}));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: mockRpc })
}));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: ({ date }: { date: Date | string }) => (
    <span data-testid="tz-date">{typeof date === "string" ? date : date.toISOString()}</span>
  )
}));
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock("@/components/github/link-account", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/github/resend-org-invitation", () => ({ __esModule: true, default: () => null }));
jest.mock("@/hooks/useForgejoInstanceUrl", () => ({
  repoWebUrl: (_host: string, repo?: string) => (repo ? `https://github.com/${repo}` : undefined),
  useForgejoInstanceUrl: () => "https://github.com"
}));
jest.mock("@/hooks/useIdentities", () => ({
  useIdentity: () => ({ identities: [{ provider: "github" }] })
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    private_profile_id: "student-1",
    role: {
      private_profile_id: "student-1",
      classes: { id: 10, time_zone: "UTC", late_tokens_per_student: 0 }
    }
  })
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAssignments: () => [],
  useAssignmentDueDate: () => ({
    dueDate: new Date("2099-01-01T00:00:00Z"),
    originalDueDate: new Date("2099-01-01T00:00:00Z")
  }),
  useAssignmentGroupForUser: () => undefined,
  useCourseController: () => ({ assignmentDueDateExceptions: { create: jest.fn() } }),
  useLateTokens: () => []
}));
jest.mock("@/hooks/useCourseFeatures", () => ({
  useSuggestedDueDateEmphasisEnabled: () => false
}));
jest.mock("@refinedev/core", () => ({
  useList: () => ({
    data: {
      data: [
        {
          assignment_id: 2,
          assignment_groups: {
            id: 77,
            name: "Crimson Team",
            repositories: [{ repository: "org/crimson-repo" }]
          }
        }
      ]
    }
  })
}));

function makeDashboardRow(overrides: Partial<AssignmentsForStudentDashboard>): AssignmentsForStudentDashboard {
  return {
    id: 1,
    created_at: "2026-01-01T00:00:00Z",
    class_id: 10,
    title: "Assignment 1",
    release_date: "2026-01-01T00:00:00Z",
    due_date: "2026-01-10T23:59:00.000Z",
    student_repo_prefix: "a1",
    total_points: 100,
    has_autograder: true,
    has_handgrader: true,
    description: "",
    slug: "a1",
    template_repo: "org/template",
    allow_student_formed_groups: false,
    group_config: "individual",
    group_formation_deadline: "",
    max_group_size: 1,
    min_group_size: 1,
    archived_at: "",
    autograder_points: 50,
    grading_rubric_id: 10,
    max_late_tokens: 0,
    latest_template_sha: "",
    meta_grading_rubric_id: 0,
    self_review_rubric_id: 20,
    self_review_setting_id: 30,
    gradebook_column_id: 0,
    minutes_due_after_lab: 0,
    allow_not_graded_submissions: false,
    student_profile_id: "student-1",
    student_user_id: "user-1",
    submission_id: 100,
    submission_created_at: "2026-01-09T12:00:00Z",
    submission_is_active: true,
    submission_ordinal: 1,
    grader_result_errors: null,
    grader_result_id: 1,
    grader_result_score: 50,
    grader_result_max_score: 50,
    repository_id: 1,
    repository: "org/a1-student-1",
    is_github_ready: true,
    assignment_self_review_setting_id: 30,
    self_review_enabled: true,
    self_review_deadline_offset: 24,
    review_assignment_id: 500,
    review_submission_id: 100,
    review_assignment_due_date: "2026-01-15T23:59:00.000Z",
    review_assignment_completed_at: null as unknown as string,
    submission_review_id: 600,
    submission_review_completed_at: null as unknown as string,
    due_date_exception_id: 0,
    exception_hours: 0,
    exception_minutes: 0,
    exception_tokens_consumed: 0,
    exception_created_at: "",
    exception_creator_id: "",
    exception_note: "",
    grading_submission_review_id: 0,
    grading_submission_review_completed_at: "",
    grading_total_score: null as unknown as number,
    ...overrides
  };
}

beforeEach(() => {
  mockRpc.mockReset();
});

describe("resolveSelfReviewDashboardDueDate (#1051)", () => {
  it("prefers review_assignments.due_date over code due_date + deadline_offset", () => {
    const date = resolveSelfReviewDashboardDueDate({
      due_date: "2026-01-10T23:59:00.000Z",
      self_review_deadline_offset: 24,
      review_assignment_due_date: "2026-01-18T23:59:00.000Z"
    });
    expect(date?.toISOString()).toBe("2026-01-18T23:59:00.000Z");
  });

  it("falls back to due_date + offset when review_assignment_due_date is absent", () => {
    const date = resolveSelfReviewDashboardDueDate({
      due_date: "2026-01-10T23:59:00.000Z",
      self_review_deadline_offset: 24,
      review_assignment_due_date: null as unknown as string
    });
    expect(date?.toISOString()).toBe("2026-01-11T23:59:00.000Z");
  });
});

describe("isSelfReviewDashboardSubmitted (#527)", () => {
  it("returns true when review_assignment_completed_at is set even if submission_review_completed_at is null", () => {
    expect(
      isSelfReviewDashboardSubmitted({
        review_assignment_completed_at: "2026-01-15T12:00:00Z",
        submission_review_completed_at: null as unknown as string
      })
    ).toBe(true);
  });

  it("returns true when submission_review_completed_at is set as a fallback", () => {
    expect(
      isSelfReviewDashboardSubmitted({
        review_assignment_completed_at: null as unknown as string,
        submission_review_completed_at: "2026-01-15T12:00:00Z"
      })
    ).toBe(true);
  });

  it("returns false when neither completion timestamp is set", () => {
    expect(
      isSelfReviewDashboardSubmitted({
        review_assignment_completed_at: null as unknown as string,
        submission_review_completed_at: null as unknown as string
      })
    ).toBe(false);
  });
});

describe("SelfReviewDueDate (#1051)", () => {
  it("renders review_assignment_due_date instead of recomputing from code due_date + offset", () => {
    const row = makeDashboardRow({
      due_date: "2026-01-10T23:59:00.000Z",
      self_review_deadline_offset: 24,
      review_assignment_due_date: "2026-01-17T23:59:00.000Z"
    });
    render(
      <ChakraProvider value={defaultSystem}>
        <SelfReviewDueDate assignment={row} />
      </ChakraProvider>
    );
    expect(screen.getByTestId("tz-date").textContent).toBe("2026-01-17T23:59:00.000Z");
  });
});

describe("StudentAssignmentsList (#1051 & #527)", () => {
  it("uses review_assignment_due_date for Past/Upcoming bucketing and cell display, and marks group self-review Submitted from review_assignment_completed_at", async () => {
    const pastCodeDue = "2025-01-10T23:59:00.000Z";
    const pastSelfReviewDue = "2025-01-18T23:59:00.000Z"; // 8 days after code due (release_at + 24h), NOT 24h after code due
    const futureSelfReviewDue = "2099-06-15T23:59:00.000Z";

    mockRpc.mockResolvedValue({
      data: [
        makeDashboardRow({
          id: 1,
          title: "Homework 1",
          due_date: pastCodeDue,
          self_review_deadline_offset: 24,
          review_assignment_id: 501,
          review_assignment_due_date: pastSelfReviewDue,
          review_assignment_completed_at: null as unknown as string,
          submission_review_completed_at: null as unknown as string
        }),
        makeDashboardRow({
          id: 2,
          title: "Storm of Crimson Part 3",
          group_config: "groups",
          due_date: pastCodeDue,
          self_review_deadline_offset: 24,
          review_assignment_id: 502,
          review_assignment_due_date: futureSelfReviewDue,
          // #527: review_assignment.completed_at is set while submission_reviews.completed_at is null
          review_assignment_completed_at: "2025-01-12T10:00:00.000Z",
          submission_review_completed_at: null as unknown as string
        })
      ],
      error: null
    });

    render(
      <ChakraProvider value={defaultSystem}>
        <StudentAssignmentsList />
      </ChakraProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("Self Review for Homework 1")).toBeInTheDocument();
    });

    // Self Review for Homework 1 is in Past Assignments and shows its actual review_assignment_due_date (Jan 18), not Jan 11 (+24h).
    const hw1SelfReviewRow = screen.getByText("Self Review for Homework 1").closest("tr")!;
    expect(within(hw1SelfReviewRow).getByTestId("tz-date").textContent).toBe(pastSelfReviewDue);
    expect(within(hw1SelfReviewRow).getByText("Not Submitted")).toBeInTheDocument();

    // Self Review for Storm of Crimson Part 3 has a future review_assignment_due_date, so it belongs in Upcoming Assignments,
    // displays Crimson Team, and shows "Submitted" from review_assignment_completed_at.
    const tables = screen.getAllByRole("table");
    const [upcomingTable, pastTable] = tables;
    expect(within(pastTable).getByText("Self Review for Homework 1")).toBeInTheDocument();
    expect(within(upcomingTable).getByText("Self Review for Storm of Crimson Part 3")).toBeInTheDocument();

    const groupSelfReviewRow = screen.getByText("Self Review for Storm of Crimson Part 3").closest("tr")!;
    expect(within(groupSelfReviewRow).getByTestId("tz-date").textContent).toBe(futureSelfReviewDue);
    expect(within(groupSelfReviewRow).getByText("Submitted")).toBeInTheDocument();
    expect(within(groupSelfReviewRow).getByText("Crimson Team")).toBeInTheDocument();
  });
});
