/**
 * Splits, merges and moves with import on Manage Groups (#1278): staging them apart from ordinary changes, the request
 * they become, who is offered what, and how the copies they start are shown.
 */
import { ChakraProvider, defaultSystem, Table } from "@chakra-ui/react";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { webcrypto } from "crypto";
import type { ReactNode } from "react";

import {
  GroupManagementProvider,
  useGroupManagement
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/GroupManagementContext";
import CreateNewGroup from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/createNewGroupModal";
import { GroupMembersCell } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/groupMembersCell";
import MergeGroupsModal from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/mergeGroupsModal";
import PublishTransitionsModal from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/publishTransitionsModal";
import {
  currentJobs,
  SeedJobList
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/seedJobStatus";
import SplitGroupModal from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/splitGroupModal";
import { StagingConflictDialog } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/stagingConflictDialog";
import {
  type GroupRepoTransitionsFlag,
  useCanTransitionGroups,
  useGroupRepoTransitionsEnabled
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/transitionFields";
import {
  allocateImportBranches,
  buildRequest,
  findStagingOverlap,
  type GroupTransitionDraft,
  groupKey,
  importBranch,
  type LiveState,
  type OwnerKey,
  type OwnerState,
  prepareTransition,
  profileKey,
  requestFingerprint,
  type StagedGroupTransition
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/transitionPlan";
import {
  type RetryEligibility,
  type SeedJob,
  useRetryEligibility
} from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/useAssignmentGroupTransitions";
import { toaster } from "@/components/ui/toaster";
import type {
  Assignment,
  AssignmentGroupWithMembersAndMentor,
  UserRoleWithPrivateProfileGroupMembershipsAndUser
} from "@/utils/supabase/DatabaseTypes";

const sha = (digit: string) => digit.repeat(40);
const mockRpc = jest.fn();
const mockLoadLiveState = jest.fn();
let mockLive: LiveState | null = null;
/** Staged transitions whose publish succeeded although its answer was lost. */
let mockPublished: (ids: string[]) => string[] = () => [];
/** The rows of each table, for the tests that read them. */
let mockTables: Record<string, Record<string, unknown>[]> | null = null;
/** Who the Publish dialog finds when it asks the database for names, unless `mockTables` is set. */
let mockRoster: Record<"profiles" | "user_roles", Record<string, unknown>[]>;
let mockCapabilities: string[] = [];
let mockRole = "instructor";

jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn(), error: jest.fn() } }));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), withScope: jest.fn(), addBreadcrumb: jest.fn() }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));
jest.mock("@/hooks/useClassProfiles", () => ({
  useCapability: (name: string) => mockCapabilities.includes(name),
  useIsAdmin: () => mockRole === "admin",
  useIsInstructor: () => mockRole === "instructor"
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAllStudentRoles: () =>
    ["ada", "bo", "cy", "di"].map((id) => ({
      private_profile_id: id,
      profiles: { id, name: id.toUpperCase(), is_private_profile: true },
      users: { github_username: `${id}-gh` }
    }))
}));
jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/transitionData", () => ({
  ...jest.requireActual("@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/transitionData"),
  useLiveState: () => ({ live: mockLive, loading: false, failed: mockLive === null, reload: jest.fn() }),
  loadLiveState: (...args: unknown[]) => mockLoadLiveState(...args)
}));
jest.mock("@/lib/edgeFunctions", () => ({
  repositoryHeadInfo: async ({ repository_ids }: { repository_ids: number[] }) => ({
    repositories: repository_ids.map((id) => ({ ...owner(id).head, git_provider: "forgejo" }))
  })
}));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (table: string) => {
      if (mockTables) return rowsOf(mockTables[table] ?? []);
      if (table === "profiles" || table === "user_roles") return rowsOf(mockRoster[table]);
      const chain: Record<string, unknown> = {
        in: async (_: string, ids: string[]) => ({
          data: mockPublished(ids).map((client_transition_id) => ({ client_transition_id })),
          error: null
        })
      };
      for (const method of ["select", "eq"]) chain[method] = () => chain;
      return chain;
    }
  })
}));

/** A query of `rows`. Filters on a column that the rows don't have, such as one of an embedded table, keep everything. */
function rowsOf(rows: Record<string, unknown>[]) {
  const keep = (column: string, test: (value: unknown) => boolean) => {
    rows = rows.filter((row) => !(column in row) || test(row[column]));
    return chain;
  };
  const chain = {
    select: () => chain,
    order: (column: string) => {
      rows = [...rows].sort((a, b) => Number(a[column]) - Number(b[column]));
      return chain;
    },
    range: () => chain,
    eq: (column: string, value: unknown) => keep(column, (v) => v === value),
    in: (column: string, values: unknown[]) => keep(column, (v) => values.includes(v)),
    is: (column: string, value: unknown) => keep(column, (v) => v === value),
    not: (column: string, _: string, value: unknown) => keep(column, (v) => v !== value),
    then: (resolve: (result: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve)
  };
  return chain;
}

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // Nor PointerEvent, which Chakra's dialog uses when a click moves the focus.
  window.PointerEvent ??= MouseEvent as unknown as typeof PointerEvent;
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
});

const owner = (id: number, over: Partial<OwnerState> & { headSha?: string; diverged?: boolean } = {}): OwnerState => ({
  repository: { id, name: `org/repo-${id}`, isReady: true },
  head: {
    repository_id: id,
    repository: `org/repo-${id}`,
    git_provider: "github",
    is_github_ready: true,
    default_branch: "main",
    head_sha: over.headSha ?? sha("b"),
    head_commit_message: null,
    head_committed_at: null,
    is_diverged_from_handout: over.diverged ?? true,
    metadata_warning: null,
    error: null
  },
  activeSubmission: { id: id * 10, sha: sha("a"), repositoryId: id },
  login: null,
  ...over
});
const noRepository: OwnerState = { repository: null, head: null, activeSubmission: null, login: null };

function live(owners: Partial<Record<OwnerKey, OwnerState>> = {}, over: Partial<LiveState> = {}): LiveState {
  return {
    groups: new Map([
      [1, { name: "red", isArchived: false, memberIds: ["ada", "bo"] }],
      [2, { name: "blue", isArchived: false, memberIds: ["cy", "di"] }]
    ]),
    groupedProfileIds: new Set(),
    owners: new Map(
      Object.entries({
        "group:1": owner(11),
        "group:2": owner(12),
        "profile:ada": noRepository,
        "profile:bo": noRepository,
        ...owners
      }) as [OwnerKey, OwnerState][]
    ),
    incompleteReviews: new Map(),
    importBranches: new Map(),
    ...over
  };
}

const splitDraft = (over: Partial<GroupTransitionDraft> = {}): GroupTransitionDraft => ({
  transitionType: "split_to_individuals",
  sourceGroups: [{ id: 1, name: "red", memberIds: ["ada", "bo"] }],
  newGroups: [],
  targetGroup: null,
  targetMemberIds: [],
  targetProfileIds: ["bo", "ada"],
  stayMemberIds: [],
  sources: [{ owner: "group:1", selectionMode: "active_submission", sha: sha("a") }],
  seedRepos: true,
  triggerSubmissions: true,
  cancelIncompleteReviews: false,
  allowReplaceSoloProfiles: [],
  keepSoloProfiles: [],
  ...over
});
const mergeDraft = (over: Partial<GroupTransitionDraft> = {}): GroupTransitionDraft =>
  splitDraft({
    transitionType: "merge_to_group",
    targetProfileIds: [],
    targetGroup: { id: 2, name: "blue", memberIds: ["cy", "di"] },
    targetMemberIds: ["ada", "bo"],
    triggerSubmissions: false,
    ...over
  });
const staged = (draft: GroupTransitionDraft): StagedGroupTransition => ({
  ...draft,
  clientTransitionId: "00000000-0000-4000-8000-000000000001"
});

const chakra = ({ children }: { children: ReactNode }) => (
  <ChakraProvider value={defaultSystem}>{children}</ChakraProvider>
);
const provider = ({ children }: { children: ReactNode }) =>
  chakra({ children: <GroupManagementProvider>{children}</GroupManagementProvider> });
const useStaging = () => renderHook(() => useGroupManagement(), { wrapper: provider }).result;

/** The staging context of a rendered tree. */
let context: ReturnType<typeof useGroupManagement>;
function Probe() {
  context = useGroupManagement();
  return null;
}
const show = (ui: ReactNode) =>
  render(
    <>
      <Probe />
      {ui}
    </>,
    { wrapper: provider }
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockLive = live();
  mockPublished = () => [];
  mockTables = null;
  const ids = ["ada", "bo", "cy", "di", "eve", "fay"];
  mockRoster = {
    profiles: ids.map((id) => ({ id, name: id.toUpperCase() })),
    user_roles: ids.map((id) => ({ private_profile_id: id, users: { email: `${id}@example.edu` } }))
  };
  mockCapabilities = [];
  mockRole = "instructor";
  mockRpc.mockResolvedValue({ data: null, error: null });
});

describe("staging", () => {
  const move = { profile_id: "ada", old_group_id: 1, new_group_id: 2 };

  it("keeps ordinary changes and transitions apart, and asks before it clears either", () => {
    const result = useStaging();
    expect(result.current.stagingMode).toBe("idle");
    act(() => result.current.addMovesToFulfill([move]));
    expect(result.current.stagingMode).toBe("standard");

    act(() => result.current.addStagedTransition(mergeDraft()));
    expect(result.current.stagedTransitions).toEqual([]);
    expect(result.current.stagingConflict?.staged).toBe("standard");
    act(() => result.current.resolveStagingConflict(false));
    expect(result.current.movesToFulfill).toEqual([move]);
    expect(result.current.stagingConflict).toBeNull();

    act(() => result.current.addStagedTransition(mergeDraft()));
    act(() => result.current.resolveStagingConflict(true));
    expect(result.current.stagingMode).toBe("transition");
    expect(result.current.movesToFulfill).toEqual([]);
    expect(result.current.stagedTransitions).toHaveLength(1);

    act(() => result.current.addGroupsToCreate([{ name: "new", member_ids: ["zed"] }]));
    expect(result.current.stagingConflict?.staged).toBe("transition");
    expect(result.current.groupsToCreate).toEqual([]);
  });

  it("offers to publish or clear in the prompt", async () => {
    const onPublish = jest.fn();
    show(<StagingConflictDialog canPublish onPublish={onPublish} />);
    act(() => context.addMovesToFulfill([move]));
    act(() => context.addStagedTransition(mergeDraft()));
    await userEvent.click(await screen.findByRole("button", { name: "Publish staged changes" }));
    expect(onPublish).toHaveBeenCalledTimes(1);
    expect(context.movesToFulfill).toEqual([move]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());

    act(() => context.addStagedTransition(mergeDraft()));
    await userEvent.click(await screen.findByRole("button", { name: "Clear staged changes" }));
    expect(context.stagingMode).toBe("transition");
  });

  it("derives the affected students from the staged transitions alone", () => {
    const result = useStaging();
    act(() => result.current.addStagedTransition(mergeDraft()));
    expect([...result.current.modProfiles].sort()).toEqual(["ada", "bo", "cy", "di"]);
    expect([...result.current.movingProfiles].sort()).toEqual(["ada", "bo"]);
    act(() => result.current.removeStagedTransition(result.current.stagedTransitions[0].clientTransitionId));
    expect(result.current.modProfiles).toEqual([]);
    expect(result.current.stagingMode).toBe("idle");
  });

  it("gives a transition a new ID when it is edited, and only then", () => {
    const result = useStaging();
    act(() => result.current.addStagedTransition(splitDraft()));
    const first = result.current.stagedTransitions[0].clientTransitionId;
    act(() =>
      result.current.addStagedTransition(
        splitDraft({
          sourceGroups: [{ id: 3, name: "green", memberIds: ["eve"] }],
          targetProfileIds: ["eve"]
        })
      )
    );
    expect(result.current.stagedTransitions[0].clientTransitionId).toBe(first);
    act(() => result.current.addStagedTransition(splitDraft({ seedRepos: false, sources: [] }), first));
    expect(result.current.stagedTransitions).toHaveLength(2);
    expect(result.current.stagedTransitions.map((t) => t.clientTransitionId)).not.toContain(first);
  });

  it("refuses overlapping students, groups and names", () => {
    const first = staged(splitDraft({ targetProfileIds: ["ada"], newGroups: [{ name: "Team-1", memberIds: ["bo"] }] }));
    const other = (over: Partial<GroupTransitionDraft>) =>
      splitDraft({
        sourceGroups: [{ id: 5, name: "x", memberIds: ["eve"] }],
        targetProfileIds: ["eve"],
        ...over
      });
    expect(findStagingOverlap([first], other({}))).toBeNull();
    expect(findStagingOverlap([first], other({ targetProfileIds: ["eve", "ada"] }))).toMatch(/students/);
    expect(findStagingOverlap([first], other({ sourceGroups: [{ id: 1, name: "red", memberIds: ["eve"] }] }))).toMatch(
      /groups/
    );
    expect(findStagingOverlap([first], other({ targetGroup: { id: 1, name: "red", memberIds: [] } }))).toMatch(
      /groups/
    );
    expect(findStagingOverlap([first], other({ newGroups: [{ name: "team-1 ", memberIds: ["eve"] }] }))).toMatch(
      /name/
    );
    expect(
      findStagingOverlap(
        [],
        other({
          newGroups: [
            { name: "A", memberIds: ["eve"] },
            { name: "a", memberIds: ["fay"] }
          ]
        })
      )
    ).toMatch(/same name/);

    const result = useStaging();
    act(() => result.current.addStagedTransition(splitDraft()));
    act(() => result.current.addStagedTransition(mergeDraft()));
    expect(result.current.stagedTransitions).toHaveLength(1);
    expect(toaster.error).toHaveBeenCalledTimes(1);
  });
});

describe("the request", () => {
  it("describes a split into individuals", () => {
    const { payload, issues } = prepareTransition(staged(splitDraft()), live());
    expect(issues).toEqual([]);
    expect(payload).toMatchObject({
      source_group_ids: [1],
      target_profile_ids: ["ada", "bo"],
      expected_source_rosters: { "1": ["ada", "bo"] },
      expected_target_rosters: {},
      // Of the source and of every destination, also of those that have none.
      expected_active_submission_ids: { "group:1": 110, "profile:ada": null, "profile:bo": null },
      preview_target_shas: { "profile:ada": null, "profile:bo": null },
      trigger_submissions: true,
      sources: [
        {
          source_repository_id: 11,
          selected_sha: sha("a"),
          selection_mode: "active_submission",
          source_submission_id: 110,
          target_destinations: [
            { target_profile_id: "ada", mode: "seed_main" },
            { target_profile_id: "bo", mode: "seed_main" }
          ]
        }
      ]
    });
  });

  it("describes a merge into an existing group, with the target's head and submission", () => {
    const draft = mergeDraft({
      sources: [{ owner: "group:1", selectionMode: "default_branch_head", sha: sha("b") }]
    });
    const { payload, summary } = prepareTransition(
      staged(draft),
      live({ "group:2": owner(12, { headSha: sha("c") }) })
    );
    expect(payload).toMatchObject({
      target_group_id: 2,
      target_member_ids: ["ada", "bo"],
      expected_target_rosters: { "2": ["cy", "di"] },
      expected_active_submission_ids: { "group:1": 110, "group:2": 120 },
      preview_target_shas: { "group:2": sha("c") }
    });
    const [source] = payload!.sources;
    expect(source.selected_sha).toBe(sha("b"));
    expect(source).not.toHaveProperty("source_submission_id");
    expect(source.target_destinations).toEqual([{ target_group_id: 2, mode: "import_branch" }]);
    expect(summary.targetHasSubmission).toBe(true);
  });

  it("numbers the new groups, and previews no commit of theirs", () => {
    const draft = splitDraft({
      transitionType: "split_to_groups",
      newGroups: [
        { name: "one", memberIds: ["ada"] },
        { name: "two", memberIds: ["bo"] }
      ],
      targetProfileIds: []
    });
    const { payload } = prepareTransition(staged(draft), live());
    expect(payload?.sources[0].target_destinations).toEqual([
      { new_group_index: 0, mode: "seed_main" },
      { new_group_index: 1, mode: "seed_main" }
    ]);
    expect(payload?.preview_target_shas).toEqual({});
  });

  it("never takes a repository that could not be read for one that isn't there", () => {
    const unreadable = owner(13);
    unreadable.head = { ...unreadable.head!, head_sha: null, error: "GitHub is down" };
    const { payload, issues } = prepareTransition(staged(splitDraft()), live({ "profile:ada": unreadable }));
    expect(payload).toBeNull();
    expect(issues).toEqual([{ kind: "head_failed", owner: "profile:ada" }]);
  });

  it("replaces a student's own work only with consent, and copies nothing to those who keep it", () => {
    const withWork = live({ "profile:ada": owner(13, { headSha: sha("d") }) });
    expect(prepareTransition(staged(splitDraft()), withWork).issues).toEqual([
      { kind: "needs_replace_consent", owner: "profile:ada" }
    ]);

    const agreed = prepareTransition(staged(splitDraft({ allowReplaceSoloProfiles: ["ada"] })), withWork);
    expect(agreed.payload?.allow_replace_solo_profiles).toEqual(["ada"]);
    expect(agreed.payload?.preview_target_shas["profile:ada"]).toBe(sha("d"));

    const kept = prepareTransition(staged(splitDraft({ keepSoloProfiles: ["ada"] })), withWork).payload;
    expect(kept?.target_profile_ids).toEqual(["ada", "bo"]);
    expect(kept?.sources[0].target_destinations).toEqual([{ target_profile_id: "bo", mode: "seed_main" }]);
    expect(kept?.preview_target_shas).not.toHaveProperty("profile:ada");
    expect(kept?.allow_replace_solo_profiles).toEqual([]);
  });

  it("reports a source group whose members changed", () => {
    const changed = live({}, { groups: new Map([[1, { name: "red", isArchived: false, memberIds: ["ada"] }]]) });
    expect(prepareTransition(staged(splitDraft()), changed).issues).toContainEqual({
      kind: "group_changed",
      owner: "group:1"
    });
  });

  it("has the same fingerprint for the same plan only", async () => {
    const first = prepareTransition(staged(splitDraft()), live());
    const reordered = prepareTransition(staged(splitDraft({ targetProfileIds: ["ada", "bo"] })), live());
    const other = prepareTransition(staged(splitDraft({ triggerSubmissions: false })), live());
    const fingerprint = await requestFingerprint(first.payload!);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await requestFingerprint(reordered.payload!)).toBe(fingerprint);
    expect(await requestFingerprint(other.payload!)).not.toBe(fingerprint);
    expect(await buildRequest([first])).toEqual([{ ...first.payload, request_fingerprint: fingerprint }]);
  });

  it("names import branches as the database does", () => {
    expect(importBranch("group-Red Team_1")).toBe("import/group-red-team-1");
    expect(importBranch("split-job-7")).toBe("import/student-split-job-7");
  });

  it("gives imports the branches that the database will", () => {
    const from = (login: string | null, repository = "org/class-hw1-ada", groupName: string | null = null) => ({
      login,
      repository,
      groupName
    });
    // A student without an account is named after the repository.
    expect(allocateImportBranches([from("Ada_L"), from(null), from(null, "org/x", "Red")], [])).toEqual([
      "import/ada-l",
      "import/class-hw1-ada",
      "import/group-red"
    ]);
    // Taken by an earlier import, and by another source of the same request.
    expect(allocateImportBranches([from("ada"), from("bo.1"), from("bo-1")], ["import/ada"])).toEqual([
      "import/ada-job-<number>",
      "import/bo-1",
      "import/bo-1-job-<number>"
    ]);
    // `rtrim(left(branch, 90), '-')`, which only cuts the longest names.
    const long = importBranch("x".repeat(90));
    expect(allocateImportBranches([from("x".repeat(90))], [long])).toEqual([`${long}-job-<number>`]);
  });

  it("previews an import by Forgejo login and not by GitHub username", async () => {
    mockTables = {
      assignment_groups: [
        { id: 2, name: "blue", archived_at: null, assignment_groups_members: [{ profile_id: "cy" }] }
      ],
      repositories: ["ada", "bo", "di"].map((id, i) => ({
        id: 21 + i,
        repository: `class/class-hw1-${id}`,
        is_github_ready: true,
        assignment_group_id: null,
        profile_id: id
      })),
      user_roles: ["ada", "bo", "di"].map((id) => ({
        private_profile_id: id,
        user_id: `user-${id}`,
        users: { github_username: `${id}-gh` }
      })),
      git_accounts: [
        { id: 9, user_id: "user-ada", provider: "forgejo", login: "ada-newer" },
        { id: 1, user_id: "user-ada", provider: "forgejo", login: "ada.fj" },
        { id: 2, user_id: "user-bo", provider: "forgejo", login: "bo.fj" },
        { id: 3, user_id: "user-di", provider: "forgejo", login: null }
      ],
      repository_seed_jobs: [
        { id: 70, target_group_id: 2, target_branch: "import/bo-fj" },
        { id: 71, target_group_id: 2, target_branch: null }
      ]
    };
    const { loadLiveState } = jest.requireActual<
      typeof import("@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/transitionData")
    >("@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/transitionData");
    const owners = [groupKey(2), ...["ada", "bo", "di"].map(profileKey)];
    const branches = async (git_provider: "github" | "forgejo") => {
      const state = await loadLiveState({ id: 42, class_id: 1, git_provider }, owners, true);
      const { summary, issues } = prepareTransition(
        staged(
          mergeDraft({
            transitionType: "move_with_import",
            sourceGroups: [],
            targetGroup: { id: 2, name: "blue", memberIds: ["cy"] },
            targetMemberIds: ["ada", "bo", "di"],
            sources: ["ada", "bo", "di"].map((id) => ({
              owner: profileKey(id),
              selectionMode: "default_branch_head" as const,
              sha: sha("b")
            }))
          })
        ),
        state
      );
      expect(issues).toEqual([]);
      return summary.copies.map((copy) => copy.branch);
    };
    expect(await branches("forgejo")).toEqual(["import/ada-fj", "import/bo-fj-job-<number>", "import/class-hw1-di"]);
    expect(await branches("github")).toEqual(["import/ada-gh", "import/bo-gh", "import/di-gh"]);
  });
});

const ASSIGNMENT = {
  id: 42,
  class_id: 1,
  group_config: "both",
  repo_mode: "template_only_staff",
  submission_mode: "push",
  has_autograder: true,
  min_group_size: 1,
  max_group_size: 4,
  git_provider: "github"
} as unknown as Assignment;
const group = (id: number, name: string, ids: string[]) =>
  ({
    id,
    name,
    assignment_groups_members: ids.map((profile_id) => ({ profile_id }))
  }) as unknown as AssignmentGroupWithMembersAndMentor;
const RED = group(1, "red", ["ada", "bo"]);
const BLUE = group(2, "blue", ["cy", "di"]);
const readyFlag = (enabled: boolean): GroupRepoTransitionsFlag => ({
  status: "ready",
  enabled,
  retry: jest.fn()
});

describe("Split Group", () => {
  const open = (assignment: Partial<Assignment> = {}, transitionsEnabled = true) =>
    show(
      <SplitGroupModal
        group={RED}
        groups={[RED, BLUE]}
        assignment={{ ...ASSIGNMENT, ...assignment } as Assignment}
        transitionsFlag={readyFlag(transitionsEnabled)}
        onClose={jest.fn()}
      />
    );
  const copyBox = () => screen.findByRole("checkbox", { name: "Copy repository contents" });
  const stage = () => userEvent.click(screen.getByRole("button", { name: "Stage split" }));

  it("splits into individuals by default where students may work alone", async () => {
    open();
    expect(await copyBox()).toBeChecked();
    expect(screen.getByRole("radio", { name: /^Submitted commit \(\s*a{7}\s*\)$/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Run autograder / create initial submissions" })).toBeChecked();
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({
      transitionType: "split_to_individuals",
      targetProfileIds: ["ada", "bo"],
      stayMemberIds: [],
      seedRepos: true,
      triggerSubmissions: true,
      sources: [{ owner: "group:1", selectionMode: "active_submission", sha: sha("a") }]
    });
  });

  it("offers only subgroups where everyone needs a group", async () => {
    open({ group_config: "groups" });
    await copyBox();
    expect(screen.queryByRole("radio", { name: "Split into individuals" })).not.toBeInTheDocument();
    const ada = screen.getByRole("combobox", { name: "Destination of ADA" });
    expect(within(ada).queryByRole("option", { name: "Works alone" })).not.toBeInTheDocument();
    await userEvent.selectOptions(ada, "new-0");
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({
      transitionType: "split_to_groups",
      newGroups: [{ name: "red-1", memberIds: ["ada"] }],
      stayMemberIds: ["bo"]
    });
  });

  it("keeps some members, and lets others work alone or start a group", async () => {
    open();
    await userEvent.click(await screen.findByRole("radio", { name: "Split into subgroups" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Destination of ADA" }), "new-0");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Destination of BO" }), "solo");
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({
      transitionType: "split_to_groups",
      newGroups: [{ memberIds: ["ada"] }],
      targetProfileIds: ["bo"]
    });
  });

  it("needs an override for groups below the minimum size", async () => {
    open({ group_config: "groups", min_group_size: 2 });
    await copyBox();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Destination of ADA" }), "new-0");
    expect(screen.getByRole("button", { name: "Stage split" })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Allow groups below the minimum size" }));
    expect(screen.getByRole("button", { name: "Stage split" })).toBeEnabled();
  });

  it.each([
    ["the setting is off", {}, false, /turned off on this Pawtograder site/],
    [
      "the repositories continue an earlier assignment",
      { repo_mode: "fork_from_prior_assignment" },
      true,
      /continues an earlier one/
    ],
    ["there are no repositories", { repo_mode: "none" }, true, /no student repositories/]
  ] as const)("changes only the groups when %s", async (_, assignment, enabled, caption) => {
    open(assignment as Partial<Assignment>, enabled);
    expect(await copyBox()).toBeDisabled();
    expect(screen.getByText(caption)).toBeInTheDocument();
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({ seedRepos: false, sources: [], triggerSubmissions: false });
  });

  it("names the grading option by what it does, and only where a push submits", async () => {
    const { unmount } = open({ has_autograder: false });
    expect(await screen.findByRole("checkbox", { name: "Create initial submissions" })).toBeInTheDocument();
    unmount();
    open({ submission_mode: "manual" } as unknown as Partial<Assignment>);
    await copyBox();
    expect(screen.queryByRole("checkbox", { name: /initial submissions/ })).not.toBeInTheDocument();
  });

  it("asks for each student whose own work would be replaced", async () => {
    mockLive = live({ "profile:ada": owner(13) });
    open();
    await userEvent.click(await screen.findByRole("checkbox", { name: "Back up and replace the work of ADA" }));
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({ keepSoloProfiles: ["ada"], allowReplaceSoloProfiles: [] });
  });

  it("offers to cancel unfinished reviews only to those who manage them", async () => {
    mockLive = live({}, { incompleteReviews: new Map([[1, 3]]) });
    const { unmount } = open();
    expect(await screen.findByText("3 unfinished review assignments")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Cancel incomplete reviews/ })).not.toBeInTheDocument();
    unmount();
    mockCapabilities = ["manage_review_assignments"];
    open();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Cancel incomplete reviews/ }));
    await stage();
    expect(context.stagedTransitions[0].cancelIncompleteReviews).toBe(true);
  });
});

describe("Merge Groups", () => {
  const open = (transitionsEnabled = true, assignment: Partial<Assignment> = {}) =>
    show(
      <MergeGroupsModal
        selected={[RED, BLUE]}
        groups={[RED, BLUE]}
        assignment={{ ...ASSIGNMENT, ...assignment } as Assignment}
        transitionsFlag={readyFlag(transitionsEnabled)}
        onClose={jest.fn()}
      />
    );
  const importBox = () => screen.findByRole("checkbox", { name: /Import the other groups' repositories/ });
  const stage = () => userEvent.click(screen.getByRole("button", { name: "Stage merge" }));

  it("merges into one of the groups, and warns that it keeps its submission", async () => {
    open();
    expect(await importBox()).toBeChecked();
    expect(screen.getByText("The target group already has an active submission")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Merge into" }), "2");
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({
      transitionType: "merge_to_group",
      sourceGroups: [{ id: 1 }],
      targetGroup: { id: 2, memberIds: ["cy", "di"] },
      targetMemberIds: ["ada", "bo"],
      sources: [{ owner: "group:1" }],
      seedRepos: true
    });
  });

  it("merges into a new group with a name that is free", async () => {
    open();
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Merge into" }), "new");
    const name = screen.getByRole("textbox");
    await userEvent.type(name, "Blue");
    expect(screen.getByRole("button", { name: "Stage merge" })).toBeDisabled();
    await userEvent.type(name, "berry");
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({
      sourceGroups: [{ id: 1 }, { id: 2 }],
      targetGroup: null,
      newGroups: [{ name: "Blueberry", memberIds: ["ada", "bo", "cy", "di"] }]
    });
  });

  it.each([
    [false, {}],
    [true, { repo_mode: "fork_from_prior_assignment" }]
  ] as const)("imports nothing where that isn't available (enabled: %s, %j)", async (enabled, assignment) => {
    open(enabled, assignment as Partial<Assignment>);
    expect(await importBox()).toBeDisabled();
    await stage();
    expect(context.stagedTransitions[0]).toMatchObject({ seedRepos: false, sources: [] });
  });
});

describe("Create New Group", () => {
  const importBox = { name: /^Import students' individual repositories as import\/<username> branches$/ };
  /** Opens the dialog, names the group and picks ADA and BO, who are in no group. */
  const fillIn = async (transitionsEnabled = true, assignment: Partial<Assignment> = {}) => {
    show(
      <CreateNewGroup
        groups={[BLUE]}
        assignment={{ ...ASSIGNMENT, ...assignment } as Assignment}
        transitionsFlag={readyFlag(transitionsEnabled)}
      />
    );
    await userEvent.click(screen.getByRole("button", { name: "Create New Group" }));
    await userEvent.type(await screen.findByRole("textbox"), "merged-team");
    for (const name of ["ADA", "BO"]) {
      await userEvent.click(screen.getByRole("combobox"));
      await userEvent.click(await screen.findByRole("option", { name }));
    }
  };
  const save = () => userEvent.click(screen.getByRole("button", { name: "Save" }));

  beforeEach(() => {
    mockLive = live({
      "profile:ada": owner(13, { activeSubmission: null, headSha: sha("c") }),
      "profile:bo": owner(14, { activeSubmission: null, headSha: sha("d") })
    });
  });

  it("imports the students' own repositories by default", async () => {
    await fillIn();
    expect(screen.getByRole("checkbox", importBox)).toBeChecked();
    await save();
    expect(context.groupsToCreate).toEqual([]);
    expect(context.stagedTransitions).toHaveLength(1);
    expect(context.stagedTransitions[0]).toMatchObject({
      transitionType: "move_with_import",
      newGroups: [{ name: "merged-team", memberIds: ["ada", "bo"] }],
      seedRepos: true,
      triggerSubmissions: false,
      sources: [
        { owner: "profile:ada", selectionMode: "default_branch_head", sha: sha("c") },
        { owner: "profile:bo", selectionMode: "default_branch_head", sha: sha("d") }
      ]
    });
  });

  it("creates an ordinary group when the import is unchecked", async () => {
    await fillIn();
    await userEvent.click(screen.getByRole("checkbox", importBox));
    await save();
    expect(context.stagedTransitions).toEqual([]);
    expect(context.groupsToCreate).toEqual([{ name: "merged-team", member_ids: ["ada", "bo"] }]);
  });

  it.each([
    ["the setting is off", false, {}],
    ["nobody works alone on the assignment", true, { group_config: "groups" }]
  ] as const)("offers no import when %s", async (_, enabled, assignment) => {
    await fillIn(enabled, assignment as Partial<Assignment>);
    expect(screen.queryByRole("checkbox", importBox)).not.toBeInTheDocument();
    await save();
    expect(context.groupsToCreate).toEqual([{ name: "merged-team", member_ids: ["ada", "bo"] }]);
  });
});

test.each([
  ["instructor", true],
  ["admin", true],
  ["grader", false],
  ["student", false]
])("a transition is for an instructor or admin: %s", (role, allowed) => {
  mockRole = role;
  // A grader can hold this. It is not enough.
  mockCapabilities = ["manage_groups", "publish_groups"];
  expect(renderHook(() => useCanTransitionGroups()).result.current).toBe(allowed);
});

describe("Publish", () => {
  const names = { nameOf: (key: OwnerKey) => key.replace("profile:", "").toUpperCase() };
  const open = (cachedNames = names) => {
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    const onClose = jest.fn();
    function WhenStaged() {
      const { stagedTransitions } = useGroupManagement();
      return stagedTransitions.length > 0 ? (
        <PublishTransitionsModal assignment={ASSIGNMENT} names={cachedNames} onRefresh={onRefresh} onClose={onClose} />
      ) : null;
    }
    show(<WhenStaged />);
    act(() => context.addStagedTransition(mergeDraft()));
    return { onRefresh, onClose };
  };
  const confirm = async () => userEvent.click(await screen.findByRole("button", { name: "Confirm and publish" }));
  const sent = (call: number) => mockRpc.mock.calls[call][1].p_transitions;

  beforeEach(() => mockLoadLiveState.mockImplementation(async () => live()));

  it("shows what will happen, publishes it, and clears what was staged", async () => {
    mockRpc.mockResolvedValue({
      data: {
        idempotent_replay: false,
        transitions: [{ created_groups: [], archived_group_ids: [1], seed_job_ids: [9], cancelled_review_count: 0 }]
      },
      error: null
    });
    const { onRefresh } = open();
    const summary = await screen.findByTestId("transition-summary");
    expect(summary).toHaveTextContent("Merge red into blue");
    expect(summary).toHaveTextContent("Archive: red");
    expect(summary).toHaveTextContent(`submitted commit ${"a".repeat(7)} to branch import/group-red`);
    await confirm();
    await waitFor(() => expect(context.stagingMode).toBe("idle"));
    expect(mockRpc).toHaveBeenCalledWith(
      "publish_assignment_group_transitions",
      expect.objectContaining({ p_class_id: 1, p_assignment_id: 42 })
    );
    expect(onRefresh).toHaveBeenCalledWith(true);
    expect(toaster.create).toHaveBeenCalledWith(
      expect.objectContaining({ description: "1 group(s) archived, 1 repository transfer(s) started" })
    );
  });

  it("names a member who joined the target after staging, and waits for a new confirmation", async () => {
    const withBlue = (memberIds: string[]) => {
      const state = live();
      return { ...state, groups: new Map(state.groups).set(2, { name: "blue", isArchived: false, memberIds }) };
    };
    mockLoadLiveState.mockImplementation(async () => withBlue(["cy", "di", "eve"]));
    open();
    const added = await screen.findByText("Added since staging: EVE");
    const everyone = screen.getByText("Everyone who will be in blue: CY, DI, EVE, ADA, BO");
    for (const element of [added, everyone]) expect(element.closest("[data-report-block]")).not.toBeNull();

    const publish = () => screen.getByRole("button", { name: "Confirm and publish" });
    const box = () =>
      screen.getByRole("checkbox", { name: "I confirm sharing source work with the updated recipient list above" });
    expect(publish()).toBeDisabled();
    await userEvent.click(publish());
    expect(mockRpc).not.toHaveBeenCalled();
    await userEvent.click(box());
    expect(publish()).toBeEnabled();

    // Somebody else joins before the publish, which the database refuses. The confirmation was not about them.
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", details: "stale_preview", message: "stale" } });
    mockLoadLiveState.mockImplementation(async () => withBlue(["cy", "eve", "fay"]));
    await userEvent.click(publish());
    expect(sent(0)[0].expected_target_rosters).toEqual({ "2": ["cy", "di", "eve"] });
    expect(await screen.findByText("Added since staging: EVE, FAY")).toBeInTheDocument();
    expect(screen.getByText("Left since staging: DI")).toBeInTheDocument();
    expect(box()).not.toBeChecked();
    expect(publish()).toBeDisabled();
    await userEvent.click(box());
    await waitFor(() => expect(publish()).toBeEnabled());
    await userEvent.click(publish());
    await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2));
    expect(sent(1)[0].expected_target_rosters).toEqual({ "2": ["cy", "eve", "fay"] });
  });

  describe("a new member of the target who isn't in the page's roster", () => {
    const cached = { nameOf: (key: OwnerKey) => (key === "profile:eve" ? "Unknown student" : names.nameOf(key)) };
    const publish = () => screen.getByRole("button", { name: "Confirm and publish" });
    const box = () => screen.getByRole("checkbox", { name: /^I confirm sharing source work/ });
    const setEve = (name: string | null, email: string | null) => {
      mockRoster.profiles.find((row) => row.id === "eve")!.name = name;
      mockRoster.user_roles.find((row) => row.private_profile_id === "eve")!.users = { email };
    };
    const openWithEve = () => {
      const state = live();
      const groups = new Map(state.groups).set(2, { name: "blue", isArchived: false, memberIds: ["cy", "di", "eve"] });
      mockLoadLiveState.mockResolvedValue({ ...state, groups });
      open(cached);
    };

    it.each([
      ["by name", " Eve Newcomer ", "eve@example.edu", "Eve Newcomer"],
      ["by email address without a name", null, " eve@example.edu ", "eve@example.edu"],
      ["by email address with a blank name", "  ", "eve@example.edu", "eve@example.edu"]
    ])("is shown %s, and can be confirmed", async (_, name, email, label) => {
      setEve(name, email);
      openWithEve();
      const added = await screen.findByText(`Added since staging: ${label}`);
      const everyone = screen.getByText(`Everyone who will be in blue: CY, DI, ${label}, ADA, BO`);
      for (const element of [added, everyone]) expect(element.closest("[data-report-block]")).not.toBeNull();
      expect(screen.queryByText(/Cannot confirm recipients/)).not.toBeInTheDocument();
      await userEvent.click(box());
      await waitFor(() => expect(publish()).toBeEnabled());
    });

    it.each([
      [
        "isn't in the database either",
        () => {
          mockRoster.profiles = mockRoster.profiles.filter((row) => row.id !== "eve");
          mockRoster.user_roles = mockRoster.user_roles.filter((row) => row.private_profile_id !== "eve");
        }
      ],
      ["has neither a name nor an email address", () => setEve(null, null)]
    ])("can't be confirmed when the student %s", async (_, change) => {
      change();
      openWithEve();
      expect(
        await screen.findByText(
          "Cannot confirm recipients: one or more group members could not be identified. Reload the page and try again."
        )
      ).toBeInTheDocument();
      expect(screen.getByText("Added since staging: Unknown student")).toBeInTheDocument();
      expect(box()).toBeDisabled();
      await userEvent.click(box());
      expect(box()).not.toBeChecked();
      expect(publish()).toBeDisabled();
      await userEvent.click(publish());
      expect(mockRpc).not.toHaveBeenCalled();
    });
  });

  it("doesn't publish to an unchanged group with a member who can't be identified", async () => {
    mockRoster = { profiles: mockRoster.profiles.filter((row) => row.id !== "cy"), user_roles: [] };
    open();
    expect(await screen.findByText(/^Cannot confirm recipients/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and publish" })).toBeDisabled();
  });

  it("asks for no confirmation when the target is as it was, and says when a branch name is taken", async () => {
    mockLoadLiveState.mockImplementation(async () =>
      live({}, { importBranches: new Map([[2, ["import/group-red"]]]) })
    );
    open();
    expect(await screen.findByTestId("transition-summary")).toHaveTextContent(
      "to branch import/group-red-job-<number>, because an earlier import has the shorter name"
    );
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and publish" })).toBeEnabled();
  });

  it("sends the same request again when the database was busy", async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "55P03", details: "busy", message: "busy" } });
    open();
    await confirm();
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual(sent(0));
    expect(context.stagedTransitions).toHaveLength(1);
  });

  it("looks everything up again when the preview was stale", async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", details: "stale_preview", message: "stale" } });
    const { onRefresh } = open();
    await confirm();
    expect(await screen.findByText(/changed while you were looking/)).toBeInTheDocument();
    await waitFor(() => expect(mockLoadLiveState).toHaveBeenCalledTimes(2));
    expect(onRefresh).toHaveBeenCalledWith(false);
  });

  it.each([
    ["seed_in_progress", /still running/, "Try again"],
    ["idempotency_conflict", /already published/, "Reload page"]
  ])("explains %s", async (details, text, button) => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "55P03", details, message: "no" } });
    open();
    await confirm();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: button })).toBeEnabled();
  });

  it("doesn't publish while a repository can't be read", async () => {
    const unreadable = owner(12);
    unreadable.head = { ...unreadable.head!, error: "GitHub is down" };
    mockLoadLiveState.mockResolvedValue(live({ "group:2": unreadable }));
    open();
    expect(await screen.findByTestId("transition-summary")).toHaveTextContent(/could not be read/);
    expect(screen.getByRole("button", { name: "Confirm and publish" })).toBeDisabled();
  });

  it("notices that the changes were published already", async () => {
    mockPublished = (ids) => ids;
    const { onRefresh } = open();
    await waitFor(() => expect(context.stagingMode).toBe("idle"));
    expect(onRefresh).toHaveBeenCalledWith(true);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("keeps what was staged after a publish whose answer was lost", async () => {
    let first = "";
    mockPublished = (ids) => ids.filter((id) => id === first);
    open();
    first = context.stagedTransitions[0].clientTransitionId;
    act(() =>
      context.addStagedTransition(
        splitDraft({ sourceGroups: [{ id: 3, name: "green", memberIds: ["eve"] }], targetProfileIds: ["eve"] })
      )
    );
    await waitFor(() => expect(context.stagedTransitions).toHaveLength(1));
    expect(context.stagedTransitions[0].sourceGroups[0].name).toBe("green");
    expect(await screen.findByTestId("transition-summary")).toHaveTextContent("Split green");
  });

  it("reports an unknown outcome and refreshes when the publish response is lost without a Postgres SQLSTATE", async () => {
    mockRpc.mockResolvedValue({
      data: null,
      error: { code: "", message: "TypeError: Failed to fetch", details: "stack" }
    });
    const { onRefresh } = open();
    await confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/unknown/i);
    expect(alert).toHaveTextContent(/may have been saved/i);
    expect(screen.queryByText("The changes were not published")).not.toBeInTheDocument();
    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(false));
    await waitFor(() => expect(mockLoadLiveState).toHaveBeenCalledTimes(2));
  });

  it("reports 'The changes were not published' on a definite Postgres SQLSTATE rejection", async () => {
    mockRpc.mockResolvedValue({
      data: null,
      error: { code: "23514", message: "Group size exceeded" }
    });
    const { onRefresh } = open();
    await confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The changes were not published");
    expect(alert).not.toHaveTextContent(/unknown/i);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each(["08007", "40003"])(
    "treats uncertain-completion SQLSTATE %s as an unknown outcome and reconciles live state",
    async (sqlstate) => {
      mockRpc.mockResolvedValue({
        data: null,
        error: { code: sqlstate, message: `Postgres error ${sqlstate}` }
      });
      const { onRefresh } = open();
      await confirm();
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/unknown/i);
      expect(alert).toHaveTextContent(/may have been saved/i);
      expect(screen.queryByText("The changes were not published")).not.toBeInTheDocument();
      await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(false));
      await waitFor(() => expect(mockLoadLiveState).toHaveBeenCalledTimes(2));
    }
  );

  it("announces post-reload issues via an accessible alert after a stale preview reload", async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", details: "stale_preview", message: "stale" } });
    const base = live();
    const changed = {
      ...base,
      groups: new Map(base.groups).set(1, { name: "red", isArchived: false, memberIds: ["ada"] })
    };
    mockLoadLiveState.mockResolvedValueOnce(live()).mockResolvedValueOnce(changed);
    open();
    await confirm();
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((el) => /Some changes can't be published as they are staged/.test(el.textContent ?? ""))).toBe(
      true
    );
  });

  it("clarifies that the cancelled-review count is as-of preview and all incomplete reviews are cleared at commit", async () => {
    mockLoadLiveState.mockResolvedValue(live({}, { incompleteReviews: new Map([[1, 2]]) }));
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    function WhenStaged() {
      const { stagedTransitions } = useGroupManagement();
      return stagedTransitions.length > 0 ? (
        <PublishTransitionsModal assignment={ASSIGNMENT} names={names} onRefresh={onRefresh} onClose={jest.fn()} />
      ) : null;
    }
    show(<WhenStaged />);
    act(() => context.addStagedTransition(splitDraft({ cancelIncompleteReviews: true })));
    const summary = await screen.findByTestId("transition-summary");
    expect(summary).toHaveTextContent(/2.*as of this preview/i);
    expect(summary).toHaveTextContent(/all incomplete reviews on archived source groups are cleared/i);
  });

  it("renders a prominent warning alert when the commit to copy changed since staging", async () => {
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    function WhenStaged() {
      const { stagedTransitions } = useGroupManagement();
      return stagedTransitions.length > 0 ? (
        <PublishTransitionsModal assignment={ASSIGNMENT} names={names} onRefresh={onRefresh} onClose={jest.fn()} />
      ) : null;
    }
    show(<WhenStaged />);
    act(() =>
      context.addStagedTransition(
        splitDraft({
          sources: [{ owner: "group:1", selectionMode: "active_submission", sha: sha("1") }]
        })
      )
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Commit to copy changed since staging/i);
    expect(alert).toHaveTextContent(sha("a").slice(0, 7));
  });
});

describe("group repo transitions flag gating and a11y", () => {
  it("reports loading while pending, error with retry on failure, and ready once resolved", async () => {
    let settle!: (result: { data: boolean | null; error: { message: string } | null }) => void;
    mockRpc.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        })
    );
    const { result } = renderHook(() => useGroupRepoTransitionsEnabled(1));
    expect(result.current).toMatchObject({ status: "loading", enabled: null });

    await act(async () => settle({ data: null, error: { message: "offline" } }));
    await waitFor(() => expect(result.current).toMatchObject({ status: "error", enabled: null }));

    mockRpc.mockResolvedValueOnce({ data: true, error: null });
    act(() => result.current.retry());
    expect(result.current).toMatchObject({ status: "loading", enabled: null });
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", enabled: true }));
  });

  it("blocks staging in SplitGroupModal while the copy flag is loading or errored", async () => {
    const retry = jest.fn();
    const { unmount } = show(
      <SplitGroupModal
        group={RED}
        groups={[RED, BLUE]}
        assignment={ASSIGNMENT}
        transitionsFlag={{ status: "loading", enabled: null, retry }}
        onClose={jest.fn()}
      />
    );
    expect(screen.getByRole("button", { name: "Stage split" })).toBeDisabled();
    expect(screen.queryByText(/turned off on this Pawtograder site/)).not.toBeInTheDocument();
    unmount();

    show(
      <SplitGroupModal
        group={RED}
        groups={[RED, BLUE]}
        assignment={ASSIGNMENT}
        transitionsFlag={{ status: "error", enabled: null, retry }}
        onClose={jest.fn()}
      />
    );
    expect(screen.getByRole("button", { name: "Stage split" })).toBeDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not check whether repository copying is enabled/);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("blocks staging in MergeGroupsModal while the copy flag is loading or errored, and keeps random-name button outside label", async () => {
    const retry = jest.fn();
    const { unmount } = show(
      <MergeGroupsModal
        selected={[RED, BLUE]}
        groups={[RED, BLUE]}
        assignment={ASSIGNMENT}
        transitionsFlag={{ status: "error", enabled: null, retry }}
        onClose={jest.fn()}
      />
    );
    expect(screen.getByRole("button", { name: "Stage merge" })).toBeDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not check whether repository copying is enabled/);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Merge into" }), "new");
    const randomBtn = screen.getByRole("button", { name: /generate a random name/i });
    expect(randomBtn.closest("label")).toBeNull();
    expect(screen.getByLabelText(/Name of the new group/i)).toBe(screen.getByRole("textbox"));
    unmount();
  });

  it("blocks saving in CreateNewGroup when students are selected while the copy flag is loading or errored", async () => {
    const retry = jest.fn();
    show(
      <CreateNewGroup
        groups={[BLUE]}
        assignment={ASSIGNMENT}
        transitionsFlag={{ status: "error", enabled: null, retry }}
      />
    );
    await userEvent.click(screen.getByRole("button", { name: "Create New Group" }));
    await userEvent.type(await screen.findByRole("textbox"), "merged-team");
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(await screen.findByRole("option", { name: "ADA" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not check whether repository copying is enabled/);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("the status of a copy", () => {
  const job = (over: Partial<Record<keyof SeedJob, unknown>> = {}) =>
    ({
      id: 7,
      mode: "seed_main",
      status: "completed",
      target_group_id: 2,
      target_profile_id: null,
      target_repository_id: 12,
      source_repository_id: 11,
      source_repository: { id: 11, repository: "org/repo-11", assignment_group_id: 1, profile_id: null },
      target_branch: null,
      trigger_submission: false,
      submission_dispatch_status: "not_requested",
      resulting_submission_id: null,
      result_sha: sha("e"),
      dispatched_at: null,
      reserved_at: null,
      pr_url: null,
      error: null,
      warning: null,
      submission_dispatch_error: null,
      backup_branch: null,
      ...over
    }) as unknown as SeedJob;
  const onRetried = jest.fn().mockResolvedValue(undefined);
  const may = (...ids: number[]): RetryEligibility =>
    new Map(ids.map((id) => [id, { can_retry_transfer: true, can_retry_dispatch: true }]));
  const NONE: RetryEligibility = new Map();
  const list = (jobs: SeedJob[], eligibility = NONE) =>
    render(
      <SeedJobList
        jobs={jobs}
        names={{ nameOf: (key) => (key === groupKey(1) ? "red" : key) }}
        submissionUrl={(id) => `/submissions/${id}`}
        eligibility={eligibility}
        onRetried={onRetried}
      />,
      { wrapper: chakra }
    );

  it.each([
    [{ status: "waiting_for_target" }, "Waiting for repo…"],
    [{ status: "waiting_for_repo" }, "Waiting for repo…"],
    [{ status: "pending" }, "Copying repo…"],
    [{ status: "running" }, "Copying repo…"],
    [{ status: "running", mode: "import_branch" }, "Importing branches…"],
    [{ status: "completed" }, "Copied from red"],
    [{ status: "skipped_unchanged" }, "Up to date"],
    [{ status: "pr_opened" }, "PR opened — merge required"],
    [{ status: "pr_merged_modified" }, "PR merged with edits — manual grading review needed"],
    [{ status: "target_diverged" }, "Target changed — manual review needed"],
    [{ status: "handout_conflict" }, "Handout mismatch — sync source/target first"],
    [{ status: "cancelled" }, "Cancelled (membership changed)"],
    [{ status: "failed", error: "no access" }, "Transfer failed"]
  ])("says %j", (over, text) => {
    list([job(over)]);
    expect(screen.getByText(text)).toBeInTheDocument();
    if (over.status === "failed") expect(screen.getByText("no access")).toBeInTheDocument();
  });

  it.each([
    ["reserved", "Reserved"],
    ["dispatched", "Dispatched"],
    ["dispatch_uncertain", "Uncertain"],
    ["ingesting", "Ingesting"],
    ["completed", "Complete"],
    ["failed", "Failed"]
  ])("says that grading is %s", (submission_dispatch_status, text) => {
    list([job({ trigger_submission: true, submission_dispatch_status, resulting_submission_id: 501 })]);
    expect(screen.getByText(`Grading: ${text}`)).toBeInTheDocument();
    const link = screen.queryByRole("link");
    if (text === "Complete") expect(link).toHaveAttribute("href", "/submissions/501");
    else expect(link).not.toBeInTheDocument();
  });

  it("links a pull request", () => {
    list([job({ status: "pr_opened", pr_url: "https://github.com/org/repo/pull/3" })]);
    const link = screen.getByRole("link", { name: "PR opened — merge required" });
    expect(link).toHaveAttribute("href", "https://github.com/org/repo/pull/3");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("lists finished imports together, and only the newest job for each source", () => {
    const imported = (id: number, source: number, target_branch: string, status = "completed") =>
      job({ id, mode: "import_branch", source_repository_id: source, target_branch, status });
    const jobs = currentJobs([
      imported(3, 21, "import/b"),
      imported(1, 20, "import/a", "failed"),
      imported(2, 20, "import/a")
    ]);
    expect(jobs.map((j) => j.id)).toEqual([2, 3]);
    list(jobs);
    expect(screen.getByText("Branches imported: import/a, import/b")).toBeInTheDocument();
  });

  it.each(["failed", "handout_conflict", "target_diverged"])("retries a transfer that is %s", async (status) => {
    list([job({ status })], may(7));
    await userEvent.click(screen.getByRole("button", { name: "Retry Transfer" }));
    expect(mockRpc).toHaveBeenCalledWith("retry_repository_seed_job", { p_seed_job_id: 7 });
    await waitFor(() => expect(onRetried).toHaveBeenCalled());
  });

  it("retries grading that failed", async () => {
    list([job({ trigger_submission: true, submission_dispatch_status: "failed" })], may(7));
    await userEvent.click(screen.getByRole("button", { name: "Retry Grading" }));
    expect(mockRpc).toHaveBeenCalledWith("retry_repository_seed_dispatch", { p_seed_job_id: 7 });
  });

  const stuck = (over: Partial<Record<keyof SeedJob, unknown>> = {}) =>
    job({ trigger_submission: true, submission_dispatch_status: "dispatched", ...over });

  it.each([
    // The recipients changed, or the site turned copies off.
    ["a failed transfer", job({ status: "failed" })],
    // Somebody's push is being ingested under the claim of this job, or it hasn't been 15 minutes.
    ["grading without an answer", stuck({ submission_dispatch_status: "dispatch_uncertain" })],
    ["grading that runs", stuck({ dispatched_at: "2020-01-01T00:00:00Z" })]
  ])("offers no retry of %s that the database would refuse", (_, refused) => {
    const no = { can_retry_transfer: false, can_retry_dispatch: false };
    const { unmount } = list([refused], new Map([[7, no]]));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    unmount();
    // Nor before it has answered.
    list([refused]);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("drops a retry as soon as the job moves on, before the next answer", () => {
    list([job({ status: "pending" }), stuck({ id: 8, submission_dispatch_status: "completed" })], may(7, 8));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  describe("asking what can be retried", () => {
    const row = (seed_job_id: number, can_retry_transfer: boolean, can_retry_dispatch: boolean) => ({
      seed_job_id,
      can_retry_transfer,
      can_retry_dispatch
    });
    const answer = (...rows: ReturnType<typeof row>[]) => mockRpc.mockImplementation(() => rowsOf(rows));
    const ask = (jobs: SeedJob[]) =>
      renderHook(
        (props: { jobs: SeedJob[]; attempt: number }) => useRetryEligibility(1, 42, props.jobs, props.attempt),
        {
          initialProps: { jobs, attempt: 0 }
        }
      );
    const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("asks again when the jobs are loaded again, after a retry, and every minute", async () => {
      const failed = [job({ status: "failed" })];
      answer(row(7, true, false));
      const { result, rerender } = ask(failed);
      expect(result.current.size).toBe(0);
      await wait(300);
      expect(mockRpc).toHaveBeenCalledWith("get_assignment_seed_job_retry_eligibility", {
        p_class_id: 1,
        p_assignment_id: 42
      });
      expect(result.current.get(7)).toEqual({ can_retry_transfer: true, can_retry_dispatch: false });

      // A member left the target. The job's own row is the same.
      answer(row(7, false, false));
      await wait(60_000);
      expect(mockRpc).toHaveBeenCalledTimes(2);
      expect(result.current.get(7)?.can_retry_transfer).toBe(false);

      rerender({ jobs: failed, attempt: 1 });
      await wait(300);
      rerender({ jobs: [...failed], attempt: 1 });
      await wait(300);
      expect(mockRpc).toHaveBeenCalledTimes(4);
    });

    it("offers nothing when the lookup fails", async () => {
      answer(row(7, true, false));
      const { result } = ask([job({ status: "failed" })]);
      await wait(300);
      expect(result.current.size).toBe(1);
      mockRpc.mockImplementation(() => {
        throw new Error("offline");
      });
      await wait(60_000);
      expect(result.current.size).toBe(0);
    });

    it("doesn't ask for a grader, nor about copies that are done", async () => {
      ask([job()]);
      mockRole = "grader";
      ask([job({ status: "failed" })]);
      await wait(120_000);
      expect(mockRpc).not.toHaveBeenCalled();
    });
  });
});

describe("student names in bug reports", () => {
  const blocked = (name: string) => {
    const found = screen.getAllByText(name);
    expect(found.length).toBeGreaterThan(0);
    for (const element of found) expect(element.closest("[data-report-block]")).not.toBeNull();
  };

  it("keeps the members of a group out, and those who join it by a staged merge", () => {
    const profiles = ["ada", "bo", "cy", "di"].map((id) => ({
      private_profile_id: id,
      profiles: { name: id.toUpperCase() }
    })) as unknown as UserRoleWithPrivateProfileGroupMembershipsAndUser[];
    show(
      <Table.Root>
        <Table.Body>
          {[RED, BLUE].map((g) => (
            <Table.Row key={g.id} data-testid={g.name}>
              <GroupMembersCell group={g} profiles={profiles} />
            </Table.Row>
          ))}
        </Table.Body>
      </Table.Root>
    );
    act(() => context.addStagedTransition(mergeDraft()));
    expect(screen.getByTestId("blue")).toHaveTextContent("CYDIADABO");
    for (const name of ["ADA", "BO", "CY", "DI"]) blocked(name);
  });

  it("keeps the students to choose from out, and those who are chosen", async () => {
    show(<CreateNewGroup groups={[BLUE]} assignment={ASSIGNMENT} transitionsFlag={readyFlag(false)} />);
    await userEvent.click(screen.getByRole("button", { name: "Create New Group" }));
    await userEvent.click(await screen.findByRole("combobox"));
    for (const name of ["ADA", "BO"]) blocked(name);
    await userEvent.click(screen.getByRole("option", { name: "ADA" }));
    blocked("ADA");
  });
});
