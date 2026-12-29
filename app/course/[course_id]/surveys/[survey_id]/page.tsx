"use client";

import { Box, Heading, Text, VStack, Button, HStack, Spinner } from "@chakra-ui/react";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState, useCallback, useRef } from "react";
import { Alert } from "@/components/ui/alert";
import { toaster } from "@/components/ui/toaster";
import { getStudentFacingErrorMessage, SURVEY_CLOSED_MESSAGE } from "@/lib/studentFacingErrorMessages";
import dynamic from "next/dynamic";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { SurveyResponse, ResponseData } from "@/types/survey";
import { CompleteEvent, Model, ValueChangedEvent } from "survey-core";
import { useCourseController, useSurvey } from "@/hooks/useCourseController";
import { useIsTableControllerReady } from "@/lib/TableController";
import {
  isSameResponseData,
  isSurveyResponseReadOnly,
  resolveResponseWriteFlags,
  responseStateFromLoad,
  shouldAutosaveResponse,
  type LoadedResponseState
} from "@/lib/surveyResponseState";
import {
  runWithTimeout,
  SaveRefusedError,
  SaveTimeoutError,
  SurveyAutosaveQueue,
  type AutosaveStatus,
  type RetryPolicy,
  type SaveAttempt
} from "@/lib/surveyAutosaveQueue";
import {
  isAccessTokenFresh,
  upsertSurveyResponseWithKeepalive,
  type SurveyResponseUpsert
} from "@/lib/surveyResponseKeepalive";

const AUTOSAVE_DEBOUNCE_MS = 1000;
// Upper bound on one save request, autosave or Complete. A survey upsert normally takes well under
// a second; past this the request is canceled, so it cannot hold up the saves queued behind it.
const SAVE_TIMEOUT_MS = 10_000;
// A failed autosave is retried after 1, 2, 4 and 8 s, then waits for the next edit or for the
// browser to come back online.
const AUTOSAVE_RETRY: RetryPolicy = { baseDelayMs: 1000, maxDelayMs: 8000, maxRetries: 4 };

const AUTOSAVE_STATUS_TEXT: Record<AutosaveStatus, string> = {
  idle: "",
  saving: "Saving…",
  saved: "Saved",
  retrying: "Not saved yet. Retrying…",
  offline: "You're offline. Keep this page open and your answers will save when you reconnect.",
  failed: "Your latest answers aren't saved.",
  refused: "This survey no longer accepts changes, so your latest answers aren't saved."
};
const AUTOSAVE_STATUS_COLOR: Record<AutosaveStatus, string> = {
  idle: "fg.muted",
  saving: "fg.muted",
  saved: "fg.muted",
  // fg.warning is orange.600, about 3.6:1 on white: below AA for small text. orange.fg is
  // orange.700 in light mode and orange.300 in dark.
  retrying: "orange.fg",
  offline: "orange.fg",
  failed: "fg.error",
  refused: "fg.error"
};
// Autosave states where leaving the page could lose answers. A save in flight counts: the pagehide
// handler resends it with keepalive, but a response over the keepalive size budget goes out as an
// ordinary request, which the browser may cancel on unload.
const UNSAVED_STATUSES: ReadonlySet<AutosaveStatus> = new Set(["saving", "retrying", "offline", "failed"]);
// Shown in the same status region, in the `failed` color, after an edit the page can't save because
// the student's saved response didn't load.
const UNSAVABLE_STATUS_TEXT =
  "Your saved answers didn't load, so changes can't be saved. Reload the page to try again.";
// The project the browser Supabase client talks to (utils/supabase/client.ts), for the keepalive
// request sent while the page unloads. Read when sending, not at import, so tests can set it.
function supabaseProject(): { url: string; anonKey: string } | null {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return url && anonKey ? { url, anonKey } : null;
}

/**
 * A random id for this page session, sent with every write as `draft_session`. With `draft_seq` it
 * lets the database drop a write from this page that arrives after a newer one (see the migration
 * 20261206120000_survey_response_draft_order.sql). It only has to differ between sessions.
 */
function newDraftSession(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The Postgres error code PostgREST returned, or undefined when the error didn't come from the database. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error) || !error.code) return undefined;
  return String(error.code);
}

// What the database answers when an upsert would change a submitted response the student may not
// change: the trigger that keeps it submitted (check_violation) or the write policies
// (insufficient_privilege). Those refuse a change to a submitted response on a survey without
// editing, and any write on a survey that is closed, unpublished or not assigned to the student.
const REFUSED_AS_SUBMITTED_CODES = new Set(["23514", "42501"]);

/**
 * Whether the response row has to be read to learn where a failed Complete left it. Only an error
 * the database returned says the upsert was rolled back. A timeout, a dropped connection or a
 * gateway's error page can arrive after it committed, and a refusal because the row is already
 * submitted may mean an earlier attempt got through.
 */
function submitOutcomeNeedsReadBack(error: unknown): boolean {
  const code = errorCode(error);
  return !code || REFUSED_AS_SUBMITTED_CODES.has(code);
}

/** Whether a stored row shows that a submit carrying `sentData` landed: submitted, with those answers. */
function holdsSubmission(row: SurveyResponse | null | undefined, sentData: ResponseData): row is SurveyResponse {
  return Boolean(row?.is_submitted) && isSameResponseData(row?.response, sentData);
}

const NOT_SUBMITTED_TITLE = "Your survey wasn't submitted";
const MAYBE_SUBMITTED_TITLE = "Your survey may not have been submitted";
const SURVEY_CLOSED_TITLE = "This survey is closed";
const SURVEY_CLOSED_UNSAVED_MESSAGE = `${SURVEY_CLOSED_MESSAGE} Your latest edits were not saved.`;
const PRESS_COMPLETE_AGAIN = "Your answers are still here. Press Complete to try again.";
// The response was submitted earlier with answers other than the ones on screen (a Complete whose
// reply was lost, or another tab), and the survey doesn't allow changes.
const EARLIER_SUBMISSION_TITLE = "Your survey was already submitted with earlier answers";
const EARLIER_SUBMISSION_MESSAGE =
  "This survey doesn't allow changes, so your later answers weren't submitted. The form now shows the answers that were.";

type SubmitAlert = {
  title: string;
  message: string;
  /** Move focus to the alert. Set when Complete fails, not when a later check only updates the text. */
  focus: boolean;
  /** True when the failure is because the survey is closed (no retry prompt, replaces the top closed banner). */
  isClosed?: boolean;
};

/**
 * What the alert says after a failed Complete. `failed`: the submit did not land. `unknown`: it may
 * have, and the row couldn't be read to find out. `unknown-until-online`: it may have, and the row
 * is read once the browser is back online. `closed`: the survey was closed before submit landed.
 */
type SubmitOutcome = "failed" | "unknown" | "unknown-until-online" | "closed";

const COULD_NOT_CHECK = `The page couldn't reach the server to check. ${PRESS_COMPLETE_AGAIN}`;

/** The alert a failed Complete shows, with the focus moved to it. */
function submitFailureAlert(error: unknown, outcome: SubmitOutcome): SubmitAlert {
  if (outcome === "closed") {
    return {
      title: SURVEY_CLOSED_TITLE,
      message: `${getStudentFacingErrorMessage(error, { surveyClosed: true })} Your latest edits were not saved.`,
      focus: true,
      isClosed: true
    };
  }
  if (outcome === "unknown-until-online") {
    return {
      title: MAYBE_SUBMITTED_TITLE,
      message:
        "The connection dropped before the server replied. Your answers are still here. Keep this page open, and it will check when you reconnect.",
      focus: true
    };
  }
  if (outcome === "unknown") return { title: MAYBE_SUBMITTED_TITLE, message: COULD_NOT_CHECK, focus: true };
  return { title: NOT_SUBMITTED_TITLE, message: submitFailureMessage(error, navigator.onLine), focus: true };
}

/**
 * Why a Complete that did not land failed. A network failure reaches us from supabase-js as
 * `{ message: "TypeError: Failed to fetch", details: <stack trace> }`, which
 * getStudentFacingErrorMessage would show as the stack trace, so those are named here.
 */
function submitFailureMessage(error: unknown, online: boolean): string {
  if (!online) {
    return "You're offline. Your answers are still here. Keep this page open and they will save as a draft when you reconnect. Then press Complete again.";
  }
  if (error instanceof SaveTimeoutError) return `The server took too long to respond. ${PRESS_COMPLETE_AGAIN}`;
  const message = typeof error === "object" && error !== null && "message" in error ? String(error.message) : "";
  if (!errorCode(error) && /^(TypeError|AbortError)\b/.test(message)) {
    return `The server couldn't be reached. ${PRESS_COMPLETE_AGAIN}`;
  }
  return `${getStudentFacingErrorMessage(error)} ${PRESS_COMPLETE_AGAIN}`;
}

const SurveyComponent = dynamic(() => import("@/components/Survey"), {
  ssr: false,
  loading: () => (
    <Box display="flex" alignItems="center" justifyContent="center" p={8}>
      <Text>Loading survey...</Text>
    </Box>
  )
});

export default function SurveyTakingPage() {
  const { course_id, survey_id } = useParams();
  const router = useRouter();
  const controller = useCourseController();

  // pulls from ClassProfileProvider
  const { private_profile_id, isReadOnly: isViewingAsStudent } = useClassProfiles();

  // Use the survey hook to get the survey with realtime updates
  const surveyInController = useSurvey(survey_id as string);
  // The controller's fetch by ID has no class filter, so a student in two courses could get the other
  // course's survey here, and this course's profile can't write a response to it.
  const survey = surveyInController?.class_id === controller.courseId ? surveyInController : undefined;
  const surveysReady = useIsTableControllerReady(controller.surveys);

  const [existingResponse, setExistingResponse] = useState<SurveyResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [autosaveStatus, setAutosaveStatus] = useState<AutosaveStatus>("idle");
  // Why the last Complete failed, shown above the form until the next attempt.
  const [submitError, setSubmitError] = useState<SubmitAlert | null>(null);
  const submitErrorRef = useRef<HTMLDivElement | null>(null);
  const saveStatusRef = useRef<HTMLParagraphElement | null>(null);
  // The response turned out to be submitted after the page loaded it as a draft: a Complete whose
  // reply was lost, or a submit from another tab. On a survey that allows editing the form keeps the
  // student's answers, so this, not existingResponse, says it is submitted.
  const [submittedSinceLoad, setSubmittedSinceLoad] = useState(false);
  // An edit arrived that can't be saved because the student's saved response didn't load.
  const [saveBlocked, setSaveBlocked] = useState(false);
  // Fresh survey status fetched from the server (students get no realtime for surveys).
  // Reconciles both published -> closed and closed -> published without replacing survey.json.
  const [freshSurveyStatus, setFreshSurveyStatus] = useState<string | null>(null);
  const [closedWithUnsavedEdits, setClosedWithUnsavedEdits] = useState(false);
  const [surveyRefreshFailed, setSurveyRefreshFailed] = useState(false);
  const freshSurveyStatusRef = useRef<string | null>(null);
  const cachedSurveyStatusRef = useRef<string | undefined>(undefined);
  const cachedSurveyVersionRef = useRef<number | undefined>(undefined);
  const cachedSurveyUpdatedAtRef = useRef<string | undefined>(undefined);

  // Autosave/submit coordination. SurveyJS fires a final onValueChanged on blur
  // that can race the Complete upsert: an autosave carrying is_submitted:false
  // that lands after the submit upsert silently reverts the submission. The
  // refs (not state) are needed because the guards must be visible synchronously
  // inside the SurveyJS event callbacks.
  const isSubmittingRef = useRef(false);
  // State of the response row as it exists on the server. Hydrated from the loaded row (not
  // just set by a submit made in this session), because without that a reload of an
  // already-submitted response leaves autosave thinking it is editing a draft, and the first
  // keystroke writes is_submitted:false over the submission.
  const responseStateRef = useRef<LoadedResponseState>("unknown");
  // Which (survey, profile) pair responseStateRef describes, so a re-run of the loader effect
  // for the same response cannot silently discard what it learned.
  const responseStateKeyRef = useRef<string | null>(null);
  // Holds the newest unsaved answers and sends them one request at a time, so a slow older request
  // can never land after a newer one. Complete pauses it and waits for the request in flight.
  const autosaveQueueRef = useRef<SurveyAutosaveQueue<ResponseData> | null>(null);
  // The queue outlives renders, so it reads the current save function and guards through refs.
  const saveDraftRef = useRef<(responseData: ResponseData, attempt: SaveAttempt) => Promise<void>>(async () => {});
  const canAutosaveRef = useRef<() => boolean>(() => false);
  // The student's access token, kept current so the request sent while the page unloads does not
  // have to wait for the Supabase client to read it.
  const accessTokenRef = useRef<string | null>(null);
  // Sent with every write, with the snapshot's edit count, so the database keeps this page's
  // writes in order even when two of them race (see newDraftSession).
  const draftSessionRef = useRef<string | null>(null);
  if (draftSessionRef.current === null) draftSessionRef.current = newDraftSession();
  // A Complete failed offline after it may have reached the database. The autosave queue stays
  // paused until the row has been read, once the browser is back online: a draft sent first would
  // only be refused. Keep the sent answers so an earlier submission cannot satisfy this check.
  const submitCheckPendingRef = useRef<ResponseData | null>(null);
  // The Complete press (submitGenerationRef) whose answers submitCheckPendingRef holds, and the
  // latest press whose request was sent. A check must not overrule a later Complete that was sent.
  const submitCheckGenerationRef = useRef(0);
  const lastSentSubmitGenerationRef = useRef(0);
  // The answers of the submission showSubmittedResponse last told the student about, so a second
  // discovery of the same row (a late reconnect read) neither repeats nor clears what it said.
  const announcedSubmissionRef = useRef<unknown>(undefined);
  const checkSubmitOnReconnectRef = useRef<() => Promise<void>>(async () => {});
  // Counts Complete presses, so a reconnect read started before a later Complete can tell its
  // answer is out of date.
  const submitGenerationRef = useRef(0);
  // A reconnect read is in flight. submitCheckPendingRef stays set until it lands, so a Complete
  // pressed meanwhile still knows an earlier one may have got through.
  const submitCheckInFlightRef = useRef(false);
  // Live SurveyJS model, for restoring answers from a freshly fetched submitted row when editing
  // is no longer allowed. Becoming read-only does not update the model by itself.
  const surveyModelRef = useRef<Model | null>(null);

  useEffect(() => {
    const queue = new SurveyAutosaveQueue<ResponseData>({
      save: (responseData, attempt) => saveDraftRef.current(responseData, attempt),
      canSave: () => canAutosaveRef.current(),
      debounceMs: AUTOSAVE_DEBOUNCE_MS,
      timeoutMs: SAVE_TIMEOUT_MS,
      retry: AUTOSAVE_RETRY,
      isOnline: () => navigator.onLine,
      onStatusChange: setAutosaveStatus,
      onError: (error) => {
        if (!(error instanceof SaveRefusedError)) {
          console.error("Error auto-saving response:", error);
        }
      }
    });
    autosaveQueueRef.current = queue;

    const onReconnect = () => {
      void checkSubmitOnReconnectRef.current();
      queue.retryNow();
    };
    const noteOffline = () => queue.noteOffline();
    window.addEventListener("online", onReconnect);
    window.addEventListener("offline", noteOffline);

    // `textUpdateMode = "onTyping"` restarts the debounce on every keystroke, so a student who
    // leaves while typing has an unwritten answer waiting for it. A reload or a closed tab does not
    // unmount React, so the page also flushes when it is hidden (tab switch, app switch on a phone,
    // which may be the last chance) and on pagehide (reload, close, navigation).
    const flushOnLeave = () => queue.flush({ keepalive: true });
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flushOnLeave();
    };
    window.addEventListener("pagehide", flushOnLeave);
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => {
      window.removeEventListener("pagehide", flushOnLeave);
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("online", onReconnect);
      window.removeEventListener("offline", noteOffline);
      // Flush rather than merely cancel when the student navigates away inside the app. That
      // request still goes out, but nothing is retried once the page is gone.
      queue.flush();
      queue.dispose();
      if (autosaveQueueRef.current === queue) autosaveQueueRef.current = null;
    };
  }, []);

  useEffect(() => {
    const {
      data: { subscription }
    } = controller.client.auth.onAuthStateChange((_event, session) => {
      accessTokenRef.current = session?.access_token ?? null;
    });
    // The request sent on leave uses accessTokenRef as it is (see isAccessTokenFresh). After a long
    // time offline that token may have expired, and the client's auto-refresh may not run again
    // for a while after the network comes back. Refresh it as soon as the network is back or the
    // page is shown again, so a student who then leaves isn't left with an expired token.
    const refreshExpiredToken = () => {
      if (isAccessTokenFresh(accessTokenRef.current, Date.now())) return;
      // getSession() refreshes an expired session and reports it through onAuthStateChange.
      controller.client.auth.getSession().then(
        ({ data }) => {
          const token = data.session?.access_token;
          if (isAccessTokenFresh(token, Date.now())) accessTokenRef.current = token;
        },
        () => {
          // Still offline or the refresh failed: the ordinary saves refresh it themselves later.
        }
      );
    };
    const refreshWhenShown = () => {
      if (document.visibilityState === "visible") refreshExpiredToken();
    };
    window.addEventListener("online", refreshExpiredToken);
    document.addEventListener("visibilitychange", refreshWhenShown);
    return () => {
      subscription.unsubscribe();
      window.removeEventListener("online", refreshExpiredToken);
      document.removeEventListener("visibilitychange", refreshWhenShown);
    };
  }, [controller.client]);

  // Derived from the survey row rather than the row object itself: the row comes
  // from a TableController, so its identity changes on every realtime update or
  // refetch. Keying the loader effect on the object re-ran the fetch and handed
  // <SurveyComponent> a fresh `initialData` object mid-edit (issue #881).
  const surveyId = survey?.id;
  // The table controller yields `undefined` both while it is still loading and for a row that does
  // not exist, so a miss is only knowable once its initial fetch has completed. Even then it can be
  // wrong: students get no realtime for surveys, so a survey created after that fetch is one the
  // controller hasn't seen, and the dashboard's refresh links to it. The controller fetches such a
  // row by ID but doesn't say when it finds none, so ask directly before calling it missing. It also
  // never asks again for an ID that failed or found nothing once, so a row found here is fetched again.
  // A controller whose first fetch failed never becomes ready and never retries, so it counts as a miss
  // too. Otherwise every survey in it would sit on the loading text until a reload.
  const [surveysFailed, setSurveysFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    controller.surveys.readyPromise.catch(() => {
      if (!cancelled) setSurveysFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [controller]);
  const [missingSurveyId, setMissingSurveyId] = useState<string | null>(null);
  // A failed request says nothing about whether the survey exists, so it isn't a miss.
  const [failedLookupId, setFailedLookupId] = useState<string | null>(null);
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const notInController = (surveysReady || surveysFailed) && survey == null;
  useEffect(() => {
    if (!notInController) return;
    let cancelled = false;
    const lookupFailed = () => {
      if (!cancelled) setFailedLookupId(survey_id as string);
    };
    void controller.client
      .from("surveys")
      .select("id")
      .eq("id", survey_id as string)
      .eq("class_id", controller.courseId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        // 22P02 is an ID that isn't a UUID, which no retry can turn into a survey.
        if (error && error.code !== "22P02") return lookupFailed();
        if (!data) return setMissingSurveyId(survey_id as string);
        return controller.surveys.invalidate(survey_id as string).catch(lookupFailed);
      });
    return () => {
      cancelled = true;
    };
  }, [notInController, controller, survey_id, lookupAttempt]);
  const surveyMissing = missingSurveyId === survey_id;
  const surveyLookupFailed = notInController && failedLookupId === survey_id;
  const allowResponseEditing = survey?.allow_response_editing ?? false;
  const surveyStatus = survey?.status;
  cachedSurveyStatusRef.current = surveyStatus;
  cachedSurveyVersionRef.current = survey?.version;
  cachedSurveyUpdatedAtRef.current = survey?.updated_at;

  // Reset server-fetched status when navigating to a different survey. If this page observed a
  // status different from the cached controller row (closed or reopened), invalidate the cache
  // only on leave so the active SurveyJS model is never replaced mid-session.
  useEffect(() => {
    freshSurveyStatusRef.current = null;
    setFreshSurveyStatus(null);
    setClosedWithUnsavedEdits(false);
    setSurveyRefreshFailed(false);
    return () => {
      if (
        freshSurveyStatusRef.current &&
        freshSurveyStatusRef.current !== cachedSurveyStatusRef.current &&
        surveyId &&
        typeof controller.surveys.invalidate === "function"
      ) {
        void controller.surveys.invalidate(surveyId).catch(() => {});
      }
    };
  }, [controller, surveyId]);

  // Load existing response for this user
  useEffect(() => {
    // Neither an id nor a confirmed miss: the course controller hasn't produced
    // the row yet. Leave the loading gate up — dropping it here would render the
    // survey before the saved draft has been fetched, and answers given in that
    // window get overwritten when it lands.
    if (!surveyId && !surveyMissing) return;

    if (!surveyId || !private_profile_id) {
      setIsLoading(false);
      return;
    }

    // responseStateRef describes one specific response. Discard it only when the identity of
    // that response changes (client-side navigation to another survey, or a different
    // profile); a re-run for the same response -- a new controller.client identity, say --
    // must not forget that it is already submitted.
    const responseKey = `${surveyId}:${private_profile_id}`;
    if (responseStateKeyRef.current !== responseKey) {
      responseStateKeyRef.current = responseKey;
      responseStateRef.current = "unknown";
      setSubmittedSinceLoad(false);
      setSaveBlocked(false);
    }

    let cancelled = false;
    setIsLoading(true);
    setSurveyRefreshFailed(false);

    const loadExistingResponse = async () => {
      try {
        // Fetch existing response and fresh survey status/version before rendering the form.
        // Students get no realtime updates for surveys, so the cached row in controller.surveys
        // can have a stale status or older revision; if either changed, refresh the cached row
        // before mounting the form so the student always sees the current status and questions.
        const [responseResult, statusResult] = await Promise.all([
          controller.client
            .from("survey_responses")
            .select("*")
            .eq("survey_id", surveyId)
            .eq("profile_id", private_profile_id)
            .single(),
          controller.client
            .from("surveys")
            .select("status, version, updated_at")
            .eq("id", surveyId)
            .eq("class_id", controller.courseId)
            .single()
        ]);

        if (cancelled) return;

        if (statusResult.error) {
          if (statusResult.error.code === "PGRST116") {
            setMissingSurveyId(surveyId);
            if (typeof controller.surveys.invalidate === "function") {
              void controller.surveys.invalidate(surveyId).catch(() => {});
            }
          } else {
            setSurveyRefreshFailed(true);
          }
          return;
        }

        if (typeof statusResult.data?.status === "string") {
          const serverStatus = statusResult.data.status;
          const serverVersion = typeof statusResult.data.version === "number" ? statusResult.data.version : undefined;
          const serverUpdatedAt =
            typeof statusResult.data.updated_at === "string" ? statusResult.data.updated_at : undefined;
          const statusChanged = serverStatus !== cachedSurveyStatusRef.current;
          const versionChanged =
            serverVersion !== undefined &&
            cachedSurveyVersionRef.current !== undefined &&
            serverVersion !== cachedSurveyVersionRef.current;
          const updatedAtChanged =
            serverUpdatedAt !== undefined &&
            cachedSurveyUpdatedAtRef.current !== undefined &&
            serverUpdatedAt !== cachedSurveyUpdatedAtRef.current;

          if (statusChanged || versionChanged || updatedAtChanged) {
            if (typeof controller.surveys.invalidate === "function") {
              try {
                await controller.surveys.invalidate(surveyId);
                if (cancelled) return;
                // After a successful invalidation, the controller holds the newest row (which may
                // be fresher than `statusResult`), so clear any override and trust `survey.status`.
                freshSurveyStatusRef.current = null;
                setFreshSurveyStatus(null);
              } catch {
                if (cancelled) return;
                // Closing a survey is always safe to enforce even if the full row refresh failed;
                // unlocking a reopened survey or loading a new revision requires the fresh definition.
                if (serverStatus === "closed") {
                  freshSurveyStatusRef.current = "closed";
                  setFreshSurveyStatus("closed");
                } else {
                  setSurveyRefreshFailed(true);
                  return;
                }
              }
            } else {
              freshSurveyStatusRef.current = serverStatus;
              setFreshSurveyStatus(serverStatus);
            }
          }
        }

        const { data, error } = responseResult;

        if (error && error.code !== "PGRST116") {
          // PGRST116 = no rows found, which is fine
          console.error("Error loading response:", error);
          toaster.create({
            title: "Could not load your saved answers",
            description: getStudentFacingErrorMessage(error),
            type: "error"
          });
        }

        // Classify the row before the form can be edited, so autosave knows whether it is
        // updating a draft or an already-submitted response. Without this every page load
        // starts out believing it holds a draft.
        responseStateRef.current = responseStateFromLoad({ data, error });

        setExistingResponse(data || null);
      } catch (error) {
        console.error("Error loading existing response:", error);
        // The row could not be read, so neither is_submitted value is safe to write.
        if (!cancelled) responseStateRef.current = "unknown";
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    loadExistingResponse();

    return () => {
      cancelled = true;
    };
  }, [surveyId, surveyMissing, private_profile_id, controller, lookupAttempt]);

  // Handle survey not found or not published
  useEffect(() => {
    if (!isLoading && surveyMissing) {
      toaster.create({
        title: "Survey Not Found",
        description: "This survey is not available or has been removed.",
        type: "error"
      });
      router.push(`/course/${course_id}/surveys`);
    }
  }, [isLoading, surveyMissing, course_id, router]);

  // The row an upsert sends, or null when it must be skipped. An autosave never downgrades a
  // submitted response: on an editable survey it persists the edit as still-submitted and omits
  // submitted_at, so the upsert leaves the original submission time in place. An upsert against a
  // row we could not read is dropped.
  const buildResponseRow = useCallback(
    (responseData: ResponseData, isSubmitted: boolean, draftSeq: number | undefined): SurveyResponseUpsert | null => {
      if (!surveyId || !private_profile_id) return null;

      const flags = resolveResponseWriteFlags({ isSubmitted, loadedState: responseStateRef.current });
      if (flags.skip) return null;

      const row: SurveyResponseUpsert = {
        survey_id: surveyId,
        profile_id: private_profile_id,
        response: responseData,
        is_submitted: flags.isSubmitted
      };

      // Without an edit count the write isn't ordered, and the database never drops it.
      if (draftSeq !== undefined && draftSessionRef.current) {
        row.draft_session = draftSessionRef.current;
        row.draft_seq = draftSeq;
      }

      if (flags.stampSubmittedAt) {
        row.submitted_at = new Date().toISOString();
      }

      return row;
    },
    [surveyId, private_profile_id]
  );

  // Save response helper using controller client
  const saveResponseToDb = useCallback(
    async (responseData: ResponseData, isSubmitted: boolean, draftSeq: number | undefined, signal: AbortSignal) => {
      const upsertData = buildResponseRow(responseData, isSubmitted, draftSeq);
      if (!upsertData) return;

      const { data, error } = await controller.client
        .from("survey_responses")
        .upsert(upsertData, {
          onConflict: "survey_id,profile_id"
        })
        .select()
        .abortSignal(signal)
        .single();

      if (error) {
        throw error;
      }

      return data;
    },
    [buildResponseRow, controller.client]
  );

  // The survey's current status as stored on the server, checked after a 42501 RLS refusal so a
  // survey closed while the student had it open is reported as closed instead of "no permission".
  const readSurveyStatus = useCallback(
    async (attemptSignal?: AbortSignal): Promise<string | null | undefined> => {
      if (!surveyId || attemptSignal?.aborted) return undefined;
      try {
        const read = async (signal: AbortSignal) =>
          controller.client
            .from("surveys")
            .select("status")
            .eq("id", surveyId)
            .eq("class_id", controller.courseId)
            .abortSignal(signal)
            .maybeSingle();
        const { data, error } = await (attemptSignal ? read(attemptSignal) : runWithTimeout(read, SAVE_TIMEOUT_MS));
        return error || attemptSignal?.aborted ? undefined : (data?.status ?? null);
      } catch {
        return undefined;
      }
    },
    [surveyId, controller.client, controller.courseId]
  );

  const markSurveyClosed = useCallback((options?: { unsavedEdits?: boolean }) => {
    freshSurveyStatusRef.current = "closed";
    setFreshSurveyStatus("closed");
    if (options?.unsavedEdits) {
      setClosedWithUnsavedEdits(true);
    }
    const closedMessage = options?.unsavedEdits ? SURVEY_CLOSED_UNSAVED_MESSAGE : SURVEY_CLOSED_MESSAGE;
    // Replace any earlier retry alert (e.g. from an offline Complete before staff closed the
    // survey) so the page does not keep telling the student to press Complete again.
    setSubmitError((prev) => {
      if (!prev || prev.isClosed || prev.title === EARLIER_SUBMISSION_TITLE) return prev;
      if (prev.title === MAYBE_SUBMITTED_TITLE) {
        return {
          title: SURVEY_CLOSED_TITLE,
          message: `${closedMessage} We couldn't confirm whether your earlier submission went through — reload the page to check.`,
          focus: false,
          isClosed: true
        };
      }
      return {
        title: SURVEY_CLOSED_TITLE,
        message: closedMessage,
        focus: false,
        isClosed: true
      };
    });
  }, []);

  // The student's response row as stored now: null when there is none, undefined when it can't be
  // read. Read when a save's reply (or the lack of one) doesn't say where the row stands.
  const readStoredResponse = useCallback(
    async (attemptSignal?: AbortSignal): Promise<SurveyResponse | null | undefined> => {
      if (!surveyId || !private_profile_id || attemptSignal?.aborted) return undefined;
      try {
        const read = async (signal: AbortSignal) =>
          controller.client
            .from("survey_responses")
            .select("*")
            .eq("survey_id", surveyId)
            .eq("profile_id", private_profile_id)
            .abortSignal(signal)
            .maybeSingle();
        // An autosave read shares the save attempt's deadline. Complete checks have their own.
        const { data, error } = await (attemptSignal ? read(attemptSignal) : runWithTimeout(read, SAVE_TIMEOUT_MS));
        return error || attemptSignal?.aborted ? undefined : data;
      } catch {
        return undefined;
      }
    },
    [surveyId, private_profile_id, controller.client]
  );

  // The server holds a submitted response that this page took for a draft: a Complete whose reply
  // was lost, or a submit from another tab. Show it as submitted, as a reload would.
  const showSubmittedResponse = useCallback(
    (row: SurveyResponse) => {
      responseStateRef.current = "submitted";
      setSubmittedSinceLoad(true);
      if (
        announcedSubmissionRef.current !== undefined &&
        isSameResponseData(row.response, announcedSubmissionRef.current)
      )
        return;
      announcedSubmissionRef.current = row.response;
      setSubmitError(null);
      // Restore from this freshly fetched row only when it is submitted and this student can no
      // longer edit. Set the live model here: becoming read-only must not re-apply initialData
      // (that also runs while Complete is in flight and would wipe newer typed answers). With
      // editing still allowed, keep the local answers; submittedSinceLoad marks it submitted.
      //
      // Only a submission holding the answers on screen is reported as "Survey Submitted". One with
      // other answers (the student changed them after a Complete whose reply was lost, or another
      // tab submitted) must not claim the later answers were submitted. Without editing, the form
      // shows what was submitted, and the alert says the later answers weren't. With editing, the
      // answers on screen stay and autosave saves them into the submission.
      const model = surveyModelRef.current;
      const holdsOnScreenAnswers = !model || isSameResponseData(row.response, model.data);
      if (row.is_submitted && !allowResponseEditing) {
        setExistingResponse(row);
        if (model) model.data = (row.response as ResponseData) ?? {};
      }
      if (holdsOnScreenAnswers) {
        toaster.create({
          title: "Survey Submitted",
          description: "Your survey has been submitted.",
          type: "success"
        });
      } else if (!allowResponseEditing) {
        setSubmitError({ title: EARLIER_SUBMISSION_TITLE, message: EARLIER_SUBMISSION_MESSAGE, focus: false });
      }
    },
    [allowResponseEditing]
  );

  const handleSurveyComplete = useCallback(
    async (surveyModel: Model, options?: CompleteEvent) => {
      if (!private_profile_id || !surveyId) {
        console.error("Cannot submit survey: Missing profile_id or survey");
        return;
      }

      if ((freshSurveyStatusRef.current ?? surveyStatus) === "closed") {
        options?.clearSaveMessages();
        surveyModel.notifier.active = false;
        surveyModel.clear(false, false);
        autosaveQueueRef.current?.discardPending();
        setSubmitError({
          title: SURVEY_CLOSED_TITLE,
          message: SURVEY_CLOSED_MESSAGE,
          focus: true,
          isClosed: true
        });
        return;
      }

      // Extract only the survey data from the model, not the entire model object
      const surveyData = surveyModel.data;

      setIsSubmitting(true);
      setSubmitError(null);
      announcedSubmissionRef.current = undefined;
      submitGenerationRef.current += 1;
      isSubmittingRef.current = true;
      // SurveyJS has already switched to its completed page. Say the answers are on their way
      // rather than leaving the thank-you text to claim they arrived.
      options?.showSaveInProgress("Submitting your answers…");
      // Stop the autosave queue and wait out the request in flight, so the submit upsert is the
      // last one. The wait is bounded: every request gives up after SAVE_TIMEOUT_MS.
      const autosaveQueue = autosaveQueueRef.current;
      autosaveQueue?.pause();
      let submitted = false;
      // Offline, the browser doesn't send the request at all.
      let sentOnline = false;
      // Assigned in the catch below. The cast keeps TypeScript from narrowing it to "failed" in finally.
      let outcome = "failed" as SubmitOutcome;
      try {
        await autosaveQueue?.whenIdle();
        sentOnline = navigator.onLine;
        if (sentOnline) lastSentSubmitGenerationRef.current = submitGenerationRef.current;
        // Ordered after every draft of the answers it carries, so a draft sent on leave that lands
        // late can't overwrite the submission.
        const submitSeq = autosaveQueue?.reserveVersion();
        try {
          await runWithTimeout((signal) => saveResponseToDb(surveyData, true, submitSeq, signal), SAVE_TIMEOUT_MS);
        } catch (error) {
          // A failed request is not a failed submit: the upsert may have committed and only the
          // reply been lost. Reporting that as a failure would send the student back to a form
          // whose row is already submitted, and the draft autosave after it would be refused.
          if (!submitOutcomeNeedsReadBack(error)) throw error;
          if (!navigator.onLine) {
            // The row can't be read until the network is back. A submit sent online, or an
            // earlier one not yet checked, may have got through.
            if (sentOnline || submitCheckPendingRef.current) outcome = "unknown-until-online";
            throw error;
          }
          // submitted_at can't tell: on a first submit the database stamps it with the server's
          // clock, not this browser's. The answers can.
          const row = await readStoredResponse();
          if (!holdsSubmission(row, surveyData)) {
            if (errorCode(error) === "42501") {
              const latestStatus = freshSurveyStatusRef.current === "closed" ? "closed" : await readSurveyStatus();
              if (latestStatus === "closed") {
                outcome = "closed";
                markSurveyClosed({ unsavedEdits: true });
                throw error;
              }
            }
            if (row === undefined) outcome = "unknown";
            throw error;
          }
        }
        submitted = true;
        submitCheckPendingRef.current = null;
        // Set before isSubmittingRef is cleared, so any autosave that fires after the submit
        // writes is_submitted:true rather than reverting the row.
        responseStateRef.current = "submitted";
        // The submit carried the newest answers; a draft snapshot taken before it must not follow.
        autosaveQueue?.discardPending();
        options?.showSaveSuccess("Your survey has been submitted.");

        toaster.create({
          title: "Survey Submitted",
          description: "Your survey has been submitted successfully.",
          type: "success"
        });

        // Redirect back to surveys list
        router.push(`/course/${course_id}/surveys`);
      } catch (error) {
        if (outcome !== "closed") {
          console.error("Error submitting survey:", error);
        }
        // Back to the form, on the same page and with the answers, so the student can see them
        // and press Complete again. clear(false, false) keeps the data and the current page.
        options?.clearSaveMessages();
        // clearSaveMessages doesn't hide the notice "Submitting your answers…", which would stay
        // beside the alert until SurveyJS's 2 s timer hid it.
        surveyModel.notifier.active = false;
        surveyModel.clear(false, false);
        setSubmitError(submitFailureAlert(error, outcome));
      } finally {
        setIsSubmitting(false);
        isSubmittingRef.current = false;
        if (outcome === "closed") {
          autosaveQueue?.discardPending();
          autosaveQueue?.resume();
        } else {
          // The answers were not submitted, so they go back to being saved as a draft. Use the
          // snapshot captured when Complete was pressed: the live model may have been locked
          // read-only during the request and must not be the source of this recovery write.
          // Offline, the queue holds them until the browser reconnects.
          if (!submitted) autosaveQueue?.schedule(surveyData);
          if (outcome === "unknown-until-online") {
            // The queue stays paused until checkSubmitOnReconnect has read the row.
            // A Complete pressed offline sent nothing, so an earlier sent one stays the one to check.
            if (sentOnline || !submitCheckPendingRef.current) {
              submitCheckPendingRef.current = surveyData;
              submitCheckGenerationRef.current = submitGenerationRef.current;
            }
            if (navigator.onLine) void checkSubmitOnReconnectRef.current();
          } else {
            autosaveQueue?.resume();
            if (!submitted) autosaveQueue?.flush();
          }
        }
      }
    },
    [
      private_profile_id,
      surveyId,
      surveyStatus,
      course_id,
      router,
      saveResponseToDb,
      readStoredResponse,
      readSurveyStatus,
      markSurveyClosed
    ]
  );

  // Back online after a Complete that may have landed while offline: read the row before any draft
  // goes out. Confirm that it holds the sent answers; otherwise they go back to autosaving.
  checkSubmitOnReconnectRef.current = async () => {
    if (!submitCheckPendingRef.current || isSubmittingRef.current || submitCheckInFlightRef.current) return;
    const sentData = submitCheckPendingRef.current;
    const generation = submitGenerationRef.current;
    submitCheckInFlightRef.current = true;
    let row: SurveyResponse | null | undefined;
    try {
      row = await readStoredResponse();
    } finally {
      submitCheckInFlightRef.current = false;
    }
    // A new Complete started meanwhile, so this read may predate its write. That Complete decides
    // and resumes the queue when it ends. If it ended still unsure, its own check was skipped
    // while this one was in flight, so run it now.
    if (submitGenerationRef.current !== generation) {
      if (!isSubmittingRef.current && navigator.onLine) void checkSubmitOnReconnectRef.current();
      return;
    }
    // The network dropped again during the read: keep the check pending and the queue paused, so
    // the next reconnect checks again before any draft goes out.
    if (row === undefined && !navigator.onLine) return;
    submitCheckPendingRef.current = null;
    // If the earlier answers landed, showSubmittedResponse decides what to say: "Survey Submitted"
    // only when they are the answers on screen. If they didn't, and a later Complete was sent and
    // has ended since, that Complete's own alert stands. A later Complete pressed offline sent
    // nothing, so this check still decides.
    const laterCompleteRan = lastSentSubmitGenerationRef.current > submitCheckGenerationRef.current;
    if (holdsSubmission(row, sentData)) {
      showSubmittedResponse(row);
    } else if (!laterCompleteRan) {
      setSubmitError(
        row === undefined
          ? { title: MAYBE_SUBMITTED_TITLE, message: COULD_NOT_CHECK, focus: false }
          : { title: NOT_SUBMITTED_TITLE, message: PRESS_COMPLETE_AGAIN, focus: false }
      );
    }
    autosaveQueueRef.current?.resume();
    autosaveQueueRef.current?.flush();
  };

  // The failed form is re-rendered from scratch, so focus would otherwise fall back to the page.
  // Moving it to the alert puts keyboard and screen-reader users next to the form they return to.
  useEffect(() => {
    if (submitError?.focus) submitErrorRef.current?.focus();
  }, [submitError]);

  const canAutosave = useCallback(
    () =>
      // Rechecked when a save's turn comes: Complete may have started, or the response may have
      // been submitted, while it waited behind a slow save.
      !isSubmittingRef.current &&
      shouldAutosaveResponse({
        loadedState: responseStateRef.current,
        allowResponseEditing,
        surveyIsClosed: (freshSurveyStatusRef.current ?? surveyStatus) === "closed"
      }) &&
      // A row that could not be read gets no draft upsert at all (see resolveResponseWriteFlags).
      !resolveResponseWriteFlags({ isSubmitted: false, loadedState: responseStateRef.current }).skip,
    [allowResponseEditing, surveyStatus]
  );
  canAutosaveRef.current = canAutosave;
  const sendDraft = async (
    responseData: ResponseData,
    { signal, keepalive, version, sentWithoutKeepalive }: SaveAttempt
  ) => {
    const accessToken = accessTokenRef.current;
    // An expired token would only be refused, losing the answers. The Supabase client refreshes it
    // before sending, so use that instead: the request may not outlive the page, but one sent with
    // an expired token is lost for certain. The queue keeps the answers until an ordinary save
    // succeeds either way.
    const project = supabaseProject();
    if (keepalive && isAccessTokenFresh(accessToken, Date.now()) && project) {
      const row = buildResponseRow(responseData, false, version);
      if (!row) return;
      await upsertSurveyResponseWithKeepalive({
        supabaseUrl: project.url,
        anonKey: project.anonKey,
        accessToken,
        row,
        signal,
        // Over the keepalive budget it goes out as an ordinary request.
        onSentWithoutKeepalive: sentWithoutKeepalive
      });
      return;
    }
    if (keepalive) sentWithoutKeepalive();
    await saveResponseToDb(responseData, false, version, signal);
  };
  const saveDraft = async (responseData: ResponseData, attempt: SaveAttempt): Promise<void> => {
    // Whether these answers go out as a draft, or as a change to a response the page knows is
    // submitted.
    const sentAsDraft = responseStateRef.current !== "submitted";
    try {
      await sendDraft(responseData, attempt);
    } catch (error) {
      if (attempt.signal.aborted) throw error;
      const code = errorCode(error);
      if (!code || !REFUSED_AS_SUBMITTED_CODES.has(code)) throw error;
      // The page knew the response was submitted, so the survey itself refused the change: it was
      // closed, unpublished or unassigned, or editing was turned off, since the page loaded.
      // Sending it again would only be refused again.
      if (!sentAsDraft) {
        if (code === "42501") {
          const latestStatus =
            (freshSurveyStatusRef.current ?? surveyStatus) === "closed"
              ? "closed"
              : await readSurveyStatus(attempt.signal);
          if (latestStatus === "closed") markSurveyClosed({ unsavedEdits: true });
        }
        throw new SaveRefusedError(error);
      }
      // The database refuses a draft over a submitted response. If the row is submitted, it was
      // submitted where this page couldn't see it, so show that instead of retrying a request that
      // can only be refused again.
      const row = await readStoredResponse(attempt.signal);
      if (attempt.signal.aborted) throw error;
      if (!row?.is_submitted) {
        if (code === "42501") {
          const latestStatus =
            (freshSurveyStatusRef.current ?? surveyStatus) === "closed"
              ? "closed"
              : await readSurveyStatus(attempt.signal);
          if (latestStatus === "closed") {
            markSurveyClosed({ unsavedEdits: true });
            throw new SaveRefusedError(error);
          }
        }
        throw error;
      }
      showSubmittedResponse(row);
      // A survey that allows editing still takes the edit, now as a change to the submitted
      // response. responseStateRef now says submitted, so a refusal of that ends above.
      if (canAutosaveRef.current()) await saveDraft(responseData, attempt);
    }
  };
  saveDraftRef.current = saveDraft;

  const handleValueChanged = useCallback(
    (surveyModel: Model, options?: ValueChangedEvent) => {
      void options;
      if (!private_profile_id || !surveyId) return;
      // Only a submit in flight blocks autosave outright. An already-submitted response does
      // not: on an editable survey the student may still be changing answers, and
      // saveResponseToDb keeps that write in the submitted state rather than dropping it.
      if (!canAutosave()) {
        // The saved response couldn't be read, so no edit is saved (see resolveResponseWriteFlags).
        // The form is still editable, so say so rather than leave the status blank.
        if (!isSubmittingRef.current && responseStateRef.current === "unknown") setSaveBlocked(true);
        return;
      }
      setSaveBlocked(false);

      // Debounced auto-save: SurveyJS fires onValueChanged on every keystroke and again on blur;
      // only the trailing edit needs persisting. Extract only the survey data from the model,
      // not the entire model object.
      autosaveQueueRef.current?.schedule(surveyModel.data);
    },
    [private_profile_id, surveyId, canAutosave]
  );

  // Ask before the tab closes or reloads while a submit is in flight or answers aren't saved. The
  // browser shows its own wording; the banner below says why.
  const leaveWouldLoseAnswers = isSubmitting || UNSAVED_STATUSES.has(autosaveStatus);
  useEffect(() => {
    if (!leaveWouldLoseAnswers) return;
    const warnBeforeLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chrome before 119 and older Safari show the prompt only when returnValue is set.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeave);
    return () => window.removeEventListener("beforeunload", warnBeforeLeave);
  }, [leaveWouldLoseAnswers]);

  const handleBackToSurveys = useCallback(() => {
    router.push(`/course/${course_id}/surveys`);
  }, [router, course_id]);

  if (surveyLookupFailed || surveyRefreshFailed) {
    return (
      <Box py={8} maxW="1200px" my={2} mx="auto">
        <VStack align="center" gap={4} p={8}>
          <Heading size="xl" color="fg" textAlign="center">
            Couldn&apos;t load this survey
          </Heading>
          <Text color="fg" textAlign="center">
            Check your connection and try again.
          </Text>
          <Button
            colorPalette="blue"
            onClick={() => {
              setIsLoading(true);
              setFailedLookupId(null);
              setSurveyRefreshFailed(false);
              setLookupAttempt((attempt) => attempt + 1);
            }}
          >
            Try again
          </Button>
        </VStack>
      </Box>
    );
  }

  // Show loading while survey is being fetched
  if (isLoading || (survey === undefined && !surveyMissing)) {
    return (
      <Box py={8} maxW="1200px" my={2} mx="auto">
        <Box display="flex" alignItems="center" justifyContent="center" p={8}>
          <Text>Loading survey...</Text>
        </Box>
      </Box>
    );
  }

  if (!survey || surveyMissing) {
    return (
      <Box py={8} maxW="1200px" my={2} mx="auto">
        <VStack align="center" gap={6} w="100%" minH="100vh" p={8}>
          <Box w="100%" maxW="800px" bg="bg.muted" border="1px solid" borderColor="border" borderRadius="lg" p={8}>
            <VStack align="center" gap={4}>
              <Heading size="xl" color="fg" textAlign="center">
                Survey Not Found
              </Heading>
              <Text color="fg" textAlign="center">
                This survey is not available or has been removed.
              </Text>
              <Button
                variant="outline"
                bg="transparent"
                borderColor="border.emphasized"
                color="fg.muted"
                _hover={{ bg: "gray.subtle" }}
                onClick={handleBackToSurveys}
              >
                ← Back to Surveys
              </Button>
            </VStack>
          </Box>
        </VStack>
      </Box>
    );
  }

  // Check if survey is read-only (closed, or submitted and editing not allowed). An instructor
  // viewing as a student is also read-only and must not submit/overwrite the student's response.
  const surveyIsClosed = (freshSurveyStatus ?? survey.status) === "closed";
  const responseIsSubmitted = Boolean(existingResponse?.is_submitted) || submittedSinceLoad;
  const surveyAlreadySubmitted = responseIsSubmitted && !survey.allow_response_editing;
  const isReadOnly = isSurveyResponseReadOnly({
    responseIsSubmitted,
    allowResponseEditing: survey.allow_response_editing,
    isViewingAsStudent,
    surveyIsClosed
  });

  return (
    <Box py={8} maxW="1200px" my={2} mx="auto">
      <VStack align="stretch" gap={6} w="100%">
        {/* Header */}
        <VStack align="stretch" gap={4}>
          {/* Back on the left, autosave status on the right, in one row, so the status takes no
              space of its own and the page doesn't shift when it appears. The status is a polite
              live region: its text changes when a save starts, lands or fails, not on every
              keystroke. It stays in the DOM, even while empty, so a screen reader is already
              watching it when the first message arrives. */}
          <HStack justify="space-between" align="center" gap={3} wrap="wrap">
            <Button
              variant="outline"
              size="sm"
              bg="transparent"
              borderColor="border.emphasized"
              color="fg.muted"
              _hover={{ bg: "gray.subtle" }}
              onClick={handleBackToSurveys}
            >
              ← Back to Surveys
            </Button>
            {!isReadOnly && (
              <HStack gap={3}>
                <Text
                  ref={saveStatusRef}
                  tabIndex={-1}
                  role="status"
                  aria-live="polite"
                  fontSize="sm"
                  color={saveBlocked ? "fg.error" : AUTOSAVE_STATUS_COLOR[autosaveStatus]}
                >
                  {saveBlocked ? UNSAVABLE_STATUS_TEXT : AUTOSAVE_STATUS_TEXT[autosaveStatus]}
                </Text>
                {autosaveStatus === "failed" && (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      // Retrying changes the status, which removes this button. Without somewhere to
                      // go, focus would fall to the body and a keyboard user back to the top of the page.
                      saveStatusRef.current?.focus();
                      autosaveQueueRef.current?.retryNow();
                    }}
                  >
                    Try again
                  </Button>
                )}
              </HStack>
            )}
          </HStack>

          {surveyIsClosed && !submitError?.isClosed && (
            <Alert role="status" status="warning" title={SURVEY_CLOSED_TITLE}>
              {closedWithUnsavedEdits ? SURVEY_CLOSED_UNSAVED_MESSAGE : SURVEY_CLOSED_MESSAGE}
            </Alert>
          )}

          {surveyAlreadySubmitted && (
            <Box
              colorPalette="yellow"
              bg="yellow.subtle"
              border="1px solid"
              borderColor="yellow.emphasized"
              borderRadius="md"
              p={3}
            >
              <Text color="yellow.fg" fontSize="sm" fontWeight="medium">
                This survey has been submitted and cannot be edited.
              </Text>
            </Box>
          )}

          {responseIsSubmitted && survey.allow_response_editing && !surveyIsClosed && (
            <Box
              colorPalette="green"
              bg="green.subtle"
              border="1px solid"
              borderColor="green.emphasized"
              borderRadius="md"
              p={3}
            >
              <Text color="green.fg" fontSize="sm" fontWeight="medium">
                You can edit your response since editing is allowed for this survey.
              </Text>
            </Box>
          )}
        </VStack>

        {/* Shown from Complete until the server confirms or the submit fails. A submit can wait up
            to SAVE_TIMEOUT_MS plus a read-back, and closing the laptop or the tab meanwhile may
            leave it unsent. */}
        {isSubmitting && (
          <Alert
            role="status"
            aria-live="polite"
            status="info"
            icon={<Spinner size="sm" />}
            title="Submitting your survey…"
          >
            Keep this page open and your computer awake until it says your survey is submitted.
          </Alert>
        )}

        {submitError && (
          <Alert
            ref={submitErrorRef}
            tabIndex={-1}
            role="alert"
            status={submitError.isClosed ? "warning" : "error"}
            title={submitError.title}
          >
            {submitError.message}
          </Alert>
        )}

        {/* Survey */}
        <Box w="100%" bg="bg.muted" border="1px solid" borderColor="border" borderRadius="lg" p={8}>
          <SurveyComponent
            surveyJson={survey.json}
            title={survey.title}
            initialData={existingResponse?.response}
            readOnly={isReadOnly || isSubmitting}
            surveyModelRef={surveyModelRef}
            onComplete={handleSurveyComplete}
            onValueChanged={handleValueChanged}
            isPopup={false}
          />
        </Box>
      </VStack>
    </Box>
  );
}
