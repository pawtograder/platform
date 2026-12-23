"use client";

import { useClassProfiles } from "@/hooks/useClassProfiles";
import { createClient } from "@/utils/supabase/client";
import { useEffect, useState } from "react";

/** How long one user's answer for a class is reused across components and page navigations. */
const CACHE_TTL_MS = 60_000;

/**
 * Keyed by the signed-in user as well as the class: the answer depends on who asks (staff also get
 * unreleased assignments), so a student who signs in on the same tab must not reuse a staff answer.
 */
const cache = new Map<string, { at: number; promise: Promise<ReadonlySet<number>> }>();

function loadAssignmentIdsWithHandGrading(userKey: string, classId: number): Promise<ReadonlySet<number>> {
  const key = `${userKey}:${classId}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.promise;
  }
  const promise = (async () => {
    const { data, error } = await createClient().rpc("get_assignment_ids_with_hand_grading", {
      p_class_id: classId
    });
    if (error) {
      throw error;
    }
    return new Set<number>(data ?? []);
  })();
  cache.set(key, { at: Date.now(), promise });
  // A failed load is not cached, so the next caller retries.
  promise.catch(() => {
    if (cache.get(key)?.promise === promise) {
      cache.delete(key);
    }
  });
  return promise;
}

/**
 * Ids of the class's assignments that have hand grading: a grading rubric with at least one
 * criterion that has a check, in any rubric mode (`get_assignment_ids_with_hand_grading`). Student
 * pages say "manual grading pending" for these until the grade is released, and staff pages mark
 * an unreleased total as provisional (#1201).
 *
 * `undefined` while loading or after a failed load; callers then show no note.
 */
export function useAssignmentIdsWithHandGrading(classId: number | null | undefined): ReadonlySet<number> | undefined {
  // The real signed-in profile, unaffected by view-as: the RPC answers for whoever is signed in.
  const { realPrivateProfileId } = useClassProfiles();
  const [ids, setIds] = useState<{ key: string; ids: ReadonlySet<number> } | undefined>(undefined);
  const key = `${realPrivateProfileId}:${classId}`;

  useEffect(() => {
    if (classId == null || !Number.isFinite(classId)) {
      return;
    }
    let cancelled = false;
    loadAssignmentIdsWithHandGrading(realPrivateProfileId, classId).then(
      (loaded) => {
        if (!cancelled) setIds({ key: `${realPrivateProfileId}:${classId}`, ids: loaded });
      },
      () => {
        // Leave the answer unknown: pages then show no note, as for an assignment without hand
        // grading. The failed load is not cached, so the next page load retries.
      }
    );
    return () => {
      cancelled = true;
    };
  }, [classId, realPrivateProfileId]);

  return ids && ids.key === key ? ids.ids : undefined;
}

/** Whether one assignment has hand grading; `undefined` while that is not known yet. */
export function useAssignmentHasHandGrading(
  classId: number | null | undefined,
  assignmentId: number | null | undefined
): boolean | undefined {
  const ids = useAssignmentIdsWithHandGrading(classId);
  if (ids === undefined || assignmentId == null) {
    return undefined;
  }
  return ids.has(assignmentId);
}
