/**
 * @jest-environment jsdom
 *
 * The Manage Groups page reloads the groups after each write (#1279). When that reload fails, the
 * warning says the changes were saved only if the whole write succeeded. A reload cut short by
 * leaving the course shows nothing.
 */
import { toaster } from "@/components/ui/toaster";
import { refreshGroupsAfterWrite } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/refreshGroupsAfterWrite";
import { fakeGroupsServer, groupA, makeGroupsController, sleep } from "./fixtures/fakeGroupsBackend";

jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));
jest.mock("@/lib/bugReport/ingestGate", () => ({
  bugReportIngest: {},
  registerRowSource: jest.fn(),
  unregisterRowSource: jest.fn()
}));

const create = toaster.create as jest.Mock;
const controller = (reload: () => Promise<unknown>) => ({
  assignmentGroupsWithMembers: { refetchAllAfterWrite: reload }
});

describe("refreshGroupsAfterWrite", () => {
  beforeEach(() => create.mockClear());

  it("warns nothing when the reload succeeds", async () => {
    await refreshGroupsAfterWrite(
      controller(async () => undefined),
      true
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("says the changes were saved when the write succeeded and the reload failed", async () => {
    await refreshGroupsAfterWrite(
      controller(async () => Promise.reject(new Error("offline"))),
      true
    );
    expect(create).toHaveBeenCalledWith({
      title: "Groups may be out of date",
      description:
        "Your changes were saved, but this page could not reload the groups. Reload the page to see the current groups.",
      type: "warning"
    });
  });

  it("does not claim the changes were saved when the write failed", async () => {
    await refreshGroupsAfterWrite(
      controller(async () => Promise.reject(new Error("offline"))),
      false
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].description).toBe(
      "This page could not reload the groups. Reload the page to see the current groups."
    );
  });

  it("shows no warning when the controller closes while the reload is out", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const groups = makeGroupsController(server);
    await groups.readyPromise;
    const release = server.holdResponses();
    const refresh = refreshGroupsAfterWrite({ assignmentGroupsWithMembers: groups }, true);
    await sleep(20);
    groups.close();
    await refresh;
    release();
    await sleep(20);
    expect(server.signals.at(-1)?.aborted).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });
});
