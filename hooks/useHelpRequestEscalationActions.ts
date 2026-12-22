"use client";

import { toaster } from "@/components/ui/toaster";
import { useOfficeHoursController } from "@/hooks/useOfficeHoursRealtime";
import {
  checkInErrorMessage,
  isCheckInNoLongerPendingError,
  isSoloReopenConflictError
} from "@/lib/helpRequestEscalation";
import { getStudentFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import { useCallback, useMemo } from "react";

/**
 * Calls the escalation RPCs (20261116150100_help_request_escalation.sql). Each call refetches the
 * request afterwards so the acting user sees the change before the realtime broadcast arrives.
 * Returns true on success; failures are reported with a toast.
 */
export function useHelpRequestEscalationActions() {
  const controller = useOfficeHoursController();

  const run = useCallback(
    async (
      requestId: number,
      call: () => PromiseLike<{ error: unknown }>,
      failureTitle: string,
      describe: (error: unknown) => string = getStudentFacingErrorMessage
    ) => {
      const { error } = await call();
      if (error) {
        toaster.error({ title: failureTitle, description: describe(error) });
        return false;
      }
      await controller.helpRequests.refetchByIds([requestId]);
      return true;
    },
    [controller]
  );

  return useMemo(() => {
    const supabase = createClient();
    return {
      /** Assigned staff member hands the ticket back to the queue, flagged, mid-help. */
      escalate: (requestId: number, note: string) =>
        run(
          requestId,
          () => supabase.rpc("escalate_help_request", { p_help_request_id: requestId, p_note: note }),
          "Could not escalate request"
        ),
      /** Staff Resolve (student gets a check-in) or End ticket (final, no more escalations). */
      finish: (requestId: number, endTicket: boolean) =>
        run(
          requestId,
          () => supabase.rpc("finish_help_request", { p_help_request_id: requestId, p_end_ticket: endTicket }),
          endTicket ? "Could not end ticket" : "Could not resolve request"
        ),
      /** Student's answer to "Did your problem get fixed?". A note is required when it was not. */
      answerCheckIn: async (
        requestId: number,
        fixed: boolean,
        note?: string,
        options?: { onAlreadyHandled?: () => void }
      ) => {
        const { error } = await supabase.rpc("answer_help_request_check_in", {
          p_help_request_id: requestId,
          p_fixed: fixed,
          p_note: note
        });
        if (error) {
          if (isCheckInNoLongerPendingError(error)) {
            // Expected concurrency or expiry race (e.g. a group member answered first or the
            // window expired): show a friendly info toast (no "Report this" button, no Sentry
            // capture), notify the caller so the dialog dismisses immediately even if the client
            // clock lags behind the server, and refetch the row.
            toaster.info({
              title: "Check-in already handled",
              description: checkInErrorMessage(error)
            });
            options?.onAlreadyHandled?.();
            await controller.helpRequests.refetchByIds([requestId]);
            return false;
          }
          toaster.error({
            title: fixed ? "Could not close your request" : "Could not escalate your request",
            description: checkInErrorMessage(error),
            ...(isSoloReopenConflictError(error) ? { meta: { reportable: false } } : {})
          });
          return false;
        }
        await controller.helpRequests.refetchByIds([requestId]);
        return true;
      }
    };
  }, [run, controller]);
}
