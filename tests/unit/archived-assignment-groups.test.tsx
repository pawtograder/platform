/**
 * Archived assignment groups in the UI (#1278). Manage Groups works on active groups only and lists the
 * archived ones in their own tab; students can't pick an archived group to join; repositories and the
 * submission page say that a group was archived and who was in it.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

import { JoinGroupButton } from "@/app/course/[course_id]/assignments/[assignment_id]/manageGroupWidget";
import AssignmentGroupsPage from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/page";
import {
  formerMembersText,
  RepositoryGroupCell
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/repositories/repositoryGroupCell";
import { ArchivedGroupBanner } from "@/components/ui/archived-group-banner";
import { useFormerGroupMembers } from "@/hooks/useArchivedAssignmentGroups";
import type { Assignment, AssignmentGroupWithMembersInvitationsAndJoinRequests } from "@/utils/supabase/DatabaseTypes";

type Row = Record<string, unknown>;

const ASSIGNMENT = {
  id: 42,
  class_id: 1,
  title: "Group Project",
  group_config: "groups",
  min_group_size: 2,
  max_group_size: 3,
  git_provider: "github",
  due_date: "2027-01-10T00:00:00Z"
} as Assignment;

const group = (id: number, name: string, overrides: Row = {}): Row => ({
  id,
  name,
  assignment_id: 42,
  class_id: 1,
  archived_at: null,
  archived_reason: null,
  mentor_profile_id: null,
  assignment_groups_members: [],
  assignment_group_invitations: [],
  assignment_group_join_request: [],
  ...overrides
});

let mockGroups: Row[] = [];
let mockIsStaff = true;
let mockTables: Record<string, Row[]> = {};
let mockFailTables: string[] = [];

jest.mock("@/components/ui/markdown", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));
jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  addBreadcrumb: jest.fn()
}));
jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "1", assignment_id: "42" }) }));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: ({ date }: { date: string }) => <time>{date}</time>
}));
jest.mock("@/hooks/useTags", () => ({ __esModule: true, default: () => ({ tags: [] }) }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));
jest.mock("@/hooks/useForgejoInstanceUrl", () => ({
  ...jest.requireActual("@/hooks/useForgejoInstanceUrl"),
  useRepoWebHost: () => "https://github.com"
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useCapability: () => true,
  useIsAdmin: () => false,
  useIsInstructor: () => true,
  useIsGraderOrInstructor: () => mockIsStaff,
  useClassProfiles: () => ({ private_profile_id: "me", role: { role: "student" } })
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({
    assignmentGroupsWithMembers: "groups",
    assignments: "assignments",
    userRolesWithProfiles: "roles"
  }),
  useCourse: () => ({ time_zone: "America/New_York" }),
  useGradersAndInstructors: () => [],
  useAllStudentRoles: () => [],
  useProfiles: () => []
}));
jest.mock("@/lib/TableController", () => {
  const rows = (table: string) => (table === "groups" ? mockGroups : []);
  return {
    ...jest.requireActual("@/lib/TableController"),
    useIsTableControllerReady: () => true,
    useTableControllerTableValues: rows,
    // The page's own predicates decide which groups are active.
    useListTableControllerValues: (table: string, predicate: (row: Row) => boolean) => rows(table).filter(predicate)
  };
});
jest.mock("@refinedev/core", () => ({
  useShow: () => ({ query: { isLoading: false, data: { data: ASSIGNMENT } } }),
  useList: () => ({ data: { data: [] } }),
  useInvalidate: () => jest.fn(),
  useCreate: () => ({ mutateAsync: jest.fn() }),
  useDelete: () => ({ mutateAsync: jest.fn() }),
  useUpdate: () => ({ mutateAsync: jest.fn() })
}));
jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/useAssignmentGroupTransitions", () => ({
  useAssignmentGroupTransitions: () => ({
    transitions: [],
    jobs: [],
    retryEligibility: new Map(),
    refresh: async () => undefined
  })
}));
// Answers from mockTables, applying `in` and `range`.
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: async () => ({ data: false, error: null }),
    from: (table: string) => {
      let rows = mockTables[table] ?? [];
      const chain: Record<string, unknown> = {
        in: (column: string, values: unknown[]) => {
          rows = rows.filter((row) => values.includes(row[column]));
          return chain;
        },
        range: (from: number, to: number) => {
          rows = rows.slice(from, to + 1);
          return chain;
        },
        then: (resolve: (result: unknown) => void) =>
          resolve(
            mockFailTables.includes(table) ? { data: null, error: { message: "offline" } } : { data: rows, error: null }
          )
      };
      for (const method of ["select", "eq", "not", "order"]) chain[method] = () => chain;
      return chain;
    }
  })
}));

const wrap = (ui: ReactNode) => render(<ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>);

beforeAll(() => {
  // jsdom has no ResizeObserver; Chakra's positioning uses it.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  mockIsStaff = true;
  mockFailTables = [];
  mockGroups = [
    group(1, "active-team"),
    group(2, "archived-team", { archived_at: "2026-12-20T15:00:00Z", archived_reason: "merged" }),
    group(3, "old-team", { archived_at: "2026-12-01T15:00:00Z", archived_reason: "empty" }),
    group(4, "other-assignment", { assignment_id: 43, archived_at: "2026-12-20T15:00:00Z", archived_reason: "split" })
  ];
  mockTables = {
    assignment_group_archive_snapshots: [
      { assignment_group_id: 2, former_member_profile_ids: ["p-grace", "p-ada"] },
      { assignment_group_id: 3, former_member_profile_ids: [] }
    ],
    profiles: [
      { id: "p-ada", name: "Ada" },
      { id: "p-grace", name: "Grace" }
    ],
    repositories: [{ id: 20, assignment_group_id: 2, repository: "org/hw1-group-archived-team" }],
    submissions: [
      { id: 501, assignment_group_id: 2, ordinal: 2 },
      { id: 500, assignment_group_id: 2, ordinal: 1 }
    ]
  };
});

/** Opens Manage Groups on the Archived Groups tab. */
async function openArchivedTab() {
  wrap(<AssignmentGroupsPage />);
  await userEvent.click(await screen.findByRole("tab", { name: /^Archived Groups/ }));
}

describe("Manage Groups", () => {
  it("lists only active groups in the group table, and archived ones in their own tab", async () => {
    wrap(<AssignmentGroupsPage />);
    expect(screen.getByRole("tab", { name: "Active Groups" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("archived-team")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Archived Groups (2)" }));
    const section = await screen.findByRole("region", { name: "Archived / Inactive Groups (2)" });
    await userEvent.click(screen.getByRole("tab", { name: "Active Groups" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "View by group" }));

    expect(screen.getByText("active-team")).toBeInTheDocument();
    // Each archived group appears once: in the section, and not in the table of active groups.
    expect(screen.getAllByText("archived-team")).toHaveLength(1);
    expect(within(section).getByText("archived-team")).toBeInTheDocument();
    expect(within(section).queryByText("active-team")).not.toBeInTheDocument();
    expect(screen.queryByText("other-assignment")).not.toBeInTheDocument();
    // The size check runs on the one active group. An archived group has no members, so it would fail it.
    expect(screen.getAllByText(/Group is too small/)).toHaveLength(1);
  });

  it("shows each archived group's reason, date, former members, repository and submissions", async () => {
    await openArchivedTab();
    const merged = await screen.findByTestId("archived-group-2");
    await within(merged).findByText("Ada, Grace");
    expect(within(merged).getByText("Merged")).toBeInTheDocument();
    expect(within(merged).getByText("2026-12-20T15:00:00Z")).toBeInTheDocument();
    expect(await within(merged).findByRole("link", { name: "org/hw1-group-archived-team" })).toHaveAttribute(
      "href",
      "https://github.com/org/hw1-group-archived-team"
    );
    expect(within(merged).getByText("2")).toBeInTheDocument();
    expect(within(merged).getByRole("link", { name: "Submission #2" })).toHaveAttribute(
      "href",
      "/course/1/assignments/42/submissions/501"
    );
  });

  it("says when former members were not recorded, and when there is no repository or submission", async () => {
    await openArchivedTab();
    const empty = await screen.findByTestId("archived-group-3");
    expect(await within(empty).findByText("Former members not recorded")).toBeInTheDocument();
    expect(await within(empty).findByText("None")).toBeInTheDocument();
    expect(within(empty).getByText("0")).toBeInTheDocument();
    expect(within(empty).queryByRole("link")).not.toBeInTheDocument();
  });

  it("does not report a failed load as nothing recorded", async () => {
    mockFailTables = ["assignment_group_archive_snapshots", "submissions"];
    await openArchivedTab();
    const merged = await screen.findByTestId("archived-group-2");
    await waitFor(() => expect(within(merged).getAllByText("Couldn't load")).toHaveLength(3));
    expect(screen.queryByText("Former members not recorded")).not.toBeInTheDocument();
  });

  it("says so when no group is archived", async () => {
    mockGroups = [group(1, "active-team")];
    await openArchivedTab();
    expect(await screen.findByText(/This assignment has no archived groups/)).toBeInTheDocument();
    expect(screen.queryByText(/Archived \/ Inactive Groups/)).not.toBeInTheDocument();
  });
});

describe("JoinGroupButton", () => {
  it("offers no archived group, nor an old invitation or request to one", async () => {
    const mine = {
      assignment_group_invitations: [{ id: 9, invitee: "me", inviter: "x" }],
      assignment_group_join_request: [{ id: 8, profile_id: "me", status: "pending", created_at: "2026-12-01" }]
    };
    mockGroups = [
      group(1, "active-team"),
      group(2, "archived-team", { archived_at: "2026-12-20T15:00:00Z", archived_reason: "merged" }),
      group(3, "archived-invite", { archived_at: "2026-12-20T15:00:00Z", archived_reason: "split", ...mine })
    ];
    wrap(
      <JoinGroupButton
        groups={mockGroups as unknown as AssignmentGroupWithMembersInvitationsAndJoinRequests[]}
        assignment={ASSIGNMENT}
      />
    );
    await userEvent.click(screen.getByRole("button", { name: "Join a group" }));
    expect(await screen.findByText("You have no outstanding invitations.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox"));
    expect(await screen.findByText("active-team")).toBeInTheDocument();
    expect(screen.queryByText("archived-team")).not.toBeInTheDocument();
    expect(screen.queryByText("archived-invite")).not.toBeInTheDocument();
  });
});

describe("RepositoryGroupCell", () => {
  const members = [
    { id: "p-ada", name: "Ada" },
    { id: "p-grace", name: "Grace" }
  ];

  it("marks an archived group's repository and names its former members", () => {
    wrap(
      <RepositoryGroupCell
        group={{ name: "archived-team", archived_at: "2026-12-20T15:00:00Z" }}
        formerMembers={formerMembersText(members, true, false)}
      />
    );
    expect(screen.getByText("Archived Group")).toBeInTheDocument();
    expect(screen.getByText("Former members: Ada, Grace")).toBeInTheDocument();
  });

  it("shows an active group's name alone", () => {
    wrap(
      <RepositoryGroupCell group={{ name: "active-team", archived_at: null }} formerMembers="Former members: Ada" />
    );
    expect(screen.getByText("active-team")).toBeInTheDocument();
    expect(screen.queryByText("Archived Group")).not.toBeInTheDocument();
    expect(screen.queryByText(/Former members/)).not.toBeInTheDocument();
  });

  it("tells not recorded, loading and failed apart", () => {
    expect(formerMembersText(undefined, true, false)).toBe("Former members not recorded");
    expect(formerMembersText(undefined, false, false)).toBe("Loading former members…");
    expect(formerMembersText(undefined, true, true)).toBe("Couldn't load former members");
  });
});

describe("ArchivedGroupBanner", () => {
  it("tells staff who was in the group", async () => {
    wrap(<ArchivedGroupBanner assignmentGroupId={2} />);
    expect(screen.getByText("Archived group (read-only)")).toBeInTheDocument();
    expect(await screen.findByText("Ada, Grace")).toBeInTheDocument();
  });

  it("tells staff when former members were not recorded", async () => {
    wrap(<ArchivedGroupBanner assignmentGroupId={3} />);
    expect(await screen.findByText("Former members not recorded")).toBeInTheDocument();
  });

  it("does not mention former members to a student, who can't read the snapshot", () => {
    mockIsStaff = false;
    wrap(<ArchivedGroupBanner assignmentGroupId={2} />);
    expect(screen.getByText("Archived group (read-only)")).toBeInTheDocument();
    expect(screen.queryByText(/Former members/)).not.toBeInTheDocument();
  });
});

test("useFormerGroupMembers keeps a member whose profile it can't read", async () => {
  mockTables.profiles = [{ id: "p-ada", name: "Ada" }];
  const ids = [2];
  const { result } = renderHook(() => useFormerGroupMembers(ids));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.formerMembersByGroupId.get(2)?.map((m) => m.name)).toEqual(["Ada", "Unknown student"]);
});
