"use client";

import { Button } from "@/components/ui/button";
import { PopoverArrow, PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { HStack, Input, Text, VStack } from "@chakra-ui/react";
import { Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const DEFAULT_REASON = "Checked in by mistake";

/**
 * What `onUndo` reports. `"retry"` means the result is unknown (network error, PrairieTest
 * unreachable), so the next attempt must reuse the same `client_request_id`; `"done"` (success) and
 * `"rejected"` (PrairieTest refused) end the attempt.
 */
export type UndoAttemptResult = "done" | "rejected" | "retry";

/**
 * Undo with a confirmation popover that asks why (required by proctor-undo-check-in).
 *
 * One `client_request_id` per attempt: minted on the first confirm, reused on every retry after an
 * ambiguous failure so the edge function can deduplicate, and dropped when the attempt ends, the
 * popover closes, or `reservationId` changes.
 */
export function UndoCheckInButton({
  reservationId,
  onUndo,
  size = "xs",
  label = "Undo Check-In"
}: {
  reservationId: string;
  onUndo: (reservationId: string, reason: string, clientRequestId: string) => Promise<UndoAttemptResult>;
  size?: "xs" | "sm" | "md";
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(DEFAULT_REASON);
  const [busy, setBusy] = useState(false);
  const attemptIdRef = useRef<string | null>(null);

  useEffect(() => {
    attemptIdRef.current = null;
  }, [reservationId]);

  const changeOpen = (next: boolean) => {
    if (!next) attemptIdRef.current = null;
    setOpen(next);
  };

  const confirm = async () => {
    const trimmed = reason.trim();
    if (!trimmed || busy) return;
    attemptIdRef.current ??= crypto.randomUUID();
    const attemptId = attemptIdRef.current;
    setBusy(true);
    try {
      const result = await onUndo(reservationId, trimmed, attemptId);
      if (result === "retry") return;
      // Only clear the id this call used: a close or reservation change may already have reset it.
      if (attemptIdRef.current === attemptId) attemptIdRef.current = null;
      if (result === "done") {
        changeOpen(false);
        setReason(DEFAULT_REASON);
      }
    } catch {
      // onUndo reports its own errors; an unexpected throw is still an unknown outcome.
    } finally {
      setBusy(false);
    }
  };

  return (
    <PopoverRoot open={open} onOpenChange={(e) => changeOpen(e.open)} positioning={{ placement: "bottom-end" }}>
      <PopoverTrigger asChild>
        <Button size={size} variant="outline" colorPalette="orange">
          <Undo2 size={14} />
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent>
        <PopoverArrow />
        <PopoverBody>
          <VStack align="stretch" gap={2}>
            <Text fontSize="sm" fontWeight="semibold">
              Undo this check-in in PrairieTest?
            </Text>
            <Text fontSize="xs" color="fg.muted">
              Only possible before the student starts the exam.
            </Text>
            <Input
              size="sm"
              aria-label="Reason for undo"
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void confirm();
                }
              }}
            />
            <HStack justify="flex-end" gap={2}>
              <Button size="xs" variant="ghost" onClick={() => changeOpen(false)}>
                Keep
              </Button>
              <Button size="xs" colorPalette="orange" loading={busy} disabled={!reason.trim()} onClick={confirm}>
                Undo check-in
              </Button>
            </HStack>
          </VStack>
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}
