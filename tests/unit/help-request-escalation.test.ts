/**
 * @jest-environment node
 */

/**
 * Queue-order and check-in rules for office hours escalation (docs/prd-oh-escalation.md).
 *
 * The comparator drives four separate views (student position, sidebar, staff working view,
 * staff request list). If it is wrong, an escalated student silently loses their place again,
 * which is the problem this feature exists to fix.
 */

import {
  CHECK_IN_ALREADY_ANSWERED_HINT,
  CHECK_IN_EXPIRED_HINT,
  checkInErrorMessage,
  SOLO_REOPEN_CONFLICT_MESSAGE,
  compareHelpRequestQueueOrder,
  escalationBadgeLabel,
  formatWaitDuration,
  getWaitingQueuePosition,
  getWaitingQueuePositionsById,
  isCheckInNoLongerPendingError,
  isCheckInPending,
  isValidEscalationNote,
  latestEscalationNoteByRequest,
  parseOfficeHoursRequestPageId,
  totalQueueWaitMs,
  ESCALATION_NOTE_MAX_LENGTH
} from "../../lib/helpRequestEscalation";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 9, 29, 18, 0, 0);
const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();

describe("compareHelpRequestQueueOrder", () => {
  const normalOld = { id: 1, escalation_count: 0, created_at: at(0) };
  const normalNew = { id: 2, escalation_count: 0, created_at: at(10) };
  const escalatedNew = { id: 3, escalation_count: 1, created_at: at(20) };
  const escalatedOld = { id: 4, escalation_count: 2, created_at: at(5) };

  it("puts escalated tickets ahead of older normal tickets", () => {
    expect([normalOld, escalatedNew].sort(compareHelpRequestQueueOrder).map((r) => r.id)).toEqual([3, 1]);
  });

  it("orders escalated tickets by original creation time, not escalation count", () => {
    const sorted = [normalNew, escalatedNew, normalOld, escalatedOld].sort(compareHelpRequestQueueOrder);
    expect(sorted.map((r) => r.id)).toEqual([4, 3, 1, 2]);
  });

  it("keeps normal tickets oldest first", () => {
    expect([normalNew, normalOld].sort(compareHelpRequestQueueOrder).map((r) => r.id)).toEqual([1, 2]);
  });
});

describe("getWaitingQueuePosition", () => {
  const queueRequests = [
    { id: 44, help_queue: 157, status: "in_progress", escalation_count: 4, created_at: at(0) },
    { id: 47, help_queue: 157, status: "in_progress", escalation_count: 0, created_at: at(5) },
    { id: 50, help_queue: 157, status: "in_progress", escalation_count: 0, created_at: at(10) },
    { id: 51, help_queue: 157, status: "open", escalation_count: 0, created_at: at(15) },
    { id: 52, help_queue: 157, status: "open", escalation_count: 1, created_at: at(20) },
    { id: 99, help_queue: 158, status: "open", escalation_count: 0, created_at: at(1) }
  ];

  it("ignores in_progress requests and orders waiting requests by escalation then created_at", () => {
    // Escalated #52 is first waiting (position 1); normal #51 is position 2; in_progress #44/#47/#50 aren't counted.
    expect(getWaitingQueuePosition(queueRequests[4], queueRequests)).toBe(1);
    expect(getWaitingQueuePosition(queueRequests[3], queueRequests)).toBe(2);
  });

  it("matches the turn alert when only one visible open request remains (G-1)", () => {
    const visibleOnly = queueRequests.filter((r) => r.id !== 52);
    expect(getWaitingQueuePosition(queueRequests[3], visibleOnly)).toBe(1);
  });

  it("returns 0 for in_progress, resolved, missing, or null requests", () => {
    expect(getWaitingQueuePosition(queueRequests[0], queueRequests)).toBe(0);
    expect(getWaitingQueuePosition({ id: 51, help_queue: 157, status: "resolved" }, queueRequests)).toBe(0);
    expect(getWaitingQueuePosition({ id: 999, help_queue: 157, status: "open" }, queueRequests)).toBe(0);
    expect(getWaitingQueuePosition(null, queueRequests)).toBe(0);
  });

  it("ignores requests in other queues", () => {
    expect(getWaitingQueuePosition(queueRequests[5], queueRequests)).toBe(1);
  });

  it("computes positions for all queues in a single pass via getWaitingQueuePositionsById", () => {
    const positions = getWaitingQueuePositionsById(queueRequests);
    expect(positions.get(52)).toBe(1);
    expect(positions.get(51)).toBe(2);
    expect(positions.get(99)).toBe(1);
    expect(positions.get(44)).toBeUndefined();
    expect(positions.get(47)).toBeUndefined();
    expect(positions.get(50)).toBeUndefined();
  });
});

describe("parseOfficeHoursRequestPageId", () => {
  it("extracts request id on the dedicated student request detail route", () => {
    expect(parseOfficeHoursRequestPageId("/course/157/office-hours/157/44")).toBe(44);
    expect(parseOfficeHoursRequestPageId("/course/157/office-hours/157/44/")).toBe(44);
  });

  it.each([
    "/course/157",
    "/course/157/discussion",
    "/course/157/office-hours",
    "/course/157/office-hours/157",
    "/course/157/office-hours/157/new",
    "/course/157/office-hours/157/closed",
    "/course/157/office-hours/request/44",
    "/course/157/manage/office-hours/request/44",
    null,
    undefined
  ])("returns null for non-detail route %s", (pathname) => {
    expect(parseOfficeHoursRequestPageId(pathname)).toBeNull();
  });
});

describe("isCheckInPending", () => {
  const now = T0;
  it("is true for a resolved ticket inside its window", () => {
    expect(isCheckInPending({ status: "resolved", check_in_expires_at: at(5) }, now)).toBe(true);
  });
  it.each([
    ["window passed", { status: "resolved", check_in_expires_at: at(-1) }],
    ["no window (student resolved it)", { status: "resolved", check_in_expires_at: null }],
    ["ended by staff", { status: "closed", check_in_expires_at: null }],
    ["still open", { status: "open", check_in_expires_at: at(5) }]
  ])("is false when %s", (_label, request) => {
    expect(isCheckInPending(request, now)).toBe(false);
  });
});

describe("totalQueueWaitMs", () => {
  it("counts the wait before the first pickup", () => {
    expect(totalQueueWaitMs({ created_at: at(0), status: "in_progress" }, [{ started_at: at(12) }], [], T0)).toBe(
      12 * MINUTE
    );
  });

  it("sums waits across escalations and pickups", () => {
    const sessions = [{ started_at: at(10) }, { started_at: at(25) }];
    const escalations = [{ created_at: at(20) }];
    expect(totalQueueWaitMs({ created_at: at(0), status: "in_progress" }, sessions, escalations, T0)).toBe(15 * MINUTE);
  });

  it("includes the current wait for an escalated ticket still in line", () => {
    const sessions = [{ started_at: at(10) }];
    const escalations = [{ created_at: at(20) }];
    expect(totalQueueWaitMs({ created_at: at(0), status: "open" }, sessions, escalations, T0 + 26 * MINUTE)).toBe(
      16 * MINUTE
    );
  });

  it("counts the wait after Stop helping put the ticket back in line", () => {
    // Picked up 10-14, Stop helping, picked up again at 20, escalated at 25, picked up at 31.
    const sessions = [
      { started_at: at(10), ended_at: at(14) },
      { started_at: at(20), ended_at: at(25) },
      { started_at: at(31), ended_at: null }
    ];
    const escalations = [{ created_at: at(25) }];
    expect(totalQueueWaitMs({ created_at: at(0), status: "in_progress" }, sessions, escalations, T0)).toBe(
      (10 + 6 + 6) * MINUTE
    );
  });

  it("counts a current wait that began with Stop helping", () => {
    const sessions = [{ started_at: at(10), ended_at: at(14) }];
    expect(totalQueueWaitMs({ created_at: at(0), status: "open" }, sessions, [], T0 + 20 * MINUTE)).toBe(
      (10 + 6) * MINUTE
    );
  });

  it("does not count time after a Resolve that nobody escalated", () => {
    const sessions = [{ started_at: at(10), ended_at: at(14) }];
    expect(totalQueueWaitMs({ created_at: at(0), status: "resolved" }, sessions, [], T0 + 60 * MINUTE)).toBe(
      10 * MINUTE
    );
  });

  it("does not count the check-in window between Resolve and a student escalation", () => {
    // Picked up at 10, resolved at 20, student escalated at 28, picked up again at 30.
    const sessions = [
      { started_at: at(10), ended_at: at(20) },
      { started_at: at(30), ended_at: null }
    ];
    const escalations = [{ created_at: at(28) }];
    expect(totalQueueWaitMs({ created_at: at(0), status: "in_progress" }, sessions, escalations, T0)).toBe(12 * MINUTE);
  });

  describe("a trailing wait with no pickup (#1310)", () => {
    // Created at 0, picked up at 10 and resolved at 15, student escalated at 20.
    const sessions = [{ started_at: at(10), ended_at: at(15) }];
    const escalations = [{ created_at: at(20) }];

    it("ends at resolved_at when the student resolves while waiting after an escalation", () => {
      const request = { created_at: at(0), status: "resolved", resolved_at: at(30) };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 90 * MINUTE)).toBe(20 * MINUTE);
    });

    it("ends at resolved_at when staff close the ticket while it waits", () => {
      const request = { created_at: at(0), status: "closed", resolved_at: at(26) };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 90 * MINUTE)).toBe(16 * MINUTE);
    });

    it("does not depend on now once the ticket is resolved", () => {
      const request = { created_at: at(0), status: "resolved", resolved_at: at(30) };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 31 * MINUTE)).toBe(
        totalQueueWaitMs(request, sessions, escalations, T0 + 600 * MINUTE)
      );
    });

    it("ends a never-picked-up ticket's only wait at resolved_at", () => {
      const request = { created_at: at(0), status: "resolved", resolved_at: at(7) };
      expect(totalQueueWaitMs(request, [], [], T0 + 60 * MINUTE)).toBe(7 * MINUTE);
    });

    it("keeps the old total when resolved_at is missing", () => {
      const request = { created_at: at(0), status: "resolved", resolved_at: null };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 60 * MINUTE)).toBe(10 * MINUTE);
    });

    it("ignores a resolved_at older than the trailing wait", () => {
      const request = { created_at: at(0), status: "resolved", resolved_at: at(15) };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 60 * MINUTE)).toBe(10 * MINUTE);
    });

    it("runs to now while the ticket is open, and ignores a stale resolved_at", () => {
      const request = { created_at: at(0), status: "open", resolved_at: at(15) };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 24 * MINUTE)).toBe(14 * MINUTE);
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 25 * MINUTE)).toBe(15 * MINUTE);
    });

    it("does not count a trailing wait while the ticket is in progress", () => {
      const request = { created_at: at(0), status: "in_progress", resolved_at: null };
      expect(totalQueueWaitMs(request, sessions, escalations, T0 + 60 * MINUTE)).toBe(10 * MINUTE);
    });
  });

  describe("a Stop helping followed by a resolution", () => {
    // Created at 0, picked up at 20.
    it("counts the wait from Stop helping to resolved_at", () => {
      // Stop helping at 25, resolved at 35 with nobody picking it up again.
      const sessions = [{ started_at: at(20), ended_at: at(25) }];
      for (const status of ["resolved", "closed"]) {
        const request = { created_at: at(0), status, resolved_at: at(35) };
        expect(totalQueueWaitMs(request, sessions, [], T0 + 90 * MINUTE)).toBe(30 * MINUTE);
      }
    });

    it("adds no wait when the session ended by resolving the ticket", () => {
      // Resolved while helping at 25: the trigger ends the session at resolved_at.
      const sessions = [{ started_at: at(20), ended_at: at(25) }];
      const request = { created_at: at(0), status: "resolved", resolved_at: at(25) };
      expect(totalQueueWaitMs(request, sessions, [], T0 + 90 * MINUTE)).toBe(20 * MINUTE);
    });

    it("adds no wait when the session ended after resolved_at", () => {
      const sessions = [{ started_at: at(20), ended_at: at(26) }];
      const request = { created_at: at(0), status: "resolved", resolved_at: at(25) };
      expect(totalQueueWaitMs(request, sessions, [], T0 + 90 * MINUTE)).toBe(20 * MINUTE);
    });
  });

  it("sums several sessions and escalations, ending the last wait at resolved_at", () => {
    // Wait 0-5, help 5-9 (Stop helping), wait 9-12, help 12-20 (Resolve), escalated 22,
    // help 25-30 (Resolve), escalated 33, student resolved at 40 with nobody picking it up.
    const sessions = [
      { started_at: at(5), ended_at: at(9) },
      { started_at: at(12), ended_at: at(20) },
      { started_at: at(25), ended_at: at(30) }
    ];
    const escalations = [{ created_at: at(22) }, { created_at: at(33) }];
    const request = { created_at: at(0), status: "resolved", resolved_at: at(40) };
    expect(totalQueueWaitMs(request, sessions, escalations, T0 + 120 * MINUTE)).toBe((5 + 3 + 3 + 7) * MINUTE);
  });
});

describe("notes and labels", () => {
  it.each([
    ["empty", "", false],
    ["whitespace", "   ", false],
    ["at the limit", "a".repeat(ESCALATION_NOTE_MAX_LENGTH), true],
    ["over the limit", "a".repeat(ESCALATION_NOTE_MAX_LENGTH + 1), false]
  ])("validates a note (%s)", (_label, note, valid) => {
    expect(isValidEscalationNote(note)).toBe(valid);
  });

  it("labels repeat escalations with a count", () => {
    expect(escalationBadgeLabel(0)).toBeNull();
    expect(escalationBadgeLabel(1)).toBe("Escalated");
    expect(escalationBadgeLabel(3)).toBe("Escalated ×3");
  });

  it("picks the most recent note per request", () => {
    const notes = latestEscalationNoteByRequest([
      { help_request_id: 7, note: "second", created_at: at(5) },
      { help_request_id: 7, note: "first", created_at: at(1) },
      { help_request_id: 8, note: "only", created_at: at(2) }
    ]);
    expect(notes.get(7)).toBe("second");
    expect(notes.get(8)).toBe("only");
  });

  it("formats wait durations", () => {
    expect(formatWaitDuration(18 * MINUTE)).toBe("18 min");
    expect(formatWaitDuration(65 * MINUTE)).toBe("1 hr 5 min");
  });
});

describe("checkInErrorMessage", () => {
  const conflict = {
    code: "23505",
    message: "you already have a public solo help request in this queue (#42); finish it before reopening this one",
    details: "42",
    hint: "help_request_solo_reopen_conflict"
  };

  it("names the blocking request instead of saying to refresh", () => {
    const message = checkInErrorMessage(conflict);
    expect(message).toBe(
      "Your Request #42 is still open in this queue. Finish or close it first, then answer this check-in again."
    );
    expect(message).not.toMatch(/refresh/i);
  });

  it("falls back to general conflict copy when the id is missing or malformed", () => {
    expect(checkInErrorMessage({ ...conflict, details: null })).toBe(SOLO_REOPEN_CONFLICT_MESSAGE);
    expect(checkInErrorMessage({ ...conflict, details: "42; drop" })).toBe(SOLO_REOPEN_CONFLICT_MESSAGE);
    expect(SOLO_REOPEN_CONFLICT_MESSAGE).not.toMatch(/refresh/i);
  });

  it("keeps the generic copy for any other 23505", () => {
    expect(
      checkInErrorMessage({ code: "23505", message: "duplicate key value violates unique constraint", hint: null })
    ).toBe("This was already saved or conflicts with existing data. Refresh the page and try again.");
  });

  it("returns friendly copy for already-answered and expired check-in races (G-5)", () => {
    const groupRace = {
      code: "22023",
      message: "this check-in has already been answered",
      hint: CHECK_IN_ALREADY_ANSWERED_HINT,
      details: "group"
    };
    expect(isCheckInNoLongerPendingError(groupRace)).toBe(true);
    expect(checkInErrorMessage(groupRace)).toBe("A group member already answered this check-in.");

    const soloAlready = {
      code: "22023",
      message: "this check-in has already been answered",
      hint: CHECK_IN_ALREADY_ANSWERED_HINT,
      details: "solo"
    };
    expect(isCheckInNoLongerPendingError(soloAlready)).toBe(true);
    expect(checkInErrorMessage(soloAlready)).toBe("This check-in was already answered.");

    const staffClosed = {
      code: "22023",
      message: "this check-in has already been answered",
      hint: CHECK_IN_ALREADY_ANSWERED_HINT,
      details: "closed"
    };
    expect(isCheckInNoLongerPendingError(staffClosed)).toBe(true);
    expect(checkInErrorMessage(staffClosed)).toBe("Course staff already closed this request.");

    const expired = {
      code: "22023",
      message: "this check-in window has expired",
      hint: CHECK_IN_EXPIRED_HINT
    };
    expect(isCheckInNoLongerPendingError(expired)).toBe(true);
    expect(checkInErrorMessage(expired)).toBe("This check-in window has expired, so your request stays resolved.");
  });

  it("uses neutral copy for legacy 22023 already-answered messages without a hint", () => {
    const legacy = { code: "22023", message: "this help request is no longer waiting for a check-in" };
    expect(isCheckInNoLongerPendingError(legacy)).toBe(true);
    expect(checkInErrorMessage(legacy)).toBe("This check-in was already answered or has expired.");
  });

  it("passes other errors through the shared mapper", () => {
    const noteError = { code: "22023", message: "an escalation note of 1 to 500 characters is required" };
    expect(isCheckInNoLongerPendingError(noteError)).toBe(false);
    expect(checkInErrorMessage(noteError)).toBe("an escalation note of 1 to 500 characters is required");
  });
});
