"use client";

import { createClient } from "@/utils/supabase/client";
import { useEffect, useState } from "react";

/** How long one class's answer is reused across components and page navigations. */
const CACHE_TTL_MS = 60_000;

const cache = new Map<number, { at: number; promise: Promise<ReadonlySet<number>> }>();

function loadAssignmentIdsWithHandGrading(classId: number): Promise<ReadonlySet<number>> {
  const cached = cache.get(classId);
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
  cache.set(classId, { at: Date.now(), promise });
  // A failed load is not cached, so the next caller retries.
  promise.catch(() => {
    if (cache.get(classId)?.promise === promise) {
      cache.delete(classId);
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
  const [ids, setIds] = useState<{ classId: number; ids: ReadonlySet<number> } | undefined>(undefined);

  useEffect(() => {
    if (classId == null || !Number.isFinite(classId)) {
      return;
    }
    let cancelled = false;
    loadAssignmentIdsWithHandGrading(classId).then(
      (loaded) => {
        if (!cancelled) setIds({ classId, ids: loaded });
      },
      () => {
        // Leave the answer unknown: pages then show no note, as for an assignment without hand
        // grading. The failed load is not cached, so the next page load retries.
      }
    );
    return () => {
      cancelled = true;
    };
  }, [classId]);

  return ids && ids.classId === classId ? ids.ids : undefined;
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
