"use client";

import { useState, useEffect, useMemo } from "react";
import { useOfficeHoursController } from "./useOfficeHoursRealtime";
import type { HelpRequestFileReference } from "@/utils/supabase/DatabaseTypes";

export interface UseHelpRequestFileReferencesReturn {
  // File references data
  fileReferences: HelpRequestFileReference[];

  // Loading state
  isLoading: boolean;
}

/**
 * Hook for accessing help request file references with real-time updates.
 * Can be used to get all file references or filter by help request ID.
 *
 * This hook replaces the file reference functionality from useOfficeHoursRealtime.
 */
export function useHelpRequestFileReferences(helpRequestId?: number): UseHelpRequestFileReferencesReturn {
  const controller = useOfficeHoursController();
  const [allFileReferences, setAllFileReferences] = useState<HelpRequestFileReference[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.helpRequestFileReferences.list((data) => {
      setAllFileReferences(data);
    });
    setAllFileReferences(data);
    return unsubscribe;
  }, [controller]);

  // Reconcile this request's file references when opening a request in a tab that already
  // initialized `helpRequestFileReferences` earlier (#1491), and re-reconcile if the
  // `help_request:<id>` lease activates/recovers later while this request stays open.
  useEffect(() => {
    if (!helpRequestId) {
      return;
    }
    if (typeof controller.refreshFileReferencesForHelpRequest === "function") {
      void controller.refreshFileReferencesForHelpRequest(helpRequestId);
    }
    let unsubscribeLease: (() => void) | undefined;
    try {
      const rt = controller.officeHoursRealTimeController;
      if (typeof rt?.subscribeToHelpRequestChannelLease === "function") {
        unsubscribeLease = rt.subscribeToHelpRequestChannelLease(helpRequestId, () => {
          if (typeof controller.refreshFileReferencesForHelpRequest === "function") {
            void controller.refreshFileReferencesForHelpRequest(helpRequestId, { forceFollowUp: true });
          }
        });
      }
    } catch {
      // Controller may not have an initialized realtime controller in unit test mocks.
    }
    return () => {
      unsubscribeLease?.();
    };
  }, [controller, helpRequestId]);

  // Filter by help request ID if provided
  const fileReferences = useMemo(() => {
    if (!helpRequestId) {
      return allFileReferences;
    }
    return allFileReferences.filter((ref) => ref.help_request_id === helpRequestId);
  }, [allFileReferences, helpRequestId]);

  return {
    fileReferences,
    isLoading: !controller.isReady
  };
}
