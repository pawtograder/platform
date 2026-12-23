/**
 * The Manage Groups page reloads the groups after each write (#1279). When that reload fails, the
 * warning says the changes were saved only if the whole write succeeded.
 */
import { toaster } from "@/components/ui/toaster";
import { refreshGroupsAfterWrite } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/groups/refreshGroupsAfterWrite";

jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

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
});
