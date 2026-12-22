"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";

import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { Tooltip } from "@/components/ui/tooltip";
import { PopConfirm } from "@/components/ui/popconfirm";
import useModalManager from "@/hooks/useModalManager";
import {
  DayOfWeek,
  LabSection,
  LabSectionMeeting,
  UserRoleWithPrivateProfileAndUser
} from "@/utils/supabase/DatabaseTypes";
import {
  Alert,
  Box,
  Container,
  Dialog,
  Field,
  Heading,
  HStack,
  Input,
  NativeSelect,
  Portal,
  Spinner,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { format, parse } from "date-fns";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { FaCalendar, FaEdit, FaPlus, FaTrash } from "react-icons/fa";
import { useCourse, useCourseController } from "@/hooks/useCourseController";
import { SectionTimeZoneOptions } from "@/components/ui/section-time-zone-options";
import { sectionTimeZoneLabel } from "@/lib/timezoneUtils";
import {
  useIsTableControllerReady,
  useTableControllerTableValues,
  useListTableControllerValues
} from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { Select, MultiValue } from "chakra-react-select";
import {
  ColumnDef,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable
} from "@tanstack/react-table";

interface CreateLabSectionData {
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

interface EditLabSectionData extends CreateLabSectionData {
  id: number;
  sis_crn?: number | null;
}

const DAYS_OF_WEEK: { value: DayOfWeek; label: string }[] = [
  { value: "monday", label: "Monday" },
  { value: "tuesday", label: "Tuesday" },
  { value: "wednesday", label: "Wednesday" },
  { value: "thursday", label: "Thursday" },
  { value: "friday", label: "Friday" },
  { value: "saturday", label: "Saturday" },
  { value: "sunday", label: "Sunday" }
];

function CreateLabSectionModal({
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

        const labSectionData = {
          name: data.name,
          day_of_week: data.day_of_week,
          start_time: data.start_time,
          end_time: data.end_time,
          time_zone: data.time_zone || null,
          meeting_location: data.meeting_location || null,
          description: data.description || null,
          class_id: Number(course_id),
          campus: null,
          meeting_times: null,
          // Preserve sis_crn when updating, only set to null when creating
          sis_crn: initialData?.sis_crn ?? null
        };

        let labSectionId: number;

        if (initialData) {
          // Update lab section
          await controller.labSections.update(initialData.id, labSectionData);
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
          const result = await controller.labSections.create(labSectionData);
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
                      somewhere else, such as on another campus. If you entered this section&apos;s times converted to
                      the course time zone, re-enter them in local time when you change this.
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

function ManageMeetingsModal({
  isOpen,
  onClose,
  labSection,
  onAddMeeting
}: {
  isOpen: boolean;
  onClose: () => void;
  labSection: LabSection | null;
  onAddMeeting: (labSection: LabSection) => void;
}) {
  const controller = useCourseController();
  const labSectionMeetings = useTableControllerTableValues(controller.labSectionMeetings);
  const [isLoading, setIsLoading] = useState(false);

  if (!labSection) return null;

  const sectionMeetings = labSectionMeetings
    .filter((meeting) => meeting.lab_section_id === labSection.id)
    .sort((a, b) => a.meeting_date.localeCompare(b.meeting_date));

  const handleToggleCancelled = async (meeting: LabSectionMeeting) => {
    setIsLoading(true);
    try {
      await controller.labSectionMeetings.update(meeting.id, {
        cancelled: !meeting.cancelled
      });
      toaster.success({
        title: meeting.cancelled ? "Meeting restored" : "Meeting cancelled"
      });
    } catch (error) {
      toaster.error({
        title: "Error updating meeting",
        description: error instanceof Error ? error.message : "An unknown error occurred"
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Portal>
      <Dialog.Root open={isOpen} onOpenChange={({ open }) => !open && onClose()}>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content maxW="4xl">
            <Dialog.Header>
              <Dialog.Title>Manage Meetings - {labSection.name}</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack gap={4}>
                <HStack justify="space-between" width="100%">
                  <Text fontSize="lg" fontWeight="medium">
                    Scheduled Meetings
                  </Text>
                  <Button size="sm" onClick={() => onAddMeeting(labSection)}>
                    <FaPlus /> Add Meeting
                  </Button>
                </HStack>

                {sectionMeetings.length === 0 ? (
                  <Box p={8} textAlign="center" border="1px dashed" borderColor="border.muted" borderRadius="md">
                    <Text color="fg.muted">No meetings scheduled for this lab section.</Text>
                  </Box>
                ) : (
                  <Table.Root>
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeader>Date</Table.ColumnHeader>
                        <Table.ColumnHeader>Status</Table.ColumnHeader>
                        <Table.ColumnHeader>Notes</Table.ColumnHeader>
                        <Table.ColumnHeader>Actions</Table.ColumnHeader>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {sectionMeetings.map((meeting) => (
                        <Table.Row key={meeting.id}>
                          <Table.Cell>
                            <Text fontWeight="medium">
                              {format(parse(meeting.meeting_date, "yyyy-MM-dd", new Date()), "EEEE, MMM d, yyyy")}
                            </Text>
                          </Table.Cell>
                          <Table.Cell>
                            <Text
                              fontSize="sm"
                              color={meeting.cancelled ? "fg.error" : "fg.success"}
                              fontWeight="medium"
                            >
                              {meeting.cancelled ? "Cancelled" : "Scheduled"}
                            </Text>
                          </Table.Cell>
                          <Table.Cell>
                            <ReportBlock>
                              <Text fontSize="sm" color="fg.muted">
                                {meeting.notes || "No notes"}
                              </Text>
                            </ReportBlock>
                          </Table.Cell>
                          <Table.Cell>
                            <Button
                              size="sm"
                              variant="outline"
                              colorPalette={meeting.cancelled ? "green" : "red"}
                              onClick={() => handleToggleCancelled(meeting)}
                              loading={isLoading}
                            >
                              {meeting.cancelled ? "Restore" : "Cancel"}
                            </Button>
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table.Root>
                )}
              </VStack>
            </Dialog.Body>
            <Dialog.Footer>
              <Dialog.ActionTrigger asChild>
                <Button variant="outline" onClick={onClose}>
                  Close
                </Button>
              </Dialog.ActionTrigger>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Root>
    </Portal>
  );
}

interface CreateMeetingData {
  meeting_date: string;
  notes?: string;
}

function CreateMeetingModal({
  isOpen,
  onClose,
  labSection
}: {
  isOpen: boolean;
  onClose: () => void;
  labSection: LabSection | null;
}) {
  const controller = useCourseController();
  const { time_zone: courseTimeZone } = useCourse();
  const [isLoading, setIsLoading] = useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors },
    reset
  } = useForm<CreateMeetingData>({
    defaultValues: {
      meeting_date: "",
      notes: ""
    }
  });

  useEffect(() => {
    if (isOpen && labSection) {
      reset({
        meeting_date: "",
        notes: ""
      });
    }
  }, [isOpen, labSection, reset]);

  const onSubmit = useCallback(
    async (data: CreateMeetingData) => {
      if (!labSection) return;

      setIsLoading(true);
      try {
        const meetingData = {
          lab_section_id: labSection.id,
          class_id: labSection.class_id,
          meeting_date: data.meeting_date,
          cancelled: false,
          notes: data.notes || null
        };

        await controller.labSectionMeetings.create(meetingData);

        toaster.success({
          title: "Meeting created successfully"
        });
        onClose();
      } catch (error) {
        toaster.error({
          title: "Error creating meeting",
          description: error instanceof Error ? error.message : "An unknown error occurred"
        });
      } finally {
        setIsLoading(false);
      }
    },
    [labSection, controller, onClose]
  );

  if (!labSection) return null;

  return (
    <Portal>
      <Dialog.Root open={isOpen} onOpenChange={({ open }) => !open && onClose()}>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Add Meeting - {labSection.name}</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <form onSubmit={handleSubmit(onSubmit)}>
                <VStack gap={4}>
                  <Field.Root invalid={!!errors.meeting_date}>
                    <Field.Label>Meeting Date</Field.Label>
                    <Input type="date" {...register("meeting_date", { required: "Meeting date is required" })} />
                    <Field.ErrorText>{errors.meeting_date?.message}</Field.ErrorText>
                    <Field.HelperText>
                      Meeting will use the lab section&apos;s scheduled time:{" "}
                      {labSection.start_time
                        ? format(new Date(`2000-01-01T${labSection.start_time}`), "h:mm a")
                        : "Not set"}{" "}
                      -{" "}
                      {labSection.end_time
                        ? format(new Date(`2000-01-01T${labSection.end_time}`), "h:mm a")
                        : "Not set"}
                      {sectionTimeZoneLabel(labSection.time_zone, courseTimeZone) &&
                        ` ${sectionTimeZoneLabel(labSection.time_zone, courseTimeZone)}`}
                    </Field.HelperText>
                  </Field.Root>

                  <Field.Root invalid={!!errors.notes}>
                    <Field.Label>Notes (Optional)</Field.Label>
                    <Input placeholder="Optional notes about this meeting" {...register("notes")} />
                    <Field.ErrorText>{errors.notes?.message}</Field.ErrorText>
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
                Create Meeting
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Root>
    </Portal>
  );
}

type LabSectionRow = LabSection & {
  leadersNames: string[];
  upcomingMeetingsCount: number;
  nextMeetingDate: string | null;
  studentCount: number;
};

function LabSectionsTable() {
  const controller = useCourseController();
  const supabase = createClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const sectionsReady = useIsTableControllerReady(controller.labSections);
  const meetingsReady = useIsTableControllerReady(controller.labSectionMeetings);
  const [isDeleting, setIsDeleting] = useState(false);
  const [labSectionLeadersMap, setLabSectionLeadersMap] = useState<Map<number, string[]>>(new Map());
  const [leadersRefreshKey, setLeadersRefreshKey] = useState(0);
  const [highlightedSectionId, setHighlightedSectionId] = useState<number | null>(null);

  const {
    isOpen: isCreateModalOpen,
    modalData: editingLabSection,
    openModal: openCreateModal,
    closeModal: closeCreateModal
  } = useModalManager<EditLabSectionData | undefined>();

  const {
    isOpen: isMeetingsModalOpen,
    modalData: managingLabSection,
    openModal: openMeetingsModal,
    closeModal: closeMeetingsModal
  } = useModalManager<LabSection | undefined>();

  const {
    isOpen: isCreateMeetingModalOpen,
    modalData: createMeetingLabSection,
    openModal: openCreateMeetingModal,
    closeModal: closeCreateMeetingModal
  } = useModalManager<LabSection | undefined>();

  // Get lab sections from course controller
  const unsortedLabSections = useTableControllerTableValues(controller.labSections);
  const labSections = useMemo(
    () => unsortedLabSections.sort((a, b) => a.name.localeCompare(b.name)),
    [unsortedLabSections]
  );

  // Get lab section meetings from course controller
  const labSectionMeetings = useTableControllerTableValues(controller.labSectionMeetings);

  // Get user roles to count students per lab section
  const activeStudentPredicate = useCallback(
    (role: UserRoleWithPrivateProfileAndUser) => role.role === "student" && !role.disabled,
    []
  );
  const activeStudentRoles = useListTableControllerValues(controller.userRolesWithProfiles, activeStudentPredicate);

  // Calculate student count per lab section
  const studentCountByLabSection = useMemo(() => {
    const countMap = new Map<number, number>();
    activeStudentRoles.forEach((role) => {
      if (role.lab_section_id) {
        countMap.set(role.lab_section_id, (countMap.get(role.lab_section_id) || 0) + 1);
      }
    });
    return countMap;
  }, [activeStudentRoles]);

  // Fetch lab section leaders for all sections
  useEffect(() => {
    const fetchLeaders = async () => {
      if (labSections.length === 0) return;

      const { data: leaders } = await supabase
        .from("lab_section_leaders")
        .select("lab_section_id, profile_id, profiles(name)")
        .in(
          "lab_section_id",
          labSections.map((s) => s.id)
        );

      if (leaders) {
        const map = new Map<number, string[]>();
        leaders.forEach((leader) => {
          const sectionId = leader.lab_section_id;
          const profileName = (leader.profiles as { name: string })?.name || "Unknown";
          if (!map.has(sectionId)) {
            map.set(sectionId, []);
          }
          map.get(sectionId)!.push(profileName);
        });
        setLabSectionLeadersMap(map);
      }
    };

    fetchLeaders();
  }, [labSections, supabase, leadersRefreshKey]);

  const formatTime = useCallback((time: string) => {
    return format(new Date(`2000-01-01T${time}`), "h:mm a");
  }, []);

  const { time_zone: courseTimeZone } = useCourse();
  const sectionZoneLabel = useCallback(
    (sectionZone: string | null) => sectionTimeZoneLabel(sectionZone, courseTimeZone),
    [courseTimeZone]
  );

  const getDayDisplayName = useCallback((day: string) => {
    return DAYS_OF_WEEK.find((d) => d.value === day)?.label || day;
  }, []);

  const getUpcomingMeetings = useCallback(
    (labSectionId: number) => {
      const meetings = labSectionMeetings.filter((meeting) => meeting.lab_section_id === labSectionId);
      // Get today's date as YYYY-MM-DD string for date-only comparison
      const today = new Date();
      const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
      return meetings
        .filter((meeting) => meeting.meeting_date >= todayStr && !meeting.cancelled)
        .sort((a, b) => a.meeting_date.localeCompare(b.meeting_date));
    },
    [labSectionMeetings]
  );

  // Transform lab sections to include computed data
  const tableData = useMemo<LabSectionRow[]>(() => {
    return labSections.map((section) => {
      const upcomingMeetings = getUpcomingMeetings(section.id);
      return {
        ...section,
        leadersNames: labSectionLeadersMap.get(section.id) || [],
        upcomingMeetingsCount: upcomingMeetings.length,
        nextMeetingDate: upcomingMeetings.length > 0 ? upcomingMeetings[0].meeting_date : null,
        studentCount: studentCountByLabSection.get(section.id) || 0
      };
    });
  }, [labSections, labSectionLeadersMap, getUpcomingMeetings, studentCountByLabSection]);

  const handleCreateNew = () => {
    openCreateModal(undefined);
  };

  const handleEdit = useCallback(
    async (labSection: LabSection) => {
      // Fetch current leaders for this section
      const { data: leaders } = await supabase
        .from("lab_section_leaders")
        .select("profile_id")
        .eq("lab_section_id", labSection.id);

      openCreateModal({
        id: labSection.id,
        name: labSection.name,
        day_of_week: labSection.day_of_week as DayOfWeek,
        start_time: labSection.start_time || "",
        end_time: labSection.end_time || "",
        time_zone: labSection.time_zone ?? "",
        lab_leader_ids: leaders?.map((l) => l.profile_id) || [],
        meeting_location: labSection.meeting_location || undefined,
        description: labSection.description || undefined,
        sis_crn: labSection.sis_crn ?? undefined
      });
    },
    [supabase, openCreateModal]
  );

  const handleDelete = useCallback(
    async (id: number) => {
      setIsDeleting(true);
      try {
        // lab_sections is hard-deleted: the table has no `deleted_at` column, and
        // its foreign keys are designed for it (lab_section_meetings/lab_section_leaders
        // cascade, user_roles.lab_section_id is set null). Using the soft-delete
        // delete() here issued an `UPDATE ... SET deleted_at` against a non-existent
        // column, which always errored and left the section undeletable.
        await controller.labSections.hardDelete(id);
        toaster.success({
          title: "Lab section deleted successfully"
        });
      } catch (error) {
        toaster.error({
          title: "Error deleting lab section",
          description: error instanceof Error ? error.message : "An unknown error occurred"
        });
      } finally {
        setIsDeleting(false);
      }
    },
    [controller.labSections]
  );

  const handleModalSuccess = () => {
    // Trigger refresh of lab section leaders map
    setLeadersRefreshKey((prev) => prev + 1);
  };

  // Define table columns
  const columns = useMemo<ColumnDef<LabSectionRow>[]>(
    () => [
      {
        id: "name",
        accessorKey: "name",
        header: "Name",
        cell: ({ row }) => (
          <VStack gap={1} align="start">
            <Text fontWeight="medium">{row.original.name}</Text>
            {row.original.description && (
              <Text fontSize="sm" color="fg.muted">
                {row.original.description}
              </Text>
            )}
          </VStack>
        ),
        enableSorting: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue) return true;
          const name = row.original.name.toLowerCase();
          const description = row.original.description?.toLowerCase() || "";
          return name.includes(filterValue.toLowerCase()) || description.includes(filterValue.toLowerCase());
        }
      },
      {
        id: "schedule",
        accessorKey: "day_of_week",
        header: "Schedule",
        cell: ({ row }) => (
          <VStack gap={1} align="start">
            <Text>{row.original.day_of_week ? getDayDisplayName(row.original.day_of_week) : "N/A"}</Text>
            <Text fontSize="sm" color="fg.muted">
              {row.original.start_time ? formatTime(row.original.start_time) : "N/A"}
              {row.original.end_time && ` - ${formatTime(row.original.end_time)}`}
              {row.original.start_time && sectionZoneLabel(row.original.time_zone) && (
                <> {sectionZoneLabel(row.original.time_zone)}</>
              )}
            </Text>
          </VStack>
        ),
        enableSorting: true
      },
      {
        id: "meeting_location",
        accessorKey: "meeting_location",
        header: "Room Location",
        cell: ({ row }) => <Text>{row.original.meeting_location || "Not specified"}</Text>,
        enableSorting: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue) return true;
          const location = row.original.meeting_location?.toLowerCase() || "";
          return location.includes(filterValue.toLowerCase());
        }
      },
      {
        id: "facilitators",
        accessorFn: (row) => row.leadersNames.join(", "),
        header: "Lab Facilitators",
        cell: ({ row }) => {
          const leaders = row.original.leadersNames;
          if (leaders.length === 0) {
            return <Text color="fg.muted">Not assigned</Text>;
          }
          return (
            <VStack gap={1} align="start">
              {leaders.map((name, idx) => (
                <Text key={idx} fontSize="sm">
                  {name}
                </Text>
              ))}
            </VStack>
          );
        },
        enableSorting: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue) return true;
          const leaders = row.original.leadersNames.join(" ").toLowerCase();
          return leaders.includes(filterValue.toLowerCase());
        }
      },
      {
        id: "upcomingMeetings",
        accessorKey: "upcomingMeetingsCount",
        header: "Upcoming Meetings",
        cell: ({ row }) => {
          const upcomingMeetings = getUpcomingMeetings(row.original.id);
          if (upcomingMeetings.length === 0) {
            return (
              <Text fontSize="sm" color="fg.muted">
                No upcoming meetings
              </Text>
            );
          }
          return (
            <VStack gap={1} align="start">
              {upcomingMeetings.slice(0, 3).map((meeting) => (
                <Text key={meeting.id} fontSize="sm">
                  {format(parse(meeting.meeting_date, "yyyy-MM-dd", new Date()), "MMM d, yyyy")}
                </Text>
              ))}
              {upcomingMeetings.length > 3 && (
                <Text fontSize="xs" color="fg.muted">
                  +{upcomingMeetings.length - 3} more
                </Text>
              )}
            </VStack>
          );
        },
        enableSorting: true
      },
      {
        id: "students",
        accessorKey: "studentCount",
        header: "Students",
        cell: ({ row }) => {
          const count = row.original.studentCount;
          return (
            <Text fontSize="sm" color="fg.muted">
              {count} {count === 1 ? "student" : "students"}
            </Text>
          );
        },
        enableSorting: true
      },
      {
        id: "actions",
        header: "Actions",
        cell: ({ row }) => (
          <HStack gap={2}>
            <Tooltip content="Manage meetings">
              <Button
                size="sm"
                variant="ghost"
                aria-label="Manage meetings"
                onClick={() => openMeetingsModal(row.original)}
              >
                <FaCalendar />
              </Button>
            </Tooltip>
            <Tooltip content="Edit lab section">
              <Button size="sm" variant="ghost" aria-label="Edit lab section" onClick={() => handleEdit(row.original)}>
                <FaEdit />
              </Button>
            </Tooltip>
            <PopConfirm
              triggerLabel="Delete lab section"
              trigger={
                <Button size="sm" variant="ghost" colorPalette="red" loading={isDeleting}>
                  <FaTrash />
                </Button>
              }
              confirmHeader="Delete Lab Section"
              confirmText={`Are you sure you want to delete "${row.original.name}"? This action cannot be undone.`}
              onConfirm={async () => await handleDelete(row.original.id)}
            />
          </HStack>
        )
      }
    ],
    [
      getDayDisplayName,
      formatTime,
      sectionZoneLabel,
      getUpcomingMeetings,
      isDeleting,
      handleDelete,
      handleEdit,
      openMeetingsModal
    ]
  );

  // Create table instance
  const table = useReactTable({
    data: tableData,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: {
      pagination: {
        pageIndex: 0,
        pageSize: 50
      }
    }
  });

  // Handle URL parameter for selecting a lab section (must be after tableData and table are defined)
  useEffect(() => {
    const selectParam = searchParams.get("select");
    if (selectParam && tableData.length > 0) {
      const sectionId = Number.parseInt(selectParam, 10);
      if (!Number.isNaN(sectionId) && labSections.some((s) => s.id === sectionId)) {
        setHighlightedSectionId(sectionId);

        // Find the row index and navigate to the correct page if needed
        const rowIndex = tableData.findIndex((row) => row.id === sectionId);
        if (rowIndex >= 0) {
          const pageSize = table.getState().pagination.pageSize;
          const targetPage = Math.floor(rowIndex / pageSize);
          const currentPage = table.getState().pagination.pageIndex;

          if (targetPage !== currentPage) {
            table.setPageIndex(targetPage);
          }
        }

        // Use MutationObserver to wait for the row element to be rendered
        const rowId = `lab-section-row-${sectionId}`;
        let observer: MutationObserver | null = null;
        let scrollTimeout: NodeJS.Timeout | null = null;
        const rafIds: number[] = [];

        const attemptScroll = () => {
          const rowElement = document.getElementById(rowId);
          if (rowElement) {
            rowElement.scrollIntoView({ behavior: "smooth", block: "center" });
            if (observer) {
              observer.disconnect();
              observer = null;
            }
            // Cancel any pending animation frames
            rafIds.forEach((id) => cancelAnimationFrame(id));
            rafIds.length = 0;
            return true;
          }
          return false;
        };

        const setupScrollObserver = () => {
          // Try immediately in case element already exists
          if (attemptScroll()) {
            return;
          }

          // Wait for next animation frame to ensure DOM has updated after pagination change
          const firstRafId = requestAnimationFrame(() => {
            const secondRafId = requestAnimationFrame(() => {
              // Try again after render cycle
              if (attemptScroll()) {
                return;
              }

              // Set up MutationObserver to watch for the element to appear
              observer = new MutationObserver(() => {
                if (attemptScroll()) {
                  // Element found and scrolled, observer will be cleaned up in attemptScroll
                }
              });

              // Observe the table container for changes
              const tableContainer = document.querySelector('[role="table"]')?.parentElement;
              if (tableContainer) {
                observer.observe(tableContainer, {
                  childList: true,
                  subtree: true
                });
              }

              // Fallback timeout in case MutationObserver doesn't catch it
              scrollTimeout = setTimeout(() => {
                attemptScroll();
                if (observer) {
                  observer.disconnect();
                  observer = null;
                }
              }, 1000);
            });
            rafIds.push(secondRafId);
          });
          rafIds.push(firstRafId);
        };

        // Setup scroll observer (waits for render if page changed)
        setupScrollObserver();

        // Use a ref to track the nested timeout since it's created inside a callback
        const removeHighlightTimeoutRef = { current: null as NodeJS.Timeout | null };

        // Remove the query parameter after a delay
        const removeParamTimeout = setTimeout(() => {
          const params = new URLSearchParams(searchParams.toString());
          params.delete("select");
          // Standardize URL format: always use pathname + query string format
          const queryString = params.toString();
          const newUrl = `${window.location.pathname}${queryString ? `?${queryString}` : ""}`;
          router.replace(newUrl);
          // Remove highlight after animation
          removeHighlightTimeoutRef.current = setTimeout(() => setHighlightedSectionId(null), 2000);
        }, 1000);

        // Cleanup function to clear all timeouts, observers, and animation frames
        return () => {
          if (scrollTimeout) {
            clearTimeout(scrollTimeout);
          }
          if (observer) {
            observer.disconnect();
          }
          rafIds.forEach((id) => cancelAnimationFrame(id));
          clearTimeout(removeParamTimeout);
          if (removeHighlightTimeoutRef.current) {
            clearTimeout(removeHighlightTimeoutRef.current);
          }
        };
      }
    }
  }, [searchParams, labSections, tableData, table, router]);

  if (!sectionsReady || !meetingsReady) {
    return (
      <VStack gap={4} mt={4}>
        <Spinner />
        <Text>Loading lab sections...</Text>
      </VStack>
    );
  }

  return (
    <>
      <VStack gap={4} mt={4} align="start" width="100%">
        <HStack justify="space-between" width="100%">
          <Heading size="lg">Lab Sections</Heading>
          <Button onClick={handleCreateNew} size="sm">
            <FaPlus /> Create Lab Section
          </Button>
        </HStack>

        {labSections.length === 0 ? (
          <Box p={8} textAlign="center" border="1px dashed" borderColor="border.muted" borderRadius="md" width="100%">
            <Text color="fg.muted">No lab sections created yet.</Text>
            <Button mt={2} onClick={handleCreateNew} variant="outline" size="sm">
              Create your first lab section
            </Button>
          </Box>
        ) : (
          <>
            <Box width="100%" overflowX="auto">
              <Table.Root>
                <Table.Header>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <Table.Row bg="bg.subtle" key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <Table.ColumnHeader key={header.id}>
                          {header.isPlaceholder ? null : (
                            <>
                              <Text
                                onClick={header.column.getToggleSortingHandler()}
                                cursor={header.column.getCanSort() ? "pointer" : "default"}
                                userSelect="none"
                              >
                                {flexRender(header.column.columnDef.header, header.getContext())}
                                {header.column.getCanSort() &&
                                  ({
                                    asc: " 🔼",
                                    desc: " 🔽"
                                  }[header.column.getIsSorted() as string] ??
                                    " 🔄")}
                              </Text>
                              {/* Add filters for specific columns */}
                              {header.id === "name" && (
                                <Input
                                  placeholder="Filter by name..."
                                  size="sm"
                                  value={(header.column.getFilterValue() as string) ?? ""}
                                  onChange={(e) => header.column.setFilterValue(e.target.value)}
                                />
                              )}
                              {header.id === "schedule" && (
                                <NativeSelect.Root size="sm">
                                  <NativeSelect.Field
                                    value={(header.column.getFilterValue() as string) ?? ""}
                                    onChange={(e) => header.column.setFilterValue(e.target.value || undefined)}
                                  >
                                    <option value="">All days</option>
                                    {DAYS_OF_WEEK.map((day) => (
                                      <option key={day.value} value={day.value}>
                                        {day.label}
                                      </option>
                                    ))}
                                  </NativeSelect.Field>
                                </NativeSelect.Root>
                              )}
                              {header.id === "meeting_location" && (
                                <Input
                                  placeholder="Filter by location..."
                                  size="sm"
                                  value={(header.column.getFilterValue() as string) ?? ""}
                                  onChange={(e) => header.column.setFilterValue(e.target.value)}
                                />
                              )}
                              {header.id === "facilitators" && (
                                <Input
                                  placeholder="Filter by facilitator..."
                                  size="sm"
                                  value={(header.column.getFilterValue() as string) ?? ""}
                                  onChange={(e) => header.column.setFilterValue(e.target.value)}
                                />
                              )}
                            </>
                          )}
                        </Table.ColumnHeader>
                      ))}
                    </Table.Row>
                  ))}
                </Table.Header>
                <Table.Body>
                  {table.getRowModel().rows.map((row) => {
                    const isHighlighted = highlightedSectionId === row.original.id;
                    return (
                      <Table.Row
                        key={row.id}
                        id={`lab-section-row-${row.original.id}`}
                        bg={isHighlighted ? "bg.info" : undefined}
                        transition="background-color 0.3s"
                      >
                        {row.getVisibleCells().map((cell) => (
                          <Table.Cell key={cell.id}>
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </Table.Cell>
                        ))}
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table.Root>
            </Box>

            {/* Pagination controls */}
            <HStack justify="space-between" width="100%" pt={4}>
              <HStack>
                <Button
                  onClick={() => table.previousPage()}
                  disabled={!table.getCanPreviousPage()}
                  size="sm"
                  variant="outline"
                >
                  Previous
                </Button>
                <Button onClick={() => table.nextPage()} disabled={!table.getCanNextPage()} size="sm" variant="outline">
                  Next
                </Button>
              </HStack>
              <HStack gap={2}>
                <Text fontSize="sm">
                  Page {table.getState().pagination.pageIndex + 1} of {table.getPageCount()}
                </Text>
                <Text fontSize="sm" color="fg.muted">
                  ({table.getFilteredRowModel().rows.length} total rows)
                </Text>
              </HStack>
              <HStack gap={2}>
                <Text fontSize="sm">Show:</Text>
                <NativeSelect.Root size="sm" width="auto">
                  <NativeSelect.Field
                    value={table.getState().pagination.pageSize}
                    onChange={(e) => table.setPageSize(Number(e.target.value))}
                  >
                    {[10, 25, 50, 100].map((pageSize) => (
                      <option key={pageSize} value={pageSize}>
                        {pageSize}
                      </option>
                    ))}
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </HStack>
            </HStack>
          </>
        )}
      </VStack>

      <CreateLabSectionModal
        isOpen={isCreateModalOpen}
        onClose={closeCreateModal}
        onSuccess={handleModalSuccess}
        initialData={editingLabSection}
      />

      <ManageMeetingsModal
        isOpen={isMeetingsModalOpen}
        onClose={closeMeetingsModal}
        labSection={managingLabSection || null}
        onAddMeeting={openCreateMeetingModal}
      />

      <CreateMeetingModal
        isOpen={isCreateMeetingModalOpen}
        onClose={closeCreateMeetingModal}
        labSection={createMeetingLabSection || null}
      />
    </>
  );
}

export default function LabSectionsPage() {
  return (
    <Container maxW="6xl">
      <LabSectionsTable />
    </Container>
  );
}
