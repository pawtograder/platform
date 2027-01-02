import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Radio, RadioGroup } from "@/components/ui/radio";
import { useCapability, useIsAdmin, useIsInstructor } from "@/hooks/useClassProfiles";
import { useAllStudentRoles } from "@/hooks/useCourseController";
import { createClient } from "@/utils/supabase/client";
import type { AssignmentGroupWithMembersAndMentor } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Code, HStack, Spinner, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  chooseSource,
  commitOptions,
  groupKey,
  headState,
  type LiveState,
  type OwnerKey,
  profileKey,
  type SelectionMode,
  shortSha,
  type StagedSource
} from "./transitionPlan";

/**
 * Whether the viewer may split and merge groups, and retry a copy. The role decides and not the manage_groups
 * capability, which graders can have: a transition hands one student's work to others (ADR 5).
 */
export function useCanTransitionGroups(): boolean {
  const isInstructor = useIsInstructor();
  const isAdmin = useIsAdmin();
  return isInstructor || isAdmin;
}

export type GroupRepoTransitionsFlag = {
  status: "loading" | "error" | "ready";
  /** Known boolean when `status === "ready"`, null while loading or on error. */
  enabled: boolean | null;
  /** Re-runs the lookup after an error. */
  retry: () => void;
};

/**
 * Whether splits and merges can copy repositories on this site. Only administrators can read system_settings, so this
 * asks the database function, which answers only those who can split and merge groups of the course. Reports explicit
 * loading and error states so callers never treat an unresolved or failed lookup as "copying off". Pass false for
 * `enabled` to not ask.
 */
export function useGroupRepoTransitionsEnabled(courseId: number, enabled = true): GroupRepoTransitionsFlag {
  const canTransition = useCanTransitionGroups();
  const shouldAsk = enabled && canTransition;
  const [attempt, setAttempt] = useState(0);
  const key = `${attempt}:${courseId}`;
  const [state, setState] = useState<{
    key: string;
    status: "ready" | "error";
    enabled: boolean | null;
  } | null>(null);

  useEffect(() => {
    if (!shouldAsk) return;
    let cancelled = false;
    const load = async () => {
      const { data, error } = await createClient().rpc("group_repo_transitions_enabled", { p_class_id: courseId });
      if (error) throw error;
      if (!cancelled) setState({ key, status: "ready", enabled: data === true });
    };
    load().catch((error) => {
      Sentry.captureException(error);
      if (!cancelled) setState({ key, status: "error", enabled: null });
    });
    return () => {
      cancelled = true;
    };
  }, [courseId, shouldAsk, key]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return useMemo<GroupRepoTransitionsFlag>(() => {
    if (!shouldAsk) return { status: "ready", enabled: false, retry };
    if (state === null || state.key !== key) return { status: "loading", enabled: null, retry };
    return { status: state.status, enabled: state.enabled, retry };
  }, [shouldAsk, state, key, retry]);
}

/** Shows loading or error feedback while checking the site's repository-copy setting. */
export function TransitionFlagStatus({ flag, required }: { flag: GroupRepoTransitionsFlag; required: boolean }) {
  if (!required || flag.status === "ready") return null;
  if (flag.status === "loading") {
    return (
      <HStack>
        <Spinner size="sm" />
        <Text fontSize="sm">Checking whether repository copying is enabled…</Text>
      </HStack>
    );
  }
  return (
    <Alert
      status="error"
      role="alert"
      title="Could not check whether repository copying is enabled"
      endElement={
        <Button size="xs" variant="outline" onClick={flag.retry}>
          Try again
        </Button>
      }
    >
      Nothing can be staged until the site setting is loaded.
    </Alert>
  );
}

/** The name of a group or student. */
export function useOwnerNames(groups: readonly Pick<AssignmentGroupWithMembersAndMentor, "id" | "name">[]) {
  const roles = useAllStudentRoles();
  return useMemo(() => {
    const names = new Map<OwnerKey, string>();
    for (const group of groups) names.set(groupKey(group.id), group.name);
    for (const role of roles) names.set(profileKey(role.private_profile_id), role.profiles.name ?? "Unknown student");
    return {
      nameOf: (owner: OwnerKey) =>
        names.get(owner) ?? (owner.startsWith("group:") ? "Unknown group" : "Unknown student")
    };
  }, [groups, roles]);
}
export type OwnerNames = ReturnType<typeof useOwnerNames>;

/** Which commit each source is copied from: the instructor's choices, and a default for the rest. */
export function useSourceSelection(owners: readonly OwnerKey[], live: LiveState | null, initial?: StagedSource[]) {
  const [modes, setModes] = useState<Partial<Record<OwnerKey, SelectionMode>>>(() =>
    Object.fromEntries((initial ?? []).map((s) => [s.owner, s.selectionMode]))
  );
  const sources = live
    ? owners.flatMap((owner) => chooseSource(owner, live.owners.get(owner), modes[owner]) ?? [])
    : [];
  const choose = useCallback((owner: OwnerKey, mode: SelectionMode) => setModes((m) => ({ ...m, [owner]: mode })), []);
  return { sources, choose };
}

/** The commit of each source, and a choice where the repository is ahead of the submission. */
export function SourceCommits({
  sources,
  live,
  names,
  onChoose
}: {
  sources: StagedSource[];
  live: LiveState;
  names: OwnerNames;
  onChoose: (owner: OwnerKey, mode: SelectionMode) => void;
}) {
  return (
    <VStack align="stretch" gap={2} ps={6}>
      {sources.map((source) => {
        const { submitted, latest, headFailed } = commitOptions(live.owners.get(source.owner));
        const name = names.nameOf(source.owner);
        return (
          <Box key={source.owner} data-testid={`commit-${source.owner}`}>
            <ReportBlock>
              <Text fontSize="sm" fontWeight="medium">
                {name}
              </Text>
            </ReportBlock>
            {submitted && latest && submitted.sha !== latest.sha ? (
              <ReportBlock as="div">
                <RadioGroup
                  size="sm"
                  aria-label={`Commit to copy from ${name}`}
                  value={source.selectionMode}
                  onValueChange={(e) => onChoose(source.owner, e.value as SelectionMode)}
                >
                  <VStack align="flex-start" gap={1}>
                    <Radio value="active_submission">
                      Submitted commit (<Code>{shortSha(submitted.sha)}</Code>)
                    </Radio>
                    <Radio value="default_branch_head">
                      Latest commit (<Code>{shortSha(latest.sha)}</Code>)
                    </Radio>
                  </VStack>
                </RadioGroup>
              </ReportBlock>
            ) : (
              <Text fontSize="sm" color="fg.muted">
                {source.selectionMode === "active_submission" ? "Submitted commit" : "Latest commit"} (
                <Code>{shortSha(source.sha)}</Code>){headFailed && ". The latest commit could not be read."}
              </Text>
            )}
          </Box>
        );
      })}
    </VStack>
  );
}

/** Owners in `owners` whose repository could not be read. What was copied to or from them would be a guess. */
export const unreadableOwners = (live: LiveState | null, owners: readonly OwnerKey[]): OwnerKey[] =>
  live ? owners.filter((owner) => headState(live.owners.get(owner)).kind === "failed") : [];

/** Says that the lookup failed, or which repositories could not be read, and offers to ask again. */
export function LookupProblem({
  failed,
  unreadable,
  names,
  onRetry
}: {
  failed: boolean;
  unreadable: OwnerKey[];
  names: OwnerNames;
  onRetry: () => void;
}) {
  if (!failed && unreadable.length === 0) return null;
  return (
    <Alert
      status="error"
      role="alert"
      title={failed ? "The repositories and submissions could not be loaded" : "Some repositories could not be read"}
      endElement={
        <Button size="xs" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {failed ? (
        "Nothing can be staged until they are."
      ) : (
        <ReportBlock>{unreadable.map(names.nameOf).join(", ")}</ReportBlock>
      )}
    </Alert>
  );
}

/** Unfinished reviews of groups that will be archived, and the offer to cancel them. */
export function IncompleteReviews({
  count,
  cancel,
  onCancelChange
}: {
  count: number;
  cancel: boolean;
  onCancelChange: (cancel: boolean) => void;
}) {
  const canCancel = useCapability("manage_review_assignments");
  if (count === 0) return null;
  return (
    <Alert status="warning" title={`${count} unfinished review assignment${count === 1 ? "" : "s"}`}>
      <VStack align="flex-start" gap={2}>
        <Text>
          Graders are still assigned to submissions of a group that will be archived. An archived group&apos;s grade
          can&apos;t change any more.
        </Text>
        {canCancel ? (
          <Checkbox checked={cancel} onCheckedChange={(e) => onCancelChange(e.checked === true)}>
            Cancel incomplete reviews on archived source group
          </Checkbox>
        ) : (
          <Text>They stay assigned. Someone who can manage review assignments can cancel them.</Text>
        )}
      </VStack>
    </Alert>
  );
}

/** Asks for the name of a new group. */
export async function randomGroupName(): Promise<string | null> {
  const { data } = await createClient().rpc("generate_anon_name");
  return data;
}

/** Why this name can't be given to a new group, or null. `taken` are the names of active groups. */
export function takenNameError(name: string, taken: readonly string[]): string | null {
  const wanted = name.trim().toLowerCase();
  return taken.some((t) => t.toLowerCase() === wanted) ? "A group with this name already exists." : null;
}
