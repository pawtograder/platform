import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { toaster } from "@/components/ui/toaster";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { getUserFacingErrorMessage, reportUnexpectedError } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import { Badge, Button, HStack, Link, Text, VStack } from "@chakra-ui/react";
import { useState } from "react";
import type { OwnerNames } from "./transitionFields";
import { groupKey, type OwnerKey, profileKey } from "./transitionPlan";
import type { RetryEligibility, SeedJob } from "./useAssignmentGroupTransitions";

/** Whoever the job copies to. */
export const jobTarget = (job: SeedJob): OwnerKey =>
  job.target_group_id !== null ? groupKey(job.target_group_id) : profileKey(job.target_profile_id ?? "");

/** Whose repository the job copies, or null when it can't be read. */
export function jobSource(job: SeedJob): OwnerKey | null {
  const repository = job.source_repository;
  if (!repository) return null;
  if (repository.assignment_group_id !== null) return groupKey(repository.assignment_group_id);
  return repository.profile_id !== null ? profileKey(repository.profile_id) : null;
}

/**
 * The jobs that say how things are now: the newest copy to each target's default branch, and the newest import from
 * each source. Oldest first.
 */
export function currentJobs(jobs: readonly SeedJob[]): SeedJob[] {
  const newest = new Map<string, SeedJob>();
  for (const job of [...jobs].sort((a, b) => a.id - b.id)) {
    const source = job.mode === "import_branch" ? job.source_repository_id : "";
    newest.set(`${jobTarget(job)}|${job.mode}|${source}`, job);
  }
  return [...newest.values()].sort((a, b) => a.id - b.id);
}

type Palette = "gray" | "blue" | "green" | "orange" | "red" | "purple";
const STATUS: Record<string, [text: string, palette: Palette]> = {
  waiting_for_target: ["Waiting for repo…", "gray"],
  waiting_for_repo: ["Waiting for repo…", "gray"],
  skipped_unchanged: ["Up to date", "green"],
  pr_opened: ["PR opened — merge required", "purple"],
  pr_merged_modified: ["PR merged with edits — manual grading review needed", "orange"],
  target_diverged: ["Target changed — manual review needed", "orange"],
  handout_conflict: ["Handout mismatch — sync source/target first", "orange"],
  cancelled: ["Cancelled (membership changed)", "gray"],
  failed: ["Transfer failed", "red"]
};
const GRADING: Record<string, [text: string, palette: Palette]> = {
  reserved: ["Reserved", "gray"],
  dispatched: ["Dispatched", "blue"],
  dispatch_uncertain: ["Uncertain", "orange"],
  ingesting: ["Ingesting", "blue"],
  completed: ["Complete", "green"],
  failed: ["Failed", "red"]
};

/** A copy that can only be retried, if the database still accepts it. */
const transferStopped = (job: SeedJob) => ["failed", "handout_conflict", "target_diverged"].includes(job.status);
/** Grading that is not over. Whether it is stuck or still running is for the database to say. */
const gradingUnfinished = (job: SeedJob) =>
  job.trigger_submission && !["not_requested", "completed"].includes(job.submission_dispatch_status);

/** Whether it makes sense to ask the database if the job can be retried. */
export const mayBeRetried = (job: SeedJob): boolean => transferStopped(job) || gradingUnfinished(job);

/**
 * The retry that get_assignment_seed_job_retry_eligibility allows, or null. The job's own status is compared too: it
 * arrives by broadcast, before the next answer about its retries.
 */
export function allowedRetry(job: SeedJob, eligibility: RetryEligibility): "transfer" | "grading" | null {
  const allowed = eligibility.get(job.id);
  if (allowed?.can_retry_transfer && transferStopped(job)) return "transfer";
  return allowed?.can_retry_dispatch && gradingUnfinished(job) ? "grading" : null;
}

/** How far a copy is, and the grading run that follows it. */
export function SeedJobStatusBadge({
  job,
  names,
  submissionUrl
}: {
  job: SeedJob;
  names: Pick<OwnerNames, "nameOf">;
  submissionUrl: (submissionId: number) => string;
}) {
  const source = jobSource(job);
  const importing = job.mode === "import_branch";
  const grading = job.trigger_submission ? GRADING[job.submission_dispatch_status] : undefined;
  const [text, palette] = STATUS[job.status] ?? [importing ? "Importing branches…" : "Copying repo…", "blue" as const];
  return (
    <HStack gap={1} wrap="wrap" data-testid={`seed-job-${job.id}`}>
      {job.status === "completed" ? (
        <ReportBlock>
          <Badge colorPalette="green">
            {importing
              ? `Branches imported: ${job.target_branch ?? ""}`
              : `Copied from ${source ? names.nameOf(source) : "another repository"}`}
          </Badge>
        </ReportBlock>
      ) : job.status === "pr_opened" && job.pr_url ? (
        <ReportBlock>
          <Link href={job.pr_url} target="_blank" rel="noopener noreferrer">
            <Badge colorPalette={palette}>{text}</Badge>
          </Link>
        </ReportBlock>
      ) : (
        <Badge colorPalette={palette}>{text}</Badge>
      )}
      {grading &&
        (job.submission_dispatch_status === "completed" && job.resulting_submission_id !== null ? (
          <Link href={submissionUrl(job.resulting_submission_id)}>
            <Badge colorPalette={grading[1]}>Grading: {grading[0]}</Badge>
          </Link>
        ) : (
          <Badge colorPalette={grading[1]}>Grading: {grading[0]}</Badge>
        ))}
    </HStack>
  );
}

/** Retry Transfer or Retry Grading, where the database would accept it. */
export function SeedJobRetryButtons({
  job,
  eligibility,
  onRetried
}: {
  job: SeedJob;
  eligibility: RetryEligibility;
  onRetried: () => Promise<void>;
}) {
  const errorRole = useStaffErrorRole();
  const [retrying, setRetrying] = useState(false);
  const allowed = allowedRetry(job, eligibility);
  if (allowed === null) return null;
  const transfer = allowed === "transfer";

  const retry = async () => {
    setRetrying(true);
    try {
      const { error } = await createClient().rpc(
        transfer ? "retry_repository_seed_job" : "retry_repository_seed_dispatch",
        { p_seed_job_id: job.id }
      );
      if (error) throw error;
      toaster.create({ title: transfer ? "Transfer queued again" : "Grading queued again", type: "success" });
    } catch (e) {
      // 42501, 55000 and P0002: not allowed, or the job or its group changed in the meantime.
      reportUnexpectedError(
        e,
        { operation: transfer ? "retry_repository_seed_job" : "retry_repository_seed_dispatch", seed_job_id: job.id },
        { expected: ["42501", "55000", "P0002"] }
      );
      toaster.create({
        title: transfer ? "The transfer could not be retried" : "Grading could not be retried",
        description: getUserFacingErrorMessage(e, { role: errorRole }),
        type: "error"
      });
    }
    // After a refusal too: this page was out of date. The broadcast brings the change if this fails.
    await onRetried().catch(() => {});
    setRetrying(false);
  };
  return (
    <Button size="xs" variant="outline" loading={retrying} onClick={retry}>
      {transfer ? "Retry Transfer" : "Retry Grading"}
    </Button>
  );
}

/**
 * The copies to one group or student, or from one. Finished imports share one line. Renders nothing when there are
 * none.
 */
export function SeedJobList({
  jobs,
  names,
  submissionUrl,
  eligibility,
  onRetried
}: {
  jobs: readonly SeedJob[];
  names: Pick<OwnerNames, "nameOf">;
  submissionUrl: (submissionId: number) => string;
  /** From useAssignmentGroupTransitions. Empty for those who can't retry anything. */
  eligibility: RetryEligibility;
  onRetried: () => Promise<void>;
}) {
  const imported = jobs.filter((j) => j.mode === "import_branch" && j.status === "completed");
  const others = jobs.filter((j) => !imported.includes(j));
  if (jobs.length === 0) return null;
  return (
    <VStack align="flex-start" gap={1}>
      {others.map((job) => (
        <VStack key={job.id} align="flex-start" gap={1}>
          <HStack gap={1} wrap="wrap">
            <SeedJobStatusBadge job={job} names={names} submissionUrl={submissionUrl} />
            <SeedJobRetryButtons job={job} eligibility={eligibility} onRetried={onRetried} />
          </HStack>
          <JobNotes job={job} />
        </VStack>
      ))}
      {imported.length > 0 && (
        <ReportBlock>
          <Badge colorPalette="green" whiteSpace="normal">
            Branches imported: {imported.map((j) => j.target_branch).join(", ")}
          </Badge>
        </ReportBlock>
      )}
      {imported.map((job) => (
        <JobNotes key={job.id} job={job} />
      ))}
    </VStack>
  );
}

/** What went wrong, and where a student's own work was kept. */
function JobNotes({ job }: { job: SeedJob }) {
  const finished = job.status === "completed" || job.status === "pr_opened";
  return (
    <>
      {[job.error, job.warning, job.submission_dispatch_error].map(
        (note, i) =>
          note && (
            <ReportBlock key={i}>
              <Text fontSize="xs" color="fg.muted">
                {note}
              </Text>
            </ReportBlock>
          )
      )}
      {finished && job.backup_branch && (
        <Text fontSize="xs" color="fg.muted">
          Earlier work is on {job.backup_branch}
        </Text>
      )}
    </>
  );
}
