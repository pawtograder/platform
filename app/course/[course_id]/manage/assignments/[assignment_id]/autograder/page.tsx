"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import AutograderConfiguration from "@/components/ui/autograder-configuration";
import { Alert } from "@/components/ui/alert";
import RepoFileEditor from "@/components/github/RepoFileEditor";
import { Field } from "@/components/ui/field";
import { Radio } from "@/components/ui/radio";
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
import { FORGEJO_GRADER_SETUP_REASON } from "@/lib/gitProviderOptions";
import { Assignment, AutograderWithAssignment } from "@/utils/supabase/DatabaseTypes";
import { createClient } from "@/utils/supabase/client";
import {
  Button,
  Fieldset,
  Heading,
  HStack,
  Input,
  Link,
  NativeSelectField,
  NativeSelectRoot,
  RadioGroup,
  Text
} from "@chakra-ui/react";
import { useUpdate } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Controller, FieldValues } from "react-hook-form";
import { RepoSetupStateBadge, useAssignmentRepoSetup } from "../RepoSetupStatus";

export default function AutograderPage() {
  const { assignment_id, course_id } = useParams();
  const [loading, setLoading] = useState(false);
  const { mutateAsync: mutateAssignment } = useUpdate<Assignment>({
    resource: "assignments",
    id: Number.parseInt(assignment_id as string)
  });
  const {
    refineCore: { formLoading, query },
    register,
    handleSubmit,
    refineCore,
    control,
    watch,
    reset,
    setValue,
    getValues,
    getFieldState,
    formState: { errors, dirtyFields }
  } = useForm<AutograderWithAssignment>({
    refineCoreProps: {
      action: "edit",
      resource: "autograder",
      id: Number.parseInt(assignment_id as string),
      meta: {
        select: "*, assignments(*)"
      }
    }
  });

  // Last value of has_autograder known to be persisted, used as the rollback
  // target when the workflow sync fails. It cannot come straight from `query`:
  // saving writes the `assignments` resource while this form reads the nested
  // `autograder` query, so `query` still holds the value from page load. On a
  // second toggle in the same visit that stale baseline would either skip the
  // rollback or restore the wrong value.
  const savedHasAutograder = useRef<boolean | undefined>(undefined);
  // Which assignment the ref describes. The App Router reuses this component across a
  // change of the [assignment_id] param, so refs survive client-side navigation — without
  // this, opening assignment A and then B would leave B's rollback baseline holding A's
  // value.
  const savedForAssignmentId = useRef<string | undefined>(undefined);
  // Last non-empty recordedGraderRepo already synchronized with this form, so a clean form refreshes
  // when setup replaces an existing grader pointer (e.g. after a course org change) without reverting
  // a freshly saved custom pointer before refreshChecks() lands.
  const lastSyncedRecordedGraderRepo = useRef<string | null | undefined>(undefined);
  // Preserve user-edited dirty field values across query refetches. @refinedev/react-hook-form
  // 4.10.1 registers its own useEffect before ours that copies refreshed query data into every
  // registered field via `setValue`, overwriting dirty fields BEFORE our `reset(..., { keepDirtyValues: true })`
  // can run. Tracking user-driven `type === "change"` edits in a ref lets us restore them after
  // synchronizing the refreshed query baseline (which the rollback snapshot still needs).
  const dirtyEditsRef = useRef<Record<string, unknown>>({});

  useEffect(() => {
    const subscription = watch((_values, { name, type }) => {
      if (type !== "change" || !name) return;
      if (getFieldState(name as keyof AutograderWithAssignment).isDirty) {
        dirtyEditsRef.current[name] = getValues(name as keyof AutograderWithAssignment);
      } else {
        delete dirtyEditsRef.current[name];
      }
    });
    return () => subscription.unsubscribe();
  }, [watch, getValues, getFieldState]);

  const { checks: repoSetupChecks, rows: repoSetupRows, refreshChecks } = useAssignmentRepoSetup();

  useEffect(() => {
    const data = query?.data?.data;
    if (!data) return;
    const currentId = assignment_id as string;
    // Re-seed on a new assignment, and also whenever the baseline is still unknown --
    // leaving it undefined would silently skip the rollback below.
    const reseed = savedForAssignmentId.current !== currentId || savedHasAutograder.current === undefined;
    if (reseed) {
      savedForAssignmentId.current = currentId;
      savedHasAutograder.current = data.assignments?.has_autograder;
      lastSyncedRecordedGraderRepo.current = undefined;
      dirtyEditsRef.current = {};
      reset(data);
      return;
    }
    // Once we know what is persisted, that value wins over the nested `assignments`
    // payload. Saving writes the `assignments` resource but this form reads the
    // `autograder` query, and `onFinish` on the autograder row kicks off a refetch
    // BEFORE the flag is written — so the refetch lands carrying the pre-save flag.
    // Letting `reset` apply it snapped the radio back to the old setting after a
    // successful save, and the next save then wrote that stale value back to the DB
    // and pushed grade.yml into the handout again.
    // Re-apply any dirty user edits captured before @refinedev/react-hook-form's effect ran.
    const preservedEdits = { ...dirtyEditsRef.current };
    reset({ ...data, assignments: { ...data.assignments, has_autograder: savedHasAutograder.current } });
    for (const [fieldName, fieldValue] of Object.entries(preservedEdits)) {
      setValue(fieldName as keyof AutograderWithAssignment, fieldValue as never, { shouldDirty: true });
    }
  }, [query?.data?.data, reset, setValue, assignment_id]);

  const onSubmit = useCallback(
    async (values: FieldValues) => {
      const supabase = createClient();
      const priorHasAutograder = savedHasAutograder.current;
      const nextHasAutograder = values.assignments.has_autograder;
      // Only validate the grader repo when the autograder will REMAIN enabled.
      // This reads pawtograder.yml from that repo, so doing it unconditionally
      // meant a broken or missing grader repo blocked the save — making it
      // impossible to turn the autograder OFF precisely when an instructor most
      // needs to, while student pushes keep hitting the broken workflow.
      if (nextHasAutograder) {
        await githubRepoConfigureWebhook(
          {
            assignment_id: Number.parseInt(assignment_id as string),
            new_repo: values.grader_repo,
            watch_type: "grader_solution"
          },
          supabase
        );
      }

      // Save the autograder row FIRST. It is a plain DB write and the only step
      // here that can be retried cleanly, so doing it before the irreversible
      // GitHub work means a failure leaves nothing to unwind — previously it ran
      // last, so a rejected save reported "Changes not saved" while the flag and
      // the handout workflow had already been changed.
      //
      // Ordering alone is not enough, though: whichever write happens first is
      // still applied if a later one fails. So capture the row's prior values and
      // restore them alongside the flag in the catch below, otherwise a failed
      // disable would leave grader_repo/limits persisted while the UI said nothing
      // saved — the worst case being unvalidated config left behind, since
      // validation is deliberately skipped when disabling.
      const priorAutograderRow = {
        // `config` is captured too, because githubRepoConfigureWebhook(grader_solution)
        // above already parsed the NEW grader repo's pawtograder.yml and persisted it.
        // Restoring only grader_repo left that new config paired with the old repo while
        // the UI reported nothing saved — a mismatch that then drives real grading.
        config: query?.data?.data?.config ?? null,
        grader_repo: query?.data?.data?.grader_repo ?? null,
        max_submissions_count: query?.data?.data?.max_submissions_count ?? null,
        max_submissions_period_secs: query?.data?.data?.max_submissions_period_secs ?? null
      };
      const nextAutograderRow = {
        // An emptied Forgejo grader field clears the repo rather than storing "".
        grader_repo: values.grader_repo || null,
        max_submissions_count: values.max_submissions_count || null,
        max_submissions_period_secs: values.max_submissions_period_secs || null
      };
      // Number-vs-string comparison: `register()` on a `<Input type="number">` yields a
      // string, so a plain `!==` against the number from the DB reported a change on every
      // save and fired a pointless rollback write.
      const sameLimit = (a: string | number | null, b: string | number | null) =>
        a === b || (a !== null && b !== null && Number(a) === Number(b));
      // The configure-webhook call above rewrites `autograder.config` server-side
      // whenever it runs, and `query` still holds the page-load value — so a change
      // cannot be detected by comparing the two. Treat "we ran the validation" as
      // "config may have been replaced" and roll it back on that basis.
      const graderConfigMayHaveChanged = nextHasAutograder === true;
      const autograderRowChanged =
        graderConfigMayHaveChanged ||
        priorAutograderRow.grader_repo !== nextAutograderRow.grader_repo ||
        !sameLimit(priorAutograderRow.max_submissions_count, nextAutograderRow.max_submissions_count) ||
        !sameLimit(priorAutograderRow.max_submissions_period_secs, nextAutograderRow.max_submissions_period_secs);
      // The flag and the handout's grade.yml must agree, and the sync reads the
      // flag from the DB — so the flag has to be written first. That leaves a
      // window where the sync can fail (shared-handout conflict, GitHub rejects
      // the edit) with the flag already persisted, which would leave the webhook
      // treating the assignment as no-autograder while repos still carry the
      // workflow. Roll the flag back on failure so the two never disagree.
      //
      // The flag write is INSIDE the try: it can fail too (RLS, network), and leaving it
      // outside meant that failure skipped the rollback of the autograder row that was
      // already saved above — reporting "Changes not saved" while an unvalidated
      // grader_repo stayed persisted.
      // Only when the flag actually changed, matching the edit page. The sync is
      // idempotent in outcome but NOT in effect: it rewrites the handout repo, re-pins
      // latest_template_sha for every assignment sharing it, and realigns the in-class
      // sharers. Running it on every save meant an unrelated edit here — changing only a
      // submission limit — could strip grade.yml from a shared handout and turn the
      // autograder off on assignments the instructor never opened.
      const autograderFlagChanged = priorHasAutograder === undefined || priorHasAutograder !== nextHasAutograder;
      // Whether the autograder row actually received `nextAutograderRow`. The rollback below
      // matches on those values, which is only a valid identity for the row when the write landed
      // — see the two cases spelled out there.
      let autograderRowWriteLanded = false;
      let rowUpdatedAt: string | null = null;
      let flagWriteLanded = false;
      try {
        // Inside the try, like the flag write below and for the same reason: when the
        // autograder stays enabled, githubRepoConfigureWebhook above has ALREADY parsed the
        // selected grader repo and persisted its pawtograder.yml into autograder.config. A
        // failure of this save outside the rollback scope therefore reported "Changes not
        // saved" while grading ran on the new config paired with the old grader_repo and
        // limits — exactly the mismatch priorAutograderRow.config exists to undo.
        await refineCore.onFinish(nextAutograderRow);
        autograderRowWriteLanded = true;
        // Marker from this write's response: a separate read could capture a concurrent save's marker.
        const { data: flagRow } = await mutateAssignment({ values: { has_autograder: nextHasAutograder } });
        flagWriteLanded = true;
        rowUpdatedAt = flagRow?.updated_at ?? null;
        if (!autograderFlagChanged) {
          savedHasAutograder.current = nextHasAutograder;
          dirtyEditsRef.current = {};
          refreshChecks();
          return;
        }
        const syncResult = await assignmentSyncAutograderWorkflow(
          {
            assignment_id: Number.parseInt(assignment_id as string),
            class_id: Number.parseInt(course_id as string)
          },
          supabase
        );
        // Trust what the sync actually PERSISTED, not what was requested. It can
        // legitimately differ: a PR-mode assignment gets coerced back to false there,
        // because PR submissions never run Actions. Recording the requested value left
        // the form and the rollback baseline disagreeing with the row, so the next save
        // showed Enabled or rolled back to the wrong value.
        const persistedHasAutograder = syncResult?.has_autograder ?? nextHasAutograder;
        savedHasAutograder.current = persistedHasAutograder;
        dirtyEditsRef.current = {};
        refreshChecks();
        // ALWAYS reapply, not only when the sync coerced the request. `refineCore.onFinish`
        // has already kicked off the autograder refetch while the assignment row still held
        // the PRIOR flag, so the effect above can reset the radio to that old value mid-save.
        // Updating only the ref left the radio showing the opposite of what was just
        // persisted, and the next save wrote that stale value back.
        setValue("assignments.has_autograder", persistedHasAutograder);
        if (syncResult?.forgejo_superseded) {
          toaster.create({
            title: `Autograder left ${persistedHasAutograder ? "enabled" : "disabled"}`,
            description:
              "Another save turned the autograder " +
              `${persistedHasAutograder ? "on" : "off"} while this one was being applied, so that setting was kept.`,
            type: "info"
          });
        } else if (persistedHasAutograder !== nextHasAutograder) {
          toaster.create({
            title: "Autograder left disabled",
            description:
              "This assignment submits by pull request, and those submissions are graded without GitHub " +
              "Actions, so the autograder cannot be enabled for it.",
            type: "info"
          });
        }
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
        if (syncResult?.forgejo_workflow_record_failed) {
          toastAutograderNotRecorded(syncResult.forgejo_workflow_record_failed, {
            assignmentId: Number.parseInt(assignment_id as string),
            classId: Number.parseInt(course_id as string),
            supabase
          });
        }
        toastForgejoRepositoriesUnchanged(syncResult?.forgejo_existing_repositories_unchanged, persistedHasAutograder);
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
        // The grading workflow lives in the handout repo, so assignments sharing
        // that handout necessarily share the setting. Say so plainly — otherwise
        // an instructor silently changes assignments they did not open.
        const realigned = syncResult?.realigned_assignments ?? [];
        if (realigned.length > 0) {
          toaster.create({
            title: `Also updated ${realigned.length} assignment${realigned.length === 1 ? "" : "s"}`,
            description:
              `${realigned.map((a) => a.title).join(", ")} share this handout repository, so the autograder was ` +
              `turned ${persistedHasAutograder ? "on" : "off"} for ${realigned.length === 1 ? "it" : "them"} too.`,
            type: "info"
          });
        }
      } catch (syncError) {
        // Undo BOTH writes so the reported failure matches what is stored. Each rollback
        // is individually guarded: an unguarded rejection here would replace the original
        // error (so the instructor never learns what actually failed) and skip the
        // remaining rollback.
        let flagRollbackSkipped: AutograderRollbackSkipReason | null = null;
        let flagRollbackFailed = false;
        if (flagWriteLanded && priorHasAutograder === undefined) {
          flagRollbackSkipped = "prior-unknown";
          console.warn("Not rolling back has_autograder: the previous value is unknown.");
        } else if (priorHasAutograder !== undefined && priorHasAutograder !== nextHasAutograder) {
          try {
            if (rowUpdatedAt !== null) {
              const { rolledBack, error: rollbackDbError } = await restoreAutograderFlag(supabase, {
                assignmentId: Number.parseInt(assignment_id as string),
                restoreHasAutograder: priorHasAutograder,
                expectHasAutograder: nextHasAutograder,
                expectRowUpdatedAt: rowUpdatedAt
              });
              if (rollbackDbError) throw rollbackDbError;
              if (!rolledBack) {
                flagRollbackSkipped = "superseded";
                console.warn(
                  "Not rolling back has_autograder: the assignment changed since this save, so another " +
                    "save has superseded it."
                );
              }
            } else if (flagWriteLanded) {
              flagRollbackSkipped = "marker-unavailable";
              console.warn(
                "Not rolling back has_autograder: this save's updated_at marker is unknown, so it " +
                  "can't be proven safe to restore."
              );
            }
          } catch (rollbackError) {
            flagRollbackFailed = true;
            console.error("Failed to roll back has_autograder after a sync failure", rollbackError);
          }
        }
        // Two failure shapes reach this handler and they need different rollbacks.
        //
        // If the row write LANDED, the row holds nextAutograderRow and a later step failed:
        // restore the whole snapshot, matched on what was written.
        //
        // If the row write itself failed, the row still holds the OLD grader_repo and limits —
        // but `config` was already replaced server-side by githubRepoConfigureWebhook above, and
        // that is the one thing left to undo. Matching on nextAutograderRow here selects zero
        // rows, so the restore silently did nothing and the NEW grader repo's parsed config
        // stayed paired with the OLD grader_repo, under a "Changes not saved" toast — a
        // combination that then drives real grading. So restore `config` alone, matched on the
        // row still holding the values this page loaded.
        const configOnlyRollback = !autograderRowWriteLanded;
        let autograderRowRestoreConfirmed = true;
        if (autograderRowChanged && (autograderRowWriteLanded || graderConfigMayHaveChanged)) {
          try {
            // CONDITIONAL, like the assignment edit page's rollback. The GitHub work above takes
            // seconds, which is long enough for a second instructor to save this same page — and
            // restoring this page's load-time snapshot over their successful change to the grader
            // repository or the submission limits would undo a save that worked in order to undo
            // one that failed. Matching on what THIS save wrote makes it all-or-nothing: if
            // anything has changed since, no rows match and nothing is clobbered.
            //
            // Written through supabase rather than refineCore.onFinish because only the former can
            // express the match condition.
            //
            // Built with .eq()/.is() rather than .match(), for the same reason as the assignment
            // edit page's rollback: postgrest-js renders every .match() entry as `col=eq.<value>`,
            // so a null becomes the literal `col=eq.null`, which PostgREST rejects with 22P02 /
            // HTTP 400 on an integer column. Both submission limits are `values.x || null`, so a
            // blank limit — the ordinary case — made this rollback fail outright, leaving the new
            // grader_repo and the freshly parsed config persisted under a "Changes not saved" toast.
            //
            // `config` is never part of the match, only ever of the update: it is jsonb, its
            // pre-save value is the page-load snapshot rather than anything this save wrote, and
            // comparing jsonb for equality through PostgREST is not something to rely on anyway.
            const rollbackValues = configOnlyRollback ? { config: priorAutograderRow.config } : priorAutograderRow;
            const matchColumns: Record<string, string | number | null> = configOnlyRollback
              ? {
                  grader_repo: priorAutograderRow.grader_repo,
                  max_submissions_count: priorAutograderRow.max_submissions_count,
                  max_submissions_period_secs: priorAutograderRow.max_submissions_period_secs
                }
              : nextAutograderRow;
            let rollbackQuery = supabase
              .from("autograder")
              .update(rollbackValues)
              .eq("id", Number.parseInt(assignment_id as string));
            for (const [column, expected] of Object.entries(matchColumns)) {
              rollbackQuery = expected === null ? rollbackQuery.is(column, null) : rollbackQuery.eq(column, expected);
            }
            const { data: rolledBack, error: rollbackDbError } = await rollbackQuery.select("id");
            if (rollbackDbError) throw rollbackDbError;
            if ((rolledBack ?? []).length === 0) {
              autograderRowRestoreConfirmed = false;
              console.warn(
                configOnlyRollback
                  ? "Not restoring the autograder config: the row no longer holds the values this page loaded, so " +
                      "another save has superseded it."
                  : "Not rolling back the autograder row: it no longer holds the values this save wrote, so another " +
                      "save has superseded it."
              );
            }
          } catch (rollbackError) {
            autograderRowRestoreConfirmed = false;
            // Surface the original failure, but don't hide a failed rollback: the
            // row now holds values the instructor was told did not save.
            console.error("Failed to roll back the autograder row after a sync failure", rollbackError);
          }
        }
        if (flagRollbackFailed || flagRollbackSkipped) {
          savedHasAutograder.current = undefined;
          const detail = syncError instanceof Error && syncError.message ? syncError.message : String(syncError);
          const syncTarget = {
            assignmentId: Number.parseInt(assignment_id as string),
            classId: Number.parseInt(course_id as string),
            supabase
          };
          if (flagRollbackFailed) {
            toastAutograderSyncFailed(detail, syncTarget);
          } else if (flagRollbackSkipped) {
            toastAutograderRollbackUnconfirmed(
              {
                detail,
                requestedHasAutograder: nextHasAutograder,
                reason: flagRollbackSkipped,
                otherChanges: autograderRowRestoreConfirmed
                  ? "Other changes on this page were not saved."
                  : "Other changes on this page (grader repository, submission limits) could not be confirmed as undone."
              },
              syncTarget
            );
          }
          return;
        }
        throw syncError;
      }
    },
    [refineCore, assignment_id, course_id, mutateAssignment, setValue, query?.data?.data, refreshChecks]
  );
  const currentGraderRepo = watch("grader_repo");
  const currentAssignment = watch("assignments");

  // grader_repo is "owner/repo". Parse into exactly two segments so a malformed value
  // (extra slashes) is rejected here rather than silently producing a slash-containing
  // repoName the Contents API can't address.
  const [graderOrg, graderRepoName, ...graderRepoExtra] =
    typeof currentGraderRepo === "string" ? currentGraderRepo.split("/") : [];
  const graderRepoIsValid = !!graderOrg && !!graderRepoName && graderRepoExtra.length === 0;

  // The solution repo is created in the background after the assignment is inserted, so this page
  // can open before it exists and the form loads grader_repo = null. When the setup job records
  // it (the setup provider re-reads the pointer on every setup-row broadcast), refetch the row
  // rather than only patching the field: the save handler's rollback snapshot is built from the
  // query data, and a stale snapshot would write the null grader_repo and config back on a failed
  // workflow sync, undoing the setup. The field is also filled at once so the page updates without
  // waiting on the refetch; only an empty value is ever filled, never one the instructor typed.
  const recordedGraderRepo = repoSetupChecks?.grader_repo;
  const graderRepoDirty = !!dirtyFields.grader_repo;
  useEffect(() => {
    if (!recordedGraderRepo) return;
    if (currentGraderRepo === recordedGraderRepo) {
      lastSyncedRecordedGraderRepo.current = recordedGraderRepo;
      return;
    }
    // Preserve instructor edits, and ignore an older recordedGraderRepo we already synced
    // (e.g. immediately after saving a new grader_repo before refreshChecks() returns it).
    if (graderRepoDirty || lastSyncedRecordedGraderRepo.current === recordedGraderRepo) return;
    lastSyncedRecordedGraderRepo.current = recordedGraderRepo;
    // Snapshot any currently dirty fields before triggering query.refetch() so
    // @refinedev/react-hook-form's internal setValue effect cannot clobber them.
    const captureDirty = (fields: Record<string, unknown>, prefix = "") => {
      for (const [key, val] of Object.entries(fields)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (val === true) {
          dirtyEditsRef.current[path] = getValues(path as keyof AutograderWithAssignment);
        } else if (val && typeof val === "object") {
          captureDirty(val as Record<string, unknown>, path);
        }
      }
    };
    captureDirty(dirtyFields as Record<string, unknown>);
    setValue("grader_repo", recordedGraderRepo, { shouldDirty: false });
    void query?.refetch();
  }, [currentGraderRepo, graderRepoDirty, recordedGraderRepo, dirtyFields, getValues, setValue, query]);

  if (query?.isLoading || formLoading) {
    return <div>Loading...</div>;
  }
  if (query?.error) {
    return <div>Error: {query.error.message}</div>;
  }

  return (
    <div>
      <Heading size="md">Autograder Configuration</Heading>
      {currentAssignment?.git_provider === "forgejo" && (
        <Alert status="info" title="Forgejo assignment" my={2}>
          {FORGEJO_GRADER_SETUP_REASON}{" "}
          <Link
            href="https://docs.pawtograder.com/staff/cloud-workspaces#grader-repository-and-autograding"
            target="_blank"
            rel="noopener noreferrer"
            variant="underline"
          >
            Forgejo autograder setup guide
          </Link>
          .
        </Alert>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            setLoading(true);
            await handleSubmit(onSubmit)(e);
          } catch (error) {
            // Surface the underlying message: besides a missing pawtograder.yml, this
            // now also covers the grade.yml add/remove done when the autograder is
            // toggled, whose errors say exactly which repo or file was the problem.
            toaster.error({
              title: "Changes not saved",
              description:
                error instanceof Error && error.message
                  ? error.message
                  : "An error occurred while saving the autograder configuration. Please double-check that the repository exists and that the pawtograder.yml file is present."
            });
            console.error(error);
          } finally {
            setLoading(false);
          }
        }}
      >
        <Fieldset.Root size="lg" maxW="md">
          <Fieldset.Content>
            <Field
              label="Autograder configuration for this assignment"
              helperText={
                currentAssignment?.git_provider === "forgejo"
                  ? "Toggling the autograder updates the grading workflow (grade.yml) in the handout repository for newly created student repositories. Because Forgejo cannot yet sync handout changes into student repositories that already exist, turning the autograder off leaves any existing repositories that already have grade.yml with it (their pushes create submissions directly, though Forgejo Actions runs will fail), and turning it on leaves any existing repositories created without grade.yml lacking it (their pushes still create submissions for manual grading instead of running the autograder)."
                  : "Disabling the autograder removes the grading workflow from the handout repository, so no grading runs start and every push creates a submission for you to grade by hand. Student repositories that already exist keep their copy of the workflow until they are next synced with the handout."
              }
              errorText={errors.enabled?.message?.toString()}
              invalid={errors.enabled ? true : false}
            >
              <Controller
                name="assignments.has_autograder"
                control={control}
                render={({ field }) => (
                  <RadioGroup.Root
                    name={field.name}
                    value={field.value ? "true" : "false"}
                    onValueChange={(details) => field.onChange(details.value === "true")}
                  >
                    <Radio value="true">Enabled</Radio>
                    <Radio value="false">Disabled</Radio>
                  </RadioGroup.Root>
                )}
              />
            </Field>
          </Fieldset.Content>
          <Fieldset.Content>
            <Field
              label="Maximum number of submissions per student (count)"
              helperText="The grader can be configured to allow each student to submit up to a certain number of times within a given time period. This is the count of submissions that will be graded."
            >
              <Input type="number" {...register("max_submissions_count")} />
            </Field>
          </Fieldset.Content>
          <Fieldset.Content>
            <Field
              label="Maximum number of submissions per student (time period)"
              helperText="The grader can be configured to allow each student to submit up to a certain number of times within a given time period. This is that time period."
            >
              <NativeSelectRoot {...register("max_submissions_period_secs")}>
                <NativeSelectField name="max_submissions_period_secs">
                  <option value="">No limit</option>
                  <option value="600">10 minutes</option>
                  <option value="3600">1 hour</option>
                  <option value="86400">24 hours</option>
                  <option value="172800">48 hours</option>
                </NativeSelectField>
              </NativeSelectRoot>
            </Field>
          </Fieldset.Content>
          <Fieldset.Content>
            {currentAssignment?.git_provider === "forgejo" ? (
              // A Forgejo assignment's grader stays on GitHub (D6); the instructor can point it
              // at any existing GitHub grader repo (or wait for the background setup if the course
              // has a GitHub organization).
              <Field
                label="Grader repository"
                helperText="The GitHub repository (owner/name) with the grader and its pawtograder.yml. A Forgejo assignment's grader stays on GitHub."
              >
                <Input placeholder="owner/name" {...register("grader_repo")} />
                {!currentGraderRepo && repoSetupRows.solution && repoSetupRows.solution.state !== "ready" && (
                  <SolutionRepoSetupState />
                )}
              </Field>
            ) : (
              <Field label="Solution Repository">
                {currentGraderRepo ? (
                  <Link href={`https://github.com/${currentGraderRepo}`}>{currentGraderRepo}</Link>
                ) : (
                  <SolutionRepoSetupState />
                )}
              </Field>
            )}
          </Fieldset.Content>
        </Fieldset.Root>
        <Button type="submit" loading={loading} colorPalette="green" variant="solid">
          Save
        </Button>
      </form>
      {currentAssignment && typeof currentGraderRepo === "string" && (
        <AutograderConfiguration graderRepo={currentGraderRepo} />
      )}
      {graderRepoIsValid && (
        <Fieldset.Root size="lg" mt={6}>
          <Fieldset.Legend>
            <Heading size="md">Edit config files</Heading>
          </Fieldset.Legend>
          <Fieldset.HelperText mb={2}>
            Edit the autograder config and GitHub Actions workflow files in the solution repository directly, with live
            validation. Changes are committed back to GitHub.
          </Fieldset.HelperText>
          <RepoFileEditor
            courseId={Number(course_id)}
            orgName={graderOrg}
            repoName={graderRepoName}
            path="pawtograder.yml"
            paths={[
              { label: "pawtograder.yml", path: "pawtograder.yml" },
              { label: ".github/workflows/grade.yml", path: ".github/workflows/grade.yml" }
            ]}
          />
        </Fieldset.Root>
      )}
    </div>
  );
}

/** Shown in place of the link while no solution repository is recorded: why, and what is happening. */
function SolutionRepoSetupState() {
  const { rows, checks } = useAssignmentRepoSetup();
  const row = rows.solution;
  if (checks && (checks.repo_mode === "none" || checks.repo_mode === "no_submission")) {
    return (
      <Text fontSize="sm" color="fg.muted">
        Not applicable: this assignment does not use GitHub repositories.
      </Text>
    );
  }
  return (
    <HStack>
      <RepoSetupStateBadge row={row} />
      {row?.state === "skipped" && row.last_error ? (
        <ReportBlock>
          <Text fontSize="sm" color="fg.muted">
            {row.last_error}
          </Text>
        </ReportBlock>
      ) : (
        <Text fontSize="sm" color="fg.muted">
          {row?.state === "failed"
            ? "Creation failed. Open Repository setup on Assignment Home to retry."
            : row?.state === "skipped"
              ? "Not created automatically."
              : "Not created yet. It is set up in the background after the assignment is created."}
        </Text>
      )}
    </HStack>
  );
}
