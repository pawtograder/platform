"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { AdjustDueDateDialog } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/due-date-exceptions/page";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import {
  useAllStudentProfiles,
  useClassSections,
  useCourse,
  useCourseController,
  useIsDroppedStudent,
  useLabSections,
  useUserRolesWithProfiles
} from "@/hooks/useCourseController";
import { useUserProfile } from "@/hooks/useUserProfiles";
import { sectionTimeZoneLabel } from "@/lib/timezoneUtils";
import {
  useListTableControllerValues,
  useTableControllerTableValues,
  useTableControllerValueById
} from "@/lib/TableController";
import type { Assignment, AssignmentGroupWithMembersAndMentor, LabSection } from "@/utils/supabase/DatabaseTypes";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { useCapability, useClassProfiles } from "@/hooks/useClassProfiles";
import { Badge, Box, Button, Card, HStack, Heading, Separator, Skeleton, Table, Text, VStack } from "@chakra-ui/react";
import { Select as ChakraReactSelect, OptionBase } from "chakra-react-select";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FaBookOpen, FaChalkboardTeacher, FaEye, FaUsers } from "react-icons/fa";
import { MdOutlineScience } from "react-icons/md";

type HelpRequest = {
  id: number;
  created_at: string;
  help_queue: number;
  request: string;
  assignee: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  is_private: boolean;
  status: string;
};

type HelpMessage = {
  id: number;
  created_at: string;
  author: string;
  message: string;
  instructors_only: boolean;
  help_request_id: number;
};

type DiscussionThreadLite = {
  id: number;
  created_at: string;
  subject: string;
  body: string;
  instructors_only: boolean;
  parent: number | null;
  root: number;
  topic_id: number;
};

type AssignmentSummary = {
  assignment_id: number;
  title: string;
  release_date: string;
  effective_due_date: string | null;
  submission_id: number | null;
  submission_timestamp: string | null;
  submission_ordinal: number | null;
  autograder_score: number | null;
  total_score: number | null;
  total_points: number | null;
};

type PrivateGrade = {
  gradebook_column_id: number;
  score: number | null;
  score_override: number | null;
  released: boolean;
  incomplete_values: Record<string, unknown> | null;
};

type StudentSummary = {
  help_requests: HelpRequest[];
  help_messages: HelpMessage[];
  discussion_posts: DiscussionThreadLite[];
  discussion_replies: DiscussionThreadLite[];
  assignments: AssignmentSummary[];
  grades_private: PrivateGrade[];
};

function AdjustDueDateCell({ assignmentId, studentId }: { assignmentId: number; studentId: string }) {
  const { assignments } = useCourseController();
  const assignment = useTableControllerValueById(assignments, assignmentId) as Assignment | undefined;
  if (!assignment) return null;
  return <AdjustDueDateDialog student_id={studentId} assignment={assignment} />;
}

export default function StudentPage() {
  const { course_id, student_id } = useParams();
  const router = useRouter();
  const controller = useCourseController();
  const { time_zone: courseTimeZone } = useCourse();
  const { client, gradebookColumns, assignmentGroupsWithMembers } = controller;
  const { realRole, isViewingAsStudent, enterViewAs } = useClassProfiles();
  // The gradebook's private grades follow manage_gradebook (#1010); get_student_summary leaves them
  // out otherwise. Instructors hold every capability; realRole keeps their card if the lookup fails.
  const canManageGradebook = useCapability("manage_gradebook") || realRole === "instructor";
  const [studentSummary, setStudentSummary] = useState<StudentSummary | null>(null);
  const columns = useTableControllerTableValues(gradebookColumns);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const studentProfile = useUserProfile(
    typeof student_id === "string" ? student_id : Array.isArray(student_id) ? student_id[0] : ""
  );
  const isDroppedStudent = useIsDroppedStudent(student_id as string);
  const allStudents = useAllStudentProfiles();
  const labSections = useLabSections();
  const classSections = useClassSections();
  const assignmentGroups = useTableControllerTableValues(assignmentGroupsWithMembers);
  const userRoles = useUserRolesWithProfiles();
  const profiles = useTableControllerTableValues(controller.profiles);

  const studentRoleForPage = useMemo(() => {
    const sid = student_id as string;
    return userRoles.find((role) => role.private_profile_id === sid || role.public_profile_id === sid);
  }, [userRoles, student_id]);

  const studentEmail =
    studentRoleForPage?.users && !Array.isArray(studentRoleForPage.users) ? studentRoleForPage.users.email : null;

  // Lecture section (Canvas/SIS section), if enrolled in one
  const lectureSection = useMemo(() => {
    if (!studentRoleForPage?.class_section_id) return null;
    return classSections.find((s) => s.id === studentRoleForPage.class_section_id) ?? null;
  }, [studentRoleForPage?.class_section_id, classSections]);

  // Get student's lab section
  const studentLabSection = useMemo(() => {
    if (!studentRoleForPage?.lab_section_id) return null;
    return labSections.find((section) => section.id === studentRoleForPage.lab_section_id) || null;
  }, [studentRoleForPage?.lab_section_id, labSections]);

  const assignmentGroupByAssignmentId = useMemo(() => {
    const sid = student_id as string;
    const map = new Map<number, AssignmentGroupWithMembersAndMentor>();
    for (const g of assignmentGroups as AssignmentGroupWithMembersAndMentor[]) {
      if (!g.assignment_groups_members?.some((m) => m.profile_id === sid)) continue;
      map.set(g.assignment_id, g);
    }
    return map;
  }, [assignmentGroups, student_id]);

  // Get lab section leaders
  const labSectionLeadersFilter = useCallback(
    (leader: { lab_section_id: number }) => leader.lab_section_id === studentLabSection?.id,
    [studentLabSection?.id]
  );
  const sectionLeaders = useListTableControllerValues(controller.labSectionLeaders, labSectionLeadersFilter);

  // Create a map from profile_id to profile name
  const profileIdToName = useMemo(() => {
    const map = new Map<string, string>();
    profiles.forEach((profile) => {
      if (profile.name) {
        map.set(profile.id, profile.name);
      }
    });
    return map;
  }, [profiles]);

  // Get leader names
  const leaderNames = useMemo(() => {
    return sectionLeaders
      .map((leader) => profileIdToName.get(leader.profile_id))
      .filter((name): name is string => name !== null && name !== undefined);
  }, [sectionLeaders, profileIdToName]);

  // Count students in the lab section
  const studentCount = useMemo(() => {
    if (!studentLabSection) return 0;
    return userRoles.filter(
      (role) => role.role === "student" && !role.disabled && role.lab_section_id === studentLabSection.id
    ).length;
  }, [userRoles, studentLabSection]);

  // Helper to format schedule
  const formatSchedule = (section: LabSection) => {
    const day = section.day_of_week ? section.day_of_week.charAt(0).toUpperCase() + section.day_of_week.slice(1) : "";
    const startTime = section.start_time
      ? new Date(`2000-01-01T${section.start_time}`).toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
          hour12: true
        })
      : "";
    const endTime = section.end_time
      ? new Date(`2000-01-01T${section.end_time}`).toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
          hour12: true
        })
      : "";

    if (day && startTime) {
      const zone = sectionTimeZoneLabel(section.time_zone, courseTimeZone);
      return `${day} ${startTime}${endTime ? ` - ${endTime}` : ""}${zone ? ` ${zone}` : ""}`;
    }
    return "";
  };
  useEffect(() => {
    if (!client) return;
    let mounted = true;
    const fetchStudentSummary = async () => {
      setIsLoading(true);
      const { data, error } = await client.rpc("get_student_summary", {
        p_class_id: parseInt(course_id as string, 10),
        p_student_profile_id: student_id as string
      });
      if (error) {
        if (mounted) {
          setStudentSummary(null);
          setIsLoading(false);
        }
        return;
      }
      if (data && mounted) {
        setStudentSummary(data as StudentSummary);
      } else if (mounted) {
        setStudentSummary(null);
      }
      if (mounted) {
        setIsLoading(false);
      }
    };
    fetchStudentSummary();
    return () => {
      mounted = false;
    };
  }, [client, course_id, student_id]);

  const renderEmptyState = (label: string) => <Text color="fg.muted">No {label}.</Text>;

  type GradebookColumnRow = Database["public"]["Tables"]["gradebook_columns"]["Row"];
  const columnsById = useMemo(() => {
    const byId = new Map<number, GradebookColumnRow>();
    columns.forEach((col) => {
      const c = col as unknown as GradebookColumnRow;
      byId.set(c.id as number, c);
    });
    return byId;
  }, [columns]);

  const sortedPrivateGrades = useMemo(() => {
    if (!studentSummary) return [] as PrivateGrade[];
    const list = [...studentSummary.grades_private];
    list.sort((a, b) => {
      const sa = columnsById.get(a.gradebook_column_id)?.sort_order ?? Number.MAX_SAFE_INTEGER;
      const sb = columnsById.get(b.gradebook_column_id)?.sort_order ?? Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return a.gradebook_column_id - b.gradebook_column_id;
    });
    return list;
  }, [studentSummary, columnsById]);

  const canEnterViewAs =
    realRole === "instructor" &&
    !isViewingAsStudent &&
    !isDroppedStudent &&
    studentRoleForPage?.role === "student" &&
    !studentRoleForPage?.disabled;

  return (
    <VStack align="stretch" gap={6} px={{ base: 2, md: 4 }} py={4} role="region" aria-label="Student Summary">
      <HStack justify="space-between" w="full" align="center" wrap="wrap" gap={3}>
        <HStack gap={3} align="center" wrap="wrap">
          <Heading size="lg">Student Summary</Heading>
          {isDroppedStudent && (
            <Text color="fg.inverted" bg="bg.inverted">
              (Dropped)
            </Text>
          )}
          <Box minW={{ base: "240px", md: "320px" }}>
            <ChakraReactSelect
              aria-label="Select student"
              isClearable={false}
              size="sm"
              value={studentProfile ? { label: studentProfile.name || "Student", value: studentProfile.id } : undefined}
              options={allStudents.map((s) => ({ label: s.name || `User ${s.id}`, value: s.id }))}
              onChange={(opt) => {
                const nextId = (opt as OptionBase & { value: string })?.value;
                if (!nextId) return;
                router.push(`/course/${course_id}/manage/student/${nextId}`);
              }}
            />
          </Box>
        </HStack>
        {canEnterViewAs && (
          <Button
            aria-label="View as this student"
            colorPalette="orange"
            variant="solid"
            size="sm"
            onClick={() => enterViewAs(student_id as string)}
          >
            <FaEye />
            View as this student
          </Button>
        )}
      </HStack>

      {studentEmail && (
        <Text fontSize="sm" color="fg.muted">
          {studentEmail}
        </Text>
      )}

      {/* Lecture section (e.g. Canvas), if enrolled */}
      {lectureSection && (
        <Card.Root size="sm" variant="subtle">
          <Card.Body p={3}>
            <HStack gap={2} mb={2}>
              <FaBookOpen />
              <Text fontWeight="medium" fontSize="sm">
                Lecture section
              </Text>
            </HStack>
            <VStack align="start" gap={1}>
              <Text fontWeight="medium" fontSize="sm">
                {lectureSection.name}
              </Text>
              {lectureSection.meeting_times && (
                <Text fontSize="xs" color="fg.muted">
                  {lectureSection.meeting_times}
                  {sectionTimeZoneLabel(lectureSection.time_zone, courseTimeZone) &&
                    ` ${sectionTimeZoneLabel(lectureSection.time_zone, courseTimeZone)}`}
                </Text>
              )}
              {lectureSection.meeting_location && (
                <Text fontSize="xs" color="fg.muted">
                  {lectureSection.meeting_location}
                </Text>
              )}
            </VStack>
          </Card.Body>
        </Card.Root>
      )}

      {/* Lab Section Card */}
      {studentLabSection && (
        <Card.Root size="sm" variant="subtle">
          <Card.Body p={3}>
            <HStack gap={2} mb={2}>
              <MdOutlineScience />
              <Text fontWeight="medium" fontSize="sm">
                Lab Section
              </Text>
            </HStack>
            <VStack align="start" gap={1}>
              <Text fontWeight="medium" fontSize="sm">
                {studentLabSection.name}
              </Text>
              <Text fontSize="xs" color="fg.muted">
                {formatSchedule(studentLabSection)}
                {studentLabSection.meeting_location && ` • ${studentLabSection.meeting_location}`}
              </Text>
              {leaderNames.length > 0 && (
                <HStack gap={1}>
                  <FaChalkboardTeacher size={12} />
                  <Text fontSize="xs" color="fg.muted">
                    {leaderNames.join(", ")}
                  </Text>
                </HStack>
              )}
              <HStack gap={1}>
                <FaUsers size={12} />
                <Text fontSize="xs" color="fg.muted">
                  {studentCount} student{studentCount !== 1 ? "s" : ""}
                </Text>
              </HStack>
            </VStack>
          </Card.Body>
        </Card.Root>
      )}

      <Card.Root>
        <Card.Header>
          <Heading size="md">Assignments</Heading>
        </Card.Header>
        <Separator />
        <Card.Body>
          {isLoading ? (
            <Skeleton height="220px" />
          ) : studentSummary && studentSummary.assignments.length > 0 ? (
            <Box role="region" aria-label="Assignments table" overflowX="auto">
              <Table.Root variant="outline" size="sm" width="100%">
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>Title</Table.ColumnHeader>
                    <Table.ColumnHeader minW={{ md: "200px" }}>Group</Table.ColumnHeader>
                    <Table.ColumnHeader textAlign="right">Submission #</Table.ColumnHeader>
                    <Table.ColumnHeader>Submission Time</Table.ColumnHeader>
                    <Table.ColumnHeader textAlign="right">Autograder Score</Table.ColumnHeader>
                    <Table.ColumnHeader textAlign="right">Total Score</Table.ColumnHeader>
                    <Table.ColumnHeader>Due Date</Table.ColumnHeader>
                    <Table.ColumnHeader></Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {studentSummary.assignments.map((a) => {
                    const group = assignmentGroupByAssignmentId.get(a.assignment_id);
                    const mateNames =
                      group?.assignment_groups_members
                        ?.filter((m) => m.profile_id !== (student_id as string))
                        .map((m) => profileIdToName.get(m.profile_id))
                        .filter((n): n is string => !!n) ?? [];
                    const mentorName =
                      group?.mentor_profile_id && group.mentor && !Array.isArray(group.mentor)
                        ? group.mentor.name
                        : null;
                    return (
                      <Table.Row key={a.assignment_id}>
                        <Table.Cell
                          maxW={{ base: 56, md: 96 }}
                          overflow="hidden"
                          textOverflow="ellipsis"
                          whiteSpace="nowrap"
                        >
                          {a.submission_id ? (
                            <Link
                              href={`/course/${course_id}/assignments/${a.assignment_id}/submissions/${a.submission_id}`}
                            >
                              {a.title}
                            </Link>
                          ) : (
                            a.title
                          )}
                        </Table.Cell>
                        <Table.Cell fontSize="xs" verticalAlign="top">
                          {group ? (
                            <VStack align="start" gap={0.5}>
                              <ReportBlock>
                                <Text fontWeight="medium">{group.name}</Text>
                              </ReportBlock>
                              {mateNames.length > 0 && <Text color="fg.muted">With: {mateNames.join(", ")}</Text>}
                              {mentorName && <Text color="fg.muted">Mentor: {mentorName}</Text>}
                            </VStack>
                          ) : (
                            <Text color="fg.muted">—</Text>
                          )}
                        </Table.Cell>
                        <Table.Cell textAlign="right">
                          {a.submission_id && a.submission_ordinal != null ? (
                            <Link
                              href={`/course/${course_id}/assignments/${a.assignment_id}/submissions/${a.submission_id}`}
                            >
                              #{a.submission_ordinal}
                            </Link>
                          ) : (
                            "—"
                          )}
                        </Table.Cell>
                        <Table.Cell>
                          {a.submission_id ? (
                            <Link
                              href={`/course/${course_id}/assignments/${a.assignment_id}/submissions/${a.submission_id}`}
                            >
                              {a.submission_timestamp ? (
                                <TimeZoneAwareDate date={a.submission_timestamp} format="compact" />
                              ) : (
                                "—"
                              )}
                            </Link>
                          ) : a.submission_timestamp ? (
                            <TimeZoneAwareDate date={a.submission_timestamp} format="compact" />
                          ) : (
                            "—"
                          )}
                        </Table.Cell>
                        <ReportBlock>
                          <Table.Cell textAlign="right">
                            {a.submission_id ? (
                              <Link
                                href={`/course/${course_id}/assignments/${a.assignment_id}/submissions/${a.submission_id}`}
                              >
                                {a.autograder_score ?? "—"}
                              </Link>
                            ) : (
                              (a.autograder_score ?? "—")
                            )}
                          </Table.Cell>
                        </ReportBlock>
                        <ReportBlock>
                          <Table.Cell textAlign="right">
                            {a.submission_id ? (
                              <Link
                                href={`/course/${course_id}/assignments/${a.assignment_id}/submissions/${a.submission_id}`}
                              >
                                {a.total_score ?? "—"} / {a.total_points ?? "—"}
                              </Link>
                            ) : (
                              (a.total_score ?? "—")
                            )}
                          </Table.Cell>
                        </ReportBlock>
                        <Table.Cell>
                          {a.effective_due_date ? (
                            a.submission_id ? (
                              <Link
                                href={`/course/${course_id}/assignments/${a.assignment_id}/submissions/${a.submission_id}`}
                              >
                                <TimeZoneAwareDate date={a.effective_due_date} format="compact" />
                              </Link>
                            ) : (
                              <TimeZoneAwareDate date={a.effective_due_date} format="compact" />
                            )
                          ) : (
                            "—"
                          )}
                        </Table.Cell>
                        <Table.Cell>
                          <AdjustDueDateCell assignmentId={a.assignment_id} studentId={student_id as string} />
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table.Root>
            </Box>
          ) : (
            renderEmptyState("assignments")
          )}
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <HStack justify="space-between" w="full">
            <Heading size="md">Help Requests</Heading>
            {isLoading ? (
              <Skeleton height="20px" width="120px" />
            ) : (
              <Badge>{studentSummary?.help_requests.length ?? 0}</Badge>
            )}
          </HStack>
        </Card.Header>
        <Separator />
        <Card.Body>
          {isLoading ? (
            <Skeleton height="180px" />
          ) : studentSummary && studentSummary.help_requests.length > 0 ? (
            <Box role="region" aria-label="Help requests table" overflowX="auto">
              <Table.Root variant="outline" size="sm" width="100%">
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>ID</Table.ColumnHeader>
                    <Table.ColumnHeader>Created</Table.ColumnHeader>
                    <Table.ColumnHeader>Request</Table.ColumnHeader>
                    <Table.ColumnHeader>Assignee</Table.ColumnHeader>
                    <Table.ColumnHeader>Status</Table.ColumnHeader>
                    <Table.ColumnHeader>Resolved</Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {studentSummary.help_requests.map((req) => (
                    <Table.Row key={req.id} aria-label={`Help request ${req.id}`}>
                      <Table.Cell>
                        <Link href={`/course/${course_id}/manage/office-hours/request/${req.id}`}>#{req.id}</Link>
                      </Table.Cell>
                      <Table.Cell>
                        <TimeZoneAwareDate date={req.created_at} format="compact" />
                      </Table.Cell>
                      <Table.Cell
                        maxW={{ base: 56, md: 96 }}
                        overflow="hidden"
                        textOverflow="ellipsis"
                        whiteSpace="nowrap"
                      >
                        <ReportBlock>
                          <Link href={`/course/${course_id}/manage/office-hours/request/${req.id}`}>{req.request}</Link>
                        </ReportBlock>
                      </Table.Cell>
                      <Table.Cell>{req.assignee ?? "—"}</Table.Cell>
                      <Table.Cell>
                        <Badge>{req.status}</Badge>
                      </Table.Cell>
                      <Table.Cell>
                        {req.resolved_at ? <TimeZoneAwareDate date={req.resolved_at} format="compact" /> : "—"}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Box>
          ) : (
            renderEmptyState("help requests")
          )}
        </Card.Body>
      </Card.Root>

      {/* <Card.Root>
        <Card.Header>
          <HStack justify="space-between" w="full">
            <Heading size="md">Help Messages</Heading>
            {isLoading ? <Skeleton height="20px" width="120px" /> : <Badge>{studentSummary?.help_messages.length ?? 0}</Badge>}
          </HStack>
        </Card.Header>
        <Separator />
        <Card.Body>
          {isLoading ? (
            <Skeleton height="180px" />
          ) : (studentSummary && studentSummary.help_messages.length > 0 ? (
            <Box role="region" aria-label="Help messages table" overflowX="auto">
              <Table.Root variant="outline" size="sm" width="100%">
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>ID</Table.ColumnHeader>
                    <Table.ColumnHeader>Created</Table.ColumnHeader>
                    <Table.ColumnHeader>Author</Table.ColumnHeader>
                    <Table.ColumnHeader>Message</Table.ColumnHeader>
                    <Table.ColumnHeader>Instructors Only</Table.ColumnHeader>
                    <Table.ColumnHeader>Help Request</Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {studentSummary.help_messages.map((msg) => (
                    <Table.Row key={msg.id}>
                      <Table.Cell>
                        <Link href={`/course/${course_id}/manage/office-hours/request/${msg.help_request_id}`}>#{msg.id}</Link>
                      </Table.Cell>
                      <Table.Cell>{new Date(msg.created_at).toLocaleString()}</Table.Cell>
                      <Table.Cell>{msg.author}</Table.Cell>
                      <ReportBlock><Table.Cell maxW={{ base: 56, md: 96 }} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{msg.message}</Table.Cell></ReportBlock>
                      <Table.Cell>{msg.instructors_only ? "Yes" : "No"}</Table.Cell>
                      <Table.Cell>
                        <Link href={`/course/${course_id}/manage/office-hours/request/${msg.help_request_id}`}>#{msg.help_request_id}</Link>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Box>
          ) : (
            renderEmptyState("help messages")
          ))}
        </Card.Body>
      </Card.Root> */}

      <Card.Root>
        <Card.Header>
          <Heading size="md">Discussion Posts</Heading>
        </Card.Header>
        <Separator />
        <Card.Body>
          {isLoading ? (
            <Skeleton height="160px" />
          ) : studentSummary && studentSummary.discussion_posts.length > 0 ? (
            <Box role="region" aria-label="Discussion posts table" overflowX="auto">
              <Table.Root variant="outline" size="sm" width="100%">
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>ID</Table.ColumnHeader>
                    <Table.ColumnHeader>Created</Table.ColumnHeader>
                    <Table.ColumnHeader>Subject</Table.ColumnHeader>
                    <Table.ColumnHeader>Instructors Only</Table.ColumnHeader>
                    <Table.ColumnHeader>Topic</Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {studentSummary.discussion_posts.map((post) => (
                    <Table.Row key={post.id}>
                      <Table.Cell>
                        <Link href={`/course/${course_id}/discussion/${post.id}`}>#{post.id}</Link>
                      </Table.Cell>
                      <Table.Cell>
                        <TimeZoneAwareDate date={post.created_at} format="compact" />
                      </Table.Cell>
                      <Table.Cell
                        maxW={{ base: 56, md: 96 }}
                        overflow="hidden"
                        textOverflow="ellipsis"
                        whiteSpace="nowrap"
                      >
                        <ReportBlock>
                          <Link href={`/course/${course_id}/discussion/${post.id}`}>{post.subject}</Link>
                        </ReportBlock>
                      </Table.Cell>
                      <Table.Cell>{post.instructors_only ? "Yes" : "No"}</Table.Cell>
                      <Table.Cell>{post.topic_id}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Box>
          ) : (
            renderEmptyState("discussion posts")
          )}
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Heading size="md">Discussion Replies</Heading>
        </Card.Header>
        <Separator />
        <Card.Body>
          {isLoading ? (
            <Skeleton height="160px" />
          ) : studentSummary && studentSummary.discussion_replies.length > 0 ? (
            <Box role="region" aria-label="Discussion replies table" overflowX="auto">
              <Table.Root variant="outline" size="sm" width="100%">
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>ID</Table.ColumnHeader>
                    <Table.ColumnHeader>Created</Table.ColumnHeader>
                    <Table.ColumnHeader>Body</Table.ColumnHeader>
                    <Table.ColumnHeader>Instructors Only</Table.ColumnHeader>
                    <Table.ColumnHeader>Root</Table.ColumnHeader>
                    <Table.ColumnHeader>Parent</Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {studentSummary.discussion_replies.map((reply) => (
                    <Table.Row key={reply.id}>
                      <Table.Cell>
                        <Link href={`/course/${course_id}/discussion/${reply.root}`}>#{reply.id}</Link>
                      </Table.Cell>
                      <Table.Cell>
                        <TimeZoneAwareDate date={reply.created_at} format="compact" />
                      </Table.Cell>
                      <Table.Cell
                        maxW={{ base: 56, md: 96 }}
                        overflow="hidden"
                        textOverflow="ellipsis"
                        whiteSpace="nowrap"
                      >
                        <ReportBlock>
                          <Link href={`/course/${course_id}/discussion/${reply.root}`}>{reply.body}</Link>
                        </ReportBlock>
                      </Table.Cell>
                      <Table.Cell>{reply.instructors_only ? "Yes" : "No"}</Table.Cell>
                      <Table.Cell>{reply.root}</Table.Cell>
                      <Table.Cell>{reply.parent}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Box>
          ) : (
            renderEmptyState("discussion replies")
          )}
        </Card.Body>
      </Card.Root>

      {canManageGradebook && (
        <Card.Root>
          <Card.Header>
            <Heading size="md">Grades</Heading>
          </Card.Header>
          <Separator />
          <Card.Body>
            {isLoading ? (
              <Skeleton height="180px" />
            ) : studentSummary && studentSummary.grades_private.length > 0 ? (
              <Box role="region" aria-label="Private grades table" overflowX="auto">
                <Table.Root variant="outline" size="sm" width="100%">
                  <Table.Header>
                    <Table.Row>
                      <Table.ColumnHeader>Column</Table.ColumnHeader>
                      <Table.ColumnHeader textAlign="right">Score</Table.ColumnHeader>
                      <Table.ColumnHeader textAlign="right">Max</Table.ColumnHeader>
                      <Table.ColumnHeader>Released</Table.ColumnHeader>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {sortedPrivateGrades.map((g) => (
                      <Table.Row key={`${g.gradebook_column_id}`}>
                        <Table.Cell>{columnsById.get(g.gradebook_column_id)?.name ?? g.gradebook_column_id}</Table.Cell>
                        <ReportBlock>
                          <Table.Cell textAlign="right">{g.score_override ?? g.score ?? "—"}</Table.Cell>
                        </ReportBlock>
                        <Table.Cell textAlign="right">
                          {columnsById.get(g.gradebook_column_id)?.max_score ?? "—"}
                        </Table.Cell>
                        <Table.Cell>{g.released ? "Yes" : "No"}</Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table.Root>
              </Box>
            ) : (
              renderEmptyState("private grades")
            )}
          </Card.Body>
        </Card.Root>
      )}
    </VStack>
  );
}
