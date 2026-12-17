"use client";
import { Field as BaseField, type FieldProps } from "@/components/ui/field";
import {
  Accordion,
  Box,
  CardBody,
  CardHeader,
  CardRoot,
  CardTitle,
  Checkbox,
  Field as CkField,
  Fieldset,
  HStack,
  Input,
  NativeSelectField,
  NativeSelectRoot,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { Controller, FieldErrors, FieldValues } from "react-hook-form";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { toaster } from "@/components/ui/toaster";
import { summarizeInvalidFields } from "@/lib/assignmentFormErrors";
import { calculateLabBasedDueDate } from "@/lib/labDueDate";
import { appendTimezoneOffset, parseZonedFormDate, toDateTimeLocalValue } from "@/lib/utils";
import {
  Assignment,
  GradingAssignmentDefaultProfile,
  UserRoleWithPrivateProfileAndUser
} from "@/utils/supabase/DatabaseTypes";
import { TZDate } from "@date-fns/tz";
import { addMinutes } from "date-fns";
import { UseFormReturnType } from "@refinedev/react-hook-form";
import { useList, useOne } from "@refinedev/core";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LuCheck } from "react-icons/lu";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useCourse, useCourseController } from "@/hooks/useCourseController";
import { LabSection, LabSectionMeeting } from "@/utils/supabase/DatabaseTypes";
import { useFeatureEnabled, useSuggestedDueDateEmphasisEnabled } from "@/hooks/useCourseFeatures";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import {
  useIsTableControllerReady,
  useListTableControllerValues,
  useTableControllerTableValues
} from "@/lib/TableController";
import {
  FORGEJO_UNSUPPORTED_SETTINGS,
  forgejoSettingState,
  repoModeUnavailableReason,
  submissionModeUnavailableReason
} from "@/lib/gitProviderOptions";
import RepositoryHostPicker, { useSavedAssignment, useSelectedGitProvider } from "./repositoryHostPicker";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

type GradingAssigneePool = "graders" | "instructors" | "instructors_and_graders" | "lab_leaders" | "group_mentors";

type GradingCcEmails = {
  emails: string[];
};

export const MAX_REVIEW_DUE_HOURS = 8_760;
// Cap reminder intervals below the 30-day (720h) recipient lookback window with a 48h
// cron margin so a newly overdue review can never age out before its first reminder.
export const MAX_REMINDER_INTERVAL_HOURS = 672;

export type AssignmentFormValues = Omit<
  Assignment,
  "grading_default_profile_id" | "auto_assign_assignee_pool" | "auto_assign_grader_subset_private_profile_ids"
> & {
  grading_default_profile_id: number | null;
  auto_assign_assignee_pool: GradingAssigneePool;
  auto_assign_grader_subset_private_profile_ids: string[];
  late_grading_reply_to: string | null;
  late_grading_cc_emails: GradingCcEmails;
  eval_config?: "base_only" | "use_eval";
  deadline_offset?: number | null;
  allow_early?: boolean | null;
};

/** Coerce number inputs so toggling visibility never leaves `NaN` in form state (NaN breaks `??` fallbacks). */
export const numberInputValueAs = (emptyFallback: number | null) => (value: unknown) => {
  if (value === "" || value === null || value === undefined) {
    return emptyFallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : emptyFallback;
};

export const normalizeCcEmails = (value: unknown): GradingCcEmails => {
  if (value && typeof value === "object" && "emails" in value) {
    const emails = (value as { emails?: unknown }).emails;
    if (Array.isArray(emails)) {
      return {
        emails: emails
          .filter((email): email is string => typeof email === "string")
          .map((email) => email.trim())
          .filter((email) => email.length > 0)
      };
    }
  }
  return { emails: [] };
};

/** Parses JSON/array values from API into unique private profile ids for the grader rotator whitelist. */
export function normalizeProfileIdSubset(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [
    ...new Set(
      value
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    )
  ];
}

/**
 * Form-local Field wrapper. For `orientation="horizontal"` it lays the field out as a
 * 3-column grid — label | control | helper/error — so that across every field in a section
 * the labels, inputs, and helper text line up in consistent columns. Vertical fields (e.g.
 * checkboxes) fall through to the shared Field unchanged. Scoped to this form so the shared
 * `@/components/ui/field` (used elsewhere) is untouched.
 */
function Field({ orientation, ...props }: FieldProps) {
  if (orientation !== "horizontal") {
    return <BaseField orientation={orientation} {...props} />;
  }
  const { label, children, helperText, errorText, optionalText, required, invalid, ...rest } = props;
  return (
    <CkField.Root
      required={required}
      invalid={invalid}
      display="grid"
      gridTemplateColumns={{ base: "1fr", md: "minmax(150px, 220px) minmax(0, 1fr) minmax(0, 1.1fr)" }}
      alignItems="start"
      columnGap={4}
      rowGap={1}
      {...rest}
    >
      {label ? (
        <CkField.Label m={0} pt={2}>
          {label}
          <CkField.RequiredIndicator fallback={optionalText} />
        </CkField.Label>
      ) : (
        <span />
      )}
      <Box minW={0} w="100%">
        {children}
      </Box>
      <Box minW={0} gridColumn={{ base: "1", md: "3" }}>
        {helperText ? <CkField.HelperText mt={0}>{helperText}</CkField.HelperText> : null}
        {errorText ? <CkField.ErrorText>{errorText}</CkField.ErrorText> : null}
      </Box>
    </CkField.Root>
  );
}

// Helper function to calculate effective due date for a lab section.
// Delegates to lib/labDueDate, the single implementation shared with useAssignmentDueDate,
// CourseController.calculateEffectiveDueDate and calculate_effective_due_date -- so the deadline
// this preview promises the instructor is the one students are actually held to. The previous
// local copy built its timestamps with `new TZDate("<date>T<time>", tz)`, which parses a
// timezone-less string as UTC and therefore previewed the wrong wall-clock time.
function calculateLabSectionDueDate(
  labSection: LabSection,
  labSectionMeetings: LabSectionMeeting[],
  originalDueDate: Date,
  minutesDueAfterLab: number,
  timezone: string
): Date | null {
  return calculateLabBasedDueDate({
    meetings: labSectionMeetings.filter((meeting) => meeting.lab_section_id === labSection.id),
    endTime: labSection.end_time,
    timeZone: timezone,
    assignmentDueDate: originalDueDate,
    minutesDueAfterLab
  });
}

function LabDueDatePreview({ form, timezone }: { form: UseFormReturnType<AssignmentFormValues>; timezone: string }) {
  const dueDate = form.watch("due_date");
  const minutesDueAfterLab = form.watch("minutes_due_after_lab");
  const controller = useCourseController();
  const labSections = useTableControllerTableValues(controller.labSections);
  const labSectionMeetings = useTableControllerTableValues(controller.labSectionMeetings);

  if (
    !dueDate ||
    minutesDueAfterLab === null ||
    minutesDueAfterLab === undefined ||
    minutesDueAfterLab === "" ||
    labSections.length === 0
  ) {
    return (
      <Field
        label="Lab Section Due Date Preview"
        helperText="Shows when the assignment will be due for each lab section"
        w="100%"
      >
        <Box p="3" bg="bg.info" borderRadius="md" w="100%">
          <Text fontSize="sm" color="fg.muted">
            {!dueDate && "Set a due date to see lab section preview"}
            {dueDate &&
              (minutesDueAfterLab === null || minutesDueAfterLab === undefined || minutesDueAfterLab === "") &&
              "Set minutes due after lab to see preview"}
            {dueDate &&
              minutesDueAfterLab !== null &&
              minutesDueAfterLab !== undefined &&
              minutesDueAfterLab !== "" &&
              labSections.length === 0 &&
              "No lab sections found"}
          </Text>
        </Box>
      </Field>
    );
  }

  const originalDueDate = new TZDate(dueDate, timezone);

  return (
    <Field label="Lab Section Due Date Preview" helperText="Shows when the assignment will be due for each lab section">
      <Box borderWidth="1px" borderColor="border.info" borderRadius="md" overflow="hidden">
        <Table.Root size="sm" variant="outline" striped w="100%">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader py="2" fontSize="xs" fontWeight="semibold" bg="bg.info">
                Lab Section
              </Table.ColumnHeader>
              <Table.ColumnHeader py="2" fontSize="xs" fontWeight="semibold" textAlign="right" bg="bg.info">
                Effective Due Date
              </Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {labSections.map((labSection) => {
              const effectiveDueDate = calculateLabSectionDueDate(
                labSection,
                labSectionMeetings,
                originalDueDate,
                minutesDueAfterLab,
                timezone
              );

              return (
                <Table.Row key={labSection.id}>
                  <Table.Cell py="1.5" fontSize="sm" fontWeight="medium">
                    {labSection.name}
                  </Table.Cell>
                  <Table.Cell
                    py="1.5"
                    fontSize="sm"
                    textAlign="right"
                    color={effectiveDueDate ? "fg.default" : "fg.error"}
                    fontWeight={effectiveDueDate ? "normal" : "semibold"}
                  >
                    {effectiveDueDate ? (
                      <TimeZoneAwareDate date={effectiveDueDate} format="full" />
                    ) : (
                      "No lab meeting before due date"
                    )}
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table.Root>
      </Box>
    </Field>
  );
}

function GroupConfigurationSubform({
  form,
  timezone
}: {
  form: UseFormReturnType<AssignmentFormValues>;
  timezone: string;
}) {
  const [withGroups, setWithGroups] = useState<boolean>(() => {
    const groupConfig = form.getValues("group_config");
    return groupConfig === "groups" || groupConfig === "both";
  });
  const groupConfig = form.watch("group_config");
  useEffect(() => {
    setWithGroups(groupConfig === "groups" || groupConfig === "both");
  }, [groupConfig]);

  const {
    register,
    getValues,
    control,
    formState: { errors }
  } = form;

  const { onChange: onGroupConfigChange, ...groupConfigRegisterRest } = register("group_config", { required: true });

  return (
    <CardRoot>
      <CardHeader>
        <CardTitle>Groups</CardTitle>
        <Text fontSize="sm" color="fg.muted">
          Whether students submit individually or as a group, group size limits, and how groups are formed.
        </Text>
      </CardHeader>
      <CardBody gap="5px">
        <Fieldset.Content>
          <Field
            orientation="horizontal"
            label="Submission type"
            helperText="Choose whether students submit individually or as a group."
            errorText={errors.group_config?.message?.toString()}
            invalid={errors.group_config ? true : false}
            required={true}
          >
            <NativeSelectRoot>
              <NativeSelectField
                {...groupConfigRegisterRest}
                onChange={(e) => {
                  onGroupConfigChange(e);
                  setWithGroups(e.target.value !== "individual");
                }}
              >
                <option value="individual">Individual Submissions Only</option>
                <option value="groups">Group Submissions Only</option>
                <option value="both">Individual or Group Submissions</option>
              </NativeSelectField>
            </NativeSelectRoot>
          </Field>
        </Fieldset.Content>
        {withGroups && (
          <>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Minimum group size"
                helperText="The minimum number of students allowed in a group"
                errorText={errors.min_group_size?.message?.toString()}
                invalid={errors.min_group_size ? true : false}
                required={withGroups}
              >
                <Input
                  type="number"
                  {...register("min_group_size", {
                    required:
                      getValues("group_config") === "groups" || getValues("group_config") === "both"
                        ? "This is required for group assignments"
                        : false,
                    min: { value: 1, message: "Minimum group size must be at least 1" }
                  })}
                />
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Maximum group size"
                helperText="The maximum number of students allowed in a group"
                errorText={errors.max_group_size?.message?.toString()}
                invalid={errors.max_group_size ? true : false}
                required={withGroups}
              >
                <Input
                  type="number"
                  {...register("max_group_size", {
                    required:
                      getValues("group_config") === "groups" || getValues("group_config") === "both"
                        ? "This is required for group assignments"
                        : false,
                    min: { value: 1, message: "Maximum group size must be at least 1" }
                  })}
                />
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Group formation method"
                helperText="Choose whether students can form their own groups or if all groups will be assigned by instructors"
                errorText={errors.allow_student_formed_groups?.message?.toString()}
                invalid={errors.allow_student_formed_groups ? true : false}
                required={withGroups}
              >
                <Controller
                  name="allow_student_formed_groups"
                  control={control}
                  render={({ field }) => (
                    // The select has no empty option, so an unset value (new
                    // assignment, or a legacy row with null) must still render a
                    // concrete choice. Treat anything other than `true` as
                    // "Instructor only" — matching how the rest of the app reads
                    // this column (`allow_student_formed_groups !== true`). A null
                    // value is therefore valid (= instructor-formed), so no
                    // required validation is needed.
                    <NativeSelectRoot>
                      <NativeSelectField
                        name={field.name}
                        ref={field.ref}
                        value={field.value === true ? "true" : "false"}
                        onBlur={field.onBlur}
                        onChange={(e) => field.onChange(e.target.value === "true")}
                      >
                        <option value="true">Students can form groups</option>
                        <option value="false">Instructor only</option>
                      </NativeSelectField>
                    </NativeSelectRoot>
                  )}
                />
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Group formation deadline"
                helperText="Optional: the deadline by which groups must be formed. If set, students will not be able to change groups after this deadline; leave empty for no deadline."
                errorText={errors.group_formation_deadline?.message?.toString()}
                invalid={errors.group_formation_deadline ? true : false}
              >
                <Controller
                  name="group_formation_deadline"
                  control={control}
                  rules={{ required: false }}
                  render={({ field }) => {
                    const localValue = toDateTimeLocalValue(field.value, timezone);
                    return (
                      <Input
                        type="datetime-local"
                        value={localValue || ""}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                      />
                    );
                  }}
                />
              </Field>
            </Fieldset.Content>
          </>
        )}
      </CardBody>
    </CardRoot>
  );
}

function LabDueDateSubform({ form }: { form: UseFormReturnType<AssignmentFormValues> }) {
  const [withLabDueDate, setWithLabDueDate] = useState<boolean>(() => {
    const minutesDueAfterLab = form.getValues("minutes_due_after_lab");
    return minutesDueAfterLab !== null && minutesDueAfterLab !== undefined;
  });

  const { role: classRole } = useClassProfiles();
  const course = classRole.classes;
  const timezone = course.time_zone || "America/New_York";

  const {
    register,
    watch,
    formState: { errors }
  } = form;

  // Watch for changes to minutes_due_after_lab to handle form reset/loading
  useEffect(() => {
    const subscription = watch((value, { name }) => {
      if (name === "minutes_due_after_lab" || !name) {
        const minutesDueAfterLab = value.minutes_due_after_lab;
        setWithLabDueDate(minutesDueAfterLab !== null && minutesDueAfterLab !== undefined && minutesDueAfterLab !== "");
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  return (
    <>
      <Fieldset.Content>
        <Field helperText="When enabled, the assignment due date will be calculated as a number of minutes after the student's most recent lab section meeting before the original due date. This allows for flexible due dates that align with each student's lab schedule.">
          <Checkbox.Root
            checked={withLabDueDate}
            onCheckedChange={(checked) => {
              setWithLabDueDate(!!checked.checked);
              if (!checked.checked) {
                // Clear the minutes_due_after_lab field when unchecked
                form.setValue("minutes_due_after_lab", null, { shouldDirty: true });
              } else {
                // Set a default value when checked - use string since valueAsNumber will convert it
                form.setValue("minutes_due_after_lab", "60", { shouldValidate: true, shouldDirty: true });
              }
            }}
          >
            <Checkbox.HiddenInput />
            <Checkbox.Control>
              <LuCheck />
            </Checkbox.Control>
            <Checkbox.Label>Custom due date based on lab meeting time</Checkbox.Label>
          </Checkbox.Root>
        </Field>
      </Fieldset.Content>
      {withLabDueDate && (
        <Fieldset.Content>
          <Field
            orientation="horizontal"
            label="Minutes due after lab meeting"
            helperText="The number of minutes after the lab meeting ends when the assignment becomes due. For example, 60 minutes means the assignment is due 1 hour after the lab meeting ends."
            errorText={errors.minutes_due_after_lab?.message?.toString()}
            invalid={errors.minutes_due_after_lab ? true : false}
            required={withLabDueDate}
          >
            <Input
              type="number"
              {...register("minutes_due_after_lab", {
                required: withLabDueDate ? "This is required when using lab-based due dates" : false,
                min: { value: 0, message: "Minutes must be at least 0" },
                valueAsNumber: true
              })}
            />
          </Field>
        </Fieldset.Content>
      )}
      {withLabDueDate && (
        <Fieldset.Content>
          <LabDueDatePreview form={form} timezone={timezone} />
        </Fieldset.Content>
      )}
    </>
  );
}

function SelfEvaluationSubform({
  form,
  timezone
}: {
  form: UseFormReturnType<AssignmentFormValues>;
  timezone: string;
}) {
  const [withEval, setWithEval] = useState<boolean>(false);
  const [allowEarly, setAllowEarly] = useState<boolean>(form.getValues("allow_early") == true);

  const {
    register,
    getValues,
    watch,
    control,
    formState: { errors }
  } = form;

  // capture eval state changes with delayed loading
  useEffect(() => {
    const subscription = watch((value, { name }) => {
      if (name === "eval_config" || !name) {
        setWithEval(value.eval_config === "use_eval");
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  useEffect(() => {
    const subscription = watch((value, { name }) => {
      if (name === "allow_early" || !name) {
        setAllowEarly(value.allow_early);
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  return (
    <CardRoot>
      <CardHeader>
        <CardTitle>Self-evaluation</CardTitle>
        <Text fontSize="sm" color="fg.muted">
          Optionally require students to complete a self-evaluation after this assignment&apos;s deadline.
        </Text>
      </CardHeader>
      <CardBody gap="5px">
        <Fieldset.Content>
          <Field
            orientation="horizontal"
            label="Require self-evaluation"
            errorText={errors.eval_config?.message?.toString()}
            invalid={errors.eval_config ? true : false}
            required={true}
          >
            <NativeSelectRoot {...register("eval_config", { required: true })}>
              <NativeSelectField
                name="eval_config"
                onChange={(e) => {
                  setWithEval(e.target.value == "use_eval");
                }}
              >
                <option value="base_only">Assignment only</option>
                <option value="use_eval">Assignment and self-evaluation</option>
              </NativeSelectField>
            </NativeSelectRoot>
          </Field>
        </Fieldset.Content>
        {withEval && (
          <>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Hours due after this assignment"
                helperText="The number of hours between this assignment's deadline and when the self-evaluation is due"
                errorText={errors.deadline_offset?.message?.toString()}
                invalid={errors.deadline_offset ? true : false}
                required={withEval}
              >
                <Input
                  type="number"
                  {...register("deadline_offset", {
                    required:
                      getValues("eval_config") === "use_eval"
                        ? "This is required for self evaluation assignments"
                        : false,
                    min: { value: 0, message: "Offset must be a positive number" }
                  })}
                />
              </Field>
            </Fieldset.Content>
            <Field
              helperText="Students can submit the self-evaluation before this assignment's deadline"
              required={withEval}
            >
              <Checkbox.Root {...register("allow_early")} checked={allowEarly}>
                <Checkbox.HiddenInput />
                <Checkbox.Control>
                  {" "}
                  <LuCheck />
                </Checkbox.Control>
                <Checkbox.Label>Allow early submission</Checkbox.Label>
              </Checkbox.Root>
            </Field>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label={`Release self-evaluation at (${timezone}, optional)`}
                helperText="If set, the self-evaluation is released to all students at this wall-clock time, ignoring per-student due-date exceptions. Leave blank to release when this assignment's due date passes."
              >
                <Controller
                  name="self_review_release_at"
                  control={control}
                  render={({ field }) => {
                    const raw = field.value as string | null | undefined;
                    const localValue = toDateTimeLocalValue(raw, timezone);
                    return (
                      <Input
                        type="datetime-local"
                        value={localValue}
                        onChange={(e) => field.onChange(e.target.value || null)}
                        onBlur={field.onBlur}
                      />
                    );
                  }}
                />
              </Field>
            </Fieldset.Content>
          </>
        )}
      </CardBody>
    </CardRoot>
  );
}

function RepositoryConfigurationSubform({ form }: { form: UseFormReturnType<AssignmentFormValues> }) {
  const { course_id } = useParams();
  const {
    register,
    control,
    watch,
    formState: { errors }
  } = form;

  const repoMode = watch("repo_mode") ?? "template_only_staff";
  const requirePR = watch("protect_require_pull_request") ?? false;
  // Forgejo (#1091) disables what staging only does on GitHub. A saved Forgejo assignment keeps
  // showing its stored values instead of having them changed here.
  const provider = useSelectedGitProvider(form);
  const saved = useSavedAssignment(form);
  const forgejoSetting = forgejoSettingState(provider, saved);
  const repoModeOption = (mode: string, label: string) => {
    const reason = repoModeUnavailableReason(provider, mode, saved);
    return (
      <option value={mode} disabled={!!reason}>
        {label}
        {reason ? ` (${reason})` : ""}
      </option>
    );
  };

  // Source assignment options for the fork-from-prior mode (issue #700).
  // Exclude the current assignment when editing to prevent self-references,
  // and exclude any assignment that doesn't have per-student repos to fork.
  // We filter the no-repo modes client-side because @refinedev/supabase emits
  // a malformed PostgREST filter for `operator: "nin"` (missing parens around
  // the value list), which PostgREST then rejects with a parse error.
  const currentId = form.getValues("id");
  const { data: priorAssignments } = useList<Assignment>({
    resource: "assignments",
    queryOptions: { enabled: !!course_id && repoMode === "fork_from_prior_assignment" },
    filters: [{ field: "class_id", operator: "eq", value: Number.parseInt(course_id as string) }],
    pagination: { pageSize: 1000 }
  });
  // The provider trigger refuses a fork source on another host (#1091).
  const eligibleSourceAssignments = priorAssignments?.data?.filter(
    (a) => a.repo_mode !== "none" && a.repo_mode !== "no_submission" && (a.git_provider ?? "github") === provider
  );

  // Branch protection only makes sense when a repository is actually created, and
  // the same is true of the autograder: it runs as a GitHub Actions workflow inside
  // the student repo, so there is nowhere for it to run without one.
  const noRepoMode = repoMode === "none" || repoMode === "no_submission";
  const protectionDisabled = noRepoMode || forgejoSetting.disabled;
  // PR submissions are ingested by the PR webhook and never produce grader_results,
  // so PR mode cannot have an autograder either. Both save paths coerce the persisted
  // value; mirroring it here keeps the checkbox and the fork-agreement warning below
  // agreeing with what will actually be written.
  const autograderDisabled = noRepoMode || watch("submission_mode") === "pr";
  // Shown as unchecked while a no-repo or PR mode is selected, WITHOUT writing the form
  // value. Forcing the value to false in an effect was a one-way door: flipping repo_mode
  // to 'none' and back left it false with the checkbox re-enabled and unchecked, silently
  // turning a mode experiment into a repo-only assignment. Both save paths already coerce
  // the persisted value, so display is all that is needed here.
  const autograderChecked = !autograderDisabled && watch("has_autograder") !== false;
  // Forgejo runs grade.yml in Forgejo Actions (#1239), so the GitHub wording below doesn't apply.
  const isForgejo = provider === "forgejo";
  // fork-from-prior adopts the SOURCE assignment's handout repo and forks each
  // student's source-assignment repo, so the two assignments share one handout
  // and cannot disagree about the autograder. Surface the clash here rather than
  // letting assignment-create-handout-repo reject the save.
  const sourceAssignmentId = watch("source_assignment_id");
  const selectedSource =
    repoMode === "fork_from_prior_assignment" && sourceAssignmentId
      ? eligibleSourceAssignments?.find((a) => a.id === Number(sourceAssignmentId))
      : undefined;
  const forkAutograderMismatch = !!selectedSource && (selectedSource.has_autograder !== false) !== autograderChecked;

  return (
    <CardRoot>
      <CardHeader>
        <CardTitle>Student Repositories</CardTitle>
      </CardHeader>
      <CardBody gap="5px">
        <RepositoryHostPicker form={form} />
        <Fieldset.Content>
          <Field
            label="Repository configuration"
            helperText="How student repositories are created and what they can see of the handout."
            errorText={errors.repo_mode?.message?.toString()}
            invalid={errors.repo_mode ? true : false}
            required={true}
          >
            <NativeSelectRoot>
              <NativeSelectField {...register("repo_mode", { required: true })}>
                <option value="template_only_staff">Template repo (staff-only) — students get fresh copies</option>
                {repoModeOption(
                  "template_with_student_forks",
                  "Template repo (visible to students) — students fork it"
                )}
                {repoModeOption("fork_from_prior_assignment", "Fork from prior assignment — multi-checkpoint workflow")}
                {repoModeOption("none", "No repository — students upload submission files directly")}
                {repoModeOption(
                  "no_submission",
                  "No submission — graded manually, no artifact (e.g. presentations, oral exams)"
                )}
              </NativeSelectField>
            </NativeSelectRoot>
          </Field>
        </Fieldset.Content>
        {repoMode === "fork_from_prior_assignment" && (
          <Fieldset.Content>
            <Field
              label="Source assignment"
              helperText="Each student's repository on this assignment will be a fork of their own repository on the chosen source assignment."
              errorText={errors.source_assignment_id?.message?.toString()}
              invalid={errors.source_assignment_id ? true : false}
              required={true}
            >
              <NativeSelectRoot>
                <NativeSelectField
                  {...register("source_assignment_id", {
                    required: "Required when forking from a prior assignment",
                    valueAsNumber: true
                  })}
                >
                  <option value="">Select an assignment...</option>
                  {eligibleSourceAssignments
                    ?.filter((a) => a.id !== currentId)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.title}
                      </option>
                    ))}
                </NativeSelectField>
              </NativeSelectRoot>
            </Field>
          </Fieldset.Content>
        )}
        <Box mt={3}>
          <Text fontWeight="medium" mb={1} color={autograderDisabled ? "fg.subtle" : "fg.default"}>
            Autograder
          </Text>
          <Text fontSize="sm" color="fg.muted" mb={3}>
            {noRepoMode
              ? "The autograder runs as a GitHub Actions workflow in the student repository, so it is unavailable for assignments with no repository."
              : autograderDisabled
                ? "Pull-request submissions are graded without GitHub Actions, so the autograder is unavailable in pull-request mode."
                : isForgejo
                  ? "Whether student pushes are graded automatically."
                  : "Whether student pushes are graded automatically by GitHub Actions."}
          </Text>
          <Fieldset.Content>
            <Field
              helperText={
                autograderDisabled
                  ? undefined
                  : isForgejo
                    ? autograderChecked
                      ? "Handout and student repositories include the grading workflow (.github/workflows/grade.yml), and student pushes run it in Forgejo Actions."
                      : "Handout and student repositories are created WITHOUT the grading workflow, so no Forgejo Actions run. Each push to the default branch of a student repository creates a submission for you to grade by hand."
                    : autograderChecked
                      ? "Handout and student repositories include the grading workflow (.github/workflows/grade.yml), and a push with #submit in the commit message runs it."
                      : "Handout and student repositories are created WITHOUT the grading workflow, so no GitHub Actions run and students never see a failing check. Every push to the student repository creates a submission for you to grade by hand — no #submit needed. A solution repository is still created for your reference solution and grading notes."
              }
            >
              {forkAutograderMismatch && (
                <Text fontSize="sm" color="fg.error" mb={2}>
                  This assignment forks from &quot;{selectedSource?.title}&quot;, so both share that assignment&apos;s
                  handout repository and must have the same autograder setting. &quot;{selectedSource?.title}&quot; has
                  the autograder {selectedSource?.has_autograder === false ? "disabled" : "enabled"}
                  {autograderDisabled
                    ? ", and this assignment cannot have one in its current mode. Pick a different source assignment, or a repository configuration that gives this assignment its own handout."
                    : ", so this assignment must too. Saving will fail until they match."}
                </Text>
              )}
              <Controller
                name="has_autograder"
                control={control}
                render={({ field }) => (
                  <Checkbox.Root
                    checked={autograderChecked}
                    disabled={autograderDisabled}
                    onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                  >
                    <Checkbox.HiddenInput />
                    <Checkbox.Control>
                      <LuCheck />
                    </Checkbox.Control>
                    <Checkbox.Label>
                      {isForgejo ? "Enable autograder" : "Enable autograder (GitHub Actions)"}
                    </Checkbox.Label>
                  </Checkbox.Root>
                )}
              />
            </Field>
          </Fieldset.Content>
        </Box>
        <Box mt={3}>
          <Text fontWeight="medium" mb={1} color={protectionDisabled ? "fg.subtle" : "fg.default"}>
            Branch Protection
          </Text>
          <Text fontSize="sm" color="fg.muted" mb={3}>
            {protectionDisabled
              ? repoMode === "no_submission"
                ? "Branch protection is unavailable: this assignment has no repository and no student submission."
                : noRepoMode
                  ? "Branch protection is unavailable when the assignment has no repository."
                  : FORGEJO_UNSUPPORTED_SETTINGS.branch_protection
              : "Rules applied to the default branch of every student/group repository for this assignment."}
          </Text>
          <Fieldset.Content>
            <Field helperText="Block force-pushes (non-fast-forward updates) to the default branch.">
              <Controller
                name="protect_block_force_push"
                control={control}
                render={({ field }) => (
                  <Checkbox.Root
                    checked={!forgejoSetting.forceOff && field.value !== false}
                    disabled={protectionDisabled}
                    onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                  >
                    <Checkbox.HiddenInput />
                    <Checkbox.Control>
                      <LuCheck />
                    </Checkbox.Control>
                    <Checkbox.Label>Block force-push to default branch</Checkbox.Label>
                  </Checkbox.Root>
                )}
              />
            </Field>
          </Fieldset.Content>
          <Fieldset.Content>
            <Field helperText="Require changes to the default branch to go through a pull request.">
              <Controller
                name="protect_require_pull_request"
                control={control}
                render={({ field }) => (
                  <Checkbox.Root
                    checked={!forgejoSetting.forceOff && field.value === true}
                    disabled={protectionDisabled}
                    onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                  >
                    <Checkbox.HiddenInput />
                    <Checkbox.Control>
                      <LuCheck />
                    </Checkbox.Control>
                    <Checkbox.Label>Require pull request to update default branch</Checkbox.Label>
                  </Checkbox.Root>
                )}
              />
            </Field>
          </Fieldset.Content>
          {requirePR && !protectionDisabled && (
            <Fieldset.Content>
              <Field
                label="Required reviewers"
                helperText="Minimum number of approving reviews before a pull request can be merged (0 = no minimum)."
                errorText={errors.protect_required_reviewers?.message?.toString()}
                invalid={errors.protect_required_reviewers ? true : false}
              >
                <Input
                  type="number"
                  min={0}
                  max={5}
                  {...register("protect_required_reviewers", {
                    valueAsNumber: true,
                    min: { value: 0, message: "Must be at least 0" },
                    max: { value: 5, message: "Must be at most 5" }
                  })}
                />
              </Field>
            </Fieldset.Content>
          )}
        </Box>
      </CardBody>
    </CardRoot>
  );
}

/**
 * How a submission is produced (push vs PR). For PR mode the upstream repo PRs
 * target IS the assignment's handout repo (template_repo) — kept equal so the
 * two can't drift — so it is shown read-only rather than typed/installation-checked.
 *
 * The available choices depend on the repo mode (Student Repositories):
 *   - no repository (none / no_submission): there is nothing to push to or PR
 *     against, so this whole section is hidden.
 *   - template-only (template_only_staff): students get fresh copies of the
 *     handout, so a push to their repo is the only kind of submission.
 *   - fork modes (template_with_student_forks / fork_from_prior_assignment):
 *     students have a fork, so they can push to it OR open a PR against the
 *     upstream — PR is offered only here.
 */
function SubmissionModeSubform({ form }: { form: UseFormReturnType<AssignmentFormValues> }) {
  const {
    register,
    control,
    watch,
    setValue,
    formState: { errors }
  } = form;

  const repoMode = watch("repo_mode") ?? "template_only_staff";
  const submissionMode = watch("submission_mode") ?? "push";
  const prIdentification = watch("pr_identification") ?? "base_branch";
  // Option A: for pr-mode the upstream repo IS the handout repo (template_repo) —
  // students fork the handout and PR back to it. It is set automatically (the
  // handout-creation edge function points upstream_repo at the handout), shown
  // read-only here, so there is no separate upstream to type or install-check.
  const templateRepo = watch("template_repo");

  // Only fork-based repo modes give students a fork to PR from; no-repo modes
  // have no submission at all.
  const noRepo = repoMode === "none" || repoMode === "no_submission";
  const canPr = repoMode === "template_with_student_forks" || repoMode === "fork_from_prior_assignment";
  const isPr = canPr && submissionMode === "pr";
  const provider = useSelectedGitProvider(form);
  const saved = useSavedAssignment(form);
  const prUnavailableReason = submissionModeUnavailableReason(provider, "pr", saved);

  // Keep submission_mode consistent with the repo mode: if the repo mode can't
  // support PR (template-only or no repo), force 'push' so a stale 'pr' value —
  // and its upstream/PR config — isn't persisted after switching repo modes.
  useEffect(() => {
    if (!canPr && submissionMode !== "push") {
      setValue("submission_mode", "push", { shouldDirty: true });
    }
  }, [canPr, submissionMode, setValue]);

  // No repository → no push and no PR; nothing to configure here.
  if (noRepo) {
    return null;
  }

  return (
    <CardRoot>
      <CardHeader>
        <CardTitle>Submission mode</CardTitle>
        <Text fontSize="sm" color="fg.muted">
          {canPr
            ? "Whether a submission is a push to the student repository or a pull request against an upstream repository."
            : "Students get a fresh copy of the handout, so a push to their repository is the submission."}
        </Text>
      </CardHeader>
      <CardBody gap="5px">
        <Fieldset.Content>
          <Field
            orientation="horizontal"
            label="Submission mode"
            helperText={
              canPr
                ? "Push: a push to the student repo is the submission (today's default). Pull request: a PR against an upstream/class repo is the submission."
                : "A push to the student repo is the submission. Pull-request mode requires a fork-based repository configuration."
            }
          >
            <NativeSelectRoot>
              <NativeSelectField {...register("submission_mode")}>
                <option value="push">Push to student repository</option>
                {canPr && (
                  <option value="pr" disabled={!!prUnavailableReason}>
                    Pull request against an upstream repository
                    {prUnavailableReason ? ` (${prUnavailableReason})` : ""}
                  </option>
                )}
              </NativeSelectField>
            </NativeSelectRoot>
          </Field>
        </Fieldset.Content>
        {isPr && (
          <>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Upstream repository (= handout)"
                helperText="PRs target this assignment's handout repository — the handout IS the upstream (students fork it and open PRs back), so it's set automatically and can't drift. ⚠ Changing the handout repository after student repos exist will orphan their forks; set it before students start."
              >
                {templateRepo ? (
                  <Input value={templateRepo} readOnly disabled />
                ) : (
                  <Text fontSize="sm" color="fg.muted">
                    The handout repository (created when you save) will be the upstream students PR against.
                  </Text>
                )}
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="Upstream base branch"
                helperText="PRs must target this branch to count as a submission."
                errorText={errors.upstream_base_branch?.message?.toString()}
                invalid={!!errors.upstream_base_branch}
              >
                <Input placeholder="main" {...register("upstream_base_branch")} />
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field
                orientation="horizontal"
                label="PR identification"
                helperText="How the submission PR is identified among a student's PRs."
              >
                <NativeSelectRoot>
                  <NativeSelectField {...register("pr_identification")}>
                    <option value="base_branch">By base branch (confirm if more than one)</option>
                    <option value="branch_convention">By head branch name convention</option>
                    <option value="manual">Manually linked</option>
                  </NativeSelectField>
                </NativeSelectRoot>
              </Field>
            </Fieldset.Content>
            {prIdentification === "branch_convention" && (
              <Fieldset.Content>
                <Field
                  orientation="horizontal"
                  label="Head branch convention"
                  helperText="Regex the PR's head branch name must match (e.g. ^submission/.+$)."
                  errorText={errors.pr_branch_convention?.message?.toString()}
                  invalid={!!errors.pr_branch_convention}
                >
                  <Input placeholder="^submission/.+$" {...register("pr_branch_convention")} />
                </Field>
              </Fieldset.Content>
            )}
            <Fieldset.Content>
              <Field helperText="When enabled, having an open (confirmed) PR is itself a graded condition.">
                <Controller
                  name="require_pr_open"
                  control={control}
                  render={({ field }) => (
                    <Checkbox.Root
                      checked={field.value === true}
                      onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                    >
                      <Checkbox.HiddenInput />
                      <Checkbox.Control>
                        <LuCheck />
                      </Checkbox.Control>
                      <Checkbox.Label>Require an open pull request</Checkbox.Label>
                    </Checkbox.Root>
                  )}
                />
              </Field>
            </Fieldset.Content>
          </>
        )}
      </CardBody>
    </CardRoot>
  );
}

const PROFILE_PICKER_PAGE_SIZE = 200;

function GradingAutomationSubform({
  form,
  courseId
}: {
  form: UseFormReturnType<AssignmentFormValues>;
  courseId: number;
}) {
  const [profilePage, setProfilePage] = useState(1);
  const [profileSearch, setProfileSearch] = useState("");
  const trimmedProfileSearch = profileSearch.trim();

  const {
    data: profileData,
    isLoading: isProfileLoading,
    error: profileError
  } = useList<GradingAssignmentDefaultProfile>({
    resource: "grading_assignment_default_profiles",
    filters: [
      { field: "class_id", operator: "eq", value: courseId },
      ...(trimmedProfileSearch ? [{ field: "name", operator: "contains" as const, value: trimmedProfileSearch }] : [])
    ],
    sorters: [{ field: "name", order: "asc" }],
    pagination: { current: profilePage, pageSize: PROFILE_PICKER_PAGE_SIZE },
    queryOptions: { enabled: Number.isFinite(courseId) }
  });
  const pageProfiles = useMemo(() => profileData?.data ?? [], [profileData?.data]);
  const totalProfiles = profileData?.total ?? pageProfiles.length;
  const totalProfilePages = Math.max(1, Math.ceil(totalProfiles / PROFILE_PICKER_PAGE_SIZE));
  const showProfilePaginationControls =
    totalProfiles > PROFILE_PICKER_PAGE_SIZE || profilePage > 1 || trimmedProfileSearch.length > 0;

  const {
    register,
    watch,
    setValue,
    control,
    formState: { errors }
  } = form;

  const selectedProfileId = watch("grading_default_profile_id");
  const isSelectedProfileInPage = useMemo(
    () => selectedProfileId !== null && pageProfiles.some((p) => p.id === selectedProfileId),
    [pageProfiles, selectedProfileId]
  );

  const { data: selectedProfileData } = useOne<GradingAssignmentDefaultProfile>({
    resource: "grading_assignment_default_profiles",
    id: selectedProfileId ?? 0,
    queryOptions: {
      enabled: Number.isFinite(courseId) && selectedProfileId !== null && !isSelectedProfileInPage
    }
  });

  const profiles = useMemo(() => {
    const resolvedSelected = selectedProfileData?.data;
    if (
      resolvedSelected &&
      resolvedSelected.class_id === courseId &&
      !pageProfiles.some((p) => p.id === resolvedSelected.id)
    ) {
      return [resolvedSelected, ...pageProfiles];
    }
    return pageProfiles;
  }, [courseId, pageProfiles, selectedProfileData?.data]);

  const profileMap = useMemo(
    () =>
      profiles.reduce(
        (acc, profile) => {
          acc[profile.id] = profile;
          return acc;
        },
        {} as Record<number, GradingAssignmentDefaultProfile>
      ),
    [profiles]
  );
  const [applyProfileOnSelect, setApplyProfileOnSelect] = useState(true);

  const { userRolesWithProfiles, roleCapabilities } = useCourseController();
  const allCourseRoles = useTableControllerTableValues(userRolesWithProfiles);
  const roleByPrivateProfileId = useMemo(
    () => new Map(allCourseRoles.map((r) => [r.private_profile_id, r])),
    [allCourseRoles]
  );
  const roleCapabilityRows = useTableControllerTableValues(roleCapabilities);
  const roleCapabilitiesReady = useIsTableControllerReady(roleCapabilities);
  const gradeSubmissionRoleIds = useMemo(
    () => new Set(roleCapabilityRows.filter((rc) => rc.capability === "grade_submissions").map((rc) => rc.role_id)),
    [roleCapabilityRows]
  );
  const gradersOnlyRoles = useCallback(
    (r: UserRoleWithPrivateProfileAndUser) => r.role === "grader" && !r.disabled,
    []
  );
  const graderCourseRoles = useListTableControllerValues(userRolesWithProfiles, gradersOnlyRoles);
  const gradersSortedForSubsetUi = useMemo(
    () =>
      graderCourseRoles
        .filter(
          (r) => !roleCapabilitiesReady || (r.class_role_id !== null && gradeSubmissionRoleIds.has(r.class_role_id))
        )
        .sort(
          (a, b) =>
            (a.profiles?.name || "").localeCompare(b.profiles?.name || "") ||
            a.private_profile_id.localeCompare(b.private_profile_id)
        ),
    [graderCourseRoles, gradeSubmissionRoleIds, roleCapabilitiesReady]
  );
  const eligibleGraderIds = useMemo(
    () => new Set(gradersSortedForSubsetUi.map((r) => r.private_profile_id)),
    [gradersSortedForSubsetUi]
  );

  const remindersEnabled = watch("late_grading_reminders_enabled");
  const autoAssignAtDeadline = watch("auto_assign_at_deadline");
  const assigneePool = watch("auto_assign_assignee_pool");

  useEffect(() => {
    if (assigneePool !== "graders") {
      setValue("auto_assign_grader_subset_private_profile_ids", []);
    }
  }, [assigneePool, setValue]);

  // The CC field shows the raw text the user types. We must NOT re-derive the displayed
  // value from the parsed/trimmed array on every keystroke — doing so strips the separator
  // the instant it's typed, making it impossible to enter a second address. Keep a local
  // string and only resync it when the form value changes for a non-typing reason (a profile
  // applied, or the edit-load reset), detected by comparing normalized arrays.
  const [ccText, setCcText] = useState(() =>
    normalizeCcEmails(form.getValues("late_grading_cc_emails")).emails.join(", ")
  );
  useEffect(() => {
    const subscription = watch((value, { name }) => {
      if (name === "late_grading_cc_emails" || !name) {
        const fromForm = normalizeCcEmails(value.late_grading_cc_emails).emails;
        setCcText((prev) => {
          const fromPrev = prev
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          return fromPrev.join("\0") === fromForm.join("\0") ? prev : fromForm.join(", ");
        });
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  const applyProfileValuesToForm = useCallback(
    (profile: GradingAssignmentDefaultProfile) => {
      setValue("auto_assign_at_deadline", profile.auto_assign_at_deadline);
      setValue("auto_assign_assignee_pool", profile.auto_assign_assignee_pool);
      setValue("auto_assign_review_due_hours", profile.auto_assign_review_due_hours);
      setValue(
        "auto_assign_grader_subset_private_profile_ids",
        normalizeProfileIdSubset(profile.auto_assign_grader_subset_private_profile_ids)
      );
      setValue("late_grading_reminders_enabled", profile.late_grading_reminders_enabled);
      setValue("late_grading_reminder_interval_hours", profile.late_grading_reminder_interval_hours);
      setValue("late_grading_reply_to", profile.late_grading_reply_to, { shouldDirty: true });
      setValue("late_grading_cc_emails", normalizeCcEmails(profile.late_grading_cc_emails), { shouldDirty: true });
    },
    [setValue]
  );

  return (
    <CardRoot>
      <CardHeader>
        <CardTitle>Grading Automation Defaults</CardTitle>
      </CardHeader>
      <CardBody gap="5px">
        <Fieldset.Content>
          <Field
            label="Saved profile"
            helperText="Select a class-level grading profile to load defaults, then override for this assignment if needed."
          >
            <NativeSelectRoot>
              <NativeSelectField
                value={String(selectedProfileId ?? "")}
                onChange={(event) => {
                  const rawValue = event.target.value;
                  const newId = rawValue ? Number(rawValue) : null;
                  setValue("grading_default_profile_id", newId, { shouldDirty: true });
                  // Apply only on user-initiated changes (not on the initial form reset from
                  // saved DB state, which would clobber per-assignment overrides on edit).
                  if (newId !== null && applyProfileOnSelect) {
                    const newProfile = profileMap[newId];
                    if (newProfile) applyProfileValuesToForm(newProfile);
                  }
                }}
              >
                <option value="">No profile selected</option>
                {profiles.map((profile) => (
                  <option key={profile.id} value={String(profile.id)}>
                    {profile.name}
                  </option>
                ))}
              </NativeSelectField>
            </NativeSelectRoot>
          </Field>
        </Fieldset.Content>
        {showProfilePaginationControls && (
          <Fieldset.Content>
            <HStack gap={2} flexWrap="wrap">
              <Input
                size="sm"
                maxW="260px"
                aria-label="Search saved profiles"
                placeholder="Search saved profiles..."
                value={profileSearch}
                onChange={(event) => {
                  setProfileSearch(event.target.value);
                  setProfilePage(1);
                }}
              />
              {totalProfilePages > 1 && (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={profilePage <= 1}
                    onClick={() => setProfilePage((prev) => Math.max(1, prev - 1))}
                  >
                    Previous
                  </Button>
                  <Text fontSize="xs" color="fg.muted">
                    Page {profilePage} of {totalProfilePages}
                  </Text>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={profilePage >= totalProfilePages}
                    onClick={() => setProfilePage((prev) => Math.min(totalProfilePages, prev + 1))}
                  >
                    Next
                  </Button>
                </>
              )}
            </HStack>
          </Fieldset.Content>
        )}
        <Fieldset.Content>
          <Field helperText="Automatically apply selected profile settings when profile changes.">
            <Checkbox.Root
              checked={applyProfileOnSelect}
              onCheckedChange={(checked) => setApplyProfileOnSelect(!!checked.checked)}
            >
              <Checkbox.HiddenInput />
              <Checkbox.Control>
                <LuCheck />
              </Checkbox.Control>
              <Checkbox.Label>Apply profile settings on selection</Checkbox.Label>
            </Checkbox.Root>
          </Field>
        </Fieldset.Content>
        {profileError && (
          <Fieldset.Content>
            <Alert
              status="error"
              title="Unable to load grading profiles"
              variant="subtle"
            >{`${profileError.message}`}</Alert>
          </Fieldset.Content>
        )}
        {isProfileLoading && (
          <Fieldset.Content>
            <Text fontSize="sm" color="fg.muted">
              Loading grading profiles...
            </Text>
          </Fieldset.Content>
        )}
        <Fieldset.Content>
          <Field helperText="Automatically create grading review assignments at assignment deadline.">
            <Controller
              name="auto_assign_at_deadline"
              control={form.control}
              render={({ field }) => (
                <Checkbox.Root
                  checked={field.value || false}
                  onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                >
                  <Checkbox.HiddenInput />
                  <Checkbox.Control>
                    <LuCheck />
                  </Checkbox.Control>
                  <Checkbox.Label>Auto assign grading at deadline</Checkbox.Label>
                </Checkbox.Root>
              )}
            />
          </Field>
        </Fieldset.Content>
        {autoAssignAtDeadline && (
          <>
            <Fieldset.Content>
              <Field
                label="Assignee pool"
                helperText={
                  assigneePool === "lab_leaders"
                    ? "Each submission is assigned to all lab leaders (grader/instructor only) for the submitters' lab section, matching bulk assign behavior."
                    : assigneePool === "group_mentors"
                      ? "Each submission is assigned to its assignment group's mentor when the group has a mentor who is staff (grader/instructor)."
                      : "Who should receive auto-assigned grading work when rotating across staff."
                }
                errorText={errors.auto_assign_assignee_pool?.message?.toString()}
                invalid={!!errors.auto_assign_assignee_pool}
              >
                <NativeSelectRoot>
                  <NativeSelectField {...register("auto_assign_assignee_pool", { required: true })}>
                    <option value="graders">Graders (rotate across all / selected graders)</option>
                    <option value="instructors">Instructors</option>
                    <option value="instructors_and_graders">Instructors and graders</option>
                    <option value="lab_leaders">Lab leaders</option>
                    <option value="group_mentors">Group mentors</option>
                  </NativeSelectField>
                </NativeSelectRoot>
              </Field>
            </Fieldset.Content>
            {assigneePool === "graders" && (
              <Fieldset.Content>
                <Field
                  label="Rotate among specific graders only"
                  helperText="Pick graders to rotate between. Leave all unchecked to use every active grader in the course."
                >
                  <Controller
                    name="auto_assign_grader_subset_private_profile_ids"
                    control={control}
                    render={({ field }) => {
                      const selected = normalizeProfileIdSubset(field.value);
                      const unavailableSelected = selected.filter((pid) => !eligibleGraderIds.has(pid));
                      return (
                        <VStack align="stretch" gap={2}>
                          <VStack align="stretch" maxH="220px" gap={2} overflowY="auto">
                            {gradersSortedForSubsetUi.length === 0 && unavailableSelected.length === 0 ? (
                              <Text fontSize="sm" color="fg.muted">
                                No graders in this course yet.
                              </Text>
                            ) : (
                              <>
                                {gradersSortedForSubsetUi.map((role) => {
                                  const pid = role.private_profile_id;
                                  const isChecked = selected.includes(pid);
                                  return (
                                    <Checkbox.Root
                                      key={pid}
                                      checked={isChecked}
                                      onCheckedChange={(change) => {
                                        const checked = !!change.checked;
                                        if (checked) {
                                          field.onChange(normalizeProfileIdSubset([...selected, pid]));
                                        } else {
                                          field.onChange(selected.filter((existing) => existing !== pid));
                                        }
                                      }}
                                    >
                                      <Checkbox.HiddenInput />
                                      <Checkbox.Control>
                                        <LuCheck />
                                      </Checkbox.Control>
                                      <Checkbox.Label>{role.profiles?.name || "Unknown"}</Checkbox.Label>
                                    </Checkbox.Root>
                                  );
                                })}
                                {unavailableSelected.map((pid) => {
                                  const staleRole = roleByPrivateProfileId.get(pid);
                                  const label = staleRole?.profiles?.name
                                    ? `${staleRole.profiles.name} (no longer eligible)`
                                    : `Unavailable grader (${pid.slice(0, 8)}) (no longer eligible)`;
                                  return (
                                    <Checkbox.Root
                                      key={pid}
                                      checked={true}
                                      onCheckedChange={(change) => {
                                        if (!change.checked) {
                                          field.onChange(selected.filter((existing) => existing !== pid));
                                        }
                                      }}
                                    >
                                      <Checkbox.HiddenInput />
                                      <Checkbox.Control>
                                        <LuCheck />
                                      </Checkbox.Control>
                                      <Checkbox.Label color="fg.muted">{label}</Checkbox.Label>
                                    </Checkbox.Root>
                                  );
                                })}
                              </>
                            )}
                          </VStack>
                          {selected.length > 0 && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              alignSelf="flex-start"
                              onClick={() => field.onChange([])}
                            >
                              Use all eligible graders
                            </Button>
                          )}
                        </VStack>
                      );
                    }}
                  />
                </Field>
              </Fieldset.Content>
            )}
            <Fieldset.Content>
              <Field
                label="Review due hours after assignment deadline"
                helperText="Due date offset for auto-assigned grading review assignments."
                errorText={errors.auto_assign_review_due_hours?.message?.toString()}
                invalid={!!errors.auto_assign_review_due_hours}
              >
                <Input
                  type="number"
                  step={1}
                  {...register("auto_assign_review_due_hours", {
                    required: autoAssignAtDeadline ? "This is required when auto assign is enabled" : false,
                    min: { value: 0, message: "Must be at least 0 hours" },
                    max: { value: MAX_REVIEW_DUE_HOURS, message: `Must be at most ${MAX_REVIEW_DUE_HOURS} hours` },
                    validate: (value) =>
                      value === null || value === undefined || Number.isInteger(value) || "Must be a whole number",
                    setValueAs: numberInputValueAs(72)
                  })}
                />
              </Field>
            </Fieldset.Content>
          </>
        )}
        <Fieldset.Content>
          <Field helperText="Send reminders for incomplete grading assignments after the assignment deadline.">
            <Controller
              name="late_grading_reminders_enabled"
              control={form.control}
              render={({ field }) => (
                <Checkbox.Root
                  checked={field.value || false}
                  onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                >
                  <Checkbox.HiddenInput />
                  <Checkbox.Control>
                    <LuCheck />
                  </Checkbox.Control>
                  <Checkbox.Label>Enable late grading reminders</Checkbox.Label>
                </Checkbox.Root>
              )}
            />
          </Field>
        </Fieldset.Content>
        {remindersEnabled && (
          <>
            <Fieldset.Content>
              <Field
                label="Reminder interval (hours)"
                helperText="How often reminders should repeat after deadline (for example, 12)."
                errorText={errors.late_grading_reminder_interval_hours?.message?.toString()}
                invalid={!!errors.late_grading_reminder_interval_hours}
              >
                <Input
                  type="number"
                  step={1}
                  {...register("late_grading_reminder_interval_hours", {
                    required: remindersEnabled ? "This is required when reminders are enabled" : false,
                    min: { value: 1, message: "Must be at least 1 hour" },
                    max: {
                      value: MAX_REMINDER_INTERVAL_HOURS,
                      message: `Must be at most ${MAX_REMINDER_INTERVAL_HOURS} hours (28 days)`
                    },
                    validate: (value) =>
                      value === null || value === undefined || Number.isInteger(value) || "Must be a whole number",
                    setValueAs: numberInputValueAs(null)
                  })}
                />
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field
                label="Reply-to email"
                helperText="Optional reply-to address for reminder emails."
                errorText={errors.late_grading_reply_to?.message?.toString()}
                invalid={!!errors.late_grading_reply_to}
              >
                <Input
                  type="email"
                  placeholder="instructor@example.edu"
                  {...register("late_grading_reply_to", { required: false })}
                />
              </Field>
            </Fieldset.Content>
            <Fieldset.Content>
              <Field label="CC emails" helperText="Comma-separated emails to CC on every reminder email.">
                <Controller
                  name="late_grading_cc_emails"
                  control={form.control}
                  render={({ field }) => (
                    <Input
                      value={ccText}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setCcText(raw);
                        const emails = raw
                          .split(",")
                          .map((email) => email.trim())
                          .filter((email) => email.length > 0);
                        field.onChange({ emails });
                      }}
                      placeholder="staff1@example.edu, staff2@example.edu"
                    />
                  )}
                />
              </Field>
            </Fieldset.Content>
          </>
        )}
      </CardBody>
    </CardRoot>
  );
}

export default function AssignmentForm({
  form,
  onSubmit
}: {
  form: UseFormReturnType<AssignmentFormValues>;
  onSubmit: (values: FieldValues) => void;
}) {
  const { course_id } = useParams();
  const errorRole = useStaffErrorRole();
  const {
    handleSubmit,
    register,
    control,
    watch,
    // refineCore: {
    //     onFinish
    // },
    formState: { errors }
  } = form;

  const { role: classRole } = useClassProfiles();
  const course = classRole.classes;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [allowNotGradedSubmissions, setAllowNotGradedSubmissions] = useState<boolean>(
    form.getValues("allow_not_graded_submissions") == true
  );
  const [requireTokensBeforeDueDate, setRequireTokensBeforeDueDate] = useState<boolean>(
    form.getValues("require_tokens_before_due_date") == true
  );
  const timezone = course.time_zone || "America/New_York";
  // The class-wide allotment caps every per-assignment limit, so read it live: an instructor who
  // fixes it in Course Settings and navigates back should see the warning below go away.
  const classLateTokensPerStudent = useCourse().late_tokens_per_student;
  const maxLateTokens = Number(watch("max_late_tokens") ?? 0);
  // Read through the course controller, not `role.classes`: that role snapshot is fetched once per
  // page load and has no realtime subscription, so an instructor who toggles the flag in Course
  // Settings and soft-navigates here would keep seeing the pre-toggle helper text. `useCourse()`
  // merges `classes` realtime updates. Both routes that render this form sit under
  // `CourseControllerProvider` (LabDueDatePreview in this file already calls useCourseController).
  const showSuggestedDueDate = useSuggestedDueDateEmphasisEnabled();
  const isPrSubmissionMode = watch("submission_mode") === "pr";
  const isEditing = !!form.getValues("id");
  // #1196. The type can't be changed after creation, so a Paper exam created in a course that
  // hasn't opted in is stuck: every exam route it links to renders the "not enabled" notice and
  // there is no way back. Offer the type only where it leads somewhere. An assignment that
  // already exists keeps its option, so the disabled select still shows its own value if the
  // course later turns the flag off.
  const examsEnabled = useFeatureEnabled(COURSE_FEATURES.EXAMS);
  const examTypeAvailable = isEditing || examsEnabled;
  const provider = useSelectedGitProvider(form);
  const saved = useSavedAssignment(form);
  const forgejoSetting = forgejoSettingState(provider, saved);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  // Called by react-hook-form when Save is pressed but validation fails. Without
  // this the submit handler never runs and the only signal is inline error text
  // that is usually scrolled off-screen, so the page appears to do nothing.
  const onInvalid = useCallback((formErrors: FieldErrors<Assignment>) => {
    const invalidKeys = Object.keys(formErrors);
    if (invalidKeys.length === 0) return;
    const { names, hasAdvancedError } = summarizeInvalidFields(invalidKeys);
    // Reveal the Advanced section if a hidden field is the problem.
    if (hasAdvancedError) {
      setAdvancedOpen(true);
    }
    toaster.error({
      title: "Couldn't save — please fix the highlighted fields",
      description: `Check: ${names.join(", ")}`
    });
    // Defer to the next frame so a just-expanded Advanced field is in the DOM, and
    // scope the query to this form so we never grab an unrelated invalid input elsewhere.
    requestAnimationFrame(() => {
      const firstInvalid = formRef.current?.querySelector('[aria-invalid="true"]');
      firstInvalid?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, []);

  // Keep checkbox state synced with form value
  useEffect(() => {
    const subscription = watch((value, { name }) => {
      if (name === "allow_not_graded_submissions" || !name) {
        setAllowNotGradedSubmissions(value.allow_not_graded_submissions);
      }
      if (name === "require_tokens_before_due_date" || !name) {
        setRequireTokensBeforeDueDate(value.require_tokens_before_due_date);
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);
  // Enforce that release date must be strictly in the future
  const nowPlusOneMinute = addMinutes(TZDate.tz(timezone), 1);
  const minReleaseLocal = new TZDate(nowPlusOneMinute, timezone).toISOString().slice(0, -13);
  const onSubmitWrapper = useCallback(
    async (values: FieldValues) => {
      setIsSubmitting(true);
      // Convert the release and due dates to UTC
      const valuesWithDates = {
        ...values,
        release_date: appendTimezoneOffset(values.release_date, timezone),
        due_date: appendTimezoneOffset(values.due_date, timezone),
        suggested_due_date: values.suggested_due_date
          ? appendTimezoneOffset(values.suggested_due_date, timezone)
          : null,
        group_formation_deadline: appendTimezoneOffset(values.group_formation_deadline, timezone),
        regrade_deadline: appendTimezoneOffset(values.regrade_deadline, timezone),
        self_review_release_at: values.self_review_release_at
          ? appendTimezoneOffset(values.self_review_release_at, timezone)
          : null
      };
      try {
        await onSubmit(valuesWithDates);
      } catch (error) {
        toaster.error({
          title: "Changes not saved",
          description: "An error occurred while saving the assignment. Please try again."
        });
        toaster.error({
          title: "Error creating assignment",
          description: getUserFacingErrorMessage(error, { role: errorRole })
        });
      } finally {
        setIsSubmitting(false);
      }
    },
    [errorRole, onSubmit, timezone]
  );

  return (
    <div>
      <form ref={formRef} onSubmit={handleSubmit(onSubmitWrapper, onInvalid)}>
        <Fieldset.Root>
          <VStack align="stretch" gap={6} w="100%">
            <CardRoot>
              <CardHeader>
                <CardTitle>Basics</CardTitle>
                <Text fontSize="sm" color="fg.muted">
                  The assignment&apos;s title, its short URL identifier, and the total points possible.
                </Text>
              </CardHeader>
              <CardBody gap="5px">
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Assignment type"
                    helperText={
                      isEditing
                        ? "Type cannot be changed after creation"
                        : examTypeAvailable
                          ? "Code: Git repository + autograder. Quiz: in-app questions, objective answers auto-graded. Paper exam: printable + scan/OCR. Survey: completion earns credit."
                          : "Code: Git repository + autograder. Quiz: in-app questions, objective answers auto-graded. Survey: completion earns credit. Paper exam needs Paper exams turned on under Course Settings › Feature flags."
                    }
                  >
                    <NativeSelectRoot disabled={isEditing}>
                      <NativeSelectField {...register("assignment_type")}>
                        <option value="code">Code (Git repository + autograder)</option>
                        <option value="quiz">Quiz / worksheet (in-app)</option>
                        <option value="exam" disabled={!examTypeAvailable}>
                          Paper exam (scan &amp; OCR)
                        </option>
                        <option value="survey">Required survey</option>
                      </NativeSelectField>
                    </NativeSelectRoot>
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Title"
                    errorText={errors.title?.message?.toString()}
                    invalid={errors.title ? true : false}
                    required={true}
                  >
                    <Input {...register("title", { required: "This is required" })} />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Slug"
                    helperText={
                      isEditing
                        ? "Slug cannot be changed when editing an assignment"
                        : "A short identifier for the assignment, e.g. 'hw1' or 'project2'. Must contain only lowercase letters, numbers, underscores, and hyphens, and be less than 16 characters."
                    }
                    errorText={errors.slug?.message?.toString()}
                    invalid={errors.slug ? true : false}
                    required={true}
                  >
                    <Input
                      {...register("slug", {
                        required: "This is required",
                        pattern: {
                          value: /^[a-z0-9_-]+$/,
                          message: "Slug must contain only lowercase letters, numbers, underscores, and hyphens"
                        },
                        maxLength: { value: 16, message: "Slug must be less than 16 characters" }
                      })}
                      disabled={isEditing}
                    />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Points possible"
                    errorText={errors.total_points?.message?.toString()}
                    invalid={!!errors.total_points}
                    required={true}
                  >
                    <Input
                      type="number"
                      {...register("total_points", {
                        required: "This is required",
                        min: { value: 0, message: "Points possible must be at least 0" }
                      })}
                    />
                  </Field>
                </Fieldset.Content>
              </CardBody>
            </CardRoot>
            <CardRoot>
              <CardHeader>
                <CardTitle>Schedule</CardTitle>
                <Text fontSize="sm" color="fg.muted">
                  When students can see and submit the assignment, including optional lab-based due dates. All times are
                  in <strong>{course.time_zone}</strong> — students see this time zone by default, or times converted to
                  their own local time.
                </Text>
              </CardHeader>
              <CardBody gap="5px">
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Release date"
                    helperText="Date that students can see the assignment. Student repositories will be created at the release date. Ensure all handout materials are in place before this time."
                    errorText={errors.release_date?.message?.toString()}
                    invalid={errors.release_date ? true : false}
                    required={true}
                  >
                    <Controller
                      name="release_date"
                      control={control}
                      rules={{
                        required: "This is required",
                        validate: (value: string) => {
                          if (!value) return "This is required";
                          const selected = parseZonedFormDate(value, timezone);
                          // Report an unparseable value as such, rather than as "must be in the
                          // future", which sends the instructor looking for the wrong problem.
                          if (!selected) return "Enter a valid date and time";
                          // Only enforce future date requirement when creating new assignments
                          if (!isEditing) {
                            return (
                              selected.getTime() > TZDate.tz(timezone).getTime() || "Release date must be in the future"
                            );
                          }
                          return true;
                        }
                      }}
                      render={({ field }) => {
                        const localValue = toDateTimeLocalValue(field.value, timezone);
                        return (
                          <Input
                            type="datetime-local"
                            min={isEditing ? undefined : minReleaseLocal}
                            value={localValue || ""}
                            onChange={field.onChange}
                            onBlur={field.onBlur}
                          />
                        );
                      }}
                    />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  {/* The field stays visible even when the course flag is off, so staff can set the
                      date ahead of opting in and can still see and edit one an earlier term left
                      behind. The helper text carries the flag state instead, so nobody sets a date
                      expecting students to see it. */}
                  <Field
                    orientation="horizontal"
                    label="Suggested due date"
                    helperText={
                      showSuggestedDueDate
                        ? "Optional. Shown to students as the assignment's due date; the Due Date below is presented as the end of the resubmission window."
                        : "Optional. Not shown to students - turn on the 'Suggested due dates' feature flag in Course Settings to display it."
                    }
                    errorText={errors.suggested_due_date?.message?.toString()}
                    invalid={errors.suggested_due_date ? true : false}
                  >
                    <Controller
                      name="suggested_due_date"
                      control={control}
                      rules={{
                        validate: (value: string) => {
                          if (!value) return true;
                          // Both sides go through the course zone: in edit mode one field may
                          // still hold an offset-carrying value from the database while the other
                          // is a freshly-typed naive value, so a raw parse would compare apples
                          // to oranges.
                          const suggested = parseZonedFormDate(value, timezone);
                          if (!suggested) return "Enter a valid date and time";
                          const dueDate = form.getValues("due_date");
                          const due = parseZonedFormDate(dueDate, timezone);
                          // Nothing to compare against yet; the due-date field reports its own
                          // missing/invalid value.
                          if (!due) return true;
                          return (
                            suggested.getTime() <= due.getTime() ||
                            "Suggested due date must be on or before the due date"
                          );
                        },
                        deps: ["due_date"]
                      }}
                      render={({ field }) => {
                        const localValue = toDateTimeLocalValue(field.value, timezone);
                        return (
                          <Input
                            type="datetime-local"
                            value={localValue || ""}
                            onChange={field.onChange}
                            onBlur={field.onBlur}
                          />
                        );
                      }}
                    />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Due date"
                    helperText="No submissions accepted after this time unless late submissions are allowed"
                    errorText={errors.due_date?.message?.toString()}
                    invalid={errors.due_date ? true : false}
                    required={true}
                  >
                    <Controller
                      name="due_date"
                      control={control}
                      // `deps` re-validates the listed fields when THIS one changes, so the
                      // suggested-vs-due rule has to be re-run from here too: without it, moving
                      // the due date earlier than an already-set suggested date passes client
                      // validation and only trips the DB CHECK.
                      rules={{ required: "This is required", deps: ["suggested_due_date"] }}
                      render={({ field }) => {
                        const localValue = toDateTimeLocalValue(field.value, timezone);
                        return (
                          <Input
                            type="datetime-local"
                            value={localValue || ""}
                            onChange={field.onChange}
                            onBlur={field.onBlur}
                          />
                        );
                      }}
                    />
                  </Field>
                </Fieldset.Content>
                <LabDueDateSubform form={form} />
              </CardBody>
            </CardRoot>
            <CardRoot>
              <CardHeader>
                <CardTitle>Late submissions</CardTitle>
                <Text fontSize="sm" color="fg.muted">
                  How work submitted after the due date is handled — late tokens and ungraded late submissions.{" "}
                  <Link href="https://docs.pawtograder.com/staff/assignments/configuration#late-tokens" target="_blank">
                    Read the documentation
                  </Link>
                  .
                </Text>
              </CardHeader>
              <CardBody gap="5px">
                {classLateTokensPerStudent === 0 && maxLateTokens > 0 && (
                  <Alert status="warning" title="Students in this course have no late tokens" mb={2}>
                    <Text>
                      Late Tokens Per Student is set to 0 for this course, so students cannot use a late token on this
                      assignment. Max late tokens only limits how many of their course-wide tokens a student may spend
                      here; it does not give them any.
                      {requireTokensBeforeDueDate
                        ? ""
                        : " Pushes after the deadline will be rejected instead of automatically applying a token."}{" "}
                      Set the allotment under{" "}
                      <Link href={`/course/${course.id}/manage/course/due-date-extensions`}>
                        Course Settings → Due Date Extensions
                      </Link>
                      .
                    </Text>
                  </Alert>
                )}
                <Fieldset.Content>
                  <Field
                    orientation="horizontal"
                    label="Max late tokens"
                    helperText="The maximum number of late tokens a student can use for this assignment (0 means no late tokens are allowed)"
                    invalid={!!errors.max_late_tokens}
                    errorText={errors.max_late_tokens?.message?.toString()}
                  >
                    <Input
                      type="number"
                      defaultValue={0}
                      {...register("max_late_tokens", {
                        required: false,
                        min: { value: 0, message: "Max late tokens must be at least 0" },
                        validate: (value) =>
                          !form.getValues("require_tokens_before_due_date") && (!value || value <= 0)
                            ? "Max late tokens must be greater than 0 when 'Require students to apply late tokens before the original due date' is unchecked"
                            : undefined
                      })}
                    />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field helperText="When checked, students must apply late tokens manually before the original due date. When unchecked, a late token is applied automatically when a student submits after the deadline.">
                    <Checkbox.Root {...register("require_tokens_before_due_date")} checked={requireTokensBeforeDueDate}>
                      <Checkbox.HiddenInput />
                      <Checkbox.Control>
                        <LuCheck />
                      </Checkbox.Control>
                      <Checkbox.Label>
                        Require students to apply late tokens before the original due date
                      </Checkbox.Label>
                    </Checkbox.Root>
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field helperText="Allow students to submit after the deadline by including #NOT-GRADED in their commit message. These submissions will not be graded and cannot become active, but students can still see autograder feedback.">
                    <Checkbox.Root {...register("allow_not_graded_submissions")} checked={allowNotGradedSubmissions}>
                      <Checkbox.HiddenInput />
                      <Checkbox.Control>
                        <LuCheck />
                      </Checkbox.Control>
                      <Checkbox.Label>Allow NOT-GRADED submissions after deadline</Checkbox.Label>
                    </Checkbox.Root>
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field
                    helperText={
                      isPrSubmissionMode
                        ? "Not enforced for pull-request submissions — pull-request submissions are not checked against the handout."
                        : "Applies to push-based repository submissions. When enabled, students can submit even if their files match the handout (starter) exactly. When disabled, such empty submissions are rejected with a message asking them to commit their changes."
                    }
                  >
                    <Controller
                      name="permit_empty_submissions"
                      control={control}
                      render={({ field }) => (
                        <Checkbox.Root
                          checked={field.value !== false}
                          disabled={isPrSubmissionMode}
                          onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                        >
                          <Checkbox.HiddenInput />
                          <Checkbox.Control>
                            <LuCheck />
                          </Checkbox.Control>
                          <Checkbox.Label>Permit empty submissions (match handout exactly)</Checkbox.Label>
                        </Checkbox.Root>
                      )}
                    />
                  </Field>
                </Fieldset.Content>
              </CardBody>
            </CardRoot>
            <GroupConfigurationSubform form={form} timezone={timezone} />
            <RepositoryConfigurationSubform form={form} />
            <SubmissionModeSubform form={form} />
            <GradingAutomationSubform form={form} courseId={Number(course_id)} />
            <SelfEvaluationSubform form={form} timezone={timezone} />
            <CardRoot>
              <Accordion.Root
                collapsible
                value={advancedOpen ? ["advanced"] : []}
                onValueChange={(details) => setAdvancedOpen(details.value.includes("advanced"))}
              >
                <Accordion.Item value="advanced">
                  <Accordion.ItemTrigger p={4}>
                    <Box flex="1" textAlign="left">
                      <CardTitle>Advanced settings</CardTitle>
                      <Text fontSize="sm" color="fg.muted">
                        Regrade deadline, anonymous grading, leaderboard, repository analytics
                      </Text>
                    </Box>
                    <Accordion.ItemIndicator />
                  </Accordion.ItemTrigger>
                  <Accordion.ItemContent>
                    <Box px={4} pb={4}>
                      <Fieldset.Content>
                        <Field
                          orientation="horizontal"
                          label={`Regrade Request Deadline (${course.time_zone})`}
                          helperText="The deadline after which students cannot submit new regrade requests. Leave empty for no deadline."
                          errorText={errors.regrade_deadline?.message?.toString()}
                          invalid={!!errors.regrade_deadline}
                        >
                          <Controller
                            name="regrade_deadline"
                            control={control}
                            rules={{ required: false }}
                            render={({ field }) => {
                              const localValue = toDateTimeLocalValue(field.value, timezone);
                              return (
                                <Input
                                  type="datetime-local"
                                  value={localValue || ""}
                                  onChange={field.onChange}
                                  onBlur={field.onBlur}
                                />
                              );
                            }}
                          />
                        </Field>
                      </Fieldset.Content>
                      <Fieldset.Content>
                        <Field helperText="When enabled, graders' names will appear as pseudonyms to students. Staff members will still see the real name of the grader.">
                          <Controller
                            name="grader_pseudonymous_mode"
                            control={control}
                            render={({ field }) => (
                              <Checkbox.Root
                                checked={field.value || false}
                                onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                              >
                                <Checkbox.HiddenInput />
                                <Checkbox.Control>
                                  <LuCheck />
                                </Checkbox.Control>
                                <Checkbox.Label>Anonymous grading (show grader pseudonyms to students)</Checkbox.Label>
                              </Checkbox.Root>
                            )}
                          />
                        </Field>
                      </Fieldset.Content>
                      <Fieldset.Content>
                        <Field helperText="When enabled, students can see a leaderboard showing top autograder scores using pseudonyms.">
                          <Controller
                            name="show_leaderboard"
                            control={control}
                            render={({ field }) => (
                              <Checkbox.Root
                                checked={field.value || false}
                                onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                              >
                                <Checkbox.HiddenInput />
                                <Checkbox.Control>
                                  <LuCheck />
                                </Checkbox.Control>
                                <Checkbox.Label>Show autograder leaderboard to students</Checkbox.Label>
                              </Checkbox.Root>
                            )}
                          />
                        </Field>
                      </Fieldset.Content>
                      <Fieldset.Content>
                        <Field
                          helperText={
                            forgejoSetting.disabled
                              ? FORGEJO_UNSUPPORTED_SETTINGS.enable_repo_analytics
                              : "When enabled, GitHub repository analytics (commits, PRs, issues, comments) will be collected and visible to graders/instructors on each submission."
                          }
                        >
                          <Controller
                            name="enable_repo_analytics"
                            control={control}
                            render={({ field }) => (
                              <Checkbox.Root
                                checked={!forgejoSetting.forceOff && (field.value || false)}
                                disabled={forgejoSetting.disabled}
                                onCheckedChange={(checked) => field.onChange(!!checked.checked)}
                              >
                                <Checkbox.HiddenInput />
                                <Checkbox.Control>
                                  <LuCheck />
                                </Checkbox.Control>
                                <Checkbox.Label>Enable repository analytics</Checkbox.Label>
                              </Checkbox.Root>
                            )}
                          />
                        </Field>
                      </Fieldset.Content>
                    </Box>
                  </Accordion.ItemContent>
                </Accordion.Item>
              </Accordion.Root>
            </CardRoot>
            <Button type="submit" loading={isSubmitting} colorPalette="green" formNoValidate alignSelf="flex-start">
              Save
            </Button>
          </VStack>
        </Fieldset.Root>
      </form>
    </div>
  );
}
