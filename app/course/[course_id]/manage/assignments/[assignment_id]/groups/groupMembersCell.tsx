import { ReportBlock } from "@/components/bugReport/ReportBlock";
import type {
  AssignmentGroupWithMembersAndMentor,
  UserRoleWithPrivateProfileGroupMembershipsAndUser
} from "@/utils/supabase/DatabaseTypes";
import { Flex, Table, Text } from "@chakra-ui/react";
import { useGroupManagement } from "./GroupManagementContext";

/** The members of a group, with what is staged: who leaves is struck out, and who joins is added in green. */
export function GroupMembersCell({
  group,
  profiles
}: {
  group: AssignmentGroupWithMembersAndMentor;
  profiles: UserRoleWithPrivateProfileGroupMembershipsAndUser[] | undefined;
}) {
  const { movingProfiles, movesToFulfill, stagedTransitions } = useGroupManagement();
  const nameOf = (id: string) => profiles?.find((p) => p.private_profile_id === id)?.profiles.name;
  const joining = [
    ...movesToFulfill.filter((move) => move.new_group_id === group.id).map((move) => move.profile_id),
    ...stagedTransitions.filter((t) => t.targetGroup?.id === group.id).flatMap((t) => t.targetMemberIds)
  ];
  return (
    <ReportBlock>
      <Table.Cell>
        {group.assignment_groups_members.map(({ profile_id }) =>
          movingProfiles.includes(profile_id) ? (
            <Text
              key={profile_id}
              textDecoration="line-through"
              border="1px solid"
              borderColor="border.error"
              bg="red.subtle"
              borderRadius="md"
              p="2"
            >
              {nameOf(profile_id)}
            </Text>
          ) : (
            <Text key={profile_id}>{nameOf(profile_id)}</Text>
          )
        )}
        <Flex>
          {joining.map((id) => (
            <Text
              key={id}
              fontWeight="bold"
              border="1px solid"
              borderColor="border.success"
              bg="green.subtle"
              borderRadius="md"
              p="2"
            >
              {nameOf(id)}
            </Text>
          ))}
        </Flex>
      </Table.Cell>
    </ReportBlock>
  );
}
