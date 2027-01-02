"use client";

import { createClient } from "@/utils/supabase/client";
import { createContext, useContext, useEffect, useMemo, useState } from "react";

/** A person who belonged to a group when the group was archived. */
export type FormerGroupMember = { id: string; name: string };

export const FORMER_MEMBERS_NOT_RECORDED = "Former members not recorded";

/**
 * Whether the submission on screen belongs to an archived group (#1278). The database refuses every
 * change to that submission's reviews, comments and regrade requests, so the page is read-only.
 *
 * SubmissionReviewProvider sets it. It is false anywhere else, including rubric previews.
 */
const SubmissionGroupArchivedContext = createContext(false);

export const SubmissionGroupArchivedProvider = SubmissionGroupArchivedContext.Provider;

export function useIsSubmissionGroupArchived() {
  return useContext(SubmissionGroupArchivedContext);
}

/**
 * Who was in each of these archived groups, by group ID. A group with no snapshot, or whose snapshot
 * lists nobody, has no entry. Archiving removes the membership rows, so the snapshot is the only
 * record. Only staff can read snapshots; for students the map stays empty.
 *
 * Reloads when the set of group IDs changes.
 */
export function useFormerGroupMembers(assignmentGroupIds: readonly number[]) {
  const idsKey = useMemo(() => [...new Set(assignmentGroupIds)].sort((a, b) => a - b).join(","), [assignmentGroupIds]);
  const [state, setState] = useState<{
    key: string;
    members: ReadonlyMap<number, FormerGroupMember[]>;
    failed: boolean;
  }>({ key: "", members: new Map(), failed: false });

  useEffect(() => {
    if (!idsKey) return;
    let cancelled = false;
    loadFormerGroupMembers(idsKey.split(",").map(Number)).then(
      (members) => {
        if (!cancelled) setState({ key: idsKey, members, failed: false });
      },
      () => {
        if (!cancelled) setState({ key: idsKey, members: new Map(), failed: true });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [idsKey]);

  const loaded = !idsKey || state.key === idsKey;
  return { formerMembersByGroupId: state.members, loaded, failed: loaded && state.failed };
}

const ID_CHUNK_SIZE = 100;

function chunks<T>(items: T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += ID_CHUNK_SIZE) result.push(items.slice(i, i + ID_CHUNK_SIZE));
  return result;
}

async function loadFormerGroupMembers(groupIds: number[]) {
  const supabase = createClient();
  const snapshotPages = await Promise.all(
    chunks(groupIds).map(async (ids) => {
      const { data, error } = await supabase
        .from("assignment_group_archive_snapshots")
        .select("assignment_group_id, former_member_profile_ids")
        .in("assignment_group_id", ids);
      if (error) throw error;
      return data;
    })
  );
  const snapshots = snapshotPages.flat();
  const profileIds = [...new Set(snapshots.flatMap((s) => s.former_member_profile_ids))];
  const profilePages = await Promise.all(
    chunks(profileIds).map(async (ids) => {
      const { data, error } = await supabase.from("profiles").select("id, name").in("id", ids);
      if (error) throw error;
      return data;
    })
  );
  const nameById = new Map(profilePages.flat().map((p) => [p.id, p.name]));
  const members = new Map<number, FormerGroupMember[]>();
  for (const snapshot of snapshots) {
    if (snapshot.former_member_profile_ids.length === 0) continue;
    members.set(
      snapshot.assignment_group_id,
      snapshot.former_member_profile_ids
        .map((id) => ({ id, name: nameById.get(id) ?? "Unknown student" }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    );
  }
  return members;
}

/** "Ada, Grace", or that nobody was recorded. */
export function formerMembersLabel(members: readonly FormerGroupMember[] | undefined) {
  return members && members.length > 0 ? members.map((m) => m.name).join(", ") : FORMER_MEMBERS_NOT_RECORDED;
}
