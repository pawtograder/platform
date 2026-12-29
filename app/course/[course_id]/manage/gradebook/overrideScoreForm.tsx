"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";

import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { toaster } from "@/components/ui/toaster";
import { useGradebookController, useLinkToAssignment } from "@/hooks/useGradebook";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { getErrorMessage } from "@/lib/errorMessage";
import { reportUnexpectedError } from "@/lib/studentFacingErrorMessages";
import { GradebookColumnStudent } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, HStack, Heading, Input, Link, Separator, Text, VStack } from "@chakra-ui/react";
import { useEffect } from "react";
import { useForm } from "react-hook-form";

const CONVERT_MISSING_TO_ZERO_NOTE = "Missing value converted to 0";

export function OverrideScoreForm({
  studentGradebookColumn,
  onSuccess,
  isAutoCalculated,
  showWarning
}: {
  studentGradebookColumn: GradebookColumnStudent;
  onSuccess?: () => void;
  isAutoCalculated?: boolean;
  showWarning?: boolean;
}) {
  const gradebookController = useGradebookController();
  const errorRole = useStaffErrorRole();
  const linkToAssignment = useLinkToAssignment(
    studentGradebookColumn.gradebook_column_id,
    studentGradebookColumn.student_id
  );

  const {
    register,
    setFocus,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting, dirtyFields }
  } = useForm<Partial<GradebookColumnStudent>>({
    defaultValues: {
      is_droppable: studentGradebookColumn.is_droppable,
      is_excused: studentGradebookColumn.is_excused,
      is_missing: studentGradebookColumn.is_missing,
      score_override: studentGradebookColumn.score_override ?? undefined,
      score: studentGradebookColumn.score ?? undefined,
      score_override_note: studentGradebookColumn.score_override_note ?? ""
    }
  });

  // Watch form values for checkboxes
  const watchedValues = watch();
  const column = gradebookController.getGradebookColumn(studentGradebookColumn.gradebook_column_id);
  const renderer = gradebookController.getRendererForColumn(studentGradebookColumn.gradebook_column_id);
  const hadExistingOverride =
    studentGradebookColumn.score_override !== null && studentGradebookColumn.score_override !== undefined;
  const canResetOverride =
    hadExistingOverride || studentGradebookColumn.score_override_note?.trim() === CONVERT_MISSING_TO_ZERO_NOTE;

  useEffect(() => {
    if (isAutoCalculated) {
      setFocus("score_override");
    } else {
      setFocus("score");
    }
  }, [isAutoCalculated, setFocus]);

  // Override, Update and Reset all save here. A refused save (42501, e.g. Manage gradebook was turned
  // off for this TA's role) is expected, so it isn't sent to Sentry; the form stays open with the
  // typed values.
  const save = async (updates: Parameters<typeof gradebookController.updateGradebookColumnStudent>[1]) => {
    try {
      await gradebookController.updateGradebookColumnStudent(studentGradebookColumn.id, updates);
      onSuccess?.();
    } catch (e) {
      reportUnexpectedError(
        e,
        { operation: "update_gradebook_column_student", gradebook_column_student_id: studentGradebookColumn.id },
        { expected: ["42501"] }
      );
      toaster.error({ title: "Grade not saved", description: getErrorMessage(e, { role: errorRole }) });
    }
  };

  const onSubmit = async (values: Partial<GradebookColumnStudent>) => {
    // Normalize NaN values to null
    const normalizedScore = values.score !== undefined && Number.isNaN(values.score) ? null : values.score;
    const normalizedOverride =
      values.score_override !== undefined && Number.isNaN(values.score_override) ? null : values.score_override;

    // Only treat actual numeric values as present (not null from cleared inputs)
    const hasActualScore = typeof normalizedScore === "number" && normalizedScore !== null;
    const hasActualOverride = typeof normalizedOverride === "number" && normalizedOverride !== null;

    const forceMissingOff =
      (hasActualScore || hasActualOverride) &&
      studentGradebookColumn.score == null &&
      studentGradebookColumn.score_override == null &&
      studentGradebookColumn.is_missing;

    // Build clean update payload that omits undefined keys
    const updatePayload: Partial<GradebookColumnStudent> = {};

    if (values.is_droppable !== undefined) updatePayload.is_droppable = values.is_droppable;
    if (values.is_excused !== undefined) updatePayload.is_excused = values.is_excused;

    const effectiveMissing =
      values.is_missing !== undefined ? (forceMissingOff ? false : values.is_missing) : undefined;
    const effectiveScore =
      values.score !== undefined ? (values.is_missing && !forceMissingOff ? null : normalizedScore) : undefined;

    if (isAutoCalculated) {
      const trimmedNote = typeof values.score_override_note === "string" ? values.score_override_note.trim() : "";
      if (dirtyFields.score_override_note) {
        updatePayload.score_override_note = trimmedNote.length > 0 ? trimmedNote : null;
      } else if (!hasActualOverride) {
        if (hadExistingOverride || trimmedNote === CONVERT_MISSING_TO_ZERO_NOTE) {
          // Clearing an existing override (or saving with a stale Convert Missing to 0 note
          // and no override) clears the note unless staff explicitly edited it.
          updatePayload.score_override_note = null;
        } else {
          // Preserve a standalone staff note (e.g. on an excused cell with no score override).
          updatePayload.score_override_note = trimmedNote.length > 0 ? trimmedNote : null;
        }
      } else if (
        trimmedNote === CONVERT_MISSING_TO_ZERO_NOTE &&
        (dirtyFields.score_override || normalizedOverride !== 0)
      ) {
        // Drop the auto-generated Convert Missing to 0 note when replacing the 0 override
        // unless the staff member explicitly edited the note.
        updatePayload.score_override_note = null;
      } else {
        updatePayload.score_override_note = trimmedNote.length > 0 ? trimmedNote : null;
      }
    } else {
      // Manual columns have no override note input. Never wipe an existing custom staff note
      // (e.g. written via CLI `gradebook cells set`). Only clear the auto-generated
      // "Missing value converted to 0" note, or explicitly send `null` when no note was
      // present so a concurrent "Convert Missing to 0" write cannot leave a stale note behind.
      const existingNote = studentGradebookColumn.score_override_note?.trim() ?? "";
      const hasCustomNote = existingNote.length > 0 && existingNote !== CONVERT_MISSING_TO_ZERO_NOTE;
      if (
        !hasCustomNote &&
        (dirtyFields.score ||
          effectiveMissing === true ||
          !hasActualScore ||
          (existingNote === CONVERT_MISSING_TO_ZERO_NOTE && effectiveScore !== 0))
      ) {
        updatePayload.score_override_note = null;
      }
    }

    // Only include score/score_override/is_missing when explicitly set
    if (effectiveScore !== undefined) {
      updatePayload.score = effectiveScore;
    }
    if (values.score_override !== undefined) {
      updatePayload.score_override = normalizedOverride;
    }
    if (effectiveMissing !== undefined) {
      updatePayload.is_missing = effectiveMissing;
    }

    await save(updatePayload);
  };

  return (
    <Box as="form" onSubmit={handleSubmit(onSubmit)} minW="300px">
      <VStack gap={2} align="stretch">
        {!isAutoCalculated && (
          <HStack gap={2} align="stretch">
            <Field label="Score" errorText={errors.score?.message?.toString()} flexGrow={1}>
              {/* step after register: default step=1 blocks decimals (issue #533) */}
              <ReportBlock>
                <Input type="number" {...register("score", { valueAsNumber: true })} step="any" />
              </ReportBlock>
            </Field>
            {renderer && (
              <Field label="New Score" flexGrow={0} flexShrink={1}>
                <ReportBlock>
                  {renderer({
                    ...studentGradebookColumn,
                    score:
                      watchedValues.score === undefined || Number.isNaN(watchedValues.score) ? 0 : watchedValues.score,
                    max_score: column?.max_score ?? 0
                  })}
                </ReportBlock>
              </Field>
            )}
          </HStack>
        )}
        {isAutoCalculated && (
          <Box w="100%" border="1px solid" borderColor="border.warning" p={1} borderRadius="md">
            <HStack>
              <Separator flex="1" />
              <Heading size="sm" color="fg.warning">
                Override score from <ReportBlock>{studentGradebookColumn.score ?? "N/A"}</ReportBlock>
              </Heading>
              <Separator flex="1" />
            </HStack>
            {showWarning && (
              <Heading size="sm" color="fg.warning">
                This column is automatically calculated{" "}
                {linkToAssignment && (
                  <Link href={linkToAssignment} target="_blank" color="fg.info" tabIndex={-1}>
                    (View Submission)
                  </Link>
                )}
              </Heading>
            )}
            <Text fontSize="sm" color="fg.warning">
              {showWarning
                ? `There are very, very few cases where you should override the score. However, you CAN do so here. Note that other instructors and graders, AS WELL AS THE STUDENT${column?.instructor_only && !studentGradebookColumn.released ? " (once this staff-only column is released)" : ""} will see that it was overriden from the default calculated value. Your override will persist through recalculation.`
                : "This score was imported from an external source and you are overriding it. You and other graders will be able to see that it was overriden from the import, but students will not. Your override will persist through re-imports."}
            </Text>
            {showWarning && (
              <Text
                fontSize="sm"
                fontWeight="medium"
                color={
                  column?.instructor_only ? (studentGradebookColumn.released ? "fg.success" : "fg.muted") : "fg.success"
                }
              >
                {column?.instructor_only
                  ? studentGradebookColumn.released
                    ? "Student visibility: this override is visible to the student now."
                    : "Student visibility: this override is hidden from the student until this staff-only column is released."
                  : "Student visibility: this override is visible to the student immediately (overrides on calculated columns sync directly to the student view)."}
              </Text>
            )}
            <HStack gap={0}>
              <Field label="Score" errorText={errors.score_override?.message?.toString()} flex={1} minW="5em">
                <ReportBlock>
                  <Input
                    type="number"
                    {...register("score_override", { valueAsNumber: true })}
                    step="any"
                    placeholder={studentGradebookColumn.score?.toString()}
                  />
                </ReportBlock>
              </Field>
              {renderer && (
                <Field label="New Score" flexGrow={0} flexShrink={1}>
                  <ReportBlock>
                    {renderer({
                      ...studentGradebookColumn,
                      score:
                        watchedValues.score_override === undefined || Number.isNaN(watchedValues.score_override)
                          ? (watchedValues.score ?? 0)
                          : watchedValues.score_override,
                      max_score: column?.max_score ?? 0
                    })}
                  </ReportBlock>
                </Field>
              )}
              <Field label="Note" errorText={errors.score_override_note?.message?.toString()} flexGrow={20}>
                <ReportBlock>
                  <Input type="text" {...register("score_override_note")} />
                </ReportBlock>
              </Field>
            </HStack>
          </Box>
        )}
        <HStack justify="space-between">
          <HStack gap={4}>
            <Checkbox {...register("is_droppable")} checked={watchedValues.is_droppable ?? false}>
              Droppable
            </Checkbox>
            <Checkbox {...register("is_excused")} checked={watchedValues.is_excused ?? false}>
              Excused
            </Checkbox>
            <Checkbox {...register("is_missing")} checked={watchedValues.is_missing ?? false}>
              Missing
            </Checkbox>
          </HStack>
          <Button
            type="submit"
            loading={isSubmitting}
            colorPalette={showWarning ? "orange" : "green"}
            size="xs"
            alignSelf="end"
          >
            {showWarning ? "Override" : "Update"}
          </Button>
          {showWarning && (
            <Button
              size="xs"
              colorPalette="orange"
              variant="surface"
              disabled={isSubmitting || !canResetOverride}
              onClick={() =>
                save(canResetOverride ? { score_override: null, score_override_note: null } : { score_override: null })
              }
            >
              Reset
            </Button>
          )}
        </HStack>
      </VStack>
    </Box>
  );
}
