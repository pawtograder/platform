"use client";

import { toaster } from "@/components/ui/toaster";
import {
  restoreAutograderFlag,
  toastAutograderNotRecorded,
  toastAutograderRollbackUnconfirmed,
  toastAutograderSyncFailed,
  toastForgejoRepositoriesUnchanged,
  type AutograderRollbackSkipReason
} from "@/lib/autograderSyncRetry";
import { assignmentSyncAutograderWorkflow, githubRepoConfigureWebhook } from "@/lib/edgeFunctions";
import {
  assertAssignmentRepoSource,
  assignmentColumnsToWrite,
  hasHandout,
  normalizeAssignmentEditPayload,
  priorAssignmentProblem,
  swapsHandoutOwner,
  type SavedAssignmentSnapshot,
  type SubmissionLockStatus
} from "@/lib/assignmentFormMatrix";
import {
  dismissDeadlineRegradeBatch,
  enumerateDeadlineRegradeCandidates,
  fetchOpenRegradeBatch,
  fetchRegradeCandidates
} from "@/lib/deadlineRegrade";
import { FORGEJO_DETACH_REASON } from "@/lib/gitProviderOptions";
import { useCourse } from "@/hooks/useCourseController";
import { isRepoSetupPending, NO_REPO_MODES } from "@/lib/assignmentRepoReadiness";
import {
  LateCommitRegradePrompt,
  type LateCommitRegradePromptState
} from "@/components/assignments/late-commit-regrade-prompt";
import { useCapability, useIsInstructor } from "@/hooks/useClassProfiles";
import { useRevalidateServerCaches } from "@/hooks/useRevalidateServerCaches";
import { createClient } from "@/utils/supabase/client";
import { Assignment, SelfReviewSettings } from "@/utils/supabase/DatabaseTypes";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Box, Heading, Skeleton } from "@chakra-ui/react";
import { useOne, useUpdate } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FieldValues } from "react-hook-form";
import AssignmentForm from "../../new/form";
import {
  AssignmentStatusSummary,
  lacksRepoSource,
  MissingRepoSourceBanner,
  useAssignmentConfigHealth
} from "./configHealth";
import { useAssignmentRepoSetup } from "../RepoSetupStatus";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

/** The loaded row with its handout columns read again, when it had no handout at the time. */
async function withCurrentHandout(
  supabase: ReturnType<typeof createClient>,
  row: Assignment | undefined
): Promise<Assignment | undefined> {
  if (!row || (row.assignment_type ?? "code") !== "code" || hasHandout(row)) return row;
  const { data, error } = await supabase
    .from("assignments")
    .select("template_repo, upstream_repo, latest_template_sha")
    .eq("id", row.id)
    .maybeSingle();
  if (error) throw new Error("Could not check this assignment's handout, so nothing was changed. Please try again.");
  return data ? { ...row, ...data } : row;
}

export default function EditAssignment() {
  const errorRole = useStaffErrorRole();
  const isInstructor = useIsInstructor();
  const { course_id, assignment_id } = useParams();
  const form = useForm<Assignment>({
    refineCoreProps: { resource: "assignments", action: "edit", id: Number.parseInt(assignment_id as string) },
    // The form moves focus to the first problem itself, after opening the row it is in.
    shouldFocusError: false
  });
  const { reset, setValue, getValues, refineCore } = form;
  const { dirtyFields } = form.formState;
  const queryData = refineCore.query?.data?.data;
  const { mutateAsync: updateAsync } = useUpdate();
  // When the deadline is extended, offer to review late commits for re-grading.
  const [regradePrompt, setRegradePrompt] = useState<LateCommitRegradePromptState | null>(null);

  const selfReviewSettingId = queryData?.self_review_setting_id;
  const {
    data: selfReviewSetting,
    isError: selfReviewSettingFailed,
    refetch: refetchSelfReviewSetting
  } = useOne<SelfReviewSettings>({
    resource: "assignment_self_review_settings",
    id: selfReviewSettingId,
    queryOptions: { enabled: selfReviewSettingId !== undefined }
  });
  // Only the row itself counts. A query that finished by failing has nothing to seed the form with.
  const selfReviewSettingLoaded = !!selfReviewSetting?.data;
  // Set by a save, so that the row it refetches replaces the whole form. Any other new copy of the
  // row, such as one read after the handout is created, keeps the instructor's unsaved changes.
  const savedRef = useRef(false);
  const replaceAllRef = useRef(false);
  const unsavedRef = useRef<Record<string, unknown> | null>(null);
  const dirtyFieldsRef = useRef(dirtyFields);
  dirtyFieldsRef.current = dirtyFields;
  // Refine's useForm copies each new row over the form in an effect of its own, typed values
  // included. A layout effect runs before that, while those values are still there to keep.
  useLayoutEffect(() => {
    if (!queryData) return;
    const values = getValues() as unknown as Record<string, unknown>;
    unsavedRef.current = savedRef.current
      ? null
      : Object.fromEntries(Object.keys(dirtyFieldsRef.current).map((name) => [name, values[name]]));
    replaceAllRef.current = savedRef.current;
    savedRef.current = false;
  }, [queryData, getValues]);
  useEffect(() => {
    if (!queryData) return;
    // Leave the self-evaluation fields out until their settings have been read. Seeding them with
    // "no settings" values (base_only, null offsets, cleared release time) would silently disable an
    // assignment's self review if the user saved before the real values arrived, or after the
    // query failed.
    const selfReviewValues = selfReviewSettingLoaded
      ? {
          eval_config: selfReviewSetting?.data?.enabled ? "use_eval" : "base_only",
          deadline_offset: selfReviewSetting?.data?.deadline_offset,
          allow_early: selfReviewSetting?.data?.allow_early,
          self_review_release_at: selfReviewSetting?.data?.release_at ?? null
        }
      : {};
    // Through `reset`, not `setValue`, so these are part of what "Discard changes" goes back to.
    reset({ ...queryData, ...selfReviewValues } as Assignment, { keepDirtyValues: !replaceAllRef.current });
    for (const [name, value] of Object.entries(unsavedRef.current ?? {})) {
      setValue(name as keyof Assignment, value as never, { shouldDirty: true });
    }
    replaceAllRef.current = false;
    unsavedRef.current = null;
  }, [
    queryData,
    reset,
    setValue,
    selfReviewSettingLoaded,
    selfReviewSetting?.data?.allow_early,
    selfReviewSetting?.data?.deadline_offset,
    selfReviewSetting?.data?.enabled,
    selfReviewSetting?.data?.release_at
  ]);

  const revalidateServerCaches = useRevalidateServerCaches(Number.parseInt(course_id as string, 10));
  const parsedAssignmentId = Number.parseInt(assignment_id as string, 10);
  const { health, refresh: refreshHealth } = useAssignmentConfigHealth(parsedAssignmentId);
  const course = useCourse();
  // The handout can be created while this page is open. Read the counts and the row again when the
  // setup checks change, so the page stops reporting a missing handout.
  const { checks: setupChecks, rows: setupRows } = useAssignmentRepoSetup();
  const handoutSetupState = setupRows.handout?.state;
  const lastSetupChecks = useRef(setupChecks);
  const refetchAssignment = refineCore.query?.refetch;
  const handoutCreatedSinceLoad =
    !!queryData && !hasHandout(queryData) && (!!setupChecks?.template_repo || handoutSetupState === "ready");
  useEffect(() => {
    if (lastSetupChecks.current && lastSetupChecks.current !== setupChecks) refreshHealth();
    lastSetupChecks.current = setupChecks;
  }, [setupChecks, refreshHealth]);
  useEffect(() => {
    if (handoutCreatedSinceLoad) void refetchAssignment?.();
  }, [handoutCreatedSinceLoad, refetchAssignment]);
  const [clearUnfinished, setClearUnfinished] = useState(true);
  // Clearing is only done when it was offered, which needs the counts and the capability
  // cleanup_unprovisioned_repositories checks.
  const canClearRepositories = useCapability("manage_student_repositories");
  const hasUnfinishedRepos = health !== null && health.repos_failed + health.repos_pending > 0;
  const offersClearing = canClearRepositories && hasUnfinishedRepos;
  const [submissionLockState, setSubmissionLockState] = useState<{
    status: SubmissionLockStatus;
    hasSubmissions: boolean;
  }>({ status: Number.isFinite(parsedAssignmentId) ? "loading" : "new", hasSubmissions: false });

  useEffect(() => {
    if (!Number.isFinite(parsedAssignmentId)) {
      setSubmissionLockState({ status: "new", hasSubmissions: false });
      return;
    }
    let cancelled = false;
    setSubmissionLockState({ status: "loading", hasSubmissions: false });
    const supabase = createClient();
    const query = supabase
      .from("submissions")
      ?.select?.("id", { count: "exact", head: true })
      ?.eq?.("assignment_id", parsedAssignmentId);
    if (!query || typeof (query as PromiseLike<unknown>).then !== "function") {
      // Minimal test mocks that stub `supabase.from` without a chain shouldn't fail closed.
      setSubmissionLockState({ status: "loaded", hasSubmissions: false });
      return;
    }
    Promise.resolve(query).then(
      (result) => {
        if (cancelled) return;
        const { count, error } = result as { count: number | null; error: unknown };
        if (error || count === null) {
          setSubmissionLockState({ status: "error", hasSubmissions: true });
          return;
        }
        setSubmissionLockState({ status: "loaded", hasSubmissions: count > 0 });
      },
      () => {
        if (!cancelled) {
          setSubmissionLockState({ status: "error", hasSubmissions: true });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [parsedAssignmentId]);

  const onFinish = useCallback(
    async (formValues: FieldValues) => {
      try {
        const supabase = createClient();
        // The handout may have been created after this page read the row. Work from the current one, so
        // the save neither detaches it nor switches to something that no longer fits.
        const loadedRow = await withCurrentHandout(
          supabase,
          (queryData ?? refineCore.queryResult?.data?.data) as Assignment | undefined
        );
        const savedSnapshot = loadedRow as SavedAssignmentSnapshot | undefined;
        const rawValues: FieldValues = loadedRow
          ? {
              ...formValues,
              template_repo: loadedRow.template_repo,
              upstream_repo: loadedRow.upstream_repo,
              latest_template_sha: loadedRow.latest_template_sha
            }
          : formValues;
        let lockStructuralFields =
          submissionLockState.status === "loaded"
            ? submissionLockState.hasSubmissions
            : submissionLockState.status === "error" || submissionLockState.status === "loading";

        // Re-check submission existence right before applying structural changes (or starting
        // pre-detach handout cleanup) so a submission that arrived after the edit page mounted
        // cannot have group_config, repo_mode, source_assignment_id, or submission_mode changed
        // underneath it.
        const savedIsCode = (savedSnapshot?.assignment_type ?? rawValues.assignment_type ?? "code") === "code";
        const structuralFieldChanged =
          savedIsCode &&
          savedSnapshot !== undefined &&
          ((rawValues.group_config !== undefined &&
            savedSnapshot.group_config !== undefined &&
            rawValues.group_config !== savedSnapshot.group_config) ||
            (rawValues.repo_mode !== undefined &&
              savedSnapshot.repo_mode !== undefined &&
              rawValues.repo_mode !== savedSnapshot.repo_mode) ||
            (rawValues.source_assignment_id !== undefined &&
              savedSnapshot.source_assignment_id !== undefined &&
              Number(rawValues.source_assignment_id || 0) !== Number(savedSnapshot.source_assignment_id || 0)) ||
            (rawValues.submission_mode !== undefined &&
              savedSnapshot.submission_mode !== undefined &&
              rawValues.submission_mode !== savedSnapshot.submission_mode));

        if (!lockStructuralFields && structuralFieldChanged && Number.isFinite(parsedAssignmentId)) {
          const freshQuery = supabase
            .from("submissions")
            ?.select?.("id", { count: "exact", head: true })
            ?.eq?.("assignment_id", parsedAssignmentId);
          if (freshQuery && typeof (freshQuery as PromiseLike<unknown>).then === "function") {
            const { count, error: freshError } = (await freshQuery) as { count: number | null; error: unknown };
            const restoreSavedStructuralFields = () => {
              if (!savedSnapshot) return;
              if (savedSnapshot.group_config !== undefined && savedSnapshot.group_config !== null) {
                setValue("group_config", savedSnapshot.group_config as Assignment["group_config"]);
              }
              if (savedSnapshot.repo_mode !== undefined && savedSnapshot.repo_mode !== null) {
                setValue("repo_mode", savedSnapshot.repo_mode as Assignment["repo_mode"]);
              }
              if (savedSnapshot.source_assignment_id !== undefined) {
                setValue("source_assignment_id", savedSnapshot.source_assignment_id);
              }
              if (savedSnapshot.submission_mode !== undefined && savedSnapshot.submission_mode !== null) {
                setValue("submission_mode", savedSnapshot.submission_mode as Assignment["submission_mode"]);
              }
            };
            if (freshError || count === null) {
              setSubmissionLockState({ status: "error", hasSubmissions: true });
              restoreSavedStructuralFields();
              throw new Error(
                "Could not verify whether submissions exist for this assignment, so structural settings were not changed. Please try again."
              );
            }
            if (count > 0) {
              lockStructuralFields = true;
              setSubmissionLockState({ status: "loaded", hasSubmissions: true });
              restoreSavedStructuralFields();
              throw new Error(
                "A submission now exists for this assignment, so what students turn in, their groups and their repositories can no longer be changed."
              );
            }
          }
        }

        const {
          assignmentValues: values,
          selfReviewValues,
          capabilities,
          isForgejo
        } = normalizeAssignmentEditPayload({
          values: rawValues as Record<string, unknown>,
          saved: savedSnapshot,
          classId: course_id as string,
          selfReviewSettingId,
          selfReviewSettingFetched: selfReviewSettingLoaded,
          hasSubmissions: lockStructuralFields
        });
        assertAssignmentRepoSource(values);
        if (swapsHandoutOwner(savedSnapshot, values.repo_mode as string | undefined)) {
          throw new Error("This assignment's handout has been created, so it can't change to that kind any more.");
        }
        const sourceChanged =
          Number(values.source_assignment_id || 0) !== Number(savedSnapshot?.source_assignment_id || 0);
        if (values.source_assignment_id && sourceChanged && isRepoSetupPending(handoutSetupState)) {
          // The job in progress would attach the handout of the assignment it started with.
          throw new Error("The handout is still being set up. Change the prior assignment once that finishes.");
        }
        // Also when only the autograder changed: both assignments use one handout, so turning it off
        // here would turn it off for the prior assignment.
        if (
          values.source_assignment_id &&
          (sourceChanged || (values.has_autograder !== false) !== (loadedRow?.has_autograder !== false))
        ) {
          const { data: source, error: sourceError } = await supabase
            .from("assignments")
            .select("title, template_repo, has_autograder")
            .eq("id", Number(values.source_assignment_id))
            .maybeSingle();
          if (sourceError || !source) {
            throw new Error("The prior assignment could not be read, so nothing was changed. Please try again.");
          }
          const problem = priorAssignmentProblem({ source, hasAutograder: values.has_autograder !== false });
          if (problem) throw new Error(problem);
        }
        const columns = assignmentColumnsToWrite(values, loadedRow as unknown as Record<string, unknown> | undefined);
        const isNoRepo = capabilities.isNoRepo;
        // Switching an assignment that HAS a handout to a no-repo mode has to clean up the handout
        // BEFORE the pointer to it is discarded.
        //
        // The coercion above sets template_repo = null and has_autograder = false in the same save,
        // and the workflow sync further down only runs `if (values.template_repo)` — so nothing ever
        // ran for the old handout. Its student repositories are deliberately retained, they still
        // contain grade.yml, and their pushes keep launching Actions runs that
        // autograder-create-submission now rejects because the flag is false: persistent failing
        // checks on repositories nobody is looking at any more.
        //
        // Order matters. The sync reads has_autograder from the database, so the flag is written
        // first, on its own, and only then can the sync take the disable path for the repo that is
        // about to be detached. If it fails, the flag is put back and the save is abandoned — that
        // is better than proceeding, since proceeding is what strands the repositories.
        // Only when this handout is NOT shared. The sync operates on the REPOSITORY: it removes
        // grade.yml and realigns every same-class assignment using that repo to match. For a shared
        // handout that means detaching assignment A would silently disable grading on assignment B,
        // which is still attached and still expects it — a far worse outcome than the stale-workflow
        // problem this cleanup exists to solve. When the handout is shared, say so and leave it
        // alone: B's own repositories still need the workflow, and A's retained repositories can be
        // cleaned up from B or by hand.
        let handoutIsShared = false;
        // Set once the pre-detach cleanup below has actually taken effect in GitHub, so the row
        // write further down knows it has something to undo if IT fails.
        let preDetachCleanupApplied = false;
        // The cleanup below is GitHub's. The form doesn't offer this switch for a Forgejo handout.
        if (isForgejo && isNoRepo && loadedRow?.template_repo) {
          throw new Error(FORGEJO_DETACH_REASON);
        }
        if (isNoRepo && loadedRow?.template_repo) {
          const { data: sharers, error: sharersError } = await supabase
            .from("assignments")
            .select("id")
            .eq("template_repo", loadedRow.template_repo)
            .neq("id", Number.parseInt(assignment_id as string))
            .limit(1);
          if (sharersError) {
            // Fail closed: without knowing whether the handout is shared, running the cleanup risks
            // disabling another assignment's autograder.
            throw new Error(
              `Could not determine whether ${loadedRow.template_repo} is shared with another assignment ` +
                `(${sharersError.message}); the repository configuration was not changed.`
            );
          }
          handoutIsShared = (sharers ?? []).length > 0;
          if (handoutIsShared) {
            toaster.create({
              title: "Handout repository is shared",
              description:
                `${loadedRow.template_repo} is also used by another assignment, so its autograder workflow was left ` +
                `in place. This assignment's existing student repositories keep their copy of grade.yml — remove it ` +
                `from them by hand if their failing checks are a problem.`,
              type: "warning"
            });
          }
        }
        if (isNoRepo && !handoutIsShared && loadedRow?.template_repo && loadedRow?.has_autograder !== false) {
          await updateAsync({
            resource: "assignments",
            id: Number.parseInt(assignment_id as string),
            values: { has_autograder: false }
          });
          try {
            const detachSync = await assignmentSyncAutograderWorkflow(
              {
                assignment_id: Number.parseInt(assignment_id as string),
                class_id: Number.parseInt(course_id as string)
              },
              supabase
            );
            // A reported queue failure BLOCKS the detach. The sync deliberately resolves
            // successfully in that case so an instructor is not stopped from toggling, but here the
            // consequence is different: proceeding writes template_repo = null, and after that the
            // retained repositories still carry a live grade.yml with no handout left to sync them
            // from — the normal way to repair it is gone. Better to fail the save while the
            // repository configuration is still intact and can be retried.
            if (detachSync?.repo_sync_queue_failed) {
              throw new Error(
                "The existing student repositories could not be queued to remove the autograder workflow, so the " +
                  "assignment was left attached to its handout. Please try again — detaching now would leave those " +
                  "repositories with a workflow and no handout to sync them from."
              );
            }
          } catch (detachError) {
            try {
              await updateAsync({
                resource: "assignments",
                id: Number.parseInt(assignment_id as string),
                values: { has_autograder: loadedRow.has_autograder }
              });
            } catch (rollbackError) {
              console.error("Failed to roll back has_autograder after a detach-sync failure", rollbackError);
            }
            throw detachError;
          }
          preDetachCleanupApplied = true;
        }
        // Enabling the autograder from THIS form skips the grader-repo setup the
        // autograder page performs, so without a configured grader repo we would
        // happily restore grade.yml to the handout and leave has_autograder true —
        // and the next Actions submission would fail with "grader config not
        // found". Refuse and point at the page that can configure it.
        //
        // Placed AFTER the mode coercions above, so it tests the value that will actually be
        // written. The shared form deliberately leaves `has_autograder` in the form state when
        // the checkbox becomes disabled ("Shown as unchecked ... WITHOUT writing the form
        // value"), so an instructor who ticks the box and then switches to PR or a no-repo mode
        // still submits `true`. Running the guard first refused that whole save — dates, title,
        // the mode change and all — over a flag those very coercions were about to clear.
        //
        // Forgejo too: its grader repo stays on GitHub (D6), so the same validation reads it.
        //
        // An assignment that had no repositories is different: this save queues the setup that
        // creates its solution repository, exactly as for a new assignment.
        const setupCreatesGraderRepo =
          !isNoRepo &&
          NO_REPO_MODES.has(savedSnapshot?.repo_mode ?? "") &&
          loadedRow?.skip_repo_setup !== true &&
          !!course?.github_org?.trim();
        if (values.has_autograder === true && loadedRow?.has_autograder === false) {
          const { data: graderRow } = await supabase
            .from("autograder")
            .select("grader_repo")
            .eq("id", Number.parseInt(assignment_id as string))
            .maybeSingle();
          if (graderRow?.grader_repo) {
            // A non-null pointer is not evidence the repository still works. It can have been
            // deleted, made inaccessible, or had its pawtograder.yml removed or broken since it was
            // set — and this form, unlike the Autograder page, never read it. Enabling on the
            // pointer alone restored grade.yml to the handout and reported success, after which
            // every student Actions run failed while loading the grader repository or its config.
            //
            // githubRepoConfigureWebhook is the same validation the Autograder page performs: it
            // reads pawtograder.yml and stores it, so a broken repository fails HERE, before the
            // handout is touched, and a valid one leaves the config refreshed.
            try {
              await githubRepoConfigureWebhook(
                {
                  assignment_id: Number.parseInt(assignment_id as string),
                  new_repo: graderRow.grader_repo,
                  watch_type: "grader_solution"
                },
                supabase
              );
            } catch (graderValidationError) {
              const detail = getUserFacingErrorMessage(graderValidationError, { role: errorRole });
              throw new Error(
                `The autograder could not be enabled: its grader repository ${graderRow.grader_repo} could not be ` +
                  `read (${detail}). Check that the repository still exists and contains a valid pawtograder.yml, ` +
                  `or set it up again on the assignment's Autograder page.`
              );
            }
          }
          if (!graderRow?.grader_repo && !setupCreatesGraderRepo) {
            throw new Error(
              "This assignment has no grader repository configured, so the autograder cannot be enabled here. " +
                "Set it up on the assignment's Autograder page first, which creates and validates the grader repo."
            );
          }
        }
        // Marker from this write's response: a separate read could capture a concurrent save's marker.
        let savedRowUpdatedAt: string | null = null;
        try {
          savedRef.current = true;
          const saveResult = await form.refineCore.onFinish(columns);
          savedRowUpdatedAt = saveResult?.data?.updated_at ?? null;
        } catch (saveError) {
          savedRef.current = false;
          // Compensate the pre-detach cleanup, which is the one step already committed to GitHub
          // by the time this row write runs. Without this the outer catch reports "Failed to
          // update the assignment" over an assignment that is STILL attached to its handout in
          // its old repository mode, but whose autograder is off, whose grade.yml has been parked
          // and whose student repositories are being stripped of the workflow — the very
          // half-detached state the cleanup's own rollback exists to prevent, reached through the
          // row write instead of the sync.
          //
          // Same order as the forward path, for the same reason: the sync reads has_autograder
          // from the database, so the flag goes back first and only then can the sync take the
          // enable path and restore grade.yml. Both are logged rather than thrown — replacing
          // `saveError` would tell the instructor why the UNDO failed instead of why the save did.
          if (preDetachCleanupApplied && loadedRow) {
            try {
              await updateAsync({
                resource: "assignments",
                id: Number.parseInt(assignment_id as string),
                values: { has_autograder: loadedRow.has_autograder }
              });
              await assignmentSyncAutograderWorkflow(
                {
                  assignment_id: Number.parseInt(assignment_id as string),
                  class_id: Number.parseInt(course_id as string)
                },
                supabase
              );
            } catch (rollbackError) {
              console.error(
                "Failed to restore the autograder workflow after the assignment row write failed; the assignment " +
                  "is still attached to its handout but its grade.yml may remain parked",
                rollbackError
              );
            }
          }
          throw saveError;
        }
        let selfReviewUpdateFailed = false;
        if (selfReviewValues && selfReviewSettingId !== undefined) {
          try {
            await updateAsync({
              resource: "assignment_self_review_settings",
              id: selfReviewSettingId,
              values: selfReviewValues
            });
          } catch (selfReviewError) {
            selfReviewUpdateFailed = true;
            toaster.error({
              title: "Error updating self review settings",
              description: getUserFacingErrorMessage(selfReviewError, { role: errorRole })
            });
          }
        }
        // Also drops the Router Cache: the edited title/due date is rendered by the server
        // components behind the assignments list and the manage-assignment header, so without
        // this a back-nav within `staleTimes.dynamic` replays the pre-edit values (#937).
        await revalidateServerCaches({ tables: ["assignments"] });
        // The assignment is already saved at this point. Re-pointing the handout repo is a follow-up
        // that reaches GitHub, so it can fail on its own (e.g. missing app credentials, a repo that
        // no longer exists, GitHub being down) long after the edit succeeded. Reporting that as
        // "Failed to update the assignment" sent instructors back to re-apply changes that had in
        // fact persisted, so it is now reported as its own warning.
        //
        // A missing repo does not throw: for watch_type "template_repo" the edge function answers
        // 200 with `{ message: "Repository not found" }`, and `invokeEdgeFunction` only throws on a
        // transport error or an `error` key. So check the returned message too.
        let webhookError: string | null = null;
        if (typeof values.template_repo === "string" && values.template_repo && !isForgejo) {
          // Both GitHub-touching calls sit in ONE rollback scope. The row is already
          // saved by this point, so anything that throws here would otherwise leave
          // has_autograder at its new value with the handout untouched — and the
          // webhook-configure step runs first, so keeping it outside the try meant a
          // transient GitHub failure there skipped the rollback entirely.
          try {
            const result = await githubRepoConfigureWebhook(
              {
                assignment_id: Number.parseInt(assignment_id as string),
                new_repo: values.template_repo,
                watch_type: "template_repo"
              },
              supabase
            );
            // Success returns nothing, so any message back is a soft failure: for
            // watch_type "template_repo" a missing repository answers 200 with
            // `{ message: "Repository not found" }` rather than throwing, and
            // invokeEdgeFunction only throws on a transport error or an `error` key. Ignoring
            // the return value let that pass silently and leave the workflow hash stale.
            //
            // RECORDED, not thrown. It does not produce the inconsistency the rollback below
            // exists to prevent — the sync still runs, and the row still matches the handout
            // it points at — and failing the whole save over it would send an instructor back
            // to re-apply edits that did persist. Reported as its own warning after the
            // success toast instead.
            if (result?.message) {
              webhookError = result.message;
            }
            // The form exposes the autograder toggle, so keep the handout's grade.yml in
            // step with it (added when enabled, removed when disabled).
            //
            // ONLY when the flag actually changed. The sync is idempotent in outcome but
            // NOT in effect: it rewrites the handout repo, re-pins latest_template_sha,
            // and realigns every in-class assignment sharing that handout. Running it on
            // every save meant an unrelated edit (a due date, say) stripped grade.yml from
            // the handout of any assignment already sitting at has_autograder=false — a
            // state reached without the instructor asking for it, since the backfill
            // migration leaves it false whenever there is no grader_repo.
            //
            // PR mode is excluded only in the ENABLE direction. Disabling must still run,
            // including when the disable is a side effect of converting push -> PR: the
            // handout doubles as the upstream students fork, so leaving grade.yml there
            // hands every fork a workflow whose runs are rejected as
            // "assignment has no autograder" — failing checks on student PRs until
            // someone removes the file by hand. (The earlier note here claimed the
            // handout's workflow was irrelevant in PR mode; it is not, for exactly that
            // reason.) The sync itself refuses to ENABLE on a PR-mode assignment.
            const autograderFlagChanged =
              loadedRow?.has_autograder !== undefined && loadedRow.has_autograder !== values.has_autograder;
            // A NEW handout also needs reconciling even when the flag did not move. On a
            // has_autograder=false assignment the freshly selected repo may carry the
            // stock grade.yml, and githubRepoConfigureWebhook skips workflow handling for
            // a disabled assignment — so student repos and handout syncs would inherit a
            // live workflow while pushes simultaneously take the direct-submission path,
            // producing rejected runs. This is a real repo change, not the unrelated edit
            // the flag-only guard exists to ignore.
            const templateRepoChanged =
              loadedRow?.template_repo !== undefined && loadedRow.template_repo !== values.template_repo;
            const needsWorkflowSync = autograderFlagChanged || templateRepoChanged;
            const isDisabling = values.has_autograder === false;
            // Reconcile a PR-mode handout that may still hold a live grade.yml.
            //
            // The 20260805170500 backfill flips existing repository-backed PR assignments to
            // has_autograder=false, but a migration cannot edit GitHub — so their handout, and
            // the student forks made from it, keep the workflow. Nothing else would ever remove
            // it: the flag no longer CHANGES on later saves, so the guard above skips the sync
            // forever, and the enable direction is refused for PR mode, so an instructor cannot
            // toggle it off and on to force the cleanup either.
            //
            // Sent as reconcile_only, because this page cannot tell whether the handout actually
            // disagrees — that answer lives in GitHub. The sync returns immediately when there is
            // nothing to park, so an assignment whose handout is already correct pays one API
            // read per save rather than a re-pin and a repository-sync queue.
            const needsPrWorkflowReconcile =
              !needsWorkflowSync &&
              values.submission_mode === "pr" &&
              values.has_autograder === false &&
              !!values.template_repo;
            if ((needsWorkflowSync && (isDisabling || values.submission_mode !== "pr")) || needsPrWorkflowReconcile) {
              const syncResult = await assignmentSyncAutograderWorkflow(
                {
                  assignment_id: Number.parseInt(assignment_id as string),
                  class_id: Number.parseInt(course_id as string),
                  reconcile_only: needsPrWorkflowReconcile
                },
                supabase
              );
              if (syncResult?.repo_sync_queue_failed) {
                // The handout is correct but existing student repositories were not queued, so they
                // still hold the previous workflow state. Silence here would leave students pushing
                // into a repo that can neither run the autograder nor take the direct-ingestion
                // path, with nothing to explain it.
                toaster.create({
                  title: "Student repositories were not synced",
                  description:
                    "The handout repository was updated, but the sync jobs for existing student " +
                    "repositories could not be queued. Sync them from the assignment's repositories " +
                    "page — until then they still have the previous autograder setup.",
                  type: "warning"
                });
              }
              const reconcileBlockedBy = syncResult?.reconcile_blocked_by ?? [];
              if (reconcileBlockedBy.length > 0) {
                // The reconcile declined to park the workflow because another in-class assignment
                // still runs it. Not a save failure — everything else was written — but the
                // instructor has to know, because the only fix is to split the handouts and
                // nothing else in the UI reports it.
                toaster.create({
                  title: "Autograder workflow left in the shared handout",
                  description:
                    `${reconcileBlockedBy.map((a) => a.title).join(", ")} still use this handout repository and its ` +
                    `autograder, so grade.yml was left in place. Students on this assignment will see a failing ` +
                    `check on their pull requests until this assignment has its own handout repository.`,
                  type: "warning"
                });
              }
              if ((syncResult?.unsynced_other_class_count ?? 0) > 0) {
                // Count only: naming assignments in another class would disclose them to an
                // instructor who is not authorized for it.
                const otherCount = syncResult!.unsynced_other_class_count!;
                toaster.create({
                  title: `${otherCount} assignment${otherCount === 1 ? "" : "s"} in another class share this handout`,
                  description:
                    "Their handout repository was updated too, but their student repositories cannot be synced from " +
                    "here — an instructor in those classes needs to sync them.",
                  type: "info"
                });
              }
              // The workflow file belongs to the shared handout repo, so sharers cannot
              // disagree and the sync brings them along. Say so — FunctionTypes.d.ts makes
              // this the caller's job, and the autograder page already does it; without it
              // an instructor silently changes assignments they never opened.
              const realigned = syncResult?.realigned_assignments ?? [];
              if (realigned.length > 0) {
                toaster.create({
                  title: `Also updated ${realigned.length} assignment${realigned.length === 1 ? "" : "s"}`,
                  description:
                    `${realigned.map((a) => a.title).join(", ")} share this handout repository, so the autograder ` +
                    `was turned ${values.has_autograder ? "on" : "off"} for ${
                      realigned.length === 1 ? "it" : "them"
                    } too.`,
                  type: "info"
                });
              }
            }
          } catch (syncError) {
            // Restore EVERY assignment field this save wrote, not a hand-picked subset.
            //
            // `onFinish(values)` above has already committed the whole form, so a save that
            // changed a due date or a title ALONGSIDE the repository configuration used to
            // leave those unrelated edits persisted while the toast said nothing had been
            // saved. Deferring the row write until after the sync is not an option — the
            // sync function reads has_autograder from the database — so the rollback has to
            // be complete instead.
            //
            // Keyed off the submitted values, so it restores exactly the columns that were
            // written and nothing else: a key absent from the loaded row (`eval_config` and
            // the other self-review fields, which live on another table) is skipped, and no
            // column is touched that this save did not already touch. `latest_template_sha`
            // is added explicitly because the sync re-pins it server-side without it ever
            // passing through the form.
            //
            // This also removes the flag clamp that used to live here. Restoring the whole
            // prior row means the mode and the flag come back TOGETHER, and that row was
            // already valid — the database trigger enforces the invariant — so there is no
            // longer a newly-saved PR mode for a restored `true` to contradict.
            const priorValues: Record<string, unknown> = {};
            if (loadedRow) {
              const before = loadedRow as unknown as Record<string, unknown>;
              for (const key of [...Object.keys(columns), "latest_template_sha"]) {
                if (key in before) priorValues[key] = before[key];
              }
            }
            let rollbackApplied = false;
            if (Object.keys(priorValues).length > 0) {
              // CONDITIONAL on the row still holding what this save wrote.
              //
              // The GitHub work above takes seconds, which is long enough for a second
              // instructor to save the same assignment. An unconditional restore of this page's
              // load-time snapshot would then erase their title, dates, repository settings or
              // latest_template_sha — undoing a save that succeeded in order to undo one that
              // failed.
              //
              // Matching on the values this save committed makes it all-or-nothing: if anything
              // has changed since, no rows match and nothing is clobbered. That is the right
              // direction to fail — the instructor sees "not saved" over a row someone else
              // owns, rather than silently losing that person's work — and it is logged so the
              // case is visible.
              //
              // Awaited, because a fire-and-forget rollback would let the error toast claim the
              // save failed while the row keeps the new values. Guarded, because an unhandled
              // rejection here would replace `syncError` and the instructor would learn why the
              // ROLLBACK failed instead of what actually went wrong.
              try {
                const writtenValues: Record<string, unknown> = {};
                for (const key of Object.keys(priorValues)) {
                  if (key in columns) writtenValues[key] = columns[key];
                }
                // Not written by this save, but it is restored, so it must still be what was loaded.
                // Otherwise the restore would put back an older handout version.
                if ("latest_template_sha" in priorValues && !("latest_template_sha" in columns)) {
                  writtenValues.latest_template_sha = priorValues.latest_template_sha;
                }
                // Built with .eq()/.is() rather than .match(). postgrest-js renders every
                // .match() entry as `col=eq.<value>`, so a null becomes the literal
                // `col=eq.null` — which PostgREST rejects outright on a numeric column
                // (22P02, HTTP 400) and matches nothing on a text one. This handler writes
                // nulls on the ORDINARY path (`source_assignment_id` for every non-fork mode,
                // `upstream_repo`/`pr_branch_convention` for every non-PR mode), so the
                // conditional rollback below never applied to anything.
                let rollbackQuery = supabase
                  .from("assignments")
                  .update(priorValues)
                  .eq("id", Number.parseInt(assignment_id as string));
                for (const [column, written] of Object.entries(writtenValues)) {
                  // `undefined` is not a value PostgREST can be asked about, and it means this save
                  // carried no opinion about the column, so it constrains nothing.
                  if (written === undefined) continue;
                  rollbackQuery = written === null ? rollbackQuery.is(column, null) : rollbackQuery.eq(column, written);
                }
                const { data: rolledBack, error: rollbackDbError } = await rollbackQuery.select("id");
                if (rollbackDbError) throw rollbackDbError;
                rollbackApplied = (rolledBack ?? []).length > 0;
                if (!rollbackApplied) {
                  console.warn(
                    "Not rolling back the assignment: it no longer holds the values this save wrote, so another " +
                      "save has superseded it."
                  );
                }
              } catch (rollbackError) {
                console.error("Failed to roll back the assignment after a sync failure", rollbackError);
              }
            }
            // autograder.workflow_sha lives on a different table and was already rewritten
            // from the NEW handout's grade.yml by githubRepoConfigureWebhook before
            // reconciliation ran. Restoring template_repo without it leaves the old handout
            // paired with the new handout's hash, and every Actions run is then rejected for
            // a workflow-sha mismatch. Re-derive it from the handout being restored rather
            // than trying to remember the old value.
            // Recomputed rather than reused: the flag of the same name is scoped to the try
            // block above. Same comparison — the handout the row was loaded with against the
            // one this save committed.
            const handoutWasReplaced =
              loadedRow?.template_repo !== undefined && loadedRow.template_repo !== values.template_repo;
            // Only when the row rollback actually took effect. Re-deriving the hash from the OLD
            // handout after the rollback lost the race would leave the assignment another
            // instructor just saved pointing at its NEWER handout while carrying this handout's
            // workflow hash — and every Actions submission is then rejected for a mismatch. The
            // restore only makes sense paired with the template_repo it restored.
            if (rollbackApplied && handoutWasReplaced && loadedRow?.template_repo) {
              try {
                await githubRepoConfigureWebhook(
                  {
                    assignment_id: Number.parseInt(assignment_id as string),
                    new_repo: loadedRow.template_repo,
                    watch_type: "template_repo"
                  },
                  supabase
                );
              } catch (hashRollbackError) {
                console.error(
                  "Failed to restore the autograder workflow hash for the previous handout",
                  hashRollbackError
                );
              }
            }
            throw syncError;
          }
        }
        // If the deadline moved later -- through the due date or through the
        // lab offset alone -- offer to re-grade late commits. This is
        // best-effort: any failure here must not fail the assignment update.
        // Runs on every path that keeps the new schedule, including a Forgejo
        // autograder sync failure that restores the old has_autograder flag.
        const followUpDeadlineChange = async (hasAutograder: boolean) => {
          const oldDue = queryData?.due_date;
          const newDue = values.due_date as string | undefined;
          const oldMinutes = queryData?.minutes_due_after_lab ?? null;
          const newMinutes = (values.minutes_due_after_lab as number | null | undefined) ?? null;
          const dueMovedLater = !!oldDue && !!newDue && new Date(newDue).getTime() > new Date(oldDue).getTime();
          const labOffsetChanged = values.minutes_due_after_lab !== undefined && newMinutes !== oldMinutes;
          // Only autograded assignments have a grading workflow to re-run, and
          // deadline-regrade reviews are instructor-only (a TA with
          // manage_assignments can edit the due date without holding instructor).
          if (isInstructor && hasAutograder && oldDue && (dueMovedLater || labOffsetChanged)) {
            // The old schedule is captured here, so a failed scan can be retried
            // from the toast even after the form reloads with the new values.
            const scanLateCommits = async () => {
              try {
                const openBefore = await fetchOpenRegradeBatch(supabase, Number.parseInt(assignment_id as string));
                const batchId = await enumerateDeadlineRegradeCandidates(supabase, {
                  assignment_id: Number.parseInt(assignment_id as string),
                  old_due_date: oldDue,
                  old_minutes_due_after_lab: oldMinutes
                });
                const rows = await fetchRegradeCandidates(supabase, batchId);
                if (rows.length > 0) {
                  setRegradePrompt({
                    batchId,
                    count: rows.length,
                    cause: "class",
                    replacesOpenReview: openBefore !== null && openBefore.id !== batchId
                  });
                }
              } catch (regradeError) {
                // Surface softly; the deadline change itself succeeded.
                toaster.create({
                  title: "Could not scan for late commits",
                  description: getUserFacingErrorMessage(regradeError, { role: errorRole }),
                  type: "warning",
                  action: { label: "Retry", onClick: () => void scanLateCommits() }
                });
              }
            };
            await scanLateCommits();
          } else if (isInstructor && oldDue && newDue && new Date(newDue).getTime() < new Date(oldDue).getTime()) {
            // The deadline was shortened: an open review was built for a longer
            // one, so close it rather than leave stale candidates on the
            // dashboard. (Promotion also re-checks each commit against the
            // current deadline.) Best-effort, like the scan above.
            try {
              const openBatch = await fetchOpenRegradeBatch(supabase, Number.parseInt(assignment_id as string));
              if (openBatch) {
                await dismissDeadlineRegradeBatch(supabase, openBatch.id);
              }
            } catch (dismissError) {
              toaster.create({
                title: "Could not close the open late-commit review",
                description: getUserFacingErrorMessage(dismissError, { role: errorRole }),
                type: "warning"
              });
            }
          }
        };
        let effectiveHasAutograder = (values.has_autograder ?? queryData?.has_autograder) !== false;
        if (
          values.template_repo &&
          isForgejo &&
          typeof values.has_autograder === "boolean" &&
          loadedRow?.has_autograder !== undefined &&
          loadedRow.has_autograder !== values.has_autograder
        ) {
          const syncTarget = {
            assignmentId: Number.parseInt(assignment_id as string),
            classId: Number.parseInt(course_id as string),
            supabase
          };
          let forgejoSyncResult: Awaited<ReturnType<typeof assignmentSyncAutograderWorkflow>>;
          // Valid only while nothing writes the row between onFinish and this sync (webhook reconfigure is GitHub-only).
          const rowUpdatedAt = savedRowUpdatedAt;
          try {
            forgejoSyncResult = await assignmentSyncAutograderWorkflow(
              { assignment_id: syncTarget.assignmentId, class_id: syncTarget.classId },
              supabase
            );
          } catch (syncError) {
            // A thrown sync left the handout unchanged (post-commit failures return forgejo_workflow_record_failed).
            let rollbackError: { message: string } | null = null;
            let rollbackSkipped: AutograderRollbackSkipReason | null = null;
            if (rowUpdatedAt !== null) {
              const { rolledBack, error } = await restoreAutograderFlag(supabase, {
                assignmentId: syncTarget.assignmentId,
                restoreHasAutograder: loadedRow.has_autograder,
                expectHasAutograder: values.has_autograder,
                expectRowUpdatedAt: rowUpdatedAt
              });
              rollbackError = error;
              if (!rolledBack && !rollbackError) {
                rollbackSkipped = "superseded";
                console.warn(
                  "Not rolling back has_autograder: the assignment changed since this save, so another " +
                    "save has superseded it."
                );
              }
            } else {
              rollbackSkipped = "marker-unavailable";
              console.warn(
                "Not rolling back has_autograder: this save's updated_at marker is unknown, so it " +
                  "can't be proven safe to restore."
              );
            }
            if (rollbackError) console.error("Failed to roll back has_autograder after a sync failure", rollbackError);
            const detail = getUserFacingErrorMessage(syncError, { role: errorRole });
            if (rollbackError) {
              toastAutograderSyncFailed(detail, syncTarget);
            } else if (rollbackSkipped) {
              toastAutograderRollbackUnconfirmed(
                {
                  detail,
                  requestedHasAutograder: values.has_autograder,
                  reason: rollbackSkipped,
                  otherChanges: "Your other changes were saved."
                },
                syncTarget
              );
            } else {
              toaster.create({
                title: "Autograder setting not changed",
                description: `Your other changes were saved, but the autograder was not turned ${
                  values.has_autograder ? "on" : "off"
                }: ${detail}`,
                type: "error"
              });
            }
            // The new schedule was saved whatever happened to the flag, so the
            // late-commit scan still applies, judged on the flag as stored now.
            const { data: storedFlag } = await supabase
              .from("assignments")
              .select("has_autograder")
              .eq("id", syncTarget.assignmentId)
              .maybeSingle();
            await followUpDeadlineChange(storedFlag?.has_autograder === true);
            return;
          }
          if (forgejoSyncResult?.forgejo_workflow_record_failed) {
            toastAutograderNotRecorded(forgejoSyncResult.forgejo_workflow_record_failed, syncTarget);
          }
          if (forgejoSyncResult?.forgejo_superseded) {
            toaster.create({
              title: `Autograder left ${forgejoSyncResult.has_autograder ? "on" : "off"}`,
              description:
                "Another save turned the autograder " +
                `${forgejoSyncResult.has_autograder ? "on" : "off"} while this one was being applied, so that setting was kept.`,
              type: "info"
            });
          }
          if (forgejoSyncResult?.has_autograder !== undefined) {
            effectiveHasAutograder = forgejoSyncResult.has_autograder;
          }
          toastForgejoRepositoriesUnchanged(
            forgejoSyncResult?.forgejo_existing_repositories_unchanged,
            forgejoSyncResult?.has_autograder ?? values.has_autograder
          );
        }
        // Offered next to the kind (#1282). The database only removes repositories that failed because
        // there was nothing to create them from.
        if (
          clearUnfinished &&
          offersClearing &&
          isNoRepo &&
          savedSnapshot?.repo_mode &&
          !NO_REPO_MODES.has(savedSnapshot.repo_mode)
        ) {
          const { data: removed, error: cleanupError } = await supabase.rpc("cleanup_unprovisioned_repositories", {
            p_assignment_id: parsedAssignmentId
          });
          if (cleanupError) {
            toaster.create({
              title: "Repository records were not cleared",
              description: `Your changes were saved. ${getUserFacingErrorMessage(cleanupError, { role: errorRole })}`,
              type: "warning"
            });
          } else if (removed) {
            toaster.create({
              title: `Cleared ${removed} ${removed === 1 ? "repository" : "repositories"} that failed to be created`,
              description: "They never existed, so no student work was affected.",
              type: "info"
            });
          }
        }
        refreshHealth();
        if (!selfReviewUpdateFailed) {
          toaster.create({
            title: "Assignment Updated",
            description: "The assignment has been successfully updated.",
            type: "success"
          });
        }
        if (webhookError) {
          toaster.create({
            title: "Could not re-point the handout repository",
            description: `Your changes were saved, but the autograder workflow hash for ${values.template_repo} was not updated, so student submissions may be rejected with a workflow sha mismatch. Save this assignment again to retry: ${webhookError}`,
            type: "warning"
          });
        }

        await followUpDeadlineChange(effectiveHasAutograder);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "An unknown error occurred.";
        toaster.create({
          title: "Update Error",
          description: `Failed to update the assignment: ${errorMessage}`,
          type: "error"
        });
      }
    },
    [
      form.refineCore,
      setValue,
      assignment_id,
      parsedAssignmentId,
      course_id,
      selfReviewSettingId,
      selfReviewSettingLoaded,
      submissionLockState,
      clearUnfinished,
      offersClearing,
      handoutSetupState,
      updateAsync,
      queryData,
      refineCore.queryResult?.data?.data,
      isInstructor,
      revalidateServerCaches,
      course?.github_org,
      refreshHealth,
      errorRole
    ]
  );

  if (form.refineCore.query?.error) {
    return <div>Error: {form.refineCore.query.error.message}</div>;
  }
  if (!queryData) {
    // The form decides between "new" and "edit" from this row, so don't show it half-loaded.
    return (
      <Box>
        <Heading size="md">Edit Assignment</Heading>
        <Skeleton height="96" mt={4} aria-label="Loading assignment" />
      </Box>
    );
  }
  const chosenRepoMode = form.watch("repo_mode") as string | undefined;
  const stopsCreatingRepositories =
    (queryData.assignment_type ?? "code") === "code" &&
    !NO_REPO_MODES.has(queryData.repo_mode ?? "") &&
    NO_REPO_MODES.has(chosenRepoMode ?? "");
  return (
    <Box>
      <Heading size="md" mb={4}>
        Edit Assignment
      </Heading>
      <AssignmentForm
        form={form}
        onSubmit={onFinish}
        hasSubmissions={submissionLockState.hasSubmissions}
        submissionLockStatus={submissionLockState.status}
        selfReviewReady={selfReviewSettingId === undefined || selfReviewSettingLoaded}
        handoutSetupState={handoutSetupState}
        onRetrySelfReview={
          selfReviewSettingFailed && !selfReviewSettingLoaded ? () => void refetchSelfReviewSetting() : undefined
        }
        kindNote={
          stopsCreatingRepositories &&
          offersClearing && (
            <Field
              mt={4}
              helperText="Only removes records of repositories that failed because there was nothing to copy. Repositories that exist, and any still being created, are kept."
            >
              <Checkbox checked={clearUnfinished} onCheckedChange={(e) => setClearUnfinished(!!e.checked)}>
                Clear repositories that could never be created
              </Checkbox>
            </Field>
          )
        }
        banner={
          lacksRepoSource(queryData) && (
            <MissingRepoSourceBanner
              assignment={queryData}
              health={health}
              switchPending={stopsCreatingRepositories}
              canSwitch={submissionLockState.status === "loaded" && !submissionLockState.hasSubmissions}
              onSwitchToNothing={() => {
                setValue("repo_mode", "no_submission", { shouldDirty: true });
                setValue("submission_mode", "push", { shouldDirty: true });
              }}
            />
          )
        }
        status={
          <AssignmentStatusSummary
            assignment={queryData}
            health={health}
            timeZone={course?.time_zone || "America/New_York"}
          />
        }
      />

      <LateCommitRegradePrompt
        prompt={regradePrompt}
        onClose={() => setRegradePrompt(null)}
        courseId={course_id as string}
        assignmentId={assignment_id as string}
      />
    </Box>
  );
}
