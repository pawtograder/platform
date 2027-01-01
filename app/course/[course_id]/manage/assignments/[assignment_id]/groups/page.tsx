"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Checkbox } from "@/components/ui/checkbox";
import { toaster } from "@/components/ui/toaster";

import { createClient } from "@/utils/supabase/client";
import { assignmentGroupCopyGroupsFromAssignment } from "@/lib/edgeFunctions";
import {
  Assignment,
  AssignmentGroupWithMembersAndMentor,
  UserRoleWithPrivateProfileGroupMembershipsAndUser
} from "@/utils/supabase/DatabaseTypes";
import { useCapability, useIsAdmin, useIsInstructor } from "@/hooks/useClassProfiles";
import { useCourseController, useGradersAndInstructors } from "@/hooks/useCourseController";
import {
  useIsTableControllerReady,
  useListTableControllerValues,
  useTableControllerTableValues
} from "@/lib/TableController";
import {
  Box,
  Button,
  Dialog,
  Flex,
  Heading,
  HStack,
  Icon,
  Link,
  NativeSelect,
  Portal,
  Skeleton,
  Spinner,
  Switch,
  Table,
  Tabs,
  Text,
  VStack
} from "@chakra-ui/react";
import { useShow } from "@refinedev/core";
import { useParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FaArrowRight,
  FaCopy,
  FaEdit,
  FaRegTimesCircle,
  FaDownload,
  FaObjectGroup,
  FaObjectUngroup
} from "react-icons/fa";
import { ArchivedGroupsSection } from "./archivedGroupsSection";
import BulkAssignGroup from "./bulkCreateGroupModal";
import BulkModifyGroup from "./bulkModifyGroup";
import CreateNewGroup from "./createNewGroupModal";
import { GroupMembersCell } from "./groupMembersCell";
import { findGroupForProfileOnAssignment } from "./groupMembershipUtils";
import { refreshGroupsAfterWrite } from "./refreshGroupsAfterWrite";
import { GroupCreateData, GroupManagementProvider, useGroupManagement } from "./GroupManagementContext";
import MergeGroupsModal from "./mergeGroupsModal";
import PublishTransitionsModal from "./publishTransitionsModal";
import { currentJobs, jobTarget, SeedJobList } from "./seedJobStatus";
import SplitGroupModal from "./splitGroupModal";
import { StagedTransitionsPanel } from "./stagedTransitionsPanel";
import { StagingConflictDialog } from "./stagingConflictDialog";
import { useCanTransitionGroups, useGroupRepoTransitionsEnabled, useOwnerNames } from "./transitionFields";
import {
  destinationOf,
  groupKey,
  isSplit,
  type OwnerKey,
  profileKey,
  type StagedGroupTransition
} from "./transitionPlan";
import { useAssignmentGroupTransitions } from "./useAssignmentGroupTransitions";
import useTags from "@/hooks/useTags";
import TagDisplay from "@/components/ui/tag";
import * as Sentry from "@sentry/nextjs";
import { getUserFacingErrorMessage, reportUnexpectedError } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

const UTF8_BOM = "\uFEFF";

/**
 * RFC-style CSV cell escaping; blocks formula injection in Excel/Sheets.
 */
function escapeCSVCell(value: string): string {
  const stringValue = value;
  const trimmed = stringValue.trimStart();
  if (["=", "+", "-", "@"].includes(trimmed[0] ?? "")) {
    return `"'${stringValue.replace(/"/g, '""')}"`;
  }
  if (
    stringValue.includes(",") ||
    stringValue.includes('"') ||
    stringValue.includes("\n") ||
    stringValue.includes("\r")
  ) {
    return `"${stringValue.replace(/"/g, '""')}"`;
  }
  return stringValue;
}

function formatNameEmailLabel(name: string | null | undefined, email: string | null | undefined): string {
  const displayName = (name ?? "").trim() || "Unknown";
  const e = (email ?? "").trim();
  if (!e) {
    return displayName;
  }
  return `${displayName} <${e}>`;
}

/**
 * Helper function to download CSV data (UTF-8 BOM for Excel)
 */
function downloadCSV(csvContent: string, filename: string) {
  const blob = new Blob([UTF8_BOM + csvContent], { type: "text/csv;charset=utf-8;" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.setAttribute("href", url);
  link.setAttribute("download", filename);
  link.style.visibility = "hidden";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export type RolesWithProfilesAndGroupMemberships = UserRoleWithPrivateProfileGroupMembershipsAndUser;

type CopyGroupsResult = {
  groups_processed?: number;
  members_copied?: number;
  memberships_removed?: number;
  groups_deleted?: number;
  groups_preserved?: number;
};

/** Shows how the copies to a group or student are going. Null when there are none, so the column isn't shown. */
type CopyStatus = ((owner: OwnerKey) => ReactNode) | null;

/** The dialogs that stage or publish splits and merges. */
type TransitionDialog =
  | { kind: "split"; group: AssignmentGroupWithMembersAndMentor; editing?: StagedGroupTransition }
  | { kind: "merge"; selected: AssignmentGroupWithMembersAndMentor[]; editing?: StagedGroupTransition }
  | { kind: "publish" };

/** A function that says whether the calling component is still mounted. */
function useIsMounted(): () => boolean {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(() => mounted.current, []);
}

function CopyGroupsFromAssignmentDialog({
  assignment,
  course_id,
  sourceAssignments,
  pageIsOpen,
  refreshTransitions
}: {
  assignment: Assignment;
  course_id: number;
  sourceAssignments: Assignment[];
  /** Whether Manage Groups is still on screen; see refreshGroupsAfterWrite. */
  pageIsOpen: () => boolean;
  refreshTransitions: () => Promise<unknown>;
}) {
  const errorRole = useStaffErrorRole();
  const courseController = useCourseController();
  const supabase = createClient();
  const [open, setOpen] = useState(false);
  const [sourceAssignmentId, setSourceAssignmentId] = useState("");
  const [copying, setCopying] = useState(false);
  const selectedAssignment = sourceAssignments.find((source) => String(source.id) === sourceAssignmentId);

  const copyGroups = async () => {
    if (!selectedAssignment) {
      toaster.create({
        title: "Choose an assignment",
        description: "Select a prior assignment to copy groups from.",
        type: "error"
      });
      return;
    }

    setCopying(true);
    try {
      const result = (await assignmentGroupCopyGroupsFromAssignment(
        {
          source_assignment_id: selectedAssignment.id,
          target_assignment_id: assignment.id,
          class_id: course_id
        },
        supabase
      )) as CopyGroupsResult;

      const parts = [
        `${result.groups_processed ?? 0} group(s) copied`,
        `${result.members_copied ?? 0} member(s) assigned`
      ];
      if ((result.memberships_removed ?? 0) > 0) {
        parts.push(`${result.memberships_removed} previous member assignment(s) removed`);
      }
      if ((result.groups_deleted ?? 0) > 0) {
        parts.push(`${result.groups_deleted} empty group(s) removed`);
      }
      if ((result.groups_preserved ?? 0) > 0) {
        parts.push(`${result.groups_preserved} group(s) archived`);
      }

      toaster.create({
        title: "Groups copied",
        description: parts.join(", "),
        type: "success"
      });
      setOpen(false);
      setSourceAssignmentId("");
      await refreshGroupsAfterWrite(courseController, true, pageIsOpen, refreshTransitions);
    } catch (error) {
      Sentry.captureException(error);
      toaster.create({
        title: "Error copying groups",
        description: getUserFacingErrorMessage(error, { role: errorRole }),
        type: "error"
      });
    } finally {
      setCopying(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(details) => setOpen(details.open)} role="alertdialog">
      <Dialog.Trigger asChild>
        <Button size="sm" variant="outline" disabled={sourceAssignments.length === 0}>
          <Icon as={FaCopy} />
          Copy Groups from Prior Assignment
        </Button>
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Copy groups immediately from prior assignment</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack align="stretch" gap={4}>
                <Text>
                  This immediately overwrites the current group assignments for <strong>{assignment.title}</strong> with
                  the groups and memberships from a prior assignment.
                </Text>
                <Text fontWeight="semibold">
                  This action is not staged. It runs as soon as you click overwrite and does not wait for the
                  page&apos;s Publish Changes button.
                </Text>
                <Text fontSize="sm" color="text.muted">
                  Existing groups that become empty are removed when they have no submissions or due date exceptions.
                  The rest are archived, so graded work stays intact.
                </Text>
                <NativeSelect.Root disabled={copying}>
                  <NativeSelect.Field
                    aria-label="Prior assignment"
                    value={sourceAssignmentId}
                    onChange={(event) => setSourceAssignmentId(event.target.value)}
                  >
                    <option value="">Select prior assignment</option>
                    {sourceAssignments.map((sourceAssignment) => (
                      <option key={sourceAssignment.id} value={sourceAssignment.id}>
                        {sourceAssignment.title}
                      </option>
                    ))}
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </VStack>
            </Dialog.Body>
            <Dialog.Footer>
              <HStack justify="flex-end">
                <Button variant="outline" disabled={copying} onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button
                  colorPalette="red"
                  loading={copying}
                  disabled={!selectedAssignment || copying}
                  onClick={copyGroups}
                >
                  Overwrite Groups Now
                </Button>
              </HStack>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

function AssignmentGroupsTable({ assignment, course_id }: { assignment: Assignment; course_id: number }) {
  const errorRole = useStaffErrorRole();
  const courseController = useCourseController();
  // Publish and Copy can outlast the page; their reload warning is for this page only.
  const pageIsOpen = useIsMounted();
  // Staging group changes and publishing them need publish_groups (#1010).
  const canEditGroups = useCapability("publish_groups");
  // Copy Groups writes the groups at once, without staging, so it needs manage_groups.
  const canManageGroups = useCapability("manage_groups");
  // publish_assignment_group_changes still accepts only instructors and admins, so only they get
  // Publish Changes until #1010 moves it to publish_groups. Others with publish_groups can stage
  // changes but not publish them.
  const isInstructor = useIsInstructor();
  const isAdmin = useIsAdmin();
  const canPublishGroups = canEditGroups && (isInstructor || isAdmin);
  // The (Edit) link opens the assignment form, which needs manage_assignments.
  const canManageAssignments = useCapability("manage_assignments");
  const { assignmentGroupsWithMembers, assignments, userRolesWithProfiles } = courseController;

  const groupsPredicate = useCallback(
    (g: AssignmentGroupWithMembersAndMentor) => g.assignment_id === assignment.id && g.archived_at === null,
    [assignment.id]
  );
  const archivedGroupsPredicate = useCallback(
    (g: AssignmentGroupWithMembersAndMentor) => g.assignment_id === assignment.id && g.archived_at !== null,
    [assignment.id]
  );
  const archivedGroups = useListTableControllerValues(assignmentGroupsWithMembers, archivedGroupsPredicate);
  const groupsUnsorted = useListTableControllerValues(assignmentGroupsWithMembers, groupsPredicate);
  const groupsData = useMemo(() => [...groupsUnsorted].sort((a, b) => a.name.localeCompare(b.name)), [groupsUnsorted]);
  const allGroups = useTableControllerTableValues(assignmentGroupsWithMembers);
  const sourceAssignmentIdsWithGroups = useMemo(
    () =>
      new Set(
        allGroups
          .filter(
            (group) =>
              group.assignment_id !== assignment.id &&
              group.archived_at === null &&
              group.assignment_groups_members.length > 0
          )
          .map((group) => group.assignment_id)
      ),
    [allGroups, assignment.id]
  );

  const assignmentPredicate = useCallback(
    (sourceAssignment: Assignment) =>
      sourceAssignment.id !== assignment.id &&
      (sourceAssignment.group_config === "groups" || sourceAssignment.group_config === "both") &&
      sourceAssignmentIdsWithGroups.has(sourceAssignment.id) &&
      new Date(sourceAssignment.due_date).getTime() < new Date(assignment.due_date).getTime(),
    [assignment.due_date, assignment.id, sourceAssignmentIdsWithGroups]
  );
  const sourceAssignments = useListTableControllerValues(assignments, assignmentPredicate);
  const orderedSourceAssignments = useMemo(
    () => [...sourceAssignments].sort((a, b) => new Date(a.due_date).getTime() - new Date(b.due_date).getTime()),
    [sourceAssignments]
  );

  const studentPredicate = useCallback(
    (r: RolesWithProfilesAndGroupMemberships) => r.role === "student" && !r.disabled,
    []
  );
  const profiles = useListTableControllerValues(userRolesWithProfiles, studentPredicate);

  const groupsReady = useIsTableControllerReady(assignmentGroupsWithMembers);
  const assignmentsReady = useIsTableControllerReady(assignments);
  const rolesReady = useIsTableControllerReady(userRolesWithProfiles);
  const dataReady = groupsReady && rolesReady && assignmentsReady;

  const [loading, setLoading] = useState<boolean>(false);
  const [groupViewOn, setGroupViewOn] = useState<boolean>(false);
  const {
    groupsToCreate,
    movesToFulfill,
    clearGroupsToCreate,
    clearMovesToFulfill,
    retainOnlyFailedMovesAndGroups,
    removeGroupToCreate,
    removeMoveToFulfill,
    stagingMode,
    withStagingMode
  } = useGroupManagement();
  const { tags } = useTags();
  const supabase = createClient();

  // Splits, merges and retries of a copy are for instructors and admins, whatever capabilities others have.
  const canTransition = useCanTransitionGroups();
  const transitionsEnabled = useGroupRepoTransitionsEnabled(course_id);
  const {
    transitions,
    jobs,
    retryEligibility,
    refresh: refreshTransitions
  } = useAssignmentGroupTransitions(course_id, assignment.id);
  const [dialog, setDialog] = useState<TransitionDialog | null>(null);
  const closeDialog = useCallback(() => setDialog(null), []);
  const namedGroups = useMemo(() => [...groupsData, ...archivedGroups], [groupsData, archivedGroups]);
  const names = useOwnerNames(namedGroups);
  const submissionUrl = (id: number) => `/course/${course_id}/assignments/${assignment.id}/submissions/${id}`;
  const activeJobs = useMemo(() => {
    const archivedKeys = new Set(archivedGroups.map((g) => groupKey(g.id)));
    return currentJobs(jobs).filter((job) => !archivedKeys.has(jobTarget(job)));
  }, [jobs, archivedGroups]);
  const copyStatus: CopyStatus =
    activeJobs.length === 0
      ? null
      : (owner) => (
          <SeedJobList
            jobs={activeJobs.filter((job) => jobTarget(job) === owner)}
            names={names}
            submissionUrl={submissionUrl}
            eligibility={retryEligibility}
            onRetried={refreshTransitions}
          />
        );
  const refreshAfterTransitions = useCallback(
    (saved: boolean) => refreshGroupsAfterWrite(courseController, saved, pageIsOpen, refreshTransitions),
    [courseController, pageIsOpen, refreshTransitions]
  );
  const editTransition = (editing: StagedGroupTransition) => {
    const ids = [...editing.sourceGroups.map((g) => g.id), ...(editing.targetGroup ? [editing.targetGroup.id] : [])];
    const selected = groupsData.filter((g) => ids.includes(g.id));
    if (selected.length < ids.length) {
      toaster.create({
        title: "This change can't be edited",
        description: "One of its groups was archived or removed. Cancel the change instead.",
        type: "error"
      });
    } else if (isSplit(editing)) {
      setDialog({ kind: "split", group: selected[0], editing });
    } else {
      setDialog({ kind: "merge", selected, editing });
    }
  };

  /**
   * Publish all staged changes in a single RPC call.
   */
  const publishChanges = async () => {
    setLoading(true);
    // True once every staged change was published without errors.
    let saved = false;
    try {
      const { data, error } = await (supabase.rpc as CallableFunction)("publish_assignment_group_changes", {
        p_class_id: course_id,
        p_assignment_id: assignment.id,
        p_groups_to_create: groupsToCreate.map((g) => ({ name: g.name, member_ids: g.member_ids })),
        p_moves_to_fulfill: movesToFulfill.map((m) => ({
          profile_id: m.profile_id,
          old_group_id: m.old_group_id,
          new_group_id: m.new_group_id
        }))
      });

      if (error) throw error;

      const result = data as {
        groups_created: number;
        members_added: number;
        members_moved: number;
        groups_dissolved: number;
        /** Emptied groups kept as a record because they had submissions or other history. Not in groups_dissolved. */
        groups_archived: number;
        syncs_enqueued: number;
        repos_deferred: number;
        repos_skipped: number;
        errors: { error: string; profile_id?: string; group_name?: string }[];
      };

      if (result.errors.length > 0) {
        result.errors.forEach((e) => {
          Sentry.captureMessage(`Group publish error: ${e.error}`, {
            level: "error",
            extra: e
          });
          console.error("Group publish error:", e);
        });

        toaster.create({
          title: "Published with errors",
          description: `${result.groups_created} groups created, ${result.members_moved + result.members_added} students moved, ${result.errors.length} error(s)`,
          type: "warning"
        });

        const failedProfileIds = new Set(
          result.errors
            .filter((e): e is { error: string; profile_id: string } => !!e.profile_id)
            .map((e) => e.profile_id)
        );
        const failedGroupNames = new Set(
          result.errors
            .filter((e): e is { error: string; group_name: string } => !!e.group_name)
            .map((e) => e.group_name)
        );
        retainOnlyFailedMovesAndGroups(failedProfileIds, failedGroupNames);
      } else {
        const parts: string[] = [];
        if (result.groups_created > 0) parts.push(`${result.groups_created} group(s) created`);
        if (result.members_added > 0) parts.push(`${result.members_added} member(s) added`);
        if (result.members_moved > 0) parts.push(`${result.members_moved} student(s) moved`);
        if (result.groups_dissolved > 0) parts.push(`${result.groups_dissolved} group(s) dissolved`);
        if (result.groups_archived > 0) parts.push(`${result.groups_archived} group(s) archived`);
        if (result.syncs_enqueued > 0) parts.push(`${result.syncs_enqueued} permission sync(s) queued`);
        if (result.repos_deferred > 0) parts.push(`${result.repos_deferred} repo(s) will be created at release`);
        if (result.repos_skipped > 0) {
          parts.push(
            assignment.repo_mode === "fork_from_prior_assignment"
              ? `${result.repos_skipped} group(s) have no repo because the group has none on the earlier assignment. ` +
                  `Once it does, open Diagnose GitHub errors for one member of each group on the Enrollments page and click Sync permissions`
              : `${result.repos_skipped} group(s) have no repo because the assignment has no handout. ` +
                  `They are created when the handout is set and the assignment is released`
          );
        }

        toaster.create({
          title: "Changes published",
          description: parts.join(", ") || "No changes needed",
          type: "success"
        });

        clearGroupsToCreate();
        clearMovesToFulfill();
        saved = true;
      }
    } catch (e) {
      console.error(e);
      // A refusal from the publish function (42501) is expected, not a bug: keep it out of Sentry.
      reportUnexpectedError(
        e,
        { operation: "publish_assignment_group_changes", assignment_id: assignment.id },
        { expected: ["42501"] }
      );
      toaster.create({
        title: "Error publishing changes",
        description: getUserFacingErrorMessage(e, { role: errorRole }),
        type: "error"
      });
    } finally {
      // Reload even after an error: a publish that reported errors, or whose response was lost,
      // may still have changed groups.
      await refreshGroupsAfterWrite(courseController, saved, pageIsOpen, refreshTransitions);
      setLoading(false);
    }
  };

  const tagDisplay = (group: GroupCreateData) => {
    const tag = tags.find((t) => {
      return t.name === group.tagName && t.color === group.tagColor;
    });
    if (tag) {
      return <TagDisplay tag={tag} />;
    } else {
      return <></>;
    }
  };

  if (!dataReady || !assignment) {
    return (
      <Box>
        <Skeleton height="100px" />
      </Box>
    );
  }

  return (
    <Box>
      <Flex justifyContent="space-between" alignItems="center" gap={3} wrap="wrap">
        <Text fontSize="sm" color="text.muted">
          Minimum group size: {assignment.min_group_size}, Maximum group size: {assignment.max_group_size}
          {canManageAssignments && (
            <>
              {" "}
              (<Link href={`/course/${course_id}/manage/assignments/${assignment.id}/edit`}>Edit</Link>)
            </>
          )}
        </Text>
        {canManageGroups && (
          <CopyGroupsFromAssignmentDialog
            assignment={assignment}
            course_id={course_id}
            sourceAssignments={orderedSourceAssignments}
            pageIsOpen={pageIsOpen}
            refreshTransitions={refreshTransitions}
          />
        )}
      </Flex>
      {loading && (
        <Box
          position="fixed"
          top="0"
          left="0"
          width="100vw"
          height="100vh"
          backgroundColor="rgba(0, 0, 0, 0.5)"
          display="flex"
          alignItems="center"
          justifyContent="center"
        >
          <Box textAlign="center">
            <Text fontSize="sm" color="text.muted">
              Moving students and updating {assignment.git_provider === "forgejo" ? "Forgejo" : "GitHub"} permissions...
            </Text>
            <Spinner />
          </Box>
        </Box>
      )}

      <Flex flexDir={"column"} gap="10px">
        <StagedTransitionsPanel
          names={names}
          onEdit={editTransition}
          onPublish={() => setDialog({ kind: "publish" })}
        />
        {canEditGroups && stagingMode === "idle" && <Text fontSize="sm">There are no staged changes at this time</Text>}
        {(groupsToCreate.length > 0 || movesToFulfill.length > 0) && (
          <Box m="4" borderRadius="md" border="1px solid" borderColor="border.info">
            <Heading size="md" w="100%" bg="bg.info" px="2" borderRadius="md">
              Pending Changes
            </Heading>
            <Box px="2" py="1">
              <Text fontSize="sm" color="text.muted">
                The following changes are staged and must be published to take effect. Unless published, they will not
                be saved if you navigate away from this page.
              </Text>
              {groupsToCreate.length > 0 && (
                <Flex flexDirection="column">
                  <Heading size="sm">Groups To Create:</Heading>
                  <Table.Root>
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeader>Group</Table.ColumnHeader>
                        <Table.ColumnHeader>Members</Table.ColumnHeader>
                        <Table.ColumnHeader>Common Tag</Table.ColumnHeader>
                        <Table.ColumnHeader>Actions</Table.ColumnHeader>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {groupsToCreate.map((group) => {
                        return (
                          <Table.Row key={group.name}>
                            <ReportBlock>
                              <Table.Cell>{group.name}</Table.Cell>
                            </ReportBlock>
                            <ReportBlock>
                              <Table.Cell>
                                {group.member_ids.map((member_id, key) => {
                                  return (
                                    profiles.find((prof) => {
                                      return prof.private_profile_id == member_id;
                                    })?.profiles.name + (key < group.member_ids.length - 1 ? ", " : "")
                                  );
                                })}
                              </Table.Cell>
                            </ReportBlock>
                            <Table.Cell>{tagDisplay(group)}</Table.Cell>
                            <Table.Cell>
                              <Button
                                variant={"surface"}
                                size={"xs"}
                                colorPalette="red"
                                onClick={() => {
                                  removeGroupToCreate(group);
                                }}
                              >
                                <Icon as={FaRegTimesCircle} />
                                Cancel
                              </Button>
                            </Table.Cell>
                          </Table.Row>
                        );
                      })}
                    </Table.Body>
                  </Table.Root>
                </Flex>
              )}

              {movesToFulfill.length > 0 && (
                <Flex flexDirection="column">
                  <Heading size="sm">Students To Move:</Heading>
                  <Table.Root>
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeader>Student</Table.ColumnHeader>
                        <Table.ColumnHeader>Current Group</Table.ColumnHeader>
                        <Table.ColumnHeader>New Group</Table.ColumnHeader>
                        <Table.ColumnHeader>Actions</Table.ColumnHeader>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {movesToFulfill.map((move) => {
                        return (
                          <Table.Row key={move.profile_id}>
                            <ReportBlock>
                              <Table.Cell>
                                {
                                  profiles.find((prof) => {
                                    return prof.private_profile_id == move.profile_id;
                                  })?.profiles.name
                                }
                              </Table.Cell>
                            </ReportBlock>
                            <ReportBlock>
                              <Table.Cell>
                                {move.old_group_id === null
                                  ? "not in group"
                                  : groupsData.find((group) => {
                                      return group.id === move.old_group_id;
                                    })?.name}
                              </Table.Cell>
                            </ReportBlock>
                            <ReportBlock>
                              <Table.Cell>
                                {groupsData.find((group) => {
                                  return group.id === move.new_group_id;
                                })?.name ?? "not in group"}
                              </Table.Cell>
                            </ReportBlock>
                            <Table.Cell>
                              <Button
                                variant={"surface"}
                                size={"xs"}
                                colorPalette="red"
                                onClick={() => {
                                  removeMoveToFulfill(move);
                                }}
                              >
                                <Icon as={FaRegTimesCircle} />
                                Cancel
                              </Button>
                            </Table.Cell>
                          </Table.Row>
                        );
                      })}
                    </Table.Body>
                  </Table.Root>
                </Flex>
              )}

              {(groupsToCreate.length !== 0 || movesToFulfill.length !== 0) && (
                <Flex gap="10px" pt="4" justifyContent="flex-end">
                  {movesToFulfill.length !== 0 && (
                    <Button
                      colorPalette={"red"}
                      variant="ghost"
                      onClick={() => {
                        clearMovesToFulfill();
                      }}
                    >
                      Clear Student Moves
                    </Button>
                  )}
                  {groupsToCreate.length !== 0 && (
                    <Button
                      colorPalette={"red"}
                      variant="ghost"
                      onClick={() => {
                        clearGroupsToCreate();
                      }}
                    >
                      Clear Groups To Create
                    </Button>
                  )}
                  {canPublishGroups && (
                    <Button
                      colorPalette={"green"}
                      onClick={() => {
                        publishChanges();
                      }}
                    >
                      Publish Changes
                    </Button>
                  )}
                </Flex>
              )}
            </Box>
          </Box>
        )}
      </Flex>
      <StagingConflictDialog
        canPublish={canPublishGroups || canTransition}
        onPublish={() => (stagingMode === "transition" ? setDialog({ kind: "publish" }) : void publishChanges())}
      />
      {dialog?.kind === "split" && (
        <SplitGroupModal
          group={dialog.group}
          groups={groupsData}
          assignment={assignment}
          transitionsEnabled={transitionsEnabled}
          editing={dialog.editing}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === "merge" && (
        <MergeGroupsModal
          selected={dialog.selected}
          groups={groupsData}
          assignment={assignment}
          transitionsEnabled={transitionsEnabled}
          editing={dialog.editing}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === "publish" && (
        <PublishTransitionsModal
          assignment={assignment}
          names={names}
          onRefresh={refreshAfterTransitions}
          onClose={closeDialog}
        />
      )}
      <Tabs.Root defaultValue="active" variant="line" lazyMount width="100%">
        <Tabs.List>
          <Tabs.Trigger value="active">Active Groups</Tabs.Trigger>
          <Tabs.Trigger value="archived">Archived Groups ({archivedGroups.length})</Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value="active">
          <Box width="100%" height="10px">
            <Switch.Root
              height="1"
              float="right"
              size="md"
              checked={groupViewOn}
              onCheckedChange={(e) => setGroupViewOn(e.checked)}
            >
              <Switch.HiddenInput />
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <Switch.Label>View by group</Switch.Label>
            </Switch.Root>
          </Box>

          {canEditGroups && (
            <>
              <Text fontSize="sm" color="text.muted">
                This table allows you to tweak group configurations.{" "}
                <Text as="span" fontWeight="bold">
                  Changes will be staged and must be published to take effect
                </Text>
              </Text>
              <Heading size="md" pt="10px">
                Options
              </Heading>
              <Flex gap="10px" flexDir={"row"} wrap={"wrap"}>
                <CreateNewGroup groups={groupsData} assignment={assignment} transitionsEnabled={transitionsEnabled} />
                <BulkAssignGroup groups={groupsData} assignment={assignment} />
                <BulkModifyGroup
                  groups={groupsData}
                  assignment={assignment}
                  profiles={profiles}
                  trigger={
                    <Button size="sm" variant="outline">
                      Tweak a Group
                    </Button>
                  }
                />
              </Flex>
            </>
          )}
          {groupViewOn ? (
            <TableByGroups
              assignment={assignment}
              profiles={profiles}
              groupsData={groupsData}
              copyStatus={copyStatus}
              onSplit={
                canTransition
                  ? (group) => withStagingMode("transition", () => setDialog({ kind: "split", group }))
                  : undefined
              }
              onMerge={
                canTransition
                  ? (selected) => withStagingMode("transition", () => setDialog({ kind: "merge", selected }))
                  : undefined
              }
            />
          ) : (
            <TableByStudents
              assignment={assignment}
              groupsData={groupsData}
              profiles={profiles}
              loading={loading}
              copyStatus={copyStatus}
            />
          )}
        </Tabs.Content>
        <Tabs.Content value="archived">
          <ArchivedGroupsSection
            assignment={assignment}
            course_id={course_id}
            archivedGroups={archivedGroups}
            transitions={transitions}
            jobs={jobs}
            names={names}
          />
        </Tabs.Content>
      </Tabs.Root>
    </Box>
  );
}

/**
 * Display assignment data sorting by groups with ungrouped profiles at the bottom.  Shown when
 * "View by group" is toggled on.
 */
function TableByGroups({
  assignment,
  profiles,
  groupsData,
  copyStatus,
  onSplit,
  onMerge
}: {
  assignment: Assignment;
  profiles: RolesWithProfilesAndGroupMemberships[] | undefined;
  groupsData: AssignmentGroupWithMembersAndMentor[];
  copyStatus: CopyStatus;
  /** Left out for those who can't split or merge groups. */
  onSplit?: (group: AssignmentGroupWithMembersAndMentor) => void;
  onMerge?: (selected: AssignmentGroupWithMembersAndMentor[]) => void;
}) {
  const errorRole = useStaffErrorRole();
  const { stagedTransitions } = useGroupManagement();
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const stagedGroupIds = new Set(
    stagedTransitions.flatMap((t) => [...t.sourceGroups.map((g) => g.id), ...(t.targetGroup ? [t.targetGroup.id] : [])])
  );
  // An empty group has nobody to merge, and a group can be in one staged change.
  const isMergeable = (group: AssignmentGroupWithMembersAndMentor) =>
    group.assignment_groups_members.length > 0 && !stagedGroupIds.has(group.id);
  const selectedGroups = groupsData.filter((group) => selectedIds.includes(group.id) && isMergeable(group));
  const graders = useGradersAndInstructors();
  // Edit Group stages a change, so it needs publish_groups (#1010). The mentor drop-down saves
  // the group at once and needs manage_groups; without it the mentor is shown as text.
  const canEditGroups = useCapability("publish_groups");
  const canManageGroups = useCapability("manage_groups");
  const { assignmentGroupsWithMembers } = useCourseController();
  const [updatingMentorGroupId, setUpdatingMentorGroupId] = useState<number | null>(null);

  const updateMentor = async (groupId: number, mentorProfileId: string | null) => {
    setUpdatingMentorGroupId(groupId);
    try {
      await assignmentGroupsWithMembers.update(groupId, { mentor_profile_id: mentorProfileId });
      toaster.create({ title: "Mentor updated", type: "success" });
    } catch (e) {
      reportUnexpectedError(
        e,
        { operation: "update_group_mentor", group_id: groupId, assignment_id: assignment.id },
        { expected: ["42501"] }
      );
      toaster.create({
        title: "Error updating mentor",
        description: getUserFacingErrorMessage(e, { role: errorRole }),
        type: "error"
      });
    } finally {
      setUpdatingMentorGroupId(null);
    }
  };

  /**
   * Export groups data to CSV: GroupName, StudentNames (Name <email> per member, comma-separated), MentorName.
   */
  const exportToCSV = () => {
    const headers = ["GroupName", "StudentNames", "MentorName"];
    const rows: string[][] = [];

    const sortedGroups = [...groupsData].sort((a, b) => a.name.localeCompare(b.name));

    sortedGroups.forEach((group) => {
      const studentLabels = group.assignment_groups_members
        .map((member) => {
          const row = profiles?.find((p) => p.private_profile_id === member.profile_id);
          return formatNameEmailLabel(row?.profiles.name, row?.users?.email ?? null);
        })
        .sort((a, b) => a.localeCompare(b));

      const mentor = group.mentor_profile_id ? graders.find((g) => g.id === group.mentor_profile_id) : undefined;
      const mentorLabel = mentor ? formatNameEmailLabel(mentor.name, mentor.userEmail) : "";

      rows.push([group.name, studentLabels.join(", "), mentorLabel]);
    });

    const ungroupedProfiles = profiles
      ?.filter((profile) => !findGroupForProfileOnAssignment(groupsData, assignment.id, profile.private_profile_id))
      .slice()
      .sort((a, b) => (a.profiles.name ?? "").localeCompare(b.profiles.name ?? ""));
    ungroupedProfiles?.forEach((profile) => {
      rows.push(["(Ungrouped)", formatNameEmailLabel(profile.profiles.name, profile.users?.email ?? null), ""]);
    });

    const csvContent = [headers.join(","), ...rows.map((row) => row.map(escapeCSVCell).join(","))].join("\n");

    downloadCSV(csvContent, `assignment_groups_${new Date().toISOString().split("T")[0]}.csv`);
  };

  return (
    <Flex gap="15px" flexDir={"column"} paddingTop={"10px"}>
      <Flex justifyContent="space-between" alignItems="center">
        <Heading size="md">Groups</Heading>
        <HStack>
          {onMerge && selectedGroups.length >= 2 && (
            <Button size="sm" variant="outline" onClick={() => onMerge(selectedGroups)}>
              <Icon as={FaObjectGroup} />
              Merge Selected Groups
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={exportToCSV}>
            <Icon as={FaDownload} mr={2} />
            Export as CSV
          </Button>
        </HStack>
      </Flex>
      <Table.Root width="100%" striped>
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>Group</Table.ColumnHeader>
            <Table.ColumnHeader>Members</Table.ColumnHeader>
            <Table.ColumnHeader>Mentor</Table.ColumnHeader>
            {copyStatus && <Table.ColumnHeader>Repository copy</Table.ColumnHeader>}
            {(canEditGroups || onSplit) && <Table.ColumnHeader>Actions</Table.ColumnHeader>}
            <Table.ColumnHeader>Error</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {groupsData.map((group) => {
            let errorMessage;
            let error = false;
            if (assignment.group_config === "groups" && !group) {
              errorMessage = "Student is not in a group";
              error = true;
            } else if (
              group &&
              assignment.min_group_size !== null &&
              group.assignment_groups_members.length < assignment.min_group_size
            ) {
              errorMessage = `Group is too small (min: ${assignment.min_group_size}, current: ${group.assignment_groups_members.length})`;
              error = true;
            } else if (
              group &&
              assignment.max_group_size !== null &&
              group.assignment_groups_members.length > assignment.max_group_size
            ) {
              errorMessage = `Group is too large (max: ${assignment.max_group_size}, current: ${group.assignment_groups_members.length})`;
              error = true;
            }

            return (
              <Table.Row key={group.id}>
                <ReportBlock>
                  <Table.Cell>
                    {onMerge ? (
                      <Checkbox
                        checked={selectedGroups.includes(group)}
                        disabled={!isMergeable(group)}
                        inputProps={{ "aria-label": `Select ${group.name} to merge` }}
                        onCheckedChange={(e) =>
                          setSelectedIds((ids) =>
                            e.checked === true ? [...ids, group.id] : ids.filter((id) => id !== group.id)
                          )
                        }
                      >
                        {group.name}
                      </Checkbox>
                    ) : (
                      group.name
                    )}
                  </Table.Cell>
                </ReportBlock>
                <GroupMembersCell group={group} profiles={profiles} />
                <Table.Cell>
                  {canManageGroups ? (
                    <NativeSelect.Root size="sm" disabled={updatingMentorGroupId === group.id}>
                      <NativeSelect.Field
                        value={group.mentor_profile_id ?? ""}
                        onChange={(e) => {
                          updateMentor(group.id, e.target.value || null);
                        }}
                      >
                        <option value="">No mentor</option>
                        {graders.map((grader) => (
                          <option key={grader.id} value={grader.id}>
                            {grader.name}
                          </option>
                        ))}
                      </NativeSelect.Field>
                    </NativeSelect.Root>
                  ) : (
                    <Text>{graders.find((grader) => grader.id === group.mentor_profile_id)?.name ?? "No mentor"}</Text>
                  )}
                </Table.Cell>
                {copyStatus && <Table.Cell>{copyStatus(groupKey(group.id))}</Table.Cell>}
                {(canEditGroups || onSplit) && (
                  <Table.Cell>
                    <HStack gap={1}>
                      {canEditGroups && (
                        <BulkModifyGroup
                          groups={groupsData}
                          assignment={assignment}
                          profiles={profiles as RolesWithProfilesAndGroupMemberships[]}
                          groupToModify={group}
                          trigger={
                            <Button variant={"surface"} size={"xs"}>
                              <Icon as={FaEdit} /> Edit Group
                            </Button>
                          }
                        />
                      )}
                      {onSplit && (
                        <Button
                          variant="surface"
                          size="xs"
                          disabled={group.assignment_groups_members.length === 0 || stagedGroupIds.has(group.id)}
                          onClick={() => onSplit(group)}
                        >
                          <Icon as={FaObjectUngroup} /> Split Group
                        </Button>
                      )}
                    </HStack>
                  </Table.Cell>
                )}
                <Table.Cell>
                  {error ? <Text color="red">{errorMessage}</Text> : <Text color="green">OK</Text>}
                </Table.Cell>
              </Table.Row>
            );
          })}
        </Table.Body>
      </Table.Root>
      <Heading size="md">Ungrouped Profiles</Heading>
      <TableByStudents
        assignment={assignment}
        groupsData={groupsData}
        profiles={profiles?.filter(
          (profile) => !findGroupForProfileOnAssignment(groupsData, assignment.id, profile.private_profile_id)
        )}
        loading={false}
        copyStatus={copyStatus}
      />
    </Flex>
  );
}

/**
 * Shows the table of students, their groups, and problems with their groups.  Displayed when
 * "View by group" is toggled off and used to display ungrouped profiles in group view.
 */
function TableByStudents({
  assignment,
  groupsData,
  profiles,
  loading,
  copyStatus
}: {
  assignment: Assignment;
  groupsData: AssignmentGroupWithMembersAndMentor[];
  profiles: RolesWithProfilesAndGroupMemberships[] | undefined;
  loading: boolean;
  copyStatus: CopyStatus;
}) {
  const { movingProfiles, groupsToCreate, movesToFulfill, addMovesToFulfill, stagedTransitions } = useGroupManagement();
  const [groupId, setGroupId] = useState<string | undefined>(undefined);
  // Without publish_groups the Edit Group and Move Student actions are hidden (#1010).
  const canEditGroups = useCapability("publish_groups");

  /**
   * Export students data to CSV (Student as Name <email>, group, validation status).
   */
  const exportToCSV = () => {
    const headers = ["Student", "Group", "Status"];
    const rows: string[][] = [];

    const sortedProfiles = profiles
      ? [...profiles].sort((a, b) => (a.profiles.name ?? "").localeCompare(b.profiles.name ?? ""))
      : [];

    sortedProfiles.forEach((profile) => {
      const group = findGroupForProfileOnAssignment(groupsData, assignment.id, profile.private_profile_id);

      let status = "OK";
      if (assignment.group_config === "groups" && !group) {
        status = "Not in a group";
      } else if (
        group &&
        assignment.min_group_size !== null &&
        group.assignment_groups_members.length < assignment.min_group_size
      ) {
        status = `Group too small (min: ${assignment.min_group_size})`;
      } else if (
        group &&
        assignment.max_group_size !== null &&
        group.assignment_groups_members.length > assignment.max_group_size
      ) {
        status = `Group too large (max: ${assignment.max_group_size})`;
      }

      rows.push([
        formatNameEmailLabel(profile.profiles.name, profile.users?.email ?? null),
        group ? group.name : "no group",
        status
      ]);
    });

    const csvContent = [headers.join(","), ...rows.map((row) => row.map(escapeCSVCell).join(","))].join("\n");

    downloadCSV(csvContent, `students_export_${new Date().toISOString().split("T")[0]}.csv`);
  };

  const getNewGroup = (profile_id: string) => {
    const move = movesToFulfill?.find((move) => {
      return move.profile_id == profile_id;
    });
    const group = groupsToCreate?.find((group) => {
      return group.member_ids.find((member) => member == profile_id);
    });
    if (move) {
      return (
        groupsData.find((group) => {
          return group.id == move.new_group_id;
        })?.name ?? "not in group"
      );
    } else if (group) {
      return group.name;
    }
    return destinationOf(stagedTransitions, profile_id) ?? "not in group";
  };
  return (
    <Flex gap="15px" flexDir={"column"} paddingTop={"10px"}>
      <Flex justifyContent="space-between" alignItems="center">
        <Heading size="md">Students</Heading>
        <Button size="sm" variant="outline" onClick={exportToCSV}>
          <Icon as={FaDownload} mr={2} />
          Export as CSV
        </Button>
      </Flex>
      <Table.Root striped>
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>Student</Table.ColumnHeader>
            <Table.ColumnHeader>Group</Table.ColumnHeader>
            {copyStatus && <Table.ColumnHeader>Repository copy</Table.ColumnHeader>}
            {canEditGroups && <Table.ColumnHeader>Actions</Table.ColumnHeader>}
            <Table.ColumnHeader>Error</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {profiles?.map((profile) => {
            const group = findGroupForProfileOnAssignment(groupsData, assignment.id, profile.private_profile_id);
            let errorMessage;
            let error = false;
            if (assignment.group_config === "groups" && !group) {
              errorMessage = "Student is not in a group";
              error = true;
            } else if (
              group &&
              assignment.min_group_size !== null &&
              group.assignment_groups_members.length < assignment.min_group_size
            ) {
              errorMessage = `Group is too small (min: ${assignment.min_group_size}, current: ${group.assignment_groups_members.length})`;
              error = true;
            } else if (
              group &&
              assignment.max_group_size !== null &&
              group.assignment_groups_members.length > assignment.max_group_size
            ) {
              errorMessage = `Group is too large (max: ${assignment.max_group_size}, current: ${group.assignment_groups_members.length})`;
              error = true;
            }
            return (
              <Table.Row key={profile.id}>
                <ReportBlock>
                  <Table.Cell>{profile.profiles.name}</Table.Cell>
                </ReportBlock>
                <Table.Cell>
                  <Flex alignItems={"center"} gap="3px">
                    {!movingProfiles.includes(profile.private_profile_id) ? (
                      <>
                        <ReportBlock>
                          <Text> {group ? group.name : "no group"}</Text>
                        </ReportBlock>
                      </>
                    ) : (
                      <VStack gap={1} textAlign="left" alignItems="flex-start">
                        <ReportBlock>
                          <Text
                            textDecoration={"line-through"}
                            border="1px solid"
                            borderColor="border.error"
                            bg="red.subtle"
                            borderRadius="md"
                            p="2"
                          >
                            {group ? group.name : "no group"}
                          </Text>
                        </ReportBlock>
                        <Text
                          border="1px solid"
                          borderColor="border.success"
                          bg="green.subtle"
                          borderRadius="md"
                          p="2"
                          fontWeight={"bold"}
                        >
                          <ReportBlock>{getNewGroup(profile.private_profile_id) ?? ""}</ReportBlock>
                        </Text>
                      </VStack>
                    )}
                  </Flex>
                </Table.Cell>
                {copyStatus && (
                  <Table.Cell>
                    {copyStatus(group ? groupKey(group.id) : profileKey(profile.private_profile_id))}
                  </Table.Cell>
                )}
                {canEditGroups && (
                  <Table.Cell>
                    <HStack gap={1}>
                      <BulkModifyGroup
                        groups={groupsData}
                        assignment={assignment}
                        profiles={profiles as RolesWithProfilesAndGroupMemberships[]}
                        groupToModify={group}
                        trigger={
                          <Button variant={"surface"} size={"xs"}>
                            <Icon as={FaEdit} /> Edit Group
                          </Button>
                        }
                      />
                      <Dialog.Root placement={"center"}>
                        <Dialog.Trigger asChild>
                          <Button
                            variant={"surface"}
                            size={"xs"}
                            _hover={{ textDecoration: "underline", backgroundColor: "transparent" }}
                          >
                            <Icon as={FaArrowRight} /> Move Student
                          </Button>
                        </Dialog.Trigger>
                        <Portal>
                          <Dialog.Positioner>
                            <Dialog.Backdrop />
                            <Dialog.Content>
                              <Dialog.Header>
                                <Dialog.Title>
                                  Move student <ReportBlock>{profile.profiles.name}</ReportBlock>
                                </Dialog.Title>
                              </Dialog.Header>
                              <Dialog.Body>
                                <Text>
                                  <strong>Current group:</strong>{" "}
                                  <ReportBlock>{group ? group.name : "no group"}</ReportBlock>{" "}
                                </Text>
                                <Text>
                                  <strong>Move to:</strong>
                                </Text>

                                <NativeSelect.Root disabled={loading}>
                                  <ReportBlock>
                                    <NativeSelect.Field
                                      value={groupId ?? group?.id ?? ""}
                                      onChange={(e) => {
                                        setGroupId(e.target.value);
                                      }}
                                    >
                                      <option value="">(No group)</option>
                                      {groupsData?.map((group) => (
                                        <option key={group.id} value={group.id}>
                                          {group.name}
                                        </option>
                                      ))}
                                    </NativeSelect.Field>
                                  </ReportBlock>
                                </NativeSelect.Root>

                                <Dialog.Footer>
                                  <Dialog.ActionTrigger asChild>
                                    <Button
                                      colorPalette={"red"}
                                      variant="surface"
                                      onClick={() => {
                                        setGroupId(undefined);
                                      }}
                                    >
                                      Cancel
                                    </Button>
                                  </Dialog.ActionTrigger>
                                  <Dialog.ActionTrigger asChild>
                                    <Button
                                      colorPalette={"green"}
                                      onClick={() => {
                                        {
                                          const raw = groupId ?? "";
                                          const newGroupId =
                                            raw === "" || raw === "undefined"
                                              ? null
                                              : (() => {
                                                  const n = Number(raw);
                                                  return Number.isFinite(n) ? n : null;
                                                })();
                                          if (newGroupId !== null && group?.id === newGroupId) {
                                            toaster.error({
                                              title: "Failed to stage changes",
                                              description: "Cannot move student to a group they are already in"
                                            });
                                          } else {
                                            addMovesToFulfill([
                                              {
                                                profile_id: profile.private_profile_id,
                                                old_group_id:
                                                  findGroupForProfileOnAssignment(
                                                    groupsData,
                                                    assignment.id,
                                                    profile.private_profile_id
                                                  )?.id ?? null,
                                                new_group_id: newGroupId
                                              }
                                            ]);
                                          }
                                        }
                                        setGroupId(undefined);
                                      }}
                                    >
                                      Stage Changes
                                    </Button>
                                  </Dialog.ActionTrigger>
                                </Dialog.Footer>
                              </Dialog.Body>
                            </Dialog.Content>
                          </Dialog.Positioner>
                        </Portal>
                      </Dialog.Root>
                    </HStack>
                  </Table.Cell>
                )}
                <Table.Cell>
                  {error ? <Text color="red">{errorMessage}</Text> : <Text color="green">OK</Text>}
                </Table.Cell>
              </Table.Row>
            );
          })}
        </Table.Body>
      </Table.Root>
    </Flex>
  );
}

export default function AssignmentGroupsPage() {
  const { course_id, assignment_id } = useParams();
  const assignmentQuery = useShow<Assignment>({ resource: "assignments", id: Number(assignment_id) });
  if (assignmentQuery.query.isLoading) {
    return (
      <Box>
        <Skeleton height="100px" />
      </Box>
    );
  }
  const assignment = assignmentQuery.query.data;
  if (!assignment?.data) {
    return (
      <Box>
        <Text>Unable to load assignment </Text>
      </Box>
    );
  }
  return (
    <GroupManagementProvider>
      <Box>
        <Heading size="md">Configure Groups</Heading>
        {(assignment.data.group_config === "groups" || assignment.data.group_config === "both") && (
          <AssignmentGroupsTable assignment={assignment.data} course_id={Number(course_id)} />
        )}
        {assignment.data.group_config === "individual" && (
          <Text fontSize="sm" color="text.muted">
            This is an individual assignment, so group configuration is not applicable
          </Text>
        )}
      </Box>
    </GroupManagementProvider>
  );
}
