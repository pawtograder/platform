-- exam-async-worker: a renewable lease on OCR and match messages, and the claim-checked writes it
-- needs (#1158).
--
-- The worker claims one message per read (pgmq.read, 120 s). For process_page and match it then
-- holds the message on a 30 s lease that it renews while the handler runs, so a worker that stops
-- hands the message back in about 30 s instead of 120 s. A shorter claim also means a worker can
-- still be running after another worker has read its message. Every write that worker could make
-- to the queue or to the batch's matching state is therefore checked against its claim, in the same
-- transaction:
--
--   1. Lock the queue row while read_ct is still the caller's. pgmq.read claims with FOR UPDATE SKIP
--      LOCKED, so no reader can claim the message until this commits. If a read committed first,
--      read_ct has moved on: a lock wait re-checks the WHERE against the new row (READ COMMITTED),
--      finds nothing, and the caller is refused.
--   2. Do exactly what the worker did before, with the same conditions.
--
-- read_ct is the claim token: every read raises it. Nothing else in the database reads, locks or
-- deletes exam_processing rows.
--
-- The functions only check the claim; they change no rule. Only process_page and match use them;
-- finalize, template extraction and every other method are unchanged. Service role only.
--
-- Deploy order: a worker deployed before this migration gets PGRST202 on its first lease call and
-- then runs that message exactly as before (120 s, unchecked writes). Rollback: revert the worker;
-- these functions are then unused and can stay.

-- The lease. Not pgmq.set_vt, which moves vt for whoever calls it: a renewal from a former holder
-- would rewrite the current holder's claim. One statement: vt = now + vt, only at the caller's
-- read_ct. Returns false when the caller no longer holds the message, or an argument is missing.
create or replace function pgmq_public.set_vt_if_claimed(queue_name text, msg_id bigint, read_ct integer, vt integer)
returns boolean
language plpgsql
set search_path to ''
as $function$
declare
  v_rows integer;
begin
  if set_vt_if_claimed.queue_name is null or set_vt_if_claimed.msg_id is null
     or set_vt_if_claimed.read_ct is null or set_vt_if_claimed.vt is null or set_vt_if_claimed.vt < 1 then
    return false;
  end if;
  execute format(
    'update pgmq.%I set vt = clock_timestamp() + make_interval(secs => $1) where msg_id = $2 and read_ct = $3',
    pgmq.format_table_name(set_vt_if_claimed.queue_name, 'q')
  ) using set_vt_if_claimed.vt, set_vt_if_claimed.msg_id, set_vt_if_claimed.read_ct;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$function$;

-- Acknowledge: archive the message, only while the caller holds it.
create or replace function pgmq_public.exam_worker_ack(p_msg_id bigint, p_read_ct integer)
returns text
language plpgsql
set search_path to ''
as $function$
begin
  perform 1 from pgmq.q_exam_processing q where q.msg_id = p_msg_id and q.read_ct = p_read_ct for update;
  if not found then
    return 'not_owner';
  end if;
  perform pgmq.archive('exam_processing', p_msg_id);
  return 'acked';
end;
$function$;

-- Re-queue: send the replacement and archive this message in one transaction, only while the caller
-- holds it. Before, the send and the archive were two requests, and a former holder's archive could
-- remove the current holder's message.
create or replace function pgmq_public.exam_worker_requeue(p_msg_id bigint, p_read_ct integer, p_message jsonb, p_delay integer)
returns text
language plpgsql
set search_path to ''
as $function$
begin
  if p_message is null or p_delay is null or p_delay < 0 then
    raise exception 'exam_worker_requeue: a message and a delay >= 0 are required';
  end if;
  perform 1 from pgmq.q_exam_processing q where q.msg_id = p_msg_id and q.read_ct = p_read_ct for update;
  if not found then
    return 'not_owner';
  end if;
  perform pgmq.send('exam_processing', p_message, p_delay);
  perform pgmq.archive('exam_processing', p_msg_id);
  return 'requeued';
end;
$function$;

-- Give up: error the batch (never over 'completed', as before), record the failure, archive, in one
-- transaction, only while the caller holds the message. The two records are the ones the worker
-- wrote before: a replayable message on exam_processing_dlq and a row in
-- exam_async_worker_dlq_messages. Either one suffices, as before, so each is in its own savepoint and
-- only both failing raises, which rolls everything back and leaves the message to come back.
create or replace function public.exam_worker_give_up(
  p_msg_id bigint,
  p_read_ct integer,
  p_error_message text,
  p_error_type text,
  p_envelope jsonb,
  p_method text,
  p_retry_count integer,
  p_batch_id bigint default null,
  p_class_id bigint default null,
  p_debug_id text default null
)
returns text
language plpgsql
set search_path to ''
as $function$
declare
  v_queue_ok boolean := true;
  v_audit_ok boolean := true;
begin
  perform 1 from pgmq.q_exam_processing q where q.msg_id = p_msg_id and q.read_ct = p_read_ct for update;
  if not found then
    return 'not_owner';
  end if;
  if p_batch_id is not null then
    update public.exam_scan_batches
       set status = 'error', error = p_error_message
     where id = p_batch_id and status <> 'completed';
  end if;
  begin
    perform pgmq.send('exam_processing_dlq', coalesce(p_envelope, 'null'::jsonb), 0);
  exception when others then
    v_queue_ok := false;
    raise warning 'exam_worker_give_up: dead-letter queue send failed for msg %: %', p_msg_id, sqlerrm;
  end;
  begin
    insert into public.exam_async_worker_dlq_messages
      (original_msg_id, method, envelope, error_message, error_type, retry_count, class_id, debug_id)
    values
      (p_msg_id, p_method, p_envelope, p_error_message, p_error_type, coalesce(p_retry_count, 0), p_class_id, p_debug_id);
  exception when others then
    v_audit_ok := false;
    raise warning 'exam_worker_give_up: dead-letter audit insert failed for msg %: %', p_msg_id, sqlerrm;
  end;
  if not v_queue_ok and not v_audit_ok then
    raise exception 'exam_worker_give_up: both dead-letter records failed for msg %; not archiving', p_msg_id;
  end if;
  perform pgmq.archive('exam_processing', p_msg_id);
  return 'given_up'
    || case when not v_queue_ok then ':no_dlq_message' when not v_audit_ok then ':no_audit_row' else '' end;
end;
$function$;

-- Batch status for match ('matching', 'review'): the worker's own conditional update, only while the
-- caller holds the message. Returns 'applied', 'state_changed' (no row in p_from) or 'not_owner'.
create or replace function public.exam_worker_set_batch_status(
  p_msg_id bigint,
  p_read_ct integer,
  p_batch_id bigint,
  p_status text,
  p_from text[]
)
returns text
language plpgsql
set search_path to ''
as $function$
declare
  v_rows integer;
begin
  perform 1 from pgmq.q_exam_processing q where q.msg_id = p_msg_id and q.read_ct = p_read_ct for update;
  if not found then
    return 'not_owner';
  end if;
  update public.exam_scan_batches set status = p_status where id = p_batch_id and status = any (p_from);
  get diagnostics v_rows = row_count;
  return case when v_rows > 0 then 'applied' else 'state_changed' end;
end;
$function$;

-- Link the batch's page groups: exam_link_scan_groups, unchanged, only while the caller holds the
-- message. Not holding it raises EX410, so the worker stops before writing suggestions; every other
-- error (including EX409) is exam_link_scan_groups' own and reaches the worker as before.
create or replace function public.exam_worker_link_scan_groups(p_msg_id bigint, p_read_ct integer, p_batch_id bigint, p_groups jsonb)
returns jsonb
language plpgsql
set search_path to ''
as $function$
begin
  perform 1 from pgmq.q_exam_processing q where q.msg_id = p_msg_id and q.read_ct = p_read_ct for update;
  if not found then
    raise exception using errcode = 'EX410', message = format('msg %s is no longer this reader''s', p_msg_id);
  end if;
  return public.exam_link_scan_groups(p_batch_id, p_groups);
end;
$function$;

-- A match suggestion: the worker's own update (only an undecided row: 'suggested' or 'unmatched'),
-- only while the caller holds the message. Returns 'applied', 'state_changed' or 'not_owner'.
create or replace function public.exam_worker_set_match_suggestion(
  p_msg_id bigint,
  p_read_ct integer,
  p_scanned_id bigint,
  p_match_confidence numeric,
  p_match_status text,
  p_detected_name text default null,
  p_detected_sis_id text default null,
  p_matched_profile_id uuid default null
)
returns text
language plpgsql
set search_path to ''
as $function$
declare
  v_rows integer;
begin
  perform 1 from pgmq.q_exam_processing q where q.msg_id = p_msg_id and q.read_ct = p_read_ct for update;
  if not found then
    return 'not_owner';
  end if;
  update public.exam_scanned_submissions
     set detected_name = p_detected_name,
         detected_sis_id = p_detected_sis_id,
         matched_profile_id = p_matched_profile_id,
         match_confidence = p_match_confidence,
         match_status = p_match_status
   where id = p_scanned_id and match_status in ('suggested', 'unmatched');
  get diagnostics v_rows = row_count;
  return case when v_rows > 0 then 'applied' else 'state_changed' end;
end;
$function$;

-- Grants: nothing for the browser roles; service_role only, as for the other worker queue functions.
revoke all on function pgmq_public.set_vt_if_claimed(text, bigint, integer, integer) from public, anon, authenticated;
revoke all on function pgmq_public.exam_worker_ack(bigint, integer) from public, anon, authenticated;
revoke all on function pgmq_public.exam_worker_requeue(bigint, integer, jsonb, integer) from public, anon, authenticated;
revoke all on function public.exam_worker_give_up(bigint, integer, text, text, jsonb, text, integer, bigint, bigint, text)
  from public, anon, authenticated;
revoke all on function public.exam_worker_set_batch_status(bigint, integer, bigint, text, text[]) from public, anon, authenticated;
revoke all on function public.exam_worker_link_scan_groups(bigint, integer, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.exam_worker_set_match_suggestion(bigint, integer, bigint, numeric, text, text, text, uuid)
  from public, anon, authenticated;
grant execute on function pgmq_public.set_vt_if_claimed(text, bigint, integer, integer) to service_role;
grant execute on function pgmq_public.exam_worker_ack(bigint, integer) to service_role;
grant execute on function pgmq_public.exam_worker_requeue(bigint, integer, jsonb, integer) to service_role;
grant execute on function public.exam_worker_give_up(bigint, integer, text, text, jsonb, text, integer, bigint, bigint, text)
  to service_role;
grant execute on function public.exam_worker_set_batch_status(bigint, integer, bigint, text, text[]) to service_role;
grant execute on function public.exam_worker_link_scan_groups(bigint, integer, bigint, jsonb) to service_role;
grant execute on function public.exam_worker_set_match_suggestion(bigint, integer, bigint, numeric, text, text, text, uuid)
  to service_role;
