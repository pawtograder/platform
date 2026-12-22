/**
 * @jest-environment jsdom
 *
 * Component and hook tests for Office Hours QA fixes:
 * - G-1: Consistent waiting-only queue position display + private-requests note
 * - G-3: Course-wide check-in and turn alerts on non-request pages without duplicating on request pages
 * - G-5: Friendly non-reportable info toast on simultaneous group check-in race
 * - G-6: Course dashboard OfficeHoursStatusCard detects staff on duty on any ordinal-1+ queue
 */
import React from "react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { getNotificationManager } from "@/lib/notifications/NotificationManager";
import {
  claimCrossTabAlert,
  markFocusedHelpRequest,
  runWithCrossTabAlertClaim
} from "@/lib/notifications/officeHoursAlertSync";
import {
  CHECK_IN_ALREADY_ANSWERED_HINT,
  CHECK_IN_EXPIRED_HINT,
  SOLO_REOPEN_CONFLICT_HINT
} from "@/lib/helpRequestEscalation";
import type { HelpQueue, HelpQueueAssignment, HelpRequest, HelpRequestStudent } from "@/utils/supabase/DatabaseTypes";

const mockPush = jest.fn();
let mockPathname = "/course/157/discussion";
const mockOpenDrawer = jest.fn();
const mockRefetchByIds = jest.fn().mockResolvedValue(undefined);
const mockRpc = jest.fn();

const mockToasterInfo = jest.fn();
const mockToasterError = jest.fn();
const mockToasterSuccess = jest.fn();

let mockRole: { role: string; class_id: number } = { role: "student", class_id: 157 };
let mockPrivateProfileId: string | null = "student-2";
let mockIsReadOnly = false;
let mockFeatureMap: Record<string, boolean> = {
  "office-hours": true,
  "office-hours-turn-alert": true,
  "office-hours-escalation-alert": true
};

let mockHelpQueues: HelpQueue[] = [];
let mockHelpQueueAssignments: HelpQueueAssignment[] = [];
let mockHelpRequests: HelpRequest[] = [];
let mockHelpRequestStudents: HelpRequestStudent[] = [];
let mockUserProfiles: Record<string, { name: string } | null> = {};
let mockMembershipReady = true;
let mockRequestsReady = true;

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "157" }),
  useRouter: () => ({ push: mockPush }),
  usePathname: () => mockPathname
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    info: (...args: unknown[]) => mockToasterInfo(...args),
    error: (...args: unknown[]) => mockToasterError(...args),
    success: (...args: unknown[]) => mockToasterSuccess(...args)
  }
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    role: mockRole,
    private_profile_id: mockPrivateProfileId,
    isReadOnly: mockIsReadOnly
  })
}));

jest.mock("@/hooks/useCourseFeatures", () => ({
  useFeatureEnabled: (feature: string) => mockFeatureMap[feature] ?? false,
  useCourseFeature: (feature: string, fallback = false) => mockFeatureMap[feature] ?? fallback
}));

jest.mock("@/hooks/useHelpDrawer", () => ({
  useHelpDrawer: () => ({ openDrawer: mockOpenDrawer })
}));

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useHelpQueues: () => mockHelpQueues,
  useHelpQueueAssignments: () => mockHelpQueueAssignments,
  useStudentVisibleHelpRequests: () => mockHelpRequests,
  useHelpRequestStudents: () => mockHelpRequestStudents,
  useOfficeHoursController: () => ({
    helpRequests: {
      ready: mockRequestsReady,
      readyPromise: mockRequestsReady ? Promise.resolve() : new Promise<void>(() => {}),
      refetchByIds: mockRefetchByIds
    },
    helpRequestStudents: {
      ready: mockMembershipReady,
      readyPromise: mockMembershipReady ? Promise.resolve() : new Promise<void>(() => {})
    }
  })
}));

jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: (id: string | null) => (id ? (mockUserProfiles[id] ?? null) : null)
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: (...args: unknown[]) => mockRpc(...args)
  })
}));

jest.mock("@/components/help-queue/help-request-chat", () => ({
  __esModule: true,
  default: () => <div data-testid="help-request-chat" />
}));

jest.mock("@/components/ui/person-avatar", () => ({
  __esModule: true,
  default: ({ uid }: { uid: string }) => <span data-testid={`avatar-${uid}`}>{uid}</span>
}));

jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children, content }: { children: React.ReactNode; content: React.ReactNode }) => (
    <div data-tooltip={typeof content === "string" ? content : ""}>{children}</div>
  )
}));

import CurrentRequest from "@/app/course/[course_id]/office-hours/[queue_id]/currentRequest";
import { EscalationCheckInDialog } from "@/components/help-queue/escalation-check-in-dialog";
import { StudentOfficeHoursAlerts } from "@/components/help-queue/student-office-hours-alerts";
import { OfficeHoursStatusCard } from "@/components/help-queue/office-hours-status-card";
import { useCheckInAlert } from "@/hooks/useEscalationAlert";
import { useHelpRequestEscalationActions } from "@/hooks/useHelpRequestEscalationActions";
import { useTurnAlert } from "@/hooks/useTurnAlert";

function renderWithChakra(ui: React.ReactElement) {
  return render(<ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>);
}

function makeRequest(overrides: Partial<HelpRequest> = {}): HelpRequest {
  return {
    id: 44,
    class_id: 157,
    help_queue: 157,
    created_by: "student-1",
    request: "Need help with recursion",
    status: "open",
    assignee: null,
    is_private: false,
    escalation_count: 0,
    check_in_expires_at: null,
    created_at: "2026-12-03T01:00:00Z",
    updated_at: "2026-12-03T01:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution_notes: null,
    resolution_status: null,
    last_escalated_at: null,
    is_video_live: false,
    location_type: "remote",
    followup_to: null,
    referenced_submission_id: null,
    template_id: null,
    ...overrides
  } as HelpRequest;
}

function makeQueue(overrides: Partial<HelpQueue> = {}): HelpQueue {
  return {
    id: 157,
    class_id: 157,
    name: "office-hours",
    description: "Main office hours queue",
    ordinal: 1,
    available: true,
    is_active: true,
    is_demo: false,
    depth: 0,
    queue_type: "text",
    color: null,
    closing_at: null,
    max_concurrent_requests: null,
    created_at: "2026-12-03T00:00:00Z",
    updated_at: "2026-12-03T00:00:00Z",
    ...overrides
  } as HelpQueue;
}

function makeAssignment(overrides: Partial<HelpQueueAssignment> = {}): HelpQueueAssignment {
  return {
    id: 1,
    class_id: 157,
    help_queue_id: 157,
    ta_profile_id: "grader-1",
    is_active: true,
    started_at: "2026-12-03T00:00:00Z",
    ended_at: null,
    max_concurrent_students: 1,
    created_at: "2026-12-03T00:00:00Z",
    updated_at: "2026-12-03T00:00:00Z",
    ...overrides
  } as HelpQueueAssignment;
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible")
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("Office Hours QA B4 fixes", () => {
  const originalNotification = globalThis.Notification;
  let notes: { title: string; body?: string }[];

  beforeEach(() => {
    jest.clearAllMocks();
    notes = [];
    mockPathname = "/course/157/discussion";
    mockRole = { role: "student", class_id: 157 };
    mockPrivateProfileId = "student-2";
    mockIsReadOnly = false;
    mockFeatureMap = {
      "office-hours": true,
      "office-hours-turn-alert": true,
      "office-hours-escalation-alert": true
    };
    mockHelpQueues = [];
    mockHelpQueueAssignments = [];
    mockHelpRequests = [];
    mockHelpRequestStudents = [];
    mockUserProfiles = { "grader-1": { name: "Grader 1" } };
    mockMembershipReady = true;
    mockRequestsReady = true;
    window.localStorage.clear();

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

  describe("G-1: CurrentRequest queue position display", () => {
    it("shows position 1 with Next in line badge and private-requests note when first waiting", () => {
      renderWithChakra(<CurrentRequest request={makeRequest({ id: 51, status: "open" })} position={1} />);
      expect(screen.getByText("Your position in the queue")).toBeTruthy();
      expect(screen.getByText("1")).toBeTruthy();
      expect(screen.getByText("Next in line")).toBeTruthy();
      expect(screen.getByText(/private requests ahead of you aren't shown/i)).toBeTruthy();
    });

    it("shows position 2 without Next in line badge when behind another open request", () => {
      renderWithChakra(<CurrentRequest request={makeRequest({ id: 51, status: "open" })} position={2} />);
      expect(screen.getByText("2")).toBeTruthy();
      expect(screen.queryByText("Next in line")).toBeNull();
      expect(screen.getByText(/private requests ahead of you aren't shown/i)).toBeTruthy();
    });

    it("shows Being helped (and no waiting note) once the request is in_progress", () => {
      renderWithChakra(
        <CurrentRequest request={makeRequest({ id: 51, status: "in_progress", assignee: "grader-1" })} position={0} />
      );
      expect(screen.getByText("Being helped")).toBeTruthy();
      expect(screen.queryByText("Next in line")).toBeNull();
      expect(screen.queryByText(/private requests ahead of you/i)).toBeNull();
    });
  });

  describe("G-3: StudentOfficeHoursAlerts mounted course-wide", () => {
    it("fires check-in notification on /course/157/discussion when a group ticket resolves", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockPathname = "/course/157/discussion";
      mockHelpRequests = [makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" })];
      mockHelpRequestStudents = [
        { id: 1, class_id: 157, help_request_id: 44, profile_id: "student-1" } as HelpRequestStudent,
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);

      mockHelpRequests = [
        makeRequest({
          id: 44,
          status: "resolved",
          assignee: "grader-1",
          check_in_expires_at: openWindow
        })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([{ title: "Office hours", body: "Your ticket was resolved. Did your problem get fixed?" }]);
    });

    it("fires turn notification on /course/157/discussion using waiting-only position (G-1 + G-3)", () => {
      mockPathname = "/course/157/discussion";
      mockHelpRequests = [
        makeRequest({ id: 44, status: "in_progress", assignee: "grader-1", created_at: "2026-12-03T01:00:00Z" }),
        makeRequest({ id: 50, status: "open", created_at: "2026-12-03T01:05:00Z" }),
        makeRequest({ id: 51, status: "open", created_at: "2026-12-03T01:10:00Z" })
      ];
      mockHelpRequestStudents = [
        { id: 3, class_id: 157, help_request_id: 51, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);

      // Grader picks up #50 -> #51 becomes position 1 among waiting requests even though #44 and #50 are in_progress.
      mockHelpRequests = [
        makeRequest({ id: 44, status: "in_progress", assignee: "grader-1", created_at: "2026-12-03T01:00:00Z" }),
        makeRequest({ id: 50, status: "in_progress", assignee: "grader-2", created_at: "2026-12-03T01:05:00Z" }),
        makeRequest({ id: 51, status: "open", created_at: "2026-12-03T01:10:00Z" })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([{ title: "Office hours", body: "You're next in line." }]);
    });

    it("suppresses alerts for the request currently open on the request detail page (no duplicates)", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockPathname = "/course/157/office-hours/157/44";
      mockHelpRequests = [makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" })];
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);
      mockHelpRequests = [
        makeRequest({ id: 44, status: "resolved", assignee: "grader-1", check_in_expires_at: openWindow })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);
    });

    it("preserves alerts for transitions that happen while initial membership is still loading", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockPathname = "/course/157/discussion";
      mockMembershipReady = false;
      // Request #44 arrives before its help_request_students row arrives, alongside non-member #99.
      mockHelpRequests = [
        makeRequest({ id: 44, status: "open", assignee: null }),
        makeRequest({ id: 99, status: "in_progress", assignee: "grader-1" })
      ];
      mockHelpRequestStudents = [];

      const { rerender } = render(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);

      // Both #44 and non-member #99 transition before membership arrives.
      mockHelpRequests = [
        makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" }),
        makeRequest({ id: 99, status: "resolved", assignee: "grader-1", check_in_expires_at: openWindow })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);

      // Membership finishes loading with #44 only: #44 alerts, while non-member #99 stays quiet.
      mockMembershipReady = true;
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([{ title: "Office hours", body: "A TA picked up your request." }]);
    });

    it("does not replay historical pickup when a student is added to an already-in-progress request", () => {
      mockPathname = "/course/157/discussion";
      mockMembershipReady = true;
      mockHelpRequests = [makeRequest({ id: 44, status: "open", assignee: null })];
      mockHelpRequestStudents = [];

      const { rerender } = render(<StudentOfficeHoursAlerts />);

      // Picked up while student-2 is a confirmed non-member.
      mockHelpRequests = [makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" })];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);

      // Later added to the request: historical pickup must not replay.
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);
    });

    it("deduplicates alerts when another tab has the request focused or already claimed the event", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockPathname = "/course/157/discussion";
      mockHelpRequests = [
        makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" }),
        makeRequest({ id: 50, status: "open", assignee: null })
      ];
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent,
        { id: 3, class_id: 157, help_request_id: 50, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);

      // Another tab has #44 focused, and another background tab already claimed #50's pickup.
      markFocusedHelpRequest(44, Date.now(), "other-tab");
      claimCrossTabAlert("turn-pickup:50:grader-2", Date.now(), "other-tab");

      mockHelpRequests = [
        makeRequest({ id: 44, status: "resolved", assignee: "grader-1", check_in_expires_at: openWindow }),
        makeRequest({ id: 50, status: "in_progress", assignee: "grader-2" })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);
    });

    it("stops alerting immediately when a student is removed from a group request", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockPathname = "/course/157/discussion";
      mockMembershipReady = true;
      mockHelpRequests = [makeRequest({ id: 88, status: "in_progress", assignee: "grader-1" })];
      mockHelpRequestStudents = [
        { id: 701, class_id: 157, help_request_id: 88, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);

      // Student is removed from the group request via user-channel DELETE broadcast.
      mockHelpRequestStudents = [];
      rerender(<StudentOfficeHoursAlerts />);

      // Subsequent resolution must not alert the removed student.
      mockHelpRequests = [
        makeRequest({ id: 88, status: "resolved", assignee: "grader-1", check_in_expires_at: openWindow })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);
    });

    it("waits for helpRequests readiness before refetching missing private memberships and refetches removed private requests", () => {
      mockPathname = "/course/157/discussion";
      mockMembershipReady = true;
      mockRequestsReady = false;
      mockHelpRequests = [];
      mockHelpRequestStudents = [
        { id: 702, class_id: 157, help_request_id: 91, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);
      // Must wait for helpRequests initial load before refetching.
      expect(mockRefetchByIds).not.toHaveBeenCalled();

      // Once helpRequests finishes loading, missing private request #91 is refetched.
      mockRequestsReady = true;
      rerender(<StudentOfficeHoursAlerts />);
      expect(mockRefetchByIds).toHaveBeenCalledWith([91]);

      // Row #91 loads as private, then student-2 is removed from #91 -> refetched to evict under RLS.
      mockRefetchByIds.mockClear();
      mockHelpRequests = [makeRequest({ id: 91, is_private: true, status: "open" })];
      rerender(<StudentOfficeHoursAlerts />);
      expect(mockRefetchByIds).not.toHaveBeenCalled();

      mockHelpRequestStudents = [];
      rerender(<StudentOfficeHoursAlerts />);
      expect(mockRefetchByIds).toHaveBeenCalledWith([91]);

      // Private-request sync still runs even when both opt-in alert flags are disabled.
      mockRefetchByIds.mockClear();
      mockFeatureMap = {
        "office-hours": true,
        "office-hours-turn-alert": false,
        "office-hours-escalation-alert": false
      };
      mockHelpRequests = [];
      mockHelpRequestStudents = [
        { id: 703, class_id: 157, help_request_id: 92, profile_id: "student-2" } as HelpRequestStudent
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(mockRefetchByIds).toHaveBeenCalledWith([92]);
    });

    it("claims check-in on a focused course page and does not drop unrelated batched turn alerts", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockPathname = "/course/157/discussion";
      mockHelpRequests = [makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" })];
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];

      // Focused course page receives check-in -> claims event so a background tab cannot duplicate it.
      setHidden(false);
      const { rerender } = render(<StudentOfficeHoursAlerts />);
      mockHelpRequests = [
        makeRequest({ id: 44, status: "resolved", assignee: "grader-1", check_in_expires_at: openWindow })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);
      expect(claimCrossTabAlert(`check-in:44:${openWindow}`, Date.now(), "other-background-tab")).toBe(false);

      // Batched turn updates while hidden: #44 is focused in another tab, but unrelated #50 still alerts.
      setHidden(true);
      markFocusedHelpRequest(44, Date.now(), "other-tab");
      mockHelpRequests = [
        makeRequest({ id: 44, help_queue: 157, status: "open", assignee: null }),
        makeRequest({ id: 50, help_queue: 158, status: "open", assignee: null }),
        makeRequest({ id: 49, help_queue: 158, status: "open", created_at: "2026-12-03T00:50:00Z" })
      ];
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent,
        { id: 3, class_id: 157, help_request_id: 50, profile_id: "student-2" } as HelpRequestStudent
      ];
      rerender(<StudentOfficeHoursAlerts />);

      mockHelpRequests = [
        makeRequest({ id: 44, help_queue: 157, status: "in_progress", assignee: "grader-1" }),
        makeRequest({ id: 50, help_queue: 158, status: "open", assignee: null }),
        makeRequest({ id: 49, help_queue: 158, status: "in_progress", assignee: "grader-2" })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([{ title: "Office hours", body: "You're next in line." }]);
    });

    it("honors focused request tabs in detail-page turn and check-in hooks and serializes via Web Locks", async () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      markFocusedHelpRequest(44, Date.now(), "other-tab");

      const turn = renderHook(
        (p: { status: string; assignee: string | null; position: number }) =>
          useTurnAlert({ ...p, subject: "student-2:44", enabled: true }),
        { initialProps: { status: "open", assignee: null as string | null, position: 2 } }
      );
      turn.rerender({ status: "in_progress", assignee: "grader-1", position: 0 });

      const checkIn = renderHook(
        (p: { status: string; checkInExpiresAt: string | null }) =>
          useCheckInAlert({ ...p, subject: "student-2:44", enabled: true }),
        { initialProps: { status: "in_progress", checkInExpiresAt: null as string | null } }
      );
      checkIn.rerender({ status: "resolved", checkInExpiresAt: openWindow });
      expect(notes).toEqual([]);

      // Verify runWithCrossTabAlertClaim uses navigator.locks when present so only the first tab runs.
      const lockQueue: (() => Promise<void>)[] = [];
      const mockLocksRequest = jest.fn(async (_name: string, cb: () => Promise<void>) => {
        lockQueue.push(cb);
      });
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: { request: mockLocksRequest }
      });

      const onClaimA = jest.fn();
      const onClaimB = jest.fn();
      runWithCrossTabAlertClaim("turn-pickup:55:grader-1", onClaimA, "tab-a");
      runWithCrossTabAlertClaim("turn-pickup:55:grader-1", onClaimB, "tab-b");
      expect(mockLocksRequest).toHaveBeenCalledTimes(2);
      for (const cb of lockQueue) await cb();
      expect(onClaimA).toHaveBeenCalledTimes(1);
      expect(onClaimB).not.toHaveBeenCalled();

      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    });

    it("does not run for non-students or view-as read-only sessions", () => {
      const openWindow = new Date(Date.now() + 5 * 60_000).toISOString();
      mockRole = { role: "grader", class_id: 157 };
      mockHelpRequests = [makeRequest({ id: 44, status: "in_progress", assignee: "grader-1" })];
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];

      const { rerender } = render(<StudentOfficeHoursAlerts />);
      mockHelpRequests = [
        makeRequest({ id: 44, status: "resolved", assignee: "grader-1", check_in_expires_at: openWindow })
      ];
      rerender(<StudentOfficeHoursAlerts />);
      expect(notes).toEqual([]);
    });
  });

  describe("G-5: answerCheckIn race handling without reportable error toast", () => {
    it("shows an info toast (not an error toast), calls onAlreadyHandled, and refetches when a group member already answered", async () => {
      mockRpc.mockResolvedValueOnce({
        error: {
          code: "22023",
          message: "this check-in has already been answered",
          hint: CHECK_IN_ALREADY_ANSWERED_HINT,
          details: "group"
        }
      });

      const onAlreadyHandled = jest.fn();
      const { result } = renderHook(() => useHelpRequestEscalationActions());
      const ok = await result.current.answerCheckIn(44, true, undefined, { onAlreadyHandled });

      expect(ok).toBe(false);
      expect(onAlreadyHandled).toHaveBeenCalledTimes(1);
      expect(mockToasterError).not.toHaveBeenCalled();
      expect(mockToasterInfo).toHaveBeenCalledWith({
        title: "Check-in already handled",
        description: "A group member already answered this check-in."
      });
      expect(mockRefetchByIds).toHaveBeenCalledWith([44]);
    });

    it("handles legacy 22023 check-in race message with neutral copy as an info toast and refetches", async () => {
      mockRpc.mockResolvedValueOnce({
        error: {
          code: "22023",
          message: "this help request is no longer waiting for a check-in"
        }
      });

      const { result } = renderHook(() => useHelpRequestEscalationActions());
      const ok = await result.current.answerCheckIn(44, true);

      expect(ok).toBe(false);
      expect(mockToasterError).not.toHaveBeenCalled();
      expect(mockToasterInfo).toHaveBeenCalledWith({
        title: "Check-in already handled",
        description: "This check-in was already answered or has expired."
      });
      expect(mockRefetchByIds).toHaveBeenCalledWith([44]);
    });

    it("immediately dismisses EscalationCheckInDialog when server reports the check-in expired", async () => {
      // Simulate client clock lagging behind server: client still sees check_in_expires_at in the future.
      const futureWindow = new Date(Date.now() + 60_000).toISOString();
      mockHelpRequests = [
        makeRequest({
          id: 44,
          status: "resolved",
          assignee: "grader-1",
          check_in_expires_at: futureWindow
        })
      ];
      mockHelpRequestStudents = [
        { id: 2, class_id: 157, help_request_id: 44, profile_id: "student-2" } as HelpRequestStudent
      ];
      mockRpc.mockResolvedValueOnce({
        error: {
          code: "22023",
          message: "this check-in window has expired",
          hint: CHECK_IN_EXPIRED_HINT
        }
      });

      renderWithChakra(<EscalationCheckInDialog />);
      expect(screen.getByText("Did your problem get fixed?")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /yes, i'm done/i }));
      fireEvent.click(screen.getByRole("button", { name: /close my request/i }));

      await waitFor(() => {
        expect(screen.queryByText("Did your problem get fixed?")).toBeNull();
      });
      expect(mockToasterInfo).toHaveBeenCalledWith({
        title: "Check-in already handled",
        description: "This check-in window has expired, so your request stays resolved."
      });
      expect(mockToasterError).not.toHaveBeenCalled();
    });

    it("handles expired check-in window as an info toast and refetches", async () => {
      mockRpc.mockResolvedValueOnce({
        error: {
          code: "22023",
          message: "this check-in window has expired",
          hint: CHECK_IN_EXPIRED_HINT
        }
      });

      const { result } = renderHook(() => useHelpRequestEscalationActions());
      const ok = await result.current.answerCheckIn(44, false, "Still stuck");

      expect(ok).toBe(false);
      expect(mockToasterError).not.toHaveBeenCalled();
      expect(mockToasterInfo).toHaveBeenCalledWith({
        title: "Check-in already handled",
        description: "This check-in window has expired, so your request stays resolved."
      });
      expect(mockRefetchByIds).toHaveBeenCalledWith([44]);
    });

    it("marks solo reopen conflict error as non-reportable", async () => {
      mockRpc.mockResolvedValueOnce({
        error: {
          code: "23505",
          message: "you already have a public solo help request in this queue (#42)",
          hint: SOLO_REOPEN_CONFLICT_HINT,
          details: "42"
        }
      });

      const { result } = renderHook(() => useHelpRequestEscalationActions());
      const ok = await result.current.answerCheckIn(44, false, "Still stuck");

      expect(ok).toBe(false);
      expect(mockToasterInfo).not.toHaveBeenCalled();
      expect(mockToasterError).toHaveBeenCalledWith({
        title: "Could not escalate your request",
        description:
          "Your Request #42 is still open in this queue. Finish or close it first, then answer this check-in again.",
        meta: { reportable: false }
      });
    });

    it("still reports unexpected server errors via toaster.error", async () => {
      mockRpc.mockResolvedValueOnce({
        error: { code: "57014", message: "canceling statement due to statement timeout" }
      });

      const { result } = renderHook(() => useHelpRequestEscalationActions());
      const ok = await result.current.answerCheckIn(44, true);

      expect(ok).toBe(false);
      expect(mockToasterInfo).not.toHaveBeenCalled();
      expect(mockToasterError).toHaveBeenCalledWith({
        title: "Could not close your request",
        description: "The request took too long and was canceled. Try again in a moment."
      });
    });
  });

  describe("G-6: OfficeHoursStatusCard multi-queue staff detection", () => {
    it("shows office hours as open when staff are on duty on ordinal-1 queue while ordinal-0 has no staff", () => {
      mockHelpQueues = [
        makeQueue({ id: 158, name: "video-hours", ordinal: 0, queue_type: "video" }),
        makeQueue({ id: 157, name: "office-hours", ordinal: 1, queue_type: "text" })
      ];
      mockHelpQueueAssignments = [makeAssignment({ id: 1, help_queue_id: 157, is_active: true, ended_at: null })];
      mockHelpRequests = [];

      renderWithChakra(<OfficeHoursStatusCard />);

      expect(screen.queryByText(/office hours are currently closed/i)).toBeNull();
      expect(screen.getByText("Help queue is empty, staff are ready to help you right now")).toBeTruthy();
      expect(screen.getByText("office-hours")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /new request/i }));
      expect(mockPush).toHaveBeenCalledWith("/course/157/office-hours/157/new");

      fireEvent.click(screen.getByRole("button", { name: /view queue/i }));
      expect(mockPush).toHaveBeenCalledWith("/course/157/office-hours?view=browse&queue=157");
    });

    it("counts active requests on staffed queues to show short-queue status", () => {
      mockHelpQueues = [
        makeQueue({ id: 158, name: "video-hours", ordinal: 0 }),
        makeQueue({ id: 157, name: "office-hours", ordinal: 1 })
      ];
      mockHelpQueueAssignments = [makeAssignment({ id: 1, help_queue_id: 157, is_active: true, ended_at: null })];
      mockHelpRequests = [
        makeRequest({ id: 1, help_queue: 157, status: "open" }),
        makeRequest({ id: 2, help_queue: 157, status: "open" })
      ];

      renderWithChakra(<OfficeHoursStatusCard />);

      expect(screen.queryByText(/office hours are currently closed/i)).toBeNull();
      expect(screen.getByText("Queue is short, join it")).toBeTruthy();
    });

    it("shows closed when no available active queue has an active unended staff assignment", () => {
      mockHelpQueues = [
        makeQueue({ id: 158, name: "video-hours", ordinal: 0 }),
        makeQueue({ id: 157, name: "office-hours", ordinal: 1 })
      ];
      mockHelpQueueAssignments = [
        makeAssignment({ id: 1, help_queue_id: 157, is_active: true, ended_at: "2026-12-03T01:00:00Z" }),
        makeAssignment({ id: 2, help_queue_id: 158, is_active: false, ended_at: null })
      ];

      renderWithChakra(<OfficeHoursStatusCard />);

      expect(screen.getAllByText("Office hours are currently closed").length).toBeGreaterThan(0);
      expect(
        screen.getByText("Office hours are currently closed. No staff are working on any queues right now.")
      ).toBeTruthy();
    });
  });
});
