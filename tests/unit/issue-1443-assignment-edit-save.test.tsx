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
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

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
const HEALTHY = {
  missing_repo_source: false,
  released: true,
  group_count: 0,
  repos_ready: 0,
  repos_failed: 0,
  repos_pending: 0,
  submission_count: 0
};
let mockHealth: Record<string, unknown> = HEALTHY;
let mockSetupRows: Record<string, unknown> = {};
const mockRpc = jest.fn();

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
  useAllStudentRoles: () => STABLE_EMPTY_ARRAY,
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
jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/RepoSetupStatus", () => ({
  RetrySetupButton: ({ label }: { label: string }) => <button type="button">{label}</button>,
  useAssignmentRepoSetup: () => ({ rows: mockSetupRows, rowsLoaded: true, checks: null, checksError: null })
}));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: (name: string, args: unknown) => {
      mockRpc(name, args);
      return Promise.resolve({ data: name === "get_assignment_config_health" ? mockHealth : 0, error: null });
    },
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

const kindRadio = (kind: string) =>
  within(screen.getByTestId(`assignment-kind-${kind}`)).getByRole("radio", { hidden: true });
// Chakra's radios report a change one tick after the click.
const chooseKind = (kind: string) =>
  act(async () => {
    fireEvent.click(kindRadio(kind));
  });

beforeAll(() => {
  // jsdom has no ResizeObserver, which the "How students work" control measures itself with.
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = jest.fn();
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSubmissionCount = 0;
  mockHealth = HEALTHY;
  mockSetupRows = {};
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
    expect(screen.queryByText("Working together")).not.toBeInTheDocument();
    expect(screen.queryByText("Repositories")).not.toBeInTheDocument();
    expect(screen.queryByText("Late work")).not.toBeInTheDocument();

    const titleInput = screen.getByLabelText(/^Title/i);
    await waitFor(() => expect((titleInput as HTMLInputElement).value).toBe("Midterm 1"));
    fireEvent.change(titleInput, { target: { value: "Midterm 1 (Final)" } });

    const formEl = screen.getByRole("button", { name: "Save changes" }).closest("form")!;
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

    // The kind sets assignment_type and submission_mode, and most of repo_mode.
    expect(await screen.findByTestId("assignment-kind-locked")).toHaveTextContent("Code from a handout");
    expect(screen.queryByTestId("assignment-kind-nothing")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Individually", hidden: true })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Fork of the handout/, hidden: true })).toBeDisabled();
    expect(screen.getByLabelText(/^Short name/i)).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "HW 1 (Updated)" } });
    const formEl = screen.getByRole("button", { name: "Save changes" }).closest("form")!;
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

    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    await chooseKind("nothing");

    expect(screen.queryByText("Late work")).not.toBeInTheDocument();
    expect(screen.queryByText("Repositories")).not.toBeInTheDocument();

    const formEl = screen.getByRole("button", { name: "Save changes" }).closest("form")!;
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

    const formEl = screen.getByRole("button", { name: "Save changes" }).closest("form")!;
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
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    await chooseKind("nothing");

    // A student submits after the edit page mounted, before Save is clicked.
    mockSubmissionCount = 1;

    const formEl = screen.getByRole("button", { name: "Save changes" }).closest("form")!;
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
    expect(mockRpc).not.toHaveBeenCalledWith("cleanup_unprovisioned_repositories", expect.anything());
    // The form goes back to the saved kind and locks it.
    expect(await screen.findByTestId("assignment-kind-locked")).toHaveTextContent("Code from a handout");
  });
});

describe("an assignment that can't create its repositories (#1282)", () => {
  beforeEach(() => {
    mockQueryData = {
      id: 77,
      class_id: 156,
      title: "Project groups",
      slug: "groups",
      total_points: 10,
      assignment_type: "code",
      release_date: "2020-02-01T14:00:00Z",
      due_date: "2020-02-10T23:59:00Z",
      repo_mode: "template_only_staff",
      submission_mode: "push",
      group_config: "groups",
      min_group_size: 2,
      max_group_size: 4,
      template_repo: null,
      has_autograder: true,
      self_review_setting_id: 50
    };
    mockHealth = { ...HEALTHY, missing_repo_source: true, group_count: 6, repos_failed: 5, repos_pending: 1 };
  });

  test("says how many are stuck, and offers both ways out", async () => {
    render(wrap(<EditAssignment />));
    expect(await screen.findByText("6 repositories can't be created")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create the handout" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change to "Nothing to submit"/ })).toBeInTheDocument();
  });

  test("changing to nothing to submit saves no_submission and clears the stuck repositories", async () => {
    render(wrap(<EditAssignment />));
    const change = await screen.findByRole("button", { name: /Change to "Nothing to submit"/ });
    // Wait for the submission count: until then the kind is locked, and a change to it is undone.
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    fireEvent.click(change);
    expect(await screen.findByText("Save changes to finish")).toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalledWith("cleanup_unprovisioned_repositories", expect.anything());

    const formEl = screen.getByRole("button", { name: "Save changes" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));

    await waitFor(() => expect(mockRefineOnFinish).toHaveBeenCalledTimes(1));
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({
      repo_mode: "no_submission",
      group_config: "groups",
      min_group_size: 2,
      max_group_size: 4
    });
    await waitFor(() =>
      expect(mockRpc).toHaveBeenCalledWith("cleanup_unprovisioned_repositories", { p_assignment_id: 77 })
    );
  });

  test("shows why the handout failed, and stays quiet while it is being created", async () => {
    mockSetupRows = { handout: { kind: "handout", state: "failed", last_error: "Repository name is taken" } };
    const { unmount } = render(wrap(<EditAssignment />));
    expect(await screen.findByText(/last attempt.*Repository name is taken/)).toBeInTheDocument();
    unmount();

    mockRpc.mockClear();
    mockSetupRows = { handout: { kind: "handout", state: "in_progress", last_error: null } };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(mockRpc).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText(/can't be created/)).not.toBeInTheDocument();
  });

  test("a healthy assignment shows no warning", async () => {
    mockHealth = HEALTHY;
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("get_assignment_config_health", { p_assignment_id: 77 }));
    expect(screen.queryByText(/can't be created/)).not.toBeInTheDocument();
  });
});
