"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import PersonName from "@/components/ui/person-name";
import { PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import StudentSummaryTrigger from "@/components/ui/student-summary";
import { Box, HStack, Icon, Text, VStack } from "@chakra-ui/react";
import { FaChevronDown, FaUsers } from "react-icons/fa";

type GroupWithMembers = {
  name: string | null;
  mentor_profile_id: string | null;
  assignment_groups_members: readonly { id: number; profile_id: string }[];
};

/**
 * A staff-only control beside the grading picker on a group submission: lists the members, each
 * with a link to their student summary, and the group's mentor. The picker shows only the group's
 * name, so this keeps those details one click away without another header row.
 */
export function GroupMembersPopover({ group, courseId }: { group: GroupWithMembers; courseId: number }) {
  const members = [...group.assignment_groups_members].sort((a, b) => a.id - b.id);
  return (
    <PopoverRoot positioning={{ placement: "bottom-start" }} lazyMount>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs" data-testid="group-members-popover">
          <Icon as={FaUsers} aria-hidden />
          {members.length} {members.length === 1 ? "member" : "members"}
          <Icon as={FaChevronDown} boxSize={2.5} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent maxW="calc(100vw - 2rem)" w="xs">
        <PopoverBody p={0}>
          <Box px={3} py={2} borderBottomWidth="1px">
            <Text fontWeight="semibold">
              Group <ReportBlock>{group.name}</ReportBlock>
            </Text>
          </Box>
          <VStack as="ul" listStyleType="none" m={0} px={3} py={2} gap={1} align="flex-start">
            {members.map((member) => (
              <Box as="li" key={member.id}>
                <StudentSummaryTrigger student_id={member.profile_id} course_id={courseId}>
                  <PersonName uid={member.profile_id} showAvatar={false} />
                </StudentSummaryTrigger>
              </Box>
            ))}
          </VStack>
          {group.mentor_profile_id && (
            <HStack px={3} py={2} borderTopWidth="1px" fontSize="sm" color="fg.muted" gap={1}>
              <Text>Mentor:</Text>
              <PersonName uid={group.mentor_profile_id} showAvatar={false} />
            </HStack>
          )}
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}
