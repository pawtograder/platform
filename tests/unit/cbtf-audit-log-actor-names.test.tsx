/**
 * The audit log starts with the server's actor names and asks `resolveCenterActorNames` for any
 * proctor a later page names that it does not know: after Load more and after a filter change.
 * Ids already known or already asked for are not sent again.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const mockResolve = jest.fn();
/** One page per query, in order. */
let mockPages: unknown[][] = [];

jest.mock("@/app/proctor/[center_id]/actions", () => ({
  resolveCenterActorNames: (...a: unknown[]) => mockResolve(...a)
}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn(), error: jest.fn() } }));
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: ReactNode }) => children
}));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "eq", "gte", "lt", "order", "range"]) chain[m] = () => chain;
      let result: Promise<unknown> | null = null;
      chain.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) => {
        result ??= Promise.resolve({ data: mockPages.shift() ?? [], error: null });
        return result.then(ok, err);
      };
      return chain;
    }
  })
}));

import { CenterAuditLog } from "@/components/proctor/CenterAuditLog";

const KNOWN = "00000000-0000-0000-0000-00000000000a";
const NEW_ON_PAGE_1 = "00000000-0000-0000-0000-00000000000b";
const NEW_ON_PAGE_2 = "00000000-0000-0000-0000-00000000000c";
const NEW_AFTER_FILTER = "00000000-0000-0000-0000-00000000000d";

let nextId = 1;
function row(actor: string, outcome = "success") {
  return {
    id: nextId++,
    testing_center_id: 3,
    actor_user_id: actor,
    action: "check_in",
    method: "card_tap",
    prairietest_reservation_id: "res",
    prairietest_session_id: null,
    course_short_name: "CS 3100",
    exam_name: "Exam",
    location_name: null,
    student_sis_user_id: null,
    student_uid: null,
    student_display_name: "Student",
    manual_verification_reason: null,
    actor_name_snapshot: null,
    proctor_note: null,
    assigned_seat: null,
    is_paper_exam: false,
    outcome,
    outcome_code: null,
    created_at: new Date().toISOString()
  };
}

/** A full page (100 rows) so Load more is offered. */
function fullPage(...actors: string[]) {
  return Array.from({ length: 100 }, (_, i) => row(actors[i % actors.length]));
}

beforeEach(() => {
  nextId = 1;
  mockResolve.mockReset();
  mockPages = [];
});

it("resolves unknown actors for the first page, Load more, and a filter change", async () => {
  mockPages = [
    fullPage(KNOWN, NEW_ON_PAGE_1),
    [row(NEW_ON_PAGE_2), row(NEW_ON_PAGE_1)],
    [row(NEW_AFTER_FILTER, "rejected")]
  ];
  mockResolve
    .mockResolvedValueOnce({ [NEW_ON_PAGE_1]: "Bea Proctor" })
    .mockResolvedValueOnce({ [NEW_ON_PAGE_2]: "Cal Proctor" })
    .mockResolvedValueOnce({ [NEW_AFTER_FILTER]: "Dee Proctor" });

  render(
    <ChakraProvider value={defaultSystem}>
      <CenterAuditLog
        centerId={3}
        centerName="WVH"
        timeZone="America/New_York"
        actorNames={{ [KNOWN]: "Al Known" }}
        fullHistory
      />
    </ChakraProvider>
  );

  // First page: only the id the server did not know.
  await waitFor(() => expect(mockResolve).toHaveBeenCalledTimes(1));
  expect(mockResolve).toHaveBeenNthCalledWith(1, 3, [NEW_ON_PAGE_1]);
  expect((await screen.findAllByText("Bea Proctor")).length).toBeGreaterThan(0);
  expect(screen.getAllByText("Al Known").length).toBeGreaterThan(0);

  // Load more: NEW_ON_PAGE_1 was already resolved, so only the new id is sent.
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  });
  await waitFor(() => expect(mockResolve).toHaveBeenCalledTimes(2));
  expect(mockResolve).toHaveBeenNthCalledWith(2, 3, [NEW_ON_PAGE_2]);
  expect(await screen.findByText("Cal Proctor")).toBeInTheDocument();

  // Filter change reloads from offset 0 and resolves its own unknown actor.
  await act(async () => {
    fireEvent.change(screen.getByRole("combobox", { name: "Outcome" }), { target: { value: "rejected" } });
  });
  await waitFor(() => expect(mockResolve).toHaveBeenCalledTimes(3));
  expect(mockResolve).toHaveBeenNthCalledWith(3, 3, [NEW_AFTER_FILTER]);
  expect(await screen.findByText("Dee Proctor")).toBeInTheDocument();
});

it("does not call the action when every actor is already known", async () => {
  mockPages = [[row(KNOWN)]];
  render(
    <ChakraProvider value={defaultSystem}>
      <CenterAuditLog
        centerId={3}
        centerName="WVH"
        timeZone="America/New_York"
        actorNames={{ [KNOWN]: "Al Known" }}
        fullHistory
      />
    </ChakraProvider>
  );
  expect(await screen.findByText("Al Known")).toBeInTheDocument();
  expect(mockResolve).not.toHaveBeenCalled();
});

it("prefers the name snapshot, shows 'Former proctor' for a deleted actor, and skips both in resolution", async () => {
  mockPages = [
    [
      { ...row(NEW_ON_PAGE_1), actor_name_snapshot: "Snap Shot" },
      { ...row(KNOWN), actor_user_id: null, actor_name_snapshot: null }
    ]
  ];
  render(
    <ChakraProvider value={defaultSystem}>
      <CenterAuditLog centerId={3} centerName="WVH" timeZone="America/New_York" actorNames={{}} fullHistory />
    </ChakraProvider>
  );
  expect(await screen.findByText("Snap Shot")).toBeInTheDocument();
  expect(screen.getByText("Former proctor")).toBeInTheDocument();
  expect(mockResolve).not.toHaveBeenCalled();
});

it("offers lookups in the Action filter, and tells a plain proctor about the 24-hour window", async () => {
  mockPages = [[]];
  const { rerender } = render(
    <ChakraProvider value={defaultSystem}>
      <CenterAuditLog centerId={3} centerName="WVH" timeZone="America/New_York" actorNames={{}} fullHistory={false} />
    </ChakraProvider>
  );
  const actionFilter = screen.getByRole("combobox", { name: "Action" });
  expect(Array.from((actionFilter as HTMLSelectElement).options).map((o) => o.value)).toEqual(
    expect.arrayContaining(["lookup_ok", "lookup_rejected"])
  );
  expect(screen.getByTestId("cbtf-audit-24h-notice")).toHaveTextContent(
    "Showing the last 24 hours of center activity (center admins can view full history)."
  );
  rerender(
    <ChakraProvider value={defaultSystem}>
      <CenterAuditLog centerId={3} centerName="WVH" timeZone="America/New_York" actorNames={{}} fullHistory />
    </ChakraProvider>
  );
  expect(screen.queryByTestId("cbtf-audit-24h-notice")).not.toBeInTheDocument();
});
