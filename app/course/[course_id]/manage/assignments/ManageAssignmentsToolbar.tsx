"use client";

import { Button, HStack } from "@chakra-ui/react";
import NextLink from "next/link";
import { useCapability, useIsInstructor } from "@/hooks/useClassProfiles";
import { useCourse } from "@/hooks/useCourseController";
import SyncStaffTeamButton from "@/app/course/[course_id]/manage/assignments/syncStaffTeamButton";

export function ManageAssignmentsToolbar({ courseId }: { courseId: number }) {
  // Creating an assignment needs manage_assignments (#1010).
  const canManageAssignments = useCapability("manage_assignments");
  // All regrade requests needs handle_regrades (#1010).
  const canHandleRegrades = useCapability("handle_regrades");
  // The sync edge function is instructor-only, so graders don't see a button that always fails.
  const isInstructor = useIsInstructor();
  const course = useCourse();
  const hasGitHubOrg = Boolean(course?.github_org?.trim());
  return (
    <HStack p={2} flexWrap="wrap" gap={2}>
      {canManageAssignments && (
        <Button size="xs" asChild variant="solid" colorPalette="green">
          <NextLink href={`/course/${courseId}/manage/assignments/new`}>New Assignment</NextLink>
        </Button>
      )}
      {canHandleRegrades && (
        <Button size="xs" asChild variant="outline">
          <NextLink href={`/course/${courseId}/manage/regrade-requests`}>All regrade requests</NextLink>
        </Button>
      )}
      {isInstructor && hasGitHubOrg && <SyncStaffTeamButton course_id={courseId} />}
    </HStack>
  );
}
