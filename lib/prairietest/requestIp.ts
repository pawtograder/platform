/**
 * Client IP extraction and CBTF lockdown route matching for PrairieTest integration.
 *
 * Matches Postgres `public.prairietest_request_ip()` (and `public.audit`):
 * reads the configured header (default `x-forwarded-for`), takes the first
 * comma-separated value, trims whitespace, and validates IPv4/IPv6 format.
 */

const IPV4_SEGMENT = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_RE = new RegExp(`^${IPV4_SEGMENT}\\.${IPV4_SEGMENT}\\.${IPV4_SEGMENT}\\.${IPV4_SEGMENT}$`);

function isValidIpv4(ip: string): boolean {
  return IPV4_RE.test(ip);
}

function isValidIpv6(ip: string): boolean {
  if (!ip.includes(":") || ip.length > 45) return false;
  // Strip IPv4-mapped suffix if present (e.g. ::ffff:192.0.2.128)
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  let normalized = ip;
  if (tail.includes(".")) {
    if (!isValidIpv4(tail)) return false;
    normalized = `${ip.slice(0, lastColon)}:0:0`;
  }
  const doubleColons = normalized.split("::");
  if (doubleColons.length > 2) return false;
  const groups: string[] = [];
  for (const side of doubleColons) {
    if (side === "") continue;
    const parts = side.split(":");
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return false;
      groups.push(part);
    }
  }
  if (doubleColons.length === 1) {
    return groups.length === 8;
  }
  return groups.length < 8;
}

export function normalizeClientIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim() ?? "";
  if (!first) return null;
  // Strip IPv6 brackets and optional port if a proxy included one
  let candidate = first;
  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx === -1) return null;
    candidate = candidate.slice(1, closeIdx);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(":"));
  }
  // Strip IPv4-mapped IPv6 prefix ::ffff:a.b.c.d -> a.b.c.d for consistent CIDR matching
  if (candidate.toLowerCase().startsWith("::ffff:")) {
    const mapped = candidate.slice(7);
    if (isValidIpv4(mapped)) return mapped;
  }
  if (isValidIpv4(candidate) || isValidIpv6(candidate)) {
    return candidate;
  }
  return null;
}

export function getTrustedRequestIp(
  headers: Pick<Headers, "get">,
  headerName: string = process.env.PRAIRIETEST_IP_HEADER || "x-forwarded-for"
): string | null {
  const configured = headerName.trim().toLowerCase() || "x-forwarded-for";
  const raw = headers.get(configured);
  return normalizeClientIp(raw);
}

export interface CbtfActiveExam {
  class_id: number;
  assignment_id: number;
  submission_id: number | null;
  attempt_id: number | null;
  review_assignment_id: number | null;
  submission_review_id: number | null;
  attempt_state: string | null;
  effective_end: string | null;
  hide_submission_until_exam_access: boolean;
}

export interface CbtfMiddlewareState {
  server_now: string;
  ip_denied: boolean;
  is_staff: boolean;
  denied: boolean;
  active_exams: CbtfActiveExam[];
}

export function parseCbtfMiddlewareState(raw: unknown): CbtfMiddlewareState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.denied !== "boolean" || typeof obj.ip_denied !== "boolean" || typeof obj.is_staff !== "boolean") {
    return null;
  }
  const activeExams: CbtfActiveExam[] = Array.isArray(obj.active_exams)
    ? obj.active_exams
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
        .map((e) => ({
          class_id: Number(e.class_id),
          assignment_id: Number(e.assignment_id),
          submission_id: e.submission_id == null ? null : Number(e.submission_id),
          attempt_id: e.attempt_id == null ? null : Number(e.attempt_id),
          review_assignment_id: e.review_assignment_id == null ? null : Number(e.review_assignment_id),
          submission_review_id: e.submission_review_id == null ? null : Number(e.submission_review_id),
          attempt_state: typeof e.attempt_state === "string" ? e.attempt_state : null,
          effective_end: typeof e.effective_end === "string" ? e.effective_end : null,
          hide_submission_until_exam_access: Boolean(e.hide_submission_until_exam_access)
        }))
        .filter((e) => Number.isFinite(e.class_id) && Number.isFinite(e.assignment_id))
    : [];
  return {
    server_now: typeof obj.server_now === "string" ? obj.server_now : new Date().toISOString(),
    ip_denied: obj.ip_denied,
    is_staff: obj.is_staff,
    denied: obj.denied,
    active_exams: activeExams
  };
}

const CBTF_START_PATH_RE = /^\/cbtf-start\/\d+\/\d+$/;

export function buildCbtfExamStartPath(courseId: number, assignmentId: number): string {
  return `/cbtf-start/${courseId}/${assignmentId}`;
}

export function buildCbtfExamEntryPath(params: {
  classId: number;
  assignmentId: number;
  submissionId: number;
  reviewAssignmentId?: number | null;
  submissionReviewId?: number | null;
}): string {
  const query = new URLSearchParams();
  if (params.reviewAssignmentId != null) {
    query.set("review_assignment_id", String(params.reviewAssignmentId));
  }
  if (params.submissionReviewId != null) {
    query.set("selected_review_id", String(params.submissionReviewId));
  }
  const qs = query.toString();
  return `/course/${params.classId}/assignments/${params.assignmentId}/submissions/${params.submissionId}/files${
    qs ? `?${qs}` : ""
  }`;
}

/**
 * Returns true if `pathname` is permitted for a student under active CBTF `deny_access` lockdown.
 */
export function isPathAllowedInCbtfLockdown(pathname: string, activeExams: CbtfActiveExam[]): boolean {
  // Auth, lockdown landing, PrairieTest Custom Start URL launcher, and telemetry tunnel are always reachable
  if (
    pathname === "/cbtf-lockdown" ||
    CBTF_START_PATH_RE.test(pathname) ||
    pathname === "/sign-in" ||
    pathname.startsWith("/auth/") ||
    pathname === "/api/tunnel"
  ) {
    return true;
  }

  for (const exam of activeExams) {
    if (exam.submission_id == null) continue;
    // Exam submission viewer (files / checks / results / root of that exact submission)
    const subPrefix = `/course/${exam.class_id}/assignments/${exam.assignment_id}/submissions/${exam.submission_id}`;
    if (pathname === subPrefix || pathname.startsWith(`${subPrefix}/`)) {
      return true;
    }
    // Authenticated binary file proxy for this exact exam submission
    const fileProxyPrefix = `/api/submissions/${exam.submission_id}/files/`;
    if (pathname.startsWith(fileProxyPrefix)) {
      return true;
    }
  }

  return false;
}
