import type { RepositoryHeadInfo } from "@/supabase/functions/_shared/FunctionTypes";
import type { Json } from "@/utils/supabase/SupabaseTypes";

/**
 * Group splits, merges and moves with import (#1278), without React or Supabase: what an instructor stages, what the
 * page knows about the repositories and submissions involved, and the request that
 * publish_assignment_group_transitions takes. The request is described at _normalize_group_transitions in
 * 20261231160000_publish_assignment_group_transitions.sql, which refuses unknown fields.
 */

export type TransitionType = "split_to_individuals" | "split_to_groups" | "merge_to_group" | "move_with_import";
export type SelectionMode = "active_submission" | "default_branch_head";

/** Whoever owns a repository and its submissions: a group, or a student who works alone. */
export type OwnerKey = `group:${number}` | `profile:${string}`;
export const groupKey = (id: number): OwnerKey => `group:${id}`;
export const profileKey = (id: string): OwnerKey => `profile:${id}`;

export type StagedGroup = { id: number; name: string; memberIds: string[] };

/** A commit to copy. Which repository it is in, and the commit itself, are looked up again before publishing. */
export type StagedSource = { owner: OwnerKey; selectionMode: SelectionMode; sha: string };

export type StagedGroupTransition = {
  /**
   * The RPC's idempotency key. It belongs to one exact plan: a retry sends it again, and a plan that was edited gets a
   * new one.
   */
  clientTransitionId: string;
  transitionType: TransitionType;
  /** With everyone who was in the group when this was staged. */
  sourceGroups: StagedGroup[];
  newGroups: { name: string; memberIds: string[] }[];
  /** An existing group that others join, and who was in it. */
  targetGroup: StagedGroup | null;
  targetMemberIds: string[];
  /** Members of the source group who will work alone. */
  targetProfileIds: string[];
  stayMemberIds: string[];
  sources: StagedSource[];
  seedRepos: boolean;
  triggerSubmissions: boolean;
  cancelIncompleteReviews: boolean;
  /** Students who will work alone, whose own repository has work in it that may be replaced. It is backed up first. */
  allowReplaceSoloProfiles: string[];
  /** Students who will work alone and keep their own repository as it is: nothing is copied to them. */
  keepSoloProfiles: string[];
};
export type GroupTransitionDraft = Omit<StagedGroupTransition, "clientTransitionId">;

export type OwnerState = {
  repository: { id: number; name: string; isReady: boolean } | null;
  /** Null when there is no repository to ask about. */
  head: RepositoryHeadInfo | null;
  activeSubmission: { id: number; sha: string | null; repositoryId: number | null } | null;
  /** A student's account on the assignment's git host, which names the branch of an import. Null for a group. */
  login: string | null;
};

/** What the database and the git host say now. */
export type LiveState = {
  groups: ReadonlyMap<number, { name: string; isArchived: boolean; memberIds: string[] }>;
  /** Students who are in a group of this assignment, of those asked about. */
  groupedProfileIds: ReadonlySet<string>;
  owners: ReadonlyMap<OwnerKey, OwnerState>;
  /** Unfinished review assignments of each group's submissions. */
  incompleteReviews: ReadonlyMap<number, number>;
  /** Branches that earlier imports into each group were given, whatever became of them. */
  importBranches: ReadonlyMap<number, readonly string[]>;
};

const SHA = /^[0-9a-f]{40}$/;
export const shortSha = (sha: string) => sha.slice(0, 7);
const unique = <T>(items: T[]): T[] => [...new Set(items)];
const sorted = <T extends string | number>(items: T[]): T[] => [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const sameMembers = (a: string[], b: string[]) => sorted(a).join() === sorted(b).join();

const SUPPORTED_REPO_MODES: readonly string[] = ["template_only_staff", "template_with_student_forks"];
/** Why repositories can't be copied on this assignment, or null when they can. */
export function copyUnavailableReason(repoMode: string, transitionsEnabled: boolean): string | null {
  if (repoMode === "none" || repoMode === "no_submission") {
    return "This assignment has no student repositories, so only the groups change.";
  }
  if (!SUPPORTED_REPO_MODES.includes(repoMode)) {
    return "Repositories can't be copied on an assignment that continues an earlier one, so only the groups change.";
  }
  if (!transitionsEnabled) {
    return "Copying repositories is turned off on this Pawtograder site, so only the groups change.";
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
// Who and what a transition is about
// ------------------------------------------------------------------------------------------------
type Plan = GroupTransitionDraft;
export const isSplit = (t: Pick<Plan, "transitionType">) => t.transitionType.startsWith("split");

/** Students who end up somewhere else. */
export const movingProfileIds = (t: Plan): string[] => [
  ...t.newGroups.flatMap((g) => g.memberIds),
  ...t.targetMemberIds,
  ...t.targetProfileIds
];

/** Everyone the RPC counts as part of the transition: also those who stay, and those who are joined. */
export const involvedProfileIds = (t: Plan): string[] =>
  unique([...movingProfileIds(t), ...t.sourceGroups.flatMap((g) => g.memberIds), ...(t.targetGroup?.memberIds ?? [])]);

export const involvedGroupIds = (t: Plan): number[] => [
  ...t.sourceGroups.map((g) => g.id),
  ...(t.targetGroup ? [t.targetGroup.id] : [])
];

/** Students who move and were in no group. */
export function soloSourceProfileIds(t: Plan): string[] {
  const inSource = new Set(t.sourceGroups.flatMap((g) => g.memberIds));
  return movingProfileIds(t).filter((id) => !inSource.has(id));
}

/** Source groups that nobody stays in. */
export const emptiedGroups = (t: Plan): StagedGroup[] =>
  t.sourceGroups.filter((g) => !g.memberIds.some((id) => t.stayMemberIds.includes(id)));

/** Every owner whose repository or active submission the request names. */
export const ownerKeys = (t: Plan): OwnerKey[] =>
  unique([
    ...t.sourceGroups.map((g) => groupKey(g.id)),
    ...soloSourceProfileIds(t).map(profileKey),
    ...(t.targetGroup ? [groupKey(t.targetGroup.id)] : []),
    ...t.targetProfileIds.map(profileKey)
  ]);

/** Where a student goes: a group's name, "works alone", or null when the transition doesn't move them. */
export function destinationOf(transitions: readonly Plan[], profileId: string): string | null {
  for (const t of transitions) {
    const created = t.newGroups.find((g) => g.memberIds.includes(profileId));
    if (created) return created.name;
    if (t.targetGroup && t.targetMemberIds.includes(profileId)) return t.targetGroup.name;
    if (t.targetProfileIds.includes(profileId)) return "works alone";
  }
  return null;
}

/** Why `draft` can't be staged beside `staged`, or null. The RPC refuses the whole batch for the same reasons. */
export function findStagingOverlap(staged: readonly Plan[], draft: Plan): string | null {
  const names = draft.newGroups.map((g) => g.name.trim().toLowerCase());
  if (new Set(names).size < names.length) return "Two of the new groups have the same name.";
  for (const other of staged) {
    const groups = new Set(involvedGroupIds(other));
    if (involvedGroupIds(draft).some((id) => groups.has(id))) {
      return "One of these groups already has a staged split or merge.";
    }
    const profiles = new Set(involvedProfileIds(other));
    if (involvedProfileIds(draft).some((id) => profiles.has(id))) {
      return "One of these students is already part of a staged split or merge.";
    }
    const taken = new Set(other.newGroups.map((g) => g.name.trim().toLowerCase()));
    if (names.some((name) => taken.has(name))) return "A staged split or merge already creates a group with that name.";
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
// Commits
// ------------------------------------------------------------------------------------------------
export type HeadState = { kind: "absent" } | { kind: "ok"; sha: string } | { kind: "failed" };

/**
 * The head of an owner's default branch. A ready repository without a head counts as a failed lookup: the RPC refuses
 * to take it for a repository that isn't there.
 */
export function headState(owner: OwnerState | undefined): HeadState {
  if (!owner) return { kind: "failed" };
  if (!owner.repository) return { kind: "absent" };
  const { head } = owner;
  if (!head || head.error !== null) return { kind: "failed" };
  if (head.head_sha !== null) return SHA.test(head.head_sha) ? { kind: "ok", sha: head.head_sha } : { kind: "failed" };
  return head.is_github_ready || owner.repository.isReady ? { kind: "failed" } : { kind: "absent" };
}

export type CommitOptions = {
  submitted: { sha: string; submissionId: number } | null;
  latest: { sha: string } | null;
  headFailed: boolean;
};

/** The commits that can be copied from an owner's repository. Both are null when there is nothing to copy. */
export function commitOptions(owner: OwnerState | undefined): CommitOptions {
  const head = headState(owner);
  if (!owner?.repository || head.kind === "absent") {
    return { submitted: null, latest: null, headFailed: head.kind === "failed" };
  }
  const submission = owner.activeSubmission;
  const submitted =
    submission?.sha && SHA.test(submission.sha) && submission.repositoryId === owner.repository.id
      ? { sha: submission.sha, submissionId: submission.id }
      : null;
  return { submitted, latest: head.kind === "ok" ? { sha: head.sha } : null, headFailed: head.kind === "failed" };
}

/** What is copied unless the instructor chooses otherwise: the submitted commit, or the latest when none was. */
export function chooseSource(
  owner: OwnerKey,
  state: OwnerState | undefined,
  preferred?: SelectionMode
): StagedSource | null {
  const { submitted, latest } = commitOptions(state);
  if (submitted && (preferred !== "default_branch_head" || !latest)) {
    return { owner, selectionMode: "active_submission", sha: submitted.sha };
  }
  return latest ? { owner, selectionMode: "default_branch_head", sha: latest.sha } : null;
}

/** Whether copying to this student would replace work of their own. Unknown counts as yes, as in the RPC. */
export function hasOwnWork(owner: OwnerState | undefined): boolean {
  return headState(owner).kind === "ok" && owner?.head?.is_diverged_from_handout !== false;
}

/** The name of an import branch: _seed_import_branch in the migration. */
export function importBranch(sourceName: string): string {
  const slug = sourceName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/g, "");
  if (slug === "") return "import/source";
  return `import/${slug.startsWith("split-job-") ? "student-" : ""}${slug}`;
}

/**
 * The branch each source is imported to, in the order of the request, as _publish_group_transitions_once allocates it: named
 * after the group, the student's account, or else the repository. A name that an earlier import into the same group has gets
 * the number of the new copy, which doesn't exist before the publish.
 */
export function allocateImportBranches(
  sources: readonly { groupName: string | null; login: string | null; repository: string }[],
  taken: readonly string[]
): string[] {
  const used = new Set(taken);
  return sources.map(({ groupName, login, repository }) => {
    const name = groupName !== null ? `group-${groupName}` : login || repository.slice(repository.indexOf("/") + 1);
    const branch = importBranch(name);
    if (used.has(branch)) return `${branch.slice(0, 90).replace(/-+$/, "")}-job-${COPY_NUMBER}`;
    used.add(branch);
    return branch;
  });
}
/** Stands for the number of a copy in the name of a branch. */
export const COPY_NUMBER = "<number>";

// ------------------------------------------------------------------------------------------------
// The request
// ------------------------------------------------------------------------------------------------
type Destination = { mode: "seed_main" | "import_branch" } & (
  | { new_group_index: number }
  | { target_group_id: number }
  | { target_profile_id: string }
);
type SourcePayload = {
  source_repository_id: number;
  selected_sha: string;
  selection_mode: SelectionMode;
  source_submission_id?: number;
  target_destinations: Destination[];
};
export type TransitionPayload = {
  client_transition_id: string;
  request_fingerprint: string;
  transition_type: TransitionType;
  source_group_ids: number[];
  new_groups: { name: string; member_ids: string[] }[];
  target_group_id: number | null;
  target_member_ids: string[];
  target_profile_ids: string[];
  stay_member_ids: string[];
  expected_source_rosters: Record<string, string[]>;
  expected_target_rosters: Record<string, string[]>;
  expected_active_submission_ids: Record<string, number | null>;
  preview_target_shas: Record<string, string | null>;
  sources: SourcePayload[];
  seed_repos: boolean;
  trigger_submissions: boolean;
  cancel_incomplete_reviews: boolean;
  allow_replace_solo_profiles: string[];
};

/** What the confirmation shows. */
export type TransitionSummary = {
  copies: {
    owner: OwnerKey;
    sha: string;
    selectionMode: SelectionMode;
    changedSinceStaged: boolean;
    /** Where an import goes. Null for a split, which copies to the default branch. */
    branch: string | null;
  }[];
  /** Who has work that will not be copied, because their repository had none when this was staged. */
  notCopied: OwnerKey[];
  /** How many repositories each copy goes to. */
  copyTargets: number;
  backupProfileIds: string[];
  gradingRuns: number;
  reviewsToCancel: number;
  /** Set when the members of an existing target changed since this was staged. The instructor has to confirm the new ones. */
  changedTarget: ChangedTarget | null;
  /** An existing target keeps its default branch and its active submission. */
  targetHasSubmission: boolean;
};

export type ChangedTarget = {
  name: string;
  /** Everyone who will be in the group, and so can read what is imported: its members now, and those who join. */
  recipientIds: string[];
  /** Members now who weren't when this was staged. */
  addedIds: string[];
  /** Members then who aren't now. */
  removedIds: string[];
  /** Names this exact set of recipients. Another change needs another confirmation. */
  confirmationKey: string;
};

function changedTarget(staged: StagedGroupTransition, memberIds: string[] | undefined): ChangedTarget | null {
  const target = staged.targetGroup;
  if (!target || !memberIds || sameMembers(memberIds, target.memberIds)) return null;
  return {
    name: target.name,
    recipientIds: unique([...memberIds, ...staged.targetMemberIds]),
    addedIds: memberIds.filter((id) => !target.memberIds.includes(id)),
    removedIds: target.memberIds.filter((id) => !memberIds.includes(id)),
    confirmationKey: `${staged.clientTransitionId}:${sorted(memberIds).join()}`
  };
}

/** Everyone who will be in a group, or work alone in a repository, that this changes. They can read what it copies there. */
export const currentRecipientIds = (staged: StagedGroupTransition, live: LiveState): string[] =>
  unique([
    ...(staged.targetGroup ? (live.groups.get(staged.targetGroup.id)?.memberIds ?? []) : []),
    ...staged.targetMemberIds,
    ...staged.newGroups.flatMap((group) => group.memberIds),
    ...staged.targetProfileIds
  ]);

/** Why a transition can't be published as it is staged. `owner` is who it is about. */
export type TransitionIssue = {
  kind:
    | "group_changed"
    | "student_grouped"
    | "head_failed"
    | "source_gone"
    | "submission_gone"
    | "needs_replace_consent";
  owner: OwnerKey;
};

export type PreparedTransition = {
  staged: StagedGroupTransition;
  /** Everything but the fingerprint. Null when there are issues. */
  payload: Omit<TransitionPayload, "request_fingerprint"> | null;
  issues: TransitionIssue[];
  summary: TransitionSummary;
};

/** Turns a staged transition into a request about the groups, commits and submissions as they are now. */
export function prepareTransition(staged: StagedGroupTransition, live: LiveState): PreparedTransition {
  const issues: TransitionIssue[] = [];
  const split = isSplit(staged);

  for (const group of staged.sourceGroups) {
    const now = live.groups.get(group.id);
    if (!now || now.isArchived || !sameMembers(now.memberIds, group.memberIds)) {
      issues.push({ kind: "group_changed", owner: groupKey(group.id) });
    }
  }
  const target = staged.targetGroup;
  const targetNow = target ? live.groups.get(target.id) : undefined;
  if (target && (!targetNow || targetNow.isArchived)) {
    issues.push({ kind: "group_changed", owner: groupKey(target.id) });
  }
  const solo = soloSourceProfileIds(staged);
  for (const id of solo) {
    if (live.groupedProfileIds.has(id)) issues.push({ kind: "student_grouped", owner: profileKey(id) });
  }

  const copiedProfiles = staged.targetProfileIds.filter((id) => !staged.keepSoloProfiles.includes(id));
  const mode = split ? ("seed_main" as const) : ("import_branch" as const);
  const destinations: Destination[] = staged.seedRepos
    ? [
        ...staged.newGroups.map((_, new_group_index) => ({ new_group_index, mode })),
        ...(target ? [{ target_group_id: target.id, mode }] : []),
        ...sorted(copiedProfiles).map((target_profile_id) => ({ target_profile_id, mode }))
      ]
    : [];
  const seedRepos = destinations.length > 0 && staged.sources.length > 0;

  const sources: SourcePayload[] = [];
  const copies: TransitionSummary["copies"] = [];
  const backupProfileIds: string[] = [];
  const previewTargetShas: Record<string, string | null> = {};
  if (seedRepos) {
    for (const source of staged.sources) {
      const state = live.owners.get(source.owner);
      const { submitted, latest, headFailed } = commitOptions(state);
      const useSubmitted = source.selectionMode === "active_submission";
      const commit = useSubmitted ? submitted : latest;
      if (!state?.repository || !commit) {
        const kind = headFailed ? "head_failed" : useSubmitted && latest ? "submission_gone" : "source_gone";
        issues.push({ kind, owner: source.owner });
        continue;
      }
      sources.push({
        source_repository_id: state.repository.id,
        selected_sha: commit.sha,
        selection_mode: source.selectionMode,
        // Only here. Which submission is active is in expected_active_submission_ids for either mode.
        ...(useSubmitted && submitted ? { source_submission_id: submitted.submissionId } : {}),
        target_destinations: destinations
      });
      copies.push({
        owner: source.owner,
        sha: commit.sha,
        selectionMode: source.selectionMode,
        changedSinceStaged: commit.sha !== source.sha,
        branch: null
      });
    }
    if (!split) {
      const branches = allocateImportBranches(
        copies.map(({ owner }) => {
          const state = live.owners.get(owner);
          const group = staged.sourceGroups.find((g) => groupKey(g.id) === owner);
          return {
            groupName: group ? (live.groups.get(group.id)?.name ?? group.name) : null,
            login: state?.login ?? null,
            repository: state?.repository?.name ?? ""
          };
        }),
        target ? (live.importBranches.get(target.id) ?? []) : []
      );
      copies.forEach((copy, i) => (copy.branch = branches[i]));
    }
    // Every destination that exists already. "Could not be read" is not "has no repository".
    const existing = [...(target ? [groupKey(target.id)] : []), ...sorted(copiedProfiles).map(profileKey)];
    for (const key of existing) {
      const state = live.owners.get(key);
      const head = headState(state);
      if (head.kind === "failed") {
        issues.push({ kind: "head_failed", owner: key });
        continue;
      }
      previewTargetShas[key] = head.kind === "ok" ? head.sha : null;
      if (key.startsWith("profile:") && hasOwnWork(state)) {
        const id = key.slice("profile:".length);
        if (staged.allowReplaceSoloProfiles.includes(id)) backupProfileIds.push(id);
        else issues.push({ kind: "needs_replace_consent", owner: key });
      }
    }
  }

  const expectedActiveSubmissionIds: Record<string, number | null> = {};
  for (const key of ownerKeys(staged)) {
    expectedActiveSubmissionIds[key] = live.owners.get(key)?.activeSubmission?.id ?? null;
  }
  const sourceKeys = [...staged.sourceGroups.map((g) => groupKey(g.id)), ...solo.map(profileKey)];
  const notCopied = sourceKeys.filter((key) => {
    if (!staged.seedRepos || staged.sources.some((s) => s.owner === key)) return false;
    const options = commitOptions(live.owners.get(key));
    return !!(options.submitted ?? options.latest);
  });
  const triggerSubmissions = seedRepos && split && staged.triggerSubmissions;
  const emptied = emptiedGroups(staged);
  const cancelIncompleteReviews = staged.cancelIncompleteReviews && emptied.length > 0;
  const summary: TransitionSummary = {
    copies,
    notCopied,
    copyTargets: seedRepos ? destinations.length : 0,
    backupProfileIds,
    gradingRuns: triggerSubmissions ? destinations.length : 0,
    reviewsToCancel: cancelIncompleteReviews
      ? emptied.reduce((sum, g) => sum + (live.incompleteReviews.get(g.id) ?? 0), 0)
      : 0,
    changedTarget: changedTarget(staged, targetNow?.memberIds),
    targetHasSubmission: !!target && expectedActiveSubmissionIds[groupKey(target.id)] !== null
  };
  if (issues.length > 0) return { staged, payload: null, issues, summary };

  return {
    staged,
    issues,
    summary,
    payload: {
      client_transition_id: staged.clientTransitionId,
      transition_type: staged.transitionType,
      source_group_ids: sorted(staged.sourceGroups.map((g) => g.id)),
      // In this order: new_group_index counts on it.
      new_groups: staged.newGroups.map((g) => ({ name: g.name, member_ids: sorted(g.memberIds) })),
      target_group_id: target?.id ?? null,
      target_member_ids: sorted(staged.targetMemberIds),
      target_profile_ids: sorted(staged.targetProfileIds),
      stay_member_ids: sorted(staged.stayMemberIds),
      expected_source_rosters: Object.fromEntries(staged.sourceGroups.map((g) => [String(g.id), sorted(g.memberIds)])),
      expected_target_rosters: target && targetNow ? { [String(target.id)]: sorted(targetNow.memberIds) } : {},
      expected_active_submission_ids: expectedActiveSubmissionIds,
      preview_target_shas: previewTargetShas,
      sources,
      seed_repos: seedRepos,
      trigger_submissions: triggerSubmissions,
      cancel_incomplete_reviews: cancelIncompleteReviews,
      allow_replace_solo_profiles: sorted(backupProfileIds)
    }
  };
}

/** JSON with its keys sorted, so that equal plans have equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** FNV-1a with eight seeds: 64 hex digits, as SHA-256 has. */
function weakHash(text: string): string {
  let result = "";
  for (let seed = 0; seed < 8; seed++) {
    let hash = (0x811c9dc5 ^ (seed * 0x9e3779b1)) >>> 0;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    result += hash.toString(16).padStart(8, "0");
  }
  return result;
}

/**
 * The request_fingerprint of a plan: SHA-256 of its canonical JSON. Browsers have crypto.subtle only on HTTPS and
 * localhost. Without it a weaker hash will do, because the RPC also compares a digest that it computes itself.
 */
export async function requestFingerprint(plan: Omit<TransitionPayload, "request_fingerprint">): Promise<string> {
  const text = canonicalJson(plan);
  if (!globalThis.crypto?.subtle) return weakHash(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** p_transitions for prepared transitions that have no issues. */
export async function buildRequest(prepared: readonly PreparedTransition[]): Promise<Json> {
  const request = await Promise.all(
    prepared.map(async ({ payload }) => {
      if (!payload) throw new Error("A transition with issues can't be published");
      return { ...payload, request_fingerprint: await requestFingerprint(payload) };
    })
  );
  return request satisfies TransitionPayload[] as unknown as Json;
}
