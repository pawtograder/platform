/**
 * Unit tests for moveStudentBetweenGroups (assignment-group-instructor-move-student).
 *
 * The move itself is one database function, instructor_move_student_between_groups, whose membership,
 * repository access and archival behavior tests/sql/assignment-group-archival-and-lineage.sql covers. These
 * tests cover what is left here: which checks answer before the call, what is passed and as whom, and how a
 * refusal is reported.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-read --allow-env assignment-group-instructor-move-student/
 */
import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@^1";
import { IllegalArgumentError, SecurityError } from "../_shared/HandlerUtils.ts";
import { moveStudentBetweenGroups, type MoveStudentDeps } from "./moveStudent.ts";

type Group = { id: number; assignment_id: number; class_id: number; archived_at: string | null };
type PgError = { code: string; message: string };

const CLASS_ID = 10;
const ASSIGNMENT_ID = 100;
const group = (id: number, overrides: Partial<Group> = {}): Group => ({
  id,
  assignment_id: ASSIGNMENT_ID,
  class_id: CLASS_ID,
  archived_at: null,
  ...overrides
});

/** Runs one move against these groups. Returns its promise and every database function called, by client. */
function move(
  from: number | null,
  to: number | null,
  {
    groups = [group(1), group(2)],
    lookupError = null,
    rpcError = null
  }: Partial<{
    groups: Group[];
    lookupError: PgError | null;
    rpcError: PgError | null;
  }> = {}
) {
  const calls: { client: string; name: string; args: unknown }[] = [];
  const lookup = () => {
    let rows = groups;
    const chain = {
      select: () => chain,
      eq: (column: keyof Group, value: unknown) => {
        rows = rows.filter((g) => g[column] === value);
        return chain;
      },
      in: (column: keyof Group, values: unknown[]) =>
        Promise.resolve({
          data: lookupError ? null : rows.filter((g) => values.includes(g[column])),
          error: lookupError
        })
    };
    return chain;
  };
  const client = (name: string) => ({
    from: (table: string) => {
      if (name !== "admin" || table !== "assignment_groups") throw new Error(`${name} client read ${table}`);
      return lookup();
    },
    rpc: (fn: string, args: unknown) => {
      calls.push({ client: name, name: fn, args });
      return Promise.resolve({ data: null, error: rpcError });
    }
  });
  const deps = { supabase: client("caller"), adminSupabase: client("admin") } as unknown as MoveStudentDeps;
  const result = moveStudentBetweenGroups(
    { old_assignment_group_id: from, new_assignment_group_id: to, profile_id: "alice", class_id: CLASS_ID },
    deps
  );
  return { result, calls };
}

/** The user-facing text: HandlerUtils errors carry it in `details`, under a generic `message`. */
async function assertRefused(result: Promise<void>, type: new (message: string) => Error, text: string) {
  const error = await assertRejects(() => result, type);
  assertStringIncludes((error as Error & { details?: string }).details ?? error.message, text);
}

for (const [label, from, to] of [
  ["between groups", 1, 2],
  ["into a group from no group", null, 2],
  ["out of a group to no group", 1, null]
] as [string, number | null, number | null][]) {
  Deno.test(`${label}: one database call, as the calling instructor`, async () => {
    const { result, calls } = move(from, to);
    await result;
    assertEquals(calls, [
      {
        client: "caller",
        name: "instructor_move_student_between_groups",
        args: {
          p_class_id: CLASS_ID,
          p_assignment_id: ASSIGNMENT_ID,
          p_profile_id: "alice",
          p_old_group_id: from,
          p_new_group_id: to
        }
      }
    ]);
  });
}

Deno.test("from no group to no group: nothing to do", async () => {
  const { result, calls } = move(null, null);
  await result;
  assertEquals(calls, []);
});

for (const [label, from, to, groups, message] of [
  ["same old and new group", 1, 1, [group(1)], "Student is already in that group"],
  ["destination group does not exist", 1, 3, [group(1)], "New group not found"],
  ["old group does not exist", 3, 2, [group(2)], "Student not in group"],
  ["destination group in another class", 1, 2, [group(1), group(2, { class_id: 11 })], "New group not found"],
  ["old group in another class", 1, 2, [group(1, { class_id: 11 }), group(2)], "Student not in group"],
  [
    "destination group in another assignment",
    1,
    2,
    [group(1), group(2, { assignment_id: 101 })],
    "New group belongs to a different assignment"
  ],
  ["destination group is archived", 1, 2, [group(1), group(2, { archived_at: "2026-12-01" })], "is archived"],
  ["old group is archived", 1, 2, [group(1, { archived_at: "2026-12-01" }), group(2)], "is archived"]
] as [string, number, number, Group[], string][]) {
  Deno.test(`${label}: rejected before the database function is called`, async () => {
    const { result, calls } = move(from, to, { groups });
    await assertRefused(result, IllegalArgumentError, message);
    assertEquals(calls, []);
  });
}

Deno.test("looking up the groups fails: the error surfaces and nothing is moved", async () => {
  const { result, calls } = move(1, 2, { lookupError: { code: "XX000", message: "internal detail" } });
  await assertRejects(() => result, Error, "Failed to look up the groups");
  assertEquals(calls, []);
});

for (const [code, raised, type, shown] of [
  ["42501", "permission denied", SecurityError, "Only instructors can move students"],
  ["22023", "Student is not in the old group", IllegalArgumentError, "Student is not in the old group"],
  ["23505", "duplicate key", IllegalArgumentError, "Student is already in another group"],
  ["23514", "Assignment group 2 is archived", IllegalArgumentError, "That group is archived"],
  ["23514", "some other check", Error, "Failed to move student"],
  ["XX000", "internal detail", Error, "Failed to move student"]
] as [string, string, new (message: string) => Error, string][]) {
  Deno.test(`the database refuses with ${code} (${raised}): "${shown}"`, async () => {
    const { result } = move(1, 2, { rpcError: { code, message: raised } });
    await assertRefused(result, type, shown);
  });
}
