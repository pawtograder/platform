"use client";

import { Button } from "@/components/ui/button";
import { SectionTimeZoneOptions } from "@/components/ui/section-time-zone-options";
import { toaster } from "@/components/ui/toaster";
import { useCourse, useCourseController } from "@/hooks/useCourseController";
import { useListTableControllerValues } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { DayOfWeek, UserRoleWithPrivateProfileAndUser } from "@/utils/supabase/DatabaseTypes";
import { Alert, Dialog, Field, HStack, Input, NativeSelect, Portal, VStack } from "@chakra-ui/react";
import { MultiValue, Select } from "chakra-react-select";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useForm } from "react-hook-form";

// The create/edit dialog for a lab section. Its own module so it can be rendered in unit tests
// (an App Router page may only export its default component).

export interface CreateLabSectionData {
  name: string;
  day_of_week: DayOfWeek;
  start_time: string;
  // Load-bearing, not cosmetic: lab-based assignment deadlines are measured from this time
  // (calculate_effective_due_date), so it is required rather than optional.
  end_time: string;
  // IANA name, or "" for the course time zone (stored as NULL). start_time and end_time are read in
  // this zone, including by calculate_effective_due_date (#986).
  time_zone: string;
  lab_leader_ids: string[];
  meeting_location?: string;
  description?: string;
}

export interface EditLabSectionData extends CreateLabSectionData {
  id: number;
  sis_crn?: number | null;
}

export const DAYS_OF_WEEK: { value: DayOfWeek; label: string }[] = [
  { value: "monday", label: "Monday" },
  { value: "tuesday", label: "Tuesday" },
  { value: "wednesday", label: "Wednesday" },
  { value: "thursday", label: "Thursday" },
  { value: "friday", label: "Friday" },
  { value: "saturday", label: "Saturday" },
  { value: "sunday", label: "Sunday" }
];

export function CreateLabSectionModal({
  isOpen,
  onClose,
  onSuccess,
  initialData
}: {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  initialData?: EditLabSectionData;
}) {
  const { course_id } = useParams();
  const controller = useCourseController();
  const { time_zone: courseTimeZone } = useCourse();
  const supabase = createClient();
  const [isLoading, setIsLoading] = useState(false);
  const [selectedLeaders, setSelectedLeaders] = useState<MultiValue<{ value: string; label: string }>>([]);

  const {
    register,
    handleSubmit,
    formState: { errors },
    reset,
    setValue,
    watch
  } = useForm<CreateLabSectionData>({
    defaultValues: {
      name: "",
      day_of_week: "monday",
      start_time: "10:00",
      end_time: "11:00",
      time_zone: "",
      lab_leader_ids: [],
      meeting_location: "",
      description: ""
    },
    mode: "onChange"
  });

  // Get instructors and graders for lab leader selection
  const staffRolesPredicate = useCallback(
    (role: UserRoleWithPrivateProfileAndUser) => role.role === "instructor" || role.role === "grader",
    []
  );
  const staffRoles = useListTableControllerValues(controller.userRolesWithProfiles, staffRolesPredicate);

  // Fetch existing lab section leaders when editing
  useEffect(() => {
    const fetchLeaders = async () => {
      if (initialData?.id && initialData.lab_leader_ids) {
        // Fetch profile names for the selected leader IDs
        const { data: profiles } = await supabase
          .from("profiles")
          .select("id, name")
          .in("id", initialData.lab_leader_ids);

        if (profiles) {
          const leaderOptions = profiles.map((p) => ({
            value: p.id,
            label: p.name || "Unknown"
          }));
          setSelectedLeaders(leaderOptions);
        }
      } else {
        setSelectedLeaders([]);
      }
    };

    if (isOpen) {
      fetchLeaders();
    }
  }, [initialData, isOpen, supabase]);

  useEffect(() => {
    if (initialData) {
      reset({
        name: initialData.name,
        day_of_week: initialData.day_of_week,
        start_time: initialData.start_time,
        // Legacy and SIS-imported sections can have no end time; surface it as empty so the
        // now-required field forces the instructor to supply one before saving.
        end_time: initialData.end_time ?? "",
        time_zone: initialData.time_zone ?? "",
        lab_leader_ids: initialData.lab_leader_ids || [],
        meeting_location: initialData.meeting_location,
        description: initialData.description
      });
    } else {
      reset({
        name: "",
        day_of_week: "monday",
        start_time: "10:00",
        end_time: "11:00",
        time_zone: "",
        lab_leader_ids: [],
        meeting_location: "",
        description: ""
      });
    }
  }, [initialData, isOpen, reset]);

  const onSubmit = useCallback(
    async (data: CreateLabSectionData) => {
      setIsLoading(true);
      try {
        // Validate at least one lab leader
        if (!data.lab_leader_ids || data.lab_leader_ids.length === 0) {
          toaster.error({
            title: "Validation Error",
            description: "At least one lab facilitator is required"
          });
          setIsLoading(false);
          return;
        }

        // Only the fields this dialog edits. campus, meeting_times and sis_crn come from SIS and
        // have no input here, so an update leaves them out: writing NULL used to wipe an imported
        // section's campus and meeting times whenever its time zone was changed.
        const editedFields = {
          name: data.name,
          day_of_week: data.day_of_week,
          start_time: data.start_time,
          end_time: data.end_time,
          time_zone: data.time_zone || null,
          meeting_location: data.meeting_location || null,
          description: data.description || null
        };

        let labSectionId: number;

        if (initialData) {
          // Update lab section
          await controller.labSections.update(initialData.id, editedFields);
          labSectionId = initialData.id;

          // Update lab section leaders: delete existing and insert new ones
          const { error: deleteError } = await supabase
            .from("lab_section_leaders")
            .delete()
            .eq("lab_section_id", labSectionId);

          if (deleteError) {
            throw new Error(`Failed to delete existing leaders: ${deleteError.message}`);
          }

          if (data.lab_leader_ids.length > 0) {
            const { error: insertError } = await supabase.from("lab_section_leaders").insert(
              data.lab_leader_ids.map((profile_id) => ({
                lab_section_id: labSectionId,
                profile_id,
                class_id: Number(course_id)
              }))
            );

            if (insertError) {
              throw new Error(`Failed to insert leaders: ${insertError.message}`);
            }
          }

          // Refresh lab section meetings after update to show recalculated meetings
          await controller.labSectionMeetings.refetchAll();
          toaster.success({
            title: "Lab section updated successfully"
          });
        } else {
          // Create lab section
          const result = await controller.labSections.create({
            ...editedFields,
            class_id: Number(course_id),
            campus: null,
            meeting_times: null,
            sis_crn: null
          });
          labSectionId = result.id;

          // Insert lab section leaders
          if (data.lab_leader_ids.length > 0) {
            const { error: insertError } = await supabase.from("lab_section_leaders").insert(
              data.lab_leader_ids.map((profile_id) => ({
                lab_section_id: labSectionId,
                profile_id,
                class_id: Number(course_id)
              }))
            );

            if (insertError) {
              throw new Error(`Failed to insert leaders: ${insertError.message}`);
            }
          }

          toaster.success({
            title: "Lab section created successfully"
          });
        }
        onSuccess();
        onClose();
      } catch (error) {
        toaster.error({
          title: "Error saving lab section",
          description: error instanceof Error ? error.message : "An unknown error occurred"
        });
      } finally {
        setIsLoading(false);
      }
    },
    [initialData, controller, course_id, onSuccess, onClose, supabase]
  );

  return (
    <Portal>
      <Dialog.Root open={isOpen} onOpenChange={({ open }) => !open && onClose()}>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>{initialData ? "Edit Lab Section" : "Create Lab Section"}</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <form onSubmit={handleSubmit(onSubmit)}>
                <VStack gap={4}>
                  {initialData && (
                    <Alert.Root status="warning">
                      <Alert.Indicator />
                      <Alert.Content>
                        <Alert.Title>Schedule Change Warning</Alert.Title>
                        <Alert.Description>
                          Changing the day of week will automatically recalculate all lab section meetings based on the
                          new schedule. Existing meetings will be removed and new ones generated.
                        </Alert.Description>
                      </Alert.Content>
                    </Alert.Root>
                  )}

                  <Field.Root invalid={!!errors.name}>
                    <Field.Label>Name</Field.Label>
                    <Input placeholder="e.g., Lab Section A" {...register("name", { required: "Name is required" })} />
                    <Field.ErrorText>{errors.name?.message}</Field.ErrorText>
                  </Field.Root>

                  <Field.Root invalid={!!errors.day_of_week}>
                    <Field.Label>Day of Week</Field.Label>
                    <NativeSelect.Root>
                      <NativeSelect.Field {...register("day_of_week", { required: "Day of week is required" })}>
                        {DAYS_OF_WEEK.map((day) => (
                          <option key={day.value} value={day.value}>
                            {day.label}
                          </option>
                        ))}
                      </NativeSelect.Field>
                    </NativeSelect.Root>
                    <Field.ErrorText>{errors.day_of_week?.message}</Field.ErrorText>
                  </Field.Root>

                  <HStack gap={4} width="100%">
                    <Field.Root invalid={!!errors.start_time}>
                      <Field.Label>Start Time</Field.Label>
                      <Input type="time" {...register("start_time", { required: "Start time is required" })} />
                      <Field.ErrorText>{errors.start_time?.message}</Field.ErrorText>
                    </Field.Root>

                    <Field.Root invalid={!!errors.end_time}>
                      <Field.Label>End Time</Field.Label>
                      <Input
                        type="time"
                        {...register("end_time", {
                          required: "End time is required",
                          validate: (value, formValues) => {
                            if (!value || !formValues.start_time) return true;
                            const startTime = new Date(`2000-01-01T${formValues.start_time}`);
                            const endTime = new Date(`2000-01-01T${value}`);
                            return endTime > startTime || "End time must be after start time";
                          }
                        })}
                      />
                      <Field.HelperText>
                        Assignment deadlines that are set relative to lab are measured from this time. A section with no
                        end time recorded — an older section, or one imported from the SIS with unparseable meeting
                        times — is treated as ending at 11:59:59 PM on its meeting day.
                      </Field.HelperText>
                      <Field.ErrorText>{errors.end_time?.message}</Field.ErrorText>
                    </Field.Root>
                  </HStack>

                  <Field.Root>
                    <Field.Label>Time Zone</Field.Label>
                    <NativeSelect.Root>
                      <NativeSelect.Field aria-label="Time Zone" {...register("time_zone")}>
                        <SectionTimeZoneOptions courseTimeZone={courseTimeZone} currentValue={watch("time_zone")} />
                      </NativeSelect.Field>
                    </NativeSelect.Root>
                    <Field.HelperText>
                      The start and end times above are in this time zone. Change it only for a section that meets
                      somewhere else, such as on another campus. When you change it, lab-based assignment deadlines for
                      this section are recalculated from the new time zone, including deadlines that have already
                      passed. If you entered this section&apos;s times converted to the course time zone, re-enter them
                      in local time when you change this.
                    </Field.HelperText>
                  </Field.Root>

                  <Field.Root invalid={!!errors.lab_leader_ids}>
                    <Field.Label>Lab Facilitators</Field.Label>
                    <Select
                      isMulti
                      options={staffRoles.map((role) => ({
                        value: role.private_profile_id,
                        label: `${role.profiles?.name || "Unknown"} (${role.role})`
                      }))}
                      value={selectedLeaders}
                      onChange={(selected) => {
                        const newLeaders = selected || [];
                        setSelectedLeaders(newLeaders);
                        const leaderIds = newLeaders.map((s) => s.value);
                        setValue("lab_leader_ids", leaderIds, {
                          shouldValidate: true
                        });
                      }}
                      placeholder="Select lab facilitators..."
                    />
                    <Field.ErrorText>{errors.lab_leader_ids?.message}</Field.ErrorText>
                  </Field.Root>

                  <Field.Root invalid={!!errors.meeting_location}>
                    <Field.Label>Room Location (Optional)</Field.Label>
                    <Input placeholder="e.g., Room 101, Building A" {...register("meeting_location")} />
                    <Field.ErrorText>{errors.meeting_location?.message}</Field.ErrorText>
                  </Field.Root>

                  <Field.Root invalid={!!errors.description}>
                    <Field.Label>Description (Optional)</Field.Label>
                    <Input placeholder="Optional description" {...register("description")} />
                    <Field.ErrorText>{errors.description?.message}</Field.ErrorText>
                  </Field.Root>
                </VStack>
              </form>
            </Dialog.Body>
            <Dialog.Footer>
              <Dialog.ActionTrigger asChild>
                <Button variant="outline" onClick={onClose}>
                  Cancel
                </Button>
              </Dialog.ActionTrigger>
              <Button onClick={handleSubmit(onSubmit)} loading={isLoading} colorPalette="green">
                {initialData ? "Update" : "Create"}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Root>
    </Portal>
  );
}
