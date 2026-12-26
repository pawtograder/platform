/**
 * Unit tests for the review-assignment step of a rejected submission's rollback (#1543 review L1).
 *
 * Run from supabase/functions:
 *   deno test --no-check _shared/rejectedSubmissionCleanup.test.ts
 */
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";
import { deleteRejectedSubmissionReviewAssignments } from "./rejectedSubmissionCleanup.ts";

type Outcome = { message: string } | null;

/** Records each delete as "table:submission_id" and answers it with the next scripted error per table. */
function fakeAdmin(script: Record<string, Outcome[]>) {
  const calls: string[] = [];
  const client = {
    from(table: string) {
      return {
        delete() {
          return {
            eq(column: string, value: number) {
              calls.push(`${table}:${column}=${value}`);
              const error = script[table]?.shift() ?? null;
              return Promise.resolve({ error });
            }
          };
        }
      };
    }
  };
  return { client: client as unknown as SupabaseClient<Database>, calls };
}

async function rejection(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

Deno.test("deletes the review assignments, then their tombstones", async () => {
  const { client, calls } = fakeAdmin({});
  assertEquals(await rejection(deleteRejectedSubmissionReviewAssignments(client, 7, { retryDelayMs: 0 })), null);
  assertEquals(calls, ["review_assignments:submission_id=7", "auto_assign_review_tombstones:submission_id=7"]);
});

Deno.test("retries a failed tombstone delete, so a transient error leaves no tombstone", async () => {
  const { client, calls } = fakeAdmin({
    auto_assign_review_tombstones: [{ message: "503" }, { message: "503" }, null]
  });
  assertEquals(await rejection(deleteRejectedSubmissionReviewAssignments(client, 7, { retryDelayMs: 0 })), null);
  assertEquals(calls.filter((call) => call.startsWith("auto_assign_review_tombstones")).length, 3);
});

Deno.test("gives up after the last attempt and says the tombstone stops automation", async () => {
  const { client, calls } = fakeAdmin({
    auto_assign_review_tombstones: [{ message: "a" }, { message: "b" }, { message: "c" }]
  });
  const message = await rejection(
    deleteRejectedSubmissionReviewAssignments(client, 7, { attempts: 3, retryDelayMs: 0 })
  );
  assertStringIncludes(message ?? "", "failed after 3 attempts: c");
  assertStringIncludes(message ?? "", "Auto-Assignment tab");
  assertEquals(calls.length, 4);
});

Deno.test("does not touch tombstones when the review assignment delete fails", async () => {
  const { client, calls } = fakeAdmin({ review_assignments: [{ message: "fk" }] });
  const message = await rejection(deleteRejectedSubmissionReviewAssignments(client, 7, { retryDelayMs: 0 }));
  assertEquals(message, "delete review_assignments: fk");
  assertEquals(calls, ["review_assignments:submission_id=7"]);
});
