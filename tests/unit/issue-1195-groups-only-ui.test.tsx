/**
 * Regression tests for #1195: ungrouped students on a `group_config = 'groups'`
 * assignment have no individual repository, so the UI must direct them to join/form
 * a group (or wait for / contact their instructor) instead of showing a misleading
 * "No repositories found. Please refresh the page." error.
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import ManageGroupWidget, {
  getGroupsOnlySubmissionGuidance,
  RepositoriesInfo
} from "@/app/course/[course_id]/assignments/[assignment_id]/manageGroupWidget";
import PrSubmissionPanel from "@/app/course/[course_id]/assignments/[assignment_id]/prSubmissionPanel";
import type { Assignment, Repository } from "@/utils/supabase/DatabaseTypes";

let mockRole = { role: "student", github_org_confirmed: true };
let mockGroupsData: unknown[] = [];
let mockPrLinksData: unknown[] = [];

jest.mock("@/hooks/useForgejoInstanceUrl", () => ({
  useForgejoInstanceUrl: () => "https://forgejo.example",
  useRepoWebHost: () => "https://github.com",
  repoWebUrl: (host: string, repo: string) => `${host}/${repo}`
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    private_profile_id: "student-priv-1",
    role: mockRole
  })
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourse: () => ({ time_zone: "America/New_York" }),
  useCourseController: () => ({}),
  useAllStudentRoles: () => [],
  useProfiles: () => []
}));
jest.mock("@/utils/supabase/client", () => ({ createClient: jest.fn() }));
jest.mock("@refinedev/core", () => ({
  useList: ({ resource }: { resource: string }) => {
    if (resource === "assignment_groups") {
      return { data: { data: mockGroupsData }, isLoading: false, refetch: jest.fn() };
    }
    if (resource === "submission_pr_links") {
      return { data: { data: mockPrLinksData }, isLoading: false, refetch: jest.fn() };
    }
    return { data: { data: [] }, isLoading: false, refetch: jest.fn() };
  },
  useInvalidate: () => jest.fn(),
  useCreate: () => ({ mutateAsync: jest.fn() }),
  useDelete: () => ({ mutateAsync: jest.fn() }),
  useUpdate: () => ({ mutateAsync: jest.fn() })
}));

function makeAssignment(overrides: Partial<Assignment> = {}): Assignment {
  return {
    id: 42,
    class_id: 1,
    title: "Group Project",
    slug: "group-proj",
    group_config: "groups",
    allow_student_formed_groups: true,
    group_formation_deadline: "2099-01-01T00:00:00Z",
    min_group_size: 2,
    max_group_size: 3,
    git_provider: "github",
    submission_mode: "push",
    upstream_repo: "org/upstream",
    upstream_base_branch: "main",
    pr_identification: "base_branch",
    ...overrides
  } as Assignment;
}

function makeRepo(overrides: Partial<Repository> = {}): Repository {
  return {
    id: 1,
    repository: "org/cs101-group-proj-student1",
    git_provider: "github",
    is_github_ready: true,
    assignment_group_id: null,
    profile_id: "student-priv-1",
    ...overrides
  } as Repository;
}

describe("Issue #1195: Groups-only student UI without an individual repository", () => {
  beforeEach(() => {
    mockRole = { role: "student", github_org_confirmed: true };
    mockGroupsData = [];
    mockPrLinksData = [];
  });

  it("shows clear group-formation repo guidance instead of 'No repositories found' for student-formed groups", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <ManageGroupWidget assignment={makeAssignment()} repositories={[]} showRepositories={true} />
      </ChakraProvider>
    );

    expect(screen.queryByText(/No repositories found\. Please refresh the page/i)).not.toBeInTheDocument();
    expect(screen.getByText(/A group repository will be created once you create or join a group/i)).toBeInTheDocument();
  });

  it("directs ungrouped student to contact instructor when group formation deadline has passed", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <ManageGroupWidget
          assignment={makeAssignment({ group_formation_deadline: "2020-01-01T00:00:00Z" })}
          repositories={[]}
          showRepositories={true}
        />
      </ChakraProvider>
    );

    expect(screen.queryByText(/No repositories found\. Please refresh the page/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /The group formation deadline has passed\. Please contact your instructor to be placed in a group/i
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /A group repository requires group membership\. Because the group formation deadline has passed/i
      )
    ).toBeInTheDocument();
  });

  it("tells ungrouped student to wait for instructor placement when instructor forms groups", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <ManageGroupWidget
          assignment={makeAssignment({ allow_student_formed_groups: false })}
          repositories={[]}
          showRepositories={true}
        />
      </ChakraProvider>
    );

    expect(screen.queryByText(/No repositories found\. Please refresh the page/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(/Your group repository will be created once your instructor assigns you to a group/i)
    ).toBeInTheDocument();
  });

  it("warns an ungrouped student who has a legacy individual repo, but does not warn staff testing the assignment", () => {
    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <ManageGroupWidget assignment={makeAssignment()} repositories={[makeRepo()]} showRepositories={true} />
      </ChakraProvider>
    );

    expect(
      screen.getByText(/Submissions from an individual repository are not accepted for this group-only assignment/i)
    ).toBeInTheDocument();

    mockRole = { role: "instructor", github_org_confirmed: true };
    rerender(
      <ChakraProvider value={defaultSystem}>
        <ManageGroupWidget assignment={makeAssignment()} repositories={[makeRepo()]} showRepositories={true} />
      </ChakraProvider>
    );

    expect(
      screen.queryByText(/Submissions from an individual repository are not accepted for this group-only assignment/i)
    ).not.toBeInTheDocument();
  });

  it("keeps the default empty state in RepositoriesInfo for individual/both assignments", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <RepositoriesInfo repositories={[]} />
      </ChakraProvider>
    );

    expect(screen.getByText(/No repositories found\. Please refresh the page/i)).toBeInTheDocument();
  });

  it("shows group-membership-required notice in PrSubmissionPanel for ungrouped students on groups-only assignments", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <PrSubmissionPanel
          assignment={makeAssignment({ submission_mode: "pr", group_config: "groups" })}
          assignmentGroupId={undefined}
          profileId="student-priv-1"
        />
      </ChakraProvider>
    );

    expect(screen.getByText("Group membership required")).toBeInTheDocument();
    expect(screen.getByText(/Create or join a group below to receive your group repository/i)).toBeInTheDocument();
  });

  it("suppresses legacy individual PR confirmation controls for ungrouped students while preserving staff test PRs", () => {
    mockPrLinksData = [
      {
        id: 77,
        class_id: 1,
        assignment_id: 42,
        profile_id: "student-priv-1",
        assignment_group_id: null,
        pr_repo: "org/upstream",
        pr_number: 12,
        confirmed: false
      }
    ];

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <PrSubmissionPanel
          assignment={makeAssignment({
            submission_mode: "pr",
            group_config: "groups",
            group_formation_deadline: "2020-01-01T00:00:00Z"
          })}
          assignmentGroupId={undefined}
          profileId="student-priv-1"
        />
      </ChakraProvider>
    );

    expect(screen.getByText("Group membership required")).toBeInTheDocument();
    expect(
      screen.getByText(/group formation deadline has passed\. Please contact your instructor/i)
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "This is my submission" })).not.toBeInTheDocument();

    mockRole = { role: "instructor", github_org_confirmed: true };
    rerender(
      <ChakraProvider value={defaultSystem}>
        <PrSubmissionPanel
          assignment={makeAssignment({ submission_mode: "pr", group_config: "groups" })}
          assignmentGroupId={undefined}
          profileId="staff-priv-1"
        />
      </ChakraProvider>
    );

    expect(screen.queryByText("Group membership required")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "This is my submission" })).toBeInTheDocument();
  });

  it("waits for the student's group in PrSubmissionPanel before blocking or listing individual PRs", () => {
    mockPrLinksData = [
      {
        id: 78,
        class_id: 1,
        assignment_id: 42,
        profile_id: "student-priv-1",
        assignment_group_id: null,
        pr_repo: "org/upstream",
        pr_number: 13,
        confirmed: false
      }
    ];

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <PrSubmissionPanel
          assignment={makeAssignment({ submission_mode: "pr", group_config: "groups" })}
          assignmentGroupId={undefined}
          groupLoaded={false}
          profileId="student-priv-1"
        />
      </ChakraProvider>
    );

    // Groups still loading: a grouped student must not see the block, nor their individual PR links.
    expect(screen.queryByText("Group membership required")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "This is my submission" })).not.toBeInTheDocument();
    expect(screen.getByText("Loading your pull requests…")).toBeInTheDocument();

    // Loaded with no group: now the block shows.
    rerender(
      <ChakraProvider value={defaultSystem}>
        <PrSubmissionPanel
          assignment={makeAssignment({ submission_mode: "pr", group_config: "groups" })}
          assignmentGroupId={undefined}
          groupLoaded={true}
          profileId="student-priv-1"
        />
      </ChakraProvider>
    );
    expect(screen.getByText("Group membership required")).toBeInTheDocument();
  });

  it("directs ungrouped students to contact instructor after group formation deadline for upload mode too", () => {
    const pastDeadlineUpload = getGroupsOnlySubmissionGuidance(
      { allow_student_formed_groups: true, group_formation_deadline: "2020-01-01T00:00:00Z" },
      "upload",
      "America/New_York"
    );
    expect(pastDeadlineUpload).toMatch(/group formation deadline has passed/i);
    expect(pastDeadlineUpload).toMatch(/contact your instructor/i);
  });
});
