import { fetchPostgrestAllPages } from "@/lib/TableController";
import type { Submission, UserRole } from "@/utils/supabase/DatabaseTypes";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { createClient } from "@/utils/supabase/client";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState } from "react";

/**
 * Recipient data for the course emails page. PostgREST returns at most 1,000 rows per request, so
 * a single read of a large course's enrollments or submissions is silently cut short: "Not
 * submitted" then emailed students whose submission was past the cut. These loaders page through
 * every row in id order, and the submissions loader asks the server for one assignment only.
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

/** Every enrollment in the class with its user's email, in id order. */
export function fetchClassUserRolesWithEmails(
  client: SupabaseClient<Database>,
  classId: number,
  options?: PagingOptions
): Promise<UserRoleWithUserDetails[]> {
  return fetchPostgrestAllPages<UserRoleWithUserDetails>(
    client.from("user_roles").select(USER_ROLES_WITH_EMAIL_SELECT).eq("class_id", classId),
    [{ column: "id" }],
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
  return fetchPostgrestAllPages<SubmissionWithRecipients>(
    client
      .from("submissions")
      .select(SUBMISSIONS_WITH_RECIPIENTS_SELECT)
      .eq("class_id", classId)
      .eq("assignment_id", assignmentId)
      .eq("is_active", true),
    [{ column: "id" }],
    options
  );
}

/** The people who submitted `assignmentId`: an individual submission's owner, or every group member. */
export function submittedRecipients(
  submissions: readonly SubmissionWithRecipients[],
  assignmentId: number
): EmailRecipient[] {
  return submissions
    .filter((submission) => submission.assignment_id === assignmentId)
    .flatMap((submission) =>
      submission.user_roles
        ? [submission.user_roles.users]
        : (submission.assignment_groups?.assignment_groups_members.map((member) => member.user_roles.users) ?? [])
    );
}

/** Students in the class with no active submission for `assignmentId`, alone or through a group. */
export function notSubmittedRecipients(
  userRoles: readonly UserRoleWithUserDetails[],
  submissions: readonly SubmissionWithRecipients[],
  assignmentId: number
): EmailRecipient[] {
  const submitted = new Set(submittedRecipients(submissions, assignmentId).map((recipient) => recipient.user_id));
  return userRoles
    .filter((role) => role.role === "student" && !submitted.has(role.users.user_id))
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
