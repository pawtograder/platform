/**
 * #1272: Paper exams and non-resubmittable assignments must not show git/code-assignment copy on
 * the shared submission layout (`submissions/[submissions_id]/layout.tsx`):
 * - No "The student can still make a new submission. Grading checks will not transfer." banner/chip
 * - No "Commit exam (Download)" / archive download link for synthetic non-git sha/repository rows
 * - No "No automated test results" / "Automated Check Results" / "Autograder Detail" chrome on paper exams
 */

import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";

let mockIsStaff = true;
let mockAssignment: Record<string, unknown> = {};
let mockSubmission: Record<string, unknown> = {};
let mockDueDate: Date | null = new Date("2099-01-01T00:00:00Z");

const STABLE_PARAMS = { course_id: "156", assignment_id: "77", submissions_id: "500" };
const STABLE_ROUTER = { replace: jest.fn(), push: jest.fn() };
const STABLE_SEARCH_PARAMS = new URLSearchParams();
const STABLE_LINKED_SURVEYS = { surveys: [], loading: false };
const STABLE_EMPTY_ARRAY: unknown[] = [];
const STABLE_CLASS_PROFILES = { private_profile_id: "student-1", isReadOnly: false };
const STABLE_COURSE_CONTROLLER = {};
const STABLE_SUBMISSION_CONTROLLER = { submission_reviews: { update: jest.fn() } };
const STABLE_USER_PROFILE = { name: "Ada Lovelace" };
const STABLE_FEEDBACK_MAP = new Map();
const STABLE_ERROR_PIN_MATCHES = { matches: new Map() };
const STABLE_SUBMISSION_HISTORY = { rows: [], isLoading: false, hasNewSubmission: false };

jest.mock("next/navigation", () => ({
  useParams: () => STABLE_PARAMS,
  usePathname: () => "/course/156/assignments/77/submissions/500/files",
  useRouter: () => STABLE_ROUTER,
  useSearchParams: () => STABLE_SEARCH_PARAMS
}));
jest.mock("next/link", () => {
  return function MockNextLink({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [k: string]: unknown;
  }) {
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  };
});
jest.mock("react-resizable-panels", () => ({
  Group: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Panel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Separator: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));
jest.mock("@/hooks/useForgejoInstanceUrl", () => ({
  useRepoWebHost: () => "https://github.com",
  repoWebUrl: (host: string | undefined, repo: string, suffix: string) =>
    host ? `${host}/${repo}${suffix}` : undefined
}));
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ assignment: mockAssignment }),
  useReviewAssignment: () => undefined,
  useReviewAssignmentRubricParts: () => STABLE_EMPTY_ARRAY,
  useRubric: () => undefined,
  useRubricById: () => undefined,
  useRubricParts: () => STABLE_EMPTY_ARRAY
}));
jest.mock("@/hooks/useAssignmentLinkedSurveys", () => ({
  useAssignmentLinkedSurveys: () => STABLE_LINKED_SURVEYS
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useCapability: () => true,
  useClassProfiles: () => STABLE_CLASS_PROFILES,
  useIsGraderOrInstructor: () => mockIsStaff,
  useIsInstructor: () => mockIsStaff
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentDueDate: () => ({
    dueDate: mockDueDate,
    hoursExtended: 0,
    time_zone: "America/New_York"
  }),
  useAssignmentGroupWithMembers: () => undefined,
  useCourseController: () => STABLE_COURSE_CONTROLLER,
  useIsDroppedStudent: () => false
}));
jest.mock("@/hooks/useSubmission", () => ({
  SubmissionProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useRubricCriteriaInstances: () => STABLE_EMPTY_ARRAY,
  useSubmission: () => mockSubmission,
  useSubmissionComments: () => STABLE_EMPTY_ARRAY,
  useSubmissionController: () => STABLE_SUBMISSION_CONTROLLER,
  useSubmissionReview: () => undefined,
  useSubmissionReviewOrGradingReview: () => undefined
}));
jest.mock("@/hooks/useSubmissionReview", () => ({
  useActiveReviewAssignmentId: () => undefined
}));
jest.mock("@/hooks/useStableDesktop", () => ({
  useStableDesktop: () => false
}));
jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: () => STABLE_USER_PROFILE
}));
jest.mock("@/hooks/useStudentSubmissionFeedback", () => ({
  useStudentSubmissionFeedback: () => STABLE_FEEDBACK_MAP
}));
jest.mock("@/hooks/useErrorPinMatches", () => ({
  useErrorPinMatches: () => STABLE_ERROR_PIN_MATCHES
}));
jest.mock("@/lib/TableController", () => ({
  useTableControllerTableValues: () => STABLE_EMPTY_ARRAY
}));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          order: () => Promise.resolve({ data: [], error: null })
        })
      })
    })
  })
}));
jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/due-date-exceptions/page", () => ({
  AdjustDueDateDialog: () => null
}));
jest.mock("@/components/discussion/ErrorPinCallout", () => ({
  ErrorPinCallout: () => null
}));
jest.mock("@/components/submissions/upload-submission-dialog", () => ({
  __esModule: true,
  default: () => <button type="button">Upload submission</button>
}));
jest.mock("@/components/submissions/group-members-popover", () => ({
  GroupMembersPopover: () => null
}));
jest.mock("@/components/submissions/staff-commit-history", () => ({
  StaffCommitHistory: () => null
}));
jest.mock("@/components/submissions/submission-header-notices", () => ({
  otherFeedbackDetail: () => "",
  otherFeedbackSentence: () => "",
  SubmissionNoticeChips: ({
    notices
  }: {
    notices: Array<{ id: string; chipLabel?: string; title: string; body: React.ReactNode }>;
  }) => (
    <div data-testid="notice-chips">
      {notices.map((n) => (
        <div key={n.id} data-testid={`notice-${n.id}`}>
          <span>{n.chipLabel}</span>
          <span>{n.title}</span>
          <span>{n.body}</span>
        </div>
      ))}
    </div>
  ),
  SubmissionNoticeStrip: () => null
}));
jest.mock("@/components/submissions/submission-switcher", () => ({
  SubmissionSwitcher: () => <span data-testid="submission-switcher" />,
  StatusChips: () => null,
  submissionStatusChips: () => STABLE_EMPTY_ARRAY,
  useSubmissionHistory: () => STABLE_SUBMISSION_HISTORY
}));
jest.mock("@/components/regrade-requests/SubmissionRegradeRequestsPanel", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/ui/assignment-due-date", () => ({
  AssignmentDueDate: () => <span data-testid="assignment-due-date" />
}));
jest.mock("@/components/ui/assignment-grading-toolbar", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/ui/self-review-due-date-information", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/ui/student-summary", () => ({
  __esModule: true,
  default: () => <span data-testid="student-summary" />
}));
jest.mock("@/components/ui/submission-review-assignments", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/ui/submission-review-toolbar", () => ({
  __esModule: true,
  default: () => null,
  CompleteReviewButton: () => null
}));
jest.mock("@/components/ui/rubric-sidebar", () => ({
  ListOfRubricsInSidebar: () => <div data-testid="rubric-sidebar" />,
  RubricCheckComment: () => null
}));
jest.mock("@/components/ui/person-name", () => ({
  __esModule: true,
  default: () => <span>Person</span>
}));
jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: () => <span>date</span>
}));

import SubmissionsLayoutWrapper from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/[submissions_id]/layout";

const wrap = (ui: React.ReactElement) => <ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>;

beforeEach(() => {
  mockIsStaff = true;
  mockDueDate = new Date("2099-01-01T00:00:00Z");
  mockAssignment = {
    id: 77,
    class_id: 156,
    title: "Midterm Exam 1",
    slug: "midterm1",
    total_points: 100,
    autograder_points: null,
    assignment_type: "exam",
    repo_mode: "none",
    submission_mode: "push",
    has_autograder: false,
    git_provider: "github",
    enable_repo_analytics: false
  };
  mockSubmission = {
    id: 500,
    ordinal: 1,
    class_id: 156,
    assignment_id: 77,
    profile_id: "student-1",
    assignment_group_id: null,
    sha: "exam",
    repository: "exam-scan/99",
    submitted_via: "manual",
    run_number: 1,
    is_active: true,
    is_not_graded: false,
    grading_review_id: 900,
    grader_results: null,
    created_at: "2026-12-19T12:00:00Z"
  };
});

describe("Submission layout paper-exam copy & banners (#1272)", () => {
  test("paper exam (staff view) suppresses can-still-submit banner, commit/download link, and autograder chrome", () => {
    mockIsStaff = true;
    render(
      wrap(
        <SubmissionsLayoutWrapper>
          <div>Exam scan viewer</div>
        </SubmissionsLayoutWrapper>
      )
    );

    expect(screen.queryByTestId("notice-can-still-submit")).not.toBeInTheDocument();
    expect(screen.queryByText(/can still make a new submission/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Grading checks will not transfer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Commit exam/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^exam$/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Download commit exam/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/No automated test results/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Automated Check Results")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Autograder Detail/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Files/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Grade/i })).toBeInTheDocument();
  });

  test("paper exam (student view) does not show 'Commit exam' or '(Download)' links", () => {
    mockIsStaff = false;
    render(
      wrap(
        <SubmissionsLayoutWrapper>
          <div>Exam scan viewer</div>
        </SubmissionsLayoutWrapper>
      )
    );

    expect(screen.queryByText(/Commit exam/i)).not.toBeInTheDocument();
    expect(screen.queryByText("(Download)")).not.toBeInTheDocument();
    expect(screen.queryByText(/No automated test results/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Autograder Detail/i })).not.toBeInTheDocument();
  });

  test("no_submission manual assignment (staff view) also suppresses can-still-submit banner", () => {
    mockIsStaff = true;
    mockAssignment = {
      ...mockAssignment,
      title: "Oral Presentation",
      assignment_type: "code",
      repo_mode: "no_submission"
    };
    mockSubmission = {
      ...mockSubmission,
      sha: null,
      repository: null,
      submitted_via: "manual"
    };

    render(
      wrap(
        <SubmissionsLayoutWrapper>
          <div>Manual view</div>
        </SubmissionsLayoutWrapper>
      )
    );

    expect(screen.queryByTestId("notice-can-still-submit")).not.toBeInTheDocument();
    expect(screen.queryByText(/can still make a new submission/i)).not.toBeInTheDocument();
  });

  test("code repo-backed assignment before due date still shows can-still-submit notice, commit link, and Autograder Detail tab", () => {
    mockIsStaff = true;
    mockAssignment = {
      ...mockAssignment,
      title: "HW 1",
      assignment_type: "code",
      repo_mode: "template_only_staff",
      has_autograder: true
    };
    mockSubmission = {
      ...mockSubmission,
      sha: "abcdef1234567890",
      repository: "org/hw1-ada",
      submitted_via: "git",
      run_number: 2
    };

    render(
      wrap(
        <SubmissionsLayoutWrapper>
          <div>Code viewer</div>
        </SubmissionsLayoutWrapper>
      )
    );

    expect(screen.getByTestId("notice-can-still-submit")).toBeInTheDocument();
    expect(screen.getByText(/can still make a new submission/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "abcdef1" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Autograder Detail/i })).toBeInTheDocument();
  });
});
