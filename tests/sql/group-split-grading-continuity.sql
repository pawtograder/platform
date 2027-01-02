-- Disposable-database checks for supabase/migrations/20261231150000_group_split_grading_continuity.sql (#1278,
-- PR 3, stage 1): seed submissions, the grading dispatch, the seed pull request, the retries and the delete paths.
-- Design record: docs/adr/group-split-grading-continuity.md.
--
-- Run against a disposable, fully migrated Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/group-split-grading-continuity.sql
-- CI runs it in the "Run group split grading SQL tests" step of .github/workflows/deploy.yml.
-- Everything runs in one transaction that is rolled back. Prints a PASS/FAIL line per check, then
-- "group-split-grading-continuity: all checks passed"; any failed check raises at the end.
-- Locking between two sessions is in group-split-grading-concurrency.sh.
--
-- Sections:
--   1. submissions.seed_job_id, grants
--   2. the insert hook and deadline regrade previews
--   3. seed_reserve_grading_dispatch
--   4. seed_mark_grading_dispatched, seed_mark_grading_dispatch_outcome
--   5. seed_claim_dispatch_run, and creating the submission of a claimed run
--   6. seed_fail_workflow_run
--   7. complete_seed_submission_ingestion_lease
--   8. push-direct submissions
--   9. the seed pull request
--  10. the retries
--  11. seed_repair_sweep
--  12. reviews of a student who joins a group
--  13. the delete paths
--  14. record_missing_required_files_rejection

\set ON_ERROR_STOP on
\set QUIET on
\timing off
-- Discard the result rows of the fixture and helper SELECTs; failures are collected in t_result.
\o /dev/null
set client_min_messages = error;
begin;

create temp table t_result(seq serial, name text, ok boolean, detail text);
create function pg_temp.check(p_name text, p_ok boolean, p_detail text default null) returns void
language sql as $$ insert into t_result (name, ok, detail) values (p_name, coalesce(p_ok, false), p_detail) $$;

create temp table fx_u(name text primary key, role public.app_role, user_id uuid, priv uuid, pub uuid);
-- Runs p_sql, as a user of fx_u or as 'service_role' when p_user is given. Returns its first column as text,
-- 'ok' when there is none, or '<sqlstate>: <message>' with the hint in brackets.
create function pg_temp.try(p_sql text, p_user text default null) returns text
language plpgsql as $$
declare
  v_uid uuid;
  v_out text;
  v_hint text;
  v_role text := case when p_user = 'service_role' then 'service_role' else 'authenticated' end;
begin
  if p_user is not null then
    select user_id into v_uid from fx_u where name = p_user;
    perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', v_uid, 'role', v_role))::text, true);
    perform set_config('role', v_role, true);
  end if;
  if p_sql ~* '^\s*(select|with)' then
    execute p_sql into v_out;
  else
    execute p_sql;
    v_out := 'ok';
  end if;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  return v_out;
exception when others then
  get stacked diagnostics v_hint = pg_exception_hint;
  return sqlstate || ': ' || sqlerrm || case when v_hint <> '' then ' [' || v_hint || ']' else '' end;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Fixture
-- ---------------------------------------------------------------------------------------------
create temp table fx_class as
with c as (
  insert into public.classes (name, slug, github_org, time_zone, features)
  values ('Continuity Class', 'cont-' || left(gen_random_uuid()::text, 8), 'test-org-cont', 'America/New_York',
          '[{"name": "cloud-workspaces", "enabled": true}]')
  returning id, slug
) select * from c;
create function pg_temp.cls() returns bigint language sql as $$ select id from fx_class $$;

insert into fx_u
select n, case when n = 'instr' then 'instructor' when n = 'grader' then 'grader' else 'student' end::public.app_role,
       gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
from unnest(array['s1', 's2', 's3', 's4', 's5', 's6', 'instr', 'grader']) n;
insert into fx_u values ('admin', 'admin', gen_random_uuid(), null, null), ('outsider', 'student', gen_random_uuid(), null, null);
insert into auth.users (id, email, aud, role)
select user_id, name || '-' || left(user_id::text, 8) || '@cont.test', 'authenticated', 'authenticated' from fx_u;
insert into public.users (user_id, email, name)
select user_id, name || '-' || left(user_id::text, 8) || '@cont.test', name from fx_u on conflict (user_id) do nothing;
insert into public.profiles (id, class_id, is_private_profile, name)
select priv, pg_temp.cls(), true, name from fx_u where priv is not null
union all select pub, pg_temp.cls(), false, name || ' (public)' from fx_u where pub is not null;
insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
select user_id, pg_temp.cls(), role, priv, pub from fx_u where priv is not null;
insert into public.user_privileges (user_id, class_id, role) select user_id, 0, 'admin' from fx_u where name = 'admin';
create function pg_temp.priv(n text) returns uuid language sql as $$ select priv from fx_u where name = n $$;
create function pg_temp.privs(variadic n text[]) returns uuid[] language sql as $$
  select array(select priv from fx_u where name = any(n) order by priv)
$$;

create function pg_temp.svc(p_sql text) returns jsonb language plpgsql as $$
declare
  v_out text := pg_temp.try(p_sql, 'service_role');
begin
  return case when v_out ~ '^[0-9A-Z]{5}: ' then jsonb_build_object('error', v_out) else to_jsonb(v_out) end;
end $$;
-- The result of a function that returns jsonb.
create function pg_temp.rpc(p_call text) returns jsonb language plpgsql as $$
declare
  v_out jsonb := pg_temp.svc('select public.' || p_call);
begin
  return case when jsonb_typeof(v_out) = 'string' then (v_out #>> '{}')::jsonb else v_out end;
end $$;

-- A case has its own assignment, with a source group (s1, s2) and a target: the group of s3 and s4, or student s3 with
-- p_solo. Its seed job is complete, ordered an hour ago, and wants grading. p_over replaces columns of the job.
create temp table c(name text primary key, a bigint, src_group bigint, tgt_group bigint, src bigint, tgt bigint, src_sub bigint, job bigint);
create function pg_temp.mk_case(p_name text, p_solo boolean default false, p_over jsonb default '{}') returns void language plpgsql as $$
declare
  v c;
  v_transition bigint;
  v_job public.repository_seed_jobs;
begin
  v.name := p_name;
  with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id)
  insert into public.assignments (class_id, title, slug, due_date, release_date, group_config, repo_mode, submission_mode,
    template_repo, latest_template_sha, protect_block_force_push, self_review_setting_id)
  select pg_temp.cls(), p_name, p_name, now() + interval '7 days', now() + interval '1 day', 'both', 'template_only_staff', 'push',
    'test-org-cont/handout-' || p_name, 'handout-2', true, s.id from s returning id into v.a;
  insert into public.assignment_groups (assignment_id, class_id, name) values (v.a, pg_temp.cls(), 'source') returning id into v.src_group;
  if not p_solo then
    insert into public.assignment_groups (assignment_id, class_id, name) values (v.a, pg_temp.cls(), 'target') returning id into v.tgt_group;
  end if;
  insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  select g, v.a, pg_temp.cls(), pg_temp.priv(s), pg_temp.priv('instr')
  from (values (v.src_group, 's1'), (v.src_group, 's2'), (v.tgt_group, 's3'), (v.tgt_group, 's4')) m(g, s) where g is not null;
  insert into public.repositories (class_id, assignment_id, assignment_group_id, repository, is_github_ready)
  values (pg_temp.cls(), v.a, v.src_group, 'test-org-cont/' || p_name || '-source', true) returning id into v.src;
  insert into public.repositories (class_id, assignment_id, assignment_group_id, profile_id, repository, is_github_ready)
  values (pg_temp.cls(), v.a, v.tgt_group, case when p_solo then pg_temp.priv('s3') end, 'test-org-cont/' || p_name || '-target', true) returning id into v.tgt;
  insert into public.submissions (assignment_id, class_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt)
  values (v.a, pg_temp.cls(), v.src_group, v.src, 'test-org-cont/' || p_name || '-source', 'source-sha', 1, 1) returning id into v.src_sub;
  insert into public.assignment_group_transitions (class_id, assignment_id, transition_type, actor_user_id)
  values (pg_temp.cls(), v.a, 'split_to_groups', (select user_id from fx_u where name = 'instr')) returning id into v_transition;
  v_job := jsonb_populate_record(null::public.repository_seed_jobs, jsonb_build_object(
    'id', nextval(pg_get_serial_sequence('public.repository_seed_jobs', 'id')), 'class_id', pg_temp.cls(), 'assignment_id', v.a,
    'transition_id', v_transition, 'git_provider', 'github', 'source_repository_id', v.src, 'target_repository_id', v.tgt,
    'target_group_id', v.tgt_group, 'target_profile_id', case when p_solo then pg_temp.priv('s3') end,
    'approved_recipient_profile_ids', case when p_solo then pg_temp.privs('s3') else pg_temp.privs('s3', 's4') end,
    'mode', 'seed_main', 'import_mode', 'merge_base', 'source_submission_id', v.src_sub, 'source_sha', 'source-sha',
    'result_sha', 'result-sha', 'planned_tree_sha', 'tree-sha', 'seed_ordered_at', now() - interval '1 hour', 'status', 'completed',
    'created_at', now() - interval '2 hours', 'updated_at', now() - interval '1 hour', 'completed_at', now() - interval '1 hour', 'attempts', 1,
    'trigger_submission', true, 'triggered_by_user_id', (select user_id from fx_u where name = 'instr'),
    'triggered_by_profile_id', pg_temp.priv('instr'), 'submission_dispatch_status', 'not_requested', 'dispatch_generation', 0,
    'post_seed_handout_sync_pending', false, 'pr_closed_numbers', '[]'::jsonb, 'pr_closed_without_merge', false, 'pr_merge_left_by_sha', '{}'::jsonb) || p_over);
  insert into public.repository_seed_jobs select v_job.*;
  v.job := v_job.id;
  insert into c select v.*;
end $$;
create function pg_temp.c(n text) returns c language sql as $$ select c from c where name = n $$;
create function pg_temp.j(n text) returns public.repository_seed_jobs language sql as $$
  select j from public.repository_seed_jobs j where id = (pg_temp.c(n)).job
$$;
-- status | generation | run.attempt | error
create function pg_temp.d(n text) returns text language sql as $$
  select concat_ws('|', submission_dispatch_status, dispatch_generation, claimed_run_id || '.' || claimed_run_attempt, submission_dispatch_error)
  from public.repository_seed_jobs where id = (pg_temp.c(n)).job
$$;
create function pg_temp.msgs(n text) returns bigint language sql as $$
  select count(*) from pgmq.q_repository_seed where message->>'seed_job_id' = (pg_temp.c(n)).job::text
$$;
create function pg_temp.set_job(n text, p_set text) returns void language plpgsql as $$
begin
  execute format('update public.repository_seed_jobs set %s where id = %s', p_set, (pg_temp.c(n)).job);
end $$;
-- Changes the job, then evaluates p_expression. In one query the planner may order the two differently.
create function pg_temp.after_set(n text, p_set text, p_expression text) returns text language plpgsql as $$
declare
  v_out text;
begin
  perform pg_temp.set_job(n, p_set);
  execute 'select ' || p_expression into v_out;
  return v_out;
end $$;
-- As if everything about the dispatch had happened 16 minutes ago.
create function pg_temp.age(n text) returns void language sql as $$
  update public.repository_seed_jobs set reserved_at = reserved_at - interval '16 minutes', dispatched_at = dispatched_at - interval '16 minutes'
  where id = (pg_temp.c(n)).job
$$;
create temp table s(name text primary key, id bigint);
grant all on s to service_role;
create function pg_temp.s(n text) returns bigint language sql as $$ select id from s where name = n $$;
-- As if the worker of the submission had died.
create function pg_temp.expire(p_name text) returns void language sql as $$
  update public.submission_ingestion_leases set leased_at = now() - interval '3 minutes' where submission_id = pg_temp.s(p_name)
$$;
create function pg_temp.leave(n text, p_student text) returns void language sql as $$
  delete from public.assignment_groups_members where assignment_id = (pg_temp.c(n)).a and profile_id = pg_temp.priv(p_student)
$$;
-- What a case's target submitted itself, p_age ago. p_set changes it afterwards.
create function pg_temp.mk_sub(n text, p_sha text, p_age interval, p_active boolean default true, p_set text default null) returns bigint language plpgsql as $$
declare
  v c := pg_temp.c(n);
  v_id bigint;
begin
  if not p_active then
    perform set_config('pawtograder.insert_inactive_submission', 'on', true);
  end if;
  insert into public.submissions (assignment_id, class_id, assignment_group_id, profile_id, repository_id, repository, sha, run_number, run_attempt, created_at)
  select v.a, pg_temp.cls(), r.assignment_group_id, r.profile_id, r.id, r.repository, p_sha, 7, 1, now() - p_age
  from public.repositories r where r.id = v.tgt returning id into v_id;
  perform set_config('pawtograder.insert_inactive_submission', '', true);
  if p_set is not null then
    execute format('update public.submissions set %s where id = %s', p_set, v_id);
  end if;
  return v_id;
end $$;
create function pg_temp.sub(p_id bigint) returns public.submissions language sql as $$ select s from public.submissions s where id = p_id $$;
create function pg_temp.reserve(n text) returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_reserve_grading_dispatch(%s)', (pg_temp.c(n)).job))
$$;
-- As after an instructor's retry, which puts the job back to not_requested.
create function pg_temp.again(n text) returns jsonb language plpgsql as $$
begin
  perform pg_temp.set_job(n, 'submission_dispatch_status = ''not_requested''');
  return pg_temp.reserve(n);
end $$;
create function pg_temp.claim(n text, p_generation integer, p_run bigint, p_attempt integer default 1, p_repo bigint default null, p_sha text default 'result-sha')
returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_claim_dispatch_run(%s, %s, %s, %L, %s, %s)', (pg_temp.c(n)).job, p_generation, coalesce(p_repo, (pg_temp.c(n)).tgt), p_sha, p_run, p_attempt))
$$;
create function pg_temp.token(n text) returns uuid language sql immutable as $$ select md5(n)::uuid $$;
-- The submission of a claimed run. Returns null, or the error.
create function pg_temp.create_run(n text, p_run bigint, p_name text) returns text language sql as $$
  select pg_temp.svc(format('insert into s select %L, public.create_submission_with_ingestion_lease(p_assignment_id => %s, p_class_id => %s, p_repository => %L,
    p_repository_id => %s, p_sha => ''result-sha'', p_run_number => %s, p_run_attempt => 1, p_lease_token => %L, p_profile_id => %L, p_assignment_group_id => %L,
    p_staff_triggered => true, p_seed_job_id => %s)', p_name, v.a, pg_temp.cls(), r.repository, r.id, p_run, pg_temp.token(p_name), r.profile_id, r.assignment_group_id,
    v.job))->>'error'
  from pg_temp.c(n) v join public.repositories r on r.id = v.tgt
$$;
create function pg_temp.complete(n text, p_name text, p_generation integer, p_run bigint, p_token text default null) returns jsonb language sql as $$
  select pg_temp.rpc(format('complete_seed_submission_ingestion_lease(%s, %L, %s, %s, %s, 1)', pg_temp.s(p_name), pg_temp.token(coalesce(p_token, p_name)),
                            (pg_temp.c(n)).job, p_generation, p_run))
$$;
-- Reserves, claims as run p_run, and creates the submission named p_name, or after the case.
create function pg_temp.ingest(n text, p_run bigint default 100, p_name text default null) returns void language plpgsql as $$
begin
  if not (pg_temp.reserve(n)->>'ok')::boolean or not (pg_temp.claim(n, (pg_temp.j(n)).dispatch_generation, p_run)->>'ok')::boolean
     or pg_temp.create_run(n, p_run, coalesce(p_name, n)) is not null then
    raise exception 'could not ingest %: %', n, pg_temp.d(n);
  end if;
end $$;
-- A second finished seed of a case's target, ordered p_age ago, as a case of its own.
create function pg_temp.mk_later_job(n text, p_name text, p_age interval) returns void language plpgsql as $$
declare
  v c := pg_temp.c(n);
  v_job public.repository_seed_jobs := pg_temp.j(n);
begin
  v_job.id := nextval(pg_get_serial_sequence('public.repository_seed_jobs', 'id'));
  v_job.seed_ordered_at := now() - p_age;
  insert into public.repository_seed_jobs select v_job.*;
  v.name := p_name;
  v.job := v_job.id;
  insert into c select v.*;
end $$;
create function pg_temp.flag(p_value jsonb) returns void language sql as $$
  update public.system_settings set value = p_value where key = 'group_repo_transitions_enabled'
$$;
select pg_temp.flag('true');

-- ---------------------------------------------------------------------------------------------
-- 1. The column and the grants
-- ---------------------------------------------------------------------------------------------
select pg_temp.check('1a submissions.seed_job_id is a NO ACTION foreign key', (select confdeltype = 'a' from pg_constraint where conname = 'submissions_seed_job_id_fkey'));
select pg_temp.check('1b only the service role runs ' || p.oid::regprocedure,
  has_function_privilege('service_role', p.oid, 'execute')
  and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))
from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
  'seed_retire_stale_push_direct_submission', 'seed_reserve_grading_dispatch', 'seed_mark_grading_dispatched', 'seed_mark_grading_dispatch_outcome', 'seed_claim_dispatch_run', 'seed_fail_workflow_run',
  'complete_seed_submission_ingestion_lease', 'activate_seed_push_direct_submission', 'reconcile_seed_pull_request_closed',
  'list_open_seed_pull_requests_for_reconciliation', 'create_submission_with_ingestion_lease', 'create_push_direct_submission_row', 'seed_repair_sweep',
  'delete_repository_rows', 'delete_rejected_submission_with_lease', 'delete_assignment_with_all_data', '_lock_seed_job_for_dispatch', '_lock_seed_job_for_retry',
  '_seed_job_is_ingesting', '_seed_dispatch_abandoned', '_seed_job_ordered_after', 'guard_user_role_during_seed', '_lock_seed_submitter', '_submission_matches_seed_job', '_seed_submission_superseded',
  '_seed_submission_permanently_superseded', '_seed_blocking_pending_submission_id', '_reevaluate_yielded_seed_job_locked', 'reopen_seed_pull_request',
  '_activate_seed_submission', '_finish_seed_dispatch', '_seed_target_chose_since', 'push_direct_student_promotion_version', 'seed_claim_push_direct_ingestion',
  'cleanup_failed_seed_push_direct_submission', 'enqueue_post_seed_handout_sync', 'promote_push_direct_submission',
  'lookup_push_direct_submission_for_event', 'record_seed_merge_branch_left', 'claim_seed_merge_push');
select pg_temp.check('1c signed-in users, not anon, run ' || p.oid::regprocedure,
  has_function_privilege('authenticated', p.oid, 'execute') and has_function_privilege('service_role', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))
from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('retry_repository_seed_job', 'retry_repository_seed_dispatch');
select pg_temp.check('1d the replaced functions have one signature each', (select count(*) = 5 from pg_proc
  where pronamespace = 'public'::regnamespace and proname in ('create_submission_with_ingestion_lease', 'create_push_direct_submission_row',
    'seed_reserve_grading_dispatch', 'activate_seed_push_direct_submission', 'reconcile_seed_pull_request_closed')));

-- ---------------------------------------------------------------------------------------------
-- 2. The insert hook
-- ---------------------------------------------------------------------------------------------
create function pg_temp.open_preview(n text) returns void language sql as $$
  with b as (
    insert into public.deadline_regrade_batches (class_id, assignment_id, created_by, old_due_date, new_due_date)
    select pg_temp.cls(), (pg_temp.c(n)).a, pg_temp.priv('instr'), now() - interval '2 days', now() returning id, assignment_id
  )
  insert into public.deadline_regrade_candidates (batch_id, class_id, assignment_id, assignment_group_id, profile_id, repository_id, repository, sha,
    preview_in_flight, staged_triggered_at, reservation_generation)
  select b.id, pg_temp.cls(), b.assignment_id, r.assignment_group_id, r.profile_id, r.id, r.repository, 'result-sha', true, now(), 3
  from b, public.repositories r where r.id = (pg_temp.c(n)).tgt
$$;
create function pg_temp.hook_state(p_id bigint) returns text language sql as $$
  select concat_ws(',', is_staged, staged_generation, ordinal, is_active, activate_on_ingestion_complete) from public.submissions where id = p_id
$$;
select pg_temp.mk_case(n, n like '%solo') from unnest(array['hook', 'hook-solo']) n;
select pg_temp.open_preview(n), pg_temp.ingest(n) from unnest(array['hook', 'hook-solo']) n;
select pg_temp.check('2a a seed submission is not taken for the preview: ' || n, pg_temp.hook_state(pg_temp.s(n)) = 'f,1,f,t', pg_temp.hook_state(pg_temp.s(n)))
from unnest(array['hook', 'hook-solo']) n;
insert into s select n || '-student', pg_temp.mk_sub(n, 'result-sha', '0') from unnest(array['hook', 'hook-solo']) n;
select pg_temp.check('2b another run of the same commit still is: ' || n, pg_temp.hook_state(pg_temp.s(n || '-student')) = 't,3,0,f,f', pg_temp.hook_state(pg_temp.s(n || '-student')))
from unnest(array['hook', 'hook-solo']) n;
select pg_temp.check('2c an ordinary commit is active at once', pg_temp.hook_state(pg_temp.mk_sub(n, 'other-sha', '0')) = 'f,2,t,f')
from unnest(array['hook', 'hook-solo']) n;

-- ---------------------------------------------------------------------------------------------
-- 3. Reserving
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_case('res');
create temp table fx_res as select pg_temp.reserve('res') as r;
select pg_temp.check('3a a finished seed is reserved', (select r @> jsonb_build_object('ok', true, 'seed_job_id', (pg_temp.c('res')).job, 'dispatch_generation', 1,
  'target_repository_id', (pg_temp.c('res')).tgt, 'result_sha', 'result-sha', 'repository', 'test-org-cont/res-target', 'triggered_by_profile_id', pg_temp.priv('instr'),
  'triggered_by_user_id', (select user_id from fx_u where name = 'instr')) from fx_res), (select r::text from fx_res));
select pg_temp.check('3b and the job says so', pg_temp.d('res') = 'reserved|1' and (pg_temp.j('res')).reserved_at = now() and (pg_temp.j('res')).dispatched_at is null, pg_temp.d('res'));
select pg_temp.check('3c the commit has a check run nobody is named on', (select count(*) = 1 and bool_and(cr.triggered_by is null and cr.id = (r->>'check_run_id')::bigint
  and cr.assignment_group_id = (pg_temp.c('res')).tgt_group) from fx_res, public.repository_check_runs cr where cr.repository_id = (pg_temp.c('res')).tgt));
select pg_temp.check('3d a live reservation is not replaced', pg_temp.reserve('res')->>'reason' = 'already_dispatched' and pg_temp.d('res') = 'reserved|1');
select pg_temp.check('3e only not_requested is reserved, however old the run is, not ' || st, r.out = 'already_dispatched ' || st || '|1', r.out)
from unnest(array['reserved', 'dispatched', 'ingesting', 'dispatch_uncertain', 'completed', 'failed']) st
cross join lateral pg_temp.after_set('res', format('submission_dispatch_status = %L, reserved_at = now() - interval ''1 day'', dispatched_at = now() - interval ''1 day''', st),
  '(pg_temp.reserve(''res'')->>''reason'') || '' '' || pg_temp.d(''res'')') r(out);
update public.repository_check_runs set triggered_by = pg_temp.priv('grader'), status = '{"kept": true}' where repository_id = (pg_temp.c('res')).tgt;
select pg_temp.set_job('res', format('submission_dispatch_error = ''x'', claimed_run_id = 5, claimed_run_attempt = 1, push_direct_claim_token = %L, push_direct_claimed_at = now()', pg_temp.token('x')));
select pg_temp.check('3f after a retry it is reserved again', pg_temp.again('res') @> '{"ok": true, "dispatch_generation": 2}');
select pg_temp.check('3g staff''s own request for the commit stays', (select count(*) = 1 and bool_and(triggered_by = pg_temp.priv('grader') and status = '{"kept": true}')
  from public.repository_check_runs where repository_id = (pg_temp.c('res')).tgt));
select pg_temp.check('3h the old run, its claim and its error are forgotten', pg_temp.d('res') = 'reserved|2' and (pg_temp.j('res')).push_direct_claim_token is null
  and (pg_temp.j('res')).push_direct_claimed_at is null, pg_temp.d('res'));

select pg_temp.mk_case('res-no');
select pg_temp.check('3n not reserved: ' || v.label, r.out::jsonb->>'reason' = v.reason, r.out)
from (values ('a job that wants no grading', 'trigger_submission = false', 'not_requested'), ('an unfinished job', 'trigger_submission = true, status = ''running''', 'seed_not_finished'),
  ('an open pull request', 'status = ''pr_opened''', 'seed_not_finished'), ('a changed merge', 'status = ''pr_merged_modified''', 'seed_not_finished'),
  ('a job without a result', 'status = ''completed'', result_sha = null', 'seed_not_finished')) v(label, change, reason)
cross join lateral pg_temp.after_set('res-no', v.change, 'pg_temp.reserve(''res-no'')') r(out);
select pg_temp.check('3o nothing was reserved', pg_temp.d('res-no') = 'not_requested|0');
select pg_temp.set_job('res-no', 'status = ''skipped_unchanged'', result_sha = ''result-sha''');
select pg_temp.leave('res-no', 's4');
select pg_temp.check('3p changed recipients fail the dispatch', pg_temp.reserve('res-no') @> '{"ok": false, "reason": "recipients_changed"}'
  and pg_temp.d('res-no') = 'failed|0|target_membership_changed', pg_temp.d('res-no'));
select pg_temp.check('3q an unknown job', pg_temp.rpc('seed_reserve_grading_dispatch(0)')->>'reason' = 'job_not_found');

-- The commit the seed made is newer than a push in the window of an extension. Only the push is a late commit.
select pg_temp.mk_case('window');
insert into public.repository_check_runs (repository_id, class_id, assignment_group_id, sha, commit_message, created_at, status)
select tgt, pg_temp.cls(), tgt_group, 'student-late', 'work', now() - interval '30 minutes', '{"created_by": "github push by student"}' from c where name = 'window';
select pg_temp.reserve('window');
create temp table fx_window as select public._deadline_regrade_enumerate((pg_temp.c('window')).a, pg_temp.cls(), now() - interval '1 hour', null, '{}'::bigint[]) as batch;
select pg_temp.check('3r the seed''s own check run is not a late commit', (select array_agg(d.sha) = array['student-late'] from fx_window f
  join public.deadline_regrade_candidates d on d.batch_id = f.batch where d.repository_id = (pg_temp.c('window')).tgt),
  (select string_agg(d.sha, ',') from fx_window f join public.deadline_regrade_candidates d on d.batch_id = f.batch));
update public.repository_check_runs set status = jsonb_set(status, '{created_by}', '"group split"') where repository_id = (pg_temp.c('window')).tgt and sha = 'result-sha';
create temp table fx_window_control as select public._deadline_regrade_enumerate((pg_temp.c('window')).a, pg_temp.cls(), now() - interval '1 hour', null, '{}'::bigint[]) as batch;
select pg_temp.check('3s (control) under any other name it would be', (select array_agg(d.sha) = array['result-sha'] from fx_window_control f
  join public.deadline_regrade_candidates d on d.batch_id = f.batch where d.repository_id = (pg_temp.c('window')).tgt));

select pg_temp.mk_case('res-off');
select pg_temp.flag('false');
select pg_temp.check('3t nothing is reserved while seeding is off', pg_temp.reserve('res-off')->>'reason' = 'transitions_disabled' and pg_temp.d('res-off') = 'not_requested|0');
select pg_temp.flag('true');

-- ---------------------------------------------------------------------------------------------
-- 4. What became of the dispatch
-- ---------------------------------------------------------------------------------------------
create function pg_temp.mark(n text, p_generation integer) returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_mark_grading_dispatched(%s, %s)', (pg_temp.c(n)).job, p_generation)) $$;
create function pg_temp.outcome(n text, p_generation integer, p_status text) returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_mark_grading_dispatch_outcome(%s, %s, %L, ''why'')', (pg_temp.c(n)).job, p_generation, p_status)) $$;
create function pg_temp.fail_run(n text, p_generation integer, p_repo bigint default null, p_sha text default 'result-sha') returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_fail_workflow_run(%s, %s, %s, %L, ''crashed'')', (pg_temp.c(n)).job, p_generation, coalesce(p_repo, (pg_temp.c(n)).tgt), p_sha)) $$;
-- The job in state p_status, generation 5, then p_call. Returns its result and the state after it.
create function pg_temp.from_state(p_status text, p_call text) returns text language plpgsql as $$
declare
  v_out text;
begin
  perform pg_temp.set_job('mark', format('submission_dispatch_status = %L, dispatch_generation = 5, submission_dispatch_error = null, dispatched_at = null', p_status));
  execute 'select ' || p_call into v_out;
  return v_out || ' ' || pg_temp.d('mark');
end $$;
select pg_temp.mk_case('mark');
select pg_temp.check('4a dispatched from ' || st, r.out = case when st = 'reserved' then 'true dispatched|5' else 'false ' || st || '|5' end, r.out)
from unnest(array['not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed']) st
cross join lateral pg_temp.from_state(st, 'pg_temp.mark(''mark'', 5)') r(out);
select pg_temp.check('4b another generation changes nothing', r.out = 'false reserved|5', r.out)
from unnest(array['pg_temp.mark(''mark'', 4)', 'pg_temp.outcome(''mark'', 4, ''failed'')', 'pg_temp.outcome(''mark'', 6, ''dispatch_uncertain'')', 'pg_temp.fail_run(''mark'', 4)']) q
cross join lateral pg_temp.from_state('reserved', q) r(out);
select pg_temp.check('4c uncertain from ' || st, r.out = case when st = 'reserved' then 'true dispatch_uncertain|5|why' else 'false ' || st || '|5' end, r.out)
from unnest(array['not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed']) st
cross join lateral pg_temp.from_state(st, 'pg_temp.outcome(''mark'', 5, ''dispatch_uncertain'')') r(out);
select pg_temp.check('4d failed from ' || st, r.out = case when st in ('not_requested', 'completed', 'failed') then 'false ' || st || '|5' else 'true failed|5|why' end, r.out)
from unnest(array['not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed']) st
cross join lateral pg_temp.from_state(st, 'pg_temp.outcome(''mark'', 5, ''failed'')') r(out);
select pg_temp.check('4e no other outcome is accepted: ' || coalesce(st, 'null'), pg_temp.outcome('mark', 5, st)->>'error' like '22023%')
from unnest(array['completed', 'dispatched', 'reserved', null]) st;

-- A rejection before the insert, while another delivery of the same run may have a submission.
create function pg_temp.reject(n text, p_generation integer default 1) returns text language sql as $$
  select pg_temp.rpc(format('seed_mark_grading_dispatch_outcome(%s, %s, ''failed'', ''why'', p_only_if_unclaimed_submission => true)', (pg_temp.c(n)).job, p_generation))::text $$;
select pg_temp.mk_case('fence-' || n), pg_temp.reserve('fence-' || n), pg_temp.claim('fence-' || n, 1, 100)
from unnest(array['none', 'live', 'dead', 'released', 'done']) n;
select pg_temp.create_run('fence-' || n, 100, 'fence-' || n) from unnest(array['live', 'dead', 'released', 'done']) n;
select pg_temp.expire('fence-dead');
select pg_temp.svc(format('select public.release_submission_ingestion_lease(%s, %L)', pg_temp.s('fence-released'), pg_temp.token('fence-released')));
select pg_temp.complete('fence-done', 'fence-done', 1, 100);
select pg_temp.check('4f a rejection before the insert changes nothing in another generation', pg_temp.reject('fence-none', 2) = 'false' and pg_temp.d('fence-none') = 'ingesting|1|100.1');
select pg_temp.check('4g it fails a run that nobody has a submission for', pg_temp.reject('fence-none') = 'true' and pg_temp.d('fence-none') = 'failed|1|100.1|why', pg_temp.d('fence-none'));
select pg_temp.check('4h and a delivery that comes later gets none', r.out like '22023%', r.out) from pg_temp.create_run('fence-none', 100, 'late') r(out);
select pg_temp.check('4i it leaves a run that another delivery is ingesting', pg_temp.reject('fence-live') = 'false' and pg_temp.d('fence-live') = 'ingesting|1|100.1', pg_temp.d('fence-live'));
select pg_temp.complete('fence-live', 'fence-live', 1, 100);
select pg_temp.check('4j which then finishes', pg_temp.d('fence-live') = 'completed|1|100.1' and (pg_temp.sub(pg_temp.s('fence-live'))).is_active, pg_temp.d('fence-live'));
select pg_temp.check('4k a lease that is ' || n || ' doesn''t keep the run open', pg_temp.reject('fence-' || n) = 'true' and pg_temp.d('fence-' || n) = 'failed|1|100.1|why', pg_temp.d('fence-' || n))
from unnest(array['dead', 'released']) n;
select pg_temp.check('4l a finished run stays finished', pg_temp.reject('fence-done') = 'false' and pg_temp.d('fence-done') = 'completed|1|100.1', pg_temp.d('fence-done'));
-- A delivery that withdraws its submission gives up its lease, and then deletes the stored files before it reports.
select pg_temp.mk_case('gap-' || n), pg_temp.reserve('gap-' || n), pg_temp.claim('gap-' || n, 1, 100), pg_temp.create_run('gap-' || n, 100, 'gap-' || n)
from unnest(array['alone', 'replaced']) n;
select pg_temp.check('4m a delivery withdraws its submission: ' || n, pg_temp.svc(format('select public.delete_rejected_submission_with_lease(%s, %L)',
  pg_temp.s('gap-' || n), pg_temp.token('gap-' || n))) = '"true"' and pg_temp.d('gap-' || n) = 'ingesting|1|100.1') from unnest(array['alone', 'replaced']) n;
select pg_temp.check('4n and then fails the run, if no other delivery came', pg_temp.reject('gap-alone') = 'true' and pg_temp.d('gap-alone') = 'failed|1|100.1|why', pg_temp.d('gap-alone'));
select pg_temp.check('4o another creates a replacement', pg_temp.create_run('gap-replaced', 100, 'gap-second') is null);
select pg_temp.check('4p which keeps the run', pg_temp.reject('gap-replaced') = 'false' and pg_temp.d('gap-replaced') = 'ingesting|1|100.1', pg_temp.d('gap-replaced'));
select pg_temp.complete('gap-replaced', 'gap-second', 1, 100);
select pg_temp.check('4q and finishes it', pg_temp.d('gap-replaced') = 'completed|1|100.1' and (pg_temp.sub(pg_temp.s('gap-second'))).is_active, pg_temp.d('gap-replaced'));

-- ---------------------------------------------------------------------------------------------
-- 5. Claiming
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_case('claim');
select pg_temp.check('5a nothing can be claimed before a reservation', pg_temp.claim('claim', 0, 100)->>'reason' = 'not_dispatched');
select pg_temp.reserve('claim');
select pg_temp.check('5b refused: ' || v.label, v.out->>'reason' = v.reason, v.out::text)
from (values ('an older generation', pg_temp.claim('claim', 0, 100), 'stale_generation'), ('a later one', pg_temp.claim('claim', 2, 100), 'stale_generation'),
  ('another repository', pg_temp.claim('claim', 1, 100, 1, (pg_temp.c('claim')).src), 'repository_or_commit_mismatch'),
  ('another commit', pg_temp.claim('claim', 1, 100, 1, null, 'other'), 'repository_or_commit_mismatch')) v(label, out, reason);
select pg_temp.check('5c a run claims from ' || st, r.out = 'true ingesting|1|100.1', r.out)
from unnest(array['reserved', 'dispatched', 'dispatch_uncertain']) st
cross join lateral pg_temp.after_set('claim', format('submission_dispatch_status = %L, claimed_run_id = null, claimed_run_attempt = null', st), '(pg_temp.claim(''claim'', 1, 100)->>''ok'') || '' '' || pg_temp.d(''claim'')') r(out);
select pg_temp.check('5d it may ask again', pg_temp.claim('claim', 1, 100) @> '{"ok": true, "already_completed": false}' and pg_temp.d('claim') = 'ingesting|1|100.1');
select pg_temp.check('5e another run or attempt may not', pg_temp.claim('claim', 1, 101)->>'reason' = 'claimed_by_another_run'
  and pg_temp.claim('claim', 1, 100, 2)->>'reason' = 'claimed_by_another_run' and pg_temp.d('claim') = 'ingesting|1|100.1');

select pg_temp.check('5f a submission is refused for another run', r.out like '22023%', r.out) from pg_temp.create_run('claim', 101, 'bad') r(out);
select pg_temp.check('5g and for a job of another repository', pg_temp.svc(format('select public.create_submission_with_ingestion_lease(p_assignment_id => %s, p_class_id => %s,
  p_repository => ''test-org-cont/claim-source'', p_repository_id => %s, p_sha => ''result-sha'', p_run_number => 100, p_run_attempt => 1, p_lease_token => %L,
  p_assignment_group_id => %s, p_seed_job_id => %s)', v.a, pg_temp.cls(), v.src, pg_temp.token('bad'), v.src_group, v.job))->>'error' like '22023%')
from pg_temp.c('claim') v;
select pg_temp.check('5h and for an unknown job', pg_temp.svc(format('select public.create_submission_with_ingestion_lease(p_assignment_id => %s, p_class_id => %s,
  p_repository => ''test-org-cont/claim-target'', p_repository_id => %s, p_sha => ''result-sha'', p_run_number => 100, p_run_attempt => 1, p_lease_token => %L,
  p_assignment_group_id => %s, p_seed_job_id => 0)', v.a, pg_temp.cls(), v.tgt, pg_temp.token('bad'), v.tgt_group))->>'error' like '22023%')
from pg_temp.c('claim') v;
select pg_temp.check('5i the claimed run creates one', pg_temp.create_run('claim', 100, 'claim') is null);
select pg_temp.check('5j inactive, pending, and linked to its job', (select seed_job_id = (pg_temp.c('claim')).job and staff_triggered and ingestion_pending and not is_active
  and activate_on_ingestion_complete from pg_temp.sub(pg_temp.s('claim'))));
select pg_temp.check('5k a grader can''t change that link', pg_temp.try(format('update public.submissions set seed_job_id = null where id = %s', pg_temp.s('claim')), 'grader') like '42501%');
select pg_temp.age('claim');
select public.seed_repair_sweep();
select pg_temp.check('5l the sweep leaves a run at work alone, and no other can take over', pg_temp.d('claim') = 'ingesting|1|100.1' and pg_temp.claim('claim', 1, 101)->>'reason' = 'claimed_by_another_run');
select pg_temp.expire('claim');
select public.seed_repair_sweep();
select pg_temp.check('5m once it is dead, neither it nor another can claim that generation', pg_temp.d('claim') like 'dispatch_uncertain|2|Grading%'
  and pg_temp.claim('claim', 1, 100)->>'reason' = 'stale_generation' and pg_temp.claim('claim', 1, 101)->>'reason' = 'stale_generation', pg_temp.d('claim'));
select pg_temp.again('claim');
select pg_temp.check('5m2 but another can claim the next', pg_temp.claim('claim', 3, 101)->>'ok' = 'true' and pg_temp.d('claim') = 'ingesting|3|101.1', pg_temp.d('claim'));
select pg_temp.leave('claim', 's4');
select pg_temp.check('5n changed recipients fail the dispatch', pg_temp.claim('claim', 3, 101)->>'reason' = 'recipients_changed'
  and pg_temp.d('claim') = 'failed|3|101.1|target_membership_changed', pg_temp.d('claim'));
select pg_temp.check('5o and then the same run can''t claim it either', pg_temp.claim('claim', 3, 101)->>'reason' = 'not_dispatched');

select pg_temp.check('5p a failed dispatch is not reopened by its own run', r.out = 'not_dispatched failed|3|101.1|x', r.out)
from pg_temp.after_set('claim', 'submission_dispatch_error = ''x''', '(pg_temp.claim(''claim'', 3, 101)->>''reason'') || '' '' || pg_temp.d(''claim'')') r(out);
select pg_temp.mk_case('unsure');
select pg_temp.reserve('unsure'), pg_temp.outcome('unsure', 1, 'dispatch_uncertain');
select pg_temp.check('5q a run whose dispatch was uncertain can still claim', pg_temp.claim('unsure', 1, 100)->>'ok' = 'true' and pg_temp.d('unsure') = 'ingesting|1|100.1', pg_temp.d('unsure'));

-- ---------------------------------------------------------------------------------------------
-- 6. A run that crashed
-- ---------------------------------------------------------------------------------------------
select pg_temp.check('6a a crash fails ' || st, r.out = case when st in ('reserved', 'dispatched', 'dispatch_uncertain') then 'true failed|5|crashed' else 'false ' || st || '|5' end, r.out)
from unnest(array['not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed']) st
cross join lateral pg_temp.from_state(st, 'pg_temp.fail_run(''mark'', 5)') r(out);
select pg_temp.check('6b not for another repository or commit', r.out = 'false dispatched|5', r.out)
from unnest(array['pg_temp.fail_run(''mark'', 5, 0)', 'pg_temp.fail_run(''mark'', 5, null, ''other'')']) q cross join lateral pg_temp.from_state('dispatched', q) r(out);

-- ---------------------------------------------------------------------------------------------
-- 7. Finishing a run
-- ---------------------------------------------------------------------------------------------
create function pg_temp.live(p_id bigint) returns text language sql as $$
  select concat_ws(',', is_active, ingestion_pending, activate_on_ingestion_complete, exists (select 1 from public.submission_ingestion_leases l where l.submission_id = s.id))
  from public.submissions s where id = p_id
$$;
-- For a group and for a student: an older submission is replaced.
select pg_temp.mk_case(n, n like '%solo') from unnest(array['done', 'done-solo']) n;
insert into s select n || '-old', pg_temp.mk_sub(n, 'old-sha', '3 hours') from unnest(array['done', 'done-solo']) n;
insert into s select n || '-slow', pg_temp.mk_sub(n, 'slow-sha', '3 hours', false, 'ingestion_pending = true, activate_on_ingestion_complete = true') from unnest(array['done', 'done-solo']) n;
select pg_temp.ingest(n) from unnest(array['done', 'done-solo']) n;
select pg_temp.check('7a ingesting does not replace the active submission: ' || n, pg_temp.live(pg_temp.s(n)) = 'f,t,t,t' and pg_temp.live(pg_temp.s(n || '-old')) = 't,f,f,f')
from unnest(array['done', 'done-solo']) n;
select pg_temp.check('7b refused: ' || v.label, v.out @> jsonb_build_object('lease_completed', false, 'activated', false, 'reason', v.reason), v.out::text)
from (values ('another worker''s token', pg_temp.complete('done', 'done', 1, 100, 'reclaimed'), 'lease_lost'), ('an older generation', pg_temp.complete('done', 'done', 0, 100), 'stale_run'),
  ('another run', pg_temp.complete('done', 'done', 1, 101), 'stale_run'), ('a submission of no job', pg_temp.complete('done', 'done-old', 1, 100), 'submission_mismatch'),
  ('a submission of another job', pg_temp.complete('done', 'done-solo', 1, 100), 'submission_mismatch')) v(label, out, reason);
select pg_temp.check('7c which changes nothing', pg_temp.live(pg_temp.s('done')) = 'f,t,t,t' and pg_temp.d('done') = 'ingesting|1|100.1' and (pg_temp.j('done')).resulting_submission_id is null);
select pg_temp.check('7d the run''s submission becomes active: ' || n, r.out = '{"lease_completed": true, "activated": true, "reason": "activated"}', r.out::text)
from unnest(array['done', 'done-solo']) n cross join lateral pg_temp.complete(n, n, 1, 100) r(out);
select pg_temp.check('7e and replaces the old one: ' || n, pg_temp.live(pg_temp.s(n)) = 't,f,f,f' and pg_temp.live(pg_temp.s(n || '-old')) = 'f,f,f,f'
  and pg_temp.live(pg_temp.s(n || '-slow')) = 'f,t,f,f' and (pg_temp.sub(pg_temp.s(n))).ordinal = 3, pg_temp.live(pg_temp.s(n || '-slow')))
from unnest(array['done', 'done-solo']) n;
select pg_temp.check('7f the job names it: ' || n, pg_temp.d(n) = 'completed|1|100.1' and (pg_temp.j(n)).resulting_submission_id = pg_temp.s(n), pg_temp.d(n)) from unnest(array['done', 'done-solo']) n;
insert into s select 'done-later', pg_temp.mk_sub('done', 'later-sha', '0');
select pg_temp.check('7g the same call again gets the same answer', pg_temp.complete('done', 'done', 1, 100) @> '{"lease_completed": true, "activated": true, "reason": "activated", "replayed": true}');
select pg_temp.check('7h and does not take over from what came later', pg_temp.live(pg_temp.s('done')) = 'f,f,f,f' and pg_temp.live(pg_temp.s('done-later')) = 't,f,f,f');
select pg_temp.check('7i its claim gets the submission back', pg_temp.claim('done', 1, 100) @> jsonb_build_object('ok', true, 'already_completed', true, 'submission_id', pg_temp.s('done'))
  and pg_temp.d('done') = 'completed|1|100.1');
select pg_temp.leave('done', 's4');
select pg_temp.check('7j also after the group changed', pg_temp.claim('done', 1, 100)->>'already_completed' = 'true');
select pg_temp.check('7k another run does not', pg_temp.claim('done', 1, 101)->>'reason' = 'not_dispatched');

-- What the target submitted itself. The label, its age, whether it is active, a change to it, and whether it wins.
create temp table fx_newer(n text primary key, age interval, active boolean, change text, wins boolean);
insert into fx_newer values
  ('new-active', '1 minute', true, null, true), ('new-pending', '1 minute', false, 'ingestion_pending = true, activate_on_ingestion_complete = true', true),
  ('new-solo', '1 minute', true, null, true), ('new-stuck', '1 minute', false, 'ingestion_pending = true', false), ('new-replaced', '1 minute', false, null, false),
  ('new-staged', '1 minute', false, 'is_staged = true, ingestion_pending = true, activate_on_ingestion_complete = true', false),
  ('new-ungraded', '1 minute', false, 'is_not_graded = true, ingestion_pending = true, activate_on_ingestion_complete = true', false),
  ('old-active', '90 minutes', true, null, false), ('old-pending', '90 minutes', false, 'ingestion_pending = true, activate_on_ingestion_complete = true', false);
select pg_temp.mk_case(n, n like '%solo') from fx_newer;
select pg_temp.ingest(n) from fx_newer;
insert into s select n || '-own', pg_temp.mk_sub(n, 'own-sha', age, active, change) from fx_newer;
create temp table fx_before as select n, pg_temp.live(pg_temp.s(n || '-own')) as own from fx_newer;
select pg_temp.check('7l ' || n || case when wins then ' wins' else ' does not' end, r.out->>'activated' = (not wins)::text and r.out->>'lease_completed' = 'true'
  and r.out->>'reason' = case when wins then 'superseded_by_newer_submission' else 'activated' end, r.out::text)
from fx_newer cross join lateral pg_temp.complete(n, n, 1, 100) r(out);
select pg_temp.check('7m ' || n || ': the seed submission', pg_temp.live(pg_temp.s(n)) = case when wins then 'f' else 't' end || ',f,f,f'
  and (pg_temp.j(n)).resulting_submission_id = pg_temp.s(n) and pg_temp.d(n) = 'completed|1|100.1' || case when wins then '|superseded_by_newer_submission' else '' end, pg_temp.d(n)) from fx_newer;
select pg_temp.check('7n ' || n || ': what wins keeps its state', pg_temp.live(pg_temp.s(n || '-own')) = own, own) from fx_newer join fx_before using (n) where wins;
select pg_temp.check('7o the same call again', pg_temp.complete('new-active', 'new-active', 1, 100) @> '{"lease_completed": true, "activated": false, "reason": "superseded_by_newer_submission", "replayed": true}');

select pg_temp.mk_case('gone');
insert into s select 'gone-old', pg_temp.mk_sub('gone', 'old-sha', '3 hours');
select pg_temp.ingest('gone'), pg_temp.leave('gone', 's4');
select pg_temp.check('7p changed recipients: the run ends without activating', pg_temp.complete('gone', 'gone', 1, 100) = '{"lease_completed": true, "activated": false, "reason": "recipients_changed"}');
select pg_temp.check('7q and the dispatch fails', pg_temp.live(pg_temp.s('gone')) = 'f,f,f,f' and pg_temp.live(pg_temp.s('gone-old')) = 't,f,f,f' and pg_temp.d('gone') = 'failed|1|100.1|target_membership_changed', pg_temp.d('gone'));

-- Generation 1 is given up on, and generation 2 reserved, while its worker is still there.
select pg_temp.mk_case('stale');
select pg_temp.ingest('stale'), pg_temp.age('stale');
select pg_temp.expire('stale');
select pg_temp.again('stale');
select pg_temp.check('7r a run of an older generation can''t finish', pg_temp.complete('stale', 'stale', 1, 100)->>'reason' = 'stale_run' and pg_temp.d('stale') = 'reserved|2'
  and pg_temp.live(pg_temp.s('stale')) = 'f,t,t,t', pg_temp.d('stale'));
select pg_temp.claim('stale', 2, 200);
select pg_temp.check('7r2 nor pass its submission off as the new run''s', pg_temp.complete('stale', 'stale', 2, 200) = '{"lease_completed": false, "activated": false, "reason": "submission_mismatch"}'
  and pg_temp.d('stale') = 'ingesting|2|200.1' and pg_temp.live(pg_temp.s('stale')) = 'f,t,t,t', pg_temp.d('stale'));
select pg_temp.create_run('stale', 200, 'stale-2');
select pg_temp.set_job('stale', format('resulting_submission_id = %s', pg_temp.s('stale')));
select pg_temp.check('7r3 nor is a job that names another submission finished', pg_temp.complete('stale', 'stale-2', 2, 200)->>'reason' = 'submission_mismatch');
select pg_temp.set_job('stale', 'resulting_submission_id = null');
select pg_temp.check('7s its submission does not stop the new one', pg_temp.complete('stale', 'stale-2', 2, 200)->>'activated' = 'true' and pg_temp.live(pg_temp.s('stale-2')) = 't,f,f,f'
  and pg_temp.live(pg_temp.s('stale')) = 'f,t,f,t');
select pg_temp.check('7t nor can it replace it afterwards', pg_temp.complete('stale', 'stale', 1, 100)->>'reason' = 'stale_run' and (pg_temp.j('stale')).resulting_submission_id = pg_temp.s('stale-2'));

select pg_temp.mk_case('slow');
select pg_temp.ingest('slow'), pg_temp.age('slow'), pg_temp.expire('slow');
select public.seed_repair_sweep();
select pg_temp.check('7u a run the sweep gave up on can''t finish', pg_temp.complete('slow', 'slow', 1, 100)->>'reason' = 'stale_run' and pg_temp.d('slow') like 'dispatch_uncertain|2|Grading%'
  and pg_temp.live(pg_temp.s('slow')) = 'f,t,t,t', pg_temp.d('slow'));
select pg_temp.set_job('slow', 'submission_dispatch_status = ''not_requested''');
select pg_temp.ingest('slow', 200, 'slow-2');
select pg_temp.check('7u2 the next one can', pg_temp.complete('slow', 'slow-2', 3, 200)->>'activated' = 'true' and pg_temp.d('slow') = 'completed|3|200.1' and pg_temp.live(pg_temp.s('slow-2')) = 't,f,f,f', pg_temp.d('slow'));

-- Two seeds of one target. The one ordered later wins, whichever is graded first.
select pg_temp.mk_case(n), pg_temp.mk_later_job(n, n || '-later', '30 minutes') from unnest(array['two-a', 'two-b']) n;
select pg_temp.ingest(n || '-later', 300), pg_temp.ingest(n, 100) from unnest(array['two-a', 'two-b']) n;
select pg_temp.check('7x the earlier seed is graded first: it is activated', pg_temp.complete('two-a', 'two-a', 1, 100)->>'activated' = 'true');
select pg_temp.check('7y and does not stop the later one', pg_temp.complete('two-a-later', 'two-a-later', 1, 300)->>'reason' = 'activated'
  and pg_temp.live(pg_temp.s('two-a-later')) = 't,f,f,f' and pg_temp.live(pg_temp.s('two-a')) = 'f,f,f,f');
select pg_temp.check('7z the later seed is graded first: the earlier one does not replace it', pg_temp.complete('two-b-later', 'two-b-later', 1, 300)->>'activated' = 'true'
  and pg_temp.complete('two-b', 'two-b', 1, 100)->>'reason' = 'superseded_by_newer_submission' and pg_temp.live(pg_temp.s('two-b-later')) = 't,f,f,f' and pg_temp.live(pg_temp.s('two-b')) = 'f,f,f,f');

select pg_temp.mk_case('manual');
insert into s select 'manual-old', pg_temp.mk_sub('manual', 'old-sha', '3 hours');
select pg_temp.ingest('manual');
select pg_temp.check('7v staff choose another submission meanwhile', pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s('manual-old')), 'instr') = 'true');
select pg_temp.check('7w which then stays', pg_temp.complete('manual', 'manual', 1, 100) @> '{"lease_completed": true, "activated": false, "reason": "superseded_by_manual_choice"}'
  and pg_temp.live(pg_temp.s('manual-old')) = 't,f,f,f' and pg_temp.live(pg_temp.s('manual')) = 'f,f,f,f');

-- The same choice before the run has inserted its submission.
select pg_temp.mk_case(n) from unnest(array['manual-first', 'manual-before-seed']) n;
insert into s select n || '-old', pg_temp.mk_sub(n, 'old-sha', '3 hours') from unnest(array['manual-first', 'manual-before-seed']) n;
insert into s select n || '-mid', pg_temp.mk_sub(n, 'mid-sha', '2 hours') from unnest(array['manual-first', 'manual-before-seed']) n;
select pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(n || '-old')), 'instr') from unnest(array['manual-first', 'manual-before-seed']) n;
update public.push_direct_promotion_versions set student_promoted_at = now() - interval '90 minutes' where assignment_id = (pg_temp.c('manual-before-seed')).a;
select pg_temp.ingest(n) from unnest(array['manual-first', 'manual-before-seed']) n;
select pg_temp.check('7w2 also when they chose before the run started', pg_temp.complete('manual-first', 'manual-first', 1, 100) @> '{"lease_completed": true, "activated": false, "reason": "superseded_by_newer_submission"}'
  and pg_temp.live(pg_temp.s('manual-first-old')) = 't,f,f,f' and pg_temp.live(pg_temp.s('manual-first')) = 'f,f,f,f');
select pg_temp.check('7w3 but not when they chose before the seed was ordered', pg_temp.complete('manual-before-seed', 'manual-before-seed', 1, 100)->>'activated' = 'true'
  and pg_temp.live(pg_temp.s('manual-before-seed')) = 't,f,f,f');

-- ---------------------------------------------------------------------------------------------
-- 8. Push-direct
-- ---------------------------------------------------------------------------------------------
-- The claim of the request named p_request, or after the case. The next functions act for the same request.
create function pg_temp.take(n text, p_generation integer default 1, p_request text default null) returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_claim_push_direct_ingestion(%s, %s, %L)', (pg_temp.c(n)).job, p_generation, pg_temp.token(coalesce(p_request, n)))) $$;
create function pg_temp.push(n text, p_name text, p_sha text default 'result-sha', p_seed boolean default true, p_generation integer default 1, p_request text default null, p_event text default null, p_version bigint default null)
returns text language sql as $$
  select pg_temp.svc(format('insert into s select %L, public.create_push_direct_submission_row(p_assignment_id => %s, p_class_id => %s, p_repository => %L, p_repository_id => %s,
    p_sha => %L, p_profile_id => %L, p_assignment_group_id => %L%s)', p_name, v.a, pg_temp.cls(), r.repository, r.id, p_sha, r.profile_id, r.assignment_group_id,
    case when p_seed then format(', p_bypass_early_finalization => true, p_staff_triggered => true, p_seed_job_id => %s, p_seed_generation => %s, p_seed_claim_token => %L', v.job, p_generation,
      pg_temp.token(coalesce(p_request, n))) else '' end || case when p_event is not null then format(', p_push_event_id => %L', p_event) else '' end
      || case when p_version is not null then format(', p_expected_promotion_version => %s', p_version) else '' end))->>'error'
  from pg_temp.c(n) v join public.repositories r on r.id = v.tgt
$$;
create function pg_temp.files(p_name text) returns void language sql as $$
  insert into public.submission_files (submission_id, name, contents, class_id, profile_id, assignment_group_id)
  select id, 'Main.java', 'x', class_id, profile_id, assignment_group_id from public.submissions where id = pg_temp.s(p_name)
$$;
-- Without p_request, for the request that has the claim, if there is one.
create function pg_temp.activate(n text, p_name text, p_generation integer default 1, p_request text default null, p_version bigint default null) returns jsonb language sql as $$
  select pg_temp.rpc(format('activate_seed_push_direct_submission(%s, %s, %s, %L, %L)', (pg_temp.c(n)).job, p_generation, pg_temp.s(p_name), p_version,
                            coalesce(pg_temp.token(p_request), (pg_temp.j(n)).push_direct_claim_token)))
$$;
create function pg_temp.clean(n text, p_name text, p_generation integer default 1, p_request text default null, p_error text default null) returns text language sql as $$
  select concat_ws(' ', r->>'deleted', r->>'recorded', r->>'reason')
  from pg_temp.rpc(format('cleanup_failed_seed_push_direct_submission(%s, %s, %L, %s, %L)', (pg_temp.c(n)).job, p_generation, pg_temp.token(coalesce(p_request, n)),
                          pg_temp.s(p_name), p_error)) r
$$;
select pg_temp.mk_case(n, n like '%solo') from unnest(array['push', 'push-solo']) n;
insert into s select n || '-old', pg_temp.mk_sub(n, 'old-sha', '3 hours') from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8a no claim without a reservation', pg_temp.take('push', 0)->>'reason' = 'not_dispatched');
select pg_temp.reserve(n) from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8a2 no seed row without a claim', pg_temp.push('push', 'push') like '55000%' and pg_temp.d('push') = 'reserved|1');
select pg_temp.check('8a3 the request claims the job: ' || n, pg_temp.take(n)->>'ok' = 'true' and pg_temp.d(n) = 'ingesting|1', pg_temp.d(n)) from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8a4 it may ask again, another may not, nor for another generation, nor a run', pg_temp.take('push')->>'ok' = 'true' and pg_temp.take('push', 1, 'other')->>'reason' = 'claimed_by_another_request'
  and pg_temp.take('push', 0)->>'reason' = 'stale_generation' and pg_temp.claim('push', 1, 100)->>'ok' is distinct from 'true');
select pg_temp.check('8a5 nor may another request or generation create the row', pg_temp.push('push', 'push', p_request => 'other') like '55000%' and pg_temp.push('push', 'push', p_generation => 0) like '55000%');
select pg_temp.check('8b nor of another commit', pg_temp.push('push', 'push', 'other-sha') like '22023%');
select pg_temp.check('8c a seed row is created: ' || n, pg_temp.push(n, n) is null) from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8d inactive, staff-triggered and linked: ' || n, (select not is_active and ingestion_pending and staff_triggered and seed_job_id = (pg_temp.c(n)).job and submitted_via = 'git'
  from pg_temp.sub(pg_temp.s(n))) and pg_temp.live(pg_temp.s(n || '-old')) = 't,f,f,f') from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8e not activated while its files are missing', pg_temp.activate('push', 'push') @> '{"ok": false, "activated": false, "reason": "rejected_or_empty"}');
select pg_temp.files(n) from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8f nor for another generation', pg_temp.activate('push', 'push', 0)->>'reason' = 'stale_generation' and pg_temp.d('push') = 'ingesting|1');
select pg_temp.check('8f2 nor for another request, and it stays pending until then', pg_temp.activate('push', 'push', 1, 'other')->>'reason' = 'claim_lost' and pg_temp.live(pg_temp.s('push')) like 'f,t,%');
select pg_temp.check('8g with its files it is: ' || n, pg_temp.activate(n, n) @> jsonb_build_object('ok', true, 'activated', true, 'reason', 'activated', 'submission_id', pg_temp.s(n)))
from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8h and replaces the old one: ' || n, pg_temp.live(pg_temp.s(n)) = 't,f,f,f' and pg_temp.live(pg_temp.s(n || '-old')) = 'f,f,f,f' and pg_temp.d(n) = 'completed|1'
  and (pg_temp.j(n)).resulting_submission_id = pg_temp.s(n), pg_temp.d(n)) from unnest(array['push', 'push-solo']) n;
select pg_temp.check('8i the same call again gets the same answer', pg_temp.activate('push', 'push') @> '{"ok": true, "activated": true, "replayed": true}');
select pg_temp.check('8j an ordinary push is active at once, and not staff-triggered', pg_temp.push('push', 'push-own', 'own-sha', false) is null
  and (select is_active and not staff_triggered and seed_job_id is null from pg_temp.sub(pg_temp.s('push-own'))));

-- The commit had a submission before the seed, which changed nothing.
select pg_temp.mk_case('same', false, '{"status": "skipped_unchanged"}');
insert into s select 'same', pg_temp.mk_sub('same', 'result-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
-- The assignment had an autograder then.
insert into s select 'same-actions', pg_temp.mk_sub('same', 'result-sha', '150 minutes');
insert into s select 'same-other', pg_temp.mk_sub('same', 'old-sha', '2 hours');
insert into s select 'same-wrong', pg_temp.mk_sub('push', 'result-sha', '3 hours', false);
insert into public.submission_files (submission_id, name, contents, class_id, assignment_group_id) select id, 'Main.java', 'x', class_id, assignment_group_id from public.submissions where id in (pg_temp.s('same'), pg_temp.s('same-actions'));
select pg_temp.reserve('same');
create function pg_temp.activate_if(p_change text) returns text language plpgsql as $$
declare
  v_out text;
begin
  begin
    execute p_change;
    v_out := pg_temp.activate('same', 'same')->>'reason' || ' ' || pg_temp.d('same') || ' ' || pg_temp.live(pg_temp.s('same-other'));
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    return v_out;
  end;
end $$;
select pg_temp.check('8k not eligible: ' || v.label, r.out = v.reason || ' reserved|1 t,f,f,f', r.out)
from (values ('a staged preview', 'update public.submissions set is_staged = true where id = pg_temp.s(''same'')', 'not_gradable'),
  ('a NOT-GRADED one', 'update public.submissions set is_not_graded = true where id = pg_temp.s(''same'')', 'not_gradable'),
  ('one being ingested', 'update public.submissions set ingestion_pending = true where id = pg_temp.s(''same'')', 'ingestion_pending'),
  ('one without files', 'delete from public.submission_files where submission_id = pg_temp.s(''same'')', 'rejected_or_empty'),
  ('a rejected one', 'insert into public.workflow_run_error (repository_id, class_id, submission_id, run_number, run_attempt, name, data, is_private)
     select repository_id, class_id, id, 0, 0, ''rejected'', ''{}'', false from public.submissions where id = pg_temp.s(''same'')', 'rejected_or_empty')) v(label, change, reason)
cross join lateral pg_temp.activate_if(v.change) r(out);
select pg_temp.check('8l nor one of another group', pg_temp.activate('same', 'same-wrong')->>'reason' = 'submission_mismatch' and pg_temp.d('same') = 'reserved|1');
select pg_temp.check('8l2 nor what Actions submitted for the same commit', pg_temp.activate('same', 'same-actions') @> '{"ok": false, "activated": false, "reason": "not_push_direct"}'
  and pg_temp.d('same') = 'reserved|1' and pg_temp.live(pg_temp.s('same-other')) = 't,f,f,f');
select pg_temp.check('8l3 nor any but the one the job names', r.out = 'submission_mismatch', r.out)
from pg_temp.after_set('same', format('resulting_submission_id = %s', pg_temp.s('same-other')), 'pg_temp.activate(''same'', ''same'')->>''reason''') r(out);
select pg_temp.set_job('same', 'resulting_submission_id = null');
select pg_temp.check('8m the existing submission is activated', pg_temp.activate('same', 'same')->>'activated' = 'true' and pg_temp.live(pg_temp.s('same')) = 't,f,f,f'
  and pg_temp.live(pg_temp.s('same-other')) = 'f,f,f,f' and (pg_temp.j('same')).resulting_submission_id = pg_temp.s('same'));
select pg_temp.set_job('same', 'submission_dispatch_status = ''reserved'', dispatch_generation = 2');
select pg_temp.check('8n one that is active already stays', pg_temp.activate('same', 'same', 2)->>'activated' = 'true' and pg_temp.live(pg_temp.s('same')) = 't,f,f,f' and pg_temp.d('same') = 'completed|2');

select pg_temp.mk_case(n) from unnest(array['push-new-active', 'push-new-pending', 'push-gone']) n;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n), pg_temp.files(n) from unnest(array['push-new-active', 'push-new-pending', 'push-gone']) n;
insert into s values ('push-new-active-own', pg_temp.mk_sub('push-new-active', 'own-sha', '1 minute')),
  ('push-new-pending-own', pg_temp.mk_sub('push-new-pending', 'own-sha', '1 minute', false, 'ingestion_pending = true, activate_on_ingestion_complete = true'));
select pg_temp.check('8o newer work wins: ' || n, pg_temp.activate(n, n) @> '{"ok": true, "activated": false, "reason": "superseded_by_newer_submission"}'
  and pg_temp.live(pg_temp.s(n)) = 'f,f,f,f' and pg_temp.live(pg_temp.s(n || '-own')) = own and pg_temp.d(n) = 'completed|1|superseded_by_newer_submission'
  and (pg_temp.j(n)).resulting_submission_id = pg_temp.s(n), pg_temp.d(n))
from (values ('push-new-active', 't,f,f,f'), ('push-new-pending', 'f,t,t,f')) v(n, own);
select pg_temp.leave('push-gone', 's4');
select pg_temp.check('8p changed recipients fail the dispatch', pg_temp.activate('push-gone', 'push-gone')->>'reason' = 'recipients_changed'
  and pg_temp.live(pg_temp.s('push-gone')) like 'f,t,%' and pg_temp.d('push-gone') = 'failed|1|target_membership_changed', pg_temp.d('push-gone'));
select pg_temp.check('8p2 and the request then removes its submission', pg_temp.clean('push-gone', 'push-gone', p_error => 'late') = 'true false deleted'
  and pg_temp.sub(pg_temp.s('push-gone')) is null and pg_temp.d('push-gone') = 'failed|1|target_membership_changed', pg_temp.d('push-gone'));

-- A force push back to a commit that was submitted before the seed. Its submission keeps its created_at.
create function pg_temp.student_version(p_name text) returns bigint language sql as $$ select public.push_direct_student_promotion_version(pg_temp.s(p_name)) $$;
create function pg_temp.version(p_name text) returns bigint language sql as $$ select public.push_direct_promotion_version(pg_temp.s(p_name)) $$;
create function pg_temp.promote(p_name text, p_version bigint) returns text language sql as $$
  select pg_temp.svc(format('select public.promote_push_direct_submission(%s, (select max(id) from public.submissions), %s)', pg_temp.s(p_name), p_version)) #>> '{}' $$;
select pg_temp.mk_case(n) from unnest(array['force-first', 'force-last', 'force-same']) n;
insert into s select n || '-old', pg_temp.mk_sub(n, 'old-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from unnest(array['force-first', 'force-last', 'force-same']) n;
insert into s select n || '-mid', pg_temp.mk_sub(n, 'mid-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from unnest(array['force-first', 'force-last', 'force-same']) n;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n), pg_temp.files(n) from unnest(array['force-first', 'force-last']) n;
insert into s select 'force-same', pg_temp.mk_sub('force-same', 'result-sha', '150 minutes', false, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
select pg_temp.files('force-same'), pg_temp.reserve('force-same');
create temp table fx_version as select n, pg_temp.version(n) as v, pg_temp.student_version(n) as sv from unnest(array['force-first', 'force-last', 'force-same']) n;
select pg_temp.check('8q the student goes back to an old commit first', pg_temp.promote('force-first-old', (select v from fx_version where n = 'force-first')) = 'promoted');
select pg_temp.check('8r the seed then does not replace it', pg_temp.activate('force-first', 'force-first', p_version => (select sv from fx_version where n = 'force-first'))
  @> '{"ok": true, "activated": false, "reason": "superseded_by_newer_submission"}' and pg_temp.live(pg_temp.s('force-first-old')) = 't,f,f,f'
  and pg_temp.live(pg_temp.s('force-first')) = 'f,f,f,f' and pg_temp.d('force-first') = 'completed|1|superseded_by_newer_submission', pg_temp.d('force-first'));
select pg_temp.check('8s the seed is first', pg_temp.activate('force-last', 'force-last', p_version => (select sv from fx_version where n = 'force-last'))->>'activated' = 'true');
select pg_temp.check('8t a promotion that was decided before it is refused', pg_temp.promote('force-last-old', (select v from fx_version where n = 'force-last')) = 'superseded'
  and pg_temp.live(pg_temp.s('force-last')) = 't,f,f,f');
select pg_temp.check('8u one decided after it is not', pg_temp.promote('force-last-old', pg_temp.version('force-last-old')) = 'promoted' and pg_temp.live(pg_temp.s('force-last-old')) = 't,f,f,f'
  and pg_temp.live(pg_temp.s('force-last')) = 'f,f,f,f');
select pg_temp.check('8v a promotion of the submission that the seed reuses', pg_temp.promote('force-same', (select v from fx_version where n = 'force-same')) = 'promoted');
select pg_temp.check('8w is what the seed wanted', pg_temp.activate('force-same', 'force-same', p_version => (select sv from fx_version where n = 'force-same'))->>'activated' = 'true'
  and pg_temp.live(pg_temp.s('force-same')) = 't,f,f,f');

-- A later seed activated a submission the commit already had. That row belongs to no seed job.
select pg_temp.mk_case('reuse');
insert into s select 'reuse-old', pg_temp.mk_sub('reuse', 'result-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
insert into s select 'reuse-mid', pg_temp.mk_sub('reuse', 'mid-sha', '2 hours');
select pg_temp.mk_later_job('reuse', 'reuse-later', '30 minutes');
insert into public.submission_files (submission_id, name, contents, class_id, assignment_group_id) select id, 'Main.java', 'x', class_id, assignment_group_id from public.submissions where id = pg_temp.s('reuse-old');
select pg_temp.reserve('reuse-later'), pg_temp.ingest('reuse');
select pg_temp.check('8x a later seed reuses a submission', pg_temp.activate('reuse-later', 'reuse-old')->>'activated' = 'true');
select pg_temp.check('8y which the earlier seed does not replace', pg_temp.complete('reuse', 'reuse', 1, 100)->>'reason' = 'superseded_by_newer_submission' and pg_temp.live(pg_temp.s('reuse-old')) = 't,f,f,f');

-- What the target chose since the seed was ordered. Seed B is ordered after everything it submitted itself.
select pg_temp.mk_case(n) from unnest(array['chose-force', 'chose-older', 'chose-manual', 'chose-nothing']) n;
insert into s select n || '-old', pg_temp.mk_sub(n, 'old-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from unnest(array['chose-older', 'chose-manual']) n;
insert into s select n || '-mid', pg_temp.mk_sub(n, 'mid-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from unnest(array['chose-older', 'chose-manual']) n;
select pg_temp.mk_later_job(n, n || '-b', '30 minutes'), pg_temp.set_job(n || '-b', 'result_sha = ''b-sha''') from unnest(array['chose-force', 'chose-older', 'chose-manual', 'chose-nothing']) n;
-- Seed A comes first, and both requests of the last case are at work together.
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n), pg_temp.files(n) from unnest(array['chose-force', 'chose-nothing']) n;
select pg_temp.reserve(n || '-b'), pg_temp.take(n || '-b'), pg_temp.push(n || '-b', n || '-b', 'b-sha'), pg_temp.files(n || '-b') from unnest(array['chose-force', 'chose-older', 'chose-manual', 'chose-nothing']) n;
create temp table fx_chose as select n, pg_temp.version(n || '-b') as v, pg_temp.student_version(n || '-b') as sv from unnest(array['chose-force', 'chose-older', 'chose-manual', 'chose-nothing']) n;
select pg_temp.check('8za seed A is activated: ' || n, pg_temp.activate(n, n, p_version => (select sv from fx_chose f where f.n = v.n))->>'activated' = 'true')
from unnest(array['chose-force', 'chose-nothing']) v(n);
select pg_temp.check('8zb which is no choice of the student''s', pg_temp.version('chose-nothing') > (select v from fx_chose where n = 'chose-nothing')
  and pg_temp.student_version('chose-nothing') = (select sv from fx_chose where n = 'chose-nothing')
  and (select student_promoted_at is null from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('chose-nothing')).a));
select pg_temp.check('8zc the student pushes back to seed A''s commit', pg_temp.promote('chose-force', pg_temp.version('chose-force')) = 'promoted');
select pg_temp.check('8zd or to a commit from before the seed', pg_temp.promote('chose-older-old', (select v from fx_chose where n = 'chose-older')) = 'promoted');
-- and then pushes one that is rejected.
insert into s select 'chose-older-rejected', pg_temp.mk_sub('chose-older', 'rejected-sha', '0', false, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
insert into public.workflow_run_error (repository_id, class_id, submission_id, run_number, run_attempt, name, data, is_private)
select repository_id, class_id, id, 0, 0, 'rejected', '{}', false from public.submissions where id = pg_temp.s('chose-older-rejected');
select pg_temp.check('8ze or staff choose one by hand', pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s('chose-manual-old')), 'instr') = 'true');
-- 8zf reads no version, as a caller that starts after the choice: the version it would read has the choice in it.
select pg_temp.check('8zf seed B does not replace it: ' || n, pg_temp.activate(n || '-b', n || '-b') @> '{"ok": true, "activated": false, "reason": "superseded_by_newer_submission"}'
  and pg_temp.live(pg_temp.s(own)) = 't,f,f,f' and pg_temp.live(pg_temp.s(n || '-b')) = 'f,f,f,f' and pg_temp.d(n || '-b') = 'completed|1|superseded_by_newer_submission', pg_temp.d(n || '-b'))
from (values ('chose-force', 'chose-force'), ('chose-older', 'chose-older-old'), ('chose-manual', 'chose-manual-old')) v(n, own);
select pg_temp.check('8zg seed B replaces seed A, though A was activated after B read the version', pg_temp.activate('chose-nothing-b', 'chose-nothing-b', p_version => (select sv from fx_chose where n = 'chose-nothing'))->>'activated' = 'true'
  and pg_temp.live(pg_temp.s('chose-nothing-b')) = 't,f,f,f' and pg_temp.live(pg_temp.s('chose-nothing')) = 'f,f,f,f');

-- A push back to seed A's commit, 45 minutes ago, and seed B, ordered 30 minutes ago. The push is delivered twice.
-- p_record_only as from a webhook that found the submission active. All of this is one transaction, and a choice by hand
-- takes the clock's time, which is later than now(). So a push made after one needs a negative p_age.
create function pg_temp.redeliver(p_name text, p_age interval, p_event text, p_record_only boolean default false) returns text language sql as $$
  select pg_temp.svc(format('select public.promote_push_direct_submission(%s, (select max(id) from public.submissions), %s, false, %L, %L, %L)',
    pg_temp.s(p_name), pg_temp.version(p_name), now() - p_age, p_event, p_record_only)) #>> '{}' $$;
create function pg_temp.choice(n text) returns text language sql as $$
  select concat_ws('|', version, student_promotion_version, extract(epoch from now() - student_promoted_at)::int / 60, array_to_string(student_push_event_ids, ','))
  from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a $$;
select pg_temp.mk_case(n), pg_temp.mk_later_job(n, n || '-b', '30 minutes'), pg_temp.set_job(n || '-b', 'result_sha = ''b-sha''') from unnest(array['replay', 'replay-new']) n;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n), pg_temp.files(n) from unnest(array['replay', 'replay-new']) n;
select pg_temp.reserve(n || '-b'), pg_temp.take(n || '-b'), pg_temp.push(n || '-b', n || '-b', 'b-sha'), pg_temp.files(n || '-b') from unnest(array['replay', 'replay-new']) n;
select pg_temp.activate(n, n) from unnest(array['replay', 'replay-new']) n;
select pg_temp.check('8zj the first delivery is a choice made when the push was: ' || n, pg_temp.redeliver(n, '45 minutes', 'e1') = 'promoted' and pg_temp.choice(n) = '2|1|45|e1', pg_temp.choice(n))
from unnest(array['replay', 'replay-new']) n;
select pg_temp.check('8zk the second changes nothing', pg_temp.redeliver('replay', '45 minutes', 'e1') = 'duplicate' and pg_temp.choice('replay') = '2|1|45|e1', pg_temp.choice('replay'));
-- As from Forgejo, where a redelivery has a new time.
select pg_temp.check('8zl nor when it says another time', pg_temp.redeliver('replay', '0', 'e1') = 'duplicate' and pg_temp.choice('replay') = '2|1|45|e1', pg_temp.choice('replay'));
select pg_temp.check('8zm an older push that comes late is no newer choice', pg_temp.redeliver('replay', '50 minutes', 'e0') = 'promoted' and pg_temp.choice('replay') = '3|1|45|e1,e0', pg_temp.choice('replay'));
select pg_temp.check('8zn seed B replaces seed A', pg_temp.activate('replay-b', 'replay-b', p_version => pg_temp.student_version('replay-b'))->>'activated' = 'true'
  and pg_temp.live(pg_temp.s('replay-b')) = 't,f,f,f', pg_temp.d('replay-b'));
select pg_temp.check('8zo another push of the same commit is a choice', pg_temp.redeliver('replay-new', '5 minutes', 'e2') = 'promoted' and pg_temp.choice('replay-new') = '3|2|5|e1,e2', pg_temp.choice('replay-new'));
select pg_temp.check('8zp which seed B respects', pg_temp.activate('replay-new-b', 'replay-new-b')->>'reason' = 'superseded_by_newer_submission' and pg_temp.live(pg_temp.s('replay-new')) = 't,f,f,f');
select pg_temp.check('8zq a time in the future counts as now', pg_temp.redeliver('replay-new', '-1 day', 'e3') = 'promoted'
  and (select student_promoted_at <= clock_timestamp() from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('replay-new')).a));
-- One statement each: in a single query every call would read the version from before the first.
do $$ begin
  for i in 1..120 loop
    if pg_temp.redeliver('replay-new', '0', 'n' || i) is distinct from 'promoted' then raise exception 'push n% was not recorded', i; end if;
  end loop;
end $$;
select pg_temp.check('8zr the last 100 pushes are kept', (select cardinality(student_push_event_ids) = 100 and student_push_event_ids[1] = 'n21' and student_push_event_ids[100] = 'n120'
  from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('replay-new')).a));

-- Forgejo pushes whose payload has no repository.updated_at: the same move of the branch made twice has the same id.
select pg_temp.mk_case('flip');
insert into s select 'flip-a', pg_temp.mk_sub('flip', 'a-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
insert into s select 'flip-b', pg_temp.mk_sub('flip', 'b-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
-- The recorded unstamped: ids, oldest first. And an event, if its id is one.
create function pg_temp.unstamped(n text) returns text language sql as $$
  select coalesce((select string_agg(e.key, ',' order by e.value::bigint) from jsonb_each(v.unstamped_push_events) e), '')
  from public.push_direct_promotion_versions v where v.assignment_id = (pg_temp.c(n)).a $$;
create function pg_temp.un(p_event text) returns text language sql as $$ select case when p_event like 'unstamped:%' then p_event else '' end $$;
-- Which of the two is active, the unstamped ids, and the stamped ids.
create function pg_temp.flip() returns text language sql as $$
  select concat_ws('|', (select string_agg(x.name, ',') from s x join public.submissions u on u.id = x.id where x.name in ('flip-a', 'flip-b') and u.is_active),
    pg_temp.unstamped('flip'), array_to_string(student_push_event_ids, ','))
  from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('flip')).a $$;
select pg_temp.check('8fs B to A', pg_temp.redeliver('flip-a', '50 minutes', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8fs2 makes A active, and its id is not kept with the stamped ones', pg_temp.flip() = 'flip-a|unstamped:b:a-sha:t|', pg_temp.flip());
create temp table fx_flip as select pg_temp.choice('flip') as choice;
select pg_temp.check('8ft the same push again changes nothing', pg_temp.redeliver('flip-a', '0', 'unstamped:b:a-sha:t') = 'duplicate');
select pg_temp.check('8ft2 not even the time of the choice', pg_temp.choice('flip') = (select choice from fx_flip), pg_temp.choice('flip'));
select pg_temp.check('8fu A to B', pg_temp.redeliver('flip-b', '40 minutes', 'unstamped:a:b-sha:t') = 'promoted');
select pg_temp.check('8fu2 makes B active', pg_temp.flip() = 'flip-b|unstamped:a:b-sha:t|', pg_temp.flip());
select pg_temp.check('8fv B to A once more is another push', pg_temp.redeliver('flip-a', '30 minutes', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8fv2 and makes A active again', pg_temp.flip() = 'flip-a|unstamped:b:a-sha:t|', pg_temp.flip());
select pg_temp.check('8fv3 delivered again, it is a duplicate', pg_temp.redeliver('flip-a', '0', 'unstamped:b:a-sha:t') = 'duplicate');
-- Choosing by hand does not move the branch.
select pg_temp.check('8fw staff choose B by hand', pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s('flip-b')), 'instr') = 'true');
select pg_temp.check('8fw2 and the push delivered again does not undo it', pg_temp.redeliver('flip-a', '0', 'unstamped:b:a-sha:t') = 'duplicate');
select pg_temp.check('8fw3 so B stays', pg_temp.flip() = 'flip-b|unstamped:b:a-sha:t|', pg_temp.flip());
select pg_temp.check('8fx a push without an id', pg_temp.redeliver('flip-b', '20 minutes', null) = 'promoted');
select pg_temp.check('8fx2 shows that the branch has left A too', pg_temp.flip() = 'flip-b||', pg_temp.flip());
select pg_temp.check('8fx3 so the same id counts again', pg_temp.redeliver('flip-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8fy a stamped push', pg_temp.redeliver('flip-b', '10 minutes', 'a:b:t1') = 'promoted');
select pg_temp.check('8fy2 and another one after it', pg_temp.redeliver('flip-a', '5 minutes', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8fy3 the stamped push stays a duplicate', pg_temp.redeliver('flip-b', '0', 'a:b:t1') = 'duplicate');
select pg_temp.check('8fy4 and A stays active, but the branch was seen at B', pg_temp.flip() = 'flip-a||a:b:t1', pg_temp.flip());
select pg_temp.check('8fy5 so B to A is recorded again', pg_temp.redeliver('flip-a', '5 minutes', 'unstamped:b:a-sha:t') = 'promoted' and pg_temp.flip() = 'flip-a|unstamped:b:a-sha:t|a:b:t1', pg_temp.flip());
-- After a choice by hand, the student pushes to the commit that staff chose. It is active already.
select pg_temp.check('8ga staff choose B again', pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s('flip-b')), 'instr') = 'true');
select pg_temp.check('8ga2 B to A delivered again does not undo it', pg_temp.redeliver('flip-a', '0', 'unstamped:b:a-sha:t') = 'duplicate' and pg_temp.flip() = 'flip-b|unstamped:b:a-sha:t|a:b:t1', pg_temp.flip());
select pg_temp.check('8gb A to B is recorded though B is active', pg_temp.redeliver('flip-b', '0', 'unstamped:a:b-sha:t', true) = 'promoted' and pg_temp.flip() = 'flip-b|unstamped:a:b-sha:t|a:b:t1', pg_temp.flip());
select pg_temp.check('8gb2 and delivered again it is a duplicate', pg_temp.redeliver('flip-b', '0', 'unstamped:a:b-sha:t') = 'duplicate');
select pg_temp.check('8gc so B to A makes A active', pg_temp.redeliver('flip-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted' and pg_temp.flip() = 'flip-a|unstamped:b:a-sha:t|a:b:t1', pg_temp.flip());
-- A seed's new submission is no push. The student's is one.
select pg_temp.reserve('flip'), pg_temp.take('flip');
select pg_temp.check('8gd a seed creates a submission', pg_temp.push('flip', 'flip-seed') is null);
select pg_temp.check('8gd1 that belongs to the seed', (select seed_job_id is not null from public.submissions where id = pg_temp.s('flip-seed')));
select pg_temp.check('8gd2 which leaves the recorded push', pg_temp.flip() = 'flip-a|unstamped:b:a-sha:t|a:b:t1' and pg_temp.redeliver('flip-a', '0', 'unstamped:b:a-sha:t') = 'duplicate', pg_temp.flip());
select pg_temp.check('8ge a push creates a submission', pg_temp.push('flip', 'flip-c', 'c-sha', false) is null);
select pg_temp.check('8ge1 that is active', (select is_active from public.submissions where id = pg_temp.s('flip-c')));
select pg_temp.check('8ge2 which forgets the push to A, and no stamped one', pg_temp.flip() = '|a:b:t1', pg_temp.flip());
select pg_temp.check('8ge3 so the same move is another push', pg_temp.redeliver('flip-a', '0', 'unstamped:b:a-sha:t') = 'promoted' and pg_temp.flip() = 'flip-a|unstamped:b:a-sha:t|a:b:t1', pg_temp.flip());

-- The push that created the active submission is delivered again after a seed was ordered. The submission is from before
-- create_push_direct_submission_row recorded the push, and Forgejo's second one has a new time. It is no choice made after the seed.
create temp table fx_recreate(n text, event text, stamped text);
insert into fx_recreate values ('recreate', 'unstamped:0:own-sha:t', ''), ('recreate-stamped', '0:own:t1', '0:own:t1');
select pg_temp.mk_case(n) from fx_recreate;
insert into s select n || '-old', pg_temp.mk_sub(n, 'own-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_recreate;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n), pg_temp.files(n) from fx_recreate;
select pg_temp.check('8gf the push is recorded: ' || n, pg_temp.redeliver(n || '-old', '0', event, true) = 'promoted') from fx_recreate;
select pg_temp.check('8gf2 but not as a choice: ' || n, (select student_promoted_at is null and student_promotion_version = 1 and pg_temp.unstamped(n) = pg_temp.un(event)
  and array_to_string(student_push_event_ids, ',') = stamped
  from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a), pg_temp.choice(n)) from fx_recreate;
select pg_temp.check('8gf3 so a seed that reads the version after it replaces that submission: ' || n, pg_temp.activate(n, n, p_version => pg_temp.student_version(n))->>'activated' = 'true' and pg_temp.live(pg_temp.s(n)) = 't,f,f,f', pg_temp.d(n)) from fx_recreate;

-- A push creates C while B is active, staff choose B by hand, and the push is delivered again. The
-- submitter has no promotion row yet, which is the usual case. No delivery in between: it would record the push itself.
create function pg_temp.pushes(n text) returns text language sql as $$
  select concat_ws('|', version, student_promotion_version, coalesce(student_promoted_at::text, 'null'), pg_temp.unstamped(n), array_to_string(student_push_event_ids, ','))
  from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a $$;
create function pg_temp.is_live(p_name text) returns boolean language sql as $$ select is_active from public.submissions where id = pg_temp.s(p_name) $$;
create temp table fx_created(n text, event text, stamped text, pushes text);
insert into fx_created values ('created-stamped', 'b:c:t1', 'b:c:t1'), ('created-unstamped', 'unstamped:b:c-sha:t', '');
select pg_temp.mk_case(n) from fx_created;
insert into s select n || '-b', pg_temp.mk_sub(n, 'b-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_created;
select pg_temp.check('8ha no push is recorded yet: ' || n, pg_temp.pushes(n) is null) from fx_created;
select pg_temp.check('8ha2 a push creates a submission: ' || n, pg_temp.push(n, n || '-c', 'c-sha', false, p_event => event) is null) from fx_created;
select pg_temp.check('8ha3 that is active: ' || n, pg_temp.is_live(n || '-c') and not pg_temp.is_live(n || '-b')) from fx_created;
select pg_temp.check('8ha4 and is recorded, but not as a choice: ' || n, pg_temp.pushes(n) = '1|0|null|' || pg_temp.un(event) || '|' || stamped, pg_temp.pushes(n)) from fx_created;
select pg_temp.check('8hc staff choose the older one by hand: ' || n, pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(n || '-b')), 'instr') = 'true') from fx_created;
update fx_created set pushes = pg_temp.pushes(n);
select pg_temp.check('8hc2 which is a choice, and leaves the push: ' || n, pushes like '1|1|2%|' || pg_temp.un(event) || '|' || stamped, pushes) from fx_created;
select pg_temp.check('8hd the push delivered again is a duplicate: ' || n, pg_temp.redeliver(n || '-c', '0', event) = 'duplicate') from fx_created;
select pg_temp.check('8hd2 so the older one stays active, and nothing is recorded: ' || n, pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-c') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_created;

-- Staff choose B while the branch is at A, the student pushes A to B, staff choose A, and the push is delivered again.
create temp table fx_hand(n text, event text, stamped text, pushes text);
insert into fx_hand values ('hand-stamped', 'a:b:t1', 'a:b:t1'), ('hand-unstamped', 'unstamped:a:b-sha:t', '');
select pg_temp.mk_case(n) from fx_hand;
insert into s select n || '-b', pg_temp.mk_sub(n, 'b-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_hand;
insert into s select n || '-a', pg_temp.mk_sub(n, 'a-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_hand;
select pg_temp.check('8hi staff choose B by hand: ' || n, pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(n || '-b')), 'instr') = 'true' and pg_temp.is_live(n || '-b')) from fx_hand;
update fx_hand set pushes = pg_temp.pushes(n);
select pg_temp.check('8hi2 A to B is recorded though B is active: ' || n, pg_temp.redeliver(n || '-b', '0', event, true) = 'promoted' and pg_temp.is_live(n || '-b')) from fx_hand;
select pg_temp.check('8hi3 but not as a choice: ' || n, pushes like '0|1|2%||' and pg_temp.pushes(n) = '1|2|' || split_part(pushes, '|', 3) || '|' || pg_temp.un(event) || '|' || stamped, pg_temp.pushes(n)) from fx_hand;
select pg_temp.check('8hi4 staff choose A by hand: ' || n, pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(n || '-a')), 'instr') = 'true') from fx_hand;
update fx_hand set pushes = pg_temp.pushes(n);
select pg_temp.check('8hi5 A to B delivered again is a duplicate: ' || n, pg_temp.redeliver(n || '-b', '0', event) = 'duplicate') from fx_hand;
select pg_temp.check('8hi6 so A stays active, and nothing is recorded: ' || n, pg_temp.is_live(n || '-a') and not pg_temp.is_live(n || '-b') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_hand;

-- A is active when a push back to it arrives, and staff choose B while the webhook checks the branch head. A is the
-- student's own submission or a seed's.
create temp table fx_race(n text, event text, stamped text, by_seed boolean, v bigint, pushes text);
insert into fx_race values ('race-stamped', 'b:a:t1', 'b:a:t1', false), ('race-unstamped', 'unstamped:b:a-sha:t', '', false),
  ('race-seed-stamped', 'b:a:t1', 'b:a:t1', true), ('race-seed-unstamped', 'unstamped:b:result-sha:t', '', true);
select pg_temp.mk_case(n) from fx_race;
insert into s select n || '-b', pg_temp.mk_sub(n, 'b-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_race;
insert into s select n || '-a', pg_temp.mk_sub(n, 'a-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_race where not by_seed;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n || '-a'), pg_temp.files(n || '-a') from fx_race where by_seed;
select pg_temp.check('8ia seed A is activated: ' || n, pg_temp.activate(n, n || '-a')->>'activated' = 'true') from fx_race where by_seed;
update fx_race set v = pg_temp.version(n || '-a');
select pg_temp.check('8ia2 staff choose B by hand: ' || n, pg_temp.is_live(n || '-a') and pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(n || '-b')), 'instr') = 'true') from fx_race;
select pg_temp.check('8ia3 which leaves the version: ' || n, pg_temp.version(n || '-a') = v) from fx_race;
update fx_race set pushes = pg_temp.pushes(n);
select pg_temp.check('8ib the push is recorded: ' || n, pg_temp.redeliver(n || '-a', '0', event, true) = 'promoted') from fx_race;
select pg_temp.check('8ib2 but B stays active: ' || n, pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a')) from fx_race;
select pg_temp.check('8ib3 and the last choice is that of staff: ' || n, pg_temp.pushes(n) = (v + 1) || '|' || split_part(pushes, '|', 2) || '|' || split_part(pushes, '|', 3) || '|' || pg_temp.un(event) || '|' || stamped, pg_temp.pushes(n)) from fx_race;
update fx_race set pushes = pg_temp.pushes(n);
-- The redelivery finds A inactive, so it asks for a promotion.
select pg_temp.check('8ic delivered again it is a duplicate: ' || n, pg_temp.redeliver(n || '-a', '0', event) = 'duplicate' and pg_temp.redeliver(n || '-a', '0', event, true) = 'duplicate') from fx_race;
select pg_temp.check('8ic2 so B stays active, and nothing is recorded: ' || n, pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_race;
select pg_temp.check('8ic3 recording is refused like a promotion when the version has changed', pg_temp.svc(format('select public.promote_push_direct_submission(%s, (select max(id) from public.submissions), %s, p_push_event_id => ''b:a:t9'', p_record_only => true)',
  pg_temp.s('race-stamped-a'), (select v from fx_race where n = 'race-stamped'))) #>> '{}' = 'superseded' and pg_temp.pushes('race-stamped') = (select pushes from fx_race where n = 'race-stamped'));

-- A is active when a push back to it arrives (p_record_only), and S, a seed's submission, or B replaces it before the
-- push is recorded. fx_swap.how says what replaced it. It stays only if somebody chose it by hand.
create function pg_temp.by_hand(n text) returns bigint language sql as $$
  select last_manually_selected_submission_id from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a $$;
create temp table fx_swap(n text, how text, event text, stamped text, winner text, pushes text);
insert into fx_swap select concat_ws('-', 'swap', how, k), how, e, st, 'swap-' || how || '-' || k || w
from (values ('stamped', 's:a:t1', 's:a:t1'), ('unstamped', 'unstamped:s:a-sha:t', '')) v(k, e, st),
  (values ('seed', '-a'), ('hand', '-b'), ('handseed', '-s'), ('seedhand', '-s'), ('seedhandb', '-b')) h(how, w);
select pg_temp.mk_case(n) from fx_swap;
insert into s select n || '-b', pg_temp.mk_sub(n, 'b-sha', '4 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_swap;
insert into s select n || '-a', pg_temp.mk_sub(n, 'a-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_swap;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n || '-s'), pg_temp.files(n || '-s') from fx_swap;
-- handseed: staff choose S, which its seed has finished but not activated.
update public.submissions set ingestion_pending = false where id in (select pg_temp.s(n || '-s') from fx_swap where how = 'handseed');
select pg_temp.check('8ja A is active and nothing was chosen by hand: ' || n, pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) is null) from fx_swap;
select pg_temp.check('8ja2 a seed activates S: ' || n, pg_temp.activate(n, n || '-s')->>'activated' = 'true' and pg_temp.is_live(n || '-s')) from fx_swap where how like 'seed%';
select pg_temp.check('8ja3 which is no choice by hand: ' || n, pg_temp.by_hand(n) is null) from fx_swap where how like 'seed%';
select pg_temp.check('8ja4 staff choose one by hand: ' || n, pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(winner)), 'instr') = 'true' and pg_temp.is_live(winner)) from fx_swap where how <> 'seed';
select pg_temp.check('8ja5 which is recorded: ' || n, pg_temp.by_hand(n) = pg_temp.s(winner)) from fx_swap where how <> 'seed';
update fx_swap set pushes = pg_temp.pushes(n);
select pg_temp.check('8jb the push to A is recorded: ' || n, pg_temp.redeliver(n || '-a', '0', event, true) = 'promoted') from fx_swap;
select pg_temp.check('8jb2 and the right one is active: ' || n, pg_temp.is_live(winner)
  and (select count(*) = 1 from s x join public.submissions u on u.id = x.id where x.name in (n || '-a', n || '-b', n || '-s') and u.is_active), winner) from fx_swap;
select pg_temp.check('8jb3 with its id: ' || n, split_part(pg_temp.pushes(n), '|', 4) = pg_temp.un(event) and split_part(pg_temp.pushes(n), '|', 5) = stamped, pg_temp.pushes(n)) from fx_swap;
select pg_temp.check('8jc A is chosen over the seed''s: ' || n, pushes like '1|0|null|%' and pg_temp.pushes(n) like '2|1|2%' and pg_temp.by_hand(n) is null, pg_temp.pushes(n)) from fx_swap where how = 'seed';
select pg_temp.check('8jc2 the last choice stays that of staff: ' || n, split_part(pg_temp.pushes(n), '|', 2) = split_part(pushes, '|', 2)
  and split_part(pg_temp.pushes(n), '|', 3) = split_part(pushes, '|', 3) and pg_temp.by_hand(n) = pg_temp.s(winner), pg_temp.pushes(n)) from fx_swap where how <> 'seed';
update fx_swap set pushes = pg_temp.pushes(n);
select pg_temp.check('8jd delivered again it is a duplicate: ' || n, pg_temp.redeliver(n || '-a', '0', event) = 'duplicate' and pg_temp.redeliver(n || '-a', '0', event, true) = 'duplicate') from fx_swap;
select pg_temp.check('8jd2 that changes nothing: ' || n, pg_temp.is_live(winner) and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_swap;

-- Recording a push to active S leaves last_manually_selected_submission_id. A seed's activation, a push that creates a
-- submission and a promotion each clear it.
select pg_temp.mk_case('keep');
insert into s select 'keep-b', pg_temp.mk_sub('keep', 'b-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
create function pg_temp.choose(n text, p_name text) returns boolean language sql as $$
  select pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s(p_name)), 'instr') = 'true' and pg_temp.is_live(p_name) and pg_temp.by_hand(n) = pg_temp.s(p_name) $$;
select pg_temp.reserve('keep'), pg_temp.take('keep'), pg_temp.push('keep', 'keep-s'), pg_temp.files('keep-s');
-- As if somebody had chosen B before the seed was ordered.
select pg_temp.check('8je B is chosen by hand', pg_temp.choose('keep', 'keep-b'));
update public.push_direct_promotion_versions set student_promoted_at = now() - interval '2 hours' where assignment_id = (pg_temp.c('keep')).a;
select pg_temp.check('8je1 the activation of S clears that', pg_temp.activate('keep', 'keep-s')->>'activated' = 'true' and pg_temp.is_live('keep-s') and pg_temp.by_hand('keep') is null, pg_temp.d('keep'));
select pg_temp.check('8je2 S is chosen by hand', pg_temp.choose('keep', 'keep-s'));
select pg_temp.check('8je3 recording a push to it leaves that', pg_temp.redeliver('keep-s', '0', 'x:s:t1', true) = 'promoted' and pg_temp.is_live('keep-s') and pg_temp.by_hand('keep') = pg_temp.s('keep-s'));
select pg_temp.check('8je4 a push that creates a submission clears it', pg_temp.push('keep', 'keep-c', 'c-sha', false, p_event => 's:c:t2') is null and pg_temp.is_live('keep-c') and pg_temp.by_hand('keep') is null);
select pg_temp.check('8je5 S is chosen by hand again', pg_temp.choose('keep', 'keep-s'));
select pg_temp.check('8je6 a promotion clears it', pg_temp.redeliver('keep-b', '-1 hour', 'c:b:t3') = 'promoted' and pg_temp.is_live('keep-b') and pg_temp.by_hand('keep') is null);

-- None active: the pushed submission is activated.
select pg_temp.mk_case('none');
insert into s select 'none-a', pg_temp.mk_sub('none', 'a-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
update public.submissions set is_active = false where id = pg_temp.s('none-a');
select pg_temp.check('8jf with none active the push activates its submission', pg_temp.redeliver('none-a', '0', 'b:a:t1', true) = 'promoted' and pg_temp.is_live('none-a') and pg_temp.pushes('none') like '1|1|2%||b:a:t1', pg_temp.pushes('none'));

-- Pushes that come out of order. A is active, and the student pushes B and then goes back to A. A's webhook finds A
-- active and the branch at A (p_record_only), but B's webhook, which checked the branch before, creates B first.
-- fx_late.chosen: whether A was active because somebody had chosen it by hand.
create temp table fx_late(n text, a_event text, b_event text, a_stamped text, b_stamped text, chosen boolean, v bigint, fence bigint, pushes text);
insert into fx_late select concat_ws('-', 'late', k, case when chosen then 'chosen' end), ae, be, ast, bst, chosen
from (values ('stamped', 'b:a:t2', 'a:b:t1', 'b:a:t2', 'a:b:t1,'), ('unstamped', 'unstamped:b:a-sha:t', 'unstamped:a:b-sha:t', '', '')) v(k, ae, be, ast, bst), (values (false), (true)) c(chosen);
select pg_temp.mk_case(n) from fx_late;
insert into s select n || '-a', pg_temp.mk_sub(n, 'a-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_late;
select pg_temp.check('8jg A is chosen by hand: ' || n, pg_temp.choose(n, n || '-a')) from fx_late where chosen;
-- Before the push. This is all one transaction, so the clock is later than the now() that the push is made at.
update public.push_direct_promotion_versions set student_promoted_at = now() - interval '2 hours' where assignment_id in (select (pg_temp.c(n)).a from fx_late where chosen);
update fx_late set v = pg_temp.version(n || '-a'), fence = pg_temp.s(n || '-a');
select pg_temp.check('8jg2 A is active when its push arrives: ' || n, pg_temp.is_live(n || '-a')) from fx_late;
select pg_temp.check('8jg3 B is created late: ' || n, pg_temp.push(n, n || '-b', 'b-sha', false, p_event => b_event) is null) from fx_late;
select pg_temp.check('8jg4 and replaces A, which nobody has chosen by hand now: ' || n, pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) is null) from fx_late;
update fx_late set pushes = pg_temp.pushes(n);
-- The first attempt read the newest submission before B was there.
select pg_temp.check('8jh the first attempt is refused: ' || n, pg_temp.svc(format('select public.promote_push_direct_submission(%s, %s, %s, p_push_event_id => %L, p_record_only => true)',
  pg_temp.s(n || '-a'), fence, v, a_event)) #>> '{}' = 'superseded' and pg_temp.is_live(n || '-b') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_late;
select pg_temp.check('8jh2 the second promotes A: ' || n, pg_temp.redeliver(n || '-a', '0', a_event, true) = 'promoted' and pg_temp.is_live(n || '-a') and not pg_temp.is_live(n || '-b')) from fx_late;
select pg_temp.check('8jh3 as a choice of the student''s, not by hand: ' || n, split_part(pg_temp.pushes(n), '|', 1)::bigint = v + 2
  and split_part(pg_temp.pushes(n), '|', 2)::bigint = split_part(pushes, '|', 2)::bigint + 1 and split_part(pg_temp.pushes(n), '|', 3) like '2%'
  and split_part(pg_temp.pushes(n), '|', 4) = pg_temp.un(a_event) and split_part(pg_temp.pushes(n), '|', 5) = b_stamped || a_stamped and pg_temp.by_hand(n) is null, pg_temp.pushes(n)) from fx_late;
update fx_late set pushes = pg_temp.pushes(n);
select pg_temp.check('8ji delivered again it is a duplicate: ' || n, pg_temp.redeliver(n || '-a', '0', a_event, true) = 'duplicate' and pg_temp.is_live(n || '-a') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_late;
-- The id of a stamped push is kept. The head check of the webhook stops an unstamped one.
select pg_temp.check('8ji2 and so is the push to B: ' || n, pg_temp.redeliver(n || '-b', '0', b_event) = 'duplicate' and pg_temp.is_live(n || '-a') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_late where a_stamped <> '';

-- Overlapping deliveries. The push to B checked the branch while B was inactive, then the student went back to A, whose
-- webhook found A active. Staff choose B, and the push to B is recorded before the one to A.
create function pg_temp.sub(n text, p_name text, p_sha text, p_age text) returns void language sql as $$
  insert into s select p_name, pg_temp.mk_sub(n, p_sha, p_age::interval, true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') $$;
-- The webhook's lookup of the submission that a push is to. Returns the submission's id and whether it is active.
create function pg_temp.lookup(p_name text, p_event text, p_record boolean default true, p_bypass boolean default false) returns text language sql as $$
  select pg_temp.svc(format('select concat_ws(''|'', r.id, r.is_active) from public.lookup_push_direct_submission_for_event(%s, %s, %L, %L, %L, %L, %L, %L, %L) r',
    u.assignment_id, u.repository_id, u.repository, u.sha, u.assignment_group_id, u.profile_id, p_event, p_record, p_bypass)) #>> '{}'
  from public.submissions u where u.id = pg_temp.s(p_name) $$;
create function pg_temp.intent(p_name text, p_event text) returns boolean language sql as $$
  select pg_temp.lookup(p_name, p_event) = pg_temp.s(p_name) || '|' || case when pg_temp.is_live(p_name) then 't' else 'f' end $$;
create function pg_temp.intents(n text) returns text language sql as $$
  select coalesce((select string_agg(e.key, ',' order by e.value::bigint) from jsonb_each(v.record_only_push_events) e), '')
  from public.push_direct_promotion_versions v where v.assignment_id = (pg_temp.c(n)).a $$;
-- The version stored with one note.
create function pg_temp.noted_at(n text, p_event text) returns bigint language sql as $$
  select (record_only_push_events->>p_event)::bigint from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a $$;
create function pg_temp.hand_at(n text) returns timestamptz language sql as $$
  select last_manually_selected_at from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a $$;
create temp table fx_over(n text, k text, a_event text, b_event text, a_seed boolean, hand_at timestamptz, pushes text);
insert into fx_over select concat_ws('-', p, k, case when by_seed then 'seed' end), p, case when by_seed then replace(ae, ':a-sha:', ':result-sha:') else ae end, be, by_seed
from (values ('over'), ('first'), ('old')) p(p), (values ('stamped', 'b:a:t2', 'a:b:t1'), ('unstamped', 'unstamped:b:a-sha:t', 'unstamped:a:b-sha:t')) v(k, ae, be), (values (false), (true)) d(by_seed);
select pg_temp.mk_case(n) from fx_over;
select pg_temp.sub(n, n || '-b', 'b-sha', '3 hours') from fx_over;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_over where not a_seed;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n || '-a'), pg_temp.files(n || '-a') from fx_over where a_seed;
select pg_temp.check('8ka seed A is activated: ' || n, pg_temp.activate(n, n || '-a')->>'activated' = 'true') from fx_over where a_seed;
select pg_temp.check('8ka2 A is active, and staff choose B: ' || n, pg_temp.is_live(n || '-a') and pg_temp.choose(n, n || '-b') and pg_temp.hand_at(n) is not null) from fx_over where k = 'over';
update fx_over set hand_at = pg_temp.hand_at(n) where k = 'over';
-- A negative age: these are newer than the choice, so their time protects nothing.
select pg_temp.check('8kb the late push to B is recorded: ' || n, pg_temp.redeliver(n || '-b', '-1 hour', b_event) = 'promoted') from fx_over where k = 'over';
select pg_temp.check('8kb2 and B is still the one chosen by hand: ' || n, pg_temp.is_live(n || '-b') and pg_temp.by_hand(n) = pg_temp.s(n || '-b') and pg_temp.hand_at(n) = hand_at) from fx_over where k = 'over';
select pg_temp.check('8kb3 so the push to A leaves it active: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event, true) = 'promoted' and pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a')) from fx_over where k = 'over';
select pg_temp.check('8kb4 and is recorded: ' || n, split_part(pg_temp.pushes(n), '|', 4) = pg_temp.un(a_event), pg_temp.pushes(n)) from fx_over where k = 'over';
select pg_temp.check('8kb5 delivered again it is a duplicate: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event) = 'duplicate' and pg_temp.is_live(n || '-b') and pg_temp.by_hand(n) = pg_temp.s(n || '-b')) from fx_over where k = 'over';

-- Two deliveries of one push to A. The first finds A active, staff choose B, and the second finds A inactive and is
-- recorded before the first.
update fx_over set pushes = pg_temp.pushes(n) where k = 'first';
select pg_temp.check('8kc the first delivery notes that A is active: ' || n, pg_temp.intent(n || '-a', a_event) and pg_temp.intent(n || '-a', a_event) and pg_temp.intents(n) = a_event, pg_temp.intents(n)) from fx_over where k = 'first';
select pg_temp.check('8kc2 which increases the version once, and changes nothing else: ' || n, pg_temp.is_live(n || '-a')
  and pg_temp.pushes(n) = (coalesce(split_part(pushes, '|', 1), '0')::bigint + 1) || coalesce(substr(pushes, strpos(pushes, '|')), '|0|null||'), pg_temp.pushes(n)) from fx_over where k = 'first';
select pg_temp.check('8kc3 staff choose B, which leaves the note: ' || n, pg_temp.choose(n, n || '-b') and pg_temp.intents(n) = a_event) from fx_over where k = 'first';
update fx_over set pushes = pg_temp.pushes(n), hand_at = pg_temp.hand_at(n) where k = 'first';
select pg_temp.check('8kd the second delivery is recorded first: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event) = 'promoted') from fx_over where k = 'first';
select pg_temp.check('8kd2 and leaves B active and chosen by hand: ' || n, pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) = pg_temp.s(n || '-b') and pg_temp.hand_at(n) = hand_at) from fx_over where k = 'first';
select pg_temp.check('8kd3 with its id, but not as a choice: ' || n, split_part(pg_temp.pushes(n), '|', 2) = split_part(pushes, '|', 2) and split_part(pg_temp.pushes(n), '|', 3) = split_part(pushes, '|', 3)
  and split_part(pg_temp.pushes(n), '|', 4) = pg_temp.un(a_event) and split_part(pg_temp.pushes(n), '|', 5) = case when a_event like 'unstamped:%' then '' else a_event end and pg_temp.intents(n) = '', pg_temp.pushes(n)) from fx_over where k = 'first';
update fx_over set pushes = pg_temp.pushes(n) where k = 'first';
select pg_temp.check('8ke the first is then a duplicate: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event, true) = 'duplicate' and pg_temp.is_live(n || '-b') and pg_temp.pushes(n) = pushes, pg_temp.pushes(n)) from fx_over where k = 'first';
select pg_temp.check('8ke2 and a recorded push is not noted again: ' || n, pg_temp.intent(n || '-a', a_event) and pg_temp.intents(n) = '', pg_temp.intents(n)) from fx_over where k = 'first';

-- No delivery found A active, but the push is older than the choice of B.
select pg_temp.check('8kf staff choose B: ' || n, pg_temp.choose(n, n || '-b')) from fx_over where k = 'old';
select pg_temp.check('8kf2 an older push to A that comes late is recorded: ' || n, pg_temp.redeliver(n || '-a', '5 minutes', a_event) = 'promoted' and split_part(pg_temp.pushes(n), '|', 4) = pg_temp.un(a_event), pg_temp.pushes(n)) from fx_over where k = 'old';
select pg_temp.check('8kf3 and B stays: ' || n, pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) = pg_temp.s(n || '-b')) from fx_over where k = 'old';
select pg_temp.check('8kf4 delivered again it is a duplicate: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event) = 'duplicate' and pg_temp.is_live(n || '-b')) from fx_over where k = 'old';
select pg_temp.check('8kf5 a newer push makes A active, and the choice by hand is forgotten: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', 'x:a:t9') = 'promoted' and pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) is null and pg_temp.hand_at(n) is null) from fx_over where k = 'old';

-- pg_temp.version reads what was there when the statement began, so a check that also calls the lookup needs this one.
create function pg_temp.version_now(n text) returns bigint language sql volatile as $$
  select coalesce((select version from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a), 0) $$;
-- A push to B checked the branch and read the version, then the student went back to A, whose first delivery notes that A
-- is active. Staff choose B, and the push to B comes before the second delivery of the one to A. fx_delay.v: the version
-- that the push to B read.
create temp table fx_delay(n text, a_event text, b_event text, a_seed boolean, v bigint, pushes text);
insert into fx_delay select concat_ws('-', 'delay', k, case when by_seed then 'seed' end), case when by_seed then replace(ae, ':a-sha:', ':result-sha:') else ae end, be, by_seed
from (values ('stamped', 'b:a:t2', 'a:b:t1'), ('unstamped', 'unstamped:b:a-sha:t', 'unstamped:a:b-sha:t')) v(k, ae, be), (values (false), (true)) d(by_seed);
select pg_temp.mk_case(n) from fx_delay;
select pg_temp.sub(n, n || '-b', 'b-sha', '3 hours') from fx_delay;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_delay where not a_seed;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n || '-a'), pg_temp.files(n || '-a') from fx_delay where a_seed;
select pg_temp.activate(n, n || '-a') from fx_delay where a_seed;
update fx_delay set v = pg_temp.version(n || '-b');
select pg_temp.check('8kj the first delivery finds A active and notes it: ' || n, pg_temp.is_live(n || '-a') and pg_temp.intent(n || '-a', a_event) and pg_temp.intents(n) = a_event and pg_temp.version_now(n) = v + 1) from fx_delay;
select pg_temp.check('8kj2 another one changes nothing: ' || n, pg_temp.intent(n || '-a', a_event) and pg_temp.intents(n) = a_event and pg_temp.version_now(n) = v + 1) from fx_delay;
select pg_temp.check('8kj3 staff choose B: ' || n, pg_temp.choose(n, n || '-b')) from fx_delay;
update fx_delay set pushes = pg_temp.pushes(n);
select pg_temp.check('8kk the delayed push to B is refused: ' || n, pg_temp.svc(format('select public.promote_push_direct_submission(%s, (select max(id) from public.submissions), %s, p_push_event_id => %L)', pg_temp.s(n || '-b'), v, b_event)) #>> '{}' = 'superseded'
  and pg_temp.pushes(n) = pushes and pg_temp.intents(n) = a_event, pg_temp.pushes(n)) from fx_delay;
select pg_temp.check('8kl the second delivery of the push to A leaves B: ' || n, pg_temp.lookup(n || '-a', a_event) = pg_temp.s(n || '-a') || '|f' and pg_temp.redeliver(n || '-a', '-1 hour', a_event) = 'promoted'
  and pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) = pg_temp.s(n || '-b') and pg_temp.intents(n) = '') from fx_delay;
select pg_temp.check('8kl2 and the first is a duplicate: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event, true) = 'duplicate' and pg_temp.is_live(n || '-b')) from fx_delay;

-- D1 notes the push to A, and the branch moves to B before D1 checks the head. Staff choose B, so the webhook of the push to
-- B finds B active, and read a version that is not below the note's. Then the student goes back to A.
-- again: the id of that push. An unstamped one is the same as before.
create temp table fx_gone as select 'gone-' || n as n, a_event, b_event, a_seed, case when a_event like 'unstamped:%' then a_event else 'b:a:t9' end as again from (
  select replace(n, 'delay-', '') as n, a_event, b_event, a_seed from fx_delay) d;
select pg_temp.mk_case(n) from fx_gone;
select pg_temp.sub(n, n || '-b', 'b-sha', '3 hours') from fx_gone;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_gone where not a_seed;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n || '-a'), pg_temp.files(n || '-a') from fx_gone where a_seed;
select pg_temp.activate(n, n || '-a') from fx_gone where a_seed;
select pg_temp.check('8kn the push to A is noted with the new version: ' || n, pg_temp.is_live(n || '-a') and pg_temp.intent(n || '-a', a_event) and pg_temp.noted_at(n, a_event) = pg_temp.version_now(n)) from fx_gone;
select pg_temp.check('8kn2 staff choose B: ' || n, pg_temp.choose(n, n || '-b') and pg_temp.intents(n) = a_event) from fx_gone;
select pg_temp.check('8kn3 the push to active B is recorded: ' || n, pg_temp.redeliver(n || '-b', '-1 hour', b_event, true) = 'promoted' and pg_temp.by_hand(n) = pg_temp.s(n || '-b')) from fx_gone;
select pg_temp.check('8kn4 and removes only an unstamped note: ' || n, pg_temp.intents(n) = case when a_event like 'unstamped:%' then '' else a_event end, pg_temp.intents(n)) from fx_gone;
select pg_temp.check('8kn5 so the next push to A makes A active: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', again) = 'promoted' and pg_temp.is_live(n || '-a') and not pg_temp.is_live(n || '-b') and pg_temp.by_hand(n) is null) from fx_gone;

-- The push to B creates B's submission. fx_insert.v: the version its webhook read before it checked the branch head. late: the
-- student went back to A after that check, so the push to B is refused, and the webhook then finds the branch at A. Otherwise
-- the webhook read the version after the note. Staff then choose C.
create temp table fx_insert as select concat_ws('-', 'insert', case when late then 'late' else 'prompt' end, replace(n, 'delay-', '')) as n, a_event, b_event, a_seed, late, null::bigint as v
from fx_delay, (values (true), (false)) l(late);
select pg_temp.mk_case(n) from fx_insert;
select pg_temp.sub(n, n || '-c', 'c-sha', '3 hours') from fx_insert;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_insert where not a_seed;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n || '-a'), pg_temp.files(n || '-a') from fx_insert where a_seed;
select pg_temp.activate(n, n || '-a') from fx_insert where a_seed;
update fx_insert set v = pg_temp.version_now(n) where late;
select pg_temp.check('8ko D1 finds A active and notes the push to it: ' || n, pg_temp.is_live(n || '-a') and pg_temp.intent(n || '-a', a_event) and pg_temp.intents(n) = a_event) from fx_insert;
update fx_insert set v = pg_temp.version_now(n) where not late;
select pg_temp.check('8ko2 the note is newer than the head check only if that was before: ' || n, (pg_temp.noted_at(n, a_event) > v) = late) from fx_insert;
select pg_temp.check('8ko3 B is created, unless the version has changed: ' || n, pg_temp.push(n, n || '-b', 'b-sha', false, p_event => b_event, p_version => v) is null
  and case when late then pg_temp.s(n || '-b') = -1 and pg_temp.is_live(n || '-a') else pg_temp.is_live(n || '-b') end, pg_temp.s(n || '-b')::text) from fx_insert;
select pg_temp.check('8ko4 which removes only an older unstamped note: ' || n, pg_temp.intents(n) = case when not late and a_event like 'unstamped:%' then '' else a_event end, pg_temp.intents(n)) from fx_insert;
select pg_temp.check('8ko5 staff choose C: ' || n, pg_temp.choose(n, n || '-c')) from fx_insert;
select pg_temp.check('8kp D2 finds A inactive and is recorded: ' || n, pg_temp.lookup(n || '-a', a_event) = pg_temp.s(n || '-a') || '|f' and pg_temp.redeliver(n || '-a', '-1 hour', a_event) = 'promoted' and pg_temp.intents(n) = '') from fx_insert where late;
select pg_temp.check('8kp2 and C stays: ' || n, pg_temp.is_live(n || '-c') and not pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) = pg_temp.s(n || '-c')) from fx_insert where late;
select pg_temp.check('8kp3 D1 is then a duplicate: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', a_event, true) = 'duplicate' and pg_temp.is_live(n || '-c')) from fx_insert where late;
select pg_temp.check('8kq if the branch was at B since the note, the next push to A makes A active: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', case when a_event like 'unstamped:%' then a_event else 'b:a:t9' end) = 'promoted'
  and pg_temp.is_live(n || '-a') and pg_temp.by_hand(n) is null) from fx_insert where not late;

-- What the lookup does not note.
select pg_temp.mk_case(n) from unnest(array['mute', 'mute-final']) n;
select pg_temp.sub(n, n || '-b', 'b-sha', '3 hours'), pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from unnest(array['mute', 'mute-final']) n;
-- As the webhook asks for a late push.
select pg_temp.check('8km without p_record_intent nothing is noted', pg_temp.lookup('mute-a', 'e1', false) = pg_temp.s('mute-a') || '|t' and pg_temp.version_now('mute') = 0);
select pg_temp.check('8km2 nor for an inactive submission', pg_temp.intent('mute-b', 'e1') and not pg_temp.is_live('mute-b') and pg_temp.version_now('mute') = 0);
update public.submissions set ingestion_pending = true where id = pg_temp.s('mute-a');
select pg_temp.check('8km3 nor while its files are written', pg_temp.intent('mute-a', 'e1') and pg_temp.version_now('mute') = 0);
update public.submissions set ingestion_pending = false where id = pg_temp.s('mute-a');
insert into public.workflow_run_error (repository_id, class_id, submission_id, run_number, run_attempt, name, data, is_private)
select repository_id, class_id, id, 0, 0, 'rejected', '{}', false from public.submissions where id = pg_temp.s('mute-a');
select pg_temp.check('8km4 nor for a rejected one', pg_temp.intent('mute-a', 'e1') and pg_temp.version_now('mute') = 0);
delete from public.workflow_run_error where submission_id = pg_temp.s('mute-a');
select pg_temp.check('8km5 otherwise it is', pg_temp.intent('mute-a', 'e1') and pg_temp.version_now('mute') = 1 and pg_temp.intents('mute') = 'e1');
select set_config('pawtograder.finalizing_submission_early', 'on', true);
insert into public.assignment_due_date_exceptions (assignment_id, class_id, assignment_group_id, creator_id, hours, minutes, is_early_finalization)
select (pg_temp.c('mute-final')).a, pg_temp.cls(), (pg_temp.c('mute-final')).tgt_group, pg_temp.priv('s3'), -24, 0, true;
select set_config('pawtograder.finalizing_submission_early', '', true);
select pg_temp.check('8km6 nor after an early finalization', pg_temp.intent('mute-final-a', 'e1') and pg_temp.version_now('mute-final') = 0);
select pg_temp.check('8km7 except for staff, who are not held to it', pg_temp.lookup('mute-final-a', 'e1', true, true) = pg_temp.s('mute-final-a') || '|t' and pg_temp.version_now('mute-final') = 1);
select pg_temp.check('8km8 a commit without a submission has no row', pg_temp.svc(format('select count(*) from public.lookup_push_direct_submission_for_event(%s, %s, %L, ''no-sha'', %s, null, ''e2'', true)',
  u.assignment_id, u.repository_id, u.repository, u.assignment_group_id)) #>> '{}' = '0' and pg_temp.intents('mute') = 'e1') from public.submissions u where u.id = pg_temp.s('mute-a');

-- A note whose own delivery never got further. A later push can have the same unstamped: id, so one to another submission
-- removes it.
-- promoted: B was there. created: the push creates it.
select pg_temp.mk_case(n) from unnest(array['stale-promoted', 'stale-created']) n;
select pg_temp.sub('stale-promoted', 'stale-promoted-b', 'b-sha', '3 hours');
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from unnest(array['stale-promoted', 'stale-created']) n;
select pg_temp.check('8kg pushes to active A are noted: ' || n, pg_temp.intent(n || '-a', 'unstamped:b:a-sha:t') and pg_temp.intent(n || '-a', 'b:a:t5') and pg_temp.intents(n) = 'unstamped:b:a-sha:t,b:a:t5', pg_temp.intents(n)) from unnest(array['stale-promoted', 'stale-created']) n;
select pg_temp.check('8kg2 a push to B makes it active', pg_temp.redeliver('stale-promoted-b', '0', 'unstamped:a:b-sha:t') = 'promoted' and pg_temp.is_live('stale-promoted-b'));
select pg_temp.check('8kg3 or creates it', pg_temp.push('stale-created', 'stale-created-b', 'b-sha', false, p_event => 'unstamped:a:b-sha:t') is null and pg_temp.is_live('stale-created-b'));
update public.submissions set ingestion_pending = false where id = pg_temp.s('stale-created-b');
select pg_temp.check('8kg4 which keeps only the stamped note: ' || n, pg_temp.intents(n) = 'b:a:t5', pg_temp.intents(n)) from unnest(array['stale-promoted', 'stale-created']) n;
select pg_temp.check('8kg5 staff choose B: ' || n, pg_temp.choose(n, n || '-b')) from unnest(array['stale-promoted', 'stale-created']) n;
select pg_temp.check('8kg6 and the next push to A still makes A active: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted' and pg_temp.is_live(n || '-a') and not pg_temp.is_live(n || '-b') and pg_temp.by_hand(n) is null) from unnest(array['stale-promoted', 'stale-created']) n;

-- Two pushes to active A are noted, from B and from C. Recording the one from B finds the branch at A, which does not show
-- that it has left the one from C. So that note stays, and its second delivery leaves what staff chose. These ids name the
-- whole commit, as the real ones do: A's is 'a'. The note of the push to X goes.
select pg_temp.mk_case('sibling');
select pg_temp.sub('sibling', 'sibling-s', 's', '4 hours'), pg_temp.sub('sibling', 'sibling-x', 'x', '3 hours');
select pg_temp.check('8kr a push to X is noted', pg_temp.intent('sibling-x', 'unstamped:b:x:t') and pg_temp.intents('sibling') = 'unstamped:b:x:t', pg_temp.intents('sibling'));
select pg_temp.sub('sibling', 'sibling-a', 'a', '2 hours');
select pg_temp.check('8kr2 and two to active A', pg_temp.is_live('sibling-a') and pg_temp.intent('sibling-a', 'unstamped:b:a:t') and pg_temp.intent('sibling-a', 'unstamped:c:a:t')
  and pg_temp.intents('sibling') = 'unstamped:b:x:t,unstamped:b:a:t,unstamped:c:a:t', pg_temp.intents('sibling'));
select pg_temp.check('8kr3 B to A is recorded', pg_temp.redeliver('sibling-a', '-1 hour', 'unstamped:b:a:t', true) = 'promoted' and pg_temp.is_live('sibling-a'));
select pg_temp.check('8kr4 which keeps the note of C to A, though its version is not above the one read', pg_temp.intents('sibling') = 'unstamped:c:a:t'
  and pg_temp.noted_at('sibling', 'unstamped:c:a:t') < pg_temp.version_now('sibling'), pg_temp.intents('sibling'));
select pg_temp.check('8kr5 staff choose S', pg_temp.choose('sibling', 'sibling-s'));
select pg_temp.check('8kr6 the second delivery of C to A finds A inactive and is recorded', pg_temp.lookup('sibling-a', 'unstamped:c:a:t') = pg_temp.s('sibling-a') || '|f' and pg_temp.redeliver('sibling-a', '-1 hour', 'unstamped:c:a:t') = 'promoted' and pg_temp.intents('sibling') = '', pg_temp.intents('sibling'));
select pg_temp.check('8kr7 and S stays', pg_temp.is_live('sibling-s') and not pg_temp.is_live('sibling-a') and pg_temp.by_hand('sibling') = pg_temp.s('sibling-s'));
select pg_temp.check('8kr8 the first delivery is then a duplicate', pg_temp.redeliver('sibling-a', '-1 hour', 'unstamped:c:a:t', true) = 'duplicate' and pg_temp.is_live('sibling-s'));

-- The same for a push that creates A's submission, for example after an earlier one was removed. With the version that the
-- webhook read, and without one.
create temp table fx_sibling(n text, v bigint);
insert into fx_sibling values ('sibling-created', 3), ('sibling-created-null', null);
select pg_temp.mk_case(n) from fx_sibling;
insert into public.push_direct_promotion_versions (assignment_id, submitter, version, student_promotion_version, record_only_push_events)
select (pg_temp.c(n)).a, 'g' || (pg_temp.c(n)).tgt_group, 3, 0, '{"unstamped:b:x:t": 1, "unstamped:b:a:t": 2, "unstamped:c:a:t": 3}' from fx_sibling;
select pg_temp.check('8ks B to A creates A: ' || n, pg_temp.push(n, n || '-a', 'a', false, p_event => 'unstamped:b:a:t', p_version => v) is null and pg_temp.is_live(n || '-a')) from fx_sibling;
select pg_temp.check('8ks2 which keeps only the note of C to A: ' || n, pg_temp.intents(n) = 'unstamped:c:a:t', pg_temp.intents(n)) from fx_sibling;

-- A to B was recorded, staff choose A, and B to A is noted, but the branch is at B again before it is recorded. That second
-- A to B has the id of the first, so it is a duplicate. It still shows that the branch has left A.
create function pg_temp.events(n text) returns jsonb language sql volatile as $$
  select jsonb_build_object('notes', record_only_push_events, 'records', unstamped_push_events) from public.push_direct_promotion_versions where assignment_id = (pg_temp.c(n)).a $$;
-- promote_push_direct_submission with the version that the webhook read.
create function pg_temp.promote_at(p_name text, p_version bigint, p_event text) returns text language sql as $$
  select pg_temp.svc(format('select public.promote_push_direct_submission(%s, (select max(id) from public.submissions), %s, p_push_event_id => %L)', pg_temp.s(p_name), p_version, p_event)) #>> '{}' $$;
create temp table fx_dup(n text, pushes text, chosen_by_hand bigint, hand_at timestamptz);
insert into fx_dup values ('dup-evict');
select pg_temp.mk_case('dup-evict');
select pg_temp.sub('dup-evict', 'dup-evict-b', 'b-sha', '3 hours'), pg_temp.sub('dup-evict', 'dup-evict-a', 'a-sha', '2 hours');
select pg_temp.check('8la A to B is recorded', pg_temp.redeliver('dup-evict-b', '-1 hour', 'unstamped:a:b-sha:t') = 'promoted');
select pg_temp.check('8la2 with its version', pg_temp.events('dup-evict') = '{"notes": {}, "records": {"unstamped:a:b-sha:t": 1}}', pg_temp.events('dup-evict')::text);
select pg_temp.check('8la3 staff choose A', pg_temp.choose('dup-evict', 'dup-evict-a'));
select pg_temp.check('8la4 B to A is noted, and so is a stamped push', pg_temp.intent('dup-evict-a', 'unstamped:b:a-sha:t') and pg_temp.intent('dup-evict-a', 'b:a:t1'));
select pg_temp.check('8la5 each with its version', pg_temp.events('dup-evict') = '{"notes": {"unstamped:b:a-sha:t": 2, "b:a:t1": 3}, "records": {"unstamped:a:b-sha:t": 1}}', pg_temp.events('dup-evict')::text);
select pg_temp.check('8la6 staff choose B', pg_temp.choose('dup-evict', 'dup-evict-b'));
update fx_dup set pushes = pg_temp.pushes(n), chosen_by_hand = pg_temp.by_hand(n), hand_at = pg_temp.hand_at(n);
select pg_temp.check('8lb A to B with a version from before the note is a duplicate', pg_temp.promote_at('dup-evict-b', 1, 'unstamped:a:b-sha:t') = 'duplicate');
select pg_temp.check('8lb2 that keeps the note', pg_temp.intents('dup-evict') = 'unstamped:b:a-sha:t,b:a:t1', pg_temp.intents('dup-evict'));
select pg_temp.check('8lb3 so does one without a version', pg_temp.svc(format('select public.promote_push_direct_submission(%s, (select max(id) from public.submissions), null, p_push_event_id => ''unstamped:a:b-sha:t'')', pg_temp.s('dup-evict-b'))) #>> '{}' = 'duplicate');
select pg_temp.check('8lb4 which keeps it too', pg_temp.intents('dup-evict') = 'unstamped:b:a-sha:t,b:a:t1', pg_temp.intents('dup-evict'));
select pg_temp.check('8lc with the version of the note it is a duplicate', pg_temp.promote_at('dup-evict-b', 2, 'unstamped:a:b-sha:t') = 'duplicate');
select pg_temp.check('8lc2 that removes the unstamped note, and keeps its own record', pg_temp.events('dup-evict') = '{"notes": {"b:a:t1": 3}, "records": {"unstamped:a:b-sha:t": 1}}', pg_temp.events('dup-evict')::text);
select pg_temp.check('8lc3 and changes nothing else', pg_temp.pushes(n) = pushes and pg_temp.by_hand(n) = chosen_by_hand and pg_temp.hand_at(n) = hand_at and pg_temp.is_live('dup-evict-b'), pg_temp.pushes(n)) from fx_dup;
select pg_temp.check('8ld the next B to A makes A active', pg_temp.redeliver('dup-evict-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8ld2 and is the only record', pg_temp.is_live('dup-evict-a') and pg_temp.events('dup-evict')->'records' = '{"unstamped:b:a-sha:t": 4}', pg_temp.events('dup-evict')::text);
-- A stamped duplicate shows the same.
select pg_temp.check('8le a stamped push to B is recorded', pg_temp.redeliver('dup-evict-b', '-1 hour', 'a:b:t9') = 'promoted');
select pg_temp.check('8le2 staff choose A', pg_temp.choose('dup-evict', 'dup-evict-a'));
select pg_temp.check('8le3 B to A is noted', pg_temp.intent('dup-evict-a', 'unstamped:b:a-sha:t'));
select pg_temp.check('8le4 the stamped push again is a duplicate', pg_temp.redeliver('dup-evict-b', '-1 hour', 'a:b:t9') = 'duplicate');
select pg_temp.check('8le5 that removes the note', pg_temp.intents('dup-evict') = 'b:a:t1' and pg_temp.is_live('dup-evict-a'), pg_temp.intents('dup-evict'));

-- B's webhook reads version 0 and finds the branch at B. The student goes back to active A, and that push is noted and
-- recorded before B is inserted.
select pg_temp.mk_case('done-first');
select pg_temp.sub('done-first', 'done-first-c', 'c-sha', '3 hours'), pg_temp.sub('done-first', 'done-first-a', 'a-sha', '2 hours');
select pg_temp.check('8lf D1 notes B to A', pg_temp.intent('done-first-a', 'unstamped:b:a-sha:t'));
select pg_temp.check('8lf2 and records it', pg_temp.redeliver('done-first-a', '-1 hour', 'unstamped:b:a-sha:t', true) = 'promoted');
select pg_temp.check('8lf3 with version 2', pg_temp.events('done-first') = '{"notes": {}, "records": {"unstamped:b:a-sha:t": 2}}', pg_temp.events('done-first')::text);
select pg_temp.check('8lg B comes late and is refused', pg_temp.push('done-first', 'done-first-b', 'b-sha', false, p_event => 'unstamped:a:b-sha:t', p_version => 0) is null
  and pg_temp.s('done-first-b') = -1, pg_temp.s('done-first-b')::text);
-- The webhook then finds the branch at A, and stops.
select pg_temp.check('8lg2 which keeps the newer record, and adds none', pg_temp.is_live('done-first-a')
  and pg_temp.events('done-first') = '{"notes": {}, "records": {"unstamped:b:a-sha:t": 2}}' and pg_temp.version_now('done-first') = 2, pg_temp.events('done-first')::text);
select pg_temp.check('8lh staff choose C', pg_temp.choose('done-first', 'done-first-c'));
select pg_temp.check('8lh2 D2 of B to A is a duplicate', pg_temp.redeliver('done-first-a', '-1 hour', 'unstamped:b:a-sha:t') = 'duplicate');
select pg_temp.check('8lh3 so C stays, chosen by hand', pg_temp.is_live('done-first-c') and not pg_temp.is_live('done-first-a') and pg_temp.by_hand('done-first') = pg_temp.s('done-first-c'));
select pg_temp.check('8lh4 and its record stays', pg_temp.unstamped('done-first') = 'unstamped:b:a-sha:t', pg_temp.unstamped('done-first'));

-- Two webhooks of pushes from A to B, B1 and B2, find no submission of B. B1 reads version 0 and finds the branch at B. The
-- student goes back to active A (A1, recorded with version 2), then to B again, and B2 finds the branch there. B1 is refused,
-- tries again and inserts B first. fx_lost.v: the version that B2 read. by_hand: staff choose A before B2 gets to insert.
-- B2 is refused too, and tries again, except in lost-stale.
create function pg_temp.untouched(n text) returns text language sql volatile as $$
  select concat_ws('|', student_promotion_version, coalesce(student_promoted_at::text, 'null'), coalesce(last_manually_selected_submission_id::text, 'null'),
    coalesce(last_manually_selected_at::text, 'null'), (select string_agg(u.id || ':' || u.ordinal || ':' || u.is_active || ':' || u.ingestion_pending || ':' || u.activate_on_ingestion_complete, ',' order by u.id)
      from public.submissions u where u.assignment_id = v.assignment_id),
    (select string_agg(o.next_ordinal::text, ',') from public.submission_ordinal_counters o where o.assignment_id = v.assignment_id))
  from public.push_direct_promotion_versions v where assignment_id = (pg_temp.c(n)).a $$;
create temp table fx_lost(n text, v bigint, by_hand boolean, b2_event text, before text);
insert into fx_lost values ('lost', 2, false, 'unstamped:a:b-sha:t'), ('lost-hand', 2, true, 'unstamped:a:b-sha:t'), ('lost-stale', 1, false, 'unstamped:a:b-sha:t'),
  ('lost-stamped', 2, false, 'a:b:t2'), ('lost-no-id', 2, false, null);
select pg_temp.mk_case(n) from fx_lost;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_lost;
select pg_temp.check('8ma A1 is noted: ' || n, pg_temp.intent(n || '-a', 'unstamped:b:a-sha:t')) from fx_lost;
select pg_temp.check('8ma1 and recorded: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', 'unstamped:b:a-sha:t', true) = 'promoted') from fx_lost;
select pg_temp.check('8ma1a with version 2: ' || n, pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:b:a-sha:t": 2}}', pg_temp.events(n)::text) from fx_lost;
update fx_lost set before = pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n);
select pg_temp.check('8ma2 B1 is refused: ' || n, pg_temp.push(n, n || '-b1', 'b-sha', false, p_event => 'unstamped:a:b-sha:t', p_version => 0) is null and pg_temp.s(n || '-b1') = -1, pg_temp.s(n || '-b1')::text) from fx_lost;
select pg_temp.check('8ma2a which changes nothing: ' || n, pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) = before, pg_temp.events(n)::text) from fx_lost;
select pg_temp.check('8ma2b B1 tries again and inserts B: ' || n, pg_temp.push(n, n || '-b', 'b-sha', false, p_event => 'unstamped:a:b-sha:t', p_version => 2) is null and pg_temp.live(pg_temp.s(n || '-b')) = 't,t,f,f') from fx_lost;
select pg_temp.check('8ma3 and removes the record of A1: ' || n, pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:a:b-sha:t": 3}}', pg_temp.events(n)::text) from fx_lost;
select pg_temp.check('8ma4 staff choose A: ' || n, pg_temp.choose(n, n || '-a')) from fx_lost where by_hand;
-- As if B1 had kept the record of A1. Also notes of two more pushes, one of them stamped. B2 knows of all when it tries again.
update public.push_direct_promotion_versions set record_only_push_events = '{"unstamped:c:a-sha:t": 1, "c:a:t1": 1}',
  unstamped_push_events = '{"unstamped:b:a-sha:t": 2, "unstamped:a:b-sha:t": 3}'
where assignment_id in (select (pg_temp.c(n)).a from fx_lost);
update fx_lost set before = pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n);
select pg_temp.check('8mb B2 is refused: ' || n, pg_temp.push(n, n || '-b2-first', 'b-sha', false, p_event => b2_event, p_version => v) is null and pg_temp.s(n || '-b2-first') = -1, pg_temp.s(n || '-b2-first')::text) from fx_lost;
select pg_temp.check('8mb0 which changes nothing: ' || n, pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) = before, pg_temp.events(n)::text) from fx_lost;
update fx_lost set before = pg_temp.untouched(n);
select pg_temp.check('8mb1 B2 tries again, loses the race and gets 0: ' || n, pg_temp.push(n, n || '-b2', 'b-sha', false, p_event => b2_event, p_version => 3) is null and pg_temp.s(n || '-b2') = 0, pg_temp.s(n || '-b2')::text) from fx_lost where n <> 'lost-stale';
select pg_temp.check('8mb2 no submission, ordinal or choice changes: ' || n, pg_temp.untouched(n) = before, pg_temp.untouched(n) || ' was ' || before) from fx_lost;
select pg_temp.check('8mb3 B stays pending, and active unless staff chose A: ' || n, pg_temp.live(pg_temp.s(n || '-b')) = case when by_hand then 'f,t,f,f' else 't,t,f,f' end
  and pg_temp.is_live(n || '-a') = by_hand and pg_temp.by_hand(n) is not distinct from case when by_hand then pg_temp.s(n || '-a') end) from fx_lost;
select pg_temp.check('8mb4 the record of A1 goes if B2 tried again, and that of B1 stays: ' || n, pg_temp.events(n)->'records' = case n
    when 'lost-stale' then '{"unstamped:b:a-sha:t": 2, "unstamped:a:b-sha:t": 3}'
    else '{"unstamped:a:b-sha:t": 3}' end::jsonb, pg_temp.events(n)::text) from fx_lost;
select pg_temp.check('8mb5 and only the stamped note stays: ' || n, pg_temp.events(n)->'notes' = '{"c:a:t1": 1}', pg_temp.events(n)::text) from fx_lost where n <> 'lost-stale';
select pg_temp.check('8mb6 the version stays, and only a stamped push is recorded: ' || n, pg_temp.version_now(n) = 3
  and split_part(pg_temp.pushes(n), '|', 5) = case when b2_event = 'a:b:t2' then b2_event else '' end, pg_temp.pushes(n)) from fx_lost;
select pg_temp.check('8mb7 a stamped push that loses again is there once', pg_temp.push('lost-stamped', 'lost-stamped-b3', 'b-sha', false, p_event => 'a:b:t2', p_version => 3) is null
  and split_part(pg_temp.pushes('lost-stamped'), '|', 5) = 'a:b:t2', pg_temp.pushes('lost-stamped'));
update public.submissions set ingestion_pending = false where id in (select pg_temp.s(n || '-b') from fx_lost);
select pg_temp.check('8mc the next push to A makes A active: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted' and pg_temp.is_live(n || '-a') and not pg_temp.is_live(n || '-b'))
from fx_lost where v = 2;
select pg_temp.check('8mc2 but is a duplicate if B2 did not try again', pg_temp.redeliver('lost-stale-a', '-1 hour', 'unstamped:b:a-sha:t') = 'duplicate' and pg_temp.is_live('lost-stale-b'));

-- B1 and B2 are deliveries of one push from A to B. Both read version 0 and find the branch at B. B1 inserts B, the student
-- goes back to A, and only then B2 gets to insert. It is refused, and finds the branch at A. late-loser-back: the branch is at
-- B again by then, so B2 tries again, but it can't tell that the student's next push is another one. late-loser-noted: staff choose B, and the student's next push from A to B,
-- which has the same id, is noted before that.
create temp table fx_late_loser(n text, b2_event text, before text);
insert into fx_late_loser values ('late-loser', 'unstamped:a:b-sha:t'), ('late-loser-stamped', 'a:b:t1'), ('late-loser-noted', 'unstamped:a:b-sha:t'),
  ('late-loser-back', 'unstamped:a:b-sha:t');
select pg_temp.mk_case(n) from fx_late_loser;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_late_loser;
select pg_temp.check('8mg B1 inserts B: ' || n, pg_temp.push(n, n || '-b', 'b-sha', false, p_event => b2_event, p_version => 0) is null and pg_temp.is_live(n || '-b') and pg_temp.version_now(n) = 1) from fx_late_loser;
update public.submissions set ingestion_pending = false where id in (select pg_temp.s(n || '-b') from fx_late_loser);
select pg_temp.check('8mg2 B to A makes A active: ' || n, pg_temp.redeliver(n || '-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted' and pg_temp.is_live(n || '-a')) from fx_late_loser;
select pg_temp.check('8mg3 and removes the record of A to B: ' || n, pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:b:a-sha:t": 2}}', pg_temp.events(n)::text) from fx_late_loser;
select pg_temp.check('8mg4 staff choose B, and the next A to B is noted', pg_temp.choose('late-loser-noted', 'late-loser-noted-b') and pg_temp.intent('late-loser-noted-b', 'unstamped:a:b-sha:t')
  and pg_temp.events('late-loser-noted')->'notes' = '{"unstamped:a:b-sha:t": 3}', pg_temp.events('late-loser-noted')::text);
update fx_late_loser set before = pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n);
select pg_temp.check('8mh B2 is refused: ' || n, pg_temp.push(n, n || '-b2', 'b-sha', false, p_event => b2_event, p_version => 0) is null and pg_temp.s(n || '-b2') = -1, pg_temp.s(n || '-b2')::text) from fx_late_loser;
select pg_temp.check('8mh2 and changes no record, note, version or submission: ' || n, pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) = before,
  pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) || ' was ' || before) from fx_late_loser;
update fx_late_loser set before = pg_temp.version_now(n) || pg_temp.untouched(n);
select pg_temp.check('8mh3 B2 tries again, loses the race and gets 0', pg_temp.push(n, n || '-b3', 'b-sha', false, p_event => b2_event, p_version => 2) is null and pg_temp.s(n || '-b3') = 0, pg_temp.s(n || '-b3')::text) from fx_late_loser where n = 'late-loser-back';
select pg_temp.check('8mh4 which removes the record of B to A, and adds none', pg_temp.events(n) = '{"notes": {}, "records": {}}' and pg_temp.version_now(n) || pg_temp.untouched(n) = before, pg_temp.events(n)::text) from fx_late_loser where n = 'late-loser-back';
select pg_temp.check('8mi the next A to B makes B active: ' || n, pg_temp.redeliver(n || '-b', '-1 hour', case when n = 'late-loser-stamped' then 'a:b:t2' else b2_event end) = 'promoted'
  and pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-a') and pg_temp.version_now(n) = 3) from fx_late_loser where n <> 'late-loser-noted';
select pg_temp.check('8mi2 a stamped push delivered again is a duplicate', pg_temp.redeliver('late-loser-stamped-b', '-1 hour', 'a:b:t1') = 'duplicate');

-- A to B and C to B both find no submission of B, and the branch at B. A to B inserts it. Staff choose A before or after C to B
-- loses. C to B is refused if it read the version before that, and tries again. distinct-noted: a third push to B is noted in
-- between, and C to B read the version after that. distinct-back: the branch has left B and come back, and C to B read the
-- version before that.
create temp table fx_distinct(n text, chosen_first boolean, v bigint, stored bigint, before text);
insert into fx_distinct values ('distinct-after', false, 0, 1), ('distinct-before', true, 0, 1), ('distinct-noted', false, 2, 2), ('distinct-back', true, 0, 3);
select pg_temp.mk_case(n) from fx_distinct;
select pg_temp.sub(n, n || '-c', 'c-sha', '3 hours'), pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_distinct;
select pg_temp.check('8mj A to B inserts B: ' || n, pg_temp.push(n, n || '-b', 'b-sha', false, p_event => 'unstamped:a:b-sha:t', p_version => 0) is null and pg_temp.is_live(n || '-b')
  and pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:a:b-sha:t": 1}}', pg_temp.events(n)::text) from fx_distinct;
update public.submissions set ingestion_pending = false where id in (select pg_temp.s(n || '-b') from fx_distinct);
select pg_temp.check('8mj2 D to B is noted', pg_temp.intent('distinct-noted-b', 'unstamped:d:b-sha:t') and pg_temp.version_now('distinct-noted') = 2);
select pg_temp.check('8mj3 B to A', pg_temp.redeliver('distinct-back-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8mj4 and A to B again', pg_temp.redeliver('distinct-back-b', '-1 hour', 'unstamped:a:b-sha:t') = 'promoted'
  and pg_temp.events('distinct-back')->'records' = '{"unstamped:a:b-sha:t": 3}', pg_temp.events('distinct-back')::text);
select pg_temp.check('8mk staff choose A first: ' || n, pg_temp.choose(n, n || '-a')) from fx_distinct where chosen_first;
update fx_distinct set before = pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n);
select pg_temp.check('8mk1 C to B is refused: ' || n, pg_temp.push(n, n || '-b1', 'b-sha', false, p_event => 'unstamped:c:b-sha:t', p_version => v) is null and pg_temp.s(n || '-b1') = -1, pg_temp.s(n || '-b1')::text) from fx_distinct where v = 0;
select pg_temp.check('8mk1a which changes nothing: ' || n, pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) = before, pg_temp.events(n)::text) from fx_distinct;
update fx_distinct set before = pg_temp.version_now(n) || pg_temp.untouched(n);
select pg_temp.check('8mk2 with the current version it loses the race and gets 0: ' || n, pg_temp.push(n, n || '-b2', 'b-sha', false, p_event => 'unstamped:c:b-sha:t', p_version => pg_temp.version_now(n)) is null and pg_temp.s(n || '-b2') = 0, pg_temp.s(n || '-b2')::text) from fx_distinct;
select pg_temp.check('8mk3 no submission, choice or version changes: ' || n, pg_temp.version_now(n) || pg_temp.untouched(n) = before, pg_temp.version_now(n) || pg_temp.untouched(n) || ' was ' || before) from fx_distinct;
select pg_temp.check('8mk4 and C to B is recorded beside A to B: ' || n, pg_temp.events(n)->'records' = jsonb_build_object('unstamped:a:b-sha:t', case when n = 'distinct-back' then 3 else 1 end, 'unstamped:c:b-sha:t', stored)
  and pg_temp.events(n)->'notes' = case when n = 'distinct-noted' then '{"unstamped:d:b-sha:t": 2}' else '{}' end::jsonb, pg_temp.events(n)::text) from fx_distinct;
select pg_temp.check('8mk5 staff choose A after that: ' || n, pg_temp.choose(n, n || '-a')) from fx_distinct where not chosen_first;
select pg_temp.check('8ml C to B delivered again is a duplicate: ' || n, pg_temp.redeliver(n || '-b', '-1 hour', 'unstamped:c:b-sha:t') = 'duplicate') from fx_distinct;
select pg_temp.check('8ml2 so A stays, chosen by hand: ' || n, pg_temp.is_live(n || '-a') and not pg_temp.is_live(n || '-b') and pg_temp.by_hand(n) = pg_temp.s(n || '-a')) from fx_distinct;
select pg_temp.check('8mm B to C makes C active: ' || n, pg_temp.redeliver(n || '-c', '-1 hour', 'unstamped:b:c-sha:t') = 'promoted' and pg_temp.is_live(n || '-c')) from fx_distinct;
select pg_temp.check('8mm2 and removes every record and note of a push to B: ' || n, pg_temp.events(n) = jsonb_build_object('notes', '{}'::jsonb, 'records', jsonb_build_object('unstamped:b:c-sha:t', pg_temp.version_now(n))), pg_temp.events(n)::text) from fx_distinct;
select pg_temp.check('8mm3 so the next C to B makes B active: ' || n, pg_temp.redeliver(n || '-b', '-1 hour', 'unstamped:c:b-sha:t') = 'promoted' and pg_temp.is_live(n || '-b')) from fx_distinct;

-- A to B, C to B and B to C all read version 0, and none finds a submission. B to C comes after A to B has inserted B. If it
-- were created with version 0, the record of A to B would stay, and the next C to B would be a duplicate.
-- crossed-first: C to B loses the race before C is inserted. crossed-last: after it, and finds the branch at C. crossed-back:
-- after it, and finds the branch at B again.
create temp table fx_crossed(n text, before text);
insert into fx_crossed values ('crossed-first'), ('crossed-last'), ('crossed-back');
select pg_temp.mk_case(n) from fx_crossed;
select pg_temp.sub(n, n || '-a', 'a-sha', '2 hours') from fx_crossed;
select pg_temp.check('8mn A to B inserts B: ' || n, pg_temp.version_now(n) = 0 and pg_temp.push(n, n || '-b', 'b-sha', false, p_event => 'unstamped:a:b-sha:t', p_version => 0) is null
  and pg_temp.is_live(n || '-b') and pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:a:b-sha:t": 1}}', pg_temp.events(n)::text) from fx_crossed;
update public.submissions set ingestion_pending = false where id in (select pg_temp.s(n || '-b') from fx_crossed);
update fx_crossed set before = pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n);
select pg_temp.check('8mn2 B to C is refused: ' || n, pg_temp.push(n, n || '-c1', 'c-sha', false, p_event => 'unstamped:b:c-sha:t', p_version => 0) is null and pg_temp.s(n || '-c1') = -1, pg_temp.s(n || '-c1')::text) from fx_crossed;
select pg_temp.check('8mn3 and so is C to B: ' || n, pg_temp.push(n, n || '-b1', 'b-sha', false, p_event => 'unstamped:c:b-sha:t', p_version => 0) is null and pg_temp.s(n || '-b1') = -1, pg_temp.s(n || '-b1')::text) from fx_crossed;
select pg_temp.check('8mn4 which changes nothing: ' || n, pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) = before, pg_temp.events(n)::text) from fx_crossed;
select pg_temp.check('8mn5 C to B tries again and loses', pg_temp.push('crossed-first', 'crossed-first-b2', 'b-sha', false, p_event => 'unstamped:c:b-sha:t', p_version => 1) is null and pg_temp.s('crossed-first-b2') = 0
  and pg_temp.events('crossed-first')->'records' = '{"unstamped:a:b-sha:t": 1, "unstamped:c:b-sha:t": 1}', pg_temp.events('crossed-first')::text);
select pg_temp.check('8mo B to C tries again and inserts C: ' || n, pg_temp.push(n, n || '-c', 'c-sha', false, p_event => 'unstamped:b:c-sha:t', p_version => 1) is null and pg_temp.is_live(n || '-c') and pg_temp.version_now(n) = 2) from fx_crossed;
select pg_temp.check('8mo2 which removes every record of a push to B: ' || n, pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:b:c-sha:t": 2}}', pg_temp.events(n)::text) from fx_crossed;
update public.submissions set ingestion_pending = false where id in (select pg_temp.s(n || '-c') from fx_crossed);
select pg_temp.check('8mo3 C to B with the version from before C is refused', pg_temp.push('crossed-back', 'crossed-back-b2', 'b-sha', false, p_event => 'unstamped:c:b-sha:t', p_version => 1) is null and pg_temp.s('crossed-back-b2') = -1);
select pg_temp.check('8mo4 with the current one it loses, and is not recorded', pg_temp.push('crossed-back', 'crossed-back-b3', 'b-sha', false, p_event => 'unstamped:c:b-sha:t', p_version => 2) is null and pg_temp.s('crossed-back-b3') = 0
  and pg_temp.is_live('crossed-back-c') and pg_temp.version_now('crossed-back') = 2 and pg_temp.events('crossed-back') = '{"notes": {}, "records": {}}', pg_temp.events('crossed-back')::text);
select pg_temp.check('8mp the next C to B makes B active: ' || n, pg_temp.redeliver(n || '-b', '-1 hour', 'unstamped:c:b-sha:t') = 'promoted' and pg_temp.is_live(n || '-b') and not pg_temp.is_live(n || '-c')) from fx_crossed;
select pg_temp.check('8mp2 and is the only record: ' || n, pg_temp.events(n) = '{"notes": {}, "records": {"unstamped:c:b-sha:t": 3}}', pg_temp.events(n)::text) from fx_crossed;
-- Without a version nothing is refused, and with one that is too high it is.
select pg_temp.check('8mq a version that was never reached is refused', pg_temp.push('crossed-last', 'crossed-last-d1', 'd-sha', false, p_event => 'unstamped:b:d-sha:t', p_version => 4) is null and pg_temp.s('crossed-last-d1') = -1);
select pg_temp.check('8mq2 a push without a version is not', pg_temp.push('crossed-last', 'crossed-last-d', 'd-sha', false, p_event => 'unstamped:b:d-sha:t') is null and pg_temp.is_live('crossed-last-d')
  and pg_temp.events('crossed-last')->'records' = '{"unstamped:b:d-sha:t": 4}', pg_temp.events('crossed-last')::text);

-- A NOT-GRADED push that loses records nothing, and its version is not compared.
update fx_lost set before = pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) where n = 'lost';
select pg_temp.check('8md a NOT-GRADED push gets 0 too, and records nothing', pg_temp.svc(format('select public.create_push_direct_submission_row(p_assignment_id => %s, p_class_id => %s,
    p_repository => %L, p_repository_id => %s, p_sha => ''b-sha'', p_assignment_group_id => %s, p_is_not_graded => true, p_push_event_id => ''a:b:t3'', p_expected_promotion_version => 9)',
    u.assignment_id, u.class_id, u.repository, u.repository_id, u.assignment_group_id)) = '"0"' and pg_temp.pushes(n) || pg_temp.events(n)::text || pg_temp.untouched(n) = before)
from fx_lost join public.submissions u on u.id = pg_temp.s('lost-b') where n = 'lost';

-- A seed gets the error, and so does a push whose unique_violation is not about its own submission.
select pg_temp.mk_case('lost-seed');
select pg_temp.sub('lost-seed', 'lost-seed-own', 'result-sha', '2 hours');
select pg_temp.reserve('lost-seed'), pg_temp.take('lost-seed');
select pg_temp.check('8me a seed that loses gets the unique_violation', r.out like '23505%submissions_repository_id_sha_run_unique%', r.out) from pg_temp.push('lost-seed', 'lost-seed-row') r(out);
select pg_temp.check('8me2 and changes nothing', pg_temp.version_now('lost-seed') = 0 and pg_temp.is_live('lost-seed-own') and pg_temp.d('lost-seed') = 'ingesting|1');
create function pg_temp.other_violation() returns trigger language plpgsql as $$ begin raise unique_violation using message = 'not this submission'; end $$;
create trigger zz_other_violation after insert on public.submissions for each row when (new.sha = 'other-violation') execute function pg_temp.other_violation();
select pg_temp.check('8mf another unique_violation is an error', r.out like '23505: not this submission%', r.out) from pg_temp.push('lost-seed', 'lost-other', 'other-violation', false, p_event => 'a:b:t1', p_version => 0) r(out);
drop trigger zz_other_violation on public.submissions;

-- B to A and C to A are both recorded while the branch stays at A.
select pg_temp.mk_case('both');
select pg_temp.sub('both', 'both-s', 's-sha', '4 hours'), pg_temp.sub('both', 'both-b', 'b-sha', '3 hours'), pg_temp.sub('both', 'both-a', 'a-sha', '2 hours');
select pg_temp.check('8li B to A is recorded', pg_temp.redeliver('both-a', '-1 hour', 'unstamped:b:a-sha:t', true) = 'promoted');
select pg_temp.check('8li2 and C to A', pg_temp.redeliver('both-a', '-1 hour', 'unstamped:c:a-sha:t', true) = 'promoted');
select pg_temp.check('8li3 and both are kept', pg_temp.unstamped('both') = 'unstamped:b:a-sha:t,unstamped:c:a-sha:t', pg_temp.unstamped('both'));
select pg_temp.check('8lj staff choose S', pg_temp.choose('both', 'both-s'));
select pg_temp.check('8lj2 each again is a duplicate: ' || e, pg_temp.redeliver('both-a', '-1 hour', e) = 'duplicate' and pg_temp.is_live('both-s')) from unnest(array['unstamped:b:a-sha:t', 'unstamped:c:a-sha:t']) e;
select pg_temp.check('8lj3 and is not noted', pg_temp.intents('both') = '' and pg_temp.unstamped('both') = 'unstamped:b:a-sha:t,unstamped:c:a-sha:t', pg_temp.unstamped('both'));
select pg_temp.check('8lk A to B makes B active', pg_temp.redeliver('both-b', '-1 hour', 'unstamped:a:b-sha:t') = 'promoted');
select pg_temp.check('8lk2 and removes both', pg_temp.is_live('both-b') and pg_temp.unstamped('both') = 'unstamped:a:b-sha:t', pg_temp.unstamped('both'));
select pg_temp.check('8lk3 so the next B to A makes A active', pg_temp.redeliver('both-a', '-1 hour', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8lk4 and not B', pg_temp.is_live('both-a') and not pg_temp.is_live('both-b'));
-- One statement each, as above.
do $$ begin
  for i in 1..101 loop
    if pg_temp.redeliver('both-a', '-1 hour', 'unstamped:n' || i || ':a-sha:t', true) is distinct from 'promoted' then raise exception 'push n% was not recorded', i; end if;
  end loop;
end $$;
select pg_temp.check('8ll the last 100 records are kept', (select count(*) = 100 and (array_agg(e.key order by e.value::bigint))[1] = 'unstamped:n2:a-sha:t'
    and (array_agg(e.key order by e.value::bigint))[100] = 'unstamped:n101:a-sha:t' and max(e.value::bigint) = max(v.version)
  from public.push_direct_promotion_versions v, jsonb_each(v.unstamped_push_events) e where v.assignment_id = (pg_temp.c('both')).a));
select pg_temp.check('8ll2 a push with an old version that would create a submission is refused', pg_temp.push('both', 'both-e1', 'a-sha2', false, p_event => 'unstamped:a:a-sha2:t', p_version => 0) is null
  and pg_temp.s('both-e1') = -1 and pg_temp.is_live('both-a'));
-- One with the current version removes the records of pushes to other commits. So these become pushes to its own, as if
-- its submission had been removed.
update public.push_direct_promotion_versions v set unstamped_push_events = (select jsonb_object_agg(replace(e.key, ':a-sha:', ':a-sha2:'), e.value) from jsonb_each(v.unstamped_push_events) e)
where v.assignment_id = (pg_temp.c('both')).a;
select pg_temp.check('8ll2a with the current version it creates one, and the last 100 are kept too', pg_temp.push('both', 'both-e', 'a-sha2', false, p_event => 'unstamped:a:a-sha2:t', p_version => pg_temp.version_now('both')) is null
  and pg_temp.is_live('both-e'));
select pg_temp.check('8ll3 whose version is the highest', (select count(*) = 100 and (array_agg(e.key order by e.value::bigint))[1] = 'unstamped:n3:a-sha2:t'
    and (array_agg(e.key order by e.value::bigint))[100] = 'unstamped:a:a-sha2:t' and max(e.value::bigint) = max(v.version)
  from public.push_direct_promotion_versions v, jsonb_each(v.unstamped_push_events) e where v.assignment_id = (pg_temp.c('both')).a));

-- A note protects only what was chosen by hand. And only the last 100 are kept.
select pg_temp.check('8kh B replaces A, not by hand', pg_temp.redeliver('stale-promoted-b', '-1 hour', 'a:b:t6') = 'promoted' and pg_temp.is_live('stale-promoted-b') and pg_temp.by_hand('stale-promoted') is null);
select pg_temp.check('8kh2 so the noted push makes A active', pg_temp.intents('stale-promoted') = 'b:a:t5' and pg_temp.redeliver('stale-promoted-a', '-1 hour', 'b:a:t5') = 'promoted' and pg_temp.is_live('stale-promoted-a') and pg_temp.intents('stale-promoted') = '');
select pg_temp.intent('stale-promoted-a', 'n' || i) from generate_series(1, 101) i;
select pg_temp.check('8ki the last 100 notes are kept', (select count(*) = 100 and (array_agg(e.key order by e.value::bigint))[1] = 'n2' and (array_agg(e.key order by e.value::bigint))[100] = 'n101'
    and max(e.value::bigint) = max(v.version)
  from public.push_direct_promotion_versions v, jsonb_each(v.record_only_push_events) e where v.assignment_id = (pg_temp.c('stale-promoted')).a));
select pg_temp.check('8ki2 no id notes nothing', pg_temp.is_live('stale-created-a') and pg_temp.intent('stale-created-a', null) and pg_temp.intents('stale-created') = 'b:a:t5', pg_temp.intents('stale-created'));

-- The student's own A is active, and a seed has pushed its commit. The student pushes back to A while the seed checks
-- the branch head, or before it reads the version. fx_back.chosen: whether the submitter has a choice from before the seed.
create temp table fx_back(n text, event text, during boolean, chosen boolean, sv bigint, pushes text);
insert into fx_back select concat_ws('-', 'moved', k, case when during then 'during' else 'before' end, case when chosen then 'chosen' end), e, during, chosen
from (values ('stamped', 'seed:a:t1'), ('unstamped', 'unstamped:seed:a-sha:t')) v(k, e), (values (true), (false)) d(during), (values (true), (false)) c(chosen);
select pg_temp.mk_case(n) from fx_back;
insert into s select n || '-a', pg_temp.mk_sub(n, 'a-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0') from fx_back;
insert into public.push_direct_promotion_versions (assignment_id, submitter, version, student_promotion_version, student_promoted_at)
select u.assignment_id, 'g' || u.assignment_group_id, 3, 2, now() - interval '150 minutes' from fx_back f join public.submissions u on u.id = pg_temp.s(f.n || '-a') where f.chosen;
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.push(n, n), pg_temp.files(n) from fx_back;
update fx_back set sv = pg_temp.student_version(n), pushes = pg_temp.pushes(n);
select pg_temp.check('8id the push back to A is recorded: ' || n, pg_temp.redeliver(n || '-a', '0', event, true) = 'promoted' and pg_temp.is_live(n || '-a')) from fx_back;
select pg_temp.check('8id2 as a move of the branch: ' || n, pg_temp.student_version(n) = sv + 1, pg_temp.pushes(n)) from fx_back;
select pg_temp.check('8id3 but not as a choice: ' || n, split_part(pg_temp.pushes(n), '|', 3) = coalesce(split_part(pushes, '|', 3), 'null'), pg_temp.pushes(n)) from fx_back;
select pg_temp.check('8id4 and delivered again it is no other move: ' || n, pg_temp.redeliver(n || '-a', '0', event, true) = 'duplicate' and pg_temp.student_version(n) = sv + 1) from fx_back;
select pg_temp.check('8ie a seed that read the version before the push leaves A active: ' || n, pg_temp.activate(n, n, p_version => sv) @> '{"ok": true, "activated": false, "reason": "superseded_by_newer_submission"}'
  and pg_temp.is_live(n || '-a') and not pg_temp.is_live(n) and pg_temp.d(n) = 'completed|1|superseded_by_newer_submission', pg_temp.d(n)) from fx_back where during;
select pg_temp.check('8ie2 one that read it after the push replaces A: ' || n, pg_temp.activate(n, n, p_version => sv + 1)->>'activated' = 'true' and pg_temp.is_live(n) and not pg_temp.is_live(n || '-a'), pg_temp.d(n)) from fx_back where not during;

-- Nor does it replace a seed that was activated since.
update fx_created set event = replace(event, ':c-sha:', ':own-sha:');
select pg_temp.mk_case(n || '-seed') from fx_created;
select pg_temp.check('8he a push creates a submission before the seed: ' || n, pg_temp.push(n || '-seed', n || '-own', 'own-sha', false, p_event => event) is null) from fx_created;
update public.submissions set created_at = now() - interval '2 hours', ingestion_pending = false where id in (select pg_temp.s(n || '-own') from fx_created);
update fx_created set pushes = pg_temp.pushes(n || '-seed');
select pg_temp.reserve(n || '-seed'), pg_temp.take(n || '-seed') from fx_created;
-- The id of a push is ignored for a seed.
select pg_temp.check('8he2 the seed creates its own: ' || n, pg_temp.push(n || '-seed', n || '-seed', p_event => 'seed:event') is null and pg_temp.push(n || '-seed', n || '-seed-2', 'other', p_event => 'seed:event') is not null) from fx_created;
select pg_temp.check('8he3 which leaves the recorded pushes: ' || n, pg_temp.pushes(n || '-seed') = pushes, pg_temp.pushes(n || '-seed')) from fx_created;
select pg_temp.files(n || '-seed') from fx_created;
select pg_temp.check('8he4 it is activated: ' || n, pg_temp.activate(n || '-seed', n || '-seed')->>'activated' = 'true' and pg_temp.is_live(n || '-seed'), pg_temp.d(n || '-seed')) from fx_created;
select pg_temp.check('8he5 and the push delivered again leaves it active: ' || n, pg_temp.redeliver(n || '-own', '0', event) = 'duplicate') from fx_created;
select pg_temp.check('8he6 with no choice recorded: ' || n, pg_temp.is_live(n || '-seed') and pg_temp.pushes(n || '-seed') = '2' || substr(pushes, 2), pg_temp.pushes(n || '-seed')) from fx_created;

-- B to A, A to a new commit, and that one back to A, which has the id of the first push.
select pg_temp.mk_case('back');
insert into s select 'back-a', pg_temp.mk_sub('back', 'a-sha', '3 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
insert into s select 'back-x', pg_temp.mk_sub('back', 'x-sha', '2 hours', true, 'submitted_via = ''git'', run_number = 0, run_attempt = 0');
select pg_temp.check('8hf B to A', pg_temp.redeliver('back-a', '50 minutes', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8hf2 A to B creates B', pg_temp.push('back', 'back-b', 'b-sha', false, p_event => 'unstamped:a:b-sha:t') is null);
select pg_temp.check('8hf3 which is active, and replaces the record', pg_temp.is_live('back-b') and pg_temp.pushes('back') like '2|1|2%|unstamped:a:b-sha:t|', pg_temp.pushes('back'));
select pg_temp.check('8hf3a delivered again at once it is a duplicate', pg_temp.redeliver('back-b', '0', 'unstamped:a:b-sha:t') = 'duplicate' and pg_temp.pushes('back') like '2|1|2%|unstamped:a:b-sha:t|', pg_temp.pushes('back'));
select pg_temp.check('8hf4 B to A again is another push', pg_temp.redeliver('back-a', '0', 'unstamped:b:a-sha:t') = 'promoted');
select pg_temp.check('8hf5 that makes A active', pg_temp.is_live('back-a') and not pg_temp.is_live('back-b') and pg_temp.pushes('back') like '3|2|2%|unstamped:b:a-sha:t|', pg_temp.pushes('back'));

-- A failed ingestion removes the submission, and the next delivery creates it again.
select pg_temp.check('8hg a stamped push creates a submission', pg_temp.push('back', 'back-c', 'c-sha', false, p_event => 'a:c:t1') is null);
select pg_temp.check('8hg2 another one too', pg_temp.push('back', 'back-d', 'd-sha', false, p_event => 'c:d:t2') is null);
select pg_temp.check('8hg2a delivered again at once it is a duplicate', pg_temp.redeliver('back-d', '0', 'c:d:t2') = 'duplicate' and pg_temp.pushes('back') like '5|2|2%||a:c:t1,c:d:t2', pg_temp.pushes('back'));
update public.submissions set grading_review_id = null where id = pg_temp.s('back-c');
delete from public.submission_reviews where submission_id = pg_temp.s('back-c');
delete from public.submissions where id = pg_temp.s('back-c');
delete from s where name = 'back-c';
select pg_temp.check('8hg3 the first one creates it again', pg_temp.push('back', 'back-c', 'c-sha', false, p_event => 'a:c:t1') is null);
select pg_temp.check('8hg4 and is kept once, as the latest', pg_temp.pushes('back') like '6|2|2%||c:d:t2,a:c:t1', pg_temp.pushes('back'));
-- A full list.
update public.push_direct_promotion_versions set student_push_event_ids = (select array_agg('k' || i order by i) from generate_series(1, 100) i) where assignment_id = (pg_temp.c('back')).a;
select pg_temp.check('8hh creating with an unstamped id', pg_temp.push('back', 'back-e', 'e-sha', false, p_event => 'unstamped:c:e-sha:t') is null);
select pg_temp.check('8hh2 drops no stamped one', (select cardinality(student_push_event_ids) = 100 and student_push_event_ids[1] = 'k1' and student_push_event_ids[100] = 'k100' from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('back')).a));
select pg_temp.check('8hh3 creating with a known one', pg_temp.push('back', 'back-f', 'f-sha', false, p_event => 'k50') is null);
select pg_temp.check('8hh4 drops none either', (select cardinality(student_push_event_ids) = 100 and student_push_event_ids[1] = 'k1' and student_push_event_ids[100] = 'k50' from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('back')).a));
select pg_temp.check('8hh5 creating with a new one', pg_temp.push('back', 'back-g', 'g-sha', false, p_event => 'f:g:t') is null);
select pg_temp.check('8hh6 drops the oldest', (select cardinality(student_push_event_ids) = 100 and student_push_event_ids[1] = 'k2' and student_push_event_ids[100] = 'f:g:t' from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('back')).a));

select pg_temp.check('8hh7 so does a stamped push to the active one', pg_temp.is_live('back-g') and pg_temp.redeliver('back-g', '0', 'a:g:t') = 'promoted');
select pg_temp.check('8hh8 and is kept as the latest', (select cardinality(student_push_event_ids) = 100 and student_push_event_ids[1] = 'k3' and student_push_event_ids[100] = 'a:g:t' from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('back')).a));

-- replay-new has the 100 stamped ids from above.
select pg_temp.check('8fz an unstamped push drops none of 100 stamped ones', pg_temp.redeliver('replay-new', '0', 'unstamped:x:y-sha:t') = 'promoted');
select pg_temp.check('8fz2 which are all still there', (select cardinality(student_push_event_ids) = 100 and student_push_event_ids[1] = 'n21' and student_push_event_ids[100] = 'n120'
  from public.push_direct_promotion_versions where assignment_id = (pg_temp.c('replay-new')).a));

-- Which states a request can claim and activate from.
select pg_temp.mk_case('state');
select pg_temp.reserve('state');
select pg_temp.check('8zh claimed from ' || st, r.out = case when st in ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting') then 'true ingesting|1' else 'false ' || st || '|1' end, r.out)
from unnest(array['not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'completed', 'failed']) st
cross join lateral pg_temp.after_set('state', format('submission_dispatch_status = %L, push_direct_claim_token = null, push_direct_claimed_at = null', st), '(pg_temp.take(''state'')->>''ok'') || '' '' || pg_temp.d(''state'')') r(out);
select pg_temp.set_job('state', 'submission_dispatch_status = ''reserved'', push_direct_claim_token = null');
select pg_temp.take('state'), pg_temp.push('state', 'state'), pg_temp.files('state');
create function pg_temp.activate_from(p_status text) returns text language plpgsql as $$
declare
  v_out text;
begin
  begin
    perform pg_temp.set_job('state', format('submission_dispatch_status = %L', p_status));
    v_out := pg_temp.activate('state', 'state')->>'reason' || ' ' || pg_temp.d('state');
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    return v_out;
  end;
end $$;
select pg_temp.check('8zi activated from ' || st, r.out = case when st in ('reserved', 'dispatched', 'dispatch_uncertain', 'ingesting') then 'activated completed|1' else 'not_dispatched ' || st || '|1' end, r.out)
from unnest(array['not_requested', 'reserved', 'dispatched', 'dispatch_uncertain', 'ingesting', 'failed']) st cross join lateral pg_temp.activate_from(st) r(out);
select pg_temp.check('8zj the worker lost the answer of the request, which still finishes', pg_temp.outcome('state', 1, 'dispatch_uncertain') = 'true' and pg_temp.d('state') = 'dispatch_uncertain|1|why'
  and pg_temp.activate('state', 'state')->>'activated' = 'true' and pg_temp.d('state') = 'completed|1', pg_temp.d('state'));

-- An instructor retries while a request is at work.
select pg_temp.mk_case('takeover');
select pg_temp.reserve('takeover'), pg_temp.take('takeover'), pg_temp.push('takeover', 'takeover'), pg_temp.files('takeover'), pg_temp.age('takeover');
select pg_temp.check('8zk refused while the request can still finish', pg_temp.try(format('select public.retry_repository_seed_dispatch(%s)', (pg_temp.c('takeover')).job), 'instr') like '55000%');
select public.seed_repair_sweep();
select pg_temp.check('8zl which the sweep leaves alone', pg_temp.d('takeover') = 'ingesting|1', pg_temp.d('takeover'));
select pg_temp.set_job('takeover', 'push_direct_claimed_at = now() - interval ''11 minutes''');
select pg_temp.check('8zm later it is taken over', pg_temp.try(format('select public.retry_repository_seed_dispatch(%s)', (pg_temp.c('takeover')).job), 'instr') like '{"ok": true%');
select pg_temp.reserve('takeover'), pg_temp.take('takeover', 3, 'second');
select pg_temp.check('8zn the first request can no longer activate, create or remove anything, or fail the job', pg_temp.activate('takeover', 'takeover', 1, 'takeover')->>'reason' = 'stale_generation'
  and pg_temp.push('takeover', 'x') like '55000%' and pg_temp.clean('takeover', 'takeover', p_error => 'late') = 'false false claim_lost'
  and (pg_temp.sub(pg_temp.s('takeover'))).id is not null and pg_temp.d('takeover') = 'ingesting|3', pg_temp.d('takeover'));
select pg_temp.check('8zo the second removes what the first left', pg_temp.clean('takeover', 'takeover', 3, 'second') = 'true false deleted' and pg_temp.sub(pg_temp.s('takeover')) is null
  and pg_temp.d('takeover') = 'ingesting|3');
select pg_temp.check('8zp and makes its own', pg_temp.push('takeover', 'takeover-2', p_generation => 3, p_request => 'second') is null);
select pg_temp.files('takeover-2');
select pg_temp.check('8zq which is activated', pg_temp.activate('takeover', 'takeover-2', 3, 'second')->>'activated' = 'true' and pg_temp.live(pg_temp.s('takeover-2')) = 't,f,f,f');
select pg_temp.check('8zr and which no cleanup removes: ' || g, pg_temp.clean('takeover', 'takeover-2', g, r, 'late') = 'false false submission_finished'
  and pg_temp.live(pg_temp.s('takeover-2')) = 't,f,f,f' and pg_temp.d('takeover') = 'completed|3', pg_temp.d('takeover')) from (values (1, 'takeover'), (3, 'second')) v(g, r);

-- Activation is refused, and before the request cleans up, a retry has taken its row over.
select pg_temp.mk_case('refused');
select pg_temp.reserve('refused'), pg_temp.take('refused'), pg_temp.push('refused', 'refused');
select pg_temp.check('8zs the request that was refused can remove its row', r.out = 'rejected_or_empty true true deleted failed|1|broken', r.out)
from (select concat_ws(' ', a.out->>'reason', c.out, pg_temp.d('refused')) from pg_temp.activate('refused', 'refused') a(out), lateral (select case when a.out is not null then pg_temp.clean('refused', 'refused', p_error => 'broken') end) c(out)) r(out);
select pg_temp.again('refused'), pg_temp.take('refused', 2, 'second'), pg_temp.push('refused', 'refused-2', p_generation => 2, p_request => 'second');
select pg_temp.check('8zt but not the row of the next request for the same commit', pg_temp.clean('refused', 'refused-2', p_error => 'late') = 'false false claim_lost' and (pg_temp.sub(pg_temp.s('refused-2'))).id is not null
  and pg_temp.d('refused') = 'ingesting|2', pg_temp.d('refused'));

-- The group changes while the request downloads the archive, before and after it creates its row.
select pg_temp.mk_case(n) from unnest(array['download', 'download-late']) n;
select pg_temp.reserve(n), pg_temp.take(n) from unnest(array['download', 'download-late']) n;
select pg_temp.push('download-late', 'download-late'), pg_temp.files('download-late');
select pg_temp.leave(n, 's4') from unnest(array['download', 'download-late']) n;
select pg_temp.check('8zu no row for changed recipients', pg_temp.push('download', 'download') like '55000%have changed%' and pg_temp.s('download') is null);
select pg_temp.check('8zv nor is one activated, and it is removed', pg_temp.activate('download-late', 'download-late')->>'reason' = 'recipients_changed' and pg_temp.d('download-late') = 'failed|1|target_membership_changed'
  and pg_temp.clean('download-late', 'download-late') = 'true false deleted' and pg_temp.sub(pg_temp.s('download-late')) is null, pg_temp.d('download-late'));

-- What the commit already has from an ordinary push, which the seed can't reuse. A delivery died 20 minutes ago, after
-- it stored a file and after another submission had taken its place.
create function pg_temp.retire(n text, p_name text, p_generation integer default 1, p_request text default null) returns jsonb language sql as $$
  select pg_temp.rpc(format('seed_retire_stale_push_direct_submission(%s, %s, %L, %s)', (pg_temp.c(n)).job, p_generation, pg_temp.token(coalesce(p_request, n)), pg_temp.s(p_name)))
$$;
create function pg_temp.record_rejection(p_name text, p_type text, p_displaced bigint default null) returns void language sql as $$
  insert into public.workflow_run_error (repository_id, class_id, submission_id, run_number, run_attempt, name, data, is_private)
  select repository_id, class_id, id, 0, 0, p_name, jsonb_strip_nulls(jsonb_build_object('error_type', p_type, 'displaced_submission_id', p_displaced)), false
  from public.submissions where id = pg_temp.s(p_name) $$;
create function pg_temp.binary_file(p_name text) returns void language sql as $$
  insert into public.submission_files (submission_id, name, class_id, assignment_group_id, profile_id, is_binary, storage_key)
  select id, 'a.png', class_id, assignment_group_id, profile_id, true, 'cont/' || p_name || '/a.png' from public.submissions where id = pg_temp.s(p_name) $$;
-- Everything that a retirement could change, in a case's assignment.
create function pg_temp.kept(n text) returns jsonb language sql as $$
  select jsonb_build_object(
    'submissions', (select jsonb_agg(to_jsonb(x) order by x.id) from public.submissions x where x.assignment_id = v.a),
    'reviews', (select jsonb_agg(to_jsonb(x) order by x.id) from public.submission_reviews x join public.submissions y on y.id = x.submission_id where y.assignment_id = v.a),
    'files', (select jsonb_agg(to_jsonb(x) order by x.id) from public.submission_files x join public.submissions y on y.id = x.submission_id where y.assignment_id = v.a),
    'errors', (select jsonb_agg(to_jsonb(x) order by x.id) from public.workflow_run_error x join public.submissions y on y.id = x.submission_id where y.assignment_id = v.a),
    'job', (select to_jsonb(x) from public.repository_seed_jobs x where x.id = v.job),
    'storage', (select count(*) from public.pending_storage_deletions where storage_key like 'cont/%'))
  from pg_temp.c(n) v $$;
select pg_temp.mk_case(n) from unnest(array['husk', 'husk-rejected', 'husk-active']) n;
create function pg_temp.old_push(n text, p_name text, p_sha text, p_age interval, p_active boolean, p_set text default '') returns void language sql as $$
  insert into s select p_name, pg_temp.mk_sub(n, p_sha, p_age, p_active, 'submitted_via = ''git'', run_number = 0, run_attempt = 0' || p_set) $$;
select pg_temp.old_push(n, n || '-1', 'sha-1', '3 hours', false), pg_temp.old_push(n, n || '-2', 'sha-2', '2 hours', false) from unnest(array['husk', 'husk-rejected', 'husk-active']) n;
select pg_temp.old_push('husk', 'husk', 'result-sha', '20 minutes', false, ', ingestion_pending = true');
select pg_temp.old_push(n, n, 'result-sha', '20 minutes', false) from unnest(array['husk-rejected', 'husk-active']) n;
update public.submissions set is_active = true where id = pg_temp.s('husk-active-1');
select pg_temp.record_rejection('husk-rejected', 'after_due_date', pg_temp.s('husk-rejected-1')), pg_temp.record_rejection('husk-active', 'empty_submission', pg_temp.s('husk-active-2'));
select pg_temp.reserve(n), pg_temp.take(n), pg_temp.binary_file(n) from unnest(array['husk', 'husk-rejected', 'husk-active']) n;

-- Makes a change after the request looked the submission up, and tries to retire it. Undoes both.
create function pg_temp.retire_after(p_change text, p_generation integer default 1, p_request text default null) returns text language plpgsql as $$
declare
  v_before jsonb;
  v_out text;
begin
  begin
    execute p_change;
    v_before := pg_temp.kept('husk');
    v_out := coalesce(pg_temp.retire('husk', 'husk', p_generation, p_request)->>'reason', 'error');
    v_out := v_out || case when pg_temp.kept('husk') = v_before then ' unchanged' else ' CHANGED' end;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    return v_out;
  end;
end $$;
select pg_temp.check('8zw nothing is retired or changed: ' || v.label, r.out = v.reason || ' unchanged', r.out)
from (values
  ('another request has the claim', 'select pg_temp.set_job(''husk'', format(''push_direct_claim_token = %L'', pg_temp.token(''other'')))', 'claim_lost'),
  ('the claim was cleared', 'select pg_temp.set_job(''husk'', ''push_direct_claim_token = null'')', 'claim_lost'),
  ('the claim has expired', 'select pg_temp.set_job(''husk'', ''push_direct_claimed_at = now() - interval ''''11 minutes'''''')', 'claim_lost'),
  ('a newer generation has the job', 'select pg_temp.set_job(''husk'', ''dispatch_generation = 2'')', 'stale_generation'),
  ('the dispatch failed', 'select pg_temp.set_job(''husk'', ''submission_dispatch_status = ''''failed'''''')', 'not_dispatched'),
  ('it completed', 'select pg_temp.set_job(''husk'', ''submission_dispatch_status = ''''completed'''''')', 'not_dispatched'),
  ('the recipients changed', 'select pg_temp.leave(''husk'', ''s4'')', 'recipients_changed'),
  ('it became active', 'update public.submissions set is_active = true, ingestion_pending = false where id = pg_temp.s(''husk'')', 'submission_active'),
  ('an unfinished one is active', 'update public.submissions set is_active = true where id = pg_temp.s(''husk'')', 'submission_active'),
  ('it was finished', 'update public.submissions set ingestion_pending = false where id = pg_temp.s(''husk'')', 'submission_finished'),
  ('it is new', 'update public.submissions set created_at = clock_timestamp() - interval ''9 minutes'' where id = pg_temp.s(''husk'')', 'ingestion_in_progress'),
  ('it was claimed again', 'update public.submissions set ingestion_claimed_at = now() - interval ''1 minute'' where id = pg_temp.s(''husk'')', 'ingestion_in_progress'),
  ('somebody has a lease on it', 'insert into public.submission_ingestion_leases (submission_id, lease_token) values (pg_temp.s(''husk''), gen_random_uuid())', 'ingestion_in_progress'),
  ('it is a seed''s', 'update public.submissions set seed_job_id = (pg_temp.c(''husk'')).job where id = pg_temp.s(''husk'')', 'submission_mismatch'),
  ('it is of another commit', 'update public.submissions set sha = ''sha-3'' where id = pg_temp.s(''husk'')', 'submission_mismatch'),
  ('Actions made it', 'update public.submissions set run_number = 9 where id = pg_temp.s(''husk'')', 'submission_mismatch'),
  ('it is NOT-GRADED', 'update public.submissions set is_not_graded = true where id = pg_temp.s(''husk'')', 'submission_mismatch')
) v(label, change, reason)
cross join lateral pg_temp.retire_after(v.change) r(out);
create function pg_temp.finish_rejected(p_type text) returns void language plpgsql as $$
begin
  update public.submissions set ingestion_pending = false where id = pg_temp.s('husk');
  perform pg_temp.record_rejection('husk', p_type);
end $$;
select pg_temp.check('8zw2 nor one that was rejected as ' || t, r.out = 'submission_finished unchanged', r.out)
from unnest(array['submission_too_large', 'file_too_large', 'something_else']) t cross join lateral pg_temp.retire_after(format('select pg_temp.finish_rejected(%L)', t)) r(out);
create function pg_temp.grade_husk() returns void language plpgsql as $$
begin
  update public.submission_reviews set total_score = 5, grader = pg_temp.priv('grader') where submission_id = pg_temp.s('husk');
  if not found then raise exception 'no review to grade'; end if;
end $$;
select pg_temp.check('8zw3 nor one that somebody graded, and no earlier one is restored', r.out = 'submission_graded unchanged', r.out) from pg_temp.retire_after('select pg_temp.grade_husk()') r(out);
select pg_temp.check('8zw4 nor for another request or generation', pg_temp.retire_after('select 1', 1, 'other') = 'claim_lost unchanged' and pg_temp.retire_after('select 1', 0) = 'stale_generation unchanged');

-- live(): is_active is its first value.
select pg_temp.check('8zx an abandoned one is retired, and the newest that can be graded is active again',
  pg_temp.retire('husk', 'husk') = jsonb_build_object('ok', true, 'reason', 'retired', 'restored_submission_id', pg_temp.s('husk-2'), 'storage_keys', '["cont/husk/a.png"]'::jsonb)
  and pg_temp.sub(pg_temp.s('husk')) is null and pg_temp.live(pg_temp.s('husk-2')) = 't,f,f,f' and pg_temp.live(pg_temp.s('husk-1')) = 'f,f,f,f', pg_temp.live(pg_temp.s('husk-2')));
select pg_temp.check('8zx1 its file is also queued for deletion, in case the caller dies', exists (select 1 from public.pending_storage_deletions where storage_key = 'cont/husk/a.png'));
select pg_temp.check('8zx2 asking again finds nothing', pg_temp.retire('husk', 'husk') = '{"ok": false, "reason": "submission_not_found"}');
select pg_temp.check('8zx3 the request goes on with its own', pg_temp.push('husk', 'husk-new') is null and pg_temp.live(pg_temp.s('husk-2')) = 't,f,f,f');
select pg_temp.check('8zy a rejection is retired, and what it displaced is active again', pg_temp.retire('husk-rejected', 'husk-rejected')->>'restored_submission_id' = pg_temp.s('husk-rejected-1')::text
  and pg_temp.sub(pg_temp.s('husk-rejected')) is null and pg_temp.live(pg_temp.s('husk-rejected-1')) = 't,f,f,f' and pg_temp.live(pg_temp.s('husk-rejected-2')) = 'f,f,f,f');
select pg_temp.check('8zz nothing is restored while another submission is active', pg_temp.retire('husk-active', 'husk-active') @> '{"ok": true, "restored_submission_id": null}'
  and pg_temp.sub(pg_temp.s('husk-active')) is null and pg_temp.live(pg_temp.s('husk-active-1')) = 't,f,f,f' and pg_temp.live(pg_temp.s('husk-active-2')) = 'f,f,f,f');

-- ---------------------------------------------------------------------------------------------
-- 9. The pull request
-- ---------------------------------------------------------------------------------------------
create function pg_temp.close_pr(n text, p_rest text, p_repo bigint default null, p_pr integer default 12) returns jsonb language sql as $$
  select pg_temp.rpc(format('reconcile_seed_pull_request_closed(%s, %s, %s, %s)', (pg_temp.c(n)).job, coalesce(p_repo, (pg_temp.c(n)).tgt), p_pr, p_rest)) $$;
create function pg_temp.js(n text) returns text language sql as $$
  select concat_ws('|', status, result_sha, error) from public.repository_seed_jobs where id = (pg_temp.c(n)).job $$;
create function pg_temp.meta(n text) returns text language sql as $$
  select concat_ws(',', coalesce(synced_repo_sha, '-'), coalesce(synced_handout_sha, '-'), coalesce(verified_handout_sha, '-'), coalesce(desired_handout_sha, '-'),
                   num_nonnulls(sync_blocked_at, sync_block_reason, sync_data)) from public.repositories where id = (pg_temp.c(n)).tgt $$;
select pg_temp.mk_case(n, false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}')
from unnest(array['pr', 'pr-closed', 'pr-edited', 'pr-gone', 'pr-current', 'pr-unknown', 'pr-quiet']) n;
select pg_temp.set_job('pr-current', 'effective_handout_sha = ''handout-2'''), pg_temp.set_job('pr-unknown', 'effective_handout_sha = null, seed_ordered_at = null'),
       pg_temp.set_job('pr-quiet', 'trigger_submission = false');
update public.repositories set synced_repo_sha = 'before', synced_handout_sha = 'handout-0', verified_handout_sha = 'handout-0', desired_handout_sha = 'handout-2',
  sync_blocked_at = now(), sync_block_reason = 'x', sync_data = '{"status": "blocked"}' where id in (select tgt from c where name like 'pr%');
select pg_temp.check('9a open pull requests are listed', (select count(*) = 7 and bool_and(l.pr_number = 12 and l.planned_tree_sha = 'tree-sha' and l.repository like 'test-org-cont/pr%-target')
  from public.list_open_seed_pull_requests_for_reconciliation() l where class_id = pg_temp.cls()));
select pg_temp.check('9b not ones just checked, nor more than asked for', (select count(*) = 0 from public.list_open_seed_pull_requests_for_reconciliation(120) where class_id = pg_temp.cls())
  and (select count(*) = 2 from public.list_open_seed_pull_requests_for_reconciliation(5, 2)));
select pg_temp.check('9c refused: another pull request or repository', pg_temp.close_pr('pr', 'false', null, 13)->>'reason' = 'pull_request_mismatch'
  and pg_temp.close_pr('pr', 'false', (pg_temp.c('pr')).src)->>'reason' = 'pull_request_mismatch' and pg_temp.js('pr') = 'pr_opened');
select pg_temp.check('9d closed without merging: failed', pg_temp.close_pr('pr-closed', 'false') = '{"ok": true, "status": "failed"}'
  and pg_temp.js('pr-closed') = 'failed|Seed PR closed without merging' and (pg_temp.j('pr-closed')).completed_at is not null, pg_temp.js('pr-closed'));
select pg_temp.check('9e merged with other content: no grading', pg_temp.close_pr('pr-edited', 'true, ''merge-sha'', false') = '{"ok": true, "status": "pr_merged_modified", "should_dispatch_grading": false}'
  and pg_temp.js('pr-edited') = 'pr_merged_modified|merge-sha|Seed PR tree differed from planned tree on merge' and pg_temp.msgs('pr-edited') = 0, pg_temp.js('pr-edited'));
-- With the trigger off that would cancel it at once.
-- The fixture rows are not committed, so after an earlier run autovacuum has recorded these tables as empty. Each
-- deferred trigger then scans them whole, which takes minutes, and the 120-second leases below expire meanwhile.
analyze public.submissions, public.submission_reviews, public.review_assignments, public.repository_seed_jobs, public.assignments,
  public.assignment_groups, public.assignment_groups_members, public.repositories, public.gradebook_column_students;
set constraints all immediate;
alter table public.assignment_groups_members disable trigger cancel_superseded_seed_jobs_on_membership_change;
select pg_temp.leave('pr-gone', 's4');
set constraints all immediate;
alter table public.assignment_groups_members enable trigger cancel_superseded_seed_jobs_on_membership_change;
set constraints all deferred;
select pg_temp.check('9f merged after the group changed: cancelled', pg_temp.js('pr-gone') = 'pr_opened' and pg_temp.close_pr('pr-gone', 'true, ''merge-sha'', true') = '{"ok": true, "status": "cancelled"}'
  and pg_temp.js('pr-gone') = 'cancelled|Target membership changed before seed PR merged', pg_temp.js('pr-gone'));
select pg_temp.check('9g none of these touches the repository or queues grading', bool_and(pg_temp.meta(n) = 'before,handout-0,handout-0,handout-2,3' and pg_temp.msgs(n) = 0))
from unnest(array['pr-closed', 'pr-edited', 'pr-gone']) n;
select pg_temp.check('9h a merge needs its commit', pg_temp.close_pr('pr', 'true, null, true')->>'error' like '22023%' and pg_temp.js('pr') = 'pr_opened');
select pg_temp.check('9i merged as planned: completed', pg_temp.close_pr('pr', 'true, ''merge-sha'', true')
  = '{"ok": true, "status": "completed", "should_dispatch_grading": true, "should_enqueue_handout_sync": true}' and pg_temp.js('pr') = 'completed|merge-sha', pg_temp.js('pr'));
select pg_temp.check('9j behind the handout, the repository can be synced', pg_temp.meta('pr') = 'merge-sha,handout-1,handout-1,-,0', pg_temp.meta('pr'));
select pg_temp.check('9k the order of the seed is kept, and grading queued', (pg_temp.j('pr')).seed_ordered_at = now() - interval '1 hour' and pg_temp.msgs('pr') = 1);
select pg_temp.check('9l the same event again changes nothing: ' || n, pg_temp.close_pr(n, 'false') = jsonb_build_object('ok', true, 'already_reconciled', true, 'status', st) || extra
  and pg_temp.msgs(n) = (st = 'completed')::integer)
from (values ('pr', 'completed', '{"should_enqueue_handout_sync": true}'::jsonb), ('pr-closed', 'failed', '{}'), ('pr-edited', 'pr_merged_modified', '{}'), ('pr-gone', 'cancelled', '{}')) v(n, st, extra);
select pg_temp.check('9l2 the sync the first answer asked for is queued', pg_temp.svc(format('select public.enqueue_post_seed_handout_sync(%s)', (pg_temp.c('pr')).tgt)) = '"true"');
select pg_temp.check('9l3 and is then no longer asked for', pg_temp.close_pr('pr', 'false')->>'should_enqueue_handout_sync' = 'false');
select pg_temp.check('9m with the current handout no sync is wanted', pg_temp.close_pr('pr-current', 'true, ''merge-sha'', true')->>'should_enqueue_handout_sync' = 'false'
  and pg_temp.meta('pr-current') = 'merge-sha,handout-2,handout-2,handout-2,0', pg_temp.meta('pr-current'));
select pg_temp.check('9n an unknown handout clears what was recorded', pg_temp.close_pr('pr-unknown', 'true, ''merge-sha'', true')->>'should_enqueue_handout_sync' = 'true'
  and pg_temp.meta('pr-unknown') = 'merge-sha,-,-,-,0' and (pg_temp.j('pr-unknown')).seed_ordered_at = now(), pg_temp.meta('pr-unknown'));
select pg_temp.check('9o a seed that wants no grading queues none', pg_temp.close_pr('pr-quiet', 'true, ''merge-sha'', true')->>'should_dispatch_grading' = 'false' and pg_temp.msgs('pr-quiet') = 0);
create temp table fx_lease(k text, repo bigint, token uuid);
insert into fx_lease select k, tgt, pg_temp.token(k) from unnest(array['pr-leased', 'pr-expired']) k, lateral (select pg_temp.mk_case(k, false,
  '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}')) m, lateral (select (pg_temp.c(k)).tgt) t;
insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until)
select repo, token, 'reconcile_seed_pr', clock_timestamp() + case k when 'pr-leased' then interval '1 hour' else interval '-1 minute' end from fx_lease;
select pg_temp.check('9o2 refused without the live lease: ' || label, r.out @> '{"ok": false, "reason": "lease_not_held", "status": "pr_opened"}' and pg_temp.js(n) = 'pr_opened', r.out::text)
from (values ('no token', 'pr-leased', null), ('another token', 'pr-leased', 'other'), ('an expired one', 'pr-expired', 'pr-expired')) v(label, n, tok)
cross join lateral pg_temp.close_pr(n, format('true, ''merge-sha'', true, null, %L', pg_temp.token(tok))) r(out);
select pg_temp.check('9o3 completed with it, or when nobody has one: ' || n, pg_temp.close_pr(n, format('true, ''merge-sha'', true, null, %L', pg_temp.token(tok)))->>'status' = 'completed')
from (values ('pr-leased', 'pr-leased'), ('pr-expired', null)) v(n, tok);
select pg_temp.mk_case('pr-off', false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}');
select pg_temp.flag('false');
select pg_temp.check('9o4 while seeding is off the merge is recorded', pg_temp.close_pr('pr-off', 'true, ''merge-sha'', true')
  = '{"ok": true, "status": "completed", "should_dispatch_grading": false, "should_enqueue_handout_sync": true}' and pg_temp.js('pr-off') = 'completed|merge-sha', pg_temp.js('pr-off'));
select public.seed_repair_sweep();
select pg_temp.check('9o5 and no grading queued', pg_temp.msgs('pr-off') = 0 and pg_temp.d('pr-off') = 'not_requested|0');
select pg_temp.flag('true');
select public.seed_repair_sweep();
select pg_temp.check('9o6 until it is on again', pg_temp.msgs('pr-off') = 1);
-- The branch it was merged into, and a handout sync that came after the merge.
select pg_temp.mk_case(n, false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1", "target_default_branch": "main"}')
from unnest(array['base', 'base-closed', 'base-synced']) n;
update public.repositories set synced_repo_sha = 'later', synced_handout_sha = 'handout-2', verified_handout_sha = 'handout-2', desired_handout_sha = 'handout-2' where id = (pg_temp.c('base-synced')).tgt;
select pg_temp.check('9r not completed by a merge into ' || coalesce(b, 'an unknown branch'), r.out @> '{"ok": false, "reason": "base_branch_mismatch", "status": "pr_opened"}' and pg_temp.js('base') = 'pr_opened'
  and pg_temp.msgs('base') = 0, r.out::text)
from unnest(array['release', null]) b cross join lateral pg_temp.close_pr('base', format('true, ''merge-sha'', true, null, null, %L', b)) r(out);
select pg_temp.check('9s but by one into its own', pg_temp.close_pr('base', 'true, ''merge-sha'', true, null, null, ''main''')->>'status' = 'completed' and pg_temp.meta('base') = 'merge-sha,handout-1,handout-1,-,0', pg_temp.meta('base'));
select pg_temp.check('9t one that was only closed needs no branch', pg_temp.close_pr('base-closed', 'false')->>'status' = 'failed');
select pg_temp.check('9u what a later handout sync recorded stays', pg_temp.close_pr('base-synced', 'true, ''merge-sha'', true, null, null, ''main'', true') @> '{"status": "completed", "should_enqueue_handout_sync": false}'
  and pg_temp.meta('base-synced') = 'later,handout-2,handout-2,handout-2,1' and pg_temp.js('base-synced') = 'completed|merge-sha', pg_temp.meta('base-synced'));
-- The reconciler dies before it queues the sync.
create function pg_temp.syncs(n text) returns bigint language sql as $$
  select count(*) from (select message from pgmq.q_async_calls union all select message from pgmq.q_handout_sync where message->'shadow' is distinct from 'true') q
  where message->>'method' = 'sync_repo_to_handout' and message->>'repo_id' = (pg_temp.c(n)).tgt::text $$;
select pg_temp.check('9v the job remembers the sync it still wants: ' || n, (pg_temp.j(n)).post_seed_handout_sync_pending = pending and pg_temp.syncs(n) = 0)
from (values ('base', true), ('base-synced', false)) v(n, pending);
insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until)
select (pg_temp.c('base')).tgt, pg_temp.token('base'), 'reconcile_seed_pr', clock_timestamp() + interval '1 hour';
select public.seed_repair_sweep();
select pg_temp.check('9w the sweep leaves it to a reconciler that still has the lease', (pg_temp.j('base')).post_seed_handout_sync_pending and pg_temp.syncs('base') = 0);
delete from public.repository_git_leases where repository_id = (pg_temp.c('base')).tgt;
select pg_temp.flag('false');
select public.seed_repair_sweep();
select pg_temp.flag('true');
select pg_temp.check('9x and queues it afterwards, also while seeding is off', not (pg_temp.j('base')).post_seed_handout_sync_pending and pg_temp.syncs('base') = 1
  and pg_temp.meta('base') = 'merge-sha,handout-1,handout-1,handout-2,0', pg_temp.meta('base'));
select public.seed_repair_sweep();
select pg_temp.check('9y once', pg_temp.syncs('base') = 1);
select pg_temp.check('9p the merge commit is what is graded', pg_temp.reserve('pr') @> '{"ok": true, "result_sha": "merge-sha"}');
select pg_temp.set_job('pr-quiet', 'status = ''running''');
select pg_temp.check('9q a job that is not waiting for its pull request', pg_temp.close_pr('pr-quiet', 'true, ''merge-sha'', true')->>'reason' = 'pull_request_not_open');

-- The webhook records the commits of a seed's merge with SEED_MERGE_CREATED_BY (RepoPush.ts). A deadline regrade of the
-- assignment takes the student's own newest push, and not the merge that came after it.
select pg_temp.mk_case(n) from unnest(array['merge-regrade', 'merge-only']) n;
insert into public.repository_check_runs (class_id, repository_id, assignment_group_id, sha, commit_message, created_at, status)
select pg_temp.cls(), (pg_temp.c(v.n)).tgt, (pg_temp.c(v.n)).tgt_group, v.sha, 'work', now() - v.age, jsonb_build_object('created_by', v.created_by)
from (values ('merge-regrade', 'student-sha', interval '30 minutes', 'github push by student'), ('merge-regrade', 'merge-sha', interval '10 minutes', 'manual trigger: group split merge'),
  ('merge-only', 'merge-sha', interval '10 minutes', 'manual trigger: group split merge')) v(n, sha, age, created_by);
select public._deadline_regrade_enumerate((pg_temp.c(n)).a, pg_temp.cls(), now() - interval '1 hour', null, '{}'::bigint[]) from unnest(array['merge-regrade', 'merge-only']) n;
select pg_temp.check('9z a seed merge is no candidate for a deadline regrade: ' || n, x.shas is not distinct from v.expected, x.shas)
from (values ('merge-regrade', 'student-sha'), ('merge-only', null)) v(n, expected)
cross join lateral (select string_agg(sha, ',') from public.deadline_regrade_candidates where repository_id = (pg_temp.c(v.n)).tgt) x(shas);
-- A seed that the worker pushed itself. The webhook has recorded the push before the grading is reserved, which keeps that row.
select pg_temp.mk_case(n) from unnest(array['direct-seed', 'direct-app', 'direct-student']) n;
insert into public.repository_check_runs (class_id, repository_id, assignment_group_id, sha, commit_message, created_at, status)
select pg_temp.cls(), (pg_temp.c(v.n)).tgt, (pg_temp.c(v.n)).tgt_group, v.sha, 'work', now() - v.age, jsonb_build_object('created_by', v.created_by)
from (values ('direct-seed', 'student-sha', interval '30 minutes', 'github push by student'), ('direct-seed', 'result-sha', interval '10 minutes', 'manual trigger: group split'),
  ('direct-app', 'result-sha', interval '10 minutes', 'github push by app[bot]'), ('direct-student', 'result-sha', interval '10 minutes', 'github push by student')) v(n, sha, age, created_by);
select pg_temp.check('9z2 reserving keeps the recorded push: ' || n, pg_temp.reserve(n)->>'ok' = 'true' and (select status->>'created_by' = by from public.repository_check_runs
  where repository_id = (pg_temp.c(n)).tgt and sha = 'result-sha'))
from (values ('direct-seed', 'manual trigger: group split'), ('direct-app', 'github push by app[bot]'), ('direct-student', 'github push by student')) v(n, by);
select public._deadline_regrade_enumerate((pg_temp.c(n)).a, pg_temp.cls(), now() - interval '1 hour', null, '{}'::bigint[]) from unnest(array['direct-seed', 'direct-app', 'direct-student']) n;
select pg_temp.check('9z3 a deadline regrade skips a seed''s own push, but no student''s (nor one recorded as an app''s): ' || n, x.shas is not distinct from v.expected, x.shas)
from (values ('direct-seed', 'student-sha'), ('direct-app', 'result-sha'), ('direct-student', 'result-sha')) v(n, expected)
cross join lateral (select string_agg(sha, ',') from public.deadline_regrade_candidates where repository_id = (pg_temp.c(v.n)).tgt) x(shas);

-- The merge's own push, and the pushes that move the branch off it. 't+n' is n seconds after a fixed time.
create function pg_temp.at(p_seconds numeric) returns timestamptz language sql as $$ select timestamptz '2026-12-01 00:00:00+00' + make_interval(secs => p_seconds::float8) $$;
create function pg_temp.left_sha(n text, p_sha text, p_seconds numeric, p_forced boolean default true) returns void language sql as $$
  select public.record_seed_merge_branch_left((pg_temp.c(n)).tgt, p_sha, pg_temp.at(p_seconds), p_forced) $$;
create function pg_temp.claim_merge(n text, p_sha text, p_seconds numeric) returns text language plpgsql as $$
begin
  perform public.claim_seed_merge_push((pg_temp.c(n)).job, p_sha, pg_temp.at(p_seconds));
  return (select concat_ws('|', coalesce(pr_merge_sha, '-'), coalesce('t' || to_char(extract(epoch from pr_merge_pushed_at - pg_temp.at(0)), 'SG9'), '-'))
    from public.repository_seed_jobs where id = (pg_temp.c(n)).job);
end $$;
-- The recorded commits with their times, sorted.
create function pg_temp.lefts(n text) returns text language sql as $$
  select string_agg(e.key || '=' || extract(epoch from e.value::timestamptz - pg_temp.at(0))::int, ',' order by e.key)
  from public.repository_seed_jobs j, jsonb_each_text(j.pr_merge_left_by_sha) e where j.id = (pg_temp.c(n)).job $$;
select pg_temp.mk_case(n, false, '{"status": "pr_opened", "result_sha": null, "planned_result_sha": "planned", "pr_number": 5}')
  from unnest(array['left', 'left-cap', 'left-status', 'merge-claim', 'merge-claim-left', 'merge-claim-same', 'merge-claim-null', 'merge-claim-other', 'merge-claim-twice', 'merge-claim-failed']) n;

select pg_temp.left_sha('left', 'M', 5), pg_temp.left_sha('left', 'X', -10);
select pg_temp.left_sha('left', 'M', 9);
select pg_temp.check('9aa a later time does not replace the one that a commit has', pg_temp.lefts('left') = 'M=5,X=-10', pg_temp.lefts('left'));
select pg_temp.left_sha('left', 'M', 2);
select pg_temp.check('9aa2 an earlier one does', pg_temp.lefts('left') = 'M=2,X=-10', pg_temp.lefts('left'));
select pg_temp.left_sha('left', 'Y', 3, false);
select pg_temp.check('9ab an ordinary push off a commit that is not the merge is not saved', pg_temp.lefts('left') = 'M=2,X=-10', pg_temp.lefts('left'));
select pg_temp.set_job('left', 'pr_merge_sha = ''Y'', result_sha = ''Z''');
select pg_temp.left_sha('left', 'Y', 3, false), pg_temp.left_sha('left', 'Z', 4, false);
select pg_temp.check('9ac one off the merge or the result is', pg_temp.lefts('left') = 'M=2,X=-10,Y=3,Z=4', pg_temp.lefts('left'));
select pg_temp.check('9ad no other repository''s job is changed', pg_temp.lefts('merge-claim') is null);

select pg_temp.left_sha('left-cap', 'sha-' || to_char(i, 'FM00'), i) from generate_series(1, 21) i;
select pg_temp.check('9ae the 20 latest are kept', (select count(*) = 20 and min(key) = 'sha-02' and max(key) = 'sha-21'
  from jsonb_each((pg_temp.j('left-cap')).pr_merge_left_by_sha)), pg_temp.lefts('left-cap'));
select pg_temp.set_job('left-cap', 'pr_merge_sha = ''sha-02''');
select pg_temp.left_sha('left-cap', 'sha-' || i, i) from generate_series(22, 50) i;
select pg_temp.check('9af and the merge, however old', (select count(*) = 20 and bool_or(key = 'sha-02') and not bool_or(key = 'sha-31') and bool_or(key = 'sha-32')
  from jsonb_each((pg_temp.j('left-cap')).pr_merge_left_by_sha)), pg_temp.lefts('left-cap'));

create temp table left_status as select st, pr, pg_temp.after_set('left-status', format('status = %L, pr_number = %L, pr_merge_left_by_sha = ''{}''', st, pr),
  'pg_temp.left_sha(''left-status'', ''M'', 1)') as done, pg_temp.lefts('left-status') as lefts
  from unnest(array['pending', 'running', 'pr_opened', 'completed', 'pr_merged_modified', 'failed', 'cancelled']) st, unnest(array[5, null]) pr;
select pg_temp.check(format('9ag a force push is saved for a job that can have a merge: %s, %s', st, coalesce('pull request ' || pr, 'no pull request')),
  lefts is not distinct from case when pr is not null or st not in ('failed', 'cancelled') then 'M=1' end, lefts) from left_status;
select pg_temp.set_job('left-status', 'status = ''pr_opened'', pr_number = 5, planned_result_sha = null, pr_merge_left_by_sha = ''{}''');
select pg_temp.left_sha('left-status', 'M', 1);
select pg_temp.check('9ah and not for one without a plan', pg_temp.lefts('left-status') is null, pg_temp.lefts('left-status'));

select pg_temp.check('9ba a claim saves the merge and its time', pg_temp.claim_merge('merge-claim', 'M', -2) = 'M|t-2');
select pg_temp.check('9bb another delivery changes nothing', pg_temp.claim_merge('merge-claim', 'M', -2) = 'M|t-2');
select pg_temp.check('9bc nor does a push back', pg_temp.claim_merge('merge-claim', 'M', 0) = 'M|t-2');
select pg_temp.left_sha('merge-claim-left', 'M', -1);
select pg_temp.check('9bd a push from after the branch left the merge claims nothing', pg_temp.claim_merge('merge-claim-left', 'M', 0) = '-|-');
select pg_temp.check('9be nor does one without a time', pg_temp.claim_merge('merge-claim-left', 'M', null) = '-|-');
select pg_temp.check('9bf the merge''s own push does', pg_temp.claim_merge('merge-claim-left', 'M', -2) = 'M|t-2');
select pg_temp.left_sha('merge-claim-same', 'M', -1);
select pg_temp.check('9bg one from the same second claims nothing', pg_temp.claim_merge('merge-claim-same', 'M', -1) = '-|-');
select pg_temp.check('9bh without a time only the commit is saved', pg_temp.claim_merge('merge-claim-null', 'M', null) = 'M|-');
select pg_temp.check('9bi until a delivery with one comes', pg_temp.claim_merge('merge-claim-null', 'M', -1) = 'M|t-1');
select pg_temp.left_sha('merge-claim-other', 'X', -10), pg_temp.left_sha('merge-claim-other', 'Z', 5);
select pg_temp.check('9bj leaving other commits prevents no claim', pg_temp.claim_merge('merge-claim-other', 'M', 0) = 'M|t+0');
select pg_temp.left_sha('merge-claim-twice', 'M', -1);
select pg_temp.left_sha('merge-claim-twice', 'M', 30);
select pg_temp.check('9bk after a second push off the merge, one back from between the two still claims nothing', pg_temp.claim_merge('merge-claim-twice', 'M', 0) = '-|-' and pg_temp.lefts('merge-claim-twice') = 'M=-1', pg_temp.lefts('merge-claim-twice'));
select pg_temp.check('9bl and the merge''s own push does', pg_temp.claim_merge('merge-claim-twice', 'M', -2) = 'M|t-2');
select pg_temp.set_job('merge-claim-failed', 'status = ''failed''');
select pg_temp.left_sha('merge-claim-failed', 'M', -1);
select pg_temp.check('9bm the same for a failed job with a pull request', pg_temp.claim_merge('merge-claim-failed', 'M', 0) = '-|-' and pg_temp.lefts('merge-claim-failed') = 'M=-1', pg_temp.lefts('merge-claim-failed'));
select pg_temp.check('9bn whose merge is claimed as well', pg_temp.claim_merge('merge-claim-failed', 'M', -2) = 'M|t-2');

-- ---------------------------------------------------------------------------------------------
-- 10. The retries
-- ---------------------------------------------------------------------------------------------
create function pg_temp.retry(n text, p_what text, p_user text) returns text language sql as $$
  select pg_temp.try(format('select public.retry_repository_seed_%s(%s)', p_what, (pg_temp.c(n)).job), p_user) $$;
select pg_temp.mk_case('retry', false, '{"status": "failed", "error": "x", "attempts": 6, "planned_result_sha": "planned", "expected_target_sha": "expected"}');
select pg_temp.mk_case('regrade', false, '{"submission_dispatch_status": "failed", "submission_dispatch_error": "x", "dispatch_generation": 3, "claimed_run_id": 9, "claimed_run_attempt": 1}');
insert into public.role_capabilities (role_id, capability)
select id, 'manage_groups' from public.class_roles where class_id = pg_temp.cls() and default_for = 'grader' on conflict do nothing;
select pg_temp.check('10a (setup) the grader may manage groups', r.out = 'true', r.out)
from pg_temp.try(format('select %s in (select public.user_class_ids_with_capability(''manage_groups''))', pg_temp.cls()), 'grader') r(out);
select pg_temp.check(format('10b %s can''t retry the %s', u, w), pg_temp.retry(n, w, u) like '42501%', pg_temp.retry(n, w, u))
from unnest(array['s3', 'grader', 'outsider', 'service_role']) u, (values ('retry', 'job'), ('regrade', 'dispatch')) v(n, w);
select pg_temp.check('10c a job that does not exist gets the same answer', r1.out = r2.out and r1.out like '42501%', r1.out)
from pg_temp.try('select public.retry_repository_seed_job(0)', 's3') r1(out), pg_temp.retry('retry', 'job', 's3') r2(out);
select pg_temp.flag('false');
select pg_temp.check('10d nobody can while seeding is off: ' || w, pg_temp.retry(n, w, 'instr') like '42501%turned off%') from (values ('retry', 'job'), ('regrade', 'dispatch')) v(n, w);
select pg_temp.flag('true');
select pg_temp.check('10e nothing changed', pg_temp.js('retry') = 'failed|result-sha|x' and pg_temp.d('regrade') = 'failed|3|9.1|x' and pg_temp.msgs('retry') + pg_temp.msgs('regrade') = 0);

select pg_temp.check('10f an instructor retries the copy', pg_temp.retry('retry', 'job', 'instr')::jsonb = jsonb_build_object('ok', true, 'seed_job_id', (pg_temp.c('retry')).job, 'status', 'pending'));
select pg_temp.check('10g it waits for the worker, with its plan', (select status = 'pending' and error is null and attempts = 0 and completed_at is null and planned_result_sha = 'planned'
  and expected_target_sha = 'expected' from pg_temp.j('retry')) and pg_temp.msgs('retry') = 1);
select pg_temp.check('10h a copy that is ' || st || case when ok then ' can' else ' can''t' end || ' be retried', r.out like case when ok then '{"ok": true%' else '55000%' end, r.out)
from (select st, st in ('failed', 'handout_conflict', 'target_diverged') as ok from unnest(array['failed', 'handout_conflict', 'target_diverged', 'completed', 'skipped_unchanged', 'pr_opened',
  'pr_merged_modified', 'cancelled', 'pending', 'running', 'waiting_for_repo', 'waiting_for_target']) st) v
cross join lateral pg_temp.after_set('retry', format('status = %L', st), 'pg_temp.retry(''retry'', ''job'', ''admin'')') r(out);

select pg_temp.mk_case('retry-pr', false, '{"status": "pr_opened", "pr_number": 12, "pr_url": "https://x.test/12", "result_sha": null, "completed_at": null}');
select pg_temp.close_pr('retry-pr', 'false'), pg_temp.retry('retry-pr', 'job', 'instr');
select pg_temp.check('10h2 after its pull request was closed, the copy waits for another', (select status = 'pending' and pr_number is null and pr_url is null and pr_closed_numbers = '{12}' from pg_temp.j('retry-pr')));
select pg_temp.check('10h3 late news of the old one changes nothing', pg_temp.close_pr('retry-pr', 'false')->>'reason' = 'pull_request_mismatch' and pg_temp.js('retry-pr') = 'pending');
select pg_temp.set_job('retry-pr', 'status = ''pr_opened'', pr_number = 13');
select pg_temp.check('10h4 the new one can complete it', pg_temp.close_pr('retry-pr', 'true, ''merge-13'', true', null, 13)->>'status' = 'completed' and pg_temp.js('retry-pr') = 'completed|merge-13', pg_temp.js('retry-pr'));

select pg_temp.check('10i an instructor retries the grading', pg_temp.retry('regrade', 'dispatch', 'instr')::jsonb = jsonb_build_object('ok', true, 'seed_job_id', (pg_temp.c('regrade')).job, 'dispatch_generation', 4));
select pg_temp.check('10j which shuts out the old run', pg_temp.d('regrade') = 'not_requested|4' and (pg_temp.j('regrade')).trigger_submission and (pg_temp.j('regrade')).status = 'completed'
  and pg_temp.msgs('regrade') = 1 and pg_temp.claim('regrade', 3, 9)->>'reason' = 'stale_generation', pg_temp.d('regrade'));
select pg_temp.check('10k and the worker reserves the next', pg_temp.reserve('regrade') @> '{"ok": true, "dispatch_generation": 5}');
select pg_temp.check('10l grading that is ' || st || case when ok then ' can' else ' can''t' end || ' be retried', r.out like case when ok then '{"ok": true%' else '55000%' end, r.out)
from (select st, st in ('failed', 'dispatch_uncertain') as ok from unnest(array['failed', 'dispatch_uncertain', 'not_requested', 'reserved', 'dispatched', 'ingesting', 'completed']) st) v
cross join lateral pg_temp.after_set('regrade', format('submission_dispatch_status = %L, reserved_at = now(), dispatched_at = null', st), 'pg_temp.retry(''regrade'', ''dispatch'', ''admin'')') r(out);
select pg_temp.check('10m after 15 minutes also when ' || st, r.out like '{"ok": true%', r.out) from unnest(array['reserved', 'dispatched', 'ingesting']) st
cross join lateral pg_temp.after_set('regrade', format('submission_dispatch_status = %L, reserved_at = now() - interval ''16 minutes''', st), 'pg_temp.retry(''regrade'', ''dispatch'', ''instr'')') r(out);
select pg_temp.set_job('regrade', 'submission_dispatch_status = ''failed'', status = ''pr_merged_modified''');
select pg_temp.check('10n not for a merge with other content', pg_temp.retry('regrade', 'dispatch', 'instr') like '55000%');
select pg_temp.mk_case('regrade-live');
select pg_temp.ingest('regrade-live'), pg_temp.age('regrade-live');
select pg_temp.check('10o nor while its submission is being written', pg_temp.retry('regrade-live', 'dispatch', 'instr') like '55000%');
-- The worker stopped waiting for a request that is still at work, which leaves its claim under any of these.
select pg_temp.check('10o2 nor while a request has a fresh claim: ' || st, r.out like '55000%its status is ' || st || '%', r.out) from unnest(array['dispatch_uncertain', 'reserved', 'dispatched', 'ingesting']) st
cross join lateral pg_temp.after_set('regrade', format('status = ''completed'', submission_dispatch_status = %L, reserved_at = now() - interval ''16 minutes'', dispatched_at = null, push_direct_claim_token = gen_random_uuid(),
  push_direct_claimed_at = clock_timestamp() - interval ''9 minutes''', st), 'pg_temp.retry(''regrade'', ''dispatch'', ''instr'')') r(out);
select pg_temp.check('10o3 but once the claim has expired: ' || st, r.out like '{"ok": true%', r.out) from unnest(array['dispatch_uncertain', 'reserved', 'dispatched', 'ingesting']) st
cross join lateral pg_temp.after_set('regrade', format('submission_dispatch_status = %L, reserved_at = now() - interval ''16 minutes'', dispatched_at = null, push_direct_claim_token = gen_random_uuid(),
  push_direct_claimed_at = now() - interval ''11 minutes''', st), 'pg_temp.retry(''regrade'', ''dispatch'', ''instr'')') r(out);
select pg_temp.check('10o4 which takes the claim away', (pg_temp.j('regrade')).push_direct_claim_token is null);
select pg_temp.set_job('regrade-live', 'submission_dispatch_status = ''dispatch_uncertain''');
select pg_temp.check('10o5 nor while a run has a live lease, though the dispatch is uncertain', pg_temp.retry('regrade-live', 'dispatch', 'instr') like '55000%its status is dispatch_uncertain%');
select pg_temp.expire('regrade-live');
select pg_temp.check('10o6 but once the lease has expired', pg_temp.retry('regrade-live', 'dispatch', 'instr') like '{"ok": true%');

select pg_temp.set_job('retry', 'status = ''failed'''), pg_temp.set_job('regrade', 'status = ''completed''');
select pg_temp.leave('retry', 's4'), pg_temp.leave('regrade', 's4');
select pg_temp.check('10p not for changed recipients: ' || w, r.out like '55000%[recipients_changed]', r.out)
from (values ('retry', 'job'), ('regrade', 'dispatch')) v(n, w) cross join lateral pg_temp.retry(n, w, 'instr') r(out);
update public.assignment_group_transitions set target_group_ids = array[c.tgt_group] from c where c.a = assignment_id and c.name in ('retry', 'regrade');
select pg_temp.leave('retry', 's3'), pg_temp.leave('regrade', 's3');
select public.dissolve_or_archive_empty_assignment_group((pg_temp.c(n)).tgt_group, 'split', pg_temp.privs('s3', 's4')) from unnest(array['retry', 'regrade']) n;
select pg_temp.check('10q nor for an archived group: ' || w, r.out like '55000%archived%', r.out)
from (values ('retry', 'job'), ('regrade', 'dispatch')) v(n, w) cross join lateral pg_temp.retry(n, w, 'instr') r(out);

-- ---------------------------------------------------------------------------------------------
-- 11. The sweep
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_case(n) from unnest(array['sw-reserved', 'sw-dispatched', 'sw-ingesting', 'sw-live', 'sw-fresh', 'sw-done', 'sw-off']) n;
select pg_temp.reserve(name) from c where name in ('sw-reserved', 'sw-dispatched', 'sw-fresh', 'sw-done');
select pg_temp.ingest(n) from unnest(array['sw-ingesting', 'sw-live']) n;
select pg_temp.mark('sw-dispatched', 1), pg_temp.set_job('sw-done', 'submission_dispatch_status = ''completed''');
select pg_temp.age(name) from c where name like 'sw-%' and name <> 'sw-fresh';
select pg_temp.expire('sw-ingesting');
select pg_temp.mk_case('sw-lost'), pg_temp.mk_case('sw-stuck');
select pg_temp.reserve('sw-stuck'), pg_temp.age('sw-stuck');
select pg_temp.set_job('sw-reserved', 'reserved_at = now()');
select pg_temp.flag('false');
select public.seed_repair_sweep();
select pg_temp.check('11a while seeding is off it still gives up on abandoned runs', pg_temp.d('sw-stuck') = 'dispatch_uncertain|2|Grading dispatch timed out before completion; ready for instructor retry', pg_temp.d('sw-stuck'));
select pg_temp.check('11a2 but queues no work', pg_temp.msgs('sw-lost') = 0);
select pg_temp.flag('true');
select pg_temp.age('sw-reserved');
create temp table fx_sweep as select public.seed_repair_sweep() as woken;
select pg_temp.check('11a3 which it does once seeding is on', pg_temp.msgs('sw-lost') = 1);
select pg_temp.check('11b an abandoned run becomes uncertain, and its generation is shut out: ' || n,
  pg_temp.d(n) = st || '|Grading dispatch timed out before completion; ready for instructor retry', pg_temp.d(n))
from (values ('sw-reserved', 'dispatch_uncertain|2'), ('sw-dispatched', 'dispatch_uncertain|2'), ('sw-ingesting', 'dispatch_uncertain|2')) v(n, st);
select pg_temp.check('11c left alone: ' || n, pg_temp.d(n) = st, pg_temp.d(n)) from (values ('sw-live', 'ingesting|1|100.1'), ('sw-fresh', 'reserved|1'), ('sw-done', 'completed|1')) v(n, st);
select pg_temp.check('11d it still returns how many jobs it woke', (select woken = 0 from fx_sweep));
select pg_temp.check('11e an instructor can then retry', pg_temp.retry('sw-reserved', 'dispatch', 'instr') like '{"ok": true%');

-- ---------------------------------------------------------------------------------------------
-- 12. Reviews of a student who joins a group
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_case('join', true);
with r as (
  insert into public.rubrics (class_id, assignment_id, name, review_round)
  select pg_temp.cls(), (pg_temp.c('join')).a, 'join rubric', 'grading-review'
  where (select grading_rubric_id is null from public.assignments where id = (pg_temp.c('join')).a) returning id
) update public.assignments a set grading_rubric_id = r.id from r where a.id = (pg_temp.c('join')).a;
insert into s select 'join-old', pg_temp.mk_sub('join', 'old-sha', '3 hours');
insert into s select 'join-new', pg_temp.mk_sub('join', 'new-sha', '2 hours');
set constraints all immediate;
set constraints all deferred;
insert into public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date, completed_at, completed_by)
select s.class_id, s.assignment_id, s.id, s.grading_review_id, a.grading_rubric_id, pg_temp.priv('grader'), now(), now(), pg_temp.priv('grader')
from public.submissions s join public.assignments a on a.id = s.assignment_id where s.id = pg_temp.s('join-new');
create temp table fx_review as select * from public.review_assignments where assignment_id = (pg_temp.c('join')).a;
select pg_temp.check('12a the student joins a group', pg_temp.try(format('select public.instructor_move_student_between_groups(%s, %s, %L, null, %s)->>''new_group_id''',
  pg_temp.cls(), (pg_temp.c('join')).a, pg_temp.priv('s3'), (pg_temp.c('join')).src_group), 'instr') = (pg_temp.c('join')).src_group::text);
set constraints all immediate;
set constraints all deferred;
select pg_temp.check('12b which deactivates their own submission', pg_temp.live(pg_temp.s('join-new')) = 'f,f,f,f' and pg_temp.live(pg_temp.s('join-old')) = 'f,f,f,f');
select pg_temp.check('12c the finished review stays there, finished', (select count(*) = 1 and bool_and(r.submission_id = pg_temp.s('join-new') and r.completed_at = f.completed_at
  and r.completed_by = f.completed_by and r.submission_review_id = f.submission_review_id) from fx_review f join public.review_assignments r on r.id = f.id));

-- ---------------------------------------------------------------------------------------------
-- 13. Delete paths
-- ---------------------------------------------------------------------------------------------
-- A finished job and its submission reference each other.
select pg_temp.mk_case(n) from unnest(array['del', 'del-source', 'rej']) n;
select pg_temp.ingest(n) from unnest(array['del', 'del-source', 'rej']) n;
select pg_temp.complete(n, n, 1, 100) from unnest(array['del', 'del-source']) n;
select pg_temp.check('13a (setup) the job and its submission reference each other: ' || n,
  (pg_temp.j(n)).resulting_submission_id = pg_temp.s(n) and (pg_temp.sub(pg_temp.s(n))).seed_job_id = (pg_temp.c(n)).job) from unnest(array['del', 'del-source']) n;
-- Everything else that references the source repository goes first.
select pg_temp.set_job('del-source', 'source_submission_id = null');
update public.submissions set repository_id = null where id = (pg_temp.c('del-source')).src_sub;
select pg_temp.check('13b delete_repository_rows deletes the source repository', pg_temp.svc(format('select public.delete_repository_rows(array[%s]::bigint[])', (pg_temp.c('del-source')).src)) = '"1"');
select pg_temp.check('13c the job is gone, and its submission stays without a link', not exists (select 1 from public.repository_seed_jobs where id = (pg_temp.c('del-source')).job)
  and (select is_active and seed_job_id is null from pg_temp.sub(pg_temp.s('del-source'))));
create function pg_temp.delete_case(n text) returns jsonb language sql as $$
  select pg_temp.svc(format('select public.delete_assignment_with_all_data(%s, %s)->>''success''', (pg_temp.c(n)).a, pg_temp.cls())) $$;
select pg_temp.check('13d delete_assignment_with_all_data deletes both', r.out = '"true"', r.out::text) from pg_temp.delete_case('del') r(out);
select pg_temp.check('13e nothing is left', not exists (select 1 from public.repository_seed_jobs where id = (pg_temp.c('del')).job) and not exists (select 1 from public.submissions where assignment_id = (pg_temp.c('del')).a)
  and not exists (select 1 from public.assignments where id = (pg_temp.c('del')).a));

create function pg_temp.reject(n text, p_token text) returns jsonb language sql as $$
  select pg_temp.svc(format('select public.delete_rejected_submission_with_lease(%s, %L)', pg_temp.s(n), pg_temp.token(p_token))) $$;
select pg_temp.check('13f a rejected submission needs its lease', pg_temp.reject('rej', 'other')->>'error' like '55P03%');
select pg_temp.set_job('rej', format('resulting_submission_id = %s', pg_temp.s('rej')));
select pg_temp.check('13g with it, it is deleted', pg_temp.reject('rej', 'rej') = '"true"');
select pg_temp.check('13h the job no longer names it, and its run may try again', pg_temp.sub(pg_temp.s('rej')) is null and (pg_temp.j('rej')).resulting_submission_id is null
  and pg_temp.d('rej') = 'ingesting|1|100.1' and pg_temp.claim('rej', 1, 100)->>'ok' = 'true' and pg_temp.create_run('rej', 100, 'rej-again') is null, pg_temp.d('rej'));
select pg_temp.check('13i a job that is grading keeps its assignment', pg_temp.delete_case('rej')->>'error' like '55006%');
select pg_temp.complete('rej', 'rej-again', 1, 100);
select pg_temp.check('13j until it is done', pg_temp.delete_case('rej') = '"true"');

-- cleanup_individual_repositories_for_assignment, which deletes its jobs through delete_repository_rows.
select pg_temp.mk_case('indiv', true);
select pg_temp.ingest('indiv'), pg_temp.complete('indiv', 'indiv', 1, 100);
select pg_temp.check('13k cleanup_individual_repositories deletes the student''s repository, submission and job', pg_temp.try(format(
  'select public.cleanup_individual_repositories_for_assignment(%s, %s)->''summary''->>''submissions_deleted''', pg_temp.cls(), (pg_temp.c('indiv')).a), 'instr') = '1');
select pg_temp.check('13l nothing is left of them', pg_temp.sub(pg_temp.s('indiv')) is null and not exists (select 1 from public.repository_seed_jobs where id = (pg_temp.c('indiv')).job));
select pg_temp.mk_case('del-off');
select pg_temp.reserve('del-off'), pg_temp.age('del-off');
select pg_temp.flag('false');
select pg_temp.check('13m an abandoned run keeps its assignment', pg_temp.delete_case('del-off')->>'error' like '55006%');
select public.seed_repair_sweep();
select pg_temp.check('13n until the sweep gives up on it, also while seeding is off', pg_temp.delete_case('del-off') = '"true"');
select pg_temp.flag('true');

-- ---------------------------------------------------------------------------------------------
-- 14. Required files are missing
-- ---------------------------------------------------------------------------------------------
create function pg_temp.missing(p_name text, p_token text default null) returns text language sql as $$
  select pg_temp.try(format('select public.record_missing_required_files_rejection(%s, %L, ''Missing Main.java'')', pg_temp.s(p_name), pg_temp.token(coalesce(p_token, p_name))), 'service_role') $$;
select pg_temp.mk_case(n) from unnest(array['miss', 'miss-stale']) n;
insert into s select 'miss-old', pg_temp.mk_sub('miss', 'old-sha', '3 hours');
select pg_temp.ingest(n) from unnest(array['miss', 'miss-stale']) n;
select pg_temp.check('14a it needs the lease', pg_temp.missing('miss', 'other') like '55P03%' and pg_temp.d('miss') = 'ingesting|1|100.1');
select pg_temp.missing('miss');
select pg_temp.check('14b the dispatch fails with the error', pg_temp.d('miss') = 'failed|1|100.1|Missing Main.java' and (pg_temp.j('miss')).resulting_submission_id is null, pg_temp.d('miss'));
select pg_temp.check('14c the submission is kept with it, and replaces nothing', pg_temp.live(pg_temp.s('miss')) = 'f,f,f,f' and pg_temp.live(pg_temp.s('miss-old')) = 't,f,f,f'
  and (select count(*) = 1 and bool_and(errors->>'error' = 'Missing Main.java') from public.grader_results where submission_id = pg_temp.s('miss')));
select pg_temp.check('14d the same run can''t claim it again, and an instructor can retry', pg_temp.claim('miss', 1, 100)->>'reason' = 'not_dispatched' and pg_temp.retry('miss', 'dispatch', 'instr') like '{"ok": true%');
select pg_temp.age('miss-stale'), pg_temp.expire('miss-stale');
select pg_temp.again('miss-stale'), pg_temp.claim('miss-stale', 2, 200);
select pg_temp.check('14e a run of an older generation changes nothing', pg_temp.missing('miss-stale') like '55P03%' and pg_temp.d('miss-stale') = 'ingesting|2|200.1'
  and not exists (select 1 from public.grader_results where submission_id = pg_temp.s('miss-stale')), pg_temp.d('miss-stale'));

-- ---------------------------------------------------------------------------------------------
-- 15. Review follow-ups: High #2 (deadline regrade vs delayed seed), High #3 (rejected/abandoned push),
--     High #6 (close -> reopen -> merge seed PR), Medium #11 (giveUp dead-letter grading dispatch)
-- ---------------------------------------------------------------------------------------------
-- High #2: A regrade preview created BEFORE the seed order is promoted by an instructor via apply_deadline_regrade
-- while the seed is pending (ordering 1) or before the seed inserts its row (ordering 2). Delayed seed must NOT override it.
select pg_temp.mk_case(n) from unnest(array['rg-ord1', 'rg-ord2']) n;
create temp table fx_rg(name text, staged_id bigint, cand_id bigint);
do $$
declare
  v_n text;
  v_c record;
  v_staged bigint;
  v_batch bigint;
  v_cand bigint;
begin
  foreach v_n in array array['rg-ord1', 'rg-ord2'] loop
    select * into v_c from c where name = v_n;
    -- Staged preview created 2 hours ago (BEFORE seed_ordered_at = now() - 1 hour).
    insert into public.submissions (class_id, assignment_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt, is_active, is_staged, is_not_graded, created_at)
    values (pg_temp.cls(), v_c.a, v_c.tgt_group, v_c.tgt, 'test-org-cont/' || v_n || '-target', 'regrade-sha-' || v_n, 1, 1, false, true, false, now() - interval '2 hours')
    returning id into v_staged;
    insert into public.grader_results (class_id, submission_id, score, max_score, lint_passed, lint_output, lint_output_format)
    values (pg_temp.cls(), v_staged, 88, 100, true, '', 'text');
    insert into public.deadline_regrade_batches (class_id, assignment_id, created_by, old_due_date, new_due_date, status)
    values (pg_temp.cls(), v_c.a, pg_temp.priv('instr'), now() - interval '2 days', now() + interval '7 days', 'open')
    returning id into v_batch;
    insert into public.deadline_regrade_candidates (batch_id, class_id, assignment_id, assignment_group_id, repository_id, repository, sha, commit_date, pushed_at, staged_submission_id, staged_status, staged_score, decision)
    values (v_batch, pg_temp.cls(), v_c.a, v_c.tgt_group, v_c.tgt, 'test-org-cont/' || v_n || '-target', 'regrade-sha-' || v_n, now() - interval '2 hours', now() - interval '2 hours', v_staged, 'graded', 88, 'pending')
    returning id into v_cand;
    insert into fx_rg values (v_n, v_staged, v_cand);
  end loop;
end $$;
-- Ordering 1: seed submission row is already pending when instructor promotes the regrade preview.
select pg_temp.ingest('rg-ord1');
create temp table fx_rg_out(name text, res text);
insert into fx_rg_out
select 'rg-ord1',
  pg_temp.try(format(
    'select public.apply_deadline_regrade(%s, %s, %s, %s, %s, true, %s)->>''status''',
    rg.cand_id,
    coalesce(st.submission_id::text, 'null'),
    coalesce(st.score::text, 'null'),
    rg.staged_id,
    coalesce(public._deadline_regrade_submission_score(rg.staged_id)::text, 'null'),
    coalesce(quote_literal(st.state_token), 'null')
  ), 'instr')
from fx_rg rg
join c on c.name = rg.name
left join lateral public._deadline_regrade_active_state(c.a, null, c.tgt_group) st on true
where rg.name = 'rg-ord1';
select pg_temp.check('15a High #2 ordering 1: apply_deadline_regrade promotes preview',
  (select res = 'applied' from fx_rg_out where name = 'rg-ord1'), (select res from fx_rg_out where name = 'rg-ord1'));
select pg_temp.complete('rg-ord1', 'rg-ord1', 1, 100);
select pg_temp.check('15b High #2 ordering 1: delayed pending seed does NOT override instructor-approved regrade',
  (select is_active from public.submissions where id = (select staged_id from fx_rg where name = 'rg-ord1'))
  and not (select is_active from public.submissions where id = pg_temp.s('rg-ord1')),
  (select concat_ws('|', (select is_active from public.submissions where id = (select staged_id from fx_rg where name = 'rg-ord1')),
                         (select is_active from public.submissions where id = pg_temp.s('rg-ord1')), pg_temp.d('rg-ord1'))));
-- Ordering 2: seed grading run has NOT inserted its submission row yet when instructor promotes the regrade preview.
insert into fx_rg_out
select 'rg-ord2',
  pg_temp.try(format(
    'select public.apply_deadline_regrade(%s, %s, %s, %s, %s, true, %s)->>''status''',
    rg.cand_id,
    coalesce(st.submission_id::text, 'null'),
    coalesce(st.score::text, 'null'),
    rg.staged_id,
    coalesce(public._deadline_regrade_submission_score(rg.staged_id)::text, 'null'),
    coalesce(quote_literal(st.state_token), 'null')
  ), 'instr')
from fx_rg rg
join c on c.name = rg.name
left join lateral public._deadline_regrade_active_state(c.a, null, c.tgt_group) st on true
where rg.name = 'rg-ord2';
select pg_temp.check('15c High #2 ordering 2: apply_deadline_regrade promotes preview before seed inserts',
  (select res = 'applied' from fx_rg_out where name = 'rg-ord2'), (select res from fx_rg_out where name = 'rg-ord2'));
select pg_temp.ingest('rg-ord2');
select pg_temp.complete('rg-ord2', 'rg-ord2', 1, 100);
select pg_temp.check('15d High #2 ordering 2: later-inserted seed does NOT override instructor-approved regrade',
  (select is_active from public.submissions where id = (select staged_id from fx_rg where name = 'rg-ord2'))
  and not (select is_active from public.submissions where id = pg_temp.s('rg-ord2')),
  (select concat_ws('|', (select is_active from public.submissions where id = (select staged_id from fx_rg where name = 'rg-ord2')),
                         (select is_active from public.submissions where id = pg_temp.s('rg-ord2')), pg_temp.d('rg-ord2'))));

-- High #3: Seed yields to a newer pending push; that push is then rejected (case A) or abandoned (case B).
-- The seed submission must be re-evaluated and activated so the split group is not left with zero active submissions.
select pg_temp.mk_case(n) from unnest(array['rej-push', 'abn-push']) n;
-- Case A: rejected newer pending push via delete_rejected_submission_with_lease.
select pg_temp.ingest('rej-push');
insert into s select 'rej-push-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-rej'', 200, 1, %L, null, %s)',
  (pg_temp.c('rej-push')).a, pg_temp.cls(), 'test-org-cont/rej-push-target', (pg_temp.c('rej-push')).tgt, pg_temp.token('rej-push-newer'), (pg_temp.c('rej-push')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.complete('rej-push', 'rej-push', 1, 100);
select pg_temp.check('15e High #3 setup: seed yielded to newer pending push',
  not (select is_active from public.submissions where id = pg_temp.s('rej-push'))
  and not (select is_active from public.submissions where id = pg_temp.s('rej-push-newer')));
select pg_temp.svc(format('select public.delete_rejected_submission_with_lease(%s, %L)', pg_temp.s('rej-push-newer'), pg_temp.token('rej-push-newer')));
select pg_temp.check('15f High #3 case A: rejecting the blocking pending push activates the yielded seed',
  (select is_active from public.submissions where id = pg_temp.s('rej-push'))
  and (pg_temp.j('rej-push')).submission_dispatch_status = 'completed'
  and (pg_temp.j('rej-push')).submission_dispatch_error is null,
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('rej-push')), pg_temp.d('rej-push')));

-- Case B: blocking pending push is abandoned (lease expired > 15m ago) and seed_repair_sweep re-evaluates.
select pg_temp.ingest('abn-push');
insert into s select 'abn-push-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-abn'', 201, 1, %L, null, %s)',
  (pg_temp.c('abn-push')).a, pg_temp.cls(), 'test-org-cont/abn-push-target', (pg_temp.c('abn-push')).tgt, pg_temp.token('abn-push-newer'), (pg_temp.c('abn-push')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.complete('abn-push', 'abn-push', 1, 100);
update public.submission_ingestion_leases set leased_at = now() - interval '20 minutes' where submission_id = pg_temp.s('abn-push-newer');
update public.submissions set created_at = now() - interval '20 minutes', ingestion_leased_at = now() - interval '20 minutes' where id = pg_temp.s('abn-push-newer');
select public.seed_repair_sweep();
select pg_temp.check('15g High #3 case B: repair sweep activates the yielded seed when blocking push lease is abandoned',
  (select is_active from public.submissions where id = pg_temp.s('abn-push'))
  and (pg_temp.j('abn-push')).submission_dispatch_status = 'completed'
  and (pg_temp.j('abn-push')).submission_dispatch_error is null,
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('abn-push')), pg_temp.d('abn-push')));

-- High #6: Close -> reopen -> merge of a seed PR resumes grading automatically, is idempotent, and rejects superseded jobs.
select pg_temp.mk_case(n, false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}')
from unnest(array['pr-reopen', 'pr-reopen-sup']) n;
select pg_temp.close_pr('pr-reopen', 'false');
select pg_temp.check('15h High #6: unmerged-closed PR is surfaced by open-PR reconciliation sweep',
  exists (select 1 from public.list_open_seed_pull_requests_for_reconciliation(0) l where l.seed_job_id = (pg_temp.c('pr-reopen')).job));
select pg_temp.check('15i High #6: reopened and merged PR transitions failed -> completed and queues grading once',
  pg_temp.close_pr('pr-reopen', 'true, ''reopen-merge-sha'', true')
    = '{"ok": true, "status": "completed", "should_dispatch_grading": true, "should_enqueue_handout_sync": true}'
  and pg_temp.js('pr-reopen') = 'completed|reopen-merge-sha'
  and pg_temp.msgs('pr-reopen') = 1,
  pg_temp.js('pr-reopen') || ' msgs=' || pg_temp.msgs('pr-reopen'));
select pg_temp.check('15j High #6: redelivered merge is idempotent and queues no second grading job',
  pg_temp.close_pr('pr-reopen', 'true, ''reopen-merge-sha'', true')->>'already_reconciled' = 'true'
  and pg_temp.msgs('pr-reopen') = 1);
-- Superseded unmerged-closed PR must NOT resume grading after a newer seed job was ordered for the same target repo.
select pg_temp.close_pr('pr-reopen-sup', 'false');
insert into public.repository_seed_jobs (class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id, approved_recipient_profile_ids, mode, status, seed_ordered_at)
select class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id, approved_recipient_profile_ids, mode, 'pending', now()
from public.repository_seed_jobs where id = (pg_temp.c('pr-reopen-sup')).job;
select pg_temp.check('15k High #6: superseded unmerged-closed PR refuses to resume grading on later merge',
  pg_temp.close_pr('pr-reopen-sup', 'true, ''late-merge-sha'', true') @> '{"already_reconciled": true, "status": "failed", "reason": "superseded_by_newer_seed"}'
  and pg_temp.js('pr-reopen-sup') like 'failed|%'
  and pg_temp.msgs('pr-reopen-sup') = 0,
  pg_temp.close_pr('pr-reopen-sup', 'true, ''late-merge-sha'', true')::text);

-- Medium #11: Dead-lettering a completed copy before grading reservation records failed grading dispatch so repair sweep stops looping.
select pg_temp.mk_case('dlq-grade');
create temp table fx_dlq_msg as
  select (select msg_id from pgmq.q_repository_seed where message->>'seed_job_id' = (pg_temp.c('dlq-grade')).job::text limit 1) as msg_id;
-- If no message queued yet, enqueue one and read it once so read_ct = 1.
do $$
declare
  v_mid bigint;
begin
  perform public._enqueue_repository_seed_job((pg_temp.c('dlq-grade')).job);
  select msg_id into v_mid from pgmq_public.seed_worker_read(60, 100)
  where message->>'seed_job_id' = (pg_temp.c('dlq-grade')).job::text
  order by msg_id desc limit 1;
  update fx_dlq_msg set msg_id = v_mid;
end $$;
select pgmq_public.seed_worker_dead_letter(
  (select msg_id from fx_dlq_msg),
  1,
  jsonb_build_object('seed_job_id', (pg_temp.c('dlq-grade')).job),
  'Grading worker exhausted retries before dispatch reservation'
);
select pg_temp.check('15l Medium #11: dead-lettering completed copy records failed grading dispatch',
  (pg_temp.j('dlq-grade')).status = 'completed'
  and (pg_temp.j('dlq-grade')).submission_dispatch_status = 'failed'
  and (pg_temp.j('dlq-grade')).submission_dispatch_error like '%exhausted retries%',
  pg_temp.d('dlq-grade'));
select public.seed_repair_sweep();
select pg_temp.check('15m Medium #11: repair sweep does NOT requeue dead-lettered grading job',
  pg_temp.msgs('dlq-grade') = 0,
  'msgs=' || pg_temp.msgs('dlq-grade') || ' ' || pg_temp.d('dlq-grade'));

-- High #2 (re-review): repair sweep activating a yielded seed as fallback must NOT permanently suppress
-- a newer pending push that later reclaims/heartbeats and completes, while still honoring any later manual choice.
select pg_temp.mk_case(n) from unnest(array['rec-sw-first', 'rec-rc-first', 'rec-late-hb', 'rec-manual']) n;

-- 15g2: sweep runs BEFORE reclaim + complete -> recovered newer push replaces fallback seed.
select pg_temp.ingest('rec-sw-first');
insert into s select 'rec-sw-first-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-sw'', 210, 1, %L, null, %s)',
  (pg_temp.c('rec-sw-first')).a, pg_temp.cls(), 'test-org-cont/rec-sw-first-target', (pg_temp.c('rec-sw-first')).tgt, pg_temp.token('rec-sw-first-newer'), (pg_temp.c('rec-sw-first')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.complete('rec-sw-first', 'rec-sw-first', 1, 100);
update public.submission_ingestion_leases set leased_at = now() - interval '3 minutes' where submission_id = pg_temp.s('rec-sw-first-newer');
update public.submissions set ingestion_leased_at = now() - interval '3 minutes' where id = pg_temp.s('rec-sw-first-newer');
select public.seed_repair_sweep();
select pg_temp.svc(format('select public.claim_submission_ingestion_lease(%s, %L, 120)', pg_temp.s('rec-sw-first-newer'), pg_temp.token('rec-sw-first-reclaim')));
select pg_temp.check('15g2a Medium (readiness): reclaimed replacement push is listed and blocks fallback seed assignment',
  pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-sw-first')).a, pg_temp.s('rec-sw-first-newer')), 'instr') = 'true'
  and public._submission_review_unready_reason(pg_temp.s('rec-sw-first')) = 'replacement_syncing',
  concat_ws('|', pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-sw-first')).a, pg_temp.s('rec-sw-first-newer')), 'instr'),
                 coalesce(public._submission_review_unready_reason(pg_temp.s('rec-sw-first')), '<null>')));
select pg_temp.svc(format('select public.complete_submission_ingestion_lease(%s, %L, true)', pg_temp.s('rec-sw-first-newer'), pg_temp.token('rec-sw-first-reclaim')));
select pg_temp.check('15g2 High #2: sweep-before-reclaim still lets recovered newer push replace fallback seed',
  (select is_active from public.submissions where id = pg_temp.s('rec-sw-first-newer'))
  and not (select is_active from public.submissions where id = pg_temp.s('rec-sw-first')),
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('rec-sw-first-newer')),
                 (select is_active from public.submissions where id = pg_temp.s('rec-sw-first'))));

-- 15g3: reclaim + complete BEFORE sweep -> newer push activates and sweep leaves it active.
select pg_temp.ingest('rec-rc-first');
insert into s select 'rec-rc-first-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-rc'', 211, 1, %L, null, %s)',
  (pg_temp.c('rec-rc-first')).a, pg_temp.cls(), 'test-org-cont/rec-rc-first-target', (pg_temp.c('rec-rc-first')).tgt, pg_temp.token('rec-rc-first-newer'), (pg_temp.c('rec-rc-first')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.complete('rec-rc-first', 'rec-rc-first', 1, 100);
update public.submission_ingestion_leases set leased_at = now() - interval '3 minutes' where submission_id = pg_temp.s('rec-rc-first-newer');
update public.submissions set ingestion_leased_at = now() - interval '3 minutes' where id = pg_temp.s('rec-rc-first-newer');
select pg_temp.svc(format('select public.claim_submission_ingestion_lease(%s, %L, 120)', pg_temp.s('rec-rc-first-newer'), pg_temp.token('rec-rc-first-reclaim')));
select pg_temp.svc(format('select public.complete_submission_ingestion_lease(%s, %L, true)', pg_temp.s('rec-rc-first-newer'), pg_temp.token('rec-rc-first-reclaim')));
select public.seed_repair_sweep();
select pg_temp.check('15g3 High #2: reclaim-before-sweep activates newer push and sweep leaves it active',
  (select is_active from public.submissions where id = pg_temp.s('rec-rc-first-newer'))
  and not (select is_active from public.submissions where id = pg_temp.s('rec-rc-first'))
  and (pg_temp.j('rec-rc-first')).yielded_to_pending_submission_id is null,
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('rec-rc-first-newer')),
                 (select is_active from public.submissions where id = pg_temp.s('rec-rc-first'))));

-- 15g4: late heartbeat + completion with original token AFTER sweep -> recovered newer push replaces fallback seed.
select pg_temp.ingest('rec-late-hb');
insert into s select 'rec-late-hb-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-hb'', 212, 1, %L, null, %s)',
  (pg_temp.c('rec-late-hb')).a, pg_temp.cls(), 'test-org-cont/rec-late-hb-target', (pg_temp.c('rec-late-hb')).tgt, pg_temp.token('rec-late-hb-newer'), (pg_temp.c('rec-late-hb')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.complete('rec-late-hb', 'rec-late-hb', 1, 100);
update public.submission_ingestion_leases set leased_at = now() - interval '3 minutes' where submission_id = pg_temp.s('rec-late-hb-newer');
update public.submissions set ingestion_leased_at = now() - interval '3 minutes' where id = pg_temp.s('rec-late-hb-newer');
select public.seed_repair_sweep();
select pg_temp.svc(format('select public.renew_submission_ingestion_lease(%s, %L)', pg_temp.s('rec-late-hb-newer'), pg_temp.token('rec-late-hb-newer')));
select pg_temp.check('15g4a Medium (readiness): renewed replacement push is listed and blocks fallback seed assignment',
  pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-late-hb')).a, pg_temp.s('rec-late-hb-newer')), 'instr') = 'true'
  and public._submission_review_unready_reason(pg_temp.s('rec-late-hb')) = 'replacement_syncing',
  concat_ws('|', pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-late-hb')).a, pg_temp.s('rec-late-hb-newer')), 'instr'),
                 coalesce(public._submission_review_unready_reason(pg_temp.s('rec-late-hb')), '<null>')));
select pg_temp.svc(format('select public.complete_submission_ingestion_lease(%s, %L, true)', pg_temp.s('rec-late-hb-newer'), pg_temp.token('rec-late-hb-newer')));
select pg_temp.check('15g4 High #2: late heartbeat + original-token completion after sweep still replaces fallback seed',
  (select is_active from public.submissions where id = pg_temp.s('rec-late-hb-newer'))
  and not (select is_active from public.submissions where id = pg_temp.s('rec-late-hb')),
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('rec-late-hb-newer')),
                 (select is_active from public.submissions where id = pg_temp.s('rec-late-hb'))));

-- 15g5: manual selection AFTER sweep -> lifts replacement_syncing block and stays active when abandoned push recovers.
select pg_temp.ingest('rec-manual');
insert into s select 'rec-manual-old', pg_temp.mk_sub('rec-manual', 'old-manual-sha', interval '2 hours', false);
insert into s select 'rec-manual-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-man'', 213, 1, %L, null, %s)',
  (pg_temp.c('rec-manual')).a, pg_temp.cls(), 'test-org-cont/rec-manual-target', (pg_temp.c('rec-manual')).tgt, pg_temp.token('rec-manual-newer'), (pg_temp.c('rec-manual')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.complete('rec-manual', 'rec-manual', 1, 100);
update public.submission_ingestion_leases set leased_at = now() - interval '3 minutes' where submission_id = pg_temp.s('rec-manual-newer');
update public.submissions set ingestion_leased_at = now() - interval '3 minutes' where id = pg_temp.s('rec-manual-newer');
select public.seed_repair_sweep();
select pg_temp.svc(format('select public.claim_submission_ingestion_lease(%s, %L, 120)', pg_temp.s('rec-manual-newer'), pg_temp.token('rec-manual-reclaim')));
select pg_temp.check('15g5a Medium (readiness): reclaimed push blocks fallback seed before manual selection',
  pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-manual')).a, pg_temp.s('rec-manual-newer')), 'instr') = 'true'
  and public._submission_review_unready_reason(pg_temp.s('rec-manual')) = 'replacement_syncing',
  concat_ws('|', pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-manual')).a, pg_temp.s('rec-manual-newer')), 'instr'),
                 coalesce(public._submission_review_unready_reason(pg_temp.s('rec-manual')), '<null>')));
select pg_temp.try(format('select public.submission_set_active(%s)', pg_temp.s('rec-manual-old')), 'instr');
select pg_temp.check('15g5b Medium (readiness): manual selection lifts replacement_syncing block and removes push from deferred list',
  pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-manual')).a, pg_temp.s('rec-manual-newer')), 'instr') = 'false'
  and public._submission_review_unready_reason(pg_temp.s('rec-manual-old')) is null,
  concat_ws('|', pg_temp.try(format('select exists (select 1 from public.list_live_deferred_replacement_submissions(%s) l where l.id = %s)', (pg_temp.c('rec-manual')).a, pg_temp.s('rec-manual-newer')), 'instr'),
                 coalesce(public._submission_review_unready_reason(pg_temp.s('rec-manual-old')), '<null>')));
select pg_temp.svc(format('select public.complete_submission_ingestion_lease(%s, %L, true)', pg_temp.s('rec-manual-newer'), pg_temp.token('rec-manual-reclaim')));
select pg_temp.check('15g5 High #2: manual selection after sweep is NOT overwritten when abandoned push recovers',
  (select is_active from public.submissions where id = pg_temp.s('rec-manual-old'))
  and not (select is_active from public.submissions where id = pg_temp.s('rec-manual-newer'))
  and not (select is_active from public.submissions where id = pg_temp.s('rec-manual')),
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('rec-manual-old')),
                 (select is_active from public.submissions where id = pg_temp.s('rec-manual-newer')),
                 (select is_active from public.submissions where id = pg_temp.s('rec-manual'))));

-- 15g6: push inserted BEFORE seed submission so fallback seed gets a strictly HIGHER ordinal than the push.
select pg_temp.mk_case('rec-hi-ord');
insert into s select 'rec-hi-ord-newer', (pg_temp.svc(format(
  'select public.create_submission_with_ingestion_lease(%s, %s, %L, %s, ''newer-sha-hi-ord'', 214, 1, %L, null, %s)',
  (pg_temp.c('rec-hi-ord')).a, pg_temp.cls(), 'test-org-cont/rec-hi-ord-target', (pg_temp.c('rec-hi-ord')).tgt, pg_temp.token('rec-hi-ord-newer'), (pg_temp.c('rec-hi-ord')).tgt_group
)) #>> '{}')::bigint;
select pg_temp.ingest('rec-hi-ord');
select pg_temp.complete('rec-hi-ord', 'rec-hi-ord', 1, 100);
update public.submission_ingestion_leases set leased_at = now() - interval '3 minutes' where submission_id = pg_temp.s('rec-hi-ord-newer');
update public.submissions set ingestion_leased_at = now() - interval '3 minutes' where id = pg_temp.s('rec-hi-ord-newer');
select public.seed_repair_sweep();
select pg_temp.check('15g6a High #2 setup: fallback seed activated with strictly higher ordinal than blocking push',
  (select is_active from public.submissions where id = pg_temp.s('rec-hi-ord'))
  and (select ordinal from public.submissions where id = pg_temp.s('rec-hi-ord'))
    > (select ordinal from public.submissions where id = pg_temp.s('rec-hi-ord-newer')),
  concat_ws('|', (select ordinal from public.submissions where id = pg_temp.s('rec-hi-ord')),
                 (select ordinal from public.submissions where id = pg_temp.s('rec-hi-ord-newer'))));
select pg_temp.svc(format('select public.claim_submission_ingestion_lease(%s, %L, 120)', pg_temp.s('rec-hi-ord-newer'), pg_temp.token('rec-hi-ord-reclaim')));
select pg_temp.svc(format('select public.complete_submission_ingestion_lease(%s, %L, true)', pg_temp.s('rec-hi-ord-newer'), pg_temp.token('rec-hi-ord-reclaim')));
select pg_temp.check('15g6b High #2: recovered push replaces higher-ordinal fallback seed ordered before the push',
  (select is_active from public.submissions where id = pg_temp.s('rec-hi-ord-newer'))
  and not (select is_active from public.submissions where id = pg_temp.s('rec-hi-ord')),
  concat_ws('|', (select is_active from public.submissions where id = pg_temp.s('rec-hi-ord-newer')),
                 (select is_active from public.submissions where id = pg_temp.s('rec-hi-ord'))));

-- Medium #4 (re-review): branch-reset merged PR is NOT recorded as pr_closed_without_merge and does NOT auto-recover.
select pg_temp.mk_case('pr-reset', false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}');
create temp table fx_pr_reset_out as
  select pg_temp.rpc(format('reconcile_seed_pull_request_closed(%s, %s, 12, false, null, false, ''merge not on main'', null, ''main'', false, false)',
    (pg_temp.c('pr-reset')).job, (pg_temp.c('pr-reset')).tgt)) as first_out;
select pg_temp.check('15n Medium #4: branch-reset merged PR sets pr_closed_without_merge=false, stays out of sweep, refuses auto-recovery',
  (select first_out->>'status' = 'failed' from fx_pr_reset_out)
  and not (pg_temp.j('pr-reset')).pr_closed_without_merge
  and not exists (select 1 from public.list_open_seed_pull_requests_for_reconciliation(0) l where l.seed_job_id = (pg_temp.c('pr-reset')).job)
  and (pg_temp.close_pr('pr-reset', 'true, ''returned-sha'', true')->>'already_reconciled') = 'true'
  and (pg_temp.j('pr-reset')).status = 'failed'
  and pg_temp.msgs('pr-reset') = 0,
  concat_ws('|', (select first_out::text from fx_pr_reset_out), (pg_temp.j('pr-reset')).status, (pg_temp.j('pr-reset')).pr_closed_without_merge, pg_temp.msgs('pr-reset')));

-- 15n2: missed reopen on an unmerged-closed PR followed by an invalid merge (off-branch / reset) clears pr_closed_without_merge.
select pg_temp.mk_case('pr-reopen-reset', false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}');
select pg_temp.close_pr('pr-reopen-reset', 'false');
create temp table fx_pr_reopen_reset_out as
  select pg_temp.rpc(format('reconcile_seed_pull_request_closed(%s, %s, 12, false, null, false, ''retargeted after reopen'', null, ''dev'', false, false)',
    (pg_temp.c('pr-reopen-reset')).job, (pg_temp.c('pr-reopen-reset')).tgt)) as out;
select pg_temp.check('15n2 Medium #4: missed reopen + invalid merge clears pr_closed_without_merge and prevents future auto-recovery',
  (select out->>'status' = 'failed' from fx_pr_reopen_reset_out)
  and not (pg_temp.j('pr-reopen-reset')).pr_closed_without_merge
  and not exists (select 1 from public.list_open_seed_pull_requests_for_reconciliation(0) l where l.seed_job_id = (pg_temp.c('pr-reopen-reset')).job)
  and (pg_temp.close_pr('pr-reopen-reset', 'true, ''returned-after-reopen'', true')->>'already_reconciled') = 'true'
  and (pg_temp.j('pr-reopen-reset')).status = 'failed'
  and pg_temp.msgs('pr-reopen-reset') = 0,
  concat_ws('|', (select out::text from fx_pr_reopen_reset_out), (pg_temp.j('pr-reopen-reset')).status, (pg_temp.j('pr-reopen-reset')).pr_closed_without_merge));

-- Medium #5 (re-review): reopen restores eligible job to pr_opened, and day-15 missed delivery still sweeps and grades once.
select pg_temp.mk_case(n, false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}')
from unnest(array['pr-reopen-rpc', 'pr-day15', 'pr-prio-open']) n;
select pg_temp.close_pr('pr-reopen-rpc', 'false');
select pg_temp.check('15o Medium #5: reopen_seed_pull_request restores unmerged-closed job to pr_opened',
  (pg_temp.rpc(format('reopen_seed_pull_request(%s, %s, 12)', (pg_temp.c('pr-reopen-rpc')).job, (pg_temp.c('pr-reopen-rpc')).tgt))->>'ok')::boolean
  and (pg_temp.j('pr-reopen-rpc')).status = 'pr_opened'
  and not (pg_temp.j('pr-reopen-rpc')).pr_closed_without_merge
  and (pg_temp.j('pr-reopen-rpc')).completed_at is null
  and (pg_temp.j('pr-reopen-rpc')).error is null,
  concat_ws('|', (pg_temp.j('pr-reopen-rpc')).status, (pg_temp.j('pr-reopen-rpc')).pr_closed_without_merge));

-- Day 15 missed delivery: closed 15 days ago, reopened and merged on day 15 without webhook delivery.
select pg_temp.close_pr('pr-day15', 'false');
update public.repository_seed_jobs
set completed_at = now() - interval '15 days', updated_at = now() - interval '15 days'
where id = (pg_temp.c('pr-day15')).job;
select pg_temp.check('15p Medium #5: day-15 missed delivery is still swept, completes once, and reserves grading once across redelivery',
  exists (select 1 from public.list_open_seed_pull_requests_for_reconciliation(0) l where l.seed_job_id = (pg_temp.c('pr-day15')).job)
  and pg_temp.close_pr('pr-day15', 'true, ''day15-merge-sha'', true')->>'status' = 'completed'
  and pg_temp.close_pr('pr-day15', 'true, ''day15-merge-sha'', true')->>'already_reconciled' = 'true'
  and pg_temp.msgs('pr-day15') = 1
  and (pg_temp.reserve('pr-day15')->>'ok')::boolean
  and not coalesce((pg_temp.reserve('pr-day15')->>'ok')::boolean, false),
  concat_ws('|', pg_temp.js('pr-day15'), 'msgs=' || pg_temp.msgs('pr-day15'), pg_temp.d('pr-day15')));

-- Priority + non-starvation check: pr_opened comes ahead of older unmerged-closed failed jobs,
-- AND a small page limit full of pr_opened rows still reserves a slot so failed rows cannot starve.
select pg_temp.mk_case(n, false, '{"status": "pr_opened", "pr_number": 12, "result_sha": null, "completed_at": null, "effective_handout_sha": "handout-1"}')
from unnest(array['pr-prio-closed', 'pr-prio-open2', 'pr-prio-open3']) n;
select pg_temp.close_pr('pr-prio-closed', 'false');
update public.repository_seed_jobs set updated_at = now() - interval '30 days' where id = (pg_temp.c('pr-prio-closed')).job;
update public.repository_seed_jobs set updated_at = now() - interval '10 minutes' where id = (pg_temp.c('pr-prio-open')).job;
update public.repository_seed_jobs set updated_at = now() - interval '11 minutes' where id = (pg_temp.c('pr-prio-open2')).job;
update public.repository_seed_jobs set updated_at = now() - interval '12 minutes' where id = (pg_temp.c('pr-prio-open3')).job;
select pg_temp.check('15q Medium #5: list_open_seed_pull_requests_for_reconciliation prioritizes pr_opened ahead of older failed rows',
  (select array_position(array_agg(l.seed_job_id), (pg_temp.c('pr-prio-open')).job)
        < array_position(array_agg(l.seed_job_id), (pg_temp.c('pr-prio-closed')).job)
   from public.list_open_seed_pull_requests_for_reconciliation(0, 500) l));
select pg_temp.check('15q2 Medium #5: bounded page full of pr_opened rows still reserves a slot for unmerged-closed failed rows',
  exists (select 1 from public.list_open_seed_pull_requests_for_reconciliation(0, 3) l where l.seed_job_id = (pg_temp.c('pr-prio-closed')).job)
  and (select count(*) from public.list_open_seed_pull_requests_for_reconciliation(0, 3)) = 3);

set constraints all immediate;

\o
select case when ok then 'PASS' else 'FAIL' end as result, name, coalesce(detail, '') as detail
  from t_result order by seq;
\o /dev/null
do $$
begin
  if exists (select 1 from t_result where not ok) then
    raise exception 'group-split-grading-continuity: % of % checks failed',
      (select count(*) from t_result where not ok), (select count(*) from t_result);
  end if;
end $$;
\o
\echo group-split-grading-continuity: all checks passed
rollback;
