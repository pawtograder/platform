"use client";

import {
  areNumberSetsEqual,
  dateTimeLocalToCourseIso,
  findUnreadyActiveSubmissionIds,
  SubmissionReadinessCheckError
} from "@/lib/gradingAutomation";
import { createClient } from "@/utils/supabase/client";
import { Input, Text, VStack } from "@chakra-ui/react";
import { useList, useOne } from "@refinedev/core";
import { Select as ChakraReactSelect } from "chakra-react-select";
import { format } from "date-fns";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { FaPlus } from "react-icons/fa";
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
import { TZDate } from "@date-fns/tz";
import { PopulatedReviewAssignment } from "./ReviewsTable";
import { useCourse, useCourseController } from "@/hooks/useCourseController";
import TableController from "@/lib/TableController";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

// Type definitions
type ProfileRow = Database["public"]["Tables"]["profiles"]["Row"];
type SubmissionRow = Database["public"]["Tables"]["submissions"]["Row"];
type RubricRow = Database["public"]["Tables"]["rubrics"]["Row"];
type AssignmentRow = Database["public"]["Tables"]["assignments"]["Row"];
type AssignmentGroupRow = Database["public"]["Tables"]["assignment_groups"]["Row"];
type UserRoleRow = Database["public"]["Tables"]["user_roles"]["Row"] & {
  profiles?: Pick<ProfileRow, "id" | "name">;
};
type SubmissionReviewRow = Database["public"]["Tables"]["submission_reviews"]["Row"];
type GradingConflictRow = Database["public"]["Tables"]["grading_conflicts"]["Row"];

type PopulatedSubmission = SubmissionRow & {
  profiles?: ProfileRow;
  assignment_groups?: AssignmentGroupRow & {
    assignment_groups_members?: { profiles: ProfileRow }[];
  };
  assignments?: AssignmentRow;
  submission_reviews?: SubmissionReviewRow[];
};

type ReviewAssignmentFormData = {
  assignee_profile_id: string;
  submission_id: number;
  rubric_id: number;
  due_date: string;
  rubric_part_ids?: number[];
  release_date?: string;
  max_allowable_late_tokens?: number;
};

type AssignReviewModalProps = {
  isOpen: boolean;
  onClose: () => void;
  courseId: number;
  assignmentId: number;
  onSuccess: () => void;
  initialData?: PopulatedReviewAssignment | null | undefined;
  isEditing?: boolean;
};

export default function AssignReviewModal({
  isOpen,
  onClose,
  courseId,
  assignmentId,
  onSuccess,
  initialData,
  isEditing
}: AssignReviewModalProps) {
  const errorRole = useStaffErrorRole();
  const { time_zone } = useCourse();
  const courseTimeZone = time_zone || "America/New_York";
  const {
    reset: resetForm,
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
    watch
  } = useForm<ReviewAssignmentFormData>({
    defaultValues:
      isEditing && initialData
        ? {
            assignee_profile_id: initialData.assignee_profile_id,
            submission_id: initialData.submission_id,
            rubric_id: initialData.rubric_id,
            due_date: initialData.due_date
              ? format(new TZDate(initialData.due_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm")
              : "",
            rubric_part_ids: initialData.review_assignment_rubric_parts?.map((p) => p.rubric_parts.id) || [],
            release_date: initialData.release_date
              ? format(new TZDate(initialData.release_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm")
              : undefined,
            max_allowable_late_tokens: initialData.max_allowable_late_tokens ?? 0
          }
        : {
            max_allowable_late_tokens: 0,
            rubric_part_ids: [],
            assignee_profile_id: undefined,
            submission_id: undefined,
            rubric_id: undefined,
            due_date: "",
            release_date: undefined
          }
  });

  const supabaseClient = createClient();
  const selectedRubricId = watch("rubric_id");
  const selectedRubricPartIds = watch("rubric_part_ids");
  const selectedSubmissionId = watch("submission_id");

  const { data: assignmentData, isLoading: isLoadingAssignment } = useOne<AssignmentRow>({
    resource: "assignments",
    id: assignmentId,
    queryOptions: { enabled: isOpen && !!assignmentId },
    meta: { select: "id, grading_rubric_id" }
  });
  const gradingRubricId = assignmentData?.data?.grading_rubric_id;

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

  const { classRealTimeController, client: supabase } = useCourseController();

  // Create a TableController for populated submissions using AssignmentController pattern
  const populatedSubmissionsSelect =
    "*, profiles!profile_id(id, name), assignment_groups(id, name, assignment_groups_members(profiles!profile_id(id, name)))";
  const [submissionsTableController, setSubmissionsTableController] = useState<TableController<
    "submissions",
    typeof populatedSubmissionsSelect,
    number
  > | null>(null);

  useEffect(() => {
    if (!isOpen || !assignmentId || !classRealTimeController) {
      setSubmissionsTableController(null);
      return;
    }

    const query = supabase
      .from("submissions")
      .select(populatedSubmissionsSelect)
      .eq("assignment_id", assignmentId)
      .eq("is_active", true)
      .eq("class_id", courseId);

    const tc = new TableController<"submissions", typeof populatedSubmissionsSelect, number>({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: query as any,
      client: supabase,
      table: "submissions",
      classRealTimeController
    });

    setSubmissionsTableController(tc);

    return () => {
      tc.close();
    };
  }, [isOpen, assignmentId, courseId, supabase, classRealTimeController]);

  // Get all submissions from the table controller
  const [submissionsDataArray, setSubmissionsDataArray] = useState<PopulatedSubmission[]>([]);
  const [isLoadingSubmissions, setIsLoadingSubmissions] = useState(true);

  useEffect(() => {
    if (!submissionsTableController) {
      setSubmissionsDataArray([]);
      setIsLoadingSubmissions(true);
      return;
    }

    setIsLoadingSubmissions(true);
    const { data, unsubscribe } = submissionsTableController.list((newData) => {
      setSubmissionsDataArray(newData as PopulatedSubmission[]);
      setIsLoadingSubmissions(false);
    });
    setSubmissionsDataArray(data as PopulatedSubmission[]);
    setIsLoadingSubmissions(!submissionsTableController.ready);

    // Wait for controller to be ready
    submissionsTableController.readyPromise.then(() => {
      setIsLoadingSubmissions(false);
    });

    return unsubscribe;
  }, [submissionsTableController]);

  const [unreadySubmissionIds, setUnreadySubmissionIds] = useState<Set<number>>(() => new Set());
  const [verifiedReadyPendingIds, setVerifiedReadyPendingIds] = useState<Set<number>>(() => new Set());
  const [groupedStudentProfileIds, setGroupedStudentProfileIds] = useState<Set<string>>(() => new Set());
  const [readinessRefreshTick, setReadinessRefreshTick] = useState<number>(0);
  const [readinessCheckError, setReadinessCheckError] = useState<string | null>(null);
  const triggerReadinessRefresh = useCallback(() => {
    if (submissionsTableController) {
      void submissionsTableController.refetchAll().catch(() => undefined);
    }
    setReadinessRefreshTick((t) => t + 1);
  }, [submissionsTableController]);

  // Load current assignment group memberships independently of submitted groups so obsolete
  // pre-group individual submissions (which save_manual_review_assignment rejects) are hidden.
  useEffect(() => {
    if (!isOpen || !assignmentId) {
      setGroupedStudentProfileIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    let cancelled = false;
    const PAGE_SIZE = 1000;
    const loadGroupMemberships = async () => {
      try {
        const grouped = new Set<string>();
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabaseClient
            .from("assignment_groups_members")
            .select("profile_id")
            .eq("assignment_id", assignmentId)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw error;
          }
          const rows = data ?? [];
          for (const row of rows) {
            if (row.profile_id) grouped.add(row.profile_id);
          }
          if (rows.length < PAGE_SIZE) break;
        }
        if (cancelled) return;
        setGroupedStudentProfileIds((prev) => {
          if (prev.size === grouped.size && Array.from(grouped).every((id) => prev.has(id))) {
            return prev;
          }
          return grouped;
        });
      } catch {
        // Leave existing set intact; save_manual_review_assignment still enforces server-side.
      }
    };
    void loadGroupMemberships();
    return () => {
      cancelled = true;
    };
  }, [isOpen, assignmentId, supabaseClient, readinessRefreshTick]);

  useEffect(() => {
    if (!isOpen || submissionsDataArray.length === 0) {
      setReadinessCheckError(null);
      setUnreadySubmissionIds((prev) => (prev.size === 0 ? prev : new Set()));
      setVerifiedReadyPendingIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    let cancelled = false;
    let pollTimer: number | undefined;
    let pollAttempts = 0;
    const MAX_POLL_ATTEMPTS = 6;
    let lastVerifiedUnreadyIds: Set<number> | null = null;

    const runCheck = async () => {
      let shouldPoll = false;
      const isCandidateOnlyPoll = lastVerifiedUnreadyIds !== null;
      const targets = isCandidateOnlyPoll
        ? submissionsDataArray.filter((sub) => lastVerifiedUnreadyIds!.has(sub.id))
        : submissionsDataArray;
      try {
        const ids = await findUnreadyActiveSubmissionIds(supabaseClient, targets, assignmentId, {
          recheckActiveStatus: isCandidateOnlyPoll
        });
        if (cancelled) return;
        setReadinessCheckError(null);
        const nextUnreadyToPoll = new Set<number>();
        for (const sub of targets) {
          if (ids.has(sub.id)) {
            nextUnreadyToPoll.add(sub.id);
          }
        }
        lastVerifiedUnreadyIds = nextUnreadyToPoll;
        setUnreadySubmissionIds((prev) => {
          const merged = isCandidateOnlyPoll ? new Set<number>(prev) : new Set<number>(ids);
          if (isCandidateOnlyPoll) {
            for (const sub of targets) {
              if (ids.has(sub.id)) {
                merged.add(sub.id);
              } else {
                merged.delete(sub.id);
              }
            }
          }
          return areNumberSetsEqual(prev, merged) ? prev : merged;
        });
        setVerifiedReadyPendingIds((prev) => {
          const next = isCandidateOnlyPoll ? new Set<number>(prev) : new Set<number>();
          for (const sub of targets) {
            if (sub.ingestion_pending === true && !ids.has(sub.id)) {
              next.add(sub.id);
            } else {
              next.delete(sub.id);
            }
          }
          return areNumberSetsEqual(prev, next) ? prev : next;
        });
        shouldPoll = nextUnreadyToPoll.size > 0;
      } catch (err) {
        if (cancelled) return;
        lastVerifiedUnreadyIds = null;
        setReadinessCheckError(
          "Could not verify submission ingestion readiness. Unverified submissions are temporarily hidden."
        );
        const failedUnready =
          err instanceof SubmissionReadinessCheckError
            ? err.unreadySubmissionIds
            : new Set<number>(submissionsDataArray.map((s) => s.id));
        setUnreadySubmissionIds((prev) => {
          const conservative = new Set<number>(failedUnready);
          for (const id of prev) {
            if (submissionsDataArray.some((s) => s.id === id)) conservative.add(id);
          }
          return areNumberSetsEqual(prev, conservative) ? prev : conservative;
        });
        setVerifiedReadyPendingIds((prev) => {
          const next = new Set<number>(prev);
          for (const id of failedUnready) {
            next.delete(id);
          }
          return areNumberSetsEqual(prev, next) ? prev : next;
        });
        shouldPoll = true;
      }
      if (!cancelled && shouldPoll && pollAttempts < MAX_POLL_ATTEMPTS) {
        pollAttempts += 1;
        pollTimer = window.setTimeout(() => {
          void runCheck();
        }, 10_000);
      }
    };

    void runCheck();
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) {
        window.clearTimeout(pollTimer);
      }
    };
  }, [isOpen, assignmentId, submissionsDataArray, supabaseClient, readinessRefreshTick]);

  const assigneeOptions = useMemo(() => {
    let availableAssignees = eligibleStaff;

    if (selectedSubmissionId && submissionsDataArray) {
      const selectedSubmission = submissionsDataArray.find((sub) => sub.id === selectedSubmissionId);
      if (selectedSubmission) {
        const studentIdsForSubmission: string[] = [];
        const groupMemberIds =
          selectedSubmission.assignment_groups?.assignment_groups_members
            ?.map((member) => member.profiles?.id)
            .filter((id): id is string => Boolean(id)) ?? [];
        if (selectedSubmission.assignment_group_id && groupMemberIds.length > 0) {
          studentIdsForSubmission.push(...groupMemberIds);
        } else if (selectedSubmission.profiles?.id) {
          studentIdsForSubmission.push(selectedSubmission.profiles.id);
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
                graderProfiles.includes(conflict.grader_profile_id) &&
                expandedStudentIds.has(conflict.student_profile_id)
            );
            return !isConflicted;
          });
        }
      }
    }

    return availableAssignees.map((userRole) => ({
      value: userRole.private_profile_id,
      label: userRole.profiles?.name
        ? `${userRole.profiles.name}`
        : `Name Missing (User ID: ${userRole.private_profile_id})`
    }));
  }, [eligibleStaff, selectedSubmissionId, submissionsDataArray, gradingConflicts, classProfileUserMap]);

  // Review assignments to detect which submissions are already assigned (respecting selected rubric/parts)
  const reviewAssignmentsSelect = "id, submission_id, rubric_id, review_assignment_rubric_parts(rubric_part_id)";
  const [reviewAssignments, setReviewAssignments] = useState<
    {
      id: number;
      submission_id: number;
      rubric_id: number;
      review_assignment_rubric_parts: { rubric_part_id: number | null }[] | null;
    }[]
  >([]);
  const [isLoadingReviewAssignments, setIsLoadingReviewAssignments] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setReviewAssignments([]);
      return;
    }
    const load = async () => {
      setIsLoadingReviewAssignments(true);
      const query = supabaseClient
        .from("review_assignments")
        .select(reviewAssignmentsSelect)
        .eq("assignment_id", assignmentId);
      if (selectedRubricId) {
        query.eq("rubric_id", selectedRubricId);
      }
      const { data, error } = await query;
      if (!error && data) {
        setReviewAssignments(
          data as {
            id: number;
            submission_id: number;
            rubric_id: number;
            review_assignment_rubric_parts: { rubric_part_id: number | null }[] | null;
          }[]
        );
      } else {
        setReviewAssignments([]);
      }
      setIsLoadingReviewAssignments(false);
    };
    void load();
  }, [isOpen, assignmentId, selectedRubricId, supabaseClient]);

  const submissionsOptions = useMemo(() => {
    const partsToCheck =
      selectedRubricPartIds && selectedRubricPartIds.length > 0 ? new Set(selectedRubricPartIds) : null;

    const isSubmissionAssigned = (submissionId: number) => {
      const ras = reviewAssignments.filter(
        (ra) => ra.submission_id === submissionId && (!selectedRubricId || ra.rubric_id === selectedRubricId)
      );
      if (ras.length === 0) return false;
      if (!partsToCheck || partsToCheck.size === 0) return true;

      // If any RA has no specific parts, treat as fully assigned
      if (ras.some((ra) => !ra.review_assignment_rubric_parts || ra.review_assignment_rubric_parts.length === 0)) {
        return true;
      }

      const covered = new Set<number>();
      ras.forEach((ra) => {
        ra.review_assignment_rubric_parts?.forEach((p) => {
          if (p.rubric_part_id) covered.add(p.rubric_part_id);
        });
      });
      return Array.from(partsToCheck).every((pid) => covered.has(pid));
    };

    const editingSubmissionId = isEditing ? initialData?.submission_id : undefined;
    const readySubmissions = submissionsDataArray.filter(
      (sub) =>
        sub.id === editingSubmissionId ||
        (!(sub.assignment_group_id == null && sub.profile_id && groupedStudentProfileIds.has(sub.profile_id)) &&
          (sub.ingestion_pending !== true || verifiedReadyPendingIds.has(sub.id)) &&
          !unreadySubmissionIds.has(sub.id))
    );

    const baseOptions =
      readySubmissions.map((sub) => {
        let label = `Submission ID: ${sub.id}`;
        if (sub.assignment_groups?.name) {
          label = `Group: ${sub.assignment_groups.name} (Submission ID: ${sub.id})`;
        } else if (sub.profiles?.name) {
          label = `Student: ${sub.profiles.name} (Submission ID: ${sub.id})`;
        }
        return { value: sub.id, label, assigned: isSubmissionAssigned(sub.id) };
      }) || [];

    const unassigned = baseOptions.filter((opt) => !opt.assigned);
    const assigned = baseOptions.filter((opt) => opt.assigned);

    const groups: { label: string; options: typeof baseOptions }[] = [];
    if (unassigned.length > 0) {
      groups.push({ label: "Unassigned submissions", options: unassigned });
    }
    if (assigned.length > 0) {
      groups.push({ label: "Already assigned", options: assigned });
    }
    return groups;
  }, [
    submissionsDataArray,
    reviewAssignments,
    selectedRubricId,
    selectedRubricPartIds,
    unreadySubmissionIds,
    verifiedReadyPendingIds,
    groupedStudentProfileIds,
    isEditing,
    initialData?.submission_id
  ]);

  const skippedUnreadySubmissionCount = useMemo(() => {
    const editingSubmissionId = isEditing ? initialData?.submission_id : undefined;
    return submissionsDataArray.filter(
      (sub) =>
        sub.id !== editingSubmissionId &&
        !(sub.assignment_group_id == null && sub.profile_id && groupedStudentProfileIds.has(sub.profile_id)) &&
        ((sub.ingestion_pending === true && !verifiedReadyPendingIds.has(sub.id)) || unreadySubmissionIds.has(sub.id))
    ).length;
  }, [
    submissionsDataArray,
    unreadySubmissionIds,
    verifiedReadyPendingIds,
    groupedStudentProfileIds,
    isEditing,
    initialData?.submission_id
  ]);

  const rubricsFilters = useMemo(() => {
    if (isLoadingAssignment) return undefined;
    return [
      { field: "class_id", operator: "eq" as const, value: courseId },
      { field: "assignment_id", operator: "eq" as const, value: assignmentId },
      { field: "review_round", operator: "ne" as const, value: "self-review" }
    ];
  }, [isLoadingAssignment, courseId, assignmentId]);

  const { data: rubricsData, isLoading: isLoadingRubrics } = useList<RubricRow>({
    resource: "rubrics",
    filters: rubricsFilters,
    meta: { select: "id, name, review_round" },
    pagination: { pageSize: 1000 },
    queryOptions: {
      enabled: isOpen && !isLoadingAssignment && rubricsFilters !== undefined
    }
  });

  const rubricOptions = useMemo(
    () =>
      rubricsData?.data.map((rubric) => ({
        value: rubric.id,
        label: `${rubric.name} (${rubric.review_round || "N/A"})`
      })) || [],
    [rubricsData]
  );

  // Default rubric to grading rubric when modal opens
  useEffect(() => {
    if (!isOpen) return;
    if (gradingRubricId === null) return;
    resetForm((prev) => ({
      ...prev,
      rubric_id: gradingRubricId ?? prev.rubric_id
    }));
  }, [isOpen, gradingRubricId, resetForm]);

  const { data: rubricPartsData, isLoading: isLoadingRubricParts } = useList<
    Database["public"]["Tables"]["rubric_parts"]["Row"]
  >({
    resource: "rubric_parts",
    filters: [{ field: "rubric_id", operator: "eq", value: selectedRubricId }],
    pagination: { pageSize: 1000 },
    queryOptions: { enabled: !!selectedRubricId && isOpen }
  });

  const rubricPartOptions = useMemo(
    () => rubricPartsData?.data.map((part) => ({ label: part.name || `Part ID ${part.id}`, value: part.id })) || [],
    [rubricPartsData]
  );

  const onSubmitHandler = async (data: ReviewAssignmentFormData) => {
    const { rubric_part_ids, ...restOfData } = data;
    let operationSuccessful = false;

    // Validate required fields
    if (!restOfData.submission_id || !restOfData.rubric_id) {
      toaster.error({
        title: "Error",
        description: "Submission and rubric must be selected."
      });
      return;
    }

    const initialFormattedDueDate =
      isEditing && initialData?.due_date
        ? format(new TZDate(initialData.due_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm")
        : "";
    const initialFormattedReleaseDate =
      isEditing && initialData?.release_date
        ? format(new TZDate(initialData.release_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm")
        : undefined;
    // Omit p_due_date when editing without changing the due-date input so save_manual_review_assignment
    // preserves the live database due_date (including any concurrent automated deadline extensions).
    // Serialize any entered datetime-local string with the course's explicit IANA time zone.
    const dueDateToSave =
      isEditing && initialData?.due_date && restOfData.due_date === initialFormattedDueDate
        ? undefined
        : dateTimeLocalToCourseIso(restOfData.due_date, courseTimeZone);
    const releaseDateToSave =
      isEditing && initialData?.release_date && restOfData.release_date === initialFormattedReleaseDate
        ? initialData.release_date
        : dateTimeLocalToCourseIso(restOfData.release_date, courseTimeZone);

    try {
      const { error: saveError } = await supabaseClient.rpc("save_manual_review_assignment", {
        p_class_id: courseId,
        p_assignment_id: assignmentId,
        p_submission_id: Number(restOfData.submission_id),
        p_rubric_id: Number(restOfData.rubric_id),
        p_assignee_profile_id: restOfData.assignee_profile_id,
        p_due_date: dueDateToSave,
        p_rubric_part_ids: (rubric_part_ids ?? []).map(Number),
        p_release_date: releaseDateToSave,
        p_max_allowable_late_tokens:
          restOfData.max_allowable_late_tokens === undefined || restOfData.max_allowable_late_tokens === null
            ? 0
            : Number(restOfData.max_allowable_late_tokens),
        p_review_assignment_id: isEditing && initialData?.id ? initialData.id : undefined
      });

      if (saveError) {
        toaster.error({
          title: isEditing ? "Error updating review assignment" : "Error creating review assignment",
          description: getUserFacingErrorMessage(saveError, { role: errorRole })
        });
      } else {
        operationSuccessful = true;
        toaster.success({
          title: isEditing ? "Review assignment updated" : "Review assignment created",
          description: isEditing ? "Review assignment updated successfully." : "Review assignment created successfully."
        });
      }
    } catch (error) {
      toaster.error({
        title: "Error in review assignment submission process",
        description: getUserFacingErrorMessage(error, { role: errorRole })
      });
    } finally {
      if (operationSuccessful) {
        onSuccess();
        onClose();
      }
    }
  };

  useEffect(() => {
    const gradingRubricId = assignmentData?.data?.grading_rubric_id ?? undefined;
    const defaults: Partial<ReviewAssignmentFormData> =
      isEditing && initialData
        ? {
            assignee_profile_id: initialData.assignee_profile_id,
            submission_id: initialData.submission_id,
            rubric_id: initialData.rubric_id ?? gradingRubricId,
            due_date: initialData.due_date
              ? format(new TZDate(initialData.due_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm")
              : "",
            rubric_part_ids:
              initialData.review_assignment_rubric_parts
                ?.map((p) => p.rubric_parts.id)
                .filter((id): id is number => id !== null && id !== undefined) || [],
            release_date: initialData.release_date
              ? format(new TZDate(initialData.release_date, courseTimeZone), "yyyy-MM-dd'T'HH:mm")
              : undefined,
            max_allowable_late_tokens: initialData.max_allowable_late_tokens ?? 0
          }
        : {
            max_allowable_late_tokens: 0,
            rubric_part_ids: [],
            assignee_profile_id: undefined,
            submission_id: undefined,
            rubric_id: gradingRubricId,
            due_date: "",
            release_date: undefined
          };
    resetForm(defaults as ReviewAssignmentFormData);
  }, [isEditing, initialData, resetForm, assignmentData, courseTimeZone]);

  return (
    <DialogRoot
      open={isOpen}
      onOpenChange={(details) => {
        if (!details.open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{isEditing ? "Edit Review Assignment" : "Assign New Review"}</DialogTitle>
          <DialogCloseTrigger aria-label="Close dialog">
            <FaPlus style={{ transform: "rotate(45deg)" }} />
          </DialogCloseTrigger>
        </DialogHeader>
        <DialogBody>
          <form onSubmit={handleSubmit(onSubmitHandler)} id="review-assignment-form">
            <VStack gap={4} p={4} align="stretch">
              <Field label="Submission" invalid={!!errors.submission_id}>
                <Controller
                  name="submission_id"
                  control={control}
                  rules={{ required: "Submission is required" }}
                  render={({ field }) => (
                    <ChakraReactSelect
                      {...field}
                      inputId="submission_id"
                      options={submissionsOptions}
                      isLoading={isLoadingSubmissions || isLoadingReviewAssignments}
                      placeholder="Select Submission..."
                      onChange={(option) => field.onChange(option?.value)}
                      value={
                        Array.isArray(submissionsOptions)
                          ? submissionsOptions
                              .flatMap((group) => group.options)
                              .find((opt) => opt.value === field.value)
                          : undefined
                      }
                      chakraStyles={{ menu: (provided) => ({ ...provided, zIndex: 9999 }) }}
                    />
                  )}
                />
                {readinessCheckError && (
                  <Text color="red.500" fontSize="xs" mt={1}>
                    {readinessCheckError}{" "}
                    <Button size="2xs" variant="ghost" onClick={triggerReadinessRefresh}>
                      Retry
                    </Button>
                  </Text>
                )}
                {skippedUnreadySubmissionCount > 0 && !readinessCheckError && (
                  <Text color="fg.muted" fontSize="xs" mt={1}>
                    {skippedUnreadySubmissionCount} active submission
                    {skippedUnreadySubmissionCount === 1 ? " is" : "s are"} hidden while file ingestion is pending,
                    failed, or rejected.{" "}
                    <Button size="2xs" variant="ghost" onClick={triggerReadinessRefresh}>
                      Re-check
                    </Button>
                  </Text>
                )}
                {errors.submission_id && (
                  <Text color="red.500" fontSize="sm">
                    {errors.submission_id.message}
                  </Text>
                )}
              </Field>

              <Field label="Assignee" invalid={!!errors.assignee_profile_id || !!staffLoadError}>
                <Controller
                  name="assignee_profile_id"
                  control={control}
                  rules={{ required: "Assignee is required" }}
                  render={({ field }) => (
                    <ChakraReactSelect
                      {...field}
                      inputId="assignee_profile_id"
                      options={assigneeOptions}
                      isLoading={
                        isLoadingCourseUsers ||
                        isLoadingGradingConflicts ||
                        (!!selectedSubmissionId && isLoadingSubmissions)
                      }
                      placeholder={
                        selectedSubmissionId ? "Select Assignee..." : "Select Submission first to see Assignees"
                      }
                      isDisabled={
                        !selectedSubmissionId || isLoadingCourseUsers || isLoadingGradingConflicts || !!staffLoadError
                      }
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

              <Field label="Rubric" invalid={!!errors.rubric_id}>
                <Controller
                  name="rubric_id"
                  control={control}
                  rules={{ required: "Rubric is required" }}
                  render={({ field }) => (
                    <ChakraReactSelect
                      {...field}
                      inputId="rubric_id"
                      options={rubricOptions}
                      isLoading={isLoadingAssignment || isLoadingRubrics}
                      placeholder={
                        isLoadingAssignment
                          ? "Loading assignment info..."
                          : rubricOptions.length === 0
                            ? "No rubric specified for this assignment"
                            : "Select Rubric..."
                      }
                      onChange={(option) => field.onChange(option?.value)}
                      value={rubricOptions.find((opt) => opt.value === field.value)}
                      chakraStyles={{ menu: (provided) => ({ ...provided, zIndex: 9999 }) }}
                    />
                  )}
                />
                {errors.rubric_id && (
                  <Text color="red.500" fontSize="sm">
                    {errors.rubric_id.message}
                  </Text>
                )}
              </Field>

              <Field label="Due Date" invalid={!!errors.due_date}>
                <Input
                  id="due_date"
                  type="datetime-local"
                  {...control.register("due_date", { required: "Due date is required" })}
                />
                {errors.due_date && (
                  <Text color="red.500" fontSize="sm">
                    {errors.due_date.message}
                  </Text>
                )}
              </Field>

              <Field label="Specific Rubric Parts (Optional)" invalid={!!errors.rubric_part_ids}>
                <Controller
                  name="rubric_part_ids"
                  control={control}
                  render={({ field }) => (
                    <ChakraReactSelect
                      isMulti
                      {...field}
                      inputId="rubric_part_ids"
                      options={rubricPartOptions}
                      isLoading={selectedRubricId !== undefined && isLoadingRubricParts}
                      isDisabled={!selectedRubricId || isLoadingRubricParts}
                      placeholder={!selectedRubricId ? "Select a Rubric first" : "Select specific parts..."}
                      onChange={(options: readonly { label: string; value: number }[] | null) =>
                        field.onChange(options ? options.map((opt) => opt.value) : [])
                      }
                      value={rubricPartOptions.filter((opt) => field.value?.includes(opt.value))}
                      chakraStyles={{ menu: (provided) => ({ ...provided, zIndex: 9999 }) }}
                    />
                  )}
                />
                {errors.rubric_part_ids && (
                  <Text color="red.500" fontSize="sm">
                    {errors.rubric_part_ids.message}
                  </Text>
                )}
              </Field>

              {/* <Field label="Release Date (Optional)" invalid={!!errors.release_date}>
                <Input id="release_date" type="datetime-local" {...control.register("release_date")} />
                {errors.release_date && (
                  <Text color="red.500" fontSize="sm">
                    {errors.release_date.message}
                  </Text>
                )}
              </Field> */}

              {/* <Field label="Max Late Tokens (Optional)" invalid={!!errors.max_allowable_late_tokens}>
                <Input
                  id="max_allowable_late_tokens"
                  type="number"
                  {...control.register("max_allowable_late_tokens", { valueAsNumber: true })}
                />
                {errors.max_allowable_late_tokens && (
                  <Text color="red.500" fontSize="sm">
                    {errors.max_allowable_late_tokens.message}
                  </Text>
                )}
              </Field> */}
            </VStack>
          </form>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" colorPalette="red" mr={3} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="review-assignment-form"
            loading={isSubmitting}
            disabled={isLoadingCourseUsers || isLoadingGradingConflicts || !!staffLoadError}
            colorPalette="green"
          >
            {isEditing ? "Save Changes" : "Assign Review"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}
