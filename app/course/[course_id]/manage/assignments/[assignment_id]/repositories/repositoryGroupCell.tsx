import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Tooltip } from "@/components/ui/tooltip";
import { type FormerGroupMember, formerMembersLabel } from "@/hooks/useArchivedAssignmentGroups";
import { Badge, HStack, Text, VStack } from "@chakra-ui/react";

/** A repository's group. An archived group also shows a badge and who was in it. */
export function RepositoryGroupCell({
  group,
  formerMembers
}: {
  group: { name: string; archived_at: string | null } | null | undefined;
  /** What to say about an archived group's former members. */
  formerMembers: string;
}) {
  if (!group) {
    return <Text>—</Text>;
  }
  return (
    <VStack gap={0} alignItems="flex-start">
      <HStack gap={2}>
        <ReportBlock>
          <Text>{group.name}</Text>
        </ReportBlock>
        {group.archived_at !== null && (
          <Tooltip content={formerMembers}>
            <Badge colorPalette="gray">Archived Group</Badge>
          </Tooltip>
        )}
      </HStack>
      {group.archived_at !== null && (
        <ReportBlock>
          <Text fontSize="xs" color="fg.muted">
            {formerMembers}
          </Text>
        </ReportBlock>
      )}
    </VStack>
  );
}

/** What the repositories table says about who was in an archived group. */
export function formerMembersText(members: readonly FormerGroupMember[] | undefined, loaded: boolean, failed: boolean) {
  if (!loaded) return "Loading former members…";
  if (failed) return "Couldn't load former members";
  return members ? `Former members: ${formerMembersLabel(members)}` : formerMembersLabel(members);
}
