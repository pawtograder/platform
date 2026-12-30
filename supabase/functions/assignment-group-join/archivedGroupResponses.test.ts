/**
 * What assignment-group-join and assignment-group-approve-request answer when the group is archived before or while they
 * run. Archiving deletes the group's invitations and pending join requests, so the handlers can find those gone.
 *
 * Calls the handlers with a stubbed PostgREST. Run from supabase/functions:
 *   deno test --no-check --allow-all assignment-group-join/archivedGroupResponses.test.ts
 */
import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";

const TEST_ENV: Record<string, string> = {
  GITHUB_APP_ID: Deno.env.get("GITHUB_APP_ID") || "1",
  GITHUB_PRIVATE_KEY_STRING: Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key",
  SUPABASE_URL: "http://postgrest.test",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service"
};
/** Other test files run in this process, so the environment is put back. */
async function withTestEnv<T>(body: () => Promise<T>): Promise<T> {
  const before = Object.keys(TEST_ENV).map((name) => [name, Deno.env.get(name)] as const);
  for (const [name, value] of Object.entries(TEST_ENV)) Deno.env.set(name, value);
  try {
    return await body();
  } finally {
    for (const [name, value] of before) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
  }
}
const { handleAssignmentGroupJoin, handleAssignmentGroupApproveRequest } = await withTestEnv(async () => ({
  ...(await import("./index.ts")),
  ...(await import("../assignment-group-approve-request/index.ts"))
}));

const ARCHIVED_AT = "2026-12-31T00:00:00Z";
const PAST = "2020-01-01T00:00:00Z";
const COURSE = 10;
const GROUP = 5;

const group = (overrides: Record<string, unknown> = {}) => ({
  id: GROUP,
  name: "team-a",
  class_id: COURSE,
  assignment_id: 100,
  archived_at: null,
  assignments: { id: 100, group_formation_deadline: null },
  classes: { github_org: "org", slug: "cs1", time_zone: "UTC" },
  repositories: [],
  ...overrides
});

interface Setup {
  /** What each read of the group finds, in order. The last one from then on. */
  groups?: (Record<string, unknown> | null)[];
  joinRequest?: Record<string, unknown> | null;
  /** The table that can't be read. */
  failedRead?: string;
  invitation?: Record<string, unknown>;
  rpc?: Record<string, unknown>;
  /** How the insert of a new join request fails. */
  insertError?: { code: string; message: string };
}

/** Calls a handler, and returns the status and message it is refused with. */
async function refusal(
  handler: (req: Request, scope: Sentry.Scope) => Promise<unknown>,
  body: Record<string, unknown>,
  setup: Setup
) {
  const realFetch = globalThis.fetch;
  const groups = [...(setup.groups ?? [])];
  const queries: string[] = [];
  globalThis.fetch = (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const json = (data: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));
    if (url.pathname === "/auth/v1/user") return json({ id: "user-1", aud: "authenticated" });
    const path = url.pathname.replace("/rest/v1/", "");
    queries.push(`${req.method} ${path}${url.search}`);
    if (path.startsWith("rpc/")) return json(setup.rpc?.[path.slice(4)]);
    if (req.method === "POST") return setup.insertError ? json(setup.insertError, 400) : json(null, 201);
    const rows = (() => {
      switch (path) {
        case "user_roles":
          return [{ private_profile_id: "p1", class_id: COURSE, classes: { time_zone: "UTC" } }];
        case "assignment_groups":
          return [groups.length > 1 ? groups.shift() : groups[0]].filter(Boolean);
        case "assignment_group_join_request":
          return setup.joinRequest ? [setup.joinRequest] : [];
        case "assignment_group_invitations":
          return setup.invitation ? [setup.invitation] : [];
      }
      return [];
    })();
    if (path === setup.failedRead) {
      return json({ code: "57014", message: "statement timeout" }, 500);
    }
    if (!req.headers.get("accept")?.includes("vnd.pgrst.object")) return json(rows);
    return rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", details: "The result contains 0 rows" }, 406);
  };
  try {
    return await withTestEnv(async () => {
      const req = new Request("http://edge.test/", {
        method: "POST",
        headers: { Authorization: "Bearer token" },
        body: JSON.stringify(body)
      });
      const error = (await assertRejects(() => handler(req, new Sentry.Scope()), Error)) as Error & {
        status?: number;
        details?: string;
      };
      return { status: error.status, message: error.details ?? error.message, queries };
    });
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** The client's timers outlive a test. */
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });

const approve = (setup: Setup, body: Record<string, unknown> = {}) =>
  refusal(handleAssignmentGroupApproveRequest, { join_request_id: 1, course_id: COURSE, ...body }, setup);
const join = (setup: Setup) => refusal(handleAssignmentGroupJoin, { assignment_group_id: GROUP }, setup);

test("approve: a request that is gone is a 404, not a server error", async () => {
  const { status, message } = await approve({ joinRequest: null });
  assertEquals(status, 404);
  assertStringIncludes(message, "no longer exists");
  // Also when the client says which group it was for, and that group is active or not in the class.
  for (const found of [group(), null]) {
    assertEquals((await approve({ joinRequest: null, groups: [found] }, { assignment_group_id: GROUP })).status, 404);
  }
});

test("approve: a request that archiving deleted is a 409 when the client says which group it was for", async () => {
  const run = await approve(
    { joinRequest: null, groups: [group({ archived_at: ARCHIVED_AT })] },
    { assignment_group_id: GROUP }
  );
  assertEquals(run.status, 409);
  assertStringIncludes(run.message, "archived");
  // Only a group of the caller's own class is looked up.
  const lookup = run.queries.find((query) => query.startsWith("GET assignment_groups"))!;
  assertStringIncludes(lookup, `class_id=eq.${COURSE}`);
});

test("approve: a request of another class is a 404, whatever group the client names", async () => {
  const run = await approve(
    { joinRequest: { id: 1, assignment_groups: null }, groups: [group({ archived_at: ARCHIVED_AT })] },
    { assignment_group_id: GROUP }
  );
  assertEquals(run.status, 404);
});

test("approve: a decided request of an archived group is a 409, also after the deadline", async () => {
  const archived = group({ archived_at: ARCHIVED_AT, assignments: { id: 100, group_formation_deadline: PAST } });
  assertEquals((await approve({ joinRequest: { id: 1, assignment_groups: archived } })).status, 409);
});

test("approve: a request that goes missing during the approval is a 409 if the group was archived, else a 404", async () => {
  const rpc = { approve_assignment_group_join_request: { ok: false, error: "join_request_not_found" } };
  const joinRequest = { id: 1, assignment_groups: group() };
  assertEquals((await approve({ rpc, joinRequest, groups: [group({ archived_at: ARCHIVED_AT })] })).status, 409);
  const gone = await approve({ rpc, joinRequest, groups: [group()] });
  assertEquals(gone.status, 404);
  assertStringIncludes(gone.message, "no longer exists");
});

test("approve: a database error stays a generic failure", async () => {
  const { status, message } = await approve({ failedRead: "assignment_group_join_request" });
  assertEquals([status, message], [undefined, "Failed to get join request"]);
});

test("join: an archived group is a 409 before and after the formation deadline", async () => {
  for (const group_formation_deadline of [null, PAST]) {
    const assignments = { id: 100, group_formation_deadline };
    const { status, message } = await join({ groups: [group({ archived_at: ARCHIVED_AT, assignments })] });
    assertEquals(status, 409, String(group_formation_deadline));
    assertStringIncludes(message, "archived");
  }
  const late = await join({ groups: [group({ assignments: { id: 100, group_formation_deadline: PAST } })] });
  assertEquals([late.status, late.message], [401, "Group formation deadline has passed"]);
});

test("join: an invitation that goes missing during the accept is a 409 if the group was archived", async () => {
  const rpc = { accept_assignment_group_invitation: { ok: false, error: "invitation_not_found" } };
  const invitation = { id: 3 };
  assertEquals((await join({ rpc, invitation, groups: [group(), group({ archived_at: ARCHIVED_AT })] })).status, 409);
  const withdrawn = await join({ rpc, invitation, groups: [group()] });
  assertEquals([withdrawn.status, withdrawn.message], [400, "This invitation is no longer available"]);
});

test("join: an invitation that archiving deleted before it was looked up is a 409", async () => {
  // Without an invitation this becomes a join request, which the trigger on the table refuses.
  const insertError = { code: "23514", message: "Assignment group 5 is archived and can't be joined" };
  const run = await join({ groups: [group()], insertError });
  assertEquals(run.status, 409);
  assertStringIncludes(run.message, "archived");
});

test("join: a group that doesn't exist is a 400", async () => {
  const { status, message } = await join({ groups: [] });
  assertEquals([status, message], [400, "Assignment group not found"]);
});

test("join: a read that fails is a server error, and never makes a join request", async () => {
  for (const [failedRead, expected] of [
    ["assignment_groups", "Failed to get assignment group"],
    ["assignment_groups_members", "Failed to get group membership"],
    ["assignment_group_invitations", "Failed to get invitations"],
    ["assignment_group_join_request", "Failed to get pending join requests"]
  ]) {
    const { status, message, queries } = await join({ failedRead, groups: [group()] });
    assertEquals([status, message], [undefined, expected]);
    assertEquals(
      queries.filter((query) => query.startsWith("POST")),
      [],
      failedRead
    );
  }
});
