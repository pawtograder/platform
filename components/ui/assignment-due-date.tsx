"use client";

import type { AssignmentsForStudentDashboard } from "@/lib/studentGradeLabels";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import {
  useAssignmentDueDate,
  useAssignmentGroupForUser,
  useCourseController,
  useLateTokens
} from "@/hooks/useCourseController";
import { Assignment } from "@/utils/supabase/DatabaseTypes";
import { Box, Dialog, Heading, HStack, Icon, Text } from "@chakra-ui/react";
import { LuInfo } from "react-icons/lu";
import { DueDateDisplay } from "@/components/ui/due-date-display";
import { TZDate } from "@date-fns/tz";
import { addHours, isAfter } from "date-fns";
import { useState } from "react";
import { Alert } from "./alert";
import { Button } from "./button";
import { Skeleton } from "./skeleton";
import { useSuggestedDueDateEmphasisEnabled } from "@/hooks/useCourseFeatures";
import { getStudentFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { toaster } from "./toaster";
import { Tooltip } from "./tooltip";

function LateTokenButton({ assignment, compact = false }: { assignment: Assignment; compact?: boolean }) {
  const { private_profile_id, role } = useClassProfiles();
  const lateTokens = useLateTokens();
  const [open, setOpen] = useState(false);
  const course = role.classes;
  const [isLoading, setIsLoading] = useState(false);
  const { assignmentDueDateExceptions } = useCourseController();
  const assignment_group_id = useAssignmentGroupForUser({ assignment_id: assignment.id })?.id;
  const dueDate = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: private_profile_id,
    assignmentGroupId: assignment_group_id
  });
  const requireTokensBeforeDueDate = (assignment as Assignment & { require_tokens_before_due_date: boolean })
    .require_tokens_before_due_date;

  // Late tokens only ever move the hard `due_date`: `calculate_final_due_date` adds
  // `assignment_due_date_exceptions` on top of it, and `suggested_due_date` is a single static
  // column with no per-student exception mechanism at all. In a course that presents the suggested
  // date as "Due", calling this control "Extend Due Date" would therefore point at the one date it
  // cannot move. Name the thing it actually extends instead.
  const showSuggested = useSuggestedDueDateEmphasisEnabled() && Boolean(assignment.suggested_due_date);
  const deadlineNoun = showSuggested ? "resubmission deadline" : "due date";
  const deadlineNounTitle = showSuggested ? "Resubmission Deadline" : "Due Date";

  // Why the student cannot extend. In a header (`compact`) the sentence would wrap the row, so it
  // becomes an info icon with the sentence as its tooltip and accessible name. Chakra's `<Icon>`
  // renders `<svg aria-hidden="true">` by default, so focusability and the accessible name go on a
  // wrapper span rather than the `<svg>` itself (WCAG `aria-hidden-focus`).
  const note = (message: string) =>
    compact ? (
      <Tooltip content={message}>
        <Box
          as="span"
          display="inline-flex"
          alignItems="center"
          color="fg.muted"
          tabIndex={0}
          aria-label={message}
          role="img"
        >
          <Icon as={LuInfo} boxSize={3.5} aria-hidden />
        </Box>
      </Tooltip>
    ) : (
      <Text fontSize="sm" color="fg.muted">
        ({message})
      </Text>
    );

  if (assignment_group_id && assignment.max_late_tokens > 0 && dueDate?.isGroupDeadlineError) {
    return (
      <HStack gap={1.5} display="inline-flex">
        {note("Unable to verify group deadline or token usage.")}
        <Button size="2xs" variant="outline" onClick={() => dueDate.retryGroupDueDate?.()}>
          Retry
        </Button>
      </HStack>
    );
  }
  if (
    !lateTokens ||
    !dueDate ||
    (assignment_group_id && assignment.max_late_tokens > 0 && dueDate.isGroupTokensLoading)
  ) {
    return <Skeleton height="20px" width="80px" />;
  }
  const lateTokensUsedByStudent = lateTokens.reduce((a, b) => a + b.tokens_consumed, 0);
  const localLateTokensAppliedToAssignment = lateTokens
    .filter((e) => e.assignment_id === assignment.id)
    .map((e) => e.tokens_consumed)
    .reduce((a, b) => a + b, 0);
  const lateTokensAppliedToAssignment =
    assignment_group_id && typeof dueDate.lateTokensConsumed === "number"
      ? dueDate.lateTokensConsumed
      : localLateTokensAppliedToAssignment;
  // Gifted tokens are recorded as negative `tokens_consumed`, so a student in a course with no
  // allotment can still have a balance; only say the course gives none when that is all they have.
  if (course.late_tokens_per_student === 0 && lateTokensUsedByStudent >= 0) {
    return note("This course does not give late tokens. Contact your instructor if you need an extension.");
  }
  if (dueDate.isFinalizedEarly) {
    return note(`You may not extend the ${deadlineNoun} for this assignment as you finalized early`);
  }
  if (lateTokensUsedByStudent >= course.late_tokens_per_student) {
    return note("You have no remaining late tokens");
  }
  if (assignment.max_late_tokens === 0) {
    return note("Late tokens cannot be used on this assignment");
  }
  if (lateTokensAppliedToAssignment >= assignment.max_late_tokens) {
    return note(`You may not extend the ${deadlineNoun} for this assignment any further`);
  }

  // Use the calculated due date from the hook (which considers lab-based scheduling and extensions)
  if (!dueDate.dueDate) {
    return <Skeleton height="20px" width="80px" />;
  }

  if (isAfter(new TZDate(new Date()), dueDate.dueDate)) {
    if ((assignment as Assignment & { require_tokens_before_due_date: boolean }).require_tokens_before_due_date) {
      return compact ? (
        note(`Firm date: You have passed the ${deadlineNoun}`)
      ) : (
        <Text>(Firm date: You have passed the {deadlineNoun})</Text>
      );
    }
    return compact ? (
      note("Deadline passed: submitting will auto-apply a late token if you have one remaining")
    ) : (
      <Text>(Deadline passed: submitting will auto-apply a late token if you have one remaining)</Text>
    );
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(details) => {
        setOpen(details.open);
      }}
    >
      {compact && requireTokensBeforeDueDate ? (
        <Tooltip content={`Tokens must be applied before the ${deadlineNoun}.`}>
          <Dialog.Trigger asChild>
            <Button size="xs" variant="surface" colorPalette="yellow">
              Extend {deadlineNounTitle}
            </Button>
          </Dialog.Trigger>
        </Tooltip>
      ) : (
        <Dialog.Trigger asChild>
          <Button size="xs" variant="surface" colorPalette="yellow">
            Extend {deadlineNounTitle}
          </Button>
        </Dialog.Trigger>
      )}
      {requireTokensBeforeDueDate && !compact && (
        <Text fontSize="sm" color="fg.muted">
          Tokens must be applied before the {deadlineNoun}.
        </Text>
      )}
      <Dialog.Backdrop />
      <Dialog.Positioner>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Description>
              <Dialog.Title>
                Extend {deadlineNounTitle} For {assignment.title}
              </Dialog.Title>
              {requireTokensBeforeDueDate && (
                <>
                  You must apply token before <TimeZoneAwareDate date={dueDate.dueDate} format="MMM d, h:mm a" /> - once
                  the deadline passes you will no longer be able to apply tokens.{" "}
                </>
              )}
              The course late policy grants each student {course.late_tokens_per_student} late tokens. Each token
              extends the {deadlineNoun} by 24 hours.{" "}
              {requireTokensBeforeDueDate
                ? `Tokens are not automatically applied - to use them, you must use this form to apply them BEFORE the ${deadlineNoun} passes.`
                : `Tokens can be applied before the ${deadlineNoun} using this form, or will be automatically applied when you submit after it.`}{" "}
              You can apply up to {assignment.max_late_tokens} tokens to this assignment. You have already applied{" "}
              {lateTokensAppliedToAssignment} tokens to this assignment.
              {assignment.max_late_tokens > 1 && (
                <>
                  Note that to apply multiple tokens, you must use this form multiple times, always being sure to extend
                  the {deadlineNoun} before the previous one passes.
                </>
              )}
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body>
            <Heading size="sm">Late Tokens</Heading>
            <Text>You have {course.late_tokens_per_student - lateTokensUsedByStudent} late tokens remaining.</Text>
            <Text>You have {lateTokensAppliedToAssignment} late tokens applied to this assignment.</Text>
            {assignment_group_id && (
              <Text>
                This is a group assignment. You will extend the {deadlineNoun} for your whole group, and it is OK if not
                all group members have enough tokens. However, all group members will have a token deducted.
              </Text>
            )}
            <Text>
              You can extend the {deadlineNoun} for this assignment by up to{" "}
              {assignment.max_late_tokens - lateTokensAppliedToAssignment} more tokens. Each token extends the{" "}
              {deadlineNoun} by 24 hours.
            </Text>
            <Alert status="warning" mt={2}>
              <Text>
                Once you consume a late token, it is consumed immediately. You will not be able to undo this action.
              </Text>
              {assignment_group_id && <Text fontWeight="bold">All group members will have a token deducted.</Text>}
            </Alert>
            <Button
              variant="solid"
              colorPalette="red"
              w="100%"
              loading={isLoading}
              mt={4}
              onClick={async () => {
                try {
                  setIsLoading(true);
                  await assignmentDueDateExceptions.create({
                    assignment_id: assignment.id,
                    assignment_group_id,
                    class_id: course.id,
                    student_id: assignment_group_id ? null : private_profile_id,
                    hours: 24,
                    tokens_consumed: 1,
                    creator_id: private_profile_id
                  });

                  setOpen(false);
                  toaster.create({
                    title: "Late token consumed",
                    description: `The late token has been consumed and the ${deadlineNoun} has been extended by 24 hours.`,
                    type: "success"
                  });
                } catch (err) {
                  console.error(err);
                  toaster.create({
                    title: "Error consuming late token",
                    description: `${getStudentFacingErrorMessage(err)} If this keeps happening, contact your instructor.`,
                    type: "error"
                  });
                } finally {
                  setIsLoading(false);
                }
              }}
            >
              Consume a late token for a 24 hour extension
            </Button>
          </Dialog.Body>
        </Dialog.Content>
      </Dialog.Positioner>
    </Dialog.Root>
  );
}
export function AssignmentDueDate({
  assignment,
  showLateTokenButton = false,
  showDue = false,
  compact = false
}: {
  assignment: Assignment;
  showLateTokenButton?: boolean;
  showTimeZone?: boolean;
  showDue?: boolean;
  /** One line for a header: the extension note and the token rule move into tooltips. */
  compact?: boolean;
}) {
  const { private_profile_id } = useClassProfiles();
  const ourAssignmentGroup = useAssignmentGroupForUser({ assignment_id: assignment.id });
  const showSuggestedDueDate = useSuggestedDueDateEmphasisEnabled();
  const {
    dueDate,
    originalDueDate,
    hoursExtended,
    lateTokensConsumed,
    isGroupDueDateLoading,
    isGroupDueDateError,
    retryGroupDueDate
  } = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: private_profile_id,
    assignmentGroupId: ourAssignmentGroup?.id
  });
  if (ourAssignmentGroup?.id && isGroupDueDateError) {
    return (
      <HStack gap={1.5} display="inline-flex">
        <Text fontSize="sm" color="fg.muted">
          Unable to verify group deadline
        </Text>
        <Button size="2xs" variant="outline" onClick={() => retryGroupDueDate?.()}>
          Retry
        </Button>
      </HStack>
    );
  }
  if (!dueDate || !originalDueDate || (ourAssignmentGroup?.id && isGroupDueDateLoading)) {
    return <Skeleton height="20px" width="80px" />;
  }
  return (
    <DueDateDisplay
      suggestedDueDate={assignment.suggested_due_date}
      showSuggested={showSuggestedDueDate}
      showDueLabel={showDue}
      // `dueDateNode` renders it; `dueDate` is the value behind that node, so the component can
      // tell whether the suggested date actually precedes this student's effective deadline.
      dueDate={dueDate}
      dueDateNode={
        <Text minWidth={0} data-visual-test="transparent" data-visual-placeholder="date">
          <TimeZoneAwareDate date={dueDate} format="MMM d, h:mm a" visualPlaceholder="date" />
        </Text>
      }
      trailing={
        <>
          {hoursExtended > 0 &&
            (compact ? (
              <Tooltip content={`${hoursExtended}-hour extension applied, ${lateTokensConsumed} late tokens consumed`}>
                <Text>(+{hoursExtended}h)</Text>
              </Tooltip>
            ) : (
              <Text>
                ({hoursExtended}-hour extension applied, {lateTokensConsumed} late tokens consumed)
              </Text>
            ))}
          {showLateTokenButton && <LateTokenButton assignment={assignment} compact={compact} />}
        </>
      }
    />
  );
}

/**
 * Resolves the due date for a student's self-review row on the Assignments dashboard.
 *
 * Uses the authoritative `review_assignments.due_date` returned by the dashboard RPC
 * (`review_assignment_due_date`), which already accounts for `release_at`, extensions,
 * early finalization, and instructor overrides (#1051). Falls back to `due_date + offset`
 * only if `review_assignment_due_date` is absent — without re-running `useAssignmentDueDate`,
 * since `assignment.due_date` from the RPC already reflects `calculate_final_due_date`.
 */
export function resolveSelfReviewDashboardDueDate(
  assignment: Pick<
    AssignmentsForStudentDashboard,
    "review_assignment_due_date" | "due_date" | "self_review_deadline_offset"
  >
): Date | undefined {
  if (assignment.review_assignment_due_date) {
    return new Date(assignment.review_assignment_due_date);
  }
  if (assignment.due_date) {
    return addHours(new Date(assignment.due_date), assignment.self_review_deadline_offset ?? 0);
  }
  return undefined;
}

/**
 * Whether a student's self-review row on the Assignments dashboard should show as submitted (#527).
 * Prefers `review_assignments.completed_at` and falls back to `submission_reviews.completed_at`.
 */
export function isSelfReviewDashboardSubmitted(
  assignment: Pick<AssignmentsForStudentDashboard, "review_assignment_completed_at" | "submission_review_completed_at">
): boolean {
  return Boolean(assignment.review_assignment_completed_at || assignment.submission_review_completed_at);
}

export function SelfReviewDueDate({
  assignment
}: {
  assignment: AssignmentsForStudentDashboard;
  showTimeZone?: boolean;
}) {
  const selfReviewDueDate = resolveSelfReviewDashboardDueDate(assignment);
  if (!selfReviewDueDate) {
    return <Skeleton height="20px" width="80px" />;
  }
  return (
    <HStack gap={1}>
      <Text>
        <TimeZoneAwareDate date={selfReviewDueDate} format="MMM d, h:mm a" />
      </Text>
    </HStack>
  );
}
