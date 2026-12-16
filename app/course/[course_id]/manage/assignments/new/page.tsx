"use client";
import { toaster } from "@/components/ui/toaster";
import { useCourse } from "@/hooks/useCourseController";
import { assignmentCreateHandoutRepo, assignmentCreateSolutionRepo } from "@/lib/edgeFunctions";
import { cloudWorkspacesEnabled, defaultGitProviderForCourse } from "@/lib/gitProviderOptions";
import { useRevalidateServerCaches } from "@/hooks/useRevalidateServerCaches";
import { createClient } from "@/utils/supabase/client";
import { CourseWithFeatures } from "@/utils/supabase/DatabaseTypes";
import { useCreate } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import { useParams } from "next/navigation";
import { useCallback } from "react";
import type { FieldValues } from "react-hook-form";
import CreateAssignment, { AssignmentFormValues, normalizeCcEmails, normalizeProfileIdSubset } from "./form";
import { useSelectedGitProvider, useSyncCourseDefaultGitProvider } from "./repositoryHostPicker";
import { Box, Heading, Text } from "@chakra-ui/react";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

export default function NewAssignmentPage() {
  const errorRole = useStaffErrorRole();
  const { course_id } = useParams();
  const course = useCourse() as CourseWithFeatures;
  const cloudWorkspacesOn = cloudWorkspacesEnabled(course?.features);
  const courseDefaultProvider = defaultGitProviderForCourse(course);
  const form = useForm<AssignmentFormValues>({
    refineCoreProps: { resource: "assignments", action: "create" },
    defaultValues: {
      allow_not_graded_submissions: true,
      permit_empty_submissions: false,
      require_tokens_before_due_date: true,
      grading_default_profile_id: null,
      auto_assign_at_deadline: false,
      auto_assign_assignee_pool: "graders",
      auto_assign_review_due_hours: 72,
      auto_assign_grader_subset_private_profile_ids: [],
      late_grading_reminders_enabled: false,
      late_grading_reminder_interval_hours: 12,
      late_grading_reply_to: null,
      late_grading_cc_emails: { emails: [] },
      // Default the group-formation method so the Groups subform's <select>
      // reflects a real selection instead of an empty (apparently unselected)
      // value. `false` = instructor-formed groups, matching how the rest of the
      // app treats an unset value (`allow_student_formed_groups !== true`).
      allow_student_formed_groups: false,
      repo_mode: "template_only_staff",
      git_provider: courseDefaultProvider,
      has_autograder: true,
      protect_block_force_push: true,
      protect_require_pull_request: false,
      protect_required_reviewers: 0
    }
  });
  useSyncCourseDefaultGitProvider(form, courseDefaultProvider);
  const revalidateServerCaches = useRevalidateServerCaches(Number.parseInt(course_id as string, 10));
  const { getValues } = form;

  const { mutateAsync } = useCreate();
  // `values` arrives from the shared form's `onSubmitWrapper`, which has already run every
  // datetime-local field through `appendTimezoneOffset(..., course time zone)`. Read the dates
  // from here rather than re-deriving them from `getValues()`: a naive "2026-09-01T09:00" has no
  // offset, so `new Date`/`TZDate` string parsing anchors it to the *browser's* zone and shifts
  // the wall clock whenever the instructor is not sitting in the course time zone (#890).
  const onSubmit = useCallback(
    async (values: FieldValues) => {
      async function create() {
        // 'code' = the GitHub/autograder flow. quiz/exam/survey have no git repository at
        // all, so they are pinned to repo_mode 'none' rather than left at the form's
        // default: the AFTER INSERT trigger on `assignments` enqueues student repo
        // creation straight from repo_mode, so a quiz saved as 'template_only_staff'
        // would get repos from the database no matter what this handler skips.
        const assignmentType = ((getValues("assignment_type") as string) || "code") as
          | "code"
          | "quiz"
          | "exam"
          | "survey";
        const isCode = assignmentType === "code";
        const repoMode = isCode ? getValues("repo_mode") || "template_only_staff" : "none";
        const isNoRepo = repoMode === "none" || repoMode === "no_submission";
        const isPr = isCode && getValues("submission_mode") === "pr";
        // The Repository host picker only sets this in a course with Cloud workspaces on. Without
        // it the insert leaves git_provider to its database default, as before #1091.
        const isForgejo = isCode && cloudWorkspacesOn && getValues("git_provider") === "forgejo";
        const willCreateRepos = !isNoRepo;
        const createsGraderRepo = !isForgejo || !!course?.github_org;

        // Validate the fork/source autograder agreement BEFORE inserting anything.
        // assignment-create-handout-repo rejects this mismatch, but by then the
        // assignment and its self-review settings already exist and nothing deletes
        // them — the instructor is left with a partial assignment that has no handout.
        // The form warns about this inline; this is the enforcement.
        if (repoMode === "fork_from_prior_assignment") {
          const sourceId = getValues("source_assignment_id");
          if (sourceId) {
            const supabase = createClient();
            const { data: source, error: sourceError } = await supabase
              .from("assignments")
              .select("title, has_autograder")
              .eq("id", Number(sourceId))
              .maybeSingle();
            // Fail CLOSED on a failed or empty lookup. Ignoring the error left `source`
            // null, the guard passed, and creation proceeded into exactly the partial
            // assignment this check exists to prevent.
            if (sourceError || !source) {
              toaster.error({
                title: "Could not read the source assignment",
                description:
                  `This assignment forks from another assignment, but that assignment could not be read` +
                  `${sourceError ? `: ${sourceError.message}` : " (not found, or not visible to you)"}. ` +
                  `Nothing was created — please re-select the source assignment and try again.`
              });
              return;
            }
            const wantsAutograder = !isNoRepo && !isPr && getValues("has_autograder") !== false;
            if ((source.has_autograder !== false) !== wantsAutograder) {
              // Say WHY when the mode, not the checkbox, forces the mismatch. PR mode and
              // the no-repo modes pin wantsAutograder to false, so against an autograded
              // source neither checkbox state satisfies this test — telling the instructor
              // to "make them match" would send them round a loop with no way out.
              const modeForcesOff = isNoRepo || isPr;
              toaster.error({
                title: "Autograder setting must match the source assignment",
                description:
                  `This assignment forks from "${source.title}", so both share that assignment's handout ` +
                  `repository and must have the same autograder setting. "${source.title}" has the autograder ` +
                  `${source.has_autograder === false ? "disabled" : "enabled"}. ` +
                  (modeForcesOff && source.has_autograder !== false
                    ? isPr
                      ? `This assignment submits by pull request, and those submissions are graded without GitHub Actions, ` +
                        `so it cannot have an autograder. Choose a source assignment with the autograder disabled, or a ` +
                        `repository configuration that gives this assignment its own handout. `
                      : `This assignment has no student repository, so it cannot have an autograder. Choose a source ` +
                        `assignment with the autograder disabled, or a repository configuration that creates repos. `
                    : "") +
                  `Nothing was created.`
              });
              return;
            }
          }
        }

        // Show loading toast before starting the process
        const loadingToast = toaster.create({
          title: "Creating Assignment",
          description: willCreateRepos
            ? isForgejo
              ? createsGraderRepo
                ? "Creating the handout repository on Forgejo and the grader repository on GitHub... This may take a few moments."
                : "Creating the handout repository on Forgejo... This may take a few moments."
              : "Creating GitHub repositories for handout and grader... This may take a few moments."
            : "Setting up assignment...",
          type: "loading"
        });

        // Update the message after 5 seconds
        const messageUpdateTimer = setTimeout(() => {
          if (loadingToast) {
            toaster.update(loadingToast, {
              title: "Creating Assignment",
              description: "Finishing up creating assignment resources...",
              type: "loading"
            });
          }
        }, 5000);

        try {
          const supabase = createClient();
          // create the self eval configuration first
          const isEnabled = getValues("eval_config") === "use_eval";
          const settings = await mutateAsync(
            {
              resource: "assignment_self_review_settings",
              values: {
                enabled: isEnabled,
                deadline_offset: isEnabled ? getValues("deadline_offset") : null,
                allow_early: isEnabled ? getValues("allow_early") : null,
                release_at: isEnabled && values.self_review_release_at ? values.self_review_release_at : null,
                class_id: course_id
              }
            },
            {
              onError: (error) => {
                toaster.error({ title: "Error creating self review settings", description: error.message });
              }
            }
          );

          // A successful response with no id never reaches the cleanup below, so without this the
          // loading toast would stay up forever and the 5-second timer would still rewrite it to
          // "Finishing up..." for a creation that never started. (`onError` only covers throws.)
          // Optional chaining because a policy that permits INSERT but not SELECT on the new row
          // yields a resolved mutation with no `data` at all, and throwing here would replace the
          // message below with an unactionable "cannot read properties of undefined".
          const selfReviewSettingId = settings?.data?.id;
          if (!selfReviewSettingId) {
            clearTimeout(messageUpdateTimer);
            toaster.dismiss(loadingToast);
            toaster.error({
              title: "Error creating assignment",
              description: "Self review settings were not created. Please try again."
            });
            return;
          }

          const remindersEnabled = values.late_grading_reminders_enabled ?? false;
          const assigneePool = values.auto_assign_assignee_pool ?? "graders";
          const graderSubset =
            assigneePool === "graders"
              ? normalizeProfileIdSubset(values.auto_assign_grader_subset_private_profile_ids)
              : [];
          const replyToRaw = values.late_grading_reply_to;
          const replyToTrimmed = typeof replyToRaw === "string" ? replyToRaw.trim() : "";
          const replyToValue = replyToTrimmed.length > 0 ? replyToTrimmed : null;
          const ccEmailsValue = normalizeCcEmails(values.late_grading_cc_emails);
          const reminderIntervalRaw = values.late_grading_reminder_interval_hours;
          const reminderIntervalValue = remindersEnabled
            ? typeof reminderIntervalRaw === "number" && Number.isFinite(reminderIntervalRaw)
              ? reminderIntervalRaw
              : 12
            : null;
          const reviewDueHoursRaw = values.auto_assign_review_due_hours;
          const reviewDueHoursValue =
            typeof reviewDueHoursRaw === "number" && Number.isFinite(reviewDueHoursRaw) ? reviewDueHoursRaw : 72;

          const isFork = repoMode === "fork_from_prior_assignment";
          // PR-mode identification: "branch_convention" is only meaningful with a non-empty
          // regex. If the convention is blank, fall back to "base_branch" so we never persist an
          // internally inconsistent config (branch_convention with no rule to match the PR).
          const prBranchConvention = isPr ? (getValues("pr_branch_convention") || "").trim() || null : null;
          const prIdentification = isPr
            ? getValues("pr_identification") === "branch_convention" && !prBranchConvention
              ? "base_branch"
              : getValues("pr_identification") || "base_branch"
            : "base_branch";
          const { data, error } = await supabase
            .from("assignments")
            .insert({
              title: getValues("title"),
              slug: getValues("slug"),
              // `|| null`, not `?? null`: a cleared `datetime-local` reports "", which
              // `appendTimezoneOffset` passes straight through, and "" is not nullish — so `??`
              // would send an empty string to a timestamptz column and Postgres would reject the
              // whole insert with "invalid input syntax for type timestamp with time zone".
              release_date: values.release_date || "",
              due_date: values.due_date || "",
              suggested_due_date: values.suggested_due_date || null,
              allow_late: getValues("allow_late"),
              description: getValues("description"),
              max_late_tokens: getValues("max_late_tokens") || null,
              require_tokens_before_due_date: getValues("require_tokens_before_due_date") !== false,
              allow_not_graded_submissions: getValues("allow_not_graded_submissions"),
              permit_empty_submissions: values.permit_empty_submissions === true,
              total_points: getValues("total_points"),
              template_repo: isNoRepo ? null : getValues("template_repo"),
              submission_files: getValues("submission_files"),
              assignment_type: assignmentType,
              // has_autograder must reflect reality (it gates the webhook's autograder run and the
              // results-page empty state). No-repo modes ('none'/'no_submission') can never have one
              // — the autograder runs as a GitHub Actions workflow inside the student repo. PR mode
              // cannot either: those submissions are ingested by the PR webhook and never produce
              // grader_results, which is why the backfill migration excludes them too. Otherwise
              // it's the instructor's choice: unchecking it gives a "repo only" assignment (#895),
              // where the handout is created without grade.yml so no Actions ever run. Instructors
              // can still toggle this later on the autograder config page.
              has_autograder: !isNoRepo && !isPr && getValues("has_autograder") !== false,
              has_handgrader: true,
              class_id: Number.parseInt(course_id as string),
              // Pinned to individual for quiz/exam/survey, for the same reason repo_mode is
              // pinned to 'none' above: every submission path for these types inserts an
              // individual row with assignment_group_id NULL (quiz_submit,
              // exam_create_submission, the survey completion trigger), and
              // submissions_insert_hook_optimized REJECTS that insert for a student who belongs
              // to an assignment group. Persisting a group config would therefore break quiz
              // submission, scanned-exam finalization and survey credit for exactly the
              // students in groups, with no group-aware path to fall back on.
              group_config: isCode ? getValues("group_config") : "individual",
              min_group_size: isCode ? getValues("min_group_size") || null : null,
              max_group_size: isCode ? getValues("max_group_size") || null : null,
              allow_student_formed_groups: isCode ? getValues("allow_student_formed_groups") : false,
              enable_repo_analytics: !isForgejo && (getValues("enable_repo_analytics") || false),
              grader_pseudonymous_mode: getValues("grader_pseudonymous_mode") || false,
              show_leaderboard: getValues("show_leaderboard") || false,
              minutes_due_after_lab:
                getValues("minutes_due_after_lab") === null ||
                getValues("minutes_due_after_lab") === undefined ||
                (getValues("minutes_due_after_lab") as unknown as string) === ""
                  ? null
                  : getValues("minutes_due_after_lab"),
              regrade_deadline: values.regrade_deadline || null,
              self_review_setting_id: selfReviewSettingId as number,
              group_formation_deadline: isCode ? values.group_formation_deadline || null : null,
              grading_default_profile_id: values.grading_default_profile_id ?? null,
              auto_assign_at_deadline: values.auto_assign_at_deadline ?? false,
              auto_assign_assignee_pool: assigneePool,
              auto_assign_review_due_hours: reviewDueHoursValue,
              auto_assign_grader_subset_private_profile_ids: graderSubset,
              // Leave reminders off on the initial insert so save_assignment_grading_reminders
              // enables reminders and persists staff-only contacts in a single transaction.
              late_grading_reminders_enabled: false,
              late_grading_reminder_interval_hours: null,
              repo_mode: repoMode,
              source_assignment_id: isFork ? getValues("source_assignment_id") || null : null,
              // DB constraint `assignments_no_protection_when_no_repo` rejects non-default
              // protect_* when repo_mode is none/no_submission, so coerce here rather than
              // surfacing a constraint error from the disabled-but-still-set checkboxes.
              // Forgejo shows these off and disabled, so write what it shows.
              protect_block_force_push: isNoRepo || isForgejo ? false : getValues("protect_block_force_push") !== false,
              protect_require_pull_request:
                isNoRepo || isForgejo ? false : getValues("protect_require_pull_request") === true,
              protect_required_reviewers:
                isNoRepo || isForgejo ? 0 : Number(getValues("protect_required_reviewers") || 0),
              // Submission-mode axis. Only persist the upstream/PR config when the
              // instructor actually selected PR mode; otherwise leave the columns at
              // their push-mode defaults.
              submission_mode: isPr ? "pr" : "push",
              // Option A: the upstream repo IS the handout (template_repo). At
              // create time template_repo is usually null (the handout is created
              // afterwards, where the edge function points upstream_repo at it);
              // for inherited/fork modes it may already be set, so carry it here.
              upstream_repo: isPr ? getValues("template_repo") || null : null,
              upstream_base_branch: isPr ? getValues("upstream_base_branch") || "main" : "main",
              pr_identification: prIdentification,
              pr_branch_convention: prBranchConvention,
              require_pr_open: isPr ? getValues("require_pr_open") === true : false,
              ...(isForgejo ? { git_provider: "forgejo" } : {})
            })
            .select("id")
            .single();
          if (error || !data) {
            // Same cleanup as the success and catch paths: without it the loading toast never goes
            // away and the 5-second timer still rewrites it to "Finishing up..." for an insert that
            // already failed. `error` is read defensively because the condition also covers the
            // no-error-but-no-row case.
            clearTimeout(messageUpdateTimer);
            toaster.dismiss(loadingToast);
            toaster.error({
              title: "Error creating assignment",
              description: error?.message ?? "The assignment was not created. Please try again."
            });
          } else {
            if (remindersEnabled || replyToValue !== null || ccEmailsValue.emails.length > 0) {
              const { error: remindersError } = await supabase.rpc("save_assignment_grading_reminders", {
                p_assignment_id: data.id,
                p_late_grading_reminders_enabled: remindersEnabled,
                p_late_grading_reminder_interval_hours: reminderIntervalValue,
                p_update_contacts: true,
                p_late_grading_reply_to: replyToValue,
                p_late_grading_cc_emails: ccEmailsValue
              });
              if (remindersError) {
                toaster.create({
                  title: "Late grading reminder settings were not saved",
                  description: getUserFacingErrorMessage(remindersError, { role: errorRole }),
                  type: "warning"
                });
              }
            }
            if (willCreateRepos) {
              await assignmentCreateHandoutRepo(
                { assignment_id: data.id, class_id: Number.parseInt(course_id as string) },
                supabase
              );
              // A Forgejo assignment's grader repo is on GitHub (D6), in the course's GitHub org. A course with no
              // GitHub org has nowhere to create it, so the instructor picks one on the Autograder page instead.
              if (createsGraderRepo) {
                await assignmentCreateSolutionRepo(
                  { assignment_id: data.id, class_id: Number.parseInt(course_id as string) },
                  supabase
                );
              }
            }

            // Clear the timer and dismiss the loading toast
            clearTimeout(messageUpdateTimer);
            toaster.dismiss(loadingToast);
            toaster.create({
              title: "Assignment Created Successfully",
              description: willCreateRepos
                ? isForgejo
                  ? createsGraderRepo
                    ? "The handout repository has been created on Forgejo and the grader repository on GitHub. Student repositories are created on release."
                    : "The handout repository has been created on Forgejo. Student repositories are created on release."
                  : "GitHub repositories have been created and the assignment is ready."
                : isCode
                  ? "The assignment is ready."
                  : "The assignment is ready to configure.",
              type: "success"
            });

            // Send the instructor to the right next step for the chosen type.
            const base = `/course/${course_id}/manage/assignments/${data.id}`;
            const navigateTo =
              assignmentType === "quiz"
                ? `${base}/quiz`
                : assignmentType === "exam"
                  ? `${base}/exam`
                  : assignmentType === "survey"
                    ? // survey: create + link a survey. Pass the new assignment id so the survey
                      // form links back to it -- its `assignment_id` defaults to null, so without
                      // this the flow can leave a survey assignment with no survey attached.
                      `/course/${course_id}/manage/surveys/new?assignment_id=${data.id}`
                    : `${base}/autograder`;
            // Awaited, and the navigation goes through the hook: this also drops the browser's
            // Router Cache, which still holds the pre-insert render of the assignments list the
            // user came from (#937). `revalidateTag` alone never reached that copy.
            await revalidateServerCaches({ tables: ["assignments"], navigateTo });
          }
        } catch (error) {
          // Clear the timer and dismiss the loading toast
          clearTimeout(messageUpdateTimer);
          toaster.dismiss(loadingToast);
          toaster.error({
            title: "Error creating assignment",
            description: getUserFacingErrorMessage(error, { role: errorRole })
          });
        }
      }
      await create();
    },
    [cloudWorkspacesOn, course?.github_org, errorRole, course_id, getValues, mutateAsync, revalidateServerCaches]
  );
  const selectedGitProvider = useSelectedGitProvider(form);
  const isForgejoSelected = cloudWorkspacesOn && selectedGitProvider === "forgejo";
  return (
    <Box p={4}>
      <Heading size="lg">Create New Assignment</Heading>
      <Text fontSize="sm" color="fg.muted" maxW="4xl">
        Create a new programming assignment for your course. Each student will automatically have a{" "}
        {isForgejoSelected ? "Forgejo" : "GitHub"} repository created for them to submit their work, and a new gradebook
        column will be created to track grades. After creating the assignment, you will be able to customize the grading
        configuration further and edit the handout and grader repositories.
        {isForgejoSelected &&
          (course?.github_org
            ? ` The grader repository stays on GitHub and is created in ${course.github_org}.`
            : " The grader repository stays on GitHub, and you choose it on the Autograder page.")}
      </Text>
      <CreateAssignment form={form} onSubmit={onSubmit} />
    </Box>
  );
}
