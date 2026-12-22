/**
 * `resolveCenterActorNames` uses the service role to read `users`, so it must only answer for ids
 * tied to the caller's center (its staff, or actors on its check-in events), and only for callers
 * with access to that center.
 */
const mockGetUser = jest.fn();
const mockLoadAccess = jest.fn();
const mockLoadUserNames = jest.fn();
/** Rows the admin client returns per table, filtered by the `.in()` ids the action passes. */
let mockStaffIds: string[] = [];
let mockEventActorIds: string[] = [];
const mockAdminQueries: Array<{ table: string; filters: Record<string, unknown> }> = [];

jest.mock("@/utils/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: mockGetUser } })
}));
jest.mock("@/lib/cbtf/proctorAccess", () => ({
  loadProctorAccess: (...a: unknown[]) => mockLoadAccess(...a),
  loadUserNames: (...a: unknown[]) => mockLoadUserNames(...a)
}));
jest.mock("@/utils/supabase/client", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const q = { table, filters: {} as Record<string, unknown> };
      mockAdminQueries.push(q);
      const chain: Record<string, unknown> = {
        select: () => chain,
        limit: () => chain,
        eq: (col: string, v: unknown) => ((q.filters[col] = v), chain),
        in: (col: string, v: unknown) => ((q.filters[col] = v), chain),
        then: (ok: (v: unknown) => unknown) => {
          const ids = (q.filters.user_id ?? q.filters.actor_user_id) as string[];
          const data =
            table === "testing_center_staff"
              ? mockStaffIds.filter((id) => ids.includes(id)).map((user_id) => ({ user_id }))
              : mockEventActorIds.filter((id) => ids.includes(id)).map((actor_user_id) => ({ actor_user_id }));
          return Promise.resolve({ data, error: null }).then(ok);
        }
      };
      return chain;
    }
  })
}));

import { resolveCenterActorNames } from "@/app/proctor/[center_id]/actions";

const STAFF = "00000000-0000-0000-0000-000000000001";
const ACTOR = "00000000-0000-0000-0000-000000000002";
const STRANGER = "00000000-0000-0000-0000-000000000003";

beforeEach(() => {
  mockGetUser.mockResolvedValue({ data: { user: { id: "caller" } } });
  mockLoadAccess.mockResolvedValue({ centers: [{ center: { id: 3 }, role: "proctor" }] });
  mockLoadUserNames
    .mockReset()
    .mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, `name-${id.slice(-1)}`])));
  mockStaffIds = [STAFF];
  mockEventActorIds = [ACTOR];
  mockAdminQueries.length = 0;
});

it("returns names only for this center's staff and event actors", async () => {
  const names = await resolveCenterActorNames(3, [STAFF, ACTOR, STRANGER, STAFF, "not-a-uuid"]);
  expect(names).toEqual({ [STAFF]: "name-1", [ACTOR]: "name-2" });
  expect(mockLoadUserNames).toHaveBeenCalledWith(expect.not.arrayContaining([STRANGER]));
  // Both lookups are scoped to the requested center.
  expect(mockAdminQueries.every((q) => q.filters.testing_center_id === 3)).toBe(true);
});

it("refuses a caller without access to the center", async () => {
  mockLoadAccess.mockResolvedValue({ centers: [{ center: { id: 9 }, role: "proctor" }] });
  await expect(resolveCenterActorNames(3, [STAFF])).rejects.toThrow("do not have access");
  expect(mockAdminQueries).toHaveLength(0);
  expect(mockLoadUserNames).not.toHaveBeenCalled();
});

it("refuses a signed-out caller", async () => {
  mockGetUser.mockResolvedValue({ data: { user: null } });
  await expect(resolveCenterActorNames(3, [STAFF])).rejects.toThrow("Not signed in");
  expect(mockAdminQueries).toHaveLength(0);
});

it("caps the request at 100 ids", async () => {
  const many = Array.from({ length: 150 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`);
  await resolveCenterActorNames(3, many);
  expect((mockAdminQueries[0].filters.user_id as string[]).length).toBe(100);
});
