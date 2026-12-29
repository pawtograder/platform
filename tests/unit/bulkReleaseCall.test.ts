import { isDatabaseRefusal, runBulkReleaseCall } from "@/lib/bulkReleaseCall";

const ok = (data: unknown) => () => Promise.resolve({ data, error: null });
const fails = (error: { message: string; code?: string }) => () => Promise.resolve({ data: null, error });

describe("isDatabaseRefusal", () => {
  it.each([
    ["42501", true],
    ["55P03", true],
    ["22023", true],
    ["PGRST202", true],
    ["", false],
    [undefined, false],
    ["502", false],
    ["ECONNRESET", false]
  ])("code %p is a refusal: %p", (code, expected) => {
    expect(isDatabaseRefusal({ code })).toBe(expected);
  });
});

describe("runBulkReleaseCall", () => {
  it("reports a committed release when the table refresh afterwards is rejected", async () => {
    // The #1052 round-3 regression: a retry within 3 s commits, then refetchAll() throws
    // "Refetch all called too frequently". The release still happened.
    const refreshError = new Error("Refetch all called too frequently");
    const refresh = jest.fn(() => Promise.reject(refreshError));
    await expect(
      runBulkReleaseCall({ filtered: true, call: ok({ affected: 4, mismatches: [] }), refresh })
    ).resolves.toEqual({ kind: "done", affected: 4, refreshError });
    await expect(runBulkReleaseCall({ filtered: false, call: ok(2), refresh })).resolves.toEqual({
      kind: "done",
      affected: 2,
      refreshError
    });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("reports a refresh that throws synchronously as a refresh failure, not a failed release", async () => {
    const refreshError = new Error("sync");
    const outcome = await runBulkReleaseCall({
      filtered: false,
      call: ok(1),
      refresh: () => {
        throw refreshError;
      }
    });
    expect(outcome).toEqual({ kind: "done", affected: 1, refreshError });
  });

  it("reports a release and a successful refresh as done with no refresh error", async () => {
    const refresh = jest.fn(() => Promise.resolve());
    const outcome = await runBulkReleaseCall({ filtered: true, call: ok({ affected: 0, mismatches: [] }), refresh });
    expect(outcome).toEqual({ kind: "done", affected: 0 });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("returns the mismatches when the filter check refused", async () => {
    const refresh = jest.fn(() => Promise.resolve());
    const outcome = await runBulkReleaseCall({
      filtered: true,
      call: ok({ affected: 0, mismatches: [{ submission_id: 7, student_profile_id: "p", status: "Pending" }] }),
      refresh
    });
    expect(outcome).toEqual({
      kind: "refused",
      mismatches: [{ submissionId: 7, studentProfileId: "p", status: "Pending" }]
    });
  });

  it("treats an error with a database code as rejected, so nothing was released", async () => {
    const error = { message: "could not obtain lock", code: "55P03" };
    const outcome = await runBulkReleaseCall({ filtered: true, call: fails(error), refresh: () => Promise.resolve() });
    expect(outcome).toEqual({ kind: "rejected", error });
  });

  it.each([
    ["an error with no code", { filtered: true, call: fails({ message: "Bad gateway" }) }],
    ["an error with a non-database code", { filtered: false, call: fails({ message: "x", code: "502" }) }],
    ["a call that throws", { filtered: true, call: () => Promise.reject(new TypeError("Failed to fetch")) }],
    ["a malformed filtered reply", { filtered: true, call: ok({ affected: "3" }) }],
    ["an unfiltered reply that is not a count", { filtered: false, call: ok(null) }],
    ["a negative unfiltered count", { filtered: false, call: ok(-1) }]
  ])("treats %s as an unknown outcome and refreshes", async (_label, { filtered, call }) => {
    const refresh = jest.fn(() => Promise.resolve());
    const outcome = await runBulkReleaseCall({ filtered, call, refresh });
    expect(outcome.kind).toBe("unknown");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejected background refresh after an unclear or refused call", async () => {
    const unhandled = jest.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const refresh = jest.fn(() => Promise.reject(new Error("Refetch all called too frequently")));
      await expect(
        runBulkReleaseCall({ filtered: true, call: fails({ message: "Bad gateway" }), refresh })
      ).resolves.toMatchObject({ kind: "unknown" });
      await expect(
        runBulkReleaseCall({ filtered: true, call: fails({ message: "denied", code: "42501" }), refresh })
      ).resolves.toMatchObject({ kind: "rejected" });
      await expect(
        runBulkReleaseCall({
          filtered: false,
          call: ok(1),
          refresh: () => {
            throw new Error("awaited, so reported as refreshError");
          }
        })
      ).resolves.toMatchObject({ kind: "done" });
      await expect(
        runBulkReleaseCall({
          filtered: true,
          call: fails({ message: "x" }),
          refresh: () => {
            throw new Error("sync background");
          }
        })
      ).resolves.toMatchObject({ kind: "unknown" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
