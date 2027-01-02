"use client";

import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import PersonName from "@/components/ui/person-name";
import { PopConfirm } from "@/components/ui/popconfirm";
import { toaster } from "@/components/ui/toaster";
import { useActiveSubmissions, useAssignmentController, useRubricParts, useRubrics } from "@/hooks/useAssignment";
import { useCapability, useCapabilityOnceLoaded, useClassProfiles, useIsInstructor } from "@/hooks/useClassProfiles";
import { useCourseController } from "@/hooks/useCourseController";
import { useVirtualizedRowWindow } from "@/hooks/useVirtualizedRowWindow";
import { useTableControllerTable } from "@/hooks/useTableControllerTable";
import TableController, { useIsTableControllerReady } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { EmptyState, HStack, IconButton, Input, NativeSelect, Spinner, Table, Text, VStack } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import { useDelete } from "@refinedev/core";
import { UnstableGetResult as GetResult } from "@supabase/postgrest-js";
import { ColumnDef, flexRender, Row } from "@tanstack/react-table";
import { MultiValue, Select } from "chakra-react-select";
import { format } from "date-fns";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FaDownload, FaEdit, FaTrash } from "react-icons/fa";
import { MdOutlineAssignment } from "react-icons/md";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

// Type definitions
export type PopulatedReviewAssignment = GetResult<
  Database["public"],
  Database["public"]["Tables"]["review_assignments"]["Row"],
  "review_assignments",
  Database["public"]["Tables"]["review_assignments"]["Relationships"],
  "*, profiles!assignee_profile_id(*), rubrics(*), submissions(*, profiles!profile_id(*), assignment_groups(*, assignment_groups_members(*,profiles!profile_id(*))), assignments(*), submission_reviews!submission_reviews_submission_id_fkey(completed_at, grader, rubric_id, submission_id)), review_assignment_rubric_parts(*, rubric_parts!review_assignment_rubric_parts_rubric_part_id_fkey(id, name))"
>;

export type ReviewsTableVariant = "grading" | "self-review";

interface ReviewsTableProps {
  assignmentId: string | number;
  /** Grading vs self-review use separate data queries and columns */
  variant: ReviewsTableVariant;
  openAssignModal: (data: PopulatedReviewAssignment | null) => void;
  onReviewAssignmentDeleted: () => void;
}

// Option type for select dropdowns
interface SelectOption {
  value: string;
  label: string;
}

// Helper function to make strings safe for CSV export
function csvSafe(value: unknown): string {
  let s = String(value ?? "");
  // Neutralize potential CSV formula injection
  if (/^[=+\-@]/.test(s)) {
    s = "'" + s;
  }
  // Escape embedded quotes by doubling them per RFC 4180, wrap in quotes
  s = s.replace(/"/g, '""');
  return `"${s}"`;
}

export default function ReviewsTable({
  assignmentId,
  variant,
  openAssignModal,
  onReviewAssignmentDeleted
}: ReviewsTableProps) {
  const errorRole = useStaffErrorRole();
  const { course_id } = useParams();
  const { mutate: deleteReviewAssignment } = useDelete();
  const { role: course, private_profile_id: myProfileId } = useClassProfiles();
  const canManageReviews = useCapability("manage_review_assignments");
  // Undefined until the capabilities load, so the table waits instead of loading the wrong rows.
  const canManageReviewsLoaded = useCapabilityOnceLoaded("manage_review_assignments");
  const isInstructor = useIsInstructor();
  // Staff without manage_review_assignments see only the grading assigned to them, read-only (#1010).
  // Instructors see every grader's assignments, even if the capability lookup fails.
  const ownAssignmentsOnly = !isInstructor && canManageReviewsLoaded === false;
  const { classRealTimeController, userRolesWithProfiles, assignmentDueDateExceptions, assignmentGroupsWithMembers } =
    useCourseController();
  const assignmentController = useAssignmentController();
  const rubricsReady = useIsTableControllerReady(assignmentController.rubricsController);
  const rubrics = useRubrics();
  const activeSubmissions = useActiveSubmissions();
  const gradingRubric = useMemo(() => {
    if (!rubricsReady) return undefined;
    return (
      rubrics.find((r) => r.review_round === "grading-review") ?? rubrics.find((r) => r.review_round !== "self-review")
    );
  }, [rubrics, rubricsReady]);
  const gradingRubricParts = useRubricParts(gradingRubric?.id);
  const selfReviewRubric = useMemo(() => {
    if (!rubricsReady) return undefined;
    return rubrics.find((r) => r.review_round === "self-review");
  }, [rubrics, rubricsReady]);
  const supabase = createClient();
  const [isExporting, setIsExporting] = useState(false);

  const handleDelete = useCallback(
    async (id: number) => {
      await deleteReviewAssignment(
        {
          resource: "review_assignments",
          id: id
        },
        {
          onSuccess: () => {
            toaster.success({ title: "Review assignment deleted" });
            onReviewAssignmentDeleted();
          },
          onError: (error) => {
            toaster.error({ title: "Error deleting review assignment", description: error.message });
          }
        }
      );
    },
    [deleteReviewAssignment, onReviewAssignmentDeleted]
  );

  const getReviewStatus = useCallback((ra: PopulatedReviewAssignment): string => {
    // Check if the review assignment itself is completed
    if (ra.completed_at) {
      return "Completed";
    }

    // Check if there's a matching submission review that's completed
    if (ra.submissions?.submission_reviews) {
      const matchingReview = ra.submissions.submission_reviews.find(
        (sr) =>
          sr.submission_id === ra.submission_id && sr.grader === ra.assignee_profile_id && sr.rubric_id === ra.rubric_id
      );

      if (matchingReview?.completed_at) {
        return "Completed";
      }

      if (matchingReview) {
        if (ra.due_date && new Date(ra.due_date) < new Date()) {
          return "Late";
        }
        return "In Progress";
      }
    }

    // If past due date, mark as late
    if (ra.due_date && new Date(ra.due_date) < new Date()) {
      return "Late";
    }

    return "Pending";
  }, []);

  // CSV Export function
  const exportToCSV = useCallback(async () => {
    if (!rubricsReady) {
      return;
    }
    setIsExporting(true);
    try {
      // Fetch all review assignments data
      let csvData: PopulatedReviewAssignment[];
      try {
        //Use existing TableController logic that can fetch all pages, making sure to clean up afterwards
        // Only select fields actually used in the CSV export
        const joinData = `id, assignee_profile_id, assignment_id, rubric_id, submission_id, due_date, completed_at,
              profiles!assignee_profile_id(name),
              rubrics(name),
              submissions(id, profile_id, assignment_group_id,
                profiles!profile_id(name),
                assignment_groups(name,
                  assignment_groups_members(profile_id,
                    profiles!profile_id(name)
                  )
                ),
                submission_reviews!submission_reviews_submission_id_fkey(completed_at, grader, rubric_id, submission_id)
              ),
              review_assignment_rubric_parts(review_assignment_id, rubric_part_id,
                rubric_parts!review_assignment_rubric_parts_rubric_part_id_fkey(name)
              )`;
        const tableController = new TableController<"review_assignments", typeof joinData, number>({
          client: supabase,
          table: "review_assignments",
          // Same rows as the table: a grader without manage_review_assignments exports only their own.
          query: (ownAssignmentsOnly
            ? supabase
                .from("review_assignments")
                .select(joinData)
                .eq("assignment_id", Number(assignmentId))
                .eq("assignee_profile_id", myProfileId)
            : supabase.from("review_assignments").select(joinData).eq("assignment_id", Number(assignmentId))
          ).order("id", { ascending: true })
        });
        await tableController.readyPromise;
        // Type assertion is safe here - we've selected all fields used in CSV export
        const rows = tableController.rows as unknown as PopulatedReviewAssignment[];
        if (variant === "grading") {
          const sid = selfReviewRubric?.id;
          csvData = sid != null ? rows.filter((ra) => ra.rubric_id !== sid) : rows;
        } else {
          const sid = selfReviewRubric?.id;
          csvData = sid != null ? rows.filter((ra) => ra.rubric_id === sid) : [];
        }
        tableController.close();
      } catch (error: unknown) {
        const description = getUserFacingErrorMessage(error, { role: errorRole });
        toaster.error({ title: "Error fetching data for export", description });
        return;
      }

      if (csvData.length === 0) {
        toaster.error({ title: "No data to export" });
        return;
      }

      // Get user emails for assignees and submission authors
      const profileIds = new Set<string>();

      // Collect all profile IDs we need emails for
      csvData.forEach((ra) => {
        profileIds.add(ra.assignee_profile_id);
        if (ra.submissions?.profile_id) {
          profileIds.add(ra.submissions.profile_id);
        }
        if (ra.submissions?.assignment_groups?.assignment_groups_members) {
          ra.submissions.assignment_groups.assignment_groups_members.forEach((member) => {
            if (member.profile_id) {
              profileIds.add(member.profile_id);
            }
          });
        }
      });

      // Fetch all user emails
      const emailData = userRolesWithProfiles.rows;

      // Create email lookup map
      const emailMap = new Map<string, string>();
      emailData?.forEach((item) => {
        if (item.private_profile_id && item.users && "email" in item.users && typeof item.users.email === "string") {
          emailMap.set(item.private_profile_id, item.users.email);
        }
      });

      // Create extension lookup map
      const extensionMap = new Map<
        string,
        Array<{
          id: number;
          student_id: string | null;
          assignment_group_id: number | null;
          hours: number;
          tokens_consumed: number;
          minutes: number;
          note: string | null;
        }>
      >();
      assignmentDueDateExceptions.rows
        ?.filter((ext) => ext.assignment_id === Number(assignmentId))
        .forEach((ext) => {
          const key = ext.student_id || ext.assignment_group_id?.toString();
          if (key) {
            if (!extensionMap.has(key)) {
              extensionMap.set(key, []);
            }
            extensionMap.get(key)!.push(ext);
          }
        });

      // Generate CSV rows
      const csvRows = csvData.map((ra) => {
        const assigneeEmail = emailMap.get(ra.assignee_profile_id) || "N/A";

        // Get student emails and names
        let studentEmails: string[] = [];
        let studentNames: string[] = [];

        if (ra.submissions?.assignment_groups?.assignment_groups_members) {
          // Group submission - get all member emails and names
          studentEmails = ra.submissions.assignment_groups.assignment_groups_members
            .map((member) => emailMap.get(member.profile_id))
            .filter((email): email is string => Boolean(email));

          studentNames = ra.submissions.assignment_groups.assignment_groups_members
            .map((member) => member.profiles?.name || member.profile_id)
            .filter(Boolean);
        } else if (ra.submissions?.profile_id) {
          // Individual submission
          const email = emailMap.get(ra.submissions.profile_id);
          if (email) studentEmails = [email];

          const name = ra.submissions.profiles?.name || ra.submissions.profile_id;
          if (name) studentNames = [name];
        }

        // Get extension info
        let extensionInfo = "None";
        const submissionProfile = ra.submissions?.profile_id;
        const submissionGroup = ra.submissions?.assignment_group_id;

        const extensions = [
          ...(submissionProfile ? extensionMap.get(submissionProfile) || [] : []),
          ...(submissionGroup ? extensionMap.get(submissionGroup.toString()) || [] : [])
        ];

        if (extensions.length > 0) {
          const totalHours = extensions.reduce((sum, ext) => sum + (ext.hours || 0), 0);
          const totalTokens = extensions.reduce((sum, ext) => sum + (ext.tokens_consumed || 0), 0);
          const totalMinutes = extensions.reduce((sum, ext) => sum + (ext.minutes || 0), 0);
          const notes = extensions.map((ext) => ext.note).filter(Boolean);

          extensionInfo = `${totalHours}h ${totalMinutes}m, ${totalTokens} tokens`;
          if (notes.length > 0) {
            extensionInfo += ` (${notes.join("; ")})`;
          }
        }

        return {
          assignee: ra.profiles?.name || ra.assignee_profile_id,
          assignee_email: assigneeEmail,
          submission: ra.submissions
            ? ra.submissions.assignment_groups?.name
              ? `Group: ${ra.submissions.assignment_groups.name}`
              : ra.submissions.profiles?.name || `Submission ID: ${ra.submissions.id}`
            : "N/A",
          student_names: studentNames.join(", ") || "N/A",
          student_emails: studentEmails.join(", ") || "N/A",
          rubric: ra.rubrics?.name || "N/A",
          due_date: ra.due_date
            ? format(new TZDate(ra.due_date, course.classes.time_zone ?? "America/New_York"), "P p")
            : "N/A",
          status: getReviewStatus(ra),
          rubric_part:
            ra.review_assignment_rubric_parts
              ?.reduce((past: string, part) => {
                return past + part.rubric_parts.name + " ";
              }, "")
              ?.trim() || "All",
          extensions: extensionInfo
        };
      });

      // Convert to CSV
      if (csvRows.length === 0) {
        toaster.error({ title: "No data to export" });
        return;
      }

      const headers = [
        "Assignee",
        "Assignee Email",
        "Submission (Student/Group)",
        "Student Names",
        "Student Email(s)",
        "Rubric",
        "Due Date",
        "Status",
        "Rubric Part",
        "Extensions"
      ];

      const csvContent = [
        headers.join(","),
        ...csvRows.map((row) =>
          [
            csvSafe(row.assignee),
            csvSafe(row.assignee_email),
            csvSafe(row.submission),
            csvSafe(row.student_names),
            csvSafe(row.student_emails),
            csvSafe(row.rubric),
            csvSafe(row.due_date),
            csvSafe(row.status),
            csvSafe(row.rubric_part),
            csvSafe(row.extensions)
          ].join(",")
        )
      ].join("\n");

      // Download CSV
      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.setAttribute("href", url);
      link.setAttribute(
        "download",
        variant === "self-review"
          ? `self-review-assignments-${assignmentId}.csv`
          : `grading-review-assignments-${assignmentId}.csv`
      );
      link.style.visibility = "hidden";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      toaster.success({ title: "CSV exported successfully" });
    } catch (error) {
      toaster.error({
        title: "Error exporting CSV",
        description: getUserFacingErrorMessage(error, { role: errorRole })
      });
    } finally {
      setIsExporting(false);
    }
  }, [
    errorRole,
    assignmentId,
    variant,
    rubricsReady,
    selfReviewRubric?.id,
    supabase,
    getReviewStatus,
    course.classes.time_zone,
    userRolesWithProfiles,
    assignmentDueDateExceptions,
    ownAssignmentsOnly,
    myProfileId
  ]);

  // Helper function to create filter options from unique values
  const createFilterOptions = useCallback(
    (data: PopulatedReviewAssignment[], accessor: (row: PopulatedReviewAssignment) => string): SelectOption[] => {
      const uniqueValues = Array.from(new Set(data.map(accessor).filter(Boolean)));
      return uniqueValues.map((value) => ({ value, label: value }));
    },
    []
  );

  const columns = useMemo<ColumnDef<PopulatedReviewAssignment>[]>(() => {
    const cols: ColumnDef<PopulatedReviewAssignment>[] = [
      {
        id: "assignment_id_filter_col",
        accessorKey: "assignment_id",
        header: "Assignment ID",
        enableHiding: true,
        filterFn: (row: Row<PopulatedReviewAssignment>, id: string, filterValue: string | number) => {
          return String(row.original.assignment_id) === String(filterValue);
        }
      },
      {
        id: "assignee",
        header: "Assignee",
        accessorFn: (row: PopulatedReviewAssignment) => row.profiles?.name || row.assignee_profile_id,
        cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
          return row.original.profiles?.name ? (
            <PersonName uid={row.original.assignee_profile_id} showAvatar={false} />
          ) : (
            row.original.assignee_profile_id
          );
        },
        enableColumnFilter: true,
        filterFn: (row: Row<PopulatedReviewAssignment>, id, filterValue: string[]) => {
          if (!filterValue || filterValue.length === 0) return true;
          const assigneeName = row.original.profiles?.name || row.original.assignee_profile_id;
          return filterValue.includes(assigneeName);
        }
      },
      {
        id: "submission",
        header: "Submission (Student/Group)",
        accessorFn: (row: PopulatedReviewAssignment) => {
          const submission = row.submissions;
          if (submission) {
            if (submission.assignment_groups?.name) return `Group: ${submission.assignment_groups.name}`;
            if (submission.profiles?.name) return submission.profiles.name;
            return `Submission ID: ${submission.id}`;
          }
          return "N/A";
        },
        cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
          const submission = row.original.submissions;
          let submitterName = "N/A";
          if (submission) {
            if (submission.assignment_groups?.name) {
              submitterName = `Group: ${submission.assignment_groups.name}`;
            } else if (submission.profiles?.name) {
              submitterName = submission.profiles.name;
            } else {
              submitterName = `Submission ID: ${submission.id}`;
            }
          }

          if (submission) {
            const url = `/course/${course_id}/assignments/${assignmentId}/submissions/${submission.id}?review_assignment_id=${row.original.id}`;
            return <Link href={url}>{submitterName}</Link>;
          }

          return submitterName;
        },
        enableColumnFilter: true,
        filterFn: (row: Row<PopulatedReviewAssignment>, id, filterValue: string[]) => {
          if (!filterValue || filterValue.length === 0) return true;
          const submission = row.original.submissions;
          if (submission) {
            let submitterName = "N/A";
            if (submission.assignment_groups?.name) {
              submitterName = `Group: ${submission.assignment_groups.name}`;
            } else if (submission.profiles?.name) {
              submitterName = submission.profiles.name;
            } else {
              submitterName = `Submission ID: ${submission.id}`;
            }
            return filterValue.includes(submitterName);
          }
          return filterValue.includes("N/A");
        }
      }
    ];

    if (variant === "grading") {
      cols.push(
        {
          id: "rubric",
          header: "Rubric",
          accessorFn: (row: PopulatedReviewAssignment) => row.rubrics?.name || "N/A",
          cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
            return row.original.rubrics?.name || "N/A";
          },
          enableColumnFilter: true,
          filterFn: (row: Row<PopulatedReviewAssignment>, id, filterValue: string[]) => {
            if (!filterValue || filterValue.length === 0) return true;
            const rubricName = row.original.rubrics?.name || "N/A";
            return filterValue.includes(rubricName);
          }
        },
        {
          id: "review_round",
          header: "Round",
          accessorFn: (row: PopulatedReviewAssignment) => row.rubrics?.review_round ?? "N/A",
          cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
            const r = row.original.rubrics?.review_round;
            if (r === "self-review") return "Self-review";
            if (r === "grading-review") return "Grading";
            if (r === "meta-grading-review") return "Meta-grading";
            if (r === "code-walk") return "Code walk";
            return r ?? "N/A";
          },
          enableColumnFilter: true,
          filterFn: (row: Row<PopulatedReviewAssignment>, id, filterValue: string[]) => {
            if (!filterValue || filterValue.length === 0) return true;
            const r = row.original.rubrics?.review_round;
            const label =
              r === "self-review"
                ? "Self-review"
                : r === "grading-review"
                  ? "Grading"
                  : r === "meta-grading-review"
                    ? "Meta-grading"
                    : r === "code-walk"
                      ? "Code walk"
                      : (r ?? "N/A");
            return filterValue.includes(label);
          }
        }
      );
    }

    cols.push(
      {
        id: "due_date",
        header: `Due Date (${course.classes.time_zone ?? "America/New_York"})`,
        accessorKey: "due_date",
        cell: function render({ getValue }) {
          const dueDate = getValue<string>();
          return dueDate ? <TimeZoneAwareDate date={dueDate} format="Pp" /> : "N/A";
        }
      },
      {
        id: "status",
        header: "Status",
        accessorFn: (row: PopulatedReviewAssignment) => getReviewStatus(row),
        cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
          return getReviewStatus(row.original);
        },
        enableColumnFilter: true,
        filterFn: (row: Row<PopulatedReviewAssignment>, id, filterValue: string[]) => {
          if (!filterValue || filterValue.length === 0) return true;
          const status = getReviewStatus(row.original);
          return filterValue.includes(status);
        }
      },
      {
        id: "rubric-part",
        header: "Rubric Part",
        accessorFn: (row: PopulatedReviewAssignment) =>
          row.review_assignment_rubric_parts?.reduce((past: string, part) => {
            return past + part.rubric_parts.name + " ";
          }, "") ?? "All",
        cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
          return (
            <Text>
              {row.original.review_assignment_rubric_parts?.reduce((past: string, part) => {
                return past + part.rubric_parts.name + " ";
              }, "") ?? "All"}
            </Text>
          );
        },
        enableColumnFilter: true,
        filterFn: (row: Row<PopulatedReviewAssignment>, id, filterValue: string[]) => {
          if (!filterValue || filterValue.length === 0) return true;
          const text =
            row.original.review_assignment_rubric_parts?.reduce((past: string, part) => {
              return past + part.rubric_parts.name + " ";
            }, "") ?? "All";
          return filterValue.includes(text.trim() || "All");
        }
      }
    );

    // Editing and deleting a review assignment need manage_review_assignments (#1010); without it
    // the Actions column is left out.
    if (canManageReviews) {
      cols.push({
        id: "actions",
        header: "Actions",
        accessorKey: "id",
        enableSorting: false,
        enableColumnFilter: false,
        cell: function render({ row }: { row: Row<PopulatedReviewAssignment> }) {
          return (
            <HStack gap={1} justifyContent="center">
              <IconButton
                aria-label="Edit review assignment"
                onClick={() => {
                  openAssignModal(row.original);
                }}
                variant="ghost"
                size="sm"
              >
                <FaEdit />
              </IconButton>
              <PopConfirm
                triggerLabel="Delete review assignment"
                confirmHeader="Delete Review Assignment"
                confirmText="Are you sure you want to delete this review assignment?"
                onConfirm={async () => await handleDelete(row.original.id)}
                trigger={
                  <IconButton aria-label="Delete review assignment" colorPalette="red" variant="ghost" size="sm">
                    <FaTrash />
                  </IconButton>
                }
              />
            </HStack>
          );
        }
      });
    }

    return cols;
  }, [
    variant,
    handleDelete,
    openAssignModal,
    getReviewStatus,
    course.classes.time_zone,
    course_id,
    assignmentId,
    canManageReviews
  ]);
  const joinedSelect =
    "*, profiles!assignee_profile_id(*), rubrics(*), submissions(*, profiles!profile_id(*), assignment_groups(*, assignment_groups_members(*,profiles!profile_id(*))), assignments(*), submission_reviews!submission_reviews_submission_id_fkey(completed_at, grader, rubric_id, submission_id)), review_assignment_rubric_parts(*, rubric_parts!review_assignment_rubric_parts_rubric_part_id_fkey(id, name))";
  const [tableController, setTableController] =
    useState<TableController<"review_assignments", typeof joinedSelect, number>>();
  useEffect(() => {
    if (!classRealTimeController) return;

    if (!rubricsReady || canManageReviewsLoaded === undefined) {
      setTableController(undefined);
      return;
    }

    let query = supabase.from("review_assignments").select(joinedSelect).eq("assignment_id", Number(assignmentId));
    if (ownAssignmentsOnly) {
      query = query.eq("assignee_profile_id", myProfileId);
    }

    if (variant === "grading") {
      if (selfReviewRubric?.id != null) {
        query = query.not("rubric_id", "eq", selfReviewRubric.id);
      }
    } else {
      const selfRubricId = selfReviewRubric?.id;
      query = query.eq("rubric_id", selfRubricId ?? -1);
    }

    const tc = new TableController<"review_assignments", typeof joinedSelect, number>({
      query,
      client: supabase,
      table: "review_assignments",
      classRealTimeController,
      selectForSingleRow: joinedSelect,
      // A broadcast about another grader's assignment must not add it to this grader's list.
      realtimeFilter: ownAssignmentsOnly ? { assignee_profile_id: myProfileId } : undefined,
      debounceInterval: 1000
    });
    setTableController(tc);
    return () => {
      tc.close();
    };
  }, [
    classRealTimeController,
    supabase,
    assignmentId,
    variant,
    selfReviewRubric?.id,
    rubricsReady,
    canManageReviewsLoaded,
    ownAssignmentsOnly,
    myProfileId
  ]);

  const table = useTableControllerTable<
    "review_assignments",
    "*, profiles!assignee_profile_id(*), rubrics(*), submissions(*, profiles!profile_id(*), assignment_groups(*, assignment_groups_members(*,profiles!profile_id(*))), assignments(*), submission_reviews!submission_reviews_submission_id_fkey(completed_at, grader, rubric_id, submission_id)), review_assignment_rubric_parts(*, rubric_parts!review_assignment_rubric_parts_rubric_part_id_fkey(id, name))",
    number,
    PopulatedReviewAssignment
  >({
    columns,
    tableController,
    initialState: {
      pagination: {
        pageIndex: 0,
        pageSize: 100
      }
    }
  });

  const {
    getHeaderGroups,
    getRowModel,
    getState,
    setPageIndex,
    getCanPreviousPage,
    getCanNextPage,
    nextPage,
    previousPage,
    setPageSize,
    getPageCount,
    data,
    isLoading: isLoadingReviewAssignments,
    error
  } = table;

  const isError = !!error;

  // Keep table in sync when related tables change in realtime
  useEffect(() => {
    if (!classRealTimeController || !tableController) return;

    let isEffectActive = true;
    let debouncedRefetchTimeout: ReturnType<typeof setTimeout> | null = null;

    const debouncedRefetch = () => {
      if (debouncedRefetchTimeout) {
        return;
      }
      debouncedRefetchTimeout = setTimeout(() => {
        debouncedRefetchTimeout = null;
        if (isEffectActive && tableController) {
          void tableController.refetchAll();
        }
      }, 1000);
    };
    // When a submission_review changes, invalidate the matching review_assignment row (or refetch all as fallback)
    const unsubscribeSubmissionReviews = classRealTimeController.subscribeToTable("submission_reviews", (message) => {
      try {
        // Attempt targeted invalidation when we have enough data
        const data = message.data as { submission_id?: number; grader?: string; rubric_id?: number } | undefined;
        if (data && data.submission_id && data.grader && data.rubric_id) {
          const current = tableController.list().data as unknown as PopulatedReviewAssignment[];
          const match = current.find(
            (ra) =>
              ra.submission_id === data.submission_id &&
              ra.assignee_profile_id === data.grader &&
              ra.rubric_id === data.rubric_id
          );
          if (match?.id) {
            void tableController.invalidate(match.id);
            return;
          }
        }
        // Fallback to a lightweight full refresh
        debouncedRefetch();
      } catch {
        debouncedRefetch();
      }
    });

    // If rubric parts for a review assignment change, invalidate that review assignment row
    const unsubscribeReviewAssignmentRubricParts = classRealTimeController.subscribeToTable(
      "review_assignment_rubric_parts",
      (message) => {
        const data = message.data as { review_assignment_id?: number } | undefined;
        if (data?.review_assignment_id) {
          void tableController.invalidate(data.review_assignment_id as number);
        } else {
          debouncedRefetch();
        }
      }
    );

    // Keep in sync with direct changes to review_assignments
    const unsubscribeReviewAssignments = classRealTimeController.subscribeToTable("review_assignments", (message) => {
      try {
        if (message.operation === "INSERT" || message.operation === "UPDATE" || message.operation === "DELETE") {
          const assignmentIdNum = Number(assignmentId);
          const mData = message.data as { id?: number; assignment_id?: number } | undefined;
          if (mData?.assignment_id === assignmentIdNum && typeof mData.id === "number") {
            void tableController.invalidate(mData.id as number);
          } else if (typeof message.row_id === "number") {
            void tableController.invalidate(message.row_id as number);
          } else {
            debouncedRefetch();
          }
        }
      } catch {
        debouncedRefetch();
      }
    });

    return () => {
      isEffectActive = false;
      if (debouncedRefetchTimeout) {
        clearTimeout(debouncedRefetchTimeout);
      }
      unsubscribeSubmissionReviews();
      unsubscribeReviewAssignmentRubricParts();
      unsubscribeReviewAssignments();
    };
  }, [classRealTimeController, tableController, assignmentId]);

  // Generate filter options from data
  const filterOptions = useMemo(() => {
    if (!data || data.length === 0) return {};

    const base: Record<string, SelectOption[]> = {
      assignee: createFilterOptions(data, (row) => row.profiles?.name || row.assignee_profile_id),
      submission: createFilterOptions(data, (row) => {
        const submission = row.submissions;
        if (submission) {
          if (submission.assignment_groups?.name) return `Group: ${submission.assignment_groups.name}`;
          if (submission.profiles?.name) return submission.profiles.name;
          return `Submission ID: ${submission.id}`;
        }
        return "N/A";
      }),
      status: createFilterOptions(data, (row) => getReviewStatus(row)),
      "rubric-part": createFilterOptions(
        data,
        (row) =>
          row.review_assignment_rubric_parts
            ?.reduce((past: string, part) => {
              return past + part.rubric_parts.name + " ";
            }, "")
            ?.trim() ?? "All"
      )
    };

    if (variant === "grading") {
      base.rubric = createFilterOptions(data, (row) => row.rubrics?.name || "N/A");
      base.review_round = createFilterOptions(data, (row) => {
        const r = row.rubrics?.review_round;
        if (r === "self-review") return "Self-review";
        if (r === "grading-review") return "Grading";
        if (r === "meta-grading-review") return "Meta-grading";
        if (r === "code-walk") return "Code walk";
        return r ?? "N/A";
      });
    }

    return base;
  }, [data, createFilterOptions, getReviewStatus, variant]);

  const assignmentIdNumber = useMemo(() => Number(assignmentId), [assignmentId]);
  const staffProfileIds = useMemo(() => {
    // Match bulk-assign: exclude grader/instructor work from counts
    const roles = ["grader", "instructor"];
    return new Set(
      userRolesWithProfiles.rows
        ?.filter((r) => roles.includes((r.role as string) ?? ""))
        .map((r) => r.private_profile_id)
        .filter(Boolean) as string[]
    );
  }, [userRolesWithProfiles.rows]);
  const activeProfileIds = useMemo(() => {
    const map = new Map<string, boolean>();
    userRolesWithProfiles.rows?.forEach((r) => {
      if (r.private_profile_id) {
        map.set(r.private_profile_id, !r.disabled);
      }
    });
    return map;
  }, [userRolesWithProfiles.rows]);
  const groupMembersByGroupId = useMemo(() => {
    const map = new Map<number, string[]>();
    assignmentGroupsWithMembers.rows
      ?.filter((ag) => ag.assignment_id === assignmentIdNumber && ag.archived_at == null)
      .forEach((ag) => {
        const members = ag.assignment_groups_members?.map((m) => m.profile_id).filter(Boolean) as string[] | undefined;
        if (members && ag.id !== undefined && ag.id !== null) {
          map.set(ag.id, members);
        }
      });
    return map;
  }, [assignmentGroupsWithMembers.rows, assignmentIdNumber]);
  const unassignedSummary = useMemo(() => {
    const submissionsForAssignment = activeSubmissions?.filter((sub) => sub.assignment_id === assignmentIdNumber) ?? [];
    if (variant !== "grading" || !gradingRubric || submissionsForAssignment.length === 0) {
      return { total: submissionsForAssignment.length, unassigned: 0 };
    }

    const rubricPartIds = (gradingRubricParts ?? []).map((part) => part.id);
    const hasParts = rubricPartIds.length > 0;

    const memberIdsForSubmission = (submission: (typeof submissionsForAssignment)[number]) =>
      submission.assignment_group_id && groupMembersByGroupId.has(submission.assignment_group_id)
        ? groupMembersByGroupId.get(submission.assignment_group_id)!
        : submission.profile_id
          ? [submission.profile_id]
          : [];

    const isStaffSubmission = (submission: (typeof submissionsForAssignment)[number]) => {
      const memberIds = memberIdsForSubmission(submission);
      return memberIds.some((pid) => staffProfileIds.has(pid));
    };

    const hasAnyActiveMember = (submission: (typeof submissionsForAssignment)[number]) => {
      const memberIds = memberIdsForSubmission(submission);
      return memberIds.some((pid) => activeProfileIds.get(pid));
    };

    const filteredSubmissions = submissionsForAssignment.filter(
      (submission) => !isStaffSubmission(submission) && hasAnyActiveMember(submission)
    );

    const unassignedCount = filteredSubmissions.filter((submission) => {
      const matches =
        data?.filter((ra) => ra.rubric_id === gradingRubric.id && ra.submission_id === submission.id) ?? [];

      if (matches.length === 0) {
        return true;
      }

      if (!hasParts) {
        return false;
      }

      if (matches.some((ra) => !ra.review_assignment_rubric_parts || ra.review_assignment_rubric_parts.length === 0)) {
        return false;
      }

      const covered = new Set<number>();
      matches.forEach((ra) => {
        ra.review_assignment_rubric_parts?.forEach((part) => {
          if (part.rubric_part_id) {
            covered.add(part.rubric_part_id);
          } else if (part.rubric_parts?.id) {
            covered.add(part.rubric_parts.id);
          }
        });
      });

      const hasUnassignedParts = rubricPartIds.some((pid) => !covered.has(pid));
      return hasUnassignedParts;
    }).length;

    return { total: filteredSubmissions.length, unassigned: unassignedCount };
  }, [
    variant,
    activeSubmissions,
    assignmentIdNumber,
    data,
    gradingRubric,
    gradingRubricParts,
    groupMembersByGroupId,
    staffProfileIds,
    activeProfileIds
  ]);

  const currentRows = getRowModel().rows;
  const rowWindow = useVirtualizedRowWindow(currentRows, {
    estimatedRowHeight: 72,
    minRowsForVirtualization: 80
  });
  const visibleColumnCount = useMemo(
    () => columns.filter((c) => c.id !== "assignment_id_filter_col").length,
    [columns]
  );
  if (!rubricsReady || isLoadingReviewAssignments) {
    return <Spinner />;
  }

  if (variant === "self-review" && selfReviewRubric == null) {
    return (
      <Text fontSize="sm" color="fg.muted">
        This assignment has no self-review rubric configured.
      </Text>
    );
  }

  if (isError) {
    return <Text color="red.500">Error loading reviews: {error?.message}</Text>;
  }
  const hasUnassigned = variant === "grading" && unassignedSummary.unassigned > 0;

  const tableTitle = variant === "self-review" ? "Self-review assignments" : "Grading review assignments";

  return (
    <VStack align="stretch" w="100%">
      <HStack justifyContent="space-between" alignItems="center" mb={4}>
        <Text fontSize="lg" fontWeight="bold">
          {tableTitle}
        </Text>
        <Button onClick={exportToCSV} size="sm" variant="outline" loading={isExporting}>
          <FaDownload style={{ marginRight: "8px" }} />
          Export CSV
        </Button>
      </HStack>
      {variant === "grading" && (
        <Alert status={hasUnassigned ? "warning" : "success"} variant="subtle" mb={4}>
          {unassignedSummary.total === 0
            ? "No active submissions yet for this assignment."
            : hasUnassigned
              ? `${unassignedSummary.unassigned} of ${unassignedSummary.total} active submissions still need grading assignments.`
              : "All active submissions currently have grading assignments. Use the Bulk Assign Grading button to assign reviews to submissions that have not yet been assigned."}
        </Alert>
      )}
      <VStack
        align="stretch"
        borderWidth="1px"
        borderRadius="md"
        ref={rowWindow.containerRef}
        onScroll={rowWindow.onScroll}
        overflowY="auto"
        maxH="70vh"
      >
        <Table.Root>
          <Table.Header>
            {getHeaderGroups().map((headerGroup) => (
              <Table.Row bg="bg.subtle" key={headerGroup.id}>
                {headerGroup.headers
                  .filter((h) => h.id !== "assignment_id_filter_col")
                  .map((header) => (
                    <Table.ColumnHeader key={header.id}>
                      {header.isPlaceholder ? null : (
                        <>
                          <Text
                            onClick={header.column.getToggleSortingHandler()}
                            cursor={header.column.getCanSort() ? "pointer" : "default"}
                            textAlign={header.column.id === "actions" ? "center" : undefined}
                            title={header.column.getCanSort() ? `Sort by ${header.column.id}` : undefined}
                          >
                            {flexRender(header.column.columnDef.header, header.getContext())}
                            {{
                              asc: " 🔼",
                              desc: " 🔽"
                            }[header.column.getIsSorted() as string] ?? null}
                          </Text>
                          {header.column.getCanFilter() ? (
                            <Select
                              isMulti
                              size="sm"
                              placeholder={`Filter ${typeof header.column.columnDef.header === "string" ? header.column.columnDef.header : header.column.id}`}
                              options={filterOptions[header.column.id as keyof typeof filterOptions] || []}
                              value={((header.column.getFilterValue() as string[]) || []).map((val) => ({
                                value: val,
                                label: val
                              }))}
                              onChange={(selectedOptions: MultiValue<SelectOption>) => {
                                const values = selectedOptions.map((option) => option.value);
                                header.column.setFilterValue(values.length > 0 ? values : undefined);
                              }}
                              aria-label={`Filter by ${typeof header.column.columnDef.header === "string" ? header.column.columnDef.header : header.column.id}`}
                              chakraStyles={{
                                container: (provided) => ({
                                  ...provided,
                                  marginTop: "4px"
                                })
                              }}
                            />
                          ) : null}
                        </>
                      )}
                    </Table.ColumnHeader>
                  ))}
              </Table.Row>
            ))}
          </Table.Header>
          <Table.Body>
            {rowWindow.shouldVirtualize && rowWindow.paddingTop > 0 ? (
              <Table.Row>
                <Table.Cell colSpan={visibleColumnCount} p={0} border="none" h={`${rowWindow.paddingTop}px`} />
              </Table.Row>
            ) : null}
            {rowWindow.visibleRows.map((row) => (
              <Table.Row key={row.id}>
                {row
                  .getVisibleCells()
                  .filter((cell) => cell.column.id !== "assignment_id_filter_col")
                  .map((cell) => (
                    <Table.Cell key={cell.id} textAlign={cell.column.id === "actions" ? "center" : undefined}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </Table.Cell>
                  ))}
              </Table.Row>
            ))}
            {rowWindow.shouldVirtualize && rowWindow.paddingBottom > 0 ? (
              <Table.Row>
                <Table.Cell colSpan={visibleColumnCount} p={0} border="none" h={`${rowWindow.paddingBottom}px`} />
              </Table.Row>
            ) : null}
          </Table.Body>
        </Table.Root>
      </VStack>
      {currentRows.length === 0 && (
        <EmptyState.Root size={"md"}>
          <EmptyState.Content>
            <EmptyState.Indicator>
              <MdOutlineAssignment />
            </EmptyState.Indicator>
            <VStack textAlign="center">
              <EmptyState.Title>No review assignments</EmptyState.Title>
              <EmptyState.Description>
                {variant === "self-review"
                  ? "No self-review assignments yet for this homework."
                  : "There aren&apos;t any grading review assignments for this homework yet."}
              </EmptyState.Description>
            </VStack>
          </EmptyState.Content>
        </EmptyState.Root>
      )}
      <HStack mt={4} gap={2} justifyContent="space-between" alignItems="center" width="100%">
        <HStack gap={2}>
          <Button size="sm" onClick={() => setPageIndex(0)} disabled={!getCanPreviousPage()}>
            {"<<"}
          </Button>
          <Button size="sm" onClick={() => previousPage()} disabled={!getCanPreviousPage()}>
            {"<"}
          </Button>
          <Button size="sm" onClick={() => nextPage()} disabled={!getCanNextPage()}>
            {">"}
          </Button>
          <Button size="sm" onClick={() => setPageIndex(getPageCount() - 1)} disabled={!getCanNextPage()}>
            {">>"}
          </Button>
        </HStack>

        <HStack gap={2} alignItems="center">
          <Text whiteSpace="nowrap">
            Page{" "}
            <strong>
              {getState().pagination.pageIndex + 1} of {getPageCount()}
            </strong>
          </Text>
          <Text whiteSpace="nowrap">| Go to page:</Text>
          <Input
            type="number"
            defaultValue={getState().pagination.pageIndex + 1}
            min={1}
            max={getPageCount() || 1}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              const page = e.target.value ? Number(e.target.value) - 1 : 0;
              const newPageIndex = Math.max(0, Math.min(page, getPageCount() > 0 ? getPageCount() - 1 : 0));
              setPageIndex(newPageIndex);
            }}
            width="60px"
            size="sm"
            textAlign="center"
            aria-label="Go to page number"
          />
        </HStack>
        <NativeSelect.Root
          title="Select number of reviews to display per page"
          aria-label="Select page size to show"
          width="120px"
          size="sm"
        >
          <NativeSelect.Field
            id={`page-size-select-reviews-${variant}`}
            title="Select page size"
            aria-label="Select number of items per page"
            value={getState().pagination.pageSize}
            onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
              setPageSize(Number(e.target.value));
            }}
          >
            {[10, 20, 30, 40, 50, 100, 1000].map((pageSizeOption) => (
              <option key={pageSizeOption} value={pageSizeOption}>
                Show {pageSizeOption}
              </option>
            ))}
          </NativeSelect.Field>
        </NativeSelect.Root>
      </HStack>
    </VStack>
  );
}
