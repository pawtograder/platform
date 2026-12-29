/**
 * Confirms which candidate pull request is "the" submission PR for a pr-mode
 * assignment, then ingests that PR's current state as a submission.
 *
 * Used when pr_identification is `manual`, or when `base_branch`/
 * `branch_convention` matched several candidate PRs and the student must pick
 * one. The webhook records candidates as unconfirmed `submission_pr_links`; this
 * function flips the chosen one to confirmed (a DB trigger unconfirms the
 * siblings), reads the PR head/base straight from GitHub, and calls
 * `ingest_pr_submission` so the confirmed PR immediately produces a submission.
 *
 * Request:  { link_id: number; submission_id?: number }
 * Response: { submission_id: number | null }
 *
 * With `submission_id`, it instead retries the file sync of that existing PR
 * submission of the link ("Retry file sync" in the PR panel): it re-downloads the
 * submission's stored head commit under a fresh ingestion lease, without
 * confirming anything or creating a new version.
 *
 * Authorization: caller must be the link's owner (the student, or a member of
 * the owning group) or an instructor/grader in the link's class.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getPullRequest } from "../_shared/GitHubWrapper.ts";
import {
  GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE,
  isGroupsOnlyIndividualSubmissionRejected
} from "../_shared/groupSubmissionPolicy.ts";
import { assertUserIsInCourse, SecurityError, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import {
  ingestPrSubmissionFiles,
  PrIngestionInProgressError,
  PrSubmissionMissingError,
  PrSubmissionNoFilesError
} from "../_shared/PrSubmissionFiles.ts";
import { IngestionSchemaNotReadyError, isIngestionSchemaNotReadyError } from "../_shared/ingestionSchema.ts";
import { isSupersededPendingPrVersion } from "../_shared/prPendingVersions.ts";
import { prStateFromPullRequest } from "../_shared/PrState.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

type RequestBody = { link_id: number; submission_id?: number };

/** Shown when the student or group finalized early and no instructor has reopened them. */
const FINALIZED_EARLY_PR_ERROR_MESSAGE =
  "You have already finalized your submission for this assignment, so a different pull request cannot be submitted.";

export type PrLinkConfirmResponse = { submission_id: number | null };

async function handleRequest(req: Request, scope: Sentry.Scope): Promise<PrLinkConfirmResponse> {
  const { link_id, submission_id }: RequestBody = await req.json();
  scope?.setTag("function", "pr-link-confirm");
  if (!link_id) {
    throw new UserVisibleError("link_id is required");
  }
  scope?.setTag("link_id", String(link_id));
  if (submission_id !== undefined) {
    if (typeof submission_id !== "number" || !Number.isInteger(submission_id) || submission_id <= 0) {
      throw new UserVisibleError("submission_id must be a positive integer", 400);
    }
    scope?.setTag("retry_submission_id", String(submission_id));
  }

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  const { data: link } = await adminSupabase
    .from("submission_pr_links")
    .select("id, class_id, assignment_id, profile_id, assignment_group_id, pr_repo, pr_number")
    .eq("id", link_id)
    .maybeSingle();
  if (!link) {
    throw new UserVisibleError("Pull request link not found");
  }

  // Authorize: staff in the class, or the owning student/group member.
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    throw new SecurityError("Missing Authorization header");
  }
  const { enrollment } = await assertUserIsInCourse(link.class_id, authHeader);
  const isStaff = enrollment.role === "instructor" || enrollment.role === "grader";
  let isOwner = false;
  if (!isStaff) {
    if (link.profile_id) {
      isOwner = enrollment.private_profile_id === link.profile_id;
    } else if (link.assignment_group_id) {
      const { data: membership } = await adminSupabase
        .from("assignment_groups_members")
        .select("id")
        .eq("assignment_group_id", link.assignment_group_id)
        .eq("profile_id", enrollment.private_profile_id)
        .maybeSingle();
      isOwner = !!membership;
    }
    if (!isOwner) {
      throw new SecurityError("You can only confirm your own pull request");
    }
  }

  // PR mode reads the pull request from GitHub, where a Forgejo repo's owner/name may be someone else's repo.
  const { data: assignment } = await adminSupabase
    .from("assignments")
    .select("git_provider, group_config")
    .eq("id", link.assignment_id)
    .maybeSingle();
  if (assignment?.git_provider !== "github") {
    throw new UserVisibleError("Pull request submissions are only supported for GitHub assignments", 400);
  }
  if (
    isGroupsOnlyIndividualSubmissionRejected({
      groupConfig: assignment.group_config,
      assignmentGroupId: link.assignment_group_id
    })
  ) {
    // Match ingest_pr_submission: exempt only when the link OWNER is active course staff
    // (Instructor Test Assignment), not merely when staff calls confirm on a student's legacy link.
    // Checking before setting confirmed=true prevents unconfirming siblings via trigger on a
    // link that ingest_pr_submission will reject.
    let linkOwnerIsStaff = false;
    if (link.profile_id) {
      const { data: ownerStaffRole, error: ownerStaffRoleError } = await adminSupabase
        .from("user_roles")
        .select("id")
        .eq("class_id", link.class_id)
        .eq("private_profile_id", link.profile_id)
        .in("role", ["instructor", "grader", "admin"])
        .eq("disabled", false)
        .limit(1)
        .maybeSingle();
      if (ownerStaffRoleError) {
        Sentry.captureException(ownerStaffRoleError, scope);
        throw new UserVisibleError(`Could not verify pull request owner role: ${ownerStaffRoleError.message}`);
      }
      linkOwnerIsStaff = !!ownerStaffRole;
    }
    if (!linkOwnerIsStaff) {
      throw new UserVisibleError(GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE, 403);
    }
  }

  // Retry the file sync of an existing PR submission of this link. Syncs the stored
  // head commit; never calls ingest_pr_submission, so it neither confirms the link nor
  // creates a version for a newer head. complete_submission_ingestion_lease activates
  // the row only if it was waiting to replace the active submission and its PR is still
  // the confirmed one. Only the version the PR panel offers can be retried: the newest
  // pending version of this PR that is or will become the active submission
  // (summarizePendingPrVersions in lib/prSubmissionSync.ts).
  if (submission_id !== undefined) {
    const { data: pendingSub, error: pendingSubError } = await adminSupabase
      .from("submissions")
      .select(
        "id, class_id, assignment_id, profile_id, assignment_group_id, repository, submitted_via, pr_number, head_sha, sha, ingestion_pending, is_active, activate_on_ingestion_complete, created_at"
      )
      .eq("id", submission_id)
      .maybeSingle();
    if (pendingSubError) {
      if (isIngestionSchemaNotReadyError(pendingSubError)) {
        throw new UserVisibleError(
          "Pawtograder is being updated, so the files could not be synced yet. Try again in a few minutes.",
          503
        );
      }
      Sentry.captureException(pendingSubError, scope);
      throw new UserVisibleError(`Could not load pull request submission: ${pendingSubError.message}`, 500);
    }

    const matchesOwner = link.assignment_group_id
      ? pendingSub?.assignment_group_id === link.assignment_group_id
      : pendingSub?.profile_id === link.profile_id && pendingSub?.assignment_group_id === null;
    if (
      !pendingSub ||
      pendingSub.class_id !== link.class_id ||
      pendingSub.assignment_id !== link.assignment_id ||
      pendingSub.submitted_via !== "pr" ||
      pendingSub.repository !== link.pr_repo ||
      pendingSub.pr_number !== link.pr_number ||
      !matchesOwner
    ) {
      throw new UserVisibleError("Pull request submission not found for this link", 404);
    }

    if (!pendingSub.ingestion_pending) {
      return { submission_id: pendingSub.id };
    }

    if (!pendingSub.is_active && !pendingSub.activate_on_ingestion_complete) {
      throw new UserVisibleError(
        "This version of the pull request has been replaced, so its files are not synced. Refresh the page.",
        409
      );
    }
    let siblingsQuery = adminSupabase
      .from("submissions")
      .select("id, created_at")
      .eq("assignment_id", link.assignment_id)
      .eq("submitted_via", "pr")
      .eq("repository", link.pr_repo)
      .eq("pr_number", link.pr_number)
      .eq("ingestion_pending", true)
      .or("is_active.eq.true,activate_on_ingestion_complete.eq.true")
      .neq("id", pendingSub.id);
    if (link.assignment_group_id) {
      siblingsQuery = siblingsQuery.eq("assignment_group_id", link.assignment_group_id);
    } else if (link.profile_id) {
      siblingsQuery = siblingsQuery.eq("profile_id", link.profile_id).is("assignment_group_id", null);
    } else {
      siblingsQuery = siblingsQuery.is("profile_id", null).is("assignment_group_id", null);
    }
    const { data: pendingSiblings, error: pendingSiblingsError } = await siblingsQuery;
    if (pendingSiblingsError) {
      Sentry.captureException(pendingSiblingsError, scope);
      throw new UserVisibleError(`Could not load pull request submission: ${pendingSiblingsError.message}`, 500);
    }
    if (isSupersededPendingPrVersion(pendingSub, pendingSiblings ?? [])) {
      throw new UserVisibleError(
        "A newer version of this pull request is waiting to sync; retry that one instead. Refresh the page.",
        409
      );
    }

    const targetHeadSha = pendingSub.head_sha || pendingSub.sha;
    if (!targetHeadSha) {
      throw new UserVisibleError("This pull request submission has no commit to sync", 400);
    }

    const retryPr = await getPullRequest(link.pr_repo, link.pr_number, scope);
    const retryHeadRepo = retryPr.head.repo?.full_name;
    if (!retryHeadRepo) {
      throw new UserVisibleError(
        "This pull request's head repository is no longer on GitHub, so its files cannot be synced. Open a pull request from an existing repository and try again.",
        400
      );
    }

    await syncPrFilesOrThrow(
      () =>
        ingestPrSubmissionFiles({
          adminSupabase,
          submissionId: pendingSub.id,
          classId: link.class_id,
          profileId: link.assignment_group_id ? null : link.profile_id,
          groupId: link.assignment_group_id ?? null,
          headRepo: retryHeadRepo,
          headSha: targetHeadSha,
          scope
        }),
      scope
    );

    return { submission_id: pendingSub.id };
  }

  // A student or group that finalized early keeps the submission they finalized: confirming a
  // pull request would make a new version, which ingest_pr_submission refuses under the
  // submitter's counter lock. Checked first, so a refused confirm does not unconfirm the
  // currently confirmed link through the single-confirmed trigger. Staff confirming for a
  // student are refused too; an instructor reopens the student with an extension first.
  // (The retry above only syncs files of an existing version, which does not become active
  // while the finalization is in force.)
  if (link.assignment_group_id || link.profile_id) {
    const { data: activeFinalizedAt, error: finalizationError } = await adminSupabase.rpc(
      "_active_early_finalization_at",
      {
        p_assignment_id: link.assignment_id,
        // Exactly one is set; the SQL parameters are nullable but the generated types mark them required.
        p_profile_id: (link.assignment_group_id ? null : link.profile_id) as string,
        p_assignment_group_id: (link.assignment_group_id ?? null) as number
      }
    );
    if (finalizationError) {
      Sentry.captureException(finalizationError, scope);
      throw new UserVisibleError(`Could not check early finalization: ${finalizationError.message}`);
    }
    if (activeFinalizedAt != null) {
      throw new UserVisibleError(FINALIZED_EARLY_PR_ERROR_MESSAGE, 400);
    }
  }

  // Read the PR's current head/base straight from GitHub (the webhook payload that
  // created the candidate may be stale by now) BEFORE mutating any DB state.
  // getPullRequest can throw (PR deleted, GitHub outage / rate-limit); doing it
  // first means such a failure leaves the link table untouched, instead of having
  // already flipped this link to confirmed (and unconfirmed every sibling via the
  // single-confirmed trigger) with no submission to show for it.
  const pr = await getPullRequest(link.pr_repo, link.pr_number, scope);
  const prState = prStateFromPullRequest(pr);

  // Mark this link confirmed; the single-confirmed trigger unconfirms siblings.
  const { error: confirmError } = await adminSupabase
    .from("submission_pr_links")
    .update({ confirmed: true })
    .eq("id", link.id);
  if (confirmError) {
    throw new UserVisibleError(`Could not confirm pull request: ${confirmError.message}`);
  }

  const { data: submissionId, error: ingestError } = await adminSupabase.rpc("ingest_pr_submission", {
    p_assignment_id: link.assignment_id,
    p_profile_id: link.profile_id ?? undefined,
    p_assignment_group_id: link.assignment_group_id ?? undefined,
    p_pr_repo: link.pr_repo,
    p_pr_number: link.pr_number,
    p_base_sha: pr.base.sha,
    p_head_sha: pr.head.sha,
    p_pr_state: prState,
    // Already confirmed above; don't let auto-confirm logic second-guess it.
    p_auto_confirm: false
  });
  if (ingestError) {
    // Compensate: ingest failed after we flipped this link to confirmed, so roll it
    // back to unconfirmed. Otherwise we'd leave a confirmed link with no submission
    // (violating "only confirmed links produce submissions") until a manual retry.
    // Best-effort — report the original ingest error regardless of the revert.
    const { error: revertError } = await adminSupabase
      .from("submission_pr_links")
      .update({ confirmed: false })
      .eq("id", link.id);
    if (revertError) {
      Sentry.captureException(revertError, scope);
    }
    if (ingestError.details === "finalized_early") {
      throw new UserVisibleError(FINALIZED_EARLY_PR_ERROR_MESSAGE, 400);
    }
    throw new UserVisibleError(`Could not ingest pull request submission: ${ingestError.message}`);
  }

  // Pull the confirmed PR head fork's files into submission_files so the
  // submission is viewable/gradable (ingest_pr_submission only makes the row).
  // The row stays ingestion_pending until this succeeds; on failure the student
  // sees "Retry file sync" in the PR panel, which calls back here with submission_id.
  const headRepo = pr.head.repo?.full_name;
  if (submissionId && headRepo) {
    await syncPrFilesOrThrow(
      () =>
        ingestPrSubmissionFiles({
          adminSupabase,
          submissionId: submissionId as number,
          classId: link.class_id,
          profileId: link.assignment_group_id ? null : link.profile_id,
          groupId: link.assignment_group_id ?? null,
          headRepo,
          headSha: pr.head.sha,
          scope
        }),
      scope,
      "Pull request was confirmed, but syncing its files failed."
    );
  }

  return { submission_id: (submissionId as number | null) ?? null };
}

/** Runs a PR file sync and maps its failures to user-visible errors. */
async function syncPrFilesOrThrow(
  sync: () => Promise<void>,
  scope: Sentry.Scope,
  prefix = "Syncing pull request files failed."
): Promise<void> {
  try {
    await sync();
  } catch (filesError) {
    if (filesError instanceof PrSubmissionMissingError) {
      throw new UserVisibleError("This pull request submission was removed. Refresh the page and try again.", 404);
    }
    if (filesError instanceof PrIngestionInProgressError) {
      throw new UserVisibleError("This pull request's files are already syncing. Refresh the page in a moment.", 409);
    }
    if (filesError instanceof PrSubmissionNoFilesError) {
      throw new UserVisibleError(
        "This pull request's latest commit has no files to submit. Push your code to the pull request, then try again.",
        422
      );
    }
    if (filesError instanceof IngestionSchemaNotReadyError) {
      throw new UserVisibleError(
        "Pawtograder is being updated, so the files could not be synced yet. Try again in a few minutes.",
        503
      );
    }
    Sentry.captureException(filesError, scope);
    throw new UserVisibleError(
      `${prefix} Click "Retry file sync" to try again: ${filesError instanceof Error ? filesError.message : String(filesError)}`,
      502
    );
  }
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
