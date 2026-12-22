/**
 * Khoury Admin card and student lookup (api-contracts.md Part 1).
 *
 * Selected by `KHOURY_CARD_PROVIDER`, which fails closed when unset (outside an E2E deployment; see
 * `resolveCbtfProviderKind`):
 *   "http" -> HttpKhouryCardProvider: `KHOURY_CARD_API_URL` (else `SIS_API_URL`) with
 *             `KHOURY_CARD_AUTH_TOKEN` (else `SIS_AUTH_TOKEN`), as `Authorization: Token <token>`.
 *   "fake" -> FakeKhouryCardProvider: deterministic fixture students for tests and local dev.
 *   "static" -> StaticKhouryCardProvider: a fixed list of test cards in `KHOURY_CARD_STATIC_CARDS`,
 *             for integration testing on staging. Also needs `KHOURY_CARD_ALLOW_STATIC=true`, and is
 *             refused when `ENVIRONMENT` or `DEPLOY_KIND` is "production" unless
 *             `KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION=true` is set as well (integration testing on
 *             production before Khoury's card API exists).
 *
 * A card serial is sent only in a POST body. It never appears in a URL, a log line, a Sentry
 * breadcrumb, or an error message, and neither do photo bytes.
 */
import {
  type FetchFn,
  KHOURY_MAX_RESPONSE_BYTES,
  UpstreamError,
  upstreamFetch,
  validateUpstreamBaseUrl
} from "./http.ts";
import { normalizeUid, normalizeUin } from "./matchReservation.ts";
import { isProductionDeployment, resolveCbtfProviderKind } from "./providerKind.ts";
import { parseKhouryStudent } from "./parse.ts";
import { StaticKhouryCardProvider } from "./staticKhouryCardProvider.ts";
import type { KhouryCardStudent, KhouryLookupMissCode, KhouryLookupResult } from "./types.ts";

export interface KhouryCardProvider {
  /** Look up the student a tapped card belongs to. */
  lookupByCardSerial(cardSerial: string, readerFormat?: string): Promise<KhouryLookupResult>;
  /** Manual fallback: look up a student by NUID or institutional email. */
  lookupByStudent(query: { nuid?: string; email?: string }): Promise<KhouryLookupResult>;
}

export type HttpKhouryCardProviderOptions = {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  fetchFn?: FetchFn;
  /** Allow `http://localhost` / `http://127.0.0.1`. Defaults to `E2E_ENABLE === "true"`. */
  allowLoopbackHttp?: boolean;
  /** Cap on a 2xx response body. Defaults to `KHOURY_MAX_RESPONSE_BYTES`. */
  maxResponseBytes?: number;
};

export class HttpKhouryCardProvider implements KhouryCardProvider {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly fetchFn: FetchFn;
  private readonly maxResponseBytes: number;

  /** Throws a `config` `UpstreamError` for a base URL that is not https, has credentials, or has a query. */
  constructor(opts: HttpKhouryCardProviderOptions) {
    this.baseUrl = validateUpstreamBaseUrl(
      "khoury_admin",
      opts.baseUrl,
      opts.allowLoopbackHttp === undefined ? undefined : { allowLoopbackHttp: opts.allowLoopbackHttp }
    );
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 4000;
    this.retries = opts.retries ?? 1;
    this.retryDelayMs = opts.retryDelayMs ?? 200;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.maxResponseBytes = opts.maxResponseBytes ?? KHOURY_MAX_RESPONSE_BYTES;
  }

  lookupByCardSerial(cardSerial: string, readerFormat?: string): Promise<KhouryLookupResult> {
    const body: Record<string, string> = { card_serial: cardSerial };
    if (readerFormat) body.reader_format = readerFormat;
    return this.post("/card-lookup/", body, { notFound: "card_not_found", badRequest: "invalid_serial" });
  }

  lookupByStudent(query: { nuid?: string; email?: string }): Promise<KhouryLookupResult> {
    const nuid = normalizeUin(query.nuid);
    const email = normalizeUid(query.email);
    if (!nuid && !email) return Promise.resolve({ ok: false, code: "student_not_found" });
    return this.post("/student-lookup/", nuid ? { nuid } : { email: email! }, {
      notFound: "student_not_found",
      badRequest: null
    });
  }

  private async post(
    path: string,
    body: Record<string, string>,
    codes: { notFound: KhouryLookupMissCode; badRequest: KhouryLookupMissCode | null }
  ): Promise<KhouryLookupResult> {
    const res = await upstreamFetch({
      service: "khoury_admin",
      url: `${this.baseUrl}${path}`,
      init: {
        method: "POST",
        headers: {
          Authorization: `Token ${this.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Cache-Control": "no-store"
        },
        body: JSON.stringify(body)
      },
      timeoutMs: this.timeoutMs,
      retries: this.retries,
      retryDelayMs: this.retryDelayMs,
      fetchFn: this.fetchFn,
      maxResponseBytes: this.maxResponseBytes
    });
    if (res.status === 200) {
      const student = parseKhouryStudent(res.body);
      if (!student) throw new UpstreamError("khoury_admin", "bad_response", res.status);
      return { ok: true, student };
    }
    if (res.status === 404) return { ok: false, code: codes.notFound };
    if (res.status === 400 && codes.badRequest) return { ok: false, code: codes.badRequest };
    if (res.status === 429) throw new UpstreamError("khoury_admin", "rate_limited", res.status);
    throw new UpstreamError("khoury_admin", "bad_response", res.status);
  }
}

// --- fake ----------------------------------------------------------------------------------------

/** A 1x1 PNG: a valid image that passes the content-type, size and signature checks. */
export const FAKE_PHOTO_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const fakePhoto = {
  content_type: "image/png" as const,
  base64: FAKE_PHOTO_PNG_BASE64,
  updated_at: "2025-08-20T12:00:00Z"
};

function fakeStudent(
  nuid: string,
  email: string,
  first_name: string,
  last_name: string,
  extra: Partial<KhouryCardStudent> = {}
): KhouryCardStudent {
  return {
    nuid,
    email,
    first_name,
    last_name,
    preferred_name: null,
    card_status: "active",
    photo: fakePhoto,
    photo_rejected: false,
    ...extra
  };
}

/**
 * Fixture students, by card serial. `FakePrairieTestProvider` holds their reservations. Every one is
 * also found by `lookupByStudent` with its NUID or email.
 */
export const FAKE_KHOURY_CARDS: Readonly<Record<string, KhouryCardStudent>> = {
  // Eligible digital exam with accommodations (RD, +50%); check-in assigns seat B-14.
  "CARD-ACTIVE-001": fakeStudent("001234567", "husky.j@northeastern.edu", "Jane", "Husky", {
    preferred_name: "Janie"
  }),
  // Eligible paper exam.
  "CARD-PAPER-002": fakeStudent("001234568", "paper.s@northeastern.edu", "Sam", "Paper"),
  // Imminent exam in loc_wvh_108 (wrong room for a desk filtered to loc_wvh_102).
  "CARD-WRONGROOM-003": fakeStudent("001234569", "room.r@northeastern.edu", "Rita", "Room"),
  // Exam three hours from now.
  "CARD-EARLY-004": fakeStudent("001234570", "early.e@northeastern.edu", "Eli", "Early"),
  // PrairieTest answers check-in with only a status.
  "CARD-MINIMAL-005": fakeStudent("001234571", "minimal.m@northeastern.edu", "Mina", "Minimal"),
  // PrairieTest reservation carries a different user_uid.
  "CARD-MISMATCH-006": fakeStudent("001234572", "mismatch.m@northeastern.edu", "Max", "Mismatch"),
  // Card reported lost.
  "CARD-INACTIVE-007": fakeStudent("001234573", "inactive.i@northeastern.edu", "Ian", "Inactive", {
    card_status: "lost"
  }),
  // No photo on file.
  "CARD-NOPHOTO-008": fakeStudent("001234574", "nophoto.n@northeastern.edu", "Nora", "NoPhoto", { photo: null }),
  // PrairieTest is down for this student's lookups and writes.
  "CARD-PTDOWN-009": fakeStudent("001234575", "outage.p@northeastern.edu", "Pat", "Outage"),
  // No reservation at any center today, so the desk withholds the photo.
  "CARD-NORES-011": fakeStudent("001234577", "nores.n@northeastern.edu", "Nico", "Noreservation")
};

/** Serial of a card whose lookup fails as if Khoury Admin were down (and the matching NUID/email). */
export const FAKE_KHOURY_OUTAGE_CARD = "CARD-KHOURYDOWN-010";
export const FAKE_KHOURY_OUTAGE_NUID = "001234576";
export const FAKE_KHOURY_OUTAGE_EMAIL = "outage.k@northeastern.edu";

export class FakeKhouryCardProvider implements KhouryCardProvider {
  lookupByCardSerial(cardSerial: string): Promise<KhouryLookupResult> {
    const serial = cardSerial.trim();
    if (serial === FAKE_KHOURY_OUTAGE_CARD)
      return Promise.reject(new UpstreamError("khoury_admin", "server_error", 503));
    const student = FAKE_KHOURY_CARDS[serial];
    return Promise.resolve(
      student ? { ok: true, student: structuredClone(student) } : { ok: false, code: "card_not_found" }
    );
  }

  lookupByStudent(query: { nuid?: string; email?: string }): Promise<KhouryLookupResult> {
    const nuid = normalizeUin(query.nuid);
    const email = normalizeUid(query.email);
    if ((nuid && nuid === FAKE_KHOURY_OUTAGE_NUID) || (email && email === FAKE_KHOURY_OUTAGE_EMAIL)) {
      return Promise.reject(new UpstreamError("khoury_admin", "server_error", 503));
    }
    const student = Object.values(FAKE_KHOURY_CARDS).find((s) =>
      nuid ? s.nuid === nuid : email ? s.email === email : false
    );
    return Promise.resolve(
      student ? { ok: true, student: structuredClone(student) } : { ok: false, code: "student_not_found" }
    );
  }
}

// --- factory -------------------------------------------------------------------------------------

let warnedStaticInProduction = false;

/** Test hook: lets a test observe the once-per-isolate warning from a clean state. */
export function resetStaticInProductionWarningForTests(): void {
  warnedStaticInProduction = false;
}

/** Logs once per isolate that production is answering card lookups from the static list. */
function warnStaticInProductionOnce(): void {
  if (warnedStaticInProduction) return;
  warnedStaticInProduction = true;
  console.warn(
    "KHOURY_CARD_PROVIDER='static' is active in production (KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION=true): card lookups answer only from KHOURY_CARD_STATIC_CARDS."
  );
}

/**
 * The configured provider (see `resolveCbtfProviderKind`). Fails closed: an unknown
 * `KHOURY_CARD_PROVIDER`, an unset one outside E2E, "http" without a valid URL and a token, or
 * "static" without its opt-in, in production without its second opt-in, or with an invalid card list throws instead of
 * silently serving fixtures.
 */
export function getKhouryCardProvider(): KhouryCardProvider {
  const which = resolveCbtfProviderKind("KHOURY_CARD_PROVIDER", ["static"] as const);
  if (which === "fake") return new FakeKhouryCardProvider();
  if (which === "static") {
    if (Deno.env.get("KHOURY_CARD_ALLOW_STATIC")?.trim().toLowerCase() !== "true") {
      throw new Error("KHOURY_CARD_PROVIDER='static' also requires KHOURY_CARD_ALLOW_STATIC=true.");
    }
    if (isProductionDeployment()) {
      if (Deno.env.get("KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION")?.trim().toLowerCase() !== "true") {
        throw new Error(
          "KHOURY_CARD_PROVIDER='static' is refused in a production deployment unless KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION=true."
        );
      }
    }
    // Build first, so an invalid card list throws without announcing that static is active.
    const provider = new StaticKhouryCardProvider(Deno.env.get("KHOURY_CARD_STATIC_CARDS"));
    if (isProductionDeployment()) warnStaticInProductionOnce();
    return provider;
  }
  const baseUrl = Deno.env.get("KHOURY_CARD_API_URL") || Deno.env.get("SIS_API_URL");
  const token = Deno.env.get("KHOURY_CARD_AUTH_TOKEN") || Deno.env.get("SIS_AUTH_TOKEN");
  if (!baseUrl || !token) {
    throw new Error(
      "KHOURY_CARD_PROVIDER='http' requires KHOURY_CARD_API_URL or SIS_API_URL, and KHOURY_CARD_AUTH_TOKEN or SIS_AUTH_TOKEN."
    );
  }
  return new HttpKhouryCardProvider({ baseUrl, token });
}
