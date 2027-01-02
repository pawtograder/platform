import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Radio, RadioGroup } from "@/components/ui/radio";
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
  hasOwnWork,
  type OwnerKey,
  profileKey,
  type StagedGroupTransition
} from "./transitionPlan";

const NO_OWNERS: OwnerKey[] = [];

type Props = {
  group: AssignmentGroupWithMembersAndMentor;
  groups: AssignmentGroupWithMembersAndMentor[];
  assignment: Assignment;
  transitionsFlag: GroupRepoTransitionsFlag;
  /** A staged split to change. */
  editing?: StagedGroupTransition;
  onClose: () => void;
};

/** Takes one group apart, into students who work alone or into new groups. Stages it; nothing is published here. */
export default function SplitGroupModal(props: Props) {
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
            <SplitGroupForm {...props} />
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

/** "stay", "solo", or the key of a new group. */
type Destination = string;
type Subgroup = { key: string; name: string };

function suggestedName(groupName: string, taken: readonly string[]): string {
  const base = groupName.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32);
  for (let n = 1; ; n++) {
    const name = `${base}-${n}`;
    if (!takenNameError(name, taken)) return name;
  }
}

function SplitGroupForm({ group, groups, assignment, transitionsFlag, editing, onClose }: Props) {
  const { addStagedTransition, stagedTransitions } = useGroupManagement();
  const names = useOwnerNames(groups);
  const memberIds = useMemo(() => group.assignment_groups_members.map((m) => m.profile_id), [group]);
  const source = groupKey(group.id);
  const canWorkAlone = assignment.group_config === "both";
  const takenNames = [
    ...groups.map((g) => g.name),
    ...stagedTransitions.filter((t) => t !== editing).flatMap((t) => t.newGroups.map((g) => g.name))
  ];

  const [kind, setKind] = useState<"individuals" | "subgroups">(
    !canWorkAlone || editing?.transitionType === "split_to_groups" ? "subgroups" : "individuals"
  );
  const [subgroups, setSubgroups] = useState<Subgroup[]>(() =>
    editing && editing.newGroups.length > 0
      ? editing.newGroups.map((g, i) => ({ key: `new-${i}`, name: g.name }))
      : [{ key: "new-0", name: suggestedName(group.name, takenNames) }]
  );
  const [destinations, setDestinations] = useState<Record<string, Destination>>(() => {
    const result: Record<string, Destination> = {};
    for (const id of editing ? memberIds : []) {
      const index = editing!.newGroups.findIndex((g) => g.memberIds.includes(id));
      result[id] = index >= 0 ? `new-${index}` : editing!.targetProfileIds.includes(id) ? "solo" : "stay";
    }
    return result;
  });
  const [copy, setCopy] = useState(editing?.seedRepos ?? true);
  const [trigger, setTrigger] = useState<boolean | undefined>(editing?.triggerSubmissions);
  const [cancelReviews, setCancelReviews] = useState(editing?.cancelIncompleteReviews ?? false);
  const [keepSolo, setKeepSolo] = useState<string[]>(editing?.keepSoloProfiles ?? []);
  const [allowSmall, setAllowSmall] = useState(false);

  const repoSupportsCopy = copyUnavailableReason(assignment.repo_mode, true) === null;
  const flagReady = !repoSupportsCopy || transitionsFlag.status === "ready";
  const unavailable = flagReady ? copyUnavailableReason(assignment.repo_mode, transitionsFlag.enabled === true) : null;
  const owners = useMemo(
    () => (flagReady ? [source, ...(canWorkAlone ? memberIds.map(profileKey) : [])] : NO_OWNERS),
    [flagReady, source, canWorkAlone, memberIds]
  );
  const { live, loading, failed, reload } = useLiveState(assignment, owners, flagReady && unavailable === null);
  const sourceOwners = useMemo(() => [source], [source]);
  const { sources, choose } = useSourceSelection(sourceOwners, live, editing?.sources);

  const destinationOf = (id: string): Destination => destinations[id] ?? (kind === "individuals" ? "solo" : "stay");
  const soloIds = memberIds.filter((id) => destinationOf(id) === "solo");
  const stayIds = memberIds.filter((id) => destinationOf(id) === "stay");
  const newGroups =
    kind === "subgroups"
      ? subgroups.map((s) => ({
          name: s.name.trim(),
          memberIds: memberIds.filter((id) => destinationOf(id) === s.key)
        }))
      : [];

  const copying = unavailable === null && sources.length > 0 && copy;
  // With no commit to fall back on, a source that can't be read leaves nothing to choose from: say so.
  const unreadable =
    unavailable === null && copy
      ? [
          ...(sources.length === 0 ? unreadableOwners(live, [source]) : []),
          ...(copying ? unreadableOwners(live, soloIds.map(profileKey)) : [])
        ]
      : [];
  const withOwnWork = copying ? soloIds.filter((id) => hasOwnWork(live?.owners.get(profileKey(id)))) : [];
  const offersGrading = copying && assignment.submission_mode === "push";
  const grading = offersGrading && (trigger ?? !!live?.owners.get(source)?.activeSubmission);
  const reviewCount = stayIds.length === 0 ? (live?.incompleteReviews.get(group.id) ?? 0) : 0;

  const nameError = (name: string, index: number) =>
    !isValidGroupName(name, assignment.repo_mode)
      ? groupNameRequirementsText(assignment.repo_mode)
      : (takenNameError(name, takenNames) ??
        (newGroups.some((g, i) => i !== index && g.name.toLowerCase() === name.toLowerCase())
          ? "Two of the new groups have the same name."
          : null));
  const min = assignment.min_group_size ?? 1;
  const tooSmall = [
    ...newGroups.filter((g) => g.memberIds.length > 0 && g.memberIds.length < min).map((g) => g.name),
    ...(stayIds.length > 0 && stayIds.length < min ? [group.name] : [])
  ];
  const problem =
    soloIds.length + newGroups.flatMap((g) => g.memberIds).length === 0
      ? "Choose at least one student who leaves this group."
      : newGroups.some((g) => g.memberIds.length === 0)
        ? "Every new group needs at least one student."
        : null;
  const canStage =
    flagReady &&
    live !== null &&
    problem === null &&
    unreadable.length === 0 &&
    newGroups.every((g, i) => nameError(g.name, i) === null) &&
    (tooSmall.length === 0 || allowSmall);

  const stage = () => {
    addStagedTransition(
      {
        transitionType: kind === "subgroups" ? "split_to_groups" : "split_to_individuals",
        sourceGroups: [{ id: group.id, name: group.name, memberIds }],
        newGroups,
        targetGroup: null,
        targetMemberIds: [],
        targetProfileIds: soloIds,
        stayMemberIds: stayIds,
        sources: copying ? sources : [],
        seedRepos: copying,
        triggerSubmissions: grading,
        cancelIncompleteReviews: reviewCount > 0 && cancelReviews,
        allowReplaceSoloProfiles: withOwnWork.filter((id) => !keepSolo.includes(id)),
        keepSoloProfiles: withOwnWork.filter((id) => keepSolo.includes(id))
      },
      editing?.clientTransitionId
    );
    onClose();
  };

  return (
    <>
      <Dialog.Header>
        <Dialog.Title>
          Split group <ReportBlock>{group.name}</ReportBlock>
        </Dialog.Title>
      </Dialog.Header>
      <Dialog.Body>
        <VStack align="stretch" gap={4}>
          {canWorkAlone && (
            <RadioGroup
              aria-label="How to split the group"
              value={kind}
              onValueChange={(e) => {
                setKind(e.value as typeof kind);
                setDestinations({});
              }}
            >
              <VStack align="flex-start" gap={2}>
                <Radio value="individuals">Split into individuals</Radio>
                <Radio value="subgroups">Split into subgroups</Radio>
              </VStack>
            </RadioGroup>
          )}

          {kind === "subgroups" && (
            <VStack align="stretch" gap={2}>
              {subgroups.map((subgroup, index) => {
                const error = nameError(subgroup.name.trim(), index);
                return (
                  <Field.Root key={subgroup.key} invalid={error !== null}>
                    <Field.Label>Name of new group {index + 1}</Field.Label>
                    <HStack width="100%">
                      <ReportBlock>
                        <Input
                          value={subgroup.name}
                          onChange={(e) =>
                            setSubgroups((all) =>
                              all.map((s) => (s.key === subgroup.key ? { ...s, name: e.target.value } : s))
                            )
                          }
                        />
                      </ReportBlock>
                      {subgroups.length > 1 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Remove new group ${index + 1}`}
                          onClick={() => {
                            setSubgroups((all) => all.filter((s) => s.key !== subgroup.key));
                            setDestinations((all) =>
                              Object.fromEntries(Object.entries(all).filter(([, to]) => to !== subgroup.key))
                            );
                          }}
                        >
                          Remove
                        </Button>
                      )}
                    </HStack>
                    <Field.ErrorText>{error}</Field.ErrorText>
                  </Field.Root>
                );
              })}
              <Button
                size="xs"
                variant="outline"
                alignSelf="flex-start"
                disabled={subgroups.length >= memberIds.length}
                onClick={() =>
                  setSubgroups((all) => {
                    const last = Math.max(...all.map((s) => Number(s.key.slice("new-".length))));
                    const name = suggestedName(group.name, [...takenNames, ...all.map((s) => s.name)]);
                    return [...all, { key: `new-${last + 1}`, name }];
                  })
                }
              >
                Add another new group
              </Button>
            </VStack>
          )}

          <VStack align="stretch" gap={2}>
            <Text fontWeight="medium">Where each student goes</Text>
            {memberIds.map((id) => {
              const name = names.nameOf(profileKey(id));
              return (
                <ReportBlock key={id} as="div">
                  <HStack justifyContent="space-between">
                    <Text fontSize="sm">{name}</Text>
                    <NativeSelect.Root size="sm" width="60%">
                      <NativeSelect.Field
                        aria-label={`Destination of ${name}`}
                        value={destinationOf(id)}
                        onChange={(e) => setDestinations((all) => ({ ...all, [id]: e.target.value }))}
                      >
                        <option value="stay">Stays in {group.name}</option>
                        {canWorkAlone && <option value="solo">Works alone</option>}
                        {kind === "subgroups" &&
                          subgroups.map((s, i) => (
                            <option key={s.key} value={s.key}>
                              {s.name.trim() || `New group ${i + 1}`}
                            </option>
                          ))}
                      </NativeSelect.Field>
                    </NativeSelect.Root>
                  </HStack>
                </ReportBlock>
              );
            })}
            {problem && (
              <Text fontSize="sm" color="fg.muted">
                {problem}
              </Text>
            )}
          </VStack>

          {tooSmall.length > 0 && (
            <Alert status="warning" title={`The minimum group size is ${min}`}>
              <VStack align="flex-start" gap={2}>
                <Text>
                  Too small: <ReportBlock>{tooSmall.join(", ")}</ReportBlock>
                </Text>
                <Checkbox checked={allowSmall} onCheckedChange={(e) => setAllowSmall(e.checked === true)}>
                  Allow groups below the minimum size
                </Checkbox>
              </VStack>
            </Alert>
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
              {unavailable !== null || (sources.length === 0 && unreadable.length === 0) ? (
                <VStack align="flex-start" gap={1}>
                  <Checkbox checked={false} disabled>
                    Copy repository contents
                  </Checkbox>
                  <Text fontSize="sm" color="fg.muted">
                    {unavailable ?? "This group has no repository to copy."}
                  </Text>
                </VStack>
              ) : (
                <Checkbox checked={copy} onCheckedChange={(e) => setCopy(e.checked === true)}>
                  Copy repository contents
                </Checkbox>
              )}
              {copying && <SourceCommits sources={sources} live={live} names={names} onChoose={choose} />}
              {offersGrading && (
                <Checkbox checked={grading} onCheckedChange={(e) => setTrigger(e.checked === true)}>
                  {assignment.has_autograder
                    ? "Run autograder / create initial submissions"
                    : "Create initial submissions"}
                </Checkbox>
              )}
              {withOwnWork.length > 0 && (
                <Alert status="warning" title="Some of these students already have work in a repository of their own">
                  <VStack align="flex-start" gap={2}>
                    <Text>
                      The group&apos;s work replaces it. The student&apos;s own work is kept in the same repository, on
                      the branch <Code>archive/pre-split-job-&lt;id&gt;</Code>. To get it back, use{" "}
                      <Code>git checkout &lt;backup_branch&gt; -- &lt;path&gt;</Code> or{" "}
                      <Code>git cherry-pick &lt;sha&gt;</Code>.
                    </Text>
                    <Text>Uncheck a student to leave their repository as it is. They get no copy then.</Text>
                    {withOwnWork.map((id) => (
                      <ReportBlock key={id}>
                        <Checkbox
                          checked={!keepSolo.includes(id)}
                          onCheckedChange={(e) =>
                            setKeepSolo((all) =>
                              e.checked === true ? all.filter((other) => other !== id) : [...all, id]
                            )
                          }
                        >
                          Back up and replace the work of {names.nameOf(profileKey(id))}
                        </Checkbox>
                      </ReportBlock>
                    ))}
                  </VStack>
                </Alert>
              )}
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
          Stage split
        </Button>
      </Dialog.Footer>
    </>
  );
}
