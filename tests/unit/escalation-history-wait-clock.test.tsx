/**
 * @jest-environment jsdom
 *
 * "Time waited in line" on the staff escalation history ticks once a minute while the ticket is
 * open, with no other change to the request (#1310), and stops ticking once the ticket leaves the
 * line or the component unmounts.
 */
import { act, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import type { HelpRequest } from "@/utils/supabase/DatabaseTypes";
import { EscalationHistory } from "@/components/help-queue/escalation-history";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 29, 15, 0, 0);
const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();

jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: () => ({ name: "Tara TA" })
}));

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  // Picked up at 10 and resolved at 15; the student escalated at 20.
  useWorkSessionsForRequest: () => [{ id: 1, ta_profile_id: "ta-1", started_at: at(10), ended_at: at(15) }],
  useEscalationsForRequest: () => [
    {
      id: 1,
      created_at: at(20),
      note: "Still failing test 3",
      source: "student",
      previous_assignee: "ta-1",
      escalated_by: null
    }
  ]
}));

function makeRequest(overrides: Partial<HelpRequest>): HelpRequest {
  return {
    id: 7,
    created_at: at(0),
    status: "open",
    resolved_at: null,
    escalation_count: 1,
    ...overrides
  } as HelpRequest;
}

function waited() {
  const label = screen.getByText("Time waited in line");
  return label.parentElement?.textContent?.replace("Time waited in line", "").trim();
}

function renderHistory(request: HelpRequest) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <EscalationHistory request={request} />
    </ChakraProvider>
  );
}

describe("EscalationHistory wait clock", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0 + 25 * MINUTE);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("ticks the total once a minute while the ticket is open", () => {
    renderHistory(makeRequest({ status: "open" }));
    // 10 min before the first pickup plus 5 min since the escalation.
    expect(waited()).toBe("15 min");

    act(() => {
      jest.advanceTimersByTime(MINUTE);
    });
    expect(waited()).toBe("16 min");

    act(() => {
      jest.advanceTimersByTime(3 * MINUTE);
    });
    expect(waited()).toBe("19 min");
  });

  it("does not run a clock when the ticket is not in line", () => {
    const setIntervalSpy = jest.spyOn(global, "setInterval");
    renderHistory(makeRequest({ status: "resolved", resolved_at: at(30) }));
    expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === MINUTE)).toBe(false);
    // The student resolved at 30 while waiting after the escalation: 10 + 10.
    expect(waited()).toBe("20 min");
    act(() => {
      jest.advanceTimersByTime(10 * MINUTE);
    });
    expect(waited()).toBe("20 min");
    setIntervalSpy.mockRestore();
  });

  it("clears the clock when the status leaves open", () => {
    const clearIntervalSpy = jest.spyOn(global, "clearInterval");
    const { rerender } = renderHistory(makeRequest({ status: "open" }));
    expect(jest.getTimerCount()).toBe(1);

    rerender(
      <ChakraProvider value={defaultSystem}>
        <EscalationHistory request={makeRequest({ status: "in_progress" })} />
      </ChakraProvider>
    );
    expect(clearIntervalSpy).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    clearIntervalSpy.mockRestore();
  });

  it("clears the clock on unmount", () => {
    const { unmount } = renderHistory(makeRequest({ status: "open" }));
    expect(jest.getTimerCount()).toBe(1);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});
