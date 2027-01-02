import { toaster } from "@/components/ui/toaster";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import {
  findStagingOverlap,
  type GroupTransitionDraft,
  involvedProfileIds,
  movingProfileIds,
  type StagedGroupTransition
} from "./transitionPlan";

export type GroupCreateData = {
  name: string;
  member_ids: string[];
  tagName?: string;
  tagColor?: string;
};

export type StudentMoveData = {
  profile_id: string;
  new_group_id: number | null;
  old_group_id: number | null;
};

/**
 * What is staged. Ordinary moves and new groups go to publish_assignment_group_changes, which can succeed in part.
 * Splits and merges go to publish_assignment_group_transitions, which publishes all of them or none. Two calls can't be
 * atomic together, so only one kind is staged at a time (#1278).
 */
export type StagingMode = "idle" | "standard" | "transition";

/** Something the instructor tried to stage while the other kind was staged. */
export type StagingConflict = {
  /** What is staged now. */
  staged: Exclude<StagingMode, "idle">;
  /** Does what they tried, once the staged changes are cleared. */
  proceed: () => void;
};

export type GroupManagementContextType = {
  groupsToCreate: GroupCreateData[];
  clearGroupsToCreate: () => void;
  addGroupsToCreate: (data: GroupCreateData[]) => void;
  movesToFulfill: StudentMoveData[];
  clearMovesToFulfill: () => void;
  addMovesToFulfill: (data: StudentMoveData[]) => void;
  removeMoveToFulfill: (data: StudentMoveData) => void;
  removeGroupToCreate: (data: GroupCreateData) => void;
  /** Retain only failed items (for partial success); clears successful ones. */
  retainOnlyFailedMovesAndGroups: (failedProfileIds: Set<string>, failedGroupNames: Set<string>) => void;
  /** Students who are part of a staged change. With a split or merge, also those who stay or are joined. */
  modProfiles: string[];
  /** Students who will be in another group, or in none, once the staged changes are published. */
  movingProfiles: string[];

  stagingMode: StagingMode;
  /** Splits, merges and moves with import. Previews and summaries are derived from these alone. */
  stagedTransitions: StagedGroupTransition[];
  /**
   * Stages a split, merge or move with import under a new clientTransitionId. With `replaces`, in place of that one: an
   * edited plan under the old ID would be refused as a conflict, or taken for the plan already published.
   */
  addStagedTransition: (draft: GroupTransitionDraft, replaces?: string) => void;
  removeStagedTransition: (clientTransitionId: string) => void;
  clearStagedTransitions: () => void;
  clearAllStagedChanges: () => void;
  /** Runs `action` now, or after the instructor clears the staged changes of the other kind. */
  withStagingMode: (mode: Exclude<StagingMode, "idle">, action: () => void) => void;
  stagingConflict: StagingConflict | null;
  /** Ends the prompt. With `clear`, clears the staged changes and does what was asked for. */
  resolveStagingConflict: (clear: boolean) => void;
};

export const GroupManagementContext = createContext<GroupManagementContextType>({} as GroupManagementContextType);

export const useGroupManagement = () => {
  const ctx = useContext(GroupManagementContext);
  if (!ctx) {
    throw new Error("useGroupManagement must be used within a GroupManagementProvider");
  }
  return ctx;
};

type Staged = {
  groupsToCreate: GroupCreateData[];
  movesToFulfill: StudentMoveData[];
  stagedTransitions: StagedGroupTransition[];
};
const NOTHING: Staged = { groupsToCreate: [], movesToFulfill: [], stagedTransitions: [] };

const modeOf = (s: Staged): StagingMode =>
  s.stagedTransitions.length > 0
    ? "transition"
    : s.groupsToCreate.length > 0 || s.movesToFulfill.length > 0
      ? "standard"
      : "idle";

const standardProfiles = (s: Staged) => [
  ...s.movesToFulfill.map((m) => m.profile_id),
  ...s.groupsToCreate.flatMap((g) => g.member_ids)
];

export function GroupManagementProvider({ children }: { children: React.ReactNode }) {
  const [staged, setStaged] = useState<Staged>(NOTHING);
  const [stagingConflict, setStagingConflict] = useState<StagingConflict | null>(null);
  // What was staged last. An action that waited for the prompt runs in the same tick as the clearing before it.
  const latest = useRef(staged);
  const update = (change: Partial<Staged>) => {
    latest.current = { ...latest.current, ...change };
    setStaged(latest.current);
  };

  const withStagingMode = (mode: Exclude<StagingMode, "idle">, action: () => void) => {
    const current = modeOf(latest.current);
    if (current === "idle" || current === mode) action();
    else setStagingConflict({ staged: current, proceed: action });
  };

  const addMovesToFulfill = (data: StudentMoveData[]) =>
    withStagingMode("standard", () => {
      const taken = standardProfiles(latest.current);
      if (data.some((move) => taken.includes(move.profile_id))) {
        toaster.error({
          title: "Failed to add moves to staging",
          description: "Found one or more profiles that already have staged changes"
        });
        return;
      }
      update({ movesToFulfill: latest.current.movesToFulfill.concat(data) });
    });

  const addGroupsToCreate = (data: GroupCreateData[]) =>
    withStagingMode("standard", () => {
      const taken = standardProfiles(latest.current);
      if (data.some((group) => group.member_ids.some((id) => taken.includes(id)))) {
        toaster.error({
          title: "Failed to add groups to staging",
          description: "Found one or more profiles that already have staged changes"
        });
        return;
      }
      update({ groupsToCreate: latest.current.groupsToCreate.concat(data) });
    });

  const addStagedTransition = (draft: GroupTransitionDraft, replaces?: string) =>
    withStagingMode("transition", () => {
      const others = latest.current.stagedTransitions.filter((t) => t.clientTransitionId !== replaces);
      const overlap = findStagingOverlap(others, draft);
      if (overlap) {
        toaster.error({ title: "Failed to stage this change", description: overlap });
        return;
      }
      const added: StagedGroupTransition = { ...draft, clientTransitionId: crypto.randomUUID() };
      update({ stagedTransitions: [...others, added] });
    });

  const removeStagedTransition = (clientTransitionId: string) =>
    update({
      stagedTransitions: latest.current.stagedTransitions.filter((t) => t.clientTransitionId !== clientTransitionId)
    });

  const clearAllStagedChanges = () => update(NOTHING);

  const resolveStagingConflict = (clear: boolean) => {
    const conflict = stagingConflict;
    setStagingConflict(null);
    if (!clear || !conflict) return;
    clearAllStagedChanges();
    conflict.proceed();
  };

  const retainOnlyFailedMovesAndGroups = (failedProfileIds: Set<string>, failedGroupNames: Set<string>) =>
    update({
      movesToFulfill: latest.current.movesToFulfill.filter((m) => failedProfileIds.has(m.profile_id)),
      groupsToCreate: latest.current.groupsToCreate.filter((g) => failedGroupNames.has(g.name))
    });

  const { groupsToCreate, movesToFulfill, stagedTransitions } = staged;
  const modProfiles = useMemo(
    () => [...standardProfiles(staged), ...staged.stagedTransitions.flatMap(involvedProfileIds)],
    [staged]
  );
  const movingProfiles = useMemo(
    () => [...standardProfiles(staged), ...staged.stagedTransitions.flatMap(movingProfileIds)],
    [staged]
  );

  return (
    <GroupManagementContext.Provider
      value={{
        groupsToCreate,
        clearGroupsToCreate: () => update({ groupsToCreate: [] }),
        addGroupsToCreate,
        removeGroupToCreate: (data) =>
          update({ groupsToCreate: latest.current.groupsToCreate.filter((group) => group.name !== data.name) }),
        movesToFulfill,
        clearMovesToFulfill: () => update({ movesToFulfill: [] }),
        addMovesToFulfill,
        removeMoveToFulfill: (data) =>
          update({ movesToFulfill: latest.current.movesToFulfill.filter((m) => m.profile_id !== data.profile_id) }),
        retainOnlyFailedMovesAndGroups,
        modProfiles,
        movingProfiles,
        stagingMode: modeOf(staged),
        stagedTransitions,
        addStagedTransition,
        removeStagedTransition,
        clearStagedTransitions: () => update({ stagedTransitions: [] }),
        clearAllStagedChanges,
        withStagingMode,
        stagingConflict,
        resolveStagingConflict
      }}
    >
      {children}
    </GroupManagementContext.Provider>
  );
}
