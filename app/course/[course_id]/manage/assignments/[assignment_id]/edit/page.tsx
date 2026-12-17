"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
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
import { FORGEJO_DETACH_REASON } from "@/lib/gitProviderOptions";
import { useRevalidateServerCaches } from "@/hooks/useRevalidateServerCaches";
import { createClient } from "@/utils/supabase/client";
import { AssignmentGradingReminderContacts, SelfReviewSettings } from "@/utils/supabase/DatabaseTypes";
import { Box, Heading, HStack, Text } from "@chakra-ui/react";
import { useList, useOne, useUpdate } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { FieldValues } from "react-hook-form";
import AssignmentForm, { AssignmentFormValues, normalizeCcEmails, normalizeProfileIdSubset } from "../../new/form";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

export default function EditAssignment() {
  const errorRole = useStaffErrorRole();
  const { course_id, assignment_id } = useParams();
  const form = useForm<AssignmentFormValues>({
    refineCoreProps: { resource: "assignments", action: "edit", id: Number.parseInt(assignment_id as string) }
  });
  const { reset, setValue, getValues, getFieldState, watch, refineCore } = form;
  const queryData = refineCore.query?.data?.data;
  const { mutateAsync: updateAsync } = useUpdate();
  const parsedAssignmentId = Number.parseInt(assignment_id as string);
  const contactsSeededForIdRef = useRef<number | null>(null);
  const isSeedingContactsRef = useRef(false);
  // Tracks user-typed AND profile-applied (setValue) changes to each contact field so
  // a delayed or retried first contact read never overwrites replacement addresses.
  const userModifiedContactsRef = useRef<{ replyTo: boolean; ccEmails: boolean }>({
    replyTo: false,
    ccEmails: false
  });

  useEffect(() => {
    contactsSeededForIdRef.current = null;
    userModifiedContactsRef.current = { replyTo: false, ccEmails: false };
  }, [parsedAssignmentId]);

  useEffect(() => {
    const subscription = watch((_, { name }) => {
      if (isSeedingContactsRef.current) return;
      if (name === "late_grading_reply_to") {
        userModifiedContactsRef.current.replyTo = true;
      } else if (name === "late_grading_cc_emails") {
        userModifiedContactsRef.current.ccEmails = true;
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  useEffect(() => {
    if (queryData) {
      const values = queryData as AssignmentFormValues;
      const preserveSeededContacts = contactsSeededForIdRef.current === parsedAssignmentId;
      const preserveReplyTo =
        preserveSeededContacts ||
        userModifiedContactsRef.current.replyTo ||
        getFieldState("late_grading_reply_to").isDirty;
      const preserveCcEmails =
        preserveSeededContacts ||
        userModifiedContactsRef.current.ccEmails ||
        getFieldState("late_grading_cc_emails").isDirty;
      reset({
        ...values,
        grading_default_profile_id: values.grading_default_profile_id ?? null,
        auto_assign_at_deadline: values.auto_assign_at_deadline ?? false,
        auto_assign_assignee_pool: values.auto_assign_assignee_pool ?? "graders",
        auto_assign_review_due_hours: values.auto_assign_review_due_hours ?? 72,
        auto_assign_grader_subset_private_profile_ids: normalizeProfileIdSubset(
          values.auto_assign_grader_subset_private_profile_ids
        ),
        late_grading_reminders_enabled: values.late_grading_reminders_enabled ?? false,
        late_grading_reminder_interval_hours: values.late_grading_reminder_interval_hours ?? 12,
        late_grading_reply_to: preserveReplyTo ? (getValues("late_grading_reply_to") ?? null) : null,
        late_grading_cc_emails: preserveCcEmails
          ? normalizeCcEmails(getValues("late_grading_cc_emails"))
          : { emails: [] }
      });
    }
  }, [queryData, reset, getValues, getFieldState, parsedAssignmentId]);

  const {
    data: reminderContactsData,
    isSuccess: reminderContactsSuccess,
    isError: reminderContactsError,
    error: reminderContactsLoadError,
    refetch: refetchReminderContacts
  } = useList<AssignmentGradingReminderContacts>({
    resource: "assignment_grading_reminder_contacts",
    filters: [{ field: "assignment_id", operator: "eq", value: parsedAssignmentId }],
    pagination: { pageSize: 1 },
    queryOptions: { enabled: Number.isFinite(parsedAssignmentId) }
  });
  const reminderContactsLoaded = reminderContactsSuccess && !reminderContactsError;
  const reminderContact = reminderContactsData?.data?.[0];
  useEffect(() => {
    if (queryData && reminderContactsLoaded && contactsSeededForIdRef.current !== parsedAssignmentId) {
      const replyToUntouched =
        !userModifiedContactsRef.current.replyTo && !getFieldState("late_grading_reply_to").isDirty;
      const ccEmailsUntouched =
        !userModifiedContactsRef.current.ccEmails && !getFieldState("late_grading_cc_emails").isDirty;
      isSeedingContactsRef.current = true;
      try {
        if (replyToUntouched) {
          setValue("late_grading_reply_to", reminderContact?.late_grading_reply_to ?? null);
        }
        if (ccEmailsUntouched) {
          setValue("late_grading_cc_emails", normalizeCcEmails(reminderContact?.late_grading_cc_emails));
        }
      } finally {
        isSeedingContactsRef.current = false;
      }
      contactsSeededForIdRef.current = parsedAssignmentId;
    }
  }, [
    queryData,
    parsedAssignmentId,
    reminderContactsLoaded,
    reminderContact?.late_grading_reply_to,
    reminderContact?.late_grading_cc_emails,
    setValue,
    getFieldState
  ]);

  const selfReviewSettingId = queryData?.self_review_setting_id;
  const { data: selfReviewSetting, isFetched: selfReviewSettingFetched } = useOne<SelfReviewSettings>({
    resource: "assignment_self_review_settings",
    id: selfReviewSettingId,
    queryOptions: { enabled: selfReviewSettingId !== undefined }
  });
  useEffect(() => {
    // Wait for the settings query to settle before seeding these fields: the
    // form renders while it is still in flight, and writing the "no settings"
    // fallbacks (base_only, null offsets, cleared release time) in the meantime
    // would silently disable an assignment's self review if the user saved
    // before the real values arrived.
    if (queryData && selfReviewSettingFetched) {
      form.setValue("eval_config", selfReviewSetting?.data?.enabled ? "use_eval" : "base_only");
      form.setValue("deadline_offset", selfReviewSetting?.data?.deadline_offset);
      form.setValue("allow_early", selfReviewSetting?.data?.allow_early);
      form.setValue("self_review_release_at", selfReviewSetting?.data?.release_at ?? null);
    }
  }, [
    queryData,
    form,
    selfReviewSettingFetched,
    selfReviewSetting?.data?.allow_early,
    selfReviewSetting?.data?.deadline_offset,
    selfReviewSetting?.data?.enabled,
    selfReviewSetting?.data?.release_at
  ]);

  const revalidateServerCaches = useRevalidateServerCaches(Number.parseInt(course_id as string, 10));

  const onFinish = useCallback(
    async (values: FieldValues) => {
      try {
        const supabase = createClient();
        // Capture self-review values before stripping them from the assignment payload,
        // then write them only after the assignment update itself succeeds so a refused
        // assignment edit never fires a second error toast or partially mutates settings.
        const selfReviewValues =
          values && selfReviewSettingId !== undefined
            ? (() => {
                const isEnabled = values.eval_config == "use_eval";
                return {
                  enabled: isEnabled,
                  deadline_offset: isEnabled ? values.deadline_offset : null,
                  allow_early: isEnabled ? values.allow_early : null,
                  release_at: isEnabled ? values.self_review_release_at || null : null,
                  class_id: course_id
                };
              })()
            : null;
        values.eval_config = undefined;
        values.allow_early = undefined;
        values.deadline_offset = undefined;
        const remindersEnabled = values.late_grading_reminders_enabled === true;
        const reminderInterval = values.late_grading_reminder_interval_hours;
        const reminderIntervalValue = remindersEnabled
          ? typeof reminderInterval === "number" && Number.isFinite(reminderInterval)
            ? reminderInterval
            : 12
          : null;
        const replyTrimmed =
          typeof values.late_grading_reply_to === "string" ? values.late_grading_reply_to.trim() : "";
        const reminderReplyTo = replyTrimmed.length > 0 ? replyTrimmed : null;
        const reminderCcEmails = normalizeCcEmails(values.late_grading_cc_emails);
        const shouldWriteContacts =
          reminderContactsLoaded || reminderReplyTo !== null || reminderCcEmails.emails.length > 0;
        // Persist reminder settings and staff-only contacts atomically via
        // save_assignment_grading_reminders below so cron cannot observe reminders
        // enabled with stale contact addresses.
        values.late_grading_reminders_enabled = undefined;
        values.late_grading_reminder_interval_hours = undefined;
        values.late_grading_reply_to = undefined;
        values.late_grading_cc_emails = undefined;

        values.auto_assign_grader_subset_private_profile_ids =
          values.auto_assign_assignee_pool === "graders"
            ? normalizeProfileIdSubset(values.auto_assign_grader_subset_private_profile_ids)
            : [];

        values.self_review_release_at = undefined;
        // Coerce repo-config fields to satisfy the assignments_no_protection_when_no_repo
        // and assignments_source_assignment_iff_fork constraints when the user flips
        // between modes. The form only DISABLES the branch-protection inputs for
        // no-repo modes, it doesn't reset their stored values — so without this
        // the constraint will reject the update.
        // Non-code assessments are pinned to individual submissions, mirroring the create page.
        // Only the create page had this coercion, and the shared form merely DISABLES the
        // assignment-type selector when editing -- it still renders the group-configuration
        // controls. So an existing quiz/exam/survey could be switched to groups here, and once
        // students joined a group every assessment submission path (quiz_submit,
        // exam_create_submission, the survey trigger) still inserts assignment_group_id NULL,
        // which submissions_insert_hook_optimized rejects: submission, finalization and survey
        // credit would all fail for exactly the students in groups.
        const editedType = (values.assignment_type ?? refineCore.queryResult?.data?.data?.assignment_type) as
          | string
          | undefined;
        if ((editedType ?? "code") !== "code") {
          values.group_config = "individual";
          values.min_group_size = null;
          values.max_group_size = null;
          values.allow_student_formed_groups = false;
          values.group_formation_deadline = null;
        }
        const isNoRepo = values.repo_mode === "none" || values.repo_mode === "no_submission";
        if (isNoRepo) {
          values.protect_block_force_push = false;
          values.protect_require_pull_request = false;
          values.protect_required_reviewers = 0;
          values.template_repo = null;
          // The autograder is a GitHub Actions workflow in the student repo, so it
          // cannot exist without one. Mirrors the create-page coercion.
          values.has_autograder = false;
        }
        if (values.repo_mode !== "fork_from_prior_assignment") {
          values.source_assignment_id = null;
        }
        // Every GitHub edge function below (handout webhook, workflow sync, grader validation)
        // rejects Forgejo assignments, so a Forgejo save skips them (#1091).
        const isForgejo = (values.git_provider ?? queryData?.git_provider) === "forgejo";
        // Moving to Forgejo (#1091) writes the settings the form shows off and disabled for it. An
        // assignment already saved on Forgejo keeps its stored values. The host can only change
        // while no repositories exist, so no GitHub cleanup is needed here.
        if (values.git_provider === "forgejo" && queryData?.git_provider !== "forgejo") {
          values.protect_block_force_push = false;
          values.protect_require_pull_request = false;
          values.protect_required_reviewers = 0;
          values.enable_repo_analytics = false;
        }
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
        if (isForgejo && isNoRepo && queryData?.template_repo) {
          throw new Error(FORGEJO_DETACH_REASON);
        }
        if (isNoRepo && queryData?.template_repo) {
          const { data: sharers, error: sharersError } = await supabase
            .from("assignments")
            .select("id")
            .eq("template_repo", queryData.template_repo)
            .neq("id", Number.parseInt(assignment_id as string))
            .limit(1);
          if (sharersError) {
            // Fail closed: without knowing whether the handout is shared, running the cleanup risks
            // disabling another assignment's autograder.
            throw new Error(
              `Could not determine whether ${queryData.template_repo} is shared with another assignment ` +
                `(${sharersError.message}); the repository configuration was not changed.`
            );
          }
          handoutIsShared = (sharers ?? []).length > 0;
          if (handoutIsShared) {
            toaster.create({
              title: "Handout repository is shared",
              description:
                `${queryData.template_repo} is also used by another assignment, so its autograder workflow was left ` +
                `in place. This assignment's existing student repositories keep their copy of grade.yml — remove it ` +
                `from them by hand if their failing checks are a problem.`,
              type: "warning"
            });
          }
        }
        if (isNoRepo && !handoutIsShared && queryData?.template_repo && queryData?.has_autograder !== false) {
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
                values: { has_autograder: queryData.has_autograder }
              });
            } catch (rollbackError) {
              console.error("Failed to roll back has_autograder after a detach-sync failure", rollbackError);
            }
            throw detachError;
          }
          preDetachCleanupApplied = true;
        }
        // Submission-mode / upstream coupling (Option A): for PR mode the
        // upstream repo IS the handout (template_repo), so keep them equal.
        // When not PR, clear PR/upstream config so toggling back to push doesn't
        // leave stale upstream values behind.
        if (values.submission_mode === "pr") {
          // PR submissions are ingested by the PR webhook and never produce
          // grader_results, so the autograder flag must be false here — mirrors the
          // create page and the backfill migration, both of which exclude PR mode.
          values.has_autograder = false;
          values.upstream_repo = values.template_repo ?? null;
          // "branch_convention" identification is only meaningful with a non-empty regex; if it's
          // blank, fall back to "base_branch" so we never persist an inconsistent PR config
          // (branch_convention with no rule to match the submission PR).
          const convention = (values.pr_branch_convention ?? "").trim();
          values.pr_branch_convention = convention || null;
          if (values.pr_identification === "branch_convention" && !convention) {
            values.pr_identification = "base_branch";
          }
        } else {
          values.upstream_repo = null;
          values.pr_branch_convention = null;
          values.require_pr_open = false;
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
        if (values.has_autograder === true && queryData?.has_autograder === false) {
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
          if (!graderRow?.grader_repo) {
            throw new Error(
              "This assignment has no grader repository configured, so the autograder cannot be enabled here. " +
                "Set it up on the assignment's Autograder page first, which creates and validates the grader repo."
            );
          }
        }
        // Marker from this write's response: a separate read could capture a concurrent save's marker.
        let savedRowUpdatedAt: string | null = null;
        try {
          const saveResult = await form.refineCore.onFinish(values);
          savedRowUpdatedAt = saveResult?.data?.updated_at ?? null;
        } catch (saveError) {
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
          if (preDetachCleanupApplied && queryData) {
            try {
              await updateAsync({
                resource: "assignments",
                id: Number.parseInt(assignment_id as string),
                values: { has_autograder: queryData.has_autograder }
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
        // Save late grading reminder settings + staff-only contacts in one database
        // transaction. Report failures separately so a contact/reminder write error
        // never skips required GitHub/Forgejo workflow synchronization below.
        let reminderSaveError: string | null = null;
        try {
          const { data: remindersUpdatedAt, error: remindersError } = await supabase.rpc(
            "save_assignment_grading_reminders",
            {
              p_assignment_id: parsedAssignmentId,
              p_late_grading_reminders_enabled: remindersEnabled,
              p_late_grading_reminder_interval_hours: reminderIntervalValue,
              p_update_contacts: shouldWriteContacts,
              p_late_grading_reply_to: reminderReplyTo,
              p_late_grading_cc_emails: reminderCcEmails
            }
          );
          if (remindersError) {
            reminderSaveError = getUserFacingErrorMessage(remindersError, { role: errorRole });
          } else {
            // The RPC updated public.assignments (advancing updated_at), so refresh the
            // rollback marker used by Forgejo's restoreAutograderFlag concurrency guard.
            if (typeof remindersUpdatedAt === "string" && remindersUpdatedAt.length > 0) {
              savedRowUpdatedAt = remindersUpdatedAt;
            }
            if (shouldWriteContacts) {
              contactsSeededForIdRef.current = parsedAssignmentId;
              await refetchReminderContacts();
            }
            // Reload the assignment detail after the reminder RPC commits so Refine's
            // earlier invalidation read cannot revert the form's reminder fields to stale values.
            await form.refineCore.query?.refetch?.();
            userModifiedContactsRef.current = { replyTo: false, ccEmails: false };
          }
        } catch (err) {
          reminderSaveError = getUserFacingErrorMessage(err, { role: errorRole });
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
        if (values.template_repo && !isForgejo) {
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
              queryData?.has_autograder !== undefined && queryData.has_autograder !== values.has_autograder;
            // A NEW handout also needs reconciling even when the flag did not move. On a
            // has_autograder=false assignment the freshly selected repo may carry the
            // stock grade.yml, and githubRepoConfigureWebhook skips workflow handling for
            // a disabled assignment — so student repos and handout syncs would inherit a
            // live workflow while pushes simultaneously take the direct-submission path,
            // producing rejected runs. This is a real repo change, not the unrelated edit
            // the flag-only guard exists to ignore.
            const templateRepoChanged =
              queryData?.template_repo !== undefined && queryData.template_repo !== values.template_repo;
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
            if (queryData) {
              const loadedRow = queryData as unknown as Record<string, unknown>;
              for (const key of [...Object.keys(values), "latest_template_sha"]) {
                if (key in loadedRow) priorValues[key] = loadedRow[key];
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
                  if (key in values) writtenValues[key] = (values as Record<string, unknown>)[key];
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
              queryData?.template_repo !== undefined && queryData.template_repo !== values.template_repo;
            // Only when the row rollback actually took effect. Re-deriving the hash from the OLD
            // handout after the rollback lost the race would leave the assignment another
            // instructor just saved pointing at its NEWER handout while carrying this handout's
            // workflow hash — and every Actions submission is then rejected for a mismatch. The
            // restore only makes sense paired with the template_repo it restored.
            if (rollbackApplied && handoutWasReplaced && queryData?.template_repo) {
              try {
                await githubRepoConfigureWebhook(
                  {
                    assignment_id: Number.parseInt(assignment_id as string),
                    new_repo: queryData.template_repo,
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
        if (
          values.template_repo &&
          isForgejo &&
          typeof values.has_autograder === "boolean" &&
          queryData?.has_autograder !== undefined &&
          queryData.has_autograder !== values.has_autograder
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
                restoreHasAutograder: queryData.has_autograder,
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
          toastForgejoRepositoriesUnchanged(
            forgejoSyncResult?.forgejo_existing_repositories_unchanged,
            forgejoSyncResult?.has_autograder ?? values.has_autograder
          );
        }
        if (reminderSaveError) {
          toaster.create({
            title: "Reminder settings not saved",
            description: `Your other assignment changes were saved, but late grading reminder settings and contact addresses were not updated: ${reminderSaveError}`,
            type: "error"
          });
        } else if (!selfReviewUpdateFailed) {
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
      assignment_id,
      parsedAssignmentId,
      course_id,
      selfReviewSettingId,
      reminderContactsLoaded,
      refetchReminderContacts,
      updateAsync,
      queryData?.has_autograder,
      queryData?.git_provider,
      revalidateServerCaches,
      errorRole
    ]
  );

  if (form.refineCore.query?.error) {
    return <div>Error: {form.refineCore.query.error.message}</div>;
  }
  return (
    <Box>
      <Heading size="md">Edit Assignment</Heading>
      {reminderContactsError && (
        <Alert status="warning" title="Could not load reminder contact settings" my={3}>
          <HStack justify="space-between" align="center" flexWrap="wrap" gap={2}>
            <Text fontSize="sm">
              Existing reply-to and CC addresses could not be loaded (
              {getUserFacingErrorMessage(reminderContactsLoadError, { role: errorRole })}). Saving will preserve any
              existing contacts unless you enter new ones or reload.
            </Text>
            <Button size="xs" variant="outline" onClick={() => void refetchReminderContacts()}>
              Retry
            </Button>
          </HStack>
        </Alert>
      )}
      <AssignmentForm form={form} onSubmit={onFinish} />
    </Box>
  );
}
