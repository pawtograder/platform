import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { groupNameRequirementsText, isValidGroupName } from "@/lib/groupNameValidation";
import type { Assignment, AssignmentGroupWithMembersAndMentor } from "@/utils/supabase/DatabaseTypes";
import {
  Button,
  Code,
  Dialog,
  Field,
  HStack,
  Input,
  NativeSelect,
  Portal,
  Spinner,
  Text,
  VStack
} from "@chakra-ui/react";
import { useMemo, useState } from "react";
import { useGroupManagement } from "./GroupManagementContext";
import { useLiveState } from "./transitionData";
import {
  type GroupRepoTransitionsFlag,
  IncompleteReviews,
  LookupProblem,
  randomGroupName,
  SourceCommits,
  takenNameError,
  TransitionFlagStatus,
  unreadableOwners,
  useOwnerNames,
  useSourceSelection
} from "./transitionFields";
import {
  copyUnavailableReason,
  groupKey,
  type OwnerKey,
  type StagedGroup,
  type StagedGroupTransition
} from "./transitionPlan";

const NO_OWNERS: OwnerKey[] = [];

type Props = {
  /** The groups to combine: two or more, each with members. */
  selected: AssignmentGroupWithMembersAndMentor[];
  groups: AssignmentGroupWithMembersAndMentor[];
  assignment: Assignment;
  transitionsFlag: GroupRepoTransitionsFlag;
  /** A staged merge to change. */
  editing?: StagedGroupTransition;
  onClose: () => void;
};

/** Combines groups into one of them or into a new one. Stages it; nothing is published here. */
export default function MergeGroupsModal(props: Props) {
  return (
    <Dialog.Root
      open
      onOpenChange={(e) => !e.open && props.onClose()}
      placement="center"
      size="lg"
      scrollBehavior="inside"
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <MergeGroupsForm {...props} />
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

const NEW_GROUP = "new";
const asStaged = (group: AssignmentGroupWithMembersAndMentor): StagedGroup => ({
  id: group.id,
  name: group.name,
  memberIds: group.assignment_groups_members.map((m) => m.profile_id)
});

function MergeGroupsForm({ selected, groups, assignment, transitionsFlag, editing, onClose }: Props) {
  const { addStagedTransition, stagedTransitions } = useGroupManagement();
  const names = useOwnerNames(groups);
  const [destination, setDestination] = useState(
    editing ? String(editing.targetGroup?.id ?? NEW_GROUP) : String(selected[0].id)
  );
  const [newName, setNewName] = useState(editing?.newGroups[0]?.name ?? "");
  const [importing, setImporting] = useState(editing?.seedRepos ?? true);
  const [cancelReviews, setCancelReviews] = useState(editing?.cancelIncompleteReviews ?? false);

  const target = selected.find((g) => String(g.id) === destination) ?? null;
  const sourceGroups = useMemo(() => selected.filter((g) => g !== target), [selected, target]);
  const sourceOwners = useMemo(() => sourceGroups.map((g) => groupKey(g.id)), [sourceGroups]);
  const repoSupportsCopy = copyUnavailableReason(assignment.repo_mode, true) === null;
  const flagReady = !repoSupportsCopy || transitionsFlag.status === "ready";
  const unavailable = flagReady ? copyUnavailableReason(assignment.repo_mode, transitionsFlag.enabled === true) : null;
  // Of every selected group, so that another destination needs no new lookup.
  const owners = useMemo(() => (flagReady ? selected.map((g) => groupKey(g.id)) : NO_OWNERS), [flagReady, selected]);
  const { live, loading, failed, reload } = useLiveState(assignment, owners, flagReady && unavailable === null);
  const { sources, choose } = useSourceSelection(sourceOwners, live, editing?.sources);

  const wantsImport = unavailable === null && importing;
  const copying = wantsImport && sources.length > 0;
  const unreadable = wantsImport
    ? [
        ...unreadableOwners(live, sourceOwners).filter((owner) => !sources.some((s) => s.owner === owner)),
        ...(copying && target ? unreadableOwners(live, [groupKey(target.id)]) : [])
      ]
    : [];
  const name = newName.trim();
  const nameError = target
    ? null
    : !isValidGroupName(name, assignment.repo_mode)
      ? groupNameRequirementsText(assignment.repo_mode)
      : takenNameError(name, [
          ...groups.map((g) => g.name),
          ...stagedTransitions.filter((t) => t !== editing).flatMap((t) => t.newGroups.map((g) => g.name))
        ]);
  const memberCount = selected.reduce((sum, g) => sum + g.assignment_groups_members.length, 0);
  const tooLarge = assignment.max_group_size !== null && memberCount > assignment.max_group_size;
  const reviewCount = sourceGroups.reduce((sum, g) => sum + (live?.incompleteReviews.get(g.id) ?? 0), 0);
  const canStage = flagReady && live !== null && nameError === null && unreadable.length === 0;

  const stage = () => {
    const movers = sourceGroups.flatMap((g) => g.assignment_groups_members.map((m) => m.profile_id));
    addStagedTransition(
      {
        transitionType: "merge_to_group",
        sourceGroups: sourceGroups.map(asStaged),
        newGroups: target ? [] : [{ name, memberIds: movers }],
        targetGroup: target ? asStaged(target) : null,
        targetMemberIds: target ? movers : [],
        targetProfileIds: [],
        stayMemberIds: [],
        sources: copying ? sources : [],
        seedRepos: copying,
        triggerSubmissions: false,
        cancelIncompleteReviews: reviewCount > 0 && cancelReviews,
        allowReplaceSoloProfiles: [],
        keepSoloProfiles: []
      },
      editing?.clientTransitionId
    );
    onClose();
  };

  return (
    <>
      <Dialog.Header>
        <Dialog.Title>Merge {selected.length} groups</Dialog.Title>
      </Dialog.Header>
      <Dialog.Body>
        <VStack align="stretch" gap={4}>
          <Field.Root>
            <Field.Label>Merge into</Field.Label>
            <NativeSelect.Root>
              <ReportBlock>
                <NativeSelect.Field value={destination} onChange={(e) => setDestination(e.target.value)}>
                  {selected.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                  <option value={NEW_GROUP}>A new group</option>
                </NativeSelect.Field>
              </ReportBlock>
            </NativeSelect.Root>
          </Field.Root>
          {!target && (
            <Field.Root invalid={name !== "" && nameError !== null}>
              <HStack justify="space-between" align="center" width="100%" gap={2}>
                <Field.Label mb={0}>Name of the new group</Field.Label>
                <Button
                  type="button"
                  size="xs"
                  variant="subtle"
                  colorPalette="gray"
                  onClick={async () => setNewName((await randomGroupName()) ?? newName)}
                >
                  generate a random name
                </Button>
              </HStack>
              <ReportBlock>
                <Input value={newName} onChange={(e) => setNewName(e.target.value)} />
              </ReportBlock>
              <Field.ErrorText>{nameError}</Field.ErrorText>
            </Field.Root>
          )}
          <Text fontSize="sm">
            All students of <ReportBlock>{sourceGroups.map((g) => g.name).join(", ")}</ReportBlock> move, and{" "}
            {sourceGroups.length === 1 ? "that group is" : "those groups are"} archived.
          </Text>
          {tooLarge && (
            <Alert
              status="warning"
              title={`The group will have ${memberCount} members. The maximum is ${assignment.max_group_size}.`}
            />
          )}

          <TransitionFlagStatus flag={transitionsFlag} required={repoSupportsCopy} />

          {flagReady && loading && (
            <HStack>
              <Spinner size="sm" />
              <Text fontSize="sm">Looking up repositories and submissions…</Text>
            </HStack>
          )}
          {flagReady && <LookupProblem failed={failed} unreadable={unreadable} names={names} onRetry={reload} />}

          {flagReady && live && (
            <>
              {target && live.owners.get(groupKey(target.id))?.activeSubmission && (
                <Alert status="warning" title="The target group already has an active submission">
                  Its <Code>main</Code> branch and its active submission stay as they are.
                  {copying && (
                    <>
                      {" "}
                      The work of the other groups is imported on branches named <Code>import/group-&lt;slug&gt;</Code>,
                      and is not graded until someone merges it and submits.
                    </>
                  )}
                </Alert>
              )}
              {unavailable !== null || (sources.length === 0 && unreadable.length === 0) ? (
                <VStack align="flex-start" gap={1}>
                  <Checkbox checked={false} disabled>
                    Import the other groups&apos; repositories as branches
                  </Checkbox>
                  <Text fontSize="sm" color="fg.muted">
                    {unavailable ?? "None of these groups has a repository to import."}
                  </Text>
                </VStack>
              ) : (
                <Checkbox checked={importing} onCheckedChange={(e) => setImporting(e.checked === true)}>
                  Import the other groups&apos; repositories as branches
                </Checkbox>
              )}
              {copying && <SourceCommits sources={sources} live={live} names={names} onChoose={choose} />}
              <IncompleteReviews count={reviewCount} cancel={cancelReviews} onCancelChange={setCancelReviews} />
            </>
          )}
        </VStack>
      </Dialog.Body>
      <Dialog.Footer>
        <Button variant="outline" colorPalette="gray" onClick={onClose}>
          Cancel
        </Button>
        <Button colorPalette="green" disabled={!canStage} onClick={stage}>
          Stage merge
        </Button>
      </Dialog.Footer>
    </>
  );
}
