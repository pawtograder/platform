import { createAdminClient } from "@/utils/supabase/client";
import { sessionCookieOptions } from "@/utils/channels";
import { createServerClient } from "@supabase/ssr";
import {
  fetchDefaultGradeTargetStudentProfileId,
  fetchRubricCheckIdsRequiringTargetStudentProfileId,
  resolveTargetStudentProfileIdForRubricComment
} from "@/lib/rubricCommentTargetStudentProfileId";
import { Assignment, Course, RubricCheck, RubricPart } from "@/utils/supabase/DatabaseTypes";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { COLUMNS } from "@/lib/bugReport/privacy";
import { ALL_WHATS_NEW_IDS, type WhatsNewId } from "@/lib/whatsNew/ids";
import { TZDate } from "@date-fns/tz";
import { expect, Page, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { addDays, format } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import dotenv from "dotenv";
import { DEFAULT_RATE_LIMITS, RateLimitManager } from "../generator/GenerationUtils";
import {
  canaryEmail,
  canaryHandle,
  canaryPersonName,
  canaryWord,
  registerCanary,
  registerChosenValue,
  resolveCanary,
  type CanaryOption,
  type ResolvedCanary
} from "./bugReport/canaryRegistry";
dotenv.config({ path: ".env.local", quiet: true });

const DEFAULT_RATE_LIMIT_MANAGER = new RateLimitManager(DEFAULT_RATE_LIMITS);
export const supabase = createAdminClient<Database>();

/**
 * Set a user's grading code-viewer preference (`users.preferences.grading.useMonacoEditor`). The
 * submission-file viewer defaults to the Monaco editor; specs that exercise the classic
 * plain/starry-night annotation UI call this with `useMonaco=false` before loading the page.
 */
export async function setGradingEditorPreference(userId: string, useMonaco: boolean): Promise<void> {
  const { error } = await supabase
    .from("users")
    .update({ preferences: { grading: { useMonacoEditor: useMonaco } } })
    .eq("user_id", userId);
  if (error) throw new Error(`Failed to set grading editor preference: ${error.message}`);
}

/** True when `dual_active_invariants_version` RPC exists (migration 20260424200000_prevent_dual_active_submissions.sql). */
export async function isDualActiveSubmissionGuardsMigrated(): Promise<boolean> {
  const { data, error } = await supabase.rpc("dual_active_invariants_version");
  if (error) return false;
  return data === 1;
}
// export const TEST_HANDOUT_REPO = "pawtograder-playground/test-e2e-java-handout-prod"; //TODO use env variable?
export const TEST_HANDOUT_REPO = "pawtograder-playground/test-e2e-java-handout"; //TODO use env variable?

export function getTestRunPrefix(randomSuffix?: string) {
  const suffix = randomSuffix ?? Math.random().toString(36).substring(2, 6);
  const test_run_batch = format(new Date(), "dd/MM/yy HH:mm:ss") + "#" + suffix;
  const workerIndex = process.env.TEST_WORKER_INDEX || "";
  return `e2e-${test_run_batch}-${workerIndex}`;
}
export type TestingUser = {
  private_profile_name: string;
  public_profile_name: string;
  email: string;
  user_id: string;
  private_profile_id: string;
  public_profile_id: string;
  class_id: number;
  password: string;
};

export function formatDateForTest(
  date: string | Date | TZDate,
  timeZone: string = "America/New_York",
  format: "full" | "compact" | "dateOnly" | "timeOnly" | "Pp" | "MMM d, h:mm a" | "MMM d" = "MMM d, h:mm a"
): string {
  let d: Date;
  if (date instanceof TZDate || date instanceof Date) {
    d = date;
  } else {
    d = new Date(date);
  }

  switch (format) {
    case "compact":
      return formatInTimeZone(d, timeZone, "M/d/yyyy, h:mm:ss a zzz");
    case "dateOnly":
      return formatInTimeZone(d, timeZone, "MMM d, yyyy (zzz)");
    case "timeOnly":
      return formatInTimeZone(d, timeZone, "h:mm a zzz");
    case "Pp":
      return formatInTimeZone(d, timeZone, "MM/dd/yyyy, h:mm a zzz");
    case "MMM d, h:mm a":
      return formatInTimeZone(d, timeZone, "MMM d, h:mm a zzz");
    case "MMM d":
      return formatInTimeZone(d, timeZone, "MMM d (zzz)");
    case "full":
    default:
      return formatInTimeZone(d, timeZone, "MMM d, yyyy, h:mm a zzz");
  }
}

/**
 * Supabase CLI 2.71.1+ uses ES256 JWT signing. If your .env.local has HS256 keys
 * (from CLI < 2.71 or an older local project), the API rejects them with
 * "signing method HS256 is invalid". You must use ES256 keys:
 * 1. Upgrade CLI: npm install supabase@latest  (or use npx supabase@latest)
 * 2. Full reset (wipes local DB): npx supabase stop --no-backup && npx supabase start
 * 3. Export keys: npx supabase status -o env
 * 4. Update .env.local with SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
 */

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3, baseDelayMs = 1000): Promise<T> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isTransient = msg.includes("fetch failed") || msg.includes("ECONNREFUSED") || msg.includes("ETIMEDOUT");
      if (!isTransient || attempt === maxRetries) throw error;
      const delay = baseDelayMs * Math.pow(2, attempt);
      console.log(`Transient error (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms: ${msg}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new Error("withRetry: unreachable");
}
/** The `classes` columns `createClass` writes. */
const CREATE_CLASS_COLUMNS = [
  "name",
  "slug",
  "github_org",
  "start_date",
  "end_date",
  "late_tokens_per_student",
  "time_zone"
] as const;

/** Throws when a column a seed helper writes without a canary is classified as PII. */
function assertNoUnseededPii(table: string, columns: readonly string[]) {
  const pii = columns.filter((c) => {
    const kind = COLUMNS[`${table}.${c}`];
    return kind !== undefined && kind !== "none";
  });
  if (pii.length > 0) {
    throw new Error(
      `Canary seed: ${pii.map((c) => `${table}.${c}`).join(", ")} ${pii.length === 1 ? "is" : "are"} classified as PII in lib/bugReport/privacy.ts but seeded without a canary`
    );
  }
}

export async function createClass({
  name,
  rateLimitManager,
  slugPrefix = "e2e-ignore-",
  canary
}: {
  name?: string;
  rateLimitManager?: RateLimitManager;
  slugPrefix?: string;
  /**
   * Canary mode for the bug reporter's taint trace. No `classes` column this helper writes is
   * classified as PII, so there is nothing to seed here; the option checks that this stays true, so
   * a newly classified column fails the seed instead of going untested.
   */
  canary?: CanaryOption;
} = {}) {
  if (resolveCanary(canary)) assertNoUnseededPii("classes", CREATE_CLASS_COLUMNS);
  return withRetry(async () => {
    const className = name ?? `E2E Test Class`;
    // Final slug pattern is `<prefix><sanitized-name>-<id>`. Demo provisioning sets
    // slugPrefix="demo-" so mirrored repos don't carry the e2e-ignore prefix DB
    // cleanup scripts rely on.
    const baseSlug = slugPrefix + className.toLowerCase().replace(/ /g, "-");
    // The id isn't known until after the insert, but (github_org, slug) is unique per org and
    // parallel workers all create the same class name in pawtograder-playground -- so the
    // pre-rename slug has to be unique too. Keep the prefix: the e2e GitHub guard and the DB
    // cleanup scripts both match on it.
    const provisionalSlug = `${baseSlug}-pending-${crypto.randomUUID().slice(0, 8)}`;
    const { data: classDataList, error: classError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("classes", () =>
      supabase
        .from("classes")
        .insert({
          name: className,
          slug: provisionalSlug,
          github_org: "pawtograder-playground",
          start_date: addDays(new Date(), -30).toISOString(),
          end_date: addDays(new Date(), 180).toISOString(),
          late_tokens_per_student: 10,
          time_zone: "America/New_York"
        })
        .select("*")
    );
    if (classError) {
      throw new Error(`Failed to create class: ${classError.message}`);
    }
    const classData = classDataList[0];
    if (!classData) {
      throw new Error("Failed to create class");
    }
    //Update slug to include class_id
    const { error: classError2 } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("classes", () =>
      supabase
        .from("classes")
        .update({ slug: `${baseSlug}-${classData.id}` })
        .eq("id", classData.id)
        .select("id")
    );
    if (classError2) {
      throw new Error(`Failed to update class slug: ${classError2.message}`);
    }
    classData.slug = `${baseSlug}-${classData.id}`;
    return classData;
  });
}

/** Service-role E2E helper: same atomic merge as instructor `merge_class_feature` (requires DB RPC). */
export async function setCourseFeature(classId: number, name: string, enabled: boolean): Promise<void> {
  const { error } = await supabase.rpc("merge_class_feature_as_service_role", {
    p_class_id: classId,
    p_name: name,
    p_enabled: enabled
  });
  if (error) {
    throw new Error(`setCourseFeature: ${error.message}`);
  }
  await revalidateCourseCache(classId);
}

/**
 * Resolves the Pawtograder application origin for the active Playwright run.
 *
 * Different E2E configs point at different origins (`playwright.config.ts` uses `BASE_URL`,
 * `playwright.forgejo-coder.config.ts` uses `PAW_BASE_URL` defaulting to `http://127.0.0.1:3300`,
 * `playwright.canvas.config.ts` uses `TOOL_BASE_URL`). Reading `test.info().project.use.baseURL`
 * first ensures cookies and cache-revalidation calls always target the configured Pawtograder
 * origin even when the browser is currently visiting an external IdP/Forgejo/Coder page.
 */
function resolvePlaywrightBaseUrl(page?: Page): string {
  try {
    const projectBaseUrl = test.info().project.use.baseURL;
    if (typeof projectBaseUrl === "string" && /^https?:\/\//i.test(projectBaseUrl)) {
      return new URL(projectBaseUrl).origin;
    }
  } catch {
    // Called outside a Playwright test context (e.g., standalone helper or unit test).
  }
  if (page) {
    try {
      const current = new URL(page.url());
      if (current.protocol === "http:" || current.protocol === "https:") {
        return current.origin;
      }
    } catch {
      // about:blank or unparseable URL
    }
  }
  const envBase =
    process.env.BASE_URL || process.env.PAW_BASE_URL || process.env.TOOL_BASE_URL || "http://localhost:3000";
  try {
    return new URL(envBase).origin;
  } catch {
    return envBase.replace(/\/$/, "");
  }
}

/**
 * Evicts the server's cached `getCourse()` row for a class, as the production `classes` trigger
 * does through `/api/cache/invalidate`. Local and CI stacks have no `vercel_host` in the vault,
 * so that webhook never fires there; without this, a page rendered before a feature change keeps
 * the old features for the cache's 1-hour TTL. Needs a server started with `E2E_ENABLE=true`.
 */
export async function revalidateCourseCache(classId: number): Promise<void> {
  const baseUrl = resolvePlaywrightBaseUrl();
  const res = await fetch(`${baseUrl}/api/e2e/revalidate-course`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ classId })
  });
  if (!res.ok) {
    throw new Error(
      `revalidateCourseCache: ${res.status} from ${baseUrl}/api/e2e/revalidate-course (is the server running with E2E_ENABLE=true?)`
    );
  }
}

let sectionIdx = 1;
export async function createClassSection({
  class_id,
  rateLimitManager,
  name
}: {
  class_id: number;
  rateLimitManager?: RateLimitManager;
  name?: string;
}) {
  const { data: sectionDataList, error: sectionError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("class_sections", () =>
    supabase
      .from("class_sections")
      .insert({
        class_id: class_id,
        name: name ?? `Section #${sectionIdx}Test`
      })
      .select("*")
  );
  sectionIdx++;
  if (sectionError) {
    throw new Error(`Failed to create class section: ${sectionError.message}`);
  }
  const sectionData = sectionDataList[0];
  if (!sectionData) {
    throw new Error("Failed to create class section");
  }
  return sectionData;
}

export async function createClassWithSISSections({
  class_id,
  class_section_crns,
  lab_section_crns
}: {
  class_id: number;
  class_section_crns: number[];
  lab_section_crns: number[];
}): Promise<{
  classSections: Array<{ id: number; sis_crn: number; name: string }>;
  labSections: Array<{ id: number; sis_crn: number; name: string }>;
}> {
  const classSections: Array<{ id: number; sis_crn: number; name: string }> = [];
  const labSections: Array<{ id: number; sis_crn: number; name: string }> = [];

  for (const crn of class_section_crns) {
    const { data, error } = await supabase
      .from("class_sections")
      .insert({
        class_id,
        name: `SIS Class Section ${crn}`,
        sis_crn: crn
      })
      .select("id, sis_crn, name")
      .single();
    if (error) throw new Error(`Failed to create SIS class section ${crn}: ${error.message}`);
    classSections.push({ id: data.id, sis_crn: data.sis_crn!, name: data.name });
  }

  for (const crn of lab_section_crns) {
    const { data, error } = await supabase
      .from("lab_sections")
      .insert({
        class_id,
        name: `SIS Lab Section ${crn}`,
        sis_crn: crn
      })
      .select("id, sis_crn, name")
      .single();
    if (error) throw new Error(`Failed to create SIS lab section ${crn}: ${error.message}`);
    labSections.push({ id: data.id, sis_crn: data.sis_crn!, name: data.name });
  }

  return { classSections, labSections };
}

export type SimulatedSISRosterEntry = {
  sis_user_id: number;
  name?: string;
  role: "student" | "grader" | "instructor";
  class_section_crn?: number | null;
  lab_section_crn?: number | null;
  // Optional email — the LTI roster-sync path carries it so sis_sync_enrollment can
  // link a roster member to an existing (email-confirmed) account. Omitted by the
  // classic SIS path. Passed straight through into p_roster_data.
  email?: string | null;
};

export type SISSyncEnrollmentResult = {
  success: boolean;
  class_id: number;
  drop_missing: boolean;
  counts: {
    invitations_created: number;
    invitations_updated: number;
    invitations_dropped: number;
    invitations_reactivated: number;
    enrollments_created: number;
    enrollments_updated: number;
    enrollments_disabled: number;
    enrollments_reenabled: number;
    enrollments_adopted: number;
  };
};

export async function simulateSISSync({
  class_id,
  roster,
  drop_missing = true,
  section_updates
}: {
  class_id: number;
  roster: SimulatedSISRosterEntry[];
  drop_missing?: boolean;
  section_updates?: Array<{
    section_type: "class" | "lab";
    sis_crn: number;
    meeting_location?: string | null;
    meeting_times?: string | null;
    campus?: string | null;
    day_of_week?: "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | null;
    start_time?: string | null;
    end_time?: string | null;
  }>;
}): Promise<SISSyncEnrollmentResult> {
  const { data, error } = await supabase.rpc("sis_sync_enrollment", {
    p_class_id: class_id,
    p_roster_data: roster,
    p_sync_options: {
      drop_missing,
      section_updates: section_updates ?? []
    }
  });

  if (error) throw new Error(`sis_sync_enrollment failed: ${error.message}`);
  if (!data) throw new Error("sis_sync_enrollment returned null");
  return data as SISSyncEnrollmentResult;
}

export async function getEnrollmentState(
  class_id: number,
  sis_user_id: number
): Promise<{
  user?: { user_id: string; sis_user_id: number | null };
  user_role?: {
    id: number;
    role: "student" | "grader" | "instructor" | "admin";
    disabled: boolean;
    canvas_id: number | null;
    class_section_id: number | null;
    lab_section_id: number | null;
    sis_sync_opt_out?: boolean;
  } | null;
  invitation?: {
    id: number;
    status: string;
    role: string;
    sis_managed: boolean;
    class_section_id: number | null;
    lab_section_id: number | null;
  } | null;
}> {
  const { data: user } = await supabase
    .from("users")
    .select("user_id, sis_user_id")
    .eq("sis_user_id", sis_user_id)
    .maybeSingle();

  const { data: invitation } = await supabase
    .from("invitations")
    .select("id, status, role, sis_managed, class_section_id, lab_section_id")
    .eq("class_id", class_id)
    .eq("sis_user_id", sis_user_id)
    .maybeSingle();

  let user_role = null;
  if (user?.user_id) {
    const { data: ur } = await supabase
      .from("user_roles")
      .select("id, role, disabled, canvas_id, class_section_id, lab_section_id, sis_sync_opt_out")
      .eq("class_id", class_id)
      .eq("user_id", user.user_id)
      .maybeSingle();
    user_role = ur ?? null;
  }

  return { user: user ?? undefined, user_role, invitation: invitation ?? null };
}

/**
 * Returns ALL user_roles for the account with this sis_user_id in a class (not
 * just one). Used to assert there are no duplicate enrollments/profiles (#390).
 */
export async function getEnrollmentRowsForSisUser(
  class_id: number,
  sis_user_id: number
): Promise<
  Array<{
    id: number;
    role: string;
    disabled: boolean;
    private_profile_id: string;
    public_profile_id: string;
    class_section_id: number | null;
    lab_section_id: number | null;
  }>
> {
  const { data: user, error: userError } = await supabase
    .from("users")
    .select("user_id")
    .eq("sis_user_id", sis_user_id)
    .maybeSingle();
  if (userError) throw new Error(`getEnrollmentRowsForSisUser: failed to fetch user: ${userError.message}`);
  if (!user?.user_id) return [];
  const { data: rows, error: rowsError } = await supabase
    .from("user_roles")
    .select("id, role, disabled, private_profile_id, public_profile_id, class_section_id, lab_section_id")
    .eq("class_id", class_id)
    .eq("user_id", user.user_id);
  if (rowsError) throw new Error(`getEnrollmentRowsForSisUser: failed to fetch user_roles: ${rowsError.message}`);
  return (rows ?? []) as Array<{
    id: number;
    role: string;
    disabled: boolean;
    private_profile_id: string;
    public_profile_id: string;
    class_section_id: number | null;
    lab_section_id: number | null;
  }>;
}

export async function setUserSisId(user_id: string, sis_user_id: number) {
  const { error } = await supabase.from("users").update({ sis_user_id }).eq("user_id", user_id);
  if (error) throw new Error(`Failed to set users.sis_user_id=${sis_user_id} for user_id=${user_id}: ${error.message}`);
}
export async function updateClassSettings({
  class_id,
  start_date,
  end_date,
  late_tokens_per_student,
  rateLimitManager
}: {
  class_id: number;
  start_date: string;
  end_date: string;
  late_tokens_per_student?: number;
  rateLimitManager?: RateLimitManager;
}) {
  await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("classes", () =>
    supabase
      .from("classes")
      .update({ start_date: start_date, end_date: end_date, late_tokens_per_student: late_tokens_per_student })
      .eq("id", class_id)
      .select("id")
  );
}

/**
 * Calls supabase.auth.admin.generateLink with exponential backoff. GoTrue
 * occasionally returns a generic empty-body error ({}) when the admin endpoint
 * is rate-limited or briefly unavailable under CI parallelism. Treat any
 * generateLink error as transient and retry with jitter; only surface the
 * error after all retries are exhausted.
 */
export async function generateMagicLinkWithRetry(email: string): ReturnType<typeof supabase.auth.admin.generateLink> {
  const delaysMs = [500, 1500, 4000];
  let lastErrMsg = "";
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    try {
      const result = await supabase.auth.admin.generateLink({ email, type: "magiclink" });
      if (!result.error) {
        return result;
      }
      lastErrMsg = result.error.message || JSON.stringify(result.error) || "unknown";
      if (attempt === delaysMs.length) {
        return result;
      }
    } catch (error) {
      // generateLink can also reject (transient fetch / socket failure under
      // CI parallelism). Treat rejections as retryable too — without this the
      // first transient throw escapes before the retry loop engages.
      lastErrMsg = error instanceof Error ? error.message : String(error);
      if (attempt === delaysMs.length) {
        throw error;
      }
    }
    const jitter = Math.floor(Math.random() * 250);
    await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt] + jitter));
  }
  // Unreachable; satisfy types.
  throw new Error(`generateMagicLinkWithRetry: exhausted retries (${lastErrMsg})`);
}

// Verify an admin-generated magic link with bounded retries. Both steps —
// generateLink AND verifyOtp — fail transiently under CI parallelism (rate
// limits, occasional 5xx from gotrue), so each call must own its retry
// loop. Without this, the non-browser helpers (getAuthTokenForUser /
// createAuthenticatedClient) had only generateMagicLinkWithRetry covering
// the first hop; the second hop (verifyOtp) was a single-shot point of
// flake.
async function verifyOtpWithRetry<T>(
  email: string,
  doVerify: () => Promise<{ data: T; error: Error | null | { message?: string } | null }>
): Promise<T> {
  const delaysMs = [400, 1200, 3500];
  let lastErrMsg = "";
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    try {
      const { data, error } = await doVerify();
      if (!error) return data;
      lastErrMsg = (error as { message?: string })?.message || JSON.stringify(error) || "unknown";
      if (attempt === delaysMs.length) {
        throw new Error(`Failed to verify magic link for ${email}: ${lastErrMsg}`);
      }
    } catch (err) {
      lastErrMsg = err instanceof Error ? err.message : String(err);
      if (attempt === delaysMs.length) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt] + Math.floor(Math.random() * 250)));
  }
  throw new Error(`verifyOtpWithRetry: exhausted retries (${lastErrMsg})`);
}

// Helper function to get auth token for a user
export async function getAuthTokenForUser(testingUser: TestingUser): Promise<string> {
  // Create a separate Supabase client for the user (using anon key)
  const userSupabase = createClient(
    process.env.SUPABASE_URL!,
    (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!
  );

  // Each attempt regenerates the magic link (single-use, expires quickly) and
  // re-verifies — keeps generation and verification as a single retried unit
  // so a stale/used token from a prior partial attempt can't poison the next.
  const data = await verifyOtpWithRetry(testingUser.email, async () => {
    const { data: magicLinkData, error: magicLinkError } = await generateMagicLinkWithRetry(testingUser.email);
    if (magicLinkError || !magicLinkData.properties?.hashed_token) {
      return { data: null as never, error: magicLinkError ?? new Error("missing hashed_token") };
    }
    return userSupabase.auth.verifyOtp({
      token_hash: magicLinkData.properties.hashed_token,
      type: "magiclink"
    });
  });

  if (!data.session) {
    throw new Error(`Failed to verify magic link for ${testingUser.email}: no session returned`);
  }

  return data.session.access_token;
}

import type { SupabaseClient } from "@supabase/supabase-js";

// Helper function to create a Supabase client authenticated as a specific user
export async function createAuthenticatedClient(testingUser: TestingUser): Promise<SupabaseClient<Database>> {
  // Create a separate Supabase client for the user (using anon key).
  // persistSession/autoRefreshToken are off so concurrent clients in the same
  // process don't clobber each other via the default shared GoTrue storage —
  // otherwise the second setSession would override the first, leaving both
  // clients authenticated as whoever logged in last.
  const userSupabase = createClient<Database>(
    process.env.SUPABASE_URL!,
    (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const data = await verifyOtpWithRetry(testingUser.email, async () => {
    const { data: magicLinkData, error: magicLinkError } = await generateMagicLinkWithRetry(testingUser.email);
    if (magicLinkError || !magicLinkData.properties?.hashed_token) {
      return { data: null as never, error: magicLinkError ?? new Error("missing hashed_token") };
    }
    return userSupabase.auth.verifyOtp({
      token_hash: magicLinkData.properties.hashed_token,
      type: "magiclink"
    });
  });

  if (!data.session) {
    throw new Error(`Failed to verify magic link for ${testingUser.email}: no session returned`);
  }

  await userSupabase.auth.setSession(data.session);

  return userSupabase;
}

const TIMEZONE_DIALOG_TITLE = "Choose Your Time Zone Preference";
const TIMEZONE_PREFERENCE_KEY = "pawtograder-timezone-pref";
const DEFAULT_TIMEZONE_PREFERENCE: "course" | "browser" = "course";

export async function ensureTimeZonePreferenceInitialized(
  page: Page,
  preference: "course" | "browser" = DEFAULT_TIMEZONE_PREFERENCE
) {
  await page.addInitScript(
    ({ key, value }) => {
      try {
        const existingPreference = localStorage.getItem(key);
        if (!existingPreference) {
          localStorage.setItem(key, value);
        }
      } catch {
        // Ignore localStorage failures in test setup.
      }
    },
    { key: TIMEZONE_PREFERENCE_KEY, value: preference }
  );
}

// Per-worker cache of user_ids for which every ALL_WHATS_NEW_IDS entry has already been upserted,
// avoiding ~1,000 redundant PostgREST upserts across repeated loginAsUser calls for the same user.
const whatsNewAllSeenUsers = new Set<string>();

/**
 * A "What's new" walkthrough opens once per person on its page, and its dialog blocks every click
 * behind it. Record every registered walkthrough (lib/whatsNew/ids.ts) as seen for this user in
 * public.user_whats_new_seen before the app loads, except the ones in `except`. A test of a
 * walkthrough logs in with `showWhatsNew`, which leaves it unseen instead.
 */
export async function markWhatsNewSeen(
  testingUser: Pick<TestingUser, "user_id">,
  { except = [] }: { except?: readonly WhatsNewId[] } = {}
) {
  if (except.length === 0 && whatsNewAllSeenUsers.has(testingUser.user_id)) {
    return;
  }
  const rows = ALL_WHATS_NEW_IDS.filter((item) => !except.includes(item)).map((item) => ({
    user_id: testingUser.user_id,
    item
  }));
  if (rows.length === 0) return;
  const { error } = await supabase
    .from("user_whats_new_seen")
    .upsert(rows, { onConflict: "user_id,item", ignoreDuplicates: true });
  if (error) throw new Error(`markWhatsNewSeen: ${error.message}`);
  if (except.length === 0) {
    whatsNewAllSeenUsers.add(testingUser.user_id);
  }
}

/** Removes the records of these walkthroughs so they open on the user's next visit, as on a first visit. */
export async function clearWhatsNewSeen(testingUser: Pick<TestingUser, "user_id">, items: readonly WhatsNewId[]) {
  whatsNewAllSeenUsers.delete(testingUser.user_id);
  const { error } = await supabase
    .from("user_whats_new_seen")
    .delete()
    .eq("user_id", testingUser.user_id)
    .in("item", [...items]);
  if (error) throw new Error(`clearWhatsNewSeen: ${error.message}`);
}

export async function dismissTimeZonePreferenceModal(page: Page, timeoutMs = 10000): Promise<boolean> {
  const timezoneDialog = page.getByRole("dialog", { name: TIMEZONE_DIALOG_TITLE });
  const isVisible = await timezoneDialog.isVisible({ timeout: timeoutMs }).catch(() => false);
  if (!isVisible) {
    return false;
  }

  const closeButton = timezoneDialog.getByRole("button", { name: /^Close$/ }).first();
  const canClickCloseButton = await closeButton.isVisible({ timeout: 1000 }).catch(() => false);
  if (canClickCloseButton) {
    await closeButton.click({ timeout: 5000 }).catch(async () => {
      await page.keyboard.press("Escape");
    });
  } else {
    await page.keyboard.press("Escape");
  }

  await timezoneDialog.waitFor({ state: "hidden", timeout: timeoutMs });
  return true;
}

/**
 * Navigates to a course URL and waits until the timezone preference dialog (if any) is gone
 * and an expected heading is visible. Use after `ensureTimeZonePreferenceInitialized` for CI
 * where the modal can mount late (e.g. Etc/Unknown browser TZ) after a short dismiss window.
 */
export async function gotoCourseUrlWhenHeadingVisible(
  page: Page,
  url: string,
  headingName: string | RegExp,
  options?: { navigationTimeoutMs?: number; assertTimeoutMs?: number }
): Promise<void> {
  const navTimeout = options?.navigationTimeoutMs ?? 60_000;
  const assertTimeout = options?.assertTimeoutMs ?? 90_000;

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: navTimeout });

  await expect(async () => {
    await dismissTimeZonePreferenceModal(page, 12_000);
    await expect(page.getByRole("heading", { name: headingName })).toBeVisible({ timeout: 12_000 });
  }).toPass({ timeout: assertTimeout });
}

async function signInWithMagicLinkAndRetry(page: Page, testingUser: TestingUser, retriesRemaining: number = 4) {
  // Track outcomes across retries so the final error message names every distinct
  // failure mode the loop encountered, instead of just the last one.
  const attemptOutcomes: string[] = [];
  let attempt = 0;
  const maxAttempts = retriesRemaining + 1;

  while (attempt < maxAttempts) {
    attempt++;

    // Reset browser auth state before each attempt. The verifyOtp action drops
    // partial Supabase cookies on failure; carrying those into the next attempt
    // can make GoTrue reject the next token with the same "invalid" error
    // because the cookie-bound session is in a half-set state. Cleared cookies
    // give each attempt a clean slate. Clearing requires being on an actual
    // origin (page.context can't clear before any navigation has happened), so
    // do a no-cost goto first on retries — initial attempts come in from a
    // page.goto("/") above us.
    if (attempt > 1) {
      try {
        await page.context().clearCookies();
        await page.evaluate(() => {
          try {
            window.localStorage.clear();
            window.sessionStorage.clear();
          } catch {
            // Some pages (e.g. error pages) restrict storage access; ignore.
          }
        });
      } catch {
        // Best-effort — if the page is in a weird state, just continue.
      }
    }

    try {
      const { data: magicLinkData, error: magicLinkError } = await generateMagicLinkWithRetry(testingUser.email);
      if (magicLinkError) {
        attemptOutcomes.push(`gen-error:${magicLinkError.message}`);
      } else {
        const tokenHash = magicLinkData.properties?.hashed_token ?? "";
        const magicLink = `/auth/magic-link?token_hash=${encodeURIComponent(tokenHash)}`;
        await page.goto(magicLink);
        await page.getByRole("button", { name: "Sign in with magic link" }).click();

        // Race success against known failure surfaces. The verifyOtp action
        // either redirects to /course (success) or back to /auth/magic-link
        // with an `error_description` query (failure). Sequencing waitForURL
        // ahead of error detection used to burn the full 30s timeout on every
        // failed attempt — which made the per-test budget run out before we
        // could try more than once. Racing turns a failure into a sub-second
        // signal so the retries actually get a chance to fire.
        const success = page.waitForURL(/\/course(\/|$)/, { timeout: 15_000 }).then(() => "success" as const);
        const expired = page
          .getByText(/Email link is invalid or has expired/i)
          .waitFor({ state: "visible", timeout: 15_000 })
          .then(() => "expired" as const);
        const rateLimited = page
          .getByText(/rate limit|too many requests/i)
          .waitFor({ state: "visible", timeout: 15_000 })
          .then(() => "rate-limited" as const);
        // All three branches map their rejection to null so a timeout doesn't
        // get recorded as the literal string "timeout" — instead the
        // `outcome ?? unknown(<url>)` fallback below captures the actual page
        // URL, which is far more useful when triaging an unclassified failure.
        const outcome = await Promise.race([
          success.catch(() => null),
          expired.catch(() => null),
          rateLimited.catch(() => null)
        ]);
        if (outcome === "success") {
          return;
        }
        attemptOutcomes.push(outcome ?? `unknown(${page.url()})`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      attemptOutcomes.push(`exception:${message}`);
    }

    if (attempt < maxAttempts) {
      // Jittered backoff: most magic-link failures we see are transient GoTrue
      // races under CI parallelism. A small wait between attempts lets the
      // contention clear without meaningfully extending the happy path
      // (which returns before ever reaching this branch).
      const baseDelayMs = 250 * attempt;
      const jitter = Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitter));
    }
  }

  throw new Error(
    `Failed to sign in with magic link after ${maxAttempts} attempts. Outcomes: ${attemptOutcomes.join("; ")}`
  );
}
export async function generateMagicLink(user: TestingUser): Promise<string> {
  const { data, error } = await generateMagicLinkWithRetry(user.email);
  if (error) throw new Error(`Failed to generate magic link for ${user.email}: ${error.message}`);
  const tokenHash = data.properties?.hashed_token;
  if (!tokenHash) throw new Error(`Failed to generate magic link for ${user.email}: missing token hash`);
  const baseUrl = (process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL ?? "http://localhost:3000").replace(/\/$/, "");
  return `${baseUrl}/auth/magic-link?token_hash=${encodeURIComponent(tokenHash)}`;
}

export async function logMagicLink(users: (TestingUser | undefined)[]) {
  if (process.env.E2E_PRINT_MAGIC_LINKS !== "true") return;
  for (const user of users.filter(Boolean)) {
    try {
      const link = await generateMagicLink(user!);
      console.log(`\nFailed test - login as ${user!.email}: ${link}`);
    } catch (err) {
      console.warn(
        `\nFailed test - could not generate magic link for ${user!.email}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

function normalizeSameSite(sameSite: unknown): "Strict" | "Lax" | "None" | undefined {
  if (typeof sameSite !== "string") return undefined;
  const lower = sameSite.toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none") return "None";
  return undefined;
}

/**
 * Mints a real Supabase SSR session for `testingUser` via `generateLink` + `@supabase/ssr`'s
 * `createServerClient.auth.verifyOtp` (the exact code path `signInWithMagicLinkAction` runs) and
 * injects the resulting cookies directly into the browser context. This skips four full SSR page
 * navigations (`/`, `/auth/magic-link`, `/course`, and two `networkidle` waits) per login while
 * producing byte-identical Supabase SSR cookies.
 */
async function injectSupabaseSessionCookies(page: Page, testingUser: TestingUser): Promise<void> {
  const supabaseUrl = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("injectSupabaseSessionCookies: SUPABASE_URL and SUPABASE_ANON_KEY are required");
  }

  const capturedCookies = await verifyOtpWithRetry(testingUser.email, async () => {
    const cookiesJar: Array<{ name: string; value: string; options?: Record<string, unknown> }> = [];
    const ssrClient = createServerClient<Database>(supabaseUrl, supabaseAnonKey, {
      ...sessionCookieOptions(),
      cookies: {
        getAll() {
          return [];
        },
        setAll(cookiesToSet) {
          for (const c of cookiesToSet) {
            cookiesJar.push(c as { name: string; value: string; options?: Record<string, unknown> });
          }
        }
      }
    });
    const { data: magicLinkData, error: magicLinkError } = await generateMagicLinkWithRetry(testingUser.email);
    if (magicLinkError || !magicLinkData.properties?.hashed_token) {
      return { data: null as never, error: magicLinkError ?? new Error("missing hashed_token") };
    }
    const { data, error } = await ssrClient.auth.verifyOtp({
      token_hash: magicLinkData.properties.hashed_token,
      type: "magiclink"
    });
    if (error || !data.session) {
      return { data: null as never, error: error ?? new Error("no session returned from verifyOtp") };
    }
    if (cookiesJar.length === 0) {
      // setSession triggers SIGNED_IN -> applyServerStorage if verifyOtp didn't flush yet.
      await ssrClient.auth.setSession(data.session);
    }
    if (cookiesJar.length === 0) {
      return { data: null as never, error: new Error("no SSR auth cookies emitted by createServerClient") };
    }
    return { data: cookiesJar, error: null };
  });

  const baseUrl = resolvePlaywrightBaseUrl(page);
  // Clear only prior Supabase auth cookies so switching users in the same context starts clean
  // without wiping any non-auth cookies a test may have set beforehand.
  await page.context().clearCookies({ name: /^sb-/ });

  const nowSec = Math.floor(Date.now() / 1000);
  const playwrightCookies = capturedCookies
    .filter((c) => c.value !== "")
    .map((c) => {
      const opts = c.options ?? {};
      const sameSite = normalizeSameSite(opts.sameSite) ?? "Lax";
      const httpOnly = typeof opts.httpOnly === "boolean" ? opts.httpOnly : false;
      const secure = typeof opts.secure === "boolean" ? opts.secure : baseUrl.startsWith("https://");
      const maxAge = typeof opts.maxAge === "number" ? opts.maxAge : undefined;
      const expires =
        opts.expires instanceof Date
          ? Math.floor(opts.expires.getTime() / 1000)
          : maxAge !== undefined
            ? nowSec + maxAge
            : undefined;
      if (typeof opts.domain === "string" && opts.domain.length > 0) {
        return {
          name: c.name,
          value: c.value,
          domain: opts.domain,
          path: typeof opts.path === "string" ? opts.path : "/",
          httpOnly,
          secure,
          sameSite,
          ...(expires !== undefined ? { expires } : {})
        };
      }
      return {
        name: c.name,
        value: c.value,
        url: baseUrl,
        httpOnly,
        secure,
        sameSite,
        ...(expires !== undefined ? { expires } : {})
      };
    });

  await page.context().addCookies(playwrightCookies);
}

/**
 * Full UI magic-link sign-in flow (`/auth/magic-link` -> `signInWithMagicLinkAction` -> `/course`).
 * Retained for explicit auth-UI coverage (`tests/e2e/auth-magic-link.spec.ts`); general E2E specs
 * use `loginAsUser`, which injects the identical `@supabase/ssr` cookies directly.
 */
export async function loginAsUserViaMagicLink(
  page: Page,
  testingUser: TestingUser,
  course?: Course,
  dismissTimezoneDialog = true
) {
  if (dismissTimezoneDialog) {
    await ensureTimeZonePreferenceInitialized(page);
  }
  await markWhatsNewSeen(testingUser);
  await page.goto("/");
  await signInWithMagicLinkAndRetry(page, testingUser);
  if (course) {
    await page.goto(`/course/${course.id}`, { waitUntil: "domcontentloaded" });
  }
}

export async function loginAsUser(
  page: Page,
  testingUser: TestingUser,
  course?: Course,
  dismissTimezoneDialog = true,
  {
    showWhatsNew = false,
    navigateTo
  }: {
    /**
     * Which "What's new" walkthroughs stay unseen: true for all of them, or a list of ids from
     * WHATS_NEW_IDS. By default every one is marked seen, so none blocks the test.
     */
    showWhatsNew?: boolean | readonly WhatsNewId[];
    /**
     * Optional navigation target after injecting session cookies:
     * - `undefined` (default): navigate to `/course/${course.id}` if `course` is provided, else `/course`.
     * - `string`: navigate directly to that path/URL (skipping the intermediate `/course/${course.id}` load).
     * - `false`: only inject auth cookies and return immediately (for tests that call `page.goto(...)` next).
     */
    navigateTo?: string | false;
  } = {}
) {
  if (dismissTimezoneDialog) {
    await ensureTimeZonePreferenceInitialized(page);
  }
  const unseen = showWhatsNew === true ? ALL_WHATS_NEW_IDS : showWhatsNew === false ? [] : showWhatsNew;
  await Promise.all([
    (async () => {
      await markWhatsNewSeen(testingUser, { except: unseen });
      if (unseen.length > 0) await clearWhatsNewSeen(testingUser, unseen);
    })(),
    injectSupabaseSessionCookies(page, testingUser)
  ]);

  if (navigateTo === false) {
    return;
  }

  const targetUrl = typeof navigateTo === "string" ? navigateTo : course ? `/course/${course.id}` : "/course";
  await page.goto(targetUrl, { waitUntil: "load" });
}

const userIdx = {
  student: 1,
  instructor: 1,
  grader: 1,
  admin: 1
};

/** Canary names and email chosen for one user before its rows are written (bug reporter taint trace). */
type UserCanaryPlan = {
  canary: ResolvedCanary;
  /** Set when the private name was generated rather than chosen by the caller */
  person?: ReturnType<typeof canaryPersonName>;
  /** Set when the pseudonym was generated */
  pseudonym?: ReturnType<typeof canaryPersonName>;
  /** Set when the email was generated */
  emailAnchor?: string;
};

function planUserCanary(
  option: CanaryOption | undefined,
  role: string,
  chosen: { name?: string; public_profile_name?: string; email?: string }
): (UserCanaryPlan & { email?: string }) | null {
  const canary = resolveCanary(option);
  if (!canary) return null;
  const plan: UserCanaryPlan & { email?: string } = { canary };
  if (!chosen.name) plan.person = canaryPersonName();
  if (!chosen.public_profile_name) plan.pseudonym = canaryPersonName();
  if (!chosen.email) {
    // Keep the "<role>-" prefix: seed scripts infer a recycled user's role from it.
    const { email, anchor } = canaryEmail(`${role}-`);
    plan.email = email;
    plan.emailAnchor = anchor;
  }
  return plan;
}

/**
 * Writes the rest of a user's canaries once its profiles exist (sortable and short names, avatars,
 * `users.name`, and optionally GitHub and Discord usernames) and records every value in the canary
 * registry. Values the caller chose are registered as phrases when distinctive enough.
 */
async function applyUserCanary(
  plan: UserCanaryPlan,
  user: {
    user_id: string;
    email: string;
    private_profile_id: string;
    public_profile_id: string;
    private_profile_name: string;
    public_profile_name: string;
  }
): Promise<void> {
  const { canary, person, pseudonym } = plan;
  const privateAvatar = canaryWord();
  const publicAvatar = canaryWord();
  const userAvatar = canaryWord();
  const avatarUrl = (seed: string) => `https://api.dicebear.com/9.x/identicon/svg?seed=${seed}`;
  const privateUpdate = person
    ? {
        sortable_name: person.sortable,
        short_name: person.first,
        avatar_url: avatarUrl(privateAvatar)
      }
    : { avatar_url: avatarUrl(privateAvatar) };
  const { error: privateError } = await supabase
    .from("profiles")
    .update(privateUpdate)
    .eq("id", user.private_profile_id);
  if (privateError) throw new Error(`Failed to write canary profile: ${privateError.message}`);
  const { error: publicError } = await supabase
    .from("profiles")
    .update({ avatar_url: avatarUrl(publicAvatar) })
    .eq("id", user.public_profile_id);
  if (publicError) throw new Error(`Failed to write canary profile: ${publicError.message}`);

  const userUpdate: Database["public"]["Tables"]["users"]["Update"] = {
    name: user.private_profile_name,
    avatar_url: avatarUrl(userAvatar)
  };
  const github = canary.githubUsername ? canaryHandle() : null;
  const discord = canary.discordUsername ? canaryHandle() : null;
  if (github) userUpdate.github_username = github.handle;
  if (discord) userUpdate.discord_username = discord.handle;
  const { error: userError } = await supabase.from("users").update(userUpdate).eq("user_id", user.user_id);
  if (userError) throw new Error(`Failed to write canary user: ${userError.message}`);

  const lower = (w: string) => w.toLowerCase();
  if (person) {
    const anchors = [lower(person.first), lower(person.last)];
    // users.name holds the same value, so the profile entry stands for both.
    registerCanary(canary, person.full, {
      kind: "name",
      column: "profiles.name",
      rowId: user.private_profile_id,
      anchors
    });
    registerCanary(canary, person.sortable, {
      kind: "name",
      column: "profiles.sortable_name",
      rowId: user.private_profile_id,
      anchors
    });
    registerCanary(canary, person.first, {
      kind: "name",
      column: "profiles.short_name",
      rowId: user.private_profile_id,
      anchors: [lower(person.first)]
    });
  } else {
    registerChosenValue(canary, user.private_profile_name, {
      kind: "name",
      column: "profiles.name",
      rowId: user.private_profile_id
    });
  }
  if (pseudonym) {
    registerCanary(canary, pseudonym.full, {
      kind: "name",
      column: "profiles.name",
      rowId: user.public_profile_id,
      realName: user.private_profile_name,
      anchors: [lower(pseudonym.first), lower(pseudonym.last)]
    });
  } else {
    registerChosenValue(canary, user.public_profile_name, {
      kind: "name",
      column: "profiles.name",
      rowId: user.public_profile_id,
      realName: user.private_profile_name
    });
  }
  for (const [seed, column, rowId] of [
    [privateAvatar, "profiles.avatar_url", user.private_profile_id],
    [publicAvatar, "profiles.avatar_url", user.public_profile_id],
    [userAvatar, "users.avatar_url", user.user_id]
  ] as const) {
    registerCanary(canary, avatarUrl(seed), { kind: "handle", column, rowId, anchors: [seed] });
  }
  if (plan.emailAnchor) {
    registerCanary(canary, user.email, {
      kind: "email",
      column: "users.email",
      rowId: user.user_id,
      anchors: [plan.emailAnchor]
    });
  } else {
    registerChosenValue(canary, user.email, { kind: "email", column: "users.email", rowId: user.user_id });
  }
  if (github) {
    registerCanary(canary, github.handle, {
      kind: "handle",
      column: "users.github_username",
      rowId: user.user_id,
      anchors: [github.anchor]
    });
  }
  if (discord) {
    registerCanary(canary, discord.handle, {
      kind: "handle",
      column: "users.discord_username",
      rowId: user.user_id,
      anchors: [discord.anchor]
    });
  }
}
export async function createUserInClass({
  role,
  class_id,
  section_id,
  lab_section_id,
  randomSuffix,
  name,
  public_profile_name: requested_public_profile_name,
  email,
  rateLimitManager,
  useMagicLink = false,
  canary
}: {
  role: "student" | "instructor" | "grader" | "admin";
  class_id: number;
  section_id?: number;
  lab_section_id?: number;
  randomSuffix?: string;
  name?: string;
  public_profile_name?: string;
  email?: string;
  rateLimitManager?: RateLimitManager;
  useMagicLink?: boolean;
  /**
   * Seed canary values for the bug reporter's taint trace: generated names, pseudonym, email,
   * sortable and short names, and avatars become unique canaries recorded in the canary registry.
   * Values passed explicitly are kept. Defaults to on under `BUG_REPORT_TRACE=1`.
   */
  canary?: CanaryOption;
}): Promise<TestingUser> {
  const extra_randomness = randomSuffix ?? Math.random().toString(36).substring(2, 20);
  const workerIndex = process.env.TEST_WORKER_INDEX || "undefined-worker-index";
  const canaryPlan = planUserCanary(canary, role, { name, public_profile_name: requested_public_profile_name, email });
  const resolvedEmail =
    email ?? canaryPlan?.email ?? `${role}-${workerIndex}-${extra_randomness}-${userIdx[role]}@pawtograder.net`;
  const resolvedName = name
    ? name
    : (canaryPlan?.person?.full ?? `${role.charAt(0).toUpperCase()}${role.slice(1)} #${userIdx[role]}Test`);
  const public_profile_name =
    requested_public_profile_name ??
    canaryPlan?.pseudonym?.full ??
    (name
      ? `Pseudonym #${userIdx[role]}`
      : `Pseudonym #${userIdx[role]} ${role.charAt(0).toUpperCase()}${role.slice(1)}`);
  const private_profile_name = `${resolvedName}`;
  userIdx[role]++;
  // Try to create user, if it fails due to existing email, try to get the existing user
  let userId: string | undefined = undefined;
  const tempPassword = useMagicLink
    ? Math.random().toString(36).substring(2, 34)
    : process.env.TEST_PASSWORD || "change-it";
  try {
    const { data: newUserData, error: userError } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).createUser({
      email: resolvedEmail,
      password: tempPassword,
      email_confirm: true
    });
    userId = newUserData?.user?.id;

    if (userError) {
      // Check if error is due to user already existing
      if (userError.message.includes("already exists") || userError.message.includes("already registered")) {
        // Try to get the user by email using getUserByEmail (if available)
        try {
          const { data: existingUserData, error: getUserError } = await supabase
            .from("users")
            .select("*")
            .eq("email", resolvedEmail)
            .single();
          if (getUserError) {
            throw new Error(`Failed to get existing user: ${getUserError.message}`);
          }
          userId = existingUserData.user_id;
        } catch {
          // If getUserByEmail doesn't work, fall back to listing users
          const { data: existingUsers, error: listError } = await supabase.auth.admin.listUsers();
          if (listError) {
            throw new Error(`Failed to list users and retrieve existing user: ${listError.message}`);
          }
          const existingUser = existingUsers.users.find((user) => user.email === resolvedEmail);
          if (existingUser) {
            userId = existingUser.id;
          } else {
            throw new Error(`User creation failed and couldn't find existing user: ${userError.message}`);
          }
        }
      } else {
        // eslint-disable-next-line no-console
        console.error(userError);
        throw new Error(`Failed to create user: ${userError.message}`);
      }
    }
  } catch (e) {
    const error = e as Error;
    if (error.message.includes("A user with this email address has already been registered")) {
      //Refetch, we had a race
      const { data: existingUserData, error: getUserError } = await supabase
        .from("users")
        .select("*")
        .eq("email", resolvedEmail)
        .single();
      if (getUserError) {
        throw new Error(`Failed to get existing user: ${getUserError.message}`);
      }
      userId = existingUserData.user_id;
    } else {
      throw e;
    }
  }
  if (!userId) {
    throw new Error("Failed to create user");
  }
  // Check if user already has a role in this class
  const { data: existingRole, error: roleCheckError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("user_roles", () =>
    supabase
      .from("user_roles")
      .select("private_profile_id, public_profile_id")
      .eq("user_id", userId)
      .eq("class_id", class_id)
  );

  let publicProfileData: { id: string }, privateProfileData: { id: string };

  if (existingRole.length > 0 && !roleCheckError) {
    // User already enrolled in class, get existing profile data. This also
    // covers the real demo class: the create_user_ensure_profiles_and_demo
    // trigger provisions a profile + role for the is_demo class when the auth
    // user is created, so the role already exists here and we just reuse it.
    publicProfileData = { id: existingRole[0].public_profile_id };
    privateProfileData = { id: existingRole[0].private_profile_id };
    // Apply any requested section assignment to the pre-existing role.
    if (section_id || lab_section_id) {
      await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("user_roles", () =>
        supabase
          .from("user_roles")
          .update({
            class_section_id: section_id,
            lab_section_id: lab_section_id
          })
          .eq("user_id", userId)
          .eq("class_id", class_id)
          .select("id")
      );
    }
  } else {
    // Not enrolled (and the trigger didn't provision us — e.g. a normal,
    // non-is_demo class). Create profiles + enrollment ourselves.
    //
    // NOTE: this used to be `else if (class_id !== 1)`, which assumed class 1
    // is always the trigger-provisioned demo class and skipped provisioning
    // for it. On a fresh database the seeder's own (non-demo) class gets id 1,
    // so that skip left every seeded user with no profile/role and the
    // read-back below failed with "Failed to get profile". The existingRole
    // check above already handles the genuine demo-class case, so gating on
    // class_id is both wrong and unnecessary.
    const { data: insertedProfiles, error: profilesError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("profiles", () =>
      supabase
        .from("profiles")
        .insert([
          {
            name: public_profile_name,
            avatar_url: `https://api.dicebear.com/9.x/identicon/svg?seed=${"test-user"}`,
            class_id: class_id,
            is_private_profile: false
          },
          {
            name: private_profile_name,
            avatar_url: `https://api.dicebear.com/9.x/identicon/svg?seed=${"test-private-user"}`,
            class_id: class_id,
            is_private_profile: true
          }
        ])
        .select("id, is_private_profile")
    );
    if (profilesError) {
      throw new Error(`Failed to create profiles: ${profilesError.message}`);
    }
    const newPublicProfileData = insertedProfiles.find((p) => !p.is_private_profile);
    const newPrivateProfileData = insertedProfiles.find((p) => p.is_private_profile);

    if (!newPublicProfileData || !newPrivateProfileData) {
      throw new Error("Failed to create public or private profile");
    }

    publicProfileData = newPublicProfileData;
    privateProfileData = newPrivateProfileData;

    const { error: roleInsertError } = await supabase.from("user_roles").insert({
      user_id: userId,
      class_id: class_id,
      private_profile_id: privateProfileData.id,
      public_profile_id: publicProfileData.id,
      role: role,
      class_section_id: section_id,
      lab_section_id: lab_section_id
    });
    // Check the insert: an unchecked failure here (e.g. a cold PostgREST
    // schema cache on a fresh stack) makes the .single() read-back below find
    // 0 rows and throw the misleading "Failed to get profile" instead of the
    // real cause. Fail loudly at the actual point of failure.
    if (roleInsertError) {
      throw new Error(`Failed to create ${role} user_role in class ${class_id}: ${roleInsertError.message}`);
    }
  }

  // Always return password, magic links will be generated by loginAsUser when needed
  const password = process.env.TEST_PASSWORD || "change-it";

  const created = {
    private_profile_name: private_profile_name,
    public_profile_name: public_profile_name,
    email: resolvedEmail,
    user_id: userId,
    private_profile_id: privateProfileData.id,
    public_profile_id: publicProfileData.id,
    password: password,
    class_id: class_id
  };
  if (canaryPlan) await applyUserCanary(canaryPlan, created);
  return created;
}

// New wrapper function for batch user creation with existing user detection
export async function createUsersInClass(
  userRequests: Array<{
    role: "student" | "instructor" | "grader";
    class_id: number;
    section_id?: number;
    lab_section_id?: number;
    randomSuffix?: string;
    name?: string;
    public_profile_name?: string;
    email?: string;
    rateLimitManager?: RateLimitManager;
    useMagicLink?: boolean;
    /** Seed canary values for the taint trace; see `createUserInClass`. Defaults to on under `BUG_REPORT_TRACE=1`. */
    canary?: CanaryOption;
  }>,
  rateLimitManager?: RateLimitManager
): Promise<TestingUser[]> {
  // Resolve all emails first
  const resolvedRequests = userRequests.map((req) => {
    const roleOrdinal = userIdx[req.role];
    const extra_randomness = req.randomSuffix ?? Math.random().toString(36).substring(2, 20);
    const workerIndex = process.env.TEST_WORKER_INDEX || "undefined-worker-index";
    const canaryPlan = planUserCanary(req.canary, req.role, req);
    const resolvedEmail =
      req.email ?? canaryPlan?.email ?? `${req.role}-${workerIndex}-${extra_randomness}-${roleOrdinal}@pawtograder.net`;
    const resolvedName = req.name
      ? req.name
      : (canaryPlan?.person?.full ?? `${req.role.charAt(0).toUpperCase()}${req.role.slice(1)} #${roleOrdinal}Test`);
    userIdx[req.role]++;

    return {
      ...req,
      resolvedEmail,
      resolvedName,
      roleOrdinal,
      canaryPlan
    };
  });

  // Get all resolved emails
  const emails = resolvedRequests.map((req) => req.resolvedEmail);

  // Check for existing users in one database query
  const { data: existingUsers, error: existingUsersError } = await supabase
    .from("users")
    .select("user_id, email")
    .in("email", emails);

  if (existingUsersError) {
    throw new Error(`Failed to check for existing users: ${existingUsersError.message}`);
  }

  // Create a map of existing users by email
  const existingUsersMap = new Map(existingUsers.map((user) => [user.email, user.user_id]));

  // Process requests in bounded parallel batches (preserving output order).
  const createOne = async (request: (typeof resolvedRequests)[number]): Promise<TestingUser> => {
    const { role, class_id, section_id, lab_section_id, resolvedEmail, resolvedName, useMagicLink = false } = request;

    const public_profile_name =
      request.public_profile_name ??
      request.canaryPlan?.pseudonym?.full ??
      (request.name
        ? `Pseudonym #${request.roleOrdinal}`
        : `Pseudonym #${request.roleOrdinal} ${role.charAt(0).toUpperCase()}${role.slice(1)}`);
    const private_profile_name = resolvedName;

    let userId: string;

    // Check if user already exists
    if (existingUsersMap.has(resolvedEmail)) {
      userId = existingUsersMap.get(resolvedEmail)!;
    } else {
      // Create new user
      const tempPassword = useMagicLink
        ? Math.random().toString(36).substring(2, 34)
        : process.env.TEST_PASSWORD || "change-it";
      try {
        const { data: newUserData, error: userError } = await (
          rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
        ).createUser({
          email: resolvedEmail,
          password: tempPassword,
          email_confirm: true
        });

        if (userError) {
          throw new Error(`Failed to create user ${resolvedEmail}: ${userError.message}`);
        }

        // Handle both possible return structures from createUser
        if (newUserData && "user" in newUserData && newUserData.user) {
          userId = newUserData.user.id;
        } else if (newUserData && "id" in newUserData) {
          userId = (newUserData as unknown as { id: string }).id;
        } else {
          throw new Error("Failed to extract user ID from created user data");
        }
      } catch (e) {
        if ((e as Error).message.includes("email address has already")) {
          //Refetch, we had a race
          const { data: existingUserData, error: getUserError } = await supabase
            .from("users")
            .select("*")
            .eq("email", resolvedEmail)
            .single();
          if (getUserError) {
            throw new Error(`Failed to get existing user: ${getUserError.message}`);
          }
          userId = existingUserData.user_id;
        } else {
          throw new Error(`Failed to create user ${resolvedEmail}: ${(e as Error).message}`);
        }
      }
    }

    // Check if user already has a role in this class
    const { data: existingRole, error: roleCheckError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("user_roles", () =>
      supabase
        .from("user_roles")
        .select("private_profile_id, public_profile_id")
        .eq("user_id", userId)
        .eq("class_id", class_id)
    );

    let publicProfileData: { id: string } | undefined;
    let privateProfileData: { id: string } | undefined;

    if (existingRole.length > 0 && !roleCheckError) {
      // User already enrolled in class, get existing profile data
      publicProfileData = { id: existingRole[0].public_profile_id };
      privateProfileData = { id: existingRole[0].private_profile_id };
      if (section_id || lab_section_id) {
        await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("user_roles", () =>
          supabase
            .from("user_roles")
            .update({
              class_section_id: section_id,
              lab_section_id: lab_section_id
            })
            .eq("user_id", userId)
            .eq("class_id", class_id)
            .select("id")
        );
      }
    } else if (class_id !== 1) {
      // User not enrolled or new class, create both profiles in one insert and enroll
      const { data: insertedProfiles, error: profilesError } = await (
        rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
      ).trackAndLimit("profiles", () =>
        supabase
          .from("profiles")
          .insert([
            {
              name: public_profile_name,
              avatar_url: `https://api.dicebear.com/9.x/identicon/svg?seed=${"test-user"}`,
              class_id: class_id,
              is_private_profile: false
            },
            {
              name: private_profile_name,
              avatar_url: `https://api.dicebear.com/9.x/identicon/svg?seed=${"test-private-user"}`,
              class_id: class_id,
              is_private_profile: true
            }
          ])
          .select("id, is_private_profile")
      );
      if (profilesError) {
        throw new Error(`Failed to create profiles: ${profilesError.message}`);
      }
      const newPublicProfileData = insertedProfiles.find((p) => !p.is_private_profile);
      const newPrivateProfileData = insertedProfiles.find((p) => p.is_private_profile);

      if (!newPublicProfileData || !newPrivateProfileData) {
        throw new Error("Failed to create public or private profile");
      }

      publicProfileData = newPublicProfileData;
      privateProfileData = newPrivateProfileData;

      const { error: roleInsertError } = await supabase.from("user_roles").insert({
        user_id: userId,
        class_id: class_id,
        private_profile_id: privateProfileData.id,
        public_profile_id: publicProfileData.id,
        role: role,
        class_section_id: section_id,
        lab_section_id: lab_section_id
      });
      if (roleInsertError) {
        throw new Error(`Failed to create ${role} user_role in class ${class_id}: ${roleInsertError.message}`);
      }
    } else {
      if (section_id || lab_section_id) {
        await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("user_roles", () =>
          supabase
            .from("user_roles")
            .update({
              class_section_id: section_id,
              lab_section_id: lab_section_id
            })
            .eq("user_id", userId)
            .eq("class_id", class_id)
            .select("id")
        );
      }
      const { data: profileData, error: profileError } = await supabase
        .from("user_roles")
        .select("private_profile_id, public_profile_id")
        .eq("user_id", userId)
        .eq("class_id", class_id)
        .single();
      if (!profileData || profileError) {
        throw new Error(`Failed to get profile: ${profileError?.message}`);
      }
      privateProfileData = { id: profileData.private_profile_id };
      publicProfileData = { id: profileData.public_profile_id };
    }

    // Always return password, magic links will be generated by loginAsUser when needed
    const password = process.env.TEST_PASSWORD || "change-it";

    const created = {
      private_profile_name: private_profile_name,
      public_profile_name: public_profile_name,
      email: resolvedEmail,
      user_id: userId,
      private_profile_id: privateProfileData.id,
      public_profile_id: publicProfileData.id,
      password: password,
      class_id: class_id
    };
    if (request.canaryPlan) await applyUserCanary(request.canaryPlan, created);
    return created;
  };

  const results: TestingUser[] = [];
  const batchSize = 4;
  for (let i = 0; i < resolvedRequests.length; i += batchSize) {
    const batch = resolvedRequests.slice(i, i + batchSize);
    results.push(...(await Promise.all(batch.map(createOne))));
  }

  return results;
}

let repoCounter = 0;
export async function insertPreBakedSubmission({
  student_profile_id,
  assignment_group_id,
  assignment_id,
  class_id,
  repositorySuffix,
  rateLimitManager,
  files
}: {
  student_profile_id?: string;
  assignment_group_id?: number;
  assignment_id: number;
  class_id: number;
  repositorySuffix?: string;
  rateLimitManager?: RateLimitManager;
  /** Override the default single sample.java with custom files (e.g. a multi-file class path). */
  files?: { name: string; contents: string }[];
}): Promise<{
  submission_id: number;
  repository_name: string;
  grading_review_id: number;
}> {
  const test_run_prefix = repositorySuffix ?? getTestRunPrefix();
  const repository = `not-actually/repository-${test_run_prefix}-${repoCounter}`;
  repoCounter++;
  const { data: repositoryDataList, error: repositoryError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("repositories", () =>
    supabase
      .from("repositories")
      .insert({
        assignment_id: assignment_id,
        repository: repository,
        class_id: class_id,
        assignment_group_id,
        profile_id: student_profile_id,
        synced_handout_sha: "none"
      })
      .select("id")
  );
  if (repositoryError) {
    throw new Error(`Failed to create repository: ${repositoryError.message}`);
  }
  const repositoryData = repositoryDataList[0];
  const repository_id = repositoryData?.id;
  if (!repository_id) {
    throw new Error("Failed to create repository id");
  }

  const { data: checkRunDataList, error: checkRunError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("repository_check_runs", () =>
    supabase
      .from("repository_check_runs")
      .insert({
        class_id: class_id,
        repository_id: repository_id,
        check_run_id: 1,
        status: "{}",
        sha: "none",
        commit_message: "none"
      })
      .select("id")
  );
  if (checkRunError) {
    // eslint-disable-next-line no-console
    console.error(checkRunError);
    throw new Error("Failed to create check run");
  }
  const checkRunData = checkRunDataList[0];
  const check_run_id = checkRunData?.id;
  const { data: submissionDataList, error: submissionError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("submissions", () =>
    supabase
      .from("submissions")
      .insert({
        assignment_id: assignment_id,
        profile_id: student_profile_id,
        assignment_group_id: assignment_group_id,
        sha: "none",
        repository: repository,
        run_attempt: 1,
        run_number: 1,
        class_id: class_id,
        repository_check_run_id: check_run_id,
        repository_id: repository_id
      })
      .select("*")
  );
  if (submissionError) {
    // eslint-disable-next-line no-console
    console.error(submissionError);
    throw new Error("Failed to create submission");
  }
  const submissionData = submissionDataList[0];
  const submission_id = submissionData?.id;
  const defaultFiles = [
    {
      name: "sample.java",
      contents: `package com.pawtograder.example.java;

public class Entrypoint {
    public static void main(String[] args) {
        System.out.println("Hello, World!");
    }

  /*
   * This method takes two integers and returns their sum.
   *
   * @param a the first integer
   * @param b the second integer
   * @return the sum of a and b
   */
  public int doMath(int a, int b) {
      return a+b;
  }

  /**
   * This method returns a message, "Hello, World!"
   * @return
   */
  public String getMessage() {

      return "Hello, World!";
  }
}`
    }
  ];
  const filesToInsert = files ?? defaultFiles;
  const { error: submissionFileError } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
    "submission_files",
    () =>
      supabase
        .from("submission_files")
        .insert(
          filesToInsert.map((f) => ({
            name: f.name,
            contents: f.contents,
            class_id: class_id,
            submission_id: submission_id,
            profile_id: student_profile_id,
            assignment_group_id: assignment_group_id
          }))
        )
        .select("id")
  );
  if (submissionFileError) {
    // eslint-disable-next-line no-console
    console.error(submissionFileError);
    throw new Error("Failed to create submission file");
  }
  const { data: graderResultDataList, error: graderResultError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("grader_results", () =>
    supabase
      .from("grader_results")
      .insert({
        submission_id: submission_id,
        score: 5,
        class_id: class_id,
        profile_id: student_profile_id,
        assignment_group_id: assignment_group_id,
        lint_passed: true,
        lint_output: "no lint output",
        lint_output_format: "markdown",
        max_score: 10
      })
      .select("id")
  );
  if (graderResultError) {
    // eslint-disable-next-line no-console
    console.error(graderResultError);
    throw new Error("Failed to create grader result");
  }
  const graderResultData = graderResultDataList[0];
  const { error: graderResultTestError } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
    "grader_result_tests",
    () =>
      supabase
        .from("grader_result_tests")
        .insert([
          {
            score: 5,
            max_score: 5,
            name: "test 1",
            name_format: "text",
            output: "here is a bunch of output\n**wow**",
            output_format: "markdown",
            class_id: class_id,
            student_id: student_profile_id,
            assignment_group_id,
            grader_result_id: graderResultData.id,
            is_released: true
          },
          {
            score: 5,
            max_score: 5,
            name: "test 2",
            name_format: "text",
            output: "here is a bunch of output\n**wow**",
            output_format: "markdown",
            class_id: class_id,
            student_id: student_profile_id,
            assignment_group_id,
            grader_result_id: graderResultData.id,
            is_released: true
          }
        ])
        .select("id")
  );
  if (graderResultTestError) {
    // eslint-disable-next-line no-console
    console.error(graderResultTestError);
    throw new Error("Failed to create grader result test");
  }
  //We add review id's in an AFTER trigger :/
  const { data: submissionWithReviewId, error: submissionWithReviewIdError } = await supabase
    .from("submissions")
    .select("grading_review_id")
    .eq("id", submission_id)
    .single();
  if (submissionWithReviewIdError) {
    // eslint-disable-next-line no-console
    console.error(submissionWithReviewIdError);
    throw new Error("Failed to get submission with review id");
  }
  return {
    submission_id: submission_id,
    repository_name: repository,
    grading_review_id: submissionWithReviewId?.grading_review_id || 0
  };
}

let labSectionIdx = 1;
export async function createLabSectionWithStudents({
  class_id,
  lab_leader,
  lab_leaders,
  day_of_week,
  students,
  start_time,
  end_time,
  name
}: {
  class_id?: number;
  lab_leader?: TestingUser; // Deprecated, use lab_leaders instead
  lab_leaders?: TestingUser[];
  day_of_week: "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday";
  students: TestingUser[];
  start_time?: string;
  end_time?: string;
  name?: string;
}) {
  const lab_section_name = name ?? `Lab #${labSectionIdx} (${day_of_week})`;
  labSectionIdx++;

  // Support both old lab_leader and new lab_leaders for backwards compatibility
  const leaders = lab_leaders || (lab_leader ? [lab_leader] : []);
  if (leaders.length === 0) {
    throw new Error("At least one lab leader is required");
  }

  const { data: labSectionData, error: labSectionError } = await supabase
    .from("lab_sections")
    .insert({
      name: lab_section_name,
      day_of_week: day_of_week,
      class_id: class_id || 1,
      start_time: start_time ?? "10:00",
      end_time: end_time ?? "11:00"
    })
    .select("*")
    .single();
  if (labSectionError) {
    throw new Error(`Failed to create lab section: ${labSectionError.message}`);
  }
  const lab_section_id = labSectionData.id;

  // Insert lab section leaders into junction table
  if (leaders.length > 0) {
    const { error: leadersError } = await supabase.from("lab_section_leaders").insert(
      leaders.map((leader) => ({
        lab_section_id: lab_section_id,
        profile_id: leader.private_profile_id,
        class_id: class_id || 1
      }))
    );
    if (leadersError) {
      throw new Error(`Failed to create lab section leaders: ${leadersError.message}`);
    }
  }

  for (const student of students) {
    await supabase
      .from("user_roles")
      .update({
        lab_section_id: lab_section_id
      })
      .eq("private_profile_id", student.private_profile_id);
  }
  return labSectionData;
}

export async function insertOfficeHoursQueue({ class_id, name }: { class_id: number; name: string }) {
  const { data: officeHoursQueueData, error: officeHoursQueueError } = await supabase
    .from("help_queues")
    .insert({
      class_id: class_id,
      name: name,
      description: "This is a test office hours queue for E2E testing",
      depth: 1,
      available: true,
      queue_type: "video"
    })
    .select("id")
    .single();
  if (officeHoursQueueError) {
    throw new Error(`Failed to create office hours queue: ${officeHoursQueueError.message}`);
  }
  return officeHoursQueueData;
}

/**
 * Put a TA/instructor "on duty" on a help queue. The student-facing New
 * Request button is disabled unless at least one queue has active staff
 * (components/help-queue/office-hours-header.tsx), so seeded office-hours
 * flows that must CREATE requests need this.
 */
export async function insertHelpQueueAssignment({
  class_id,
  help_queue_id,
  ta_profile_id
}: {
  class_id: number;
  help_queue_id: number;
  ta_profile_id: string;
}): Promise<void> {
  const { error } = await supabase.from("help_queue_assignments").insert({
    class_id,
    help_queue_id,
    ta_profile_id,
    is_active: true,
    started_at: new Date().toISOString(),
    ended_at: null,
    max_concurrent_students: 1
  });
  if (error) {
    throw new Error(`Failed to assign staff to help queue: ${error.message}`);
  }
}

/**
 * Seed a help request directly in the DB (office-hours.test.tsx creates them
 * through the UI; a11y evidence/agent seeding needs them pre-existing).
 * Uses the class's auto-created "office-hours" queue unless `help_queue_id`
 * is given, and links the student via help_request_students. Pass
 * `active_staff_profile_id` to also put that user on duty so the New Request
 * button is enabled for students.
 */
export async function insertHelpRequest({
  class_id,
  student_profile_id,
  request,
  help_queue_id,
  status = "open",
  active_staff_profile_id,
  canary
}: {
  class_id: number;
  student_profile_id: string;
  request: string;
  help_queue_id?: number;
  status?: "open" | "in_progress" | "resolved" | "closed";
  active_staff_profile_id?: string;
  /** Record `request` in the taint trace's canary registry. Defaults to on under `BUG_REPORT_TRACE=1`. */
  canary?: CanaryOption;
}): Promise<{ id: number; help_queue_id: number }> {
  let queueId = help_queue_id;
  if (!queueId) {
    const { data: queue, error: queueError } = await supabase
      .from("help_queues")
      .select("id")
      .eq("class_id", class_id)
      .eq("name", "office-hours")
      .single();
    if (queueError || !queue) {
      throw new Error(`Failed to find office hours queue: ${queueError?.message ?? "not found"}`);
    }
    queueId = queue.id;
  }

  const { data: helpRequest, error: requestError } = await supabase
    .from("help_requests")
    .insert({
      class_id,
      help_queue: queueId,
      request,
      status,
      created_by: student_profile_id,
      is_private: false,
      location_type: "remote"
    })
    .select("id")
    .single();
  if (requestError || !helpRequest) {
    throw new Error(`Failed to create help request: ${requestError?.message ?? "no row"}`);
  }
  const resolvedCanary = resolveCanary(canary);
  if (resolvedCanary) {
    registerChosenValue(resolvedCanary, request, {
      kind: "free_text",
      column: "help_requests.request",
      rowId: helpRequest.id
    });
  }

  const { error: studentLinkError } = await supabase.from("help_request_students").insert({
    class_id,
    help_request_id: helpRequest.id,
    profile_id: student_profile_id
  });
  if (studentLinkError) {
    throw new Error(`Failed to link student to help request: ${studentLinkError.message}`);
  }

  if (active_staff_profile_id) {
    await insertHelpQueueAssignment({ class_id, help_queue_id: queueId, ta_profile_id: active_staff_profile_id });
  }

  return { id: helpRequest.id, help_queue_id: queueId };
}
const assignmentIdx = {
  lab: 1,
  assignment: 1
};
/**
 * Same enum as supabase/functions/_shared/repoCreationStrategy.AssignmentRepoMode,
 * re-declared here to avoid pulling Deno-shaped imports into the Node test runtime.
 */
export type AssignmentRepoMode =
  | "none"
  | "template_only_staff"
  | "template_with_student_forks"
  | "fork_from_prior_assignment"
  | "no_submission";

export async function insertAssignment({
  due_date,
  suggested_due_date,
  lab_due_date_offset,
  allow_not_graded_submissions,
  permit_empty_submissions,
  class_id,
  rateLimitManager,
  name,
  regrade_deadline,
  release_date,
  grader_pseudonymous_mode,
  show_leaderboard,
  group_config,
  min_group_size,
  max_group_size,
  group_formation_deadline,
  assignment_slug,
  repo_mode,
  source_assignment_id,
  protect_block_force_push,
  protect_require_pull_request,
  protect_required_reviewers,
  assignment_type,
  git_provider,
  skip_repo_setup = true
}: {
  due_date: string;
  suggested_due_date?: string;
  lab_due_date_offset?: number;
  allow_not_graded_submissions?: boolean;
  permit_empty_submissions?: boolean;
  class_id: number;
  rateLimitManager?: RateLimitManager;
  name?: string;
  regrade_deadline?: string | null;
  release_date?: string;
  grader_pseudonymous_mode?: boolean;
  show_leaderboard?: boolean;
  group_config?: "individual" | "groups" | "both";
  min_group_size?: number | null;
  max_group_size?: number | null;
  group_formation_deadline?: string | null;
  /** When set, used as assignments.slug instead of the global assignment index (avoids parallel E2E collisions). */
  assignment_slug?: string;
  /**
   * One of the five repo modes. Defaults to undefined (DB default
   * 'template_only_staff'), so legacy callers behave identically.
   */
  repo_mode?: AssignmentRepoMode;
  /**
   * Required (and only allowed) when repo_mode = 'fork_from_prior_assignment'.
   * Must reference an assignment in the same class.
   */
  source_assignment_id?: number | null;
  /**
   * Assessment type discriminator. Defaults to undefined (DB default 'code'), so legacy
   * callers behave identically. Required for exam/quiz fixtures: exam_create and
   * exam_upsert_questions_and_regions reject an assignment that is not of type 'quiz' or
   * 'exam', so a fixture left at the 'code' default cannot author an assessment.
   */
  assignment_type?: "code" | "quiz" | "exam" | "survey";
  /** Defaults match DB defaults (true / false / 0). Forbidden for none/no_submission modes. */
  protect_block_force_push?: boolean;
  protect_require_pull_request?: boolean;
  protect_required_reviewers?: number;
  /**
   * Defaults to undefined (DB default 'github'). 'forgejo' needs the class's cloud-workspaces flag
   * on, and leaves template_repo null: the host is locked once a handout exists.
   */
  git_provider?: "github" | "forgejo";
  /**
   * Defaults to true: E2E fixture seeding writes synthetic repo pointers directly and should not
   * enqueue background handout/solution setup jobs unless a test explicitly opts in.
   */
  skip_repo_setup?: boolean;
}): Promise<Assignment & { rubricParts: RubricPart[]; rubricChecks: RubricCheck[] }> {
  const currentAssignmentIdx = assignmentIdx.assignment;
  const title = name ?? `Assignment #${currentAssignmentIdx}Test`;
  assignmentIdx.assignment++;
  const { data: selfReviewSettingDataList, error: selfReviewSettingError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("assignment_self_review_settings", () =>
    supabase
      .from("assignment_self_review_settings")
      .insert({
        class_id: class_id,
        enabled: true,
        deadline_offset: 2,
        allow_early: true
      })
      .select("id")
  );
  if (selfReviewSettingError) {
    throw new Error(`Failed to create self review setting: ${selfReviewSettingError.message}`);
  }
  const selfReviewSettingData = selfReviewSettingDataList[0];
  const self_review_setting_id = selfReviewSettingData.id;
  const slug = assignment_slug ?? `assignment-${currentAssignmentIdx}`;
  // template_repo lives outside repo-mode (every assignment has a handout for
  // staff) for everything EXCEPT the explicitly-no-repo modes, where the
  // DB constraint is happier with a null template_repo.
  if (
    repo_mode === "fork_from_prior_assignment" &&
    (source_assignment_id === undefined || source_assignment_id === null)
  ) {
    throw new Error("insertAssignment: source_assignment_id is required when repo_mode='fork_from_prior_assignment'");
  }
  const noRepoMode = repo_mode === "none" || repo_mode === "no_submission";
  // assignments_no_protection_when_no_repo requires the protect_* fields be
  // false/false/0 when repo_mode is none/no_submission. The DB column defaults
  // are true/false/0, so we must explicitly zero them out for no-repo modes
  // — otherwise the insert violates the check constraint.
  const protectionFields = noRepoMode
    ? {
        protect_block_force_push: false,
        protect_require_pull_request: false,
        protect_required_reviewers: 0
      }
    : {
        ...(protect_block_force_push !== undefined ? { protect_block_force_push } : {}),
        ...(protect_require_pull_request !== undefined ? { protect_require_pull_request } : {}),
        ...(protect_required_reviewers !== undefined ? { protect_required_reviewers } : {})
      };
  const insertPayload = {
    title: title,
    description: "This is a test assignment for E2E testing",
    due_date: due_date,
    suggested_due_date: suggested_due_date ?? null,
    minutes_due_after_lab: lab_due_date_offset,
    template_repo: noRepoMode || git_provider === "forgejo" ? null : TEST_HANDOUT_REPO,
    autograder_points: 100,
    total_points: 100,
    max_late_tokens: 10,
    release_date: release_date ?? addDays(new Date(), -1).toUTCString(),
    class_id: class_id,
    slug,
    group_config: group_config ?? "individual",
    min_group_size: min_group_size ?? null,
    max_group_size: max_group_size ?? null,
    group_formation_deadline: group_formation_deadline ?? null,
    allow_not_graded_submissions: allow_not_graded_submissions || false,
    permit_empty_submissions: permit_empty_submissions ?? true,
    self_review_setting_id: self_review_setting_id,
    regrade_deadline: regrade_deadline,
    grader_pseudonymous_mode: grader_pseudonymous_mode || false,
    show_leaderboard: show_leaderboard || false,
    ...(assignment_type !== undefined ? { assignment_type } : {}),
    ...(git_provider !== undefined ? { git_provider } : {}),
    ...(repo_mode !== undefined ? { repo_mode } : {}),
    ...(repo_mode === "fork_from_prior_assignment" ? { source_assignment_id: source_assignment_id ?? null } : {}),
    skip_repo_setup,
    ...protectionFields
  };
  const { data: insertedAssignmentData, error: assignmentError } = await supabase
    .from("assignments")
    .insert(insertPayload)
    .select("id")
    .single();
  if (assignmentError) {
    throw new Error(`Failed to create assignment: ${assignmentError.message}`);
  }
  const { data: assignmentDataList } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
    "assignments",
    () => supabase.from("assignments").select("*").eq("id", insertedAssignmentData.id)
  );
  const assignmentData = assignmentDataList[0];
  if (!assignmentData) {
    throw new Error("Failed to get assignment");
  }
  await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("autograder", () =>
    supabase
      .from("autograder")
      .update({
        config: { submissionFiles: { files: ["**/*.java", "**/*.py", "**/*.arr", "**/*.ts"], testFiles: [] } }
      })
      .eq("id", assignmentData.id)
      .select("id")
  );

  const partsData = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("rubric_parts", () =>
    supabase
      .from("rubric_parts")
      .insert([
        {
          class_id: class_id,
          name: "Self Review",
          description: "Self review rubric",
          ordinal: 0,
          rubric_id: assignmentData.self_review_rubric_id || 0,
          assignment_id: assignmentData.id
        },
        {
          class_id: class_id,
          name: "Grading Review Part 1",
          description: "Grading review rubric, part 1",
          ordinal: 1,
          rubric_id: assignmentData.grading_rubric_id || 0,
          assignment_id: assignmentData.id
        },
        {
          class_id: class_id,
          name: "Grading Review Part 2",
          description: "Grading review rubric, part 2",
          ordinal: 2,
          rubric_id: assignmentData.grading_rubric_id || 0,
          assignment_id: assignmentData.id
        }
      ])
      .select("*")
  );
  if (partsData.error) {
    throw new Error(`Failed to create rubric parts: ${partsData.error.message}`);
  }
  const self_review_part = partsData.data?.find((p) => p.name === "Self Review");
  const grading_review_part = partsData.data?.find((p) => p.name === "Grading Review Part 1");
  const grading_review_part_2 = partsData.data?.find((p) => p.name === "Grading Review Part 2");

  if (!self_review_part) {
    throw new Error("Failed to find 'Self Review' rubric part");
  }
  if (!grading_review_part) {
    throw new Error("Failed to find 'Grading Review Part 1' rubric part");
  }
  if (!grading_review_part_2) {
    throw new Error("Failed to find 'Grading Review Part 2' rubric part");
  }

  const self_review_part_id = self_review_part.id;
  const grading_review_part_id = grading_review_part.id;
  const grading_review_part_2_id = grading_review_part_2.id;
  const criteriaData = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("rubric_criteria", () =>
    supabase
      .from("rubric_criteria")
      .insert([
        {
          class_id: class_id,
          name: "Self Review Criteria",
          description: "Criteria for self review evaluation",
          ordinal: 0,
          total_points: 10,
          is_additive: true,
          rubric_part_id: self_review_part_id || 0,
          rubric_id: assignmentData.self_review_rubric_id || 0,
          assignment_id: assignmentData.id
        },
        {
          class_id: class_id,
          name: "Grading Review Criteria",
          description: "Criteria for grading review evaluation",
          ordinal: 0,
          total_points: 20,
          is_additive: true,
          rubric_part_id: grading_review_part_id || 0,
          rubric_id: assignmentData.grading_rubric_id || 0,
          assignment_id: assignmentData.id
        },
        {
          class_id: class_id,
          name: "Grading Review Criteria 2",
          description: "Criteria for grading review evaluation, part 2",
          ordinal: 1,
          total_points: 20,
          is_additive: true,
          rubric_part_id: grading_review_part_2_id || 0,
          rubric_id: assignmentData.grading_rubric_id || 0,
          assignment_id: assignmentData.id
        }
      ])
      .select("id, name")
  );
  if (criteriaData.error) {
    throw new Error(`Failed to create rubric criteria: ${criteriaData.error.message}`);
  }

  // Create a lookup map from criterion name to ID for robust, order-independent access
  const criteriaByName = (criteriaData.data || []).reduce(
    (acc, criterion) => {
      acc[criterion.name] = criterion.id;
      return acc;
    },
    {} as Record<string, number>
  );

  const selfReviewCriteriaId = criteriaByName["Self Review Criteria"];
  const gradingReviewCriteriaId = criteriaByName["Grading Review Criteria"];
  const gradingReviewCriteriaId2 = criteriaByName["Grading Review Criteria 2"];

  // Validate that all expected criteria were found
  if (!selfReviewCriteriaId) {
    throw new Error("Failed to find 'Self Review Criteria' criterion");
  }
  if (!gradingReviewCriteriaId) {
    throw new Error("Failed to find 'Grading Review Criteria' criterion");
  }
  if (!gradingReviewCriteriaId2) {
    throw new Error("Failed to find 'Grading Review Criteria 2' criterion");
  }
  const { data: rubricChecksData, error: rubricChecksError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("rubric_checks", () =>
    supabase
      .from("rubric_checks")
      .insert([
        {
          rubric_criteria_id: selfReviewCriteriaId || 0,
          name: "Self Review Check 1",
          description: "First check for self review",
          ordinal: 0,
          points: 5,
          is_annotation: true,
          is_comment_required: false,
          class_id: class_id,
          is_required: true,
          assignment_id: assignmentData.id,
          rubric_id: assignmentData.self_review_rubric_id || 0
        },
        {
          rubric_criteria_id: selfReviewCriteriaId || 0,
          name: "Self Review Check 2",
          description: "Second check for self review",
          ordinal: 1,
          points: 5,
          is_annotation: false,
          is_comment_required: false,
          class_id: class_id,
          is_required: true,
          assignment_id: assignmentData.id,
          rubric_id: assignmentData.self_review_rubric_id || 0
        },
        {
          rubric_criteria_id: gradingReviewCriteriaId || 0,
          name: "Grading Review Check 1",
          description: "First check for grading review",
          ordinal: 0,
          points: 10,
          is_annotation: true,
          is_comment_required: false,
          class_id: class_id,
          is_required: true,
          assignment_id: assignmentData.id,
          rubric_id: assignmentData.grading_rubric_id || 0
        },
        {
          rubric_criteria_id: gradingReviewCriteriaId || 0,
          name: "Grading Review Check 2",
          description: "Second check for grading review",
          ordinal: 1,
          points: 10,
          is_annotation: false,
          is_comment_required: false,
          class_id: class_id,
          is_required: true,
          assignment_id: assignmentData.id,
          rubric_id: assignmentData.grading_rubric_id || 0
        },
        {
          rubric_criteria_id: gradingReviewCriteriaId2 || 0,
          name: "Grading Review Check 3",
          description: "Third check for grading review",
          ordinal: 2,
          points: 10,
          is_annotation: false,
          is_comment_required: false,
          class_id: class_id,
          is_required: true,
          assignment_id: assignmentData.id,
          rubric_id: assignmentData.grading_rubric_id || 0
        }
      ])
      .select("*")
  );
  if (rubricChecksError) {
    throw new Error(`Failed to create rubric checks: ${rubricChecksError.message}`);
  }

  return { ...assignmentData, rubricParts: partsData.data, rubricChecks: rubricChecksData };
}

/**
 * Patch repo-config columns on an existing assignment. Use when a test needs
 * to flip an assignment to a different repo_mode after creation (e.g. set
 * source_assignment_id once the prior assignment exists).
 *
 * Honors the same DB constraints as insertAssignment: protection fields are
 * only allowed when the (final) repo_mode is not none/no_submission, and
 * source_assignment_id must be paired with fork_from_prior_assignment.
 */
export async function updateAssignmentRepoConfig(
  assignmentId: number,
  fields: {
    repo_mode?: AssignmentRepoMode;
    source_assignment_id?: number | null;
    protect_block_force_push?: boolean;
    protect_require_pull_request?: boolean;
    protect_required_reviewers?: number;
    /** When set, also clears/sets template_repo. Useful when flipping to/from a no-repo mode. */
    template_repo?: string | null;
  }
): Promise<void> {
  const payload: Record<string, unknown> = {};
  if (fields.repo_mode !== undefined) payload.repo_mode = fields.repo_mode;
  if (fields.source_assignment_id !== undefined) payload.source_assignment_id = fields.source_assignment_id;
  if (fields.protect_block_force_push !== undefined) payload.protect_block_force_push = fields.protect_block_force_push;
  if (fields.protect_require_pull_request !== undefined)
    payload.protect_require_pull_request = fields.protect_require_pull_request;
  if (fields.protect_required_reviewers !== undefined)
    payload.protect_required_reviewers = fields.protect_required_reviewers;
  if (fields.template_repo !== undefined) payload.template_repo = fields.template_repo;
  if (Object.keys(payload).length === 0) return;
  const { error } = await supabase.from("assignments").update(payload).eq("id", assignmentId);
  if (error) {
    throw new Error(`Failed to update assignment ${assignmentId} repo config: ${error.message}`);
  }
}

export async function insertSubmissionViaAPI({
  student_profile_id,
  assignment_group_id,
  sha,
  commit_message,
  triggered_by,
  assignment_id = 1,
  class_id,
  repositorySuffix,
  timestampOverride,
  rateLimitManager
}: {
  student_profile_id?: string;
  assignment_group_id?: number;
  sha?: string;
  commit_message?: string;
  triggered_by?: string;
  assignment_id?: number;
  class_id: number;
  repositorySuffix?: string;
  timestampOverride?: number;
  rateLimitManager?: RateLimitManager;
}): Promise<{
  submission_id: number;
  repository_name: string;
}> {
  const test_run_batch = repositorySuffix ?? "abcd" + Math.random().toString(36).substring(2, 15);
  const workerIndex = process.env.TEST_WORKER_INDEX || "undefined-worker-index";
  const timestamp = timestampOverride ?? Date.now();
  const studentId = student_profile_id?.slice(0, 8) || "no-student";
  const assignmentStr = assignment_id || 1;
  const repository = `pawtograder-playground/test-e2e-student-repo-java--${test_run_batch}-${workerIndex}-${assignmentStr}-${studentId}-${timestamp}`;
  const { data: repositoryDataList, error: repositoryError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("repositories", () =>
    supabase
      .from("repositories")
      .insert({
        assignment_id: assignment_id,
        repository: repository,
        class_id: class_id,
        assignment_group_id,
        profile_id: student_profile_id,
        synced_handout_sha: "none"
      })
      .select("id")
  );
  if (repositoryError) {
    throw new Error(`Failed to create repository: ${repositoryError.message}`);
  }
  const repositoryData = repositoryDataList[0];
  const repository_id = repositoryData?.id;

  const { data: checkRunDataList, error: checkRunError } = await (
    rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
  ).trackAndLimit("repository_check_runs", () =>
    supabase
      .from("repository_check_runs")
      .insert({
        class_id: class_id,
        repository_id: repository_id,
        check_run_id: 1,
        status: "{}",
        sha: sha || "HEAD",
        commit_message: commit_message || "none",
        triggered_by
      })
      .select("id")
  );
  if (checkRunError) {
    // eslint-disable-next-line no-console
    console.error(checkRunError);
    throw new Error("Failed to create check run");
  }
  const checkRunData = checkRunDataList[0];
  const check_run_id = checkRunData?.id;
  if (!check_run_id) {
    throw new Error("Failed to create check run id");
  }
  // Prepare a JWT token to invoke the edge function
  const payload = {
    repository: repository,
    sha: sha || "HEAD",
    workflow_ref: ".github/workflows/grade.yml-e2e-test",
    run_id: 1,
    run_attempt: 1
  };
  const header = {
    alg: "RS256",
    typ: "JWT",
    kid: process.env.END_TO_END_SECRET || "not-a-secret"
  };
  const token_str =
    Buffer.from(JSON.stringify(header)).toString("base64") +
    "." +
    Buffer.from(JSON.stringify(payload)).toString("base64") +
    ".";
  const { data, error } = await supabase.functions.invoke("autograder-create-submission", {
    headers: {
      Authorization: token_str
    }
  });
  if (error) {
    // Non-2xx response — try to extract structured error details from the response body
    if (error.context instanceof Response) {
      const rawBody = await error.context.text().catch(() => "");
      if (rawBody) {
        try {
          const body = JSON.parse(rawBody) as { error?: { details?: unknown } };
          if (body?.error?.details) {
            throw new Error(String(body.error.details));
          }
        } catch (e) {
          if (e instanceof Error && !(e instanceof SyntaxError)) throw e;
        }
      }
    }
    throw new Error(`Failed to create submission: ${error.message}`);
  }
  if (data == null) {
    throw new Error("Failed to create submission, no data returned");
  }
  if ("error" in data) {
    if (typeof data.error === "object" && data.error && "details" in data.error) {
      const details = String((data.error as { details: string }).details);
      if (details.length > 0) {
        throw new Error(details);
      }
    }
    throw new Error("Failed to create submission");
  }

  if (!("submission_id" in data) || typeof data.submission_id !== "number") {
    throw new Error("Failed to create submission, invalid response");
  }

  return {
    repository_name: repository,
    submission_id: (data as { submission_id: number }).submission_id
  };
}

export type GradingScriptResult = {
  ret_code: number;
  output: string;
  execution_time: number;
  feedback: {
    score?: number;
    max_score?: number;
    output: {
      hidden?: { output: string; output_format?: "text" | "markdown" | "ansi" };
      visible?: { output: string; output_format?: "text" | "markdown" | "ansi" };
      after_due_date?: { output: string; output_format?: "text" | "markdown" | "ansi" };
      after_published?: { output: string; output_format?: "text" | "markdown" | "ansi" };
    };
    lint: {
      status: "pass" | "fail";
      output: string;
      output_format?: "text" | "markdown" | "ansi";
    };
    tests: {
      score?: number;
      max_score?: number;
      name: string;
      name_format?: "text" | "markdown" | "ansi";
      output: string;
      output_format?: "text" | "markdown" | "ansi";
      hidden_output?: string;
      hidden_output_format?: "text" | "markdown" | "ansi";
      part?: string;
      hide_until_released?: boolean;
    }[];
  };
  grader_sha: string;
  action_ref: string;
  action_repository: string;
};

export type GradeResponse = {
  is_ok: boolean;
  message: string;
  details_url: string;
  artifacts?: {
    name: string;
    path: string;
    token: string;
  }[];
  supabase_url: string;
  supabase_anon_key: string;
};

/**
 * Submits feedback for a submission via the autograder-submit-feedback edge function.
 * This simulates what the grading script does after grading completes.
 */
export async function submitFeedbackViaAPI({
  repository,
  sha,
  run_id = 1,
  run_attempt = 1,
  feedback
}: {
  repository: string;
  sha: string;
  run_id?: number;
  run_attempt?: number;
  feedback: GradingScriptResult;
}): Promise<GradeResponse> {
  // Prepare a JWT token to invoke the edge function (same format as insertSubmissionViaAPI)
  const payload = {
    repository: repository,
    sha: sha,
    workflow_ref: ".github/workflows/grade.yml-e2e-test",
    run_id: run_id,
    run_attempt: run_attempt
  };
  const header = {
    alg: "RS256",
    typ: "JWT",
    kid: process.env.END_TO_END_SECRET || "not-a-secret"
  };
  const token_str =
    Buffer.from(JSON.stringify(header)).toString("base64") +
    "." +
    Buffer.from(JSON.stringify(payload)).toString("base64") +
    ".";

  const { data, error } = await supabase.functions.invoke("autograder-submit-feedback", {
    headers: {
      Authorization: token_str
    },
    body: feedback
  });

  if (error) {
    throw new Error(`Failed to submit feedback: ${error.message}`);
  }

  if (data == null) {
    throw new Error("Failed to submit feedback, no data returned");
  }

  if ("error" in data) {
    if (typeof data.error === "object" && data.error && "details" in data.error) {
      const details = String((data.error as { details: string }).details);
      if (details.length > 0) {
        throw new Error(details);
      }
    }
    throw new Error("Failed to submit feedback");
  }

  return data as GradeResponse;
}

/**
 * Creates a sample GradingScriptResult with reasonable test data
 */
export function createSampleGradingResult(overrides?: Partial<GradingScriptResult>): GradingScriptResult {
  return {
    ret_code: 0,
    output: "Grading completed successfully",
    execution_time: 5000,
    grader_sha: "abc123gradersha",
    action_ref: "main",
    action_repository: "pawtograder/assignment-action",
    feedback: {
      score: 85,
      max_score: 100,
      output: {
        visible: {
          output: "All visible tests passed!",
          output_format: "text"
        },
        hidden: {
          output: "Hidden test details here",
          output_format: "text"
        }
      },
      lint: {
        status: "pass",
        output: "No linting errors found",
        output_format: "text"
      },
      tests: [
        {
          name: "Test 1 - Basic functionality",
          score: 25,
          max_score: 25,
          output: "Test passed successfully",
          output_format: "text",
          part: "Part A"
        },
        {
          name: "Test 2 - Edge cases",
          score: 20,
          max_score: 25,
          output: "Partial credit: missed one edge case",
          output_format: "text",
          part: "Part A"
        },
        {
          name: "Test 3 - Performance",
          score: 25,
          max_score: 25,
          output: "Performance within acceptable limits",
          output_format: "text",
          part: "Part B"
        },
        {
          name: "Test 4 - Hidden test",
          score: 15,
          max_score: 25,
          output: "Hidden test result",
          output_format: "text",
          hidden_output: "Detailed hidden output for instructors",
          hidden_output_format: "text",
          hide_until_released: true,
          part: "Part B"
        }
      ]
    },
    ...overrides
  };
}

export async function createDueDateException(
  assignment_id: number,
  student_profile_id: string,
  class_id: number,
  hoursExtension: number
) {
  const { data: exceptionData, error: exceptionError } = await supabase
    .from("assignment_due_date_exceptions")
    .insert({
      class_id: class_id,
      assignment_id: assignment_id,
      student_id: student_profile_id,
      creator_id: student_profile_id,
      hours: hoursExtension,
      minutes: 0,
      tokens_consumed: Math.ceil(hoursExtension / 24)
    })
    .select("*")
    .single();

  if (exceptionError) {
    throw new Error(`Failed to create due date exception: ${exceptionError.message}`);
  }
  return exceptionData;
}

export async function createRegradeRequest(
  submission_id: number,
  assignment_id: number,
  student_profile_id: string,
  grader_profile_id: string,
  rubric_check_id: number,
  class_id: number,
  status: "draft" | "opened" | "resolved" | "escalated" | "closed",
  options?: {
    commentPoints?: number;
    initialPoints?: number;
    resolvedPoints?: number;
    closedPoints?: number;
  }
) {
  const target_student_profile_id = await resolveTargetStudentProfileIdForRubricComment(
    supabase,
    submission_id,
    rubric_check_id
  );
  // First create a submission comment to reference
  const { data: commentData, error: commentError } = await supabase
    .from("submission_comments")
    .insert({
      submission_id: submission_id,
      author: grader_profile_id,
      comment: "Test comment for regrade request",
      points: options?.commentPoints ?? Math.floor(Math.random() * 10),
      class_id: class_id,
      rubric_check_id,
      released: true,
      target_student_profile_id
    })
    .select("*")
    .single();

  if (commentError) {
    throw new Error(`Failed to create submission comment: ${commentError.message}`);
  }

  const nowIso = new Date().toISOString();
  const openedAt = status === "draft" ? null : nowIso;
  const resolvedBy = status === "resolved" || status === "closed" ? grader_profile_id : null;
  const resolvedAt = status === "resolved" || status === "closed" ? nowIso : null;
  const escalatedAt = status === "escalated" ? nowIso : null;
  const escalatedBy = status === "escalated" ? student_profile_id : null;

  const { data: regradeData, error: regradeError } = await supabase
    .from("submission_regrade_requests")
    .insert({
      submission_id: submission_id,
      class_id: class_id,
      assignment_id: assignment_id,
      opened_at: openedAt,
      created_by: student_profile_id,
      assignee: grader_profile_id,
      closed_by: status === "closed" ? grader_profile_id : null,
      closed_at: status === "closed" ? nowIso : null,
      status: status,
      resolved_by: resolvedBy,
      resolved_at: resolvedAt,
      escalated_at: escalatedAt,
      escalated_by: escalatedBy,
      submission_comment_id: commentData.id, // Reference the comment we just created
      initial_points: options?.initialPoints ?? Math.floor(Math.random() * 100),
      resolved_points:
        status === "resolved" || status === "closed"
          ? (options?.resolvedPoints ?? Math.floor(Math.random() * 100))
          : null,
      closed_points: status === "closed" ? (options?.closedPoints ?? Math.floor(Math.random() * 100)) : null,
      last_updated_at: nowIso
    })
    .select("*")
    .single();

  if (regradeError) {
    throw new Error(`Failed to create regrade request: ${regradeError.message}`);
  }
  //Update the comment to reference the regrade request
  const { error: commentUpdateError } = await supabase
    .from("submission_comments")
    .update({ regrade_request_id: regradeData.id })
    .eq("id", commentData.id);
  if (commentUpdateError) {
    throw new Error(`Failed to update submission comment: ${commentUpdateError.message}`);
  }

  return regradeData;
}

export async function gradeSubmission(
  grading_review_id: number,
  grader_profile_id: string,
  isCompleted: boolean,
  options?: {
    checkApplyChance?: number; // Probability (0-1) that non-required checks are applied
    pointsRandomizer?: () => number; // Function to generate random points (0-1)
    fileSelectionRandomizer?: () => number; // Function to select file index (0-1)
    lineNumberRandomizer?: () => number; // Function to generate line numbers (returns 1-5)
    rateLimitManager?: RateLimitManager;
  }
) {
  // Get the submission review details to find the rubric and submission
  const { data: reviewInfo, error: reviewError } = await supabase
    .from("submission_reviews")
    .select("id, submission_id, rubric_id, class_id")
    .eq("id", grading_review_id)
    .single();

  if (reviewError || !reviewInfo) {
    throw new Error(`Failed to get submission review: ${reviewError?.message}`);
  }

  if (isCompleted) {
    // Get all rubric checks for this rubric
    const { data: rubricChecks, error: checksError } = await supabase
      .from("rubric_checks")
      .select(
        `
        id, name, is_annotation, points, is_required, file,
        rubric_criteria!inner(id, rubric_id)
      `
      )
      .eq("rubric_criteria.rubric_id", reviewInfo.rubric_id);

    if (checksError) {
      throw new Error(`Failed to get rubric checks: ${checksError.message}`);
    }

    const individualCheckIds = await fetchRubricCheckIdsRequiringTargetStudentProfileId(
      supabase,
      (rubricChecks ?? []).map((c) => c.id)
    );
    const defaultIndividualTarget =
      individualCheckIds.size > 0
        ? await fetchDefaultGradeTargetStudentProfileId(supabase, reviewInfo.submission_id)
        : null;

    // Get submission files for annotation comments
    const { data: submissionFiles } = await supabase
      .from("submission_files")
      .select("id, name")
      .eq("submission_id", reviewInfo.submission_id);

    // Create comments for each rubric check
    for (const check of rubricChecks || []) {
      // Use provided chance or default 80% chance to apply non-required checks, 100% for required ones
      const applyChance = options?.checkApplyChance ?? 0.8;
      const shouldApply = check.is_required || Math.random() < applyChance;

      if (shouldApply) {
        const randomValue = options?.pointsRandomizer?.() ?? Math.random();
        const pointsAwarded = Math.floor(randomValue * (check.points + 1)); // 0 to max points

        if (check.is_annotation) {
          // Create submission file comment (annotation)
          let file_id = null;

          if (check.file && submissionFiles) {
            const matchingFile = submissionFiles.find((f) => f.name === check.file);
            file_id = matchingFile?.id || submissionFiles[0]?.id; // Use specified file or first available
          } else if (submissionFiles && submissionFiles.length > 0) {
            const fileRandomValue = options?.fileSelectionRandomizer?.() ?? Math.random();
            file_id = submissionFiles[Math.floor(fileRandomValue * submissionFiles.length)].id;
          }

          if (file_id) {
            const lineRandomValue = options?.lineNumberRandomizer?.() ?? Math.random();
            const lineNumber = Math.floor(lineRandomValue * 5) + 1; // Random line number 1-5

            const targetField =
              individualCheckIds.has(check.id) && defaultIndividualTarget
                ? { target_student_profile_id: defaultIndividualTarget }
                : {};

            await (options?.rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
              "submission_file_comments",
              () =>
                supabase
                  .from("submission_file_comments")
                  .insert({
                    submission_id: reviewInfo.submission_id,
                    submission_file_id: file_id,
                    author: grader_profile_id,
                    comment: `${check.name}: Grading comment for this check`,
                    points: pointsAwarded,
                    line: lineNumber,
                    class_id: reviewInfo.class_id,
                    released: true,
                    rubric_check_id: check.id,
                    submission_review_id: grading_review_id,
                    ...targetField
                  })
                  .select("id")
            );
          }
        } else {
          const targetField =
            individualCheckIds.has(check.id) && defaultIndividualTarget
              ? { target_student_profile_id: defaultIndividualTarget }
              : {};
          // Create submission comment (general comment)
          await (options?.rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("submission_comments", () =>
            supabase
              .from("submission_comments")
              .insert({
                submission_id: reviewInfo.submission_id,
                author: grader_profile_id,
                comment: `${check.name}: ${pointsAwarded}/${check.points} points - ${check.name.includes("quality") ? "Good work on this aspect!" : "Applied this grading criteria"}`,
                points: pointsAwarded,
                class_id: reviewInfo.class_id,
                released: true,
                rubric_check_id: check.id,
                submission_review_id: grading_review_id,
                ...targetField
              })
              .select("id")
          );
        }
      }
    }
  }

  // Update the submission review without writing total_score / total_autograde_score directly;
  // the comment and completion/release recompute triggers compute the authoritative scores.
  const updateData = {
    grader: grader_profile_id,
    released: isCompleted,
    completed_by: isCompleted ? grader_profile_id : null,
    completed_at: isCompleted ? new Date().toISOString() : null
  };

  const { error: updateError } = await supabase
    .from("submission_reviews")
    .update(updateData)
    .eq("id", grading_review_id);

  if (updateError) {
    throw new Error(`Failed to update submission review: ${updateError.message}`);
  }

  // Re-read after the UPDATE so the returned row includes scores written by AFTER UPDATE triggers.
  const { data: reviewResult, error: readError } = await supabase
    .from("submission_reviews")
    .select("*")
    .eq("id", grading_review_id)
    .single();

  if (readError || !reviewResult) {
    throw new Error(`Failed to read updated submission review: ${readError?.message ?? "missing row"}`);
  }

  return reviewResult;
}

/**
 * Compute the `tweak` value needed for `_submission_review_recompute_scores` to land a review's
 * `total_score` on `targetScore`. First forces a baseline recompute with `tweak = 0` so autograder
 * tests and any existing rubric comments are summed into the baseline before computing the delta.
 */
export async function computeTweakForTargetScore(reviewId: number, targetScore: number): Promise<number> {
  const { error: baseErr } = await supabase.from("submission_reviews").update({ tweak: 0 }).eq("id", reviewId);
  if (baseErr) {
    throw new Error(`Failed to recompute baseline score for review ${reviewId}: ${baseErr.message}`);
  }
  const { data: baseRow, error: readErr } = await supabase
    .from("submission_reviews")
    .select("total_score")
    .eq("id", reviewId)
    .single();
  if (readErr || !baseRow) {
    throw new Error(`Failed to read baseline score for review ${reviewId}: ${readErr?.message ?? "missing row"}`);
  }
  const baseScore = Number(baseRow.total_score ?? 0);
  // Round to 6 decimal places to prevent binary floating-point drift on decimal scores.
  return Math.round((targetScore - baseScore) * 1e6) / 1e6;
}

/**
 * Update a `submission_reviews` row so its recomputed `total_score` equals `targetScore` via
 * `tweak` (rather than writing `total_score` directly, which the complete/release recompute
 * trigger overwrites). Returns the recomputed `total_score`.
 */
export async function updateSubmissionReviewWithTargetScore(
  reviewId: number,
  targetScore: number,
  fields: {
    completed_at?: string | null;
    completed_by?: string | null;
    released?: boolean;
    grader?: string | null;
  } = {}
): Promise<number> {
  const tweak = await computeTweakForTargetScore(reviewId, targetScore);
  const { error: updateErr } = await supabase
    .from("submission_reviews")
    .update({ ...fields, tweak })
    .eq("id", reviewId);
  if (updateErr) {
    throw new Error(`Failed to update submission review ${reviewId}: ${updateErr.message}`);
  }
  const { data: finalRow, error: verifyErr } = await supabase
    .from("submission_reviews")
    .select("total_score")
    .eq("id", reviewId)
    .single();
  if (verifyErr || !finalRow) {
    throw new Error(`Failed to read recomputed score for review ${reviewId}: ${verifyErr?.message ?? "missing row"}`);
  }
  const actualScore = Number(finalRow.total_score ?? 0);
  if (Math.abs(actualScore - targetScore) > 1e-4) {
    throw new Error(
      `updateSubmissionReviewWithTargetScore(${reviewId}, ${targetScore}) landed on ${actualScore} ` +
        `(tweak=${tweak}); check assignment score cap or zero floor`
    );
  }
  return actualScore;
}

/**
 * Creates assignments and gradebook columns for testing purposes
 * @param options Configuration options for creating assignments and gradebook columns
 * @returns Object containing created assignments, gradebook columns, and other relevant data
 */
/**
 * Group a class's gradebook columns the way the slug heuristic used to show them. New classes
 * store their own column groups (the gradebook-column-groups feature defaults on) and start with
 * every column ungrouped, so fixtures that expect grouped headers call this once their columns exist.
 */
export async function autoGroupClassGradebook(class_id: number): Promise<void> {
  const { data: classRow, error: classError } = await supabase
    .from("classes")
    .select("gradebook_id")
    .eq("id", class_id)
    .single();
  if (classError) throw new Error(`Failed to read gradebook for class ${class_id}: ${classError.message}`);
  if (!classRow?.gradebook_id) return;
  const { error } = await supabase.rpc("gradebook_columns_auto_group", { p_gradebook_id: classRow.gradebook_id });
  if (error) throw new Error(`Failed to auto-group gradebook columns for class ${class_id}: ${error.message}`);
}

export async function createAssignmentsAndGradebookColumns({
  class_id,
  numAssignments = 5,
  numManualGradedColumns = 2,
  manualGradedColumnSlugs = [],
  assignmentDateRange = { start: new Date(), end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
  rubricConfig = {
    minPartsPerAssignment: 2,
    maxPartsPerAssignment: 3,
    minCriteriaPerPart: 1,
    maxCriteriaPerPart: 2,
    minChecksPerCriteria: 2,
    maxChecksPerCriteria: 3
  },
  groupConfig = "individual" as "individual" | "groups" | "both"
}: {
  class_id: number;
  numAssignments?: number;
  numManualGradedColumns?: number;
  manualGradedColumnSlugs?: string[];
  assignmentDateRange?: { start: Date; end: Date };
  rubricConfig?: {
    minPartsPerAssignment: number;
    maxPartsPerAssignment: number;
    minCriteriaPerPart: number;
    maxCriteriaPerPart: number;
    minChecksPerCriteria: number;
    maxChecksPerCriteria: number;
  };
  groupConfig?: "individual" | "groups" | "both";
}): Promise<{
  assignments: Array<{
    id: number;
    title: string;
    slug: string;
    due_date: string;
    group_config: string;
    rubricChecks: Array<{ id: number; name: string; points: number; [key: string]: unknown }>;
    rubricParts: Array<{ id: number; name: string; [key: string]: unknown }>;
    [key: string]: unknown;
  }>;
  gradebookColumns: Array<{
    id: number;
    name: string;
    slug: string;
    max_score: number | null;
    score_expression: string | null;
    sort_order: number | null;
  }>;
  manualGradedColumns: Array<{
    id: number;
    name: string;
    slug: string;
    max_score: number | null;
    score_expression: string | null;
    sort_order: number | null;
  }>;
}> {
  // Import required dependencies
  const { addDays } = await import("date-fns");
  const { all, create } = await import("mathjs");
  const { minimatch } = await import("minimatch");

  // Define interfaces for mathjs node types to avoid using 'any'
  interface MathJSNode {
    type: string;
    traverse: (callback: (node: MathJSNode) => void) => void;
  }

  interface FunctionNode extends MathJSNode {
    type: "FunctionNode";
    fn: { name: string };
    args: MathJSNode[];
  }

  interface ConstantNode extends MathJSNode {
    type: "ConstantNode";
    value: unknown;
  }

  // Helper function to extract dependencies from score expressions
  function extractDependenciesFromExpression(
    expr: string,
    availableAssignments: Array<{ id: number; slug: string }>,
    availableColumns: Array<{ id: number; slug: string }>
  ): { assignments?: number[]; gradebook_columns?: number[] } | null {
    if (!expr) return null;

    const math = create(all);
    const dependencies: Record<string, Set<number>> = {};
    const errors: string[] = [];

    try {
      const exprNode = math.parse(expr) as MathJSNode;
      const availableDependencies = {
        assignments: availableAssignments,
        gradebook_columns: availableColumns
      };

      exprNode.traverse((node: MathJSNode) => {
        if (node.type === "FunctionNode") {
          const functionNode = node as FunctionNode;
          const functionName = functionNode.fn.name;
          if (functionName in availableDependencies) {
            const args = functionNode.args;
            const firstArg = args[0];
            if (firstArg && firstArg.type === "ConstantNode") {
              const constantNode = firstArg as ConstantNode;
              const argName = constantNode.value;
              if (typeof argName === "string") {
                const matching = availableDependencies[functionName as keyof typeof availableDependencies].filter((d) =>
                  minimatch(d.slug!, argName)
                );
                if (matching.length > 0) {
                  if (!(functionName in dependencies)) {
                    dependencies[functionName] = new Set();
                  }
                  matching.forEach((d) => dependencies[functionName].add(d.id));
                } else {
                  errors.push(`Invalid dependency: ${argName} for function ${functionName}`);
                }
              }
            }
          }
        }
      });

      if (errors.length > 0) {
        // eslint-disable-next-line no-console
        console.warn(`Dependency extraction warnings for expression "${expr}": ${errors.join(", ")}`);
      }

      // Flatten the dependencies
      const flattenedDependencies: Record<string, number[]> = {};
      for (const [functionName, ids] of Object.entries(dependencies)) {
        flattenedDependencies[functionName] = Array.from(ids);
      }

      if (Object.keys(flattenedDependencies).length === 0) {
        return null;
      }
      return flattenedDependencies;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn(`Failed to parse expression "${expr}": ${error}`);
      throw error;
    }
  }

  // Helper function to create gradebook column
  async function createGradebookColumn({
    class_id,
    name,
    description,
    slug,
    max_score,
    score_expression,
    dependencies,
    released = false,
    instructor_only = false,
    sort_order,
    rateLimitManager
  }: {
    class_id: number;
    name: string;
    description?: string;
    slug: string;
    max_score?: number;
    score_expression?: string;
    dependencies?: { assignments?: number[]; gradebook_columns?: number[] };
    released?: boolean;
    instructor_only?: boolean;
    sort_order?: number;
    rateLimitManager?: RateLimitManager;
  }): Promise<{
    id: number;
    name: string;
    slug: string;
    max_score: number | null;
    score_expression: string | null;
    sort_order: number | null;
  }> {
    // Get the gradebook for this class
    const { data: gradebookList, error: gradebookError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("gradebooks", () => supabase.from("gradebooks").select("id").eq("class_id", class_id));

    const gradebook = gradebookList[0];
    if (gradebookError || !gradebook) {
      throw new Error(`Failed to find gradebook for class ${class_id}: ${gradebookError?.message}`);
    }

    // Get available assignments and columns for dependency extraction
    const { data: assignments } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
      "assignments",
      () => supabase.from("assignments").select("id, slug").eq("class_id", class_id)
    );

    const { data: existingColumns } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
      "gradebook_columns",
      () => supabase.from("gradebook_columns").select("id, slug").eq("class_id", class_id)
    );

    // Filter out items with null slugs and cast to proper types
    const validAssignments = (assignments || []).filter((a: { slug: string | null }) => a.slug !== null) as Array<{
      id: number;
      slug: string;
    }>;
    const validColumns = (existingColumns || []).filter((c: { slug: string | null }) => c.slug !== null) as Array<{
      id: number;
      slug: string;
    }>;

    // Extract dependencies from score expression if not provided
    let finalDependencies = dependencies;
    if (score_expression && !dependencies) {
      const extractedDeps = extractDependenciesFromExpression(score_expression, validAssignments, validColumns);
      if (extractedDeps) {
        finalDependencies = extractedDeps;
      }
    }

    // Create the gradebook column
    const { data: columnList, error: columnError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("gradebook_columns", () =>
      supabase
        .from("gradebook_columns")
        .insert({
          class_id,
          gradebook_id: gradebook.id,
          name,
          description,
          slug,
          max_score,
          score_expression,
          dependencies: finalDependencies ? finalDependencies : null,
          released,
          instructor_only: score_expression ? instructor_only : false,
          sort_order
        })
        .select("id, name, slug, max_score, score_expression, sort_order")
    );

    if (columnError) {
      throw new Error(`Failed to create gradebook column ${name}: ${columnError.message}`);
    }

    const column = columnList[0];
    return column;
  }

  // Rubric part templates for generating diverse rubrics
  const RUBRIC_PART_TEMPLATES = [
    {
      name: "Code Quality",
      description: "Assessment of code structure, style, and best practices",
      criteria: [
        {
          name: "Code Style & Formatting",
          description: "Proper indentation, naming conventions, and formatting",
          points: [3, 5, 8],
          checks: [
            { name: "Consistent Indentation", points: [1, 2], isAnnotation: true },
            { name: "Meaningful Variable Names", points: [2, 3], isAnnotation: true },
            { name: "Proper Code Comments", points: [1, 2, 3], isAnnotation: false }
          ]
        },
        {
          name: "Code Organization",
          description: "Logical structure and separation of concerns",
          points: [5, 8, 10],
          checks: [
            { name: "Function Decomposition", points: [2, 3, 4], isAnnotation: true },
            { name: "Class Structure", points: [2, 3], isAnnotation: true },
            { name: "Code Modularity", points: [1, 2, 3], isAnnotation: false }
          ]
        }
      ]
    },
    {
      name: "Algorithm Implementation",
      description: "Correctness and efficiency of algorithmic solutions",
      criteria: [
        {
          name: "Correctness",
          description: "Implementation correctly solves the problem",
          points: [15, 20, 25],
          checks: [
            { name: "Handles Base Cases", points: [3, 5], isAnnotation: true },
            { name: "Correct Logic Flow", points: [5, 8, 10], isAnnotation: true },
            { name: "Edge Case Handling", points: [2, 4, 5], isAnnotation: false }
          ]
        },
        {
          name: "Efficiency",
          description: "Time and space complexity considerations",
          points: [8, 12, 15],
          checks: [
            { name: "Optimal Time Complexity", points: [3, 5, 7], isAnnotation: false },
            { name: "Memory Usage", points: [2, 3, 4], isAnnotation: true },
            { name: "Algorithm Choice", points: [2, 3, 4], isAnnotation: false }
          ]
        }
      ]
    },
    {
      name: "Testing & Documentation",
      description: "Quality of tests and documentation provided",
      criteria: [
        {
          name: "Test Coverage",
          description: "Comprehensive testing of functionality",
          points: [10, 15],
          checks: [
            { name: "Unit Tests Present", points: [3, 5], isAnnotation: false },
            { name: "Test Edge Cases", points: [2, 4], isAnnotation: true },
            { name: "Test Documentation", points: [2, 3], isAnnotation: false }
          ]
        },
        {
          name: "Documentation Quality",
          description: "Clear and comprehensive documentation",
          points: [8, 12],
          checks: [
            { name: "README Completeness", points: [2, 4], isAnnotation: false },
            { name: "API Documentation", points: [2, 3, 4], isAnnotation: true },
            { name: "Usage Examples", points: [1, 2, 3], isAnnotation: false }
          ]
        }
      ]
    }
  ];

  // Helper function to generate random rubric structure (deterministic based on assignment index)
  function generateRubricStructure(assignmentIndex: number, config: typeof rubricConfig) {
    // Use assignment index to seed a deterministic random number generator
    let seed = assignmentIndex * 12345 + 67890;
    const random = (min: number, max: number) => {
      const x = Math.sin(seed++) * 10000;
      return Math.floor((x - Math.floor(x)) * (max - min + 1)) + min;
    };

    const numParts = random(config.minPartsPerAssignment, config.maxPartsPerAssignment);

    // Shuffle and select random rubric parts deterministically
    const shuffledTemplates = [...RUBRIC_PART_TEMPLATES].sort((a, b) => {
      const aHash = a.name.split("").reduce((acc, char) => acc + char.charCodeAt(0), 0);
      const bHash = b.name.split("").reduce((acc, char) => acc + char.charCodeAt(0), 0);
      return (
        ((aHash + assignmentIndex) % RUBRIC_PART_TEMPLATES.length) -
        ((bHash + assignmentIndex) % RUBRIC_PART_TEMPLATES.length)
      );
    });
    const selectedParts = shuffledTemplates.slice(0, Math.min(numParts, RUBRIC_PART_TEMPLATES.length));

    return selectedParts.map((partTemplate, partIndex) => {
      const numCriteria = random(config.minCriteriaPerPart, config.maxCriteriaPerPart);
      const selectedCriteria = partTemplate.criteria.slice(0, Math.min(numCriteria, partTemplate.criteria.length));

      return {
        ...partTemplate,
        ordinal: partIndex,
        criteria: selectedCriteria.map((criteriaTemplate, criteriaIndex) => {
          const numChecks = random(config.minChecksPerCriteria, config.maxChecksPerCriteria);
          const selectedChecks = criteriaTemplate.checks.slice(0, Math.min(numChecks, criteriaTemplate.checks.length));

          // Deterministically select points from the available options
          const criteriaPoints = criteriaTemplate.points[assignmentIndex % criteriaTemplate.points.length];

          return {
            ...criteriaTemplate,
            ordinal: criteriaIndex,
            total_points: criteriaPoints,
            checks: selectedChecks.map((checkTemplate, checkIndex) => {
              const checkPoints = checkTemplate.points[(assignmentIndex + checkIndex) % checkTemplate.points.length];
              return {
                ...checkTemplate,
                ordinal: checkIndex,
                points: checkPoints,
                is_annotation: checkTemplate.isAnnotation,
                is_comment_required: (assignmentIndex + checkIndex) % 3 === 0, // 33% chance
                is_required: (assignmentIndex + checkIndex) % 3 !== 0 // 67% chance
              };
            })
          };
        })
      };
    });
  }

  // Helper function to create assignment with rubric
  async function createAssignmentWithRubric({
    assignmentIndex,
    due_date,
    class_id,
    groupConfig,
    rateLimitManager
  }: {
    assignmentIndex: number;
    due_date: string;
    class_id: number;
    groupConfig: "individual" | "groups" | "both";
    rateLimitManager?: RateLimitManager;
  }): Promise<{
    id: number;
    title: string;
    slug: string;
    due_date: string;
    group_config: string;
    rubricChecks: Array<{ id: number; name: string; points: number; is_annotation: boolean; [key: string]: unknown }>;
    rubricParts: Array<{ id: number; name: string; [key: string]: unknown }>;
    [key: string]: unknown;
  }> {
    const title = `Test Assignment ${assignmentIndex + 1}${groupConfig !== "individual" ? " (Group)" : ""}`;
    const slug = `assignment-${assignmentIndex + 1}`;

    // Create self review setting
    const { data: selfReviewSettingData, error: selfReviewSettingError } = await supabase
      .from("assignment_self_review_settings")
      .insert({
        class_id: class_id,
        enabled: true,
        deadline_offset: 2,
        allow_early: true
      })
      .select("id")
      .single();

    if (selfReviewSettingError) {
      throw new Error(`Failed to create self review setting: ${selfReviewSettingError.message}`);
    }

    const self_review_setting_id = selfReviewSettingData.id;

    // Create assignment
    const { data: insertedAssignmentDataList, error: assignmentError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("assignments", () =>
      supabase
        .from("assignments")
        .insert({
          title: title,
          description: `Test assignment ${assignmentIndex + 1} with rubric`,
          due_date: due_date,
          template_repo: "pawtograder-playground/test-e2e-java-handout",
          autograder_points: 100,
          total_points: 100,
          max_late_tokens: 10,
          release_date: addDays(new Date(), -1).toUTCString(),
          class_id: class_id,
          slug: slug,
          group_config: groupConfig,
          allow_not_graded_submissions: false,
          self_review_setting_id: self_review_setting_id,
          max_group_size: 6,
          group_formation_deadline: addDays(new Date(), -1).toUTCString()
        })
        .select("id")
    );

    if (assignmentError) {
      throw new Error(`Failed to create assignment: ${assignmentError.message}`);
    }

    const insertedAssignmentData = insertedAssignmentDataList[0];
    // Get assignment data
    const { data: assignmentDataList } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
      "assignments",
      () => supabase.from("assignments").select("*").eq("id", insertedAssignmentData.id)
    );

    const assignmentData = assignmentDataList[0];
    if (!assignmentData) {
      throw new Error("Failed to get assignment");
    }

    // Update autograder config
    await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit("autograder", () =>
      supabase
        .from("autograder")
        .update({
          config: { submissionFiles: { files: ["**/*.java", "**/*.py", "**/*.arr", "**/*.ts"], testFiles: [] } }
        })
        .eq("id", assignmentData.id)
        .select("id")
    );

    // Generate rubric structure deterministically
    const rubricStructure = generateRubricStructure(assignmentIndex, rubricConfig);

    // Create self-review rubric parts
    const selfReviewPart = {
      name: "Self Review",
      description: "Student self-assessment of their work",
      ordinal: 0,
      criteria: [
        {
          name: "Self Reflection",
          description: "Quality of self-assessment and reflection",
          ordinal: 0,
          total_points: 10,
          checks: [
            {
              name: "Completeness of Self Review",
              ordinal: 0,
              points: 5,
              is_annotation: false,
              is_comment_required: false,
              is_required: true
            },
            {
              name: "Depth of Reflection",
              ordinal: 1,
              points: 5,
              is_annotation: false,
              is_comment_required: true,
              is_required: true
            }
          ]
        }
      ]
    };

    // Combine self-review with generated structure for grading rubric
    const allParts = [selfReviewPart, ...rubricStructure.map((part) => ({ ...part, ordinal: part.ordinal + 1 }))];

    // Create rubric parts
    const createdParts = [];
    const allRubricChecks = [];

    for (const partTemplate of allParts) {
      const isGradingPart = partTemplate.name !== "Self Review";
      const rubricId = isGradingPart ? assignmentData.grading_rubric_id : assignmentData.self_review_rubric_id;

      const { data: partDataList, error: partError } = await (
        rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
      ).trackAndLimit("rubric_parts", () =>
        supabase
          .from("rubric_parts")
          .insert({
            class_id: class_id,
            name: partTemplate.name,
            description: partTemplate.description,
            ordinal: partTemplate.ordinal,
            rubric_id: rubricId || 0,
            assignment_id: assignmentData.id
          })
          .select("id")
      );

      if (partError) {
        throw new Error(`Failed to create rubric part: ${partError.message}`);
      }

      const partData = partDataList[0];
      createdParts.push({ ...partTemplate, id: partData.id, rubric_id: rubricId });

      // Create criteria for this part
      for (const criteriaTemplate of partTemplate.criteria) {
        const { data: criteriaDataList, error: criteriaError } = await (
          rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
        ).trackAndLimit("rubric_criteria", () =>
          supabase
            .from("rubric_criteria")
            .insert({
              class_id: class_id,
              name: criteriaTemplate.name,
              description: criteriaTemplate.description,
              ordinal: criteriaTemplate.ordinal,
              total_points: criteriaTemplate.total_points,
              is_additive: true,
              rubric_part_id: partData.id,
              rubric_id: rubricId || 0,
              assignment_id: assignmentData.id
            })
            .select("id")
        );

        if (criteriaError) {
          throw new Error(`Failed to create rubric criteria: ${criteriaError.message}`);
        }

        const criteriaData = criteriaDataList[0];
        // Create checks for this criteria
        for (const checkTemplate of criteriaTemplate.checks) {
          const { data: checkDataList, error: checkError } = await (
            rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
          ).trackAndLimit("rubric_checks", () =>
            supabase
              .from("rubric_checks")
              .insert({
                rubric_criteria_id: criteriaData.id,
                name: checkTemplate.name,
                description: `${checkTemplate.name} evaluation`,
                ordinal: checkTemplate.ordinal,
                points: checkTemplate.points,
                is_annotation: checkTemplate.is_annotation,
                is_comment_required: checkTemplate.is_comment_required,
                class_id: class_id,
                is_required: checkTemplate.is_required,
                assignment_id: assignmentData.id,
                rubric_id: rubricId || 0
              })
              .select("*")
          );

          if (checkError) {
            throw new Error(`Failed to create rubric check: ${checkError.message}`);
          }

          const checkData = checkDataList[0];
          allRubricChecks.push(checkData);
        }
      }
    }

    return {
      ...assignmentData,
      rubricChecks: allRubricChecks,
      rubricParts: createdParts,
      due_date: assignmentData.due_date,
      slug: assignmentData.slug || `assignment-${assignmentIndex + 1}`
    } as {
      id: number;
      title: string;
      slug: string;
      due_date: string;
      group_config: string;
      rubricChecks: Array<{ id: number; name: string; points: number; is_annotation: boolean; [key: string]: unknown }>;
      rubricParts: Array<{ id: number; name: string; [key: string]: unknown }>;
      [key: string]: unknown;
    };
  }

  // Helper function to set deterministic scores for gradebook columns
  async function setGradebookColumnScores({
    class_id,
    gradebook_column_id,
    students,
    baseScore,
    variation = 10,
    rateLimitManager
  }: {
    class_id: number;
    gradebook_column_id: number;
    students: TestingUser[];
    baseScore: number;
    variation?: number;
    rateLimitManager?: RateLimitManager;
  }): Promise<void> {
    // Get the gradebook_id for this class
    const { data: gradebookList, error: gradebookError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("gradebooks", () => supabase.from("gradebooks").select("id").eq("class_id", class_id));

    const gradebook = gradebookList[0];
    if (gradebookError || !gradebook) {
      throw new Error(`Failed to find gradebook for class ${class_id}: ${gradebookError?.message}`);
    }

    // Get existing gradebook column student records
    const { data: existingRecords, error: fetchError } = await (
      rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER
    ).trackAndLimit("gradebook_column_students", () =>
      supabase
        .from("gradebook_column_students")
        .select("id, student_id")
        .eq("gradebook_column_id", gradebook_column_id)
        .eq("is_private", true)
    );

    if (fetchError) {
      throw new Error(`Failed to fetch existing gradebook column students: ${fetchError.message}`);
    }

    if (!existingRecords || existingRecords.length === 0) {
      throw new Error(`No existing gradebook column student records found for column ${gradebook_column_id}`);
    }

    // Generate deterministic scores for each student
    const updatePromises = students.map(async (student, index) => {
      const existingRecord = existingRecords.find(
        (record: { student_id: string }) => record.student_id === student.private_profile_id
      );
      if (!existingRecord) {
        // eslint-disable-next-line no-console
        console.warn(`No gradebook column student record found for student ${student.email}`);
        return;
      }

      // Generate deterministic score based on student index and base score
      const score = Math.max(0, Math.min(100, baseScore + (index % variation) - variation / 2));

      const { error: updateError } = await (rateLimitManager ?? DEFAULT_RATE_LIMIT_MANAGER).trackAndLimit(
        "gradebook_column_students",
        () =>
          supabase.from("gradebook_column_students").update({ score: score }).eq("id", existingRecord.id).select("id")
      );

      if (updateError) {
        throw new Error(`Failed to update score for student ${student.email}: ${updateError.message}`);
      }
    });

    await Promise.all(updatePromises);
  }

  // Calculate evenly spaced dates between start and end
  const timeDiff = assignmentDateRange.end.getTime() - assignmentDateRange.start.getTime();
  const timeStep = timeDiff / (numAssignments - 1);

  // Create assignments
  const assignments = [];
  for (let i = 0; i < numAssignments; i++) {
    const assignmentDate = new Date(assignmentDateRange.start.getTime() + timeStep * i);

    const assignment = await createAssignmentWithRubric({
      assignmentIndex: i,
      due_date: assignmentDate.toISOString(),
      class_id,
      groupConfig,
      rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
    });

    assignments.push(assignment);
  }

  // Create gradebook columns
  const gradebookColumns = [];
  const manualGradedColumns = [];

  // Create manual graded columns
  for (let i = 1; i <= numManualGradedColumns; i++) {
    const columnName = `Manual Grade ${i}`;
    const columnSlug = `manual-grade-${i}`;

    const manualColumn = await createGradebookColumn({
      class_id,
      name: columnName,
      description: `Manual grading column ${i}`,
      slug: columnSlug,
      max_score: 100,
      sort_order: 1000 + i,
      rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
    });

    manualGradedColumns.push(manualColumn);
    gradebookColumns.push(manualColumn);
  }

  // Create standard gradebook columns
  const participationColumn = await createGradebookColumn({
    class_id,
    name: "Participation",
    description: "Overall class participation score",
    slug: "participation",
    max_score: 100,
    sort_order: 1000,
    rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
  });

  const averageAssignmentsColumn = await createGradebookColumn({
    class_id,
    name: "Average Assignments",
    description: "Average of all assignments",
    slug: "average-assignments",
    score_expression: "mean(gradebook_columns('assignment-assignment-*'))",
    max_score: 100,
    sort_order: numAssignments,
    rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
  });

  // const averageLabAssignmentsColumn = await createGradebookColumn({
  //   class_id,
  //   name: "Average Lab Assignments",
  //   description: "Average of all lab assignments",
  //   slug: "average-lab-assignments",
  //   score_expression: "mean(gradebook_columns('assignment-lab-*'))",
  //   max_score: 100,
  //   sort_order: 3,
  //   rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
  // });

  const finalGradeColumn = await createGradebookColumn({
    class_id,
    name: "Final Grade",
    description: "Calculated final grade",
    slug: "final-grade",
    score_expression: "gradebook_columns('average-assignments') * 0.9 + gradebook_columns('participation') * 0.1",
    max_score: 100,
    sort_order: 999,
    rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
  });

  gradebookColumns.push(participationColumn, averageAssignmentsColumn, finalGradeColumn);
  await autoGroupClassGradebook(class_id);

  // Get students for manual grading
  const { data: students } = await supabase
    .from("user_roles")
    .select(
      "private_profile_id, public_profile_id, user_id, profiles_private:profiles!private_profile_id(name), profiles_public:profiles!public_profile_id(name), users(email)"
    )
    .eq("class_id", class_id)
    .eq("role", "student")
    .order("users(email)", { ascending: true });

  if (students && students.length > 0) {
    // Transform the data to match TestingUser structure
    const transformedStudents: TestingUser[] = students.map((student) => ({
      private_profile_name: student.profiles_private?.name || `Student ${student.user_id}`,
      public_profile_name: student.profiles_public?.name || `Pseudonym ${student.user_id}`,
      email: student.users?.email || `student-${student.user_id}@pawtograder.net`,
      password: process.env.TEST_PASSWORD || "change-it",
      user_id: student.user_id,
      private_profile_id: student.private_profile_id,
      public_profile_id: student.public_profile_id,
      class_id: class_id
    }));

    // Set scores for columns that should have manual grades
    const columnsToGrade = gradebookColumns.filter((col) => manualGradedColumnSlugs.includes(col.slug));

    for (const column of columnsToGrade) {
      // Generate deterministic base score based on column slug
      const baseScore = (column.slug.split("-").reduce((acc, part) => acc + part.charCodeAt(0), 0) % 40) + 60; // 60-100 range

      await setGradebookColumnScores({
        class_id,
        gradebook_column_id: column.id,
        students: transformedStudents,
        baseScore,
        variation: 15,
        rateLimitManager: DEFAULT_RATE_LIMIT_MANAGER
      });
    }
  }

  return {
    assignments,
    gradebookColumns,
    manualGradedColumns
  };
}
