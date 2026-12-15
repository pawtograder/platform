"use client";

import { EXAM_ANSWER_TYPES, normalizeAnswerType } from "@/lib/exam/answerTypes";
import {
  discoveredJobPlan,
  fetchExtractionJob,
  isLive,
  isStale,
  latestExtractionJob,
  progressLabel,
  startTemplateExtraction,
  type ExtractionJob
} from "@/lib/exam/examExtraction";
import { rubricBuildErrorMessage, saveExamStructure } from "@/lib/exam/examClient";
import { parentPointsMismatches, preorder, spreadParentPoints } from "@/lib/exam/questionTree";
import { padRegions } from "@/lib/exam/regionMath";
import { examRubricOutOfDate } from "@/lib/exam/rubricOutOfDate";
import { Alert } from "@/components/ui/alert";
import { toaster } from "@/components/ui/toaster";
import { createClient } from "@/utils/supabase/client";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import { Box, Button, Flex, Heading, HStack, Input, NativeSelect, Text, VStack } from "@chakra-ui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

type NormRect = { x: number; y: number; width: number; height: number };
type TemplatePage = { page_number: number; image_path: string; width: number; height: number };

type EditorQuestion = {
  // Persisted exam_questions.id (null = new). Sent back on save so exam_upsert_questions_and_regions
  // UPDATEs in place and ids stay stable (keeps the rubric back-references matching).
  id: number | null;
  client_id: string;
  parent_client_id: string | null;
  level: 1 | 2 | 3;
  ordinal: number;
  label: string;
  answer_type: string;
  points: number;
  // Carried through (not edited in this region UI) so "Save structure" doesn't wipe the
  // prompt/choices/answer-key authored in the Quiz Builder: the upsert writes every column
  // from this payload, NULLing any field we omit.
  prompt: string;
  choices: string[];
  correct_answer: Json;
  grading_tolerance: number | null;
};
type EditorRegion = {
  client_id: string;
  question_client_id: string | null;
  kind: "answer" | "student_id" | "name";
  page_number: number;
} & NormRect;

const ANSWER_TYPES = EXAM_ANSWER_TYPES;

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

// Structure-only snapshot used to decide whether the editor is ahead of the database.
// client_ids are regenerated on every load, so ordering-stable field tuples are compared
// instead of the raw objects.
/**
 * Exported for tests. It is the whole definition of "has anything changed since the last save",
 * and the failure it guards is silent: a snapshot that omits a field lets an edit to that field
 * read as clean, so the unsaved-changes warning never fires and the edit is lost at step 2.
 * Testing it directly beats mocking the four queries the editor loads before it renders.
 */
export function snapshotOf(questions: EditorQuestion[], regions: EditorRegion[]): string {
  return JSON.stringify({
    questions: questions.map((q) => [
      q.id,
      q.parent_client_id,
      q.level,
      q.ordinal,
      q.label,
      q.prompt,
      q.answer_type,
      q.choices,
      q.points,
      q.correct_answer,
      q.grading_tolerance
    ]),
    // question_client_id is in here because the association is part of what a save writes.
    // Without it, deleting a saved region for question A and redrawing the same rectangle for
    // question B produces an identical snapshot: the editor reads as clean, the #1271 warning
    // stays hidden, and the instructor walks to step 2 having lost the reassignment.
    regions: regions.map((r) => [r.kind, r.question_client_id, r.page_number, r.x, r.y, r.width, r.height])
  });
}

/**
 * What the next drawn box will be, in the words the instructor picked it with.
 *
 * Keyed on EditorRegion["kind"] rather than string: a fourth region kind should be a compile
 * error here, not a silent fall through to "a region" in the overlay below.
 */
const DRAFT_KIND_LABELS: Record<EditorRegion["kind"], string> = {
  answer: "answer region",
  name: "student name region",
  student_id: "student ID region"
};

export default function RegionEditor({
  examId,
  assignmentId,
  gradingRubricId,
  onDirtyChange
}: {
  examId: number;
  assignmentId: number;
  gradingRubricId: number | null;
  /**
   * Reports whether there are structure edits that "Save structure" has not written yet.
   *
   * The template page needs this for the Next control it puts below the editor (#1271): leaving
   * for step 2 with unsaved regions means scanning against the regions the exam had before, which
   * is worth saying out loud at the moment someone is about to do it.
   */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const errorRole = useStaffErrorRole();
  const [pages, setPages] = useState<TemplatePage[]>([]);
  const [urls, setUrls] = useState<Record<number, string>>({});
  const [questions, setQuestions] = useState<EditorQuestion[]>([]);
  const [regions, setRegions] = useState<EditorRegion[]>([]);
  const [draftKind, setDraftKind] = useState<EditorRegion["kind"]>("answer");
  const [draftQuestion, setDraftQuestion] = useState<string>("");
  const [saving, setSaving] = useState(false);
  // Snapshot of the structure as last persisted. "Build rubric from exam" runs entirely
  // server-side off the saved rows, so it must refuse to run while the editor is ahead of
  // the database -- otherwise it reports success having synced the previous structure.
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  // Bumped after a successful save to re-run the load effect below. Without it, questions added
  // in this session keep id: null even though the save persisted them, so the NEXT save looks
  // like an all-new tree to exam_upsert_questions_and_regions -- it re-mints the ids and the
  // rubric built in between is left pointing at the previous ones. (Same failure that was fixed
  // in QuizBuilder; this editor has the identical shape.)
  const [reloadKey, setReloadKey] = useState(0);
  // Bumped after "Build rubric from exam" succeeds, so the out-of-date notice below re-checks.
  const [rubricBuilds, setRubricBuilds] = useState(0);
  const [rubricOutOfDate, setRubricOutOfDate] = useState(false);
  const drawing = useRef<{ page: number; startX: number; startY: number } | null>(null);
  const [preview, setPreview] = useState<(NormRect & { page: number }) | null>(null);
  // Whether the structure load *in flight* has landed. `hydrated` only says that some load once
  // finished, and saving starts another one through reloadKey, so it stays true while the next
  // load is still running. Anything that replaces the whole tree has to wait for the load in
  // flight, or that load lands afterwards and silently discards what it replaced. "failed" is
  // separate from "loading" because a load that threw never lands, so waiting would hang the
  // editor: the controls stay shut and the alert below says why.
  const [structureLoad, setStructureLoad] = useState<"loading" | "ready" | "failed">("loading");

  // load template pages + existing questions/regions
  useEffect(() => {
    const supabase = createClient();
    setStructureLoad("loading");
    async function load() {
      const { data: pageRows, error: pageErr } = await supabase
        .from("exam_template_pages")
        .select("page_number, image_path, width, height")
        .eq("exam_id", examId)
        .order("page_number");
      if (pageErr) throw pageErr;
      const ps = (pageRows ?? []) as TemplatePage[];
      const next: Record<number, string> = {};
      for (const p of ps) {
        const { data: signed, error: signErr } = await supabase.storage
          .from("exam-templates")
          .createSignedUrl(p.image_path, 60 * 60 * 12);
        if (signErr) throw signErr;
        if (signed?.signedUrl) next[p.page_number] = signed.signedUrl;
      }

      const { data: qRows, error: qErr } = await supabase
        .from("exam_questions")
        .select(
          "id, parent_id, level, ordinal, label, prompt, answer_type, choices, points, correct_answer, grading_tolerance"
        )
        .eq("exam_id", examId)
        .order("level")
        .order("ordinal");
      if (qErr) throw qErr;
      const idToClient = new Map<number, string>();
      const qs: EditorQuestion[] = (qRows ?? []).map((q) => {
        const cid = uid();
        idToClient.set(q.id, cid);
        const rawChoices = q.choices as unknown;
        return {
          id: q.id,
          client_id: cid,
          parent_client_id: null,
          level: (q.level as 1 | 2 | 3) ?? 1,
          ordinal: Number(q.ordinal ?? 0),
          label: q.label ?? "",
          answer_type: q.answer_type ?? "free_text",
          points: Number(q.points ?? 0),
          prompt: q.prompt ?? "",
          choices: Array.isArray(rawChoices) ? rawChoices.map((c) => String(c)) : [],
          correct_answer: q.correct_answer ?? null,
          grading_tolerance: q.grading_tolerance == null ? null : Number(q.grading_tolerance)
        };
      });
      // resolve parents
      (qRows ?? []).forEach((q, i) => {
        if (q.parent_id != null) qs[i].parent_client_id = idToClient.get(q.parent_id) ?? null;
      });

      const { data: rRows, error: rErr } = await supabase
        .from("exam_question_regions")
        .select("exam_question_id, kind, page_number, x, y, width, height")
        .eq("exam_id", examId);
      if (rErr) throw rErr;
      const rs: EditorRegion[] = (rRows ?? []).map((r) => ({
        client_id: uid(),
        question_client_id: r.exam_question_id != null ? (idToClient.get(r.exam_question_id) ?? null) : null,
        kind: (r.kind as EditorRegion["kind"]) ?? "answer",
        page_number: r.page_number,
        x: Number(r.x),
        y: Number(r.y),
        width: Number(r.width),
        height: Number(r.height)
      }));

      // only hydrate state once every query succeeded
      setPages(ps);
      setUrls(next);
      setQuestions(qs);
      setRegions(rs);
      setSavedSnapshot(snapshotOf(qs, rs));
      setStructureLoad("ready");
    }
    load().catch((e) => {
      setStructureLoad("failed");
      toaster.error({
        title: "Failed to load exam structure",
        description: getUserFacingErrorMessage(e, { role: errorRole })
      });
    });
  }, [examId, reloadKey, errorRole]);

  // Whether the rubric still matches the SAVED questions (#1190). Only while there are no submissions:
  // after that Build no longer refreshes points, so it couldn't clear the notice, and a different
  // value may be a grader's deliberate edit.
  useEffect(() => {
    if (!gradingRubricId) {
      setRubricOutOfDate(false);
      return;
    }
    const supabase = createClient();
    // A save or Build starts a new check while an older one may still be in flight. Only the
    // latest may set the notice, or a stale result can hide a newer warning.
    let cancelled = false;
    async function check(rubricId: number) {
      const [examRes, questionsRes, checksRes, submissionsRes] = await Promise.all([
        supabase.from("exams").select("delivery_mode").eq("id", examId).single(),
        supabase
          .from("exam_questions")
          .select("id, parent_id, points, answer_type, correct_answer")
          .eq("exam_id", examId),
        supabase
          .from("rubric_checks")
          .select("exam_question_id, points")
          .eq("rubric_id", rubricId)
          .not("exam_question_id", "is", null),
        supabase.from("submissions").select("id", { count: "exact", head: true }).eq("assignment_id", assignmentId)
      ]);
      const error = examRes.error ?? questionsRes.error ?? checksRes.error ?? submissionsRes.error;
      if (error) throw error;
      if (cancelled) return;
      setRubricOutOfDate(
        !submissionsRes.count &&
          examRubricOutOfDate(
            questionsRes.data ?? [],
            (checksRes.data ?? []).flatMap((c) =>
              c.exam_question_id === null ? [] : [{ exam_question_id: c.exam_question_id, points: c.points }]
            ),
            examRes.data?.delivery_mode === "in_app"
          )
      );
    }
    check(gradingRubricId).catch((e) => {
      if (cancelled) return;
      // The notice is a hint, so a failed check hides it rather than blocking the editor.
      setRubricOutOfDate(false);
      // eslint-disable-next-line no-console
      console.error("Failed to check whether the exam rubric is up to date", e);
    });
    return () => {
      cancelled = true;
    };
  }, [examId, assignmentId, gradingRubricId, reloadKey, rubricBuilds]);

  const currentSnapshot = useMemo(() => snapshotOf(questions, regions), [questions, regions]);
  // Render order only: each question under its parent (#1264). `questions` keeps the load order.
  const orderedQuestions = useMemo(() => preorder(questions), [questions]);
  const pointsMismatches = useMemo(() => parentPointsMismatches(questions), [questions]);
  // A null savedSnapshot means there is no baseline to compare against: the load effect has not
  // finished, or it threw. Structure editing is disabled until there is one, because `dirty`
  // cannot be computed without it. Leaving the controls live instead would let an instructor add
  // a Part during the load, report dirty=false to the page, and walk to step 2 past a warning
  // that was structurally unable to fire.
  const hydrated = savedSnapshot !== null;
  const dirty = hydrated && currentSnapshot !== savedSnapshot;
  // The gate for anything that replaces the whole question tree or writes it back: Auto-extract,
  // importing a recovered run, and Save. Until the load in flight lands, `questions` is either
  // empty or stale, so confirmReplacesAnswerKey would count zero saved answer keys and wave the
  // instructor through a replacement that does lose them.
  const structureReady = structureLoad === "ready";
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const addQuestion = useCallback((level: 1 | 2 | 3, parent: string | null) => {
    setQuestions((qs) => [
      ...qs,
      {
        id: null,
        client_id: uid(),
        parent_client_id: parent,
        level,
        ordinal: qs.filter((q) => q.level === level).length,
        label: `${level === 1 ? "Part" : level === 2 ? "Question" : "Item"} ${qs.filter((q) => q.level === level).length + 1}`,
        answer_type: "free_text",
        // #1370: a question's own points stop counting once it has parts, so its first part takes them.
        points:
          (!qs.some((c) => c.parent_client_id === parent) && qs.find((c) => c.client_id === parent)?.points) ||
          (level === 3 ? 1 : 0),
        prompt: "",
        choices: [],
        correct_answer: null,
        grading_tolerance: null
      }
    ]);
  }, []);

  const updateQuestion = useCallback((cid: string, patch: Partial<EditorQuestion>) => {
    setQuestions((qs) => qs.map((q) => (q.client_id === cid ? { ...q, ...patch } : q)));
  }, []);

  const removeQuestion = useCallback((cid: string) => {
    setQuestions((qs) => {
      // collect the question and all of its transitive descendants
      const toRemove = new Set<string>([cid]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const q of qs) {
          if (q.parent_client_id && toRemove.has(q.parent_client_id) && !toRemove.has(q.client_id)) {
            toRemove.add(q.client_id);
            grew = true;
          }
        }
      }
      setRegions((rs) => rs.filter((r) => !(r.question_client_id && toRemove.has(r.question_client_id))));
      return qs.filter((q) => !toRemove.has(q.client_id));
    });
  }, []);

  const normFromEvent = (e: React.PointerEvent, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
    };
  };

  const onPointerDown = (page: number) => (e: React.PointerEvent<HTMLDivElement>) => {
    // No baseline yet, so a region drawn now could not be reported as unsaved. See `hydrated`.
    if (!hydrated) return;
    const { x, y } = normFromEvent(e, e.currentTarget);
    drawing.current = { page, startX: x, startY: y };
    setPreview({ page, x, y, width: 0, height: 0 });
  };
  const onPointerMove = (page: number) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drawing.current || drawing.current.page !== page) return;
    const { x, y } = normFromEvent(e, e.currentTarget);
    const sx = drawing.current.startX;
    const sy = drawing.current.startY;
    setPreview({ page, x: Math.min(sx, x), y: Math.min(sy, y), width: Math.abs(x - sx), height: Math.abs(y - sy) });
  };
  const onPointerUp = (page: number) => () => {
    if (!drawing.current || !preview || preview.width < 0.01 || preview.height < 0.01) {
      drawing.current = null;
      setPreview(null);
      return;
    }
    // An answer region with no question is unusable: the RPC stores it with a null
    // exam_question_id and finalize filters those rows out, so the student's response is
    // missing from every artifact while the overlay still looked like a valid answer box.
    // The database now rejects it too (exam_question_regions_answer_needs_question); this is
    // the part that tells the instructor why, before the work is lost on save.
    if (draftKind === "answer" && !draftQuestion) {
      drawing.current = null;
      setPreview(null);
      toaster.error({
        title: "Choose a question first",
        description: "An answer region must be attached to a question, or it can never be graded."
      });
      return;
    }
    setRegions((rs) => [
      ...rs,
      {
        client_id: uid(),
        question_client_id: draftKind === "answer" ? draftQuestion || null : null,
        kind: draftKind,
        page_number: page,
        x: preview.x,
        y: preview.y,
        width: preview.width,
        height: preview.height
      }
    ]);
    // Clear the question so the next box needs a deliberate pick. Keeping it made a second drag
    // quietly draw another region for the same question (#1273).
    if (draftKind === "answer") setDraftQuestion("");
    drawing.current = null;
    setPreview(null);
  };

  const removeRegion = (cid: string) => setRegions((rs) => rs.filter((r) => r.client_id !== cid));

  const leafQuestions = useMemo(() => {
    const hasChildren = new Set(questions.map((q) => q.parent_client_id).filter((p): p is string => p != null));
    return questions.filter((q) => !hasChildren.has(q.client_id));
  }, [questions]);

  const save = useCallback(async () => {
    setSaving(true);
    try {
      const supabase = createClient();
      const { rubric, rubricError } = await saveExamStructure(supabase, {
        examId,
        gradingRubricId,
        questions: questions.map((q) => ({
          id: q.id ?? null,
          client_id: q.client_id,
          parent_client_id: q.parent_client_id,
          level: q.level,
          ordinal: q.ordinal,
          label: q.label,
          prompt: q.prompt,
          answer_type: normalizeAnswerType(q.answer_type),
          choices: q.choices,
          points: q.points,
          correct_answer: q.correct_answer,
          grading_tolerance: q.grading_tolerance
        })),
        regions: regions.map((r) => ({
          question_client_id: r.question_client_id,
          kind: r.kind,
          page_number: r.page_number,
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height
        }))
      });
      // Re-read the persisted tree so state carries the database ids (and the snapshot is taken
      // from what was actually stored). setSavedSnapshot here too so the editor is not briefly
      // marked dirty between the save and the reload landing.
      setSavedSnapshot(snapshotOf(questions, regions));
      // Shut the gate in the same update that starts the reload. The load effect sets "loading"
      // too, but only once it runs, which is a commit too late: `saving` goes false and the load
      // effect's state lands together, so for one render the import effect would see a ready
      // editor and a reload already on its way. Only the success path does this, because a save
      // that threw never bumps reloadKey and nothing would ever set it back to "ready".
      setStructureLoad("loading");
      setReloadKey((k) => k + 1);
      if (rubric === "failed") {
        toaster.warning({ title: "Saved, but the rubric wasn't built", description: rubricError });
      } else if (rubric === "built") {
        toaster.success({ title: "Saved exam structure and built the rubric" });
      } else if (rubric === "existing") {
        toaster.success({
          title: "Saved exam structure",
          description: 'To apply question changes to the rubric, click "Build rubric from exam".'
        });
      } else {
        toaster.success({ title: "Saved exam structure" });
      }
    } catch (e) {
      toaster.error({ title: "Save failed", description: getUserFacingErrorMessage(e, { role: errorRole }) });
    } finally {
      setSaving(false);
    }
  }, [examId, gradingRubricId, questions, regions, errorRole]);

  // Confirming the clear is separate from importing, because the two no longer happen in one
  // click: the instructor confirms when they start the run, and the import lands minutes later
  // (#1445). Asking again at import time would leave a finished, paid-for proposal waiting on a
  // dialog nobody is looking at.
  const confirmReplacesAnswerKey = useCallback(() => {
    // Auto-extraction replaces the whole tree with proposed questions carrying id: null and no
    // answer key, and the next save sends those NULLs through the all-column upsert -- so on an
    // exam that already has an answer key this silently discards it. The proposal's client_ids
    // are freshly generated, so there is no dependable key to re-attach existing answers by
    // (matching on level/ordinal could attach the WRONG answer to a question, which is worse
    // than losing it). Confirm explicitly instead.
    const withAnswerKey = questions.filter(
      (q) => q.id !== null && (q.correct_answer !== null || q.grading_tolerance !== null)
    ).length;
    if (withAnswerKey === 0) return true;
    return window.confirm(
      `Auto-extraction replaces the current question structure. ${withAnswerKey} saved ` +
        `question${withAnswerKey === 1 ? "" : "s"} ` +
        `${withAnswerKey === 1 ? "has" : "have"} an answer key or grading tolerance, and ` +
        `${withAnswerKey === 1 ? "it" : "they"} will be cleared when you save. Continue?`
    );
  }, [questions]);

  const importProposal = useCallback((proposal: NonNullable<ExtractionJob["result"]>) => {
    if (!proposal.questions?.length && !proposal.regions?.length) {
      toaster.info({ title: "No structure proposed", description: "Draw regions manually." });
      return;
    }
    // #1370: points Gemini put on a question rather than its parts would count for nothing.
    const importedQuestions = spreadParentPoints(
      proposal.questions.map((q) => {
        const rawChoices = q.choices as unknown;
        return {
          id: null,
          client_id: q.client_id,
          parent_client_id: q.parent_client_id ?? null,
          level: q.level,
          ordinal: q.ordinal,
          label: q.label ?? "",
          // Extraction can return types the database rejects, and parents hide the type selector.
          answer_type: normalizeAnswerType(q.answer_type),
          points: q.points ?? 0,
          prompt: q.prompt ?? "",
          choices: Array.isArray(rawChoices) ? rawChoices.map((c) => String(c)) : [],
          correct_answer: null,
          grading_tolerance: null
        };
      })
    );
    setQuestions(importedQuestions);
    // #1371: Gemini boxes what's printed, so widen each region to where the student writes.
    // Choice answers are circled, not written above a line. Name and student ID regions have no
    // question, and grow like a line answer since they're written on a line too.
    const circled = new Set(
      importedQuestions
        .filter((q) => q.answer_type === "true_false" || q.answer_type === "multiple_choice")
        .map((q) => q.client_id)
    );
    setRegions(
      padRegions(
        proposal.regions.map((r) => ({
          client_id: uid(),
          question_client_id: r.question_client_id ?? null,
          kind: r.kind,
          page_number: r.page_number,
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height
        })),
        (r) => r.question_client_id === null || !circled.has(r.question_client_id)
      )
    );
    toaster.success({ title: "Imported proposed structure — review and save" });
  }, []);

  const [extractJob, setExtractJob] = useState<ExtractionJob | null>(null);
  const [extractStarting, setExtractStarting] = useState(false);
  // Jobs whose result this editor has already put on screen. A succeeded job stays succeeded, and
  // the poll below keeps reading it, so without this the instructor's edits would be wiped by a
  // re-import on every tick.
  const importedJobs = useRef(new Set<number>());
  // Runs this editor found rather than started. Their results are offered, never applied on their
  // own, however they finish: see discoveredJobPlan for what that costs if it is got wrong.
  const discoveredJobs = useRef(new Set<number>());
  // A run that this editor found already succeeded, or watched succeed. Offered, never applied.
  const [recoveredJob, setRecoveredJob] = useState<ExtractionJob | null>(null);

  // Pick up a run that is already going, or one that finished while this tab was closed (#1445).
  // Reopening the editor mid-run has to show the run, not an idle button that would start a
  // second one.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const job = await latestExtractionJob(createClient(), examId);
        if (cancelled || !job) return;
        // A run this editor did not start is NOT imported on its own, whether it had already
        // finished or is still going and will finish under the poll below. importProposal replaces
        // the whole tree with proposed questions carrying correct_answer: null, and the save path
        // writes every column, so an automatic import here would quietly discard answer keys the
        // instructor saved after the run started. importedJobs is a ref, so it is empty on every
        // mount and cannot stop that; the guard has to be here.
        // Worse, the saved structure loads in its own effect, so whichever read lands last wins:
        // the instructor could be looking at an import that the save path will not write, or at
        // saved questions after being told a proposal was imported.
        const plan = discoveredJobPlan(job);
        discoveredJobs.current.add(job.id);
        if (plan.suppressAutoImport) importedJobs.current.add(job.id);
        if (plan.offerNow) setRecoveredJob(job);
        // A lookup that started before the instructor pressed Auto-extract can land after it. The
        // job they just started is the one to follow.
        setExtractJob((prev) => prev ?? job);
      } catch {
        // An editor that cannot read the job list still works by hand; don't block it on this.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [examId]);

  // Poll while a job is live. Polling rather than realtime: this table is staff-only and a run is
  // minutes long, so a 2s poll costs little and has none of the reconnect edge cases.
  useEffect(() => {
    if (!extractJob || !isLive(extractJob)) return;
    const jobId = extractJob.id;
    let stopped = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const fresh = await fetchExtractionJob(createClient(), jobId);
          if (!stopped && fresh) setExtractJob(fresh);
        } catch {
          // A failed poll is not a failed job. Keep the interval and try again.
        }
      })();
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [extractJob]);

  // Import once, when a job turns succeeded.
  //
  // Gated on the load in flight as well, which the button gates alone did not cover: this is the
  // one import that runs without a click. Start Auto-extract on a ready editor, then save a label
  // change; the save bumps reloadKey and the load goes back to "loading". If the run finishes in
  // that window this effect would import the proposal, the load would land straight afterwards
  // and call setQuestions with the saved tree, and the proposal would vanish under a toast that
  // said it had been imported. The id is recorded only when the import actually runs, so the
  // effect comes back to it once the load lands rather than marking it done and dropping it.
  //
  // The save request itself is the other half of that window. `save` captures the tree, awaits
  // saveExamStructure, and only then starts the reload, so for the length of that request the
  // editor still looks ready. A run finishing there would be imported and marked imported, and
  // the reload that follows would discard it. Waiting on `saving` covers it, and a save that
  // fails releases the gate with the editor still ready rather than waiting for a reload that
  // the failure means will never start.
  useEffect(() => {
    if (!extractJob || extractJob.status !== "succeeded" || !extractJob.result) return;
    if (saving) return;
    if (!structureReady) return;
    if (importedJobs.current.has(extractJob.id)) return;
    importedJobs.current.add(extractJob.id);
    importProposal(extractJob.result);
  }, [extractJob, saving, structureReady, importProposal]);

  // A discovered run that finishes while the editor is open is offered, not applied. The effect
  // above already skips it, because the mount lookup recorded it in importedJobs; this is what
  // turns that silence into the same alert and the same confirmation a finished run gets. Without
  // it, reopening mid-run would show a run that completes and then does nothing visible.
  useEffect(() => {
    if (!extractJob || extractJob.status !== "succeeded" || !extractJob.result) return;
    if (!discoveredJobs.current.has(extractJob.id)) return;
    setRecoveredJob((prev) => prev ?? extractJob);
  }, [extractJob]);

  // Import a run the editor found rather than started. Separate from the import effect above so it
  // goes through confirmReplacesAnswerKey, exactly as pressing Auto-extract does.
  const importRecoveredJob = useCallback(() => {
    if (!recoveredJob?.result) return;
    // The button is disabled until the load lands, but the guard is here too: this is the call
    // that discards answer keys, and confirmReplacesAnswerKey cannot see them before the load.
    if (!structureReady) return;
    // `structureReady` does not cover the save request itself. `save` sets `saving` first and only
    // puts the load back to "loading" once saveExamStructure returns, so for the whole length of
    // that request the editor still reports itself ready. An import started there is applied and
    // then discarded by the reload the save is about to begin, leaving a toast that says it was
    // imported over a tree that is the saved one. The automatic import effect above already waits
    // on `saving`; this is the same window reached by clicking rather than by a run finishing.
    if (saving) return;
    if (!confirmReplacesAnswerKey()) return;
    importProposal(recoveredJob.result);
    setRecoveredJob(null);
  }, [recoveredJob, structureReady, saving, confirmReplacesAnswerKey, importProposal]);

  const autoExtract = useCallback(async () => {
    if (!structureReady) return;
    if (!confirmReplacesAnswerKey()) return;
    setRecoveredJob(null);
    setExtractStarting(true);
    try {
      const supabase = createClient();
      const jobId = await startTemplateExtraction(supabase, examId);
      // The instructor has just confirmed, so this run may apply itself even if the mount lookup
      // had already found it. The RPC hands back a live run rather than starting a second one, so
      // pressing the button on a stale-looking run returns the id this editor is already watching.
      discoveredJobs.current.delete(jobId);
      importedJobs.current.delete(jobId);
      const job = await fetchExtractionJob(supabase, jobId);
      if (job) {
        // A job that already succeeded (the RPC handed back a finished run from another tab) is
        // imported by the effect above, which is why this only sets state.
        setExtractJob(job);
        if (isLive(job)) {
          toaster.info({
            title: "Auto-extract started",
            description: "Reading the template. You can leave this page; the result is kept."
          });
        }
      }
    } catch (e) {
      toaster.error({ title: "Auto-extract failed", description: getUserFacingErrorMessage(e, { role: errorRole }) });
    } finally {
      setExtractStarting(false);
    }
  }, [examId, structureReady, confirmReplacesAnswerKey, errorRole]);

  const buildRubric = useCallback(async () => {
    if (!gradingRubricId) {
      toaster.error({ title: "No grading rubric", description: "Create a grading rubric for this assignment first." });
      return;
    }
    // exam_sync_rubric_from_questions takes only the exam id, so it reads the SAVED question
    // tree -- it cannot see pending edits. Running it now would build the rubric from the
    // previous structure and report success.
    if (dirty) {
      toaster.error({
        title: "Save the structure first",
        description: "The rubric is built from the saved questions, so unsaved edits would be ignored."
      });
      return;
    }
    const supabase = createClient();
    const { error } = await supabase.rpc("exam_sync_rubric_from_questions", {
      p_exam_id: examId,
      p_rubric_id: gradingRubricId
    });
    if (error) toaster.error({ title: "Build rubric failed", description: rubricBuildErrorMessage(error) });
    else {
      toaster.success({ title: "Rubric built from exam structure" });
      setRubricBuilds((n) => n + 1);
    }
  }, [examId, gradingRubricId, dirty]);

  return (
    <VStack align="stretch" gap={4}>
      <HStack>
        <Button size="sm" colorPalette="green" onClick={save} loading={saving} disabled={!structureReady}>
          Save structure
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={autoExtract}
          loading={extractStarting}
          disabled={!structureReady || (!!extractJob && isLive(extractJob) && !isStale(extractJob))}
        >
          Auto-extract (Gemini)
        </Button>
        <Button size="sm" variant="outline" onClick={buildRubric}>
          Build rubric from exam
        </Button>
      </HStack>
      {structureLoad === "failed" && (
        <Alert status="error" role="status" title="The saved structure did not load">
          Save, Auto-extract and importing a finished run are off until it does, because none of them can tell what
          answer keys they would replace. Reload the page to try again.
        </Alert>
      )}
      {extractJob && isLive(extractJob) && !isStale(extractJob) && (
        <Alert status="info" role="status" title="Auto-extract is running">
          {progressLabel(extractJob)} This keeps going if you close the page. Unless you started this run here, the
          finished result is offered rather than imported, so it cannot overwrite anything you have saved since.
        </Alert>
      )}
      {extractJob && isStale(extractJob) && (
        <Alert status="warning" role="status" title="Auto-extract stopped responding">
          The run has shown no progress for ten minutes, so nothing is working on it any more. Press Auto-extract to
          close it out and start again.
        </Alert>
      )}
      {recoveredJob && (
        <Alert status="info" role="status" title="An Auto-extract run finished">
          <VStack align="start" gap={2}>
            <Text>
              This page did not start that run, so its result was not imported. Importing replaces the question
              structure on screen, including any answer keys, so it is your call.
            </Text>
            <Button size="xs" variant="outline" onClick={importRecoveredJob} disabled={!structureReady || saving}>
              Import proposed structure
            </Button>
          </VStack>
        </Alert>
      )}
      {extractJob?.status === "failed" && (
        <Alert status="error" role="alert" title="Auto-extract failed">
          {extractJob.error ?? "Nothing was imported. Try again, or draw the regions by hand."}
        </Alert>
      )}
      {rubricOutOfDate && (
        <Alert status="warning" role="status" title="The rubric doesn't match the saved questions">
          Some question points changed, or questions were added, since the rubric was built. Click &quot;Build rubric
          from exam&quot; to update it before grading starts.
        </Alert>
      )}

      <Flex gap={6} align="flex-start" wrap="wrap">
        {/* Question tree editor */}
        <Box minW="320px" flex="1">
          <Heading size="sm" mb={2}>
            Question structure (3 levels)
          </Heading>
          <Button size="xs" mb={2} disabled={!hydrated} onClick={() => addQuestion(1, null)}>
            + Part (level 1)
          </Button>
          <VStack align="stretch" gap={1}>
            {orderedQuestions.map((q) => (
              <HStack key={q.client_id} pl={(q.level - 1) * 4} gap={1}>
                <Text fontSize="xs" color="fg.muted">
                  L{q.level}
                </Text>
                <Input
                  size="xs"
                  value={q.label}
                  onChange={(e) => updateQuestion(q.client_id, { label: e.target.value })}
                  width="140px"
                />
                {/* Grading fields belong to LEAVES, not to level 3. A level-1 or level-2
                    question with no children is gradeable -- the student renderer gives it an
                    input and the rubric sync now promotes it to a criterion + check -- so
                    keying these controls off the level left a flat question stuck at free_text
                    with 0 points, and an extracted level-2 leaf's points uneditable without
                    inventing a child level. */}
                {!questions.some((c) => c.parent_client_id === q.client_id) && (
                  <>
                    <NativeSelect.Root size="xs" width="120px">
                      <NativeSelect.Field
                        value={q.answer_type}
                        onChange={(e) => updateQuestion(q.client_id, { answer_type: e.target.value })}
                      >
                        {ANSWER_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </NativeSelect.Field>
                      <NativeSelect.Indicator />
                    </NativeSelect.Root>
                    <Input
                      size="xs"
                      type="number"
                      width="60px"
                      value={q.points}
                      onChange={(e) => updateQuestion(q.client_id, { points: Number(e.target.value) })}
                    />
                  </>
                )}
                {/* #1370: these points are hidden and count for nothing, so say what they were. */}
                {pointsMismatches.has(q.client_id) && (
                  <Text fontSize="xs" color="fg.warning">
                    {pointsMismatches.get(q.client_id)!.points} pts on this question; its parts add up to{" "}
                    {pointsMismatches.get(q.client_id)!.partsTotal}
                  </Text>
                )}
                {q.level < 3 && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!hydrated}
                    onClick={() => addQuestion((q.level + 1) as 2 | 3, q.client_id)}
                  >
                    + child
                  </Button>
                )}
                <Button size="xs" variant="ghost" colorPalette="red" onClick={() => removeQuestion(q.client_id)}>
                  ×
                </Button>
              </HStack>
            ))}
          </VStack>
        </Box>

        {/* Drawing controls */}
        <Box minW="260px">
          <Heading size="sm" mb={2}>
            Draw a region
          </Heading>
          <Text fontSize="xs" color="fg.muted" mb={1}>
            Pick what the next drawn box represents, then drag on a page.
          </Text>
          <NativeSelect.Root size="sm" mb={2}>
            <NativeSelect.Field value={draftKind} onChange={(e) => setDraftKind(e.target.value as typeof draftKind)}>
              <option value="answer">Answer region</option>
              <option value="name">Student name region</option>
              <option value="student_id">Student ID region</option>
            </NativeSelect.Field>
            <NativeSelect.Indicator />
          </NativeSelect.Root>
          {draftKind === "answer" && (
            <NativeSelect.Root size="sm">
              <NativeSelect.Field value={draftQuestion} onChange={(e) => setDraftQuestion(e.target.value)}>
                <option value="">— unassigned —</option>
                {leafQuestions.map((q) => (
                  <option key={q.client_id} value={q.client_id}>
                    L{q.level} {q.label}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          )}
        </Box>
      </Flex>

      {/* Pages with overlays */}
      <VStack align="stretch" gap={6}>
        {pages.map((p) => (
          <Box key={p.page_number}>
            <Text fontSize="sm" mb={1}>
              Page {p.page_number}
            </Text>
            <Box
              position="relative"
              maxW="800px"
              userSelect="none"
              onPointerDown={onPointerDown(p.page_number)}
              onPointerMove={onPointerMove(p.page_number)}
              onPointerUp={onPointerUp(p.page_number)}
              borderWidth="1px"
              borderColor="border.emphasized"
              // #1271: the page image was the thing you draw on and the only thing that never
              // said so. The crosshair and the hover border are the affordance; the overlay
              // below is the instruction, and it is on the page rather than in the side panel
              // because the side panel is what instructors were not reading.
              cursor="crosshair"
              _hover={{ borderColor: "blue.400" }}
            >
              {urls[p.page_number] ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={urls[p.page_number]}
                  alt={`Template page ${p.page_number}`}
                  draggable={false}
                  style={{ width: "100%", display: "block", pointerEvents: "none" }}
                />
              ) : (
                <Box h="400px" bg="bg.subtle" />
              )}
              {/* First contact only: once a single region exists the instructor has found the
                  gesture, and a permanent banner over the template would be in the way. Gated on
                  the first page as well as on having no regions, because this block is inside
                  pages.map: without it a ten-page template stacks the same hint down all ten,
                  which is the same crowding the line above argues against. */}
              {regions.length === 0 && p.page_number === pages[0]?.page_number && (
                <Box
                  position="absolute"
                  inset="0"
                  display="flex"
                  alignItems="center"
                  justifyContent="center"
                  // Nothing here may swallow the drag it is describing.
                  pointerEvents="none"
                >
                  <Text
                    fontSize="sm"
                    fontWeight="medium"
                    color="fg"
                    bg="bg.panel"
                    borderWidth="1px"
                    borderColor="border.emphasized"
                    borderRadius="md"
                    px={3}
                    py={2}
                    textAlign="center"
                    maxW="90%"
                  >
                    Drag on this page to draw {DRAFT_KIND_LABELS[draftKind] ?? "a region"}
                  </Text>
                </Box>
              )}
              {regions
                .filter((r) => r.page_number === p.page_number)
                .map((r) => {
                  const regionLabel =
                    r.kind === "answer"
                      ? (questions.find((q) => q.client_id === r.question_client_id)?.label ?? "answer")
                      : r.kind;
                  return (
                    // A native button, not a Box: as a plain div this overlay was unfocusable, so
                    // the only way to delete a region was a mouse click, and `title` gave it no
                    // accessible name. as="button" makes it tabbable and Enter/Space-activated.
                    <Box
                      as="button"
                      key={r.client_id}
                      position="absolute"
                      left={`${r.x * 100}%`}
                      top={`${r.y * 100}%`}
                      width={`${r.width * 100}%`}
                      height={`${r.height * 100}%`}
                      borderWidth="2px"
                      borderColor={r.kind === "answer" ? "green.500" : "purple.500"}
                      bg={r.kind === "answer" ? "green.500/10" : "purple.500/10"}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeRegion(r.client_id);
                      }}
                      // The pointer handlers on the parent draw new regions; a keypress here must
                      // not also start a drag on the page underneath.
                      onPointerDown={(e) => e.stopPropagation()}
                      aria-label={`Remove ${regionLabel} region on page ${p.page_number}`}
                    >
                      {/* A tag above the box's top-left corner, so it never covers the area the
                          student writes in (#1273). */}
                      <Text
                        position="absolute"
                        // Offsets match the 2px border, which the positioning is measured inside of.
                        bottom="calc(100% + 2px)"
                        left="-2px"
                        fontSize="2xs"
                        lineHeight="short"
                        px={1}
                        whiteSpace="nowrap"
                        color="white"
                        bg={r.kind === "answer" ? "green.600" : "purple.600"}
                        borderTopRadius="sm"
                      >
                        {regionLabel}
                      </Text>
                    </Box>
                  );
                })}
              {preview && preview.page === p.page_number && (
                <Box
                  position="absolute"
                  left={`${preview.x * 100}%`}
                  top={`${preview.y * 100}%`}
                  width={`${preview.width * 100}%`}
                  height={`${preview.height * 100}%`}
                  borderWidth="2px"
                  borderStyle="dashed"
                  borderColor="blue.500"
                  pointerEvents="none"
                />
              )}
            </Box>
          </Box>
        ))}
      </VStack>
    </VStack>
  );
}
