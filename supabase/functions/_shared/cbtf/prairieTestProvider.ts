/**
 * PrairieTest reservation lookup, check-in, and undo check-in (api-contracts.md Part 2).
 *
 * Selected by `PRAIRIETEST_PROVIDER`, which fails closed when unset (outside an E2E deployment; see
 * `resolveCbtfProviderKind`):
 *   "http" -> HttpPrairieTestProvider: base URL `PRAIRIETEST_API_BASE_URL` (else the center's
 *             `prairietest_base_url`), token `PRAIRIETEST_API_TOKEN_<prairietest_token_key>` when the
 *             center names a key (else `PRAIRIETEST_API_TOKEN`), sent as `Private-Token`.
 *   "fake" -> FakePrairieTestProvider: fixture reservations for the FakeKhouryCardProvider students,
 *             with check-in state read back from `proctor_check_in_events`.
 *
 * Every base URL (the override and each center's) must name a host on the PrairieTest allowlist
 * (`us.prairietest.com`, `ca.prairietest.com`, plus `PRAIRIETEST_ALLOWED_HOSTS`; loopback only with
 * `E2E_ENABLE=true`), checked before a request carries the token or a student identifier.
 *
 * An outage, timeout, or credential failure is thrown as `UpstreamError`. A refusal PrairieTest
 * answers with (404/409/422) is returned as `{ ok: false }`.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "../SupabaseTypes.d.ts";
import {
  type FetchFn,
  PRAIRIETEST_MAX_RESPONSE_BYTES,
  prairieTestAllowedHosts,
  UpstreamError,
  type UpstreamResponse,
  upstreamFetch,
  validateUpstreamBaseUrl
} from "./http.ts";
import { normalizeUid, normalizeUin } from "./matchReservation.ts";
import { resolveCbtfProviderKind } from "./providerKind.ts";
import {
  isObject,
  optString,
  parseCheckInReservation,
  parseErrorCode,
  parsePrairieTestLookupResponse,
  parseUndoReservation,
  parseWarnings
} from "./parse.ts";
import type {
  CheckInVerificationMethod,
  PrairieTestCheckInReservation,
  PrairieTestCheckInResult,
  PrairieTestReservation,
  PrairieTestReservationStatus,
  PrairieTestUndoCheckInResult,
  PrairieTestUndoReservation,
  TestingCenterConfig
} from "./types.ts";

export type PrairieTestCenter = Pick<
  TestingCenterConfig,
  "id" | "prairietest_center_id" | "prairietest_base_url" | "prairietest_token_key"
>;

export type ReservationLookupQuery = { uin?: string | null; uid?: string | null; from: string; to: string };

export type CheckInParams = {
  reservation_id: string;
  idempotency_key: string;
  actor_uid: string;
  actor_name: string;
  verification_method: CheckInVerificationMethod;
};

export type UndoCheckInParams = {
  reservation_id: string;
  idempotency_key: string;
  actor_uid: string;
  actor_name: string;
  reason: string;
};

export interface PrairieTestProvider {
  lookupReservations(center: PrairieTestCenter, query: ReservationLookupQuery): Promise<PrairieTestReservation[]>;
  checkIn(center: PrairieTestCenter, params: CheckInParams): Promise<PrairieTestCheckInResult>;
  undoCheckIn(center: PrairieTestCenter, params: UndoCheckInParams): Promise<PrairieTestUndoCheckInResult>;
}

/** HTTP statuses PrairieTest uses to refuse a write; they become `{ ok: false }`. */
const REJECTION_STATUSES = new Set([400, 404, 409, 422]);

function defaultErrorCode(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request";
    case 404:
      return "reservation_not_found";
    case 409:
      return "conflict";
    default:
      return "unprocessable";
  }
}

function rejectionMessage(body: unknown): string | null {
  if (!isObject(body)) return null;
  return optString(body.message, 500) ?? optString(body.error, 500);
}

/** Turn a write response into a result, or throw for anything that is not an answer. */
function interpretWrite<R>(
  res: UpstreamResponse,
  parseReservation: (v: unknown, defaultStatus: PrairieTestReservationStatus) => R,
  successStatus: PrairieTestReservationStatus
):
  | { ok: true; body: Record<string, unknown>; reservation: R }
  | {
      ok: false;
      http_status: number;
      error_code: string;
      message: string | null;
      reservation: R | null;
    } {
  if (res.status >= 200 && res.status < 300) {
    const body = isObject(res.body) ? res.body : {};
    return { ok: true, body, reservation: parseReservation(body.reservation, successStatus) };
  }
  if (res.status === 429) throw new UpstreamError("prairietest", "rate_limited", res.status);
  if (!REJECTION_STATUSES.has(res.status)) throw new UpstreamError("prairietest", "bad_response", res.status);
  const error_code = parseErrorCode(res.body) ?? defaultErrorCode(res.status);
  const reservationBody = isObject(res.body) && isObject(res.body.reservation) ? res.body.reservation : null;
  return {
    ok: false,
    http_status: res.status,
    error_code,
    message: rejectionMessage(res.body),
    reservation: reservationBody
      ? parseReservation(reservationBody, error_code === "already_checked_in" ? "checked_in" : "unknown")
      : null
  };
}

export type HttpPrairieTestProviderOptions = {
  /** Overrides each center's `prairietest_base_url` (`PRAIRIETEST_API_BASE_URL`). */
  baseUrlOverride?: string | null;
  /** Reads a secret by name; defaults to `Deno.env.get`. */
  getSecret?: (name: string) => string | undefined;
  lookupTimeoutMs?: number;
  writeTimeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  fetchFn?: FetchFn;
  /** Allow `http://localhost` / `http://127.0.0.1`. Defaults to `E2E_ENABLE === "true"`. */
  allowLoopbackHttp?: boolean;
  /** Hosts a base URL may name. Defaults to `prairieTestAllowedHosts()` (read once, here). */
  allowedHosts?: ReadonlySet<string>;
  /** Cap on a 2xx response body. Defaults to `PRAIRIETEST_MAX_RESPONSE_BYTES`. */
  maxResponseBytes?: number;
};

export class HttpPrairieTestProvider implements PrairieTestProvider {
  private readonly baseUrlOverride: string | null;
  private readonly getSecret: (name: string) => string | undefined;
  private readonly lookupTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly fetchFn: FetchFn;
  private readonly allowLoopbackHttp: boolean | undefined;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly maxResponseBytes: number;

  /** Throws a `config` `UpstreamError` for an invalid or unlisted `baseUrlOverride`. */
  constructor(opts: HttpPrairieTestProviderOptions = {}) {
    this.allowLoopbackHttp = opts.allowLoopbackHttp;
    this.allowedHosts = opts.allowedHosts ?? prairieTestAllowedHosts();
    this.maxResponseBytes = opts.maxResponseBytes ?? PRAIRIETEST_MAX_RESPONSE_BYTES;
    this.baseUrlOverride = opts.baseUrlOverride
      ? validateUpstreamBaseUrl("prairietest", opts.baseUrlOverride, this.urlOptions())
      : null;
    this.getSecret = opts.getSecret ?? ((name) => Deno.env.get(name));
    this.lookupTimeoutMs = opts.lookupTimeoutMs ?? 5000;
    this.writeTimeoutMs = opts.writeTimeoutMs ?? 6000;
    this.retries = opts.retries ?? 1;
    this.retryDelayMs = opts.retryDelayMs ?? 200;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  /**
   * The center's token. A center that names a key must have that secret: falling back to the
   * default token could act on another center's PrairieTest binding.
   */
  private token(center: PrairieTestCenter): string {
    const name = center.prairietest_token_key
      ? `PRAIRIETEST_API_TOKEN_${center.prairietest_token_key}`
      : "PRAIRIETEST_API_TOKEN";
    const token = this.getSecret(name);
    if (!token) throw new UpstreamError("prairietest", "config");
    return token;
  }

  private urlOptions() {
    return this.allowLoopbackHttp === undefined
      ? { allowedHosts: this.allowedHosts }
      : { allowLoopbackHttp: this.allowLoopbackHttp, allowedHosts: this.allowedHosts };
  }

  /** Validated on every request: a center's base URL is data, and a bad one must fail closed. */
  private centerUrl(center: PrairieTestCenter): string {
    const base =
      this.baseUrlOverride ?? validateUpstreamBaseUrl("prairietest", center.prairietest_base_url, this.urlOptions());
    return `${base}/pt/api/v1/centers/${encodeURIComponent(center.prairietest_center_id)}`;
  }

  async lookupReservations(
    center: PrairieTestCenter,
    query: ReservationLookupQuery
  ): Promise<PrairieTestReservation[]> {
    const uin = normalizeUin(query.uin);
    const uid = normalizeUid(query.uid);
    if (!uin && !uid) return [];
    const params = new URLSearchParams();
    if (uin) params.set("uin", uin);
    if (uid) params.set("uid", uid);
    params.set("from", query.from);
    params.set("to", query.to);
    const res = await upstreamFetch({
      service: "prairietest",
      url: `${this.centerUrl(center)}/reservations/lookup?${params.toString()}`,
      init: { method: "GET", headers: { "Private-Token": this.token(center), Accept: "application/json" } },
      timeoutMs: this.lookupTimeoutMs,
      retries: this.retries,
      retryDelayMs: this.retryDelayMs,
      fetchFn: this.fetchFn,
      maxResponseBytes: this.maxResponseBytes
    });
    if (res.status === 429) throw new UpstreamError("prairietest", "rate_limited", res.status);
    if (res.status !== 200) throw new UpstreamError("prairietest", "bad_response", res.status);
    const reservations = parsePrairieTestLookupResponse(res.body);
    if (!reservations) throw new UpstreamError("prairietest", "bad_response", res.status);
    return reservations;
  }

  private write(center: PrairieTestCenter, reservationId: string, action: string, key: string, body: unknown) {
    return upstreamFetch({
      service: "prairietest",
      url: `${this.centerUrl(center)}/reservations/${encodeURIComponent(reservationId)}/${action}`,
      init: {
        method: "POST",
        headers: {
          "Private-Token": this.token(center),
          "Idempotency-Key": key,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify(body)
      },
      timeoutMs: this.writeTimeoutMs,
      // Safe to retry: PrairieTest dedupes on the Idempotency-Key.
      retries: this.retries,
      retryDelayMs: this.retryDelayMs,
      fetchFn: this.fetchFn,
      maxResponseBytes: this.maxResponseBytes
    });
  }

  async checkIn(center: PrairieTestCenter, params: CheckInParams): Promise<PrairieTestCheckInResult> {
    const res = await this.write(center, params.reservation_id, "check-in", params.idempotency_key, {
      actor_uid: params.actor_uid,
      actor_name: params.actor_name,
      verification_method: params.verification_method
    });
    const r = interpretWrite<PrairieTestCheckInReservation>(
      res,
      (v, status) => parseCheckInReservation(v, params.reservation_id, status),
      "checked_in"
    );
    if (!r.ok) return r;
    return {
      ok: true,
      already_checked_in: r.body.already_checked_in === true,
      reservation: r.reservation,
      warnings: parseWarnings(r.body.warnings)
    };
  }

  async undoCheckIn(center: PrairieTestCenter, params: UndoCheckInParams): Promise<PrairieTestUndoCheckInResult> {
    const res = await this.write(center, params.reservation_id, "undo-check-in", params.idempotency_key, {
      actor_uid: params.actor_uid,
      actor_name: params.actor_name,
      reason: params.reason
    });
    const r = interpretWrite<PrairieTestUndoReservation>(
      res,
      (v, status) => parseUndoReservation(v, params.reservation_id, status),
      "upcoming"
    );
    if (!r.ok) return r;
    return { ok: true, reservation: r.reservation, warnings: parseWarnings(r.body.warnings) };
  }
}

// --- fake ----------------------------------------------------------------------------------------

/** The latest successful check-in or undo for a reservation, as recorded in `proctor_check_in_events`. */
export type FakeCheckInState = {
  action: "check_in" | "undo_check_in";
  assigned_seat: string | null;
  created_at: string;
} | null;

export type FakeCheckInStateSource = (testingCenterId: number, reservationId: string) => Promise<FakeCheckInState>;

type FakeFixture = {
  id: string;
  uin: string;
  uid: string;
  name: string;
  /** Minutes from now. */
  startOffset: number;
  durationMinutes: number;
  location: "loc_wvh_102" | "loc_wvh_108";
  seat: string;
  /** Reservation fields beyond the required ones. */
  extra?: Record<string, unknown>;
  /** The check-in reply carries only `{ reservation: { id, status } }`. */
  minimalCheckIn?: boolean;
  checkInWarnings?: unknown[];
  /** Every call for this student fails as an outage. */
  outage?: boolean;
};

const LOCATION_NAMES = { loc_wvh_102: "WVH 102", loc_wvh_108: "WVH 108" } as const;

/** Reservations for the `FAKE_KHOURY_CARDS` students (and the Khoury-outage student). */
export const FAKE_PRAIRIETEST_FIXTURES: readonly FakeFixture[] = [
  {
    id: "fake_res_active_001",
    uin: "001234567",
    uid: "husky.j@northeastern.edu",
    name: "Jane Husky",
    startOffset: 10,
    durationMinutes: 75,
    location: "loc_wvh_102",
    seat: "B-14",
    extra: {
      course_short_name: "CS 2510",
      exam_name: "Midterm 2",
      allowed_duration_minutes: 75,
      time_extension_perc: 50,
      seat_group_name: "Quiet",
      accommodations: [{ abbreviation: "RD", name: "Reduced distraction" }],
      proctor_instructions: "Basic four-function calculator allowed; 2 sheets scratch paper."
    },
    checkInWarnings: [{ code: "time_extension", message: "Student has a +50% time extension." }]
  },
  {
    id: "fake_res_paper_002",
    uin: "001234568",
    uid: "paper.s@northeastern.edu",
    name: "Sam Paper",
    startOffset: 5,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "P-03",
    extra: {
      course_short_name: "MATH 1341",
      exam_name: "Quiz 4 (paper)",
      is_paper_exam: true,
      proctor_instructions: "Hand the student a printed exam packet and collect it at the end."
    },
    checkInWarnings: ["Paper exam: hand the student a printed packet."]
  },
  {
    id: "fake_res_wrongroom_003",
    uin: "001234569",
    uid: "room.r@northeastern.edu",
    name: "Rita Room",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_108",
    seat: "C-02",
    extra: { course_short_name: "CS 3500", exam_name: "Exam 1" }
  },
  {
    id: "fake_res_early_004",
    uin: "001234570",
    uid: "early.e@northeastern.edu",
    name: "Eli Early",
    startOffset: 180,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-10",
    extra: { course_short_name: "CS 3000", exam_name: "Midterm" }
  },
  {
    id: "fake_res_minimal_005",
    uin: "001234571",
    uid: "minimal.m@northeastern.edu",
    name: "Mina Minimal",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-05",
    minimalCheckIn: true
  },
  {
    id: "fake_res_mismatch_006",
    uin: "001234572",
    uid: "other@northeastern.edu",
    name: "Max Mismatch",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-09",
    extra: { course_short_name: "CS 2500", exam_name: "Exam 2" }
  },
  {
    id: "fake_res_inactive_007",
    uin: "001234573",
    uid: "inactive.i@northeastern.edu",
    name: "Ian Inactive",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-07",
    extra: { course_short_name: "CS 2500", exam_name: "Exam 2" }
  },
  {
    id: "fake_res_nophoto_008",
    uin: "001234574",
    uid: "nophoto.n@northeastern.edu",
    name: "Nora NoPhoto",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-08",
    extra: { course_short_name: "CS 2500", exam_name: "Exam 2" }
  },
  {
    id: "fake_res_ptdown_009",
    uin: "001234575",
    uid: "outage.p@northeastern.edu",
    name: "Pat Outage",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-12",
    outage: true
  },
  {
    id: "fake_res_khourydown_010",
    uin: "001234576",
    uid: "outage.k@northeastern.edu",
    name: "Kai Outage",
    startOffset: 10,
    durationMinutes: 50,
    location: "loc_wvh_102",
    seat: "A-11",
    extra: { course_short_name: "CS 2500", exam_name: "Exam 2" }
  }
];

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export type FakePrairieTestProviderOptions = {
  stateSource: FakeCheckInStateSource;
  now?: () => Date;
};

/**
 * Deterministic PrairieTest. Session times are anchored to the current time on every call, so the
 * "imminent", "wrong room" and "too early" fixtures hold whatever the clock says. Check-in state is
 * not kept in memory: it is the latest successful `check_in` / `undo_check_in` row in
 * `proctor_check_in_events`, so it survives isolate restarts and is shared by every desk in an E2E
 * run. Replies are built as raw JSON and go through the same parsers as the HTTP provider.
 */
export class FakePrairieTestProvider implements PrairieTestProvider {
  private readonly stateSource: FakeCheckInStateSource;
  private readonly now: () => Date;
  /** Idempotency-Key -> seat of a check-in this isolate already answered (a retry gets the same reply). */
  private readonly answeredKeys = new Map<string, string | null>();

  constructor(opts: FakePrairieTestProviderOptions) {
    this.stateSource = opts.stateSource;
    this.now = opts.now ?? (() => new Date());
  }

  private async rawReservation(center: PrairieTestCenter, f: FakeFixture): Promise<Record<string, unknown>> {
    const now = this.now().getTime();
    const start = now + f.startOffset * 60_000;
    const state = await this.stateSource(center.id, f.id);
    const checkedIn = state?.action === "check_in";
    return {
      id: f.id,
      session_id: `fake_sess_${f.id.split("_").pop()}`,
      location_id: f.location,
      location_name: LOCATION_NAMES[f.location],
      session_start: iso(start),
      session_end: iso(start + f.durationMinutes * 60_000),
      session_status: "scheduled",
      user_uid: f.uid,
      user_uin: f.uin,
      user_name: f.name,
      status: checkedIn ? "checked_in" : "upcoming",
      checked_in_at: checkedIn ? state.created_at : null,
      seat: checkedIn ? state.assigned_seat : null,
      can_check_in: !checkedIn,
      can_undo_check_in: checkedIn,
      ...f.extra
    };
  }

  private fixture(reservationId: string): FakeFixture | undefined {
    return FAKE_PRAIRIETEST_FIXTURES.find((f) => f.id === reservationId);
  }

  async lookupReservations(
    center: PrairieTestCenter,
    query: ReservationLookupQuery
  ): Promise<PrairieTestReservation[]> {
    const uin = normalizeUin(query.uin);
    const uid = normalizeUid(query.uid);
    const matches = FAKE_PRAIRIETEST_FIXTURES.filter((f) => (uin && f.uin === uin) || (uid && f.uid === uid));
    if (matches.some((f) => f.outage)) throw new UpstreamError("prairietest", "server_error", 503);
    const body = { reservations: await Promise.all(matches.map((f) => this.rawReservation(center, f))) };
    const parsed = parsePrairieTestLookupResponse(body);
    if (!parsed) throw new UpstreamError("prairietest", "bad_response", 200);
    return parsed;
  }

  async checkIn(center: PrairieTestCenter, params: CheckInParams): Promise<PrairieTestCheckInResult> {
    const f = this.fixture(params.reservation_id);
    if (!f) return this.reject(404, "reservation_not_found", null, params.reservation_id);
    if (f.outage) throw new UpstreamError("prairietest", "server_error", 503);
    const state = await this.stateSource(center.id, f.id);
    if (state?.action === "check_in") {
      const current = { id: f.id, status: "checked_in", seat: state.assigned_seat, checked_in_at: state.created_at };
      if (this.answeredKeys.has(params.idempotency_key)) {
        return {
          ok: true,
          already_checked_in: true,
          reservation: parseCheckInReservation(current, f.id, "checked_in"),
          warnings: []
        };
      }
      return this.reject(409, "already_checked_in", current, f.id);
    }
    this.answeredKeys.set(params.idempotency_key, f.seat);
    const body = f.minimalCheckIn
      ? { reservation: { id: f.id, status: "checked_in" } }
      : {
          reservation: {
            id: f.id,
            session_id: `fake_sess_${f.id.split("_").pop()}`,
            status: "checked_in",
            checked_in_at: iso(this.now().getTime()),
            seat: f.seat,
            is_paper_exam: f.extra?.is_paper_exam === true,
            can_undo_check_in: true,
            accommodations: f.extra?.accommodations ?? null,
            time_extension_perc: f.extra?.time_extension_perc ?? null,
            proctor_instructions: f.extra?.proctor_instructions ?? null
          },
          already_checked_in: false,
          warnings: f.checkInWarnings ?? []
        };
    return {
      ok: true,
      already_checked_in: false,
      reservation: parseCheckInReservation(body.reservation, f.id, "checked_in"),
      warnings: parseWarnings((body as { warnings?: unknown }).warnings)
    };
  }

  async undoCheckIn(center: PrairieTestCenter, params: UndoCheckInParams): Promise<PrairieTestUndoCheckInResult> {
    const f = this.fixture(params.reservation_id);
    if (!f) {
      return { ok: false, http_status: 404, error_code: "reservation_not_found", message: null, reservation: null };
    }
    if (f.outage) throw new UpstreamError("prairietest", "server_error", 503);
    const state = await this.stateSource(center.id, f.id);
    if (state?.action !== "check_in") {
      return {
        ok: false,
        http_status: 409,
        error_code: "not_checked_in",
        message: "The student is not checked in.",
        reservation: parseUndoReservation({ id: f.id, status: "upcoming" }, f.id, "upcoming")
      };
    }
    return {
      ok: true,
      reservation: parseUndoReservation(
        { id: f.id, status: "upcoming", seat: null, checked_in_at: null },
        f.id,
        "upcoming"
      ),
      warnings: []
    };
  }

  private reject(
    status: number,
    error_code: string,
    reservation: Record<string, unknown> | null,
    reservationId: string
  ): PrairieTestCheckInResult {
    return {
      ok: false,
      http_status: status,
      error_code,
      message: null,
      reservation: reservation ? parseCheckInReservation(reservation, reservationId, "checked_in") : null
    };
  }
}

/** Reads `FakeCheckInState` from `proctor_check_in_events` with the service-role client. */
export function checkInStateFromEvents(adminSupabase: SupabaseClient<Database>): FakeCheckInStateSource {
  return async (testingCenterId, reservationId) => {
    const { data, error } = await adminSupabase
      .from("proctor_check_in_events")
      .select("action, assigned_seat, created_at")
      .eq("testing_center_id", testingCenterId)
      .eq("prairietest_reservation_id", reservationId)
      .eq("outcome", "success")
      .in("action", ["check_in", "undo_check_in"])
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new UpstreamError("prairietest", "network");
    if (!data || (data.action !== "check_in" && data.action !== "undo_check_in")) return null;
    return { action: data.action, assigned_seat: data.assigned_seat, created_at: data.created_at };
  };
}

// --- factory -------------------------------------------------------------------------------------

/**
 * The configured provider (see `resolveCbtfProviderKind`). Fails closed: an unknown
 * `PRAIRIETEST_PROVIDER`, or an unset one outside E2E, throws instead of silently serving
 * fixtures. Tokens and base URLs are checked per center when a request is made.
 */
export function getPrairieTestProvider(adminSupabase: SupabaseClient<Database>): PrairieTestProvider {
  if (resolveCbtfProviderKind("PRAIRIETEST_PROVIDER") === "fake") {
    return new FakePrairieTestProvider({ stateSource: checkInStateFromEvents(adminSupabase) });
  }
  return new HttpPrairieTestProvider({ baseUrlOverride: Deno.env.get("PRAIRIETEST_API_BASE_URL") });
}
