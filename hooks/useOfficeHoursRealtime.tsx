"use client";

import { LoadingRegion } from "@/components/ui/loading-region";
import { OfficeHoursRealTimeController } from "@/lib/OfficeHoursRealTimeController";
import { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import TableController, {
  type BroadcastMessage,
  useTableControllerTableValues,
  useTableControllerValueById,
  useListTableControllerValues
} from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import {
  HelpRequestMessage,
  HelpRequestMessageReadReceipt,
  HelpRequestMessageWithoutId
} from "@/utils/supabase/DatabaseTypes";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Spinner } from "@chakra-ui/react";
import { SupabaseClient } from "@supabase/supabase-js";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useCourseController } from "./useCourseController";
import { useViewAsStudentDataMask } from "@/hooks/useViewAsStudentDataMask";
import { buildHelpRequestMembersMap, filterHelpRequestsForStudentView } from "@/lib/viewAsStudentDataMask";

// Type for broadcast messages from the database trigger
type DatabaseBroadcastMessage = {
  type: "table_change" | "staff_data_change" | "queue_change" | "channel_created" | "system";
  operation?: "INSERT" | "UPDATE" | "DELETE";
  table?: string;
  row_id?: number | string;
  data?: Record<string, unknown>;
  help_request_id?: number;
  help_queue_id?: number;
  class_id: number;
  student_profile_id?: string;
  timestamp: string;
};

// Re-export chat message type for compatibility
export type ChatMessage = HelpRequestMessageWithoutId & {
  id: number | null;
  read_receipts?: HelpRequestMessageReadReceipt[];
};

export type UpdateCallback<T> = (data: T) => void;
export type Unsubscribe = () => void;

export class OfficeHoursController {
  private _isLoaded = false;
  private _closed = false;
  private _officeHoursRealTimeController: OfficeHoursRealTimeController | null = null;
  private _broadcastUnsubscribe: (() => void) | null = null;
  private _helpRequestsEvictionUnsubscribe: (() => void) | null = null;
  private _client: SupabaseClient<Database>;
  private _inFlightFileRefRefreshes: Map<number, Promise<void>> = new Map();
  private _pendingFileRefFollowUps: Set<number> = new Set();
  private _inFlightStudentRefreshes: Map<number, Promise<void>> = new Map();
  private _inFlightAccessChecks: Map<number, Promise<void>> = new Map();
  private _evictingHelpRequestIds: Set<number> = new Set();

  // Track read receipts that have been marked to prevent duplicates across component mounts
  private _markedAsReadSet: Set<number> = new Set();

  // Track which help request IDs have had their messages loaded
  private _loadedHelpRequestIds: Set<number> = new Set();

  // Map of help request ID to their dedicated message TableController
  private _helpRequestMessageControllers: Map<number, TableController<"help_request_messages">> = new Map();
  // Map of help request ID to their dedicated read receipts TableController
  private _helpRequestReadReceiptControllers: Map<number, TableController<"help_request_message_read_receipts">> =
    new Map();

  // Lazily created TableController instances to avoid realtime subscription bursts
  private _helpRequests?: TableController<"help_requests">;
  private _helpQueues?: TableController<"help_queues">;
  private _helpRequestStudents?: TableController<"help_request_students">;
  private _helpQueueAssignments?: TableController<"help_queue_assignments">;
  private _studentKarmaNotes?: TableController<"student_karma_notes">;
  private _helpRequestTemplates?: TableController<"help_request_templates">;
  private _helpRequestModeration?: TableController<"help_request_moderation">;
  private _studentHelpActivity?: TableController<"student_help_activity">;
  private _helpRequestFeedback?: TableController<"help_request_feedback">;
  private _helpRequestFileReferences?: TableController<"help_request_file_references">;
  private _videoMeetingSessions?: TableController<"video_meeting_sessions">;
  private _helpRequestWorkSessions?: TableController<"help_request_work_sessions">;
  private _helpRequestEscalations?: TableController<"help_request_escalations">;

  private _classRealTimeController: ClassRealTimeController;

  constructor(
    public classId: number,
    client: SupabaseClient<Database>,
    classRealTimeController: ClassRealTimeController,
    officeHoursRealTimeController: OfficeHoursRealTimeController
  ) {
    this._client = client;
    this._classRealTimeController = classRealTimeController;
    this._officeHoursRealTimeController = officeHoursRealTimeController;

    // Subscribe to broadcast messages and integrate with remaining data maps
    this._broadcastUnsubscribe = this._officeHoursRealTimeController.subscribe(
      {}, // Subscribe to all messages from any active channel
      (message) => {
        this._handleBroadcastMessage(message as DatabaseBroadcastMessage);
      }
    );
  }

  /**
   * Initialize critical TableControllers immediately after construction
   * This creates them eagerly but in a controlled manner after realtime controllers are stable
   */
  initializeEagerControllers() {
    // You could do this, but it should be more targetted than for every page load.
    // void this.helpRequests; // Triggers lazy creation
    // void this.helpQueues; // Triggers lazy creation
    // void this.helpRequestTemplates; // Triggers lazy creation
  }

  // Lazy getters for TableControllers
  get helpRequests(): TableController<"help_requests"> {
    if (!this._helpRequests) {
      this._helpRequests = new TableController({
        client: this._client,
        table: "help_requests",
        query: this._client.from("help_requests").select("*").eq("class_id", this.classId),
        classRealTimeController: this._classRealTimeController,
        realtimeFilter: {
          class_id: this.classId
        },
        debounceInterval: 0,
        // Private requests reach every student as { id } on class:<id>:students. Fetch one this
        // client doesn't hold only for staff, or when the student is on it: anyone else gets an
        // empty result under RLS, and the course layout mounts this controller for every student,
        // so each private-ticket edit would cost one GET per online student (#1310).
        shouldRefetchUncachedIdOnly: (id) =>
          this._classRealTimeController.isStaff ||
          (this._helpRequestStudents?.rows.some(
            (member) => member.help_request_id === id && member.profile_id === this._classRealTimeController.profileId
          ) ??
            false)
      });

      // Whenever a help request is evicted from the class list (e.g. a public request flipped to
      // private and the RLS refetch on class:<id>:students returned empty, or the request was
      // deleted), tear down its help_request:<id> channel and purge cached child rows so the
      // unauthorized viewer stops receiving subsequent related-row broadcasts (#1310).
      const { unsubscribe } = this._helpRequests.list((_rows, delta) => {
        if (delta?.left?.length) {
          for (const removed of delta.left) {
            this._evictHelpRequest(removed.id);
          }
        }
      });
      this._helpRequestsEvictionUnsubscribe = unsubscribe;
    }
    return this._helpRequests;
  }

  get helpQueues(): TableController<"help_queues"> {
    if (!this._helpQueues) {
      this._helpQueues = new TableController({
        client: this._client,
        table: "help_queues",
        query: this._client.from("help_queues").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        }
      });
    }
    return this._helpQueues;
  }

  get helpRequestStudents(): TableController<"help_request_students"> {
    if (!this._helpRequestStudents) {
      this._helpRequestStudents = new TableController({
        client: this._client,
        table: "help_request_students",
        query: this._client.from("help_request_students").select("*").eq("class_id", this.classId),
        classRealTimeController: this._classRealTimeController,
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        },
        // Membership rows are hard-deleted on removal; full refetch on reconnect reconciles
        // deletions that happened while the client was disconnected.
        fullRefetchOnReconnect: true
      });
    }
    return this._helpRequestStudents;
  }

  /**
   * Reconcile cached roster rows for a specific help request against the database (under RLS).
   * Evicts stale deleted rows (e.g. a member removed from a public request before this student
   * joined it) and loads any missing or changed rows (#1490).
   */
  async refreshStudentsForHelpRequest(helpRequestId: number): Promise<void> {
    if (this._closed) {
      return;
    }
    const existing = this._inFlightStudentRefreshes.get(helpRequestId);
    if (existing) {
      return existing;
    }

    const run = (async () => {
      try {
        const roster = this.helpRequestStudents;
        await roster.readyPromise.catch(() => {});
        if (this._closed) {
          return;
        }

        const { data, error } = await this._client
          .from("help_request_students")
          .select("id, profile_id")
          .eq("class_id", this.classId)
          .eq("help_request_id", helpRequestId);

        if (error || this._closed) {
          return;
        }

        const serverRows = data ?? [];
        const serverIdSet = new Set(serverRows.map((row) => row.id));
        const cachedById = new Map(
          roster.rows
            .filter((row) => row.help_request_id === helpRequestId && !(row as { __db_pending?: boolean }).__db_pending)
            .map((row) => [row.id, row])
        );

        const changedOrMissingIds = serverRows
          .filter((serverRow) => {
            const cached = cachedById.get(serverRow.id);
            return !cached || cached.profile_id !== serverRow.profile_id;
          })
          .map((row) => row.id);
        const staleIds = Array.from(cachedById.keys()).filter((id) => !serverIdSet.has(id));
        const idsToSync = [...changedOrMissingIds, ...staleIds];

        if (idsToSync.length > 0 && !this._closed) {
          await roster.refetchByIds(idsToSync);
        }
      } catch {
        // Best-effort sync; realtime broadcasts still apply.
      } finally {
        this._inFlightStudentRefreshes.delete(helpRequestId);
      }
    })();

    this._inFlightStudentRefreshes.set(helpRequestId, run);
    return run;
  }

  get helpQueueAssignments(): TableController<"help_queue_assignments"> {
    if (!this._helpQueueAssignments) {
      this._helpQueueAssignments = new TableController({
        client: this._client,
        table: "help_queue_assignments",
        query: this._client.from("help_queue_assignments").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        }
      });
    }
    return this._helpQueueAssignments;
  }

  get studentKarmaNotes(): TableController<"student_karma_notes"> {
    if (!this._studentKarmaNotes) {
      this._studentKarmaNotes = new TableController({
        client: this._client,
        table: "student_karma_notes",
        query: this._client.from("student_karma_notes").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController]
      });
    }
    return this._studentKarmaNotes;
  }

  get helpRequestTemplates(): TableController<"help_request_templates"> {
    if (!this._helpRequestTemplates) {
      this._helpRequestTemplates = new TableController({
        client: this._client,
        table: "help_request_templates",
        query: this._client.from("help_request_templates").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        }
      });
    }
    return this._helpRequestTemplates;
  }

  get helpRequestModeration(): TableController<"help_request_moderation"> {
    if (!this._helpRequestModeration) {
      this._helpRequestModeration = new TableController({
        client: this._client,
        table: "help_request_moderation",
        query: this._client.from("help_request_moderation").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController]
      });
    }
    return this._helpRequestModeration;
  }

  get studentHelpActivity(): TableController<"student_help_activity"> {
    if (!this._studentHelpActivity) {
      this._studentHelpActivity = new TableController({
        client: this._client,
        table: "student_help_activity",
        query: this._client.from("student_help_activity").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController]
      });
    }
    return this._studentHelpActivity;
  }

  get helpRequestFeedback(): TableController<"help_request_feedback"> {
    if (!this._helpRequestFeedback) {
      this._helpRequestFeedback = new TableController({
        client: this._client,
        table: "help_request_feedback",
        query: this._client.from("help_request_feedback").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController]
      });
    }
    return this._helpRequestFeedback;
  }

  get helpRequestFileReferences(): TableController<"help_request_file_references"> {
    if (!this._helpRequestFileReferences) {
      this._helpRequestFileReferences = new TableController({
        client: this._client,
        table: "help_request_file_references",
        query: this._client.from("help_request_file_references").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        },
        // File references are hard-deleted on removal; full refetch on reconnect reconciles
        // deletions and missed creations while disconnected.
        fullRefetchOnReconnect: true
      });
    }
    return this._helpRequestFileReferences;
  }

  /**
   * Reconcile cached file references for a specific help request against the database (under RLS).
   * Covers tabs whose class-wide `helpRequestFileReferences` cache loaded before the request was
   * created or edited while this client was not subscribed to `help_request:<id>` (#1491).
   * Deduplicates concurrent refreshes for the same request and skips `refetchByIds` when the
   * cached row IDs already match.
   */
  async refreshFileReferencesForHelpRequest(
    helpRequestId: number,
    options?: { forceFollowUp?: boolean }
  ): Promise<void> {
    if (this._closed) {
      return;
    }
    const existing = this._inFlightFileRefRefreshes.get(helpRequestId);
    if (existing) {
      // If lease recovery fired while a refresh was already in flight, queue a trailing pass
      // so edits made between the in-flight query's snapshot and lease activation aren't missed.
      if (options?.forceFollowUp) {
        this._pendingFileRefFollowUps.add(helpRequestId);
      }
      return existing;
    }

    const run = (async () => {
      const reconcileOnce = async (): Promise<void> => {
        const fileRefs = this.helpRequestFileReferences;
        const { data, error } = await this._client
          .from("help_request_file_references")
          .select("id, assignment_id, submission_id, submission_file_id, line_number, updated_at")
          .eq("class_id", this.classId)
          .eq("help_request_id", helpRequestId);

        if (error || this._closed) {
          return;
        }

        const serverRows = data ?? [];
        const serverIdSet = new Set(serverRows.map((row) => row.id));
        const cachedById = new Map(
          fileRefs.rows
            .filter((row) => row.help_request_id === helpRequestId && !(row as { __db_pending?: boolean }).__db_pending)
            .map((row) => [row.id, row])
        );

        const changedOrMissingIds = serverRows
          .filter((serverRow) => {
            const cached = cachedById.get(serverRow.id);
            if (!cached) {
              return true;
            }
            return (
              cached.assignment_id !== serverRow.assignment_id ||
              cached.submission_id !== serverRow.submission_id ||
              cached.submission_file_id !== serverRow.submission_file_id ||
              cached.line_number !== serverRow.line_number ||
              cached.updated_at !== serverRow.updated_at
            );
          })
          .map((row) => row.id);
        const staleIds = Array.from(cachedById.keys()).filter((id) => !serverIdSet.has(id));
        const idsToSync = [...changedOrMissingIds, ...staleIds];

        if (idsToSync.length > 0 && !this._closed) {
          await fileRefs.refetchByIds(idsToSync);
        }
      };

      try {
        const fileRefs = this.helpRequestFileReferences;
        // Start joining help_request:<id> (and wait for its server lease) in parallel with the
        // cache's initial load. Reconcile once the initial load finishes so existing references
        // appear immediately, then reconcile once more after the lease is registered if it wasn't
        // already active—closing the window where an edit could slip between the first query and
        // safe_broadcast's lease check.
        const rt = this._officeHoursRealTimeController;
        const leasePromise =
          typeof rt?.waitForHelpRequestChannelLease === "function"
            ? rt.waitForHelpRequestChannelLease(helpRequestId).catch(() => false)
            : Promise.resolve(false);

        await fileRefs.readyPromise.catch(() => {});
        if (this._closed) {
          return;
        }

        const leasedBeforeFirstPass =
          typeof rt?.isHelpRequestChannelLeased === "function" ? rt.isHelpRequestChannelLeased(helpRequestId) : false;
        await reconcileOnce();

        if (!leasedBeforeFirstPass && !this._closed) {
          const leaseReady = await leasePromise;
          if (leaseReady && !this._closed) {
            // Drain any follow-up queued for this same lease activation before reconciling.
            this._pendingFileRefFollowUps.delete(helpRequestId);
            await reconcileOnce();
          }
        }

        while (this._pendingFileRefFollowUps.delete(helpRequestId) && !this._closed) {
          await reconcileOnce();
        }
      } catch {
        // Best-effort sync; realtime and initial fetch still apply.
      } finally {
        this._inFlightFileRefRefreshes.delete(helpRequestId);
      }
    })();

    this._inFlightFileRefRefreshes.set(helpRequestId, run);
    return run;
  }

  get videoMeetingSessions(): TableController<"video_meeting_sessions"> {
    if (!this._videoMeetingSessions) {
      this._videoMeetingSessions = new TableController({
        client: this._client,
        table: "video_meeting_sessions",
        query: this._client.from("video_meeting_sessions").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        }
      });
    }
    return this._videoMeetingSessions;
  }

  get helpRequestWorkSessions(): TableController<"help_request_work_sessions"> {
    if (!this._helpRequestWorkSessions) {
      this._helpRequestWorkSessions = new TableController({
        client: this._client,
        table: "help_request_work_sessions",
        query: this._client.from("help_request_work_sessions").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        realtimeFilter: {
          class_id: this.classId
        }
      });
    }
    return this._helpRequestWorkSessions;
  }

  /** Staff-only: RLS returns no rows to students, and changes arrive on the staff channel. */
  get helpRequestEscalations(): TableController<"help_request_escalations"> {
    if (!this._helpRequestEscalations) {
      this._helpRequestEscalations = new TableController({
        client: this._client,
        table: "help_request_escalations",
        query: this._client.from("help_request_escalations").select("*").eq("class_id", this.classId),
        additionalRealTimeControllers: [this.officeHoursRealTimeController],
        // No updated_at column, so reconnects would otherwise skip the refetch and lose any
        // escalation broadcast while the staff channel was down.
        enableAutoRefetch: true
      });
    }
    return this._helpRequestEscalations;
  }

  set officeHoursRealTimeController(officeHoursRealTimeController: OfficeHoursRealTimeController) {
    this._officeHoursRealTimeController = officeHoursRealTimeController;
  }

  get officeHoursRealTimeController(): OfficeHoursRealTimeController {
    if (!this._officeHoursRealTimeController) {
      throw new Error("OfficeHoursRealTimeController not initialized.");
    }
    return this._officeHoursRealTimeController;
  }

  /**
   * Returns true if this controller holds a live channel or cached child state for `helpRequestId`.
   */
  private _hasActiveHelpRequestState(helpRequestId: number): boolean {
    if (this._officeHoursRealTimeController?.hasHelpRequestChannel?.(helpRequestId)) {
      return true;
    }
    if (
      this._helpRequestMessageControllers.has(helpRequestId) ||
      this._helpRequestReadReceiptControllers.has(helpRequestId) ||
      this._loadedHelpRequestIds.has(helpRequestId)
    ) {
      return true;
    }
    return (
      (this._helpRequestFileReferences?.rows.some((r) => r.help_request_id === helpRequestId) ?? false) ||
      (this._helpRequestStudents?.rows.some((r) => r.help_request_id === helpRequestId) ?? false) ||
      (this._helpRequestWorkSessions?.rows.some((r) => r.help_request_id === helpRequestId) ?? false) ||
      (this._videoMeetingSessions?.rows.some((r) => r.help_request_id === helpRequestId) ?? false) ||
      (this._helpRequestFeedback?.rows.some((r) => r.help_request_id === helpRequestId) ?? false) ||
      (this._studentHelpActivity?.rows.some((r) => r.help_request_id === helpRequestId) ?? false)
    );
  }

  /**
   * Tear down the per-request realtime channel and purge all cached child rows for a help request
   * that this user can no longer access (e.g. a public request that turned private).
   */
  private _evictHelpRequest(helpRequestId: number): void {
    if (this._closed || this._evictingHelpRequestIds.has(helpRequestId)) {
      return;
    }

    this._evictingHelpRequestIds.add(helpRequestId);
    try {
      this._officeHoursRealTimeController?.unsubscribeFromHelpRequest?.(helpRequestId);
      this._pendingFileRefFollowUps.delete(helpRequestId);
      this._loadedHelpRequestIds.delete(helpRequestId);

      const msgController = this._helpRequestMessageControllers.get(helpRequestId);
      if (msgController) {
        this._helpRequestMessageControllers.delete(helpRequestId);
        msgController.evictMatching(
          () => true,
          () => true
        );
        msgController.close();
      }

      const receiptController = this._helpRequestReadReceiptControllers.get(helpRequestId);
      if (receiptController) {
        this._helpRequestReadReceiptControllers.delete(helpRequestId);
        receiptController.evictMatching(
          () => true,
          () => true
        );
        receiptController.close();
      }

      const matchesPendingChild = (msg: BroadcastMessage) => {
        if (msg.type === "gradebook_row_recalc_state") {
          return false;
        }
        if ((msg as { help_request_id?: number }).help_request_id === helpRequestId) {
          return true;
        }
        return msg.data != null && (msg.data as { help_request_id?: number }).help_request_id === helpRequestId;
      };

      this._helpRequestFileReferences?.evictMatching(
        (row) => row.help_request_id === helpRequestId,
        matchesPendingChild
      );
      this._helpRequestStudents?.evictMatching((row) => row.help_request_id === helpRequestId, matchesPendingChild);
      this._helpRequestWorkSessions?.evictMatching((row) => row.help_request_id === helpRequestId, matchesPendingChild);
      this._videoMeetingSessions?.evictMatching((row) => row.help_request_id === helpRequestId, matchesPendingChild);
      this._helpRequestFeedback?.evictMatching((row) => row.help_request_id === helpRequestId, matchesPendingChild);
      this._studentHelpActivity?.evictMatching((row) => row.help_request_id === helpRequestId, matchesPendingChild);

      // Reconcile the parent helpRequests cache too (e.g. when fallback eviction ran via
      // help_queues:<class_id> while helpRequests was still completing its initial load and
      // later hydrates the stale pre-flip public row).
      const helpRequestsCtrl = this._helpRequests;
      if (helpRequestsCtrl) {
        const matchesPendingRequest = (msg: BroadcastMessage) => {
          if (msg.type === "gradebook_row_recalc_state") {
            return false;
          }
          return (
            msg.row_id === helpRequestId ||
            (msg as { help_request_id?: number }).help_request_id === helpRequestId ||
            (msg.data != null && (msg.data as { id?: number }).id === helpRequestId)
          );
        };
        helpRequestsCtrl.evictMatching((row) => row.id === helpRequestId, matchesPendingRequest);
        if (!helpRequestsCtrl.ready) {
          void helpRequestsCtrl.readyPromise
            .then(() => {
              if (this._closed) return;
              if (helpRequestsCtrl.rows.some((row) => row.id === helpRequestId)) {
                void this._verifyHelpRequestAccessOrEvict(helpRequestId);
              }
            })
            .catch(() => {});
        }
      }
    } finally {
      this._evictingHelpRequestIds.delete(helpRequestId);
    }
  }

  /**
   * Fallback access check when a privacy-transition `queue_change` arrives on `help_queues:<class_id>`
   * while `helpRequests` has not been lazily instantiated OR does not currently contain `helpRequestId`
   * (e.g. still loading its initial query while `help_request:<id>` was opened directly).
   */
  private _verifyHelpRequestAccessOrEvict(helpRequestId: number): Promise<void> {
    if (this._closed) {
      return Promise.resolve();
    }
    const existing = this._inFlightAccessChecks.get(helpRequestId);
    if (existing) {
      return existing;
    }

    const run = (async () => {
      try {
        const { data, error } = await this._client
          .from("help_requests")
          .select("id")
          .eq("id", helpRequestId)
          .maybeSingle();
        if (!error && !data && !this._closed) {
          this._evictHelpRequest(helpRequestId);
        }
      } catch {
        // Network/transient failure: never spuriously evict.
      } finally {
        this._inFlightAccessChecks.delete(helpRequestId);
      }
    })();

    this._inFlightAccessChecks.set(helpRequestId, run);
    return run;
  }

  /**
   * Handle broadcast messages from OfficeHoursRealTimeController and update data maps
   */
  private _handleBroadcastMessage(message: DatabaseBroadcastMessage) {
    if (
      message.type === "queue_change" &&
      message.table === "help_requests" &&
      message.operation === "UPDATE" &&
      !this._classRealTimeController.isStaff
    ) {
      const dataKeys = message.data ? Object.keys(message.data) : [];
      const isIdOnly = message.data == null || (dataKeys.length === 1 && dataKeys[0] === "id");
      const helpRequestId =
        typeof message.row_id === "number"
          ? message.row_id
          : isIdOnly && typeof message.data?.id === "number"
            ? message.data.id
            : undefined;
      const helpRequestsHoldsRow =
        helpRequestId !== undefined && (this._helpRequests?.rows.some((row) => row.id === helpRequestId) ?? false);
      if (
        helpRequestId !== undefined &&
        isIdOnly &&
        !helpRequestsHoldsRow &&
        this._hasActiveHelpRequestState(helpRequestId)
      ) {
        void this._verifyHelpRequestAccessOrEvict(helpRequestId);
      }
      return;
    }

    if (message.type !== "table_change" || !message.table || !message.operation || !message.data) {
      return;
    }
  }

  /**
   * Mark a message as read to prevent duplicate API calls
   */
  markMessageAsRead(messageId: number): boolean {
    if (this._markedAsReadSet.has(messageId)) {
      return false; // Already marked
    }
    this._markedAsReadSet.add(messageId);
    return true; // Newly marked
  }

  /**
   * Check if a message has been marked as read
   */
  isMessageMarkedAsRead(messageId: number): boolean {
    return this._markedAsReadSet.has(messageId);
  }

  /**
   * Clear marked as read state (useful for testing or manual resets)
   */
  clearMarkedAsReadState(): void {
    this._markedAsReadSet.clear();
  }

  /**
   * Get connection status from the real-time controller
   */
  getConnectionStatus() {
    if (!this._officeHoursRealTimeController) {
      return {
        overall: "disconnected" as const,
        channels: [],
        lastUpdate: new Date()
      };
    }
    return this._officeHoursRealTimeController.getConnectionStatus();
  }

  /**
   * Check if the real-time controller is ready
   */
  get isReady(): boolean {
    return this._officeHoursRealTimeController?.isReady ?? false;
  }

  /**
   * Load messages for a specific help request if not already loaded
   */
  loadMessagesForHelpRequest(helpRequestId: number): TableController<"help_request_messages"> {
    // Return existing controller if already loaded
    if (this._helpRequestMessageControllers.has(helpRequestId)) {
      return this._helpRequestMessageControllers.get(helpRequestId)!;
    }

    // Create new TableController for this specific help request
    // Use minimal debounce settings for chat messages to ensure real-time responsiveness
    const controller = new TableController({
      client: this._client,
      table: "help_request_messages",
      query: this._client
        .from("help_request_messages")
        .select("*")
        .eq("class_id", this.classId)
        .eq("help_request_id", helpRequestId),
      additionalRealTimeControllers: this._officeHoursRealTimeController ? [this._officeHoursRealTimeController] : [],
      realtimeFilter: {
        class_id: this.classId,
        help_request_id: helpRequestId
      },
      // Chat messages need real-time responsiveness - use minimal debounce and no jitter
      debounceInterval: 50, // Small debounce to batch rapid messages
      debounceJitter: 0 // No jitter - messages should appear immediately
    });

    this._helpRequestMessageControllers.set(helpRequestId, controller);
    this._loadedHelpRequestIds.add(helpRequestId);

    return controller;
  }

  /**
   * Load read receipts for a specific help request if not already loaded
   */
  loadReadReceiptsForHelpRequest(helpRequestId: number): TableController<"help_request_message_read_receipts"> {
    if (this._helpRequestReadReceiptControllers.has(helpRequestId)) {
      return this._helpRequestReadReceiptControllers.get(helpRequestId)!;
    }

    const controller = new TableController({
      client: this._client,
      table: "help_request_message_read_receipts",
      query: this._client
        .from("help_request_message_read_receipts")
        .select("*")
        .eq("class_id", this.classId)
        .eq("help_request_id", helpRequestId),
      additionalRealTimeControllers: this._officeHoursRealTimeController ? [this._officeHoursRealTimeController] : [],
      realtimeFilter: {
        class_id: this.classId,
        help_request_id: helpRequestId
      }
    });

    this._helpRequestReadReceiptControllers.set(helpRequestId, controller);
    return controller;
  }

  /**
   * Get the TableController for a specific help request's messages
   */
  getHelpRequestMessagesController(helpRequestId: number): TableController<"help_request_messages"> | undefined {
    return this._helpRequestMessageControllers.get(helpRequestId);
  }

  /**
   * Check if messages for a help request have been loaded
   */
  isHelpRequestLoaded(helpRequestId: number): boolean {
    return this._loadedHelpRequestIds.has(helpRequestId);
  }

  /**
   * Close the controller and clean up resources
   */
  close(): void {
    this._closed = true;
    this._inFlightFileRefRefreshes.clear();
    this._pendingFileRefFollowUps.clear();
    this._inFlightStudentRefreshes.clear();
    this._inFlightAccessChecks.clear();
    this._evictingHelpRequestIds.clear();

    if (this._helpRequestsEvictionUnsubscribe) {
      this._helpRequestsEvictionUnsubscribe();
      this._helpRequestsEvictionUnsubscribe = null;
    }

    if (this._broadcastUnsubscribe) {
      this._broadcastUnsubscribe();
      this._broadcastUnsubscribe = null;
    }

    if (this._officeHoursRealTimeController) {
      this._officeHoursRealTimeController.close();
      this._officeHoursRealTimeController = null;
    }

    // Close all TableControllers (only if they were created)
    this._helpRequests?.close();
    this._helpQueues?.close();
    this._helpRequestStudents?.close();
    this._helpQueueAssignments?.close();
    this._studentKarmaNotes?.close();
    this._helpRequestTemplates?.close();
    this._helpRequestModeration?.close();
    this._studentHelpActivity?.close();
    this._helpRequestFeedback?.close();
    this._helpRequestFileReferences?.close();
    this._videoMeetingSessions?.close();
    this._helpRequestWorkSessions?.close();
    this._helpRequestEscalations?.close();

    // Close per-help-request message controllers
    for (const controller of this._helpRequestMessageControllers.values()) {
      controller.close();
    }
    this._helpRequestMessageControllers.clear();

    // Close per-help-request read receipt controllers
    for (const controller of this._helpRequestReadReceiptControllers.values()) {
      controller.close();
    }
    this._helpRequestReadReceiptControllers.clear();

    this._markedAsReadSet.clear();
    this._loadedHelpRequestIds.clear();
  }

  get isLoaded() {
    return this._isLoaded;
  }
}

function OfficeHoursControllerProviderImpl() {
  // All data is now automatically loaded and managed by TableControllers in the constructor
  return <></>;
}

const OfficeHoursControllerContext = createContext<OfficeHoursController | null>(null);

export function OfficeHoursControllerProvider({
  classId,
  profileId,
  role,
  children
}: {
  classId: number;
  profileId: string;
  role: Database["public"]["Enums"]["app_role"];
  children: React.ReactNode;
}) {
  const { classRealTimeController } = useCourseController();
  const [officeHoursRealTimeController, setOfficeHoursRealTimeController] =
    useState<OfficeHoursRealTimeController | null>(null);
  const [controller, setController] = useState<OfficeHoursController | null>(null);

  // Create OfficeHoursRealTimeController
  useEffect(() => {
    const client = createClient();
    const newController = new OfficeHoursRealTimeController({
      client,
      classId,
      profileId,
      isStaff: role === "instructor" || role === "grader"
    });
    setOfficeHoursRealTimeController(newController);

    return () => {
      newController.close();
    };
  }, [classId, profileId, role]);

  // Create OfficeHoursController when both RT controllers are available
  useEffect(() => {
    if (!officeHoursRealTimeController) return;

    const client = createClient();
    const ctrl = new OfficeHoursController(classId, client, classRealTimeController, officeHoursRealTimeController);
    ctrl.initializeEagerControllers();
    setController(ctrl);

    return () => {
      ctrl.close(); // Closure captures exact instance
    };
  }, [classId, classRealTimeController, officeHoursRealTimeController]);

  if (!controller) {
    return (
      <LoadingRegion label="Loading course…">
        <Box display="flex" justifyContent="center" alignItems="center" height="100vh">
          <Spinner />
        </Box>
      </LoadingRegion>
    );
  }
  return (
    <OfficeHoursControllerContext.Provider value={controller}>
      <OfficeHoursControllerProviderImpl />
      {children}
    </OfficeHoursControllerContext.Provider>
  );
}

export function useOfficeHoursController() {
  const controller = useContext(OfficeHoursControllerContext);
  if (!controller) {
    throw new Error("OfficeHoursController not found. Must be used within OfficeHoursControllerProvider.");
  }
  return controller;
}

// Hook functions following the pattern from useCourseController
export function useHelpRequestMessages(help_request_id: number | undefined) {
  const controller = useOfficeHoursController();
  const [messages, setMessages] = useState<HelpRequestMessage[]>([]);

  useEffect(() => {
    if (!help_request_id) {
      setMessages([]);
      return;
    }

    // Load messages for this help request if not already loaded
    const helpRequestController = controller.loadMessagesForHelpRequest(help_request_id);

    // Subscribe to updates for this specific help request
    const { data, unsubscribe } = helpRequestController.list((data) => {
      setMessages(data);
    });

    // Set initial data
    setMessages(data);

    return unsubscribe;
  }, [controller, help_request_id]);

  return messages;
}

export function useHelpRequestReadReceipts(help_request_id: number | undefined) {
  const controller = useOfficeHoursController();
  const [receipts, setReceipts] = useState<HelpRequestMessageReadReceipt[]>([]);
  useEffect(() => {
    if (!help_request_id) {
      setReceipts([]);
      return;
    }

    const readReceiptsController = controller.loadReadReceiptsForHelpRequest(help_request_id);
    const { data, unsubscribe } = readReceiptsController.list((data) => {
      setReceipts(data);
    });
    setReceipts(data);
    return unsubscribe;
  }, [controller, help_request_id]);
  return receipts;
}

export function useHelpRequests() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpRequests);
}

/** Help requests visible to the effective student identity (masks private rows while view-as). */
export function useStudentVisibleHelpRequests() {
  const all = useHelpRequests();
  const members = useHelpRequestStudents();
  const { isMasking, studentIds } = useViewAsStudentDataMask();

  return useMemo(() => {
    if (!isMasking) {
      return all;
    }
    const membersByRequest = buildHelpRequestMembersMap(members);
    return filterHelpRequestsForStudentView(all, studentIds, membersByRequest);
  }, [all, members, isMasking, studentIds]);
}

export function useHelpRequest(id: number | undefined) {
  const controller = useOfficeHoursController();
  return useTableControllerValueById(controller.helpRequests, id);
}

export function useHelpQueue(id: number | undefined) {
  const controller = useOfficeHoursController();
  return useTableControllerValueById(controller.helpQueues, id);
}
export function useHelpQueues() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpQueues);
}

export function useHelpRequestStudents() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpRequestStudents);
}

export function useHelpQueueAssignments() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpQueueAssignments);
}

/**
 * Returns only active help queue assignments (is_active === true).
 * Uses useListTableControllerValues which subscribes to individual item changes,
 * ensuring the data stays fresh when assignments are activated/deactivated.
 */
export function useActiveHelpQueueAssignments() {
  const controller = useOfficeHoursController();
  // Memoize predicate to avoid re-subscribing on every render
  const isActivePredicate = useCallback((assignment: { is_active: boolean }) => assignment.is_active === true, []);
  return useListTableControllerValues(controller.helpQueueAssignments, isActivePredicate);
}

export function useStudentKarmaNotes() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.studentKarmaNotes);
}

export function useHelpRequestTemplates() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpRequestTemplates);
}

export function useHelpRequestModeration() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpRequestModeration);
}

export function useStudentHelpActivity() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.studentHelpActivity);
}

export function useHelpRequestFeedback() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpRequestFeedback);
}

export function useHelpRequestWorkSessions() {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(controller.helpRequestWorkSessions);
}

export function useWorkSessionsForRequest(help_request_id: number | undefined) {
  const allSessions = useHelpRequestWorkSessions();

  if (!help_request_id || !allSessions) return [];

  return allSessions.filter((session) => session.help_request_id === help_request_id);
}

/**
 * Staff-only; see `helpRequestEscalations` on the controller. Pass `enabled = false` from views
 * shared with students so the controller (and its query) is never created for them.
 */
export function useHelpRequestEscalations(enabled: boolean = true) {
  const controller = useOfficeHoursController();
  return useTableControllerTableValues(enabled ? controller.helpRequestEscalations : undefined);
}

export function useEscalationsForRequest(help_request_id: number | undefined) {
  const allEscalations = useHelpRequestEscalations();
  return useMemo(
    () =>
      help_request_id
        ? allEscalations
            .filter((e) => e.help_request_id === help_request_id)
            .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        : [],
    [allEscalations, help_request_id]
  );
}

export { useConnectionStatus } from "./useConnectionStatus";
export { useHelpRequestFileReferences } from "./useHelpRequestFileReferences";
export { useRealtimeChat } from "./useRealtimeChat";
