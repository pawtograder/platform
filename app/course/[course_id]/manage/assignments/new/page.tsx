"use client";
import { toaster } from "@/components/ui/toaster";
import { useCourse } from "@/hooks/useCourseController";
import { assignmentCreateHandoutRepo } from "@/lib/edgeFunctions";
import { buildAssignmentCreatePayload, hasHandout, priorAssignmentProblem } from "@/lib/assignmentFormMatrix";
import { cloudWorkspacesEnabled, defaultGitProviderForCourse } from "@/lib/gitProviderOptions";
import { useRevalidateServerCaches } from "@/hooks/useRevalidateServerCaches";
import { createClient } from "@/utils/supabase/client";
import { Assignment, CourseWithFeatures } from "@/utils/supabase/DatabaseTypes";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { useCreate } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import { useParams } from "next/navigation";
import { useCallback } from "react";
import type { FieldValues } from "react-hook-form";
import CreateAssignment from "./form";
import { useSyncCourseDefaultGitProvider } from "./repositoryHostPicker";
import { Box, Heading, Link, Text } from "@chakra-ui/react";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

export default function NewAssignmentPage() {
  const errorRole = useStaffErrorRole();
  const { course_id } = useParams();
  const course = useCourse() as CourseWithFeatures;
  const cloudWorkspacesOn = cloudWorkspacesEnabled(course?.features);
  const courseDefaultProvider = defaultGitProviderForCourse(course);
  const form = useForm<Assignment>({
    refineCoreProps: { resource: "assignments", action: "create" },
    // The form moves focus to the first problem itself, after opening the row it is in.
    shouldFocusError: false,
    // No assignment_type or repo_mode: the instructor chooses the kind of assignment first (#1282).
    // A default here once gave a groups-only assignment repositories that could never be created.
    defaultValues: {
      group_config: "individual",
      submission_mode: "push",
      max_late_tokens: 0,
      eval_config: "base_only",
      allow_not_graded_submissions: true,
      permit_empty_submissions: false,
      require_tokens_before_due_date: true,
      // Default the group-formation method so the Groups subform's <select>
      // reflects a real selection instead of an empty (apparently unselected)
      // value. `false` = instructor-formed groups, matching how the rest of the
      // app treats an unset value (`allow_student_formed_groups !== true`).
      allow_student_formed_groups: false,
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
        const classId = Number.parseInt(course_id as string);
        // `has_autograder` comes from the submitted values, which follow a chosen prior assignment.
        const formValues: Record<string, unknown> = { ...getValues(), has_autograder: values.has_autograder };
        const { capabilities, selfReviewPayload, assignmentPayload, willCreateRepos, isForgejo } =
          buildAssignmentCreatePayload({
            values: values as Record<string, unknown>,
            formValues,
            classId,
            cloudWorkspacesOn
          });
        const { assignmentType, isCode, effectiveRepoMode: repoMode, isNoRepo, isPrMode: isPr } = capabilities;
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
              .select("title, has_autograder, template_repo")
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
            if (!hasHandout(source)) {
              toaster.error({
                title: "The prior assignment isn't ready",
                description: `${priorAssignmentProblem({ source, hasAutograder: false })} Nothing was created.`
              });
              return;
            }
            const wantsAutograder = capabilities.effectiveHasAutograder;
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
          description:
            willCreateRepos && isForgejo
              ? "Creating the handout repository on Forgejo... This may take a few moments."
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
          const settings = await mutateAsync(
            {
              resource: "assignment_self_review_settings",
              values: selfReviewPayload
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

          const insertPayload = {
            ...assignmentPayload,
            self_review_setting_id: selfReviewSettingId as number
          } as Database["public"]["Tables"]["assignments"]["Insert"];
          const { data, error } = await supabase.from("assignments").insert(insertPayload).select("id").single();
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
            // GitHub handout and solution repositories (and a Forgejo assignment's GitHub grader
            // repo when the course has a GitHub org) are NOT created here. The insert above queued
            // them as server-side jobs (public.enqueue_assignment_repo_setup, run by
            // github-async-worker), which retry on failure and report to public.assignment_repo_setup.
            // Forgejo handouts live on Forgejo and are still created directly here.
            if (willCreateRepos && isForgejo) {
              await assignmentCreateHandoutRepo(
                { assignment_id: data.id, class_id: Number.parseInt(course_id as string) },
                supabase
              );
            }

            // Clear the timer and dismiss the loading toast
            clearTimeout(messageUpdateTimer);
            toaster.dismiss(loadingToast);
            toaster.create({
              title: "Assignment Created Successfully",
              description: willCreateRepos
                ? isForgejo
                  ? createsGraderRepo
                    ? "The handout repository has been created on Forgejo. The grader repository is being created on GitHub in the background; the assignment page shows its progress."
                    : "The handout repository has been created on Forgejo. Student repositories are created on release."
                  : "The handout and solution repositories are being created on GitHub. The assignment page shows their progress."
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
  return (
    <Box p={4}>
      <Heading size="lg">New Assignment</Heading>
      <Text fontSize="sm" color="fg.muted" mb={5}>
        Only the settings that apply to your choice are shown.{" "}
        <Link
          href="https://docs.pawtograder.com/staff/assignments/configuration"
          target="_blank"
          rel="noopener noreferrer"
          variant="underline"
          color="fg.info"
        >
          Assignment configuration guide
        </Link>
        .
      </Text>
      <CreateAssignment form={form} onSubmit={onSubmit} />
    </Box>
  );
}
