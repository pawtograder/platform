"use client";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import Link from "@/components/ui/link";
import { RadioCardItem, RadioCardRoot } from "@/components/ui/radio-card";
import { toaster } from "@/components/ui/toaster";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useAllStudentRoles, useCourse, useCourseController } from "@/hooks/useCourseController";
import { useFeatureEnabled, useSuggestedDueDateEmphasisEnabled } from "@/hooks/useCourseFeatures";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { SETTINGS_ROW_FIELDS, summarizeInvalidFields, type AssignmentSettingsRowId } from "@/lib/assignmentFormErrors";
import {
  hasHandout,
  releasesWithoutHandout,
  resolveAssignmentFormCapabilities,
  validateAssignmentMaxLateTokens,
  validateAssignmentReleaseDate,
  validateAssignmentSuggestedDueDate,
  type AssignmentFormCapabilities,
  type RepoSourceContext,
  type SubmissionLockStatus
} from "@/lib/assignmentFormMatrix";
import {
  branchRulesSummary,
  buildAssignmentPlan,
  dueDateChange,
  gradingOptionsSummary,
  groupsSummary,
  lateWorkSummary,
  pullRequestSummary,
  repositoriesSummary,
  selfEvaluationSummary,
  type AssignmentPlanValues,
  type AssignmentSettingsValues
} from "@/lib/assignmentFormPlan";
import {
  assignmentKindOf,
  assignmentKindUnavailableReason,
  columnsForAssignmentKind,
  type AssignmentKind
} from "@/lib/assignmentKinds";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import {
  forgejoSettingState,
  repoModeUnavailableReason,
  submissionModeUnavailableReason
} from "@/lib/gitProviderOptions";
import { calculateSectionLabDueDate } from "@/lib/labDueDate";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useTableControllerTableValues } from "@/lib/TableController";
import { sectionTimeZoneLabel } from "@/lib/timezoneUtils";
import { appendTimezoneOffset, parseZonedFormDate, toDateTimeLocalValue } from "@/lib/utils";
import { Assignment, LabSection, LabSectionMeeting } from "@/utils/supabase/DatabaseTypes";
import {
  Badge,
  Box,
  Grid,
  GridItem,
  Heading,
  Input,
  NativeSelect,
  SegmentGroup,
  SimpleGrid,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import { useList } from "@refinedev/core";
import { UseFormReturnType } from "@refinedev/react-hook-form";
import { addMinutes } from "date-fns";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Controller, FieldErrors, FieldValues } from "react-hook-form";
import {
  FiClock,
  FiGitBranch,
  FiGitPullRequest,
  FiGlobe,
  FiShield,
  FiSliders,
  FiUserCheck,
  FiUsers
} from "react-icons/fi";
import { CheckboxField, DateTimeField, FormSection, SettingsRow } from "./formControls";
import { AssignmentKindPicker, LockedAssignmentKind } from "./kindPicker";
import { AssignmentPlanSummary, SidePanel } from "./planPanel";
import RepositoryHostPicker, { useSavedAssignment, useSelectedGitProvider } from "./repositoryHostPicker";

type SectionProps = {
  form: UseFormReturnType<Assignment>;
  capabilities: AssignmentFormCapabilities;
};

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
  return calculateSectionLabDueDate({
    meetings: labSectionMeetings.filter((meeting) => meeting.lab_section_id === labSection.id),
    labSection,
    courseTimeZone: timezone,
    assignmentDueDate: originalDueDate,
    minutesDueAfterLab
  });
}

export function LabDueDatePreview({ form, timezone }: { form: UseFormReturnType<Assignment>; timezone: string }) {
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

  // The edited deadline is a datetime-local wall clock in the course zone, as on save
  // (appendTimezoneOffset). `new TZDate(dueDate, timezone)` read it in the browser's zone instead,
  // so an instructor outside the course zone previewed a different cutoff, and could see a lab
  // qualify that the saved deadline excludes.
  const originalDueDate = parseZonedFormDate(dueDate, timezone);
  if (!originalDueDate) {
    return null;
  }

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

              // Effective due dates are shown in the course time zone, but a section that meets in
              // another zone has its lab end read in that zone; name the zone so the preview explains
              // why that section's deadline is offset.
              const zoneLabel = sectionTimeZoneLabel(labSection.time_zone, timezone);
              return (
                <Table.Row key={labSection.id}>
                  <Table.Cell py="1.5" fontSize="sm" fontWeight="medium">
                    {labSection.name}
                    {zoneLabel && ` (${zoneLabel})`}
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

/** How students work: alone, in groups, or either, and how groups are formed. */
function GroupSettings({ form, capabilities, timezone }: SectionProps & { timezone: string }) {
  const {
    register,
    control,
    formState: { errors }
  } = form;
  const locked = capabilities.locks.group_config;

  return (
    <VStack align="stretch" gap={4}>
      <Controller
        name="group_config"
        control={control}
        rules={{ required: capabilities.requiredFields.group_config ? "This is required" : false }}
        render={({ field }) => (
          <Field
            helperText={locked ?? undefined}
            errorText={errors.group_config?.message?.toString()}
            invalid={!!errors.group_config}
          >
            <SegmentGroup.Root
              aria-label="How students work"
              value={field.value ?? "individual"}
              onValueChange={(e) => e.value && field.onChange(e.value)}
              disabled={!!locked}
            >
              {/* No SegmentGroup.Indicator: it is measured, and in a copy of the page that was hidden it stays
                  empty, leaving the selected label unreadable. */}
              <SegmentGroup.Items
                css={{ "&[data-state=checked]": { bg: "fg", color: "bg" } }}
                items={[
                  { value: "individual", label: "Individually" },
                  { value: "groups", label: "In groups" },
                  { value: "both", label: "Either" }
                ]}
              />
            </SegmentGroup.Root>
          </Field>
        )}
      />
      {capabilities.sections.groupDetails && (
        <SimpleGrid columns={{ base: 1, sm: 2 }} gap={4}>
          <Field
            label="Smallest group"
            errorText={errors.min_group_size?.message?.toString()}
            invalid={!!errors.min_group_size}
            required
          >
            <Input
              type="number"
              {...register("min_group_size", {
                required: capabilities.requiredFields.min_group_size ? "This is required for group assignments" : false,
                min: { value: 1, message: "Groups need at least 1 student" }
              })}
            />
          </Field>
          <Field
            label="Largest group"
            errorText={errors.max_group_size?.message?.toString()}
            invalid={!!errors.max_group_size}
            required
          >
            <Input
              type="number"
              {...register("max_group_size", {
                required: capabilities.requiredFields.max_group_size ? "This is required for group assignments" : false,
                min: { value: 1, message: "Groups need at least 1 student" }
              })}
            />
          </Field>
          <Field label="Who forms groups">
            <Controller
              name="allow_student_formed_groups"
              control={control}
              render={({ field }) => (
                // The select has no empty option, so anything other than `true` shows as Instructors,
                // matching how the rest of the app reads this column.
                <NativeSelect.Root>
                  <NativeSelect.Field
                    name={field.name}
                    ref={field.ref}
                    value={field.value === true ? "true" : "false"}
                    onBlur={field.onBlur}
                    onChange={(e) => field.onChange(e.target.value === "true")}
                  >
                    <option value="false">Instructors</option>
                    <option value="true">Students</option>
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              )}
            />
          </Field>
          <DateTimeField
            form={form}
            name="group_formation_deadline"
            label="Groups lock on"
            helperText="Students can't change groups after this."
            timezone={timezone}
          />
        </SimpleGrid>
      )}
    </VStack>
  );
}

function LabDueDateSettings({ form, timezone }: { form: UseFormReturnType<Assignment>; timezone: string }) {
  const {
    register,
    watch,
    formState: { errors }
  } = form;
  const minutes = watch("minutes_due_after_lab") as unknown;
  const hasMinutes = minutes !== null && minutes !== undefined && minutes !== "";
  // Clearing the number while typing a new one must not close the section.
  const [open, setOpen] = useState(hasMinutes);
  useEffect(() => {
    if (hasMinutes) setOpen(true);
    else if (minutes === null) setOpen(false);
  }, [hasMinutes, minutes]);

  return (
    <VStack align="stretch" gap={4} mt={4}>
      <Field helperText="For example, 60 minutes after the student's own lab ends.">
        <Checkbox
          checked={open}
          onCheckedChange={(e) => {
            setOpen(!!e.checked);
            form.setValue("minutes_due_after_lab", (e.checked ? 60 : null) as never, {
              shouldValidate: !!e.checked,
              shouldDirty: true
            });
          }}
        >
          Set the due time from each student&apos;s lab section
        </Checkbox>
      </Field>
      {open && (
        <>
          <Field
            label="Minutes after lab ends"
            helperText="Counted from the student's last lab before the due date above."
            errorText={errors.minutes_due_after_lab?.message?.toString()}
            invalid={!!errors.minutes_due_after_lab}
            required
            maxW="xs"
          >
            <Input
              type="number"
              {...register("minutes_due_after_lab", {
                required: "This is required when using lab-based due dates",
                min: { value: 0, message: "Minutes must be at least 0" },
                valueAsNumber: true
              })}
            />
          </Field>
          <LabDueDatePreview form={form} timezone={timezone} />
        </>
      )}
    </VStack>
  );
}

type PriorAssignment = {
  /** Assignments students could continue from. Undefined while loading. */
  sources: Assignment[] | undefined;
  /** The chosen one, once the list has loaded. */
  source: Assignment | undefined;
  /**
   * The autograder setting a newly chosen source decides, or null when the instructor decides. An
   * assignment and the one it continues from share a handout, so they share this setting too. It is
   * applied on save instead of being written to the form, so looking at another source and going back
   * leaves the instructor's own choice alone.
   */
  autograder: boolean | null;
};

function usePriorAssignment(form: UseFormReturnType<Assignment>): PriorAssignment {
  const { course_id } = useParams();
  const { watch, getValues } = form;
  const provider = useSelectedGitProvider(form);
  const saved = useSavedAssignment(form);
  const enabled = assignmentKindOf(watch()) === "prior";

  // Filtered here because @refinedev/supabase emits a malformed PostgREST filter for `nin`.
  const currentId = getValues("id");
  const { data: priorAssignments } = useList<Assignment>({
    resource: "assignments",
    queryOptions: { enabled: !!course_id && enabled },
    filters: [{ field: "class_id", operator: "eq", value: Number.parseInt(course_id as string) }],
    pagination: { pageSize: 1000 }
  });
  const sources = priorAssignments?.data?.filter(
    (a) =>
      a.id !== currentId &&
      a.repo_mode !== "none" &&
      a.repo_mode !== "no_submission" &&
      // The provider trigger refuses a source on another host (#1091).
      (a.git_provider ?? "github") === provider
  );
  const sourceId = watch("source_assignment_id");
  const source = enabled ? sources?.find((a) => a.id === Number(sourceId)) : undefined;
  const isSaved = !!source && saved?.source_assignment_id === source.id;
  return { sources, source, autograder: source && !isSaved ? source.has_autograder !== false : null };
}

/** Where student repositories come from, who hosts them, and whether pushes are autograded. */
function RepositorySettings({
  form,
  capabilities,
  kind,
  prior
}: SectionProps & { kind: AssignmentKind; prior: PriorAssignment }) {
  const {
    register,
    control,
    formState: { errors }
  } = form;
  const provider = useSelectedGitProvider(form);
  const saved = useSavedAssignment(form);
  const isForgejo = capabilities.gitProvider === "forgejo";
  const { sources, source } = prior;
  const sourceAutograder = source ? source.has_autograder !== false : null;
  const sourceLocked = !!capabilities.locks.source_assignment_id;
  // An assignment that already continues from this one keeps it, so other settings can still be saved.
  const isSavedSource = (a: Assignment) => saved?.source_assignment_id === a.id;
  const sourceHasNoHandout = !!source && !isSavedSource(source) && !hasHandout(source);
  const sourceHasNoHandoutRef = useRef(sourceHasNoHandout);
  sourceHasNoHandoutRef.current = sourceHasNoHandout;
  // Pull-request work is graded without the autograder, so its source can't have one either. A saved
  // pull-request pair is exempt, so one that disagrees doesn't block other changes. Switching a saved
  // push assignment to pull requests is a new choice, so it is still checked.
  const savedPrPair = !!source && isSavedSource(source) && saved?.submission_mode === "pr";
  const prSourceConflict = capabilities.isPrMode && sourceAutograder === true && !savedPrPair;
  const prSourceConflictRef = useRef(prSourceConflict);
  prSourceConflictRef.current = prSourceConflict;

  const repoModeLock = capabilities.locks.repo_mode;
  const submissionModeLock = capabilities.locks.submission_mode;
  const forkReason = repoModeUnavailableReason(provider, "template_with_student_forks", saved);
  const prReason = submissionModeUnavailableReason(provider, "pr", saved);
  const autograderLock = capabilities.locks.has_autograder;
  // Until the prior assignment has loaded there is nothing to compare with, so don't offer a choice.
  const sourceLoading = kind === "prior" && !source && !!Number(form.watch("source_assignment_id"));
  // A saved pair that disagrees stays editable, so it can be put right.
  const autograderFollowsSource =
    kind === "prior" && !!source && sourceAutograder === capabilities.effectiveHasAutograder;

  return (
    <VStack align="stretch" gap={5}>
      {kind === "handout" && (
        <Controller
          name="repo_mode"
          control={control}
          render={({ field }) => (
            <Field label="How students get the code" helperText={repoModeLock ?? undefined}>
              <RadioCardRoot
                aria-label="How students get the code"
                value={field.value}
                onValueChange={(e) => e.value && field.onChange(e.value)}
                disabled={!!repoModeLock}
                size="sm"
                w="100%"
              >
                <SimpleGrid columns={{ base: 1, md: 2 }} gap={3}>
                  <RadioCardItem
                    value="template_only_staff"
                    label="Fresh copy"
                    description="Students can't see the handout repository itself."
                  />
                  <RadioCardItem
                    value="template_with_student_forks"
                    label="Fork of the handout"
                    description={forkReason ?? "Students can see the handout and pull in later changes."}
                    disabled={!!repoModeLock || !!forkReason}
                  />
                </SimpleGrid>
              </RadioCardRoot>
            </Field>
          )}
        />
      )}

      {capabilities.sections.sourceAssignment && (
        <Field
          label="Prior assignment"
          helperText={
            capabilities.locks.source_assignment_id ??
            "Each repository is a fork of the student's own repository on this assignment."
          }
          errorText={errors.source_assignment_id?.message?.toString()}
          invalid={!!errors.source_assignment_id}
          required
          disabled={sourceLocked}
        >
          <NativeSelect.Root disabled={sourceLocked}>
            <NativeSelect.Field
              {...register("source_assignment_id", {
                validate: (value: unknown) => {
                  if (!Number(value)) return "Choose the assignment students continue from";
                  if (sourceHasNoHandoutRef.current)
                    return "This assignment doesn't have a handout yet. Choose another";
                  return (
                    !prSourceConflictRef.current ||
                    "This assignment has the autograder on, which pull requests can't use. Choose another, or submit by push."
                  );
                },
                setValueAs: (value: unknown) => (value ? Number(value) : null)
              })}
            >
              <option value="">Select an assignment...</option>
              {sources?.map((a) => (
                <option key={a.id} value={a.id} disabled={!isSavedSource(a) && !hasHandout(a)}>
                  {!isSavedSource(a) && !hasHandout(a) ? `${a.title} (no handout yet)` : a.title}
                </option>
              ))}
            </NativeSelect.Field>
            <NativeSelect.Indicator />
          </NativeSelect.Root>
        </Field>
      )}

      {kind === "prior" && (
        <Controller
          name="submission_mode"
          control={control}
          render={({ field }) => (
            <Field label="How students submit" helperText={submissionModeLock ?? undefined}>
              <RadioCardRoot
                aria-label="How students submit"
                value={field.value === "pr" ? "pr" : "push"}
                onValueChange={(e) => e.value && field.onChange(e.value)}
                disabled={!!submissionModeLock}
                size="sm"
                w="100%"
              >
                <SimpleGrid columns={{ base: 1, md: 2 }} gap={3}>
                  <RadioCardItem value="push" label="Push" description="Students push to their repository." />
                  <RadioCardItem
                    value="pr"
                    label="Pull request"
                    description={prReason ?? "Students open a pull request against the handout."}
                    disabled={!!submissionModeLock || !!prReason}
                  />
                </SimpleGrid>
              </RadioCardRoot>
            </Field>
          )}
        />
      )}

      <CheckboxField
        form={form}
        name="has_autograder"
        label="Run the autograder"
        disabled={!!autograderLock || autograderFollowsSource || sourceLoading}
        // Shown off in pull-request mode without changing the stored choice, so switching back
        // restores it. Both save paths write what is shown.
        shownChecked={() => capabilities.effectiveHasAutograder}
        helperText={
          autograderLock ??
          (sourceLoading
            ? "Checking the prior assignment's setting…"
            : autograderFollowsSource
              ? `Same as ${source.title}, because both use one handout.`
              : capabilities.effectiveHasAutograder
                ? isForgejo
                  ? "Adds the grading workflow (grade.yml) to repositories. Student pushes run it."
                  : "Adds the grading workflow (grade.yml) to repositories. A push with #submit in the commit message runs it."
                : "No grading workflow. Each push to the default branch is a submission for you to grade by hand.")
        }
      />
      <RepositoryHostPicker form={form} />
    </VStack>
  );
}

function validateBranchPattern(value: string | null | undefined): true | string {
  const pattern = value?.trim();
  if (!pattern) return "This is required to find pull requests by branch name";
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return "This isn't a valid regular expression";
  }
}

function PullRequestSettings({ form, capabilities }: SectionProps) {
  const {
    register,
    watch,
    formState: { errors }
  } = form;
  const templateRepo = watch("template_repo");
  return (
    <VStack align="stretch" gap={4}>
      <Text fontSize="sm" color="fg.muted">
        {templateRepo ? (
          <>
            Students open pull requests against the handout, <strong>{templateRepo}</strong>.
          </>
        ) : (
          "Students open pull requests against the handout repository, which is created when you save."
        )}
      </Text>
      <SimpleGrid columns={{ base: 1, md: 2 }} gap={4}>
        <Field
          label="Base branch"
          helperText="Only pull requests into this branch count."
          errorText={errors.upstream_base_branch?.message?.toString()}
          invalid={!!errors.upstream_base_branch}
        >
          <Input placeholder="main" {...register("upstream_base_branch")} />
        </Field>
        <Field label="How to find a student's pull request">
          <NativeSelect.Root>
            <NativeSelect.Field {...register("pr_identification")}>
              <option value="base_branch">By base branch (ask if there is more than one)</option>
              <option value="branch_convention">By the name of the student&apos;s branch</option>
              <option value="manual">Staff link it by hand</option>
            </NativeSelect.Field>
            <NativeSelect.Indicator />
          </NativeSelect.Root>
        </Field>
        {capabilities.sections.prBranchConvention && (
          <Field
            label="Branch name pattern"
            helperText="A regular expression, such as ^submission/.+$"
            errorText={errors.pr_branch_convention?.message?.toString()}
            invalid={!!errors.pr_branch_convention}
            required
          >
            <Input
              placeholder="^submission/.+$"
              {...register("pr_branch_convention", { validate: validateBranchPattern })}
            />
          </Field>
        )}
      </SimpleGrid>
      <CheckboxField
        form={form}
        name="require_pr_open"
        label="Require an open pull request"
        helperText="Having an open, confirmed pull request is graded."
      />
    </VStack>
  );
}

function LateWorkSettings({
  form,
  capabilities,
  capabilitiesRef,
  courseId,
  classLateTokensPerStudent
}: SectionProps & {
  capabilitiesRef: { current: AssignmentFormCapabilities };
  courseId: number;
  classLateTokensPerStudent: number | null | undefined;
}) {
  const {
    register,
    watch,
    getValues,
    formState: { errors }
  } = form;
  const maxLateTokens = Number(watch("max_late_tokens") ?? 0);
  const requireBefore = watch("require_tokens_before_due_date") !== false;
  return (
    <VStack align="stretch" gap={4}>
      {classLateTokensPerStudent === 0 && maxLateTokens > 0 && (
        <Alert status="warning" title="Students in this course have no late tokens">
          <Text>
            This setting only limits how many of their course-wide tokens a student may spend here.
            {requireBefore
              ? ""
              : capabilities.isRepoBacked && !capabilities.isPrMode
                ? " Pushes after the deadline will be rejected."
                : " Submissions after the deadline will be rejected."}{" "}
            Give students tokens under{" "}
            <Link href={`/course/${courseId}/manage/course/due-date-extensions`}>
              Course Settings → Due Date Extensions
            </Link>
            .
          </Text>
        </Alert>
      )}
      <Field
        label="Most late tokens per student"
        helperText={
          <>
            0 means no late tokens.{" "}
            <Link href="https://docs.pawtograder.com/staff/assignments/configuration#late-tokens" target="_blank">
              Read the documentation
            </Link>
          </>
        }
        invalid={!!errors.max_late_tokens}
        errorText={errors.max_late_tokens?.message?.toString()}
        maxW="xs"
      >
        <Input
          type="number"
          {...register("max_late_tokens", {
            validate: (value) =>
              validateAssignmentMaxLateTokens(
                value,
                getValues("require_tokens_before_due_date"),
                capabilitiesRef.current
              )
          })}
        />
      </Field>
      <CheckboxField
        form={form}
        name="require_tokens_before_due_date"
        label="Students must apply late tokens before the due date"
        helperText="When off, a token is applied automatically when a student submits late."
      />
      {capabilities.sections.allowNotGradedSubmissions && (
        <CheckboxField
          form={form}
          name="allow_not_graded_submissions"
          label="Allow ungraded submissions after the deadline"
          helperText={
            capabilities.effectiveHasAutograder
              ? "A push with #NOT-GRADED in the commit message still gets autograder feedback, but no grade."
              : "A push with #NOT-GRADED in the commit message is accepted, but gets no grade."
          }
        />
      )}
    </VStack>
  );
}

function BranchSettings({ form, capabilities, forceOff }: SectionProps & { forceOff: boolean }) {
  const {
    register,
    formState: { errors }
  } = form;
  const lock = capabilities.locks.branch_protection;
  return (
    <VStack align="stretch" gap={4}>
      <Text fontSize="sm" color="fg.muted">
        {lock ?? "Rules for the default branch of every student and group repository."}
      </Text>
      <CheckboxField
        form={form}
        name="protect_block_force_push"
        label="Block force pushes"
        disabled={!!lock}
        shownChecked={(value) => !forceOff && value !== false}
      />
      <CheckboxField
        form={form}
        name="protect_require_pull_request"
        label="Require a pull request to change it"
        disabled={!!lock}
        shownChecked={(value) => !forceOff && value === true}
      />
      {capabilities.sections.requiredReviewers && (
        <Field
          label="Reviews needed"
          helperText="Approving reviews before a pull request can merge, from 0 to 5."
          errorText={errors.protect_required_reviewers?.message?.toString()}
          invalid={!!errors.protect_required_reviewers}
          maxW="xs"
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
      )}
    </VStack>
  );
}

function SelfEvaluationSettings({
  form,
  capabilities,
  timezone,
  onRetry
}: SectionProps & { timezone: string; onRetry?: () => void }) {
  const {
    register,
    control,
    formState: { errors }
  } = form;
  const ready = capabilities.requiredFields.eval_config;
  if (onRetry) {
    return (
      <Alert status="warning" title="Self-evaluation settings couldn't be loaded">
        <Text>Saving other changes leaves them as they are.</Text>
        <Button type="button" size="xs" variant="outline" mt={2} onClick={onRetry}>
          Try again
        </Button>
      </Alert>
    );
  }
  return (
    <VStack align="stretch" gap={4}>
      <Controller
        name={"eval_config" as never}
        control={control}
        render={({ field }) => (
          <Field
            disabled={!ready}
            helperText={
              ready ? "Students evaluate their own work after the deadline." : "Loading self-evaluation settings…"
            }
          >
            <Checkbox
              checked={(field.value as unknown) === "use_eval"}
              disabled={!ready}
              onCheckedChange={(e) => field.onChange(e.checked ? "use_eval" : "base_only")}
            >
              Require a self-evaluation
            </Checkbox>
          </Field>
        )}
      />
      {capabilities.sections.selfEvaluationDetails && (
        <>
          <SimpleGrid columns={{ base: 1, md: 2 }} gap={4}>
            <Field
              label="Hours to finish the self-evaluation"
              helperText="Counted from this assignment's due date."
              errorText={errors.deadline_offset?.message?.toString()}
              invalid={!!errors.deadline_offset}
              required
            >
              <Input
                type="number"
                {...register("deadline_offset", {
                  required: capabilities.requiredFields.deadline_offset
                    ? "This is required when self-evaluation is on"
                    : false,
                  min: { value: 0, message: "Must be at least 0" }
                })}
              />
            </Field>
            <DateTimeField
              form={form}
              name="self_review_release_at"
              label="Opens on"
              helperText="Opens for everyone at this time, whatever extensions they have. Leave blank to open it when the assignment is due."
              timezone={timezone}
            />
          </SimpleGrid>
          <CheckboxField
            form={form}
            name="allow_early"
            label="Allow students to submit it early"
            helperText="Students can finish the self-evaluation before the assignment is due."
          />
        </>
      )}
    </VStack>
  );
}

function GradingSettings({
  form,
  capabilities,
  timezone,
  forceAnalyticsOff
}: SectionProps & { timezone: string; forceAnalyticsOff: boolean }) {
  return (
    <VStack align="stretch" gap={4}>
      <Box maxW="xs">
        <DateTimeField
          form={form}
          name="regrade_deadline"
          label="Regrade requests close"
          helperText="Leave blank for no deadline."
          timezone={timezone}
        />
      </Box>
      <CheckboxField
        form={form}
        name="grader_pseudonymous_mode"
        label="Hide grader names from students"
        helperText="Students see a pseudonym. Staff still see the real name."
      />
      {capabilities.sections.leaderboard && (
        <CheckboxField
          form={form}
          name="show_leaderboard"
          label="Show students an autograder leaderboard"
          disabled={!!capabilities.locks.show_leaderboard}
          shownChecked={(value) => !capabilities.locks.show_leaderboard && value === true}
          helperText={capabilities.locks.show_leaderboard ?? "Shows the top autograder scores under pseudonyms."}
        />
      )}
      {capabilities.sections.repoAnalytics && (
        <CheckboxField
          form={form}
          name="enable_repo_analytics"
          label="Collect repository analytics"
          disabled={!!capabilities.locks.enable_repo_analytics}
          shownChecked={(value) => !forceAnalyticsOff && value === true}
          helperText={
            capabilities.locks.enable_repo_analytics ??
            "Shows staff the commits, pull requests, issues and comments on each submission."
          }
        />
      )}
    </VStack>
  );
}

/**
 * The New and Edit Assignment form (#1282). The first question picks the kind of assignment, and
 * only the settings that kind uses are shown. `lib/assignmentFormMatrix.ts` decides what those are.
 */
export default function AssignmentForm({
  form,
  onSubmit,
  hasSubmissions = false,
  submissionLockStatus,
  selfReviewReady = true,
  onRetrySelfReview,
  kindNote,
  banner,
  status,
  handoutSetupState
}: {
  form: UseFormReturnType<Assignment>;
  onSubmit: (values: FieldValues) => void;
  hasSubmissions?: boolean;
  submissionLockStatus?: SubmissionLockStatus;
  selfReviewReady?: boolean;
  /** Given when the self-evaluation settings could not be read. */
  onRetrySelfReview?: () => void;
  /** Shown under the choice of kind. */
  kindNote?: ReactNode;
  /** Shown above the form, for example when an existing assignment has a problem to fix. */
  banner?: ReactNode;
  /** Replaces the plan in the side panel for an existing assignment. */
  status?: ReactNode;
  /** On edit, the state of the handout's setup row. The database reads it before a switch to a handout. */
  handoutSetupState?: string | null;
}) {
  const errorRole = useStaffErrorRole();
  const {
    handleSubmit,
    register,
    watch,
    setValue,
    getValues,
    clearErrors,
    reset,
    formState: { errors, dirtyFields }
  } = form;

  const { role: classRole } = useClassProfiles();
  const course = classRole.classes;
  // Read live, not from the role snapshot, so a change in Course Settings shows after navigating back.
  const liveCourse = useCourse();
  const studentCount = useAllStudentRoles().length || null;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<AssignmentSettingsRowId>>(new Set());
  const timezone = course.time_zone || "America/New_York";
  const showSuggestedDueDate = useSuggestedDueDateEmphasisEnabled();
  const saved = useSavedAssignment(form);
  const savedAssignmentRef = useRef(saved);
  savedAssignmentRef.current = saved;
  const isEditing = !!getValues("id") || !!saved?.id;
  // #1196: a paper exam in a course that hasn't turned exams on leads to pages that don't open.
  const examsEnabled = useFeatureEnabled(COURSE_FEATURES.EXAMS);
  const provider = useSelectedGitProvider(form);
  const forgejoSetting = forgejoSettingState(provider, saved);
  const formRef = useRef<HTMLFormElement>(null);

  const values = watch();
  const kindColumns = {
    assignment_type: values.assignment_type as string | undefined,
    repo_mode: values.repo_mode as string | undefined,
    submission_mode: values.submission_mode as string | undefined
  };
  const kind = assignmentKindOf(kindColumns);
  const releaseAt = parseZonedFormDate(toDateTimeLocalValue(values.release_date, timezone), timezone);
  const isReleased = !!releaseAt && releaseAt.getTime() <= Date.now();
  const prior = usePriorAssignment(form);
  const labMinutes = values.minutes_due_after_lab as unknown;
  const repoSource: RepoSourceContext = { githubOrg: liveCourse?.github_org, handoutSetupState };

  const capabilities = resolveAssignmentFormCapabilities({
    mode: isEditing ? "edit" : "create",
    assignmentType: kindColumns.assignment_type,
    repoMode: kindColumns.repo_mode,
    submissionMode: kindColumns.submission_mode,
    groupConfig: values.group_config as string | undefined,
    gitProvider: provider,
    hasAutograder: prior.autograder ?? (values.has_autograder as boolean | undefined),
    selfReviewEnabled: (values as Record<string, unknown>).eval_config === "use_eval",
    selfReviewReady,
    withLabDueDate: labMinutes !== null && labMinutes !== undefined && labMinutes !== "",
    protectRequirePullRequest: values.protect_require_pull_request === true,
    prIdentification: values.pr_identification as string | undefined,
    hasSubmissions,
    submissionLockStatus,
    saved
  });

  // react-hook-form keeps the first `validate` callback it is given, so those read this ref.
  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const priorAutograderRef = useRef(prior.autograder);
  priorAutograderRef.current = prior.autograder;
  const repoSourceRef = useRef(repoSource);
  repoSourceRef.current = repoSource;
  const validateRelease = (value: string): true | string => {
    const valid = validateAssignmentReleaseDate(value, timezone, capabilitiesRef.current);
    if (valid !== true) return valid;
    const current = getValues();
    return (
      !releasesWithoutHandout({
        saved: savedAssignmentRef.current,
        assignmentType: current.assignment_type,
        repoMode: current.repo_mode,
        provider: current.git_provider,
        ...repoSourceRef.current,
        release: parseZonedFormDate(toDateTimeLocalValue(value, timezone), timezone)
      }) || "Choose a future date. This assignment has no handout yet, so students' repositories can't be created."
    );
  };

  const setRowOpen = useCallback((row: AssignmentSettingsRowId, open: boolean) => {
    setOpenRows((current) => {
      const next = new Set(current);
      if (open) next.add(row);
      else next.delete(row);
      return next;
    });
  }, []);

  const chooseKind = useCallback(
    (next: AssignmentKind) => {
      const columns = columnsForAssignmentKind(next, getValues() as never);
      for (const [name, value] of Object.entries(columns)) {
        setValue(name as keyof Assignment, value as never, { shouldDirty: true });
      }
    },
    [getValues, setValue]
  );

  // Without this, a save that fails validation looks like nothing happened: the inline message is
  // often off screen or inside a closed row.
  const onInvalid = useCallback((formErrors: FieldErrors<Assignment>) => {
    const invalidKeys = Object.keys(formErrors);
    if (invalidKeys.length === 0) return;
    const { names, rows } = summarizeInvalidFields(invalidKeys);
    setOpenRows((current) => new Set([...current, ...rows]));
    toaster.error({
      title: "Couldn't save — please fix the highlighted fields",
      description: `Check: ${names.join(", ")}`
    });
    // Wait a frame so a row that just opened is visible.
    requestAnimationFrame(() => {
      const firstInvalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)');
      firstInvalid?.scrollIntoView({ behavior: "smooth", block: "center" });
      firstInvalid?.focus({ preventScroll: true });
    });
  }, []);

  // A hidden field must never block a save. Its value stays, so switching kinds back restores it.
  const hiddenFieldKeySig = capabilities.hiddenFieldKeys.join(",");
  useEffect(() => {
    if (hiddenFieldKeySig) {
      clearErrors(hiddenFieldKeySig.split(",") as (keyof Assignment)[]);
    }
  }, [hiddenFieldKeySig, clearErrors]);

  useEffect(() => {
    if (capabilities.allowPastReleaseDate) {
      clearErrors("release_date");
    }
  }, [capabilities.allowPastReleaseDate, clearErrors]);

  const minReleaseLocal = new TZDate(addMinutes(TZDate.tz(timezone), 1), timezone).toISOString().slice(0, -13);

  const onSubmitWrapper = useCallback(
    async (submitted: FieldValues) => {
      setIsSubmitting(true);
      // The inputs hold wall-clock times in the course time zone.
      const withDates = {
        ...submitted,
        has_autograder: priorAutograderRef.current ?? submitted.has_autograder,
        release_date: appendTimezoneOffset(submitted.release_date, timezone),
        due_date: appendTimezoneOffset(submitted.due_date, timezone),
        suggested_due_date: submitted.suggested_due_date
          ? appendTimezoneOffset(submitted.suggested_due_date, timezone)
          : null,
        group_formation_deadline: appendTimezoneOffset(submitted.group_formation_deadline, timezone),
        regrade_deadline: appendTimezoneOffset(submitted.regrade_deadline, timezone),
        self_review_release_at: submitted.self_review_release_at
          ? appendTimezoneOffset(submitted.self_review_release_at, timezone)
          : null
      };
      try {
        await onSubmit(withDates);
      } catch (error) {
        toaster.error({
          title: isEditing ? "Error updating assignment" : "Error creating assignment",
          description: getUserFacingErrorMessage(error, { role: errorRole })
        });
      } finally {
        setIsSubmitting(false);
      }
    },
    [errorRole, isEditing, onSubmit, timezone]
  );

  const plan =
    kind &&
    buildAssignmentPlan({
      kind,
      capabilities,
      values: values as AssignmentPlanValues,
      timeZone: timezone,
      courseSlug: liveCourse?.slug,
      studentCount,
      createsSolutionRepo: provider !== "forgejo" || !!liveCourse?.github_org,
      missingGitHubOrg: provider !== "forgejo" && !!liveCourse && !liveCourse.github_org?.trim()
    });

  const settings = values as AssignmentSettingsValues;
  const dueChange = isEditing ? dueDateChange(saved?.due_date, values.due_date, timezone) : null;
  const unsaved = Object.keys(dirtyFields).length > 0;
  // The assignment layout mounts the edit page twice, so fixed ids would repeat.
  const kindHeadingId = useId();
  const otherHeadingId = useId();
  const kindLocked = !isEditing
    ? null
    : capabilities.isCode
      ? capabilities.locks.repo_mode
      : "Can't change after creation.";
  const repositories = kind && capabilities.isRepoBacked && (
    <RepositorySettings form={form} capabilities={capabilities} kind={kind} prior={prior} />
  );

  const row = (id: AssignmentSettingsRowId) => ({
    open: openRows.has(id),
    onOpenChange: (open: boolean) => setRowOpen(id, open)
  });
  const rowHasError = (id: AssignmentSettingsRowId) => SETTINGS_ROW_FIELDS[id].some((field) => field in errors);
  const summary = (id: AssignmentSettingsRowId, text: string) =>
    rowHasError(id) ? "Something here needs fixing." : text;

  return (
    <form ref={formRef} onSubmit={handleSubmit(onSubmitWrapper, onInvalid)} noValidate>
      <Grid
        templateColumns={{ base: "minmax(0, 1fr)", xl: `minmax(0, 1fr) ${isEditing ? "288px" : "336px"}` }}
        gap={5}
        alignItems="start"
      >
        <GridItem>
          <VStack align="stretch" gap={5}>
            {banner}
            <Box as="section" aria-labelledby={kindHeadingId} borderWidth="1px" borderColor="border" p={5}>
              <Heading as="h3" id={kindHeadingId} fontSize="md" fontWeight="semibold" mb={4}>
                {isEditing ? "What students turn in" : "What will students turn in?"}
              </Heading>
              {kindLocked && kind ? (
                <LockedAssignmentKind kind={kind} reason={kindLocked} />
              ) : (
                <AssignmentKindPicker
                  value={kind}
                  onChange={chooseKind}
                  labelledBy={kindHeadingId}
                  unavailableReason={(candidate) =>
                    assignmentKindUnavailableReason({
                      kind: candidate,
                      current: kindColumns,
                      capabilities,
                      provider,
                      saved,
                      examsEnabled,
                      released: isReleased,
                      ...repoSource
                    })
                  }
                />
              )}
              {isEditing && !kindLocked && (
                <Text fontSize="sm" color="fg.muted" mt={3}>
                  You can switch until the first submission.
                </Text>
              )}
              {kindNote}
            </Box>

            {kind && (
              <>
                <FormSection title="Basics">
                  <Grid templateColumns={{ base: "1fr", md: "2.2fr 1.2fr 0.8fr" }} gap={4}>
                    <Field
                      label="Title"
                      errorText={errors.title?.message?.toString()}
                      invalid={!!errors.title}
                      required
                    >
                      <Input {...register("title", { required: "This is required" })} />
                    </Field>
                    <Field
                      label="Short name"
                      helperText={
                        isEditing
                          ? "Can't change after creation."
                          : `${capabilities.isRepoBacked ? "Used in repository names, such as hw1. " : "Such as hw1. "}Can't change later.`
                      }
                      errorText={errors.slug?.message?.toString()}
                      invalid={!!errors.slug}
                      required
                    >
                      <Input
                        // An older assignment can have a name these rules refuse. It can't change now,
                        // so checking it would only block the save.
                        {...register(
                          "slug",
                          isEditing
                            ? {}
                            : {
                                required: "This is required",
                                pattern: {
                                  value: /^[a-z0-9_-]+$/,
                                  message: "Use only lowercase letters, numbers, underscores and hyphens"
                                },
                                maxLength: { value: 16, message: "Use at most 16 characters" }
                              }
                        )}
                        disabled={!!capabilities.locks.slug}
                      />
                    </Field>
                    <Field
                      label="Points"
                      errorText={errors.total_points?.message?.toString()}
                      invalid={!!errors.total_points}
                      required
                    >
                      <Input
                        type="number"
                        {...register("total_points", {
                          required: "This is required",
                          min: { value: 0, message: "Must be at least 0" }
                        })}
                      />
                    </Field>
                  </Grid>
                </FormSection>

                <FormSection
                  title="Dates"
                  aside={
                    <Badge variant="subtle" size="md">
                      <FiGlobe aria-hidden="true" />
                      {timezone}
                    </Badge>
                  }
                >
                  <SimpleGrid columns={{ base: 1, md: capabilities.sections.suggestedDueDate ? 3 : 2 }} gap={4}>
                    <DateTimeField
                      form={form}
                      name="release_date"
                      label="Release"
                      required
                      timezone={timezone}
                      min={capabilities.allowPastReleaseDate ? undefined : minReleaseLocal}
                      helperText={
                        !isEditing && capabilities.isPaperExam
                          ? "Can be in the past, for work already done on paper."
                          : undefined
                      }
                      rules={{ validate: validateRelease }}
                    />
                    <DateTimeField
                      form={form}
                      name="due_date"
                      label="Due"
                      required
                      timezone={timezone}
                      helperText={
                        capabilities.isPaperExam
                          ? "When students do it. Shown on the course schedule."
                          : capabilities.isNoSubmission
                            ? "Shown on the course schedule."
                            : undefined
                      }
                      // Moving this date earlier can break the suggested-date rule, so check that too.
                      rules={{ required: "This is required", deps: ["suggested_due_date"] }}
                    />
                    {capabilities.sections.suggestedDueDate && (
                      // Shown even when the course flag is off, so staff can set it ahead of time or
                      // clear one left from an earlier term. The helper says whether students see it.
                      <DateTimeField
                        form={form}
                        name="suggested_due_date"
                        label="Suggested due"
                        timezone={timezone}
                        helperText={
                          showSuggestedDueDate
                            ? "Students see this as the due date. The Due date ends the resubmission window."
                            : "Students don't see this. Turn on Suggested due dates in Course Settings to show it."
                        }
                        rules={{
                          validate: (value: string) =>
                            validateAssignmentSuggestedDueDate(
                              value,
                              getValues("due_date"),
                              timezone,
                              capabilitiesRef.current
                            ),
                          deps: ["due_date"]
                        }}
                      />
                    )}
                  </SimpleGrid>
                  {capabilities.sections.labDueDate && <LabDueDateSettings form={form} timezone={timezone} />}
                  {dueChange && (
                    <Alert status="info" title={dueChange.title} mt={4}>
                      <Text>
                        It was {dueChange.previous}. Extensions students already have are added to the new date.
                      </Text>
                    </Alert>
                  )}
                </FormSection>

                {repositories && !isEditing && (
                  <FormSection title="Repositories" description="Pawtograder creates these for you.">
                    {repositories}
                  </FormSection>
                )}

                {capabilities.sections.groups && !kindLocked && (
                  <FormSection title="Working together">
                    <GroupSettings form={form} capabilities={capabilities} timezone={timezone} />
                  </FormSection>
                )}

                <Box as="section" aria-labelledby={otherHeadingId} borderWidth="1px" borderColor="border">
                  <Box px={5} py={3} bg="bg.subtle">
                    <Heading as="h3" id={otherHeadingId} fontSize="md" fontWeight="semibold">
                      Other settings
                    </Heading>
                  </Box>
                  {repositories && isEditing && (
                    <SettingsRow
                      icon={FiGitBranch}
                      title="Repositories"
                      summary={summary("repositories", repositoriesSummary(capabilities))}
                      {...row("repositories")}
                    >
                      {repositories}
                    </SettingsRow>
                  )}
                  {capabilities.sections.groups && kindLocked && (
                    <SettingsRow
                      icon={FiUsers}
                      title="Working together"
                      summary={summary("groups", groupsSummary(capabilities, values))}
                      {...row("groups")}
                    >
                      <GroupSettings form={form} capabilities={capabilities} timezone={timezone} />
                    </SettingsRow>
                  )}
                  {capabilities.sections.prConfiguration && (
                    <SettingsRow
                      icon={FiGitPullRequest}
                      title="Pull requests"
                      summary={summary("pull_request", pullRequestSummary(settings))}
                      {...row("pull_request")}
                    >
                      <PullRequestSettings form={form} capabilities={capabilities} />
                    </SettingsRow>
                  )}
                  {capabilities.sections.lateSubmissions && (
                    <SettingsRow
                      icon={FiClock}
                      title="Late work"
                      summary={summary("late", lateWorkSummary(settings, capabilities))}
                      {...row("late")}
                    >
                      <LateWorkSettings
                        form={form}
                        capabilities={capabilities}
                        capabilitiesRef={capabilitiesRef}
                        courseId={course.id}
                        classLateTokensPerStudent={liveCourse?.late_tokens_per_student}
                      />
                    </SettingsRow>
                  )}
                  {capabilities.isRepoBacked && (
                    <SettingsRow
                      icon={FiShield}
                      title="Branch rules"
                      summary={summary("branch", branchRulesSummary(settings, forgejoSetting.forceOff))}
                      {...row("branch")}
                    >
                      <BranchSettings form={form} capabilities={capabilities} forceOff={forgejoSetting.forceOff} />
                    </SettingsRow>
                  )}
                  <SettingsRow
                    icon={FiUserCheck}
                    title="Self-evaluation"
                    summary={summary(
                      "self_evaluation",
                      onRetrySelfReview
                        ? "Couldn't be loaded."
                        : selfEvaluationSummary(settings, capabilities, selfReviewReady)
                    )}
                    {...row("self_evaluation")}
                  >
                    <SelfEvaluationSettings
                      form={form}
                      capabilities={capabilities}
                      timezone={timezone}
                      onRetry={onRetrySelfReview}
                    />
                  </SettingsRow>
                  <SettingsRow
                    icon={FiSliders}
                    title="Grading options"
                    summary={summary("grading", gradingOptionsSummary(settings, capabilities, timezone))}
                    {...row("grading")}
                  >
                    <GradingSettings
                      form={form}
                      capabilities={capabilities}
                      timezone={timezone}
                      forceAnalyticsOff={forgejoSetting.forceOff}
                    />
                  </SettingsRow>
                </Box>
              </>
            )}
          </VStack>
        </GridItem>

        <SidePanel
          footer={
            <>
              <Button type="submit" loading={isSubmitting} disabled={!kind} colorPalette="green" formNoValidate>
                {isEditing ? "Save changes" : "Create assignment"}
              </Button>
              {isEditing && (
                <>
                  {unsaved && (
                    <Button type="button" variant="ghost" onClick={() => reset()} disabled={isSubmitting}>
                      Discard changes
                    </Button>
                  )}
                  <Text fontSize="xs" color="fg.muted" textAlign="center" role="status">
                    {unsaved ? "You have unsaved changes" : "No unsaved changes"}
                  </Text>
                </>
              )}
            </>
          }
        >
          {isEditing && status ? (
            status
          ) : plan ? (
            <AssignmentPlanSummary plan={plan} />
          ) : (
            <Text p={5} fontSize="sm" color="fg.muted">
              Choose what students will turn in to see what Pawtograder will set up.
            </Text>
          )}
        </SidePanel>
      </Grid>
    </form>
  );
}
