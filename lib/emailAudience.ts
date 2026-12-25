import type { Assignment, Submission, UserRole } from "@/utils/supabase/DatabaseTypes";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { createClient } from "@/utils/supabase/client";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState } from "react";

/**
 * Recipient data for the course emails page. PostgREST returns at most 1,000 rows per request, so
 * a single read of a large course's enrollments or submissions is silently cut short: "Not
 * submitted" then emailed students whose submission was past the cut. These loaders read every
 * row, a page at a time in id order, and the submissions loader asks the server for one assignment
 * only.
 *
 * Pages are read by key (`id > last id read`), not by offset. A student who resubmits while the
 * pages load deactivates a row already read; with offsets every later page would then start one
 * row late and skip a submission, while by key no unrelated row is skipped. The student is still
 * seen, through the old row or the new one.
 */

export type EmailRecipient = { email: string; user_id: string };

export type UserRoleWithUserDetails = UserRole & { users: EmailRecipient };

export type SubmissionWithRecipients = Submission & {
  /** Recipient of an individual submission. */
  user_roles: { users: EmailRecipient } | null;
  /** Recipients of a group submission. */
  assignment_groups: {
    assignment_groups_members: { user_roles: { users: EmailRecipient } }[];
  } | null;
};

// Typed as plain strings so supabase-js does not try to parse the embeds; rows are typed above.
const USER_ROLES_WITH_EMAIL_SELECT: string = "*, users!user_roles_user_id_fkey1(email, user_id)";
const SUBMISSIONS_WITH_RECIPIENTS_SELECT: string =
  "*, user_roles!submissions_profile_id_fkey(users!user_roles_user_id_fkey1(email, user_id)), " +
  "assignment_groups!submissions_assignment_group_id_fkey(assignment_groups_members!assignment_groups_members_assignment_group_id_fkey(user_roles!assignment_groups_members_profile_id_fkey1(users!user_roles_user_id_fkey1(email, user_id))))";

type PagingOptions = { pageSize?: number; isCancelled?: () => boolean };

/** PostgREST's max_rows (supabase/config.toml and the chart's rest.maxRows); a page never holds more. */
const PAGE_SIZE = 1000;

/**
 * Reads every row `query()` matches, `pageSize` rows at a time in id order, each page starting
 * after the last id read. `query` builds a fresh filtered request for each page: postgrest-js
 * builders add filters in place, so one builder cannot be reused across pages.
 */
async function fetchAllById<Row extends { id: number }>(
  // PostgREST builders are generic-heavy; callers pass a fully filtered query before ordering.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query: () => any,
  options?: PagingOptions
): Promise<Row[]> {
  const pageSize = options?.pageSize ?? PAGE_SIZE;
  const rows: Row[] = [];
  let lastId: number | undefined;
  for (;;) {
    if (options?.isCancelled?.()) {
      return rows;
    }
    let page = query();
    if (lastId !== undefined) {
      page = page.gt("id", lastId);
    }
    const { data, error } = await page.order("id", { ascending: true }).limit(pageSize);
    if (error) {
      throw error;
    }
    const pageRows = (data ?? []) as Row[];
    rows.push(...pageRows);
    if (pageRows.length < pageSize) {
      return rows;
    }
    lastId = pageRows[pageRows.length - 1].id;
  }
}

/** Every enrollment in the class with its user's email, in id order. */
export function fetchClassUserRolesWithEmails(
  client: SupabaseClient<Database>,
  classId: number,
  options?: PagingOptions
): Promise<UserRoleWithUserDetails[]> {
  return fetchAllById<UserRoleWithUserDetails>(
    () => client.from("user_roles").select(USER_ROLES_WITH_EMAIL_SELECT).eq("class_id", classId),
    options
  );
}

/** Every active submission for one assignment with its recipients' emails, in id order. */
export function fetchActiveAssignmentSubmissionsWithRecipients(
  client: SupabaseClient<Database>,
  classId: number,
  assignmentId: number,
  options?: PagingOptions
): Promise<SubmissionWithRecipients[]> {
  return fetchAllById<SubmissionWithRecipients>(
    () =>
      client
        .from("submissions")
        .select(SUBMISSIONS_WITH_RECIPIENTS_SELECT)
        .eq("class_id", classId)
        .eq("assignment_id", assignmentId)
        .eq("is_active", true),
    options
  );
}

/** The assignment fields that decide who has submitted it. */
export type AudienceAssignment = Pick<Assignment, "id" | "assignment_type" | "repo_mode">;

/**
 * Whether an empty manual stub (`submitted_via = 'manual'`, made by "Grade anyway" or by Bulk
 * Assign for non-submitters) counts as a submission. As in the auto-assign engine, it does unless
 * this is a code assignment that takes submissions: there a stub means the student did not submit.
 */
export function manualStubsCountAsSubmitted(assignment: AudienceAssignment): boolean {
  return assignment.assignment_type !== "code" || assignment.repo_mode === "no_submission";
}

/**
 * The students an assignment email can reach. A disabled enrollment (a dropped student) is in no
 * audience; staff who mean to write to one can still add them by hand as a Cc.
 */
function enrolledStudents(userRoles: readonly UserRoleWithUserDetails[]): UserRoleWithUserDetails[] {
  return userRoles.filter((role) => role.role === "student" && !role.disabled);
}

/** user_ids with an active submission for the assignment, alone or through a group. */
function submitterUserIds(
  submissions: readonly SubmissionWithRecipients[],
  assignment: AudienceAssignment
): Set<string> {
  const countStubs = manualStubsCountAsSubmitted(assignment);
  return new Set(
    submissions
      .filter(
        (submission) =>
          submission.assignment_id === assignment.id &&
          submission.is_active &&
          (countStubs || submission.submitted_via !== "manual")
      )
      .flatMap((submission) =>
        submission.user_roles
          ? [submission.user_roles.users]
          : (submission.assignment_groups?.assignment_groups_members.map((member) => member.user_roles.users) ?? [])
      )
      .map((recipient) => recipient.user_id)
  );
}

/** Enrolled students who submitted the assignment, alone or through a group. */
export function submittedRecipients(
  userRoles: readonly UserRoleWithUserDetails[],
  submissions: readonly SubmissionWithRecipients[],
  assignment: AudienceAssignment
): EmailRecipient[] {
  const submitted = submitterUserIds(submissions, assignment);
  return enrolledStudents(userRoles)
    .filter((role) => submitted.has(role.users.user_id))
    .map((role) => role.users);
}

/** Enrolled students who have not submitted the assignment, alone or through a group. */
export function notSubmittedRecipients(
  userRoles: readonly UserRoleWithUserDetails[],
  submissions: readonly SubmissionWithRecipients[],
  assignment: AudienceAssignment
): EmailRecipient[] {
  const submitted = submitterUserIds(submissions, assignment);
  return enrolledStudents(userRoles)
    .filter((role) => !submitted.has(role.users.user_id))
    .map((role) => role.users);
}

export type LoadState<Row> = {
  /** Every row, once all pages have loaded; undefined while loading or after an error. */
  rows?: Row[];
  error?: unknown;
};

/**
 * Runs `load` whenever `key` changes, dropping the previous result at once so rows for an earlier
 * key are never shown as the current ones. A null key loads nothing.
 */
function useLoadAllRows<Row>(
  key: string | null,
  load: (client: SupabaseClient<Database>, isCancelled: () => boolean) => Promise<Row[]>
): LoadState<Row> {
  const [state, setState] = useState<LoadState<Row> & { key: string | null }>({ key: null });
  // The key determines what `load` fetches; keep the newest closure without re-running on each render.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  useEffect(() => {
    setState({ key });
    if (key === null) return;
    let cancelled = false;
    loadRef
      .current(createClient(), () => cancelled)
      .then((rows) => {
        if (!cancelled) setState({ key, rows });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ key, error });
      });
    return () => {
      cancelled = true;
    };
  }, [key]);
  return state.key === key ? { rows: state.rows, error: state.error } : {};
}

/** Every enrollment in the class with emails. */
export function useClassUserRolesWithEmails(classId: number): LoadState<UserRoleWithUserDetails> {
  return useLoadAllRows(Number.isFinite(classId) ? String(classId) : null, (client, isCancelled) =>
    fetchClassUserRolesWithEmails(client, classId, { isCancelled })
  );
}

/** Every active submission for the assignment with recipients; nothing while no assignment is chosen. */
export function useActiveAssignmentSubmissionsWithRecipients(
  classId: number,
  assignmentId: number | undefined
): LoadState<SubmissionWithRecipients> {
  return useLoadAllRows(
    Number.isFinite(classId) && assignmentId !== undefined ? `${classId}:${assignmentId}` : null,
    (client, isCancelled) =>
      fetchActiveAssignmentSubmissionsWithRecipients(client, classId, assignmentId ?? -1, { isCancelled })
  );
}
