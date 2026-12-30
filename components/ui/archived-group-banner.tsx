"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { formerMembersLabel, useFormerGroupMembers } from "@/hooks/useArchivedAssignmentGroups";
import { useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { Box, Text } from "@chakra-ui/react";
import { useMemo } from "react";

/** Says that an archived group's submission is a read-only record, and to staff, whose it was. */
export function ArchivedGroupBanner({ assignmentGroupId }: { assignmentGroupId: number }) {
  const isStaff = useIsGraderOrInstructor();
  const ids = useMemo(() => (isStaff ? [assignmentGroupId] : []), [isStaff, assignmentGroupId]);
  const { formerMembersByGroupId, loaded, failed } = useFormerGroupMembers(ids);
  return (
    <Box w="100%" mb={2}>
      <Alert status="info" variant="subtle" borderRadius="md" title="Archived group (read-only)">
        <Text fontSize="xs">
          This group was archived. Its submission, grades and comments are kept as a record and can&apos;t be changed.
        </Text>
        {isStaff && (
          <Text fontSize="xs" mt={1}>
            Former members:{" "}
            {!loaded ? (
              "Loading…"
            ) : failed ? (
              "Couldn't load former members"
            ) : (
              <ReportBlock>{formerMembersLabel(formerMembersByGroupId.get(assignmentGroupId))}</ReportBlock>
            )}
          </Text>
        )}
      </Alert>
    </Box>
  );
}
