"use client";

import { toaster } from "@/components/ui/toaster";
import { useIsInstructor } from "@/hooks/useClassProfiles";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { enumerateExceptionRegradeCandidates, fetchRegradeCandidates } from "@/lib/deadlineRegrade";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import { Button, Dialog, Text } from "@chakra-ui/react";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";

export type LateCommitRegradePromptState = {
  batchId: number;
  count: number;
  /** What moved the deadline: "class" for the assignment's due date, "exception" for a granted extension. */
  cause: "class" | "exception";
};

/**
 * Asks the instructor whether to review commits pushed between a student's old and new deadline.
 * Nothing is graded or promoted from here: "Review late commits" opens the review page, where each
 * commit is graded as a preview and promoted one at a time.
 */
export function LateCommitRegradePrompt({
  prompt,
  onClose,
  courseId,
  assignmentId
}: {
  prompt: LateCommitRegradePromptState | null;
  onClose: () => void;
  courseId: number | string;
  assignmentId: number | string;
}) {
  const router = useRouter();
  const count = prompt?.count ?? 0;
  const who = `${count} ${count === 1 ? "student or group" : "students and groups"}`;
  return (
    <Dialog.Root open={prompt !== null} onOpenChange={(d) => !d.open && onClose()}>
      <Dialog.Backdrop />
      <Dialog.Positioner>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Re-grade commits pushed before the new deadline?</Dialog.Title>
          </Dialog.Header>
          <Dialog.Body>
            <Text>
              {prompt?.cause === "exception"
                ? `The extension you granted moves a deadline past commits that were pushed after the old one. ${who} pushed a commit like this, and it was never graded.`
                : `You extended this assignment's deadline. ${who} pushed a commit after the old deadline that was never graded.`}{" "}
              You can grade those commits as previews, compare the scores, and choose which to promote. Nothing changes
              until you promote a commit.
            </Text>
          </Dialog.Body>
          <Dialog.Footer>
            <Button variant="ghost" onClick={onClose}>
              Not now
            </Button>
            <Button
              colorPalette="blue"
              onClick={() => {
                const batchId = prompt?.batchId;
                onClose();
                if (batchId) {
                  router.push(
                    `/course/${courseId}/manage/assignments/${assignmentId}/regrade-late-commits?batch=${batchId}`
                  );
                }
              }}
            >
              Review late commits
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Positioner>
    </Dialog.Root>
  );
}

/**
 * After due date exceptions are granted, look for commits pushed between the old and new deadline
 * of each student or group, and prompt the instructor to review them. Instructor-only (a TA who can
 * grant extensions cannot open a regrade review), autograded assignments only, and best-effort: a
 * failure is a warning with a retry, since the extension itself was saved.
 */
export function useExceptionRegradeOffer(assignment: { id: number; has_autograder: boolean | null }) {
  const supabase = useMemo(() => createClient(), []);
  const isInstructor = useIsInstructor();
  const errorRole = useStaffErrorRole();
  const [prompt, setPrompt] = useState<LateCommitRegradePromptState | null>(null);

  const offer = useCallback(
    async (exceptionIds: number[]) => {
      if (!isInstructor || !assignment.has_autograder || exceptionIds.length === 0) return;
      const scan = async () => {
        try {
          const batchId = await enumerateExceptionRegradeCandidates(supabase, exceptionIds);
          if (batchId === null) return;
          const rows = await fetchRegradeCandidates(supabase, batchId);
          if (rows.length > 0) {
            setPrompt({ batchId, count: rows.length, cause: "exception" });
          }
        } catch (error) {
          toaster.create({
            title: "Could not check for late commits",
            description: getUserFacingErrorMessage(error, { role: errorRole }),
            type: "warning",
            action: { label: "Retry", onClick: () => void scan() }
          });
        }
      };
      await scan();
    },
    [supabase, isInstructor, assignment.has_autograder, errorRole]
  );

  return { prompt, closePrompt: useCallback(() => setPrompt(null), []), offer };
}
