-- Grading after a group split (#1278, PR 3, stage 1): dispatch reservations, seed submissions, the
-- protected-branch pull request, and the instructor's retries.
--
-- Design: docs/adr/group-split-grading-continuity.md (ADR 4) and
-- docs/adr/group-repo-transitions-semantics.md (ADR 1, section 4.B.5).
--
-- group_repo_transitions_enabled stays false.
--
-- LOCK ORDER. It continues the order of 20261231140000_repository_seeding_and_git_leases.sql:
--   assignment -> assignment_groups -> _seed_target_lock -> repositories -> repository_seed_jobs
--     -> promote advisory lock -> submission_ordinal_counters -> submissions -> submission_ingestion_leases
-- _lock_seed_job_for_dispatch takes everything up to the job, and every function here that also touches a
-- submission takes the job first. reconcile_seed_pull_request_closed updates the repository, so it locks it
-- before the target: wake_repository_seed_jobs_on_repo_ready holds its repository when it asks for the target.
-- _seed_job_is_ingesting locks submissions and leases without the two locks before them, so it never waits for one.
-- A staged regrade preview is refused before the counter: apply_deadline_regrade locks the preview first.
--
-- update_review_assignments_on_submission_deactivation (ADR 4, section 5.1) is not replaced here:
-- 20261231130000 already leaves the reviews in place when the student has joined a group, and already removed the
-- updates that deactivated submissions before a student joined.
--
-- Functions replaced here start from their newest body, named above each one.

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- 1. submissions.seed_job_id
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.submissions
  ADD COLUMN IF NOT EXISTS seed_job_id bigint NULL
    CONSTRAINT submissions_seed_job_id_fkey REFERENCES public.repository_seed_jobs(id) ON DELETE NO ACTION,
  ADD COLUMN IF NOT EXISTS yielded_seed_fallback_job_id bigint NULL;
COMMENT ON COLUMN public.submissions.seed_job_id IS
  'The seed job whose grading created this submission. repository_seed_jobs.resulting_submission_id points back, so the delete paths clear one before they delete the other.';
COMMENT ON COLUMN public.submissions.yielded_seed_fallback_job_id IS
  'Set when seed_repair_sweep activates an earlier yielded seed as a fallback because this newer pending push''s ingestion lease expired. If this push later reclaims or heartbeats and completes before any newer push, newer seed, or manual choice, complete_submission_ingestion_lease replaces the fallback seed.';

-- What one push-direct ingestion of a seed holds, and what is left to do for a seed.
ALTER TABLE public.repository_seed_jobs
  ADD COLUMN IF NOT EXISTS push_direct_claim_token uuid NULL,
  ADD COLUMN IF NOT EXISTS push_direct_claimed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS post_seed_handout_sync_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pr_closed_numbers integer[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS pr_closed_without_merge boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pr_merge_sha text NULL,
  ADD COLUMN IF NOT EXISTS pr_merge_pushed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS pr_merge_left_by_sha jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS yielded_to_pending_submission_id bigint NULL;
CREATE INDEX IF NOT EXISTS idx_repository_seed_jobs_post_seed_handout_sync
  ON public.repository_seed_jobs (target_repository_id) WHERE post_seed_handout_sync_pending;
CREATE INDEX IF NOT EXISTS idx_repository_seed_jobs_yielded_pending
  ON public.repository_seed_jobs (yielded_to_pending_submission_id) WHERE yielded_to_pending_submission_id IS NOT NULL;
COMMENT ON COLUMN public.repository_seed_jobs.push_direct_claim_token IS
  'The request that ingests the current dispatch_generation on an assignment without an autograder. Every new generation clears it.';
COMMENT ON COLUMN public.repository_seed_jobs.post_seed_handout_sync_pending IS
  'The seed is on the default branch and its repository still needs a handout sync queued. enqueue_post_seed_handout_sync clears it.';
COMMENT ON COLUMN public.repository_seed_jobs.pr_closed_numbers IS
  'Pull requests of this seed that were closed before an instructor retried it. They no longer decide its outcome, unless somebody reopens one.';
COMMENT ON COLUMN public.repository_seed_jobs.pr_closed_without_merge IS
  'True when this seed''s pull request was closed without merging. If reopened and merged before a newer seed supersedes it, reconciliation can complete the job and grade it once.';
COMMENT ON COLUMN public.repository_seed_jobs.yielded_to_pending_submission_id IS
  'A newer student submission that was still ingestion_pending when this seed finished grading, causing activation to yield. Cleared once that submission is resolved or abandoned and this seed is re-evaluated.';
COMMENT ON COLUMN public.repository_seed_jobs.pr_merge_sha IS
  'The commit that merged this seed''s pull request, recorded when its push arrives.';
COMMENT ON COLUMN public.repository_seed_jobs.pr_merge_pushed_at IS
  'GitHub''s repository.pushed_at of the push that merged this seed''s pull request, recorded when that push first arrives. A redelivery repeats it, and a later push back to the merge has another time.';
COMMENT ON COLUMN public.repository_seed_jobs.pr_merge_left_by_sha IS
  'For each commit that a push moved the default branch off, when that first happened. Only the time under the merge commit counts: a push back to the merge from then on is the student''s own. Force pushes off other commits are in it because one can arrive before anything has recorded which commit is the merge. At most 20 commits.';

-- The submitter's own choices and pushes, apart from what seeds activate. version counts activations by seeds too,
-- because either one must stop a promotion that is on its way. Only these say that a seed may not replace the active
-- submission: student_promoted_at to every seed ordered before it, student_promotion_version only to one that read it
-- before it grew.
ALTER TABLE public.push_direct_promotion_versions
  ADD COLUMN IF NOT EXISTS student_promotion_version bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS student_promoted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS student_push_event_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS unstamped_push_events jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_manually_selected_submission_id bigint NULL,
  ADD COLUMN IF NOT EXISTS last_manually_selected_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS record_only_push_events jsonb NOT NULL DEFAULT '{}'::jsonb;
COMMENT ON COLUMN public.push_direct_promotion_versions.student_promotion_version IS
  'How often an existing submission was chosen, by a force push back to its commit or by hand, or a push came to one that was active already. Seed activations are not counted. A seed compares it only with what it read just before it checked the branch head.';
COMMENT ON COLUMN public.push_direct_promotion_versions.student_promoted_at IS
  'When an existing submission was last chosen: for a push, when it was made and not when it was delivered. A push to an active submission that no seed made is not a choice and leaves it. A seed ordered before then leaves the active submission alone.';
COMMENT ON COLUMN public.push_direct_promotion_versions.student_push_event_ids IS
  'The last 100 pushes that created or chose a submission, or came to one that was active already, oldest first. Another delivery of one of them changes nothing. Leaves out ids that start with unstamped:.';
COMMENT ON COLUMN public.push_direct_promotion_versions.unstamped_push_events IS
  'The recorded pushes whose id starts with unstamped:, each with the version that recording it produced, or that of another push to the same commit if its delivery came second to create the submission. Keeps the 100 with the highest version. Such an id comes from a Forgejo payload without repository.updated_at, and the same move of the branch made twice has the same one. Another delivery of one of them changes nothing while its id is here. An id is removed once the branch has left its commit, by the same rule as in record_only_push_events. Choosing a submission by hand leaves them, because the branch does not move.';
-- No foreign key, like claimed_run_id: it is only compared, and must not block or slow down deleting the submission.
COMMENT ON COLUMN public.push_direct_promotion_versions.last_manually_selected_submission_id IS
  'The submission that submission_set_active chose last. Null again once a seed activates a submission, or a push creates a graded one or activates one. While it is the active submission, somebody chose it by hand, and a push whose submission it replaced leaves it active. Any other submission that replaced it gives way if the branch head is still the commit of that push.';
COMMENT ON COLUMN public.push_direct_promotion_versions.last_manually_selected_at IS
  'When submission_set_active chose last_manually_selected_submission_id, null when that is. A push made before then does not replace the submission.';
COMMENT ON COLUMN public.push_direct_promotion_versions.record_only_push_events IS
  'Pushes of which a delivery found their submission active, and that are not recorded yet: the id of each, and the version that noting it produced. Keeps the 100 with the highest version. Every delivery of one only records it, as with p_record_only. Recording a push removes its own id. It also removes each id that starts with unstamped:, names another commit than the recorded push, and whose version is not above the one that the webhook read before it checked the branch head: the branch has moved since that push, so a later push can have the same id. Another delivery of a recorded push removes the same ids. Ids of other pushes to the same commit stay, because the branch is still there.';

