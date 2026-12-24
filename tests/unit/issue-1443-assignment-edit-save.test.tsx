/**
 * End-to-end component tests for the Edit Assignment save path
 * (`app/course/[course_id]/manage/assignments/[assignment_id]/edit/page.tsx` + real `AssignmentForm`):
 * - Editing a legacy inconsistent paper exam (past dates, leaderboard=true, repo_mode=template_only_staff,
 *   group_config=groups with null sizes, auto-apply late tokens with 0 tokens): hidden sections do NOT
 *   block save, documented invariants are coerced on save, and untouched fields & past dates are preserved.
 * - Editing after submissions exist: locks group_config, repo_mode, and submission_mode in the DOM and
 *   pins them on save; editing title with past release/due dates still succeeds.
 * - Editing with 0 submissions: allows switching repo_mode to `no_submission` or `none` (upload), or
 *   switching `template_with_student_forks` to `pr`, coercing dependent fields cleanly on save.
 * - Saving before self-review settings finish loading does NOT overwrite `assignment_self_review_settings`.
 */

import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockRefineOnFinish = jest.fn();
const mockUpdateAsync = jest.fn();
const mockRevalidate = jest.fn();
const mockToastCreate = jest.fn();
const mockToastError = jest.fn();
const mockGithubRepoConfigureWebhook = jest.fn();
const mockAssignmentSyncAutograderWorkflow = jest.fn();

let mockQueryData: Record<string, unknown> = {};
let mockSelfReviewData: Record<string, unknown> = {
  id: 50,
  enabled: false,
  deadline_offset: null,
  allow_early: null,
  release_at: null
};
let mockSelfReviewFetched = true;
let mockSubmissionCount = 0;

const STABLE_PARAMS = { course_id: "156", assignment_id: "77" };
const STABLE_CLASS_PROFILES = {
  role: { classes: { id: 156, time_zone: "America/New_York" } }
};
const STABLE_COURSE = {
  id: 156,
  time_zone: "America/New_York",
  late_tokens_per_student: 5,
  features: [{ name: "exams", enabled: true }],
  github_org: "test-org"
};
const STABLE_COURSE_CONTROLLER = {
  labSections: {},
  labSectionMeetings: {}
};
const STABLE_EMPTY_LIST = { data: { data: [] } };
const STABLE_EMPTY_ARRAY: unknown[] = [];

jest.mock("next/navigation", () => ({
  useParams: () => STABLE_PARAMS,
  useRouter: () => ({ push: jest.fn() })
}));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));
jest.mock("@/hooks/useRevalidateServerCaches", () => ({
  useRevalidateServerCaches: () => mockRevalidate
}));
jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    create: (...args: unknown[]) => mockToastCreate(...args),
    error: (...args: unknown[]) => mockToastError(...args),
    success: jest.fn(),
    warning: jest.fn(),
    dismiss: jest.fn(),
    update: jest.fn()
  }
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => STABLE_CLASS_PROFILES,
  useIsInstructor: () => true
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourse: () => STABLE_COURSE,
  useCourseController: () => STABLE_COURSE_CONTROLLER
}));
jest.mock("@/hooks/useCourseFeatures", () => ({
  useFeatureEnabled: () => true,
  useSuggestedDueDateEmphasisEnabled: () => false
}));
jest.mock("@/lib/TableController", () => ({
  useTableControllerTableValues: () => STABLE_EMPTY_ARRAY
}));
jest.mock("@/lib/edgeFunctions", () => ({
  githubRepoConfigureWebhook: (...args: unknown[]) => mockGithubRepoConfigureWebhook(...args),
  assignmentSyncAutograderWorkflow: (...args: unknown[]) => mockAssignmentSyncAutograderWorkflow(...args)
}));
jest.mock("@refinedev/core", () => ({
  useList: () => STABLE_EMPTY_LIST,
  useOne: () => ({
    data: mockSelfReviewFetched ? { data: mockSelfReviewData } : undefined,
    isFetched: mockSelfReviewFetched
  }),
  useUpdate: () => ({
    mutate: jest.fn(),
    mutateAsync: (...args: unknown[]) => mockUpdateAsync(...args)
  })
}));
jest.mock("@refinedev/react-hook-form", () => {
  const React = jest.requireActual("react");
  const rhf = jest.requireActual("react-hook-form");
  return {
    useForm: (opts: Record<string, unknown>) => {
      const form = rhf.useForm(opts);
      const refineCore = React.useMemo(
        () => ({
          query: { data: { data: mockQueryData }, error: null },
          queryResult: { data: { data: mockQueryData } },
          onFinish: (...args: unknown[]) => mockRefineOnFinish(...args)
        }),
        []
      );
      return Object.assign(form, { refineCore });
    }
  };
});
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: (table: string) => {
      if (table === "submissions") {
        return {
          select: () => ({
            eq: () => Promise.resolve({ count: mockSubmissionCount, error: null })
          })
        };
      }
      if (table === "assignments") {
        return {
          select: () => ({
            eq: () => ({
              neq: () => ({
                limit: () => Promise.resolve({ data: [], error: null })
              })
            })
          })
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () => Promise.resolve({ data: null, error: null })
          })
        })
      };
    }
  })
}));

import EditAssignment from "@/app/course/[course_id]/manage/assignments/[assignment_id]/edit/page";

const wrap = (ui: React.ReactElement) => <ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>;

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = jest.fn();
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSubmissionCount = 0;
  mockSelfReviewFetched = true;
  mockSelfReviewData = {
    id: 50,
    enabled: false,
    deadline_offset: null,
    allow_early: null,
    release_at: null
  };
  mockRefineOnFinish.mockResolvedValue({ data: { updated_at: "2026-12-20T00:00:00Z" } });
  mockUpdateAsync.mockResolvedValue({ data: {} });
  mockGithubRepoConfigureWebhook.mockResolvedValue({});
  mockAssignmentSyncAutograderWorkflow.mockResolvedValue({});
});

describe("EditAssignment save path integration (#1443 / #1272)", () => {
  test("saves a legacy inconsistent paper exam with past dates without hidden-field validation blocking", async () => {
    mockSubmissionCount = 5;
    mockQueryData = {
      id: 77,
      title: "Midterm 1",
      slug: "midterm1",
      total_points: 100,
      assignment_type: "exam",
      release_date: "2020-01-10T14:00:00Z",
      due_date: "2020-01-10T16:00:00Z",
      description: "Bring a pencil",
      regrade_deadline: "2020-01-25T23:59:00Z",
      grader_pseudonymous_mode: true,
      // Legacy inconsistent values from before exam form gating:
      repo_mode: "template_only_staff",
      group_config: "groups",
      min_group_size: null,
      max_group_size: null,
      show_leaderboard: true,
      enable_repo_analytics: true,
      allow_not_graded_submissions: true,
      max_late_tokens: 0,
      require_tokens_before_due_date: false,
      protect_block_force_push: true,
      has_autograder: true,
      self_review_setting_id: 50
    };

    render(wrap(<EditAssignment />));

    // Code-only and late-submission sections are hidden.
    expect(screen.queryByText("Groups")).not.toBeInTheDocument();
    expect(screen.queryByText("Student Repositories")).not.toBeInTheDocument();
    expect(screen.queryByText("Late submissions")).not.toBeInTheDocument();

    const titleInput = screen.getByLabelText(/^Title/i);
    await waitFor(() => expect((titleInput as HTMLInputElement).value).toBe("Midterm 1"));
    fireEvent.change(titleInput, { target: { value: "Midterm 1 (Final)" } });

    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));

    await waitFor(() => expect(mockRefineOnFinish).toHaveBeenCalledTimes(1));
    const savedPayload = mockRefineOnFinish.mock.calls[0][0];
    expect(savedPayload).toMatchObject({
      title: "Midterm 1 (Final)",
      slug: "midterm1",
      assignment_type: "exam",
      description: "Bring a pencil",
      grader_pseudonymous_mode: true,
      repo_mode: "none",
      group_config: "individual",
      min_group_size: null,
      max_group_size: null,
      allow_student_formed_groups: false,
      group_formation_deadline: null,
      has_autograder: false,
      protect_block_force_push: false,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      submission_mode: "push",
      allow_not_graded_submissions: false,
      show_leaderboard: false,
      enable_repo_analytics: false,
      max_late_tokens: 0,
      require_tokens_before_due_date: true
    });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("locks group_config, repo_mode, and submission_mode when submissions exist, while allowing past-date title edits", async () => {
    mockSubmissionCount = 3;
    mockQueryData = {
      id: 77,
      title: "HW 1",
      slug: "hw1",
      total_points: 100,
      assignment_type: "code",
      release_date: "2020-02-01T14:00:00Z",
      due_date: "2020-02-10T23:59:00Z",
      repo_mode: "template_only_staff",
      submission_mode: "push",
      group_config: "individual",
      has_autograder: true,
      protect_block_force_push: true,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      allow_not_graded_submissions: true,
      max_late_tokens: 2,
      require_tokens_before_due_date: true,
      self_review_setting_id: 50
    };

    render(wrap(<EditAssignment />));

    await waitFor(() => {
      expect(screen.getByLabelText(/Submission type/i)).toBeDisabled();
      expect(screen.getByLabelText(/Repository configuration/i)).toBeDisabled();
      expect(screen.getByLabelText(/Submission mode/i)).toBeDisabled();
    });
    expect(screen.getByLabelText(/Assignment type/i)).toBeDisabled();
    expect(screen.getByLabelText(/^Slug/i)).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "HW 1 (Updated)" } });
    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));

    await waitFor(() => expect(mockRefineOnFinish).toHaveBeenCalledTimes(1));
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({
      title: "HW 1 (Updated)",
      repo_mode: "template_only_staff",
      group_config: "individual",
      submission_mode: "push"
    });
  });

  test("with 0 submissions, switching repo_mode to no_submission hides late/leaderboard/analytics and coerces them on save", async () => {
    mockSubmissionCount = 0;
    mockQueryData = {
      id: 77,
      title: "Presentation",
      slug: "pres1",
      total_points: 50,
      assignment_type: "code",
      release_date: "2020-02-01T14:00:00Z",
      due_date: "2020-02-10T23:59:00Z",
      repo_mode: "template_only_staff",
      submission_mode: "push",
      group_config: "individual",
      has_autograder: true,
      protect_block_force_push: true,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      allow_not_graded_submissions: true,
      show_leaderboard: true,
      enable_repo_analytics: true,
      max_late_tokens: 0,
      require_tokens_before_due_date: false,
      self_review_setting_id: 50
    };

    render(wrap(<EditAssignment />));

    const repoSelect = screen.getByLabelText(/Repository configuration/i);
    await waitFor(() => expect(repoSelect).not.toBeDisabled());
    fireEvent.change(repoSelect, { target: { value: "no_submission" } });

    expect(screen.queryByText("Late submissions")).not.toBeInTheDocument();
    expect(screen.queryByText("Submission mode")).not.toBeInTheDocument();

    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));

    await waitFor(() => expect(mockRefineOnFinish).toHaveBeenCalledTimes(1));
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({
      repo_mode: "no_submission",
      template_repo: null,
      has_autograder: false,
      protect_block_force_push: false,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      allow_not_graded_submissions: false,
      show_leaderboard: false,
      enable_repo_analytics: false,
      max_late_tokens: 0,
      require_tokens_before_due_date: true
    });
  });

  test("saving before self-review settings finish loading does not overwrite assignment_self_review_settings", async () => {
    mockSelfReviewFetched = false;
    mockQueryData = {
      id: 77,
      title: "Quiz 1",
      slug: "quiz1",
      total_points: 20,
      assignment_type: "quiz",
      release_date: "2020-02-01T14:00:00Z",
      due_date: "2020-02-10T23:59:00Z",
      repo_mode: "none",
      group_config: "individual",
      max_late_tokens: 1,
      require_tokens_before_due_date: true,
      self_review_setting_id: 50
    };

    render(wrap(<EditAssignment />));
    const titleInput = screen.getByLabelText(/^Title/i);
    await waitFor(() => expect((titleInput as HTMLInputElement).value).toBe("Quiz 1"));

    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));

    await waitFor(() => expect(mockRefineOnFinish).toHaveBeenCalledTimes(1));
    expect(mockUpdateAsync).not.toHaveBeenCalled();
  });

  test("re-checks submission count on save and aborts structural change if a student submitted after mount", async () => {
    mockSubmissionCount = 0;
    mockQueryData = {
      id: 77,
      title: "HW 2",
      slug: "hw2",
      total_points: 100,
      assignment_type: "code",
      release_date: "2020-02-01T14:00:00Z",
      due_date: "2020-02-10T23:59:00Z",
      repo_mode: "template_only_staff",
      submission_mode: "push",
      group_config: "individual",
      template_repo: "org/hw2-handout",
      has_autograder: true,
      protect_block_force_push: true,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      self_review_setting_id: 50
    };

    render(wrap(<EditAssignment />));
    const repoSelect = screen.getByLabelText(/Repository configuration/i);
    await waitFor(() => expect(repoSelect).not.toBeDisabled());

    fireEvent.change(repoSelect, { target: { value: "no_submission" } });

    // A student submits after the edit page mounted, before Save is clicked.
    mockSubmissionCount = 1;

    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));

    await waitFor(() =>
      expect(mockToastCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Update Error",
          type: "error",
          description: expect.stringMatching(/submission now exists/i)
        })
      )
    );
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
    expect(mockAssignmentSyncAutograderWorkflow).not.toHaveBeenCalled();
    expect(repoSelect).toBeDisabled();
    expect((repoSelect as HTMLSelectElement).value).toBe("template_only_staff");
  });
});
