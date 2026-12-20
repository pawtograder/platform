/**
 * proctor-lookup-student: who tapped this card (or was typed in), what does their photo look like,
 * and which PrairieTest reservations at this center are theirs. Proctor or above.
 *
 * 1. Khoury Admin: card-lookup (card_tap) or student-lookup (manual_nuid / manual_email).
 * 2. PrairieTest: reservations today at this center, by NUID and email.
 * 3. matchReservations: link and classify (eligible now, wrong room, too early, ...).
 *
 * Degrades rather than fails: if PrairieTest is down the Khoury photo is still returned with
 * `prairietest_unavailable`, and a manual lookup with Khoury down still searches PrairieTest with
 * the identifier the proctor typed (`khoury_unavailable`).
 *
 * Each `eligible_now` candidate that PrairieTest has not marked `can_check_in: false` carries a
 * signed `verification_token` (verificationToken.ts) that proctor-check-in requires. It binds the
 * reservation, the room filter, the method, the manual verification reason, the card fingerprint,
 * this proctor, and the student and exam summary written to the audit row. When Khoury is down on
 * a manual lookup, the student summary comes from the matched PrairieTest reservation and the
 * identifier the proctor typed.
 *
 * Guards on who can be looked up:
 *  - A manual lookup must say how the proctor verified identity (`manual_verification_reason`).
 *  - Each proctor is limited per minute (`CBTF_RATE_LIMIT_CARD_PER_MIN`, default 60, for card taps;
 *    `CBTF_RATE_LIMIT_MANUAL_PER_MIN`, default 20, for manual lookups), checked before Khoury or
 *    PrairieTest is called. Over the limit is a 429 with `Retry-After`.
 *  - The photo is returned only when PrairieTest shows a reservation at this center today, or when
 *    PrairieTest is unreachable (the proctor then checks the student in from the PrairieTest
 *    window; the audit row says the photo was shown). With no reservation it is withheld
 *    (`photo_withheld_no_reservation`).
 *  - Every lookup writes a `proctor_check_in_events` row (`lookup_ok` or `lookup_rejected`). These
 *    rows are not broadcast; the desk's Recent Check-Ins list shows check-ins and undos only.
 *
 * The card serial is used for the Khoury call and the fingerprint, then dropped. It is never logged
 * or stored, and nor is the photo. Every response is sent with no-store headers.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { cardFingerprint } from "../_shared/cbtf/cardFingerprint.ts";
import {
  actorSnapshot,
  authorizeAndReadValidated,
  type CheckInEventInsert,
  clip,
  consumeRateLimit,
  insertCheckInEvent,
  nuidToSisUserId,
  RATE_LIMITED_MESSAGE,
  rateLimitFromEnv,
  reportUpstreamFailure,
  serveNoStore
} from "../_shared/cbtf/edge.ts";
import { UpstreamError } from "../_shared/cbtf/http.ts";
import { getKhouryCardProvider } from "../_shared/cbtf/khouryCardProvider.ts";
import {
  centerDayWindow,
  matchReservations,
  normalizeUid,
  normalizeUin,
  type StudentIdentity
} from "../_shared/cbtf/matchReservation.ts";
import { getPrairieTestProvider } from "../_shared/cbtf/prairieTestProvider.ts";
import { type LookupRequest, validateLookupRequest } from "../_shared/cbtf/requests.ts";
import type {
  KhouryCardStudent,
  KhouryLookupResult,
  PrairieTestReservation,
  ReservationCandidate
} from "../_shared/cbtf/types.ts";
import { mintVerificationToken, VerificationTokenConfigError } from "../_shared/cbtf/verificationToken.ts";
import type {
  ProctorLookupStudentResponse,
  ProctorLookupWarningCode,
  ProctorReservationCandidate,
  ProctorStudent
} from "../_shared/FunctionTypes.d.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";

function toProctorStudent(s: KhouryCardStudent): ProctorStudent {
  return {
    nuid: s.nuid,
    email: s.email,
    first_name: s.first_name,
    last_name: s.last_name,
    preferred_name: s.preferred_name,
    display_name: `${s.preferred_name ?? s.first_name} ${s.last_name}`,
    card_status: s.card_status,
    photo_data_url: s.photo ? `data:${s.photo.content_type};base64,${s.photo.base64}` : null,
    photo_rejected: s.photo_rejected
  };
}

/**
 * Who the audit row names. Khoury Admin when it answered; otherwise (Khoury down on a manual lookup)
 * the matched PrairieTest reservation, then the NUID or email the proctor typed.
 */
function auditStudent(
  student: KhouryCardStudent | null,
  reservation: PrairieTestReservation | null,
  typed: StudentIdentity | null
): { sis_user_id: number | null; uid: string | null; display_name: string | null } {
  if (student) {
    return {
      sis_user_id: nuidToSisUserId(student.nuid),
      uid: clip(normalizeUid(student.email), 320),
      display_name: clip(toProctorStudent(student).display_name, 300)
    };
  }
  return {
    sis_user_id: nuidToSisUserId(normalizeUin(reservation?.user_uin) ?? normalizeUin(typed?.nuid)),
    uid: clip(normalizeUid(reservation?.user_uid) ?? normalizeUid(typed?.email), 320),
    display_name: clip(reservation?.user_name, 300)
  };
}

type LookupAudit = Pick<CheckInEventInsert, "action" | "outcome" | "outcome_code">;

/** How a finished lookup is recorded. `lookup_ok` means the desk was shown a student to act on. */
function lookupAudit(r: {
  khouryStatus: ProctorLookupStudentResponse["khoury_status"];
  student: KhouryCardStudent | null;
  prairietestStatus: ProctorLookupStudentResponse["prairietest_status"];
  candidateCount: number;
  identityMismatch: boolean;
  photoShown: boolean;
}): LookupAudit {
  const rejected = (outcome_code: string): LookupAudit => ({
    action: "lookup_rejected",
    outcome: "rejected",
    outcome_code
  });
  if (r.identityMismatch) return rejected("identity_mismatch");
  if (r.candidateCount > 0) {
    return {
      action: "lookup_ok",
      outcome: "success",
      outcome_code: r.khouryStatus === "unavailable" ? "khoury_unavailable" : null
    };
  }
  if (r.prairietestStatus === "unavailable") {
    if (r.student) {
      return {
        action: "lookup_ok",
        outcome: "success",
        outcome_code: r.photoShown ? "prairietest_unavailable_photo_shown" : "prairietest_unavailable"
      };
    }
    return { action: "lookup_rejected", outcome: "error", outcome_code: "prairietest_unavailable" };
  }
  if (r.khouryStatus === "unavailable" && !r.student && r.prairietestStatus === "skipped") {
    return { action: "lookup_rejected", outcome: "error", outcome_code: "khoury_unavailable" };
  }
  if (r.khouryStatus !== "found" && r.khouryStatus !== "unavailable") return rejected(r.khouryStatus);
  return rejected("no_reservation");
}

function manualReasonOf(body: LookupRequest) {
  return body.method === "card_tap" ? null : body.manual_verification_reason;
}

function providers(adminSupabase: Parameters<typeof getPrairieTestProvider>[0]) {
  try {
    return { khoury: getKhouryCardProvider(), prairieTest: getPrairieTestProvider(adminSupabase) };
  } catch (e) {
    // A deployment problem, not the caller's: report it, and tell the desk plainly.
    Sentry.captureException(e);
    throw new UserVisibleError("The check-in desk is not configured on this server. Contact a platform admin.", 503);
  }
}

async function handleRequest(req: Request, scope: Sentry.Scope): Promise<ProctorLookupStudentResponse> {
  const { center, adminSupabase, actor, body } = await authorizeAndReadValidated(
    req,
    validateLookupRequest,
    "proctor",
    scope
  );
  scope.setTag("lookup_method", body.method);
  const card_fingerprint = body.method === "card_tap" ? await cardFingerprint(body.card_serial) : null;
  const manual_verification_reason = manualReasonOf(body);
  const typedIdentity: StudentIdentity | null =
    body.method === "manual_nuid" ? { nuid: body.nuid } : body.method === "manual_email" ? { email: body.email } : null;

  // Every lookup is audited, whatever comes of it. Never the serial, never the photo.
  const audit = (
    result: LookupAudit,
    student: { sis_user_id: number | null; uid: string | null; display_name: string | null }
  ) =>
    insertCheckInEvent(
      adminSupabase,
      {
        testing_center_id: center.id,
        ...actorSnapshot(actor),
        ...result,
        method: body.method,
        card_fingerprint,
        manual_verification_reason,
        student_sis_user_id: student.sis_user_id,
        student_uid: student.uid,
        student_display_name: student.display_name
      },
      scope
    );

  // 0. Rate limit, before anything is sent to Khoury or PrairieTest.
  const limit =
    body.method === "card_tap"
      ? rateLimitFromEnv("CBTF_RATE_LIMIT_CARD_PER_MIN", 60)
      : rateLimitFromEnv("CBTF_RATE_LIMIT_MANUAL_PER_MIN", 20);
  const endpoint = body.method === "card_tap" ? "proctor_lookup_card" : "proctor_lookup_manual";
  if (!(await consumeRateLimit(adminSupabase, actor.user_id, endpoint, limit, scope))) {
    await audit(
      { action: "lookup_rejected", outcome: "rejected", outcome_code: "rate_limited" },
      auditStudent(null, null, typedIdentity)
    );
    throw new UserVisibleError(RATE_LIMITED_MESSAGE, 429);
  }

  let auditWriteFailed = false;
  try {
    return await lookup();
  } catch (e) {
    // An unexpected failure (a deployment problem, a bug) is still recorded as a lookup attempt,
    // unless the audit write itself is what failed.
    if (!auditWriteFailed) {
      await audit(
        { action: "lookup_rejected", outcome: "error", outcome_code: "lookup_failed" },
        auditStudent(null, null, typedIdentity)
      );
    }
    throw e;
  }

  async function lookup(): Promise<ProctorLookupStudentResponse> {
    const { khoury, prairieTest } = providers(adminSupabase);
    const now = new Date();
    const warnings: ProctorLookupStudentResponse["warnings"] = [];
    const warn = (code: ProctorLookupWarningCode, message: string) => warnings.push({ code, message });

    // 1. Khoury Admin.
    let khouryStatus: ProctorLookupStudentResponse["khoury_status"];
    let student: KhouryCardStudent | null = null;
    try {
      const result: KhouryLookupResult =
        body.method === "card_tap"
          ? await khoury.lookupByCardSerial(body.card_serial)
          : await khoury.lookupByStudent(body.method === "manual_nuid" ? { nuid: body.nuid } : { email: body.email });
      if (result.ok) {
        khouryStatus = "found";
        student = result.student;
      } else {
        khouryStatus = result.code;
      }
    } catch (e) {
      if (!(e instanceof UpstreamError)) throw e;
      khouryStatus = "unavailable";
      reportUpstreamFailure(scope, e, "khoury_lookup");
      warn(
        "khoury_unavailable",
        body.method === "card_tap"
          ? "Khoury Admin is unreachable. Use Manual Lookup and check a physical photo ID."
          : "Khoury Admin is unreachable, so no photo is available. Check a physical photo ID."
      );
    }
    if (student) {
      if (student.card_status !== null && student.card_status !== "active" && body.method === "card_tap") {
        warn("card_not_active", `This card is reported ${student.card_status}. Check a physical photo ID.`);
      }
      if (student.photo_rejected) {
        warn("photo_rejected", "Khoury Admin sent a photo that could not be displayed. Check a physical photo ID.");
      } else if (!student.photo) {
        warn("photo_missing", "No photo on file. Check a physical photo ID.");
      }
    }

    // 2. PrairieTest. Without Khoury, a manual lookup still has the identifier the proctor typed.
    const identity: StudentIdentity | null = student ? { nuid: student.nuid, email: student.email } : typedIdentity;

    let prairietestStatus: ProctorLookupStudentResponse["prairietest_status"] = "skipped";
    let reservations: PrairieTestReservation[] = [];
    if (identity) {
      try {
        reservations = await prairieTest.lookupReservations(center, {
          uin: identity.nuid ?? null,
          uid: identity.email ?? null,
          ...centerDayWindow(now, center.time_zone)
        });
        prairietestStatus = "ok";
      } catch (e) {
        if (!(e instanceof UpstreamError)) throw e;
        prairietestStatus = "unavailable";
        reportUpstreamFailure(scope, e, "prairietest_lookup");
        warn(
          "prairietest_unavailable",
          "PrairieTest is unreachable. Verify the photo here, then check the student in from the PrairieTest window."
        );
      }
    }

    // 3. Match and classify.
    const match = matchReservations(reservations, identity ?? {}, {
      now,
      check_in_lead_minutes: center.check_in_lead_minutes,
      allow_late_check_in: center.allow_late_check_in,
      location_id: body.location_id ?? null
    });
    if (prairietestStatus === "ok" && match.candidates.length === 0) {
      warn("no_reservation", "No PrairieTest reservation today at this center for this student.");
    }
    if (match.identity_mismatch) {
      warn(
        "identity_mismatch",
        "The Khoury Admin NUID or email conflicts with the PrairieTest reservation. Do not check in; resolve it in PrairieTest."
      );
    }

    // 4. A signed verification token for each candidate the desk may check in now.
    const locationId = body.location_id ?? null;
    let candidates: ProctorReservationCandidate[];
    try {
      candidates = await Promise.all(
        match.candidates.map(async (c: ReservationCandidate): Promise<ProctorReservationCandidate> => {
          // Only a reservation the desk may check in now, and that PrairieTest has not refused.
          if (c.classification !== "eligible_now" || c.reservation.can_check_in === false) {
            return { ...c, verification_token: null };
          }
          const r = c.reservation;
          const s = auditStudent(student, r, identity);
          const verification_token = await mintVerificationToken(
            {
              testing_center_id: center.id,
              actor_user_id: actor.user_id,
              prairietest_reservation_id: r.id,
              prairietest_session_id: clip(r.session_id, 128),
              prairietest_exam_uuid: clip(r.exam_uuid, 128),
              location_id: locationId,
              method: body.method,
              card_fingerprint,
              manual_verification_reason,
              student_sis_user_id: s.sis_user_id,
              student_uid: s.uid,
              student_display_name: s.display_name,
              course_short_name: clip(r.course_short_name, 200),
              exam_name: clip(r.exam_name, 300),
              location_name: clip(r.location_name, 200),
              is_paper_exam: r.is_paper_exam
            },
            { now }
          );
          return { ...c, verification_token };
        })
      );
    } catch (e) {
      if (!(e instanceof VerificationTokenConfigError)) throw e;
      Sentry.captureException(e, scope);
      throw new UserVisibleError("The check-in desk is not configured on this server. Contact a platform admin.", 503);
    }

    // 5. The photo only for a student with a reservation here today, or when PrairieTest cannot say.
    const photoAllowed = (prairietestStatus === "ok" && candidates.length > 0) || prairietestStatus === "unavailable";
    const proctorStudent = student ? toProctorStudent(student) : null;
    const photo_withheld_no_reservation =
      prairietestStatus === "ok" && candidates.length === 0 && proctorStudent?.photo_data_url != null;
    if (proctorStudent && !photoAllowed) proctorStudent.photo_data_url = null;

    const auditEventId = await audit(
      lookupAudit({
        khouryStatus,
        student,
        prairietestStatus,
        candidateCount: candidates.length,
        identityMismatch: match.identity_mismatch,
        photoShown: proctorStudent?.photo_data_url != null
      }),
      auditStudent(student, candidates[0]?.reservation ?? null, identity)
    );
    if (auditEventId === null) {
      auditWriteFailed = true;
      throw new UserVisibleError(
        "Audit storage is temporarily unavailable; student details cannot be released without an audit record.",
        503
      );
    }

    return {
      testing_center_id: center.id,
      method: body.method,
      looked_up_at: now.toISOString(),
      location_id: body.location_id ?? null,
      card_fingerprint,
      khoury_status: khouryStatus,
      khoury_unavailable: khouryStatus === "unavailable",
      student: proctorStudent,
      prairietest_status: prairietestStatus,
      prairietest_unavailable: prairietestStatus === "unavailable",
      candidates,
      photo_withheld_no_reservation,
      recommended_reservation_id: match.recommended_reservation_id,
      identity_mismatch: match.identity_mismatch,
      warnings
    };
  }
}

Deno.serve((req: Request) => serveNoStore(req, handleRequest));
