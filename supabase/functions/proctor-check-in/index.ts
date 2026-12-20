/**
 * proctor-check-in: check a verified student in to their PrairieTest reservation. Proctor or above.
 *
 * 1. PrairieTest check-in, with `Idempotency-Key: <pt center>:<reservation>:<client_request_id>` so a
 *    retried confirm does not assign a second seat.
 * 2. One `proctor_check_in_events` row, whatever happened: `success`, `rejected` (PrairieTest said
 *    no, e.g. 409 already_checked_in), or `error` (PrairieTest unreachable). Fields PrairieTest
 *    returns win over the display metadata the desk sent from its lookup. No photo, no card serial.
 * 3. On success, a non-PII delta on `cbtf-center:<id>` so sibling desks refresh Recent Check-Ins.
 *
 * Refusals and outages are answered with 200 and an `outcome`, so the desk can show the seat of an
 * existing check-in or tell the proctor to use the PrairieTest window.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  broadcastCheckInEvent,
  clip,
  type CheckInEventInsert,
  insertCheckInEvent,
  nuidToSisUserId,
  readValidated,
  reportUpstreamFailure,
  serveNoStore,
  upstreamOutcomeCode
} from "../_shared/cbtf/edge.ts";
import { UpstreamError } from "../_shared/cbtf/http.ts";
import { getPrairieTestProvider } from "../_shared/cbtf/prairieTestProvider.ts";
import { validateCheckInRequest } from "../_shared/cbtf/requests.ts";
import type { PrairieTestCheckInResult } from "../_shared/cbtf/types.ts";
import type { ProctorCheckInResponse } from "../_shared/FunctionTypes.d.ts";
import { assertUserIsTestingCenterStaff, UserVisibleError } from "../_shared/HandlerUtils.ts";

async function handleRequest(req: Request, scope: Sentry.Scope): Promise<ProctorCheckInResponse> {
  const body = await readValidated(req, validateCheckInRequest);
  const { center, adminSupabase, actor } = await assertUserIsTestingCenterStaff(
    body.testing_center_id,
    "proctor",
    req.headers.get("Authorization"),
    scope
  );
  scope.setTag("check_in_method", body.method);

  let prairieTest;
  try {
    prairieTest = getPrairieTestProvider(adminSupabase);
  } catch (e) {
    Sentry.captureException(e);
    throw new UserVisibleError("The check-in desk is not configured on this server. Contact a platform admin.", 503);
  }

  let result: PrairieTestCheckInResult | null = null;
  let failure: UpstreamError | null = null;
  try {
    result = await prairieTest.checkIn(center, {
      reservation_id: body.reservation_id,
      idempotency_key: `${center.prairietest_center_id}:${body.reservation_id}:${body.client_request_id}`,
      actor_uid: actor.email,
      actor_name: actor.name,
      verification_method: body.method
    });
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    failure = e;
    reportUpstreamFailure(scope, e, "prairietest_check_in");
  }

  const meta = body.reservation ?? {};
  const returned = result?.reservation ?? null;
  const outcome: ProctorCheckInResponse["outcome"] = result ? (result.ok ? "success" : "rejected") : "error";
  const outcomeCode = result
    ? result.ok
      ? result.already_checked_in
        ? "already_checked_in"
        : null
      : result.error_code
    : upstreamOutcomeCode(failure!);

  const row: CheckInEventInsert = {
    testing_center_id: center.id,
    actor_user_id: actor.user_id,
    action: "check_in",
    method: body.method,
    card_fingerprint: body.method === "card_tap" ? (body.card_fingerprint ?? null) : null,
    prairietest_reservation_id: body.reservation_id,
    prairietest_session_id: returned?.session_id ?? meta.session_id ?? null,
    prairietest_exam_uuid: meta.exam_uuid ?? null,
    course_short_name: clip(meta.course_short_name, 200),
    exam_name: clip(meta.exam_name, 300),
    location_name: clip(meta.location_name, 200),
    student_sis_user_id: nuidToSisUserId(body.student?.nuid),
    student_uid: body.student?.email ?? null,
    student_display_name: clip(body.student?.display_name, 300),
    manual_verification_reason: body.manual_verification_reason ?? null,
    proctor_note: body.proctor_note ?? null,
    assigned_seat: returned?.seat ?? null,
    is_paper_exam: returned?.is_paper_exam ?? meta.is_paper_exam ?? null,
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
        action: "check_in",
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
    already_checked_in: result
      ? result.ok
        ? result.already_checked_in
        : result.error_code === "already_checked_in"
      : false,
    reservation: returned,
    warnings: result?.ok ? result.warnings : [],
    prairietest_unavailable: failure !== null
  };
}

Deno.serve((req: Request) => serveNoStore(req, handleRequest));
