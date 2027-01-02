import { repositoryHeadInfo } from "@/lib/edgeFunctions";
import { fetchPostgrestAllPages } from "@/lib/TableController";
import type { RepositoryHeadInfo } from "@/supabase/functions/_shared/FunctionTypes";
import { createClient } from "@/utils/supabase/client";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";
import * as Sentry from "@sentry/nextjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import { groupKey, type LiveState, type OwnerKey, type OwnerState, profileKey } from "./transitionPlan";

/** The most that repository-head-info looks up at once. Also keeps the URL of a query short. */
const CHUNK_SIZE = 100;
function chunks<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK_SIZE) result.push(items.slice(i, i + CHUNK_SIZE));
  return result;
}

type OwnedRow = { id: number; assignment_group_id: number | null; profile_id: string | null };
const ownerOf = (row: OwnedRow): OwnerKey | null =>
  row.assignment_group_id !== null
    ? groupKey(row.assignment_group_id)
    : row.profile_id !== null
      ? profileKey(row.profile_id)
      : null;

/**
 * Reads the groups, repositories, active submissions, unfinished reviews and default branch heads that a split or merge
 * depends on. Not from the page's caches: publish_assignment_group_transitions refuses a plan that is out of date.
 * Rejects when any query fails. A single repository that can't be read is reported in its `head.error` instead.
 * Without `withHeads` the git host isn't asked, for changes that copy nothing: they must work while it is down.
 */
export async function loadLiveState(
  assignment: Pick<Assignment, "id" | "class_id" | "git_provider">,
  owners: readonly OwnerKey[],
  withHeads: boolean
): Promise<LiveState> {
  const supabase = createClient();
  const groupIds = owners.filter((k) => k.startsWith("group:")).map((k) => Number(k.slice("group:".length)));
  const profileIds = owners.filter((k) => k.startsWith("profile:")).map((k) => k.slice("profile:".length));

  /** Runs a query for the groups, and one for the students on their own. */
  const ownedRows = async <Row extends OwnedRow>(query: () => unknown): Promise<Row[]> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const filtered = query as () => any;
    const pages = await Promise.all([
      ...chunks(groupIds).map((ids) =>
        fetchPostgrestAllPages<Row>(filtered().in("assignment_group_id", ids), [{ column: "id" }])
      ),
      ...chunks(profileIds).map((ids) =>
        fetchPostgrestAllPages<Row>(filtered().is("assignment_group_id", null).in("profile_id", ids), [
          { column: "id" }
        ])
      )
    ]);
    return pages.flat();
  };

  /** The account of each student on the assignment's git host. The publish takes the oldest one on Forgejo, too. */
  const loadLogins = async (): Promise<Map<string, string>> => {
    const logins = new Map<string, string>();
    await Promise.all(
      chunks(profileIds).map(async (ids) => {
        const { data: roles, error } = await supabase
          .from("user_roles")
          .select("private_profile_id, user_id, users(github_username)")
          .eq("class_id", assignment.class_id)
          .in("private_profile_id", ids);
        if (error) throw error;
        if (assignment.git_provider !== "forgejo") {
          for (const role of roles) {
            if (role.users?.github_username) logins.set(role.private_profile_id, role.users.github_username);
          }
          return;
        }
        const { data: accounts, error: accountsError } = await supabase
          .from("git_accounts")
          .select("user_id, login")
          .eq("provider", "forgejo")
          .not("login", "is", null)
          .in(
            "user_id",
            roles.map((role) => role.user_id)
          )
          .order("id");
        if (accountsError) throw accountsError;
        for (const role of roles) {
          const account = accounts.find((a) => a.user_id === role.user_id);
          if (account?.login) logins.set(role.private_profile_id, account.login);
        }
      })
    );
    return logins;
  };

  const [groups, grouped, repositories, submissions, reviews, logins, imports] = await Promise.all([
    Promise.all(
      chunks(groupIds).map(async (ids) => {
        const { data, error } = await supabase
          .from("assignment_groups")
          .select("id, name, archived_at, assignment_groups_members(profile_id)")
          .eq("assignment_id", assignment.id)
          .in("id", ids);
        if (error) throw error;
        return data;
      })
    ),
    Promise.all(
      chunks(profileIds).map(async (ids) => {
        const { data, error } = await supabase
          .from("assignment_groups_members")
          .select("profile_id")
          .eq("assignment_id", assignment.id)
          .in("profile_id", ids);
        if (error) throw error;
        return data;
      })
    ),
    ownedRows<OwnedRow & { repository: string; is_github_ready: boolean }>(() =>
      supabase
        .from("repositories")
        .select("id, repository, is_github_ready, assignment_group_id, profile_id")
        .eq("assignment_id", assignment.id)
        .eq("git_provider", assignment.git_provider)
    ),
    // The conditions of _transition_active_submission_id.
    ownedRows<OwnedRow & { sha: string | null; repository_id: number | null }>(() =>
      supabase
        .from("submissions")
        .select("id, sha, repository_id, assignment_group_id, profile_id")
        .eq("assignment_id", assignment.id)
        .eq("is_active", true)
        .eq("is_staged", false)
        .eq("is_not_graded", false)
    ),
    Promise.all(
      chunks(groupIds).map((ids) =>
        fetchPostgrestAllPages<{ id: number; submissions: { assignment_group_id: number } }>(
          supabase
            .from("review_assignments")
            .select("id, submissions!inner(assignment_group_id)")
            .eq("assignment_id", assignment.id)
            .is("completed_at", null)
            .in("submissions.assignment_group_id", ids),
          [{ column: "id" }]
        )
      )
    ),
    // These two name the branches of an import.
    withHeads ? loadLogins() : new Map<string, string>(),
    withHeads
      ? Promise.all(
          chunks(groupIds).map((ids) =>
            fetchPostgrestAllPages<{ id: number; target_group_id: number; target_branch: string }>(
              supabase
                .from("repository_seed_jobs")
                .select("id, target_group_id, target_branch")
                .eq("assignment_id", assignment.id)
                .not("target_branch", "is", null)
                .in("target_group_id", ids),
              [{ column: "id" }]
            )
          )
        )
      : []
  ]);

  // The RPC takes the repository with the lowest id, and the submission with the highest.
  const repositoryByOwner = new Map<OwnerKey, (typeof repositories)[number]>();
  for (const row of repositories) {
    const owner = ownerOf(row);
    if (owner && !repositoryByOwner.has(owner)) repositoryByOwner.set(owner, row);
  }
  const submissionByOwner = new Map<OwnerKey, (typeof submissions)[number]>();
  for (const row of submissions) {
    const owner = ownerOf(row);
    if (owner) submissionByOwner.set(owner, row);
  }

  const heads = new Map<number, RepositoryHeadInfo>();
  const repositoryIds = withHeads ? [...repositoryByOwner.values()].map((r) => r.id) : [];
  for (const ids of chunks(repositoryIds)) {
    const { repositories: infos } = await repositoryHeadInfo(
      { course_id: assignment.class_id, assignment_id: assignment.id, repository_ids: ids },
      supabase
    );
    for (const info of infos) heads.set(info.repository_id, info);
  }

  const states = new Map<OwnerKey, OwnerState>();
  for (const owner of owners) {
    const repository = repositoryByOwner.get(owner);
    const submission = submissionByOwner.get(owner);
    states.set(owner, {
      repository: repository
        ? { id: repository.id, name: repository.repository, isReady: repository.is_github_ready }
        : null,
      head: repository ? (heads.get(repository.id) ?? null) : null,
      activeSubmission: submission
        ? { id: submission.id, sha: submission.sha, repositoryId: submission.repository_id }
        : null,
      login: owner.startsWith("profile:") ? (logins.get(owner.slice("profile:".length)) ?? null) : null
    });
  }
  const incompleteReviews = new Map<number, number>();
  for (const { submissions: submission } of reviews.flat()) {
    const id = submission.assignment_group_id;
    incompleteReviews.set(id, (incompleteReviews.get(id) ?? 0) + 1);
  }
  const importBranches = new Map<number, string[]>();
  for (const { target_group_id, target_branch } of imports.flat()) {
    importBranches.set(target_group_id, [...(importBranches.get(target_group_id) ?? []), target_branch]);
  }
  return {
    groups: new Map(
      groups.flat().map((g) => [
        g.id,
        {
          name: g.name,
          isArchived: g.archived_at !== null,
          memberIds: g.assignment_groups_members.map((m) => m.profile_id)
        }
      ])
    ),
    groupedProfileIds: new Set(grouped.flat().map((m) => m.profile_id)),
    owners: states,
    incompleteReviews,
    importBranches
  };
}

/**
 * What to call each of these students: their name, or else their email address. Read from the database, because someone
 * who enrolled a moment ago isn't in the page's roster. Null for a student who has neither, or who can't be found.
 */
export async function loadRecipientLabels(
  classId: number,
  profileIds: readonly string[]
): Promise<Map<string, string | null>> {
  const supabase = createClient();
  const labels = new Map<string, string | null>(profileIds.map((id) => [id, null]));
  await Promise.all(
    chunks(profileIds).map(async (ids) => {
      const [profiles, roles] = await Promise.all([
        supabase.from("profiles").select("id, name").eq("class_id", classId).in("id", ids),
        supabase
          .from("user_roles")
          .select("private_profile_id, users(email)")
          .eq("class_id", classId)
          .in("private_profile_id", ids)
      ]);
      if (profiles.error) throw profiles.error;
      if (roles.error) throw roles.error;
      for (const role of roles.data) labels.set(role.private_profile_id, role.users?.email?.trim() || null);
      for (const profile of profiles.data) {
        const name = profile.name?.trim();
        if (name) labels.set(profile.id, name);
      }
    })
  );
  return labels;
}

/** loadLiveState for a dialog, loaded again when `owners` change. */
export function useLiveState(
  assignment: Pick<Assignment, "id" | "class_id" | "git_provider">,
  owners: readonly OwnerKey[],
  withHeads: boolean
) {
  const { id, class_id, git_provider } = assignment;
  const ownersKey = [...owners].sort().join();
  const [attempt, setAttempt] = useState(0);
  const key = `${attempt}:${withHeads}:${ownersKey}`;
  const [state, setState] = useState<{ key: string; live: LiveState | null }>({ key: "", live: null });
  useEffect(() => {
    if (!ownersKey) return;
    let cancelled = false;
    loadLiveState({ id, class_id, git_provider }, ownersKey.split(",") as OwnerKey[], withHeads).then(
      (live) => {
        if (!cancelled) setState({ key, live });
      },
      (error) => {
        if (cancelled) return;
        Sentry.captureException(error);
        setState({ key, live: null });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [id, class_id, git_provider, ownersKey, withHeads, key]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const loaded = !ownersKey || state.key === key;
  return useMemo(
    () => ({
      live: loaded ? state.live : null,
      loading: !loaded,
      failed: loaded && ownersKey !== "" && state.live === null,
      reload
    }),
    [loaded, state.live, ownersKey, reload]
  );
}
