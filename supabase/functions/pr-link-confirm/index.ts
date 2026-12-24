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
 * Request:  { link_id: number }
 * Response: { submission_id: number | null }
 *
 * Authorization: caller must be the link's owner (the student, or a member of
 * the owning group) or an instructor/grader in the link's class.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getOctoKit, getPullRequest } from "../_shared/GitHubWrapper.ts";
import { assertUserIsInCourse, SecurityError, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import {
  ingestPrSubmissionFiles,
  PrIngestionInProgressError,
  PrSubmissionMissingError
} from "../_shared/PrSubmissionFiles.ts";
import { prStateFromPullRequest } from "../_shared/PrState.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

type RequestBody = { link_id: number; submission_id?: number };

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
    .select(
      "id, class_id, assignment_id, profile_id, assignment_group_id, pr_repo, pr_number, confirmed, last_head_sha"
    )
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
  let isStaff = false;
  if (!enrollment.disabled && (enrollment.role === "instructor" || enrollment.role === "grader")) {
    if (enrollment.class_role_id != null) {
      const { data: capRow, error: capErr } = await adminSupabase
        .from("role_capabilities")
        .select("capability")
        .eq("role_id", enrollment.class_role_id)
        .eq("capability", "grade_submissions")
        .maybeSingle();
      if (capErr) {
        Sentry.captureException(capErr, scope);
        throw new UserVisibleError(`Could not verify staff permissions: ${capErr.message}`, 500);
      }
      isStaff = Boolean(capRow);
    }
  }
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
    .select("git_provider")
    .eq("id", link.assignment_id)
    .maybeSingle();
  if (assignment?.git_provider !== "github") {
    throw new UserVisibleError("Pull request submissions are only supported for GitHub assignments", 400);
  }

  // Targeted file-sync retry for an existing pending PR submission: retry syncing the stored
  // snapshot (head_sha) without calling ingest_pr_submission, creating a new submission for a
  // newer PR head, or overwriting the webhook's resolved merge-base (base_sha). Allowed for
  // both confirmed links and historical inactive pending PR rows on owned links because
  // complete_pr_submission_ingestion_lease never activates unconfirmed or non-deferred rows.
  if (submission_id !== undefined) {
    const { data: pendingSub, error: pendingSubError } = await adminSupabase
      .from("submissions")
      .select(
        "id, class_id, assignment_id, profile_id, assignment_group_id, repository, submitted_via, pr_number, head_sha, sha, ingestion_pending, staff_triggered"
      )
      .eq("id", submission_id)
      .maybeSingle();
    if (pendingSubError) {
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

    const targetHeadSha = pendingSub.head_sha || pendingSub.sha;
    if (!targetHeadSha) {
      throw new UserVisibleError("Pending pull request submission is missing a commit SHA", 400);
    }

    const pr = await getPullRequest(link.pr_repo, link.pr_number, scope);
    const headRepo = pr.head.repo?.full_name;
    if (!headRepo) {
      throw new UserVisibleError(
        "This pull request's head repository is no longer available on GitHub, so its files cannot be synced. Open a pull request from an active repository and try again.",
        400
      );
    }

    try {
      // Preserve the submission's original activation authorization (`staff_triggered`) rather than
      // inheriting the retrying caller's staff role, so a staff member clicking "Retry file sync"
      // on a failed student PR push never bypasses an intervening student early finalization.
      await ingestPrSubmissionFiles({
        adminSupabase,
        submissionId: pendingSub.id,
        classId: link.class_id,
        profileId: link.assignment_group_id ? null : link.profile_id,
        groupId: link.assignment_group_id ?? null,
        headRepo,
        headSha: targetHeadSha,
        bypassEarlyFinalization: Boolean(pendingSub.staff_triggered),
        scope
      });
    } catch (filesError) {
      if (filesError instanceof PrSubmissionMissingError) {
        throw new UserVisibleError(
          "This pull request submission was removed or superseded. Please refresh and try again.",
          404
        );
      }
      if (filesError instanceof PrIngestionInProgressError) {
        throw new UserVisibleError("Pull request files are already syncing. Please refresh in a moment.", 409);
      }
      Sentry.captureException(filesError, scope);
      throw new UserVisibleError(
        `Syncing pull request files failed. Click "Retry file sync" to try again: ${filesError instanceof Error ? filesError.message : String(filesError)}`,
        502
      );
    }

    return { submission_id: pendingSub.id };
  }

  // Reject stale individual PR confirmations when the student has joined an assignment group so
  // an individual link cannot displace the group's submission.
  if (!link.assignment_group_id && link.profile_id) {
    const { data: groupMembership, error: groupMembershipError } = await adminSupabase
      .from("assignment_groups_members")
      .select("assignment_group_id")
      .eq("assignment_id", link.assignment_id)
      .eq("profile_id", link.profile_id)
      .maybeSingle();
    if (groupMembershipError) {
      Sentry.captureException(groupMembershipError, scope);
      throw new UserVisibleError(`Could not verify group membership: ${groupMembershipError.message}`, 500);
    }
    if (groupMembership) {
      throw new UserVisibleError(
        "This student is in an assignment group for this assignment; confirm the group's pull request instead.",
        400
      );
    }
  }

  let expectedLinkHeadSha: string | null = link.last_head_sha ?? null;
  let linkWasConfirmed = link.confirmed;
  let submissionId: number | null = null;
  let headRepo = "";
  let confirmedHeadSha = "";

  // Revalidate once if an unconfirmed candidate link hits a concurrent/same-second head push
  // between reading GitHub and committing `ingest_pr_submission`.
  for (let attempt = 0; attempt < 2; attempt++) {
    // Snapshot the latest active or deferred-activation submission BEFORE reading GitHub using the
    // same event-time ordering (last_pr_event_updated_at DESC NULLS LAST, ordinal DESC, id DESC) as
    // ingest_pr_submission so an intentional force-push rollback to an older pending submission is
    // never outranked by a higher-ordinal active submission.
    let activeSubQuery = adminSupabase
      .from("submissions")
      .select("id")
      .eq("assignment_id", link.assignment_id)
      .eq("repository", link.pr_repo)
      .eq("pr_number", link.pr_number)
      .or("is_active.eq.true,activate_on_ingestion_complete.eq.true");
    if (link.assignment_group_id) {
      activeSubQuery = activeSubQuery.eq("assignment_group_id", link.assignment_group_id);
    } else if (link.profile_id) {
      activeSubQuery = activeSubQuery.eq("profile_id", link.profile_id).is("assignment_group_id", null);
    }
    const { data: observedActiveSub, error: observedActiveSubError } = await activeSubQuery
      .order("last_pr_event_updated_at", { ascending: false, nullsFirst: false })
      .order("ordinal", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (observedActiveSubError) {
      Sentry.captureException(observedActiveSubError, scope);
      throw new UserVisibleError(`Could not load current active submission: ${observedActiveSubError.message}`, 500);
    }
    const expectedActiveSubmissionId = observedActiveSub?.id ?? null;

    // Read the PR's current head/base straight from GitHub (the webhook payload that
    // created the candidate may be stale by now) BEFORE mutating any DB state.
    // getPullRequest can throw (PR deleted, GitHub outage / rate-limit); doing it
    // first means such a failure leaves the link table untouched, instead of having
    // already flipped this link to confirmed (and unconfirmed every sibling via the
    // single-confirmed trigger) with no submission to show for it.
    const pr = await getPullRequest(link.pr_repo, link.pr_number, scope);
    const prState = prStateFromPullRequest(pr);
    const liveHeadRepo = pr.head.repo?.full_name;
    if (!liveHeadRepo) {
      throw new UserVisibleError(
        "This pull request's head repository is no longer available on GitHub, so its files cannot be synced. Open a pull request from an active repository and try again.",
        400
      );
    }
    headRepo = liveHeadRepo;
    confirmedHeadSha = pr.head.sha;

    // Resolve the diff base to the merge-base (best-effort, falling back to pr.base.sha) BEFORE
    // mutating submission_pr_links so no DB state is modified while GitHub API calls are in flight.
    // Track whether merge-base resolution actually succeeded so a transient compare failure falling
    // back to the base tip never overwrites an existing submission's previously resolved merge-base.
    let baseSha = pr.base.sha;
    let baseShaResolved = false;
    try {
      const octokit = await getOctoKit(link.pr_repo, scope);
      if (octokit) {
        const [upOwner, upName] = link.pr_repo.split("/");
        const headOwner = headRepo.split("/")[0];
        const { data: cmp } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
          owner: upOwner,
          repo: upName,
          basehead: `${pr.base.sha}...${headOwner}:${pr.head.sha}`
        });
        if (cmp?.merge_base_commit?.sha) {
          baseSha = cmp.merge_base_commit.sha;
          baseShaResolved = true;
        }
      }
    } catch (mergeBaseErr) {
      Sentry.captureException(mergeBaseErr, scope);
    }

    // Atomically confirm this link (unconfirming siblings via the single-confirmed trigger),
    // enforce group-membership and deadline rules, and ingest/reactivate the submission row in
    // one DB transaction under ingest_pr_submission's advisory lock. If any check fails, the
    // entire transaction rolls back so the previously confirmed PR stays confirmed.
    const { data: ingestedId, error: ingestError } = await adminSupabase.rpc("ingest_pr_submission", {
      p_assignment_id: link.assignment_id,
      p_profile_id: link.profile_id ?? undefined,
      p_assignment_group_id: link.assignment_group_id ?? undefined,
      p_pr_repo: link.pr_repo,
      p_pr_number: link.pr_number,
      p_base_sha: baseSha,
      p_head_sha: pr.head.sha,
      p_pr_state: prState,
      p_auto_confirm: false,
      p_activate_existing: true,
      p_is_staff: isStaff,
      p_expected_active_submission_id: expectedActiveSubmissionId ?? undefined,
      p_pr_updated_at: pr.updated_at ?? undefined,
      p_base_sha_is_merge_base: baseShaResolved,
      p_expected_link_head_sha: expectedLinkHeadSha ?? undefined
    });
    if (ingestError) {
      throw new UserVisibleError(`Could not confirm pull request submission: ${ingestError.message}`);
    }
    if (ingestedId) {
      submissionId = ingestedId as number;
      break;
    }

    // If an unconfirmed candidate link returned NULL (e.g. a synchronize webhook recorded a new
    // head SHA in the same timestamp second while getPullRequest was in flight), reload the link
    // and revalidate the live GitHub head once before returning 409.
    if (attempt === 0 && !linkWasConfirmed) {
      const { data: freshLink } = await adminSupabase
        .from("submission_pr_links")
        .select("confirmed, last_head_sha")
        .eq("id", link.id)
        .maybeSingle();
      if (!freshLink) {
        break;
      }
      linkWasConfirmed = freshLink.confirmed;
      expectedLinkHeadSha = freshLink.last_head_sha ?? null;
      continue;
    }
    break;
  }

  if (!submissionId) {
    throw new UserVisibleError(
      "Pull request confirmation was superseded by another update. Please refresh and try again.",
      409
    );
  }

  // Pull the confirmed PR head fork's files into submission_files so the
  // submission is viewable/gradable (ingest_pr_submission only makes the row).
  // Reload the returned submission's head_sha so if a newer version of the same PR became
  // active while confirmation was in flight, we ingest files for THAT submission's commit
  // rather than writing the earlier commit's files under the newer submission ID.
  if (submissionId) {
    const { data: targetSubmission, error: targetSubmissionError } = await adminSupabase
      .from("submissions")
      .select("head_sha, sha")
      .eq("id", submissionId)
      .maybeSingle();
    if (targetSubmissionError) {
      Sentry.captureException(targetSubmissionError, scope);
      throw new UserVisibleError(
        `Pull request was confirmed, but loading submission metadata failed. Click "Retry file sync" to try again: ${targetSubmissionError.message}`,
        502
      );
    }
    const targetHeadSha = targetSubmission?.head_sha || targetSubmission?.sha || confirmedHeadSha;

    try {
      await ingestPrSubmissionFiles({
        adminSupabase,
        submissionId: submissionId as number,
        classId: link.class_id,
        profileId: link.assignment_group_id ? null : link.profile_id,
        groupId: link.assignment_group_id ?? null,
        headRepo,
        headSha: targetHeadSha,
        bypassEarlyFinalization: isStaff,
        scope
      });
    } catch (filesError) {
      if (filesError instanceof PrSubmissionMissingError) {
        throw new UserVisibleError(
          "This pull request submission was removed or superseded. Please refresh and try again.",
          404
        );
      }
      if (filesError instanceof PrIngestionInProgressError) {
        throw new UserVisibleError("Pull request files are already syncing. Please refresh in a moment.", 409);
      }
      Sentry.captureException(filesError, scope);
      // Leave the link confirmed (consistent with the active submission row created by
      // ingest_pr_submission and avoiding undoing a concurrent winner). The UI exposes a
      // "Retry file sync" action for confirmed links whose active submission is still pending.
      throw new UserVisibleError(
        `Pull request was confirmed, but syncing its files failed. Click "Retry file sync" to try again: ${filesError instanceof Error ? filesError.message : String(filesError)}`,
        502
      );
    }
  }

  return { submission_id: (submissionId as number | null) ?? null };
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
