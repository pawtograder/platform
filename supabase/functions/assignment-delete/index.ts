import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { forgejoConfig } from "../_shared/ForgejoWrapper.ts";
import { assertForgejoCourseOrg } from "../_shared/repoFileAccess.ts";
import {
  IllegalArgumentError,
  UserVisibleError,
  assertUserIsInstructorOrServiceRole,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import {
  classifyRepoPresence,
  fetchRepositorySelection,
  getOctoKit,
  isRecognizedArchivedRedirect,
  listCommits
} from "../_shared/GitHubWrapper.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  collectGitHubRepoTargets,
  hasOnlyHandoutCommits,
  modifiedRepositoryMessage,
  parseGitHubRepoFullName,
  selectCleanupStrategyForDeleted
} from "./repositoryCleanup.ts";
import type { GitHubCleanupStrategy, GitHubRepoTarget } from "./repositoryCleanup.ts";
import {
  assertForgejoRepositoriesHaveOnlyTemplateCommits,
  deleteForgejoRepositoriesSynchronously,
  forgejoUntouchedRecheck,
  type HandoutBaseline
} from "./forgejoCleanup.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

interface AssignmentDeleteRequest {
  assignment_id: number;
  class_id: number;
}

type RepositoryRow = {
  id: number;
  repository: string | null;
  assignment_group_id: number | null;
  profile_id: string | null;
  synced_repo_sha: string | null;
  synced_handout_sha: string | null;
  archive_generation: number;
  is_github_ready: boolean | null;
  reprovisioning_started_at: string | null;
};

type AssignmentDeleteResponse = {
  message: string;
  github_cleanup_strategy: GitHubCleanupStrategy;
  github_repositories_total: number;
  github_repositories_deleted: number;
  github_repositories_queued_for_archive: number;
  github_repositories_skipped: number;
  github_repositories_conflicts: number;
  forgejo_repositories_total: number;
  forgejo_repositories_deleted: number;
  forgejo_repositories_queued_for_archive: number;
  forgejo_repositories_skipped: number;
};

const REPOSITORY_MODIFICATION_CHECK_CONCURRENCY = 5;
const REPOSITORY_PAGE_SIZE = 1000;

function isGitHubNotFoundError(error: unknown) {
  const maybeStatus = (error as { status?: number })?.status;
  const message = error instanceof Error ? error.message : String(error);
  return maybeStatus === 404 || message.includes("Not Found");
}

async function assertNoReleasedSubmissionReviews(adminSupabase: SupabaseClient<Database>, assignmentId: number) {
  const { data, error } = await adminSupabase
    .from("submission_reviews")
    .select("id, submissions!submission_reviews_submission_id_fkey!inner(assignment_id)")
    .eq("released", true)
    .eq("submissions.assignment_id", assignmentId)
    .limit(1);

  if (error) {
    console.error("Failed to check released submission reviews:", error);
    throw new UserVisibleError(`Failed to check released submission reviews: ${error.message}`);
  }

  if (data && data.length > 0) {
    throw new UserVisibleError(
      "Cannot delete assignment: This assignment has released submission reviews. Delete cannot proceed.",
      400
    );
  }
}

async function assertRepositoriesHaveOnlyTemplateCommits(
  repositories: RepositoryRow[],
  templateRepo: string | null
): Promise<Map<string, number>> {
  const checkedRepoIdsByFullName = new Map<string, number>();
  if (repositories.length === 0 || !templateRepo) {
    return checkedRepoIdsByFullName;
  }

  console.log(`Checking ${repositories.length} repositories for modifications...`);

  let templateInitialCommitSha: string | undefined;
  try {
    const templateRepoCommits = await listCommits(templateRepo, 1);
    templateInitialCommitSha = templateRepoCommits.commits[templateRepoCommits.commits.length - 1]?.sha;
  } catch (error) {
    console.warn("Error checking template repository:", error);
    // If we can't access the template repo, preserve the previous behavior and proceed with deletion.
    return checkedRepoIdsByFullName;
  }

  const GRAPHQL_REPO_CHECK_BATCH_SIZE = 25;

  type ParsedRepoCheck = {
    row: RepositoryRow;
    fullName: string;
    owner: string;
    name: string;
  };
  type GraphQLRepoNode = {
    databaseId?: number | null;
    nameWithOwner?: string | null;
    isArchived?: boolean | null;
    isEmpty?: boolean | null;
    defaultBranchRef?: {
      target?: {
        history?: {
          nodes?: Array<{ oid?: string | null } | null> | null;
        } | null;
      } | null;
    } | null;
  };

  // Partition repositories by owner and inspect up to 25 repositories per GraphQL request.
  // Evaluating `databaseId`, `nameWithOwner`, `isEmpty`, and `defaultBranchRef.target.history`
  // on the same GraphQL repository node gives BOTH:
  //   1. Atomic identity-bound commit verification (eliminating any TOCTOU window between
  //      metadata GET and commits GET), AND
  //   2. ~25x–75x fewer GitHub API calls on bulk assignment deletions (40 GraphQL requests for
  //      1,000 student repositories instead of 1,000–3,000 REST requests).
  const byOwner = new Map<string, ParsedRepoCheck[]>();
  for (const repo of repositories) {
    if (!repo.repository) {
      console.log("Repository name is null, skipping");
      continue;
    }
    const parsed = parseGitHubRepoFullName(repo.repository);
    if (!parsed) {
      console.warn(`Skipping malformed repository name during Phase 1: ${repo.repository}`);
      continue;
    }
    const ownerKey = parsed.org.toLowerCase();
    const list = byOwner.get(ownerKey) ?? [];
    list.push({ row: repo, fullName: parsed.fullName, owner: parsed.org, name: parsed.repo });
    byOwner.set(ownerKey, list);
  }

  const batches: Array<{ owner: string; items: ParsedRepoCheck[] }> = [];
  for (const items of byOwner.values()) {
    for (let i = 0; i < items.length; i += GRAPHQL_REPO_CHECK_BATCH_SIZE) {
      batches.push({ owner: items[0].owner, items: items.slice(i, i + GRAPHQL_REPO_CHECK_BATCH_SIZE) });
    }
  }

  async function checkBatch(batch: { owner: string; items: ParsedRepoCheck[] }) {
    const octokit = await getOctoKit(batch.owner);
    if (!octokit) {
      throw new UserVisibleError(
        `Cannot delete assignment: failed to verify commits on repositories in ${batch.owner}. Try again.`,
        503
      );
    }

    const varDecls: string[] = [];
    const fields: string[] = [];
    const variables: Record<string, string> = {};
    const validAliases = new Set<string>();
    for (let idx = 0; idx < batch.items.length; idx++) {
      const alias = `r${idx}`;
      validAliases.add(alias);
      varDecls.push(`$owner${idx}: String!`, `$name${idx}: String!`);
      variables[`owner${idx}`] = batch.items[idx].owner;
      variables[`name${idx}`] = batch.items[idx].name;
      // Matches `listCommits(..., page = 1)`'s `per_page: 100` window so `hasOnlyHandoutCommits`
      // sees the identical commit depth for both template and student repositories.
      fields.push(
        `${alias}: repository(owner: $owner${idx}, name: $name${idx}) { databaseId nameWithOwner isArchived isEmpty defaultBranchRef { target { ... on Commit { history(first: 100) { nodes { oid } } } } } }`
      );
    }
    const query = `query CheckAssignmentRepos(${varDecls.join(", ")}) { ${fields.join(" ")} }`;

    let responseData: Record<string, GraphQLRepoNode | null | undefined>;
    const notFoundAliases = new Set<string>();
    try {
      responseData = await octokit.graphql<Record<string, GraphQLRepoNode | null | undefined>>(query, variables);
    } catch (err) {
      // GitHub GraphQL returns partial `data` alongside `errors: [{ type: "NOT_FOUND", path: ["rK"] }]`
      // whenever any requested repository does not exist on GitHub. Accept the partial response
      // ONLY if every reported error is a per-repo `NOT_FOUND` for one of our aliases; fail
      // closed (503) on any other GraphQL / network / rate-limit error.
      const gqlErr = err as {
        data?: Record<string, GraphQLRepoNode | null | undefined>;
        errors?: Array<{ type?: string; path?: unknown[]; message?: string }>;
      };
      if (
        gqlErr?.data &&
        Array.isArray(gqlErr.errors) &&
        gqlErr.errors.length > 0 &&
        gqlErr.errors.every(
          (e) =>
            e?.type === "NOT_FOUND" &&
            Array.isArray(e.path) &&
            e.path.length === 1 &&
            typeof e.path[0] === "string" &&
            validAliases.has(e.path[0]) &&
            gqlErr.data![e.path[0]] == null
        )
      ) {
        responseData = gqlErr.data;
        for (const e of gqlErr.errors) {
          notFoundAliases.add(e.path![0] as string);
        }
      } else {
        console.error(`Error verifying repositories via GraphQL for ${batch.owner}:`, err);
        throw new UserVisibleError(
          `Cannot delete assignment: failed to verify commits on repositories in ${batch.owner}. Try again.`,
          503
        );
      }
    }

    if (notFoundAliases.size > 0) {
      let selection: "all" | "selected" | undefined;
      try {
        // Re-query installation scope fresh for every batch with NOT_FOUND aliases rather than
        // reusing a cross-batch cache, so a mid-deletion scope change from "all" to "selected"
        // can never misclassify a hidden private repository as absent.
        selection = await fetchRepositorySelection(batch.owner);
      } catch (selectionErr) {
        console.error(`Error verifying GitHub App installation scope for ${batch.owner}:`, selectionErr);
        throw new UserVisibleError(
          `Cannot delete assignment: failed to confirm whether missing repositories in ${batch.owner} exist on GitHub. Try again.`,
          503
        );
      }
      if (selection !== "all") {
        const firstMissingIdx = Array.from(notFoundAliases)
          .map((a) => Number.parseInt(a.slice(1), 10))
          .find((i) => Number.isInteger(i) && i >= 0 && i < batch.items.length);
        const sampleRepo = firstMissingIdx !== undefined ? batch.items[firstMissingIdx].fullName : batch.owner;
        throw new UserVisibleError(
          `Cannot delete assignment: unable to confirm whether repository ${sampleRepo} has student commits because the GitHub App installation for ${batch.owner} does not have access to all repositories. Grant access or manually delete the repository before retrying.`,
          503
        );
      }
    }

    for (let idx = 0; idx < batch.items.length; idx++) {
      const alias = `r${idx}`;
      const { row, fullName } = batch.items[idx];
      if (notFoundAliases.has(alias)) {
        console.log(`Repository ${fullName} not found on GitHub during Phase 1; skipping commit check`);
        // Sentinel `0` marks this name as confirmed absent on an `all`-repositories installation so
        // neither `delete_assignment_with_all_data` nor Phase 3 can archive or delete a newly
        // appearing repository under the same name after Phase 1.
        checkedRepoIdsByFullName.set(fullName.toLowerCase(), 0);
        continue;
      }
      const node = responseData?.[alias];
      if (!node || typeof node.databaseId !== "number" || typeof node.nameWithOwner !== "string") {
        console.error(`Unexpected missing GraphQL repository node for ${fullName} during Phase 1`);
        throw new UserVisibleError(
          `Cannot delete assignment: failed to verify commits on repository ${fullName}. Try again.`,
          503
        );
      }
      // If GitHub resolved `repository(owner, name)` through a rename redirect:
      //   - Recognized Pawtograder archival redirects (`archived-*` in the same org) are already
      //     archived and safe to skip without recording an ID.
      //   - Any other manual rename redirect cannot be safely verified or archived by original
      //     name (`archiveRepoAndLockWithOctokit` rejects unexpected redirects), so refuse
      //     deletion rather than dropping assignment data while leaving the renamed repo behind.
      if (node.nameWithOwner.toLowerCase() !== fullName.toLowerCase()) {
        if (
          isRecognizedArchivedRedirect(
            batch.items[idx].owner,
            batch.items[idx].name,
            node.nameWithOwner,
            node.isArchived === true
          )
        ) {
          console.log(
            `Repository ${fullName} redirected to already-archived ${node.nameWithOwner} on GitHub during Phase 1; skipping commit check`
          );
          // Sentinel `0` for already-locked archives prevents mutating a newly created repository
          // if the name is reused after Phase 1. For unlocked legacy redirects (`isArchived=false`),
          // record `node.databaseId` so the background archiver still locks that exact ID while
          // never touching a newly appearing replacement repository.
          checkedRepoIdsByFullName.set(fullName.toLowerCase(), node.isArchived === true ? 0 : node.databaseId);
          continue;
        }
        throw new UserVisibleError(
          `Cannot delete assignment: repository ${fullName} redirects to ${node.nameWithOwner} on GitHub. Verify or delete the renamed repository manually before retrying.`,
          400
        );
      }
      if (node.isEmpty === true) {
        console.log(`Repository ${fullName} is empty on GitHub during Phase 1; safe to delete`);
        checkedRepoIdsByFullName.set(fullName.toLowerCase(), node.databaseId);
        continue;
      }
      const history = node.defaultBranchRef?.target?.history;
      const rawNodes = history?.nodes;
      if (
        !Array.isArray(rawNodes) ||
        rawNodes.length === 0 ||
        rawNodes.some((n) => typeof n?.oid !== "string" || n.oid.length === 0)
      ) {
        console.error(`Non-empty repository ${fullName} returned incomplete commit history during Phase 1`);
        throw new UserVisibleError(
          `Cannot delete assignment: failed to verify commits on repository ${fullName}. Try again.`,
          503
        );
      }
      const shas = rawNodes.map((n) => n!.oid!);
      if (!hasOnlyHandoutCommits(shas, templateInitialCommitSha, row.synced_handout_sha)) {
        throw new UserVisibleError(modifiedRepositoryMessage(fullName), 400);
      }
      checkedRepoIdsByFullName.set(fullName.toLowerCase(), node.databaseId);
    }
  }

  for (let i = 0; i < batches.length; i += REPOSITORY_MODIFICATION_CHECK_CONCURRENCY) {
    const wave = batches.slice(i, i + REPOSITORY_MODIFICATION_CHECK_CONCURRENCY);
    await Promise.all(wave.map(checkBatch));
  }

  return checkedRepoIdsByFullName;
}

/**
 * Runs AFTER the database delete has committed, so it must not throw: the assignment is
 * already gone and an error here would tell the instructor the delete failed when it did
 * not. Every target already has an archive job queued by the RPC, in the same transaction
 * as the delete, so this is only the fast path: a repository we fail to delete here (or
 * never reach, if the function dies part-way) is archived by that job instead, and one we
 * do delete turns the job into a no-op (archiveRepoAndLock treats a 404 as done).
 */
async function deleteGitHubRepository(
  adminSupabase: SupabaseClient<Database>,
  assignmentId: number,
  target: GitHubRepoTarget,
  expectedCheckedRepoId?: number
): Promise<"deleted" | "skipped" | "queued" | "conflict"> {
  type ClaimPayload = {
    status?: string;
    main_claims?: Array<{ msg_id: number; read_ct: number }>;
    low_priority_claims?: Array<{ msg_id: number; read_ct: number }>;
    claim_vt?: string;
    enqueued_at?: string | null;
    expected_repo_ids?: number[] | null;
  };
  let claimed: {
    mainClaims: Array<{ msg_id: number; read_ct: number }>;
    lowPriorityClaims: Array<{ msg_id: number; read_ct: number }>;
    claimVt: string;
    enqueuedAt: string | null;
    expectedRepoIds: number[];
  } | null = null;
  let octokit: Awaited<ReturnType<typeof getOctoKit>> = undefined;
  let heartbeatId: ReturnType<typeof setInterval> | null = null;
  const inFlightRenewalHolder: { current: Promise<boolean> | null } = { current: null };
  let claimStopped = false;
  let leaseLost = false;
  const deleteAbort = new AbortController();

  const stopHeartbeat = async () => {
    claimStopped = true;
    if (heartbeatId !== null) {
      clearInterval(heartbeatId);
      heartbeatId = null;
    }
    if (inFlightRenewalHolder.current) {
      await inFlightRenewalHolder.current.catch(() => {});
    }
  };

  const renewClaim = async (expectedRepoId?: number): Promise<boolean> => {
    if (leaseLost || claimStopped || !claimed) {
      return false;
    }
    if (inFlightRenewalHolder.current) {
      const priorOk = await inFlightRenewalHolder.current;
      if (!priorOk || expectedRepoId === undefined) {
        return priorOk;
      }
      if (leaseLost || claimStopped || !claimed) {
        return false;
      }
    }
    const activeClaim = claimed;
    const promise = (async () => {
      const { data: renewedVt, error: renewError } = await adminSupabase.rpc("extend_claimed_github_archives", {
        p_main_claims: activeClaim.mainClaims,
        p_low_priority_claims: activeClaim.lowPriorityClaims,
        p_claim_vt: activeClaim.claimVt,
        ...(expectedRepoId !== undefined ? { p_expected_repo_id: expectedRepoId } : {})
      });
      if (renewError || typeof renewedVt !== "string") {
        leaseLost = true;
        deleteAbort.abort(new Error(`Archive claim lease expired for ${target.fullName}`));
        return false;
      }
      activeClaim.claimVt = renewedVt;
      return true;
    })()
      .catch(() => {
        leaseLost = true;
        deleteAbort.abort(new Error(`Archive claim lease renewal failed for ${target.fullName}`));
        return false;
      })
      .finally(() => {
        inFlightRenewalHolder.current = null;
      });
    inFlightRenewalHolder.current = promise;
    return promise;
  };

  if (target.kind === "student" && expectedCheckedRepoId === undefined) {
    // Student repository was absent or unreachable during Phase 1 (e.g. provisioning finished
    // between Phase 1 and Phase 2 without changing row ID/generation). Never permanently DELETE
    // an unchecked student repository; leave cleanup to the non-destructive queued archive job.
    console.log(
      `Skipping synchronous DELETE of student repository ${target.fullName}: no Phase 1 checked GitHub identity; leaving cleanup to background archive job`
    );
    return "queued";
  }

  try {
    // Acquire the Octokit client BEFORE claiming the archive lease so slow installation lookup or
    // client initialization can never consume the 120s claim visibility timeout.
    octokit = await getOctoKit(target.org);
    if (!octokit) {
      throw new Error(`No Octokit client found for organization ${target.org}`);
    }

    // Claim ONLY the archive job queued by THIS assignment deletion (`assignment-delete-<id>-`)
    // before touching GitHub. This guarantees synchronous deletion cannot race with a recreated
    // assignment's drain-before-create barrier OR claim a later replacement assignment's archive
    // job and delete a repository whose contents this request never safety-checked.
    const { data: claimData, error: claimError } = await adminSupabase.rpc("claim_pending_github_archive_for_repo", {
      p_org: target.org,
      p_repo: target.repo,
      p_debug_id_prefix: `assignment-delete-${assignmentId}-`
    });
    if (claimError) {
      console.warn(
        `Failed to claim pending archive for ${target.fullName}; leaving cleanup to background archive job:`,
        claimError
      );
      return "queued";
    }
    const payload = (claimData ?? { status: "none" }) as ClaimPayload;
    if (payload.status === "none") {
      console.log(`Skipping synchronous delete of ${target.fullName}: no pending archive claim available`);
      return "skipped";
    }
    if (payload.status !== "claimed" || typeof payload.claim_vt !== "string") {
      console.log(`Skipping synchronous delete of ${target.fullName}: archive is currently ${payload.status}`);
      return "queued";
    }
    claimed = {
      mainClaims: Array.isArray(payload.main_claims) ? payload.main_claims : [],
      lowPriorityClaims: Array.isArray(payload.low_priority_claims) ? payload.low_priority_claims : [],
      claimVt: payload.claim_vt,
      enqueuedAt: typeof payload.enqueued_at === "string" ? payload.enqueued_at : null,
      expectedRepoIds: Array.isArray(payload.expected_repo_ids)
        ? payload.expected_repo_ids.map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0)
        : []
    };

    // Keep the 120s pgmq archive claim alive continuously throughout GET and DELETE (including
    // any Octokit throttling or secondary rate-limit backoffs) and abort in-flight GitHub calls
    // immediately if renewal fails so a stalled DELETE can never hit a reused repository name.
    heartbeatId = setInterval(() => {
      if (claimStopped || leaseLost || !claimed) return;
      void renewClaim();
    }, 45_000);

    const handleIdentityMismatch = async (
      expectedId: number,
      observedId: number,
      stampExpectedId: boolean,
      allExpectedIds?: number[]
    ): Promise<"skipped" | "queued" | "conflict"> => {
      if (stampExpectedId) {
        await renewClaim(expectedId);
      }
      let replacementOwned = false;
      try {
        const { data: inUse, error: inUseErr } = await adminSupabase.rpc("is_github_repository_in_use", {
          p_org: target.org,
          p_repo: target.repo,
          ...(claimed?.enqueuedAt ? { p_archive_enqueued_at: claimed.enqueuedAt } : {})
        });
        if (!inUseErr && inUse === true) {
          replacementOwned = true;
        }
      } catch (inUseErr) {
        console.warn(`Failed to verify ownership of replacement repository ${target.fullName}:`, inUseErr);
      }
      await stopHeartbeat();
      if (replacementOwned) {
        let retired = false;
        if (!leaseLost && claimed) {
          for (let attempt = 0; attempt < 2 && !retired; attempt++) {
            try {
              const { data: finishOk, error: finishErr } = await adminSupabase.rpc("finish_claimed_github_archives", {
                p_main_claims: claimed.mainClaims,
                p_low_priority_claims: claimed.lowPriorityClaims,
                p_claim_vt: claimed.claimVt,
                p_archive: true
              });
              if (finishErr) {
                console.warn(
                  `Failed to retire stale archive claim after ID change for ${target.fullName} (attempt ${attempt + 1}):`,
                  finishErr
                );
                continue;
              }
              if (finishOk === true) {
                retired = true;
                break;
              }
              console.warn(
                `finish_claimed_github_archives returned false while retiring stale archive claim for ${target.fullName}; expected_repo_id=${expectedId} fence remains on message`
              );
              break;
            } catch (retireErr) {
              console.warn(
                `Failed to retire stale archive claim after ID change for ${target.fullName} (attempt ${attempt + 1}):`,
                retireErr
              );
            }
          }
        }
        claimed = null;
        return retired ? "skipped" : "queued";
      }

      // Unverified occupying repository: NEVER retire the creation barrier. Dead-letter the primary
      // claimed archive message (preserving original metadata + expected/observed IDs) so future
      // creations see `dead_lettered` until an operator resolves the conflict; fall back to
      // releasing the claim if dead-lettering fails.
      let deadLettered = false;
      if (!leaseLost && claimed) {
        const primary =
          claimed.mainClaims.length > 0
            ? { queueName: "async_calls" as const, ref: claimed.mainClaims[0] }
            : claimed.lowPriorityClaims.length > 0
              ? { queueName: "async_calls_low_priority" as const, ref: claimed.lowPriorityClaims[0] }
              : null;
        const preservedExpectedIds =
          allExpectedIds && allExpectedIds.length > 0 ? Array.from(new Set(allExpectedIds)) : [expectedId];
        if (primary) {
          try {
            const { data: dlqOk, error: dlqErr } = await adminSupabase.rpc("requeue_claimed_github_archive", {
              p_queue_name: primary.queueName,
              p_msg_id: primary.ref.msg_id,
              p_read_ct: primary.ref.read_ct,
              p_claim_vt: claimed.claimVt,
              p_new_message: {
                method: "archive_repo_and_lock_v2",
                args: {
                  org: target.org,
                  repo: target.repo,
                  ...(preservedExpectedIds.length === 1 ? { expected_repo_id: preservedExpectedIds[0] } : {}),
                  expected_repo_ids: preservedExpectedIds,
                  observed_repo_id: observedId
                },
                error: `Identity mismatch during assignment deletion for ${target.fullName}: expected repo id(s) [${preservedExpectedIds.join(",")}], observed unverified repo id ${observedId}`
              },
              p_delay_seconds: 0,
              p_dest_queue_name: "async_calls_dlq"
            });
            deadLettered = !dlqErr && dlqOk === true;
          } catch (dlqErr) {
            console.warn(`Failed to dead-letter identity conflict for ${target.fullName}:`, dlqErr);
          }
        }
        if (deadLettered && primary) {
          const remainingMain = primary.queueName === "async_calls" ? claimed.mainClaims.slice(1) : claimed.mainClaims;
          const remainingLow =
            primary.queueName === "async_calls_low_priority"
              ? claimed.lowPriorityClaims.slice(1)
              : claimed.lowPriorityClaims;
          if (remainingMain.length > 0 || remainingLow.length > 0) {
            try {
              await adminSupabase.rpc("finish_claimed_github_archives", {
                p_main_claims: remainingMain,
                p_low_priority_claims: remainingLow,
                p_claim_vt: claimed.claimVt,
                p_archive: true
              });
            } catch {
              // Primary message is already in async_calls_dlq blocking creation.
            }
          }
        } else {
          try {
            await adminSupabase.rpc("finish_claimed_github_archives", {
              p_main_claims: claimed.mainClaims,
              p_low_priority_claims: claimed.lowPriorityClaims,
              p_claim_vt: claimed.claimVt,
              p_archive: false
            });
          } catch {
            // Best effort: visibility timeout will release the expected_repo_id-fenced claim.
          }
        }
      }
      claimed = null;
      return deadLettered ? "conflict" : "queued";
    };

    // Honor BOTH Phase 1's verified ID (`expectedCheckedRepoId`) AND any verified `expected_repo_id`
    // fences carried by the claimed archive messages (or overlapping archives for the same name,
    // e.g. when a background archive for a template/solution repo pinned an ID and retried before
    // synchronous deletion claimed it). Never permanently DELETE a replacement repository whose ID
    // does not match those verified fences.
    let claimedExpectedIds = claimed.expectedRepoIds;
    if (expectedCheckedRepoId === undefined && claimedExpectedIds.length === 0) {
      // function-grants: service-role
      const { data: overlapRaw, error: overlapErr } = await adminSupabase.rpc(
        "get_overlapping_github_archive_expected_repo_ids",
        {
          p_org: target.org,
          p_repo: target.repo
        }
      );
      if (overlapErr) {
        throw new Error(
          `Failed to check overlapping archive identity fences before deleting ${target.fullName}: ${overlapErr.message}`
        );
      }
      if (Array.isArray(overlapRaw)) {
        claimedExpectedIds = overlapRaw.map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0);
      }
    }

    // Confirm the repository exists under its expected full_name (not already renamed by an
    // archive) and capture its immutable numeric ID before deleting.
    const expectedFullName = `${target.org}/${target.repo}`.toLowerCase();
    const { data: repoMeta } = await octokit.request("GET /repos/{owner}/{repo}", {
      owner: target.org,
      repo: target.repo,
      request: { signal: deleteAbort.signal }
    });
    const fetchedRepoId = typeof repoMeta?.id === "number" ? repoMeta.id : undefined;
    const matchesExpectedChecked =
      expectedCheckedRepoId === undefined || (fetchedRepoId !== undefined && fetchedRepoId === expectedCheckedRepoId);
    const matchesClaimedIds =
      claimedExpectedIds.length === 0 || (fetchedRepoId !== undefined && claimedExpectedIds.includes(fetchedRepoId));
    if (!matchesExpectedChecked || !matchesClaimedIds) {
      const expectedIdsList = Array.from(
        new Set([...(expectedCheckedRepoId !== undefined ? [expectedCheckedRepoId] : []), ...claimedExpectedIds])
      );
      const expectedForConflict = expectedIdsList[0];
      const expectedDisplay = expectedIdsList.join(",");
      console.warn(
        `Repository ${target.fullName} identity mismatch before synchronous DELETE (expected=${expectedDisplay}, observed=${fetchedRepoId ?? "unknown"}); aborting DELETE and fencing stale archive claim`
      );
      if (fetchedRepoId !== undefined && expectedForConflict !== undefined) {
        return await handleIdentityMismatch(expectedForConflict, fetchedRepoId, true, expectedIdsList);
      }
      await stopHeartbeat();
      if (!leaseLost && claimed) {
        await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: claimed.mainClaims,
          p_low_priority_claims: claimed.lowPriorityClaims,
          p_claim_vt: claimed.claimVt,
          p_archive: false
        });
      }
      claimed = null;
      return "queued";
    }
    const originalRepoId = expectedCheckedRepoId ?? fetchedRepoId;
    if (typeof repoMeta?.full_name === "string" && repoMeta.full_name.toLowerCase() !== expectedFullName) {
      console.log(
        `Skipping synchronous delete of ${target.fullName}: redirected to ${repoMeta.full_name}; leaving to archive reconciliation`
      );
      await stopHeartbeat();
      if (!leaseLost && claimed) {
        await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: claimed.mainClaims,
          p_low_priority_claims: claimed.lowPriorityClaims,
          p_claim_vt: claimed.claimVt,
          p_archive: false
        });
      }
      claimed = null;
      return "queued";
    }

    // Explicitly renew the claim lease immediately before issuing DELETE — and atomically stamp
    // `originalRepoId` onto the claimed archive messages — so the claim is verified live on
    // Postgres with a full 120s window AND any future background redelivery stays fenced to the
    // original immutable GitHub repository ID even if later retirement fails.
    const renewedBeforeDelete = await renewClaim(originalRepoId);
    if (!renewedBeforeDelete || leaseLost) {
      console.warn(`Claim lease for ${target.fullName} expired before DELETE; leaving to background archive`);
      claimed = null;
      return "queued";
    }
    // Recheck BOTH full_name (in case a concurrent archive renamed the repo and GitHub now
    // redirects the old name to the renamed archived repository with the same numeric ID) AND
    // numeric ID immediately before issuing DELETE.
    const { data: rechecked } = await octokit.request("GET /repos/{owner}/{repo}", {
      owner: target.org,
      repo: target.repo,
      request: { signal: deleteAbort.signal }
    });
    if (typeof rechecked?.full_name === "string" && rechecked.full_name.toLowerCase() !== expectedFullName) {
      console.log(
        `Skipping synchronous delete of ${target.fullName}: redirected to ${rechecked.full_name} on pre-DELETE recheck; leaving to archive reconciliation`
      );
      await stopHeartbeat();
      if (!leaseLost && claimed) {
        await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: claimed.mainClaims,
          p_low_priority_claims: claimed.lowPriorityClaims,
          p_claim_vt: claimed.claimVt,
          p_archive: false
        });
      }
      claimed = null;
      return "queued";
    }
    if (originalRepoId !== undefined && typeof rechecked?.id === "number" && rechecked.id !== originalRepoId) {
      console.warn(
        `Repository ${target.fullName} identity changed (${originalRepoId} -> ${rechecked.id}); aborting DELETE and checking replacement ownership`
      );
      return await handleIdentityMismatch(originalRepoId, rechecked.id, false);
    }

    // Belt-and-suspenders live-owner recheck immediately before permanent DELETE (in addition to
    // the check inside `claim_pending_github_archive_for_repo`): protects shared handout/solution
    // repositories linked by another assignment right before DELETE runs.
    const { data: inUseBeforeDelete, error: inUseBeforeDeleteErr } = await adminSupabase.rpc(
      "is_github_repository_in_use",
      {
        p_org: target.org,
        p_repo: target.repo,
        ...(claimed?.enqueuedAt ? { p_archive_enqueued_at: claimed.enqueuedAt } : {})
      }
    );
    if (inUseBeforeDeleteErr) {
      throw new Error(
        `Failed to verify live ownership before deleting ${target.fullName}: ${inUseBeforeDeleteErr.message}`
      );
    }
    if (inUseBeforeDelete === true) {
      console.log(
        `Skipping synchronous delete of ${target.fullName}: repository is still in use by another live owner`
      );
      await stopHeartbeat();
      if (!leaseLost && claimed) {
        await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: claimed.mainClaims,
          p_low_priority_claims: claimed.lowPriorityClaims,
          p_claim_vt: claimed.claimVt,
          p_archive: true
        });
      }
      claimed = null;
      return "skipped";
    }

    console.log(`Deleting ${target.kind} repository ${target.fullName} from GitHub...`);

    await octokit.request("DELETE /repos/{owner}/{repo}", {
      owner: target.org,
      repo: target.repo,
      request: { signal: deleteAbort.signal }
    });
    console.log(`Successfully deleted repository ${target.fullName} from GitHub`);
    await stopHeartbeat();
    if (!leaseLost && claimed) {
      try {
        await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: claimed.mainClaims,
          p_low_priority_claims: claimed.lowPriorityClaims,
          p_claim_vt: claimed.claimVt,
          p_archive: true
        });
      } catch (finishErr) {
        console.warn(`Deleted ${target.fullName} on GitHub but failed to archive claimed pgmq job:`, finishErr);
      }
    }
    claimed = null;
    return "deleted";
  } catch (deleteError) {
    if (!leaseLost && isGitHubNotFoundError(deleteError)) {
      // GitHub returns 404 both for unauthorized DELETEs and for repositories hidden from a
      // selected-repositories installation. Always verify true absence via installation-aware
      // `classifyRepoPresence` before retiring the claimed archive job; otherwise release the
      // claim so the background worker retries safely.
      let confirmedGone = false;
      if (octokit) {
        try {
          const selection = await fetchRepositorySelection(target.org);
          const presence = await classifyRepoPresence(octokit, target.org, target.repo, selection);
          confirmedGone = presence === "absent";
        } catch {
          confirmedGone = false;
        }
      }
      if (confirmedGone) {
        console.log(`Repository ${target.fullName} not found, skipping`);
        await stopHeartbeat();
        if (!leaseLost && claimed) {
          try {
            await adminSupabase.rpc("finish_claimed_github_archives", {
              p_main_claims: claimed.mainClaims,
              p_low_priority_claims: claimed.lowPriorityClaims,
              p_claim_vt: claimed.claimVt,
              p_archive: true
            });
          } catch {
            // Best effort: background archive also treats 404 as already archived.
          }
        }
        claimed = null;
        return "skipped";
      }
    }

    await stopHeartbeat();
    if (!leaseLost && claimed) {
      try {
        await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: claimed.mainClaims,
          p_low_priority_claims: claimed.lowPriorityClaims,
          p_claim_vt: claimed.claimVt,
          p_archive: false
        });
      } catch {
        // Best effort: visibility timeout will also release the claimed messages.
      }
    }
    claimed = null;

    console.warn(
      `Failed to delete ${target.kind} repository ${target.fullName} from GitHub; its queued archive job will clean it up:`,
      deleteError
    );
    return "queued";
  } finally {
    await stopHeartbeat();
  }
}

async function deleteGitHubRepositoriesSynchronously(
  adminSupabase: SupabaseClient<Database>,
  assignmentId: number,
  targets: GitHubRepoTarget[],
  checkedRepoIdsByFullName: Map<string, number>
) {
  let deleted = 0;
  let queued = 0;
  let skipped = 0;
  let conflicts = 0;

  for (const target of targets) {
    const checkedId = checkedRepoIdsByFullName.get(target.fullName.toLowerCase());
    if (checkedId === 0) {
      // Phase 1 confirmed the repo was absent or already archived. If Phase 2 still retained a
      // durable archive job (because creation work was still in flight), leave it queued and report
      // it as queued rather than skipped.
      if (target.archiveQueued === true) {
        queued++;
      } else {
        skipped++;
      }
      continue;
    }
    if (target.kind === "student" && checkedId === undefined) {
      // Never permanently DELETE a student repository whose immutable GitHub ID was not verified in Phase 1.
      queued++;
      continue;
    }
    const result = await deleteGitHubRepository(adminSupabase, assignmentId, target, checkedId);
    if (result === "deleted") {
      deleted++;
    } else if (result === "queued") {
      queued++;
    } else if (result === "conflict") {
      conflicts++;
    } else {
      skipped++;
    }
  }

  return { deleted, queued, skipped, conflicts };
}

async function deleteAssignment(req: Request, scope: Sentry.Scope): Promise<AssignmentDeleteResponse> {
  const { assignment_id, class_id } = (await req.json()) as AssignmentDeleteRequest;
  scope?.setTag("function", "assignment-delete");
  scope?.setTag("assignment_id", assignment_id.toString());
  scope?.setTag("class_id", class_id.toString());

  if (!assignment_id || !class_id) {
    throw new IllegalArgumentError("assignment_id and class_id are required");
  }

  // Service-role callers are allowed through, matching
  // assignment-create-handout-repo and the rest of the internally-invoked
  // functions. The previous check built an anon client from the forwarded
  // Authorization header and required auth.getUser() to resolve an instructor —
  // which a service-role key never does, so `pawtograder assignments delete`
  // (which invokes this through the admin client) always failed with
  // "User not found". The CLI does its own instructor check before invoking.
  await assertUserIsInstructorOrServiceRole(class_id, req.headers.get("Authorization"));

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  // Check if assignment exists and belongs to the specified class
  const { data: assignment } = await adminSupabase
    .from("assignments")
    .select("id, title, template_repo, git_provider, autograder(grader_repo)")
    .eq("id", assignment_id)
    .eq("class_id", class_id)
    .single();

  if (!assignment) {
    throw new IllegalArgumentError("Assignment not found or does not belong to this class");
  }

  // ========================
  // PHASE 1: PERFORM ALL CHECKS FIRST
  // ========================

  console.log("Phase 1: Performing all safety checks...");

  // Get all repositories for this assignment. Paged, because PostgREST caps a response at
  // db-max-rows (1000 in production): an unpaged read would silently safety-check only the
  // first page and hand the RPC an incomplete snapshot. A failed read must stop the delete,
  // not stand in for "no repositories".
  const assignmentRepositories: RepositoryRow[] = [];
  for (let offset = 0; ; offset += REPOSITORY_PAGE_SIZE) {
    const { data: page, error: pageError } = await adminSupabase
      .from("repositories")
      .select(
        "id, repository, assignment_group_id, profile_id, synced_repo_sha, synced_handout_sha, archive_generation, is_github_ready, reprovisioning_started_at"
      )
      .eq("assignment_id", assignment_id)
      .order("id", { ascending: true })
      .range(offset, offset + REPOSITORY_PAGE_SIZE - 1);
    if (pageError) {
      throw new UserVisibleError(`Failed to read the assignment's repositories: ${pageError.message}`);
    }
    assignmentRepositories.push(...((page ?? []) as RepositoryRow[]));
    if (!page || page.length < REPOSITORY_PAGE_SIZE) {
      break;
    }
  }

  await assertNoReleasedSubmissionReviews(adminSupabase, assignment_id);
  // A Forgejo assignment's student repos and handout are on Forgejo; its grader repo stays on GitHub (D6).
  const forgejo = assignment.git_provider === "forgejo" ? forgejoConfig() : null;
  let forgejoBaseline: HandoutBaseline | null = null;
  let checkedRepoIdsByFullName = new Map<string, number>();
  if (assignment.git_provider === "forgejo") {
    if (!forgejo) {
      throw new UserVisibleError("Cannot delete a Forgejo assignment: Forgejo is not configured on this server.", 400);
    }
    const handout = assignment.template_repo?.trim().toLowerCase();
    if (handout) {
      await assertForgejoCourseOrg(adminSupabase, class_id, handout.split("/")[0]);
    }
    forgejoBaseline = await assertForgejoRepositoriesHaveOnlyTemplateCommits(
      forgejo,
      assignmentRepositories,
      handout || null
    );
  } else {
    checkedRepoIdsByFullName = await assertRepositoriesHaveOnlyTemplateCommits(
      assignmentRepositories,
      assignment.template_repo
    );
  }

  const graderRepo =
    assignment.autograder && !Array.isArray(assignment.autograder) ? assignment.autograder.grader_repo : null;
  // Only for validation: the cleanup targets are whatever the RPC actually deletes.
  const { invalidTargets } = collectGitHubRepoTargets({
    repositories: assignmentRepositories,
    templateRepo: assignment.template_repo,
    graderRepo
  });

  const criticalInvalidTargets = invalidTargets.filter((target) => target.critical);
  if (criticalInvalidTargets.length > 0) {
    throw new UserVisibleError(
      `Cannot delete assignment: ${criticalInvalidTargets
        .map((target) => `${target.kind} repository "${target.value}" is invalid (${target.reason})`)
        .join("; ")}.`,
      400
    );
  }

  const skippedInvalidStudentRepos = invalidTargets.filter((target) => !target.critical).length;
  if (skippedInvalidStudentRepos > 0) {
    console.warn(`Skipping ${skippedInvalidStudentRepos} malformed student repository row(s) during GitHub cleanup`);
  }

  console.log("All safety checks passed. Proceeding with deletion...");

  // ========================
  // PHASE 2: DELETE ALL DATA FROM DATABASE USING RPC FUNCTION
  // ========================
  //
  // The database goes first, and the RPC queues an archive job for every repository it
  // deletes inside its own transaction. Queueing them here beforehand meant a delete that
  // failed (2026-10-15: statement timeout on 238 repositories) still archived, renamed and
  // stripped collaborators from every repository of an assignment that stayed live.

  console.log("Phase 2: Deleting all related data from database and queueing GitHub cleanup...");

  const { data: deleteResultRaw, error: deleteError } = await adminSupabase.rpc("delete_assignment_with_all_data", {
    p_assignment_id: assignment_id,
    p_class_id: class_id,
    p_enqueue_github_archives: true,
    // What Phase 1 checked for student work. If a repository was created, reprovisioned
    // (`archive_generation` bumped via leave+rejoin), started reprovisioning on rejoin, or
    // became ready since Phase 1, the RPC refuses rather than archive or DELETE a replacement
    // repository whose commits Phase 1 never checked.
    p_expected_repository_ids: assignmentRepositories.map((repo) => repo.id),
    p_expected_repository_generations: Object.fromEntries(
      assignmentRepositories.map((repo) => [
        String(repo.id),
        {
          archive_generation: repo.archive_generation,
          is_github_ready: repo.is_github_ready === true,
          reprovisioning: repo.reprovisioning_started_at !== null,
          has_synced_repo_sha: repo.synced_repo_sha !== null
        }
      ])
    ),
    p_expected_github_repo_ids: Object.fromEntries(checkedRepoIdsByFullName)
  });
  const deleteResult = deleteResultRaw as {
    success: boolean;
    message: string;
    assignment_id: number;
    class_id: number;
    github_repositories?: unknown;
    github_archives_queued?: number;
    forgejo_repositories?: unknown;
    handout_syncs_cancelled?: number;
  };

  if (deleteError) {
    console.error("Failed to delete assignment data:", deleteError);
    // 55006 object_in_use: a handout sync for one of the repositories is running.
    // 40001 serialization_failure: a repository was created after the Phase 1 checks.
    // Either way nothing was deleted or queued, and a retry succeeds (and re-checks).
    if (deleteError.code === "55006" || deleteError.code === "40001") {
      throw new UserVisibleError(deleteError.message, 409);
    }
    throw new UserVisibleError(`Failed to delete assignment data: ${deleteError.message}`);
  }

  if (!deleteResult || !deleteResult.success) {
    console.error("RPC function returned error:", deleteResult);
    throw new UserVisibleError(`Failed to delete assignment: ${deleteResult?.message || "Unknown error"}`);
  }

  console.log(
    `Successfully deleted assignment ${assignment_id}: "${assignment.title}" ` +
      `(${deleteResult.handout_syncs_cancelled ?? 0} queued handout syncs cancelled)`
  );

  // ========================
  // PHASE 3: CLEAN UP GITHUB AND FORGEJO
  // ========================
  //
  // The RPC reports the repositories it actually deleted, which can include ones created
  // after the Phase 1 read, so the strategy is chosen from that list and not the Phase 1
  // count. Either way every target is already queued for archival (GitHub's archive jobs,
  // or forgejo_repo_archives for forgejo-reconciler); a small assignment is also deleted
  // outright here, which only makes those jobs no-ops. The two hosts share one budget.

  const {
    strategy: cleanupStrategy,
    github: deletedTargets,
    forgejo: forgejoTargets
  } = selectCleanupStrategyForDeleted(deleteResult);
  scope?.setTag("github_cleanup_strategy", cleanupStrategy);
  scope?.setTag("github_repositories_total", deletedTargets.length.toString());

  let githubRepositoriesDeleted = 0;
  let githubRepositoriesQueuedForArchive = 0;
  let githubRepositoriesSkipped = skippedInvalidStudentRepos;
  let githubRepositoriesConflicts = 0;

  if (cleanupStrategy === "archive_asynchronously") {
    githubRepositoriesQueuedForArchive = deleteResult.github_archives_queued ?? 0;
    githubRepositoriesSkipped += deletedTargets.filter((target) => target.archiveQueued === false).length;
    console.log(`Phase 3: ${githubRepositoriesQueuedForArchive} GitHub repositories queued for archival by the RPC`);
  } else {
    console.log(`Phase 3: Deleting ${deletedTargets.length} GitHub repositories...`);
    const synchronousCleanup = await deleteGitHubRepositoriesSynchronously(
      adminSupabase,
      assignment_id,
      deletedTargets,
      checkedRepoIdsByFullName
    );
    githubRepositoriesDeleted = synchronousCleanup.deleted;
    githubRepositoriesQueuedForArchive = synchronousCleanup.queued;
    githubRepositoriesSkipped += synchronousCleanup.skipped;
    githubRepositoriesConflicts = synchronousCleanup.conflicts;
  }

  const forgejoCleanupConfig = forgejo ?? forgejoConfig();
  const forgejoCleanup =
    cleanupStrategy === "delete_synchronously"
      ? await deleteForgejoRepositoriesSynchronously(
          adminSupabase,
          forgejoCleanupConfig,
          forgejoTargets,
          forgejoUntouchedRecheck(forgejoCleanupConfig, forgejoBaseline, assignmentRepositories)
        )
      : { deleted: 0, queued: forgejoTargets.length, skipped: 0 };

  const baseMessage =
    deleteResult.message ||
    `Assignment "${assignment.title}" has been successfully deleted along with all related data.`;
  const queuedMessage = `${githubRepositoriesQueuedForArchive} GitHub ${
    githubRepositoriesQueuedForArchive === 1 ? "repository was" : "repositories were"
  } queued for background archival and locking.`;
  const githubMessage =
    cleanupStrategy === "archive_asynchronously"
      ? queuedMessage
      : `${githubRepositoriesDeleted} GitHub ${
          githubRepositoriesDeleted === 1 ? "repository was" : "repositories were"
        } deleted immediately.${githubRepositoriesQueuedForArchive > 0 ? ` ${queuedMessage}` : ""}`;
  const skippedMessage =
    githubRepositoriesSkipped > 0
      ? ` ${githubRepositoriesSkipped} GitHub ${
          githubRepositoriesSkipped === 1 ? "repository was" : "repositories were"
        } skipped because they were missing or invalid.`
      : "";
  const conflictMessage =
    githubRepositoriesConflicts > 0
      ? ` ${githubRepositoriesConflicts} GitHub ${
          githubRepositoriesConflicts === 1 ? "repository encountered" : "repositories encountered"
        } an identity conflict and ${
          githubRepositoriesConflicts === 1 ? "was" : "were"
        } dead-lettered for operator review.`
      : "";

  const forgejoMessage =
    forgejoTargets.length > 0
      ? ` Forgejo: ${forgejoCleanup.deleted} deleted immediately, ${forgejoCleanup.queued} queued for archiving` +
        `${forgejoCleanup.skipped > 0 ? `, ${forgejoCleanup.skipped} skipped` : ""}.`
      : "";

  return {
    message: `${baseMessage} ${githubMessage}${skippedMessage}${conflictMessage}${forgejoMessage}`,
    github_cleanup_strategy: cleanupStrategy,
    github_repositories_total: deletedTargets.length,
    github_repositories_deleted: githubRepositoriesDeleted,
    github_repositories_queued_for_archive: githubRepositoriesQueuedForArchive,
    github_repositories_skipped: githubRepositoriesSkipped,
    github_repositories_conflicts: githubRepositoriesConflicts,
    forgejo_repositories_total: forgejoTargets.length,
    forgejo_repositories_deleted: forgejoCleanup.deleted,
    forgejo_repositories_queued_for_archive: forgejoCleanup.queued,
    forgejo_repositories_skipped: forgejoCleanup.skipped
  };
}

Deno.serve((req) => {
  return wrapRequestHandler(req, deleteAssignment);
});
