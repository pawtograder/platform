/**
 * @jest-environment node
 *
 * #1081: adding a karma note crashed the instructor's karma page with "RangeError: Invalid time
 * value", although the note saved.
 *
 * `TableController.create` adds a tentative row to the cache before the insert returns. The insert
 * from createKarmaEntryModal leaves `created_at` and `updated_at` to the column defaults, and the
 * tentative row used to get `created_at: new Date()` (a Date, not the Row type's ISO string) and no
 * `updated_at` at all. studentKarmaManagement rendered `formatDistanceToNow(new Date(undefined))`
 * for it and threw.
 *
 * These tests hold the insert open and check the tentative row's timestamps while it is the only
 * copy of the row in the cache.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { createClient, SupabaseClient } from "@supabase/supabase-js";

import TableController from "@/lib/TableController";
import type { Database } from "@/utils/supabase/SupabaseTypes";

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A client whose POST (the insert) waits until the test calls `release` with the inserted row. */
function makeClient() {
  let release: (row: Record<string, unknown>) => void = () => {};
  const inserted = new Promise<Record<string, unknown>>((resolve) => {
    release = resolve;
  });
  const fetchStub = jest.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method === "POST") return json(await inserted, 201);
    throw new Error(`unexpected ${method} ${input.toString()}`);
  });
  const client = createClient<Database>("http://localhost:54321", "test-anon-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchStub as unknown as typeof fetch }
  }) as SupabaseClient<Database>;
  return { client, release };
}

describe("TableController.create tentative row timestamps (#1081)", () => {
  it("gives a student_karma_notes tentative row ISO-string created_at and updated_at", async () => {
    const { client, release } = makeClient();
    const controller = new TableController({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: client.from("student_karma_notes").select("*").eq("class_id", 1) as any,
      client,
      table: "student_karma_notes",
      initialData: [],
      loadEntireTable: true
    });

    const lastActivity = "2026-12-29T15:00:00.000Z";
    // The exact insert createKarmaEntryModal sends.
    const creating = controller.create({
      class_id: 1,
      student_profile_id: "student-1",
      karma_score: 5,
      internal_notes: "Helped a classmate debug",
      created_by_id: "staff-1",
      last_activity_at: lastActivity
    });

    expect(controller.rows).toHaveLength(1);
    const tentative = controller.rows[0] as unknown as Record<string, unknown>;
    expect(tentative.__db_pending).toBe(true);
    expect(tentative.created_at).toEqual(expect.stringMatching(ISO_TIMESTAMP));
    expect(tentative.updated_at).toEqual(expect.stringMatching(ISO_TIMESTAMP));
    expect(Number.isNaN(new Date(tentative.updated_at as string).getTime())).toBe(false);
    expect(tentative.last_activity_at).toBe(lastActivity);

    const dbRow = {
      id: 99,
      class_id: 1,
      student_profile_id: "student-1",
      karma_score: 5,
      internal_notes: "Helped a classmate debug",
      created_by_id: "staff-1",
      last_activity_at: lastActivity,
      created_at: "2026-12-29T15:00:01.000Z",
      updated_at: "2026-12-29T15:00:01.000Z"
    };
    release(dbRow);
    await creating;

    // The database row replaces the tentative timestamps.
    expect(controller.rows).toHaveLength(1);
    expect(controller.rows[0]).toMatchObject({ ...dbRow, __db_pending: false });
    controller.close();
  });

  it("keeps timestamps the caller set explicitly", async () => {
    const { client, release } = makeClient();
    const controller = new TableController({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: client.from("student_karma_notes").select("*").eq("class_id", 1) as any,
      client,
      table: "student_karma_notes",
      initialData: [],
      loadEntireTable: true
    });

    const creating = controller.create({
      class_id: 1,
      student_profile_id: "student-1",
      created_by_id: "staff-1",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z"
    });

    expect(controller.rows[0]).toMatchObject({
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z"
    });
    release({ id: 100, class_id: 1, student_profile_id: "student-1", created_by_id: "staff-1" });
    await creating;
    controller.close();
  });

  it("does not add updated_at to a table that has no such column", async () => {
    const { client, release } = makeClient();
    const controller = new TableController({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: client.from("assignment_groups").select("*").eq("class_id", 1) as any,
      client,
      table: "assignment_groups",
      initialData: [],
      loadEntireTable: true
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const creating = controller.create({ class_id: 1, assignment_id: 1, name: "group-a" } as any);

    const tentative = controller.rows[0] as unknown as Record<string, unknown>;
    expect(tentative.created_at).toEqual(expect.stringMatching(ISO_TIMESTAMP));
    expect("updated_at" in tentative).toBe(false);
    release({ id: 5, class_id: 1, assignment_id: 1, name: "group-a", created_at: "2026-12-29T15:00:00.000Z" });
    await creating;
    controller.close();
  });
});
