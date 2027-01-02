-- Disposable-database checks for supabase/migrations/20261231160000_publish_assignment_group_transitions.sql
-- (#1278, PR 4, stage 1). Design record: docs/adr/manage-groups-split-merge-ux.md.
--
-- Run against a disposable, fully migrated Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/publish-assignment-group-transitions.sql
-- CI runs it in the "Run group transition SQL tests" step of .github/workflows/deploy.yml.
-- Everything runs in one transaction that is rolled back. Prints a PASS/FAIL line per check, then
-- "publish-assignment-group-transitions: all checks passed"; any failed check raises at the end.
-- Locking between two sessions is in publish-assignment-group-transitions-concurrency.sh.
--
-- Sections:
--   1. who may publish
--   2. the feature gate and the assignment's settings
--   3. the shape of a request, and conflicts inside a batch
--   4. stale previews, sources and replaced repositories
--   5. a split into groups: rows, jobs, queue messages, archiving, permission syncs; replays
--   6. a split into individuals, and a split that keeps some members
--   7. merges and moves
--   8. seed leases and earlier jobs
--   9. cancelling unfinished reviews
--  10. Forgejo
--  11. a batch is published whole or not at all
--  12. the 5 seconds a publish has
--  13. a handout that was verified at an earlier commit
--  14. which retries the page may offer

\set ON_ERROR_STOP on
\set QUIET on
\timing off
\o /dev/null
set client_min_messages = error;
begin;

create temp table t_result(seq serial, name text, ok boolean, detail text);
create function pg_temp.check(p_name text, p_ok boolean, p_detail text default null) returns void
language sql as $$ insert into t_result (name, ok, detail) values (p_name, coalesce(p_ok, false), p_detail) $$;

-- ---------------------------------------------------------------------------------------------
-- Fixture
-- ---------------------------------------------------------------------------------------------
create temp table fx_class as
with c as (
  insert into public.classes (name, slug, github_org, time_zone, features)
  values ('Transition Class', 'trans-' || left(gen_random_uuid()::text, 8), 'test-org-trans', 'America/New_York',
          '[{"name": "cloud-workspaces", "enabled": true}]') returning id, slug
) select * from c;
create function pg_temp.cls() returns bigint language sql as $$ select id from fx_class $$;
create function pg_temp.owner(p_provider text) returns text language sql as $$
  select case when p_provider = 'forgejo' then slug else 'test-org-trans' end from fx_class
$$;

create temp table fx_u(name text primary key, role public.app_role, user_id uuid, priv uuid, pub uuid);
insert into fx_u
select n, case when n like 'instr%' then 'instructor' when n = 'grader' then 'grader' else 'student' end::public.app_role,
       gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
from unnest(array['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 'dropped', 'instr', 'instr2', 'grader']) n;
insert into fx_u values ('admin', 'admin', gen_random_uuid(), null, null), ('outsider', 'student', gen_random_uuid(), null, null);
insert into auth.users (id, email, aud, role)
select user_id, name || '-' || left(user_id::text, 8) || '@trans.test', 'authenticated', 'authenticated' from fx_u;
insert into public.users (user_id, email, name)
select user_id, name || '-' || left(user_id::text, 8) || '@trans.test', name from fx_u on conflict (user_id) do nothing;
update public.users u set github_username = f.name || '-gh' from fx_u f where f.user_id = u.user_id and f.name like 's_';
insert into public.profiles (id, class_id, is_private_profile, name)
select priv, pg_temp.cls(), true, name from fx_u where priv is not null
union all select pub, pg_temp.cls(), false, name || ' (public)' from fx_u where pub is not null;
insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, github_org_confirmed)
select user_id, pg_temp.cls(), role, priv, pub, name like 's_' from fx_u where priv is not null;
insert into public.user_privileges (user_id, class_id, role) select user_id, 0, 'admin' from fx_u where name = 'admin';
create function pg_temp.uid(n text) returns uuid language sql as $$ select user_id from fx_u where name = n $$;
create function pg_temp.priv(n text) returns uuid language sql as $$ select priv from fx_u where name = n $$;
create function pg_temp.sha(t text) returns text language sql as $$ select md5(t) || left(md5(t || '!'), 8) $$;
create function pg_temp.flag(p_value jsonb) returns void language sql as $$
  update public.system_settings set value = p_value where key = 'group_repo_transitions_enabled'
$$;
select pg_temp.flag('true');

-- Assignments are unreleased unless p_over says otherwise, so they create no repositories of their own.
create temp table fx_a(name text primary key, id bigint);
create function pg_temp.a(n text) returns bigint language sql as $$ select id from fx_a where name = n $$;
create function pg_temp.mk_a(p_name text, p_over jsonb default '{}') returns void language plpgsql as $$
declare
  v_id bigint;
  v_provider text := coalesce(p_over->>'provider', 'github');
begin
  with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id)
  insert into public.assignments (class_id, title, slug, due_date, release_date, group_config, repo_mode, submission_mode,
    template_repo, latest_template_sha, git_provider, self_review_setting_id, protect_block_force_push, source_assignment_id)
  select pg_temp.cls(), p_name, p_name, now() + interval '7 days',
    now() + case when p_over ? 'released' then interval '-1 day' else interval '1 day' end,
    coalesce(p_over->>'group_config', 'both')::public.assignment_group_mode,
    coalesce(p_over->>'repo_mode', 'template_only_staff')::public.assignment_repo_mode,
    coalesce(p_over->>'submission_mode', 'push')::public.submission_mode,
    pg_temp.owner(v_provider) || '/handout-' || p_name, 'handout-1', v_provider, s.id,
    coalesce(p_over->>'repo_mode', '') <> 'none', case when p_over->>'repo_mode' = 'fork_from_prior_assignment' then pg_temp.a('gate') end
  from s returning id into v_id;
  insert into fx_a values (p_name, v_id);
end $$;
create function pg_temp.g(p_a text, p_name text) returns bigint language sql as $$
  select id from public.assignment_groups where assignment_id = pg_temp.a(p_a) and name = p_name order by archived_at nulls first limit 1
$$;
create function pg_temp.r(p_a text, p_owner text) returns bigint language sql as $$
  select id from public.repositories where assignment_id = pg_temp.a(p_a)
    and (assignment_group_id = pg_temp.g(p_a, p_owner) or (assignment_group_id is null and profile_id = pg_temp.priv(p_owner)))
$$;
-- The repository of a group or student, '<assignment>-<owner>', made from commit '<assignment>-<owner>-base'.
create function pg_temp.mk_repo(p_a text, p_owner text, p_ready boolean default true) returns void language sql as $$
  insert into public.repositories (class_id, assignment_id, assignment_group_id, profile_id, repository, is_github_ready, git_provider,
    provisioning_base_sha, provisioning_handout_sha, verified_handout_sha, synced_repo_sha)
  select pg_temp.cls(), a.id, pg_temp.g(p_a, p_owner), case when pg_temp.g(p_a, p_owner) is null then pg_temp.priv(p_owner) end,
         pg_temp.owner(a.git_provider) || '/' || p_a || '-' || p_owner, p_ready, a.git_provider,
         pg_temp.sha(p_a || p_owner || 'base'), 'handout-1', 'handout-1', pg_temp.sha(p_a || p_owner || 'base')
  from public.assignments a where a.id = pg_temp.a(p_a)
$$;
-- A group with its members and a ready repository.
create function pg_temp.mk_group(p_a text, p_name text, variadic p_members text[]) returns void language plpgsql as $$
begin
  insert into public.assignment_groups (assignment_id, class_id, name) values (pg_temp.a(p_a), pg_temp.cls(), p_name);
  insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  select pg_temp.g(p_a, p_name), pg_temp.a(p_a), pg_temp.cls(), priv, pg_temp.priv('instr') from fx_u where name = any (p_members);
  if (select repo_mode not in ('none', 'no_submission') from public.assignments where id = pg_temp.a(p_a)) then
    delete from public.repositories where assignment_group_id = pg_temp.g(p_a, p_name);
    perform pg_temp.mk_repo(p_a, p_name);
  end if;
end $$;
-- A new active submission of a group or student, at commit p_sha.
create function pg_temp.submit(p_a text, p_owner text, p_sha text) returns bigint language sql as $$
  insert into public.submissions (assignment_id, class_id, assignment_group_id, profile_id, repository_id, repository, sha, run_number, run_attempt)
  select r.assignment_id, r.class_id, r.assignment_group_id, r.profile_id, r.id, r.repository, pg_temp.sha(p_sha), 1, 1
  from public.repositories r where r.id = pg_temp.r(p_a, p_owner) returning id
$$;
create function pg_temp.active(p_a text, p_owner text) returns bigint language sql as $$
  select public._transition_active_submission_id(pg_temp.a(p_a), pg_temp.g(p_a, p_owner), case when pg_temp.g(p_a, p_owner) is null then pg_temp.priv(p_owner) end)
$$;

-- The plan the page would send for p_spec, from the live state: { type, from: [groups], new: {name: [students]}, into: group,
-- join: [students], alone: [students], stay: [students], solo: [students who are in no group], seed: true }.
-- p_over replaces fields of the result.
create function pg_temp.t(p_a text, p_spec jsonb, p_over jsonb default '{}') returns jsonb language plpgsql as $$
declare
  v_split boolean := p_spec->>'type' like 'split%';
  v_result jsonb;
  v_sources jsonb;
begin
  select jsonb_build_object(
    'client_transition_id', gen_random_uuid(), 'request_fingerprint', 'fp-1', 'transition_type', p_spec->>'type',
    'source_group_ids', (select coalesce(jsonb_agg(pg_temp.g(p_a, x)), '[]') from jsonb_array_elements_text(p_spec->'from') x),
    'new_groups', (select coalesce(jsonb_agg(jsonb_build_object('name', e.key, 'member_ids',
                     (select jsonb_agg(pg_temp.priv(m)) from jsonb_array_elements_text(e.value) m)) order by e.key), '[]') from jsonb_each(p_spec->'new') e),
    'target_group_id', pg_temp.g(p_a, p_spec->>'into'),
    'target_member_ids', (select coalesce(jsonb_agg(pg_temp.priv(m)), '[]') from jsonb_array_elements_text(p_spec->'join') m),
    'target_profile_ids', (select coalesce(jsonb_agg(pg_temp.priv(m)), '[]') from jsonb_array_elements_text(p_spec->'alone') m),
    'stay_member_ids', (select coalesce(jsonb_agg(pg_temp.priv(m)), '[]') from jsonb_array_elements_text(p_spec->'stay') m),
    'expected_source_rosters', (select coalesce(jsonb_object_agg(pg_temp.g(p_a, x), (select coalesce(jsonb_agg(m.profile_id), '[]')
        from public.assignment_groups_members m where m.assignment_group_id = pg_temp.g(p_a, x))), '{}') from jsonb_array_elements_text(p_spec->'from') x),
    'expected_target_rosters', (select coalesce(jsonb_object_agg(pg_temp.g(p_a, x), (select coalesce(jsonb_agg(m.profile_id), '[]')
        from public.assignment_groups_members m where m.assignment_group_id = pg_temp.g(p_a, x))), '{}') from (select p_spec->>'into' x where p_spec ? 'into') i),
    'expected_active_submission_ids', (
      select coalesce(jsonb_object_agg(coalesce('group:' || pg_temp.g(p_a, x), 'profile:' || pg_temp.priv(x)), pg_temp.active(p_a, x)), '{}')
      from (select jsonb_array_elements_text(p_spec->'from') x union all select p_spec->>'into' where p_spec ? 'into'
            union all select jsonb_array_elements_text(p_spec->'alone') union all select jsonb_array_elements_text(p_spec->'solo')) o),
    'preview_target_shas', (
      select coalesce(jsonb_object_agg(coalesce('group:' || pg_temp.g(p_a, x), 'profile:' || pg_temp.priv(x)),
                                       case when r.is_github_ready then r.provisioning_base_sha end), '{}')
      from (select p_spec->>'into' x where p_spec ? 'into' union all select jsonb_array_elements_text(p_spec->'alone')) o
      left join public.repositories r on r.id = pg_temp.r(p_a, x))
  ) into v_result;
  if p_spec ? 'seed' then
    select jsonb_agg(jsonb_build_object(
      'source_repository_id', r.id, 'selected_sha', coalesce(s.sha, pg_temp.sha('head')), 'source_submission_id', s.id,
      'selection_mode', case when s.id is null then 'default_branch_head' else 'active_submission' end,
      'target_destinations', (
        select jsonb_agg(d || jsonb_build_object('mode', case when v_split then 'seed_main' else 'import_branch' end))
        from (select jsonb_build_object('new_group_name', k) d from jsonb_object_keys(p_spec->'new') k
              union all select jsonb_build_object('target_group_id', v_result->'target_group_id') where p_spec ? 'into'
              union all select jsonb_build_object('target_profile_id', pg_temp.priv(m)) from jsonb_array_elements_text(p_spec->'alone') m) ds)
      ) order by r.id)
    into v_sources
    from (select jsonb_array_elements_text(p_spec->'from') x union all select jsonb_array_elements_text(p_spec->'solo')) o
    join public.repositories r on r.id = pg_temp.r(p_a, x)
    left join public.submissions s on s.id = pg_temp.active(p_a, x);
    v_result := v_result || jsonb_build_object('seed_repos', true, 'sources', v_sources);
  end if;
  return v_result || p_over;
end $$;

-- Publishes as p_user ('anon' for nobody, 'service_role'). Returns the response, or '<sqlstate> <detail>: <message>' as a JSON string.
create function pg_temp.pub(p_a text, p_transitions jsonb, p_user text default 'instr', p_class bigint default null) returns jsonb language plpgsql as $$
declare
  v_out jsonb;
  v_detail text;
  v_role text := case when p_user in ('anon', 'service_role') then p_user else 'authenticated' end;
  -- Looked up first: the roles below can't use pg_temp.
  v_class bigint := coalesce(p_class, pg_temp.cls());
  v_assignment bigint := pg_temp.a(p_a);
begin
  perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.uid(p_user), 'role', v_role))::text, true);
  perform set_config('role', v_role, true);
  v_out := public.publish_assignment_group_transitions(v_class, v_assignment, p_transitions);
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  set constraints all immediate;
  set constraints all deferred;
  return v_out;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return to_jsonb(sqlstate || ' ' || v_detail || ': ' || sqlerrm);
end $$;

-- Everything a publish could change, as one value.
create function pg_temp.state(p_a text) returns text language sql as $$
  select md5(concat_ws('|',
    (select jsonb_agg(to_jsonb(g) order by g.id) from public.assignment_groups g where g.assignment_id = pg_temp.a(p_a)),
    (select jsonb_agg(to_jsonb(m) order by m.id) from public.assignment_groups_members m where m.assignment_id = pg_temp.a(p_a)),
    (select jsonb_agg(to_jsonb(x) order by x.id) from public.assignment_group_transitions x where x.assignment_id = pg_temp.a(p_a)),
    (select jsonb_agg(to_jsonb(j) order by j.id) from public.repository_seed_jobs j where j.assignment_id = pg_temp.a(p_a)),
    (select jsonb_agg(to_jsonb(s) order by s.id) from public.submissions s where s.assignment_id = pg_temp.a(p_a)),
    (select jsonb_agg(to_jsonb(r) order by r.id) from public.repositories r where r.assignment_id = pg_temp.a(p_a)),
    (select jsonb_agg(to_jsonb(ra) order by ra.id) from public.review_assignments ra where ra.assignment_id = pg_temp.a(p_a)),
    (select count(*) from pgmq.q_async_calls), (select count(*) from pgmq.q_repository_seed)))
$$;
-- Checks that publishing fails with p_expected (a prefix) and changes nothing.
create function pg_temp.refuse(p_name text, p_a text, p_transitions jsonb, p_expected text, p_user text default 'instr') returns void language plpgsql as $$
declare
  v_before text := pg_temp.state(p_a);
  v_out jsonb := pg_temp.pub(p_a, p_transitions, p_user);
begin
  perform pg_temp.check(p_name, jsonb_typeof(v_out) = 'string' and starts_with(v_out #>> '{}', p_expected) and pg_temp.state(p_a) = v_before, v_out::text);
end $$;
create temp table fx_out(name text primary key, v jsonb);
-- Publishes one or more transitions, and keeps the response as p_name.
create function pg_temp.keep(p_name text, p_a text, p_transitions jsonb, p_user text default 'instr') returns void language plpgsql as $$
declare
  v_out jsonb := pg_temp.pub(p_a, p_transitions, p_user);
begin
  -- Later checks build on it, so stop here.
  if jsonb_typeof(v_out) = 'string' then raise exception '% could not be published: %', p_name, v_out #>> '{}'; end if;
  insert into fx_out values (p_name, v_out);
  perform pg_temp.check(p_name || ' is published', v_out->'idempotent_replay' = 'false', v_out::text);
end $$;
create function pg_temp.o(p_name text, p_index integer default 0) returns jsonb language sql as $$ select v->'transitions'->p_index from fx_out where name = p_name $$;
create function pg_temp.jobs(p_name text, p_index integer default 0) returns setof public.repository_seed_jobs language sql as $$
  select j.* from public.repository_seed_jobs j where to_jsonb(j.id) <@ (pg_temp.o(p_name, p_index)->'seed_job_ids') order by j.id
$$;
create function pg_temp.members(p_group bigint) returns text language sql as $$
  select coalesce(string_agg(u.name, ',' order by u.name), '') from public.assignment_groups_members m join fx_u u on u.priv = m.profile_id where m.assignment_group_id = p_group
$$;
create function pg_temp.msgs(p_job bigint) returns bigint language sql as $$
  select count(*) from pgmq.q_repository_seed where message->>'seed_job_id' = p_job::text
$$;
-- The GitHub calls queued for an assignment's repositories since the last mark: '<method> <repo> <usernames>'.
create temp table fx_mark(id bigint);
insert into fx_mark values (0);
create function pg_temp.mark() returns void language sql as $$ update fx_mark set id = (select coalesce(max(msg_id), 0) from pgmq.q_async_calls) $$;
create function pg_temp.calls() returns text[] language sql as $$
  select coalesce(array_agg(c order by c), '{}') from (
    select concat_ws(' ', message->>'method', coalesce(message->'args'->>'repo', message->'args'->>'repoName'),
      (select string_agg(u, ',' order by u) from jsonb_array_elements_text(message->'args'->'githubUsernames') u)) c
    from pgmq.q_async_calls where msg_id > (select id from fx_mark) and (message->>'class_id')::bigint = pg_temp.cls()) q
$$;

-- ---------------------------------------------------------------------------------------------
-- 1. Who may publish
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('auth');
select pg_temp.mk_group('auth', 'red', 's1', 's2'), pg_temp.mk_group('auth', 'blue', 's3', 's4');
create function pg_temp.plan_auth(p_over jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('auth', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"], "r2": ["s2"]}}', p_over))
$$;
-- A grader with manage_groups and manage_review_assignments.
insert into public.role_capabilities (role_id, capability)
select ur.class_role_id, c from public.user_roles ur, unnest(array['manage_groups', 'manage_review_assignments']) c
where ur.user_id = pg_temp.uid('grader') and ur.class_id = pg_temp.cls() on conflict do nothing;
select pg_temp.refuse('1a without a login', 'auth', pg_temp.plan_auth(), '42501 : permission denied for function publish_assignment_group_transitions', 'anon');
select pg_temp.refuse('1b the service role has no user', 'auth', pg_temp.plan_auth(), '42501 : Not authenticated', 'service_role');
select pg_temp.refuse('1c a student', 'auth', pg_temp.plan_auth(), '42501 : Only instructors', 's1');
select pg_temp.refuse('1d a grader with manage_groups', 'auth', pg_temp.plan_auth(), '42501 : Only instructors', 'grader');
select pg_temp.refuse('1e someone outside the class', 'auth', pg_temp.plan_auth(), '42501 : Only instructors', 'outsider');
select pg_temp.check('1f the assignment must be in the class', pg_temp.pub('auth', pg_temp.plan_auth(), 'admin', 0) #>> '{}' like '22023%not found in class%');
-- RLS keeps capabilities of the default instructor role from being removed. Without this one:
create temp table fx_cap as select role_id, capability from public.role_capabilities rc join public.class_roles cr on cr.id = rc.role_id
where cr.class_id = pg_temp.cls() and cr.default_for = 'instructor' and capability = 'manage_review_assignments';
delete from public.role_capabilities rc using fx_cap f where f.role_id = rc.role_id and f.capability = rc.capability;
select pg_temp.refuse('1g cancelling reviews needs manage_review_assignments', 'auth', pg_temp.plan_auth('{"cancel_incomplete_reviews": true}'),
  '42501 : Access denied: manage_review_assignments');
select pg_temp.keep('1h a split without it', 'auth', jsonb_build_array(pg_temp.t('auth', '{"type": "split_to_groups", "from": ["blue"], "new": {"b1": ["s3"], "b2": ["s4"]}}')));
select pg_temp.check('1h the instructor is recorded', (select actor_user_id = pg_temp.uid('instr') and actor_profile_id = pg_temp.priv('instr')
  from public.assignment_group_transitions where id = (pg_temp.o('1h a split without it')->>'transition_id')::bigint));
insert into public.role_capabilities select * from fx_cap;
select pg_temp.refuse('1i an admin outside the class can''t cancel reviews: they lack the capability there', 'auth',
  pg_temp.plan_auth('{"cancel_incomplete_reviews": true}'), '42501 : Access denied: manage_review_assignments', 'admin');
select pg_temp.refuse('1i a grader with both capabilities can''t either', 'auth', pg_temp.plan_auth('{"cancel_incomplete_reviews": true}'), '42501 : Only instructors', 'grader');
select pg_temp.keep('1i an admin outside the class', 'auth', pg_temp.plan_auth(), 'admin');
select pg_temp.check('1j it records the user and no profile', (select actor_user_id = pg_temp.uid('admin') and actor_profile_id is null
  from public.assignment_group_transitions where id = (pg_temp.o('1i an admin outside the class')->>'transition_id')::bigint));
select pg_temp.check('1k the members too', (select count(*) = 2 and bool_and(added_by is null and added_by_user_id = pg_temp.uid('admin'))
  from public.assignment_groups_members where assignment_group_id in (pg_temp.g('auth', 'r1'), pg_temp.g('auth', 'r2'))));
select pg_temp.keep('1m an instructor with the capability cancels reviews', 'auth', jsonb_build_array(pg_temp.t('auth',
  '{"type": "merge_to_group", "from": ["r1", "r2"], "new": {"r3": ["s1", "s2"]}}', '{"cancel_incomplete_reviews": true}')));
update public.user_roles set disabled = true where user_id = pg_temp.uid('instr2');
select pg_temp.check('1l a disabled instructor can''t', pg_temp.pub('auth', '[{}]', 'instr2') #>> '{}' like '42501%');

-- ---------------------------------------------------------------------------------------------
-- 2. The gate and the assignment's settings
-- ---------------------------------------------------------------------------------------------
create function pg_temp.red_split(p_a text, p_seed boolean, p_over jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t(p_a, '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"], "r2": ["s2"]}}'
    || case when p_seed then '{"seed": true}' else '{}' end::jsonb, p_over))
$$;
select pg_temp.mk_a('gate'), pg_temp.mk_a('pr', '{"submission_mode": "pr"}'), pg_temp.mk_a('groups', '{"group_config": "groups"}'),
  pg_temp.mk_a('indiv'), pg_temp.mk_a('none', '{"repo_mode": "none"}'), pg_temp.mk_a('prior', '{"repo_mode": "fork_from_prior_assignment"}'),
  pg_temp.mk_a('forks', '{"repo_mode": "template_with_student_forks"}');
select pg_temp.mk_group(a, 'red', 's1', 's2') from unnest(array['gate', 'pr', 'groups', 'indiv', 'none', 'prior', 'forks']) a;
update public.assignments set group_config = 'individual' where id = pg_temp.a('indiv');
-- The page asks group_repo_transitions_enabled(), because instructors can't read system_settings.
-- What a query returns to p_user, or '<sqlstate>: <message>'.
create function pg_temp.ask(p_sql text, p_user text) returns text language plpgsql as $$
declare
  v_out text;
  v_role text := case when p_user in ('anon', 'service_role') then p_user else 'authenticated' end;
begin
  perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.uid(p_user), 'role', v_role))::text, true);
  perform set_config('role', v_role, true);
  execute p_sql into v_out;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  return v_out;
exception when others then
  return sqlstate || ': ' || sqlerrm;
end $$;
create function pg_temp.gate(p_user text, p_class bigint default null) returns text language sql as $$
  select pg_temp.ask(format('select public.group_repo_transitions_enabled(%s)', coalesce(p_class, pg_temp.cls())), p_user)
$$;
select pg_temp.check('2 the page of the ' || u || ' sees the gate on', pg_temp.gate(u) = 'true', pg_temp.gate(u)) from unnest(array['instr', 'admin']) u;
select pg_temp.check('2 ' || u || ' may not ask', pg_temp.gate(u) like '42501: Only instructors%', pg_temp.gate(u))
from unnest(array['grader', 's1', 'outsider', 'instr2', 'service_role']) u;
select pg_temp.check('2 (the grader has manage_groups)', pg_temp.ask(format('select %s in (select public.user_class_ids_with_capability(''manage_groups''))', pg_temp.cls()), 'grader') = 'true');
select pg_temp.check('2 a visitor may not ask', pg_temp.gate('anon') like '42501: permission denied%', pg_temp.gate('anon'));
select pg_temp.check('2 nor an instructor about another class', pg_temp.gate('instr', 0) like '42501: Only instructors%', pg_temp.gate('instr', 0));
select pg_temp.flag('false');
select pg_temp.check('2 the page of the ' || u || ' sees the gate off', pg_temp.gate(u) = 'false', pg_temp.gate(u)) from unnest(array['instr', 'admin']) u;
select pg_temp.refuse('2a seeding while it is off', 'gate', pg_temp.red_split('gate', true), '42501 group_repo_transitions_disabled');
select pg_temp.keep('2b without seeding', 'gate', pg_temp.red_split('gate', false));
select pg_temp.check('2b no jobs', (select count(*) = 0 from public.repository_seed_jobs where assignment_id = pg_temp.a('gate')));
select pg_temp.flag('true');
select pg_temp.refuse('2c seeding with repo_mode none', 'none', pg_temp.red_split('none', false, jsonb_build_object('seed_repos', true, 'sources',
  pg_temp.red_split('pr', true)->0->'sources')), '22023 repo_mode_unsupported');
select pg_temp.refuse('2d seeding with fork_from_prior_assignment', 'prior', pg_temp.red_split('prior', true), '22023 repo_mode_unsupported');
select pg_temp.keep('2e repo_mode none without seeding', 'none', pg_temp.red_split('none', false));
select pg_temp.keep('2f forks of the handout', 'forks', pg_temp.red_split('forks', true));
select pg_temp.refuse('2g starting submissions with submission_mode pr', 'pr', pg_temp.red_split('pr', true, '{"trigger_submissions": true}'), '22023 submission_mode_unsupported');
select pg_temp.keep('2h submission_mode pr without starting them', 'pr', pg_temp.red_split('pr', true));
select pg_temp.refuse('2i an individual target of split_to_individuals on a groups assignment', 'groups',
  jsonb_build_array(pg_temp.t('groups', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s1", "s2"]}')), '22023 individual_target_not_allowed');
select pg_temp.refuse('2j an individual target of split_to_groups on a groups assignment', 'groups',
  jsonb_build_array(pg_temp.t('groups', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"]}, "alone": ["s2"]}')), '22023 individual_target_not_allowed');
select pg_temp.keep('2k groups on a groups assignment', 'groups', pg_temp.red_split('groups', true));
select pg_temp.refuse('2l an individual assignment', 'indiv', pg_temp.red_split('indiv', false), '22023 groups_not_enabled');

-- ---------------------------------------------------------------------------------------------
-- 3. The request and its conflicts
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('req');
select pg_temp.mk_group('req', 'red', 's1', 's2'), pg_temp.mk_group('req', 'blue', 's3', 's4'), pg_temp.mk_group('req', 'green', 's5');
select pg_temp.submit('req', 'red', 'req-red');
select pg_temp.check('3a refused: ' || v.label, r.out #>> '{}' like '22023 ' || v.detail || ':%', r.out::text)
from (values
  ('an empty list', '[]'::jsonb, 'invalid_transition'), ('an object', '{}', 'invalid_transition'), ('a list of strings', '["x"]', 'invalid_transition'), ('null', null, 'invalid_transition')
) v(label, plan, detail) cross join lateral pg_temp.pub('req', v.plan) r(out);
select pg_temp.refuse('3b refused: ' || v.label, 'req', pg_temp.red_split('req', v.seed, v.over), '22023 ' || v.detail)
from (values
  ('no client_transition_id', false, '{"client_transition_id": null}'::jsonb, 'invalid_transition'),
  ('a client_transition_id that is no UUID', false, '{"client_transition_id": "x"}', 'invalid_transition'),
  ('no fingerprint', false, '{"request_fingerprint": " "}', 'invalid_transition'),
  ('an unknown type', false, '{"transition_type": "swap"}', 'invalid_transition'),
  ('an unknown field', false, '{"seed_repo": true}', 'invalid_transition'),
  ('a flag that is a string', false, '{"seed_repos": "true"}', 'invalid_transition'),
  ('seeding without sources', false, '{"seed_repos": true}', 'invalid_transition'),
  ('sources without seeding', true, '{"seed_repos": false}', 'invalid_transition'),
  ('starting submissions without seeding', false, '{"trigger_submissions": true}', 'invalid_transition'),
  ('a member nobody placed', false, jsonb_build_object('new_groups', jsonb_build_array(jsonb_build_object('name', 'r1', 'member_ids', jsonb_build_array(pg_temp.priv('s1'))))), 'unaccounted_members'),
  ('a student in two places', false, jsonb_build_object('stay_member_ids', jsonb_build_array(pg_temp.priv('s1'))), 'invalid_transition'),
  ('no roster', false, '{"expected_source_rosters": {}}', 'invalid_transition'),
  ('no active submissions', false, '{"expected_active_submission_ids": {}}', 'invalid_transition'),
  ('a name with a space', false, jsonb_build_object('new_groups', jsonb_build_array(jsonb_build_object('name', 'r 1', 'member_ids', jsonb_build_array(pg_temp.priv('s1'), pg_temp.priv('s2'))))), 'invalid_group_name'),
  ('a name of 37 characters', false, jsonb_build_object('new_groups', jsonb_build_array(jsonb_build_object('name', repeat('x', 37), 'member_ids', jsonb_build_array(pg_temp.priv('s1'), pg_temp.priv('s2'))))), 'invalid_group_name')
) v(label, seed, over, detail);
-- One change inside sources[0].
create function pg_temp.src(p_change jsonb) returns jsonb language sql as $$
  select jsonb_set(p, '{0,sources,0}', (p#>'{0,sources,0}') || p_change) from pg_temp.red_split('req', true) p
$$;
create function pg_temp.dst(p_change jsonb) returns jsonb language sql as $$
  select jsonb_set(p, '{0,sources,0,target_destinations,0}', (p#>'{0,sources,0,target_destinations,0}') || p_change) from pg_temp.red_split('req', true) p
$$;
select pg_temp.refuse('3c refused: ' || v.label, 'req', v.plan, '22023 invalid_transition')
from (values
  ('a short SHA', pg_temp.src('{"selected_sha": "abc1234"}')), ('an uppercase SHA', pg_temp.src(jsonb_build_object('selected_sha', upper(pg_temp.sha('req-red'))))),
  ('an unknown selection_mode', pg_temp.src('{"selection_mode": "latest"}')), ('active_submission without an id', pg_temp.src('{"source_submission_id": null}')),
  ('no destinations', pg_temp.src('{"target_destinations": []}')), ('import_branch in a split', pg_temp.dst('{"mode": "import_branch"}')),
  ('a target_branch in a split', pg_temp.dst('{"target_branch": "import/x"}')), ('a group that is no target', pg_temp.dst('{"new_group_name": "r9"}')),
  ('two targets in one destination', pg_temp.dst('{"new_group_index": 0}')), ('a target named twice', pg_temp.dst('{"new_group_name": "r2"}')),
  ('a new_group_index that is a string', pg_temp.dst('{"new_group_name": null, "new_group_index": "0"}')),
  ('a new_group_index that is no whole number', pg_temp.dst('{"new_group_name": null, "new_group_index": 0.5}')),
  ('a negative new_group_index', pg_temp.dst('{"new_group_name": null, "new_group_index": -1}')),
  ('a new_group_index without a group', pg_temp.dst('{"new_group_name": null, "new_group_index": 2}')),
  ('a new_group_name that is a number', pg_temp.dst('{"new_group_name": 1}')),
  ('an unknown field of a destination', pg_temp.dst('{"importMode": "orphan_branch"}')),
  ('an unknown field of a source', pg_temp.src('{"import_modes": "orphan_branch"}')),
  ('a source that is no object', jsonb_set(pg_temp.red_split('req', true), '{0,sources,0}', '"x"')),
  ('an unknown field of a new group', jsonb_set(pg_temp.red_split('req', false), '{0,new_groups,0,members}', '[]')),
  ('a submission for default_branch_head', pg_temp.src('{"selection_mode": "default_branch_head"}'))
) v(label, plan);
select pg_temp.check('3c a number as new_group_index, and default_branch_head without a submission, are fine', (
  select p#>'{0,sources,0,target_destinations,0,new_group_index}' = '0' and p#>>'{0,sources,0,source_submission_id}' is null
  from public._normalize_group_transitions(jsonb_set(pg_temp.dst('{"new_group_name": null, "new_group_index": 0}'), '{0,sources,0}',
    (pg_temp.dst('{"new_group_name": null, "new_group_index": 0}')#>'{0,sources,0}') || '{"selection_mode": "default_branch_head", "source_submission_id": null}')) p));
select pg_temp.refuse('3d refused: ' || v.label, 'req', jsonb_build_array(pg_temp.t('req', v.spec, v.over)), '22023 invalid_transition')
from (values
  ('a split of two groups', '{"type": "split_to_groups", "from": ["red", "blue"], "new": {"n": ["s1", "s2", "s3", "s4"]}}'::jsonb, '{}'::jsonb),
  ('a split into individuals with a new group', '{"type": "split_to_individuals", "from": ["red"], "new": {"n": ["s1", "s2"]}}', '{}'),
  ('a merge of one group', '{"type": "merge_to_group", "from": ["red"], "new": {"n": ["s1", "s2"]}}', '{}'),
  ('a merge that leaves someone behind', '{"type": "merge_to_group", "from": ["red", "blue"], "new": {"n": ["s1", "s2", "s3"]}, "stay": ["s4"]}', '{}'),
  ('a merge with a student in no group', '{"type": "merge_to_group", "from": ["red", "blue"], "new": {"n": ["s1", "s2", "s3", "s4", "s8"]}, "solo": ["s8"]}', '{}'),
  -- Otherwise the work of students 1 and 2 would go to student 8 and group blue, and neither of them moves.
  ('a source group whose members all stay', '{"type": "move_with_import", "from": ["red"], "solo": ["s8"], "into": "blue", "join": ["s8"], "stay": ["s1", "s2"], "seed": true}', '{}'),
  ('a merge that starts submissions', '{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}', '{"trigger_submissions": true}')
) v(label, spec, over);
create function pg_temp.import_to(p_change jsonb) returns jsonb language sql as $$
  select jsonb_set(p, '{0,sources,0,target_destinations,0}', (p#>'{0,sources,0,target_destinations,0}') || p_change)
  from (select jsonb_build_array(pg_temp.t('req', '{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}')) p) q
$$;
select pg_temp.refuse('3e refused import: ' || c::text, 'req', pg_temp.import_to(c), '22023 invalid_transition')
from unnest(array['{"target_branch": "main"}', '{"target_branch": "import/Upper"}', '{"target_branch": "import/a/b"}', '{"target_branch": "import/split-job-3"}',
  '{"target_branch": "import/-x"}', '{"import_mode": "rebase"}', '{"mode": "seed_main"}']::jsonb[]) c;

select pg_temp.refuse('3h an existing target that gets a copy without a preview', 'req', jsonb_build_array(pg_temp.t('req', v.spec, '{"preview_target_shas": {}}')), '22023 invalid_transition: preview_target_shas needs')
from (values ('{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}'::jsonb),
  ('{"type": "split_to_individuals", "from": ["red"], "alone": ["s1", "s2"], "seed": true}')) v(spec);

create function pg_temp.two(p_second jsonb, p_over jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('req', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"], "r2": ["s2"]}}', '{"client_transition_id": "00000000-0000-4000-8000-000000001278"}'),
    pg_temp.t('req', p_second, p_over))
$$;
select pg_temp.refuse('3f refused batch: ' || v.label, 'req', pg_temp.two(v.spec, v.over), '22023 batch_conflict')
from (values
  ('the same client_transition_id', '{"type": "split_to_groups", "from": ["blue"], "new": {"b1": ["s3"], "b2": ["s4"]}}'::jsonb, '{"client_transition_id": "00000000-0000-4000-8000-000000001278"}'::jsonb),
  ('the same source group', '{"type": "split_to_groups", "from": ["red"], "new": {"b1": ["s1"], "b2": ["s2"]}}', '{}'),
  ('a source that is a target', '{"type": "merge_to_group", "from": ["blue"], "into": "red", "join": ["s3", "s4"]}', '{}'),
  ('the same new name in another case', '{"type": "split_to_groups", "from": ["blue"], "new": {"R1": ["s3"], "b2": ["s4"]}}', '{}'),
  ('the same student', '{"type": "move_with_import", "solo": ["s1"], "into": "green", "join": ["s1"]}', '{}')
) v(label, spec, over);
select pg_temp.refuse('3g refused batch: the same target group', 'req', jsonb_build_array(
  pg_temp.t('req', '{"type": "merge_to_group", "from": ["red"], "into": "green", "join": ["s1", "s2"]}'),
  pg_temp.t('req', '{"type": "merge_to_group", "from": ["blue"], "into": "green", "join": ["s3", "s4"]}')), '22023 batch_conflict');

-- ---------------------------------------------------------------------------------------------
-- 4. Stale previews, sources, replaced repositories
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('stale'), pg_temp.mk_a('other');
select pg_temp.mk_group('stale', 'red', 's1', 's2'), pg_temp.mk_group('stale', 'blue', 's3', 's4'), pg_temp.mk_group('other', 'red', 's1', 's2');
select pg_temp.mk_repo('stale', 's5'), pg_temp.mk_repo('stale', 's1');
create temp table fx_s(name text primary key, id bigint);
insert into fx_s select 'red', pg_temp.submit('stale', 'red', 'stale-red');
insert into fx_s select 'blue', pg_temp.submit('stale', 'blue', 'stale-blue');
create function pg_temp.merge(p_over jsonb default '{}', p_spec jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('stale', '{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}' || p_spec, p_over))
$$;
-- A change inside one field that is keyed by group or student.
create function pg_temp.merge_with(p_field text, p_key text, p_value jsonb) returns jsonb language sql as $$
  select jsonb_set(pg_temp.merge(), array['0', p_field, p_key], p_value)
$$;
select pg_temp.refuse('4a a student joined the target group', 'stale', pg_temp.merge_with('expected_target_rosters', pg_temp.g('stale', 'blue')::text, jsonb_build_array(pg_temp.priv('s3'))), 'P0001 stale_preview');
select pg_temp.refuse('4b a student left the source group', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1", "s2", "s5"]}}',
  jsonb_build_object('expected_source_rosters', jsonb_build_object(pg_temp.g('stale', 'red')::text, jsonb_build_array(pg_temp.priv('s1'), pg_temp.priv('s2'), pg_temp.priv('s5')))))), 'P0001 stale_preview');
select pg_temp.refuse('4c a student joined the source group', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "move_with_import", "from": ["red"], "into": "blue", "join": ["s1"]}',
  jsonb_build_object('expected_source_rosters', jsonb_build_object(pg_temp.g('stale', 'red')::text, jsonb_build_array(pg_temp.priv('s1')))))), 'P0001 stale_preview');
select pg_temp.refuse('4d the source has another active submission', 'stale', pg_temp.merge_with('expected_active_submission_ids', 'group:' || pg_temp.g('stale', 'red'), '1'), 'P0001 stale_preview');
select pg_temp.refuse('4e the target has another active submission', 'stale', pg_temp.merge_with('expected_active_submission_ids', 'group:' || pg_temp.g('stale', 'blue'), 'null'), 'P0001 stale_preview');
select pg_temp.refuse('4f the commit isn''t the submission''s', 'stale', jsonb_set(pg_temp.merge(), '{0,sources,0,selected_sha}', to_jsonb(pg_temp.sha('newer'))), 'P0001 stale_preview');
select pg_temp.refuse('4g the submission isn''t the source''s', 'stale', jsonb_set(pg_temp.merge(), '{0,sources,0,source_submission_id}', to_jsonb((select id from fx_s where name = 'blue'))), 'P0001 stale_preview');
select pg_temp.refuse('4h a repository of a group that is not a source', 'stale', jsonb_set(pg_temp.merge(), '{0,sources,0,source_repository_id}', to_jsonb(pg_temp.r('stale', 'blue'))), '22023 invalid_source');
select pg_temp.refuse('4i a repository of another assignment', 'stale', jsonb_set(pg_temp.merge(), '{0,sources,0,source_repository_id}', to_jsonb(pg_temp.r('other', 'red'))), '22023 invalid_source');
update public.repositories set is_github_ready = false where id = pg_temp.r('stale', 'red');
select pg_temp.refuse('4j a source that isn''t ready', 'stale', pg_temp.merge(), '22023 invalid_source');
update public.repositories set is_github_ready = true where id = pg_temp.r('stale', 'red');
select pg_temp.refuse('4k a student who has joined a group since', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "move_with_import", "into": "blue", "join": ["s1"], "solo": ["s1"]}')), 'P0001 stale_preview');
select pg_temp.refuse('4l a group of another assignment', 'stale', jsonb_build_array(pg_temp.t('other', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1", "s2"]}}')), '22023 group_not_found');
select pg_temp.refuse('4m a name that is taken, in another case', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "split_to_groups", "from": ["red"], "new": {"BLUE": ["s1", "s2"]}}')), '23505 group_name_taken');
select pg_temp.refuse('4n someone who is not a student of the class', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "move_with_import", "into": "blue", "join": ["grader"], "solo": ["grader"]}')), '22023 inactive_student');
update public.user_roles set disabled = true where user_id = pg_temp.uid('dropped');
select pg_temp.refuse('4o a dropped student', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "move_with_import", "into": "blue", "join": ["dropped"], "solo": ["dropped"]}')), '22023 inactive_student');
-- Somebody of another class, and nobody at all.
create temp table fx_foreign as select gen_random_uuid() as id;
with c as (insert into public.classes (name, slug, time_zone) values ('Other class', 'trans-other-' || left(gen_random_uuid()::text, 8), 'UTC') returning id)
insert into public.profiles (id, class_id, is_private_profile, name) select f.id, c.id, true, 'Secret Name' from fx_foreign f, c;
create function pg_temp.join_blue(p_id uuid) returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('stale', '{"type": "move_with_import", "into": "blue"}') || jsonb_build_object('target_member_ids', jsonb_build_array(p_id),
    'expected_active_submission_ids', jsonb_build_object('group:' || pg_temp.g('stale', 'blue'), pg_temp.active('stale', 'blue'), 'profile:' || p_id, null)))
$$;
select pg_temp.check('4u a student of another class and an unknown id get the same answer, without a name',
  r.a = r.b and r.a #>> '{}' like '22023 inactive_student: Someone in these changes%', r.a::text || r.b::text)
from (select pg_temp.pub('stale', pg_temp.join_blue((select id from fx_foreign))) a, pg_temp.pub('stale', pg_temp.join_blue(gen_random_uuid())) b) r;
update public.user_roles set disabled = true where user_id = pg_temp.uid('s4');
select pg_temp.refuse('4v a disabled member of the group that is joined', 'stale', pg_temp.merge(), '22023 inactive_student: s4 is not an active student');
update public.user_roles set disabled = false where user_id = pg_temp.uid('s4');
update public.submissions set repository_id = null where id = (select id from fx_s where name = 'red');
select pg_temp.check('4w (the submission has no repository)', (select repository_id is null and is_active from public.submissions where id = (select id from fx_s where name = 'red')));
select pg_temp.refuse('4w a submission whose repository is unknown', 'stale', pg_temp.merge(), 'P0001 stale_preview');
update public.submissions set repository_id = pg_temp.r('stale', 'red') where id = (select id from fx_s where name = 'red');
select pg_temp.refuse('4x a ready repository of the target group without a head', 'stale', pg_temp.merge_with('preview_target_shas', 'group:' || pg_temp.g('stale', 'blue'), 'null'), 'P0001 stale_preview');
select pg_temp.refuse('4x a head of a student without a repository', 'stale', jsonb_build_array(pg_temp.t('stale', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s1", "s2"], "seed": true}',
  jsonb_build_object('preview_target_shas', jsonb_build_object('profile:' || pg_temp.priv('s1'), pg_temp.sha('stales1base'), 'profile:' || pg_temp.priv('s2'), pg_temp.sha('x'))))), 'P0001 stale_preview');
-- Student 1 has a repository of their own.
create function pg_temp.alone(p_sha text, p_over jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('stale', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s1", "s2"], "seed": true}',
    jsonb_build_object('preview_target_shas', jsonb_build_object('profile:' || pg_temp.priv('s1'), p_sha, 'profile:' || pg_temp.priv('s2'), null)) || p_over))
$$;
select pg_temp.refuse('4p their repository wasn''t previewed', 'stale', pg_temp.alone(null), 'P0001 stale_preview');
select pg_temp.refuse('4q their repository has work in it', 'stale', pg_temp.alone(pg_temp.sha('own work')), '22023 replace_not_allowed');
update public.repositories set synced_repo_sha = pg_temp.sha('own work') where id = pg_temp.r('stale', 's1');
select pg_temp.refuse('4r a handout sync that includes their work doesn''t allow it', 'stale', pg_temp.alone(pg_temp.sha('own work')), '22023 replace_not_allowed');
select pg_temp.keep('4s with permission', 'stale', pg_temp.alone(pg_temp.sha('own work'), jsonb_build_object('allow_replace_solo_profiles', jsonb_build_array(pg_temp.priv('s1')))));
select pg_temp.check('4t the job expects the previewed commit', (select count(*) = 2 and bool_or(target_profile_id = pg_temp.priv('s1') and expected_target_sha = pg_temp.sha('own work'))
  from pg_temp.jobs('4s with permission')));

-- ---------------------------------------------------------------------------------------------
-- 5. A split into groups, and replays
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('split'), pg_temp.mk_a('live', '{"released": true}');
select pg_temp.mk_group('split', 'red', 's1', 's2', 's3'), pg_temp.mk_group('live', 'red', 's1', 's2', 's3');
insert into fx_s select 'split', pg_temp.submit('split', 'red', 'split-red');
update public.repositories set synced_repo_sha = pg_temp.sha('split-red'), verified_handout_sha = 'handout-2' where id = pg_temp.r('split', 'red');
create temp table fx_plan(name text primary key, v jsonb);
insert into fx_plan select 'split', jsonb_build_array(pg_temp.t('split', '{"type": "split_to_groups", "from": ["red"], "new": {"n1": ["s1"], "n2": ["s2", "s3"]}, "seed": true}', '{"trigger_submissions": true}'));
create temp table fx_old as select pg_temp.g('split', 'red') as split, pg_temp.g('live', 'red') as live;
select pg_temp.mark();
select pg_temp.keep('split', 'split', (select v from fx_plan where name = 'split'));
select pg_temp.check('5a the response', pg_temp.o('split') - 'transition_id' - 'seed_job_ids' = jsonb_build_object(
  'client_transition_id', (select v#>'{0,client_transition_id}' from fx_plan where name = 'split'), 'transition_type', 'split_to_groups',
  'created_group_ids', jsonb_build_array(pg_temp.g('split', 'n1'), pg_temp.g('split', 'n2')),
  'created_groups', (select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'repo_slug', repo_slug) order by name) from public.assignment_groups where assignment_id = pg_temp.a('split') and archived_at is null),
  'archived_group_ids', jsonb_build_array((select split from fx_old)), 'deleted_group_ids', '[]'::jsonb, 'cancelled_review_count', 0), pg_temp.o('split')::text);
select pg_temp.check('5b the members', pg_temp.members(pg_temp.g('split', 'n1')) = 's1' and pg_temp.members(pg_temp.g('split', 'n2')) = 's2,s3'
  and pg_temp.members((select split from fx_old)) = '');
select pg_temp.check('5c the old group is archived', (select archived_at is not null and archived_reason = 'split' from public.assignment_groups where id = (select split from fx_old)));
select pg_temp.check('5d its history lists the members', (select cardinality(former_member_profile_ids) = 3 and archived_reason = 'split' and actor_user_id = pg_temp.uid('instr')
  from public.assignment_group_archive_snapshots where assignment_group_id = (select split from fx_old)));
select pg_temp.check('5e the transition', (select source_group_ids = array[(select split from fx_old)] and target_group_ids = array[pg_temp.g('split', 'n1'), pg_temp.g('split', 'n2')]
    and affected_profile_ids @> array[pg_temp.priv('s1'), pg_temp.priv('s2'), pg_temp.priv('s3')] and request_fingerprint = 'fp-1'
    and snapshot_members->0->>'name' = 'red' and jsonb_array_length(snapshot_members->0->'profile_ids') = 3 and options @> '{"seed_repos": true, "trigger_submissions": true}'
  from public.assignment_group_transitions where id = (pg_temp.o('split')->>'transition_id')::bigint));
select pg_temp.check('5f the jobs wait for repositories that don''t exist', (select count(*) = 2 and bool_and(status = 'waiting_for_target' and target_repository_id is null
    and mode = 'seed_main' and import_mode = 'merge_base' and target_branch is null and trigger_submission and source_sha = pg_temp.sha('split-red')
    and source_submission_id = (select id from fx_s where name = 'split') and source_handout_sha = 'handout-2' and expected_target_sha is null and seed_ordered_at is null
    and triggered_by_user_id = pg_temp.uid('instr') and triggered_by_profile_id = pg_temp.priv('instr') and pg_temp.msgs(id) = 0) from pg_temp.jobs('split')));
select pg_temp.check('5g each is approved for its own members, sorted', (select bool_and(approved_recipient_profile_ids = array(
    select m.profile_id from public.assignment_groups_members m where m.assignment_group_id = target_group_id order by 1)) from pg_temp.jobs('split')));
select pg_temp.check('5h before the release only the old group loses access', pg_temp.calls() = array['sync_repo_permissions split-red'], pg_temp.calls()::text);
select pg_temp.check('5i the submission stays with the old group', (select is_active and assignment_group_id = (select split from fx_old) from public.submissions where id = (select id from fx_s where name = 'split')));

select pg_temp.mark();
select pg_temp.keep('live', 'live', jsonb_build_array(pg_temp.t('live', '{"type": "split_to_groups", "from": ["red"], "new": {"n1": ["s1"], "n2": ["s2", "s3"]}, "seed": true}')));
select pg_temp.check('5j after the release: two new repositories, one sync each, and none of their own for the students', pg_temp.calls() = array(
  select c from unnest(array['create_repo ' || (select slug from fx_class) || '-live-group-n1', 'create_repo ' || (select slug from fx_class) || '-live-group-n2',
    'sync_repo_permissions live-red', 'sync_repo_permissions ' || (select slug from fx_class) || '-live-group-n1 s1-gh',
    'sync_repo_permissions ' || (select slug from fx_class) || '-live-group-n2 s2-gh,s3-gh']) c order by c), pg_temp.calls()::text);
select pg_temp.check('5k the jobs wait until the repositories are ready', (select count(*) = 2 and bool_and(j.status = 'waiting_for_repo' and r.assignment_group_id = j.target_group_id and pg_temp.msgs(j.id) = 0)
  from pg_temp.jobs('live') j join public.repositories r on r.id = j.target_repository_id));
update public.repositories set is_github_ready = true where id in (select target_repository_id from pg_temp.jobs('live'));
select pg_temp.check('5l and then start', (select bool_and(status = 'pending' and pg_temp.msgs(id) = 1) from pg_temp.jobs('live')));
set local lock_timeout = '1234ms';
select pg_temp.pub('split', '[]');
select pg_temp.check('5u a refused publish leaves lock_timeout as it was', current_setting('lock_timeout') = '1234ms', current_setting('lock_timeout'));
select pg_temp.pub('split', (select v from fx_plan where name = 'split'));
select pg_temp.check('5u so does one that returns', current_setting('lock_timeout') = '1234ms', current_setting('lock_timeout'));
set local lock_timeout = 0;
select pg_temp.check('5m the setting that holds back syncs is off again', coalesce(current_setting('pawtograder.suppress_repo_sync', true), '') = '');

-- Replays
create temp table fx_before as select pg_temp.state('split') as v;
select pg_temp.check('5n a replay returns the first response', pg_temp.pub('split', (select v from fx_plan where name = 'split'))
  = (select v || '{"idempotent_replay": true}' from fx_out where name = 'split'));
select pg_temp.flag('false');
select pg_temp.check('5o also once seeding is off', pg_temp.pub('split', (select v from fx_plan where name = 'split'))->'idempotent_replay' = 'true');
select pg_temp.flag('true');
select pg_temp.check('5p nothing was written', pg_temp.state('split') = (select v from fx_before));
select pg_temp.check('5r a replay with the members in another order', pg_temp.pub('split', jsonb_set(p.v, '{0,new_groups,1,member_ids}',
  (select jsonb_agg(m order by m desc) from jsonb_array_elements(p.v#>'{0,new_groups,1,member_ids}') m)))->'idempotent_replay' = 'true'
  and pg_temp.pub('split', jsonb_set(p.v, '{0,new_groups,1,member_ids}',
  (select jsonb_agg(m order by m) from jsonb_array_elements(p.v#>'{0,new_groups,1,member_ids}') m)))->'idempotent_replay' = 'true') from fx_plan p where name = 'split';
select pg_temp.refuse('5s the same fingerprint with other recipients', 'split', jsonb_set(jsonb_set(v, '{0,new_groups,0,member_ids}', v#>'{0,new_groups,1,member_ids}'),
  '{0,new_groups,1,member_ids}', v#>'{0,new_groups,0,member_ids}'), '23505 idempotency_conflict') from fx_plan where name = 'split';
select pg_temp.refuse('5t the same fingerprint, now cancelling reviews', 'split', jsonb_set(v, '{0,cancel_incomplete_reviews}', 'true'), '23505 idempotency_conflict') from fx_plan where name = 'split';
select pg_temp.refuse('5q another fingerprint', 'split', jsonb_set((select v from fx_plan where name = 'split'), '{0,request_fingerprint}', '"fp-2"'), '23505 idempotency_conflict');

-- ---------------------------------------------------------------------------------------------
-- 6. Individuals, and members who stay
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('solo'), pg_temp.mk_a('carve'), pg_temp.mk_a('solo-live', '{"released": true}');
select pg_temp.mk_group('solo', 'red', 's1', 's2', 's3'), pg_temp.mk_group('carve', 'red', 's1', 's2', 's3', 's4');
select pg_temp.mk_repo('solo', 's1');
select pg_temp.mark();
select pg_temp.keep('solo', 'solo', jsonb_build_array(pg_temp.t('solo', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s1", "s2"], "stay": ["s3"], "seed": true}')));
select pg_temp.check('6a the group stays with who stays', pg_temp.members(pg_temp.g('solo', 'red')) = 's3' and pg_temp.o('solo')->'archived_group_ids' = '[]'
  and (select archived_at is null from public.assignment_groups where id = pg_temp.g('solo', 'red')));
select pg_temp.check('6b a ready repository is seeded at once', (select count(*) = 1 and bool_and(status = 'pending' and pg_temp.msgs(id) = 1 and target_repository_id = pg_temp.r('solo', 's1')
    and expected_target_sha = pg_temp.sha('solos1base') and approved_recipient_profile_ids = array[pg_temp.priv('s1')]) from pg_temp.jobs('solo') where target_profile_id = pg_temp.priv('s1')));
select pg_temp.check('6c a missing one is waited for', (select count(*) = 1 and bool_and(status = 'waiting_for_target') from pg_temp.jobs('solo') where target_profile_id = pg_temp.priv('s2')));
select pg_temp.check('6d a commit of the default branch needs no submission', (select bool_and(source_submission_id is null and source_sha = pg_temp.sha('head') and source_handout_sha is null) from pg_temp.jobs('solo')));
select pg_temp.check('6e one sync each for the group and the student''s own repository', pg_temp.calls() = array['sync_repo_permissions solo-red s3-gh', 'sync_repo_permissions solo-s1 s1-gh'], pg_temp.calls()::text);

select pg_temp.keep('carve', 'carve', jsonb_build_array(pg_temp.t('carve', '{"type": "split_to_groups", "from": ["red"], "new": {"n1": ["s1"]}, "alone": ["s2"], "stay": ["s3", "s4"], "seed": true}')));
select pg_temp.check('6f a new group, one student alone, the rest stay', pg_temp.members(pg_temp.g('carve', 'red')) = 's3,s4' and pg_temp.members(pg_temp.g('carve', 'n1')) = 's1'
  and not exists (select 1 from public.assignment_groups_members where assignment_id = pg_temp.a('carve') and profile_id = pg_temp.priv('s2'))
  and (select count(target_group_id) = 1 and count(target_profile_id) = 1 from pg_temp.jobs('carve')));

-- Released: students 1 and 2 got repositories of their own before they had a group; delete one of them.
select pg_temp.mk_group('solo-live', 'red', 's1', 's2');
delete from public.repositories where assignment_id = pg_temp.a('solo-live') and profile_id = pg_temp.priv('s2');
update public.repositories set is_github_ready = true, provisioning_base_sha = pg_temp.sha('own') where id = pg_temp.r('solo-live', 's1');
select pg_temp.mark();
select pg_temp.keep('solo-live', 'solo-live', jsonb_build_array(pg_temp.t('solo-live', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s1", "s2"], "seed": true}')));
select pg_temp.check('6g after the release the missing repository is created with its student, and the other is synced', pg_temp.calls() = array(
  select c from unnest(array['create_repo ' || (select slug from fx_class) || '-solo-live-s2-gh s2-gh', 'sync_repo_permissions ' || (select slug from fx_class) || '-solo-live-s1-gh s1-gh',
    'sync_repo_permissions solo-live-red']) c order by c), pg_temp.calls()::text);
select pg_temp.check('6h its job waits for it', (select count(*) = 1 from pg_temp.jobs('solo-live') where status = 'waiting_for_repo' and target_repository_id = pg_temp.r('solo-live', 's2')));

-- ---------------------------------------------------------------------------------------------
-- 7. Merges and moves
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('merge'), pg_temp.mk_a('fresh'), pg_temp.mk_a('move');
select pg_temp.mk_group('merge', 'red', 's1', 's2'), pg_temp.mk_group('merge', 'Blue_1', 's3'), pg_temp.mk_group('merge', 'green', 's4'),
  pg_temp.mk_group('fresh', 'red', 's1', 's2'), pg_temp.mk_group('fresh', 'blue', 's3'), pg_temp.mk_group('move', 'red', 's1', 's2', 's3'), pg_temp.mk_group('move', 'blue', 's4');
insert into fx_s select 'green', pg_temp.submit('merge', 'green', 'green');
create temp table fx_merged as select id, name from public.assignment_groups where assignment_id = pg_temp.a('merge');
select pg_temp.mark();
select pg_temp.keep('merge', 'merge', jsonb_build_array(pg_temp.t('merge', '{"type": "merge_to_group", "from": ["red", "Blue_1"], "into": "green", "join": ["s1", "s2", "s3"], "seed": true}')));
select pg_temp.check('7a everyone is in the target', pg_temp.members(pg_temp.g('merge', 'green')) = 's1,s2,s3,s4');
select pg_temp.check('7b both sources are archived as merged', (select count(*) = 2 and bool_and(archived_reason = 'merged') from public.assignment_groups where assignment_id = pg_temp.a('merge') and name <> 'green')
  and pg_temp.o('merge')->'created_groups' = '[]' and jsonb_array_length(pg_temp.o('merge')->'archived_group_ids') = 2);
select pg_temp.check('7c a branch for each, started at once', (select array_agg(target_branch order by target_branch) = array['import/group-blue-1', 'import/group-red']
  and bool_and(status = 'pending' and mode = 'import_branch' and pg_temp.msgs(id) = 1 and not trigger_submission and cardinality(approved_recipient_profile_ids) = 4
    and expected_target_sha = pg_temp.sha('mergegreenbase')) from pg_temp.jobs('merge')));
select pg_temp.check('7d the target keeps its active submission', pg_temp.active('merge', 'green') = (select id from fx_s where name = 'green'));
select pg_temp.check('7e one sync each', pg_temp.calls() = array['sync_repo_permissions merge-Blue_1', 'sync_repo_permissions merge-green s1-gh,s2-gh,s3-gh,s4-gh', 'sync_repo_permissions merge-red'], pg_temp.calls()::text);

select pg_temp.keep('fresh', 'fresh', jsonb_set(jsonb_set(
  jsonb_build_array(pg_temp.t('fresh', '{"type": "merge_to_group", "from": ["red", "blue"], "new": {"all": ["s1", "s2", "s3"]}, "seed": true}')),
  '{0,sources,0,target_destinations,0}', '{"new_group_index": 0, "mode": "import_branch", "target_branch": "import/work", "import_mode": "orphan_branch"}'),
  '{0,sources,1,target_destinations,0}', '{"new_group_name": "ALL", "mode": "import_branch", "target_branch": "import/work"}'));
select pg_temp.check('7f into a new group', pg_temp.members(pg_temp.g('fresh', 'all')) = 's1,s2,s3' and (select count(*) = 2 and bool_and(status = 'waiting_for_target') from pg_temp.jobs('fresh')));
select pg_temp.check('7g two imports never share a branch', (select count(*) filter (where target_branch = 'import/work') = 1 and count(*) filter (where target_branch = 'import/work-job-' || id) = 1 from pg_temp.jobs('fresh')));
select pg_temp.check('7h each keeps its import_mode', (select array_agg(import_mode order by id) = array['orphan_branch', 'merge_base'] from pg_temp.jobs('fresh')));

-- Students 5 and 6 work alone and have submitted.
select pg_temp.mk_repo('move', 's5'), pg_temp.mk_repo('move', 's6');
insert into fx_s select 's5', pg_temp.submit('move', 's5', 'five');
insert into fx_s select 's6', pg_temp.submit('move', 's6', 'six');
select pg_temp.keep('pair', 'move', jsonb_build_array(pg_temp.t('move', '{"type": "move_with_import", "solo": ["s5", "s6"], "new": {"pair": ["s5", "s6"]}, "seed": true}')));
select pg_temp.check('7i two students form a group', pg_temp.members(pg_temp.g('move', 'pair')) = 's5,s6' and (select array_agg(target_branch order by target_branch) = array['import/s5-gh', 'import/s6-gh']
  and bool_and(source_submission_id in (select id from fx_s where name in ('s5', 's6'))) from pg_temp.jobs('pair')));
select pg_temp.check('7j their own submissions stop counting', (select bool_and(not is_active) from public.submissions where id in (select id from fx_s where name in ('s5', 's6'))));
select pg_temp.keep('move', 'move', jsonb_build_array(pg_temp.t('move', '{"type": "move_with_import", "from": ["red"], "into": "blue", "join": ["s1"], "stay": ["s2", "s3"], "seed": true}')));
select pg_temp.check('7k one member moves, and the group stays', pg_temp.members(pg_temp.g('move', 'red')) = 's2,s3' and pg_temp.members(pg_temp.g('move', 'blue')) = 's1,s4'
  and pg_temp.o('move')->'archived_group_ids' = '[]' and (select count(*) = 1 and bool_and(target_branch = 'import/group-red') from pg_temp.jobs('move')));
-- An archived name can be used again.
select pg_temp.keep('reuse', 'fresh', jsonb_build_array(pg_temp.t('fresh', '{"type": "split_to_groups", "from": ["all"], "new": {"red": ["s1", "s2"], "blue": ["s3"]}}')));

-- ---------------------------------------------------------------------------------------------
-- 8. Leases and earlier jobs
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('lease');
select pg_temp.mk_group('lease', 'red', 's1', 's2'), pg_temp.mk_group('lease', 'blue', 's3');
insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until)
values (pg_temp.r('lease', 'blue'), gen_random_uuid(), 'seed_repo_from_source', clock_timestamp() + interval '2 minutes');
create function pg_temp.lease_plan() returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('lease', '{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}'))
$$;
select pg_temp.refuse('8a the target is being seeded', 'lease', pg_temp.lease_plan(), '55P03 seed_in_progress');
update public.repository_git_leases set leased_until = clock_timestamp() - interval '1 second' where repository_id = pg_temp.r('lease', 'blue');
select pg_temp.keep('lease', 'lease', pg_temp.lease_plan());
-- blue now has a pending import. Splitting it cancels that before the new jobs are made.
select pg_temp.keep('again', 'lease', jsonb_build_array(pg_temp.t('lease', '{"type": "split_to_groups", "from": ["blue"], "new": {"n1": ["s1", "s2"], "n2": ["s3"]}, "seed": true}')));
select pg_temp.check('8b the overtaken job is cancelled', (select bool_and(status = 'cancelled') from pg_temp.jobs('lease')) and (select count(*) = 2 and bool_and(status = 'waiting_for_target') from pg_temp.jobs('again')));
-- A job of student 3's own repository runs, between two attempts, without a lease.
select pg_temp.keep('run1', 'lease', jsonb_build_array(pg_temp.t('lease', '{"type": "split_to_individuals", "from": ["n2"], "alone": ["s3"]}')));
select pg_temp.mk_repo('lease', 's3');
select pg_temp.keep('run2', 'lease', jsonb_build_array(pg_temp.t('lease', '{"type": "move_with_import", "solo": ["s3"], "new": {"n3": ["s3"]}}')));
select pg_temp.mk_repo('lease', 'n3');
select pg_temp.keep('run3', 'lease', jsonb_build_array(pg_temp.t('lease', '{"type": "split_to_individuals", "from": ["n3"], "alone": ["s3"], "seed": true}')));
update public.repository_seed_jobs set status = 'running' where id in (select id from pg_temp.jobs('run3'));
select pg_temp.keep('run4', 'lease', jsonb_build_array(pg_temp.t('lease', '{"type": "move_with_import", "solo": ["s3"], "new": {"n4": ["s3"]}}')));
select pg_temp.mk_repo('lease', 'n4');
select pg_temp.refuse('8c a running job is left alone', 'lease', jsonb_build_array(pg_temp.t('lease', '{"type": "split_to_individuals", "from": ["n4"], "alone": ["s3"], "seed": true}')), '55P03 seed_in_progress');

-- ---------------------------------------------------------------------------------------------
-- 9. Unfinished reviews
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('rev');
with r as (
  insert into public.rubrics (class_id, assignment_id, name, review_round)
  select pg_temp.cls(), id, 'rev rubric', 'grading-review' from public.assignments where id = pg_temp.a('rev') and grading_rubric_id is null returning id
) update public.assignments a set grading_rubric_id = r.id from r where a.id = pg_temp.a('rev');
select pg_temp.mk_group('rev', 'red', 's1', 's2'), pg_temp.mk_group('rev', 'blue', 's3', 's4'), pg_temp.mk_group('rev', 'green', 's5', 's6');
select pg_temp.submit('rev', g, 'rev-' || g) from unnest(array['red', 'blue', 'green']) g;
set constraints all immediate;
set constraints all deferred;
insert into public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date, completed_at, completed_by)
select s.class_id, s.assignment_id, s.id, s.grading_review_id, a.grading_rubric_id, pg_temp.priv(u), now(), case when u = 'instr' then now() end, case when u = 'instr' then pg_temp.priv(u) end
from public.submissions s join public.assignments a on a.id = s.assignment_id cross join unnest(array['grader', 'instr']) u where a.id = pg_temp.a('rev');
-- Unfinished and finished reviews of a group.
create function pg_temp.reviews(p_group bigint) returns text language sql as $$
  select count(*) filter (where ra.completed_at is null) || '/' || count(*) filter (where ra.completed_at is not null)
  from public.review_assignments ra join public.submissions s on s.id = ra.submission_id where s.assignment_group_id = p_group
$$;
create temp table fx_rev as select name, id from public.assignment_groups where assignment_id = pg_temp.a('rev');
select pg_temp.keep('rev', 'rev', jsonb_build_array(
  pg_temp.t('rev', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"], "r2": ["s2"]}}', '{"cancel_incomplete_reviews": true}'),
  pg_temp.t('rev', '{"type": "split_to_groups", "from": ["blue"], "new": {"b1": ["s3"]}, "stay": ["s4"]}', '{"cancel_incomplete_reviews": true}'),
  pg_temp.t('rev', '{"type": "split_to_groups", "from": ["green"], "new": {"g1": ["s5"], "g2": ["s6"]}}')));
select pg_temp.check('9a an archived group keeps only finished reviews', pg_temp.reviews((select id from fx_rev where name = 'red')) = '0/1' and pg_temp.o('rev')->'cancelled_review_count' = '1');
select pg_temp.check('9b a group that stays keeps both', pg_temp.reviews((select id from fx_rev where name = 'blue')) = '1/1' and pg_temp.o('rev', 1)->'cancelled_review_count' = '0');
select pg_temp.check('9c so does one that didn''t ask', pg_temp.reviews((select id from fx_rev where name = 'green')) = '1/1' and pg_temp.o('rev', 2)->'cancelled_review_count' = '0');

-- ---------------------------------------------------------------------------------------------
-- 10. Forgejo
-- ---------------------------------------------------------------------------------------------
-- Counts the reconciler's starts instead of calling it.
create temp table fx_kick(n integer);
insert into fx_kick values (0);
create or replace function public.invoke_forgejo_reconciler_background_task() returns void language sql security definer as $$ update pg_temp.fx_kick set n = n + 1 $$;
select pg_temp.mk_a('fj', '{"provider": "forgejo", "released": true}');
select pg_temp.mk_group('fj', 'red', 's1', 's2'), pg_temp.mk_group('fj', 'blue', 's3', 's4'), pg_temp.mk_group('fj', 'green', 's5');
insert into public.git_accounts (user_id, provider, instance_url, login, remote_user_id) values (pg_temp.uid('s6'), 'forgejo', 'https://git.trans.test', 'six.login', 1278006);
select pg_temp.mk_repo('fj', 's6');
update public.repositories set is_github_ready = true where assignment_id = pg_temp.a('fj');
select pg_temp.mark();
update fx_kick set n = 0;
select pg_temp.keep('fj', 'fj', jsonb_build_array(pg_temp.t('fj', '{"type": "split_to_groups", "from": ["red"], "new": {"n1": ["s1"], "n2": ["s2"]}, "seed": true}')));
select pg_temp.check('10a the reconciler starts once', (select n = 1 from fx_kick), (select n::text from fx_kick));
update fx_kick set n = 0;
select pg_temp.keep('fj-solo', 'fj', jsonb_build_array(pg_temp.t('fj', '{"type": "split_to_individuals", "from": ["blue"], "alone": ["s3", "s4"], "seed": true}')));
select pg_temp.check('10b also when nobody joins a group', (select n = 1 from fx_kick), (select n::text from fx_kick));
select pg_temp.keep('fj-move', 'fj', jsonb_build_array(pg_temp.t('fj', '{"type": "move_with_import", "solo": ["s6"], "into": "green", "join": ["s6"], "seed": true}')));
select pg_temp.check('10c a branch with the Forgejo login, when the new member has access', (select count(*) = 1 and bool_and(target_branch = 'import/six-login' and status = 'waiting_for_repo' and git_provider = 'forgejo')
  from pg_temp.jobs('fj-move')), (select status || ' ' || target_branch from pg_temp.jobs('fj-move')));
select pg_temp.check('10d nothing is queued for GitHub', pg_temp.calls() = '{}', pg_temp.calls()::text);
-- With accounts, leaving a group is recorded and asks for the reconciler too, and so does joining one.
insert into public.git_accounts (user_id, provider, instance_url, login, remote_user_id)
select user_id, 'forgejo', 'https://git.trans.test', name || '.login', 1278100 + row_number() over (order by name) from fx_u where name in ('s1', 's2', 's3', 's4', 's5');
select pg_temp.mk_a('fj2', '{"provider": "forgejo", "released": true}');
select pg_temp.mk_group('fj2', 'red', 's1', 's2'), pg_temp.mk_group('fj2', 'blue', 's3', 's4'), pg_temp.mk_group('fj2', 'green', 's5');
update public.repositories set is_github_ready = true where assignment_id = pg_temp.a('fj2');
create temp table fx_fj2 as select pg_temp.g('fj2', 'red') as red, pg_temp.g('fj2', 'blue') as blue;
update fx_kick set n = 0;
select pg_temp.keep('fj2', 'fj2', jsonb_build_array(
  pg_temp.t('fj2', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s1"], "stay": ["s2"]}'),
  pg_temp.t('fj2', '{"type": "merge_to_group", "from": ["blue"], "into": "green", "join": ["s3", "s4"]}')));
select pg_temp.check('10e a split and a merge start the reconciler once', (select n = 1 from fx_kick), (select n::text from fx_kick));
select pg_temp.check('10f everyone who left is recorded', (select count(*) = 3 and bool_and(v.profile_id = any (array[pg_temp.priv('s1'), pg_temp.priv('s3'), pg_temp.priv('s4')]))
  from public.forgejo_group_repo_revocations v, fx_fj2 f where v.assignment_group_id in (f.red, f.blue)));
select pg_temp.check('10g and the joined group is not ready until they have access', (select not is_github_ready from public.repositories where id = pg_temp.r('fj2', 'green')));
select pg_temp.check('10h kicks are no longer put off', coalesce(current_setting('pawtograder.forgejo_kick', true), '') = '');
select public.kick_forgejo_reconciler();
select pg_temp.check('10h so the next one starts it', (select n = 2 from fx_kick), (select n::text from fx_kick));
create or replace function public.invoke_forgejo_reconciler_background_task() returns void language plpgsql as $$ begin raise exception 'no secret'; end $$;
select pg_temp.keep('10i a start that fails doesn''t undo the publish', 'fj2', jsonb_build_array(pg_temp.t('fj2', '{"type": "split_to_individuals", "from": ["red"], "alone": ["s2"]}')));

-- ---------------------------------------------------------------------------------------------
-- 11. All or nothing
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('batch');
select pg_temp.mk_group('batch', 'red', 's1', 's2'), pg_temp.mk_group('batch', 'blue', 's3', 's4');
insert into fx_plan select 'batch', jsonb_build_array(
  pg_temp.t('batch', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"], "r2": ["s2"]}, "seed": true}'),
  pg_temp.t('batch', '{"type": "split_to_individuals", "from": ["blue"], "alone": ["s3", "s4"], "seed": true}'));
select pg_temp.refuse('11a the second is stale, so the first is undone', 'batch', jsonb_set((select v from fx_plan where name = 'batch'),
  array['1', 'expected_active_submission_ids', 'group:' || pg_temp.g('batch', 'blue')], '1'), 'P0001 stale_preview');
-- Fails only after the first has been written.
create function pg_temp.fail_second() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
create trigger zz_fail before insert on public.repository_seed_jobs for each row when (new.target_profile_id is not null) execute function pg_temp.fail_second();
select pg_temp.refuse('11b also when it fails halfway', 'batch', (select v from fx_plan where name = 'batch'), 'P0001 : boom');
drop trigger zz_fail on public.repository_seed_jobs;
select pg_temp.keep('batch', 'batch', (select v from fx_plan where name = 'batch'));
select pg_temp.check('11c both are published, in order', pg_temp.o('batch', 0)->>'transition_type' = 'split_to_groups' and pg_temp.o('batch', 1)->>'transition_type' = 'split_to_individuals'
  and jsonb_array_length(pg_temp.o('batch', 0)->'seed_job_ids') = 2 and jsonb_array_length(pg_temp.o('batch', 1)->'seed_job_ids') = 2);
select pg_temp.check('11d a replay returns both', pg_temp.pub('batch', (select v from fx_plan where name = 'batch'))->'transitions' = (select v->'transitions' from fx_out where name = 'batch'));
select pg_temp.refuse('11e a replay of one with a new one', 'batch', jsonb_build_array((select v->0 from fx_plan where name = 'batch'),
  pg_temp.t('batch', '{"type": "move_with_import", "solo": ["s7"], "new": {"n7": ["s7"]}}')), '23505 idempotency_conflict');

-- ---------------------------------------------------------------------------------------------
-- 12. The 5 seconds a publish has
-- ---------------------------------------------------------------------------------------------
create function pg_temp.limit_wait(p_left interval) returns text language plpgsql as $$
declare
  v_detail text;
begin
  perform public._limit_transition_lock_wait(clock_timestamp() + p_left);
  return current_setting('lock_timeout');
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || ' ' || v_detail || ': ' || sqlerrm;
end $$;
select pg_temp.check('12a a wait is at most half a second', pg_temp.limit_wait('4 seconds') = '500ms', pg_temp.limit_wait('4 seconds'));
select pg_temp.check('12b and no longer than what is left', r.out ~ '^[0-9]+ms$' and rtrim(r.out, 'ms')::integer between 1 and 200, r.out) from pg_temp.limit_wait('200 milliseconds') r(out);
select pg_temp.check('12c afterwards there is none', r.out = '55P03 busy: Transition publish timed out waiting for locks', r.out)
from unnest(array['0', '-1 millisecond', '-1 minute']::interval[]) i cross join lateral pg_temp.limit_wait(i) r(out);
-- Waits that each succeed: no lock is refused, and the time is up only after the members have moved.
select pg_temp.mk_a('slow');
select pg_temp.mk_group('slow', 'red', 's1', 's2'), pg_temp.mk_group('slow', 'blue', 's3');
create function pg_temp.wait_late() returns trigger language plpgsql as $$ begin perform pg_sleep(5.1); return new; end $$;
create function pg_temp.slow_plan() returns jsonb language sql as $$
  select jsonb_build_array(pg_temp.t('slow', '{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}'))
$$;
create trigger zz_wait after insert on public.repository_seed_jobs for each row execute function pg_temp.wait_late();
select pg_temp.refuse('12d late waits that add up to more than 5 seconds undo everything', 'slow', pg_temp.slow_plan(), '55P03 busy: Someone is changing the groups');
drop trigger zz_wait on public.repository_seed_jobs;
create trigger zz_wait after update on public.assignment_group_transitions for each row execute function pg_temp.wait_late();
select pg_temp.refuse('12e also in one of the last steps', 'slow', pg_temp.slow_plan(), '55P03 busy: Someone is changing the groups');
drop trigger zz_wait on public.assignment_group_transitions;
select pg_temp.keep('slow', 'slow', pg_temp.slow_plan());

-- ---------------------------------------------------------------------------------------------
-- 13. A handout that was verified at an earlier commit
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('drift', '{"repo_mode": "template_with_student_forks"}');
select pg_temp.mk_group('drift', 'red', 's1', 's2'), pg_temp.mk_group('drift', 'blue', 's3', 's4');
-- Both are on R1, where handout-1 was verified. GitHub then merges the upstream into them, and R3 is their new commit. For
-- blue it was the handout that was asked for. For red it was another one, so the sync names no verified handout.
insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until)
select pg_temp.r('drift', n), gen_random_uuid(), 'sync_repo_to_handout', clock_timestamp() + interval '2 minutes' from unnest(array['red', 'blue']) n;
create function pg_temp.synced(p_owner text, p_commit text, p_verified text) returns text language plpgsql as $$
begin
  perform public.update_repository_metadata_with_lease(pg_temp.r('drift', p_owner), (select owner_token from public.repository_git_leases where repository_id = pg_temp.r('drift', p_owner)),
    p_synced_repo_sha => p_commit, p_synced_handout_sha => 'handout-3', p_verified_handout_sha => p_verified);
  return (select coalesce(verified_handout_sha, '-') from public.repositories where id = pg_temp.r('drift', p_owner));
end $$;
select pg_temp.check('13a the same commit keeps its handout', r.out = 'handout-1', r.out) from pg_temp.synced('red', pg_temp.sha('driftredbase'), null) r(out);
select pg_temp.check('13b so does a sync that reports no commit', r.out = 'handout-1', r.out) from pg_temp.synced('red', null, null) r(out);
select pg_temp.check('13c a new commit without a verified handout has none', r.out = '-', r.out) from pg_temp.synced('red', pg_temp.sha('R3 red'), null) r(out);
select pg_temp.check('13d one with it has that', r.out = 'handout-3', r.out) from pg_temp.synced('blue', pg_temp.sha('R3 blue'), 'handout-3') r(out);
delete from public.repository_git_leases where repository_id in (pg_temp.r('drift', 'red'), pg_temp.r('drift', 'blue'));
select pg_temp.submit('drift', 'red', 'R3 red'), pg_temp.submit('drift', 'blue', 'R3 blue');
select pg_temp.keep('drift', 'drift', jsonb_build_array(
  pg_temp.t('drift', '{"type": "split_to_groups", "from": ["red"], "new": {"r1": ["s1"], "r2": ["s2"]}, "seed": true}'),
  pg_temp.t('drift', '{"type": "split_to_groups", "from": ["blue"], "new": {"b1": ["s3"], "b2": ["s4"]}, "seed": true}')));
select pg_temp.check('13e copies of the first have an unknown handout, not the old one', (select count(*) = 2 and bool_and(source_sha = pg_temp.sha('R3 red') and source_handout_sha is null) from pg_temp.jobs('drift')));
select pg_temp.check('13f copies of the second have the new one', (select count(*) = 2 and bool_and(source_sha = pg_temp.sha('R3 blue') and source_handout_sha = 'handout-3') from pg_temp.jobs('drift', 1)));

-- ---------------------------------------------------------------------------------------------
-- 14. Which retries the page may offer
-- ---------------------------------------------------------------------------------------------
select pg_temp.mk_a('retry');
select pg_temp.mk_group('retry', 'red', 's1', 's2'), pg_temp.mk_group('retry', 'blue', 's3');
select pg_temp.keep('retry', 'retry', jsonb_build_array(pg_temp.t('retry', '{"type": "merge_to_group", "from": ["red"], "into": "blue", "join": ["s1", "s2"], "seed": true}')));
-- The checks of grading need a copy that asks for it. Only a split can, but the retries don't look at that.
update public.repository_seed_jobs set trigger_submission = true where id = (select id from pg_temp.jobs('retry'));
create temp table fx_retry as select id as job, target_repository_id as target from pg_temp.jobs('retry');
insert into fx_s select 'seeded', pg_temp.submit('retry', 'blue', 'seeded');
update public.submissions set seed_job_id = (select job from fx_retry) where id = (select id from fx_s where name = 'seeded');
create function pg_temp.eligible(p_user text, p_assignment bigint default null, p_class bigint default null) returns text language sql as $$
  select pg_temp.ask(format('select coalesce(string_agg(concat_ws('' '', seed_job_id, can_retry_transfer, can_retry_dispatch), '',''), ''none'') from public.get_assignment_seed_job_retry_eligibility(%s, %s)',
    coalesce(p_class, pg_temp.cls()), coalesce(p_assignment, pg_temp.a('retry'))), p_user)
$$;
select pg_temp.check('14a ' || u || ' may not ask', pg_temp.eligible(u) like '42501: Only instructors%', pg_temp.eligible(u)) from unnest(array['grader', 's1', 'outsider', 'instr2', 'service_role']) u;
select pg_temp.check('14a nor a visitor', pg_temp.eligible('anon') like '42501: permission denied%', pg_temp.eligible('anon'));
select pg_temp.check('14a nor an instructor about another class', pg_temp.eligible('instr', null, 0) like '42501: Only instructors%');
select pg_temp.check('14b a copy that waits for the worker needs no retry, says the ' || u, pg_temp.eligible(u) = (select job || ' f f' from fx_retry), pg_temp.eligible(u)) from unnest(array['instr', 'admin']) u;
select pg_temp.check('14c an assignment without copies has none', pg_temp.eligible('instr', pg_temp.a('auth')) = 'none');
select pg_temp.check('14c nor has one that isn''t in the class', pg_temp.eligible('admin', null, 0) = 'none');

-- Changes the job (p_set) or anything else (p_sql), asks which retries are possible, and tries both. Returns the two answers
-- and then whether each retry was accepted, and undoes all of it.
create function pg_temp.try_retries(p_set text, p_sql text default null) returns text language plpgsql as $$
declare
  v_job bigint := (select job from fx_retry);
  v_out text;
  v_function text;
  v_answer text;
begin
  begin
    execute format('update public.repository_seed_jobs set %s where id = %s', p_set, v_job);
    if p_sql is not null then execute p_sql; end if;
    -- The job comes first, before one that p_sql made.
    v_out := substr(split_part(pg_temp.eligible('instr'), ',', 1), length(v_job::text) + 2);
    foreach v_function in array array['retry_repository_seed_job', 'retry_repository_seed_dispatch'] loop
      begin
        v_answer := pg_temp.ask(format('select public.%s(%s)', v_function, v_job), 'instr');
        raise exception using errcode = 'RB001';
      exception when sqlstate 'RB001' then
        v_out := v_out || case when v_answer like '{"ok": true%' then ' t' when v_answer ~ '^(55000|42501):' then ' f' else ' ' || v_answer end;
      end;
    end loop;
    raise exception using errcode = 'RB002';
  exception when sqlstate 'RB002' then
    return v_out;
  end;
end $$;
create function pg_temp.graded(p_dispatch text, p_more text default '') returns text language sql as $$
  select format('status = ''completed'', result_sha = ''x'', submission_dispatch_status = %L%s', p_dispatch, p_more)
$$;
select pg_temp.check('14d ' || v.label, r.out = v.expected, r.out)
from (values
  ('a failed copy', 'status = ''failed''', null, 't f t f'),
  ('one whose target moved', 'status = ''target_diverged''', null, 't f t f'),
  ('one with a handout conflict', 'status = ''handout_conflict''', null, 't f t f'),
  ('one that runs', 'status = ''running''', null, 'f f f f'),
  ('one that was cancelled', 'status = ''cancelled''', null, 'f f f f'),
  ('one that failed before its repository existed', 'status = ''failed'', target_repository_id = null', null, 'f f f f'),
  ('one that another copy has overtaken', 'status = ''failed''',
   'insert into public.repository_seed_jobs (class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id, approved_recipient_profile_ids, mode, status)
    select class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id, approved_recipient_profile_ids, mode, ''pending'' from public.repository_seed_jobs where id = (select job from fx_retry)', 'f f f f'),
  ('grading that failed', pg_temp.graded('failed'), null, 'f t f t'),
  ('grading of a copy that had nothing to change', replace(pg_temp.graded('dispatch_uncertain'), '''completed''', '''skipped_unchanged'''), null, 'f t f t'),
  ('grading that is done', pg_temp.graded('completed'), null, 'f f f f'),
  ('grading without a commit', replace(pg_temp.graded('failed'), '''x''', 'null'), null, 'f f f f'),
  ('grading that was reserved 14 minutes ago', pg_temp.graded('reserved', ', reserved_at = now() - interval ''14 minutes'''), null, 'f f f f'),
  ('16 minutes ago', pg_temp.graded('reserved', ', reserved_at = now() - interval ''16 minutes'''), null, 'f t f t'),
  ('but dispatched just now', pg_temp.graded('dispatched', ', reserved_at = now() - interval ''16 minutes'', dispatched_at = now()'), null, 'f f f f'),
  ('reserved at an unknown time', pg_temp.graded('ingesting', ', reserved_at = null, dispatched_at = null'), null, 'f f f f'),
  ('uncertain, with a request at work', pg_temp.graded('dispatch_uncertain', ', push_direct_claim_token = gen_random_uuid(), push_direct_claimed_at = now() - interval ''9 minutes'''), null, 'f f f f'),
  ('with a request that is gone', pg_temp.graded('dispatch_uncertain', ', push_direct_claim_token = gen_random_uuid(), push_direct_claimed_at = now() - interval ''11 minutes'''), null, 'f t f t'),
  ('failed, which shut its request out', pg_temp.graded('failed', ', push_direct_claim_token = gen_random_uuid(), push_direct_claimed_at = now()'), null, 'f t f t'),
  ('uncertain, while a submission is written', pg_temp.graded('dispatch_uncertain'),
   'insert into public.submission_ingestion_leases (submission_id, lease_token) select id, gen_random_uuid() from fx_s where name = ''seeded''', 'f f f f'),
  ('once that stopped 3 minutes ago', pg_temp.graded('dispatch_uncertain'),
   'insert into public.submission_ingestion_leases (submission_id, lease_token, leased_at) select id, gen_random_uuid(), now() - interval ''3 minutes'' from fx_s where name = ''seeded''', 'f t f t'),
  ('a failed copy for other recipients', 'status = ''failed'', approved_recipient_profile_ids = approved_recipient_profile_ids[1:2]', null, 'f f f f'),
  ('its grading', pg_temp.graded('failed', ', approved_recipient_profile_ids = approved_recipient_profile_ids[1:2]'), null, 'f f f f'),
  ('a failed copy while seeding is off', 'status = ''failed''', 'select pg_temp.flag(''false'')', 'f f f f'),
  ('its grading, too', pg_temp.graded('failed'), 'select pg_temp.flag(''false'')', 'f f f f'),
  -- Here the page offers less than the functions accept.
  ('a failed copy whose target has a live seed lease', 'status = ''failed''',
   'insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until) select target, gen_random_uuid(), ''seed_repo_from_source'', clock_timestamp() + interval ''1 minute'' from fx_retry', 'f f t f'),
  ('one whose target had one', 'status = ''failed''',
   'insert into public.repository_git_leases (repository_id, owner_token, operation, leased_until) select target, gen_random_uuid(), ''seed_repo_from_source'', clock_timestamp() - interval ''1 second'' from fx_retry', 't f t f'),
  ('grading that nobody asked for', pg_temp.graded('failed', ', trigger_submission = false'), null, 'f f f t')
) v(label, set_sql, more, expected) cross join lateral pg_temp.try_retries(v.set_sql, v.more) r(out);

-- ---------------------------------------------------------------------------------------------
-- 16. Review follow-ups: partial split self-review preservation (High #1) & merge leaderboard sync (Low)
-- ---------------------------------------------------------------------------------------------
-- High #1: A (s1) and B (s2) have self-reviews on Red's S1; A completes theirs. A splits off, B stays on Red.
-- When B's S2 becomes active, A's completed self-review MUST remain on S1 untouched, while B's moves to S2.
select pg_temp.mk_a('sr-split');
select pg_temp.mk_group('sr-split', 'red', 's1', 's2');
insert into fx_s select 'sr-s1', pg_temp.submit('sr-split', 'red', 'sr-s1');
create temp table fx_sr_rubric(id bigint);
insert into fx_sr_rubric
  select id from public.rubrics where assignment_id = pg_temp.a('sr-split') and review_round = 'self-review' limit 1;
with r as (
  insert into public.rubrics (assignment_id, class_id, name, review_round)
  select pg_temp.a('sr-split'), pg_temp.cls(), 'Self Review', 'self-review'
  where not exists (select 1 from fx_sr_rubric)
  returning id
)
insert into fx_sr_rubric select id from r;
create temp table fx_sr_rev(id bigint);
insert into public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
select (select id from fx_s where name = 'sr-s1'), id, pg_temp.cls(), 'Self Review', 0, 0, 0 from fx_sr_rubric
on conflict (submission_id, rubric_id) do nothing;
insert into fx_sr_rev
select sr.id from public.submission_reviews sr
where sr.submission_id = (select id from fx_s where name = 'sr-s1')
  and sr.rubric_id = (select id from fx_sr_rubric);
create temp table fx_sr_ra(who text, id bigint);
with a as (
  insert into public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date, completed_at, completed_by)
  values (pg_temp.cls(), pg_temp.a('sr-split'), (select id from fx_s where name = 'sr-s1'), (select id from fx_sr_rev), (select id from fx_sr_rubric), pg_temp.priv('s1'), now() + interval '1 day', now() - interval '1 hour', pg_temp.priv('s1'))
  returning id
)
insert into fx_sr_ra select 's1', id from a;
with b as (
  insert into public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date)
  values (pg_temp.cls(), pg_temp.a('sr-split'), (select id from fx_s where name = 'sr-s1'), (select id from fx_sr_rev), (select id from fx_sr_rubric), pg_temp.priv('s2'), now() + interval '1 day')
  returning id
)
insert into fx_sr_ra select 's2', id from b;
-- Partial split: s1 moves to new group 'blue', s2 stays on 'red' (surviving source group).
select pg_temp.keep('sr-split', 'sr-split', jsonb_build_array(pg_temp.t('sr-split', '{"type": "split_to_groups", "from": ["red"], "new": {"blue": ["s1"]}, "stay": ["s2"], "seed": false}')));
-- Surviving group 'red' (now only s2) submits S2, deactivating S1.
insert into fx_s select 'sr-s2', pg_temp.submit('sr-split', 'red', 'sr-s2');
set constraints all immediate;
set constraints all deferred;
select pg_temp.check('16a partial split keeps departed student''s completed self-review on S1',
  (select submission_id = (select id from fx_s where name = 'sr-s1') and completed_at is not null and completed_by = pg_temp.priv('s1')
   from public.review_assignments where id = (select id from fx_sr_ra where who = 's1')),
  (select concat_ws('|', submission_id, completed_at is not null, completed_by) from public.review_assignments where id = (select id from fx_sr_ra where who = 's1')));
select pg_temp.check('16b partial split moves remaining member''s self-review to S2',
  (select submission_id = (select id from fx_s where name = 'sr-s2') and completed_at is null
   from public.review_assignments where id = (select id from fx_sr_ra where who = 's2')),
  (select concat_ws('|', submission_id, completed_at is not null) from public.review_assignments where id = (select id from fx_sr_ra where who = 's2')));

-- Low: merging into an already-graded group refreshes the moved student's leaderboard entry (no stale solo/source score).
select pg_temp.mk_a('lb-merge');
select pg_temp.mk_group('lb-merge', 'src', 's1'), pg_temp.mk_group('lb-merge', 'dst', 's2');
insert into fx_s select 'lb-src', pg_temp.submit('lb-merge', 'src', 'lb-src');
insert into fx_s select 'lb-dst', pg_temp.submit('lb-merge', 'dst', 'lb-dst');
insert into public.grader_results (class_id, submission_id, score, max_score, lint_passed, lint_output, lint_output_format)
values (pg_temp.cls(), (select id from fx_s where name = 'lb-src'), 10, 100, true, '', 'text'),
       (pg_temp.cls(), (select id from fx_s where name = 'lb-dst'), 95, 100, true, '', 'text');
select pg_temp.keep('lb-merge', 'lb-merge', jsonb_build_array(pg_temp.t('lb-merge', '{"type": "merge_to_group", "from": ["src"], "into": "dst", "join": ["s1"], "seed": false}')));
select pg_temp.check('16c merging into an already-graded group updates the moved student''s leaderboard entry',
  (select autograder_score = 95 and submission_id = (select id from fx_s where name = 'lb-dst')
   from public.assignment_leaderboard
   where assignment_id = pg_temp.a('lb-merge')
     and public_profile_id = (select public_profile_id from public.user_roles where class_id = pg_temp.cls() and private_profile_id = pg_temp.priv('s1'))),
  (select concat_ws('|', autograder_score, submission_id)
   from public.assignment_leaderboard
   where assignment_id = pg_temp.a('lb-merge')
     and public_profile_id = (select public_profile_id from public.user_roles where class_id = pg_temp.cls() and private_profile_id = pg_temp.priv('s1'))));

-- Medium #3 (re-review): fractional max_score (e.g. 0.25, which rounds to integer 0) must NOT abort publish
-- via check_max_score_positive; must delegate to upsert_assignment_leaderboard_entry which clamps max_score >= 1.
select pg_temp.mk_a('lb-frac');
select pg_temp.mk_group('lb-frac', 'src', 's1'), pg_temp.mk_group('lb-frac', 'dst', 's2');
insert into fx_s select 'lb-frac-dst', pg_temp.submit('lb-frac', 'dst', 'lb-frac-dst');
insert into public.grader_results (class_id, submission_id, score, max_score, lint_passed, lint_output, lint_output_format)
values (pg_temp.cls(), (select id from fx_s where name = 'lb-frac-dst'), 0.25, 0.25, true, '', 'text');
select pg_temp.keep('lb-frac', 'lb-frac', jsonb_build_array(pg_temp.t('lb-frac', '{"type": "merge_to_group", "from": ["src"], "into": "dst", "join": ["s1"], "seed": false}')));
select pg_temp.check('16d Medium #3: fractional max_score (0.25) merge does not abort publish and clamps leaderboard max_score to 1',
  (select autograder_score = 0 and max_score = 1 and submission_id = (select id from fx_s where name = 'lb-frac-dst')
   from public.assignment_leaderboard
   where assignment_id = pg_temp.a('lb-frac')
     and public_profile_id = (select public_profile_id from public.user_roles where class_id = pg_temp.cls() and private_profile_id = pg_temp.priv('s1'))),
  (select concat_ws('|', autograder_score, max_score, submission_id)
   from public.assignment_leaderboard
   where assignment_id = pg_temp.a('lb-frac')
     and public_profile_id = (select public_profile_id from public.user_roles where class_id = pg_temp.cls() and private_profile_id = pg_temp.priv('s1'))));

-- ---------------------------------------------------------------------------------------------
\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS' else 'FAIL' end || ': ' || name || case when not ok and detail is not null then ' -- got ' || detail else '' end
from t_result order by seq;
do $$
declare
  v_failed integer := (select count(*) from t_result where not ok);
begin
  if v_failed > 0 then
    raise exception 'publish-assignment-group-transitions: % of % checks failed', v_failed, (select count(*) from t_result);
  end if;
end $$;
select 'publish-assignment-group-transitions: all checks passed (' || count(*) || ')' from t_result;
rollback;
