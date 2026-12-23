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
  useTableControllerTableValues: () => mockSetupRows
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({}) }) }),
    rpc: async () => ({ data: mockChecks, error: null })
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

  it("shows compact repo links and a collapsed Ready for students trigger when healthy, and opens details in a drawer", async () => {
    renderBar();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Ready for students/i })).toBeInTheDocument();
    });

    expect(screen.getByRole("link", { name: /cs101-hw1-handout/i })).toHaveAttribute(
      "href",
      "https://github.com/pawtograder-org/cs101-hw1-handout"
    );
    expect(screen.getByRole("link", { name: /cs101-hw1-solution/i })).toHaveAttribute(
      "href",
      "https://github.com/pawtograder-org/cs101-hw1-solution"
    );
    // Checklist details stay out of the main view until the drawer is opened.
    expect(screen.queryByText("Starter-code fingerprints recorded")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Ready for students/i }));

    await waitFor(() => {
      expect(screen.getByText("Repository setup & readiness")).toBeInTheDocument();
    });
    expect(screen.getByText("Starter-code fingerprints recorded")).toBeInTheDocument();
    expect(screen.getByText("pawtograder.yml read (3 graded parts)")).toBeInTheDocument();
  });

  it("suppresses the duplicate top layout alert on Assignment Home and surfaces inline Retry + drawer details on failure", async () => {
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
      expect(screen.getByRole("button", { name: /Setup failed/i })).toBeInTheDocument();
    });

    // Layout alert should not double-render on Assignment Home.
    expect(screen.queryByText(/Automatic retries have stopped/i)).not.toBeInTheDocument();
    // Inline bar provides direct Retry + View details controls.
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View details" }));

    await waitFor(() => {
      expect(screen.getByText("GitHub API 500")).toBeInTheDocument();
    });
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

    renderBar();

    await waitFor(() => {
      expect(screen.getByText(/Automatic retries have stopped/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "Assignment Home" })).toHaveAttribute(
      "href",
      "/course/1/manage/assignments/10"
    );
  });
});
