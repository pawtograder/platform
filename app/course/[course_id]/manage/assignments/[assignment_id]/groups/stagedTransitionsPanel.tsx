import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Box, Button, Flex, Heading, HStack, Table, Text } from "@chakra-ui/react";
import { useGroupManagement } from "./GroupManagementContext";
import type { OwnerNames } from "./transitionFields";
import { isSplit, profileKey, shortSha, type StagedGroupTransition } from "./transitionPlan";

/** One line that says what a transition does. Names groups, so render it in a ReportBlock. */
export function transitionTitle(t: StagedGroupTransition): string {
  const sources = t.sourceGroups.map((g) => g.name);
  const target = t.targetGroup?.name ?? t.newGroups[0]?.name ?? "";
  if (t.transitionType === "split_to_individuals") return `Split ${sources[0]} into individuals`;
  if (t.transitionType === "split_to_groups")
    return `Split ${sources[0]} into ${t.newGroups.map((g) => g.name).join(", ")}`;
  if (t.transitionType === "merge_to_group") return `Merge ${sources.join(", ")} into ${target}`;
  return `Create ${target} and import repositories`;
}

/** Where everyone in the transition ends up, one line for each place. */
export function destinationLines(t: StagedGroupTransition, names: OwnerNames): string[] {
  const list = (ids: string[]) => ids.map((id) => names.nameOf(profileKey(id))).join(", ");
  return [
    ...t.newGroups.map((g) => `New group ${g.name}: ${list(g.memberIds)}`),
    ...(t.targetGroup ? [`Join ${t.targetGroup.name}: ${list(t.targetMemberIds)}`] : []),
    ...(t.targetProfileIds.length > 0 ? [`Work alone: ${list(t.targetProfileIds)}`] : []),
    ...(t.stayMemberIds.length > 0 ? [`Stay in ${t.sourceGroups[0]?.name}: ${list(t.stayMemberIds)}`] : [])
  ];
}

/** The staged splits and merges. Only instructors and admins can stage them, and they can publish them. */
export function StagedTransitionsPanel({
  names,
  onEdit,
  onPublish
}: {
  names: OwnerNames;
  onEdit: (transition: StagedGroupTransition) => void;
  onPublish: () => void;
}) {
  const { stagedTransitions, removeStagedTransition, clearStagedTransitions } = useGroupManagement();
  if (stagedTransitions.length === 0) return null;
  return (
    <Box m="4" borderRadius="md" border="1px solid" borderColor="border.info" data-testid="staged-transitions">
      <Heading size="md" w="100%" bg="bg.info" px="2" borderRadius="md">
        Pending Splits and Merges
      </Heading>
      <Box px="2" py="1">
        <Text fontSize="sm" color="text.muted">
          These changes are staged and must be published to take effect. They are published together: either all of them
          or none. They are lost if you navigate away from this page.
        </Text>
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>Change</Table.ColumnHeader>
              <Table.ColumnHeader>Students</Table.ColumnHeader>
              <Table.ColumnHeader>Repositories</Table.ColumnHeader>
              <Table.ColumnHeader>Actions</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {stagedTransitions.map((t) => (
              <Table.Row key={t.clientTransitionId}>
                <Table.Cell>
                  <ReportBlock>{transitionTitle(t)}</ReportBlock>
                </Table.Cell>
                <Table.Cell>
                  <ReportBlock as="div">
                    {destinationLines(t, names).map((line) => (
                      <Text key={line}>{line}</Text>
                    ))}
                  </ReportBlock>
                </Table.Cell>
                <Table.Cell>
                  {t.seedRepos
                    ? `${isSplit(t) ? "Copied from" : "Imported from"} ${t.sources.map((s) => shortSha(s.sha)).join(", ")}`
                    : "Not copied"}
                </Table.Cell>
                <Table.Cell>
                  <HStack gap={1}>
                    {t.transitionType !== "move_with_import" && (
                      <Button variant="surface" size="xs" onClick={() => onEdit(t)}>
                        Edit
                      </Button>
                    )}
                    <Button
                      variant="surface"
                      size="xs"
                      colorPalette="red"
                      onClick={() => removeStagedTransition(t.clientTransitionId)}
                    >
                      Cancel
                    </Button>
                  </HStack>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Root>
        <Flex gap="10px" pt="4" justifyContent="flex-end">
          <Button colorPalette="red" variant="ghost" onClick={clearStagedTransitions}>
            Clear Splits and Merges
          </Button>
          <Button colorPalette="green" onClick={onPublish}>
            Publish Changes
          </Button>
        </Flex>
      </Box>
    </Box>
  );
}
