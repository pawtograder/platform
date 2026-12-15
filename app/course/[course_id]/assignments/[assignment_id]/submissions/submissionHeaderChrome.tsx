"use client";

import { AssignmentDueDate } from "@/components/ui/assignment-due-date";
import AssignmentGradingToolbar from "@/components/ui/assignment-grading-toolbar";
import { SurveyStatusBanner } from "@/components/ui/survey-status-banner";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { Assignment } from "@/utils/supabase/DatabaseTypes";
import { Box, Heading, HStack, VStack } from "@chakra-ui/react";
import { useParams } from "next/navigation";

/**
 * The parts of the submission header that differ between the staff and student views.
 *
 * A client component rather than a branch in the server layout because the Test Assignment
 * self-preview is client state: staff toggling it must see the student's chrome (their due date and
 * survey status) in place of the grading toolbar, and a server-rendered branch cannot respond to it.
 * `role` here is the *effective* identity, so this covers viewing an enrolled student too.
 *
 * Two slots because these pieces sit either side of the heading row they belong to.
 */
export function SubmissionHeaderChrome({
  assignment,
  courseId,
  assignmentId,
  slot
}: {
  assignment: Assignment;
  courseId: number;
  assignmentId: number;
  slot: "due-date" | "below-header";
}) {
  const { role } = useClassProfiles();
  // Kept as two separate conditions, matching the server branches this replaced: the due date shows
  // for any non-staff viewer, while the survey banner is specifically for students.
  const isStaff = role.role === "instructor" || role.role === "grader";
  const isStudent = role.role === "student";

  if (slot === "due-date") {
    if (isStaff) return null;
    return <AssignmentDueDate assignment={assignment} showLateTokenButton={true} showTimeZone={true} showDue={true} />;
  }

  return (
    <>
      {isStaff && <AssignmentGradingToolbar />}
      {isStudent && <SurveyStatusBanner assignmentId={assignmentId} courseId={courseId} />}
    </>
  );
}

/**
 * The frame around every page under /submissions. A single submission's own header (in
 * [submissions_id]/layout.tsx) carries the assignment title, the due date and the grading toolbar
 * in its first row, so on those pages this frame adds only the student survey banner.
 */
export function SubmissionsFrame({
  assignment,
  courseId,
  assignmentId,
  children
}: {
  assignment: Assignment;
  courseId: number;
  assignmentId: number;
  children: React.ReactNode;
}) {
  const { submissions_id } = useParams();
  const { role } = useClassProfiles();
  if (submissions_id) {
    return (
      <VStack w="100%" gap={0} alignItems="flex-start">
        {role.role === "student" && <SurveyStatusBanner assignmentId={assignmentId} courseId={courseId} />}
        <Box borderColor="border.muted" borderWidth="1px" w="100%" mt={2} borderRadius="md">
          {children}
        </Box>
      </VStack>
    );
  }
  return (
    <VStack w="100%" gap={0} alignItems="flex-start">
      <HStack
        w="100%"
        mt={2}
        justifyContent="space-between"
        bg="bg.muted"
        p={2}
        borderTopRadius="md"
        borderBottomRadius={0}
      >
        <Heading size="lg">{assignment?.title}</Heading>
        <SubmissionHeaderChrome
          assignment={assignment}
          courseId={courseId}
          assignmentId={assignmentId}
          slot="due-date"
        />
      </HStack>
      <SubmissionHeaderChrome
        assignment={assignment}
        courseId={courseId}
        assignmentId={assignmentId}
        slot="below-header"
      />
      <Box borderColor="border.muted" borderWidth="2px" w="100%" borderTopRadius={0} borderBottomRadius="md">
        {children}
      </Box>
    </VStack>
  );
}
