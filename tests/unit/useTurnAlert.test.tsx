/**
 * @jest-environment jsdom
 *
 * The student turn alert: the tab title gets a marker and a browser notification is sent when a
 * TA picks up the request or the student becomes next in line, but only while the tab is hidden,
 * only when the course has the feature on, and never on the first render.
 */
import { renderHook } from "@testing-library/react";
import { useCourseTurnAlerts, useTurnAlert } from "@/hooks/useTurnAlert";
import { getNotificationManager } from "@/lib/notifications/NotificationManager";

type Notes = { title: string; body?: string }[];

// The subject the hook uses to tell one student's request from another.
const REQUEST_A = "student-1:101";
const REQUEST_B = "student-1:102";

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible")
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("useTurnAlert", () => {
  let notes: Notes;
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    notes = [];
    // Start from a clean manager, so no flash timer or saved title from an earlier test leaks in.
    getNotificationManager().clearNotifications();
    document.title = "Office Hours";
    setHidden(true);
    jest.spyOn(document, "hasFocus").mockReturnValue(true);
    class FakeNotification {
      constructor(title: string, opts?: { body?: string }) {
        notes.push({ title, body: opts?.body });
      }
      static get permission() {
        return "granted";
      }
      static requestPermission() {
        return Promise.resolve("granted");
      }
    }
    (globalThis as unknown as { Notification: unknown }).Notification = FakeNotification;
  });

  afterEach(() => {
    // The shared manager keeps a title-flash timer between alerts; stop it so it can't rewrite the title.
    getNotificationManager().clearNotifications();
    (globalThis as unknown as { Notification: unknown }).Notification = originalNotification;
    setHidden(false);
    jest.restoreAllMocks();
    document.title = "";
  });

  it("does not alert on the first render, even if the request is already picked up", () => {
    renderHook(() =>
      useTurnAlert({ subject: REQUEST_A, status: "in_progress", assignee: "ta-1", position: 0, enabled: true })
    );
    expect(notes).toEqual([]);
    expect(document.title).toBe("Office Hours");
  });

  it("alerts when a TA picks up the request while the tab is hidden", () => {
    const { rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, enabled: true }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0 });
    expect(notes).toEqual([{ title: "Office hours", body: "A TA picked up your request." }]);
    expect(document.title.startsWith("(!)")).toBe(true);
  });

  it("alerts when the student becomes next in line", () => {
    const { rerender } = renderHook(
      (p: { status: string; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, assignee: null, enabled: true }),
      { initialProps: { status: "open", position: 2 } }
    );
    rerender({ status: "open", position: 1 });
    expect(notes).toEqual([{ title: "Office hours", body: "You're next in line." }]);
  });

  it("shows an in-page message, and no notification, while the page is visible and focused", () => {
    setHidden(false);
    // Earlier tests can leave a title marker behind; this test checks the in-page message, not the title.
    document.title = "Office Hours";
    const { result, rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, enabled: true }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0 });
    expect(notes).toEqual([]);
    expect(document.title).toBe("Office Hours");
    expect(result.current).toBe("A TA picked up your request.");
  });

  it("sends a notification when the page is visible but not focused", () => {
    setHidden(false);
    jest.spyOn(document, "hasFocus").mockReturnValue(false);
    const { rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, enabled: true }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0 });
    expect(notes).toEqual([{ title: "Office hours", body: "A TA picked up your request." }]);
    expect(document.title.startsWith("(!)")).toBe(true);
  });

  it("does nothing when the course has the feature off", () => {
    const { rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, enabled: false }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0 });
    expect(notes).toEqual([]);
    expect(document.title).toBe("Office Hours");
  });

  it("alerts for a pickup that happened while the membership check was still pending", () => {
    // enabled is false until the page knows the viewer is on the request. A TA picking it up in
    // that window used to look like the state the page started in, and nothing fired.
    const { rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number; enabled: boolean }) =>
        useTurnAlert({ ...p, subject: REQUEST_A }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2, enabled: false } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0, enabled: false });
    expect(notes).toEqual([]);

    rerender({ status: "in_progress", assignee: "ta-1", position: 0, enabled: true });
    expect(notes).toEqual([{ title: "Office hours", body: "A TA picked up your request." }]);
  });

  it("stays quiet for a request that was already picked up before the membership check finished", () => {
    const { rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number; enabled: boolean }) =>
        useTurnAlert({ ...p, subject: REQUEST_A }),
      { initialProps: { status: "in_progress", assignee: "ta-1" as string | null, position: 0, enabled: false } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0, enabled: true });
    expect(notes).toEqual([]);
    expect(document.title).toBe("Office Hours");
  });

  it("does not treat a different request's state as this one's history", () => {
    // The help drawer moves between requests without remounting the page, so the hook keeps
    // running. Request A's "open" must not be compared against request B's "in_progress".
    const { rerender } = renderHook(
      (p: { subject: string; status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, enabled: true }),
      { initialProps: { subject: REQUEST_A, status: "open", assignee: null as string | null, position: 2 } }
    );
    rerender({ subject: REQUEST_B, status: "in_progress", assignee: "ta-1", position: 0 });
    expect(notes).toEqual([]);
    expect(document.title).toBe("Office Hours");

    // The new request is now the one being tracked, so its own pickup still alerts.
    rerender({ subject: REQUEST_B, status: "open", assignee: null, position: 2 });
    rerender({ subject: REQUEST_B, status: "in_progress", assignee: "ta-2", position: 0 });
    expect(notes).toEqual([{ title: "Office hours", body: "A TA picked up your request." }]);
  });

  it("restores the title when the student comes back to the tab", () => {
    const { rerender } = renderHook(
      (p: { status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, enabled: true }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
    );
    rerender({ status: "in_progress", assignee: "ta-1", position: 0 });
    expect(document.title.startsWith("(!)")).toBe(true);
    setHidden(false);
    expect(document.title).toBe("Office Hours");
  });
});

describe("useCourseTurnAlerts", () => {
  let notes: Notes;
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    notes = [];
    getNotificationManager().clearNotifications();
    document.title = "Discussion";
    setHidden(true);
    jest.spyOn(document, "hasFocus").mockReturnValue(true);
    class FakeNotification {
      constructor(title: string, opts?: { body?: string }) {
        notes.push({ title, body: opts?.body });
      }
      static get permission() {
        return "granted";
      }
      static requestPermission() {
        return Promise.resolve("granted");
      }
    }
    (globalThis as unknown as { Notification: unknown }).Notification = FakeNotification;
  });

  afterEach(() => {
    getNotificationManager().clearNotifications();
    (globalThis as unknown as { Notification: unknown }).Notification = originalNotification;
    setHidden(false);
    jest.restoreAllMocks();
    document.title = "";
  });

  it("alerts on another course page when the student becomes next in line or is picked up", () => {
    const { rerender } = renderHook(
      (p: {
        requests: { id: number; status: string; assignee: string | null; position: number }[];
        suppressedRequestId?: number | null;
      }) => useCourseTurnAlerts({ ...p, enabled: true }),
      { initialProps: { requests: [{ id: 44, status: "open", assignee: null as string | null, position: 2 }] } }
    );
    expect(notes).toEqual([]);

    rerender({ requests: [{ id: 44, status: "open", assignee: null, position: 1 }] });
    expect(notes).toEqual([{ title: "Office hours", body: "You're next in line." }]);
    expect(document.title.startsWith("(!)")).toBe(true);

    rerender({ requests: [{ id: 44, status: "in_progress", assignee: "ta-1", position: 0 }] });
    expect(notes).toEqual([
      { title: "Office hours", body: "You're next in line." },
      { title: "Office hours", body: "A TA picked up your request." }
    ]);
  });

  it("suppresses alerts for the request open on the detail page while keeping its baseline updated", () => {
    const { rerender } = renderHook(
      (p: {
        requests: { id: number; status: string; assignee: string | null; position: number }[];
        suppressedRequestId: number | null;
      }) => useCourseTurnAlerts({ ...p, enabled: true }),
      {
        initialProps: {
          requests: [
            { id: 44, status: "open", assignee: null as string | null, position: 2 },
            { id: 50, status: "open", assignee: null as string | null, position: 2 }
          ],
          suppressedRequestId: 44 as number | null
        }
      }
    );

    // #44 is suppressed because the detail page owns its alert.
    rerender({
      requests: [
        { id: 44, status: "in_progress", assignee: "ta-1", position: 0 },
        { id: 50, status: "open", assignee: null, position: 2 }
      ],
      suppressedRequestId: 44
    });
    expect(notes).toEqual([]);

    // Leaving #44 does not replay the suppressed pickup.
    rerender({
      requests: [
        { id: 44, status: "in_progress", assignee: "ta-1", position: 0 },
        { id: 50, status: "open", assignee: null, position: 2 }
      ],
      suppressedRequestId: null
    });
    expect(notes).toEqual([]);

    // Meanwhile #50 still alerts even while viewing #44.
    rerender({
      requests: [
        { id: 44, status: "in_progress", assignee: "ta-1", position: 0 },
        { id: 50, status: "open", assignee: null, position: 1 }
      ],
      suppressedRequestId: 44
    });
    expect(notes).toEqual([{ title: "Office hours", body: "You're next in line." }]);
  });

  it("invokes onInPageAlert instead of a browser notification when focused", () => {
    setHidden(false);
    const onInPageAlert = jest.fn();
    const { rerender } = renderHook(
      (p: { requests: { id: number; status: string; assignee: string | null; position: number }[] }) =>
        useCourseTurnAlerts({ ...p, enabled: true, onInPageAlert }),
      { initialProps: { requests: [{ id: 44, status: "open", assignee: null as string | null, position: 2 }] } }
    );
    rerender({ requests: [{ id: 44, status: "in_progress", assignee: "ta-1", position: 0 }] });
    expect(notes).toEqual([]);
    expect(onInPageAlert).toHaveBeenCalledWith("A TA picked up your request.");
  });

  it("advances suppressed request baseline while membership is still loading so navigating away does not replay", () => {
    const { rerender } = renderHook(
      (p: {
        requests: { id: number; status: string; assignee: string | null; position: number; isMember: boolean }[];
        suppressedRequestId: number | null;
      }) => useCourseTurnAlerts({ ...p, enabled: true }),
      {
        initialProps: {
          requests: [{ id: 44, status: "open", assignee: null as string | null, position: 2, isMember: false }],
          suppressedRequestId: 44 as number | null
        }
      }
    );

    // Pickup happens while on #44 detail page before realtime membership arrives.
    rerender({
      requests: [{ id: 44, status: "in_progress", assignee: "ta-1", position: 0, isMember: false }],
      suppressedRequestId: 44
    });
    expect(notes).toEqual([]);

    // Student leaves #44 and membership arrives: must not replay the pickup the detail page already handled.
    rerender({
      requests: [{ id: 44, status: "in_progress", assignee: "ta-1", position: 0, isMember: true }],
      suppressedRequestId: null
    });
    expect(notes).toEqual([]);
  });

  it("shares document title marker cleanly across detail-page and course-wide hooks", () => {
    const detail = renderHook(
      (p: { status: string; assignee: string | null; position: number }) =>
        useTurnAlert({ ...p, subject: REQUEST_A, enabled: true }),
      { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
    );
    const course = renderHook(
      (p: { requests: { id: number; status: string; assignee: string | null; position: number }[] }) =>
        useCourseTurnAlerts({ ...p, enabled: true, suppressedRequestId: 101 }),
      { initialProps: { requests: [{ id: 102, status: "open", assignee: null as string | null, position: 2 }] } }
    );

    detail.rerender({ status: "in_progress", assignee: "ta-1", position: 0 });
    expect(document.title).toBe("(!) Discussion");

    course.rerender({ requests: [{ id: 102, status: "in_progress", assignee: "ta-2", position: 0 }] });
    expect(document.title).toBe("(!) Discussion");

    setHidden(false);
    expect(document.title).toBe("Discussion");
  });
});
