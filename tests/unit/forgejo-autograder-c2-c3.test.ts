import { toaster } from "@/components/ui/toaster";
import { toastForgejoRepositoriesUnchanged } from "@/lib/autograderSyncRetry";
import { buildRerunAutograderToast } from "@/lib/rerunAutograderToast";

jest.mock("@/lib/edgeFunctions", () => ({}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));

describe("toastForgejoRepositoriesUnchanged", () => {
  const create = toaster.create as jest.Mock;

  beforeEach(() => create.mockClear());

  it("does not emit a toast when count is zero, null, or undefined", () => {
    toastForgejoRepositoriesUnchanged(0, true);
    toastForgejoRepositoriesUnchanged(null, false);
    toastForgejoRepositoriesUnchanged(undefined, true);
    expect(create).not.toHaveBeenCalled();
  });

  it("explains conditionally that existing repos created without grade.yml still lack it when enabling", () => {
    toastForgejoRepositoriesUnchanged(1, true);
    expect(create).toHaveBeenCalledTimes(1);
    const toast = create.mock.calls[0][0];
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("1 existing student repository still has the previous setup");
    expect(toast.description).toContain("any existing repository created without grade.yml still lacks it");
    expect(toast.description).toContain("create submissions for manual grading");
    expect(toast.description).not.toContain("keep their own copy of grade.yml");
  });

  it("explains conditionally that existing repos with grade.yml keep it when disabling", () => {
    toastForgejoRepositoriesUnchanged(3, false);
    expect(create).toHaveBeenCalledTimes(1);
    const toast = create.mock.calls[0][0];
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("3 existing student repositories still have the previous setup");
    expect(toast.description).toContain("any existing repository that already has grade.yml keeps it");
    expect(toast.description).toContain("create submissions directly");
  });
});

describe("buildRerunAutograderToast", () => {
  it("returns a warning (never green success) when all selected submissions are skipped for missing check runs", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 0,
      failed_count: 0,
      skipped_count: 2,
      failed_submissions: [],
      skipped_submissions: [
        { submission_id: 10, repository: "cs101/hw1-alice", reason: "no_check_run" },
        { submission_id: 11, repository: "cs101/hw1-bob", reason: "no_check_run" }
      ],
      total_requested: 2
    });
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("No submissions were queued for regrading");
    expect(toast.description).toContain("2 submissions were not created from a grading check run");
  });

  it("returns a warning when all selected submissions already have pending reruns", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 0,
      failed_count: 0,
      skipped_count: 1,
      failed_submissions: [],
      skipped_submissions: [{ submission_id: 10, repository: "cs101/hw1-alice", reason: "pending_rerun" }],
      total_requested: 1
    });
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("No submissions were queued for regrading");
    expect(toast.description).toContain("1 already has a rerun pending");
  });

  it("returns an error when nothing was enqueued and failures occurred without skips", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 0,
      failed_count: 2,
      skipped_count: 0,
      failed_submissions: [{ submission_id: 10, error: "boom" }],
      skipped_submissions: [],
      total_requested: 2
    });
    expect(toast.type).toBe("error");
    expect(toast.title).toBe("No submissions were queued for regrading");
    expect(toast.description).toContain("2 failed to enqueue");
  });

  it("returns a warning when enqueued_count and skipped_count are both zero", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 0,
      failed_count: 0,
      skipped_count: 0,
      failed_submissions: [],
      skipped_submissions: [],
      total_requested: 1
    });
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("No submissions were queued for regrading");
  });

  it("returns a warning showing both enqueued and skipped counts on partial success", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 3,
      failed_count: 0,
      skipped_count: 2,
      failed_submissions: [],
      skipped_submissions: [
        { submission_id: 10, repository: "cs101/hw1-alice", reason: "no_check_run" },
        { submission_id: 11, repository: "cs101/hw1-bob", reason: "pending_rerun" }
      ],
      total_requested: 5
    });
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("Regrading started for 3 submissions");
    expect(toast.description).toContain("1 submission was not created from a grading check run");
    expect(toast.description).toContain("1 already has a rerun pending");
    expect(toast.description).toContain("Workflow Runs");
  });

  it("reports no_repository separately from no_check_run", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 0,
      failed_count: 0,
      skipped_count: 2,
      failed_submissions: [],
      skipped_submissions: [
        { submission_id: 10, repository: "cs101/hw1-alice", reason: "no_check_run" },
        { submission_id: 12, repository: null, reason: "no_repository" }
      ],
      total_requested: 2
    });
    expect(toast.type).toBe("warning");
    expect(toast.description).toContain("1 submission was not created from a grading check run");
    expect(toast.description).toContain("1 submission has no linked repository");
  });

  it("returns green success when every selected submission was enqueued", () => {
    const toast = buildRerunAutograderToast({
      enqueued_count: 4,
      failed_count: 0,
      skipped_count: 0,
      failed_submissions: [],
      skipped_submissions: [],
      total_requested: 4
    });
    expect(toast.type).toBe("success");
    expect(toast.title).toBe("Regrading started");
    expect(toast.description).toContain("Queued 4 submissions for regrading");
  });
});
