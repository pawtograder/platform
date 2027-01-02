import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { toaster } from "@/components/ui/toaster";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { getUserFacingErrorMessage, reportUnexpectedError } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import { Box, Button, Code, Dialog, Heading, HStack, Portal, Spinner, Text, VStack } from "@chakra-ui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGroupManagement } from "./GroupManagementContext";
import { destinationLines, transitionTitle } from "./stagedTransitionsPanel";
import { loadLiveState, loadRecipientLabels } from "./transitionData";
import type { OwnerNames } from "./transitionFields";
import {
  buildRequest,
  type ChangedTarget,
  COPY_NUMBER,
  copyUnavailableReason,
  currentRecipientIds,
  emptiedGroups,
  groupKey,
  isSplit,
  type LiveState,
  type OwnerKey,
  ownerKeys,
  type PreparedTransition,
  prepareTransition,
  profileKey,
  shortSha,
  type TransitionIssue
} from "./transitionPlan";

/** DETAIL of the errors of publish_assignment_group_transitions that an instructor can do something about here. */
type Refusal = "stale_preview" | "busy" | "seed_in_progress" | "idempotency_conflict";
type Problem = { kind: Refusal | "definite" | "unknown"; message: string };

/**
 * Postgres SQLSTATEs that guarantee the RPC transaction rolled back without committing.
 * Uncertain-completion and connection/shutdown codes (e.g. 08007 transaction_resolution_unknown,
 * 40003 statement_completion_unknown, 08xxx connection exceptions, 57xxx operator intervention)
 * are intentionally excluded so the modal reconciles live state instead of claiming nothing was saved.
 */
const DEFINITE_REJECTION_SQLSTATE = /^(?:P0001|22[0-9A-Z]{3}|23[0-9A-Z]{3}|42[0-9A-Z]{3}|55P03|40001|40P01)$/;
function isDefiniteDbRejection(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && DEFINITE_REJECTION_SQLSTATE.test(code);
}

const REFUSALS: Record<Refusal, string> = {
  stale_preview:
    "A group, submission or repository changed while you were looking at this summary. Nothing was published. Check the updated summary below, then publish again.",
  busy: "Someone else is changing these groups or submissions right now. Nothing was published. Wait a moment, then try again.",
  seed_in_progress:
    "An earlier copy to or from one of these repositories is still running. Nothing was published. Wait until it has finished, then try again.",
  idempotency_conflict:
    "A different version of this change was already published, for example from another tab. Reload the page to see the current groups."
};

const ISSUES: Record<TransitionIssue["kind"], string> = {
  group_changed: "its members changed, or it was archived, after you staged this",
  student_grouped: "the student joined a group after you staged this",
  head_failed: "the latest commit of this repository could not be read, so it isn't safe to copy from it or to it",
  source_gone: "the repository has no commit to copy any more",
  submission_gone: "the submission you chose is not active any more",
  needs_replace_consent: "the student now has work of their own that would be replaced"
};

type PublishResult = {
  idempotent_replay: boolean;
  transitions: {
    created_groups: unknown[];
    archived_group_ids: number[];
    seed_job_ids: number[];
    cancelled_review_count: number;
  }[];
};

function resultText({ transitions }: PublishResult): string {
  const total = (count: (t: PublishResult["transitions"][number]) => number) =>
    transitions.reduce((sum, t) => sum + count(t), 0);
  const counts: [number, string][] = [
    [total((t) => t.created_groups.length), "group(s) created"],
    [total((t) => t.archived_group_ids.length), "group(s) archived"],
    [total((t) => t.seed_job_ids.length), "repository transfer(s) started"],
    [total((t) => t.cancelled_review_count), "review assignment(s) cancelled"]
  ];
  return counts
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}`)
    .join(", ");
}

type Preview = {
  live: LiveState;
  prepared: PreparedTransition[];
  /** The name or email address of each student that the changes concern, by profile. Null for one who has neither. */
  labels: ReadonlyMap<string, string | null>;
};

/**
 * Shows what the staged splits and merges will do, from the repositories, submissions and members as they are now, and
 * publishes them.
 */
export default function PublishTransitionsModal({
  assignment,
  names: cachedNames,
  onRefresh,
  onClose
}: {
  assignment: Assignment;
  names: OwnerNames;
  /** Reloads groups, transitions and seed jobs. `saved` says whether the changes were published. */
  onRefresh: (saved: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const errorRole = useStaffErrorRole();
  const { stagedTransitions, clearStagedTransitions, removeStagedTransition } = useGroupManagement();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // Which changed recipients the instructor confirmed. By who they are, so that a later change has to be confirmed again.
  const [confirmedTargets, setConfirmedTargets] = useState<ReadonlySet<string>>(new Set());
  // The latest lookup wins.
  const lookup = useRef(0);

  const finish = useCallback(
    async (title: string, description: string) => {
      toaster.create({ title, description, type: "success" });
      clearStagedTransitions();
      onClose();
      await onRefresh(true);
    },
    [clearStagedTransitions, onClose, onRefresh]
  );
  const alreadyPublished = async (ids: string[]) => {
    if (ids.length === stagedTransitions.length) {
      await finish("Changes published", "These changes had already been published.");
      return;
    }
    toaster.create({
      title: "Some changes were already published",
      description: "They were removed from the list. The rest still has to be published.",
      type: "info"
    });
    // Looks up the rest again.
    ids.forEach(removeStagedTransition);
    await onRefresh(true);
  };
  const alreadyPublishedRef = useRef(alreadyPublished);
  alreadyPublishedRef.current = alreadyPublished;

  const { id, class_id, git_provider } = assignment;
  const load = useCallback(async () => {
    const attempt = ++lookup.current;
    setPreview(null);
    setLoadFailed(false);
    try {
      // The answer to an earlier publish may have been lost. More may have been staged since.
      const { data: published, error } = await createClient()
        .from("assignment_group_transitions")
        .select("client_transition_id")
        .eq("assignment_id", id)
        .in(
          "client_transition_id",
          stagedTransitions.map((t) => t.clientTransitionId)
        );
      if (error) throw error;
      if (attempt !== lookup.current) return;
      if (published.length > 0) {
        await alreadyPublishedRef.current(published.flatMap((t) => t.client_transition_id ?? []));
        return;
      }
      const live = await loadLiveState(
        { id, class_id, git_provider },
        [...new Set(stagedTransitions.flatMap(ownerKeys))],
        stagedTransitions.some((t) => t.seedRepos)
      );
      if (attempt !== lookup.current) return;
      const prepared = stagedTransitions.map((t) => prepareTransition(t, live));
      const labels = await loadRecipientLabels(class_id, [
        ...new Set(
          prepared.flatMap(({ staged, summary }) => [
            ...currentRecipientIds(staged, live),
            ...(summary.changedTarget?.removedIds ?? [])
          ])
        )
      ]);
      if (attempt !== lookup.current) return;
      setPreview({ live, prepared, labels });
    } catch (e) {
      if (attempt !== lookup.current) return;
      reportUnexpectedError(e, { operation: "preview_group_transitions", assignment_id: id });
      setLoadFailed(true);
    }
  }, [id, class_id, git_provider, stagedTransitions]);
  useEffect(() => {
    const counter = lookup;
    void load();
    return () => {
      // Whatever is still loading is for a dialog that closed, or for other changes.
      counter.current++;
    };
  }, [load]);

  const publish = async () => {
    if (!preview) return;
    setPublishing(true);
    setProblem(null);
    try {
      // Built from the same preview, a second attempt is the same request, and can't publish twice.
      const request: Json = await buildRequest(preview.prepared);
      const { data, error } = await createClient().rpc("publish_assignment_group_transitions", {
        p_class_id: class_id,
        p_assignment_id: id,
        p_transitions: request
      });
      if (error) throw error;
      const result = data as unknown as PublishResult;
      await finish(
        "Changes published",
        result.idempotent_replay ? "These changes had already been published." : resultText(result)
      );
    } catch (e) {
      const detail = (e as { details?: unknown } | null)?.details;
      const refusal = typeof detail === "string" && detail in REFUSALS ? (detail as Refusal) : null;
      const definiteRejection = refusal !== null || isDefiniteDbRejection(e);
      if (refusal) {
        setProblem({ kind: refusal, message: REFUSALS[refusal] });
      } else {
        reportUnexpectedError(
          e,
          { operation: "publish_assignment_group_transitions", assignment_id: id },
          // The RPC's own refusals: of what was asked, of who asked, and of a name that was taken meanwhile.
          { expected: ["22023", "42501", "23505", "55P03"] }
        );
        const userMessage = getUserFacingErrorMessage(e, { role: errorRole });
        if (definiteRejection) {
          setProblem({ kind: "definite", message: userMessage });
        } else {
          setProblem({
            kind: "unknown",
            message: `${userMessage} The outcome is unknown — your changes may have been saved. Check the updated group list before retrying.`
          });
        }
      }
      if (refusal === "stale_preview" || !definiteRejection) {
        await onRefresh(false);
        await load();
      } else if (refusal === "idempotency_conflict") {
        await onRefresh(false);
      }
    } finally {
      setPublishing(false);
    }
  };

  const names = useMemo<OwnerNames>(() => {
    const labels = new Map<OwnerKey, string>();
    for (const [id, label] of preview?.labels ?? []) labels.set(profileKey(id), label ?? "Unknown student");
    return { nameOf: (owner) => labels.get(owner) ?? cachedNames.nameOf(owner) };
  }, [preview, cachedNames]);
  /** Nobody can agree to share work with someone they can't identify. */
  const hasUnknownRecipient = ({ staged }: PreparedTransition) =>
    preview !== null && currentRecipientIds(staged, preview.live).some((id) => !preview.labels.get(id));
  const hasUnknownRecipients = preview?.prepared.some(hasUnknownRecipient) ?? false;
  const hasIssues = preview?.prepared.some((p) => p.issues.length > 0) ?? false;
  const needsConfirmation =
    preview?.prepared.some(
      ({ summary: { changedTarget } }) => changedTarget && !confirmedTargets.has(changedTarget.confirmationKey)
    ) ?? false;
  const confirmTarget = (key: string, confirmed: boolean) =>
    setConfirmedTargets((keys) => new Set(confirmed ? [...keys, key] : [...keys].filter((k) => k !== key)));
  const supportsRepos = copyUnavailableReason(assignment.repo_mode, true) === null;
  return (
    <Dialog.Root
      open
      onOpenChange={(e) => !e.open && !publishing && onClose()}
      placement="center"
      size="lg"
      scrollBehavior="inside"
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Publish splits and merges</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack align="stretch" gap={4}>
                {problem && (
                  <Alert
                    status={problem.kind === "definite" || problem.kind === "unknown" ? "error" : "warning"}
                    role="alert"
                    title={problem.kind === "unknown" ? "Publish outcome is unknown" : "The changes were not published"}
                    endElement={
                      problem.kind === "idempotency_conflict" ? (
                        <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
                          Reload page
                        </Button>
                      ) : undefined
                    }
                  >
                    <ReportBlock>{problem.message}</ReportBlock>
                  </Alert>
                )}
                {loadFailed ? (
                  <Alert
                    status="error"
                    role="alert"
                    title="The current groups and repositories could not be loaded"
                    endElement={
                      <Button size="xs" variant="outline" onClick={() => void load()}>
                        Try again
                      </Button>
                    }
                  >
                    Nothing can be published until they are.
                  </Alert>
                ) : !preview ? (
                  <HStack>
                    <Spinner size="sm" />
                    <Text>Checking groups, submissions and repositories…</Text>
                  </HStack>
                ) : (
                  <>
                    {hasIssues && (
                      <Alert
                        status="error"
                        role="alert"
                        title="Some changes can't be published as they are staged"
                        endElement={
                          <Button size="xs" variant="outline" onClick={() => void load()}>
                            Check again
                          </Button>
                        }
                      >
                        Close this and edit or cancel the changes marked below.
                      </Alert>
                    )}
                    {hasUnknownRecipients && (
                      <Alert
                        status="error"
                        role="alert"
                        title="Cannot confirm recipients: one or more group members could not be identified. Reload the page and try again."
                        endElement={
                          <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
                            Reload page
                          </Button>
                        }
                      />
                    )}
                    {preview.prepared.map((p) => (
                      <TransitionSummaryView
                        key={p.staged.clientTransitionId}
                        prepared={p}
                        live={preview.live}
                        names={names}
                        supportsRepos={supportsRepos}
                        canConfirm={!hasUnknownRecipient(p)}
                        confirmedTargets={confirmedTargets}
                        onConfirmTarget={confirmTarget}
                      />
                    ))}
                  </>
                )}
              </VStack>
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="outline" colorPalette="gray" disabled={publishing} onClick={onClose}>
                Close
              </Button>
              <Button
                colorPalette="green"
                loading={publishing}
                disabled={
                  !preview ||
                  hasIssues ||
                  hasUnknownRecipients ||
                  needsConfirmation ||
                  problem?.kind === "idempotency_conflict"
                }
                onClick={publish}
              >
                {problem?.kind === "busy" || problem?.kind === "seed_in_progress" || problem?.kind === "unknown"
                  ? "Try again"
                  : "Confirm and publish"}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

/** Names everyone in a target group whose members changed after the merge was staged, and asks for a confirmation. */
function ChangedTargetConfirmation({
  target,
  sharesWork,
  names,
  canConfirm,
  confirmed,
  onConfirm
}: {
  target: ChangedTarget;
  /** Whether repository contents are imported, which everyone in the group can then read. */
  sharesWork: boolean;
  names: OwnerNames;
  /** False while somebody in the list can't be identified. */
  canConfirm: boolean;
  confirmed: boolean;
  onConfirm: (key: string, confirmed: boolean) => void;
}) {
  const list = (ids: string[]) => ids.map((id) => names.nameOf(profileKey(id))).join(", ");
  return (
    <Alert status="warning" role="alert" title="The members of the target group changed after you staged this">
      <VStack align="flex-start" gap={2}>
        <ReportBlock as="div">
          <Text>
            Everyone who will be in {target.name}: {list(target.recipientIds)}
          </Text>
          {target.addedIds.length > 0 && <Text fontWeight="bold">Added since staging: {list(target.addedIds)}</Text>}
          {target.removedIds.length > 0 && <Text>Left since staging: {list(target.removedIds)}</Text>}
        </ReportBlock>
        <Checkbox
          checked={confirmed && canConfirm}
          disabled={!canConfirm}
          onCheckedChange={(e) => onConfirm(target.confirmationKey, e.checked === true)}
        >
          {sharesWork
            ? "I confirm sharing source work with the updated recipient list above"
            : "I confirm merging into the group with the updated member list above"}
        </Checkbox>
      </VStack>
    </Alert>
  );
}

function TransitionSummaryView({
  prepared: { staged, issues, summary },
  live,
  names,
  supportsRepos,
  canConfirm,
  confirmedTargets,
  onConfirmTarget
}: {
  prepared: PreparedTransition;
  live: LiveState;
  names: OwnerNames;
  supportsRepos: boolean;
  canConfirm: boolean;
  confirmedTargets: ReadonlySet<string>;
  onConfirmTarget: (key: string, confirmed: boolean) => void;
}) {
  const split = isSplit(staged);
  const archived = emptiedGroups(staged).map((g) => g.name);
  const existingTargets = [
    ...(staged.targetGroup ? [groupKey(staged.targetGroup.id)] : []),
    ...staged.targetProfileIds.map(profileKey)
  ];
  const newRepositories = supportsRepos
    ? staged.newGroups.length + existingTargets.filter((key) => !live.owners.get(key)?.repository).length
    : 0;
  const list = (ids: string[]) => ids.map((id) => names.nameOf(profileKey(id))).join(", ");
  return (
    <Box borderWidth="1px" borderRadius="md" p={3} data-testid="transition-summary">
      <ReportBlock>
        <Heading size="sm">{transitionTitle(staged)}</Heading>
      </ReportBlock>
      <VStack align="stretch" gap={1} fontSize="sm" mt={2}>
        {issues.map((issue) => (
          <Text key={`${issue.kind}:${issue.owner}`} color="fg.error">
            <ReportBlock>{names.nameOf(issue.owner)}</ReportBlock>: {ISSUES[issue.kind]}.
          </Text>
        ))}
        <ReportBlock as="div">
          {destinationLines(staged, names).map((line) => (
            <Text key={line}>{line}</Text>
          ))}
          {archived.length > 0 && <Text>Archive: {archived.join(", ")}</Text>}
        </ReportBlock>
        {summary.changedTarget && (
          <ChangedTargetConfirmation
            target={summary.changedTarget}
            sharesWork={summary.copies.length > 0}
            names={names}
            canConfirm={canConfirm}
            confirmed={confirmedTargets.has(summary.changedTarget.confirmationKey)}
            onConfirm={onConfirmTarget}
          />
        )}
        {newRepositories > 0 && <Text>Repositories to create: {newRepositories}</Text>}
        {summary.copies.map((copy) => (
          <VStack key={copy.owner} align="stretch" gap={1}>
            <Text>
              {split ? "Copy from" : "Import from"} <ReportBlock>{names.nameOf(copy.owner)}</ReportBlock>:{" "}
              {copy.selectionMode === "active_submission" ? "submitted commit" : "latest commit"}{" "}
              <Code>{shortSha(copy.sha)}</Code>
              {copy.branch === null ? (
                ` to ${summary.copyTargets} ${summary.copyTargets === 1 ? "repository" : "repositories"}`
              ) : (
                <>
                  {" "}
                  to branch{" "}
                  <ReportBlock>
                    <Code>{copy.branch}</Code>
                  </ReportBlock>
                  {copy.branch.endsWith(COPY_NUMBER) &&
                    ", because an earlier import has the shorter name. The number is assigned when you publish"}
                </>
              )}
            </Text>
            {copy.changedSinceStaged && (
              <Alert status="warning" role="alert" title="Commit to copy changed since staging">
                <ReportBlock>{names.nameOf(copy.owner)}</ReportBlock> now points to newer commit{" "}
                <Code>{shortSha(copy.sha)}</Code> than the one you saw when you staged this. Review it before
                publishing.
              </Alert>
            )}
          </VStack>
        ))}
        {summary.copies.length === 0 && issues.length === 0 && <Text>No repository contents are copied.</Text>}
        {summary.notCopied.length > 0 && (
          <Text color="fg.warning">
            Not copied, because there was nothing to copy when you staged this:{" "}
            <ReportBlock>{summary.notCopied.map(names.nameOf).join(", ")}</ReportBlock>
          </Text>
        )}
        {summary.targetHasSubmission && (
          <Text>The target group keeps its main branch and its active submission as they are.</Text>
        )}
        {summary.gradingRuns > 0 && <Text>Initial submissions to create: {summary.gradingRuns}</Text>}
        {summary.backupProfileIds.length > 0 && (
          <Text color="fg.warning">
            Own work backed up and replaced: <ReportBlock>{list(summary.backupProfileIds)}</ReportBlock>
          </Text>
        )}
        {staged.keepSoloProfiles.length > 0 && (
          <Text>
            Repository left as it is: <ReportBlock>{list(staged.keepSoloProfiles)}</ReportBlock>
          </Text>
        )}
        {staged.cancelIncompleteReviews && archived.length > 0 && (
          <Text>
            Incomplete review assignments to cancel: {summary.reviewsToCancel} as of this preview (all incomplete
            reviews on archived source groups are cleared when you publish).
          </Text>
        )}
      </VStack>
    </Box>
  );
}
