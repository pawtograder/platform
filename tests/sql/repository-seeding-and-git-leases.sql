-- Disposable-database checks for supabase/migrations/20261231140000_repository_seeding_and_git_leases.sql
-- (#1278, PR 2, stage 1): seed jobs, git leases, the seed queue, and the delete paths. Design records:
-- docs/adr/group-repo-transitions-semantics.md and docs/adr/git-worker-forgejo-and-repo-seeding.md.
--
-- Run against a disposable, fully migrated Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/repository-seeding-and-git-leases.sql
-- CI runs it in the "Run repository seeding SQL tests" step of .github/workflows/deploy.yml.
-- Everything runs in one transaction that is rolled back. Prints a PASS/FAIL line per check, then
-- "repository-seeding-and-git-leases: all checks passed"; any failed check raises at the end.
-- Locking between two sessions is in repository-seeding-concurrency.sh.
--
-- Sections:
--   1. settings, CHECK constraints and partial unique indexes
--   2. RLS and grants
--   3. leases: acquire, conflict, renew, expiry, takeover, release, metadata writes
--   4. leases for a seed job: eligibility, recipients, target
--   5. a live seed lease refuses membership and enrollment changes; without one they cancel jobs, as archiving does
--   6. waking jobs when a repository is added or becomes ready, and seed_repair_sweep
--   7. queue functions and metrics
--   8. enqueue_post_seed_handout_sync
--   9. delete_repository_rows, both cleanup functions, delete_assignment_with_all_data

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
  values ('Seeding Class', 'seed-' || left(gen_random_uuid()::text, 8), 'test-org-seed', 'America/New_York',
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
select user_id, name || '-' || left(user_id::text, 8) || '@seed.test', 'authenticated', 'authenticated' from fx_u;
insert into public.users (user_id, email, name)
select user_id, name || '-' || left(user_id::text, 8) || '@seed.test', name from fx_u on conflict (user_id) do nothing;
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

-- Unreleased, so group changes create no repositories of their own.
create temp table fx_a(name text primary key, id bigint);
create function pg_temp.a(n text) returns bigint language sql as $$ select id from fx_a where name = n $$;
create function pg_temp.mk_assignment(p_name text, p_provider text default 'github') returns void language plpgsql as $$
declare
  v_id bigint;
begin
  with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id)
  insert into public.assignments (class_id, title, slug, due_date, release_date, group_config, repo_mode, submission_mode,
    template_repo, latest_template_sha, protect_block_force_push, git_provider, self_review_setting_id)
  select pg_temp.cls(), p_name, p_name, now() + interval '7 days', now() + interval '1 day', 'both', 'template_only_staff', 'push',
    case when p_provider = 'forgejo' then (select slug from fx_class) else 'test-org-seed' end || '/handout-' || p_name,
    'handout-2', true, p_provider, s.id
  from s returning id into v_id;
  insert into fx_a values (p_name, v_id);
end $$;
select pg_temp.mk_assignment('main'), pg_temp.mk_assignment('del'), pg_temp.mk_assignment('indiv'), pg_temp.mk_assignment('unprov');
select pg_temp.mk_assignment('fj', 'forgejo');

create temp table fx_t(assignment_id bigint primary key, id bigint);
with t as (
  insert into public.assignment_group_transitions (class_id, assignment_id, transition_type, actor_user_id)
  select pg_temp.cls(), id, 'split_to_groups', (select user_id from fx_u where name = 'instr') from fx_a
  returning assignment_id, id
) insert into fx_t select * from t;

create function pg_temp.mk_group(p_a text, p_name text, variadic p_members text[] default '{}') returns bigint language plpgsql as $$
declare
  v_id bigint;
begin
  insert into public.assignment_groups (assignment_id, class_id, name) values (pg_temp.a(p_a), pg_temp.cls(), p_name) returning id into v_id;
  insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  select v_id, pg_temp.a(p_a), pg_temp.cls(), priv, pg_temp.priv('instr') from fx_u where name = any(p_members);
  return v_id;
end $$;
create function pg_temp.g(p_a text, p_name text) returns bigint language sql as $$
  select id from public.assignment_groups where assignment_id = pg_temp.a(p_a) and name = p_name
$$;
create function pg_temp.mk_repo(p_a text, p_name text, p_group bigint, p_student text, p_ready boolean) returns bigint language sql as $$
  insert into public.repositories (class_id, assignment_id, assignment_group_id, profile_id, repository, is_github_ready, git_provider)
  select pg_temp.cls(), a.id, p_group, pg_temp.priv(p_student),
         case when a.git_provider = 'forgejo' then (select slug from fx_class) else 'test-org-seed' end || '/' || p_name, p_ready, a.git_provider
  from public.assignments a where a.id = pg_temp.a(p_a) returning id
$$;
create function pg_temp.r(p_name text) returns bigint language sql as $$
  select id from public.repositories where class_id = pg_temp.cls() and split_part(repository, '/', 2) = p_name
$$;
-- A seed job. p_over replaces any columns.
create function pg_temp.mk_job(p_a text, p_source text, p_group bigint, p_student text, p_status text, p_approved uuid[], p_over jsonb default '{}')
returns bigint language plpgsql as $$
declare
  v_row public.repository_seed_jobs;
  v_id bigint;
begin
  v_row := jsonb_populate_record(null::public.repository_seed_jobs, jsonb_build_object(
    'id', nextval(pg_get_serial_sequence('public.repository_seed_jobs', 'id')),
    'class_id', pg_temp.cls(), 'assignment_id', pg_temp.a(p_a), 'transition_id', (select id from fx_t where assignment_id = pg_temp.a(p_a)),
    'git_provider', (select git_provider from public.assignments where id = pg_temp.a(p_a)),
    'source_repository_id', pg_temp.r(p_source), 'target_group_id', p_group, 'target_profile_id', pg_temp.priv(p_student),
    'approved_recipient_profile_ids', p_approved, 'mode', 'seed_main', 'import_mode', 'merge_base', 'status', p_status,
    'created_at', now(), 'updated_at', now(), 'attempts', 0, 'trigger_submission', false,
    'submission_dispatch_status', 'not_requested', 'dispatch_generation', 0,
    'post_seed_handout_sync_pending', false, 'pr_closed_numbers', '[]'::jsonb, 'pr_closed_without_merge', false, 'pr_merge_left_by_sha', '{}'::jsonb) || p_over);
  insert into public.repository_seed_jobs select v_row.* returning id into v_id;
  return v_id;
end $$;
create function pg_temp.status(p_job bigint) returns text language sql as $$
  select status || coalesce(' ' || error, '') from public.repository_seed_jobs where id = p_job
$$;
create function pg_temp.msgs(p_job bigint) returns bigint language sql as $$
  select count(*) from pgmq.q_repository_seed where message->>'seed_job_id' = p_job::text
$$;
create function pg_temp.flag(p_value jsonb) returns void language sql as $$
  update public.system_settings set value = p_value where key = 'group_repo_transitions_enabled'
$$;
create function pg_temp.lease(p_repo text, p_op text, p_until interval) returns void language sql as $$
  insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until)
  values (pg_temp.r(p_repo), gen_random_uuid(), p_op, clock_timestamp() + p_until)
  on conflict (repository_id) do update set operation = excluded.operation, leased_until = excluded.leased_until
$$;

select pg_temp.mk_group('main', 'source', 's1', 's2'), pg_temp.mk_group('main', 'target', 's3', 's4');
select pg_temp.mk_repo('main', 'source', pg_temp.g('main', 'source'), null, true),
       pg_temp.mk_repo('main', 'target', pg_temp.g('main', 'target'), null, true),
       pg_temp.mk_repo('main', 'solo-s5', null, 's5', true),
       pg_temp.mk_repo('main', 'solo-s6', null, 's6', true);
create temp table j(name text primary key, id bigint);
create function pg_temp.j(n text) returns bigint language sql as $$ select id from j where name = n $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Settings and constraints
-- ---------------------------------------------------------------------------------------------
select pg_temp.check('1a seeding is off by default', not public._group_repo_transitions_enabled());
select pg_temp.flag('"true"');
select pg_temp.check('1b only the JSON boolean true turns it on', not public._group_repo_transitions_enabled());
select pg_temp.flag('true');
select pg_temp.check('1c true turns it on', public._group_repo_transitions_enabled());
select pg_temp.check('1d every new foreign key is NO ACTION',
  (select bool_and(confdeltype = 'a') and count(*) = 11 from pg_constraint
   where contype = 'f' and conrelid in ('public.repository_seed_jobs'::regclass, 'public.repository_git_leases'::regclass)));

select pg_temp.check('1e refused: ' || c.label, r.out like '23514%', r.out)
from (values
  ('unknown provider', '{"git_provider": "gitlab"}'::jsonb), ('unknown mode', '{"mode": "copy"}'),
  ('unknown import mode', '{"import_mode": "squash"}'), ('unknown status', '{"status": "done"}'),
  ('unknown dispatch status', '{"submission_dispatch_status": "sent"}'),
  ('no target', '{"target_group_id": null}'),
  ('two targets', jsonb_build_object('target_profile_id', pg_temp.priv('s5')))
) c(label, over)
cross join lateral pg_temp.try(format('select pg_temp.mk_job(%L, %L, %s, null, %L, %L, %L)',
  'main', 'source', pg_temp.g('main', 'target'), 'pending', pg_temp.privs('s3', 's4'), c.over)) r(out);

insert into j values ('group', pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'pending', pg_temp.privs('s3', 's4')));
insert into j values ('solo', pg_temp.mk_job('main', 'source', null, 's5', 'waiting_for_repo', pg_temp.privs('s5')));
select pg_temp.check('1f a second active split seed is refused for a ' || c.label, r.out like '23505%' || c.idx || '%', r.out)
from (values ('group', 'uq_active_seed_main_group', pg_temp.g('main', 'target')::text, 'null'),
             ('student', 'uq_active_seed_main_profile', 'null', '''s5''')) c(label, idx, grp, student)
cross join lateral pg_temp.try(format('select pg_temp.mk_job(''main'', ''source'', %s, %s, ''pr_opened'', ''{}'')', c.grp, c.student)) r(out);
select pg_temp.check('1g imports into one group from different repositories are allowed',
  pg_temp.try($$select count(*) from (values ('source'), ('solo-s5'), ('solo-s6')) v(n),
    lateral pg_temp.mk_job('main', v.n, pg_temp.g('main', 'target'), null, 'running', pg_temp.privs('s3', 's4'), '{"mode": "import_branch"}')$$) = '3');
select pg_temp.check('1h a second active import from the same repository is refused', r.out like '23505%uq_active_import_group_source%', r.out)
from pg_temp.try($$select pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'waiting_for_target', pg_temp.privs('s3', 's4'), '{"mode": "import_branch"}')$$) r(out);
update public.repository_seed_jobs set status = 'failed' where assignment_id = pg_temp.a('main');
select pg_temp.check('1i a finished job makes room for another',
  pg_temp.try($$select pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'pending', '{}') is not null$$) = 'true'
  and pg_temp.try($$select pg_temp.mk_job('main', 'source', null, 's5', 'pending', '{}') is not null$$) = 'true'
  and pg_temp.try($$select pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'pending', '{}', '{"mode": "import_branch"}') is not null$$) = 'true');

-- ---------------------------------------------------------------------------------------------
-- 2. RLS and grants
-- ---------------------------------------------------------------------------------------------
select pg_temp.check('2a ' || u.name || case when u.sees then ' reads' else ' does not read' end || ' seed jobs',
  pg_temp.try('select count(*) > 0 from public.repository_seed_jobs', u.name) = u.sees::text)
from (values ('s1', false), ('outsider', false), ('grader', true), ('instr', true), ('admin', true)) u(name, sees);
select pg_temp.check('2b ' || u.name || ' can''t ' || w.verb || ' seed jobs', r.out like '42501%', r.out)
from (values ('s1'), ('instr'), ('admin')) u(name),
     (values ('insert', 'insert into public.repository_seed_jobs (status) values (''pending'')'),
             ('update', 'update public.repository_seed_jobs set status = ''pending'''),
             ('delete', 'delete from public.repository_seed_jobs')) w(verb, sql)
cross join lateral pg_temp.try(w.sql, u.name) r(out);
select pg_temp.check('2c ' || u.name || ' can''t read or write leases', r1.out like '42501%' and r2.out like '42501%', r1.out)
from (values ('s1'), ('instr'), ('admin')) u(name)
cross join lateral pg_temp.try('select count(*) from public.repository_git_leases', u.name) r1(out)
cross join lateral pg_temp.try('delete from public.repository_git_leases', u.name) r2(out);
select pg_temp.check('2d only the service role runs ' || p.oid::regprocedure,
  has_function_privilege('service_role', p.oid, 'execute')
  and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))
from pg_proc p
where (p.pronamespace = 'pgmq_public'::regnamespace and p.proname like 'seed\_worker\_%')
   or (p.pronamespace = 'public'::regnamespace and p.proname in (
     'acquire_repository_git_lease', 'renew_repository_git_lease', 'release_repository_git_lease',
     'update_repository_metadata_with_lease', 'enqueue_post_seed_handout_sync', 'seed_repair_sweep', '_seed_target_lock',
     '_group_repo_transitions_enabled', '_claim_idle_repository_seed_jobs', '_wake_repository_seed_jobs', '_enqueue_repository_seed_job',
     '_seed_target_recipient_ids', '_seed_job_recipients_current', 'delete_repository_rows', 'get_async_queue_sizes'));
delete from public.repository_seed_jobs;

-- ---------------------------------------------------------------------------------------------
-- 3. Leases
-- ---------------------------------------------------------------------------------------------
create function pg_temp.svc(p_sql text) returns text language sql as $$ select pg_temp.try(p_sql, 'service_role') $$;
create function pg_temp.acquire(p_repo text, p_owner text, p_op text default 'sync_repo_to_handout', p_job bigint default null) returns text
language sql as $$
  select pg_temp.svc(format('select public.acquire_repository_git_lease(%s, %L, %L, 120, %L)', pg_temp.r(p_repo), md5(p_owner)::uuid, p_op, p_job))
$$;
create function pg_temp.release(p_repo text, p_owner text) returns text language sql as $$
  select pg_temp.svc(format('select public.release_repository_git_lease(%s, %L)', pg_temp.r(p_repo), md5(p_owner)::uuid))
$$;
create function pg_temp.renew(p_repo text, p_owner text) returns text language sql as $$
  select pg_temp.svc(format('select public.renew_repository_git_lease(%s, %L, 600)', pg_temp.r(p_repo), md5(p_owner)::uuid))
$$;
create function pg_temp.write_meta(p_repo text, p_owner text, p_args text) returns text language sql as $$
  select pg_temp.svc(format('select public.update_repository_metadata_with_lease(%s, %L, %s)', pg_temp.r(p_repo), md5(p_owner)::uuid, p_args))
$$;
-- Functions, because a subquery in the statement that calls a writing function does not see what it wrote.
create function pg_temp.meta(p_repo text) returns text language sql as $$
  select concat_ws(',', coalesce(synced_repo_sha, '-'), coalesce(synced_handout_sha, '-'), coalesce(verified_handout_sha, '-'), coalesce(desired_handout_sha, '-'),
                   num_nonnulls(sync_blocked_at, sync_block_reason, sync_data))
  from public.repositories where id = pg_temp.r(p_repo)
$$;
create function pg_temp.owner(p_repo text) returns uuid language sql as $$
  select owner_token from public.repository_git_leases where repository_id = pg_temp.r(p_repo)
$$;
create function pg_temp.expire(p_repo text) returns void language sql as $$
  update public.repository_git_leases set leased_until = clock_timestamp() - interval '1 second' where repository_id = pg_temp.r(p_repo)
$$;

select pg_temp.check('3a a free repository is leased, for a group and for a student', pg_temp.acquire('target', 'A') = 'true' and pg_temp.acquire('solo-s5', 'A') = 'true');
select pg_temp.check('3b another owner is refused while the lease is live', pg_temp.acquire('target', 'B') = 'false' and pg_temp.acquire('solo-s5', 'B') = 'false');
select pg_temp.check('3c its owner can take it again', pg_temp.acquire('target', 'A') = 'true');
select pg_temp.check('3d only its owner renews it', pg_temp.renew('target', 'B') = 'false' and pg_temp.renew('target', 'A') = 'true');
select pg_temp.check('3e renewing extends it',
  (select leased_until > clock_timestamp() + interval '9 minutes' from public.repository_git_leases where repository_id = pg_temp.r('target')));
select pg_temp.check('3f a write without the lease is refused', pg_temp.write_meta('target', 'B', 'p_synced_repo_sha => ''x''') = 'false'
  and pg_temp.meta('target') like '-,%');
update public.repositories set sync_blocked_at = now(), sync_block_reason = 'conflict', sync_data = '{"status": "blocked"}', desired_handout_sha = 'old'
where id = pg_temp.r('target');
select pg_temp.check('3g the owner writes', pg_temp.write_meta('target', 'A',
  'p_synced_repo_sha => ''repo-1'', p_synced_handout_sha => ''h-1'', p_verified_handout_sha => ''h-1''') = 'true');
select pg_temp.check('3h what it does not name stays',
  pg_temp.meta('target') = 'repo-1,h-1,h-1,old,3', pg_temp.meta('target'));
select pg_temp.check('3i the clear flags set NULL', pg_temp.write_meta('target', 'A',
  'p_synced_repo_sha => ''repo-2'', p_clear_synced_handout_sha => true, p_clear_verified_handout_sha => true, p_clear_desired_handout_sha => true, p_clear_sync_block => true') = 'true'
  and pg_temp.meta('target') = 'repo-2,-,-,-,0', pg_temp.meta('target'));
select pg_temp.check('3j a value and its clear flag together are refused', r.out like '22023%', r.out)
from pg_temp.write_meta('target', 'A', 'p_desired_handout_sha => ''x'', p_clear_desired_handout_sha => true') r(out);
select pg_temp.check('3j2 so are an unchecked expectation and a block with its clear flag', bool_and(r.out like '22023%'), string_agg(r.out, ' | '))
from (values ('p_expected_synced_handout_sha => ''x'''), ('p_expected_synced_repo_sha => ''x'''), ('p_clear_sync_block => true, p_sync_block_reason => ''x''')) v(args)
cross join lateral pg_temp.write_meta('target', 'A', v.args) r(out);

-- A handout sync to h-2 finishes. p_args adds to its usual arguments.
create function pg_temp.finish_sync(p_synced text, p_desired text, p_args text) returns text language plpgsql as $$
declare
  v_out text;
begin
  update public.repositories set synced_repo_sha = 'repo-1', synced_handout_sha = p_synced, verified_handout_sha = null, desired_handout_sha = p_desired,
    sync_blocked_at = now(), sync_block_reason = 'conflict', sync_data = '{"status": "in_progress", "msg_id": 7}' where id = pg_temp.r('target');
  v_out := pg_temp.write_meta('target', 'A', 'p_synced_repo_sha => ''repo-2'', p_synced_handout_sha => ''h-2'', p_verified_handout_sha => ''h-2'',
    p_desired_handout_sha => ''h-2'', p_clear_sync_block => true, p_sync_data => ''{"status": "done"}'', p_check_expected_synced_handout_sha => true, ' || p_args);
  return v_out || ' ' || pg_temp.meta('target') || ' ' || (select sync_data->>'status' from public.repositories where id = pg_temp.r('target'));
end $$;
select pg_temp.check('3q ' || v.label, r.out = v.expected, r.out)
from (values
  ('a finished sync records its commits and status', 'h-1', 'h-2', 'p_expected_synced_handout_sha => ''h-1'', p_expected_sync_msg_id => 7', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('a newer handout asked for meanwhile stays wanted', 'h-1', 'h-3', 'p_expected_synced_handout_sha => ''h-1'', p_expected_sync_msg_id => 7', 'true repo-2,h-2,h-2,h-3,1 done'),
  ('also when an older one was expected', 'h-1', 'h-3', 'p_expected_synced_handout_sha => ''h-1'', p_expected_desired_handout_sha => ''h-1''', 'true repo-2,h-2,h-2,h-3,1 done'),
  ('the expected one is replaced', 'h-1', 'h-1', 'p_expected_synced_handout_sha => ''h-1'', p_expected_desired_handout_sha => ''h-1''', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('none wanted is replaced', 'h-1', null, 'p_expected_synced_handout_sha => ''h-1''', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('NULL can be expected', null, 'h-2', 'p_expected_synced_handout_sha => null', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('NULL does not match a commit', 'h-1', 'h-2', 'p_expected_synced_handout_sha => null', 'false repo-1,h-1,-,h-2,3 in_progress'),
  ('nor a commit NULL', null, 'h-2', 'p_expected_synced_handout_sha => ''h-1''', 'false repo-1,-,-,h-2,3 in_progress'),
  ('the expected repository commit is replaced', 'h-1', 'h-2', 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_synced_repo_sha => true, p_expected_synced_repo_sha => ''repo-1''', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('another repository commit writes nothing', 'h-1', 'h-2', 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_synced_repo_sha => true, p_expected_synced_repo_sha => ''repo-0''', 'false repo-1,h-1,-,h-2,3 in_progress'),
  ('an expected NULL does not match a repository commit', 'h-1', 'h-2', 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_synced_repo_sha => true', 'false repo-1,h-1,-,h-2,3 in_progress'),
  ('another job''s marker writes nothing', 'h-1', 'h-2', 'p_expected_synced_handout_sha => ''h-1'', p_expected_sync_msg_id => 8', 'false repo-1,h-1,-,h-2,3 in_progress')
) v(label, synced, desired, args, expected)
cross join lateral pg_temp.finish_sync(v.synced, v.desired, v.args) r(out);
-- A seed from an unknown handout clears what the target waited for, unless a newer handout was asked for meanwhile.
create function pg_temp.clear_desired(p_desired text, p_args text) returns text language plpgsql as $$
declare
  v_out text;
begin
  update public.repositories set synced_repo_sha = 'repo-1', desired_handout_sha = p_desired where id = pg_temp.r('target');
  v_out := pg_temp.write_meta('target', 'A',
    'p_synced_repo_sha => ''repo-9'', p_clear_desired_handout_sha => true, p_check_expected_desired_handout_sha => true' || p_args);
  return v_out || ' ' || (select synced_repo_sha || ' ' || coalesce(desired_handout_sha, '-') from public.repositories where id = pg_temp.r('target'));
end $$;
select pg_temp.check('3t ' || v.label, r.out = v.expected, r.out)
from (values
  ('the expected handout is cleared', 'h-2', ', p_expected_desired_handout_sha => ''h-2''', 'true repo-9 -'),
  ('a newer one stays, and the rest is written', 'h-3', ', p_expected_desired_handout_sha => ''h-2''', 'true repo-9 h-3'),
  ('also when none was expected', 'h-3', '', 'true repo-9 h-3'),
  ('none stays none', null, ', p_expected_desired_handout_sha => ''h-2''', 'true repo-9 -')
) v(label, desired, args, expected)
cross join lateral pg_temp.clear_desired(v.desired, v.args) r(out);
select pg_temp.check('3r a block is recorded without touching the commits', pg_temp.write_meta('target', 'A',
  'p_sync_data => ''{"status": "blocked"}'', p_sync_blocked_at => now(), p_sync_block_reason => ''new''') = 'true');
select pg_temp.check('3s and is there', (select sync_block_reason = 'new' and sync_data->>'status' = 'blocked' and synced_handout_sha = 'h-1'
  from public.repositories where id = pg_temp.r('target')));
select pg_temp.check('3u ' || v.label, r.out = v.expected, r.out)
from (values
  ('a checked set replaces the expected handout', 'h-1', 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_desired_handout_sha => true, p_expected_desired_handout_sha => ''h-1''', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('one cleared meanwhile stays cleared, and the rest is written', null, 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_desired_handout_sha => true, p_expected_desired_handout_sha => ''h-1''', 'true repo-2,h-2,h-2,-,1 done'),
  ('a newer one stays', 'h-3', 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_desired_handout_sha => true, p_expected_desired_handout_sha => ''h-1''', 'true repo-2,h-2,h-2,h-3,1 done'),
  ('an expected NULL is replaced', null, 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_desired_handout_sha => true', 'true repo-2,h-2,h-2,h-2,1 done'),
  ('an expected NULL does not match a handout', 'h-3', 'p_expected_synced_handout_sha => ''h-1'', p_check_expected_desired_handout_sha => true', 'true repo-2,h-2,h-2,h-3,1 done')
) v(label, desired, args, expected)
cross join lateral pg_temp.finish_sync('h-1', v.desired, v.args) r(out);
update public.repositories set synced_repo_sha = 'repo-2', synced_handout_sha = null, verified_handout_sha = null, desired_handout_sha = null,
  sync_blocked_at = null, sync_block_reason = null, sync_data = null where id = pg_temp.r('target');
select pg_temp.expire('target');
select pg_temp.check('3k an expired lease can''t be renewed or written with',
  pg_temp.renew('target', 'A') = 'false' and pg_temp.write_meta('target', 'A', 'p_synced_repo_sha => ''stale''') = 'false');
select pg_temp.check('3l another owner takes an expired lease over', pg_temp.acquire('target', 'B') = 'true'
  and pg_temp.owner('target') = md5('B')::uuid);
select pg_temp.check('3m the former owner can''t release or write',
  pg_temp.release('target', 'A') = 'false' and pg_temp.write_meta('target', 'A', 'p_synced_repo_sha => ''stale''') = 'false'
  and pg_temp.owner('target') = md5('B')::uuid and pg_temp.meta('target') like 'repo-2,%');
select pg_temp.check('3n releasing frees it', pg_temp.release('target', 'B') = 'true' and pg_temp.acquire('target', 'A') = 'true');
select pg_temp.check('3o a repository that does not exist is not leased',
  pg_temp.svc('select public.acquire_repository_git_lease(-1, gen_random_uuid(), ''sync_repo_to_handout'')') = 'false');
select pg_temp.check('3p a missing owner, operation or duration is refused', bool_and(r.out like '22023%'), string_agg(r.out, ' | '))
from (values ('null, ''op'', 10'), ('gen_random_uuid(), '''', 10'), ('gen_random_uuid(), ''op'', 0')) v(args)
cross join lateral pg_temp.svc(format('select public.acquire_repository_git_lease(%s, %s)', pg_temp.r('target'), v.args)) r(out);
delete from public.repository_git_leases;

-- ---------------------------------------------------------------------------------------------
-- 4. Leases for a seed job
-- ---------------------------------------------------------------------------------------------
update j set id = pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'pending', pg_temp.privs('s3', 's4')) where name = 'group';
update j set id = pg_temp.mk_job('main', 'source', null, 's5', 'running', pg_temp.privs('s5')) where name = 'solo';
select pg_temp.check('4a a job with the approved recipients gets the lease',
  pg_temp.acquire('target', 'A', 'seed_repo_from_source', pg_temp.j('group')) = 'true'
  and pg_temp.acquire('solo-s5', 'A', 'seed_repo_from_source', pg_temp.j('solo')) = 'true');
select pg_temp.check('4b a repository that is not the job''s target is refused', r.out like '22023%', r.out)
from pg_temp.acquire('source', 'A', 'seed_repo_from_source', pg_temp.j('group')) r(out);
delete from public.repository_git_leases;

update public.repository_seed_jobs set approved_recipient_profile_ids = pg_temp.privs('s3') where id = pg_temp.j('group');
update public.repository_seed_jobs set approved_recipient_profile_ids = pg_temp.privs('s6') where id = pg_temp.j('solo');
select pg_temp.check('4c other recipients: no lease', pg_temp.acquire('target', 'A', 'seed_repo_from_source', pg_temp.j('group')) = 'false'
  and pg_temp.acquire('solo-s5', 'A', 'seed_repo_from_source', pg_temp.j('solo')) = 'false'
  and pg_temp.owner('target') is null and pg_temp.owner('solo-s5') is null);
select pg_temp.check('4d and the job is cancelled', pg_temp.status(pg_temp.j(n)) = 'cancelled target_membership_changed'
  and (select completed_at is not null from public.repository_seed_jobs where id = pg_temp.j(n)), pg_temp.status(pg_temp.j(n)))
from unnest(array['group', 'solo']) n;
select pg_temp.check('4e a job that ended gets no lease', pg_temp.acquire('target', 'A', 'seed_repo_from_source', pg_temp.j('group')) = 'false');

-- A dropped student stays in the group but is not a recipient, nor is a member who is not a student. The trigger
-- that would cancel the job first is off, so that the lease has to notice.
set constraints all immediate;
alter table public.user_roles disable trigger cancel_superseded_seed_jobs_on_user_role_change;
set constraints all deferred;
update j set id = pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'pending', pg_temp.privs('s3', 's4')) where name = 'group';
update public.user_roles set disabled = true where private_profile_id = pg_temp.priv('s4');
select pg_temp.check('4f a disabled enrollment changes the recipients',
  pg_temp.acquire('target', 'A', 'seed_repo_from_source', pg_temp.j('group')) = 'false'
  and pg_temp.status(pg_temp.j('group')) = 'cancelled target_membership_changed');
update public.user_roles set disabled = false where private_profile_id = pg_temp.priv('s4');
create function pg_temp.lease_after(p_repo text, p_group bigint, p_student text, p_set text) returns text language plpgsql as $$
declare
  v_job bigint;
  v_out text;
begin
  v_job := pg_temp.mk_job('main', 'source', p_group, case when p_group is null then p_student end, 'pending',
                          case when p_group is null then pg_temp.privs(p_student) else pg_temp.privs('s3', 's4') end);
  begin
    execute format('update public.user_roles set %s where private_profile_id = %L', p_set, pg_temp.priv(p_student));
    v_out := pg_temp.acquire(p_repo, 'A', 'seed_repo_from_source', v_job);
    v_out := v_out || ' ' || pg_temp.status(v_job);
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  delete from public.repository_seed_jobs where id = v_job;
  return v_out;
end $$;
select pg_temp.check(format('4g no lease once the %s has %s', t.label, c.change), r.out = 'false cancelled target_membership_changed', r.out)
from (values ('group member', 'target', pg_temp.g('main', 'target'), 's4'), ('student with their own repository', 'solo-s6', null, 's6')) t(label, repo, grp, student),
     (values ('disabled = true'), ('role = ''grader''')) c(change)
cross join lateral pg_temp.lease_after(t.repo, t.grp, t.student, c.change) r(out);
select pg_temp.check('4h (control) nothing changed: the lease is given', r.out = 'true pending', r.out)
from pg_temp.lease_after('solo-s6', null, 's6', 'disabled = false') r(out);
set constraints all immediate;
alter table public.user_roles enable trigger cancel_superseded_seed_jobs_on_user_role_change;
set constraints all deferred;

-- ---------------------------------------------------------------------------------------------
-- 5. Membership and enrollment changes
-- ---------------------------------------------------------------------------------------------
create function pg_temp.join_sql(p_group bigint, p_student text) returns text language sql as $$
  select format('insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
    select id, assignment_id, class_id, %L, %L from public.assignment_groups where id = %s', pg_temp.priv(p_student), pg_temp.priv('instr'), p_group)
$$;
create temp table fx_change(label text primary key, sql text);
insert into fx_change values
  ('joining', pg_temp.join_sql(pg_temp.g('main', 'target'), 's6')),
  ('leaving', format('delete from public.assignment_groups_members where assignment_group_id = %s and profile_id = %L', pg_temp.g('main', 'target'), pg_temp.priv('s4'))),
  ('moving in', format('update public.assignment_groups_members set assignment_group_id = %s where assignment_group_id = %s and profile_id = %L',
                       pg_temp.g('main', 'target'), pg_temp.g('main', 'source'), pg_temp.priv('s2'))),
  ('moving out', format('update public.assignment_groups_members set assignment_group_id = %s where assignment_group_id = %s and profile_id = %L',
                        pg_temp.g('main', 'source'), pg_temp.g('main', 'target'), pg_temp.priv('s4')));

select pg_temp.lease('target', 'seed_repo_from_source', '2 minutes');
select pg_temp.check('5a ' || c.label || ' is refused while the group''s repository is seeded', r.out like '55P03%[seed_in_progress]', r.out)
from fx_change c cross join lateral pg_temp.try(c.sql) r(out);
select pg_temp.check('5b a direct insert by an instructor too', r.out like '55P03%[seed_in_progress]', r.out)
from pg_temp.try((select sql from fx_change where label = 'joining'), 'instr') r(out);
select pg_temp.check('5c an update that moves nobody is allowed',
  pg_temp.try(format('update public.assignment_groups_members set added_by = added_by where assignment_group_id = %s', pg_temp.g('main', 'target'))) = 'ok');
delete from public.repository_git_leases;
select pg_temp.lease('solo-s6', 'seed_repo_from_source', '2 minutes');
select pg_temp.check('5d a student whose own repository is seeded can''t join a group', r.out like '55P03%[seed_in_progress]', r.out)
from pg_temp.try((select sql from fx_change where label = 'joining')) r(out);
delete from public.repository_git_leases;

-- Each change, then undone, against a fresh job in each unstarted status.
create function pg_temp.after_change(p_change text, p_status text, p_lease text, p_until interval) returns text language plpgsql as $$
declare
  v_job bigint;
  v_out text;
begin
  v_job := pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, p_status, pg_temp.privs('s3', 's4'),
                          jsonb_build_object('target_repository_id', pg_temp.r('target')));
  if p_lease is not null then
    perform pg_temp.lease('target', p_lease, p_until);
  end if;
  begin
    v_out := pg_temp.try((select sql from fx_change where label = p_change));
    v_out := v_out || ' ' || pg_temp.status(v_job);
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  delete from public.repository_seed_jobs where id = v_job;
  delete from public.repository_git_leases;
  return v_out;
end $$;
select pg_temp.check(format('5e %s cancels a %s job', c.label, s), r.out = 'ok cancelled target_membership_changed', r.out)
from fx_change c, unnest(array['pending', 'waiting_for_target', 'waiting_for_repo', 'pr_opened']) s
cross join lateral pg_temp.after_change(c.label, s, null, null) r(out);
select pg_temp.check('5f a running job is left for its worker', r.out = 'ok running', r.out) from pg_temp.after_change('joining', 'running', null, null) r(out);
select pg_temp.check('5g an expired seed lease blocks nothing', r.out = 'ok cancelled target_membership_changed', r.out)
from pg_temp.after_change('leaving', 'pending', 'seed_repo_from_source', '-1 second') r(out);
select pg_temp.check('5h nor does another operation''s lease', r.out = 'ok cancelled target_membership_changed', r.out)
from pg_temp.after_change('leaving', 'pending', 'sync_repo_to_handout', '2 minutes') r(out);

update j set id = pg_temp.mk_job('main', 'source', null, 's6', 'pending', pg_temp.privs('s6')) where name = 'solo';
insert into j values ('other', pg_temp.mk_job('main', 'source', null, 's5', 'pending', pg_temp.privs('s5')));
select pg_temp.try((select sql from fx_change where label = 'joining'));
select pg_temp.check('5i joining a group cancels the student''s own job, and only theirs',
  pg_temp.status(pg_temp.j('solo')) = 'cancelled target_membership_changed' and pg_temp.status(pg_temp.j('other')) = 'pending');
delete from public.assignment_groups_members where profile_id = pg_temp.priv('s6');

-- Enrollment changes, for a member of the target group and for a student with their own repository.
create function pg_temp.enroll_sql(p_student text, p_set text) returns text language sql as $$
  select format('update public.user_roles set %s where private_profile_id = %L', p_set, pg_temp.priv(p_student))
$$;
create function pg_temp.after_enroll(p_solo boolean, p_set text, p_status text, p_lease text, p_until interval, p_user text default null) returns text
language plpgsql as $$
declare
  v_repo text := case when p_solo then 'solo-s6' else 'target' end;
  v_job bigint := pg_temp.mk_job('main', 'source', case when not p_solo then pg_temp.g('main', 'target') end, case when p_solo then 's6' end, p_status,
    case when p_solo then pg_temp.privs('s6') else pg_temp.privs('s3', 's4') end, jsonb_build_object('target_repository_id', pg_temp.r(v_repo)));
  v_out text;
begin
  if p_lease is not null then
    perform pg_temp.lease(v_repo, p_lease, p_until);
  end if;
  begin
    v_out := pg_temp.try(pg_temp.enroll_sql(case when p_solo then 's6' else 's4' end, p_set), p_user);
    v_out := v_out || ' ' || pg_temp.status(v_job);
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  delete from public.repository_seed_jobs where id = v_job;
  delete from public.repository_git_leases;
  return v_out;
end $$;
select pg_temp.check(format('5m %s is refused while the %s repository is seeded', c.change, case when solo then 'student''s own' else 'group''s' end),
  r.out like '55P03%[seed_in_progress] running', r.out)
from (values ('disabled = true'), ('role = ''grader''')) c(change), unnest(array[true, false]) solo
cross join lateral pg_temp.after_enroll(solo, c.change, 'running', 'seed_repo_from_source', '2 minutes') r(out);
select pg_temp.check('5n for an instructor too', r.out like '55P03%[seed_in_progress] running', r.out)
from pg_temp.after_enroll(false, 'disabled = true', 'running', 'seed_repo_from_source', '2 minutes', 'instr') r(out);
select pg_temp.check('5o an update that changes neither is allowed', r.out = 'ok running', r.out)
from pg_temp.after_enroll(false, 'disabled = disabled, role = role', 'running', 'seed_repo_from_source', '2 minutes') r(out);
select pg_temp.check(format('5p %s cancels a %s job for a %s', c.change, s, case when solo then 'student' else 'group' end),
  r.out = 'ok cancelled target_membership_changed', r.out)
from (values ('disabled = true'), ('role = ''grader''')) c(change), unnest(array[true, false]) solo,
     unnest(array['pending', 'waiting_for_target', 'waiting_for_repo', 'pr_opened']) s
cross join lateral pg_temp.after_enroll(solo, c.change, s, null, null) r(out);
select pg_temp.check('5q ' || v.label, r.out = v.expected, r.out)
from (values ('a running job is left for its worker', 'running', null, null, 'ok running'),
             ('an expired seed lease blocks nothing', 'pending', 'seed_repo_from_source', '-1 second', 'ok cancelled target_membership_changed'),
             ('nor does another operation''s lease', 'pending', 'sync_repo_to_handout', '2 minutes', 'ok cancelled target_membership_changed')
) v(label, status, lease, until, expected)
cross join lateral pg_temp.after_enroll(false, 'disabled = true', v.status, v.lease, v.until::interval) r(out);
-- Enrolling a dropped member again adds a recipient nobody approved.
update public.user_roles set disabled = true where private_profile_id = pg_temp.priv('s4');
update j set id = pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, 'pending', pg_temp.privs('s3'), jsonb_build_object('target_repository_id', pg_temp.r('target')))
where name = 'group';
select pg_temp.lease('target', 'seed_repo_from_source', '2 minutes');
select pg_temp.check('5r enrolling a dropped member again is refused during the seed', r.out like '55P03%', r.out)
from pg_temp.try(pg_temp.enroll_sql('s4', 'disabled = false')) r(out);
select pg_temp.check('5s a student of another group is not affected', pg_temp.try(pg_temp.enroll_sql('s1', 'disabled = true')) = 'ok');
select pg_temp.try(pg_temp.enroll_sql('s1', 'disabled = false'));
delete from public.repository_git_leases;
select pg_temp.check('5t and without a lease it cancels the job', pg_temp.try(pg_temp.enroll_sql('s4', 'disabled = false')) = 'ok');
select pg_temp.check('5u so it is', pg_temp.status(pg_temp.j('group')) = 'cancelled target_membership_changed', pg_temp.status(pg_temp.j('group')));

-- Archiving. The members leave with the trigger off, so that only archiving can cancel the job.
select pg_temp.mk_group('main', 'ends', 's6');
select pg_temp.mk_repo('main', 'ends', pg_temp.g('main', 'ends'), null, true);
update j set id = pg_temp.mk_job('main', 'source', pg_temp.g('main', 'ends'), null, 'pending', pg_temp.privs('s6')) where name = 'group';
update public.assignment_group_transitions set target_group_ids = array[pg_temp.g('main', 'ends')] where assignment_id = pg_temp.a('main');
set constraints all immediate;
alter table public.assignment_groups_members disable trigger cancel_superseded_seed_jobs_on_membership_change;
delete from public.assignment_groups_members where assignment_group_id = pg_temp.g('main', 'ends');
alter table public.assignment_groups_members enable trigger cancel_superseded_seed_jobs_on_membership_change;
set constraints all deferred;
select pg_temp.check('5j (setup) the job is still pending', pg_temp.status(pg_temp.j('group')) = 'pending');
select pg_temp.check('5k the group is archived', public.dissolve_or_archive_empty_assignment_group(pg_temp.g('main', 'ends'), 'split', pg_temp.privs('s6')) = 'archived');
select pg_temp.check('5l which cancels its job', pg_temp.status(pg_temp.j('group')) = 'cancelled target_membership_changed', pg_temp.status(pg_temp.j('group')));
delete from public.repository_seed_jobs;

-- ---------------------------------------------------------------------------------------------
-- 6. Waking jobs
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_group('main', 'wake', 's6');
update j set id = pg_temp.mk_job('main', 'source', pg_temp.g('main', 'wake'), null, 'waiting_for_target', pg_temp.privs('s6')) where name = 'group';
select pg_temp.mk_repo('main', 'wake', pg_temp.g('main', 'wake'), null, false);
select pg_temp.check('6a an unready repository binds the job without queueing it',
  (select status = 'waiting_for_repo' and target_repository_id = pg_temp.r('wake') from public.repository_seed_jobs where id = pg_temp.j('group'))
  and pg_temp.msgs(pg_temp.j('group')) = 0);

select pg_temp.flag('false');
update public.repositories set is_github_ready = true where id = pg_temp.r('wake');
select pg_temp.check('6b with seeding off a ready repository wakes nothing',
  pg_temp.status(pg_temp.j('group')) = 'waiting_for_repo' and pg_temp.msgs(pg_temp.j('group')) = 0);
create temp table fx_off as select public.seed_repair_sweep() as woken;
select pg_temp.check('6c nor does the sweep', (select woken = 0 from fx_off) and pg_temp.status(pg_temp.j('group')) = 'waiting_for_repo');

select pg_temp.flag('true');
update public.repositories set is_github_ready = false where id = pg_temp.r('wake');
update public.repositories set is_github_ready = true where id = pg_temp.r('wake');
select pg_temp.check('6d with seeding on it makes the job pending and queues one message',
  pg_temp.status(pg_temp.j('group')) = 'pending' and pg_temp.msgs(pg_temp.j('group')) = 1, pg_temp.status(pg_temp.j('group')));
select pg_temp.check('6e the message names the job, class and repository',
  (select message @> jsonb_build_object('method', 'seed_repo_from_source', 'seed_job_id', pg_temp.j('group'), 'class_id', pg_temp.cls(),
     'repo_id', pg_temp.r('wake'), 'args', jsonb_build_object('seed_job_id', pg_temp.j('group')))
   from pgmq.q_repository_seed where message->>'seed_job_id' = pg_temp.j('group')::text));
update public.repositories set is_github_ready = false where id = pg_temp.r('wake');
update public.repositories set is_github_ready = true where id = pg_temp.r('wake');
select pg_temp.check('6f becoming ready again queues no second message', pg_temp.msgs(pg_temp.j('group')) = 1);

-- A student's own repository on Forgejo, ready from the start.
select pg_temp.mk_group('fj', 'source', 's1');
select pg_temp.mk_repo('fj', 'fj-source', pg_temp.g('fj', 'source'), null, true);
update j set id = pg_temp.mk_job('fj', 'fj-source', null, 's2', 'waiting_for_target', pg_temp.privs('s2')) where name = 'solo';
update j set id = pg_temp.mk_job('fj', 'fj-source', null, 's3', 'waiting_for_target', pg_temp.privs('s3')) where name = 'other';
select pg_temp.mk_repo('fj', 'fj-s2', null, 's2', true);
select pg_temp.check('6g a repository inserted ready wakes its student''s job, and only that',
  (select status = 'pending' and target_repository_id = pg_temp.r('fj-s2') from public.repository_seed_jobs where id = pg_temp.j('solo'))
  and pg_temp.msgs(pg_temp.j('solo')) = 1 and pg_temp.status(pg_temp.j('other')) = 'waiting_for_target');

-- Stranded: ready while seeding was off, never bound.
select pg_temp.flag('false');
select pg_temp.mk_repo('fj', 'fj-s3', null, 's3', true);
select pg_temp.flag('true');
select pg_temp.lease('source', 'sync_repo_to_handout', '-2 hours'), pg_temp.lease('target', 'sync_repo_to_handout', '-1 minute'),
       pg_temp.lease('wake', 'sync_repo_to_handout', '2 minutes');
create temp table fx_on as select public.seed_repair_sweep() as woken;
select pg_temp.check('6h the sweep wakes a stranded job once',
  (select woken = 1 from fx_on) and pg_temp.status(pg_temp.j('other')) = 'pending' and pg_temp.msgs(pg_temp.j('other')) = 1
  and (select target_repository_id = pg_temp.r('fj-s3') from public.repository_seed_jobs where id = pg_temp.j('other')));
create temp table fx_again as select public.seed_repair_sweep() as woken;
select pg_temp.check('6i and not again', (select woken = 0 from fx_again) and pg_temp.msgs(pg_temp.j('other')) = 1);
select pg_temp.check('6j the sweep removes only leases that expired over an hour ago',
  (select array_agg(repository_id order by repository_id) = array(select unnest(array[pg_temp.r('target'), pg_temp.r('wake')]) order by 1)
   from public.repository_git_leases));
select pg_temp.check('6k the sweep is scheduled every 5 minutes',
  not exists (select 1 from pg_extension where extname = 'pg_cron')
  or pg_temp.try($$select count(*) from cron.job where jobname = 'seed-repair-sweep' and schedule = '*/5 * * * *'$$) = '1');
delete from public.repository_git_leases;
delete from public.repository_seed_jobs;

-- ---------------------------------------------------------------------------------------------
-- 7. Queue functions
-- ---------------------------------------------------------------------------------------------
select pgmq.purge_queue('repository_seed'), pgmq.purge_queue('repository_seed_dlq');
insert into j select 'q' || n, pg_temp.mk_job('main', 'source', pg_temp.g('main', 'target'), null, case n when 4 then 'completed' else 'running' end,
  pg_temp.privs('s3', 's4'), jsonb_build_object('mode', 'import_branch', 'source_repository_id', r))
from (values (1, pg_temp.r('source')), (2, pg_temp.r('solo-s5')), (3, pg_temp.r('solo-s6')), (4, pg_temp.r('source'))) v(n, r);
select public._enqueue_repository_seed_job(id) from j where name in ('q1', 'q2', 'q3', 'q4') order by name;
-- A sent message is visible from clock_timestamp(), which is after now() in this transaction.
update pgmq.q_repository_seed set enqueued_at = now() - interval '90 seconds', vt = now();
select pg_temp.check('7a the metrics count and age waiting messages',
  (select repository_seed_queue_size = 4 and repository_seed_oldest_seconds = 90 and repository_seed_dlq_queue_size = 0
      and repository_seed_dlq_oldest_seconds = 0 and handout_sync_queue_size is not null
   from public.get_async_queue_sizes()));

create temp table m(name text, msg_id bigint, read_ct integer, message jsonb);
grant all on m to service_role;
select pg_temp.svc('insert into m (msg_id, read_ct, message) select msg_id, read_ct, message from pgmq_public.seed_worker_read(60, 10)');
update m set name = j.name from j where m.message->>'seed_job_id' = j.id::text;
create function pg_temp.w(p_fn text, p_msg text, p_read_ct integer, p_rest text default '') returns text language sql as $$
  select pg_temp.svc(format('select pgmq_public.seed_worker_%s(%s, %s%s)', p_fn, msg_id, p_read_ct, p_rest)) from m where name = p_msg
$$;
create function pg_temp.queued(p_msg text) returns boolean language sql as $$
  select exists (select 1 from pgmq.q_repository_seed q join m on m.msg_id = q.msg_id where m.name = p_msg)
$$;
select pg_temp.check('7b reading claims every message', (select count(*) = 4 and min(read_ct) = 1 from m)
  and (select repository_seed_queue_size = 0 from public.get_async_queue_sizes()));
select pg_temp.check('7c a lost claim can''t extend, ack, requeue or dead-letter',
  pg_temp.w('set_vt', 'q1', 2, ', 60') = 'false' and pg_temp.w('ack', 'q1', 2) = 'not_owner'
  and pg_temp.w('requeue', 'q1', 2, ', ''{}'', 0') = 'not_owner' and pg_temp.w('dead_letter', 'q1', 2, ', ''{}'', ''x''') = 'not_owner'
  and pg_temp.queued('q1') and pg_temp.status(pg_temp.j('q1')) = 'running');
select pg_temp.check('7d the holder extends its claim', pg_temp.w('set_vt', 'q1', 1, ', 600') = 'true');
select pg_temp.check('7d2 and stays claimed until then',
  (select vt > clock_timestamp() + interval '9 minutes' from pgmq.q_repository_seed q join m on m.msg_id = q.msg_id where m.name = 'q1'));
select pg_temp.check('7e ack archives the message', pg_temp.w('ack', 'q1', 1) = 'acked');
select pg_temp.check('7f requeue sends a delayed replacement', pg_temp.w('requeue', 'q2', 1, format(', %L, 30', (select message || '{"retry_count": 1}' from m where name = 'q2'))) = 'requeued');
select pg_temp.check('7g both are archived, and one replacement waits', not pg_temp.queued('q1') and not pg_temp.queued('q2')
  and (select count(*) = 2 from pgmq.a_repository_seed a join m on m.msg_id = a.msg_id where m.name in ('q1', 'q2'))
  and (select count(*) = 1 and bool_and(read_ct = 0 and vt > now() + interval '20 seconds') from pgmq.q_repository_seed
       where message @> jsonb_build_object('seed_job_id', pg_temp.j('q2'), 'retry_count', 1)));
select pg_temp.check('7h dead-lettering moves the message', pg_temp.w('dead_letter', n, 1, format(', %L, ''gave up''', (select message from m where name = n))) = 'dead_lettered')
from unnest(array['q3', 'q4']) n;
select pg_temp.check('7i and fails its job', (select status = 'failed' and error = 'gave up' and completed_at is not null from public.repository_seed_jobs where id = pg_temp.j('q3')));
select pg_temp.check('7j but not one that had finished', pg_temp.status(pg_temp.j('q4')) = 'completed');
update pgmq.q_repository_seed_dlq set vt = now();
select pg_temp.check('7k the metrics count dead letters', (select repository_seed_dlq_queue_size = 2 from public.get_async_queue_sizes()));
select pgmq.send('repository_seed', '{"seed_job_id": "not a number"}'::jsonb);
delete from m;
select pg_temp.svc('insert into m (name, msg_id, read_ct, message) select ''bad'', msg_id, read_ct, message from pgmq_public.seed_worker_read(60, 1)');
create function pg_temp.dead_letter_keeps(p_status text) returns boolean language plpgsql as $$
declare
  v_msg bigint;
begin
  update public.repository_seed_jobs set status = p_status, error = 'kept' where id = pg_temp.j('q4');
  select pgmq.send('repository_seed', jsonb_build_object('seed_job_id', pg_temp.j('q4'))) into v_msg;
  update pgmq.q_repository_seed set read_ct = 1 where msg_id = v_msg;
  return pg_temp.svc(format('select pgmq_public.seed_worker_dead_letter(%s, 1, %L, ''gave up'')', v_msg,
                            jsonb_build_object('seed_job_id', pg_temp.j('q4')))) = 'dead_lettered'
    and (select status = p_status and error = 'kept' from public.repository_seed_jobs where id = pg_temp.j('q4'));
end $$;
select pg_temp.check('7k2 dead-lettering keeps the outcome ' || s, pg_temp.dead_letter_keeps(s))
from unnest(array['completed', 'skipped_unchanged', 'cancelled', 'failed', 'target_diverged', 'handout_conflict', 'pr_merged_modified']) s;
select pg_temp.check('7l a message without a usable job id is dead-lettered too', pg_temp.w('dead_letter', 'bad', 1, ', ''{"seed_job_id": "not a number"}'', ''bad''') = 'dead_lettered');
select pgmq.purge_queue('repository_seed'), pgmq.purge_queue('repository_seed_dlq');
delete from public.repository_seed_jobs;

-- ---------------------------------------------------------------------------------------------
-- 8. The handout sync after a seed
-- ---------------------------------------------------------------------------------------------
create function pg_temp.post_sync(p_repo text) returns text language sql as $$
  select pg_temp.svc(format('select public.enqueue_post_seed_handout_sync(%s)', pg_temp.r(p_repo)))
$$;
create function pg_temp.syncs(p_queue text, p_repo text) returns bigint language plpgsql as $$
declare
  v_n bigint;
begin
  execute format('select count(*) from pgmq.q_%I where message->>''method'' = ''sync_repo_to_handout'' and message->''args''->>''repository_id'' = %L', p_queue, pg_temp.r(p_repo)) into v_n;
  return v_n;
end $$;
update public.system_settings set value = '{"engine": "rest", "shadow": false}' where key = 'handout_sync_engine';
update public.repositories set synced_handout_sha = 'handout-1', desired_handout_sha = null where id = pg_temp.r('target');
select pg_temp.check('8a a seeded repository behind the handout gets a sync', pg_temp.post_sync('target') = 'true');
select pg_temp.check('8b on the queue the setting names, and it now wants the handout', pg_temp.syncs('async_calls', 'target') = 1
  and pg_temp.syncs('handout_sync', 'target') = 0 and (select desired_handout_sha = 'handout-2' from public.repositories where id = pg_temp.r('target')));
select pg_temp.check('8c a second call does nothing', pg_temp.post_sync('target') = 'false');
select pg_temp.check('8d and queues no second message', pg_temp.syncs('async_calls', 'target') = 1);

-- The same message queue_repository_syncs sends.
create temp table fx_env as select message from pgmq.q_async_calls where message->'args'->>'repository_id' = pg_temp.r('target')::text;
delete from pgmq.q_async_calls where message->'args'->>'repository_id' = pg_temp.r('target')::text;
update public.repositories set desired_handout_sha = null where id = pg_temp.r('target');
select pg_temp.try(format('select public.queue_repository_syncs(array[%s]::bigint[])', pg_temp.r('target')), 'instr');
select pg_temp.check('8e the message equals the one an instructor''s sync sends',
  (select message from fx_env) = (select message from pgmq.q_async_calls where message->'args'->>'repository_id' = pg_temp.r('target')::text));
update public.repositories set desired_handout_sha = null where id = pg_temp.r('target');
select pg_temp.check('8f a waiting sync is enough', pg_temp.post_sync('target') = 'true');
select pg_temp.check('8g so none is added', pg_temp.syncs('async_calls', 'target') = 1);
update public.repositories set desired_handout_sha = null where id = pg_temp.r('target');
update pgmq.q_async_calls set read_ct = 1, vt = clock_timestamp() + interval '1 minute' where message->'args'->>'repository_id' = pg_temp.r('target')::text;
select pg_temp.check('8h one a worker has claimed is not', pg_temp.post_sync('target') = 'true');
select pg_temp.check('8i so one is added', pg_temp.syncs('async_calls', 'target') = 2);

-- A seed that left the handout unknown. The waiting sync starts from handout-1, which the repository no longer has.
create function pg_temp.waiting_from(p_from text) returns void language sql as $$
  update pgmq.q_async_calls set read_ct = 0, vt = clock_timestamp(), message = jsonb_set(message, '{args,from_sha}', to_jsonb(p_from), true)
  where message->'args'->>'repository_id' = pg_temp.r('target')::text
$$;
delete from pgmq.q_async_calls where message->'args'->>'repository_id' = pg_temp.r('target')::text
  and msg_id <> (select min(msg_id) from pgmq.q_async_calls where message->'args'->>'repository_id' = pg_temp.r('target')::text);
select pg_temp.waiting_from('handout-1');
update public.repositories set synced_handout_sha = null, desired_handout_sha = null where id = pg_temp.r('target');
select pg_temp.check('8i2 a waiting sync from a known handout is not enough for an unknown one', pg_temp.post_sync('target') = 'true');
select pg_temp.check('8i3 so one without a start is added', pg_temp.syncs('async_calls', 'target') = 2
  and (select count(*) = 1 from pgmq.q_async_calls where message->'args'->>'repository_id' = pg_temp.r('target')::text
         and message->'args'->'from_sha' = 'null'::jsonb and message->'args'->>'to_sha' = 'handout-2'));
update public.repositories set desired_handout_sha = null where id = pg_temp.r('target');
select pg_temp.check('8i4 which is enough the next time', pg_temp.post_sync('target') = 'true');
select pg_temp.check('8i5 so none is added', pg_temp.syncs('async_calls', 'target') = 2);

update public.system_settings set value = '{"engine": "git"}' where key = 'handout_sync_engine';
select pg_temp.check('8j the git engine''s queue is used when chosen', pg_temp.post_sync('wake') = 'true');
select pg_temp.check('8k and only that queue', pg_temp.syncs('handout_sync', 'wake') = 1 and pg_temp.syncs('async_calls', 'wake') = 0);
select pg_temp.check('8l a Forgejo repository is skipped', pg_temp.post_sync('fj-s2') = 'false'
  and pg_temp.meta('fj-s2') like '-,-,-,-,%');
select pg_temp.check('8m so is an archived group''s', pg_temp.post_sync('ends') = 'false');
update public.assignments set latest_template_sha = null where id = pg_temp.a('main');
select pg_temp.check('8n and one without a handout commit', pg_temp.post_sync('source') = 'false');
update public.assignments set latest_template_sha = 'handout-2' where id = pg_temp.a('main');

-- ---------------------------------------------------------------------------------------------
-- 9. Delete paths
-- ---------------------------------------------------------------------------------------------
-- What makes seeding active for a job and its target repository.
-- An unstarted job (repo_only) is active for deleting a repository, not for deleting the whole assignment.
create temp table fx_active(label text primary key, col text, value text, repo_only boolean default false);
insert into fx_active values ('a running job', 'status', 'running'), ('an open seed PR', 'status', 'pr_opened'),
  ('a reserved run', 'submission_dispatch_status', 'reserved'), ('a dispatched run', 'submission_dispatch_status', 'dispatched'),
  ('an ingesting run', 'submission_dispatch_status', 'ingesting'), ('a claimed message', 'message', ''), ('a live lease', 'lease', '');
insert into fx_active select 'a ' || s || ' job', 'status', s, true from unnest(array['pending', 'waiting_for_target', 'waiting_for_repo']) s;
-- Makes it active, runs p_sql, and puts everything back.
create function pg_temp.while_active(p_label text, p_job bigint, p_repo text, p_sql text, p_user text default null) returns text language plpgsql as $$
declare
  v_active fx_active;
  v_out text;
begin
  select * into strict v_active from fx_active where label = p_label;
  begin
    if v_active.col = 'message' then
      perform public._enqueue_repository_seed_job(p_job);
      update pgmq.q_repository_seed set read_ct = 1, vt = clock_timestamp() + interval '1 minute' where message->>'seed_job_id' = p_job::text;
    elsif v_active.col = 'lease' then
      perform pg_temp.lease(p_repo, 'sync_repo_to_handout', '1 minute');
    else
      execute format('update public.repository_seed_jobs set %I = %L where id = %s', v_active.col, v_active.value, p_job);
    end if;
    v_out := pg_temp.try(p_sql, p_user);
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    return v_out;
  end;
end $$;

-- delete_repository_rows, for a repository that is a job's target and one that is its source.
select pg_temp.mk_repo('main', 'gone-source', null, 's1', true), pg_temp.mk_repo('main', 'gone-target', null, 's2', true);
insert into j values ('gone', pg_temp.mk_job('main', 'gone-source', null, 's2', 'failed', pg_temp.privs('s2'), jsonb_build_object('target_repository_id', pg_temp.r('gone-target'))));
select pg_temp.check(format('9a delete_repository_rows refuses the %s: %s', side, a.label), r.out like '55006%', r.out)
from fx_active a, unnest(array['gone-target', 'gone-source']) side
cross join lateral pg_temp.while_active(a.label, pg_temp.j('gone'), side, format('select public.delete_repository_rows(array[%s]::bigint[])', pg_temp.r(side)), 'service_role') r(out);
select public._enqueue_repository_seed_job(pg_temp.j('gone'));
select pg_temp.lease('gone-target', 'seed_repo_from_source', '-1 minute');
select pg_temp.check('9b it deletes a finished job, its expired lease and its waiting message',
  pg_temp.svc(format('select public.delete_repository_rows(array[%s]::bigint[])', pg_temp.r('gone-target'))) = '1');
select pg_temp.check('9c nothing is left', pg_temp.r('gone-target') is null and pg_temp.status(pg_temp.j('gone')) is null and pg_temp.msgs(pg_temp.j('gone')) = 0);

-- cleanup_individual_repositories_for_assignment
select pg_temp.mk_group('indiv', 'source', 's1');
select pg_temp.mk_repo('indiv', 'indiv-source', pg_temp.g('indiv', 'source'), null, true), pg_temp.mk_repo('indiv', 'indiv-s2', null, 's2', true);
create temp table fx_s(name text primary key, id bigint);
create function pg_temp.mk_submission(p_name text, p_repo text) returns void language sql as $$
  with s as (
    insert into public.submissions (assignment_id, class_id, assignment_group_id, profile_id, repository_id, sha, repository, run_attempt, run_number)
    select assignment_id, class_id, assignment_group_id, profile_id, id, 'sha-' || p_name, repository, 1, 1 from public.repositories where id = pg_temp.r(p_repo)
    returning id
  ) insert into fx_s select p_name, id from s
$$;
select pg_temp.mk_submission('indiv-source', 'indiv-source'), pg_temp.mk_submission('indiv-s2', 'indiv-s2');
create function pg_temp.s(n text) returns bigint language sql as $$ select id from fx_s where name = n $$;
insert into j values ('indiv', pg_temp.mk_job('indiv', 'indiv-source', null, 's2', 'completed', pg_temp.privs('s2'), jsonb_build_object(
  'target_repository_id', pg_temp.r('indiv-s2'), 'source_submission_id', pg_temp.s('indiv-source'), 'resulting_submission_id', pg_temp.s('indiv-s2'))));
create function pg_temp.cleanup_indiv() returns text language sql as $$
  select format('select public.cleanup_individual_repositories_for_assignment(%s, %s)->''summary''->>''repositories_deleted''', pg_temp.cls(), pg_temp.a('indiv'))
$$;
select pg_temp.check('9d cleanup_individual_repositories refuses: ' || a.label, r.out like '55006%', r.out)
from fx_active a cross join lateral pg_temp.while_active(a.label, pg_temp.j('indiv'), 'indiv-s2', pg_temp.cleanup_indiv(), 'instr') r(out);
select pg_temp.check('9e it deletes a finished job with the repository and submission', r.out = '1', r.out) from pg_temp.try(pg_temp.cleanup_indiv(), 'instr') r(out);
select pg_temp.check('9f only the student''s submission is gone', pg_temp.status(pg_temp.j('indiv')) is null
  and (select array_agg(id) = array[pg_temp.s('indiv-source')] from public.submissions where assignment_id = pg_temp.a('indiv')));

-- cleanup_unprovisioned_repositories, which delegates to delete_repository_rows.
select pg_temp.mk_repo('unprov', 'unprov-source', null, 's1', true), pg_temp.mk_repo('unprov', 'unprov-s2', null, 's2', false);
update public.repositories set creation_error = 'Repository creation failed and the job was dead-lettered' where id = pg_temp.r('unprov-s2');
insert into public.async_worker_dlq_messages (original_msg_id, method, envelope, error_message, error_type, retry_count, class_id)
values (1, 'create_repo', jsonb_build_object('repo_id', pg_temp.r('unprov-s2')::text, 'args', '{}'::jsonb), 'x', 'x', 5, pg_temp.cls());
update public.assignments set repo_mode = 'none', template_repo = null, protect_block_force_push = false where id = pg_temp.a('unprov');
insert into j values ('unprov', pg_temp.mk_job('unprov', 'unprov-source', null, 's2', 'cancelled', pg_temp.privs('s2'), jsonb_build_object('target_repository_id', pg_temp.r('unprov-s2'))));
select pg_temp.check('9g cleanup_unprovisioned_repositories refuses: ' || a.label, r.out like '55006%', r.out)
from fx_active a cross join lateral pg_temp.while_active(a.label, pg_temp.j('unprov'), 'unprov-s2', format('select public.cleanup_unprovisioned_repositories(%s)', pg_temp.a('unprov')), 'instr') r(out);
select pg_temp.check('9h it deletes a cancelled job with the repository', r.out = '1', r.out)
from pg_temp.try(format('select public.cleanup_unprovisioned_repositories(%s)', pg_temp.a('unprov')), 'instr') r(out);
select pg_temp.check('9i and keeps the source repository', pg_temp.status(pg_temp.j('unprov')) is null and pg_temp.r('unprov-source') is not null);

-- delete_assignment_with_all_data
select pg_temp.mk_group('del', 'source', 's1', 's2'), pg_temp.mk_group('del', 'target', 's3');
select pg_temp.mk_repo('del', 'del-source', pg_temp.g('del', 'source'), null, true), pg_temp.mk_repo('del', 'del-target', pg_temp.g('del', 'target'), null, true);
select pg_temp.mk_submission('del-source', 'del-source'), pg_temp.mk_submission('del-target', 'del-target');
insert into j values
  ('del-done', pg_temp.mk_job('del', 'del-source', pg_temp.g('del', 'target'), null, 'completed', pg_temp.privs('s3'), jsonb_build_object(
    'target_repository_id', pg_temp.r('del-target'), 'source_submission_id', pg_temp.s('del-source'), 'resulting_submission_id', pg_temp.s('del-target'),
    'submission_dispatch_status', 'completed', 'triggered_by_profile_id', pg_temp.priv('instr')))),
  ('del-waiting', pg_temp.mk_job('del', 'del-source', null, 's4', 'waiting_for_target', pg_temp.privs('s4'))),
  ('del-pending', pg_temp.mk_job('del', 'del-source', null, 's5', 'pending', pg_temp.privs('s5'))),
  ('del-unready', pg_temp.mk_job('del', 'del-source', null, 's6', 'waiting_for_repo', pg_temp.privs('s6')));
create function pg_temp.delete_del() returns text language sql as $$
  select format('select public.delete_assignment_with_all_data(%s, %s)->>''success''', pg_temp.a('del'), pg_temp.cls())
$$;
select pg_temp.check('9j delete_assignment_with_all_data refuses: ' || a.label, r.out like '55006%', r.out)
from fx_active a cross join lateral pg_temp.while_active(a.label, pg_temp.j('del-done'), 'del-target', pg_temp.delete_del(), 'service_role') r(out)
where not a.repo_only;
select public._enqueue_repository_seed_job(pg_temp.j(n)) from unnest(array['del-done', 'del-waiting', 'del-pending', 'del-unready']) n;
select pgmq.send('repository_seed', '{"seed_job_id": 0}'::jsonb);
select pg_temp.lease('del-target', 'seed_repo_from_source', '-1 minute');
select pg_temp.check('9k it deletes an assignment whose jobs are finished or never started', r.out = 'true', r.out) from pg_temp.svc(pg_temp.delete_del()) r(out);
select pg_temp.check('9l with the jobs, leases and waiting messages', not exists (select 1 from public.assignments where id = pg_temp.a('del'))
  and (select bool_and(pg_temp.status(id) is null and pg_temp.msgs(id) = 0) and count(*) = 4 from j where name like 'del-%')
  and not exists (select 1 from public.repository_git_leases));
select pg_temp.check('9m and leaves other jobs'' messages', pg_temp.msgs(0) = 1);

-- ---------------------------------------------------------------------------------------------
-- 10. Medium #10: identical copy_groups_from_assignment re-copy must NOT cancel pending seed jobs
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_assignment('copy-src'), pg_temp.mk_assignment('copy-dst');
with t as (
  insert into public.assignment_group_transitions (class_id, assignment_id, transition_type, actor_user_id)
  values (pg_temp.cls(), pg_temp.a('copy-dst'), 'split_to_groups', (select user_id from fx_u where name = 'instr'))
  returning assignment_id, id
) insert into fx_t select * from t;
select pg_temp.mk_group('copy-src', 'team-alpha', 's1', 's2');
create temp table fx_copy_out(step text, out text);
insert into fx_copy_out select 'first', pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)', pg_temp.cls(), pg_temp.a('copy-src'), pg_temp.a('copy-dst')), 'instr');
select pg_temp.mk_repo('copy-src', 'copy-src-repo', pg_temp.g('copy-src', 'team-alpha'), null, true);
select pg_temp.mk_repo('copy-dst', 'copy-dst-repo',
  (select id from public.assignment_groups where assignment_id = pg_temp.a('copy-dst') and name = 'team-alpha' and archived_at is null),
  null, true);
insert into j values ('copy-pending', pg_temp.mk_job('copy-dst', 'copy-src-repo',
  (select id from public.assignment_groups where assignment_id = pg_temp.a('copy-dst') and name = 'team-alpha' and archived_at is null),
  null, 'pending', pg_temp.privs('s1', 's2'), jsonb_build_object('target_repository_id', pg_temp.r('copy-dst-repo'))));
insert into j values ('copy-pending-import', pg_temp.mk_job('copy-dst', 'copy-src-repo',
  (select id from public.assignment_groups where assignment_id = pg_temp.a('copy-dst') and name = 'team-alpha' and archived_at is null),
  null, 'pending', pg_temp.privs('s1', 's2'), jsonb_build_object('mode', 'import_branch', 'target_repository_id', pg_temp.r('copy-dst-repo'))));
create temp table fx_copy_members_before as
  select id, profile_id from public.assignment_groups_members
  where assignment_id = pg_temp.a('copy-dst') order by id;
-- Identical re-copy: same roster, no membership change.
insert into fx_copy_out select 'second', pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)', pg_temp.cls(), pg_temp.a('copy-src'), pg_temp.a('copy-dst')), 'instr');
select pg_temp.check('10a Medium #10: identical copy_groups_from_assignment re-copy succeeds, keeps member row ids and pending seed/import jobs',
  (select out !~ '^[0-9A-Z]{5}: ' and (out::jsonb->>'groups_processed')::int = 1 and (out::jsonb->>'members_copied')::int = 2 from fx_copy_out where step = 'first')
  and (select out !~ '^[0-9A-Z]{5}: ' and (out::jsonb->>'groups_processed')::int = 1 and (out::jsonb->>'members_copied')::int = 0 and (out::jsonb->>'memberships_removed')::int = 0 from fx_copy_out where step = 'second')
  and (select array_agg(id order by id) from fx_copy_members_before)
    = (select array_agg(id order by id) from public.assignment_groups_members where assignment_id = pg_temp.a('copy-dst'))
  and pg_temp.status(pg_temp.j('copy-pending')) = 'pending'
  and pg_temp.status(pg_temp.j('copy-pending-import')) = 'pending',
  concat_ws('|',
    (select out from fx_copy_out where step = 'first'),
    (select out from fx_copy_out where step = 'second'),
    pg_temp.status(pg_temp.j('copy-pending')),
    pg_temp.status(pg_temp.j('copy-pending-import'))));

\o
select case when ok then 'PASS' else 'FAIL' end as result, name, coalesce(detail, '') as detail
  from t_result order by seq;
\o /dev/null
do $$
begin
  if exists (select 1 from t_result where not ok) then
    raise exception 'repository-seeding-and-git-leases: % of % checks failed',
      (select count(*) from t_result where not ok), (select count(*) from t_result);
  end if;
end $$;
\o
\echo repository-seeding-and-git-leases: all checks passed
rollback;
