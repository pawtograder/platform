"use client";

import { Button } from "@/components/ui/button";
import {
  DialogBody,
  DialogCloseTrigger,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle
} from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { toaster } from "@/components/ui/toaster";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Text, VStack, Input } from "@chakra-ui/react";
import { HttpError, useList, useOne, useUpdate } from "@refinedev/core";
import { Select as ChakraReactSelect } from "chakra-react-select";
import { useEffect, useMemo } from "react";
import { Controller, useForm } from "react-hook-form";
import { FaPlus } from "react-icons/fa";
import { PopulatedReviewAssignment } from "./ReviewsTable";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { useCourse, useCourseController } from "@/hooks/useCourseController";
import { appendTimezoneOffset, toDateTimeLocalValue } from "@/lib/utils";
import { gradingRoleIdsFrom, reviewAssigneeOptions } from "@/lib/gradingAutomation";
import {
  useIsTableControllerReady,
  useTableControllerLoadFailed,
  useTableControllerTableValues
} from "@/lib/TableController";

type ReviewAssignmentRow = Database["public"]["Tables"]["review_assignments"]["Row"];
type ProfileRow = Database["public"]["Tables"]["profiles"]["Row"];
type SubmissionRow = Database["public"]["Tables"]["submissions"]["Row"];
type AssignmentGroupRow = Database["public"]["Tables"]["assignment_groups"]["Row"];
type UserRoleRow = Database["public"]["Tables"]["user_roles"]["Row"] & {
  profiles?: Pick<ProfileRow, "id" | "name">;
};
type GradingConflictRow = Database["public"]["Tables"]["grading_conflicts"]["Row"];

type PopulatedSubmission = SubmissionRow & {
  profiles?: ProfileRow;
  assignment_groups?: AssignmentGroupRow & {
    assignment_groups_members?: { profiles: ProfileRow }[];
  };
};

type UpdateAssigneeData = {
  assignee_profile_id: string;
  due_date: string;
};

type ReviewAssignmentUpdate = Database["public"]["Tables"]["review_assignments"]["Update"];

type EditReviewAssignmentModalProps = {
  isOpen: boolean;
  onCloseAction: () => void;
  courseId: number;
  onSuccessAction: () => void;
  initialData: PopulatedReviewAssignment;
  /** Self-review rows always assign the submitting student; only due date is editable */
  isSelfReview?: boolean;
};

export default function EditReviewAssignmentModal({
  isOpen,
  onCloseAction,
  courseId,
  onSuccessAction,
  initialData,
  isSelfReview = false
}: EditReviewAssignmentModalProps) {
  const errorRole = useStaffErrorRole();
  // The due date is shown and entered in the course's time zone, not the browser's: the input's
  // wall clock was read in the browser's zone and saved without an offset, so staff away from the
  // course's zone moved the deadline by the difference.
  const { time_zone } = useCourse();
  const courseTimeZone = time_zone || "America/New_York";
  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
    reset,
    register
  } = useForm<UpdateAssigneeData>({
    defaultValues: {
      assignee_profile_id: initialData.assignee_profile_id,
      due_date: toDateTimeLocalValue(initialData.due_date, courseTimeZone)
    }
  });

  useEffect(() => {
    reset({
      assignee_profile_id: initialData.assignee_profile_id,
      due_date: toDateTimeLocalValue(initialData.due_date, courseTimeZone)
    });
  }, [initialData, reset, courseTimeZone]);

  const { mutateAsync: updateReviewAssignment } = useUpdate<ReviewAssignmentRow, HttpError, ReviewAssignmentUpdate>();

  // Load course users (graders and instructors)
  const { data: courseUsersData, isLoading: isLoadingCourseUsers } = useList<UserRoleRow>({
    resource: "user_roles",
    filters: [
      { field: "class_id", operator: "eq", value: courseId },
      { field: "role", operator: "in", value: ["grader", "instructor"] }
    ],
    meta: {
      select:
        "private_profile_id, role, disabled, class_role_id, profiles!user_roles_private_profile_id_fkey!inner(id, name)"
    },
    pagination: {
      pageSize: 1000
    },
    queryOptions: { enabled: isOpen }
  });

  // Load grading conflicts to exclude conflicted graders
  const { data: gradingConflictsData, isLoading: isLoadingGradingConflicts } = useList<GradingConflictRow>({
    resource: "grading_conflicts",
    filters: [{ field: "class_id", operator: "eq", value: courseId }],
    pagination: {
      pageSize: 1000
    },
    queryOptions: { enabled: isOpen }
  });

  // Load the specific submission for this assignment
  const { data: selectedSubmissionData, isLoading: isLoadingSelectedSubmission } = useOne<PopulatedSubmission>({
    resource: "submissions",
    id: initialData.submission_id,
    meta: {
      select:
        "*, profiles!profile_id(id, name), assignment_groups(id, name, assignment_groups_members(*,profiles!profile_id(*)))"
    },
    queryOptions: { enabled: isOpen && !!initialData.submission_id }
  });

  // The database refuses a new assignee who can't be given reviews (an active grader or instructor
  // whose class role holds grade_submissions) or who has a grading conflict with the submission, so
  // only those who pass are offered. Until the role capabilities load, nobody passes.
  const courseController = useCourseController();
  const roleCapabilities = useTableControllerTableValues(courseController.roleCapabilities);
  const gradingRoleIds = useMemo(() => gradingRoleIdsFrom(roleCapabilities), [roleCapabilities]);
  const roleCapabilitiesReady = useIsTableControllerReady(courseController.roleCapabilities);
  const roleCapabilitiesFailed = useTableControllerLoadFailed(courseController.roleCapabilities);

  const assigneeOptions = useMemo(() => {
    if (!courseUsersData?.data) return [];

    const selectedSubmission = selectedSubmissionData?.data;
    const studentIdsForSubmission: string[] = [];
    if (selectedSubmission?.profiles?.id) {
      studentIdsForSubmission.push(selectedSubmission.profiles.id);
    }
    selectedSubmission?.assignment_groups?.assignment_groups_members?.forEach((member) => {
      if (member.profiles?.id) {
        studentIdsForSubmission.push(member.profiles.id);
      }
    });

    return reviewAssigneeOptions({
      candidates: courseUsersData.data.map((userRole) => ({
        private_profile_id: userRole.private_profile_id,
        role: userRole.role,
        disabled: userRole.disabled,
        class_role_id: userRole.class_role_id,
        name: userRole.profiles?.name
      })),
      gradingRoleIds,
      conflicts: gradingConflictsData?.data ?? [],
      submissionStudentIds: studentIdsForSubmission,
      currentAssigneeId: initialData.assignee_profile_id,
      rolesLoaded: roleCapabilitiesReady
    });
  }, [
    courseUsersData,
    selectedSubmissionData,
    gradingConflictsData,
    gradingRoleIds,
    roleCapabilitiesReady,
    initialData.assignee_profile_id
  ]);

  // Before the submission, the conflicts and the role capabilities load, the options can include
  // someone the database refuses, so the picker waits for all of them.
  const assigneeOptionsLoaded =
    !!courseUsersData?.data && !!gradingConflictsData?.data && !!selectedSubmissionData?.data && roleCapabilitiesReady;

  const onSubmitHandler = async (data: UpdateAssigneeData) => {
    try {
      const dueDate = appendTimezoneOffset(data.due_date, courseTimeZone) ?? data.due_date;
      await updateReviewAssignment({
        resource: "review_assignments",
        id: initialData.id,
        values: isSelfReview
          ? { due_date: dueDate }
          : { assignee_profile_id: data.assignee_profile_id, due_date: dueDate },
        successNotification: false,
        errorNotification: false
      });
      toaster.success({
        title: "Review assignment updated",
        description: isSelfReview ? "Due date saved." : "Assignee and due date saved."
      });
      onSuccessAction();
    } catch (error) {
      toaster.error({
        title: "Error updating review assignment",
        description: getUserFacingErrorMessage(error, { role: errorRole })
      });
    } finally {
      onCloseAction();
    }
  };

  const submissionLabel = useMemo(() => {
    const sub = selectedSubmissionData?.data;
    if (!sub) return `Submission ID: ${initialData.submission_id}`;
    if (sub.assignment_groups?.name) return `Group: ${sub.assignment_groups.name}`;
    if (sub.profiles?.name) return `Student: ${sub.profiles.name}`;
    return `Submission ID: ${sub.id}`;
  }, [selectedSubmissionData, initialData.submission_id]);

  const rubricName = initialData.rubrics?.name || `Rubric ID: ${initialData.rubric_id}`;
  const rubricPartsText =
    initialData.review_assignment_rubric_parts?.map((p) => p.rubric_parts.name).join(", ") || "All";

  return (
    <DialogRoot
      open={isOpen}
      onOpenChange={(details) => {
        if (!details.open) onCloseAction();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit Review Assignment</DialogTitle>
          <DialogCloseTrigger aria-label="Close dialog">
            <FaPlus style={{ transform: "rotate(45deg)" }} />
          </DialogCloseTrigger>
        </DialogHeader>
        <DialogBody>
          <form onSubmit={handleSubmit(onSubmitHandler)} id="edit-review-assignment-form">
            <VStack gap={4} p={4} align="stretch">
              <Box>
                <Text fontWeight="bold">Submission</Text>
                <Text>{submissionLabel}</Text>
              </Box>

              <Box>
                <Text fontWeight="bold">Rubric</Text>
                <Text>{rubricName}</Text>
              </Box>

              <Box>
                <Text fontWeight="bold">Rubric Parts</Text>
                <Text>{rubricPartsText}</Text>
              </Box>

              <Field label={`Due Date (${courseTimeZone})`} invalid={!!errors.due_date}>
                <Input
                  id="due_date"
                  type="datetime-local"
                  {...register("due_date", { required: "Due date is required" })}
                />
                {errors.due_date && (
                  <Text color="red.500" fontSize="sm">
                    {errors.due_date.message}
                  </Text>
                )}
              </Field>

              {!isSelfReview ? (
                <Field label="New Assignee" invalid={!!errors.assignee_profile_id}>
                  <Controller
                    name="assignee_profile_id"
                    control={control}
                    rules={{ required: "Assignee is required" }}
                    render={({ field }) => (
                      <ChakraReactSelect
                        {...field}
                        inputId="assignee_profile_id_edit"
                        options={assigneeOptions}
                        isLoading={
                          isLoadingCourseUsers ||
                          isLoadingGradingConflicts ||
                          isLoadingSelectedSubmission ||
                          (!roleCapabilitiesReady && !roleCapabilitiesFailed)
                        }
                        isDisabled={!assigneeOptionsLoaded}
                        placeholder={"Select Assignee..."}
                        onChange={(option) => field.onChange(option?.value)}
                        value={assigneeOptions.find((opt) => opt.value === field.value)}
                        chakraStyles={{ menu: (provided) => ({ ...provided, zIndex: 9999 }) }}
                      />
                    )}
                  />
                  {errors.assignee_profile_id && (
                    <Text color="red.500" fontSize="sm">
                      {errors.assignee_profile_id.message}
                    </Text>
                  )}
                  {roleCapabilitiesFailed && (
                    <Text color="fg.error" fontSize="sm">
                      Staff grading permissions could not be loaded, so no one else can be picked. Refresh the page to
                      retry.
                    </Text>
                  )}
                </Field>
              ) : (
                <Box>
                  <Text fontWeight="bold">Assignee</Text>
                  <Text fontSize="sm" color="fg.muted">
                    Self-review is always assigned to the student who submitted. Change the due date above, or use bulk
                    edit to shift many at once.
                  </Text>
                </Box>
              )}
            </VStack>
          </form>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" colorPalette="red" mr={3} onClick={onCloseAction}>
            Cancel
          </Button>
          <Button type="submit" form="edit-review-assignment-form" loading={isSubmitting} colorPalette="green">
            Save Changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}
