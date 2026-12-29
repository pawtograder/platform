-- #1474: Tie Auto-extract jobs to the template pages they were drawn from.
--
-- Previously, exam_template_extraction_jobs only recorded exam_id. Replacing a template upserts the
-- same exam row and deletes/reinserts exam_template_pages with fresh identity ids, so an extraction
-- that succeeded before the replacement (or was already running and succeeded after it) stayed the
-- newest job for the exam and could be offered and imported onto the new template's pages.
--
-- Two complementary guards cover both directions:
--   1. Every job records the ordered array of exam_template_pages.id values it belongs to
--      (template_page_ids). Both the worker and the editor reject any job whose template_page_ids
--      does not match the exam's current pages (including legacy rows where template_page_ids is
--      null).
--   2. Deleting rows from exam_template_pages immediately marks any live (queued/running)
--      extraction job for that exam as failed, freeing the one-live-per-exam unique index and
--      fencing out any in-flight worker (whose writes are gated on status = 'running').

alter table public.exam_template_extraction_jobs
  add column if not exists template_page_ids bigint[];

create or replace function public.exam_fail_live_extraction_jobs_on_template_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.exam_template_extraction_jobs
     set status = 'failed',
         error = 'The exam template was replaced while Auto-extract was running. Run Auto-extract again.',
         finished_at = now()
   where exam_id in (select distinct exam_id from old_rows)
     and status in ('queued', 'running');
  return null;
end;
$$;
revoke all on function public.exam_fail_live_extraction_jobs_on_template_delete() from public;

drop trigger if exists exam_template_pages_fail_live_extraction_jobs_on_delete on public.exam_template_pages;
create trigger exam_template_pages_fail_live_extraction_jobs_on_delete
  after delete on public.exam_template_pages
  referencing old table as old_rows
  for each statement
  execute function public.exam_fail_live_extraction_jobs_on_template_delete();

drop function if exists public.enqueue_exam_template_extraction(bigint);

create or replace function public.enqueue_exam_template_extraction(
  p_exam_id bigint,
  p_expected_template_page_ids bigint[] default null
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_class_id bigint;
  v_num_pages integer;
  v_template_page_ids bigint[];
  v_job_id bigint;
begin
  select class_id, num_pages into v_class_id, v_num_pages from public.exams where id = p_exam_id;
  if v_class_id is null then
    raise exception 'Exam % not found', p_exam_id;
  end if;

  -- Staff check first, before any lock is taken, so a non-staff caller cannot make staff wait.
  -- auth.uid() is null for a service-role call (the CLI), which is trusted as elsewhere.
  if auth.uid() is not null and not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid() and up.class_id = v_class_id
      and up.role in ('instructor', 'grader')
  ) then
    raise exception 'Access denied: staff only';
  end if;

  perform public.exam_reclaim_stale_extraction_jobs(p_exam_id);

  -- Lock the exam row so two concurrent calls serialize here. The second then sees the first's
  -- committed job below instead of racing it to the insert.
  select num_pages into v_num_pages from public.exams where id = p_exam_id for update;

  -- Snapshot the current template page ids in deterministic order (#1474). exam_template_pages
  -- rows are deleted and recreated with fresh identity ids on every template replacement, so this
  -- ordered id array uniquely identifies the template pages this extraction belongs to.
  select coalesce(array_agg(id order by page_number, id), '{}'::bigint[])
    into v_template_page_ids
    from public.exam_template_pages
   where exam_id = p_exam_id;
  if coalesce(array_length(v_template_page_ids, 1), 0) = 0 then
    raise exception 'Exam % has no template pages to extract; upload a template first', p_exam_id;
  end if;
  if v_num_pages > 0 and array_length(v_template_page_ids, 1) < v_num_pages then
    raise exception 'Exam % template upload is incomplete (% of % pages uploaded); wait for the upload to finish or re-upload the template',
      p_exam_id, array_length(v_template_page_ids, 1), v_num_pages;
  end if;

  -- Reject stale editors before creating a job or dispatching a paid Gemini run (#1474).
  if p_expected_template_page_ids is not null
     and v_template_page_ids is distinct from p_expected_template_page_ids then
    raise exception 'The exam template was replaced. Reload the page to run Auto-extract on the current template.';
  end if;

  -- Any live job drawn from a different template (for example, pages added without a delete, or a
  -- pre-migration row with null template_page_ids) cannot satisfy the current template and must not
  -- block a fresh run via the one-live-per-exam partial unique index.
  update public.exam_template_extraction_jobs
     set status = 'failed',
         error = case
           when template_page_ids is null or cardinality(template_page_ids) = 0
             then 'Extraction was started before template-version tracking was deployed; please re-run Auto-extract.'
           else 'The exam template changed while Auto-extract was running. Run Auto-extract again.'
         end,
         finished_at = now()
   where exam_id = p_exam_id
     and status in ('queued', 'running')
     and template_page_ids is distinct from v_template_page_ids;

  select id into v_job_id
    from public.exam_template_extraction_jobs
   where exam_id = p_exam_id and status in ('queued', 'running')
   order by created_at desc, id desc
   limit 1;
  if v_job_id is not null then
    return v_job_id;
  end if;

  insert into public.exam_template_extraction_jobs (exam_id, class_id, created_by, template_page_ids)
  values (p_exam_id, v_class_id, auth.uid(), v_template_page_ids)
  returning id into v_job_id;

  perform pgmq_public.send('exam_processing', jsonb_build_object(
    'method', 'extract_template', 'class_id', v_class_id,
    'args', jsonb_build_object('job_id', v_job_id)));

  -- Best-effort immediate kick; the cron invoker drains the queue regardless.
  begin
    perform public.call_edge_function_internal(
      '/functions/v1/exam-async-worker', 'POST',
      '{"Content-type":"application/json","x-supabase-webhook-source":"exam-async-worker"}'::jsonb,
      '{}'::jsonb, 3000, null, null, null, null, null);
  exception when others then null;
  end;

  return v_job_id;
end;
$$;
revoke all on function public.enqueue_exam_template_extraction(bigint, bigint[]) from public;
grant execute on function public.enqueue_exam_template_extraction(bigint, bigint[]) to authenticated, service_role;
