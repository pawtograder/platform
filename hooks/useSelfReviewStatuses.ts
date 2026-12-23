"use client";

import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

/**
 * Self-review status per student, from `get_self_review_status_for_assignment`. The labels match
 * the Grading Assignments "Self reviews" tab (ReviewsTable's getReviewStatus).
 */
export type SelfReviewStatus = "Completed" | "In Progress" | "Late" | "Pending";

/** Filter value and label for a student who has no self-review assigned. */
export const SELF_REVIEW_NOT_ASSIGNED = "Not assigned";

export const SELF_REVIEW_STATUS_OPTIONS: readonly (SelfReviewStatus | typeof SELF_REVIEW_NOT_ASSIGNED)[] = [
  "Completed",
  "In Progress",
  "Late",
  "Pending",
  SELF_REVIEW_NOT_ASSIGNED
];

const SELF_REVIEW_STATUSES: ReadonlySet<string> = new Set<SelfReviewStatus>([
  "Completed",
  "In Progress",
  "Late",
  "Pending"
]);

/**
 * The RPC returns one jsonb object, `{ "<student private profile id>": "<status>" }`, so a roster
 * over PostgREST's max_rows (1000) is never cut short. Unknown values are dropped.
 */
export function parseSelfReviewStatuses(data: unknown): Map<string, SelfReviewStatus> {
  const byStudent = new Map<string, SelfReviewStatus>();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return byStudent;
  }
  for (const [studentId, status] of Object.entries(data as Record<string, unknown>)) {
    if (typeof status === "string" && SELF_REVIEW_STATUSES.has(status)) {
      byStudent.set(studentId, status as SelfReviewStatus);
    }
  }
  return byStudent;
}

export function selfReviewStatusColor(status: SelfReviewStatus): string {
  switch (status) {
    case "Completed":
      return "green";
    case "In Progress":
      return "blue";
    case "Late":
      return "red";
    default:
      return "gray";
  }
}

/** The label a row shows and filters on: its status, or "Not assigned" when it has no self-review. */
export function selfReviewStatusLabel(status: SelfReviewStatus | undefined): string {
  return status ?? SELF_REVIEW_NOT_ASSIGNED;
}

/**
 * How often, on average, the statuses reload while the tab is visible. Nothing pushes status
 * changes to Assignment Home: review_assignments broadcasts carry no assignment id, and single
 * submission review changes go only to that submission's graders. So the poll is what moves a row
 * to In Progress, Completed or Late. The tab also reloads at once when it becomes visible again
 * and when the column is shown.
 */
export const SELF_REVIEW_POLL_MS = 120_000;

/**
 * Each wait is SELF_REVIEW_POLL_MS plus or minus half of this, at random, so tabs opened together
 * drift apart instead of polling together.
 */
export const SELF_REVIEW_POLL_JITTER_MS = 20_000;

export function nextSelfReviewPollDelay(random: () => number = Math.random): number {
  return SELF_REVIEW_POLL_MS + Math.round((random() - 0.5) * SELF_REVIEW_POLL_JITTER_MS);
}

export type SelfReviewStatusFetcher = (
  assignmentId: number
) => Promise<{ data: unknown; error: { message: string } | null }>;

export type SelfReviewMeta = { readonly loaded: boolean; readonly error: string | null };

const NOT_LOADED: SelfReviewMeta = Object.freeze({ loaded: false, error: null });

/**
 * Self-review statuses for one assignment, held outside React so a reload touches only what
 * changed. Each table cell subscribes to its own student (`subscribeStudent`), so a reply that
 * changes one student re-renders that cell, and a reply that changes nothing notifies no one.
 * `subscribeVersion` fires once per reply that changed anything; the table listens to it only while
 * a Self Review filter or sort is on, to re-run them. `subscribeMeta` fires when the first load
 * lands and when a load error appears or clears.
 *
 * These statuses are for display, filtering and sorting only. A bulk release under a Self Review
 * filter is checked again in the database, in the same call that releases.
 *
 * A load already in flight is shared, and a reply older than the last one applied is dropped. A
 * store belongs to one assignment; the hook makes a new store when the assignment changes, so a
 * late reply for the previous assignment lands in a store nobody reads.
 */
export class SelfReviewStatusStore {
  readonly assignmentId: number;
  private readonly fetcher: SelfReviewStatusFetcher;
  private byStudent = new Map<string, SelfReviewStatus>();
  private lastAppliedSeq = 0;
  private nextSeq = 0;
  private inFlight: Promise<void> | null = null;
  private meta: SelfReviewMeta = NOT_LOADED;
  private version = 0;
  private readonly studentListeners = new Map<string, Set<() => void>>();
  private readonly metaListeners = new Set<() => void>();
  private readonly versionListeners = new Set<() => void>();

  constructor(assignmentId: number, fetcher: SelfReviewStatusFetcher) {
    this.assignmentId = assignmentId;
    this.fetcher = fetcher;
  }

  getStatus = (studentId: string | null | undefined): SelfReviewStatus | undefined =>
    studentId ? this.byStudent.get(studentId) : undefined;

  /** The row's label; "" until the first load, when a missing student is unknown, not "Not assigned". */
  labelFor = (studentId: string | null | undefined): string =>
    this.meta.loaded ? selfReviewStatusLabel(this.getStatus(studentId)) : "";

  getMeta = (): SelfReviewMeta => this.meta;
  getVersion = (): number => this.version;

  subscribeStudent = (studentId: string, listener: () => void): (() => void) => {
    let listeners = this.studentListeners.get(studentId);
    if (!listeners) {
      listeners = new Set();
      this.studentListeners.set(studentId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.studentListeners.delete(studentId);
    };
  };

  subscribeMeta = (listener: () => void): (() => void) => {
    this.metaListeners.add(listener);
    return () => this.metaListeners.delete(listener);
  };

  subscribeVersion = (listener: () => void): (() => void) => {
    this.versionListeners.add(listener);
    return () => this.versionListeners.delete(listener);
  };

  /** Loads every student's status. A load already in flight is shared rather than repeated. */
  load = (): Promise<void> => {
    if (this.inFlight) return this.inFlight;
    const seq = ++this.nextSeq;
    const request = this.fetcher(this.assignmentId).then(
      ({ data, error }) => {
        if (error) this.fail(seq, error.message);
        else this.apply(seq, parseSelfReviewStatuses(data));
      },
      (error: unknown) => this.fail(seq, getUserFacingErrorMessage(error))
    );
    const shared = request.finally(() => {
      if (this.inFlight === shared) this.inFlight = null;
    });
    this.inFlight = shared;
    return shared;
  };

  private apply(seq: number, fresh: Map<string, SelfReviewStatus>) {
    if (seq <= this.lastAppliedSeq) return;
    this.lastAppliedSeq = seq;
    const changed: string[] = [];
    for (const id of new Set([...this.byStudent.keys(), ...fresh.keys()])) {
      const status = fresh.get(id);
      if (this.byStudent.get(id) === status) continue;
      if (status) this.byStudent.set(id, status);
      else this.byStudent.delete(id);
      changed.push(id);
    }
    const firstLoad = !this.meta.loaded;
    this.setMeta({ loaded: true, error: null });
    if (changed.length === 0 && !firstLoad) return;
    for (const id of changed) this.studentListeners.get(id)?.forEach((listener) => listener());
    this.version += 1;
    this.versionListeners.forEach((listener) => listener());
  }

  private fail(seq: number, message: string) {
    if (seq <= this.lastAppliedSeq) return;
    // A failed reload keeps the statuses already shown, so filtered rows do not change.
    this.setMeta({ loaded: this.meta.loaded, error: message });
  }

  private setMeta(next: SelfReviewMeta) {
    if (next.loaded === this.meta.loaded && next.error === this.meta.error) return;
    this.meta = Object.freeze({ ...next });
    this.metaListeners.forEach((listener) => listener());
  }
}

function defaultFetcher(): SelfReviewStatusFetcher {
  const supabase = createClient();
  return async (assignmentId) => {
    const { data, error } = await supabase.rpc("get_self_review_status_for_assignment", {
      p_assignment_id: assignmentId
    });
    return { data, error };
  };
}

/**
 * The self-review status store for an assignment, kept loaded while `enabled`: once when enabled,
 * then after each nextSelfReviewPollDelay() while the tab is visible. Becoming visible again loads
 * at once and starts the wait over, so a poll does not follow straight after. Nothing loads while
 * `enabled` is false, so an assignment without self-review, or a hidden column, costs no query.
 * The hook itself never re-renders for a reload; components read the store through
 * useSelfReviewStatus, useSelfReviewMeta and useSelfReviewVersion.
 */
export function useSelfReviewStatuses(assignmentId: number, enabled: boolean) {
  const store = useMemo(() => new SelfReviewStatusStore(assignmentId, defaultFetcher()), [assignmentId]);

  useEffect(() => {
    if (!enabled || !Number.isFinite(assignmentId)) return;
    const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (visible()) void store.load();
        schedule();
      }, nextSelfReviewPollDelay());
    };
    void store.load();
    schedule();
    const onVisibilityChange = () => {
      if (!visible()) return;
      void store.load();
      schedule();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timer) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [assignmentId, enabled, store]);

  const retry = useCallback(() => void store.load(), [store]);
  return { store, retry };
}

/** One student's status; re-renders only when that student's status changes. */
export function useSelfReviewStatus(
  store: SelfReviewStatusStore,
  studentId: string | null | undefined
): SelfReviewStatus | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (studentId ? store.subscribeStudent(studentId, listener) : () => {}),
    [store, studentId]
  );
  const getSnapshot = useCallback(() => store.getStatus(studentId), [store, studentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Whether the statuses have loaded, and the last load error; re-renders only when either changes. */
export function useSelfReviewMeta(store: SelfReviewStatusStore): SelfReviewMeta {
  return useSyncExternalStore(store.subscribeMeta, store.getMeta, store.getMeta);
}

const noSubscription = () => () => {};
const noVersion = () => 0;

/**
 * A number that changes with every reply that changed a status, while `active`; 0 otherwise. The
 * table passes it as its data revision only while a Self Review filter or sort is on, so a poll
 * re-runs them then and leaves the table alone otherwise.
 */
export function useSelfReviewVersion(store: SelfReviewStatusStore, active: boolean): number {
  return useSyncExternalStore(
    active ? store.subscribeVersion : noSubscription,
    active ? store.getVersion : noVersion,
    active ? store.getVersion : noVersion
  );
}
