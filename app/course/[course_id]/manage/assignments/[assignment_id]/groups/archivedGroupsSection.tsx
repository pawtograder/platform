"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { formerMembersLabel, useFormerGroupMembers } from "@/hooks/useArchivedAssignmentGroups";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { fetchPostgrestAllPages } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { Assignment, AssignmentGroupWithMembersAndMentor } from "@/utils/supabase/DatabaseTypes";
import { Badge, Box, Heading, HStack, Link, Table, Text, VStack } from "@chakra-ui/react";
import { useEffect, useMemo, useState } from "react";
import { currentJobs, jobSource, jobTarget, SeedJobStatusBadge } from "./seedJobStatus";
import type { OwnerNames } from "./transitionFields";
import { groupKey } from "./transitionPlan";
import type { GroupTransition, SeedJob } from "./useAssignmentGroupTransitions";

/** How many of a group's submissions to link. The submission page's own switcher reaches the rest. */
const MAX_SUBMISSION_LINKS = 5;

const REASON_LABELS: Record<string, string> = {
  split: "Split",
  merged: "Merged",
  dissolved: "Dissolved",
  empty: "Empty"
};

type GroupRepository = { id: number; assignment_group_id: number | null; repository: string };
type GroupSubmission = { id: number; assignment_group_id: number | null; ordinal: number };
type GroupHistory = { repositories: GroupRepository[]; submissions: GroupSubmission[] };

/** The repositories and submissions that archived groups of this assignment left behind. */
function useArchivedGroupHistory(assignmentId: number, groupIds: number[]) {
  const idsKey = groupIds.join(",");
  const [state, setState] = useState<{ key: string; history: GroupHistory | null }>({ key: "", history: null });
  useEffect(() => {
    if (!idsKey) return;
    let cancelled = false;
    const load = async (): Promise<GroupHistory> => {
      const supabase = createClient();
      // Read by assignment, not by a list of group IDs, so the URL stays short on a large class.
      const [repositories, submissions] = await Promise.all([
        fetchPostgrestAllPages<GroupRepository>(
          supabase
            .from("repositories")
            .select("id, assignment_group_id, repository, assignment_groups!inner(archived_at)")
            .eq("assignment_id", assignmentId)
            .not("assignment_groups.archived_at", "is", null),
          [{ column: "id" }]
        ),
        fetchPostgrestAllPages<GroupSubmission>(
          supabase
            .from("submissions")
            .select("id, assignment_group_id, ordinal, assignment_groups!inner(archived_at)")
            .eq("assignment_id", assignmentId)
            .not("assignment_groups.archived_at", "is", null),
          [{ column: "id", ascending: false }]
        )
      ]);
      return { repositories, submissions };
    };
    load().then(
      (history) => {
        if (!cancelled) setState({ key: idsKey, history });
      },
      () => {
        if (!cancelled) setState({ key: idsKey, history: null });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [assignmentId, idsKey]);
  const loaded = !idsKey || state.key === idsKey;
  return { history: state.history, loaded, failed: loaded && idsKey !== "" && state.history === null };
}

/** What the split or merge that archived a group turned it into. Names groups, so render it in a ReportBlock. */
function lineageText(transition: GroupTransition, names: OwnerNames): string {
  const targets = transition.target_group_ids.map((id) => names.nameOf(groupKey(id))).join(", ");
  if (transition.transition_type === "split_to_individuals") return "Split into individuals";
  return `${transition.transition_type === "split_to_groups" ? "Split into" : "Merged into"} ${targets}`;
}

/**
 * The assignment's archived groups, read-only: why and when each was archived, who was in it, and
 * its repository and submissions.
 */
export function ArchivedGroupsSection({
  assignment,
  course_id,
  archivedGroups,
  transitions,
  jobs,
  names
}: {
  assignment: Pick<Assignment, "id" | "git_provider">;
  course_id: number;
  archivedGroups: AssignmentGroupWithMembersAndMentor[];
  /** The assignment's published splits and merges, and the repository copies they started. */
  transitions: GroupTransition[];
  jobs: SeedJob[];
  names: OwnerNames;
}) {
  const groups = useMemo(
    () =>
      [...archivedGroups].sort(
        (a, b) => (b.archived_at ?? "").localeCompare(a.archived_at ?? "") || a.name.localeCompare(b.name)
      ),
    [archivedGroups]
  );
  const groupIds = useMemo(() => groups.map((g) => g.id).sort((a, b) => a - b), [groups]);
  const { formerMembersByGroupId, loaded: membersLoaded, failed: membersFailed } = useFormerGroupMembers(groupIds);
  const { history, loaded: historyLoaded, failed: historyFailed } = useArchivedGroupHistory(assignment.id, groupIds);
  const repoHost = useRepoWebHost(assignment.git_provider);

  const sourceIds = new Set(transitions.flatMap((t) => t.source_group_ids));
  const showLineage = groups.some((g) => sourceIds.has(g.id));
  const latestJobs = currentJobs(jobs);

  if (groups.length === 0) {
    return (
      <Text color="fg.muted">
        This assignment has no archived groups. A group that has submissions is archived when its last member leaves.
      </Text>
    );
  }

  return (
    <Box as="section" aria-labelledby="archived-groups-heading">
      <Heading size="md" id="archived-groups-heading">
        Archived / Inactive Groups ({groups.length})
      </Heading>
      <Text fontSize="sm" color="fg.muted">
        These groups no longer have members. Their repositories, submissions and grades are kept as a record and
        can&apos;t be changed.
      </Text>
      <Table.Root width="100%" striped mt={2}>
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>Group</Table.ColumnHeader>
            <Table.ColumnHeader>Archived</Table.ColumnHeader>
            <Table.ColumnHeader>Former members</Table.ColumnHeader>
            {showLineage && <Table.ColumnHeader>Continued as</Table.ColumnHeader>}
            <Table.ColumnHeader>Repository</Table.ColumnHeader>
            <Table.ColumnHeader>Submissions</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {groups.map((group) => {
            const repositories = history?.repositories.filter((r) => r.assignment_group_id === group.id) ?? [];
            const submissions = history?.submissions.filter((s) => s.assignment_group_id === group.id) ?? [];
            const lineage = transitions
              .filter((t) => t.source_group_ids.includes(group.id))
              .sort((a, b) => a.id - b.id);
            const copies = latestJobs.filter((job) => jobSource(job) === groupKey(group.id));
            const historyPlaceholder = !historyLoaded ? "Loading…" : historyFailed ? "Couldn't load" : null;
            return (
              <Table.Row key={group.id} data-testid={`archived-group-${group.id}`}>
                <Table.Cell>
                  <ReportBlock>
                    <Text>{group.name}</Text>
                  </ReportBlock>
                </Table.Cell>
                <Table.Cell>
                  <VStack align="flex-start" gap={1}>
                    <Badge>{REASON_LABELS[group.archived_reason ?? ""] ?? "Archived"}</Badge>
                    {group.archived_at && (
                      <Text fontSize="xs" color="fg.muted">
                        <TimeZoneAwareDate date={group.archived_at} format="MMM d, h:mm a" />
                      </Text>
                    )}
                  </VStack>
                </Table.Cell>
                <Table.Cell>
                  {!membersLoaded ? (
                    "Loading…"
                  ) : membersFailed ? (
                    "Couldn't load"
                  ) : (
                    <ReportBlock>
                      <Text>{formerMembersLabel(formerMembersByGroupId.get(group.id))}</Text>
                    </ReportBlock>
                  )}
                </Table.Cell>
                {showLineage && (
                  <Table.Cell>
                    <VStack align="flex-start" gap={1}>
                      {lineage.map((t) => (
                        <ReportBlock key={t.id}>
                          <Text>{lineageText(t, names)}</Text>
                        </ReportBlock>
                      ))}
                      {copies.map((job) => (
                        <HStack key={job.id} gap={1} wrap="wrap">
                          <ReportBlock>
                            <Text fontSize="xs">{names.nameOf(jobTarget(job))}:</Text>
                          </ReportBlock>
                          <SeedJobStatusBadge
                            job={job}
                            names={names}
                            submissionUrl={(id) =>
                              `/course/${course_id}/assignments/${assignment.id}/submissions/${id}`
                            }
                          />
                        </HStack>
                      ))}
                    </VStack>
                  </Table.Cell>
                )}
                <Table.Cell>
                  {historyPlaceholder ??
                    (repositories.length === 0
                      ? "None"
                      : repositories.map((repo) => {
                          const url = repoWebUrl(repoHost, repo.repository);
                          return url ? (
                            <Link key={repo.id} href={url} target="_blank" rel="noopener noreferrer">
                              {repo.repository}
                            </Link>
                          ) : (
                            <Text key={repo.id}>{repo.repository}</Text>
                          );
                        }))}
                </Table.Cell>
                <Table.Cell>
                  {historyPlaceholder ?? (
                    <HStack gap={2} wrap="wrap">
                      <Text>{submissions.length}</Text>
                      {submissions.slice(0, MAX_SUBMISSION_LINKS).map((submission) => (
                        <Link
                          key={submission.id}
                          href={`/course/${course_id}/assignments/${assignment.id}/submissions/${submission.id}`}
                        >
                          Submission #{submission.ordinal}
                        </Link>
                      ))}
                      {submissions.length > MAX_SUBMISSION_LINKS && (
                        <Text color="fg.muted">and {submissions.length - MAX_SUBMISSION_LINKS} earlier</Text>
                      )}
                    </HStack>
                  )}
                </Table.Cell>
              </Table.Row>
            );
          })}
        </Table.Body>
      </Table.Root>
    </Box>
  );
}
