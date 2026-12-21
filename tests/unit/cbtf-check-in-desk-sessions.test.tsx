/**
 * The check-in desk scopes every async completion to the lookup it started from:
 *   - a check-in for Student A that completes after Student B's card is open refreshes Recent
 *     Check-Ins but leaves B's card alone (no banner, no cleared photo, no stale result);
 *   - changing the room clears the open card (and cancels an in-flight lookup), with a toast, so a
 *     lookup made for one room is never confirmable under another;
 *   - a superseded Recent Check-Ins response never overwrites a newer one;
 *   - a feed row from a proctor the page did not know gets its name from resolveCenterActorNames.
 * It also covers the desk UX around that: the persistent superseded check-in strip, the manual
 * lookup's up-front verification reason, Esc on a focused select, the "photo withheld" notice, and
 * the idle privacy clearing and feed lock.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type {
  ProctorCheckInResponse,
  ProctorLookupStudentResponse,
  ProctorReservationCandidate
} from "@/supabase/functions/_shared/FunctionTypes";

// --- mocks ---------------------------------------------------------------------------------------

const mockLookup = jest.fn();
const mockCheckIn = jest.fn();
const mockToast = jest.fn();
const mockFeed = jest.fn();
let mockOnScan: ((serial: string) => void) | null = null;

jest.mock("@/lib/edgeFunctions", () => ({
  proctorLookupStudent: (...a: unknown[]) => mockLookup(...a),
  proctorCheckIn: (...a: unknown[]) => mockCheckIn(...a),
  proctorUndoCheckIn: jest.fn()
}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: (...a: unknown[]) => mockToast(...a) } }));
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: ReactNode }) => children
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
const mockResolveNames = jest.fn();
jest.mock("@/app/proctor/[center_id]/actions", () => ({
  resolveCenterActorNames: (...a: unknown[]) => mockResolveNames(...a)
}));
jest.mock("@/hooks/useHidCardScanner", () => ({
  CBTF_SCAN_INPUT_ATTRIBUTE: "data-cbtf-scan-input",
  isTextEntryElement: () => false,
  useHidCardScanner: ({ onScan }: { onScan: (s: string) => void }) => {
    mockOnScan = onScan;
    return { status: "armed", isWithinScanGuard: () => false };
  }
}));
jest.mock("@/lib/RealtimeChannelManager", () => ({
  RealtimeChannelManager: {
    getInstance: () => ({
      subscribe: () => Promise.resolve(() => {}),
      subscribeToChannelLease: () => () => {}
    })
  }
}));
/** Each feed query resolves with whatever `mockFeed()` returns for it. */
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "gte", "order", "limit"]) chain[m] = () => chain;
      let result: Promise<unknown> | null = null;
      chain.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) => {
        result ??= Promise.resolve(mockFeed());
        return result.then(ok, err);
      };
      return chain;
    }
  })
}));

import { ProctorCheckInDesk } from "@/components/proctor/ProctorCheckInDesk";

// --- fixtures ------------------------------------------------------------------------------------

const CENTER = {
  id: 3,
  name: "WVH CBTF",
  time_zone: "America/New_York",
  photo_idle_clear_seconds: 120,
  prairietest_base_url: "https://us.prairietest.com",
  hid_config: null,
  locations_config: [
    { id: "loc_a", name: "Room A" },
    { id: "loc_b", name: "Room B" }
  ]
} as never;

function candidate(id: string, name: string): ProctorReservationCandidate {
  const start = new Date(Date.now() + 10 * 60_000).toISOString();
  const end = new Date(Date.now() + 70 * 60_000).toISOString();
  return {
    reservation: {
      id,
      session_start: start,
      session_end: end,
      status: "upcoming",
      user_uid: null,
      user_uin: null,
      course_short_name: "CS 3100",
      exam_name: `Exam for ${name}`,
      session_id: null,
      session_status: null,
      location_id: null,
      location_name: null,
      user_name: name,
      exam_uuid: null,
      is_paper_exam: false,
      checked_in_at: null,
      allowed_duration_minutes: null,
      time_extension_perc: null,
      seat: null,
      seat_group_name: null,
      accommodations: null,
      proctor_instructions: null,
      can_check_in: true,
      can_undo_check_in: true,
      prairietest_session_url: null
    },
    classification: "eligible_now",
    schedule_classification: "eligible_now",
    matched_on: "uin",
    identity_mismatch: false,
    is_late_arrival: false,
    minutes_until_start: 10,
    can_check_in: true,
    verification_token: `token-${id}`
  };
}

function lookupFor(first: string, nuid: string, reservationId: string): ProctorLookupStudentResponse {
  return {
    testing_center_id: 3,
    method: "card_tap",
    looked_up_at: new Date().toISOString(),
    location_id: null,
    card_fingerprint: "fp_0123456789ab",
    khoury_status: "found",
    khoury_unavailable: false,
    student: {
      nuid,
      email: `${first.toLowerCase()}@northeastern.edu`,
      first_name: first,
      last_name: "Student",
      preferred_name: null,
      display_name: `${first} Student`,
      card_status: "active",
      photo_data_url: "data:image/png;base64,iVBORw0KGgo=",
      photo_rejected: false
    },
    prairietest_status: "ok",
    prairietest_unavailable: false,
    photo_withheld_no_reservation: false,
    candidates: [candidate(reservationId, `${first} Student`)],
    recommended_reservation_id: reservationId,
    identity_mismatch: false,
    warnings: []
  };
}

const SUCCESS: ProctorCheckInResponse = {
  outcome: "success",
  event_id: 1,
  audit_logged: true,
  error_code: null,
  message: null,
  already_checked_in: false,
  reservation: {
    id: "res_a",
    status: "checked_in",
    session_id: null,
    checked_in_at: null,
    seat: "B-14",
    is_paper_exam: false,
    can_undo_check_in: true,
    accommodations: null,
    time_extension_perc: null,
    proctor_instructions: null,
    prairietest_session_url: null
  },
  warnings: [],
  prairietest_unavailable: false
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function renderDesk() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <ProctorCheckInDesk center={CENTER} initialEvents={[]} initialActorNames={{}} currentUserId="me" />
    </ChakraProvider>
  );
}

async function tap(serial: string) {
  await act(async () => {
    mockOnScan!(serial);
  });
}

beforeEach(() => {
  jest.useRealTimers();
  mockLookup.mockReset();
  mockCheckIn.mockReset();
  mockToast.mockReset();
  mockFeed.mockReset();
  mockFeed.mockImplementation(() => ({ data: [], error: null }));
  mockResolveNames.mockReset();
  mockResolveNames.mockResolvedValue({});
  mockOnScan = null;
});

// --- tests ---------------------------------------------------------------------------------------

describe("check-in completion is scoped to its own student", () => {
  it("a delayed check-in for Student A does not clobber Student B's open card", async () => {
    renderDesk();
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    expect(await screen.findByTestId("cbtf-student-name")).toHaveTextContent("Alice Student");

    const pending = deferred<ProctorCheckInResponse>();
    mockCheckIn.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByTestId("cbtf-confirm-check-in"));
    expect(mockCheckIn).toHaveBeenCalledTimes(1);
    expect(mockCheckIn.mock.calls[0][0]).toMatchObject({ reservation_id: "res_a", verification_token: "token-res_a" });
    expect(mockCheckIn.mock.calls[0][0]).not.toHaveProperty("student");

    // Student B taps while A's check-in is still in flight.
    mockLookup.mockResolvedValueOnce(lookupFor("Bob", "001234568", "res_b"));
    await tap("CARD-B");
    expect(await screen.findByTestId("cbtf-student-name")).toHaveTextContent("Bob Student");
    const feedCallsBefore = mockFeed.mock.calls.length;

    await act(async () => {
      pending.resolve(SUCCESS);
    });

    // B's card is untouched: still shown, no confirmation banner for A, confirm still usable.
    expect(screen.getByTestId("cbtf-student-name")).toHaveTextContent("Bob Student");
    expect(screen.getByTestId("cbtf-student-photo")).toBeInTheDocument();
    expect(screen.queryByTestId("cbtf-check-in-confirmation")).not.toBeInTheDocument();
    expect(screen.queryByTestId("cbtf-check-in-result")).not.toBeInTheDocument();
    expect(screen.getByTestId("cbtf-confirm-check-in")).not.toBeDisabled();
    // A's success is still reported, and the feed still refreshes.
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Checked in: Alice Student" }));
    await waitFor(() => expect(mockFeed.mock.calls.length).toBeGreaterThan(feedCallsBefore));
    // ...and A's seat stays on screen in a dismissible strip above B's card.
    const strip = screen.getByTestId("cbtf-superseded-check-in-banner");
    expect(strip).toHaveTextContent("Alice Student");
    expect(strip).toHaveTextContent("SEAT B-14");
    expect(strip).not.toHaveTextContent("PAPER EXAM");
    fireEvent.click(screen.getByTestId("cbtf-superseded-dismiss"));
    expect(screen.queryByTestId("cbtf-superseded-check-in-banner")).not.toBeInTheDocument();
  });

  it("the superseded strip flags a paper exam", async () => {
    renderDesk();
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    await screen.findByTestId("cbtf-student-name");
    const pending = deferred<ProctorCheckInResponse>();
    mockCheckIn.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByTestId("cbtf-confirm-check-in"));
    mockLookup.mockResolvedValueOnce(lookupFor("Bob", "001234568", "res_b"));
    await tap("CARD-B");
    await screen.findByText("Bob Student");
    await act(async () => {
      pending.resolve({ ...SUCCESS, reservation: { ...SUCCESS.reservation!, is_paper_exam: true } });
    });
    expect(screen.getByTestId("cbtf-superseded-check-in-banner")).toHaveTextContent("PAPER EXAM");
  });

  it("a check-in for the student on screen shows the confirmation and clears the card", async () => {
    renderDesk();
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    await screen.findByTestId("cbtf-student-name");
    mockCheckIn.mockResolvedValueOnce(SUCCESS);
    await act(async () => {
      fireEvent.click(screen.getByTestId("cbtf-confirm-check-in"));
    });
    expect(await screen.findByTestId("cbtf-check-in-confirmation")).toHaveTextContent("Alice Student");
    expect(screen.queryByTestId("cbtf-student-photo")).not.toBeInTheDocument();
  });

  it("a stale failure is toasted without writing into the new card", async () => {
    renderDesk();
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    await screen.findByTestId("cbtf-student-name");
    const pending = deferred<ProctorCheckInResponse>();
    mockCheckIn.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByTestId("cbtf-confirm-check-in"));
    mockLookup.mockResolvedValueOnce(lookupFor("Bob", "001234568", "res_b"));
    await tap("CARD-B");
    await screen.findByText("Bob Student");
    await act(async () => {
      pending.resolve({ ...SUCCESS, outcome: "error", message: "PrairieTest request timed out", reservation: null });
    });
    expect(screen.queryByTestId("cbtf-check-in-result")).not.toBeInTheDocument();
    expect(screen.getByTestId("cbtf-student-name")).toHaveTextContent("Bob Student");
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Check-in for Alice Student did not complete", type: "warning" })
    );
  });
});

describe("changing the room", () => {
  const roomSelect = () => screen.getByRole("combobox", { name: "Room" });

  it("clears the open card and says why", async () => {
    renderDesk();
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    await screen.findByTestId("cbtf-student-photo");
    fireEvent.change(roomSelect(), { target: { value: "loc_b" } });
    expect(screen.queryByTestId("cbtf-verification-card")).not.toBeInTheDocument();
    expect(screen.queryByTestId("cbtf-student-photo")).not.toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Room changed — please re-tap card or re-run lookup for the selected room.",
        type: "info"
      })
    );
    // The next tap is looked up for the new room.
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    expect(mockLookup.mock.calls[1][0]).toMatchObject({ location_id: "loc_b" });
  });

  it("cancels an in-flight lookup made for the previous room", async () => {
    renderDesk();
    const pending = deferred<ProctorLookupStudentResponse>();
    mockLookup.mockReturnValueOnce(pending.promise);
    await tap("CARD-A");
    expect(screen.getByTestId("cbtf-lookup-loading")).toBeInTheDocument();
    fireEvent.change(roomSelect(), { target: { value: "loc_a" } });
    await act(async () => {
      pending.resolve(lookupFor("Alice", "001234567", "res_a"));
    });
    expect(screen.queryByTestId("cbtf-verification-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("cbtf-idle")).toBeInTheDocument();
  });

  it("does not toast when nothing was open", () => {
    renderDesk();
    fireEvent.change(roomSelect(), { target: { value: "loc_a" } });
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: "info" }));
  });
});

describe("Recent Check-Ins refreshes", () => {
  const row = (id: number, name: string, actor = "me") => ({
    id,
    testing_center_id: 3,
    actor_user_id: actor,
    action: "check_in",
    method: "card_tap",
    prairietest_reservation_id: `res_${id}`,
    prairietest_session_id: null,
    course_short_name: "CS 3100",
    exam_name: "Exam",
    location_name: null,
    student_sis_user_id: null,
    student_uid: null,
    student_display_name: name,
    manual_verification_reason: null,
    actor_name_snapshot: null,
    proctor_note: null,
    assigned_seat: null,
    is_paper_exam: false,
    outcome: "success",
    outcome_code: null,
    created_at: new Date().toISOString()
  });

  it("drop a superseded response that arrives last", async () => {
    renderDesk();
    const slow = deferred<unknown>();
    const fast = { data: [row(2, "Newer Result")], error: null };
    mockFeed.mockReset();
    mockFeed.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast);
    const refresh = screen.getByRole("button", { name: "Refresh recent check-ins" });
    await act(async () => {
      fireEvent.click(refresh);
      fireEvent.click(refresh);
    });
    expect(await screen.findByText("Newer Result")).toBeInTheDocument();
    await act(async () => {
      slow.resolve({ data: [row(1, "Stale Result")], error: null });
    });
    expect(screen.getByText("Newer Result")).toBeInTheDocument();
    expect(screen.queryByText("Stale Result")).not.toBeInTheDocument();
  });

  it("resolve a proctor the page did not know, without asking again", async () => {
    const newcomer = "00000000-0000-0000-0000-0000000000ee";
    mockResolveNames.mockResolvedValueOnce({ [newcomer]: "Nia Newcomer" });
    renderDesk();
    mockFeed.mockReset();
    mockFeed.mockImplementation(() => ({ data: [row(5, "Some Student", newcomer)], error: null }));
    const refresh = screen.getByRole("button", { name: "Refresh recent check-ins" });
    await act(async () => {
      fireEvent.click(refresh);
    });
    expect(await screen.findByText(/Nia Newcomer/)).toBeInTheDocument();
    expect(mockResolveNames).toHaveBeenCalledWith(3, [newcomer]);
    await act(async () => {
      fireEvent.click(refresh);
    });
    expect(mockResolveNames).toHaveBeenCalledTimes(1);
  });
});

describe("manual lookup", () => {
  function manualLookupFor(first: string, nuid: string, reservationId: string): ProctorLookupStudentResponse {
    const base = lookupFor(first, nuid, reservationId);
    return { ...base, method: "manual_nuid", card_fingerprint: null };
  }

  it("needs the verification reason before Look up, and carries it into the check-in", async () => {
    renderDesk();
    fireEvent.click(screen.getByTestId("cbtf-manual-toggle"));
    fireEvent.change(screen.getByTestId("cbtf-manual-input"), { target: { value: "001234567" } });
    const lookUp = screen.getByRole("button", { name: "Look up" });
    expect(lookUp).toBeDisabled();

    fireEvent.change(screen.getByTestId("cbtf-manual-reason"), { target: { value: "gov_photo_id" } });
    expect(lookUp).not.toBeDisabled();
    mockLookup.mockResolvedValueOnce(manualLookupFor("Alice", "001234567", "res_a"));
    await act(async () => {
      fireEvent.click(lookUp);
    });
    expect(mockLookup.mock.calls[0][0]).toMatchObject({
      method: "manual_nuid",
      nuid: "001234567",
      manual_verification_reason: "gov_photo_id"
    });

    expect(await screen.findByTestId("cbtf-manual-reason-badge")).toHaveTextContent("Government photo ID");
    mockCheckIn.mockResolvedValueOnce(SUCCESS);
    await act(async () => {
      fireEvent.click(screen.getByTestId("cbtf-confirm-check-in"));
    });
    expect(mockCheckIn.mock.calls[0][0]).toMatchObject({
      method: "manual_nuid",
      manual_verification_reason: "gov_photo_id"
    });
  });
});

describe("verification card notices", () => {
  it("says the photo was withheld when the student has no exam here today", async () => {
    renderDesk();
    const base = lookupFor("Alice", "001234567", "res_a");
    mockLookup.mockResolvedValueOnce({
      ...base,
      student: { ...base.student!, photo_data_url: null },
      candidates: [],
      recommended_reservation_id: null,
      photo_withheld_no_reservation: true
    });
    await tap("CARD-A");
    expect(await screen.findByTestId("cbtf-photo-withheld")).toHaveTextContent(
      "Photo withheld — no exam scheduled at this center today."
    );
    expect(screen.queryByTestId("cbtf-no-photo")).not.toBeInTheDocument();
    expect(screen.queryByTestId("cbtf-student-photo")).not.toBeInTheDocument();
  });
});

describe("Escape", () => {
  it("on a focused select blurs it without clearing an error card", async () => {
    renderDesk();
    mockLookup.mockRejectedValueOnce(new Error("boom"));
    await tap("CARD-A");
    await screen.findByTestId("cbtf-lookup-error");
    const room = screen.getByRole("combobox", { name: "Room" });
    room.focus();
    fireEvent.keyDown(room, { key: "Escape" });
    expect(screen.getByTestId("cbtf-lookup-error")).toBeInTheDocument();
    expect(document.activeElement).not.toBe(room);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("cbtf-lookup-error")).not.toBeInTheDocument();
  });
});

describe("idle privacy", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("clears the confirmation banner after photo_idle_clear_seconds", async () => {
    jest.useFakeTimers();
    renderDesk();
    mockLookup.mockResolvedValueOnce(lookupFor("Alice", "001234567", "res_a"));
    await tap("CARD-A");
    await screen.findByTestId("cbtf-student-name");
    mockCheckIn.mockResolvedValueOnce(SUCCESS);
    await act(async () => {
      fireEvent.click(screen.getByTestId("cbtf-confirm-check-in"));
    });
    await screen.findByTestId("cbtf-check-in-confirmation");
    await act(async () => {
      jest.advanceTimersByTime(119_000);
    });
    expect(screen.getByTestId("cbtf-check-in-confirmation")).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    expect(screen.queryByTestId("cbtf-check-in-confirmation")).not.toBeInTheDocument();
  });

  it("masks Recent Check-Ins after five idle minutes, and Lock Screen / Unlock toggle it", async () => {
    jest.useFakeTimers();
    renderDesk();
    expect(screen.queryByTestId("cbtf-feed-locked")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("cbtf-feed-lock-toggle"));
    expect(screen.getByTestId("cbtf-feed-locked")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("cbtf-feed-lock-toggle"));
    expect(screen.queryByTestId("cbtf-feed-locked")).not.toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(4 * 60_000);
    });
    expect(screen.queryByTestId("cbtf-feed-locked")).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(61_000 + 1_000);
    });
    expect(screen.getByTestId("cbtf-feed-locked")).toBeInTheDocument();
    // Activity alone does not reveal it; only Unlock does.
    fireEvent.keyDown(document.body, { key: "a" });
    expect(screen.getByTestId("cbtf-feed-locked")).toBeInTheDocument();
  });
});
