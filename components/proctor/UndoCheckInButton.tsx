"use client";

import { Button } from "@/components/ui/button";
import { PopoverArrow, PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { HStack, Input, Text, VStack } from "@chakra-ui/react";
import { Undo2 } from "lucide-react";
import { useState } from "react";

const DEFAULT_REASON = "Checked in by mistake";

/** Undo with a confirmation popover that asks why (required by proctor-undo-check-in). */
export function UndoCheckInButton({
  onUndo,
  size = "xs",
  label = "Undo Check-In"
}: {
  onUndo: (reason: string) => Promise<boolean>;
  size?: "xs" | "sm" | "md";
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(DEFAULT_REASON);
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    const trimmed = reason.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      if (await onUndo(trimmed)) {
        setOpen(false);
        setReason(DEFAULT_REASON);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <PopoverRoot open={open} onOpenChange={(e) => setOpen(e.open)} positioning={{ placement: "bottom-end" }}>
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
              <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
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
