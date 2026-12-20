/**
 * proctor-undo-check-in: undo a check-in before the student starts the exam. Proctor or above.
 *
 * Calls PrairieTest undo-check-in (`Idempotency-Key: <pt center>:<reservation>:undo:<uuid>`), writes
 * an `undo_check_in` row to `proctor_check_in_events` (the reason goes in `proctor_note`), and on
 * success broadcasts a non-PII delta on `cbtf-center:<id>`.
 *
 * The undo row copies the method and the student/exam summary from the reservation's latest
 * successful Pawtograder check-in, so the audit log reads the same for both rows.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  broadcastCheckInEvent,
  type CheckInEventInsert,
  insertCheckInEvent,
  readValidated,
  reportUpstreamFailure,
  serveNoStore,
  upstreamOutcomeCode
} from "../_shared/cbtf/edge.ts";
import { UpstreamError } from "../_shared/cbtf/http.ts";
import { getPrairieTestProvider } from "../_shared/cbtf/prairieTestProvider.ts";
import { validateUndoCheckInRequest } from "../_shared/cbtf/requests.ts";
import type { PrairieTestUndoCheckInResult } from "../_shared/cbtf/types.ts";
import type { ProctorUndoCheckInResponse } from "../_shared/FunctionTypes.d.ts";
import {
  assertRoleLookupSucceeded,
  assertUserIsTestingCenterStaff,
  UserVisibleError
} from "../_shared/HandlerUtils.ts";

async function handleRequest(req: Request, scope: Sentry.Scope): Promise<ProctorUndoCheckInResponse> {
  const body = await readValidated(req, validateUndoCheckInRequest);
  const { center, adminSupabase, actor } = await assertUserIsTestingCenterStaff(
    body.testing_center_id,
    "proctor",
    req.headers.get("Authorization"),
    scope
  );

  let prairieTest;
  try {
    prairieTest = getPrairieTestProvider(adminSupabase);
  } catch (e) {
    Sentry.captureException(e);
    throw new UserVisibleError("The check-in desk is not configured on this server. Contact a platform admin.", 503);
  }

  const { data: prior, error: priorError } = await adminSupabase
    .from("proctor_check_in_events")
    .select(
      "method, card_fingerprint, prairietest_session_id, prairietest_exam_uuid, course_short_name, exam_name, location_name, student_sis_user_id, student_uid, student_display_name, is_paper_exam"
    )
    .eq("testing_center_id", center.id)
    .eq("prairietest_reservation_id", body.reservation_id)
    .eq("action", "check_in")
    .eq("outcome", "success")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  assertRoleLookupSucceeded(priorError, "Check-in history lookup");

  let result: PrairieTestUndoCheckInResult | null = null;
  let failure: UpstreamError | null = null;
  try {
    result = await prairieTest.undoCheckIn(center, {
      reservation_id: body.reservation_id,
      idempotency_key: `${center.prairietest_center_id}:${body.reservation_id}:undo:${body.client_request_id}`,
      actor_uid: actor.email,
      actor_name: actor.name,
      reason: body.reason
    });
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    failure = e;
    reportUpstreamFailure(scope, e, "prairietest_undo_check_in");
  }

  const returned = result?.reservation ?? null;
  const outcome: ProctorUndoCheckInResponse["outcome"] = result ? (result.ok ? "success" : "rejected") : "error";
  const outcomeCode = result ? (result.ok ? null : result.error_code) : upstreamOutcomeCode(failure!);

  const row: CheckInEventInsert = {
    testing_center_id: center.id,
    actor_user_id: actor.user_id,
    action: "undo_check_in",
    // The column is NOT NULL. A check-in made in the PrairieTest window has no Pawtograder row to
    // copy from; card_tap is recorded for it, and the missing student summary shows it was external.
    method: prior?.method ?? "card_tap",
    card_fingerprint: prior?.card_fingerprint ?? null,
    prairietest_reservation_id: body.reservation_id,
    prairietest_session_id: prior?.prairietest_session_id ?? null,
    prairietest_exam_uuid: prior?.prairietest_exam_uuid ?? null,
    course_short_name: prior?.course_short_name ?? null,
    exam_name: prior?.exam_name ?? null,
    location_name: prior?.location_name ?? null,
    student_sis_user_id: prior?.student_sis_user_id ?? null,
    student_uid: prior?.student_uid ?? null,
    student_display_name: prior?.student_display_name ?? null,
    proctor_note: body.reason,
    assigned_seat: returned?.seat ?? null,
    is_paper_exam: prior?.is_paper_exam ?? null,
    outcome,
    outcome_code: outcomeCode
  };
  const event = await insertCheckInEvent(adminSupabase, row, scope);

  if (result?.ok && event) {
    await broadcastCheckInEvent(
      adminSupabase,
      center.id,
      {
        type: "check_in_event",
        event_id: event.id,
        action: "undo_check_in",
        prairietest_reservation_id: body.reservation_id,
        assigned_seat: returned?.seat ?? null,
        created_at: event.created_at
      },
      scope
    );
  }

  return {
    outcome,
    event_id: event?.id ?? null,
    audit_logged: event !== null,
    error_code: outcomeCode,
    message: result && !result.ok ? result.message : failure ? failure.message : null,
    reservation: returned,
    warnings: result?.ok ? result.warnings : [],
    prairietest_unavailable: failure !== null
  };
}

Deno.serve((req: Request) => serveNoStore(req, handleRequest));
