import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Checkbox } from "@/components/ui/checkbox";
import { groupNameRequirementsText, isValidGroupName } from "@/lib/groupNameValidation";
import { createClient } from "@/utils/supabase/client";
import { Assignment, AssignmentGroupWithMembersAndMentor } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Code, Dialog, Field, Flex, HStack, Input, Portal, Text } from "@chakra-ui/react";
import { MultiValue, Select } from "chakra-react-select";
import { useMemo, useState } from "react";
import { useUngroupedStudentProfiles } from "./bulkCreateGroupModal";
import { useGroupManagement } from "./GroupManagementContext";
import { useLiveState } from "./transitionData";
import {
  type GroupRepoTransitionsFlag,
  LookupProblem,
  SourceCommits,
  takenNameError,
  TransitionFlagStatus,
  unreadableOwners,
  useCanTransitionGroups,
  useOwnerNames,
  useSourceSelection
} from "./transitionFields";
import { copyUnavailableReason, type OwnerKey, profileKey } from "./transitionPlan";

const NO_OWNERS: OwnerKey[] = [];

export default function CreateNewGroup({
  groups,
  assignment,
  transitionsFlag
}: {
  groups: AssignmentGroupWithMembersAndMentor[];
  assignment: Assignment;
  transitionsFlag: GroupRepoTransitionsFlag;
}) {
  const [newGroupName, setNewGroupName] = useState<string>("");
  const [selectedMembers, setSelectedMembers] = useState<
    MultiValue<{
      label: string | null;
      value: string;
    }>
  >([]);
  const ungroupedProfiles = useUngroupedStudentProfiles(groups) || [];
  const { addGroupsToCreate, addStagedTransition, stagedTransitions } = useGroupManagement();
  const isGroupInvalid = () => {
    return (
      (assignment.min_group_size !== null && selectedMembers.length < assignment.min_group_size) ||
      (assignment.max_group_size !== null && selectedMembers.length > assignment.max_group_size)
    );
  };
  const supabase = createClient();

  // Students who worked alone so far can bring their repositories along (#1278).
  const [open, setOpen] = useState(false);
  const [wantsImport, setWantsImport] = useState(true);
  const canTransition = useCanTransitionGroups();
  const repoSupportsImport =
    canTransition && assignment.group_config === "both" && copyUnavailableReason(assignment.repo_mode, true) === null;
  const flagReady = !repoSupportsImport || transitionsFlag.status === "ready";
  const flagBlocksSave = repoSupportsImport && selectedMembers.length > 0 && !flagReady;
  const mayImport = repoSupportsImport && transitionsFlag.status === "ready" && transitionsFlag.enabled === true;
  const owners = useMemo(
    () => (open && mayImport ? selectedMembers.map((m) => profileKey(m.value)) : NO_OWNERS),
    [open, mayImport, selectedMembers]
  );
  const { live, loading, failed, reload } = useLiveState(assignment, owners, true);
  const { sources, choose } = useSourceSelection(owners, live);
  const names = useOwnerNames(groups);
  const unreadable = unreadableOwners(live, owners).filter((owner) => !sources.some((s) => s.owner === owner));
  const offersImport = owners.length > 0 && (failed || sources.length > 0 || unreadable.length > 0);
  const importing = offersImport && wantsImport;
  const name = newGroupName.trim();
  const importNameError = importing
    ? takenNameError(name, [
        ...groups.map((g) => g.name),
        ...stagedTransitions.flatMap((t) => t.newGroups.map((g) => g.name))
      ])
    : null;

  const save = () => {
    const memberIds = selectedMembers.map((member) => member.value);
    if (importing) {
      addStagedTransition({
        transitionType: "move_with_import",
        sourceGroups: [],
        newGroups: [{ name, memberIds }],
        targetGroup: null,
        targetMemberIds: [],
        targetProfileIds: [],
        stayMemberIds: [],
        sources,
        seedRepos: true,
        triggerSubmissions: false,
        cancelIncompleteReviews: false,
        allowReplaceSoloProfiles: [],
        keepSoloProfiles: []
      });
    } else {
      addGroupsToCreate([{ name: newGroupName, member_ids: memberIds }]);
    }
    reset();
  };
  const reset = () => {
    setNewGroupName("");
    setSelectedMembers([]);
    setWantsImport(true);
  };
  return (
    <Dialog.Root
      key={"center"}
      placement={"center"}
      motionPreset="slide-in-bottom"
      open={open}
      onOpenChange={(e) => setOpen(e.open)}
    >
      <Dialog.Trigger asChild>
        <Button size="sm" variant="outline">
          Create New Group
        </Button>
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Create New Group</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <Flex flexDir="column" gap="15px">
                <Field.Root
                  invalid={
                    newGroupName.length > 0 &&
                    (!isValidGroupName(newGroupName, assignment.repo_mode) || importNameError !== null)
                  }
                >
                  <HStack justify="space-between" align="center" width="100%" gap={2}>
                    <Field.Label mb={0}>Choose a name for the group</Field.Label>
                    <Button
                      type="button"
                      size="xs"
                      variant="subtle"
                      colorPalette={"gray"}
                      onClick={async () => {
                        supabase.rpc("generate_anon_name").then((response) => {
                          if (response.data) {
                            setNewGroupName(response.data);
                          }
                        });
                      }}
                    >
                      generate a random name
                    </Button>
                  </HStack>
                  <Input name="name" value={newGroupName} onChange={(e) => setNewGroupName(e.target.value)} />
                  <Field.ErrorText>
                    {importNameError ?? groupNameRequirementsText(assignment.repo_mode)}
                  </Field.ErrorText>
                </Field.Root>
                <Field.Root invalid={isGroupInvalid()}>
                  <Field.Label>Select unassigned students to place in the group</Field.Label>
                  <ReportBlock>
                    <Box w="100%">
                      <Select
                        onChange={(e) => setSelectedMembers(e)}
                        isMulti={true}
                        options={ungroupedProfiles.map((p) => ({ label: p.name, value: p.id }))}
                      />
                    </Box>
                  </ReportBlock>
                  <Field.ErrorText>
                    Warning: Groups for this assignment should contain minimum {assignment.min_group_size ?? "1"} and
                    maximum {assignment.max_group_size ?? "any"} members.
                  </Field.ErrorText>
                </Field.Root>
                <TransitionFlagStatus
                  flag={transitionsFlag}
                  required={repoSupportsImport && (selectedMembers.length > 0 || transitionsFlag.status === "error")}
                />
                {loading && (
                  <Text fontSize="sm" color="fg.muted">
                    Looking up these students&apos; repositories…
                  </Text>
                )}
                {offersImport && (
                  <Checkbox checked={wantsImport} onCheckedChange={(e) => setWantsImport(e.checked === true)}>
                    Import students&apos; individual repositories as <Code>import/&lt;username&gt;</Code> branches
                  </Checkbox>
                )}
                {importing && (
                  <>
                    <LookupProblem failed={failed} unreadable={unreadable} names={names} onRetry={reload} />
                    {live && <SourceCommits sources={sources} live={live} names={names} onChoose={choose} />}
                  </>
                )}
              </Flex>
            </Dialog.Body>
            <Dialog.Footer>
              <Flex gap="var(--chakra-spacing-3)">
                <Dialog.ActionTrigger asChild>
                  <Button variant="outline" colorPalette={"gray"} onClick={reset}>
                    Cancel
                  </Button>
                </Dialog.ActionTrigger>
                <Dialog.ActionTrigger asChild>
                  <Button
                    onClick={save}
                    colorPalette={"green"}
                    disabled={
                      !isValidGroupName(newGroupName, assignment.repo_mode) ||
                      loading ||
                      flagBlocksSave ||
                      (importing && (failed || unreadable.length > 0 || importNameError !== null))
                    }
                  >
                    Save
                  </Button>
                </Dialog.ActionTrigger>
              </Flex>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
