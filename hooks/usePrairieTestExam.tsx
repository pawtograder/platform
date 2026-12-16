"use client";

import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { useEffect, useMemo, useState } from "react";

export type AssignmentPrairieTestExam = Database["public"]["Tables"]["assignment_prairietest_exams"]["Row"];
export type PrairieTestExamAttempt = Database["public"]["Tables"]["prairietest_exam_attempts"]["Row"];
export type SubmissionCriterionAnswerKey = Database["public"]["Tables"]["submission_criterion_answer_keys"]["Row"];

export type PrairieTestExamBindingStatus = "loading" | "error" | "absent" | "disabled" | "enabled";

type ExamCacheEntry = {
  data: AssignmentPrairieTestExam | null;
  error: string | null;
  fetchedAt: number;
};

const EXAM_CACHE_TTL_MS = 15_000;
const examCache = new Map<number, ExamCacheEntry>();
const examInflight = new Map<number, Promise<ExamCacheEntry>>();

export function invalidateAssignmentPrairieTestExamCache(assignmentId?: number) {
  if (assignmentId == null) {
    examCache.clear();
    return;
  }
  examCache.delete(assignmentId);
}

async function fetchAssignmentPrairieTestExamCached(assignmentId: number): Promise<ExamCacheEntry> {
  const existing = examCache.get(assignmentId);
  if (existing && Date.now() - existing.fetchedAt < EXAM_CACHE_TTL_MS) {
    return existing;
  }
  const inflight = examInflight.get(assignmentId);
  if (inflight) {
    return inflight;
  }
  const client = createClient();
  const promise = Promise.resolve(
    client.from("assignment_prairietest_exams").select("*").eq("assignment_id", assignmentId).maybeSingle()
  )
    .then(({ data, error }) => {
      const entry: ExamCacheEntry = {
        data: error ? null : (data ?? null),
        error: error ? error.message : null,
        fetchedAt: Date.now()
      };
      if (!error) {
        examCache.set(assignmentId, entry);
      }
      return entry;
    })
    .finally(() => {
      examInflight.delete(assignmentId);
    });
  examInflight.set(assignmentId, promise);
  return promise;
}

/**
 * Fetches the PrairieTest exam binding (if any) for an assignment using the
 * caller's authenticated Supabase client. Deduplicates concurrent reads across
 * components and keys state by assignmentId so stale bindings never bleed
 * across navigation transitions.
 */
export function useAssignmentPrairieTestExam(assignmentId: number | undefined | null): {
  exam: AssignmentPrairieTestExam | null;
  loading: boolean;
  error: string | null;
  status: PrairieTestExamBindingStatus;
} {
  const validId = assignmentId && Number.isFinite(assignmentId) ? assignmentId : null;
  const cached = validId != null ? examCache.get(validId) : undefined;
  const [loaded, setLoaded] = useState<{
    assignmentId: number | null;
    exam: AssignmentPrairieTestExam | null;
    error: string | null;
  }>(() => ({
    assignmentId: validId != null && cached ? validId : null,
    exam: cached?.data ?? null,
    error: cached?.error ?? null
  }));

  useEffect(() => {
    if (validId == null) {
      return;
    }
    let cancelled = false;
    void fetchAssignmentPrairieTestExamCached(validId).then((entry) => {
      if (cancelled) return;
      setLoaded({
        assignmentId: validId,
        exam: entry.data,
        error: entry.error
      });
    });
    return () => {
      cancelled = true;
    };
  }, [validId]);

  if (validId == null) {
    return { exam: null, loading: false, error: null, status: "absent" };
  }

  const isFreshForId = loaded.assignmentId === validId;
  if (!isFreshForId) {
    return { exam: null, loading: true, error: null, status: "loading" };
  }

  if (loaded.error) {
    return { exam: null, loading: false, error: loaded.error, status: "error" };
  }
  if (!loaded.exam) {
    return { exam: null, loading: false, error: null, status: "absent" };
  }
  return {
    exam: loaded.exam,
    loading: false,
    error: null,
    status: loaded.exam.enabled ? "enabled" : "disabled"
  };
}

/**
 * Loads staff-only per-criterion answer keys for a submission.
 * Always skips querying for non-staff viewers (RLS also blocks students),
 * keys results by submissionId so previous submissions' keys never leak
 * during navigation transitions, and memoizes the lookup Map.
 */
export function useSubmissionCriterionAnswerKeys(
  submissionId: number | undefined | null,
  enabled: boolean
): {
  answerKeysByCriterionId: Map<number, SubmissionCriterionAnswerKey>;
  loading: boolean;
  error: string | null;
} {
  const validId = enabled && submissionId && Number.isFinite(submissionId) ? submissionId : null;
  const [loaded, setLoaded] = useState<{
    submissionId: number | null;
    keys: SubmissionCriterionAnswerKey[];
    error: string | null;
  }>({ submissionId: null, keys: [], error: null });

  useEffect(() => {
    if (validId == null) {
      return;
    }
    let cancelled = false;
    const client = createClient();
    client
      .from("submission_criterion_answer_keys")
      .select("*")
      .eq("submission_id", validId)
      .then(({ data, error }) => {
        if (cancelled) return;
        setLoaded({
          submissionId: validId,
          keys: !error && data ? data : [],
          error: error ? error.message : null
        });
      });
    return () => {
      cancelled = true;
    };
  }, [validId]);

  const isFreshForId = validId != null && loaded.submissionId === validId;
  const loading = validId != null && !isFreshForId;

  const answerKeysByCriterionId = useMemo(() => {
    const map = new Map<number, SubmissionCriterionAnswerKey>();
    if (!isFreshForId) {
      return map;
    }
    for (const k of loaded.keys) {
      map.set(k.rubric_criteria_id, k);
    }
    return map;
  }, [isFreshForId, loaded.keys]);

  return {
    answerKeysByCriterionId,
    loading,
    error: isFreshForId ? loaded.error : null
  };
}
