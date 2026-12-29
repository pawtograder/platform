/**
 * proctor-check-in: check a verified student in to their PrairieTest reservation. Proctor or above.
 *
 * 0. Verify the `verification_token` from proctor-lookup-student: signed by this server, unexpired,
 *    and minted for this center, this proctor, this reservation, this method, this room filter and
 *    (for a manual check-in) this verification reason.
 *    Anything else is refused (400 malformed/missing, 403 otherwise) before PrairieTest is called,
 *    so the lookup's eligibility checks cannot be skipped.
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
  actorSnapshot,
  broadcastCheckInEvent,
  authorizeAndReadValidated,
  type CheckInEventInsert,
  insertCheckInEvent,
  reportUpstreamFailure,
  serveNoStore,
  upstreamOutcomeCode
} from "../_shared/cbtf/edge.ts";
import { UpstreamError } from "../_shared/cbtf/http.ts";
import { getPrairieTestProvider } from "../_shared/cbtf/prairieTestProvider.ts";
import { validateCheckInRequest } from "../_shared/cbtf/requests.ts";
import type { PrairieTestCheckInResult } from "../_shared/cbtf/types.ts";
import {
  type VerificationFailure,
  VerificationTokenConfigError,
  verifyVerificationToken
} from "../_shared/cbtf/verificationToken.ts";
import type { ProctorCheckInResponse } from "../_shared/FunctionTypes.d.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";

const VERIFICATION_REFUSALS: Record<VerificationFailure, string> = {
  malformed: "The verification is invalid. Look the student up again.",
  bad_signature: "The verification is invalid. Look the student up again.",
  expired: "The verification has expired. Look the student up again.",
  wrong_center: "This verification is for another testing center. Look the student up again.",
  wrong_actor: "This verification was made by another proctor. Look the student up again.",
  wrong_reservation: "This verification is for another reservation. Look the student up again.",
  wrong_method: "This verification was made with another method. Look the student up again.",
  wrong_location: "The room changed since the lookup. Look the student up again for the selected room.",
  wrong_verification_reason:
    "The identity check changed since the lookup. Look the student up again with the ID you checked."
};

async function handleRequest(req: Request, scope: Sentry.Scope): Promise<ProctorCheckInResponse> {
  const { center, adminSupabase, actor, body } = await authorizeAndReadValidated(
    req,
    validateCheckInRequest,
    "proctor",
    scope
  );
  scope.setTag("check_in_method", body.method);

  let verification;
  try {
    verification = await verifyVerificationToken(body.verification_token, {
      testing_center_id: center.id,
      actor_user_id: actor.user_id,
      prairietest_reservation_id: body.reservation_id,
      method: body.method,
      location_id: body.location_id ?? null,
      manual_verification_reason: body.manual_verification_reason ?? null
    });
  } catch (e) {
    if (!(e instanceof VerificationTokenConfigError)) throw e;
    Sentry.captureException(e, scope);
    throw new UserVisibleError("The check-in desk is not configured on this server. Contact a platform admin.", 503);
  }
  if (!verification.ok) {
    scope.setTag("verification_failure", verification.reason);
    throw new UserVisibleError(
      VERIFICATION_REFUSALS[verification.reason],
      verification.reason === "malformed" ? 400 : 403
    );
  }
  const claims = verification.claims;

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
    ...actorSnapshot(actor),
    action: "check_in",
    method: claims.method,
    card_fingerprint: claims.method === "card_tap" ? claims.card_fingerprint : null,
    prairietest_reservation_id: claims.prairietest_reservation_id,
    prairietest_session_id: returned?.session_id ?? claims.prairietest_session_id,
    prairietest_exam_uuid: claims.prairietest_exam_uuid,
    course_short_name: claims.course_short_name,
    exam_name: claims.exam_name,
    location_name: claims.location_name,
    student_sis_user_id: claims.student_sis_user_id,
    student_uid: claims.student_uid,
    student_display_name: claims.student_display_name,
    manual_verification_reason: claims.manual_verification_reason,
    proctor_note: body.proctor_note ?? null,
    assigned_seat: returned?.seat ?? null,
    is_paper_exam: returned?.is_paper_exam ?? claims.is_paper_exam,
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
