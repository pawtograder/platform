/**
 * Regression tests for #1006 (self-review notice contradicting itself after submission)
 * and due-date consistency with `review_assignments.due_date`.
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import SelfReviewNotice from "@/components/ui/self-review-notice";
import type {
  Assignment,
  ReviewAssignments,
  SelfReviewSettings,
  Submission,
  UserRole
} from "@/utils/supabase/DatabaseTypes";

const mockState = {
  dueDate: new Date("2026-12-01T23:59:00Z") as Date | undefined,
  myReviewAssignments: [] as Partial<ReviewAssignments>[],
  selfReviewRubric: { id: 99, review_round: "self-review" } as { id: number; review_round: string } | undefined,
  group: undefined as { id: number } | undefined,
  linkedSubmissionReview: undefined as { id: number; completed_at: string | null } | undefined
};

jest.mock("@refinedev/core", () => ({
  useOne: ({ queryOptions }: { queryOptions?: { enabled?: boolean } }) => ({
    data: queryOptions?.enabled === false ? undefined : { data: mockState.linkedSubmissionReview }
  })
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "2", assignment_id: "3" })
}));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: ({ date }: { date: Date | string }) => (
    <span data-testid="tz-date">{typeof date === "string" ? date : date.toISOString()}</span>
  )
}));
jest.mock("@/app/course/[course_id]/assignments/[assignment_id]/finalizeSubmissionEarly", () => ({
  __esModule: true,
  default: ({ enabled }: { enabled: boolean }) => <button disabled={!enabled}>Finalize Submission Early</button>
}));
jest.mock("@/hooks/useAssignment", () => ({
  useMyReviewAssignments: () => mockState.myReviewAssignments,
  useRubric: () => mockState.selfReviewRubric
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentGroupForUser: () => mockState.group,
  useAssignmentDueDate: () => ({ dueDate: mockState.dueDate })
}));

const baseAssignment = { id: 3, class_id: 2, due_date: "2026-12-01T23:59:00Z" } as Assignment;
const baseEnrollment = { private_profile_id: "student-a", role: "student" } as UserRole;
const baseSubmission = { id: 55, is_active: true } as Submission;
const baseSettings = {
  id: 1,
  class_id: 2,
  enabled: true,
  allow_early: true,
  deadline_offset: 24,
  release_at: null
} as SelfReviewSettings;

function renderNotice(overrides?: { review_settings?: Partial<SelfReviewSettings>; activeSubmission?: Submission }) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <SelfReviewNotice
        review_settings={{ ...baseSettings, ...overrides?.review_settings }}
        assignment={baseAssignment}
        enrollment={baseEnrollment}
        activeSubmission={overrides && "activeSubmission" in overrides ? overrides.activeSubmission : baseSubmission}
      />
    </ChakraProvider>
  );
}

beforeEach(() => {
  mockState.dueDate = new Date("2026-12-01T23:59:00Z");
  mockState.myReviewAssignments = [];
  mockState.selfReviewRubric = { id: 99, review_round: "self-review" };
  mockState.group = undefined;
  mockState.linkedSubmissionReview = undefined;
});

describe("SelfReviewNotice (#1006)", () => {
  it("renders a non-warning submitted state with a View Self Review link once completed", () => {
    mockState.myReviewAssignments = [
      {
        id: 700,
        rubric_id: 99,
        submission_id: 55,
        due_date: "2026-12-05T23:59:00Z",
        completed_at: "2026-12-04T18:30:00Z",
        completed_by: "teammate-b"
      }
    ];

    renderNotice();

    expect(screen.getByRole("heading", { name: "Self Review Submitted" })).toBeInTheDocument();
    expect(screen.getByText(/You have submitted your self review for this assignment\./)).toBeInTheDocument();
    expect(screen.getByTestId("tz-date").textContent).toBe("2026-12-04T18:30:00Z");

    const viewLink = screen.getByRole("link", { name: "View Self Review" });
    expect(viewLink).toHaveAttribute("href", "/course/2/assignments/3/submissions/55/files?review_assignment_id=700");

    // Must not contradict itself with warning/due/button copy.
    expect(screen.queryByText("Self Review Now Due")).not.toBeInTheDocument();
    expect(screen.queryByText(/press the button/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Complete Self Review" })).not.toBeInTheDocument();
  });

  it("falls back to linked submission_reviews.completed_at when review_assignments.completed_at is null", () => {
    mockState.myReviewAssignments = [
      {
        id: 702,
        rubric_id: 99,
        submission_id: 55,
        submission_review_id: 888,
        due_date: "2026-12-05T23:59:00Z",
        completed_at: null
      }
    ];
    mockState.linkedSubmissionReview = {
      id: 888,
      completed_at: "2026-12-04T20:15:00Z"
    };

    renderNotice();

    expect(screen.getByRole("heading", { name: "Self Review Submitted" })).toBeInTheDocument();
    expect(screen.getByTestId("tz-date").textContent).toBe("2026-12-04T20:15:00Z");
    expect(screen.getByRole("link", { name: "View Self Review" })).toHaveAttribute(
      "href",
      "/course/2/assignments/3/submissions/55/files?review_assignment_id=702"
    );
    expect(screen.queryByText("Self Review Now Due")).not.toBeInTheDocument();
  });

  it("renders Self Review Now Due using review_assignments.due_date and shows the Complete button", () => {
    mockState.myReviewAssignments = [
      {
        id: 701,
        rubric_id: 99,
        submission_id: 55,
        // Distinct from assignment.due_date + 24h (e.g. from release_at or extension).
        due_date: "2026-12-10T23:59:00.000Z",
        completed_at: null
      }
    ];

    // Even when activeSubmission is omitted, the review assignment already carries submission_id.
    renderNotice({ activeSubmission: undefined });

    expect(screen.getByRole("heading", { name: "Self Review Now Due" })).toBeInTheDocument();
    expect(screen.getByTestId("tz-date").textContent).toBe("2026-12-10T23:59:00.000Z");

    const completeLink = screen.getByRole("link", { name: "Complete Self Review" });
    expect(completeLink).toHaveAttribute(
      "href",
      "/course/2/assignments/3/submissions/55/files?review_assignment_id=701"
    );
  });

  it("mentions release_at in Self Review Notice and omits early-access prompt when release_at is in the future", () => {
    const futureReleaseAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    renderNotice({ review_settings: { release_at: futureReleaseAt, deadline_offset: 48, allow_early: true } });

    expect(screen.getByRole("heading", { name: "Self Review Notice" })).toBeInTheDocument();
    expect(screen.getByTestId("tz-date").textContent).toBe(futureReleaseAt);
    expect(screen.getByText(/due 48 hours later\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finalize Submission Early" })).not.toBeInTheDocument();
  });

  it("matches dashboard selection by preferring the newest self-review assignment when none matches activeSubmission", () => {
    mockState.myReviewAssignments = [
      {
        id: 700,
        rubric_id: 99,
        submission_id: 40,
        created_at: "2026-12-01T10:00:00Z",
        due_date: "2026-12-02T23:59:00Z",
        completed_at: null
      },
      {
        id: 705,
        rubric_id: 99,
        submission_id: 41,
        created_at: "2026-12-03T10:00:00Z",
        due_date: "2026-12-04T23:59:00Z",
        completed_at: "2026-12-04T09:00:00Z"
      }
    ];

    renderNotice();

    expect(screen.getByRole("heading", { name: "Self Review Submitted" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View Self Review" })).toHaveAttribute(
      "href",
      "/course/2/assignments/3/submissions/41/files?review_assignment_id=705"
    );
  });

  it("renders nothing when self review is disabled", () => {
    const { container } = renderNotice({ review_settings: { enabled: false } });
    expect(container.textContent).toBe("");
  });
});
