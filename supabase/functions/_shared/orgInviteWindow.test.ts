/**
 * Unit tests for the GitHub org invitation window.
 *
 * This predicate decides whether automation mails a student a GitHub invitation, so both directions
 * are contractual: a class with no term dates must NEVER be invited into (that is the whole reason
 * the reconciler alerts instead of guessing), and a class in session with a lapsed invitation must
 * ALWAYS be, or the student stays locked out of the org for the term.
 *
 * Run from supabase/functions:  deno test --allow-env _shared/orgInviteWindow.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  INVITE_STALE_DAYS,
  INVITE_WINDOW_LEAD_DAYS,
  INVITE_WINDOW_TRAIL_DAYS,
  isActiveOrgMembershipOf,
  isInvitationStale,
  isOrgInviteWindowKnownClosed,
  isOrgInviteWindowOpen,
  isSelfDeparture,
  shouldSendOrgInvitation,
  siblingInviteTeamSlugs,
  type EnrollmentForInvite
} from "./orgInviteWindow.ts";

const TERM = { start_date: "2026-09-08", end_date: "2026-12-09", archived: false };
const at = (iso: string) => new Date(iso);

Deno.test("window: open during the term", () => {
  assertEquals(isOrgInviteWindowOpen(TERM, at("2026-10-01T12:00:00Z")), true);
  assertEquals(isOrgInviteWindowOpen(TERM, at("2026-09-08T00:00:00Z")), true);
});

Deno.test("window: opens exactly LEAD days before start_date, not earlier", () => {
  const leadOpen = at(`2026-09-0${8 - INVITE_WINDOW_LEAD_DAYS}T00:00:00Z`); // 2026-09-01
  assertEquals(isOrgInviteWindowOpen(TERM, leadOpen), true);
  assertEquals(isOrgInviteWindowOpen(TERM, at("2026-08-31T23:59:59Z")), false);
  // A course shell created for next spring must not mail anyone today.
  assertEquals(isOrgInviteWindowOpen(TERM, at("2026-06-01T00:00:00Z")), false);
});

Deno.test("window: stays open through the whole TRAIL-th day after end_date, then closes", () => {
  const lastDay = new Date(Date.UTC(2026, 11, 9) + INVITE_WINDOW_TRAIL_DAYS * 24 * 60 * 60 * 1000);
  assertEquals(isOrgInviteWindowOpen(TERM, new Date(lastDay.getTime() + 23 * 60 * 60 * 1000)), true);
  assertEquals(isOrgInviteWindowOpen(TERM, new Date(lastDay.getTime() + 25 * 60 * 60 * 1000)), false);
  assertEquals(isOrgInviteWindowOpen(TERM, at("2027-03-01T00:00:00Z")), false);
});

Deno.test("window: missing or malformed term dates are CLOSED, never assumed open", () => {
  const now = at("2026-10-01T12:00:00Z");
  assertEquals(isOrgInviteWindowOpen({ ...TERM, start_date: null }, now), false);
  assertEquals(isOrgInviteWindowOpen({ ...TERM, end_date: null }, now), false);
  assertEquals(isOrgInviteWindowOpen({ start_date: null, end_date: null }, now), false);
  assertEquals(isOrgInviteWindowOpen({ ...TERM, start_date: "" }, now), false);
  assertEquals(isOrgInviteWindowOpen({ ...TERM, start_date: "not-a-date" }, now), false);
  // Date.UTC would silently roll this into 2027-02-14; the round-trip guard rejects it instead.
  assertEquals(isOrgInviteWindowOpen({ ...TERM, start_date: "2026-13-45" }, now), false);
  // A timestamp is not a date column value, and must not be coerced into one.
  assertEquals(isOrgInviteWindowOpen({ ...TERM, start_date: "2026-09-08T00:00:00Z" }, now), false);
});

Deno.test("window: archived classes are closed even mid-term", () => {
  assertEquals(isOrgInviteWindowOpen({ ...TERM, archived: true }, at("2026-10-01T12:00:00Z")), false);
});

Deno.test("staleness: null means never invited (not stale), and the boundary is INVITE_STALE_DAYS", () => {
  const now = at("2026-10-08T12:00:00Z");
  assertEquals(isInvitationStale(null, now), false);
  assertEquals(isInvitationStale(undefined, now), false);
  const dayMs = 24 * 60 * 60 * 1000;
  const exactlyStale = new Date(now.getTime() - INVITE_STALE_DAYS * dayMs).toISOString();
  const oneHourShort = new Date(now.getTime() - INVITE_STALE_DAYS * dayMs + 60 * 60 * 1000).toISOString();
  assertEquals(isInvitationStale(exactlyStale, now), true);
  assertEquals(isInvitationStale(oneHourShort, now), false);
});

Deno.test("staleness: an unreadable timestamp is treated as stale", () => {
  assertEquals(isInvitationStale("whenever", at("2026-10-08T12:00:00Z")), true);
});

Deno.test("shouldSendOrgInvitation: first invitation is sent regardless of the window", () => {
  // Enrollment onboarding must not depend on a class having filled in its term dates.
  assertEquals(
    shouldSendOrgInvitation({
      invitationDate: null,
      cls: { start_date: null, end_date: null },
      now: at("2026-10-01T12:00:00Z")
    }),
    true
  );
});

Deno.test("shouldSendOrgInvitation: a lapsed invitation is re-sent only inside the window", () => {
  const now = at("2026-10-01T12:00:00Z");
  const lapsed = "2026-09-10T12:00:00Z";
  assertEquals(shouldSendOrgInvitation({ invitationDate: lapsed, cls: TERM, now }), true);
  // Same lapsed invitation, class over since June: no mail.
  assertEquals(
    shouldSendOrgInvitation({ invitationDate: lapsed, cls: { start_date: "2026-01-06", end_date: "2026-04-20" }, now }),
    false
  );
  // Same lapsed invitation, class with no term dates: no mail, the reconciler alerts instead.
  assertEquals(
    shouldSendOrgInvitation({ invitationDate: lapsed, cls: { start_date: null, end_date: null }, now }),
    false
  );
});

Deno.test("shouldSendOrgInvitation: a still-valid invitation is not duplicated", () => {
  const now = at("2026-10-01T12:00:00Z");
  assertEquals(shouldSendOrgInvitation({ invitationDate: "2026-09-29T12:00:00Z", cls: TERM, now }), false);
});

Deno.test("shouldSendOrgInvitation: forceReinvite bypasses staleness (the reconciler stamps before enqueuing)", () => {
  const now = at("2026-10-01T12:00:00Z");
  // The reconciler sets invitation_date = now() when it enqueues, so by the time the worker runs the
  // envelope the invitation looks fresh. Without the bypass the queued repair would be a no-op.
  assertEquals(
    shouldSendOrgInvitation({ invitationDate: "2026-10-01T11:59:00Z", cls: TERM, forceReinvite: true, now }),
    true
  );
});

Deno.test("shouldSendOrgInvitation: forceReinvite does NOT bypass the window", () => {
  // An envelope can be delivered long after it was queued (backlog, retry ladder, dead-letter
  // re-drive, or a redelivery after an archive failure), so the window has to hold at send time and
  // not merely at enqueue time.
  const now = at("2026-10-01T12:00:00Z");
  const forced = { invitationDate: "2026-10-01T11:59:00Z", forceReinvite: true, now };
  assertEquals(
    shouldSendOrgInvitation({ ...forced, cls: { start_date: "2026-01-06", end_date: "2026-04-20" } }),
    false
  );
  assertEquals(shouldSendOrgInvitation({ ...forced, cls: { ...TERM, archived: true } }), false);
  assertEquals(shouldSendOrgInvitation({ ...forced, cls: { start_date: null, end_date: null } }), false);
});

Deno.test("isOrgInviteWindowKnownClosed: only on evidence, so the self-service escape hatch survives", () => {
  const now = at("2026-10-01T12:00:00Z");
  // Undated classes are "unknown", not "closed": github-user-sync must keep reconciling them, which
  // is the opposite of what isOrgInviteWindowOpen says about the same class.
  assertEquals(isOrgInviteWindowKnownClosed({ start_date: null, end_date: null }, now), false);
  assertEquals(isOrgInviteWindowOpen({ start_date: null, end_date: null }, now), false);
  assertEquals(isOrgInviteWindowKnownClosed({ ...TERM, end_date: null }, now), false);
  // Dated and finished, or archived: proven closed.
  assertEquals(isOrgInviteWindowKnownClosed({ start_date: "2026-01-06", end_date: "2026-04-20" }, now), true);
  assertEquals(isOrgInviteWindowKnownClosed({ start_date: "2027-01-06", end_date: "2027-04-20" }, now), true);
  assertEquals(isOrgInviteWindowKnownClosed({ start_date: null, end_date: null, archived: true }, now), true);
  // In session: open.
  assertEquals(isOrgInviteWindowKnownClosed(TERM, now), false);
});

Deno.test("shouldSendOrgInvitation: force does not read invitation_date at all", () => {
  // Deliberate: invitation_date is stamped org-wide by the member_invited webhook, so a fresh value
  // can mean "another class in the same org just invited this user", not "this envelope already
  // ran". Suppressing on it would skip a real repair and hold the sweep off for another staleness
  // period; duplicate sends are suppressed in reinviteToOrgTeam, against GitHub's own state.
  const now = at("2026-10-01T12:00:00Z");
  const forced = { cls: TERM, forceReinvite: true, now };
  assertEquals(shouldSendOrgInvitation({ ...forced, invitationDate: "2026-10-01T11:59:59Z" }), true);
  assertEquals(shouldSendOrgInvitation({ ...forced, invitationDate: null }), true);
});

// siblingInviteTeamSlugs: which other enrollments a fresh invitation should carry teams for.

const SIBLING_NOW = at("2026-10-01T12:00:00Z");
function enrollment(
  overrides: Partial<EnrollmentForInvite> & { cls?: Partial<NonNullable<EnrollmentForInvite["classes"]>> }
) {
  const { cls, ...rest } = overrides;
  return {
    role: "student",
    disabled: false,
    github_org_confirmed: false,
    ...rest,
    classes: { id: 2, slug: "sibling", github_org: "org", is_demo: false, ...TERM, ...cls }
  } as EnrollmentForInvite;
}

Deno.test("siblingInviteTeamSlugs: a live unconfirmed sibling enrollment contributes its team", () => {
  assertEquals(siblingInviteTeamSlugs([enrollment({})], "org", 1, SIBLING_NOW), ["sibling-students"]);
  assertEquals(siblingInviteTeamSlugs([enrollment({ role: "grader" })], "org", 1, SIBLING_NOW), ["sibling-staff"]);
});

Deno.test("siblingInviteTeamSlugs: never the class being invited to, or another org", () => {
  assertEquals(siblingInviteTeamSlugs([enrollment({ cls: { id: 1 } })], "org", 1, SIBLING_NOW), []);
  assertEquals(siblingInviteTeamSlugs([enrollment({ cls: { github_org: "other" } })], "org", 1, SIBLING_NOW), []);
});

Deno.test("siblingInviteTeamSlugs: the org matches case-insensitively", () => {
  assertEquals(siblingInviteTeamSlugs([enrollment({ cls: { github_org: "ORG" } })], "Org", 1, SIBLING_NOW), [
    "sibling-students"
  ]);
});

Deno.test("siblingInviteTeamSlugs: a dropped enrollment is never re-invited", () => {
  assertEquals(siblingInviteTeamSlugs([enrollment({ disabled: true })], "org", 1, SIBLING_NOW), []);
});

Deno.test("siblingInviteTeamSlugs: a class the user left the org from is not carried", () => {
  // Accepting would confirm that class through the membership webhook and clear its departure marker.
  assertEquals(
    siblingInviteTeamSlugs([enrollment({ github_org_left_at: "2026-09-20T00:00:00Z" })], "org", 1, SIBLING_NOW),
    []
  );
  assertEquals(siblingInviteTeamSlugs([enrollment({ github_org_left_at: null })], "org", 1, SIBLING_NOW), [
    "sibling-students"
  ]);
});

Deno.test("siblingInviteTeamSlugs: confirmed, demo, slugless, and out-of-window classes are skipped", () => {
  assertEquals(
    siblingInviteTeamSlugs(
      [
        enrollment({ github_org_confirmed: true }),
        enrollment({ cls: { is_demo: true } }),
        enrollment({ cls: { slug: null } }),
        enrollment({ cls: { archived: true } }),
        enrollment({ cls: { start_date: null } })
      ],
      "org",
      1,
      SIBLING_NOW
    ),
    []
  );
});

Deno.test("siblingInviteTeamSlugs: duplicate roles in one class yield one team", () => {
  assertEquals(
    siblingInviteTeamSlugs([enrollment({ role: "grader" }), enrollment({ role: "instructor" })], "org", 1, SIBLING_NOW),
    ["sibling-staff"]
  );
});

Deno.test("isSelfDeparture: the member leaving on their own counts, matched by account id", () => {
  assertEquals(isSelfDeparture({ login: "Tetraslam", id: 73337228 }, { login: "Tetraslam", id: 73337228 }), true);
  // A rename between the event and our lookup does not matter: the id is the identity.
  assertEquals(isSelfDeparture({ login: "new-name", id: 42 }, { login: "old-name", id: 42 }), true);
});

Deno.test("isSelfDeparture: removal by an owner or by our App is not a departure", () => {
  assertEquals(isSelfDeparture({ login: "student", id: 1 }, { login: "an-instructor", id: 2 }), false);
  assertEquals(
    isSelfDeparture({ login: "student", id: 1 }, { login: "khoury-pawtograder[bot]", id: 302219559 }),
    false
  );
  // Same login but different ids: trust the ids.
  assertEquals(isSelfDeparture({ login: "student", id: 1 }, { login: "student", id: 2 }), false);
});

Deno.test("isSelfDeparture: falls back to a case-insensitive login only when an id is missing", () => {
  assertEquals(isSelfDeparture({ login: "Student" }, { login: "student", id: 2 }), true);
  assertEquals(isSelfDeparture({ login: "student", id: 1 }, { login: "other" }), false);
});

Deno.test("isSelfDeparture: an unattributable removal is NOT a departure, so it is still repaired", () => {
  assertEquals(isSelfDeparture({ login: "student", id: 1 }, undefined), false);
  assertEquals(isSelfDeparture({ login: "student", id: 1 }, null), false);
  assertEquals(isSelfDeparture(undefined, { login: "student", id: 1 }), false);
  assertEquals(isSelfDeparture({ login: null }, { login: null }), false);
});

Deno.test("isActiveOrgMembershipOf: only an active membership of the same account counts", () => {
  assertEquals(isActiveOrgMembershipOf({ state: "active", user: { id: 7 } }, 7), true);
  // A delayed join after a newer departure: GitHub no longer has them (404 -> null).
  assertEquals(isActiveOrgMembershipOf(null, 7), false);
  assertEquals(isActiveOrgMembershipOf(undefined, 7), false);
  // A pending invitation is not membership.
  assertEquals(isActiveOrgMembershipOf({ state: "pending", user: { id: 7 } }, 7), false);
  // The login now belongs to a different account.
  assertEquals(isActiveOrgMembershipOf({ state: "active", user: { id: 8 } }, 7), false);
});

Deno.test("isActiveOrgMembershipOf: without an account id from the webhook, active is enough", () => {
  assertEquals(isActiveOrgMembershipOf({ state: "active", user: { id: 8 } }, undefined), true);
  assertEquals(isActiveOrgMembershipOf({ state: "active" }, null), true);
  assertEquals(isActiveOrgMembershipOf({ state: "pending" }, null), false);
});
