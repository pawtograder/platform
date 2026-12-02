/**
 * #1444 follow-up: a failed Forgejo sync rolls the assignment's `has_autograder` flag back to the
 * prior value. Matching that rollback on the flag's VALUE alone is a race: a FAILED save and a
 * CONCURRENT save of the same setting both write the same value, so the stale rollback would
 * restore the flag over the concurrent save that already synced — re-enabling the autograder
 * while grade.yml is parked (or the reverse).
 *
 * The fix identifies the save, not just its value: the caller captures `assignments.updated_at`
 * (bumped by the trigger on every write) after the flag write and before the sync, and
 * `restoreAutograderFlag` makes the conditional update also require that timestamp to still hold.
 * This test pins that the guard builds a query on (id, has_autograder, updated_at) and only
 * reports a rollback when that conditional update actually matched a row.
 *
 * When the restore does not apply, the pages must not report the setting as unchanged:
 * `toastAutograderRollbackUnconfirmed` says the setting is unconfirmed and offers the re-sync.
 *
 * Named tests/unit/issue* so the e2e-local lane runs it. It needs no database.
 */
import { toaster } from "@/components/ui/toaster";
import {
  restoreAutograderFlag,
  toastAutograderRollbackUnconfirmed,
  type AutograderFlagRollbackBuilder,
  type AutograderFlagRollbackClient
} from "@/lib/autograderSyncRetry";

jest.mock("@/lib/edgeFunctions", () => ({}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));

const UPDATED_AT = "2026-12-02T06:00:00.000000+00:00";

type QueryCalls = {
  table: string;
  update: { has_autograder: boolean } | null;
  eqs: Array<[string, unknown]>;
  selected: string | null;
};

/**
 * A structural mock of the Supabase client `restoreAutograderFlag` relies on. It records the
 * query it is asked to build and resolves `select` with a caller-chosen result, so each test can
 * model the row as "still this save's write", "superseded by a concurrent save", or "error".
 */
function makeClient(result: { data: Array<{ id: number }> | null; error: { message: string } | null }) {
  const calls: QueryCalls = { table: "", update: null, eqs: [], selected: null };

  const client: AutograderFlagRollbackClient = {
    from: (table: string) => {
      calls.table = table;
      return {
        update: (values: { has_autograder: boolean }) => {
          calls.update = values;
          const builder: AutograderFlagRollbackBuilder = {
            eq: (column: string, value: unknown) => {
              calls.eqs.push([column, value]);
              return builder;
            },
            select: (columns: string) => {
              calls.selected = columns;
              return Promise.resolve(result);
            }
          };
          return builder;
        }
      };
    }
  };

  return { client, calls };
}

const matched = { data: [{ id: 7 }], error: null };
const unmatched = { data: [], error: null };

describe("restoreAutograderFlag", () => {
  it("restores the flag and reports rolledBack when the row still holds this save's write", async () => {
    const { client, calls } = makeClient(matched);
    const result = await restoreAutograderFlag(client, {
      assignmentId: 7,
      restoreHasAutograder: true,
      expectHasAutograder: false,
      expectRowUpdatedAt: UPDATED_AT
    });

    expect(result).toEqual({ rolledBack: true, error: null });
    // The whole guard depends on these three conditions being present on the update.
    expect(calls.table).toBe("assignments");
    expect(calls.update).toEqual({ has_autograder: true });
    expect(calls.eqs).toEqual([
      ["id", 7],
      ["has_autograder", false],
      ["updated_at", UPDATED_AT]
    ]);
    expect(calls.selected).toBe("id");
  });

  it("does not restore when a concurrent save bumped updated_at (row is now someone else's)", async () => {
    const { client, calls } = makeClient(unmatched);
    const result = await restoreAutograderFlag(client, {
      assignmentId: 7,
      restoreHasAutograder: true,
      expectHasAutograder: false,
      expectRowUpdatedAt: UPDATED_AT
    });

    // A successful (error-free) conditional update that matched nothing means the row no longer
    // holds this save's write, so it must be left alone.
    expect(result).toEqual({ rolledBack: false, error: null });
    // The concurrent-save protection is only as strong as the updated_at condition actually
    // being sent — assert it is part of the query the caller built.
    expect(calls.eqs).toContainEqual(["updated_at", UPDATED_AT]);
  });

  it("does not restore when the concurrent save wrote a different flag value", async () => {
    // Same updated_at expectation is moot once the flag no longer matches; the conditional
    // update simply finds no row.
    const { client } = makeClient(unmatched);
    const result = await restoreAutograderFlag(client, {
      assignmentId: 7,
      restoreHasAutograder: true,
      expectHasAutograder: false,
      expectRowUpdatedAt: UPDATED_AT
    });
    expect(result).toEqual({ rolledBack: false, error: null });
  });

  it("treats a null select data as no rows matched", async () => {
    const { client } = makeClient({ data: null, error: null });
    const result = await restoreAutograderFlag(client, {
      assignmentId: 7,
      restoreHasAutograder: false,
      expectHasAutograder: true,
      expectRowUpdatedAt: UPDATED_AT
    });
    expect(result).toEqual({ rolledBack: false, error: null });
  });

  it("surfaces a database error and reports no rollback", async () => {
    const { client } = makeClient({ data: null, error: { message: "permission denied" } });
    const result = await restoreAutograderFlag(client, {
      assignmentId: 7,
      restoreHasAutograder: true,
      expectHasAutograder: false,
      expectRowUpdatedAt: UPDATED_AT
    });
    expect(result).toEqual({ rolledBack: false, error: { message: "permission denied" } });
  });
});

describe("toastAutograderRollbackUnconfirmed", () => {
  const create = toaster.create as jest.Mock;
  const target = { assignmentId: 7, classId: 3, supabase: {} as never };

  beforeEach(() => create.mockClear());

  it("warns that the setting is unconfirmed instead of claiming it was restored, and offers a retry", () => {
    toastAutograderRollbackUnconfirmed(
      {
        detail: "conflict",
        requestedHasAutograder: false,
        reason: "marker-unavailable",
        otherChanges: "Your other changes were saved."
      },
      target
    );

    expect(create).toHaveBeenCalledTimes(1);
    const toast = create.mock.calls[0][0];
    expect(toast.title).toBe("Autograder setting not confirmed");
    expect(toast.type).toBe("warning");
    // Stays up until dismissed: the instructor has to act on it.
    expect(toast.duration).toBe(Infinity);
    expect(toast.action.label).toBe("Retry sync");
    expect(toast.description).toContain("Your other changes were saved.");
    expect(toast.description).toContain("not turned off (conflict)");
    expect(toast.description).toContain("could not be identified");
    expect(toast.description).not.toMatch(/not changed/);
  });

  it("names a concurrent save when the conditional restore matched no row", () => {
    toastAutograderRollbackUnconfirmed(
      {
        detail: "conflict",
        requestedHasAutograder: true,
        reason: "superseded",
        otherChanges: "Other changes on this page were not saved."
      },
      target
    );

    const toast = create.mock.calls[0][0];
    expect(toast.description).toContain("not turned on (conflict)");
    expect(toast.description).toContain("another save changed the assignment");
  });
});
