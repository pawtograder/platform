/**
 * PR-mode submission file ingestion.
 *
 * For pr-mode assignments there is no autograder workflow that packages the
 * student's code, so ptg fetches it itself: given a PR head fork repo + head
 * sha, download the zipball (via cloneRepository, which resolves the ptg GitHub
 * App installation for the *fork's own org* — the cross-org case), and write the
 * files into `submission_files` exactly like autograder-create-submission does
 * (text inline, binary→storage at the submission-scoped key that
 * can_access_submission_storage_path authorizes). Without this a pr-mode
 * submission has no files and there is nothing for a grader to view or diff.
 *
 * Unlike the autograder path this does NOT gate on a pawtograder.yml
 * `submissionFiles` pattern set (pr-mode assignments have no autograder config):
 * the whole head tree is ingested (no fileFilter). The diff base is the
 * snapshotted base_sha on the submission row.
 *
 * The mechanical file writing/clone/guards live in the shared
 * `SubmissionIngestion.ts` core (one writer for autograder + pr + push-direct);
 * this module keeps only the pr-mode-specific bits: the ingestion lease and
 * the E2E_MOCK_GITHUB canned-file fast path.
 *
 * Every write happens under a submission ingestion lease
 * (`claim_submission_ingestion_lease`), so two deliveries of the same webhook,
 * or a delivery and a pr-link-confirm retry, never write the same submission at
 * once. Completing the lease clears `ingestion_pending` and, for a version that
 * waits on a fully ingested active submission, makes it the active one.
 *
 * Idempotent: if ingestion already completed (webhook re-delivery, or
 * ingest_pr_submission returned an existing version), this is a no-op.
 */
import { Buffer } from "node:buffer";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { END_TO_END_REPO_PREFIX, getRepoToCloneConsideringE2E } from "./GitHubWrapper.ts";
import { getGitProvider } from "./GitProvider.ts";
import {
  IngestionSchemaNotReadyError,
  isIngestionSchemaNotReadyError,
  reportIngestionSchemaNotReady
} from "./ingestionSchema.ts";
import { ingestSubmissionFilesFromZip } from "./SubmissionIngestion.ts";
import type { Database } from "./SupabaseTypes.d.ts";

export class PrIngestionInProgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrIngestionInProgressError";
  }
}

export class PrSubmissionMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrSubmissionMissingError";
  }
}

/**
 * The PR head's archive holds no files. Permanent for this commit: redelivering the webhook clones
 * the same tree again. The row keeps its ingestion state (a new version stays pending, so the PR
 * panel offers "Retry file sync" once the student pushes), and the caller answers without a retry.
 */
export class PrSubmissionNoFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrSubmissionNoFilesError";
  }
}

export type IngestPrFilesParams = {
  adminSupabase: SupabaseClient<Database>;
  submissionId: number;
  classId: number;
  profileId: string | null;
  groupId: number | null;
  headRepo: string; // the PR head fork, "owner/name"
  headSha: string;
  scope?: Sentry.Scope;
};

/**
 * Download the PR head fork at headSha and write its files to submission_files
 * for `submissionId`. No-op if the submission already has files.
 */
export async function ingestPrSubmissionFiles(params: IngestPrFilesParams): Promise<void> {
  const { adminSupabase, submissionId, classId, profileId, groupId, headRepo, headSha, scope } = params;

  // Claim the submission's ingestion lease before downloading or writing files. A recoverable
  // error releases it at once so a redelivery can retry. A worker the runtime kills (CPU or wall
  // clock) never reaches `finally`, so its lease simply stops being renewed and a redelivery can
  // reclaim it after PR_INGESTION_LEASE_SECONDS. The heartbeat renews it every 30 s, four times
  // per TTL, so a live worker is never reclaimed.
  const PR_INGESTION_LEASE_SECONDS = 120;
  const PR_INGESTION_HEARTBEAT_MS = 30_000;
  const leaseToken = crypto.randomUUID();
  const { data: leaseStatus, error: leaseError } = await adminSupabase.rpc("claim_submission_ingestion_lease", {
    p_submission_id: submissionId,
    p_lease_token: leaseToken,
    p_stale_after_seconds: PR_INGESTION_LEASE_SECONDS
  });
  if (leaseError) {
    if (isIngestionSchemaNotReadyError(leaseError)) {
      // Deploy window of 20261226110000: retried by the caller (EventBridge or the PR panel).
      // Reported as a throttled Sentry warning, since it is a bug if it persists after the deploy.
      reportIngestionSchemaNotReady(leaseError, "pr-submission-files", scope);
      throw new IngestionSchemaNotReadyError(
        `claim_submission_ingestion_lease is not available yet (${leaseError.code}) for PR submission ${submissionId}`
      );
    }
    Sentry.captureException(leaseError, scope);
    throw leaseError;
  }
  if (leaseStatus === "already_complete") {
    return;
  }
  if (leaseStatus === "missing") {
    throw new PrSubmissionMissingError(`PR submission ${submissionId} (${headRepo}@${headSha}) no longer exists`);
  }
  if (leaseStatus === "in_progress") {
    throw new PrIngestionInProgressError(
      `PR submission ${submissionId} (${headRepo}@${headSha}) is still being ingested by another delivery; ` +
        `rejecting this delivery so it is retried once that one finishes or its lease expires`
    );
  }

  const releaseLease = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { error: releaseError } = await adminSupabase.rpc("release_submission_ingestion_lease", {
          p_submission_id: submissionId,
          p_lease_token: leaseToken
        });
        if (!releaseError) {
          return;
        }
        console.error(
          `Failed to release PR ingestion lease for submission ${submissionId} (attempt ${attempt + 1}):`,
          releaseError
        );
        if (attempt === 1) {
          Sentry.captureException(releaseError, scope);
        }
      } catch (releaseErr) {
        console.error(
          `Exception releasing PR ingestion lease for submission ${submissionId} (attempt ${attempt + 1}):`,
          releaseErr
        );
        if (attempt === 1) {
          Sentry.captureException(releaseErr, scope);
        }
      }
    }
  };

  let leaseLost = false;
  const assertLeaseOwned = async () => {
    if (leaseLost) {
      throw new Error(`Lost PR submission ingestion lease for submission ${submissionId}`);
    }
    const { data: renewed, error: renewError } = await adminSupabase.rpc("renew_submission_ingestion_lease", {
      p_submission_id: submissionId,
      p_lease_token: leaseToken
    });
    if (renewError) {
      Sentry.captureException(renewError, scope);
      throw renewError;
    }
    if (!renewed) {
      leaseLost = true;
      const lostErr = new Error(`Lost PR submission ingestion lease for submission ${submissionId}`);
      Sentry.captureException(lostErr, scope);
      throw lostErr;
    }
  };

  // Periodically renew our lease while large repositories download/upload so a live worker never
  // loses ownership to a concurrent redelivery mid-write.
  const heartbeat = setInterval(() => {
    void (async () => {
      try {
        const { data: renewed, error: renewError } = await adminSupabase.rpc("renew_submission_ingestion_lease", {
          p_submission_id: submissionId,
          p_lease_token: leaseToken
        });
        if (renewError) {
          Sentry.captureException(renewError, scope);
        } else if (renewed === false) {
          leaseLost = true;
        }
      } catch (renewErr) {
        Sentry.captureException(renewErr, scope);
      }
    })();
  }, PR_INGESTION_HEARTBEAT_MS);

  try {
    const e2eMock = Deno.env.get("E2E_MOCK_GITHUB") === "true" && headRepo.startsWith(END_TO_END_REPO_PREFIX);

    // Download the PR head zipball BEFORE touching any existing submission_files or storage keys,
    // then synchronously re-verify and renew lease ownership right before the write critical section.
    let zipBuffer: Buffer | null = null;
    if (!e2eMock) {
      const isE2E = headRepo.startsWith(END_TO_END_REPO_PREFIX);
      zipBuffer = await getGitProvider().cloneRepository(
        getRepoToCloneConsideringE2E(headRepo),
        isE2E ? "HEAD" : headSha,
        scope
      );
    }

    await assertLeaseOwned();

    // Remove any partial files/storage objects left behind by a previously crashed/stale attempt
    // (safe because we just verified and renewed exclusive ownership of the lease).
    // Paginate deterministically by id so partial ingestions with >1,000 binary files never leave
    // orphaned storage objects behind PostgREST's 1,000-row response cap, and remove storage keys
    // in bounded batches before deleting the submission_files rows.
    const PARTIAL_FILE_PAGE_SIZE = 500;
    const STORAGE_REMOVE_BATCH_SIZE = 100;
    let lastPartialFileId = 0;
    // Collect any existing binary storage keys from both submission_files and the submission-scoped
    // Storage prefix BEFORE mutating PostgreSQL so a transient Storage .list() failure leaves
    // submission_files intact. Then delete submission_files in PostgreSQL BEFORE removing binary
    // objects from Storage so a 23503 foreign_key_violation (grader comment on a partial file)
    // never destroys Storage objects, while a retry after a failed .remove() still cleans up blobs.
    const partialKeysSet = new Set<string>();
    while (true) {
      const { data: partialBinaryFiles, error: partialBinaryError } = await adminSupabase
        .from("submission_files")
        .select("id, storage_key")
        .eq("submission_id", submissionId)
        .eq("is_binary", true)
        .gt("id", lastPartialFileId)
        .order("id", { ascending: true })
        .limit(PARTIAL_FILE_PAGE_SIZE);
      if (partialBinaryError) {
        Sentry.captureException(partialBinaryError, scope);
        throw partialBinaryError;
      }
      if (!partialBinaryFiles || partialBinaryFiles.length === 0) {
        break;
      }
      for (const row of partialBinaryFiles) {
        if (row.storage_key != null && row.storage_key.length > 0) {
          partialKeysSet.add(row.storage_key);
        }
      }
      lastPartialFileId = partialBinaryFiles[partialBinaryFiles.length - 1].id;
      if (partialBinaryFiles.length < PARTIAL_FILE_PAGE_SIZE) {
        break;
      }
    }

    const storageProfileKey = profileId || groupId;
    if (storageProfileKey) {
      const rootPrefix = `classes/${classId}/profiles/${storageProfileKey}/submissions/${submissionId}/files`;
      const pendingDirs: string[] = [rootPrefix];
      while (pendingDirs.length > 0) {
        const dir = pendingDirs.pop()!;
        let offset = 0;
        const pageSize = 1000;
        while (true) {
          const { data: listed, error: listErr } = await adminSupabase.storage
            .from("submission-files")
            .list(dir, { limit: pageSize, offset });
          if (listErr) {
            Sentry.captureException(listErr, scope);
            throw listErr;
          }
          if (!listed || listed.length === 0) {
            break;
          }
          for (const item of listed) {
            const fullPath = `${dir}/${item.name}`;
            if (item.id === null) {
              pendingDirs.push(fullPath);
            } else {
              partialKeysSet.add(fullPath);
            }
          }
          if (listed.length < pageSize) {
            break;
          }
          offset += listed.length;
        }
      }
    }

    // Re-verify lease ownership immediately before destructive cleanup (listing DB rows and
    // Storage directories above can take noticeable time) and fence the DB delete with the lease
    // token so a superseded worker can never delete files written by a replacement worker.
    await assertLeaseOwned();
    const { data: deletedPartial, error: deletePartialError } = await adminSupabase.rpc(
      "delete_submission_files_with_lease",
      {
        p_submission_id: submissionId,
        p_lease_token: leaseToken
      }
    );
    if (deletePartialError) {
      Sentry.captureException(deletePartialError, scope);
      throw deletePartialError;
    }
    if (!deletedPartial) {
      const lostErr = new Error(
        `Lost PR submission ingestion lease before partial file cleanup for submission ${submissionId}`
      );
      Sentry.captureException(lostErr, scope);
      throw lostErr;
    }

    const partialKeys = Array.from(partialKeysSet);
    for (let i = 0; i < partialKeys.length; i += STORAGE_REMOVE_BATCH_SIZE) {
      await assertLeaseOwned();
      const batch = partialKeys.slice(i, i + STORAGE_REMOVE_BATCH_SIZE);
      const { error: removeStorageError } = await adminSupabase.storage.from("submission-files").remove(batch);
      if (removeStorageError) {
        Sentry.captureException(removeStorageError, scope);
        throw removeStorageError;
      }
    }

    const completeLease = async () => {
      // Stop scheduling new renewals before completion; complete_submission_ingestion_lease
      // atomically verifies and deletes our lease_token in PostgreSQL under FOR UPDATE, so a
      // `completed === true` response is authoritative even if an in-flight heartbeat renewal
      // reaches PostgreSQL after completion deleted the lease row and sets `leaseLost = true`.
      clearInterval(heartbeat);
      const { data: completed, error } = await adminSupabase.rpc("complete_submission_ingestion_lease", {
        p_submission_id: submissionId,
        p_lease_token: leaseToken,
        p_activate_if_latest: true
      });
      if (error) {
        Sentry.captureException(error, scope);
        throw error;
      }
      if (!completed) {
        const lostErr = new Error(
          `Lost PR submission ingestion lease before completion for submission ${submissionId}`
        );
        Sentry.captureException(lostErr, scope);
        throw lostErr;
      }
    };

    // E2E fast path: under E2E_MOCK_GITHUB the head repo isn't a real GitHub repo,
    // so bypass the fetch and write a single canned file (parallels the
    // autograder-create-submission E2E mock) so the flow is end-to-end testable.
    if (e2eMock) {
      const mockContents = `// PR submission mock for ${headRepo}@${headSha}\n`;
      const { data: inserted, error } = await adminSupabase.rpc("insert_submission_file_with_lease", {
        p_submission_id: submissionId,
        p_lease_token: leaseToken,
        p_name: "Main.java",
        p_profile_id: profileId ?? undefined,
        p_assignment_group_id: groupId ?? undefined,
        p_contents: mockContents,
        p_class_id: classId,
        p_is_binary: false,
        p_file_size: mockContents.length,
        p_mime_type: undefined,
        p_storage_key: undefined
      });
      if (error) {
        Sentry.captureException(error, scope);
        throw error;
      }
      if (!inserted) {
        throw new Error(`Lost PR submission ingestion lease before writing mock file for submission ${submissionId}`);
      }
      await completeLease();
      return;
    }

    // Ingest the whole head tree (no fileFilter; pr-mode has no submissionFiles
    // glob set). No empty-submission detection for pr-mode.
    await ingestSubmissionFilesFromZip({
      adminSupabase,
      zipBuffer: zipBuffer!,
      submissionId,
      classId,
      profileId,
      groupId,
      leaseToken,
      scope
    });

    // Verify at least one file row was persisted before clearing ingestion_pending so an empty
    // PR archive cannot leave a fileless submission eligible for automated grading.
    const { data: persistedFile, error: persistedFileError } = await adminSupabase
      .from("submission_files")
      .select("id")
      .eq("submission_id", submissionId)
      .limit(1)
      .maybeSingle();
    if (persistedFileError) {
      Sentry.captureException(persistedFileError, scope);
      throw persistedFileError;
    }
    if (!persistedFile) {
      throw new PrSubmissionNoFilesError(
        `Pull request archive for ${headRepo}@${headSha} contained no files to ingest. The submission keeps its sync state: a new version stays pending until files are pushed.`
      );
    }

    await completeLease();
  } catch (err) {
    // Release our lease immediately on recoverable failure (while keeping ingestion_pending=true)
    // so an immediate webhook redelivery or pr-link-confirm retry can succeed without waiting.
    await releaseLease();
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}
