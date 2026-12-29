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
let mockSelfReviewFailed = false;
const mockSelfReviewRefetch = jest.fn();
const mockRefetch = jest.fn();
let mockChecks: Record<string, unknown> | null = null;
let mockHealthError: { message: string } | null = null;
let mockSubmissionError: { message: string } | null = null;
let mockSources: Record<string, unknown>[] = [];
let mockListLoading = false;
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
let mockCapabilities = new Set(["manage_assignments", "manage_student_repositories"]);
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
  useIsInstructor: () => true,
  useCapability: (name: string) => mockCapabilities.has(name)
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
  useList: () => (mockSources.length && !mockListLoading ? { data: { data: mockSources } } : STABLE_EMPTY_LIST),
  useOne: () => ({
    data: mockSelfReviewFetched ? { data: mockSelfReviewData } : undefined,
    isFetched: mockSelfReviewFetched || mockSelfReviewFailed,
    isError: mockSelfReviewFailed,
    refetch: mockSelfReviewRefetch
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
      const { setValue, getValues } = form;
      const row = mockQueryData;
      const refineCore = React.useMemo(
        () => ({
          query: { data: { data: row }, error: null, refetch: mockRefetch },
          queryResult: { data: { data: row } },
          onFinish: (...args: unknown[]) => mockRefineOnFinish(...args)
        }),
        [row]
      );
      // As the real hook does: every new row is copied over the form, typed values included.
      React.useEffect(() => {
        for (const name of Object.keys(getValues())) {
          if (name in row) setValue(name, row[name]);
        }
      }, [row, setValue, getValues]);
      return Object.assign(form, { refineCore });
    }
  };
});
jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/RepoSetupStatus", () => ({
  RetrySetupButton: ({ label }: { label: string }) => <button type="button">{label}</button>,
  useAssignmentRepoSetup: () => ({ rows: mockSetupRows, rowsLoaded: true, checks: mockChecks, checksError: null })
}));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: (name: string, args: unknown) => {
      mockRpc(name, args);
      if (name === "get_assignment_config_health") {
        return Promise.resolve({ data: mockHealthError ? null : mockHealth, error: mockHealthError });
      }
      return Promise.resolve({ data: 0, error: null });
    },
    from: (table: string) => {
      if (table === "submissions") {
        return {
          select: () => ({
            eq: () =>
              Promise.resolve({ count: mockSubmissionError ? null : mockSubmissionCount, error: mockSubmissionError })
          })
        };
      }
      if (table === "assignments") {
        return {
          select: () => ({
            eq: (_column: string, id: number) => ({
              maybeSingle: () => Promise.resolve({ data: mockSources.find((s) => s.id === id) ?? null, error: null }),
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

const submit = () =>
  act(async () => {
    fireEvent.submit(screen.getByRole("button", { name: "Save changes" }).closest("form")!);
  });
const save = async () => {
  await submit();
  await waitFor(() => expect(mockRefineOnFinish).toHaveBeenCalledTimes(1));
};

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
  mockCapabilities = new Set(["manage_assignments", "manage_student_repositories"]);
  mockSelfReviewFetched = true;
  mockSelfReviewFailed = false;
  mockChecks = null;
  mockHealthError = null;
  mockSubmissionError = null;
  mockSources = [];
  mockListLoading = false;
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
      max_late_tokens: 0,
      require_tokens_before_due_date: true,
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
    const reason = await screen.findByText("Repository name is taken");
    expect(reason.parentElement).toHaveTextContent(/last attempt.*Repository name is taken/);
    // The message can hold anything, so bug-report recordings must leave it out.
    expect(reason).toHaveAttribute("data-report-block");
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
    mockQueryData = { ...mockQueryData, template_repo: "org/groups-handout" };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("get_assignment_config_health", { p_assignment_id: 77 }));
    expect(screen.queryByText(/can't be created/)).not.toBeInTheDocument();
  });

  test("still warns when the counts can't be read", async () => {
    mockHealthError = { message: "offline" };
    render(wrap(<EditAssignment />));
    expect(await screen.findByText("Repositories can't be created for this assignment")).toBeInTheDocument();
  });

  test("doesn't offer to switch while the submission check has failed", async () => {
    mockSubmissionError = { message: "offline" };
    render(wrap(<EditAssignment />));
    expect(await screen.findByText("6 repositories can't be created")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create the handout" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Change to "Nothing to submit"/ })).not.toBeInTheDocument();
  });

  test("leaves the stuck repositories alone when the instructor unticks the box", async () => {
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    expect(screen.queryByRole("checkbox", { name: /could never be created/ })).not.toBeInTheDocument();
    await chooseKind("nothing");
    const clear = await screen.findByRole("checkbox", { name: /could never be created/ });
    expect(clear).toBeChecked();
    await act(async () => fireEvent.click(clear));
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ repo_mode: "no_submission" });
    expect(mockRpc).not.toHaveBeenCalledWith("cleanup_unprovisioned_repositories", expect.anything());
  });

  test("isn't offered to someone without manage_student_repositories, and nothing is cleared", async () => {
    mockCapabilities = new Set(["manage_assignments"]);
    render(wrap(<EditAssignment />));
    expect(await screen.findByText("6 repositories can't be created")).toBeInTheDocument();
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    await chooseKind("nothing");
    expect(await screen.findByText("Save changes to finish")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /could never be created/ })).not.toBeInTheDocument();
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ repo_mode: "no_submission" });
    expect(mockRpc).not.toHaveBeenCalledWith("cleanup_unprovisioned_repositories", expect.anything());
  });

  test("a release date can't move into the past before the handout exists", async () => {
    mockQueryData = { ...mockQueryData, release_date: "2099-01-01T14:00:00Z", due_date: "2099-02-01T14:00:00Z" };
    render(wrap(<EditAssignment />));
    const release = screen.getByLabelText(/^Release/);
    await waitFor(() => expect((release as HTMLInputElement).value).not.toBe(""));
    fireEvent.change(release, { target: { value: "2020-01-01T09:00" } });
    await submit();
    expect(await screen.findByText(/no handout yet/)).toBeInTheDocument();
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
  });

  test("an assignment already released without a handout can still be renamed", async () => {
    render(wrap(<EditAssignment />));
    const title = screen.getByLabelText(/^Title/);
    await waitFor(() => expect((title as HTMLInputElement).value).toBe("Project groups"));
    fireEvent.change(title, { target: { value: "Renamed" } });
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ title: "Renamed" });
  });

  test("when the handout is created while the page is open, unsaved changes stay and the save doesn't detach it", async () => {
    mockQueryData = { ...mockQueryData, release_date: "2099-01-01T14:00:00Z", due_date: "2099-02-01T14:00:00Z" };
    mockChecks = { template_repo: null };
    const { rerender } = render(wrap(<EditAssignment />));
    const title = () => screen.getByLabelText(/^Title/) as HTMLInputElement;
    await waitFor(() => expect(title().value).toBe("Project groups"));
    fireEvent.change(title(), { target: { value: "Typed before setup finished" } });
    expect(mockRefetch).not.toHaveBeenCalled();
    mockRpc.mockClear();

    // The job finishes. The page has not read the new row yet.
    mockChecks = { template_repo: "org/groups-handout" };
    rerender(wrap(<EditAssignment />));
    await waitFor(() => expect(mockRefetch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("get_assignment_config_health", { p_assignment_id: 77 }));
    await save();
    const written = mockRefineOnFinish.mock.calls[0][0];
    expect(written).toMatchObject({ title: "Typed before setup finished", repo_mode: "template_only_staff" });
    expect(written).not.toHaveProperty("template_repo");
    expect(written).not.toHaveProperty("latest_template_sha");
  });

  test("a save works from the handout created since the page loaded", async () => {
    mockQueryData = { ...mockQueryData, release_date: "2099-01-01T14:00:00Z", due_date: "2099-02-01T14:00:00Z" };
    mockSources = [{ id: 77, template_repo: "org/new-handout", upstream_repo: null, latest_template_sha: "abc" }];
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("pull_request")).not.toBeDisabled());
    await chooseKind("pull_request");
    await save();
    const written = mockRefineOnFinish.mock.calls[0][0];
    // Pull requests are matched by upstream_repo, so it has to follow the new handout.
    expect(written).toMatchObject({ submission_mode: "pr", upstream_repo: "org/new-handout" });
    expect(written).not.toHaveProperty("template_repo");
  });

  test("a save can't change to a prior assignment once the handout was created", async () => {
    mockQueryData = { ...mockQueryData, release_date: "2099-01-01T14:00:00Z", due_date: "2099-02-01T14:00:00Z" };
    mockSources = [
      { id: 77, template_repo: "org/new-handout" },
      { id: 1, title: "HW A", repo_mode: "template_only_staff", template_repo: "org/a", has_autograder: true }
    ];
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("prior")).not.toBeDisabled());
    await chooseKind("prior");
    await act(async () => fireEvent.change(screen.getByLabelText(/^Prior assignment/), { target: { value: "1" } }));
    await submit();
    await waitFor(() =>
      expect(mockToastCreate).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringMatching(/handout has been created/) })
      )
    );
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
  });

  test("nothing is cleared when the counts couldn't be read, because nothing was offered", async () => {
    mockHealthError = { message: "offline" };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    await chooseKind("nothing");
    expect(screen.queryByRole("checkbox", { name: /could never be created/ })).not.toBeInTheDocument();
    await save();
    expect(mockRpc).not.toHaveBeenCalledWith("cleanup_unprovisioned_repositories", expect.anything());
  });

  test("a new copy of the row keeps unsaved changes and drops the warning", async () => {
    const { rerender } = render(wrap(<EditAssignment />));
    const title = () => screen.getByLabelText(/^Title/) as HTMLInputElement;
    await waitFor(() => expect(title().value).toBe("Project groups"));
    fireEvent.change(title(), { target: { value: "Typed" } });
    mockQueryData = { ...mockQueryData, template_repo: "org/groups-handout", updated_at: "later" };
    rerender(wrap(<EditAssignment />));
    await waitFor(() => expect(screen.queryByText(/can't be created/)).not.toBeInTheDocument());
    expect(title().value).toBe("Typed");
  });
});

describe("a released assignment without repositories (#1282)", () => {
  beforeEach(() => {
    mockQueryData = {
      id: 77,
      class_id: 156,
      title: "Project groups",
      slug: "groups",
      total_points: 10,
      assignment_type: "code",
      git_provider: "github",
      release_date: "2020-02-01T14:00:00Z",
      due_date: "2020-02-10T23:59:00Z",
      repo_mode: "no_submission",
      submission_mode: "push",
      group_config: "groups",
      min_group_size: 2,
      max_group_size: 4,
      max_late_tokens: 0,
      require_tokens_before_due_date: true,
      template_repo: null,
      has_autograder: false,
      skip_repo_setup: false,
      self_review_setting_id: 50
    };
  });

  test("can switch to a handout, because the same save queues the job that creates it", async () => {
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("handout")).not.toBeDisabled());
    await chooseKind("handout");
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({
      repo_mode: "template_only_staff",
      submission_mode: "push"
    });
  });

  test("can't when nothing would create the handout", async () => {
    mockQueryData = { ...mockQueryData, skip_repo_setup: true };
    const { unmount } = render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("upload")).not.toBeDisabled());
    expect(kindRadio("handout")).toBeDisabled();
    unmount();

    mockQueryData = { ...mockQueryData, skip_repo_setup: false };
    mockSetupRows = { handout: { kind: "handout", state: "ready" } };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("upload")).not.toBeDisabled());
    expect(kindRadio("handout")).toBeDisabled();
  });
});

describe("settings that are easy to change by accident (#1282)", () => {
  const CODE = {
    id: 77,
    class_id: 156,
    title: "HW 3",
    slug: "hw3",
    total_points: 10,
    assignment_type: "code",
    release_date: "2099-02-01T14:00:00Z",
    due_date: "2099-02-10T23:59:00Z",
    repo_mode: "template_only_staff",
    submission_mode: "push",
    group_config: "individual",
    template_repo: "org/hw3-handout",
    has_autograder: true,
    protect_block_force_push: true,
    protect_require_pull_request: false,
    max_late_tokens: 0,
    require_tokens_before_due_date: true,
    protect_required_reviewers: 0,
    self_review_setting_id: 50
  };
  const A = { id: 1, title: "HW A", repo_mode: "template_only_staff", template_repo: "org/a", has_autograder: true };
  const B = { ...A, id: 2, title: "HW B", template_repo: "org/b", has_autograder: false };
  const C = { ...A, id: 3, title: "HW C", template_repo: null };
  const source = () => screen.getByLabelText(/^Prior assignment/) as HTMLSelectElement;
  const autograder = () => screen.getByRole("checkbox", { name: "Run the autograder", hidden: true });

  test("looking at another prior assignment and going back leaves the autograder on", async () => {
    mockSources = [A, B, C];
    mockQueryData = { ...CODE, repo_mode: "fork_from_prior_assignment", source_assignment_id: 1, template_repo: null };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(source()).not.toBeDisabled());
    expect(autograder()).toBeChecked();
    await act(async () => fireEvent.change(source(), { target: { value: "2" } }));
    expect(autograder()).not.toBeChecked();
    await act(async () => fireEvent.change(source(), { target: { value: "1" } }));
    expect(autograder()).toBeChecked();
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ source_assignment_id: 1, has_autograder: true });
    expect(mockAssignmentSyncAutograderWorkflow).not.toHaveBeenCalled();
  });

  test("a new prior assignment brings its autograder setting", async () => {
    mockSources = [A, B, C];
    mockQueryData = { ...CODE, repo_mode: "fork_from_prior_assignment", source_assignment_id: 1, template_repo: null };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(source()).not.toBeDisabled());
    expect(screen.getByRole("option", { name: "HW C (no handout yet)", hidden: true })).toBeDisabled();
    await act(async () => fireEvent.change(source(), { target: { value: "2" } }));
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ source_assignment_id: 2, has_autograder: false });
  });

  test("turning the autograder off is refused while a prior assignment on the same handout has it on", async () => {
    mockSources = [A];
    // The list hasn't loaded, so the form can't tell. The save checks for itself.
    mockListLoading = true;
    mockQueryData = {
      ...CODE,
      repo_mode: "fork_from_prior_assignment",
      source_assignment_id: 1,
      template_repo: "org/a",
      has_autograder: true
    };
    const { rerender } = render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    expect(autograder()).toBeDisabled();
    mockListLoading = false;
    rerender(wrap(<EditAssignment />));
    await waitFor(() => expect(screen.getByText(/Same as HW A/)).toBeInTheDocument());
    expect(autograder()).toBeDisabled();

    // Even if the prior assignment's setting changed after this page read it.
    mockSources = [{ ...A, has_autograder: false }];
    rerender(wrap(<EditAssignment />));
    await waitFor(() => expect(autograder()).not.toBeDisabled());
    await act(async () => fireEvent.click(autograder()));
    mockSources = [A];
    await submit();
    await waitFor(() =>
      expect(mockToastCreate).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringMatching(/needs the same setting/) })
      )
    );
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
    expect(mockAssignmentSyncAutograderWorkflow).not.toHaveBeenCalled();
  });

  test("a file upload can become a continuation of an autograded assignment", async () => {
    mockSources = [A, B];
    mockQueryData = { ...CODE, repo_mode: "none", template_repo: null, has_autograder: false };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("prior")).not.toBeDisabled());
    await chooseKind("prior");
    await act(async () => fireEvent.change(source(), { target: { value: "1" } }));
    // The save queues the setup that creates the solution repository, so having none yet is fine.
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({
      repo_mode: "fork_from_prior_assignment",
      source_assignment_id: 1,
      has_autograder: true
    });
  });

  test("the prior assignment is fixed once its handout is shared, and stays when saving", async () => {
    mockSources = [A, B];
    mockQueryData = {
      ...CODE,
      repo_mode: "fork_from_prior_assignment",
      source_assignment_id: 1,
      template_repo: "org/a"
    };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    expect(source()).toBeDisabled();
    expect(kindRadio("handout")).toBeDisabled();
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ source_assignment_id: 1 });
  });

  test("a saved pull-request continuation saves even if its prior assignment has the autograder on", async () => {
    mockSources = [A, B];
    mockQueryData = {
      ...CODE,
      repo_mode: "fork_from_prior_assignment",
      submission_mode: "pr",
      source_assignment_id: 1,
      template_repo: "org/a",
      has_autograder: false
    };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    expect(source()).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "HW 3 renamed" } });
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ title: "HW 3 renamed", source_assignment_id: 1 });
  });

  test("a saved push continuation can't switch to pull requests while its prior assignment has the autograder on", async () => {
    mockSources = [A, B];
    mockQueryData = {
      ...CODE,
      repo_mode: "fork_from_prior_assignment",
      submission_mode: "push",
      source_assignment_id: 1,
      template_repo: "org/a",
      has_autograder: true
    };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(kindRadio("nothing")).not.toBeDisabled());
    await act(async () => {
      const submitBy = screen.getByRole("radiogroup", { name: "How students submit", hidden: true });
      fireEvent.click(within(submitBy).getByRole("radio", { name: /Pull request/, hidden: true }));
    });
    await submit();
    expect(await screen.findByText(/has the autograder on, which pull requests can't use/)).toBeInTheDocument();
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
  });

  test("pull requests can't continue from a newly chosen assignment with the autograder on", async () => {
    mockSources = [A, B];
    mockQueryData = {
      ...CODE,
      repo_mode: "fork_from_prior_assignment",
      submission_mode: "pr",
      source_assignment_id: 2,
      template_repo: null,
      has_autograder: false
    };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect(source()).not.toBeDisabled());
    await act(async () => fireEvent.change(source(), { target: { value: "1" } }));
    await submit();
    expect(await screen.findByText(/has the autograder on, which pull requests can't use/)).toBeInTheDocument();
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
  });

  test("a failed read of the self-evaluation settings says so and never overwrites them", async () => {
    mockSelfReviewFetched = false;
    mockSelfReviewFailed = true;
    mockQueryData = CODE;
    render(wrap(<EditAssignment />));
    expect(await screen.findByText("Self-evaluation settings couldn't be loaded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again", hidden: true }));
    expect(mockSelfReviewRefetch).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "HW 3 renamed" } });
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ title: "HW 3 renamed" });
    expect(mockUpdateAsync).not.toHaveBeenCalled();
  });

  test("self-evaluation settings that arrive late keep a typed title, and Discard brings back both", async () => {
    mockSelfReviewFetched = false;
    mockSelfReviewData = { id: 50, enabled: true, deadline_offset: 48, allow_early: true, release_at: null };
    mockQueryData = CODE;
    const { rerender } = render(wrap(<EditAssignment />));
    const title = () => screen.getByLabelText(/^Title/) as HTMLInputElement;
    await waitFor(() => expect(title().value).toBe("HW 3"));
    fireEvent.change(title(), { target: { value: "Typed" } });
    mockSelfReviewFetched = true;
    rerender(wrap(<EditAssignment />));
    const hours = () => screen.getByLabelText(/^Hours to finish/) as HTMLInputElement;
    await waitFor(() => expect(hours().value).toBe("48"));
    expect(title().value).toBe("Typed");

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard changes" })));
    expect(title().value).toBe("HW 3");
    expect(hours().value).toBe("48");

    fireEvent.change(title(), { target: { value: "Second" } });
    await save();
    expect(mockUpdateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ values: expect.objectContaining({ enabled: true, deadline_offset: 48 }) })
    );
  });

  test("a saved short name that today's rules refuse doesn't block other changes", async () => {
    mockQueryData = { ...CODE, slug: "Homework-Three-Old-Name" };
    render(wrap(<EditAssignment />));
    const title = screen.getByLabelText(/^Title/);
    await waitFor(() => expect((title as HTMLInputElement).value).toBe("HW 3"));
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ slug: "Homework-Three-Old-Name" });
  });

  test("an unused number of reviews is saved as 0", async () => {
    mockQueryData = { ...CODE, protect_required_reviewers: 6 };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect((screen.getByLabelText(/^Title/) as HTMLInputElement).value).toBe("HW 3"));
    await save();
    expect(mockRefineOnFinish.mock.calls[0][0]).toMatchObject({ protect_required_reviewers: 0 });
  });

  test("finding pull requests by branch name needs a valid pattern", async () => {
    mockQueryData = {
      ...CODE,
      repo_mode: "template_with_student_forks",
      submission_mode: "pr",
      has_autograder: false,
      pr_identification: "branch_convention",
      pr_branch_convention: "("
    };
    render(wrap(<EditAssignment />));
    await waitFor(() => expect((screen.getByLabelText(/^Title/) as HTMLInputElement).value).toBe("HW 3"));
    await submit();
    expect(await screen.findByText("This isn't a valid regular expression")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Branch name pattern/), { target: { value: " " } });
    await submit();
    expect(await screen.findByText(/This is required to find pull requests/)).toBeInTheDocument();
    expect(mockRefineOnFinish).not.toHaveBeenCalled();
  });
});
