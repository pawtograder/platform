import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  CheckRunStatus,
  FeedbackArtifactComment,
  FeedbackComment,
  FeedbackLineComment,
  GradeResponse,
  GradingScriptResult,
  OutputVisibility,
  RepositoryCheckRun
} from "../_shared/FunctionTypes.d.ts";
import {
  assertJobTokenMatchesRepository,
  resolveRef,
  publicSupabaseUrl,
  validateOIDCTokenOrAllowE2E,
  END_TO_END_REPO_PREFIX,
  SecondaryRateLimitError,
  PrimaryRateLimitError,
  MissingInstallationError
} from "../_shared/GitHubWrapper.ts";
import { createRedis, type RedisClient } from "../_shared/Redis.ts";
import { SecurityError, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { attachWorkflowRunLink } from "../_shared/workflowRunUrl.ts";
import { Database, Json } from "../_shared/SupabaseTypes.d.ts";
import {
  fetchDefaultGradeTargetStudentProfileId,
  fetchRubricCheckIdsRequiringTargetStudentProfileId
} from "../_shared/rubricCommentTargetStudentProfileId.ts";
import {
  hasGradeableContent,
  isFailedEmptyRun,
  resolveGraderResultConflictVerdict
} from "../_shared/graderResultVerdict.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { graderResultErrorsIndicateFailure } from "../_shared/graderResultStatus.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

type GraderResultErrors = Database["public"]["Tables"]["grader_results"]["Row"]["errors"];

const RESET_WINDOW_MS = 60_000;

/**
 * How long one "the GitHub App is not installed on <org>" report suppresses the next for that org.
 *
 * A day. The condition is a configuration state, not an incident: it is identical on every
 * submission until somebody installs the App, so one report per org per day says everything a
 * hundred would, and the issue stays visible (and re-raises daily) until it is actually fixed.
 */
const MISSING_INSTALLATION_REPORT_TTL_MS = 24 * 60 * 60 * 1000;

let missingInstallationRedis: RedisClient | null | undefined;

/**
 * Claim the right to report this org's missing installation, once per
 * {@link MISSING_INSTALLATION_REPORT_TTL_MS}.
 *
 * Redis, NOT module-level state. prod runs the edge runtime with `policy: per_request`
 * (values-prod.yaml), so every submission gets a fresh isolate and anything module-scoped is empty
 * on arrival — a `Set` here would suppress nothing and the per-submission flood this exists to stop
 * would continue unchanged. charts/pawtograder/values.yaml spells this out next to the policy knob:
 * isolate-local state cannot be used for cross-request coordination, use a Redis lease. Same
 * `set(..., { px, nx: true })` primitive workerRun.ts uses for its poll-loop lease.
 *
 * Returns false when Redis is unreachable or unconfigured, i.e. fail CLOSED: a missing installation
 * is non-fatal and permanent, so dropping the report costs a log line we also emit, whereas failing
 * open restores a 2990-event flood precisely when Redis — and therefore everything else — is
 * already unhappy.
 */
async function claimMissingInstallationReport(org: string): Promise<boolean> {
  if (missingInstallationRedis === undefined) {
    missingInstallationRedis = createRedis();
  }
  const redis = missingInstallationRedis;
  if (!redis) return false;

  try {
    const claimed = await redis.set(`pawtograder:missing-installation-reported:${org}`, "1", {
      px: MISSING_INSTALLATION_REPORT_TTL_MS,
      nx: true
    });
    return !!claimed;
  } catch (e) {
    // Never let the bookkeeping break grading: this runs inside the catch of a failure that is
    // already non-fatal.
    console.warn(`[autograder-submit-feedback] could not claim missing-installation report for ${org}:`, e);
    return false;
  }
}

function detectRateLimitType(error: unknown): {
  type: "secondary" | "primary" | "extreme" | null;
  retryAfter?: number;
  installationId?: string;
} {
  const err = error as {
    status?: number;
    name?: string;
    message?: string;
    response?: {
      status?: number;
      headers?: Record<string, string>;
    };
  };
  const status = err?.status ?? err?.response?.status;
  const headers = err?.response?.headers;

  // Handle AggregateError from Octokit - "API rate limit exceeded for installation ID XYZ"
  if (
    err?.name === "AggregateError" ||
    (err?.message && err.message.toLowerCase().includes("api rate limit exceeded for installation id"))
  ) {
    const installationMatch = err.message?.match(/installation id (\d+)/i);
    const installationId = installationMatch ? installationMatch[1] : undefined;
    return { type: "secondary", retryAfter: 60, installationId };
  }

  if (error instanceof SecondaryRateLimitError) {
    return { type: "secondary", retryAfter: error.retryAfter };
  }
  if (error instanceof PrimaryRateLimitError) {
    return { type: "primary", retryAfter: error.retryAfter };
  }

  if (status === 403 || status === 429) {
    const retryAfter = headers?.["retry-after"] ? parseInt(headers["retry-after"], 10) : undefined;
    const remaining = headers?.["x-ratelimit-remaining"];
    if (remaining === "0") {
      return { type: "primary", retryAfter: retryAfter ?? 60 };
    }
    if (
      err?.message?.toLowerCase().includes("secondary rate limit") ||
      err?.message?.toLowerCase().includes("abuse detection")
    ) {
      return { type: "secondary", retryAfter: retryAfter ?? 60 };
    }
    const retryAfterVal = retryAfter ?? 60;
    if (retryAfterVal >= 300 || status === 429) {
      return { type: "extreme", retryAfter: retryAfterVal };
    }
    return { type: "secondary", retryAfter: retryAfterVal };
  }

  return { type: null };
}

async function insertComments({
  adminSupabase,
  class_id,
  submission_id,
  grading_review_id,
  comments,
  scope
}: {
  adminSupabase: SupabaseClient;
  class_id: number;
  submission_id: number;
  grading_review_id: number;
  comments: (FeedbackComment | FeedbackLineComment | FeedbackArtifactComment)[];
  scope: Sentry.Scope;
}) {
  const profileMap = new Map<string, string>();
  for (const comment of comments) {
    if (comment.author) {
      if (!profileMap.has(comment.author.name)) {
        //Check to see if there is a profile with this name in the class
        const { data: profile, error: profileError } = await adminSupabase
          .from("profiles")
          .select("id")
          .eq("name", comment.author.name)
          .eq("class_id", class_id)
          .maybeSingle();
        if (profileError) {
          console.error(profileError);
          Sentry.captureException(profileError, scope);
          throw new UserVisibleError(
            `Failed to find profile for comment: ${comment.author.name}, ${profileError.message}`,
            400
          );
        }
        if (profile) {
          profileMap.set(comment.author.name, profile.id);
        } else {
          //Create a new profile
          const { data: newProfile, error: newProfileError } = await adminSupabase
            .from("profiles")
            .insert({
              name: comment.author.name,
              class_id,
              avatar_url: comment.author.avatar_url,
              flair: comment.author.flair,
              flair_color: comment.author.flair_color,
              is_private_profile: true
            })
            .select("id")
            .single();
          if (newProfile) {
            profileMap.set(comment.author.name, newProfile.id);
          } else {
            console.error(newProfileError);
            Sentry.captureException(newProfileError, scope);
            throw new UserVisibleError(
              `Failed to create profile for comment: ${comment.author.name}, ${newProfileError.message}`
            );
          }
        }
      }
    }
  }

  const rubricCheckIdsFromPayload = comments
    .map((c) => c.rubric_check_id)
    .filter((id): id is number => typeof id === "number");
  const individualRubricCheckIds = await fetchRubricCheckIdsRequiringTargetStudentProfileId(
    adminSupabase,
    rubricCheckIdsFromPayload
  );
  let defaultIndividualTarget: string | null = null;
  if (individualRubricCheckIds.size > 0) {
    defaultIndividualTarget = await fetchDefaultGradeTargetStudentProfileId(adminSupabase, submission_id);
    if (!defaultIndividualTarget) {
      throw new UserVisibleError(
        "Could not resolve a student target for individual rubric comments on this submission.",
        400
      );
    }
  }
  const targetFieldForCheck = (rubricCheckId: number | null | undefined) =>
    rubricCheckId != null && individualRubricCheckIds.has(rubricCheckId)
      ? { target_student_profile_id: defaultIndividualTarget! }
      : {};

  const submissionLineComments = comments.filter((eachComment) => "line" in eachComment);
  if (submissionLineComments.length > 0) {
    const fileMap = new Map<string, string>();
    for (const comment of submissionLineComments) {
      if (comment.file_name) {
        if (!fileMap.has(comment.file_name)) {
          const { data: file, error: fileError } = await adminSupabase
            .from("submission_files")
            .select("id")
            .eq("name", comment.file_name)
            .eq("submission_id", submission_id)
            .maybeSingle();
          if (file) {
            fileMap.set(comment.file_name, file.id);
          } else {
            console.error(fileError);
            Sentry.captureException(fileError, scope);
            throw new UserVisibleError(`Submission file not found: ${comment.file_name}, ${fileError?.message}`);
          }
        }
      }
    }
    const { error: submissionFileCommentsError } = await adminSupabase.from("submission_file_comments").insert(
      submissionLineComments.map((eachComment) => ({
        submission_file_id: fileMap.get(eachComment.file_name),
        submission_id,
        comment: eachComment.message,
        line: eachComment.line,
        points: eachComment.points,
        rubric_check_id: eachComment.rubric_check_id,
        released: eachComment.released,
        eventually_visible: true,
        submission_review_id: grading_review_id,
        class_id,
        author: profileMap.get(eachComment.author.name),
        ...targetFieldForCheck(eachComment.rubric_check_id)
      }))
    );
    if (submissionFileCommentsError) {
      console.error(submissionFileCommentsError);
      Sentry.captureException(submissionFileCommentsError, scope);
      throw new UserVisibleError(`Failed to insert submission file comments: ${submissionFileCommentsError.message}`);
    }
  }
  const submissionArtifactComments = comments.filter((eachComment) => "artifact_name" in eachComment);
  if (submissionArtifactComments.length > 0) {
    const artifactMap = new Map<string, string>();
    for (const comment of submissionArtifactComments) {
      if (comment.artifact_name) {
        if (!artifactMap.has(comment.artifact_name)) {
          const { data: artifact, error: artifactError } = await adminSupabase
            .from("submission_artifacts")
            .select("id")
            .eq("name", comment.artifact_name)
            .eq("submission_id", submission_id)
            .maybeSingle();
          if (artifact) {
            artifactMap.set(comment.artifact_name, artifact.id);
          } else {
            console.error(artifactError);
            Sentry.captureException(artifactError, scope);
            throw new UserVisibleError(
              `Submission artifact not found: ${comment.artifact_name}, ${artifactError?.message}`
            );
          }
        }
      }
    }
    const { error: submissionArtifactCommentsError } = await adminSupabase.from("submission_artifact_comments").insert(
      submissionArtifactComments.map((eachComment) => ({
        submission_artifact_id: artifactMap.get(eachComment.artifact_name),
        submission_id,
        comment: eachComment.message,
        class_id,
        points: eachComment.points,
        rubric_check_id: eachComment.rubric_check_id,
        author: profileMap.get(eachComment.author.name),
        released: eachComment.released,
        eventually_visible: true,
        submission_review_id: grading_review_id,
        ...targetFieldForCheck(eachComment.rubric_check_id)
      }))
    );
    if (submissionArtifactCommentsError) {
      console.error(submissionArtifactCommentsError);
      Sentry.captureException(submissionArtifactCommentsError, scope);
      throw new UserVisibleError(
        `Failed to insert submission artifact comments: ${submissionArtifactCommentsError.message}`
      );
    }
  }
  const submissionComments = comments.filter(
    (eachComment) => !("line" in eachComment) && !("artifact_name" in eachComment)
  );
  if (submissionComments.length > 0) {
    const { error: submissionCommentsError } = await adminSupabase.from("submission_comments").insert(
      submissionComments.map((eachComment) => ({
        submission_id,
        comment: eachComment.message,
        points: eachComment.points,
        rubric_check_id: eachComment.rubric_check_id,
        class_id,
        author: profileMap.get(eachComment.author.name),
        released: eachComment.released,
        eventually_visible: true,
        submission_review_id: grading_review_id,
        ...targetFieldForCheck(eachComment.rubric_check_id)
      }))
    );
    if (submissionCommentsError) {
      console.error(submissionCommentsError);
      Sentry.captureException(submissionCommentsError, scope);
      throw new UserVisibleError(`Failed to insert submission comments: ${submissionCommentsError.message}`);
    }
  }
}

async function resetExistingGraderResult({
  adminSupabase,
  grader_result_id,
  submission_id,
  autograder_regression_test_id,
  artifactNames,
  scope
}: {
  adminSupabase: SupabaseClient<Database>;
  grader_result_id: number;
  submission_id: number;
  autograder_regression_test_id?: number | null;
  artifactNames: string[];
  scope: Sentry.Scope;
}) {
  const { data: existingTests, error: existingTestsError } = await adminSupabase
    .from("grader_result_tests")
    .select("id")
    .eq("grader_result_id", grader_result_id);
  if (existingTestsError) {
    console.error(existingTestsError);
    Sentry.captureException(existingTestsError, scope);
    throw new UserVisibleError(
      `Internal error: Failed to load existing grader result tests: ${existingTestsError.message}`
    );
  }

  const existingTestIds = existingTests?.map((test) => test.id) ?? [];
  if (existingTestIds.length > 0) {
    const { error: deleteTestOutputsError } = await adminSupabase
      .from("grader_result_test_output")
      .delete()
      .in("grader_result_test_id", existingTestIds);
    if (deleteTestOutputsError) {
      console.error(deleteTestOutputsError);
      Sentry.captureException(deleteTestOutputsError, scope);
      throw new UserVisibleError(
        `Internal error: Failed to remove previous hidden test outputs: ${deleteTestOutputsError.message}`
      );
    }
  }

  const { error: deleteTestsError } = await adminSupabase
    .from("grader_result_tests")
    .delete()
    .eq("grader_result_id", grader_result_id);
  if (deleteTestsError) {
    console.error(deleteTestsError);
    Sentry.captureException(deleteTestsError, scope);
    throw new UserVisibleError(`Internal error: Failed to remove previous test results: ${deleteTestsError.message}`);
  }

  const { error: deleteOutputsError } = await adminSupabase
    .from("grader_result_output")
    .delete()
    .eq("grader_result_id", grader_result_id);
  if (deleteOutputsError) {
    console.error(deleteOutputsError);
    Sentry.captureException(deleteOutputsError, scope);
    throw new UserVisibleError(
      `Internal error: Failed to remove previous grader outputs: ${deleteOutputsError.message}`
    );
  }

  const { error: deleteWorkflowRunErrorsError } = await adminSupabase
    .from("workflow_run_error")
    .delete()
    .eq("submission_id", submission_id);
  if (deleteWorkflowRunErrorsError) {
    console.error(deleteWorkflowRunErrorsError);
    Sentry.captureException(deleteWorkflowRunErrorsError, scope);
    throw new UserVisibleError(
      `Internal error: Failed to remove previous workflow run errors: ${deleteWorkflowRunErrorsError.message}`
    );
  }

  if (submission_id && artifactNames.length > 0) {
    const artifactSelect = adminSupabase
      .from("submission_artifacts")
      .select("id")
      .eq("submission_id", submission_id)
      .in("name", artifactNames);
    const constrainedArtifactSelect =
      autograder_regression_test_id != null
        ? artifactSelect.eq("autograder_regression_test_id", autograder_regression_test_id)
        : artifactSelect.is("autograder_regression_test_id", null);

    const { data: existingArtifacts, error: existingArtifactsError } = await constrainedArtifactSelect;
    if (existingArtifactsError) {
      console.error(existingArtifactsError);
      Sentry.captureException(existingArtifactsError, scope);
      throw new UserVisibleError(
        `Internal error: Failed to load previous grader artifacts: ${existingArtifactsError.message}`
      );
    }

    const artifactIds = existingArtifacts?.map((artifact) => artifact.id) ?? [];
    if (artifactIds.length > 0) {
      const { error: deleteArtifactsError } = await adminSupabase
        .from("submission_artifacts")
        .delete()
        .in("id", artifactIds);
      if (deleteArtifactsError) {
        console.error(deleteArtifactsError);
        Sentry.captureException(deleteArtifactsError, scope);
        throw new UserVisibleError(
          `Internal error: Failed to remove previous grader artifacts: ${deleteArtifactsError.message}`
        );
      }
    }
  }
}

function isConflictError(response: { error: { code?: string; message?: string } | null }): boolean {
  return (
    !!response.error &&
    response.error.code === "23505" &&
    Boolean(response.error.message?.includes("grader_results_submission_id_key_uniq"))
  );
}
export async function handleRequest(req: Request, scope: Sentry.Scope): Promise<GradeResponse> {
  scope?.setTag("function", "autograder-submit-feedback");
  const token = req.headers.get("Authorization");
  const requestBody = (await req.json()) as GradingScriptResult;
  const url = new URL(req.url);
  const autograder_regression_test_id = url.searchParams.get("autograder_regression_test_id")
    ? parseInt(url.searchParams.get("autograder_regression_test_id")!)
    : undefined;

  if (!token) {
    throw new UserVisibleError("No token provided", 400);
  }
  // Either host. assertJobTokenMatchesRepository below ties the token to a repository on its own host.
  const decoded = await validateOIDCTokenOrAllowE2E(token, ["github", "forgejo"]);
  const isE2ERun = decoded.repository.startsWith(END_TO_END_REPO_PREFIX); //Don't write back to GitHub for E2E runs, just pull
  // Find the corresponding submission
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { repository, sha, run_id, run_attempt } = decoded;
  scope?.setTag("repository", repository);
  scope?.setTag("sha", sha);
  scope?.setTag("run_id", run_id);
  scope?.setTag("run_attempt", run_attempt);
  // One click from any event this request reports to the run that caused it.
  // The link is GitHub's Actions URL; a Forgejo run gets none rather than a link to the wrong host.
  if (decoded.provider === "github") attachWorkflowRunLink(scope, { repository, run_id, run_attempt });
  await assertJobTokenMatchesRepository(adminSupabase, decoded, scope);
  scope?.setTag("autograder_regression_test_id", autograder_regression_test_id?.toString() || "(null)");
  let class_id: number | null = null;
  let assignment_id: number | null = null;
  let submission_id: number | null = null;
  let profile_id: string | null = null;
  let assignment_group_id: number | null = null;
  let grading_review_id: number | null = null;
  let checkRun: RepositoryCheckRun | null = null;
  let isRegressionRerun = false;
  let rerunTargetSubmissionId: number | null = null;
  let autoPromoteResult = false;
  // A deadline-regrade preview (submissions.is_staged): promotable only after every part of its
  // feedback is written, which regrade_finalize_preview_result records at the end.
  let isStagedPreview = false;
  async function recordWorkflowRunError({ name, data, is_private }: { name: string; data: Json; is_private: boolean }) {
    if (!class_id) {
      throw new SecurityError(
        `Class ID not found for run_number: ${run_id}, run_attempt: ${run_attempt}, repository: ${repository}, sha: ${sha}`
      );
    }
    if (!repository_id) {
      //TODO: if you want to record errors for regression test runs, you need to pass in the repository_id somehow
      // workflow_run_error.repository_id is NOT NULL, so this early return is correct — but it used
      // to be silent, which meant an error we believed we had recorded simply did not exist. Report
      // the drop rather than throwing: this runs from the outer catch, and throwing here would
      // replace the real error with a reporting error.
      scope?.setTag("workflow_run_error_dropped", "no_repository_id");
      console.warn(`Dropping workflow_run_error "${name}": no repository_id (regression run?)`);
      Sentry.withScope((s) => {
        s.setFingerprint(["workflow-run-error-dropped-no-repository-id"]);
        Sentry.captureMessage("workflow_run_error dropped: repository_id is null", s);
      });
      return;
    }
    // Upsert, ignoring duplicates, rather than a bare insert. `workflow_run_error` carries
    // UNIQUE (repository_id, run_number, run_attempt, name), and this runs on paths that a client
    // legitimately retries -- a network retry of the same feedback request re-records the same
    // error for the same run attempt. As a plain insert that raised 23505, and the throw below
    // then replaced the real outcome with the recording failure: the preserved-result path
    // returned 500 before completing the check run, so the retry could never converge and the
    // check spun for the rest of the run's life. Recording the same error twice conveys nothing,
    // so collapsing the duplicate is the correct semantics, not just the convenient one.
    const { error: workflowRunErrorError } = await adminSupabase.from("workflow_run_error").upsert(
      {
        run_number: Number.parseInt(run_id),
        run_attempt: Number.parseInt(run_attempt),
        class_id: class_id,
        autograder_regression_test_id: autograder_regression_test_id ?? null,
        submission_id: submission_id ?? null,
        repository_id: repository_id ?? null,
        name,
        data,
        is_private
      },
      { onConflict: "repository_id,run_number,run_attempt,name", ignoreDuplicates: true }
    );
    if (workflowRunErrorError) {
      console.error(workflowRunErrorError);
      throw new Error(`Internal error: Failed to insert workflow run error: ${workflowRunErrorError.message}`);
    }
  }
  // Shared by the normal return and the preserve-existing-result guard below. If the guard
  // returned without this, repository_check_runs.completed_at would stay null forever and the
  // GitHub check would spin for the rest of the run's life.
  async function completeCheckRunIfNeeded() {
    if (!submission_id || isRegressionRerun || isE2ERun || !checkRun) {
      return;
    }
    // The status loaded with the submission may be stale: the Forgejo webhook records the run's
    // id, URL and conclusion in it while grading runs. So merge completed_at into the row as it is
    // now, written as a compare-and-swap on the status that was read.
    const completedAt = new Date().toISOString();
    let checkRunError: unknown = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const { data: current, error: readError } = await adminSupabase
        .from("repository_check_runs")
        .select("status")
        .eq("id", checkRun.id)
        .maybeSingle();
      if (readError || !current) {
        checkRunError = readError ?? new Error(`check run ${checkRun.id} not found`);
        break;
      }
      const newStatus: CheckRunStatus = { ...((current.status ?? {}) as CheckRunStatus), completed_at: completedAt };
      const { data: written, error: updateError } = await adminSupabase
        .from("repository_check_runs")
        .update({ status: newStatus })
        .eq("id", checkRun.id)
        .eq("status", JSON.stringify(current.status))
        .select("id");
      if (updateError) {
        checkRunError = updateError;
        break;
      }
      if ((written ?? []).length > 0) {
        checkRunError = null;
        break;
      }
      checkRunError = new Error(`check run ${checkRun.id} status kept changing; completed_at not written`);
    }
    // Reported, not discarded: a dropped update leaves completed_at null and the GitHub check
    // spinning for the rest of the run's life, which is precisely the state this helper exists to
    // avoid. Not fatal -- the feedback itself is already written -- so report and carry on.
    if (checkRunError) {
      scope?.setTag("check_run_completion_failed", "true");
      console.error(`Failed to mark check run ${checkRun.id} complete`, checkRunError);
      Sentry.captureException(checkRunError, scope);
    }
  }
  let repository_id: number | null = null;
  if (autograder_regression_test_id) {
    //It's a regression test run
    // Grader repos stay on GitHub (D6) and have no repositories row, so only a GitHub token may name one.
    if (decoded.provider !== "github") {
      throw new SecurityError(
        `Regression test run not found: ${autograder_regression_test_id}, grader repo: ${repository}`
      );
    }
    const { data: regressionTestRun } = await adminSupabase
      .from("autograder_regression_test")
      .select("*,autograder(assignments(id, class_id))")
      .eq("id", autograder_regression_test_id)
      .eq("autograder.grader_repo", repository)
      .single();
    if (!regressionTestRun) {
      throw new SecurityError(
        `Regression test run not found: ${autograder_regression_test_id}, grader repo: ${repository}`
      );
    }
    if (!regressionTestRun.autograder.assignments.class_id) {
      throw new UserVisibleError(
        `Regression test class ID not found: ${autograder_regression_test_id}, grader repo: ${repository}`,
        400
      );
    }
    class_id = regressionTestRun.autograder.assignments.class_id;
    assignment_id = regressionTestRun.autograder.assignments.id;
  } else {
    // The same owner/name can exist on GitHub and on Forgejo, so find this provider's repository first and
    // match the submission by it.
    const { data: repositoryRow, error: repositoryError } = await adminSupabase
      .from("repositories")
      .select("id")
      .eq("repository", repository)
      .eq("git_provider", decoded.provider)
      .maybeSingle();
    if (repositoryError) {
      console.error(repositoryError);
      Sentry.captureException(repositoryError, scope);
      throw new UserVisibleError(`Internal error: Failed to load repository: ${repositoryError.message}`);
    }
    if (!repositoryRow) {
      throw new SecurityError(`Repository not found: ${repository}`);
    }
    const { data: submission, error: submissionError } = await adminSupabase
      .from("submissions")
      .select("*, repository_check_runs!submissions_repository_check_run_id_fkey(*)")
      .eq("repository_id", repositoryRow.id)
      .eq("repository", repository)
      .eq("sha", sha)
      .eq("run_attempt", Number.parseInt(decoded.run_attempt))
      .eq("run_number", Number.parseInt(decoded.run_id))
      .maybeSingle();
    if (submissionError) {
      console.error(submissionError);
      Sentry.captureException(submissionError, scope);
      throw new UserVisibleError(`Internal error: Failed to load submission: ${submissionError.message}`);
    }
    if (!submission) {
      const { data: rerunCheckRun, error: rerunCheckRunError } = await adminSupabase
        .from("repository_check_runs")
        .select("*")
        .eq("repository_id", repositoryRow.id)
        .eq("sha", sha)
        .eq("is_regression_rerun", true)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (rerunCheckRunError) {
        console.error(rerunCheckRunError);
        Sentry.captureException(rerunCheckRunError, scope);
        throw new UserVisibleError(`Internal error: Failed to load rerun check run: ${rerunCheckRunError.message}`);
      }
      if (!rerunCheckRun?.target_submission_id) {
        throw new SecurityError(`Submission not found: ${repository} ${sha} ${decoded.run_id}`);
      }

      const { data: targetSubmission, error: targetSubmissionError } = await adminSupabase
        .from("submissions")
        .select("*")
        .eq("id", rerunCheckRun.target_submission_id)
        .maybeSingle();
      if (targetSubmissionError) {
        console.error(targetSubmissionError);
        Sentry.captureException(targetSubmissionError, scope);
        throw new UserVisibleError(
          `Internal error: Failed to load target submission: ${targetSubmissionError.message}`
        );
      }
      if (!targetSubmission) {
        throw new SecurityError(`Target submission not found: ${rerunCheckRun.target_submission_id}`);
      }

      isRegressionRerun = true;
      rerunTargetSubmissionId = rerunCheckRun.target_submission_id;
      autoPromoteResult = rerunCheckRun.auto_promote_result ?? false;
      scope?.setTag("is_regression_rerun", "true");
      scope?.setTag("rerun_target_submission_id", rerunTargetSubmissionId.toString());
      scope?.setTag("auto_promote_result", autoPromoteResult.toString());

      class_id = targetSubmission.class_id;
      submission_id = autoPromoteResult ? targetSubmission.id : null;
      isStagedPreview = autoPromoteResult && targetSubmission.is_staged === true;
      profile_id = targetSubmission.profile_id;
      assignment_group_id = targetSubmission.assignment_group_id;
      grading_review_id = targetSubmission.grading_review_id;
      assignment_id = targetSubmission.assignment_id;
      checkRun = rerunCheckRun as RepositoryCheckRun;
      repository_id = targetSubmission.repository_id;
    } else {
      class_id = submission.class_id;
      submission_id = submission.id;
      isStagedPreview = submission.is_staged === true;
      profile_id = submission.profile_id;
      assignment_group_id = submission.assignment_group_id;
      grading_review_id = submission.grading_review_id;
      assignment_id = submission.assignment_id;
      checkRun = submission.repository_check_runs as RepositoryCheckRun;
      repository_id = submission.repository_id;
    }
  }
  scope?.setTag("class_id", class_id?.toString() || "(null)");
  scope?.setTag("assignment_id", assignment_id?.toString() || "(null)");
  scope?.setTag("submission_id", submission_id?.toString() || "(null)");
  scope?.setTag("profile_id", profile_id || "(null)");
  scope?.setTag("assignment_group_id", assignment_group_id?.toString() || "(null)");
  scope?.setTag("grading_review_id", grading_review_id?.toString() || "(null)");
  scope?.setTag("checkRun", checkRun ? JSON.stringify(checkRun) : "(null)");
  try {
    //Resolve the action SHA
    let action_sha: string | undefined = undefined;
    const e2eMockGithub = isE2ERun && Deno.env.get("E2E_MOCK_GITHUB") === "true";
    if (e2eMockGithub) {
      // Skip GitHub roundtrip during E2E load tests
      action_sha = "e2e-mock-action-sha";
    } else {
      try {
        action_sha = await resolveRef(requestBody.action_repository, requestBody.action_ref);
      } catch (e) {
        console.error(e);
        const rt = detectRateLimitType(e);
        if (rt.type) {
          // Log rate limit errors with proper fingerprinting to prevent notification storms
          Sentry.withScope((errorScope) => {
            errorScope.setFingerprint(["github-rate-limit", rt.type!, "submit-feedback", "resolveRef"]);
            errorScope.setTag("rate_limit_type", rt.type);
            errorScope.setTag("github_api_method", "resolveRef");
            if (rt.installationId) {
              errorScope.setContext("rate_limit_installation", {
                installation_id: rt.installationId,
                note: "Installation ID excluded from fingerprint to prevent notification storms"
              });
            }
            Sentry.captureException(e, errorScope);
          });
          console.warn(`GitHub rate limit (${rt.type}) hit during resolveRef for action SHA`);
        } else if (e instanceof MissingInstallationError) {
          // The App is not installed on the org that owns the action repository. Grading is not
          // blocked — action_sha stays undefined and the flow below continues — and the outcome is
          // identical on every submission until somebody installs it, so reporting per submission
          // produced 2990 events for one org and told us nothing the first event had not.
          //
          // Report once per org per day instead, claimed through Redis. NOT module-level state:
          // prod runs `policy: per_request`, so every submission is a fresh isolate and an
          // in-process guard would suppress nothing at all. See claimMissingInstallationReport.
          if (await claimMissingInstallationReport(e.org)) {
            Sentry.withScope((errorScope) => {
              errorScope.setFingerprint(["github-app-not-installed", e.org]);
              errorScope.setTag("github_org", e.org);
              errorScope.setTag("github_api_method", "resolveRef");
              errorScope.setLevel("warning");
              errorScope.setContext("missing_installation", {
                org: e.org,
                action_repository: requestBody.action_repository,
                action_ref: requestBody.action_ref,
                impact: "action_sha is not recorded on grader results for this org; grading still runs",
                remedy: `Install the Pawtograder GitHub App on the "${e.org}" organization`
              });
              Sentry.captureException(e, errorScope);
            });
          }
          console.warn(
            `[autograder-submit-feedback] GitHub App is not installed on "${e.org}" — ` +
              `cannot resolve ${requestBody.action_repository}@${requestBody.action_ref}, continuing without action_sha`
          );
        } else {
          Sentry.captureException(e, scope);
        }
      }
    }
    const score =
      requestBody.feedback.score ||
      requestBody.feedback.tests
        .filter((test) => !test.hide_until_released || autograder_regression_test_id)
        .reduce((acc, test) => acc + (test.score || 0), 0);
    const max_score =
      requestBody.feedback.max_score ||
      requestBody.feedback.tests.reduce((acc, test) => acc + (test.max_score || 0), 0);
    const rerunForSubmissionId = isRegressionRerun && !autoPromoteResult ? (rerunTargetSubmissionId ?? null) : null;
    const baseGraderResultPayload = {
      submission_id: submission_id ?? null,
      profile_id: profile_id ?? null,
      class_id: class_id!,
      assignment_group_id: assignment_group_id ?? null,
      ret_code: requestBody.ret_code ?? null,
      grader_sha: requestBody.grader_sha ?? null,
      score,
      max_score,
      lint_output: requestBody.feedback.lint.output ?? "",
      lint_output_format: requestBody.feedback.lint.output_format || "text",
      lint_passed: requestBody.feedback.lint.status === "pass",
      execution_time: requestBody.execution_time ?? null,
      autograder_regression_test: autograder_regression_test_id ?? null,
      grader_action_sha: action_sha ?? null,
      rerun_for_submission_id: rerunForSubmissionId
    } satisfies Omit<Database["public"]["Tables"]["grader_results"]["Insert"], "errors">;

    // A preview's first result from a run that crashed before grading anything: recorded as a
    // failure, so the preview ends in error with this reason instead of offering its 0 for
    // Promote. Ordinary submissions keep their result as before.
    const emptyFailedPreview =
      isStagedPreview && isFailedEmptyRun(requestBody.ret_code, hasGradeableContent(requestBody.feedback));
    const graderResultPayload: Database["public"]["Tables"]["grader_results"]["Insert"] = {
      ...baseGraderResultPayload,
      errors: emptyFailedPreview
        ? {
            user_visible_message:
              `The grading run exited with code ${requestBody.ret_code} and produced no test results, ` +
              `so this preview has no grade. Check the workflow run, then grade it again.`
          }
        : null
    };

    const insertResponse = await adminSupabase.from("grader_results").insert(graderResultPayload).select("id").single();

    let resultID = insertResponse.data;
    let reusedExistingResult = false;
    const allowStaleOverwrite = isRegressionRerun && autoPromoteResult;

    if (insertResponse.error) {
      if (isConflictError(insertResponse) && submission_id != null) {
        const { data: existingResult, error: existingResultError } = await adminSupabase
          .from("grader_results")
          // `errors` too: the preserve branch below must not overwrite a real failure already
          // recorded on this result with its own warning payload.
          .select("id, created_at, errors")
          .eq("submission_id", submission_id)
          .single();
        if (existingResultError || !existingResult) {
          console.error(existingResultError);
          Sentry.captureException(existingResultError, scope);
          throw new UserVisibleError(
            `Internal error: Failed to reuse existing feedback record: ${existingResultError?.message}`
          );
        }

        const existingCreatedAt = new Date(existingResult.created_at ?? "").getTime();
        if (!Number.isFinite(existingCreatedAt)) {
          Sentry.captureException(new Error("Internal error: Existing grader result timestamp missing"), scope);
          throw new UserVisibleError("Internal error: Existing grader result timestamp missing");
        }

        const conflictVerdict = resolveGraderResultConflictVerdict({
          retCode: requestBody.ret_code,
          gradeable: hasGradeableContent(requestBody.feedback),
          allowStaleOverwrite,
          existingAgeMs: Date.now() - existingCreatedAt,
          resetWindowMs: RESET_WINDOW_MS
        });

        if (conflictVerdict === "reject_stale") {
          throw new SecurityError("Request to rewrite submission feedback is too old");
        }

        if (conflictVerdict === "preserve") {
          // A failed run that produced nothing gradeable. Overwriting here would call
          // resetExistingGraderResult, which deletes every test, test output, result output and
          // workflow_run_error row for this submission before writing the empty payload — the real
          // grade would be destroyed, not shadowed. Keep the result and record the failure beside it.
          scope?.setTag("empty_grader_result_guard", "preserved");
          scope?.setTag("grader_ret_code", String(requestBody.ret_code));
          console.warn(
            `Preserving existing grader result ${existingResult.id} for submission ${submission_id}: ` +
              `incoming run exited ${requestBody.ret_code} with no gradeable content`
          );

          // grader_results.errors is the reliable channel here — unlike workflow_run_error it needs
          // no repository_id, so it also works for the regression-rerun shape.
          const preservedErrors: GraderResultErrors = {
            // Marks this as a warning, not a failure. Every view that reads `grader_results.errors`
            // treated any non-null value as authoritative failure state and rendered "Error" in
            // place of the score — so without this marker the guard preserved the score and then
            // hid it, which is the opposite of the point. `graderResultIndicatesFailure` in
            // lib/graderResultStatus.ts is the reader; unmarked payloads stay failures.
            is_warning: true,
            user_visible_message:
              `A grading run for this submission exited with code ${requestBody.ret_code} and produced no ` +
              `test results. Your previous results for this submission were kept. Ask your instructor to ` +
              `check the autograder if this keeps happening.`
          };
          // Never downgrade an existing failure to this warning. If the result being preserved
          // already carries a real error -- a prior attempt that inserted the row and then failed
          // partway, say -- overwriting it with `is_warning: true` would make
          // graderResultIndicatesFailure report success and put that result's partial score back
          // in front of students as though it were final. The warning is only safe to write over
          // an absent or already-warning payload; otherwise the older, stronger verdict wins and
          // the discarded run is recorded through the workflow_run_error and Sentry paths below,
          // which run either way.
          const existingErrorsAreFailure = graderResultErrorsIndicateFailure(existingResult.errors);
          if (existingErrorsAreFailure) {
            scope?.setTag("empty_grader_result_guard_kept_existing_error", "true");
            console.warn(
              `Not overwriting the existing failure on grader result ${existingResult.id}; ` +
                `recording the discarded empty run alongside it instead`
            );
          } else {
            // Checked, and throwing. This message is the ONLY thing that tells the student their
            // run was discarded rather than lost; dropping the write silently is the exact
            // fail-open shape this guard exists to close, and every other DB write in this handler
            // throws on error.
            const { error: preservedErrorsError } = await adminSupabase
              .from("grader_results")
              .update({ errors: preservedErrors })
              .eq("id", existingResult.id);
            if (preservedErrorsError) {
              throw new UserVisibleError(
                `Internal error: failed to record that an empty grading run was discarded: ${preservedErrorsError.message}`
              );
            }
          }

          await recordWorkflowRunError({
            name: "Autograder run produced no results; previous feedback preserved",
            data: {
              type: "empty_grader_result_discarded",
              ret_code: requestBody.ret_code ?? null,
              grader_sha: requestBody.grader_sha ?? null,
              existing_grader_result_id: existingResult.id
            },
            is_private: false
          });

          Sentry.withScope((s) => {
            s.setFingerprint(["empty-grader-result-discarded"]);
            Sentry.captureMessage("Discarded an empty failed grader result to preserve existing feedback", s);
          });

          await completeCheckRunIfNeeded();

          return {
            is_ok: true,
            message: `Grading run produced no results; existing feedback for submission ${submission_id} was preserved`,
            details_url: `${Deno.env.get("PAWTOGRADER_WEBAPP_URL")}/course/${class_id}/assignments/${assignment_id}/submissions/${submission_id}`,
            // Nothing to upload: an empty payload declares no artifacts, so the runner's upload
            // loop is a clean no-op.
            artifacts: [],
            supabase_url: publicSupabaseUrl(),
            supabase_anon_key: Deno.env.get("SUPABASE_ANON_KEY") || ""
          };
        }

        const { error: updateExistingError } = await adminSupabase
          .from("grader_results")
          .update({
            ...baseGraderResultPayload,
            errors: null
          })
          .eq("id", existingResult.id);
        if (updateExistingError) {
          console.error(updateExistingError);
          Sentry.captureException(updateExistingError, scope);
          throw new UserVisibleError(
            `Internal error: Failed to update existing feedback: ${updateExistingError.message}`
          );
        }
        resultID = { id: existingResult.id };
        reusedExistingResult = true;
      } else {
        console.error(insertResponse.error);
        Sentry.captureException(insertResponse.error, scope);
        throw new UserVisibleError(`Internal error: Failed to insert feedback: ${insertResponse.error.message}`);
      }
    }

    if (!resultID) {
      Sentry.captureException(new Error("Internal error: Missing grader result identifier after insert"), scope);
      throw new UserVisibleError("Internal error: Missing grader result identifier after insert");
    }

    let artifactUploadLinks: { name: string; token: string; path: string }[] = [];

    try {
      const artifactNames =
        requestBody.feedback.artifacts?.map((artifact) => artifact.name).filter((name): name is string => !!name) ?? [];
      if (reusedExistingResult && submission_id) {
        await resetExistingGraderResult({
          adminSupabase,
          grader_result_id: resultID.id,
          submission_id,
          autograder_regression_test_id,
          artifactNames,
          scope
        });
      }
      // Insert feedback for each visibility level
      for (const visibility of ["hidden", "visible", "after_due_date", "after_published"]) {
        //Insert output if it exists
        if (requestBody.feedback.output[visibility as OutputVisibility]) {
          const output = requestBody.feedback.output[visibility as OutputVisibility];
          if (output) {
            const { error: outputError } = await adminSupabase.from("grader_result_output").insert({
              class_id,
              student_id: profile_id,
              assignment_group_id,
              grader_result_id: resultID.id,
              visibility: visibility as OutputVisibility,
              format: output.output_format || "text",
              output: output.output
            });
            if (outputError) {
              Sentry.captureException(outputError, scope);
              console.error(outputError);
              throw new UserVisibleError(`Internal error: Failed to insert output: ${outputError.message}`);
            }
          }
        }
      }
      //Insert test results
      const { error: testResultsError, data: testResultIDs } = await adminSupabase
        .from("grader_result_tests")
        .insert(
          requestBody.feedback.tests.map((test) => ({
            class_id: class_id,
            student_id: profile_id,
            assignment_group_id,
            grader_result_id: resultID.id,
            name: test.name,
            output: test.output,
            output_format: test.output_format || "text",
            name_format: test.name_format || "text",
            score: test.score,
            max_score: test.max_score,
            part: test.part,
            extra_data: test.extra_data,
            is_released: !test.hide_until_released,
            submission_id
          }))
        )
        .select("id");
      if (testResultsError) {
        Sentry.captureException(testResultsError, scope);
        throw new UserVisibleError(`Internal error: Failed to insert test results: ${testResultsError.message}`);
      }
      //Insert any hidden output
      const hiddenTestOutputs = requestBody.feedback.tests
        .map((eachTest, idx) => {
          return {
            grader_result_test_id: testResultIDs[idx].id,
            class_id,
            output: eachTest.hidden_output || "",
            output_format: eachTest.hidden_output_format || "text",
            extra_data: eachTest.hidden_extra_data
          };
        })
        .filter((eachTest) => eachTest.output.length > 0 || eachTest.extra_data != null);
      if (hiddenTestOutputs.length > 0) {
        const { error: hiddenTestOutputsError } = await adminSupabase
          .from("grader_result_test_output")
          .insert(hiddenTestOutputs);
        if (hiddenTestOutputsError) {
          console.error(hiddenTestOutputsError);
          Sentry.captureException(hiddenTestOutputsError, scope);
          throw new UserVisibleError(
            `Internal error: Failed to insert hidden test outputs: ${hiddenTestOutputsError.message}`
          );
        }
      }
      if (requestBody.feedback.artifacts && submission_id) {
        // Prepare artifact uploads
        const { error: artifactError, data: artifactIDs } = await adminSupabase
          .from("submission_artifacts")
          .insert(
            requestBody.feedback.artifacts.map((artifact) => ({
              class_id: class_id,
              profile_id: profile_id,
              assignment_group_id,
              submission_id: submission_id,
              autograder_regression_test_id,
              name: artifact.name,
              data: artifact.data as Json
            }))
          )
          .select("id");
        if (artifactError) {
          console.error(artifactError);
          Sentry.captureException(artifactError, scope);
          throw new UserVisibleError(`Internal error: Failed to insert artifact: ${artifactError.message}`);
        }

        artifactUploadLinks = await Promise.all(
          requestBody.feedback.artifacts.map(async (artifact, idx) => {
            //Insert to grader_result_artifacts
            const artifactID = artifactIDs[idx].id;
            const aritfactPath = `classes/${class_id}/profiles/${profile_id ? profile_id : assignment_group_id}/submissions/${submission_id}/${artifactID}`;
            const signedLink = await adminSupabase.storage
              .from("submission-artifacts")
              .createSignedUploadUrl(aritfactPath);
            if (!signedLink.data?.signedUrl) {
              console.error(signedLink.error);
              Sentry.captureException(signedLink.error, scope);
              throw new UserVisibleError(`Internal error: Failed to create signed URL for artifact: ${artifact.name}`);
            }
            return {
              name: artifact.name,
              token: signedLink.data?.token,
              path: aritfactPath
            };
          })
        );
      }

      if (submission_id && grading_review_id && requestBody.feedback.annotations) {
        //Insert any comments
        await insertComments({
          adminSupabase,
          class_id,
          submission_id,
          grading_review_id,
          comments: requestBody.feedback.annotations,
          scope
        });
      }

      //Insert any errors
      if (requestBody.errors && repository_id) {
        await adminSupabase.from("workflow_run_error").insert(
          requestBody.errors.map((error) => {
            return {
              class_id,
              submission_id,
              assignment_group_id,
              repository_id: repository_id,
              name: error.name,
              data: { type: "grader", data: error.data },
              is_private: error.is_private
            };
          })
        );
      }
    } catch (e) {
      console.error(e);
      if (submission_id) {
        const normalizedError: GraderResultErrors =
          e instanceof UserVisibleError
            ? { user_visible_message: e.details }
            : { error: JSON.parse(JSON.stringify(e)) };

        await adminSupabase.from("grader_results").update({ errors: normalizedError }).eq("id", resultID.id);
      }
      Sentry.captureException(e, scope);
      throw new UserVisibleError(`Internal error: Failed to insert feedback: ${(e as Error).message}`);
    }

    if (submission_id && isStagedPreview && !emptyFailedPreview) {
      // Not thrown: the feedback is written. Without this call the review page keeps the preview
      // "grading" until the run's 30 minutes are up, and the instructor can then grade it again.
      const { data: finalized, error: finalizeError } = await adminSupabase.rpc("regrade_finalize_preview_result", {
        p_grader_result_id: resultID.id
      });
      if (finalizeError) {
        console.error(finalizeError);
        Sentry.captureException(finalizeError, scope);
      } else if (finalized !== true) {
        // No pending candidate in an open review was waiting for this result: the review was
        // replaced or closed, the reservation was retried, or the run's 30 minutes ran out.
        console.warn(
          `regrade_finalize_preview_result(${resultID.id}) marked no candidate graded for submission ${submission_id}`
        );
        Sentry.withScope((s) => {
          s.setFingerprint(["regrade-finalize-no-candidate"]);
          s.setTag("grader_result_id", String(resultID.id));
          Sentry.captureMessage("A preview's feedback finished but no regrade candidate was marked graded", s);
        });
      }
    }
    await completeCheckRunIfNeeded();
    if (submission_id) {
      return {
        is_ok: true,
        message: `Submission ${submission_id} registered`,
        details_url: `${Deno.env.get("PAWTOGRADER_WEBAPP_URL")}/course/${class_id}/assignments/${assignment_id}/submissions/${submission_id}`,
        artifacts: artifactUploadLinks,
        // Must be the PUBLIC origin: the grading runner builds its Supabase
        // client from this to upload artifacts via uploadToSignedUrl, and it
        // can't resolve the in-cluster Kong host.
        supabase_url: publicSupabaseUrl(),
        supabase_anon_key: Deno.env.get("SUPABASE_ANON_KEY") || ""
      };
    } else {
      const detailsUrl = isRegressionRerun
        ? `${Deno.env.get("PAWTOGRADER_WEBAPP_URL")}/course/${class_id}/manage/assignments/${assignment_id}/rerun-autograder`
        : `${Deno.env.get("PAWTOGRADER_WEBAPP_URL")}/course/${class_id}/manage/assignments/${assignment_id}/autograder/regression-test-run/${resultID}`;
      const message = isRegressionRerun
        ? `Rerun result ${resultID.id} registered`
        : `Regression test run ${resultID.id} registered`;
      return {
        is_ok: true,
        message,
        details_url: detailsUrl,
        artifacts: artifactUploadLinks,
        // Must be the PUBLIC origin: the grading runner builds its Supabase
        // client from this to upload artifacts via uploadToSignedUrl, and it
        // can't resolve the in-cluster Kong host.
        supabase_url: publicSupabaseUrl(),
        supabase_anon_key: Deno.env.get("SUPABASE_ANON_KEY") || ""
      };
    }
  } catch (err) {
    if (err instanceof UserVisibleError) {
      await recordWorkflowRunError({
        name: err.details,
        data: { type: "user_visible_error" },
        is_private: false
      });
    } else {
      if (err instanceof SecurityError) {
        await recordWorkflowRunError({
          name: err.message,
          data: { type: "security_error" },
          is_private: true
        });
      } else {
        if (err instanceof Error) {
          await recordWorkflowRunError({
            name: err.message,
            data: { error: JSON.parse(JSON.stringify(err)) },
            is_private: true
          });
        } else {
          await recordWorkflowRunError({
            name: "Internal error",
            data: { error: JSON.parse(JSON.stringify(err)) },
            is_private: true
          });
        }
      }
    }
    throw err;
  }
}

// Imported by tests, which call handleRequest directly.
if (import.meta.main) {
  Deno.serve(async (req) => {
    return await wrapRequestHandler(req, handleRequest, {
      recordUserVisibleErrors: false,
      recordSecurityErrors: false
    });
  });
}
