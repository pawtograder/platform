import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import {
  AssignmentRepoSetupAlert,
  AssignmentRepoSetupProvider,
  AssignmentReposAndReadinessBar,
  type RepoSetupChecks
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/RepoSetupStatus";

let mockPathname = "/course/1/manage/assignments/10";
let mockAssignment: Record<string, unknown>;
let mockSetupRows: Record<string, unknown>[] = [];
let mockChecks: RepoSetupChecks | null = null;
let mockChecksError: { message: string } | null = null;
let mockCanManage = true;

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "1", assignment_id: "10" }),
  usePathname: () => mockPathname
}));

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ assignment: mockAssignment })
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useCapability: () => mockCanManage
}));

jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({ classRealTimeController: undefined })
}));

jest.mock("@/hooks/useForgejoInstanceUrl", () => ({
  useRepoWebHost: () => "https://github.com"
}));

jest.mock("@/lib/TableController", () => ({
  __esModule: true,
  default: class {
    close() {}
    async refetchAll() {}
  },
  useIsTableControllerReady: () => true,
  useTableControllerTableValues: () => mockSetupRows
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({}) }) }),
    rpc: async () => (mockChecksError ? { data: null, error: mockChecksError } : { data: mockChecks, error: null })
  })
}));

function renderBar() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <AssignmentRepoSetupProvider assignmentId={10}>
        <AssignmentRepoSetupAlert />
        <AssignmentReposAndReadinessBar />
      </AssignmentRepoSetupProvider>
    </ChakraProvider>
  );
}

describe("AssignmentReposAndReadinessBar & AssignmentRepoSetupAlert", () => {
  beforeEach(() => {
    mockPathname = "/course/1/manage/assignments/10";
    mockCanManage = true;
    mockChecksError = null;
    mockAssignment = {
      id: 10,
      class_id: 1,
      repo_mode: "template_only_staff",
      git_provider: "github",
      has_autograder: true,
      template_repo: "pawtograder-org/cs101-hw1-handout",
      latest_template_sha: "abc1234",
      autograder_points: 100,
      release_date: "2026-01-01T00:00:00Z"
    };
    mockSetupRows = [
      {
        kind: "handout",
        state: "ready",
        repo_full_name: "pawtograder-org/cs101-hw1-handout",
        last_error: null,
        attempts: 1,
        failures: 0,
        updated_at: "2026-01-01T00:00:00Z"
      },
      {
        kind: "solution",
        state: "ready",
        repo_full_name: "pawtograder-org/cs101-hw1-solution",
        last_error: null,
        attempts: 1,
        failures: 0,
        updated_at: "2026-01-01T00:00:00Z"
      }
    ];
    mockChecks = {
      repo_mode: "template_only_staff",
      git_provider: "github",
      has_autograder: true,
      release_date: "2026-01-01T00:00:00Z",
      template_repo: "pawtograder-org/cs101-hw1-handout",
      latest_template_sha: "abc1234",
      workflow_sha_set: true,
      grader_repo: "pawtograder-org/cs101-hw1-solution",
      config_present: true,
      graded_parts_count: 3,
      latest_autograder_sha: "def5678",
      handout_hashes_seeded: true
    };
  });

  it("shows compact repo links with full org/repo accessibility and opens semantic drawer headings", async () => {
    renderBar();

    const pill = await screen.findByRole("button", { name: /^Ready for students 7\/7/ });
    expect(pill).toBeInTheDocument();

    const handoutLink = screen.getByRole("link", { name: /pawtograder-org\/cs101-hw1-handout/i });
    expect(handoutLink).toHaveAttribute("href", "https://github.com/pawtograder-org/cs101-hw1-handout");
    expect(handoutLink).toHaveAttribute("title", "pawtograder-org/cs101-hw1-handout");

    const solutionLink = screen.getByRole("link", { name: /pawtograder-org\/cs101-hw1-solution/i });
    expect(solutionLink).toHaveAttribute("href", "https://github.com/pawtograder-org/cs101-hw1-solution");

    // Checklist details stay out of the main view until the drawer is opened.
    expect(screen.queryByText("Starter-code fingerprints recorded")).not.toBeInTheDocument();

    fireEvent.click(pill);

    await waitFor(() => {
      expect(screen.getByText("Repository setup & readiness")).toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { name: "Staff repositories" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Ready for students" })).toBeInTheDocument();
    expect(screen.getByText("Starter-code fingerprints recorded")).toBeInTheDocument();
    expect(screen.getByText("pawtograder.yml read (3 graded parts)")).toBeInTheDocument();
  });

  it("suppresses the duplicate top layout alert on Assignment Home and surfaces an accessible live alert + Retry on failure", async () => {
    mockSetupRows = [
      mockSetupRows[0],
      {
        kind: "solution",
        state: "failed",
        repo_full_name: null,
        last_error: "GitHub API 500",
        attempts: 3,
        failures: 3,
        updated_at: "2026-01-01T00:05:00Z"
      }
    ];
    mockChecks = {
      ...(mockChecks as RepoSetupChecks),
      grader_repo: null,
      config_present: false,
      graded_parts_count: 0,
      latest_autograder_sha: null
    };

    renderBar();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Setup failed/i })).toBeInTheDocument();
    });

    // Layout alert should not double-render on Assignment Home (its copy points to Assignment Home).
    expect(screen.queryByRole("link", { name: "Assignment Home" })).not.toBeInTheDocument();

    // Inline banner is an accessible alert with student-impact consequences and Retry.
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/student submissions cannot be graded/i);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "View details" }));

    await waitFor(() => {
      expect(screen.getByText("GitHub API 500")).toBeInTheDocument();
    });
  });

  it("shows Readiness unavailable with a Refresh button if the checks RPC fails", async () => {
    mockChecks = null;
    mockChecksError = { message: "Database timeout" };

    renderBar();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Readiness unavailable/i })).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/Could not load student readiness checks/i);
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  });

  it("shows the layout alert with a link back to Assignment Home on sub-pages", async () => {
    mockPathname = "/course/1/manage/assignments/10/edit";
    mockSetupRows = [
      mockSetupRows[0],
      {
        kind: "solution",
        state: "failed",
        repo_full_name: null,
        last_error: "GitHub API 500",
        attempts: 3,
        failures: 3,
        updated_at: "2026-01-01T00:05:00Z"
      }
    ];

    render(
      <ChakraProvider value={defaultSystem}>
        <AssignmentRepoSetupProvider assignmentId={10}>
          <AssignmentRepoSetupAlert />
        </AssignmentRepoSetupProvider>
      </ChakraProvider>
    );

    await waitFor(() => {
      expect(screen.getByText(/Automatic retries have stopped/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "Assignment Home" })).toHaveAttribute(
      "href",
      "/course/1/manage/assignments/10"
    );
  });

  it("leaves a missing handout to the edit form's own warning, but not on other sub-pages (#1282)", async () => {
    mockAssignment = { ...mockAssignment, template_repo: null };
    mockSetupRows = [
      {
        kind: "handout",
        state: "failed",
        repo_full_name: null,
        last_error: "GitHub API 500",
        attempts: 3,
        failures: 3,
        updated_at: "2026-01-01T00:05:00Z"
      },
      mockSetupRows[1]
    ];
    const alert = (
      <ChakraProvider value={defaultSystem}>
        <AssignmentRepoSetupProvider assignmentId={10}>
          <AssignmentRepoSetupAlert />
        </AssignmentRepoSetupProvider>
      </ChakraProvider>
    );
    mockPathname = "/course/1/manage/assignments/10/groups";
    const { unmount } = render(alert);
    expect(await screen.findByText(/handout repository is not ready/i)).toBeInTheDocument();
    unmount();

    mockPathname = "/course/1/manage/assignments/10/edit";
    render(alert);
    await waitFor(() => expect(screen.queryByText(/not ready/i)).not.toBeInTheDocument());
  });
});
