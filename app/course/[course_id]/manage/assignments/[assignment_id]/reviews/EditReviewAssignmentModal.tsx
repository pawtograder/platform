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
import { createClient } from "@/utils/supabase/client";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Text, VStack, Input } from "@chakra-ui/react";
import { HttpError, useOne, useUpdate } from "@refinedev/core";
import { Select as ChakraReactSelect } from "chakra-react-select";
import { useEffect, useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { FaPlus } from "react-icons/fa";
import { PopulatedReviewAssignment } from "./ReviewsTable";
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { useCourse } from "@/hooks/useCourseController";
import { dateTimeLocalToCourseIso } from "@/lib/gradingAutomation";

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
  const { time_zone } = useCourse();
  const courseTimeZone = time_zone || "America/New_York";
  const initialFormattedDueDate = useMemo(
    () => (initialData.due_date ? format(new TZDate(initialData.due_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm") : ""),
    [initialData.due_date, courseTimeZone]
  );

  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
    reset,
    register
  } = useForm<UpdateAssigneeData>({
    defaultValues: {
      assignee_profile_id: initialData.assignee_profile_id,
      due_date: initialFormattedDueDate
    }
  });

  useEffect(() => {
    reset({
      assignee_profile_id: initialData.assignee_profile_id,
      due_date: initialFormattedDueDate
    });
  }, [initialData.assignee_profile_id, initialFormattedDueDate, reset]);

  const { mutateAsync: updateReviewAssignment } = useUpdate<ReviewAssignmentRow, HttpError, ReviewAssignmentUpdate>();
  const supabaseClient = useMemo(() => createClient(), []);

  // Load all active course staff with grade_submissions capability and all grading conflicts
  // (paginated in 1,000-row pages so large courses never miss eligible graders or conflicts).
  // Fail closed if any page fails so incomplete conflict data can never present conflicted graders.
  const [eligibleStaff, setEligibleStaff] = useState<UserRoleRow[]>([]);
  const [gradingConflicts, setGradingConflicts] = useState<GradingConflictRow[]>([]);
  const [classProfileUserMap, setClassProfileUserMap] = useState<{
    userByProfile: Map<string, string>;
    profilesByUser: Map<string, string[]>;
  }>({ userByProfile: new Map(), profilesByUser: new Map() });
  const [isLoadingCourseUsers, setIsLoadingCourseUsers] = useState(false);
  const [isLoadingGradingConflicts, setIsLoadingGradingConflicts] = useState(false);
  const [staffLoadError, setStaffLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setIsLoadingCourseUsers(true);
    setIsLoadingGradingConflicts(true);
    setStaffLoadError(null);

    const load = async () => {
      const PAGE_SIZE = 1000;
      try {
        const roleIds: number[] = [];
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabaseClient
            .from("class_roles")
            .select("id, role_capabilities!inner(capability)")
            .eq("class_id", courseId)
            .eq("role_capabilities.capability", "grade_submissions")
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (cancelled) return;
          if (error || !data) {
            throw new Error(error?.message || "Failed to load grading roles");
          }
          for (const row of data) {
            roleIds.push(row.id);
          }
          if (data.length < PAGE_SIZE) break;
        }

        const allStaff: UserRoleRow[] = [];
        if (roleIds.length > 0) {
          for (let staffFrom = 0; ; staffFrom += PAGE_SIZE) {
            const staffRes = await supabaseClient
              .from("user_roles")
              .select("private_profile_id, class_role_id, profiles!user_roles_private_profile_id_fkey!inner(id, name)")
              .eq("class_id", courseId)
              .eq("disabled", false)
              .in("role", ["grader", "instructor"])
              .in("class_role_id", roleIds)
              .order("id", { ascending: true })
              .range(staffFrom, staffFrom + PAGE_SIZE - 1);
            if (cancelled) return;
            if (staffRes.error || !staffRes.data) {
              throw new Error(staffRes.error?.message || "Failed to load eligible graders");
            }
            allStaff.push(...(staffRes.data as unknown as UserRoleRow[]));
            if (staffRes.data.length < PAGE_SIZE) break;
          }
        }

        const allConflicts: GradingConflictRow[] = [];
        for (let from = 0; ; from += PAGE_SIZE) {
          const conflictRes = await supabaseClient
            .from("grading_conflicts")
            .select("*")
            .eq("class_id", courseId)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (cancelled) return;
          if (conflictRes.error || !conflictRes.data) {
            throw new Error(conflictRes.error?.message || "Failed to load grading conflicts");
          }
          allConflicts.push(...conflictRes.data);
          if (conflictRes.data.length < PAGE_SIZE) break;
        }

        const userByProfile = new Map<string, string>();
        const profilesByUser = new Map<string, string[]>();
        for (let from = 0; ; from += PAGE_SIZE) {
          const rolesRes = await supabaseClient
            .from("user_roles")
            .select("user_id, private_profile_id")
            .eq("class_id", courseId)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (cancelled) return;
          if (rolesRes.error || !rolesRes.data) {
            throw new Error(rolesRes.error?.message || "Failed to load class user profiles");
          }
          for (const row of rolesRes.data) {
            if (!row.private_profile_id || !row.user_id) continue;
            userByProfile.set(row.private_profile_id, row.user_id);
            const list = profilesByUser.get(row.user_id) ?? [];
            list.push(row.private_profile_id);
            profilesByUser.set(row.user_id, list);
          }
          if (rolesRes.data.length < PAGE_SIZE) break;
        }

        if (!cancelled) {
          setEligibleStaff(allStaff);
          setGradingConflicts(allConflicts);
          setClassProfileUserMap({ userByProfile, profilesByUser });
          setIsLoadingCourseUsers(false);
          setIsLoadingGradingConflicts(false);
        }
      } catch (err) {
        if (cancelled) return;
        setEligibleStaff([]);
        setGradingConflicts([]);
        setClassProfileUserMap({ userByProfile: new Map(), profilesByUser: new Map() });
        setStaffLoadError(
          err instanceof Error
            ? `Could not load eligible graders and grading conflicts: ${err.message}`
            : "Could not load eligible graders and grading conflicts."
        );
        setIsLoadingCourseUsers(false);
        setIsLoadingGradingConflicts(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [isOpen, courseId, supabaseClient]);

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

  const assigneeOptions = useMemo(() => {
    let availableAssignees = eligibleStaff;

    const selectedSubmission = selectedSubmissionData?.data;
    if (selectedSubmission) {
      const studentIdsForSubmission: string[] = [];
      const groupMemberIds =
        selectedSubmission.assignment_groups?.assignment_groups_members
          ?.map((member) => member.profiles?.id)
          .filter((id): id is string => Boolean(id)) ?? [];
      if (selectedSubmission.assignment_group_id && groupMemberIds.length > 0) {
        studentIdsForSubmission.push(...groupMemberIds);
      } else {
        const fallbackProfileId = selectedSubmission.profiles?.id ?? selectedSubmission.profile_id;
        if (fallbackProfileId) {
          studentIdsForSubmission.push(fallbackProfileId);
        }
      }

      if (studentIdsForSubmission.length > 0) {
        const siblingProfiles = (pid: string): string[] => {
          const uid = classProfileUserMap.userByProfile.get(pid);
          return uid ? (classProfileUserMap.profilesByUser.get(uid) ?? [pid]) : [pid];
        };
        const expandedStudentIds = new Set<string>();
        for (const sid of studentIdsForSubmission) {
          for (const sib of siblingProfiles(sid)) {
            expandedStudentIds.add(sib);
          }
        }
        availableAssignees = availableAssignees.filter((userRole) => {
          const graderProfiles = siblingProfiles(userRole.private_profile_id);
          if (graderProfiles.some((gp) => expandedStudentIds.has(gp))) {
            return false;
          }
          const isConflicted = gradingConflicts.some(
            (conflict) =>
              graderProfiles.includes(conflict.grader_profile_id) && expandedStudentIds.has(conflict.student_profile_id)
          );
          return !isConflicted;
        });
      }
    }

    return availableAssignees.map((userRole) => ({
      value: userRole.private_profile_id,
      label: userRole.profiles?.name
        ? `${userRole.profiles.name}`
        : `Name Missing (User ID: ${userRole.private_profile_id})`
    }));
  }, [eligibleStaff, selectedSubmissionData, gradingConflicts, classProfileUserMap]);

  const onSubmitHandler = async (data: UpdateAssigneeData) => {
    const dueDateChanged = data.due_date !== initialFormattedDueDate;
    const assigneeChanged = !isSelfReview && data.assignee_profile_id !== initialData.assignee_profile_id;

    // If neither due_date nor assignee changed, skip the write completely so concurrent
    // automated deadline extensions and automation ownership are never overwritten.
    if (!dueDateChanged && !assigneeChanged) {
      onCloseAction();
      return;
    }

    try {
      if (isSelfReview) {
        await updateReviewAssignment({
          resource: "review_assignments",
          id: initialData.id,
          values: { due_date: dateTimeLocalToCourseIso(data.due_date, courseTimeZone) },
          successNotification: false,
          errorNotification: false
        });
      } else {
        // Route grading review edits through save_manual_review_assignment so advisory locks
        // (pawtograder_auto_assign_reviews -> pawtograder_grader_eligibility) are acquired
        // BEFORE locking the review row, avoiding lock-order inversions with group/role triggers.
        // Omit p_assignee_profile_id or p_due_date when unchanged so concurrent reassignments and
        // automated deadline extensions are preserved, and set p_preserve_rubric_parts so live
        // rubric-part links are never overwritten from stale UI state.
        const { error: saveError } = await supabaseClient.rpc("save_manual_review_assignment", {
          p_class_id: courseId,
          p_assignment_id: initialData.assignment_id,
          p_submission_id: initialData.submission_id,
          p_rubric_id: initialData.rubric_id,
          p_assignee_profile_id: assigneeChanged ? data.assignee_profile_id : undefined,
          p_due_date: dueDateChanged ? dateTimeLocalToCourseIso(data.due_date, courseTimeZone) : undefined,
          p_review_assignment_id: initialData.id,
          p_preserve_rubric_parts: true
        });
        if (saveError) {
          throw saveError;
        }
      }
      toaster.success({
        title: "Review assignment updated",
        description: isSelfReview ? "Due date saved." : "Assignee and due date saved."
      });
      onSuccessAction();
      onCloseAction();
    } catch (error) {
      toaster.error({
        title: "Error updating review assignment",
        description: getUserFacingErrorMessage(error, { role: errorRole })
      });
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

              <Field label="Due Date" invalid={!!errors.due_date}>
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
                <Field label="New Assignee" invalid={!!errors.assignee_profile_id || !!staffLoadError}>
                  <Controller
                    name="assignee_profile_id"
                    control={control}
                    rules={{ required: "Assignee is required" }}
                    render={({ field }) => (
                      <ChakraReactSelect
                        {...field}
                        inputId="assignee_profile_id_edit"
                        options={assigneeOptions}
                        isLoading={isLoadingCourseUsers || isLoadingGradingConflicts || isLoadingSelectedSubmission}
                        isDisabled={isLoadingCourseUsers || isLoadingGradingConflicts || !!staffLoadError}
                        placeholder={"Select Assignee..."}
                        onChange={(option) => field.onChange(option?.value)}
                        value={assigneeOptions.find((opt) => opt.value === field.value)}
                        chakraStyles={{ menu: (provided) => ({ ...provided, zIndex: 9999 }) }}
                      />
                    )}
                  />
                  {staffLoadError && (
                    <Text color="red.500" fontSize="sm">
                      {staffLoadError}
                    </Text>
                  )}
                  {errors.assignee_profile_id && (
                    <Text color="red.500" fontSize="sm">
                      {errors.assignee_profile_id.message}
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
          <Button
            type="submit"
            form="edit-review-assignment-form"
            loading={isSubmitting}
            disabled={!isSelfReview && (isLoadingCourseUsers || isLoadingGradingConflicts || !!staffLoadError)}
            colorPalette="green"
          >
            Save Changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}
