"use client";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { toaster } from "@/components/ui/toaster";
import { useCourseController } from "@/hooks/useCourseController";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import {
  useIsTableControllerReady,
  useListTableControllerValues,
  useTableControllerTableValues
} from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import type {
  GradingAssignmentDefaultProfile,
  UserRoleWithPrivateProfileAndUser
} from "@/utils/supabase/DatabaseTypes";
import {
  MAX_REMINDER_INTERVAL_HOURS,
  MAX_REVIEW_DUE_HOURS,
  normalizeProfileIdSubset,
  normalizeCcEmails,
  numberInputValueAs
} from "../../assignments/new/form";
import {
  Box,
  CardBody,
  CardHeader,
  CardRoot,
  CardTitle,
  Checkbox,
  Fieldset,
  Heading,
  HStack,
  Input,
  NativeSelectField,
  NativeSelectRoot,
  Text,
  VStack
} from "@chakra-ui/react";
import { useCreate, useDelete, useList, useUpdate } from "@refinedev/core";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { LuCheck } from "react-icons/lu";

type GradingCcEmails = { emails: string[] };

type FormValues = {
  name: GradingAssignmentDefaultProfile["name"];
  description: string;
  auto_assign_at_deadline: GradingAssignmentDefaultProfile["auto_assign_at_deadline"];
  auto_assign_assignee_pool: GradingAssignmentDefaultProfile["auto_assign_assignee_pool"];
  auto_assign_review_due_hours: GradingAssignmentDefaultProfile["auto_assign_review_due_hours"];
  auto_assign_grader_subset_private_profile_ids: string[];
  late_grading_reminders_enabled: GradingAssignmentDefaultProfile["late_grading_reminders_enabled"];
  late_grading_reminder_interval_hours: GradingAssignmentDefaultProfile["late_grading_reminder_interval_hours"];
  late_grading_reply_to: string;
  late_grading_cc_emails: GradingCcEmails;
};

const defaultValues: FormValues = {
  name: "",
  description: "",
  auto_assign_at_deadline: false,
  auto_assign_assignee_pool: "graders",
  auto_assign_review_due_hours: 72,
  auto_assign_grader_subset_private_profile_ids: [],
  late_grading_reminders_enabled: false,
  late_grading_reminder_interval_hours: 12,
  late_grading_reply_to: "",
  late_grading_cc_emails: { emails: [] }
};

const parseCcEmails = (value: string): GradingCcEmails => ({
  emails: value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
});

const PROFILE_PAGE_SIZE = 50;

export default function GradingAssignmentDefaultsPage() {
  const errorRole = useStaffErrorRole();
  const { course_id } = useParams();
  const classId = Number(course_id);
  const isValidClassId = Number.isFinite(classId);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const editingIdRef = useRef<number | null>(null);
  const draftTokenRef = useRef(0);
  editingIdRef.current = editingId;

  const form = useForm<FormValues>({ defaultValues });
  const {
    register,
    control,
    watch,
    setValue,
    reset,
    formState: { errors, isSubmitting }
  } = form;

  const remindersEnabled = watch("late_grading_reminders_enabled");
  const autoAssignEnabled = watch("auto_assign_at_deadline");
  const assigneePool = watch("auto_assign_assignee_pool");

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
  const gradersOnly = useCallback((r: UserRoleWithPrivateProfileAndUser) => r.role === "grader" && !r.disabled, []);
  const graderCourseRoles = useListTableControllerValues(userRolesWithProfiles, gradersOnly);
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

  useEffect(() => {
    if (assigneePool !== "graders") {
      setValue("auto_assign_grader_subset_private_profile_ids", []);
    }
  }, [assigneePool, setValue]);
  // CC field shows the raw text the user types; re-deriving it from the parsed array would
  // strip separators mid-typing. Synced with form state only at the reset points below.
  const [ccText, setCcText] = useState("");

  const {
    data: profileData,
    isLoading: isProfilesLoading,
    isError: isProfilesError,
    error: profilesError,
    refetch
  } = useList<GradingAssignmentDefaultProfile>({
    resource: "grading_assignment_default_profiles",
    filters: [{ field: "class_id", operator: "eq", value: classId }],
    sorters: [{ field: "name", order: "asc" }],
    pagination: { current: currentPage, pageSize: PROFILE_PAGE_SIZE },
    queryOptions: { enabled: isValidClassId }
  });

  const profiles = useMemo(() => profileData?.data ?? [], [profileData?.data]);
  const totalProfiles = profileData?.total ?? profiles.length;
  const totalPages = Math.max(1, Math.ceil(totalProfiles / PROFILE_PAGE_SIZE));

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const { mutateAsync: createProfile } = useCreate();
  const { mutateAsync: updateProfile } = useUpdate();
  const { mutateAsync: deleteProfile } = useDelete();
  const isMutating = isSubmitting || deletingId !== null;

  const startEdit = (profile: GradingAssignmentDefaultProfile) => {
    if (isMutating) return;
    draftTokenRef.current += 1;
    setEditingId(profile.id);
    editingIdRef.current = profile.id;
    reset({
      name: profile.name,
      description: profile.description ?? "",
      auto_assign_at_deadline: profile.auto_assign_at_deadline,
      auto_assign_assignee_pool: profile.auto_assign_assignee_pool,
      auto_assign_review_due_hours: profile.auto_assign_review_due_hours,
      auto_assign_grader_subset_private_profile_ids: normalizeProfileIdSubset(
        profile.auto_assign_grader_subset_private_profile_ids
      ),
      late_grading_reminders_enabled: profile.late_grading_reminders_enabled,
      late_grading_reminder_interval_hours: profile.late_grading_reminder_interval_hours ?? 12,
      late_grading_reply_to: profile.late_grading_reply_to ?? "",
      late_grading_cc_emails: normalizeCcEmails(profile.late_grading_cc_emails)
    });
    setCcText(normalizeCcEmails(profile.late_grading_cc_emails).emails.join(", "));
  };

  const clearForm = () => {
    draftTokenRef.current += 1;
    setEditingId(null);
    editingIdRef.current = null;
    reset(defaultValues);
    setCcText("");
  };

  const onSubmit = form.handleSubmit(async (values) => {
    if (!isValidClassId) {
      toaster.error({
        title: "Invalid course",
        description: "Cannot save grading defaults without a valid course id."
      });
      return;
    }

    const submitDraftToken = draftTokenRef.current;
    const submitEditingId = editingIdRef.current;

    const payload = {
      class_id: classId,
      name: values.name.trim(),
      description: values.description?.trim() || null,
      auto_assign_at_deadline: values.auto_assign_at_deadline,
      auto_assign_assignee_pool: values.auto_assign_assignee_pool,
      auto_assign_review_due_hours: values.auto_assign_review_due_hours ?? 72,
      auto_assign_grader_subset_private_profile_ids:
        values.auto_assign_assignee_pool === "graders"
          ? normalizeProfileIdSubset(values.auto_assign_grader_subset_private_profile_ids)
          : [],
      late_grading_reminders_enabled: values.late_grading_reminders_enabled,
      late_grading_reminder_interval_hours: values.late_grading_reminders_enabled
        ? (values.late_grading_reminder_interval_hours ?? 12)
        : null,
      late_grading_reply_to: values.late_grading_reply_to?.trim() || null,
      late_grading_cc_emails: normalizeCcEmails(values.late_grading_cc_emails)
    };

    try {
      if (submitEditingId) {
        await updateProfile({
          resource: "grading_assignment_default_profiles",
          id: submitEditingId,
          values: payload
        });
        toaster.success({ title: "Profile updated" });
      } else {
        await createProfile({
          resource: "grading_assignment_default_profiles",
          values: payload
        });
        toaster.success({ title: "Profile created" });
      }
      if (draftTokenRef.current === submitDraftToken) {
        clearForm();
      }
      await refetch();
    } catch (error) {
      toaster.error({
        title: submitEditingId ? "Failed to update profile" : "Failed to create profile",
        description: getUserFacingErrorMessage(error, { role: errorRole })
      });
    }
  });

  const handleDelete = async (id: number) => {
    if (isMutating) return;
    setDeletingId(id);
    try {
      const supabase = createClient();
      const { count, error: countError } = await supabase
        .from("assignments")
        .select("*", { count: "exact", head: true })
        .eq("grading_default_profile_id", id);

      if (countError) {
        toaster.error({
          title: "Could not check assignment references",
          description: countError.message
        });
        return;
      }

      const refCount = count ?? 0;
      const refNote =
        refCount > 0
          ? ` ${refCount} assignment${refCount === 1 ? "" : "s"} reference this profile; those assignments will show no saved profile after deletion.`
          : "";
      const confirmed = window.confirm(`Delete this grading default profile?${refNote}`);
      if (!confirmed) {
        return;
      }

      await deleteProfile({ resource: "grading_assignment_default_profiles", id });
      toaster.success({ title: "Profile deleted" });
      if (editingIdRef.current === id) {
        clearForm();
      }
      await refetch();
    } catch (error) {
      toaster.error({
        title: "Failed to delete profile",
        description: getUserFacingErrorMessage(error, { role: errorRole })
      });
    } finally {
      setDeletingId(null);
    }
  };

  if (!isValidClassId) {
    return (
      <Box p={4}>
        <Heading size="lg">Grading Assignment Defaults</Heading>
        <Text color="fg.error">Invalid course id.</Text>
      </Box>
    );
  }

  return (
    <Box p={4}>
      <VStack align="stretch" gap={6}>
        <Box>
          <Heading size="lg">Grading Assignment Defaults</Heading>
          <Text fontSize="sm" color="fg.muted" maxW="4xl">
            Create reusable profiles for grading auto-assignment at deadline and late grading reminders. Instructors can
            apply these profiles when creating or editing assignments.
          </Text>
        </Box>

        <CardRoot>
          <CardHeader>
            <CardTitle>{editingId ? "Edit grading profile" : "New grading profile"}</CardTitle>
          </CardHeader>
          <CardBody>
            <form onSubmit={onSubmit}>
              <Fieldset.Root maxW="2xl">
                <Fieldset.Content>
                  <Field
                    label="Profile name"
                    required
                    errorText={errors.name?.message?.toString()}
                    invalid={!!errors.name}
                  >
                    <Input
                      {...register("name", {
                        required: "Profile name is required",
                        validate: (value) => value.trim().length > 0 || "Profile name is required"
                      })}
                    />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field label="Description">
                    <Input {...register("description")} placeholder="Optional note about when to use this profile" />
                  </Field>
                </Fieldset.Content>
                <Fieldset.Content>
                  <Field helperText="Automatically assign grading reviews right at assignment deadline.">
                    <Controller
                      name="auto_assign_at_deadline"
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
                          <Checkbox.Label>Auto assign at deadline</Checkbox.Label>
                        </Checkbox.Root>
                      )}
                    />
                  </Field>
                </Fieldset.Content>
                {autoAssignEnabled && (
                  <>
                    <Fieldset.Content>
                      <Field
                        label="Assignee pool"
                        helperText={
                          assigneePool === "lab_leaders"
                            ? "Each submission is assigned to all lab leaders for the lab section (grader/instructor leaders only)."
                            : assigneePool === "group_mentors"
                              ? "Each submission is assigned to its group's mentor when the mentor is staff (grader/instructor)."
                              : "Staff used when auto-assigning at deadline."
                        }
                      >
                        <NativeSelectRoot>
                          <NativeSelectField {...register("auto_assign_assignee_pool")}>
                            <option value="graders">Graders (all or selected subset)</option>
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
                          helperText="Check graders to rotate only within this set. Leave all unchecked to include every active grader."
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
                        label="Review due hours after deadline"
                        errorText={errors.auto_assign_review_due_hours?.message?.toString()}
                        invalid={!!errors.auto_assign_review_due_hours}
                      >
                        <Input
                          type="number"
                          step={1}
                          {...register("auto_assign_review_due_hours", {
                            min: { value: 0, message: "Must be at least 0 hours" },
                            max: {
                              value: MAX_REVIEW_DUE_HOURS,
                              message: `Must be at most ${MAX_REVIEW_DUE_HOURS} hours`
                            },
                            validate: (value) =>
                              value === null ||
                              value === undefined ||
                              Number.isInteger(value) ||
                              "Must be a whole number",
                            setValueAs: numberInputValueAs(72)
                          })}
                        />
                      </Field>
                    </Fieldset.Content>
                  </>
                )}
                <Fieldset.Content>
                  <Field helperText="Send late grading reminders at deadline and on a repeat interval.">
                    <Controller
                      name="late_grading_reminders_enabled"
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
                        errorText={errors.late_grading_reminder_interval_hours?.message?.toString()}
                        invalid={!!errors.late_grading_reminder_interval_hours}
                      >
                        <Input
                          type="number"
                          step={1}
                          {...register("late_grading_reminder_interval_hours", {
                            required: "Reminder interval is required when reminders are enabled",
                            min: { value: 1, message: "Must be at least 1 hour" },
                            max: {
                              value: MAX_REMINDER_INTERVAL_HOURS,
                              message: `Must be at most ${MAX_REMINDER_INTERVAL_HOURS} hours (28 days)`
                            },
                            validate: (value) =>
                              value === null ||
                              value === undefined ||
                              Number.isInteger(value) ||
                              "Must be a whole number",
                            setValueAs: numberInputValueAs(null)
                          })}
                        />
                      </Field>
                    </Fieldset.Content>
                    <Fieldset.Content>
                      <Field label="Reply-to email">
                        <Input type="email" {...register("late_grading_reply_to")} />
                      </Field>
                    </Fieldset.Content>
                    <Fieldset.Content>
                      <Field label="CC emails" helperText="Comma-separated emails copied on reminders.">
                        <Input
                          value={ccText}
                          onChange={(event) => {
                            setCcText(event.target.value);
                            setValue("late_grading_cc_emails", parseCcEmails(event.target.value));
                          }}
                          placeholder="staff@example.edu, lead-ta@example.edu"
                        />
                      </Field>
                    </Fieldset.Content>
                  </>
                )}
                <Fieldset.Content>
                  <HStack>
                    <Button type="submit" loading={isSubmitting} disabled={isMutating} colorPalette="green">
                      {editingId ? "Update profile" : "Create profile"}
                    </Button>
                    {editingId && (
                      <Button type="button" variant="outline" disabled={isMutating} onClick={clearForm}>
                        Cancel editing
                      </Button>
                    )}
                  </HStack>
                </Fieldset.Content>
              </Fieldset.Root>
            </form>
          </CardBody>
        </CardRoot>

        <CardRoot>
          <CardHeader>
            <CardTitle>Saved profiles</CardTitle>
          </CardHeader>
          <CardBody>
            {isProfilesLoading ? (
              <Text color="fg.muted">Loading grading default profiles...</Text>
            ) : isProfilesError ? (
              <VStack align="start" gap={2}>
                <Text color="fg.error">
                  Failed to load grading default profiles:{" "}
                  {getUserFacingErrorMessage(profilesError, { role: errorRole })}
                </Text>
                <Button size="sm" variant="outline" onClick={() => void refetch()}>
                  Retry
                </Button>
              </VStack>
            ) : profiles.length === 0 ? (
              <Text color="fg.muted">No grading default profiles yet.</Text>
            ) : (
              <VStack align="stretch" gap={3}>
                {profiles.map((profile) => (
                  <Box key={profile.id} borderWidth="1px" borderRadius="md" p={3}>
                    <HStack justify="space-between" align="start">
                      <Box>
                        <Text fontWeight="semibold">{profile.name}</Text>
                        {profile.description && <Text color="fg.muted">{profile.description}</Text>}
                        <Text fontSize="sm" color="fg.muted">
                          Auto assign: {profile.auto_assign_at_deadline ? "on" : "off"} | Reminder:{" "}
                          {profile.late_grading_reminders_enabled
                            ? `every ${profile.late_grading_reminder_interval_hours}h`
                            : "off"}
                        </Text>
                      </Box>
                      <HStack>
                        <Button size="sm" variant="outline" disabled={isMutating} onClick={() => startEdit(profile)}>
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          colorPalette="red"
                          variant="outline"
                          loading={deletingId === profile.id}
                          disabled={isMutating}
                          onClick={() => void handleDelete(profile.id)}
                        >
                          Delete
                        </Button>
                      </HStack>
                    </HStack>
                  </Box>
                ))}
                {totalPages > 1 && (
                  <HStack justify="space-between" pt={2}>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={currentPage <= 1 || isProfilesLoading}
                      onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
                    >
                      Previous
                    </Button>
                    <Text fontSize="sm" color="fg.muted">
                      Page {currentPage} of {totalPages}
                    </Text>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={currentPage >= totalPages || isProfilesLoading}
                      onClick={() => setCurrentPage((prev) => Math.min(totalPages, prev + 1))}
                    >
                      Next
                    </Button>
                  </HStack>
                )}
              </VStack>
            )}
          </CardBody>
        </CardRoot>
      </VStack>
    </Box>
  );
}
