-- Paper Exams DB/RLS Guards (#1422, #1074, #1423)
--
-- 1) #1422: Enforce the course `exams` feature flag inside enqueue_exam_process_batch,
--    enqueue_exam_finalize, and enqueue_exam_template_extraction so turning the flag off
--    immediately stops staff (already-open tabs, direct RPC calls, or service-role callers)
--    from queuing new OCR/match/finalize/extraction work onto `exam_processing`.
-- 2) #1074 (ADR 0003: C + B + F): Lock down public.exam_question_regions so writes cannot
--    bypass exam_upsert_questions_and_regions, cannot mutate regions once an assignment has
--    submissions, and cannot store out-of-bounds normalized coordinates or page numbers
--    outside 1..exams.num_pages.
-- 3) #1423: Add public.exam_scan_batches.status_changed_at, backfilled from created_at and
--    maintained by a trigger whenever status changes, so stuck-batch monitoring measures time
--    in the active stage rather than total batch age.

-- ---------------------------------------------------------------------------
-- 1) #1422: Course `exams` feature flag check on exam enqueue RPCs
-- ---------------------------------------------------------------------------

-- Strict course feature flag reader matching courseFeatureEffectiveEnabled(features, 'exams', false)
-- in lib/courseFeatures.ts and supabase/functions/_shared/courseFeatures.ts (and mirroring
-- discord_student_join_enabled): classes.features is unconstrained jsonb; non-array values,
-- missing entries, or non-boolean `enabled` values fall back to false, and the first matching
-- entry in array order decides.
create or replace function public.exams_feature_enabled(p_class_id bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (
      select case when jsonb_typeof(elem.f -> 'enabled') = 'boolean' then (elem.f -> 'enabled')::boolean end
      from public.classes c,
           lateral jsonb_array_elements(
             case when jsonb_typeof(c.features) = 'array' then c.features else '[]'::jsonb end
           ) with ordinality as elem(f, ord)
      where c.id = p_class_id
        and elem.f ->> 'name' = 'exams'
      order by elem.ord
      limit 1
    ),
    false
  );
$$;

comment on function public.exams_feature_enabled(bigint) is
  'True when a course has opted in to paper exams (classes.features entry {"name":"exams","enabled":true}). Defaults false.';

revoke all on function public.exams_feature_enabled(bigint) from public, anon, authenticated;
grant execute on function public.exams_feature_enabled(bigint) to service_role;

-- Preserves all guards from 20261216040000_exam_process_batch_reject_review.sql (status allow-list
-- ('uploaded', 'error') under FOR UPDATE lock, pages_per_exam vs num_pages, persisted page count)
-- and adds the course `exams` feature flag check right after the staff role check.
create or replace function public.enqueue_exam_process_batch(p_batch_id bigint)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_class_id bigint;
  v_count integer := 0;
  v_page_count integer;
  v_total_pages integer;
  v_pages_per_exam integer;
  v_num_pages integer;
  v_status text;
  rec record;
begin
  select class_id into v_class_id from public.exam_scan_batches where id = p_batch_id;
  if v_class_id is null then
    raise exception 'Batch % not found', p_batch_id;
  end if;
  if auth.uid() is not null and not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid() and up.class_id = v_class_id and up.role in ('instructor','grader')
  ) then
    raise exception 'Access denied: staff only';
  end if;

  -- Serialize with merge_class_feature (which locks classes FOR UPDATE) so an enqueue cannot
  -- observe exams=true and still push jobs after a concurrent flag rollback has committed.
  -- FOR SHARE allows concurrent enqueues in the same class to run in parallel.
  perform 1 from public.classes where id = v_class_id for share;
  if not public.exams_feature_enabled(v_class_id) then
    raise exception 'Paper exams are not enabled for this course';
  end if;

  -- Lock the batch and refuse unless it is awaiting first processing ('uploaded') or failed ('error').
  -- A second concurrent call waits here for the first to commit, then reads the 'ocr' it set and stops.
  -- 'review' is refused so a stale tab cannot re-spend Vision/Gemini calls or overwrite unconfirmed
  -- student matches. A batch can't stay stuck in ocr or matching: a killed worker's message is
  -- redelivered after its visibility timeout, and after PGMQ_MAX_READ_CT reads the worker sets error.
  select status into v_status from public.exam_scan_batches where id = p_batch_id for update;
  if v_status in ('ocr', 'matching', 'finalizing') then
    raise exception 'Batch % is already being processed (status %)', p_batch_id, v_status;
  end if;
  if v_status = 'review' then
    raise exception 'This batch has already been processed and is ready for review. Reload the page to inspect matches.';
  end if;
  if v_status = 'completed' then
    raise exception 'Batch % is completed; its exams have already been turned into submissions', p_batch_id;
  end if;
  if v_status not in ('uploaded', 'error') then
    raise exception 'Batch % cannot be processed in status %', p_batch_id, v_status;
  end if;

  -- Refuse to process a batch whose pages are not all persisted. uploadExamScanBatch inserts the
  -- batch row (with the full total_pages) before uploading pages, so a failure part-way leaves a
  -- processable batch holding only a prefix -- and matching would then split exams from a short
  -- page list and produce wrong student submissions. Checked here rather than only in the UI so
  -- it also holds for a direct RPC call and for the 'error' retry path.
  select count(*) into v_page_count from public.exam_scan_pages where batch_id = p_batch_id;
  select total_pages, pages_per_exam into v_total_pages, v_pages_per_exam
    from public.exam_scan_batches where id = p_batch_id;

  -- pages_per_exam must span the whole template. Staff pick it by hand, and a value below the
  -- template's page count still divides an even scan cleanly -- so pages from different students
  -- get grouped into one exam, and regions on the template pages beyond the chosen count are
  -- skipped during finalization. Checked against the exam rather than trusting any positive
  -- integer. (num_pages = 0 means the template has not been rasterized yet, so there is nothing
  -- to compare against.)
  select num_pages into v_num_pages from public.exams e
    join public.exam_scan_batches b on b.exam_id = e.id where b.id = p_batch_id;
  if coalesce(v_num_pages, 0) > 0 and v_pages_per_exam is distinct from v_num_pages then
    raise exception
      'Batch % is set to % page(s) per exam but the template has % page(s); correct pages-per-exam before processing',
      p_batch_id, v_pages_per_exam, v_num_pages;
  end if;
  if v_page_count is distinct from v_total_pages then
    raise exception 'Batch % has % of % scan pages persisted; re-upload the scan before processing',
      p_batch_id, v_page_count, v_total_pages;
  end if;

  update public.exam_scan_batches set status = 'ocr', error = null where id = p_batch_id;

  -- one OCR job per scan page
  for rec in select id from public.exam_scan_pages where batch_id = p_batch_id order by page_index loop
    perform pgmq_public.send('exam_processing', jsonb_build_object(
      'method', 'process_page', 'class_id', v_class_id, 'batch_id', p_batch_id,
      'args', jsonb_build_object('scan_page_id', rec.id)));
    v_count := v_count + 1;
  end loop;

  -- one match job for the batch (groups pages into scanned submissions, reads identity)
  perform pgmq_public.send('exam_processing', jsonb_build_object(
    'method', 'match', 'class_id', v_class_id, 'batch_id', p_batch_id,
    'args', jsonb_build_object('batch_id', p_batch_id)));

  -- best-effort immediate kick; the cron invoker drains the queue regardless
  begin
    perform public.call_edge_function_internal(
      '/functions/v1/exam-async-worker', 'POST',
      '{"Content-type":"application/json","x-supabase-webhook-source":"exam-async-worker"}'::jsonb,
      '{}'::jsonb, 3000, null, null, null, null, null);
  exception when others then null;
  end;

  return v_count;
end;
$$;
revoke all on function public.enqueue_exam_process_batch(bigint) from public, anon;
grant execute on function public.enqueue_exam_process_batch(bigint) to authenticated, service_role;

-- Preserves all duplicate/active-submission checks from 20261107120000_exam_grading.sql and adds
-- the course `exams` feature flag check right after the staff role check.
create or replace function public.enqueue_exam_finalize(p_batch_id bigint)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_class_id bigint;
  v_count integer := 0;
  rec record;
begin
  select class_id into v_class_id from public.exam_scan_batches where id = p_batch_id;
  if v_class_id is null then
    raise exception 'Batch % not found', p_batch_id;
  end if;
  if auth.uid() is not null and not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid() and up.class_id = v_class_id and up.role in ('instructor','grader')
  ) then
    raise exception 'Access denied: staff only';
  end if;

  -- Serialize with merge_class_feature (which locks classes FOR UPDATE) so an enqueue cannot
  -- observe exams=true and still push jobs after a concurrent flag rollback has committed.
  -- FOR SHARE allows concurrent enqueues in the same class to run in parallel.
  perform 1 from public.classes where id = v_class_id for share;
  if not public.exams_feature_enabled(v_class_id) then
    raise exception 'Paper exams are not enabled for this course';
  end if;

  -- Refuse to start when two scanned exams are confirmed for the SAME student. The match-review
  -- selector permits it (two papers can be read as the same person), and each finalize inserts
  -- an ACTIVE individual submission -- so the first succeeds and the second violates
  -- submissions_one_active_individual_per_student, which retries and finally errors a batch
  -- that is already half finalized. Caught up front, while the batch is still wholly
  -- unfinalized and staff can fix the duplicate in review, since what SHOULD happen to a
  -- genuine duplicate scan (replace? keep both? merge?) is a product decision, not something
  -- to guess at inside a retry loop.
  if exists (
    select 1
    from public.exam_scanned_submissions ss
    where ss.batch_id = p_batch_id
      and ss.match_status = 'confirmed'
      and ss.matched_profile_id is not null
    group by ss.matched_profile_id
    having count(*) > 1
  ) then
    raise exception
      'Batch % has more than one confirmed exam for the same student; resolve the duplicate matches in review before creating submissions',
      p_batch_id;
  end if;

  -- Also reject when a confirmed student ALREADY has an active submission from an earlier
  -- batch. The in-batch duplicate check above groups only within p_batch_id, so a re-scan batch
  -- containing a student who was already finalized would partially finalize everyone else and
  -- then fail on that one insert against
  -- submissions_one_active_individual_per_student, DLQ the message and error the batch. Caught
  -- here for the same reason as the in-batch case: whether a re-scan should REPLACE the earlier
  -- submission or be refused is a product decision, and guessing it inside a retry loop is how
  -- you silently overwrite a student's graded exam.
  if exists (
    select 1
    from public.exam_scanned_submissions ss
    join public.exams e on e.id = ss.exam_id
    join public.submissions sub
      on sub.assignment_id = e.assignment_id
     and sub.profile_id = ss.matched_profile_id
     and sub.is_active
     and sub.assignment_group_id is null
    where ss.batch_id = p_batch_id
      and ss.match_status = 'confirmed'
      and ss.matched_profile_id is not null
      and ss.finalized_at is null
      and sub.id is distinct from ss.submission_id
  ) then
    raise exception
      'Batch % contains a confirmed exam for a student who already has an active submission for this assignment; resolve the duplicate (or remove the earlier submission) before creating submissions',
      p_batch_id;
  end if;

  -- Re-enqueue every confirmed submission that is not yet finalized. finalized_at is the
  -- crash-safety signal: a submission whose finalize crashed before completing (finalized_at
  -- still NULL, whether or not a partial submission/artifact exists) is picked back up here,
  -- as is one that never started.
  for rec in select ss.id from public.exam_scanned_submissions ss
             where ss.batch_id = p_batch_id and ss.match_status = 'confirmed'
               and ss.finalized_at is null loop
    perform pgmq_public.send('exam_processing', jsonb_build_object(
      'method', 'finalize', 'class_id', v_class_id, 'batch_id', p_batch_id,
      'args', jsonb_build_object('scanned_submission_id', rec.id)));
    v_count := v_count + 1;
  end loop;

  -- Only flip into 'finalizing' when there is actually work; otherwise leave the batch's
  -- status untouched (e.g. an already-'completed' batch stays completed) so a redundant
  -- finalize click can't strand it.
  if v_count > 0 then
    update public.exam_scan_batches set status = 'finalizing', error = null where id = p_batch_id;

    -- best-effort immediate kick; the cron invoker drains the queue regardless
    begin
      perform public.call_edge_function_internal(
        '/functions/v1/exam-async-worker', 'POST',
        '{"Content-type":"application/json","x-supabase-webhook-source":"exam-async-worker"}'::jsonb,
        '{}'::jsonb, 3000, null, null, null, null, null);
    exception when others then null;
    end;
  end if;

  return v_count;
end;
$$;
revoke all on function public.enqueue_exam_finalize(bigint) from public, anon;
grant execute on function public.enqueue_exam_finalize(bigint) to authenticated, service_role;

-- Re-creates the two-argument enqueue_exam_template_extraction(bigint, bigint[]) from
-- 20261220020000_exam_extraction_template_identity.sql (#1474: template_page_ids snapshot,
-- incomplete-upload and stale-editor checks, mismatched live-job reclaim) verbatim, and adds the
-- course `exams` feature flag check right after the staff role check (before reclaiming jobs,
-- locking, or queuing). The single-argument overload was dropped by 20261220020000; the drop below
-- is a no-op safety net so PostgREST `{p_exam_id}` calls never see two candidates
-- ("function is not unique").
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

  -- Serialize with merge_class_feature (FOR UPDATE on classes) without blocking parallel enqueues.
  perform 1 from public.classes where id = v_class_id for share;
  if not public.exams_feature_enabled(v_class_id) then
    raise exception 'Paper exams are not enabled for this course';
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
revoke all on function public.enqueue_exam_template_extraction(bigint, bigint[]) from public, anon;
grant execute on function public.enqueue_exam_template_extraction(bigint, bigint[]) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2) #1074 (ADR 0003: C + B + F): Lock down public.exam_question_regions
-- ---------------------------------------------------------------------------

-- Option C: REVOKE ALL + GRANT SELECT on exam_question_regions (drops TRUNCATE too, and binds
-- service_role as well as authenticated/anon). All legitimate writes go through
-- exam_upsert_questions_and_regions (SECURITY DEFINER, owned by postgres). Also drop the now-dead
-- FOR ALL instructor write policy so RLS matches the table grants.
drop policy if exists exam_question_regions_instructor_write on public.exam_question_regions;
revoke all on table public.exam_question_regions from public, anon, authenticated, service_role;
grant select on table public.exam_question_regions to authenticated, service_role;

-- Option F (row-local half): normalized 0..1 bounding box and 1-based page_number.
-- First snap any pre-existing edge-aligned rows that overshot 1 by IEEE-754 float dust (e.g., JS
-- `1 - 0.18 === 0.8200000000000001`, which sums to 1.0000000000000001 in Postgres exact numeric)
-- so applying the CHECK constraint does not reject valid existing editor boxes.
update public.exam_question_regions
   set width = case
         when x >= 0 and x < 1 and width > 0 and x + width > 1 and x + width <= 1.000000001
           then 1 - x
         else width
       end,
       height = case
         when y >= 0 and y < 1 and height > 0 and y + height > 1 and y + height <= 1.000000001
           then 1 - y
         else height
       end
 where (x >= 0 and x < 1 and width > 0 and x + width > 1 and x + width <= 1.000000001)
    or (y >= 0 and y < 1 and height > 0 and y + height > 1 and y + height <= 1.000000001);

-- Note: in Postgres numeric, NaN <= 1 and Infinity <= 1 are both false, so this also rejects
-- non-finite numerics. Added NOT VALID (matching 20260811130300_rubric_points_non_negative.sql)
-- so every subsequent INSERT and UPDATE is strictly enforced without letting a pre-existing
-- legacy/QA out-of-bounds row abort a production deploy.
alter table public.exam_question_regions drop constraint if exists exam_question_regions_bounds_check;
alter table public.exam_question_regions
  add constraint exam_question_regions_bounds_check
  check (
    page_number >= 1
    and x >= 0 and y >= 0
    and width > 0 and height > 0
    and x + width <= 1
    and y + height <= 1
  ) not valid;

-- Option B + Option F (cross-table half): enforce submission immutability and 1..exams.num_pages
-- in the schema so even a future SECURITY DEFINER function cannot move/delete regions after
-- submissions exist or place a region on a page the template does not have.
create or replace function public.exam_question_regions_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old_assignment_id bigint;
  v_new_assignment_id bigint;
  v_num_pages integer;
  v_submission_count integer;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    select e.assignment_id into v_old_assignment_id
      from public.exams e
     where e.id = old.exam_id;
  end if;

  if tg_op in ('INSERT', 'UPDATE') then
    select e.assignment_id into v_new_assignment_id
      from public.exams e
     where e.id = new.exam_id;
    if v_new_assignment_id is null then
      raise exception 'Exam % not found', new.exam_id
        using errcode = 'foreign_key_violation';
    end if;
  end if;

  -- Lock parent assignment(s) in ascending id order FOR UPDATE before reading submissions or
  -- exams.num_pages, matching exam_upsert_questions_and_regions and exams_guard_regions, and
  -- serializing against concurrent exam_create_submission / quiz_submit (which take FOR KEY SHARE
  -- on assignments).
  if v_old_assignment_id is not null and v_new_assignment_id is not null
     and v_old_assignment_id <> v_new_assignment_id then
    perform 1 from public.assignments
     where id in (v_old_assignment_id, v_new_assignment_id)
     order by id
     for update;
  elsif coalesce(v_new_assignment_id, v_old_assignment_id) is not null then
    perform 1 from public.assignments
     where id = coalesce(v_new_assignment_id, v_old_assignment_id)
     for update;
  end if;

  if v_old_assignment_id is not null then
    select count(*) into v_submission_count
      from public.submissions
     where assignment_id = v_old_assignment_id;
    if v_submission_count > 0 then
      raise exception
        'Assignment % already has % submission(s); exam question regions can no longer be changed',
        v_old_assignment_id, v_submission_count
        using errcode = 'check_violation';
    end if;
  end if;

  if v_new_assignment_id is not null and v_new_assignment_id is distinct from v_old_assignment_id then
    select count(*) into v_submission_count
      from public.submissions
     where assignment_id = v_new_assignment_id;
    if v_submission_count > 0 then
      raise exception
        'Assignment % already has % submission(s); exam question regions can no longer be changed',
        v_new_assignment_id, v_submission_count
        using errcode = 'check_violation';
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  -- Normalize edge-aligned IEEE-754 float dust (e.g., JS `x = 0.18, width = 1 - 0.18 =
  -- 0.8200000000000001` from RegionEditor/padRegions) before table CHECK constraints run.
  -- Genuine out-of-bounds values (> 1 + 1e-9) remain untouched and are rejected by CHECK.
  if new.x >= 0 and new.x < 1 and new.width > 0
     and new.x + new.width > 1 and new.x + new.width <= 1.000000001 then
    new.width := 1 - new.x;
  end if;
  if new.y >= 0 and new.y < 1 and new.height > 0
     and new.y + new.height > 1 and new.y + new.height <= 1.000000001 then
    new.height := 1 - new.y;
  end if;

  -- Page bounds check against exams.num_pages (ADR 0003 Option F). Serialized with
  -- exams_guard_regions via the assignments FOR UPDATE lock above (no lock on exams needed,
  -- avoiding lock-order inversion with UPDATE public.exams).
  select e.num_pages into v_num_pages
    from public.exams e
   where e.id = new.exam_id;

  if v_num_pages is null or v_num_pages < 1 or new.page_number < 1 or new.page_number > v_num_pages then
    raise exception
      'Region page_number % is out of bounds for exam % (template has % page(s))',
      new.page_number, new.exam_id, coalesce(v_num_pages, 0)
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;
revoke all on function public.exam_question_regions_guard() from public, anon, authenticated;

drop trigger if exists trg_exam_question_regions_guard on public.exam_question_regions;
create trigger trg_exam_question_regions_guard
  before insert or update or delete on public.exam_question_regions
  for each row execute function public.exam_question_regions_guard();

-- Guard parent public.exams mutations that would otherwise bypass exam_question_regions_guard:
--   1) DELETE FROM public.exams cascades to exam_question_regions AFTER the exams row is already
--      gone, so a direct exam delete could wipe regions even when submissions exist.
--   2) Reassigning exams.assignment_id to another draft assignment would make region guards check
--      the draft assignment's empty submission set instead of the submitted assignment.
--   3) Reducing exams.num_pages (e.g., replacing a draft template with a shorter PDF via
--      exam_create) could otherwise leave existing regions pointing past exams.num_pages. On a
--      draft (0 submissions) we prune the now-out-of-range regions; once submissions exist,
--      reducing num_pages below existing regions is refused.
create or replace function public.exams_guard_regions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_submission_count integer;
begin
  if tg_op = 'DELETE' then
    perform 1 from public.assignments where id = old.assignment_id for update;
    select count(*) into v_submission_count
      from public.submissions
     where assignment_id = old.assignment_id;
    if v_submission_count > 0 then
      raise exception
        'Assignment % already has % submission(s); exam cannot be deleted',
        old.assignment_id, v_submission_count
        using errcode = 'check_violation';
    end if;
    return old;
  end if;

  if tg_op = 'UPDATE' and new.assignment_id is distinct from old.assignment_id then
    raise exception
      'Exam % cannot be reassigned to a different assignment',
      old.id
      using errcode = 'check_violation';
  end if;

  if tg_op = 'UPDATE' and new.num_pages < old.num_pages then
    perform 1 from public.assignments where id = old.assignment_id for update;
    if exists (
      select 1 from public.exam_question_regions r
       where r.exam_id = old.id
         and r.page_number > new.num_pages
    ) then
      select count(*) into v_submission_count
        from public.submissions
       where assignment_id = old.assignment_id;
      if v_submission_count > 0 then
        raise exception
          'Assignment % already has % submission(s); exam page count cannot be reduced below existing regions',
          old.assignment_id, v_submission_count
          using errcode = 'check_violation';
      end if;
      delete from public.exam_question_regions
       where exam_id = old.id
         and page_number > new.num_pages;
    end if;
  end if;

  return new;
end;
$$;
revoke all on function public.exams_guard_regions() from public, anon, authenticated;

drop trigger if exists trg_exams_guard_regions on public.exams;
create trigger trg_exams_guard_regions
  before update of assignment_id, num_pages or delete on public.exams
  for each row execute function public.exams_guard_regions();

-- ---------------------------------------------------------------------------
-- 3) #1423: Stage-entry timestamp on public.exam_scan_batches
-- ---------------------------------------------------------------------------

alter table public.exam_scan_batches
  add column if not exists status_changed_at timestamptz;

-- Backfill existing rows from created_at (best available stage-entry time; avoids resetting an
-- already-stuck batch's clock to migration time).
update public.exam_scan_batches
   set status_changed_at = created_at
 where status_changed_at is null;

alter table public.exam_scan_batches
  alter column status_changed_at set default now(),
  alter column status_changed_at set not null;

comment on column public.exam_scan_batches.status_changed_at is
  'Timestamp when this batch entered its current status; updated by trigger whenever status changes.';

-- Maintain status_changed_at automatically and keep it server-owned for authenticated callers:
--   - On INSERT: authenticated callers always get now() (cannot spoof a future/past timestamp).
--   - On UPDATE with status change: always set to now().
--   - On UPDATE without status change: preserve old.status_changed_at for authenticated callers
--     so staff cannot push status_changed_at forward to hide a stuck batch (while still allowing
--     privileged/service-role backfills and tests to adjust it).
create or replace function public.exam_scan_batch_set_status_changed_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if auth.uid() is not null or new.status_changed_at is null then
      new.status_changed_at := now();
    end if;
    return new;
  end if;

  if new.status is distinct from old.status then
    new.status_changed_at := now();
  elsif auth.uid() is not null then
    new.status_changed_at := old.status_changed_at;
  end if;
  return new;
end;
$$;
revoke all on function public.exam_scan_batch_set_status_changed_at() from public, anon, authenticated;

drop trigger if exists trg_exam_scan_batch_status_changed_at on public.exam_scan_batches;
create trigger trg_exam_scan_batch_status_changed_at
  before insert or update on public.exam_scan_batches
  for each row
  execute function public.exam_scan_batch_set_status_changed_at();

create index if not exists exam_scan_batches_active_status_changed_at_idx
  on public.exam_scan_batches (status_changed_at)
  where status in ('uploaded', 'ocr', 'matching', 'finalizing');
