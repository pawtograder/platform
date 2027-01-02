/**
 * An archived group's submission keeps is_active, but nobody can grade it (#1278). The list of
 * submissions to grade and assign leaves it out, and so does a grader's queue of incomplete reviews.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";

import { AssignmentContext, useActiveSubmissions, useAssignmentGroup } from "@/hooks/useAssignment";
import { useGroupedSubmissionOptions, useMyReviewSubmissionOptions } from "@/hooks/useNextIncompleteReview";

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ private_profile_id: "me" }),
  useIsReadOnly: () => false
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAllProfilesForClass: () => [],
  useGradersAndInstructors: () => []
}));

// The archived group's submissions as the database has them: 104 is no longer active.
type ArchivedSubmissions = { data: { id: number }[] | null; error: { message: string } | null };
let mockArchivedSubmissions: ArchivedSubmissions | Promise<ArchivedSubmissions>;
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => {
    const query: Record<string, unknown> = {
      then: (done: (result: unknown) => void) => void Promise.resolve(mockArchivedSubmissions).then(done)
    };
    for (const method of ["from", "select", "eq", "not", "order", "range"]) query[method] = () => query;
    return query;
  }
}));
beforeEach(() => {
  mockArchivedSubmissions = { data: [{ id: 102 }, { id: 104 }], error: null };
});

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

type Row = { id: number } & Record<string, unknown>;
const table = (rows: Row[]) => ({
  rows,
  ready: true,
  readyPromise: Promise.resolve(),
  list: () => ({ data: rows, unsubscribe: () => {} }),
  getById: (id: number) => ({ data: rows.find((r) => r.id === id), unsubscribe: () => {} })
});

const review = (id: number, submission_id: number, completed_at: string | null) => ({
  id,
  submission_id,
  submission_review_id: id * 10,
  completed_at,
  assignee_profile_id: "me",
  release_date: null
});

const assignmentController = {
  assignment: { id: 42 },
  assignmentGroups: table([
    { id: 1, name: "active-team", archived_at: null },
    { id: 2, name: "archived-team", archived_at: "2026-12-20T00:00:00Z" }
  ]),
  submissions: table([
    { id: 101, assignment_group_id: 1, profile_id: null },
    { id: 102, assignment_group_id: 2, profile_id: null },
    { id: 103, assignment_group_id: null, profile_id: "solo" }
  ]),
  reviewAssignments: table([
    review(1, 101, null),
    review(2, 102, null),
    review(3, 102, "2026-12-01T00:00:00Z"),
    review(4, 103, null),
    review(5, 104, null),
    // Submission 105 is an inactive one of the active team, so only the database can tell it isn't archived.
    review(6, 105, null)
  ])
};

const wrapperFor = (controller: object) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <AssignmentContext.Provider
        value={
          { assignmentController: controller } as unknown as ComponentProps<typeof AssignmentContext.Provider>["value"]
        }
      >
        {children}
      </AssignmentContext.Provider>
    );
  };
const wrapper = wrapperFor(assignmentController);
const incomplete = (options: ReturnType<typeof useMyReviewSubmissionOptions>) =>
  options.filter((o) => o.hasIncompleteReview).map((o) => o.submissionId);

test("the submissions to grade leave out an archived group's", () => {
  const { result } = renderHook(() => useActiveSubmissions(), { wrapper });
  expect(result.current.map((s) => s.id)).toEqual([101, 103]);
});

test("an archived group still has a name to show", () => {
  const { result } = renderHook(() => useAssignmentGroup(2), { wrapper });
  expect(result.current?.name).toBe("archived-team");
});

test("a grader's queue leaves out an incomplete review nobody can complete, and keeps a completed one", async () => {
  let finishLoading = (_result: ArchivedSubmissions) => {};
  mockArchivedSubmissions = new Promise((resolve) => (finishLoading = resolve));
  const { result } = renderHook(() => useMyReviewSubmissionOptions(), { wrapper });
  // 105 is withheld until the archived groups' submissions are known.
  expect(incomplete(result.current)).toEqual([101, 103]);
  await act(async () => finishLoading({ data: [{ id: 102 }, { id: 104 }], error: null }));
  // Not the review of submission 104, which was already inactive when its group was archived.
  await waitFor(() =>
    expect(result.current.map((o) => [o.submissionId, o.hasIncompleteReview, o.totalReviews])).toEqual([
      [101, true, 1],
      [103, true, 1],
      [105, true, 1],
      [102, false, 1]
    ])
  );
});

test("while inactive archived submissions are loading or if reading them fails, inactive reviews fail closed", async () => {
  mockArchivedSubmissions = { data: null, error: { message: "offline" } };
  const logged = jest.spyOn(console, "error").mockImplementation(() => {});
  const { result } = renderHook(() => useMyReviewSubmissionOptions(), { wrapper });
  // Immediately (before the fetch settles), active non-archived submissions are gradable,
  // while active archived (102) and unverified inactive (104, 105) submissions are withheld.
  expect(incomplete(result.current)).toEqual([101, 103]);
  await waitFor(() => expect(logged).toHaveBeenCalled());
  // After the fetch fails, 104 and 105 remain withheld (fail-closed).
  expect(incomplete(result.current)).toEqual([101, 103]);
  logged.mockRestore();
});

/** The groups table as it is before its first load: empty, until `load` or `fail` settles it. */
function loadingGroups() {
  let settle = { resolve: () => {}, reject: (_error: Error) => {} };
  const readyPromise = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  const listeners: ((rows: Row[]) => void)[] = [];
  const loading = {
    ...table([]),
    ready: false,
    readyPromise,
    list: (onChange?: (rows: Row[]) => void) => {
      if (onChange) listeners.push(onChange);
      return { data: loading.rows, unsubscribe: () => {} };
    }
  };
  return {
    controller: { ...assignmentController, assignmentGroups: loading },
    load: async () => {
      loading.rows = assignmentController.assignmentGroups.rows;
      loading.ready = true;
      listeners.forEach((listener) => listener(loading.rows));
      settle.resolve();
    },
    fail: async () => settle.reject(new Error("offline"))
  };
}

test("while the groups are loading, only individual submissions are in the queue", async () => {
  const groups = loadingGroups();
  const { result } = renderHook(() => useMyReviewSubmissionOptions(), { wrapper: wrapperFor(groups.controller) });
  // 102 is an active submission of an archived group, and nothing says so yet.
  expect(incomplete(result.current)).toEqual([103]);
  await act(groups.load);
  await waitFor(() => expect(incomplete(result.current)).toEqual([101, 103, 105]));
});

test("if the groups can't be loaded, the reviews of group submissions stay out of the queue", async () => {
  const groups = loadingGroups();
  const { result } = renderHook(() => useMyReviewSubmissionOptions(), { wrapper: wrapperFor(groups.controller) });
  await act(groups.fail);
  expect(incomplete(result.current)).toEqual([103]);
});

test("until the groups are loaded, the submissions to grade and the picker have only individual ones", async () => {
  const useBoth = () => ({
    active: useActiveSubmissions().map((s) => s.id),
    picker: useGroupedSubmissionOptions().flatMap((g) => g.options.map((o) => o.value))
  });
  const groups = loadingGroups();
  const { result } = renderHook(useBoth, { wrapper: wrapperFor(groups.controller) });
  expect(result.current).toEqual({ active: [103], picker: [103] });
  await act(groups.load);
  await waitFor(() => expect(result.current.active).toEqual([101, 103]));
  expect([...result.current.picker].sort()).toEqual([101, 103]);

  const failing = loadingGroups();
  const { result: failed } = renderHook(useBoth, { wrapper: wrapperFor(failing.controller) });
  await act(failing.fail);
  expect(failed.current).toEqual({ active: [103], picker: [103] });
});
