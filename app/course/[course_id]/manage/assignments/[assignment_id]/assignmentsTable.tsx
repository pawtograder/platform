"use client";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import ProvisionalTotalBadge from "@/components/grade/ProvisionalTotalBadge";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { Checkbox } from "@/components/ui/checkbox";
import Link from "@/components/ui/link";
import PersonName from "@/components/ui/person-name";
import {
  DialogActionTrigger,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle
} from "@/components/ui/dialog";
import { toaster } from "@/components/ui/toaster";
import { useAssignmentController, useAssignmentGroups, useRubric, useSelfReviewSettings } from "@/hooks/useAssignment";
import { useCapability } from "@/hooks/useClassProfiles";
import {
  useCanShowGradeFor,
  useClassSections,
  useCourseController,
  useObfuscatedGradesMode,
  useSetOnlyShowGradesFor
} from "@/hooks/useCourseController";
import {
  SELF_REVIEW_STATUS_OPTIONS,
  selfReviewStatusColor,
  SelfReviewStatusStore,
  useSelfReviewMeta,
  useSelfReviewStatus,
  useSelfReviewStatuses,
  useSelfReviewVersion
} from "@/hooks/useSelfReviewStatuses";
import { useTableControllerTable } from "@/hooks/useTableControllerTable";
import { assignmentHasNoAutograder } from "@/lib/assignmentAutograder";
import { effectiveAutograderScore } from "@/lib/assignmentDashboardStats";
import { createManualSubmission } from "@/lib/edgeFunctions";
import {
  codeWalkColumnPrefix,
  CodeWalkExportCell,
  codeWalkExportCell,
  fetchCodeWalkReviewStates
} from "@/lib/codeWalkExportStatus";
import { getDisplayedGradingTotalForStudent } from "@/lib/getDisplayedGradingTotalForStudent";
import { showsProvisionalTotalBadge } from "@/lib/studentGradeLabels";
import { useAssignmentHasHandGrading } from "@/hooks/useAssignmentIdsWithHandGrading";
import { useClearHiddenColumnState } from "@/hooks/useClearHiddenColumnState";
import TableController from "@/lib/TableController";
import { PopConfirm } from "@/components/ui/popconfirm";
import { useTimeZone } from "@/lib/TimeZoneProvider";
import { createClient } from "@/utils/supabase/client";
import {
  ActiveSubmissionsWithGradesForAssignment,
  GraderResultTest,
  IndividualScores,
  RubricCheck
} from "@/utils/supabase/DatabaseTypes";
import { Database } from "@/utils/supabase/SupabaseTypes";
import {
  Badge,
  Box,
  Button,
  HStack,
  Icon,
  IconButton,
  NativeSelect,
  Popover,
  Skeleton,
  Spinner,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { Tooltip } from "@/components/ui/tooltip";
import { TZDate } from "@date-fns/tz";
import * as Sentry from "@sentry/nextjs";
import { SupabaseClient } from "@supabase/supabase-js";
import { ColumnDef, flexRender, RowSelectionState } from "@tanstack/react-table";
import { Select } from "chakra-react-select";
import { formatInTimeZone } from "date-fns-tz";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import Papa from "papaparse";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FaCheck, FaSort, FaSortDown, FaSortUp, FaTimes } from "react-icons/fa";
import { TbEye, TbEyeOff } from "react-icons/tb";
import { describeBulkReleaseResult } from "@/lib/bulkReleaseMessage";
import { runBulkReleaseCall } from "@/lib/bulkReleaseCall";
import { describeSelfReviewMismatches, type SelectedBulkRow } from "@/lib/selfReviewFilteredRelease";
import { groupBySubmissionId } from "@/lib/groupBySubmissionId";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

/**
 * "Grade anyway" action for a student/group with no active submission. Creates
 * an empty (`submitted_via='manual'`) stub submission on demand, then navigates
 * to its grading page. Targets the group when `assignmentGroupId` is set so one
 * stub covers all members, else the individual profile.
 */
function GradeAnywayButton({
  course_id,
  assignment_id,
  profile_id,
  assignment_group_id
}: {
  course_id: string;
  assignment_id: string;
  profile_id: string;
  assignment_group_id: number | null;
}) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  const handleConfirm = useCallback(async () => {
    try {
      const submissionId = await createManualSubmission(
        {
          assignment_id: Number(assignment_id),
          ...(assignment_group_id != null ? { assignment_group_id } : { profile_id })
        },
        supabase
      );
      router.push(`/course/${course_id}/assignments/${assignment_id}/submissions/${submissionId}`);
    } catch (err) {
      toaster.error({
        title: "Could not start grading",
        description: err instanceof Error ? err.message : "Failed to create a submission to grade."
      });
    }
  }, [assignment_group_id, profile_id, assignment_id, course_id, router, supabase]);

  return (
    <PopConfirm
      triggerLabel="Grade anyway"
      confirmHeader="Grade without a submission?"
      confirmText="This creates an empty submission for this student/group so you can grade them. The student will be able to see it."
      onConfirm={handleConfirm}
      trigger={
        <Button variant="outline" size="xs" colorPalette="gray">
          Grade anyway
        </Button>
      }
    />
  );
}

function StudentNameCell({
  course_id,
  assignment_id,
  uid,
  activeSubmissionId,
  assignmentGroupId
}: {
  course_id: string;
  assignment_id: string;
  uid: string;
  activeSubmissionId: number | null;
  assignmentGroupId: number | null;
}) {
  const isObfuscated = useObfuscatedGradesMode();
  const canShowGradeFor = useCanShowGradeFor(uid);
  const setOnlyShowGradesFor = useSetOnlyShowGradesFor();
  const toggleOnlyShowGradesFor = useCallback(() => {
    setOnlyShowGradesFor(canShowGradeFor ? "" : uid);
  }, [setOnlyShowGradesFor, uid, canShowGradeFor]);

  return (
    <HStack w="100%">
      {activeSubmissionId !== null ? (
        <Link href={`/course/${course_id}/assignments/${assignment_id}/submissions/${activeSubmissionId}`}>
          <PersonName uid={uid} showAvatar={false} />
        </Link>
      ) : (
        <PersonName uid={uid} showAvatar={false} />
      )}
      {activeSubmissionId === null && (
        <GradeAnywayButton
          course_id={course_id}
          assignment_id={assignment_id}
          profile_id={uid}
          assignment_group_id={assignmentGroupId}
        />
      )}
      <Box flex="1" display="flex" justifyContent="flex-end">
        {isObfuscated && (
          <IconButton variant="ghost" colorPalette="gray" size="sm" onClick={toggleOnlyShowGradesFor}>
            <Icon as={canShowGradeFor ? TbEyeOff : TbEye} />
          </IconButton>
        )}
      </Box>
    </HStack>
  );
}

function ScoreLinkWithProfile({
  score,
  private_profile_id,
  submission_id,
  course_id,
  assignment_id
}: {
  score: number | null | undefined;
  private_profile_id: string;
  submission_id: number | null | undefined;
  course_id: string;
  assignment_id: string;
}) {
  const isObfuscated = useObfuscatedGradesMode();
  const canShowGradeFor = useCanShowGradeFor(private_profile_id);
  if (isObfuscated && !canShowGradeFor) {
    return <Skeleton w="50px" h="1em" />;
  }
  const label = score !== null && score !== undefined ? score : "—";
  if (submission_id == null) {
    return (
      <ReportBlock>
        <Text fontSize="inherit">{label}</Text>
      </ReportBlock>
    );
  }
  return (
    <ReportBlock>
      <Link href={`/course/${course_id}/assignments/${assignment_id}/submissions/${submission_id}`}>{label}</Link>
    </ReportBlock>
  );
}

function ScoreLink({
  score,
  private_profile_id,
  submission_id,
  course_id,
  assignment_id
}: {
  score: number | null | undefined;
  private_profile_id: string | null | undefined;
  submission_id: number | null | undefined;
  course_id: string;
  assignment_id: string;
}) {
  const isObfuscated = useObfuscatedGradesMode();
  const label = score !== null && score !== undefined ? score : "—";
  if (!private_profile_id) {
    if (isObfuscated) {
      return <Skeleton w="50px" h="1em" />;
    }
    if (submission_id == null) {
      return (
        <ReportBlock>
          <Text fontSize="inherit">{label}</Text>
        </ReportBlock>
      );
    }
    return (
      <ReportBlock>
        <Link href={`/course/${course_id}/assignments/${assignment_id}/submissions/${submission_id}`}>{label}</Link>
      </ReportBlock>
    );
  }
  return (
    <ScoreLinkWithProfile
      score={score}
      private_profile_id={private_profile_id}
      submission_id={submission_id}
      course_id={course_id}
      assignment_id={assignment_id}
    />
  );
}

/** Per-student line from `per_student_grading_totals` only (for tooltips). */
function getPerStudentCombinedGradingTotal(
  submission: ActiveSubmissionsWithGradesForAssignment,
  studentId: string
): number | null {
  return getDisplayedGradingTotalForStudent(
    {
      total_score: null,
      per_student_grading_totals: submission.per_student_grading_totals,
      individual_scores: undefined
    },
    studentId
  );
}

/** Total Score column: per_student_grading_totals, else individual_scores, else total_score (see gradebook). */
function getDisplayedTotalScore(submission: ActiveSubmissionsWithGradesForAssignment): number | null {
  const studentId = submission.student_private_profile_id;
  if (studentId) {
    return getDisplayedGradingTotalForStudent(
      {
        total_score: submission.total_score,
        per_student_grading_totals: submission.per_student_grading_totals,
        individual_scores: submission.individual_scores
      },
      studentId
    );
  }
  return submission.total_score ?? null;
}

/** Total score when `student_private_profile_id` is missing (no per-student obfuscation target). */
function TotalScoreCellUnknownStudent({
  row,
  course_id,
  assignment_id
}: {
  row: { original: ActiveSubmissionsWithGradesForAssignment };
  course_id: string;
  assignment_id: string;
}) {
  const isObfuscated = useObfuscatedGradesMode();
  const { assignment } = useAssignmentController();
  const hasHandGrading = useAssignmentHasHandGrading(assignment.class_id, assignment.id);
  const individualScores = row.original.individual_scores as IndividualScores | null | undefined;
  const hasIndividual = individualScores && Object.keys(individualScores).length > 0;
  const displayScore = getDisplayedTotalScore(row.original);
  // No student to reveal, so obfuscated mode hides it (the whole cell is a skeleton then).
  const provisional = showsProvisionalTotalBadge({
    displayedTotal: displayScore,
    review: row.original,
    hasHandGrading,
    isActive: row.original.activesubmissionid != null,
    isObfuscated,
    canShowGradeFor: false
  });
  if (isObfuscated) {
    return <Skeleton w="50px" h="1em" />;
  }
  const tooltipContent = hasIndividual
    ? Object.entries(individualScores!)
        .filter(([, s]) => s !== undefined)
        .map(([, s]) => `${s}`)
        .join(" | ")
    : "";
  return (
    <HStack gap={1}>
      <ScoreLink
        score={displayScore}
        private_profile_id={undefined}
        submission_id={row.original.activesubmissionid}
        course_id={course_id}
        assignment_id={assignment_id}
      />
      {provisional && <ProvisionalTotalBadge size="xs" />}
      {hasIndividual && tooltipContent !== "" && (
        <Tooltip content={<ReportBlock>{`Individual portion(s): ${tooltipContent}`}</ReportBlock>}>
          <Text fontSize="xs" color="fg.info" cursor="help">
            ⓘ
          </Text>
        </Tooltip>
      )}
    </HStack>
  );
}

function TotalScoreCellWithStudent({
  row,
  course_id,
  assignment_id,
  studentId
}: {
  row: { original: ActiveSubmissionsWithGradesForAssignment };
  course_id: string;
  assignment_id: string;
  studentId: string;
}) {
  const perStudentCombined = getPerStudentCombinedGradingTotal(row.original, studentId);
  const individualScores = row.original.individual_scores as IndividualScores | null | undefined;
  const hasIndividual = individualScores && Object.keys(individualScores).length > 0;
  const isObfuscated = useObfuscatedGradesMode();
  const canShowGradeFor = useCanShowGradeFor(studentId);
  const showTooltip = (perStudentCombined != null || hasIndividual) && (!isObfuscated || canShowGradeFor);

  const displayScore = getDisplayedTotalScore(row.original);
  const { assignment } = useAssignmentController();
  const hasHandGrading = useAssignmentHasHandGrading(assignment.class_id, assignment.id);
  const provisional = showsProvisionalTotalBadge({
    displayedTotal: displayScore,
    review: row.original,
    hasHandGrading,
    isActive: row.original.activesubmissionid != null,
    isObfuscated,
    canShowGradeFor
  });

  const tooltipContent =
    individualScores && individualScores[studentId] !== undefined
      ? `Individual portion: ${individualScores[studentId]}`
      : perStudentCombined != null
        ? `Full total (group + autograder + tweak + individual portions): ${perStudentCombined}`
        : individualScores
          ? Object.entries(individualScores)
              .filter(([, s]) => s !== undefined)
              .map(([, score]) => `${score}`)
              .join(" | ")
          : "";

  return (
    <HStack gap={1}>
      <ScoreLink
        score={displayScore}
        private_profile_id={studentId}
        submission_id={row.original.activesubmissionid}
        course_id={course_id}
        assignment_id={assignment_id}
      />
      {provisional && <ProvisionalTotalBadge size="xs" />}
      {showTooltip && (
        <Tooltip content={<ReportBlock>{tooltipContent}</ReportBlock>}>
          <Text fontSize="xs" color="fg.info" cursor="help">
            ⓘ
          </Text>
        </Tooltip>
      )}
    </HStack>
  );
}

/**
 * One student's Self Review cell. It reads the store itself, so a reload re-renders only the cells
 * whose status changed.
 */
function SelfReviewStatusCell({ store, studentId }: { store: SelfReviewStatusStore; studentId: string | null }) {
  const { loaded, error } = useSelfReviewMeta(store);
  const status = useSelfReviewStatus(store, studentId);
  if (!loaded) {
    return error ? (
      <Text color="fg.muted" title={`Could not load self-review status: ${error}`}>
        Unavailable
      </Text>
    ) : (
      <Skeleton w="60px" h="1em" data-testid="self-review-status-loading" />
    );
  }
  if (!status) {
    return (
      <Text color="fg.muted" title="No self-review assigned to this student">
        —
      </Text>
    );
  }
  return (
    <Badge colorPalette={selfReviewStatusColor(status)} data-testid="self-review-status">
      {status}
    </Badge>
  );
}

function TotalScoreCell({
  row,
  course_id,
  assignment_id
}: {
  row: { original: ActiveSubmissionsWithGradesForAssignment };
  course_id: string;
  assignment_id: string;
}) {
  const studentId = row.original.student_private_profile_id;
  if (!studentId) {
    return <TotalScoreCellUnknownStudent row={row} course_id={course_id} assignment_id={assignment_id} />;
  }
  return (
    <TotalScoreCellWithStudent row={row} course_id={course_id} assignment_id={assignment_id} studentId={studentId} />
  );
}
export default function AssignmentsTable({
  tableController: providedTableController,
  restrictRowIds,
  graderMaxScoreBySubmissionId
}: {
  tableController?: TableController<"submissions"> | null;
  /** When set, restrict the table to these view row ids (used by the rubric-report cohort filter). */
  restrictRowIds?: number[] | null;
  /** Optional per-submission `grader_results.max_score` lookup for in-app quizzes. */
  graderMaxScoreBySubmissionId?: ReadonlyMap<number, number | null>;
} = {}) {
  const errorRole = useStaffErrorRole();
  const { assignment_id, course_id } = useParams();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // #1010: releasing and unreleasing selected submissions follows release_grades.
  const canReleaseGrades = useCapability("release_grades");
  const { assignment } = useAssignmentController();
  const noAutograder = assignmentHasNoAutograder(assignment);
  const assignmentType = assignment?.assignment_type;
  const assignmentGroups = useAssignmentGroups();

  const { classRealTimeController } = useCourseController();
  const { timeZone } = useTimeZone();
  const supabase = useMemo(() => createClient(), []);
  // The bulk action running now, if any. The ref is the lock (set before the first await, so a
  // second click cannot start another); the state drives the disabled controls.
  const [bulkAction, setBulkAction] = useState<"released" | "unreleased" | null>(null);
  const bulkActionLock = useRef(false);
  const bulkActionRunning = bulkAction !== null;
  const [isReleaseIncompleteWarningOpen, setIsReleaseIncompleteWarningOpen] = useState(false);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});

  // Get sections and assignment data for default visibility logic
  const classSections = useClassSections();
  const hasGroups = useMemo(() => assignmentGroups.length > 0, [assignmentGroups]);
  const hasAnyGroupMentor = useMemo(
    () => assignmentGroups.some((g) => g.mentor_profile_id != null),
    [assignmentGroups]
  );
  const showGroupMentorColumn = hasGroups && hasAnyGroupMentor;
  // Code walks are released separately from the grading review (release_code_walk_reviews_for_assignment),
  // so an assignment with a code-walk rubric shows both release states. Without one the table is unchanged.
  const hasCodeWalk = Boolean(useRubric("code-walk"));

  // Column visibility state with dynamic defaults
  const [columnVisibility, setColumnVisibility] = useState(() => {
    return {
      groupname: false,
      commit_history: true,
      assignment_group_mentor_name: false,
      class_section_name: false,
      lab_section_name: false,
      late_due_date: false,
      created_at: false,
      gradername: true,
      checkername: false,
      grading_complete: false,
      self_review: true,
      placeholder: false
    };
  });

  // Self-review status per student (#1052). The column exists only while the assignment's
  // self-review setting is enabled, and the statuses load only while the column is shown. They
  // live in a store outside React: each cell subscribes to its own student, so a reload re-renders
  // only the cells whose status changed, and the table itself re-renders only while a Self Review
  // filter or sort needs re-running (see selfReviewVersion below).
  const selfReviewSettings = useSelfReviewSettings();
  const hasSelfReview = assignment?.self_review_rubric_id != null && selfReviewSettings?.enabled === true;
  const { store: selfReviewStore, retry: retrySelfReview } = useSelfReviewStatuses(
    Number(assignment_id),
    hasSelfReview && columnVisibility.self_review
  );
  const { loaded: selfReviewLoaded, error: selfReviewError } = useSelfReviewMeta(selfReviewStore);

  // Update column visibility when data loads
  useEffect(() => {
    if (classSections.length > 0 || assignment || hasGroups !== undefined) {
      const hasMultipleClassSections = classSections.length > 2;
      const hasLabScheduling = assignment?.minutes_due_after_lab !== null;

      setColumnVisibility((prev) => ({
        ...prev,
        groupname: hasGroups,
        assignment_group_mentor_name: showGroupMentorColumn,
        class_section_name: hasMultipleClassSections,
        lab_section_name: hasLabScheduling
      }));
    }
  }, [classSections.length, assignment, hasGroups, showGroupMentorColumn]);

  const columns = useMemo<ColumnDef<ActiveSubmissionsWithGradesForAssignment>[]>(
    () => [
      {
        // Hidden, filter-only column used to restrict the table to a rubric-report cohort.
        // Not in the header/body render allow-list, so it never displays.
        id: "cohort_membership",
        accessorFn: (row) => row.id,
        enableColumnFilter: true,
        filterFn: (row, _id, value) => {
          if (value == null) return true;
          return (value as number[]).includes(row.original.id);
        }
      },
      {
        id: "select",
        size: 44,
        header: ({ table }) => {
          const filteredRows = table.getFilteredRowModel().rows;
          const selectableRows = filteredRows.filter((r) => r.original.activesubmissionid != null);
          const selectedInView = selectableRows.filter((r) => r.getIsSelected()).length;
          const allSelected = selectableRows.length > 0 && selectedInView === selectableRows.length;
          const someSelected = selectedInView > 0 && !allSelected;
          return (
            <VStack align="stretch" gap={1} onClick={(e) => e.stopPropagation()}>
              <Checkbox
                aria-label="Select all rows matching current filters"
                checked={someSelected ? "indeterminate" : allSelected}
                disabled={selectableRows.length === 0 || bulkActionRunning}
                onCheckedChange={(details) => {
                  const checked = details.checked === true;
                  for (const r of selectableRows) {
                    r.toggleSelected(checked);
                  }
                }}
              />
              <HStack gap={1} flexWrap="wrap">
                <Button
                  size="2xs"
                  variant="plain"
                  disabled={selectableRows.length === 0 || bulkActionRunning}
                  onClick={() => {
                    for (const r of selectableRows) {
                      r.toggleSelected(true);
                    }
                  }}
                >
                  All in view
                </Button>
                <Button
                  size="2xs"
                  variant="plain"
                  disabled={bulkActionRunning}
                  onClick={() => table.resetRowSelection()}
                >
                  None
                </Button>
              </HStack>
            </VStack>
          );
        },
        cell: ({ row }) => {
          const canSelect = row.original.activesubmissionid != null;
          return (
            <Box onClick={(e) => e.stopPropagation()} py={2} px={1}>
              <Checkbox
                aria-label={canSelect ? "Select row for bulk actions" : "No submission to select"}
                checked={row.getIsSelected()}
                disabled={!canSelect || bulkActionRunning}
                onCheckedChange={(details) => row.toggleSelected(details.checked === true)}
              />
            </Box>
          );
        },
        enableSorting: false,
        enableColumnFilter: false
      },
      {
        id: "assignment_id",
        accessorKey: "assignment_id",
        header: "Assignment",
        filterFn: (row, id, filterValue) => {
          return String(row.original.assignment_id) === String(filterValue);
        }
      },
      {
        id: "name",
        accessorKey: "name",
        header: "Student",
        enableColumnFilter: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (!row.original.name) return false;
          return values.some((val) => row.original.name!.toLowerCase().includes(val.toLowerCase()));
        },
        cell: ({ row }) => {
          const uid = row.original.student_private_profile_id;
          if (!uid) {
            const sid = row.original.activesubmissionid;
            const label = row.original.name ?? "—";
            return (
              <HStack w="100%">
                {sid != null ? (
                  <Link href={`/course/${course_id}/assignments/${assignment_id}/submissions/${sid}`}>
                    <Text>{label}</Text>
                  </Link>
                ) : (
                  <Text>{label}</Text>
                )}
              </HStack>
            );
          }
          return (
            <StudentNameCell
              course_id={course_id as string}
              assignment_id={assignment_id as string}
              uid={uid}
              activeSubmissionId={row.original.activesubmissionid}
              assignmentGroupId={row.original.assignment_group_id ?? null}
            />
          );
        }
      },
      {
        id: "groupname",
        accessorKey: "groupname",
        header: "Group"
      },
      ...(showGroupMentorColumn
        ? ([
            {
              id: "assignment_group_mentor_name",
              accessorKey: "assignment_group_mentor_name",
              header: "Group mentor",
              enableColumnFilter: true,
              filterFn: (row, id, filterValue) => {
                if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
                const values = Array.isArray(filterValue) ? filterValue : [filterValue];
                if (!row.original.assignment_group_mentor_name) return values.includes("No mentor");
                return values.some((val) =>
                  row.original.assignment_group_mentor_name!.toLowerCase().includes(val.toLowerCase())
                );
              },
              cell: (props) => <Text>{(props.getValue() as string | null | undefined) ?? "—"}</Text>
            }
          ] satisfies ColumnDef<ActiveSubmissionsWithGradesForAssignment>[])
        : []),
      {
        id: "class_section_name",
        accessorKey: "class_section_name",
        header: "Class Section",
        enableColumnFilter: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (!row.original.class_section_name) return values.includes("Not assigned");
          return values.some((val) => row.original.class_section_name!.toLowerCase().includes(val.toLowerCase()));
        }
      },
      {
        id: "lab_section_name",
        accessorKey: "lab_section_name",
        header: "Lab Section",
        enableColumnFilter: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (!row.original.lab_section_name) return values.includes("Not assigned");
          return values.some((val) => row.original.lab_section_name!.toLowerCase() === val.toLowerCase());
        }
      },
      {
        id: "late_due_date",
        accessorKey: "late_due_date",
        header: "Late Due Date",
        cell: (props) => {
          if (props.getValue() === null) {
            return <Text></Text>;
          }

          // If late due date is the same as assignment due date, show empty cell
          const lateDueDate = props.getValue() as string;
          if (assignment?.due_date && lateDueDate === assignment.due_date) {
            return <Text></Text>;
          }

          return (
            <Text>
              <TimeZoneAwareDate date={lateDueDate} format="Pp" />
            </Text>
          );
        },
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (row.original.late_due_date === null) {
            return values.includes("No late due date");
          }

          // If late due date is the same as assignment due date, treat as "Same as due date"
          if (assignment?.due_date && row.original.late_due_date === assignment.due_date) {
            return values.includes("Same as due date");
          }

          const date = new TZDate(row.original.late_due_date, timeZone);
          const formattedDate = formatInTimeZone(date, timeZone, "MM/dd/yyyy, h:mm a zzz");
          return values.some((val) => formattedDate.toLowerCase().includes(val.toLowerCase()));
        }
      },

      {
        id: "autograder_score",
        accessorFn: (row) =>
          effectiveAutograderScore(row, { noAutograder, assignmentType, graderMaxScoreBySubmissionId }),
        header: "Autograder Score",
        enableColumnFilter: true,
        // Read directly from row.original rather than TanStack Table's cached getValue() so
        // async quiz max_score updates immediately refresh display, sorting, and filtering.
        sortingFn: (rowA, rowB) => {
          const a = effectiveAutograderScore(rowA.original, {
            noAutograder,
            assignmentType,
            graderMaxScoreBySubmissionId
          });
          const b = effectiveAutograderScore(rowB.original, {
            noAutograder,
            assignmentType,
            graderMaxScoreBySubmissionId
          });
          if (a === b) return 0;
          if (a === null) return 1;
          if (b === null) return -1;
          return a - b;
        },
        cell: (props) => {
          const score = effectiveAutograderScore(props.row.original, {
            noAutograder,
            assignmentType,
            graderMaxScoreBySubmissionId
          });
          // No-autograder assignments (without a historical Actions run or objective quiz autograde)
          // and "Grade anyway" manual placeholders have no autograder result (#1057).
          if (score === null && (noAutograder || props.row.original.is_placeholder)) {
            return <Text color="fg.muted">N/A</Text>;
          }
          return (
            <ScoreLink
              score={score}
              private_profile_id={props.row.original.student_private_profile_id}
              submission_id={props.row.original.activesubmissionid}
              course_id={course_id as string}
              assignment_id={assignment_id as string}
            />
          );
        },
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const score = effectiveAutograderScore(row.original, {
            noAutograder,
            assignmentType,
            graderMaxScoreBySubmissionId
          });
          if (score === null || score === undefined) return values.includes("No score");
          return values.includes(score.toString());
        }
      },
      {
        id: "total_score",
        accessorFn: (row) => getDisplayedTotalScore(row),
        header: "Total Score",
        enableColumnFilter: true,
        cell: (props) => (
          <TotalScoreCell row={props.row} course_id={course_id as string} assignment_id={assignment_id as string} />
        ),
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const score = getDisplayedTotalScore(row.original);
          if (score === null || score === undefined) return values.includes("No score");
          return values.includes(score.toString());
        }
      },
      // {
      //   id: "tweak",
      //   accessorKey: "tweak",
      //   header: "Total Score Tweak"
      // },
      {
        id: "created_at",
        accessorKey: "created_at",
        header: "Submission Date",
        cell: (props) => {
          if (props.getValue() === null) {
            return <Text></Text>;
          }
          if (props.row.original.activesubmissionid) {
            return (
              <Link
                prefetch={false}
                href={`/course/${course_id}/assignments/${assignment_id}/submissions/${props.row.original.activesubmissionid}`}
              >
                <TimeZoneAwareDate date={props.getValue() as string} format="compact" />
              </Link>
            );
          }
          return (
            <Text>
              <TimeZoneAwareDate date={props.getValue() as string} format="compact" />
            </Text>
          );
        },
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (!row.original.created_at) return values.includes("No submission");
          const date = new TZDate(row.original.created_at, timeZone);
          const formatted = formatInTimeZone(date, timeZone, "MM/dd/yyyy, h:mm a zzz");
          return values.some((val) => formatted.toLowerCase().includes(val.toLowerCase()));
        }
      },
      {
        id: "gradername",
        accessorKey: "gradername",
        header: "Grader",
        enableColumnFilter: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (!row.original.gradername) return values.includes("Not Graded");
          return values.some((val) => row.original.gradername!.toLowerCase().includes(val.toLowerCase()));
        }
      },
      {
        id: "checkername",
        accessorKey: "checkername",
        header: "Checker",
        enableColumnFilter: true,
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          if (!row.original.checkername) return values.includes("Not assigned");
          return values.some((val) => row.original.checkername!.toLowerCase().includes(val.toLowerCase()));
        }
      },
      {
        id: "grading_complete",
        accessorKey: "completed_at",
        header: "Grading Complete",
        enableColumnFilter: true,
        cell: (props) => {
          return props.getValue() ? <Icon as={FaCheck} /> : <Icon as={FaTimes} />;
        },
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const isComplete = row.original.completed_at !== null;
          const status = isComplete ? "Complete" : "Incomplete";
          return values.includes(status);
        }
      },
      ...(hasSelfReview
        ? ([
            {
              // One row per student, and every student has their own self-review assignment, so a
              // group member shows their own status (completing the group's shared self-review
              // completes every member's).
              // Sorting and filtering read the store directly rather than TanStack's cached
              // getValue(), which would keep the value from before the last reload. The column
              // definition itself never changes when statuses do.
              id: "self_review",
              accessorFn: (row) => selfReviewStore.labelFor(row.student_private_profile_id),
              header: "Self Review",
              enableColumnFilter: true,
              sortingFn: (rowA, rowB) =>
                selfReviewStore
                  .labelFor(rowA.original.student_private_profile_id)
                  .localeCompare(selfReviewStore.labelFor(rowB.original.student_private_profile_id)),
              cell: (props) => (
                <SelfReviewStatusCell
                  store={selfReviewStore}
                  studentId={props.row.original.student_private_profile_id}
                />
              ),
              filterFn: (row, id, filterValue) => {
                if (!selfReviewStore.getMeta().loaded) return true;
                if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
                const values = Array.isArray(filterValue) ? filterValue : [filterValue];
                return values.includes(selfReviewStore.labelFor(row.original.student_private_profile_id));
              }
            }
          ] satisfies ColumnDef<ActiveSubmissionsWithGradesForAssignment>[])
        : []),
      {
        id: "released",
        accessorKey: "released",
        header: hasCodeWalk ? "Grading released" : "Released",
        enableColumnFilter: true,
        cell: (props) => {
          return props.getValue() ? <Icon as={FaCheck} /> : <Icon as={FaTimes} />;
        },
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const isReleased = row.original.released;
          const status = isReleased ? "Released" : "Not Released";
          return values.includes(status);
        }
      },
      ...(hasCodeWalk
        ? ([
            {
              id: "code_walk_released",
              accessorKey: "code_walk_released",
              header: "Code walk released",
              enableColumnFilter: true,
              cell: (props) => {
                const { code_walk_review_count, code_walk_completed, code_walk_released } = props.row.original;
                if (!code_walk_review_count) {
                  return (
                    <Text color="fg.muted" title="No code walk review for this submission">
                      —
                    </Text>
                  );
                }
                if (code_walk_released) return <Icon as={FaCheck} aria-label="Released" />;
                if (!code_walk_completed) {
                  return (
                    <Text color="fg.muted" title="Code walk not complete; Release code walks skips it">
                      Incomplete
                    </Text>
                  );
                }
                return <Icon as={FaTimes} aria-label="Not released" />;
              },
              filterFn: (row, id, filterValue) => {
                if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
                const values = Array.isArray(filterValue) ? filterValue : [filterValue];
                const status = row.original.code_walk_released ? "Released" : "Not Released";
                return values.includes(status);
              }
            }
          ] satisfies ColumnDef<ActiveSubmissionsWithGradesForAssignment>[])
        : []),
      {
        id: "placeholder",
        accessorKey: "is_placeholder",
        header: "Placeholder",
        enableColumnFilter: true,
        cell: (props) =>
          props.row.original.is_placeholder ? (
            <Badge
              colorPalette="orange"
              cursor="help"
              title="Placeholder submission created for grading — no student-submitted work."
            >
              Yes
            </Badge>
          ) : (
            <Text color="fg.muted">No</Text>
          ),
        filterFn: (row, id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const status = row.original.is_placeholder ? "Yes" : "No";
          return values.includes(status);
        }
      }
    ],
    [
      timeZone,
      course_id,
      assignment_id,
      assignment,
      noAutograder,
      assignmentType,
      graderMaxScoreBySubmissionId,
      showGroupMentorColumn,
      hasCodeWalk,
      hasSelfReview,
      selfReviewStore,
      // Selection controls are disabled while a bulk action runs; this rebuilds the columns
      // once when it starts and once when it ends.
      bulkActionRunning
    ]
  );

  const [internalTableController, setInternalTableController] = useState<TableController<"submissions"> | null>(null);

  // Use provided tableController if available, otherwise create our own
  const tableController = providedTableController ?? internalTableController;

  useEffect(() => {
    // Only create internal tableController if one wasn't provided
    if (providedTableController) {
      return;
    }

    Sentry.addBreadcrumb({
      category: "tableController",
      message: "Creating TableController for submissions_with_grades_for_assignment_nice",
      level: "info"
    });

    const query = supabase
      .from("submissions_with_grades_for_assignment_nice")
      .select("*")
      .eq("assignment_id", Number(assignment_id));

    const tc = new TableController({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: query as any,
      client: supabase,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      table: "submissions_with_grades_for_assignment_nice" as any
    });

    setInternalTableController(tc);

    return () => {
      tc.close();
    };
  }, [supabase, assignment_id, classRealTimeController, providedTableController]);

  // The table rows come from the table controller, but the autograder max scores and the
  // self-review statuses load on their own; a change in either must re-run filters and sorting.
  // Self-review changes count only while a Self Review filter or sort is on (set from the table
  // state below); otherwise the changed cells update themselves and the table does not re-render.
  const [selfReviewOrdersRows, setSelfReviewOrdersRows] = useState(false);
  const selfReviewVersion = useSelfReviewVersion(selfReviewStore, selfReviewOrdersRows);
  const tableDataRevision = useMemo(
    () => ({ graderMaxScoreBySubmissionId, selfReviewVersion }),
    [graderMaxScoreBySubmissionId, selfReviewVersion]
  );

  const {
    getHeaderGroups,
    getRowModel,
    getFilteredRowModel,
    getCoreRowModel,
    getState,
    getRowCount,
    setPageIndex,
    getCanPreviousPage,
    getPageCount,
    getCanNextPage,
    nextPage,
    previousPage,
    setPageSize,
    setColumnFilters,
    setSorting,
    isLoading,
    resetRowSelection
  } = useTableControllerTable({
    columns,
    //TODO: Longer term, we should fix to make this work with views!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tableController: tableController as any,
    getRowId: (row) => String((row as ActiveSubmissionsWithGradesForAssignment).id),
    enableRowSelection: (row) => row.original.activesubmissionid != null,
    rowSelection,
    onRowSelectionChange: setRowSelection,
    // A new revision makes TanStack recompute filtered and sorted rows when either async source
    // changes without the table rows changing.
    dataRevision: tableDataRevision,
    initialState: {
      columnFilters: [{ id: "assignment_id", value: assignment_id as string }],
      pagination: {
        pageIndex: 0,
        pageSize: 1000
      },
      sorting: [{ id: "name", desc: false }]
    }
  });

  // The dashboard view emits one row per group member, so a single group
  // submission appears as multiple selected rows that share one
  // activesubmissionid. Dedupe by submission id so the counts, labels, and
  // success toast reflect distinct submissions rather than group members.
  const selectedSubmissionIds = Array.from(
    new Set(
      getFilteredRowModel()
        .rows.filter((row) => row.getIsSelected() && row.original.activesubmissionid != null)
        .map((row) => row.original.activesubmissionid as number)
    )
  );
  const selectedIncompleteCount = new Set(
    getFilteredRowModel()
      .rows.filter(
        (row) => row.getIsSelected() && row.original.activesubmissionid != null && row.original.completed_at == null
      )
      .map((row) => row.original.activesubmissionid as number)
  ).size;

  const selectedCount = selectedSubmissionIds.length;

  const selfReviewFilter = getState().columnFilters.find((filter) => filter.id === "self_review");
  const selfReviewFilterValues: string[] =
    selfReviewFilter == null || selfReviewFilter.value == null
      ? []
      : Array.isArray(selfReviewFilter.value)
        ? (selfReviewFilter.value as string[])
        : [String(selfReviewFilter.value)];
  const selfReviewFilterActive = selfReviewFilterValues.length > 0;
  const selfReviewSortActive = getState().sorting.some((sort) => sort.id === "self_review");
  useEffect(() => {
    setSelfReviewOrdersRows(selfReviewFilterActive || selfReviewSortActive);
  }, [selfReviewFilterActive, selfReviewSortActive]);

  // What a bulk action acts on, fixed when Release or Unrelease is clicked. Later changes to the
  // selection or the filters, or a poll that moves rows, do not change an action already started.
  type BulkSnapshot = {
    submissionIds: number[];
    selectedCount: number;
    incompleteCount: number;
    selfReviewFilterValues: string[] | null;
    selectedRows: SelectedBulkRow[];
  };
  const captureBulkSnapshot = (): BulkSnapshot => {
    const rows = getFilteredRowModel().rows.filter(
      (row) => row.getIsSelected() && row.original.activesubmissionid != null
    );
    return {
      submissionIds: [...selectedSubmissionIds],
      selectedCount,
      incompleteCount: selectedIncompleteCount,
      selfReviewFilterValues: selfReviewFilterActive ? [...selfReviewFilterValues] : null,
      selectedRows: rows.map((row) => ({
        submissionId: row.original.activesubmissionid as number,
        studentProfileId: row.original.student_private_profile_id,
        name: row.original.name
      }))
    };
  };
  const [pendingReleaseSnapshot, setPendingReleaseSnapshot] = useState<BulkSnapshot | null>(null);
  // The dialog explains the selection it was opened for, which a poll can no longer change.
  const dialogIncompleteCount = pendingReleaseSnapshot?.incompleteCount ?? selectedIncompleteCount;

  // Release or unrelease the snapshot's submissions. With a Self Review filter on, the database
  // checks every member of each submission (group partners included) against the filter and acts
  // only if all match, in the same transaction as the release; otherwise nothing changes and the
  // toast names who did not match. A refused release leaves the filter as it is: clearing it
  // would silently widen the next click to every student. Without the filter, the existing RPCs
  // run as before. runBulkReleaseCall keeps the RPC's outcome apart from the table refresh, so a
  // committed release is never reported as "nothing was released".
  const runBulkAction = async (action: "released" | "unreleased", snapshot: BulkSnapshot) => {
    if (bulkActionLock.current) return;
    bulkActionLock.current = true;
    setBulkAction(action);
    const verb = action === "released" ? "release" : "unrelease";
    const filterValues = snapshot.selfReviewFilterValues;
    try {
      const outcome = await runBulkReleaseCall({
        filtered: filterValues !== null,
        call: () =>
          filterValues !== null
            ? supabase.rpc(
                action === "released"
                  ? "release_grading_reviews_if_self_review_matches"
                  : "unrelease_grading_reviews_if_self_review_matches",
                {
                  p_assignment_id: Number(assignment_id),
                  p_submission_ids: snapshot.submissionIds,
                  p_allowed_statuses: filterValues
                }
              )
            : supabase.rpc(
                action === "released"
                  ? "release_grading_reviews_for_submissions"
                  : "unrelease_grading_reviews_for_submissions",
                { p_assignment_id: Number(assignment_id), p_submission_ids: snapshot.submissionIds }
              ),
        refresh: () => tableController?.refetchAll()
      });

      switch (outcome.kind) {
        case "done": {
          resetRowSelection();
          // Report what the RPC actually changed. It touches only each submission's grading
          // review (never the self-review or meta-grading rounds) and filters on `s.is_active` and
          // on the review not already being in the target state, so selecting 40 can change 12.
          const message = describeBulkReleaseResult({
            affected: outcome.affected,
            selectedCount: snapshot.selectedCount,
            action
          });
          toaster[message.status]({ title: message.title, description: message.description });
          if (outcome.refreshError !== undefined) {
            // eslint-disable-next-line no-console
            console.error(`Table refresh after bulk ${action} failed:`, outcome.refreshError);
            toaster.warning({
              title: "The table did not refresh",
              description: `The ${verb} was saved. Reload the page to see the current state.`
            });
          }
          break;
        }
        case "refused": {
          // Show current statuses, so rows that changed since the last poll move now.
          void selfReviewStore.load();
          const nameById = new Map<string, string | null>();
          for (const row of getCoreRowModel().rows) {
            if (row.original.student_private_profile_id) {
              nameById.set(row.original.student_private_profile_id, row.original.name);
            }
          }
          const message = describeSelfReviewMismatches({
            mismatches: outcome.mismatches,
            selectedRows: snapshot.selectedRows,
            nameFor: (studentProfileId) => nameById.get(studentProfileId),
            action
          });
          toaster.warning({ title: message.title, description: message.description });
          break;
        }
        case "rejected":
          // eslint-disable-next-line no-console
          console.error(`Bulk ${action} refused by the database:`, outcome.error);
          toaster.error({
            title: `Nothing was ${action}`,
            description: getUserFacingErrorMessage(outcome.error, { role: errorRole })
          });
          break;
        case "unknown":
          // eslint-disable-next-line no-console
          console.error(`Bulk ${action} gave no readable answer:`, outcome.error);
          toaster.error({
            title: `Could not confirm the ${verb}`,
            description:
              "No readable answer came back, so the grades may or may not have changed. Reload the page and check them before trying again."
          });
          break;
      }
    } finally {
      bulkActionLock.current = false;
      setBulkAction(null);
    }
  };

  const columnFiltersKey = JSON.stringify(getState().columnFilters);
  useEffect(() => {
    setRowSelection({});
  }, [columnFiltersKey]);

  // Apply / clear the rubric-report cohort restriction as a column filter.
  useEffect(() => {
    setColumnFilters((prev) => {
      const others = prev.filter((f) => f.id !== "cohort_membership");
      return restrictRowIds == null ? others : [...others, { id: "cohort_membership", value: restrictRowIds }];
    });
  }, [restrictRowIds, setColumnFilters]);

  // A `?grading_complete=complete|incomplete` query param is a one-shot deep link
  // (used by the release-incomplete warning dialogs) that filters the table to the
  // matching rows. Apply it once and reveal the otherwise-hidden column so the
  // filter is visible and clearable, then strip the param from the URL so it does
  // not stick (the user could not clear the filter while the param lingered) and
  // does not re-apply on later navigations.
  useEffect(() => {
    const gradingCompleteParam = searchParams.get("grading_complete");
    if (!gradingCompleteParam) return;
    const normalized = gradingCompleteParam.trim().toLowerCase();
    const filterValue = normalized === "complete" ? "Complete" : normalized === "incomplete" ? "Incomplete" : null;
    if (filterValue) {
      setColumnVisibility((prev) => ({ ...prev, grading_complete: true }));
      setColumnFilters((prev) => {
        const others = prev.filter((f) => f.id !== "grading_complete");
        return [...others, { id: "grading_complete", value: [filterValue] }];
      });
    }
    const params = new URLSearchParams(searchParams.toString());
    params.delete("grading_complete");
    const queryString = params.toString();
    router.replace(`${pathname}${queryString ? `?${queryString}` : ""}`, { scroll: false });
  }, [searchParams, setColumnFilters, setColumnVisibility, router, pathname]);

  // A hidden Self Review column stops refreshing its statuses, so a filter or sort left on it
  // would keep choosing rows, including the rows a bulk release covers, from stale statuses with
  // no control on screen. Drop both while the column is hidden or absent.
  useClearHiddenColumnState(hasSelfReview && columnVisibility.self_review ? [] : ["self_review"], {
    setColumnFilters,
    setSorting
  });

  const toggleColumnVisibility = (columnId: keyof typeof columnVisibility) => {
    // Hiding any optional column drops its filter and sort too: a hidden column must not decide
    // which rows the table, and its bulk actions, cover.
    if (columnVisibility[columnId]) {
      setColumnFilters((prev) => prev.filter((filter) => filter.id !== columnId));
      setSorting((prev) => prev.filter((sort) => sort.id !== columnId));
    }
    setColumnVisibility((prev) => ({
      ...prev,
      [columnId]: !prev[columnId]
    }));
  };

  return (
    <VStack w="100%">
      <VStack paddingBottom="55px" w="100%" gap={0}>
        {canReleaseGrades &&
          (selectedCount === 0 ? (
            <Box w="100%" mb={2}>
              <Text fontSize="sm" color="fg.muted">
                Select submissions below to release or unrelease their grading.
              </Text>
            </Box>
          ) : (
            <HStack alignItems="center" gap={2} w="100%" mb={2}>
              <Text fontSize="sm" fontWeight="medium" whiteSpace="nowrap">
                {selectedCount} selected
              </Text>
              <Button
                colorPalette="green"
                variant="subtle"
                loading={bulkAction === "released"}
                disabled={bulkActionRunning || selectedCount === 0}
                onClick={async () => {
                  const snapshot = captureBulkSnapshot();
                  if (snapshot.incompleteCount > 0) {
                    setPendingReleaseSnapshot(snapshot);
                    setIsReleaseIncompleteWarningOpen(true);
                    return;
                  }
                  await runBulkAction("released", snapshot);
                }}
              >
                {selectedCount === 0
                  ? "Release selected grading reviews"
                  : `Release ${selectedCount} selected submission${selectedCount === 1 ? "" : "s"}`}
              </Button>
              <Button
                variant="ghost"
                colorPalette="red"
                loading={bulkAction === "unreleased"}
                disabled={bulkActionRunning || selectedCount === 0}
                onClick={async () => {
                  await runBulkAction("unreleased", captureBulkSnapshot());
                }}
              >
                {selectedCount === 0
                  ? "Unrelease selected grading reviews"
                  : `Unrelease ${selectedCount} selected submission${selectedCount === 1 ? "" : "s"}`}
              </Button>
            </HStack>
          ))}
        <DialogRoot
          open={isReleaseIncompleteWarningOpen}
          onOpenChange={(e) => {
            // Stays open while the release it started is running.
            if (!e.open && bulkActionRunning) return;
            setIsReleaseIncompleteWarningOpen(e.open);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Some selected reviews are incomplete</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <Text>
                {dialogIncompleteCount} selected grading review{dialogIncompleteCount === 1 ? "" : "s"}{" "}
                {dialogIncompleteCount === 1 ? "is" : "are"} incomplete. Releasing now will publish those grades anyway.
              </Text>
            </DialogBody>
            <DialogFooter flexDirection={{ base: "column", md: "row" }} alignItems="stretch">
              <DialogActionTrigger asChild>
                <Button variant="ghost" w={{ base: "100%", md: "auto" }} disabled={bulkActionRunning}>
                  Cancel
                </Button>
              </DialogActionTrigger>
              <Button
                variant="outline"
                w={{ base: "100%", md: "auto" }}
                whiteSpace="normal"
                h="auto"
                disabled={bulkActionRunning}
                onClick={() => {
                  setIsReleaseIncompleteWarningOpen(false);
                  router.push(`/course/${course_id}/manage/assignments/${assignment_id}?grading_complete=incomplete`, {
                    scroll: false
                  });
                }}
              >
                Review
              </Button>
              <Button
                colorPalette="green"
                w={{ base: "100%", md: "auto" }}
                loading={bulkAction === "released"}
                disabled={bulkActionRunning || pendingReleaseSnapshot === null}
                onClick={async () => {
                  // The selection the dialog was opened for. The database checks the Self Review
                  // filter now, at release time.
                  if (pendingReleaseSnapshot === null) return;
                  await runBulkAction("released", pendingReleaseSnapshot);
                  setPendingReleaseSnapshot(null);
                  setIsReleaseIncompleteWarningOpen(false);
                }}
              >
                Continue anyway
              </Button>
            </DialogFooter>
          </DialogContent>
        </DialogRoot>
        {/* Column Visibility Controls */}
        <Box w="100%" p={4} bg="bg.subtle" borderRadius="md" mb={0}>
          <Text fontSize="sm" fontWeight="medium" mb={3}>
            Toggle Column Visibility:
          </Text>
          <HStack wrap="wrap" gap={4}>
            <Checkbox checked={columnVisibility.groupname} onCheckedChange={() => toggleColumnVisibility("groupname")}>
              Group
            </Checkbox>
            {showGroupMentorColumn && (
              <Checkbox
                checked={columnVisibility.assignment_group_mentor_name}
                onCheckedChange={() => toggleColumnVisibility("assignment_group_mentor_name")}
              >
                Group mentor
              </Checkbox>
            )}
            <Checkbox
              checked={columnVisibility.class_section_name}
              onCheckedChange={() => toggleColumnVisibility("class_section_name")}
            >
              Class Section
            </Checkbox>
            <Checkbox
              checked={columnVisibility.lab_section_name}
              onCheckedChange={() => toggleColumnVisibility("lab_section_name")}
            >
              Lab Section
            </Checkbox>
            <Checkbox
              checked={columnVisibility.late_due_date}
              onCheckedChange={() => toggleColumnVisibility("late_due_date")}
            >
              Late Due Date
            </Checkbox>
            <Checkbox
              checked={columnVisibility.created_at}
              onCheckedChange={() => toggleColumnVisibility("created_at")}
            >
              Submission Date
            </Checkbox>
            <Checkbox
              checked={columnVisibility.gradername}
              onCheckedChange={() => toggleColumnVisibility("gradername")}
            >
              Grader
            </Checkbox>
            <Checkbox
              checked={columnVisibility.checkername}
              onCheckedChange={() => toggleColumnVisibility("checkername")}
            >
              Checker
            </Checkbox>
            <Checkbox
              checked={columnVisibility.grading_complete}
              onCheckedChange={() => toggleColumnVisibility("grading_complete")}
            >
              Grading Complete
            </Checkbox>
            {hasSelfReview && (
              <Checkbox
                checked={columnVisibility.self_review}
                // Hiding the column clears its filter; not while an action that used it is running.
                disabled={bulkActionRunning}
                onCheckedChange={() => toggleColumnVisibility("self_review")}
              >
                Self Review
              </Checkbox>
            )}
            <Checkbox
              checked={columnVisibility.placeholder}
              onCheckedChange={() => toggleColumnVisibility("placeholder")}
            >
              Placeholder
            </Checkbox>
          </HStack>
        </Box>
        <Box overflowX="auto" maxW="100vw" maxH="100vh" overflowY="auto" w="100%">
          <Table.Root minW="0" w="100%">
            <Table.Header>
              {getHeaderGroups().map((headerGroup) => (
                <Table.Row key={headerGroup.id}>
                  {headerGroup.headers
                    .filter(
                      (h) =>
                        h.id !== "assignment_id" &&
                        (h.id === "select" ||
                          h.id === "name" ||
                          h.id === "autograder_score" ||
                          h.id === "total_score" ||
                          h.id === "released" ||
                          h.id === "code_walk_released" ||
                          h.id === "commit_history" ||
                          (h.id === "assignment_group_mentor_name" &&
                            showGroupMentorColumn &&
                            columnVisibility.assignment_group_mentor_name) ||
                          columnVisibility[h.id as keyof typeof columnVisibility])
                    )
                    .map((header, colIdx) => (
                      <Table.ColumnHeader
                        key={header.id}
                        bg="bg.muted"
                        style={{
                          position: "sticky",
                          top: 0,
                          left: colIdx === 0 ? 0 : undefined,
                          zIndex: colIdx === 0 ? 21 : 20,
                          minWidth: colIdx === 0 ? 72 : colIdx === 1 ? 180 : undefined,
                          width: colIdx === 0 ? 72 : colIdx === 1 ? 180 : undefined
                        }}
                      >
                        {header.isPlaceholder ? null : (
                          <>
                            {header.id === "select" ? (
                              flexRender(header.column.columnDef.header, header.getContext())
                            ) : (
                              <Text onClick={header.column.getToggleSortingHandler()}>
                                {flexRender(header.column.columnDef.header, header.getContext())}
                                {{
                                  asc: (
                                    <Icon size="md">
                                      <FaSortUp />
                                    </Icon>
                                  ),
                                  desc: (
                                    <Icon size="md">
                                      <FaSortDown />
                                    </Icon>
                                  )
                                }[header.column.getIsSorted() as string] ?? (
                                  <Icon size="md">
                                    <FaSort />
                                  </Icon>
                                )}
                              </Text>
                            )}
                            {header.id === "name" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={Array.from(
                                  getCoreRowModel()
                                    .rows.reduce((map, row) => {
                                      const name = row.original.name;
                                      if (name && !map.has(name)) {
                                        map.set(name, name);
                                      }
                                      return map;
                                    }, new Map())
                                    .values()
                                ).map((name) => ({ label: name, value: name }))}
                                placeholder="Filter by name..."
                              />
                            )}
                            {header.id === "class_section_name" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getCoreRowModel()
                                      .rows.reduce((map, row) => {
                                        const sectionName = row.original.class_section_name;
                                        if (sectionName && !map.has(sectionName)) {
                                          map.set(sectionName, sectionName);
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((name) => ({ label: name, value: name })),
                                  { label: "Not assigned", value: "Not assigned" }
                                ]}
                                placeholder="Filter by class section..."
                              />
                            )}
                            {header.id === "lab_section_name" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getCoreRowModel()
                                      .rows.reduce((map, row) => {
                                        const sectionName = row.original.lab_section_name;
                                        if (sectionName && !map.has(sectionName)) {
                                          map.set(sectionName, sectionName);
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((name) => ({ label: name, value: name })),
                                  { label: "Not assigned", value: "Not assigned" }
                                ]}
                                placeholder="Filter by lab section..."
                              />
                            )}
                            {header.id === "assignment_group_mentor_name" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getCoreRowModel()
                                      .rows.reduce((map, row) => {
                                        const mentorName = row.original.assignment_group_mentor_name;
                                        if (mentorName && !map.has(mentorName)) {
                                          map.set(mentorName, mentorName);
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((name) => ({ label: name, value: name })),
                                  { label: "No mentor", value: "No mentor" }
                                ]}
                                placeholder="Filter by group mentor..."
                              />
                            )}
                            {header.id === "gradername" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getCoreRowModel()
                                      .rows.reduce((map, row) => {
                                        const graderName = row.original.gradername;
                                        if (graderName && !map.has(graderName)) {
                                          map.set(graderName, graderName);
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((name) => ({ label: name, value: name })),
                                  { label: "Not Graded", value: "Not Graded" }
                                ]}
                                placeholder="Filter by grader..."
                              />
                            )}
                            {header.id === "checkername" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getCoreRowModel()
                                      .rows.reduce((map, row) => {
                                        const checkerName = row.original.checkername;
                                        if (checkerName && !map.has(checkerName)) {
                                          map.set(checkerName, checkerName);
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((name) => ({ label: name, value: name })),
                                  { label: "Not assigned", value: "Not assigned" }
                                ]}
                                placeholder="Filter by checker..."
                              />
                            )}
                            {header.id === "grading_complete" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  { label: "Complete", value: "Complete" },
                                  { label: "Incomplete", value: "Incomplete" }
                                ]}
                                placeholder="Filter by grading complete..."
                              />
                            )}
                            {header.id === "self_review" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={SELF_REVIEW_STATUS_OPTIONS.map((status) => ({ label: status, value: status }))}
                                isDisabled={!selfReviewLoaded || bulkActionRunning}
                                placeholder={selfReviewLoaded ? "Filter by self review..." : "Loading self reviews..."}
                              />
                            )}
                            {header.id === "self_review" && selfReviewError && (
                              <HStack gap={1} mt={1} data-testid="self-review-status-error">
                                <Text fontSize="xs" color="fg.error">
                                  {selfReviewLoaded ? "Out of date" : "Could not load"}
                                </Text>
                                <Button size="2xs" variant="outline" onClick={retrySelfReview}>
                                  Retry
                                </Button>
                              </HStack>
                            )}
                            {header.id === "released" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  { label: "Released", value: "Released" },
                                  { label: "Not Released", value: "Not Released" }
                                ]}
                                placeholder="Filter by release status..."
                              />
                            )}
                            {header.id === "code_walk_released" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  { label: "Released", value: "Released" },
                                  { label: "Not Released", value: "Not Released" }
                                ]}
                                placeholder="Filter by code walk release..."
                              />
                            )}
                            {header.id === "placeholder" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  { label: "Yes", value: "Yes" },
                                  { label: "No", value: "No" }
                                ]}
                                placeholder="Filter by placeholder..."
                              />
                            )}
                            {header.id === "created_at" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getRowModel()
                                      .rows.reduce((map, row) => {
                                        if (row.original.created_at) {
                                          const date = new TZDate(row.original.created_at, timeZone);
                                          const dateStr = formatInTimeZone(date, timeZone, "MM/dd/yyyy");
                                          if (!map.has(dateStr)) {
                                            map.set(dateStr, dateStr);
                                          }
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((date) => ({ label: date, value: date })),
                                  { label: "No submission", value: "No submission" }
                                ]}
                                placeholder="Filter by submission date..."
                              />
                            )}
                            {header.id === "late_due_date" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getRowModel()
                                      .rows.reduce((map, row) => {
                                        if (row.original.late_due_date) {
                                          // Check if late due date is same as assignment due date
                                          if (
                                            assignment?.due_date &&
                                            row.original.late_due_date === assignment.due_date
                                          ) {
                                            map.set("Same as due date", "Same as due date");
                                          } else {
                                            const date = new TZDate(row.original.late_due_date, timeZone);
                                            const dateStr = formatInTimeZone(date, timeZone, "MM/dd/yyyy, h:mm a zzz");
                                            if (!map.has(dateStr)) {
                                              map.set(dateStr, dateStr);
                                            }
                                          }
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  ).map((date) => ({ label: date, value: date })),
                                  { label: "No late due date", value: "No late due date" }
                                ]}
                                placeholder="Filter by late due date..."
                              />
                            )}
                            {header.id === "autograder_score" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getRowModel()
                                      .rows.reduce((map, row) => {
                                        const score = effectiveAutograderScore(row.original, {
                                          noAutograder,
                                          assignmentType,
                                          graderMaxScoreBySubmissionId
                                        });
                                        if (score !== null && score !== undefined) {
                                          const scoreStr = score.toString();
                                          if (!map.has(scoreStr)) {
                                            map.set(scoreStr, scoreStr);
                                          }
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  )
                                    .sort((a, b) => parseFloat(a) - parseFloat(b))
                                    .map((score) => ({ label: score, value: score })),
                                  { label: "No score", value: "No score" }
                                ]}
                                placeholder="Filter by autograder score..."
                              />
                            )}
                            {header.id === "total_score" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  ...Array.from(
                                    getRowModel()
                                      .rows.reduce((map, row) => {
                                        const score = getDisplayedTotalScore(row.original);
                                        if (score !== null && score !== undefined) {
                                          const scoreStr = score.toString();
                                          if (!map.has(scoreStr)) {
                                            map.set(scoreStr, scoreStr);
                                          }
                                        }
                                        return map;
                                      }, new Map())
                                      .values()
                                  )
                                    .sort((a, b) => parseFloat(a) - parseFloat(b))
                                    .map((score) => ({ label: score, value: score })),
                                  { label: "No score", value: "No score" }
                                ]}
                                placeholder="Filter by total score..."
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
              {isLoading && (
                <Table.Row>
                  <Table.Cell
                    colSpan={getHeaderGroups()
                      .map(
                        (h) =>
                          h.headers.filter(
                            (header) =>
                              header.id !== "assignment_id" &&
                              (header.id === "select" ||
                                header.id === "name" ||
                                header.id === "autograder_score" ||
                                header.id === "total_score" ||
                                header.id === "released" ||
                                header.id === "code_walk_released" ||
                                header.id === "commit_history" ||
                                (header.id === "assignment_group_mentor_name" &&
                                  showGroupMentorColumn &&
                                  columnVisibility.assignment_group_mentor_name) ||
                                columnVisibility[header.id as keyof typeof columnVisibility])
                          ).length
                      )
                      .reduce((a, b) => a + b, 0)}
                    bg="bg.subtle"
                  >
                    <VStack w="100%" alignItems="center" justifyContent="center" h="100%" p={12}>
                      <Spinner size="lg" />
                      <Text>Loading...</Text>
                    </VStack>
                  </Table.Cell>
                </Table.Row>
              )}
              {getRowModel()
                .rows //.filter(row => row.getValue("profiles.name") !== undefined)
                .map((row, idx) => {
                  const linkToSubmission = (linkContent: string) => {
                    if (row.original.activesubmissionid) {
                      return (
                        <Link
                          prefetch={false}
                          href={`/course/${course_id}/assignments/${assignment_id}/submissions/${row.original.activesubmissionid}`}
                        >
                          {linkContent}
                        </Link>
                      );
                    }
                    return linkContent;
                  };
                  const handleRowClick = () => {
                    if (row.original.activesubmissionid) {
                      router.push(
                        `/course/${course_id}/assignments/${assignment_id}/submissions/${row.original.activesubmissionid}`
                      );
                    }
                  };

                  return (
                    <Table.Row
                      key={row.id}
                      bg={idx % 2 === 0 ? "bg.subtle" : undefined}
                      _hover={{ bg: "bg.info" }}
                      onClick={handleRowClick}
                      cursor={row.original.activesubmissionid ? "pointer" : "default"}
                      title={row.original.activesubmissionid ? "Click to view submission" : "No active submission"}
                    >
                      {row
                        .getVisibleCells()
                        .filter(
                          (c) =>
                            c.column.id !== "assignment_id" &&
                            (c.column.id === "select" ||
                              c.column.id === "name" ||
                              c.column.id === "autograder_score" ||
                              c.column.id === "total_score" ||
                              c.column.id === "released" ||
                              c.column.id === "code_walk_released" ||
                              c.column.id === "commit_history" ||
                              (c.column.id === "assignment_group_mentor_name" &&
                                showGroupMentorColumn &&
                                columnVisibility.assignment_group_mentor_name) ||
                              columnVisibility[c.column.id as keyof typeof columnVisibility])
                        )
                        .map((cell, colIdx) => (
                          <Table.Cell
                            key={cell.id}
                            p={0}
                            style={
                              colIdx === 0 || colIdx === 1
                                ? {
                                    position: "sticky",
                                    left: colIdx === 0 ? 0 : 72,
                                    zIndex: 1,
                                    background: "bg.subtle",
                                    borderRight: colIdx === 1 ? "1px solid" : undefined,
                                    borderColor: colIdx === 1 ? "border.muted" : undefined
                                  }
                                : {}
                            }
                          >
                            {cell.column.columnDef.cell
                              ? flexRender(cell.column.columnDef.cell, cell.getContext())
                              : linkToSubmission(String(cell.getValue()))}
                          </Table.Cell>
                        ))}
                    </Table.Row>
                  );
                })}
            </Table.Body>
          </Table.Root>
        </Box>
        <HStack>
          <Button onClick={() => setPageIndex(0)} disabled={!getCanPreviousPage()}>
            {"<<"}
          </Button>
          <Button id="previous-button" onClick={() => previousPage()} disabled={!getCanPreviousPage()}>
            {"<"}
          </Button>
          <Button id="next-button" onClick={() => nextPage()} disabled={!getCanNextPage()}>
            {">"}
          </Button>
          <Button onClick={() => setPageIndex(getPageCount() - 1)} disabled={!getCanNextPage()}>
            {">>"}
          </Button>
          <VStack>
            <Text>Page</Text>
            <Text>
              {getState().pagination.pageIndex + 1} of {getPageCount()}
            </Text>
          </VStack>
          <VStack>
            | Go to page:
            <input
              title="Go to page"
              type="number"
              defaultValue={getState().pagination.pageIndex + 1}
              onChange={(e) => {
                const page = e.target.value ? Number(e.target.value) - 1 : 0;
                setPageIndex(page);
              }}
            />
          </VStack>
          <VStack>
            <Text>Show</Text>
            <NativeSelect.Root title="Select page size">
              <NativeSelect.Field
                value={"" + getState().pagination.pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value));
                }}
              >
                {[25, 50, 100, 200, 500, 1000, 2000].map((pageSize) => (
                  <option key={pageSize} value={pageSize}>
                    Show {pageSize}
                  </option>
                ))}
              </NativeSelect.Field>
            </NativeSelect.Root>
          </VStack>
        </HStack>
        <div>{getRowCount()} Rows</div>
      </VStack>
    </VStack>
  );
}

type ExportRow = {
  student_name?: string;
  canvas_user_id?: number | null;
  student_email?: string;
  group_name?: string;
  autograder_score?: number | null;
  total_score?: number | null;
  total_score_tweak?: number | null;
  extra: {
    github_username?: string;
    pawtograder_link?: string;
    github_link?: string;
    submission_id?: string;
    submission_date?: string;
    grader_name?: string;
    checker_name?: string;
    sha?: string;
    late_due_date?: string | null;
    grader_sha?: string;
    grader_action_sha?: string;
  };
  rubricCheckIdToScore?: Map<number, number>;
  autograder_test_results?: GraderResultTest[];
  code_walks?: { rubric_name: string; column_prefix: string; cell: CodeWalkExportCell }[];
};

async function exportGrades({
  repoHost,
  assignment_id,
  supabase,
  class_id,
  include_rubric_checks,
  include_repo_metadata,
  include_score_breakdown,
  include_submission_metadata,
  include_autograder_test_results,
  include_code_walks,
  mode
}: {
  assignment_id: number;
  repoHost?: string;
  class_id: number;
  supabase: SupabaseClient<Database>;
  include_score_breakdown: boolean;
  include_rubric_checks: boolean;
  include_repo_metadata: boolean;
  include_submission_metadata: boolean;
  include_autograder_test_results: boolean;
  include_code_walks: boolean;
  mode: "csv" | "json";
}) {
  const { data: latestSubmissionsWithGrades } = await supabase
    .from("submissions_with_grades_for_assignment_nice")
    .select("*")
    .eq("assignment_id", assignment_id)
    .order("created_at", { ascending: false });

  const { data: autograder_test_results, error: autograder_test_results_error } = await supabase
    .from("grader_result_tests")
    .select("*, submissions!grader_result_tests_submission_id_fkey!inner(id, assignment_id, is_active)")
    .eq("submissions.is_active", true)
    .eq("submissions.assignment_id", assignment_id);
  if (autograder_test_results_error) {
    // eslint-disable-next-line no-console
    console.error(autograder_test_results_error);
    throw new Error("Error fetching autograder test results");
  }
  const { data: roster } = await supabase
    .from("user_roles")
    .select("*, profiles!user_roles_private_profile_id_fkey(*), users(*)")
    .eq("class_id", class_id)
    .eq("role", "student");
  if (!latestSubmissionsWithGrades || !roster) {
    throw new Error("No submissions found");
  }
  const RubricCheckIDToScoreBySubmissionID = new Map<number, Map<number, number>>();
  const allRubricChecks: RubricCheck[] = [];
  if (include_rubric_checks) {
    const { data: assignment } = await supabase
      .from("assignments")
      .select(
        "*, rubrics!assignments_rubric_id_fkey(*, rubric_parts(*, rubric_criteria(*, rubric_checks(*, submission_file_comments(*), submission_comments(*), submission_artifact_comments!submission_artifact_comments_rubric_check_id_fkey(*)))))"
      )
      .eq("id", assignment_id)
      .single();
    if (!assignment) {
      throw new Error("Assignment not found");
    }
    for (const rubricPart of assignment.rubrics?.rubric_parts || []) {
      for (const rubricCriteria of rubricPart.rubric_criteria || []) {
        for (const rubricCheck of rubricCriteria.rubric_checks) {
          allRubricChecks.push(rubricCheck);
          for (const submissionFileComment of rubricCheck.submission_file_comments || []) {
            const { submission_id, points } = submissionFileComment;
            if (points === null) {
              continue;
            }
            if (!RubricCheckIDToScoreBySubmissionID.has(submission_id)) {
              RubricCheckIDToScoreBySubmissionID.set(submission_id, new Map());
            }
            const mapForSubmission = RubricCheckIDToScoreBySubmissionID.get(submission_id);
            if (mapForSubmission?.get(rubricCheck.id) === undefined) {
              mapForSubmission?.set(rubricCheck.id, points);
            } else {
              mapForSubmission?.set(rubricCheck.id, mapForSubmission.get(rubricCheck.id)! + points);
            }
          }
          for (const submissionArtifactComment of rubricCheck.submission_artifact_comments || []) {
            const { submission_id, points } = submissionArtifactComment;
            if (points === null) {
              continue;
            }
            if (!RubricCheckIDToScoreBySubmissionID.has(submission_id)) {
              RubricCheckIDToScoreBySubmissionID.set(submission_id, new Map());
            }
            const mapForSubmission = RubricCheckIDToScoreBySubmissionID.get(submission_id);
            if (mapForSubmission?.get(rubricCheck.id) === undefined) {
              mapForSubmission?.set(rubricCheck.id, points);
            } else {
              mapForSubmission?.set(rubricCheck.id, mapForSubmission.get(rubricCheck.id)! + points);
            }
          }
          for (const submissionComment of rubricCheck.submission_comments || []) {
            const { submission_id, points } = submissionComment;
            if (points === null) {
              continue;
            }
            if (!RubricCheckIDToScoreBySubmissionID.has(submission_id)) {
              RubricCheckIDToScoreBySubmissionID.set(submission_id, new Map());
            }
            const mapForSubmission = RubricCheckIDToScoreBySubmissionID.get(submission_id);
            if (mapForSubmission?.get(rubricCheck.id) === undefined) {
              mapForSubmission?.set(rubricCheck.id, points);
            } else {
              mapForSubmission?.set(rubricCheck.id, mapForSubmission.get(rubricCheck.id)! + points);
            }
          }
        }
      }
    }
  }
  const autograderTestResultsBySubmissionID = include_autograder_test_results
    ? groupBySubmissionId(autograder_test_results)
    : new Map<number, GraderResultTest[]>();

  const codeWalks = include_code_walks
    ? await fetchCodeWalkReviewStates({
        supabase,
        assignment_id,
        active_submission_ids: new Set(
          latestSubmissionsWithGrades
            .map((s) => s.activesubmissionid)
            .filter((id): id is number => id !== null && id !== undefined)
        )
      })
    : undefined;

  const exportRows: ExportRow[] = [];
  for (const submission of latestSubmissionsWithGrades) {
    const rosterRow = roster.find((r) => r.private_profile_id === submission.student_private_profile_id);

    const row: ExportRow = {
      student_name: submission.name || "",
      canvas_user_id: rosterRow?.canvas_id,
      student_email: rosterRow?.users.email || "",
      autograder_score: submission.autograder_score,
      total_score: submission.total_score,
      total_score_tweak: submission.tweak,
      extra: {
        github_username: rosterRow?.users.github_username || "",
        pawtograder_link: `https://app.pawtograder.com/course/${class_id}/assignments/${assignment_id}/submissions/${submission.activesubmissionid}`,
        submission_id: submission.activesubmissionid?.toString() || "",
        submission_date: submission.created_at?.toString() || "",
        grader_name: submission.gradername || "",
        checker_name: submission.checkername || "",
        sha: submission.sha || "",
        late_due_date: submission.late_due_date?.toString() || "",
        grader_sha: submission.grader_sha || "",
        grader_action_sha: submission.grader_action_sha || "",
        github_link: submission.repository
          ? repoWebUrl(repoHost, submission.repository, `/commit/${submission.sha}`)
          : undefined
      },
      rubricCheckIdToScore: submission.activesubmissionid
        ? RubricCheckIDToScoreBySubmissionID.get(submission.activesubmissionid)
        : new Map(),
      autograder_test_results: submission.activesubmissionid
        ? autograderTestResultsBySubmissionID.get(submission.activesubmissionid)
        : [],
      code_walks: codeWalks?.rubrics.map((rubric) => ({
        rubric_name: rubric.name,
        column_prefix: codeWalkColumnPrefix(rubric, codeWalks.rubrics.length),
        cell: codeWalkExportCell(
          submission.activesubmissionid,
          submission.activesubmissionid
            ? codeWalks.reviews.get(`${rubric.id}:${submission.activesubmissionid}`)
            : undefined,
          (profile_id) => codeWalks.profileNames.get(profile_id) ?? profile_id
        )
      }))
    };
    exportRows.push(row);
  }

  if (mode === "csv") {
    const preparedRows = exportRows.map((row) => {
      const record: Record<string, unknown> = {};
      record.student_name = row.student_name;
      record.canvas_user_id = row.canvas_user_id;
      record.student_email = row.student_email;
      record.group_name = row.group_name;
      record.total_score = (row.total_score ?? 0) + (row.total_score_tweak ?? 0);
      if (include_repo_metadata) {
        record.github_username = row.extra.github_username;
        record.github_link = row.extra.github_link;
        record.sha = row.extra.sha;
      }
      if (include_submission_metadata) {
        record.submission_id = row.extra.submission_id;
        record.submission_date = row.extra.submission_date;
        record.grader_name = row.extra.grader_name;
        record.checker_name = row.extra.checker_name;
      }
      if (include_score_breakdown) {
        record.total_score_tweak_amount = row.total_score_tweak;
        record.autograder_score = row.autograder_score;
      }
      if (include_autograder_test_results) {
        for (const test of row.autograder_test_results || []) {
          record[test.name] = test.score;
        }
      }
      if (include_rubric_checks) {
        for (const rubricCheck of allRubricChecks) {
          record[rubricCheck.name] = row.rubricCheckIdToScore?.get(rubricCheck.id) ?? 0;
        }
      }
      for (const { column_prefix, cell } of row.code_walks ?? []) {
        record[`${column_prefix}_status`] = cell.status;
        record[`${column_prefix}_score`] = cell.score;
        record[`${column_prefix}_released`] = cell.released;
        record[`${column_prefix}_completed_by`] = cell.completed_by;
        record[`${column_prefix}_completed_at`] = cell.completed_at;
        record[`${column_prefix}_comment_authors`] = cell.comment_authors;
      }
      return record;
    });
    const csv = Papa.unparse(preparedRows);
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `grades_${assignment_id}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  } else if (mode === "json") {
    const jsonData = exportRows.map((row) => {
      const record: Record<string, unknown> = {};
      record.student_name = row.student_name;
      record.student_email = row.student_email;
      record.canvas_user_id = row.canvas_user_id;
      record.group_name = row.group_name;
      record.total_score = (row.total_score ?? 0) + (row.total_score_tweak ?? 0);
      if (include_repo_metadata) {
        record.github_username = row.extra.github_username;
        record.github_link = row.extra.github_link;
        record.sha = row.extra.sha;
      }
      if (include_submission_metadata) {
        record.submission_id = row.extra.submission_id;
        record.submission_date = row.extra.submission_date;
        record.grader_name = row.extra.grader_name;
        record.checker_name = row.extra.checker_name;
      }
      if (include_score_breakdown) {
        record.total_score_tweak_amount = row.total_score_tweak;
        record.autograder_score = row.autograder_score;
      }
      if (include_autograder_test_results) {
        record.autograder_test_results = row.autograder_test_results?.map((test) => {
          return {
            name: test.name,
            score: test.score,
            max_score: test.max_score,
            extra_data: test.extra_data
          };
        });
      }
      if (include_rubric_checks) {
        record.rubric_check_results = allRubricChecks.map((rubricCheck) => {
          return {
            name: rubricCheck.name,
            score: row.rubricCheckIdToScore?.get(rubricCheck.id) ?? 0
          };
        });
      }
      if (row.code_walks) {
        record.code_walks = row.code_walks.map(({ rubric_name, cell }) => ({ rubric_name, ...cell }));
      }
      return record;
    });
    const json = JSON.stringify(jsonData, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `grades_${assignment_id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
}

function ExportGradesButton({ assignment_id, class_id }: { assignment_id: number; class_id: number }) {
  const repoHost = useRepoWebHost(useAssignmentController().assignment.git_provider);
  const errorRole = useStaffErrorRole();
  const supabase = useMemo(() => createClient(), []);
  const [includeScoreBreakdown, setIncludeScoreBreakdown] = useState(true);
  const [includeRubricChecks, setIncludeRubricChecks] = useState(true);
  const [includeRepoMetadata, setIncludeRepoMetadata] = useState(false);
  const [includeSubmissionMetadata, setIncludeSubmissionMetadata] = useState(false);
  const [includeAutograderTestResults, setIncludeAutograderTestResults] = useState(true);
  const hasCodeWalk = Boolean(useRubric("code-walk"));
  const [includeCodeWalks, setIncludeCodeWalks] = useState(true);
  const [isExporting, setIsExporting] = useState<null | "csv" | "json">(null);

  const handleExport = useCallback(
    async (mode: "csv" | "json") => {
      if (isExporting) return;
      setIsExporting(mode);
      try {
        await exportGrades({
          repoHost,
          assignment_id,
          class_id,
          supabase,
          include_score_breakdown: includeScoreBreakdown,
          include_rubric_checks: includeRubricChecks,
          include_repo_metadata: includeRepoMetadata,
          include_submission_metadata: includeSubmissionMetadata,
          include_autograder_test_results: includeAutograderTestResults,
          include_code_walks: hasCodeWalk && includeCodeWalks,
          mode
        });
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error("Error exporting grades:", error);
        toaster.error({
          title: "Error",
          description: getUserFacingErrorMessage(error, { role: errorRole })
        });
      } finally {
        setIsExporting(null);
      }
    },
    [
      errorRole,
      assignment_id,
      class_id,
      repoHost,
      hasCodeWalk,
      includeAutograderTestResults,
      includeCodeWalks,
      includeRepoMetadata,
      includeRubricChecks,
      includeScoreBreakdown,
      includeSubmissionMetadata,
      isExporting,
      supabase
    ]
  );

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button variant="subtle" loading={isExporting !== null} disabled={isExporting !== null}>
          Export Grades
        </Button>
      </Popover.Trigger>
      <Popover.Positioner>
        <Popover.Content>
          <Popover.Arrow>
            <Popover.ArrowTip />
          </Popover.Arrow>
          <Popover.Body>
            <VStack align="start" gap={2}>
              <Checkbox
                checked={includeScoreBreakdown}
                disabled={isExporting !== null}
                onCheckedChange={(details) => setIncludeScoreBreakdown(details.checked === true)}
              >
                Include Score Breakdown
              </Checkbox>
              <Checkbox
                checked={includeRubricChecks}
                disabled={isExporting !== null}
                onCheckedChange={(details) => setIncludeRubricChecks(details.checked === true)}
              >
                Include Rubric Checks
              </Checkbox>
              <Checkbox
                checked={includeAutograderTestResults}
                disabled={isExporting !== null}
                onCheckedChange={(details) => setIncludeAutograderTestResults(details.checked === true)}
              >
                Include Autograder Test Results
              </Checkbox>
              <Checkbox
                checked={includeRepoMetadata}
                disabled={isExporting !== null}
                onCheckedChange={(details) => setIncludeRepoMetadata(details.checked === true)}
              >
                Include Repo Metadata
              </Checkbox>
              <Checkbox
                checked={includeSubmissionMetadata}
                disabled={isExporting !== null}
                onCheckedChange={(details) => setIncludeSubmissionMetadata(details.checked === true)}
              >
                Include Submission Metadata
              </Checkbox>
              {hasCodeWalk && (
                <Checkbox
                  checked={includeCodeWalks}
                  disabled={isExporting !== null}
                  onCheckedChange={(details) => setIncludeCodeWalks(details.checked === true)}
                >
                  Include Code Walk Status
                </Checkbox>
              )}
              <HStack w="100%" justifyContent="center" gap={2}>
                <Button
                  size="sm"
                  variant="ghost"
                  colorPalette="green"
                  loading={isExporting === "csv"}
                  disabled={isExporting !== null}
                  onClick={() => handleExport("csv")}
                >
                  CSV
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  colorPalette="green"
                  loading={isExporting === "json"}
                  disabled={isExporting !== null}
                  onClick={() => handleExport("json")}
                >
                  JSON
                </Button>
              </HStack>
            </VStack>
          </Popover.Body>
        </Popover.Content>
      </Popover.Positioner>
    </Popover.Root>
  );
}

function DownloadAllButton() {
  const errorRole = useStaffErrorRole();
  const { assignment_id, course_id } = useParams();
  const supabase = useMemo(() => createClient(), []);
  const [isDownloading, setIsDownloading] = useState(false);

  async function handleDownloadAllClick() {
    try {
      setIsDownloading(true);
      const assignmentIdNum = Number(assignment_id);
      const classIdNum = Number(course_id);

      // 1) Get all students for this assignment with their active submission ids
      const { data: students, error: studentsError } = await supabase
        .from("submissions_with_grades_for_assignment_nice")
        .select("activesubmissionid, student_private_profile_id, name")
        .eq("assignment_id", assignmentIdNum);

      if (studentsError) {
        toaster.error({ title: "Error", description: studentsError.message });
        return;
      }
      if (!students || students.length === 0) {
        toaster.error({ title: "No data", description: "No students found for this assignment." });
        return;
      }

      // 2) Collect all active submission ids
      const studentRows = students.filter((s) => s.activesubmissionid !== null);
      const submissionIds = Array.from(new Set(studentRows.map((s) => s.activesubmissionid as number)));
      if (submissionIds.length === 0) {
        toaster.error({ title: "No active submissions", description: "No active submissions to download." });
        return;
      }

      // 3) Fetch all submission files for those submissions from DB
      const { data: files, error: filesError } = await supabase
        .from("submission_files")
        .select("submission_id, name, contents")
        .in("submission_id", submissionIds)
        .eq("class_id", classIdNum);

      if (filesError) {
        toaster.error({ title: "Error", description: filesError.message });
        return;
      }

      // 4) Build the zip: one folder per student, with their submission files
      const { default: JSZip } = await import("jszip");
      const zip = new JSZip();
      const sanitizeFolderName = (s: string) => s.replace(/[\\/:*?"<>|]/g, "_").trim() || "student";
      // Prevent zip-slip and absolute paths while preserving valid nested dirs
      const sanitizeEntryPath = (p: string) => {
        // strip Windows drive letters and leading slashes
        let cleaned = (p ?? "")
          .toString()
          .replace(/^[a-zA-Z]:/, "")
          .replace(/^[/\\]+/, "");
        // normalize separators to /
        cleaned = cleaned.replace(/[\\]+/g, "/");
        // remove ., .. segments and illegal chars in segments
        const parts = [];
        for (const seg of cleaned.split("/")) {
          if (!seg || seg === ".") continue;
          if (seg === "..") {
            if (parts.length) parts.pop();
            continue;
          }
          parts.push(seg.replace(/[<>:"|?*\x00-\x1F]/g, "_"));
        }
        return parts.join("/");
      };

      // Index files by submission_id for faster lookups
      const filesBySubmissionId = new Map<
        number,
        { submission_id: number; name: string | null; contents: string | null }[]
      >();
      for (const f of files || []) {
        const arr = filesBySubmissionId.get(f.submission_id) ?? [];
        arr.push(f);
        filesBySubmissionId.set(f.submission_id, arr);
      }

      // We may have multiple students for the same submission (group work).
      // We still create one folder per student as requested, even if files duplicate.
      for (const s of students) {
        const folderLabelBase = s.name || "student";
        const profileSuffix = s.student_private_profile_id
          ? `_${String(s.student_private_profile_id).slice(0, 8)}`
          : "";
        const studentFolder = sanitizeFolderName(`${folderLabelBase}${profileSuffix}`);
        const folder = zip.folder(studentFolder);

        if (!folder) continue;

        if (s.activesubmissionid === null) {
          // No active submission: create a placeholder to make it visible
          folder.file("NO_ACTIVE_SUBMISSION.txt", "No active submission for this student.");
          continue;
        }

        const theseFiles = filesBySubmissionId.get(s.activesubmissionid) || [];
        if (theseFiles.length === 0) {
          folder.file("NO_FILES.txt", "No files recorded in the database for this submission.");
          continue;
        }

        for (const f of theseFiles) {
          const entryName = sanitizeEntryPath(f.name || "unnamed");
          // JSZip will create nested directories automatically from safe path separators
          folder.file(entryName, f.contents ?? "");
        }
      }

      const blob = await zip.generateAsync({
        type: "blob",
        compression: "DEFLATE",
        compressionOptions: { level: 6 }
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `assignment_${assignmentIdNum}_submissions.zip`;
      a.click();
      URL.revokeObjectURL(url);
      toaster.success({ title: "Download started", description: "Your ZIP is being downloaded." });
    } catch (e) {
      const message = getUserFacingErrorMessage(e, { role: errorRole });
      toaster.error({ title: "Unexpected error", description: message });
    } finally {
      setIsDownloading(false);
    }
  }

  return (
    <Button variant="subtle" onClick={handleDownloadAllClick} disabled={isDownloading}>
      {isDownloading ? "Preparing ZIP..." : "Download All Submissions"}
    </Button>
  );
}

/**
 * Assignment-level export/download controls. Rendered in the assignment home page
 * header so they apply to the whole assignment rather than living in the
 * submissions table toolbar (where they overflowed the page width).
 */
export function AssignmentExportControls({ assignment_id, class_id }: { assignment_id: number; class_id: number }) {
  return (
    <HStack gap={2}>
      <ExportGradesButton assignment_id={assignment_id} class_id={class_id} />
      <DownloadAllButton />
    </HStack>
  );
}
