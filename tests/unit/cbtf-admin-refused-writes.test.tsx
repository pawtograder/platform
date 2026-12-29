/**
 * RLS refuses an UPDATE or DELETE by matching 0 rows (`200 []`), not with an error. The testing
 * center admin screens ask for the changed ids back and treat an empty answer as a refusal: an
 * error toast, no success toast, no refresh. A delete that changed nothing counts as done only when
 * the row is no longer readable.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { REFUSED_DELETE_MESSAGE, REFUSED_UPDATE_MESSAGE } from "@/lib/cbtf/checkedWrites";

const mockRefresh = jest.fn();
const mockCreateToast = jest.fn();
const mockErrorToast = jest.fn();
/** Queued results, one per awaited query, in order. */
let mockResults: Array<{ data: unknown; error: unknown }> = [];
const mockCalls: Array<{ table: string; ops: string[] }> = [];

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children: ReactNode }) => children }));
jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    create: (...a: unknown[]) => mockCreateToast(...a),
    error: (...a: unknown[]) => mockErrorToast(...a)
  }
}));
jest.mock("@/lib/edgeFunctions", () => ({ proctorStaffLookup: jest.fn() }));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: (table: string) => {
      const call = { table, ops: [] as string[] };
      mockCalls.push(call);
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "update", "delete", "insert", "eq", "maybeSingle"]) {
        chain[m] = () => {
          call.ops.push(m);
          return chain;
        };
      }
      chain.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) =>
        Promise.resolve(mockResults.shift() ?? { data: null, error: null }).then(ok, err);
      return chain;
    }
  })
}));

import { TestingCentersManager } from "@/components/admin/TestingCentersManager";
import { CenterStaffManager } from "@/components/proctor/CenterStaffManager";

const CENTER = {
  id: 7,
  name: "WVH CBTF",
  slug: "wvh",
  time_zone: "America/New_York",
  prairietest_center_id: "pt-1",
  prairietest_base_url: "https://us.prairietest.com",
  prairietest_token_key: null,
  enabled: true,
  check_in_lead_minutes: 30,
  allow_late_check_in: true,
  photo_idle_clear_seconds: 60,
  locations_config: [],
  hid_config: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z"
} as never;

const STAFF = {
  id: 11,
  testing_center_id: 7,
  user_id: "00000000-0000-0000-0000-000000000011",
  role: "proctor",
  disabled: false,
  created_at: "2026-01-01T00:00:00Z",
  name: "Pat Proctor",
  email: null,
  sis_user_id: null
} as never;

const wrap = (ui: ReactNode) => render(<ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>);
const renderCenters = () => wrap(<TestingCentersManager centers={[CENTER]} staff={[]} currentUserId="me" />);

async function click(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
}

const successToasts = () => mockCreateToast.mock.calls.filter(([o]) => o?.type === "success");

beforeEach(() => {
  mockRefresh.mockReset();
  mockCreateToast.mockReset();
  mockErrorToast.mockReset();
  mockResults = [];
  mockCalls.length = 0;
  jest.spyOn(window, "confirm").mockReturnValue(true);
});

describe("TestingCentersManager", () => {
  it("reports a 0-row (RLS-refused) enable/disable as an error, not a success", async () => {
    mockResults = [{ data: [], error: null }];
    renderCenters();
    await click(screen.getByRole("button", { name: "Disable" }));
    expect(mockCalls[0]).toEqual({ table: "testing_centers", ops: ["update", "eq", "select"] });
    expect(mockErrorToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Update failed", description: REFUSED_UPDATE_MESSAGE })
    );
    expect(successToasts()).toHaveLength(0);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("reports a 0-row save as an error and keeps the edit form open", async () => {
    mockResults = [{ data: [], error: null }];
    renderCenters();
    await click(screen.getByRole("button", { name: "Edit" }));
    await click(screen.getByRole("button", { name: /Save/ }));
    expect(mockCalls[0].ops).toEqual(["update", "eq", "select"]);
    expect(mockErrorToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Save failed", description: REFUSED_UPDATE_MESSAGE })
    );
    expect(successToasts()).toHaveLength(0);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Save/ })).toBeInTheDocument();
  });

  it("still reports success when the update returns the row", async () => {
    mockResults = [{ data: [{ id: 7 }], error: null }];
    renderCenters();
    await click(screen.getByRole("button", { name: "Disable" }));
    expect(mockErrorToast).not.toHaveBeenCalled();
    expect(successToasts()).toHaveLength(1);
    expect(mockRefresh).toHaveBeenCalled();
  });

  it("treats a 0-row delete of a still-visible center as refused", async () => {
    mockResults = [
      { data: [], error: null },
      { data: { id: 7 }, error: null }
    ];
    renderCenters();
    await click(screen.getByRole("button", { name: "Delete testing center WVH CBTF" }));
    expect(mockCalls.map((c) => c.ops)).toEqual([
      ["delete", "eq", "select"],
      ["select", "eq", "maybeSingle"]
    ]);
    expect(mockErrorToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Delete failed", description: REFUSED_DELETE_MESSAGE })
    );
    expect(successToasts()).toHaveLength(0);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("treats a 0-row delete of an already-gone center as deleted", async () => {
    mockResults = [
      { data: [], error: null },
      { data: null, error: null }
    ];
    renderCenters();
    await click(screen.getByRole("button", { name: "Delete testing center WVH CBTF" }));
    expect(mockErrorToast).not.toHaveBeenCalled();
    expect(mockCreateToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Testing center deleted" }));
    expect(mockRefresh).toHaveBeenCalled();
  });
});

describe("CenterStaffManager", () => {
  const renderStaff = (onChanged = jest.fn()) => {
    wrap(<CenterStaffManager centerId={7} staff={[STAFF]} currentUserId="me" isPlatformAdmin onChanged={onChanged} />);
    return onChanged;
  };

  it("reports a 0-row staff update as refused", async () => {
    mockResults = [{ data: [], error: null }];
    const onChanged = renderStaff();
    await click(screen.getByRole("button", { name: "Disable" }));
    expect(mockErrorToast).toHaveBeenCalledWith(expect.objectContaining({ description: REFUSED_UPDATE_MESSAGE }));
    expect(successToasts()).toHaveLength(0);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("treats a 0-row removal of a still-visible staff row as refused", async () => {
    mockResults = [
      { data: [], error: null },
      { data: { id: 11 }, error: null }
    ];
    const onChanged = renderStaff();
    await click(screen.getByRole("button", { name: "Remove Pat Proctor" }));
    expect(mockErrorToast).toHaveBeenCalledWith(expect.objectContaining({ description: REFUSED_DELETE_MESSAGE }));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("treats a 0-row removal of an already-gone staff row as removed", async () => {
    mockResults = [
      { data: [], error: null },
      { data: null, error: null }
    ];
    const onChanged = renderStaff();
    await click(screen.getByRole("button", { name: "Remove Pat Proctor" }));
    expect(mockErrorToast).not.toHaveBeenCalled();
    expect(mockCreateToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Staff member removed" }));
    expect(onChanged).toHaveBeenCalled();
  });
});
