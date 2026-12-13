-- #1270: Create submissions could overwrite a Retry that was already running. Grader B clicks Retry
-- processing on an errored batch, so it goes back to 'ocr'. Grader A's Scans page doesn't refresh an
-- errored batch and still offers Create. enqueue_exam_finalize didn't check the status: it queued
-- A's confirmed exams and set 'finalizing' over 'ocr'. Retry's match job then did nothing (the worker
-- matches only from uploaded, ocr or matching), the confirmed exams finalized and the batch
-- completed. The exams B's Retry was going to send back to review could no longer be matched, and
-- Retry refuses a completed batch.
--
-- This refuses the transition itself: a batch can't move to 'finalizing' from uploaded, ocr or
-- matching, that is, before it has been processed or while a run is processing it. Checked on the
-- row update rather than inside enqueue_exam_finalize so it holds whichever definition of that
-- function is installed (#1308 redefines it) and for any other writer. The update waits for the row
-- lock enqueue_exam_process_batch holds until Retry commits, then sees 'ocr', so Create after Retry
-- is refused; Retry after Create reads 'finalizing' and is refused by its own guard (#1329). A refusal
-- rolls back the whole RPC, including the finalize messages it queued.
--
-- Still allowed: finalizing from review (the normal path), from error (Create finishes the confirmed
-- exams of a batch whose finalize gave up) and from completed (resuming a finalize that crashed
-- before stamping finalized_at). Rollback: drop the trigger and the function.

create or replace function public.exam_scan_batch_refuse_finalize_before_review()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Batch % is still being processed (status %); create submissions once it is back in review',
    old.id, old.status;
end;
$$;
revoke all on function public.exam_scan_batch_refuse_finalize_before_review() from public, anon, authenticated;

drop trigger if exists trg_exam_scan_batch_refuse_finalize_before_review on public.exam_scan_batches;
create trigger trg_exam_scan_batch_refuse_finalize_before_review
  before update of status on public.exam_scan_batches
  for each row
  when (new.status = 'finalizing' and old.status in ('uploaded', 'ocr', 'matching'))
  execute function public.exam_scan_batch_refuse_finalize_before_review();
