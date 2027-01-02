-- Disposable-database checks for supabase/migrations/20261231130000_assignment_group_archival_and_lineage.sql
-- (#1278, PR 1): archived assignment groups, stored repository slugs, and leaving, moving and dissolving
-- groups in one transaction. Design record: docs/adr/assignment-group-archival-and-lineage.md.
--
-- Run against a disposable Supabase database, never production:
--   docker cp supabase/migrations/20261231130000_assignment_group_archival_and_lineage.sql supabase_db_<project>:/tmp/
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -v migration=/tmp/20261231130000_assignment_group_archival_and_lineage.sql \
--     < tests/sql/assignment-group-archival-and-lineage.sql
-- `migration` is the migration's path where psql runs. Section 1 takes the schema back to before the
-- migration, adds old rows and applies the file, so it checks the real backfill, and then undoes all of that.
-- Without the variable, section 1 is skipped with a notice.
-- CI runs it in the "Run assignment group archival SQL tests" step of .github/workflows/deploy.yml.
-- Everything runs in one transaction that is rolled back. Prints a PASS/FAIL line per check, then
-- "assignment-group-archival-and-lineage: all checks passed"; any failed check raises at the end.
-- Locking between two sessions is in assignment-group-archival-concurrency.sh.
--
-- Scenarios:
--   1. backfill: repository names win over earlier groups without one; separator-only names; suffix
--      collisions; a renamed assignment; repositories that exist before ones that failed; groups already
--      empty are archived with members from the audit log, and lose their requests and repository access
--   2. repo_slug: separator-only names, archived name reuse, the blue-42 collision, case, the length cap,
--      repositories waiting to be archived, a supplied value, renames
--   3. copy_groups_from_assignment: upsert by exact name, archived groups on both sides, emptied targets
--   4. leave_assignment_group, leave_forgejo_assignment_group and leave_github_assignment_group: archive or delete,
--      permissions, deadline
--   5. instructor_move_student_between_groups: no personal repository, due date exceptions, permissions
--   6. lifecycle guards: direct writes, joining (also by invitation and by approved request), inviting, requesting
--   7. frozen reviews: targets, recomputation, direct edits, release, conflicts, gradebook, RLS
--   8. rubric edits, code walks, bulk assignment and enrollment merges around archived submissions
--   9. joining a group leaves review assignments on the individual submission
--  10. a platform administrator without a profile adds a member
--  11. publish_assignment_group_changes: archive, delete, name reuse, one repository pass
--  12. forks keep their recorded upstream, whose group is archived rather than deleted; repository jobs skip
--      archived groups
--  13. transitions keep a group from being deleted
--  14. self-reviews follow the student's current submission through group changes
--  15. an ingestion that finishes after its group was archived, and choosing an archived submission
--  16. delete_assignment_with_all_data with all of the above, and with released reviews in an archived group

\set ON_ERROR_STOP on
\set QUIET on
\timing off
-- Discard the result rows of the fixture and helper SELECTs; failures are collected in t_result.
\o /dev/null
set client_min_messages = error;
begin;

create temp table t_result(seq serial, name text, ok boolean, detail text);
create or replace function pg_temp.check(p_name text, p_ok boolean, p_detail text default null) returns void
language sql as $$ insert into t_result (name, ok, detail) values (p_name, coalesce(p_ok, false), p_detail) $$;

-- Runs p_sql, as a user of fx_u when p_user is given, and returns 'ok' or '<sqlstate>: <message>'.
create or replace function pg_temp.try(p_sql text, p_user text default null, p_role text default 'authenticated') returns text
language plpgsql as $$
declare
  v_uid uuid;
begin
  if p_user is not null then
    select user_id into strict v_uid from fx_u where name = p_user;
    perform set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', p_role)::text, true);
    perform set_config('role', p_role, true);
  end if;
  execute p_sql;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end $$;

-- Rows p_sql returns when run as a user.
create or replace function pg_temp.rows_as(p_sql text, p_user text) returns bigint
language plpgsql as $$
declare
  v_uid uuid;
  v_n bigint;
begin
  select user_id into strict v_uid from fx_u where name = p_user;
  perform set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  execute 'select count(*) from (' || p_sql || ') q' into v_n;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  return v_n;
end $$;

-- What a commit does: runs the deferred triggers, and forgets which recomputes they have done.
create or replace function pg_temp.commit_triggers() returns void language plpgsql as $$
begin
  set constraints all immediate;
  set constraints all deferred;
  perform set_config('pawtograder.deferred_recompute_claims', '', true);
end $$;

create temp table fx_class(id bigint, slug text);
with c as (
  insert into public.classes (name, slug, github_org, time_zone, features)
  values ('Issue 1278 Class', 'i1278-' || left(gen_random_uuid()::text, 8), 'test-org-1278', 'America/New_York',
          '[{"name": "cloud-workspaces", "enabled": true}]')
  returning id, slug
)
insert into fx_class select id, slug from c;
create or replace function pg_temp.cls() returns bigint language sql as $$ select id from fx_class $$;

create temp table fx_u(name text primary key, role public.app_role, user_id uuid, priv uuid, pub uuid, gh text);
insert into fx_u
select n, case when n = 'instr' then 'instructor' when n like 'grader%' then 'grader' else 'student' end::public.app_role,
       gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'gh-' || n || '-' || left(gen_random_uuid()::text, 6)
from unnest(array['s1', 's2', 's3', 's4', 's5', 's6', 'instr', 'grader1', 'grader2']) n;
insert into auth.users (id, email, aud, role)
select user_id, name || '-' || left(user_id::text, 8) || '@i1278.test', 'authenticated', 'authenticated' from fx_u;
insert into public.users (user_id, email, name, github_username)
select user_id, name || '-' || left(user_id::text, 8) || '@i1278.test', name, gh from fx_u
on conflict (user_id) do update set github_username = excluded.github_username;
insert into public.profiles (id, class_id, is_private_profile, name)
select priv, pg_temp.cls(), true, name from fx_u
union all
select pub, pg_temp.cls(), false, name || ' (public)' from fx_u;
insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, github_org_confirmed)
select user_id, pg_temp.cls(), role, priv, pub, true from fx_u;

-- A platform administrator with no role in the class.
insert into fx_u values ('admin', 'admin', gen_random_uuid(), null, null, null);
insert into auth.users (id, email, aud, role)
select user_id, 'admin-' || left(user_id::text, 8) || '@i1278.test', 'authenticated', 'authenticated' from fx_u where name = 'admin';
insert into public.users (user_id, email, name)
select user_id, 'admin-' || left(user_id::text, 8) || '@i1278.test', name from fx_u where name = 'admin'
on conflict (user_id) do nothing;
insert into public.user_privileges (user_id, class_id, role) select user_id, 0, 'admin' from fx_u where name = 'admin';

create or replace function pg_temp.uid(n text) returns uuid language sql as $$ select user_id from fx_u where name = n $$;
create or replace function pg_temp.priv(n text) returns uuid language sql as $$ select priv from fx_u where name = n $$;
create or replace function pg_temp.privs(variadic n text[]) returns uuid[] language sql as $$
  select array(select priv from fx_u where name = any(n) order by priv)
$$;

create temp table fx_a(name text primary key, id bigint);
create or replace function pg_temp.a(n text) returns bigint language sql as $$ select id from fx_a where name = n $$;
create or replace function pg_temp.release(p_a text) returns void language sql as $$
  update public.assignments set release_date = now() - interval '1 hour' where id = pg_temp.a(p_a)
$$;
create or replace function pg_temp.mk_assignment(
  p_slug text,
  p_repo_mode public.assignment_repo_mode default 'template_only_staff',
  p_released boolean default true,
  p_source bigint default null,
  p_provider text default 'github'
) returns bigint language plpgsql as $$
declare
  v_id bigint;
begin
  with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id)
  insert into public.assignments (
    class_id, title, slug, due_date, release_date, group_config, repo_mode, submission_mode, template_repo,
    latest_template_sha, source_assignment_id, protect_block_force_push, git_provider, self_review_setting_id
  )
  select
    pg_temp.cls(), p_slug, p_slug, now() + interval '7 days', now() + interval '1 day', 'both', p_repo_mode, 'push',
    case when p_repo_mode in ('none', 'no_submission', 'fork_from_prior_assignment') then null
         when p_provider = 'forgejo' then (select slug from fx_class) || '/handout-' || p_slug
         else 'test-org-1278/handout-' || p_slug end,
    'sha-1', p_source, p_repo_mode not in ('none', 'no_submission'), p_provider, s.id
  from s returning id into v_id;
  insert into fx_a values (p_slug, v_id);
  if p_released then
    perform pg_temp.release(p_slug);
  end if;
  return v_id;
end $$;

create or replace function pg_temp.join_group(p_group bigint, variadic p_members text[]) returns void language sql as $$
  insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  select ag.id, ag.assignment_id, ag.class_id, u.priv, pg_temp.priv('instr')
  from public.assignment_groups ag, fx_u u
  where ag.id = p_group and u.name = any(p_members)
$$;
create or replace function pg_temp.mk_group(p_a text, p_name text, variadic p_members text[] default '{}') returns bigint
language plpgsql as $$
declare
  v_id bigint;
begin
  insert into public.assignment_groups (assignment_id, class_id, name) values (pg_temp.a(p_a), pg_temp.cls(), p_name)
  returning id into v_id;
  perform pg_temp.join_group(v_id, variadic p_members);
  return v_id;
end $$;
-- The active group with this name.
create or replace function pg_temp.g(p_a text, p_name text) returns bigint language sql as $$
  select id from public.assignment_groups
  where assignment_id = pg_temp.a(p_a) and name = p_name and to_jsonb(assignment_groups)->>'archived_at' is null
$$;
create or replace function pg_temp.slug(p_group bigint) returns text language sql as $$
  select to_jsonb(ag)->>'repo_slug' from public.assignment_groups ag where id = p_group
$$;
create or replace function pg_temp.archived(p_group bigint) returns boolean language sql as $$
  select to_jsonb(ag)->>'archived_at' is not null from public.assignment_groups ag where id = p_group
$$;
create or replace function pg_temp.membership(p_a text, p_member text) returns bigint language sql as $$
  select id from public.assignment_groups_members where assignment_id = pg_temp.a(p_a) and profile_id = pg_temp.priv(p_member)
$$;
create or replace function pg_temp.repo_name(p_a text, p_rest text) returns text language sql as $$
  select 'test-org-1278/' || (select slug from fx_class) || '-' || slug || '-' || p_rest from public.assignments where id = pg_temp.a(p_a)
$$;
create or replace function pg_temp.mk_repo(p_a text, p_group bigint, p_repository text) returns bigint language sql as $$
  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, is_github_ready, git_provider)
  select a.id, a.class_id, p_group, p_repository, true, a.git_provider from public.assignments a where a.id = pg_temp.a(p_a)
  returning id
$$;
create or replace function pg_temp.mk_sub(p_a text, p_group bigint, p_member text default null) returns bigint language sql as $$
  insert into public.submissions (assignment_id, class_id, assignment_group_id, profile_id, sha, repository, run_attempt, run_number)
  values (pg_temp.a(p_a), pg_temp.cls(), p_group, pg_temp.priv(p_member), gen_random_uuid()::text, 'test-org-1278/x', 1, 1)
  returning id
$$;
-- Jobs of one method waiting for one repository.
create or replace function pg_temp.jobs(p_method text, p_repository text) returns setof jsonb language sql as $$
  select q.message->'args' from pgmq.q_async_calls q
  where q.message->>'method' = p_method
    and p_repository in (q.message->'args'->>'repo', (q.message->'args'->>'org') || '/' || (q.message->'args'->>'repo'),
                         (q.message->'args'->>'org') || '/' || (q.message->'args'->>'repoName'))
  union all
  select q.message->'args' from pgmq.q_async_calls_low_priority q
  where q.message->>'method' = p_method
    and p_repository in (q.message->'args'->>'repo', (q.message->'args'->>'org') || '/' || (q.message->'args'->>'repo'))
$$;

-- ============================================================================
-- 1. Backfill
-- ============================================================================
\if :{?migration}
-- Later migrations replace functions of this one, so what applying it again does is undone after this section.
savepoint before_backfill;
select pg_temp.mk_assignment('backfill', p_released => false);
select pg_temp.mk_assignment(rpad('bflong', 90, 'x'), p_released => false);
select pg_temp.mk_assignment('bf-fork-src', p_released => false);
select pg_temp.mk_assignment('bf-fork', 'fork_from_prior_assignment', false, pg_temp.a('bf-fork-src'));
select pg_temp.commit_triggers();

-- Back to the schema before the migration.
drop index if exists public.unique_assignment_group_repo_slug_lower, public.unique_active_assignment_group_name,
  public.unique_active_assignment_group_name_lower;
do $$
begin
  if exists (select 1 from pg_attribute where attrelid = 'public.assignment_groups'::regclass and attname = 'repo_slug' and not attisdropped) then
    alter table public.assignment_groups alter column repo_slug drop default, alter column repo_slug drop not null;
    alter table public.assignment_groups add constraint unique_assignment_group_name unique (assignment_id, name);
    create unique index unique_assignment_groups_name_assignment_id on public.assignment_groups (lower(name), assignment_id);
  end if;
end $$;
-- '---' predates the name check, and new rows must not get a slug.
alter table public.assignment_groups disable trigger user;

create temp table fx_bf(name text primary key, id bigint);
create or replace function pg_temp.bf(n text) returns bigint language sql as $$ select id from fx_bf where name = n $$;
do $$
declare
  n text;
  v_id bigint;
begin
  foreach n in array array['Blue-', 'Blue', '---', 'red-', 'red', 'red-suffix', 'moved', 'twin', 'worked', 'excused', 'unused', 'plain', 'dup-failed', 'dup-made', 'blue-group-red', 'renamed-since']
  loop
    insert into public.assignment_groups (assignment_id, class_id, name) values (pg_temp.a('backfill'), pg_temp.cls(), n)
    returning id into v_id;
    insert into fx_bf values (n, v_id);
  end loop;
end $$;
select pg_temp.mk_repo('backfill', pg_temp.bf('Blue'), pg_temp.repo_name('backfill', 'group-Blue'));
select pg_temp.mk_repo('backfill', pg_temp.bf('red'), pg_temp.repo_name('backfill', 'group-red'));
select pg_temp.mk_repo('backfill', pg_temp.bf('red-suffix'), pg_temp.repo_name('backfill', 'group-RED-' || pg_temp.bf('red-')));
select pg_temp.mk_repo('backfill', pg_temp.bf('moved'), 'test-org-1278/older-slug-hw-group-Original-Name');
select pg_temp.mk_repo('backfill', pg_temp.bf('twin'), 'test-org-1278/older-slug-hw-group-BLUE');

-- The earlier group's repository was never created; the later one's exists under the same name in another case.
select pg_temp.mk_repo('backfill', pg_temp.bf('dup-failed'), pg_temp.repo_name('backfill', 'group-DUP'));
update public.repositories set is_github_ready = false, creation_error = 'failed' where assignment_group_id = pg_temp.bf('dup-failed');
select pg_temp.mk_repo('backfill', pg_temp.bf('dup-made'), pg_temp.repo_name('backfill', 'group-dup'));
select pg_temp.mk_repo('backfill', pg_temp.bf('blue-group-red'), 'test-org-1278/older-slug-hw-group-blue-group-red');
select pg_temp.mk_repo('backfill', pg_temp.bf('renamed-since'), 'test-org-1278/older-slug-hw-group-up-group-down');
-- No repository name fits here, so a group without one falls back to group-<id>, which another already has.
with g as (
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.a(rpad('bflong', 90, 'x')), pg_temp.cls(), 'no-room'), (pg_temp.a(rpad('bflong', 90, 'x')), pg_temp.cls(), 'has-repo')
  returning id, name
)
insert into fx_bf select name, id from g;
select pg_temp.mk_repo(rpad('bflong', 90, 'x'), pg_temp.bf('has-repo'),
  pg_temp.repo_name(rpad('bflong', 90, 'x'), 'group-group-' || pg_temp.bf('no-room')));
select pg_temp.mk_repo('backfill', pg_temp.bf('worked'), pg_temp.repo_name('backfill', 'group-worked'));

select pg_temp.join_group(pg_temp.bf('worked'), 's1', 's2');
insert into public.assignment_group_invitations (assignment_group_id, class_id, inviter, invitee)
select pg_temp.bf(n), pg_temp.cls(), pg_temp.priv('s1'), pg_temp.priv('s6') from unnest(array['worked', 'plain']) n;
insert into public.assignment_group_join_request (assignment_group_id, assignment_id, class_id, profile_id, status)
values (pg_temp.bf('worked'), pg_temp.a('backfill'), pg_temp.cls(), pg_temp.priv('s6'), 'pending'),
       (pg_temp.bf('worked'), pg_temp.a('backfill'), pg_temp.cls(), pg_temp.priv('s5'), 'rejected'),
       (pg_temp.bf('plain'), pg_temp.a('backfill'), pg_temp.cls(), pg_temp.priv('s6'), 'pending');
select pg_temp.join_group(pg_temp.bf('excused'), 's3');
select pg_temp.join_group(pg_temp.bf('unused'), 's4');
select pg_temp.join_group(pg_temp.bf('plain'), 's5');
create temp table fx_bf_sub as select pg_temp.mk_sub('backfill', pg_temp.bf('worked')) as id;
insert into public.assignment_due_date_exceptions (assignment_id, class_id, assignment_group_id, creator_id, hours)
values (pg_temp.a('backfill'), pg_temp.cls(), pg_temp.bf('excused'), pg_temp.priv('instr'), 24);
delete from public.assignment_groups_members where assignment_group_id in (pg_temp.bf('worked'), pg_temp.bf('excused'), pg_temp.bf('unused'));
-- As if the audit log no longer reached back to this departure.
delete from public.audit where class_id = pg_temp.cls() and "table" = 'assignment_groups_members'
  and old->>'assignment_group_id' = pg_temp.bf('excused')::text;

with g as (
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.a('bf-fork-src'), pg_temp.cls(), 'forked'), (pg_temp.a('bf-fork'), pg_temp.cls(), 'forked')
  returning id, assignment_id
)
insert into fx_bf select a.name, g.id from g join fx_a a on a.id = g.assignment_id;
select pg_temp.mk_repo('bf-fork-src', pg_temp.bf('bf-fork-src'), pg_temp.repo_name('bf-fork-src', 'group-forked'));
select pg_temp.mk_repo('bf-fork', pg_temp.bf('bf-fork'), pg_temp.repo_name('bf-fork', 'group-forked'));

alter table public.assignment_groups enable trigger user;
select pg_temp.commit_triggers();
\i :migration

select pg_temp.check('1a a repository keeps its slug although an earlier group without one has the same name',
  pg_temp.slug(pg_temp.bf('Blue')) = 'Blue' and pg_temp.slug(pg_temp.bf('Blue-')) = 'Blue-' || pg_temp.bf('Blue-'),
  pg_temp.slug(pg_temp.bf('Blue')) || ', ' || pg_temp.slug(pg_temp.bf('Blue-')));
select pg_temp.check('1b a separator-only name gets group-<id>', pg_temp.slug(pg_temp.bf('---')) = 'group-' || pg_temp.bf('---'),
  pg_temp.slug(pg_temp.bf('---')));
select pg_temp.check('1c when name-<id> is taken too, ignoring case, a counter follows',
  pg_temp.slug(pg_temp.bf('red-')) = 'red-' || pg_temp.bf('red-') || '-1', pg_temp.slug(pg_temp.bf('red-')));
select pg_temp.check('1d the slug is read after -group- when the assignment was renamed',
  pg_temp.slug(pg_temp.bf('moved')) = 'Original-Name', pg_temp.slug(pg_temp.bf('moved')));
select pg_temp.check('1e of two repositories with one slug, the later group gets a new one',
  pg_temp.slug(pg_temp.bf('twin')) = 'twin', pg_temp.slug(pg_temp.bf('twin')));
select pg_temp.check('1f an empty group with submissions is archived with the members the audit log has',
  (select ag.archived_reason = 'empty' and s.former_member_profile_ids = pg_temp.privs('s1', 's2')
     from public.assignment_groups ag join public.assignment_group_archive_snapshots s on s.assignment_group_id = ag.id
    where ag.id = pg_temp.bf('worked') and ag.archived_at is not null));
select pg_temp.check('1g an empty group with a due date exception and no audit rows gets an empty snapshot',
  (select s.former_member_profile_ids = '{}' from public.assignment_group_archive_snapshots s
    where s.assignment_group_id = pg_temp.bf('excused')));
select pg_temp.check('1h other groups stay active',
  not pg_temp.archived(pg_temp.bf('unused')) and not pg_temp.archived(pg_temp.bf('plain'))
  and (select count(*) = 2 from public.assignment_group_archive_snapshots where assignment_id = pg_temp.a('backfill')));
select pg_temp.check('1i an existing fork records its upstream',
  (select r.fork_upstream_repository = pg_temp.repo_name('bf-fork-src', 'group-forked')
     from public.repositories r where r.assignment_group_id = pg_temp.bf('bf-fork')));
select pg_temp.check('1j the old name constraint and index are gone, and the triggers are back on',
  not exists (select 1 from pg_class where relname in ('unique_assignment_group_name', 'unique_assignment_groups_name_assignment_id'))
  and not exists (select 1 from pg_trigger where tgrelid = 'public.assignment_groups'::regclass and not tgisinternal and tgenabled = 'D'));
select pg_temp.check('1k a repository that exists keeps its slug over an earlier group''s that failed',
  pg_temp.slug(pg_temp.bf('dup-made')) = 'dup' and pg_temp.slug(pg_temp.bf('dup-failed')) = 'dup-failed',
  pg_temp.slug(pg_temp.bf('dup-made')) || ', ' || pg_temp.slug(pg_temp.bf('dup-failed')));
select pg_temp.check('1l a group name that contains -group- is kept whole',
  pg_temp.slug(pg_temp.bf('blue-group-red')) = 'blue-group-red' and pg_temp.slug(pg_temp.bf('renamed-since')) = 'up-group-down',
  pg_temp.slug(pg_temp.bf('blue-group-red')) || ', ' || pg_temp.slug(pg_temp.bf('renamed-since')));
select pg_temp.check('1m the group-<id> fallback avoids a slug that is taken',
  pg_temp.slug(pg_temp.bf('has-repo')) = 'group-' || pg_temp.bf('no-room')
  and pg_temp.slug(pg_temp.bf('no-room')) = 'group-' || pg_temp.bf('no-room') || '-1', pg_temp.slug(pg_temp.bf('no-room')));
select pg_temp.check('1n a group archived by the backfill loses its invitations and pending requests; an active one keeps them',
  not exists (select 1 from public.assignment_group_invitations where assignment_group_id = pg_temp.bf('worked'))
  and (select array_agg(status::text) = '{rejected}' from public.assignment_group_join_request where assignment_group_id = pg_temp.bf('worked'))
  and exists (select 1 from public.assignment_group_invitations where assignment_group_id = pg_temp.bf('plain'))
  and exists (select 1 from public.assignment_group_join_request where assignment_group_id = pg_temp.bf('plain')));
select pg_temp.check('1o and every student is removed from its repository',
  (select count(*) = 1 and bool_and(j->'githubUsernames' = '[]'::jsonb)
     from pg_temp.jobs('sync_repo_permissions', pg_temp.repo_name('backfill', 'group-worked')) j));
select json_agg(json_build_object('name', name, 'ok', ok, 'detail', detail) order by seq) as backfill_results from t_result \gset
rollback to savepoint before_backfill;
insert into t_result (name, ok, detail) select * from json_to_recordset(:'backfill_results') as r(name text, ok boolean, detail text);
\else
\o
\echo NOTICE: skipping the backfill checks (section 1): run with -v migration=<path of the migration file>
\o /dev/null
\endif

-- ============================================================================
-- 2. repo_slug
-- ============================================================================
select pg_temp.mk_assignment('slugs', p_released => false);
select pg_temp.mk_assignment('slugs-none', 'none', false);

-- Archives a group the way the lifecycle functions do: as a student would leave behind one with a submission.
create or replace function pg_temp.archive(p_a text, p_group bigint) returns void language plpgsql as $$
begin
  perform pg_temp.join_group(p_group, 's6');
  perform pg_temp.mk_sub(p_a, p_group);
  delete from public.assignment_groups_members where assignment_group_id = p_group;
  if public.dissolve_or_archive_empty_assignment_group(p_group, 'empty', pg_temp.privs('s6'), null) <> 'archived' then
    raise exception 'group % was not archived', p_group;
  end if;
end $$;

select pg_temp.check('2a --- becomes group-<id> where no repositories are created',
  (select pg_temp.slug(g) = 'group-' || g from (select pg_temp.mk_group('slugs-none', '---') as g) x));
select pg_temp.check('2b --- is still refused where repositories are created',
  pg_temp.try($$select pg_temp.mk_group('slugs', '---')$$) like '23514: Group name "---" cannot be used%');

create temp table fx_blue as select pg_temp.mk_group('slugs', 'blue') as id;
select pg_temp.check('2c the slug is the name', pg_temp.slug((select id from fx_blue)) = 'blue');
select pg_temp.check('2d an active group blocks its name, in any case or punctuation',
  pg_temp.try($$select pg_temp.mk_group('slugs', 'blue')$$) like '23505:%'
  and pg_temp.try($$select pg_temp.mk_group('slugs', 'BLUE')$$) like '23505:%'
  and pg_temp.try($$select pg_temp.mk_group('slugs', 'blue-')$$) like '23505:%');
select pg_temp.archive('slugs', (select id from fx_blue));
create temp table fx_blue2 as select pg_temp.mk_group('slugs', 'BLUE') as id;
select pg_temp.check('2e an archived name can be used again and gets its own slug',
  pg_temp.slug((select id from fx_blue2)) = 'BLUE-' || (select id from fx_blue2), pg_temp.slug((select id from fx_blue2)));

-- blue-42: the id suffix is itself another group's name.
select pg_temp.archive('slugs', (select id from fx_blue2));
create temp table fx_42 as select nextval(pg_get_serial_sequence('public.assignment_groups', 'id')) as id;
select pg_temp.mk_group('slugs', 'blue-' || (select id from fx_42));
insert into public.assignment_groups (id, assignment_id, class_id, name)
select id, pg_temp.a('slugs'), pg_temp.cls(), 'blue' from fx_42;
select pg_temp.check('2f blue does not take the slug of a group named blue-<its id>',
  pg_temp.slug((select id from fx_42)) = 'blue-' || (select id from fx_42) || '-1', pg_temp.slug((select id from fx_42)));

select pg_temp.check('2g the unique index ignores case', pg_temp.try(
  format($$alter table public.assignment_groups disable trigger user;
           insert into public.assignment_groups (assignment_id, class_id, name, repo_slug) values (%s, %s, 'other', 'BLUE')$$,
         pg_temp.a('slugs'), pg_temp.cls())) like '23505:%unique_assignment_group_repo_slug_lower%');

create temp table fx_supplied(id bigint);
with g as (
  insert into public.assignment_groups (assignment_id, class_id, name, repo_slug)
  values (pg_temp.a('slugs'), pg_temp.cls(), 'supplied', 'someone-elses') returning id
)
insert into fx_supplied select id from g;
select pg_temp.check('2h a supplied slug is replaced', pg_temp.slug((select id from fx_supplied)) = 'supplied');
update public.assignment_groups set name = 'renamed' where id = (select id from fx_supplied);
select pg_temp.check('2i a rename keeps the slug',
  (select name = 'renamed' and repo_slug = 'supplied' from public.assignment_groups where id = (select id from fx_supplied)));
select pg_temp.check('2j a rename onto an active name is refused',
  pg_temp.try(format('update public.assignment_groups set name = ''Blue'' where id = %s', (select id from fx_supplied))) like '23505:%');

-- 100 characters: <course>-<assignment>-group-<slug>.
select pg_temp.mk_assignment(rpad('long', 70, 'x'), p_released => false);
create temp table fx_long(n integer, id bigint);
insert into fx_long select 1, pg_temp.mk_group(rpad('long', 70, 'x'), 'abcdefghijklmnopqrstuvwxyz');
select pg_temp.archive(rpad('long', 70, 'x'), (select id from fx_long where n = 1));
insert into fx_long select 2, pg_temp.mk_group(rpad('long', 70, 'x'), 'abcdefghijklmnopqrstuvwxyz');
select pg_temp.check('2k names are cut so the repository name fits, suffix included',
  (select bool_and(length((select slug from fx_class) || '-' || rpad('long', 70, 'x') || '-group-' || pg_temp.slug(id)) <= 100)
      and min(length(pg_temp.slug(id))) filter (where n = 1) = 100 - 14 - 1 - 70 - 7
      and bool_and(pg_temp.slug(id) like '%-' || id) filter (where n = 2) from fx_long),
  (select string_agg(pg_temp.slug(id), ', ') from fx_long));
select pg_temp.mk_assignment(rpad('toolong', 90, 'x'), p_released => false);
select pg_temp.check('2l a prefix that leaves no room is refused with the reason',
  pg_temp.try($$select pg_temp.mk_group(rpad('toolong', 90, 'x'), 'a')$$) like '23514: The course slug % too long to name a repository%');

-- A name the database no longer knows but the host may still have.
select public.enqueue_github_archive_repo(pg_temp.cls(), 'test-org-1278',
  split_part(pg_temp.repo_name('slugs', 'group-Pending'), '/', 2), 'test');
select pg_temp.check('2m a repository waiting to be archived on GitHub keeps its name',
  (select pg_temp.slug(g) = 'pending-' || g from (select pg_temp.mk_group('slugs', 'pending') as g) x));
insert into public.repositories (assignment_id, class_id, profile_id, repository, git_provider)
values (pg_temp.a('slugs'), pg_temp.cls(), pg_temp.priv('s1'), pg_temp.repo_name('slugs', 'group-Leftover'), 'github');
select pg_temp.check('2n so does any other repository row, ignoring case',
  (select pg_temp.slug(g) = 'leftover-' || g from (select pg_temp.mk_group('slugs', 'leftover') as g) x));
select pg_temp.mk_assignment('slugs-fj', p_released => false, p_provider => 'forgejo');
select public.queue_forgejo_repo_archives(array[pg_temp.cls()],
  array[lower((select slug || '/' || slug from fx_class) || '-slugs-fj-group-pending')]);
select pg_temp.check('2o and a repository waiting to be archived on Forgejo',
  (select pg_temp.slug(g) = 'Pending-' || g from (select pg_temp.mk_group('slugs-fj', 'Pending') as g) x));

-- ============================================================================
-- 3. copy_groups_from_assignment
-- ============================================================================
select pg_temp.mk_assignment('copy-src', p_released => false);
select pg_temp.mk_assignment('copy-dst', p_released => false);
select pg_temp.mk_group('copy-src', 'keep', 's1', 's2');
create temp table fx_copy(name text primary key, id bigint);
insert into fx_copy select 'src-old', pg_temp.mk_group('copy-src', 'old');
select pg_temp.archive('copy-src', (select id from fx_copy where name = 'src-old'));
insert into fx_copy select 'dst-keep', pg_temp.mk_group('copy-dst', 'keep', 's3');
insert into fx_copy select 'dst-worked', pg_temp.mk_group('copy-dst', 'worked', 's1', 's4');
insert into fx_copy select 'dst-idle', pg_temp.mk_group('copy-dst', 'idle', 's5');
select pg_temp.mk_sub('copy-dst', (select id from fx_copy where name = 'dst-worked'));
update public.assignment_groups set mentor_profile_id = pg_temp.priv('grader1') where id = pg_temp.g('copy-src', 'keep');
create or replace function pg_temp.fc(n text) returns bigint language sql as $$ select id from fx_copy where name = n $$;

select pg_temp.check('3a copying succeeds', pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)',
  pg_temp.cls(), pg_temp.a('copy-src'), pg_temp.a('copy-dst')), 'instr') = 'ok');
select pg_temp.commit_triggers();
select pg_temp.check('3b a target group with the same name is reused, with its slug and the source''s mentor',
  (select ag.id = pg_temp.fc('dst-keep') and ag.repo_slug = 'keep' and ag.mentor_profile_id = pg_temp.priv('grader1')
     from public.assignment_groups ag where ag.id = pg_temp.g('copy-dst', 'keep')));
select pg_temp.check('3c it has the source''s members',
  (select array_agg(profile_id order by profile_id) = pg_temp.privs('s1', 's2') from public.assignment_groups_members
    where assignment_group_id = pg_temp.fc('dst-keep')));
select pg_temp.check('3d archived source groups are not copied', pg_temp.g('copy-dst', 'old') is null);
select pg_temp.check('3e an emptied target group with submissions is archived with its members',
  (select s.former_member_profile_ids = pg_temp.privs('s1', 's4') and s.archived_reason = 'dissolved' and s.actor_user_id = pg_temp.uid('instr')
     from public.assignment_group_archive_snapshots s where s.assignment_group_id = pg_temp.fc('dst-worked')));
select pg_temp.check('3f one without is deleted', not exists (select 1 from public.assignment_groups where id = pg_temp.fc('dst-idle')));
-- The archived 'worked' must not be the conflict target of a new source group with that name.
select pg_temp.mk_group('copy-src', 'worked', 's4');
select pg_temp.check('3g copying again succeeds', pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)',
  pg_temp.cls(), pg_temp.a('copy-src'), pg_temp.a('copy-dst')), 'instr') = 'ok');
select pg_temp.check('3h a new group takes the archived name, and the archived one gets no members',
  pg_temp.g('copy-dst', 'worked') <> pg_temp.fc('dst-worked')
  and pg_temp.slug(pg_temp.g('copy-dst', 'worked')) = 'worked-' || pg_temp.g('copy-dst', 'worked')
  and (select array_agg(assignment_group_id) = array[pg_temp.g('copy-dst', 'worked')] from public.assignment_groups_members
        where assignment_id = pg_temp.a('copy-dst') and profile_id = pg_temp.priv('s4')));

-- The transaction settings a function turns on for itself.
create or replace function pg_temp.settings_off() returns boolean language sql as $$
  select coalesce(current_setting('pawtograder.suppress_repo_sync', true), '') = ''
     and coalesce(current_setting('pawtograder.allow_archived_review_delete', true), '') = ''
     and coalesce(current_setting('pawtograder.allow_group_lifecycle_write', true), '') = ''
$$;
-- Section 4's fixture is the unrelated operation that follows in this transaction: 4a needs the per-row
-- repository creation that copying suppresses for itself.
select pg_temp.check('3i copying leaves repository creation switched on', pg_temp.settings_off());
select set_config('pawtograder.suppress_repo_sync', 'on', true);
select pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)',
  pg_temp.cls(), pg_temp.a('copy-src'), pg_temp.a('copy-dst')), 'instr');
select pg_temp.check('3j and leaves it off for a caller that had switched it off', current_setting('pawtograder.suppress_repo_sync') = 'on');
select set_config('pawtograder.suppress_repo_sync', '', true);

-- An existing target group is only updated, so it needs neither a new slug nor a name that is valid today.
-- 99 characters are used up here, which leaves one for the slug and none for a suffix.
select pg_temp.mk_assignment(rpad('copy-long', 77, 'x'), p_released => false);
select pg_temp.mk_group(rpad('copy-long', 77, 'x'), 'a');
select pg_temp.mk_assignment('copy-src-2', 'none', false);
select pg_temp.mk_group('copy-src-2', 'a', 's1');
select pg_temp.mk_assignment('copy-old-name', 'none', false);
insert into fx_copy select 'old-name', pg_temp.mk_group('copy-old-name', '---');
select pg_temp.mk_assignment('copy-src-3', 'none', false);
select pg_temp.mk_group('copy-src-3', '---', 's2');
update public.assignments set repo_mode = 'template_only_staff', protect_block_force_push = true, template_repo = 'test-org-1278/handout'
where id = pg_temp.a('copy-old-name');
select pg_temp.check('3k copying onto a group whose slug leaves no room for another', pg_temp.try(format(
  'select public.copy_groups_from_assignment(%s, %s, %s)', pg_temp.cls(), pg_temp.a('copy-src-2'), pg_temp.a(rpad('copy-long', 77, 'x'))), 'instr') = 'ok'
  and pg_temp.slug(pg_temp.g(rpad('copy-long', 77, 'x'), 'a')) = 'a');
select pg_temp.check('3l or whose name predates the name rules', pg_temp.try(format(
  'select public.copy_groups_from_assignment(%s, %s, %s)', pg_temp.cls(), pg_temp.a('copy-src-3'), pg_temp.a('copy-old-name')), 'instr') = 'ok'
  and pg_temp.g('copy-old-name', '---') = pg_temp.fc('old-name') and pg_temp.membership('copy-old-name', 's2') is not null);
select pg_temp.mk_assignment('copy-admin-dst', 'none', false);
create temp table fx_admin_copy as select pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)',
  pg_temp.cls(), pg_temp.a('copy-src-3'), pg_temp.a('copy-admin-dst')), 'admin') as result;
select pg_temp.check('3m a platform administrator without a profile can copy, and is recorded', (select result = 'ok' from fx_admin_copy)
  and (select added_by is null and added_by_user_id = pg_temp.uid('admin') from public.assignment_groups_members
        where id = pg_temp.membership('copy-admin-dst', 's2')));
select pg_temp.check('3n a student can''t', pg_temp.try(format('select public.copy_groups_from_assignment(%s, %s, %s)',
  pg_temp.cls(), pg_temp.a('copy-src-3'), pg_temp.a('copy-old-name')), 's1') like '42501:%');

-- ============================================================================
-- 4. Leaving
-- ============================================================================
select pg_temp.mk_assignment('leave');
create temp table fx_l(name text primary key, id bigint);
create or replace function pg_temp.l(n text) returns bigint language sql as $$ select id from fx_l where name = n $$;
insert into fx_l select 'worked', pg_temp.mk_group('leave', 'worked', 's1', 's2');
insert into fx_l select 'idle', pg_temp.mk_group('leave', 'idle', 's3');
insert into fx_l select 'excused', pg_temp.mk_group('leave', 'excused', 's4');
insert into fx_l select 'sub', pg_temp.mk_sub('leave', pg_temp.l('worked'));
update public.repositories set is_github_ready = true where assignment_id = pg_temp.a('leave');
insert into public.assignment_due_date_exceptions (assignment_id, class_id, assignment_group_id, creator_id, hours)
values (pg_temp.a('leave'), pg_temp.cls(), pg_temp.l('excused'), pg_temp.priv('instr'), 24);
insert into public.assignment_group_invitations (assignment_group_id, class_id, inviter, invitee)
select pg_temp.l(n), pg_temp.cls(), pg_temp.priv('s1'), pg_temp.priv('s5') from unnest(array['worked', 'idle']) n;
insert into public.assignment_group_join_request (assignment_group_id, assignment_id, class_id, profile_id)
select pg_temp.l(n), pg_temp.a('leave'), pg_temp.cls(), pg_temp.priv('s5') from unnest(array['worked', 'idle']) n;

select pg_temp.check('4a fixture: each group got a repository named after its slug',
  (select count(*) = 3 from public.repositories where assignment_id = pg_temp.a('leave') and assignment_group_id is not null
      and repository in (pg_temp.repo_name('leave', 'group-worked'), pg_temp.repo_name('leave', 'group-idle'), pg_temp.repo_name('leave', 'group-excused'))));
select pg_temp.check('4b a student can''t end someone else''s membership',
  pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's1')), 's3') like '42501:%'
  and pg_temp.membership('leave', 's1') is not null);
-- assignment-group-leave tells a missing membership from a missing privilege by the hint.
create or replace function pg_temp.leave_hint(p_membership bigint, p_user text) returns text language plpgsql as $$
declare
  v_hint text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(p_user), 'role', 'authenticated')::text, true);
  perform public.leave_assignment_group(p_membership);
  return 'left';
exception when insufficient_privilege then
  get stacked diagnostics v_hint = pg_exception_hint;
  return v_hint;
end $$;
select pg_temp.check('4b2 and the refusal says that it is about the membership',
  pg_temp.leave_hint(pg_temp.membership('leave', 's1'), 's3') = 'assignment_group_membership_not_found'
  and pg_temp.leave_hint(-1, 's3') = 'assignment_group_membership_not_found');
select set_config('request.jwt.claims', '', true);
update public.assignments set group_formation_deadline = now() - interval '1 minute' where id = pg_temp.a('leave');
select pg_temp.check('4c nobody leaves after the group formation deadline',
  pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's1')), 's1') = '23514: Group formation deadline has passed');
update public.assignments set group_formation_deadline = now() + interval '1 day' where id = pg_temp.a('leave');

select pg_temp.check('4d the first of two leaves',
  pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's1')), 's1') = 'ok');
select pg_temp.check('4e the group goes on, and its repository is synced to the member who stayed',
  not pg_temp.archived(pg_temp.l('worked')) and exists (
    select 1 from pg_temp.jobs('sync_repo_permissions', pg_temp.repo_name('leave', 'group-worked')) j
    where j->'githubUsernames' = to_jsonb(array[(select gh from fx_u where name = 's2')])));
select pg_temp.check('4f the last one leaves',
  pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's2')), 's2') = 'ok');
select pg_temp.commit_triggers();
select pg_temp.check('4g with a submission, the group is archived and its snapshot has the last member',
  (select ag.archived_reason = 'empty' and s.former_member_profile_ids = pg_temp.privs('s2') and s.actor_user_id = pg_temp.uid('s2')
     from public.assignment_groups ag join public.assignment_group_archive_snapshots s on s.assignment_group_id = ag.id
    where ag.id = pg_temp.l('worked')));
select pg_temp.check('4h it keeps its submission and repository, which is not queued for archiving',
  exists (select 1 from public.submissions where id = pg_temp.l('sub') and assignment_group_id = pg_temp.l('worked'))
  and exists (select 1 from public.repositories where assignment_group_id = pg_temp.l('worked'))
  and not exists (select 1 from pg_temp.jobs('archive_repo_and_lock', pg_temp.repo_name('leave', 'group-worked'))));
select pg_temp.check('4i its students lose access', exists (
  select 1 from pg_temp.jobs('sync_repo_permissions', pg_temp.repo_name('leave', 'group-worked')) j where j->'githubUsernames' = '[]'));
select pg_temp.check('4j its invitations and pending join requests are gone',
  not exists (select 1 from public.assignment_group_invitations where assignment_group_id = pg_temp.l('worked'))
  and not exists (select 1 from public.assignment_group_join_request where assignment_group_id = pg_temp.l('worked')));

select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's3')), 's3');
select pg_temp.check('4k with nothing to keep, the group is deleted and its repository archived on the host',
  not exists (select 1 from public.assignment_groups where id = pg_temp.l('idle'))
  and not exists (select 1 from public.repositories where assignment_group_id = pg_temp.l('idle'))
  and (select count(*) = 1 from pg_temp.jobs('archive_repo_and_lock', pg_temp.repo_name('leave', 'group-idle'))));
select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's4')), 's4');
select pg_temp.check('4l a due date exception alone keeps the group, archived, and the exception',
  pg_temp.archived(pg_temp.l('excused'))
  and exists (select 1 from public.assignment_due_date_exceptions where assignment_group_id = pg_temp.l('excused')));
insert into fx_l select 'worked2', pg_temp.mk_group('leave', 'worked', 's6');
select pg_temp.check('4m a new group can be called worked, with its own repository', exists (
  select 1 from public.repositories where assignment_group_id = pg_temp.l('worked2')
     and repository = pg_temp.repo_name('leave', 'group-worked-' || pg_temp.l('worked2'))));

-- Forgejo, through the function the edge function calls today.
select pg_temp.mk_assignment('leave-fj', p_provider => 'forgejo');
insert into fx_l select 'fj-worked', pg_temp.mk_group('leave-fj', 'worked', 's1');
insert into fx_l select 'fj-idle', pg_temp.mk_group('leave-fj', 'idle', 's2');
select pg_temp.mk_repo('leave-fj', pg_temp.l('fj-worked'), 'i1278-fj/worked');
select pg_temp.mk_repo('leave-fj', pg_temp.l('fj-idle'), 'i1278-fj/idle');
insert into public.git_accounts (user_id, provider, instance_url, remote_user_id, login)
values (pg_temp.uid('s1'), 'forgejo', 'https://git.i1278.test', 1278, 's1-1278');
select pg_temp.mk_sub('leave-fj', pg_temp.l('fj-worked'));
select pg_temp.check('4n the Forgejo function returns true for both, false for a GitHub membership',
  public.leave_forgejo_assignment_group(pg_temp.membership('leave-fj', 's1'))
  and public.leave_forgejo_assignment_group(pg_temp.membership('leave-fj', 's2'))
  and not public.leave_forgejo_assignment_group(pg_temp.membership('leave', 's6')));
select pg_temp.check('4o a Forgejo group with submissions is archived, its repository is kept, and access is revoked',
  pg_temp.archived(pg_temp.l('fj-worked'))
  and not exists (select 1 from public.forgejo_repo_archives where repository = 'i1278-fj/worked')
  and exists (select 1 from public.repositories where repository = 'i1278-fj/worked')
  and exists (select 1 from public.forgejo_group_repo_revocations where repository = 'i1278-fj/worked' and login = 's1-1278'));
select pg_temp.check('4p a Forgejo group without is deleted and its repository archived',
  not exists (select 1 from public.assignment_groups where id = pg_temp.l('fj-idle'))
  and exists (select 1 from public.forgejo_repo_archives where repository = 'i1278-fj/idle'));

-- GitHub, through the function the edge function of 20261229130000 calls. tests/manual/leave_github_assignment_group.sql
-- has the rest of its cases.
insert into fx_l select 'gh-two', pg_temp.mk_group('leave', 'gh-two', 's1', 's2');
insert into fx_l select 'fj-member', pg_temp.mk_group('leave-fj', 'fj-member', 's5');
select pg_temp.check('4q the GitHub function returns true for a GitHub membership, false for a Forgejo one and for none',
  public.leave_github_assignment_group(pg_temp.membership('leave', 's1'))
  and pg_temp.membership('leave', 's1') is null
  and not public.leave_github_assignment_group(pg_temp.membership('leave-fj', 's5'))
  and not public.leave_github_assignment_group(-1));
-- A reference the function doesn't look for, like a submission that is inserted while it runs.
create table public.i1278_group_ref (assignment_group_id bigint references public.assignment_groups(id));
insert into public.i1278_group_ref values (pg_temp.l('gh-two'));
select pg_temp.check('4r an emptied group that something else refers to is archived with its repository, which is not queued for archiving',
  public.leave_github_assignment_group(pg_temp.membership('leave', 's2'))
  and pg_temp.archived(pg_temp.l('gh-two'))
  and exists (select 1 from public.repositories where assignment_group_id = pg_temp.l('gh-two'))
  and not exists (select 1 from pg_temp.jobs('archive_repo_and_lock', pg_temp.repo_name('leave', 'group-gh-two')))
  and exists (select 1 from pg_temp.jobs('sync_repo_permissions', pg_temp.repo_name('leave', 'group-gh-two')) j where j->'githubUsernames' = '[]'));
drop table public.i1278_group_ref;
-- A GitHub repository stored without its owner, next to a Forgejo repository whose full name is what that one's would be.
insert into fx_l select 'twin', pg_temp.mk_group('leave', 'twin', 's3');
update public.repositories set repository = 'twin' where assignment_group_id = pg_temp.l('twin');
select pg_temp.mk_repo('leave-fj', pg_temp.l('fj-member'), 'test-org-1278/twin');
select pg_temp.check('4r2 a repository stored without its owner is queued for archiving, also when a Forgejo one has its full name',
  public.leave_github_assignment_group(pg_temp.membership('leave', 's3')));
select pg_temp.check('4r3 in the class''s organization, and the Forgejo one is left alone',
  not exists (select 1 from public.assignment_groups where id = pg_temp.l('twin'))
  and (select count(*) = 1 from pg_temp.jobs('archive_repo_and_lock', 'test-org-1278/twin') j where j->>'org' = 'test-org-1278' and j->>'repo' = 'twin')
  and exists (select 1 from public.repositories where repository = 'test-org-1278/twin' and git_provider = 'forgejo')
  and not exists (select 1 from public.forgejo_repo_archives where repository = 'test-org-1278/twin'));
-- The same pair, but the group has a submission, so its repository is kept and its last member has to lose access.
insert into fx_l select 'twin-kept', pg_temp.mk_group('leave', 'twin-kept', 's3');
update public.repositories set repository = 'twin' where assignment_group_id = pg_temp.l('twin-kept');
select pg_temp.mk_sub('leave', pg_temp.l('twin-kept'));
create temp table fx_twin_mark as select coalesce(max(msg_id), 0) as id from pgmq.q_async_calls;
create or replace function pg_temp.twin_syncs() returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_array(q.message->'args'->'org', q.message->'args'->'repo', q.message->'args'->'githubUsernames'))
  from pgmq.q_async_calls q where q.msg_id > (select id from fx_twin_mark) and q.message->>'method' = 'sync_repo_permissions'
$$;
select pg_temp.check('4r4 the last member leaves a group with a submission whose repository is stored without its owner',
  public.leave_github_assignment_group(pg_temp.membership('leave', 's3')) and pg_temp.archived(pg_temp.l('twin-kept')));
select pg_temp.check('4r5 its members lose access, also when a Forgejo repository has its full name',
  pg_temp.twin_syncs() = '[["test-org-1278", "twin", []]]', pg_temp.twin_syncs()::text);
select pg_temp.check('4r6 the organization is compared ignoring case, and a name in another one is still only on Forgejo',
  public.enqueue_github_sync_repo_permissions(pg_temp.cls(), 'Test-Org-1278', 'twin', 'x', '{}') is not null
  and pg_temp.mk_repo('leave-fj', null, 'other-org-1278/twin') is not null
  and public.enqueue_github_sync_repo_permissions(pg_temp.cls(), 'other-org-1278', 'twin', 'x', '{}') is null);
-- No member is left in an archived group; the guards are off here to make one.
select pg_temp.commit_triggers();
alter table public.assignment_groups_members disable trigger user;
select pg_temp.join_group(pg_temp.l('gh-two'), 's1');
select pg_temp.check('4s neither function changes an archived group',
  not public.leave_github_assignment_group(pg_temp.membership('leave', 's1'))
  and pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('leave', 's1')), 's1') like '42501:%'
  and pg_temp.membership('leave', 's1') is not null);
delete from public.assignment_groups_members where assignment_group_id = pg_temp.l('gh-two');
select pg_temp.commit_triggers();
alter table public.assignment_groups_members enable trigger user;

-- ============================================================================
-- 5. Moving
-- ============================================================================
-- Released once everyone but s4, s5 and s6 is in a group, so any later personal repository is the move's doing.
select pg_temp.mk_assignment('move', p_released => false);
create or replace function pg_temp.move(p_who text, p_member text, p_old bigint, p_new bigint) returns text language sql as $$
  select pg_temp.try(format('select public.instructor_move_student_between_groups(%s, %s, %L, %L, %L)',
    pg_temp.cls(), pg_temp.a('move'), pg_temp.priv(p_member), p_old, p_new), p_who)
$$;
insert into fx_l select 'm-from', pg_temp.mk_group('move', 'from', 's1');
insert into fx_l select 'm-to', pg_temp.mk_group('move', 'to', 's2');
insert into fx_l select 'm-idle', pg_temp.mk_group('move', 'idle', 's3');
select pg_temp.release('move');
insert into public.assignment_due_date_exceptions (assignment_id, class_id, assignment_group_id, creator_id, hours)
values (pg_temp.a('move'), pg_temp.cls(), pg_temp.l('m-from'), pg_temp.priv('instr'), 24);
select pg_temp.check('5a graders and students can''t move anyone',
  pg_temp.move('grader1', 's1', pg_temp.l('m-from'), pg_temp.l('m-to')) like '42501:%'
  and pg_temp.move('s1', 's1', pg_temp.l('m-from'), pg_temp.l('m-to')) like '42501:%');
select pg_temp.check('5b the groups must belong to the assignment and hold the student',
  pg_temp.move('instr', 's1', pg_temp.l('m-from'), pg_temp.g('leave', 'worked')) like '22023: Group % does not belong%'
  and pg_temp.move('instr', 's1', pg_temp.l('m-idle'), pg_temp.l('m-to')) = '22023: Student not in group'
  and pg_temp.move('instr', 's1', null, pg_temp.l('m-to')) like '23505:%');
select pg_temp.check('5c an instructor moves a student', pg_temp.move('instr', 's1', pg_temp.l('m-from'), pg_temp.l('m-to')) = 'ok');
select pg_temp.check('5d the student is in the new group only, added by the instructor',
  (select count(*) = 1 and bool_and(assignment_group_id = pg_temp.l('m-to') and added_by = pg_temp.priv('instr')
                                    and added_by_user_id = pg_temp.uid('instr'))
     from public.assignment_groups_members where assignment_id = pg_temp.a('move') and profile_id = pg_temp.priv('s1')));
select pg_temp.check('5e the move creates no personal repository',
  not exists (select 1 from public.repositories where assignment_id = pg_temp.a('move') and profile_id = pg_temp.priv('s1')));
select pg_temp.check('5f the old group''s exception keeps it, archived with the student who left',
  exists (select 1 from public.assignment_due_date_exceptions where assignment_group_id = pg_temp.l('m-from'))
  and (select former_member_profile_ids = pg_temp.privs('s1') and archived_reason = 'dissolved'
         from public.assignment_group_archive_snapshots where assignment_group_id = pg_temp.l('m-from')));
select pg_temp.check('5g the new group''s repository is synced to both members', exists (
  select 1 from pg_temp.jobs('sync_repo_permissions', pg_temp.repo_name('move', 'group-to')) j
  where j->'githubUsernames' @> to_jsonb(array(select gh from fx_u where name in ('s1', 's2')))));
create temp table fx_move as select pg_temp.move('admin', 's3', pg_temp.l('m-idle'), pg_temp.l('m-to')) as result;
select pg_temp.check('5h an administrator without a class role moves a student, with no personal repository either',
  (select result = 'ok' from fx_move)
  and not exists (select 1 from public.repositories where assignment_id = pg_temp.a('move') and profile_id = pg_temp.priv('s3'))
  and not exists (select 1 from public.assignment_groups where id = pg_temp.l('m-idle')));
select pg_temp.check('5i nobody is moved into an archived group',
  pg_temp.move('instr', 's2', pg_temp.l('m-to'), pg_temp.l('m-from')) = '23514: Group ' || pg_temp.l('m-from') || ' is archived');
update fx_move set result = pg_temp.move('instr', 's3', pg_temp.l('m-to'), null);
select pg_temp.check('5j moving a student out of every group gives them a personal repository',
  (select result = 'ok' from fx_move)
  and exists (select 1 from public.repositories where assignment_id = pg_temp.a('move') and profile_id = pg_temp.priv('s3')));

-- ============================================================================
-- 6. Lifecycle guards
-- ============================================================================
create or replace function pg_temp.set_group(p_set text, p_group bigint, p_user text default 'instr', p_role text default 'authenticated')
returns text language sql as $$
  select pg_temp.try(format('update public.assignment_groups set %s where id = %s', p_set, p_group), p_user, p_role)
$$;
select pg_temp.check('6a an instructor can rename a group', pg_temp.set_group('name = ''to2''', pg_temp.l('m-to')) = 'ok');
select pg_temp.check('6b nobody sets archived_at, archived_reason or repo_slug directly',
  pg_temp.set_group('archived_at = now()', pg_temp.l('m-to')) like '42501:%'
  and pg_temp.set_group('archived_reason = ''empty''', pg_temp.l('m-to')) like '42501:%'
  and pg_temp.set_group('archived_at = null', pg_temp.l('m-from')) like '42501:%'
  and pg_temp.set_group('repo_slug = ''mine''', pg_temp.l('m-to')) like '42501:%'
  and pg_temp.set_group('archived_at = now()', pg_temp.l('m-to'), 'instr', 'service_role') like '42501:%'
  and pg_temp.set_group('repo_slug = ''mine''', pg_temp.l('m-to'), 'instr', 'service_role') like '42501:%');
select set_config('pawtograder.allow_group_lifecycle_write', 'on', true);
select pg_temp.check('6c the setting alone does not help a client',
  pg_temp.set_group('archived_at = now()', pg_temp.l('m-to')) like '42501:%'
  and pg_temp.set_group('archived_at = now()', pg_temp.l('m-to'), 'instr', 'service_role') like '42501:%');
select set_config('pawtograder.allow_group_lifecycle_write', '', true);
select pg_temp.check('6d a group can''t be created archived', pg_temp.try(format(
  $$insert into public.assignment_groups (assignment_id, class_id, name, archived_at) values (%s, %s, 'dead', now())$$,
  pg_temp.a('move'), pg_temp.cls()), 'instr') like '42501:%');
select pg_temp.check('6e a group stays on its assignment',
  pg_temp.set_group('assignment_id = ' || pg_temp.a('leave'), pg_temp.l('m-to')) like '42501:%');
select pg_temp.check('6f nobody joins, is invited to, or asks to join an archived group',
  pg_temp.try(format('select pg_temp.join_group(%s, ''s5'')', pg_temp.l('m-from'))) like '23514:%'
  and pg_temp.try(format('insert into public.assignment_group_invitations (assignment_group_id, class_id, inviter, invitee) values (%s, %s, %L, %L)',
        pg_temp.l('m-from'), pg_temp.cls(), pg_temp.priv('s1'), pg_temp.priv('s5'))) like '23514:%'
  and pg_temp.try(format('insert into public.assignment_group_join_request (assignment_group_id, assignment_id, class_id, profile_id) values (%s, %s, %s, %L)',
        pg_temp.l('m-from'), pg_temp.a('move'), pg_temp.cls(), pg_temp.priv('s5'))) like '23514:%');
select pg_temp.check('6g nor is a membership updated into one', pg_temp.try(format(
  'update public.assignment_groups_members set assignment_group_id = %s where assignment_group_id = %s and profile_id = %L',
  pg_temp.l('m-from'), pg_temp.l('m-to'), pg_temp.priv('s2'))) like '23514:%');
select pg_temp.check('6h Forgejo''s own group lock still works after a join in the same transaction',
  pg_temp.try($$select pg_temp.mk_group('leave-fj', 'locked', 's3', 's4')$$) = 'ok');
select pg_temp.check('6i clients can''t call the internal functions',
  not has_function_privilege('authenticated', 'public.dissolve_or_archive_empty_assignment_group(bigint, text, uuid[], uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public._leave_assignment_group(bigint, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.leave_forgejo_assignment_group(bigint)', 'execute')
  and not has_function_privilege('authenticated', 'public.allocate_assignment_group_repo_slug(bigint, bigint, text)', 'execute')
  and not has_function_privilege('anon', 'public.leave_assignment_group(bigint)', 'execute')
  and not has_function_privilege('anon', 'public.instructor_move_student_between_groups(bigint, bigint, uuid, bigint, bigint)', 'execute'));


-- The two functions that join a student. The archiving deletes invitations and pending requests, so the guards are off
-- here to leave one: a join that waited for the archiving has read its invitation already.
create or replace function pg_temp.invite(p_group bigint, p_invitee text) returns bigint language sql as $$
  insert into public.assignment_group_invitations (assignment_group_id, class_id, inviter, invitee)
  values (p_group, pg_temp.cls(), pg_temp.priv('s2'), pg_temp.priv(p_invitee)) returning id
$$;
create or replace function pg_temp.request(p_group bigint, p_student text) returns bigint language sql as $$
  insert into public.assignment_group_join_request (assignment_group_id, assignment_id, class_id, profile_id, status)
  values (p_group, pg_temp.a('move'), pg_temp.cls(), pg_temp.priv(p_student), 'pending') returning id
$$;
select pg_temp.commit_triggers();
alter table public.assignment_group_invitations disable trigger user;
alter table public.assignment_group_join_request disable trigger user;
insert into fx_l select 'late-invite', pg_temp.invite(pg_temp.l('m-from'), 's5');
insert into fx_l select 'late-request', pg_temp.request(pg_temp.l('m-from'), 's5');
select pg_temp.commit_triggers();
alter table public.assignment_group_invitations enable trigger user;
alter table public.assignment_group_join_request enable trigger user;
select pg_temp.check('6j an invitation to an archived group can''t be accepted',
  public.accept_assignment_group_invitation(pg_temp.l('late-invite'), pg_temp.priv('s5')) = '{"ok": false, "error": "group_archived"}');
select pg_temp.check('6k nor a request to join one approved',
  public.approve_assignment_group_join_request(pg_temp.l('late-request'), pg_temp.cls(), pg_temp.priv('s1'))
    = '{"ok": false, "error": "group_archived"}');
select pg_temp.check('6l neither adds the student, and the request stays undecided',
  not exists (select 1 from public.assignment_groups_members where assignment_group_id = pg_temp.l('m-from'))
  and (select status = 'pending' from public.assignment_group_join_request where id = pg_temp.l('late-request')));
insert into fx_l select 'invite', pg_temp.invite(pg_temp.l('m-to'), 's5');
insert into fx_l select 'request', pg_temp.request(pg_temp.l('m-to'), 's6');
select pg_temp.check('6m both still add a student to an active group',
  (public.accept_assignment_group_invitation(pg_temp.l('invite'), pg_temp.priv('s5'))->>'ok')::boolean
  and (public.approve_assignment_group_join_request(pg_temp.l('request'), pg_temp.cls(), pg_temp.priv('s2'))->>'ok')::boolean);
select pg_temp.check('6n and record who did it: the student who accepted, and the member who approved',
  (select added_by = pg_temp.priv('s2') and added_by_user_id = pg_temp.uid('s5') from public.assignment_groups_members
    where id = pg_temp.membership('move', 's5'))
  and (select added_by = pg_temp.priv('s2') and added_by_user_id = pg_temp.uid('s2') from public.assignment_groups_members
        where id = pg_temp.membership('move', 's6')));
delete from public.assignment_groups_members where id in (pg_temp.membership('move', 's5'), pg_temp.membership('move', 's6'));
select pg_temp.check('6o clients can''t call either',
  not has_function_privilege('authenticated', 'public.accept_assignment_group_invitation(bigint, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.approve_assignment_group_join_request(bigint, bigint, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.leave_github_assignment_group(bigint)', 'execute'));

-- ============================================================================
-- 7. Frozen reviews
-- ============================================================================
select pg_temp.mk_assignment('graded');
create temp table fx_r(name text primary key, id bigint);
create or replace function pg_temp.r(n text) returns bigint language sql as $$ select id from fx_r where name = n $$;
create or replace function pg_temp.mk_rubric(p_name text, p_round public.review_round, p_a text default 'graded') returns void language plpgsql as $$
declare
  v_rubric bigint;
  v_part bigint;
  v_crit bigint;
  v_check bigint;
begin
  -- A new assignment has empty rubrics for some rounds already, and a round can have only one.
  update public.rubrics set name = p_name where assignment_id = pg_temp.a(p_a) and review_round = p_round returning id into v_rubric;
  if v_rubric is null then
    insert into public.rubrics (name, class_id, assignment_id, review_round)
    values (p_name, pg_temp.cls(), pg_temp.a(p_a), p_round) returning id into v_rubric;
  end if;
  insert into public.rubric_parts (class_id, assignment_id, rubric_id, name, ordinal, is_individual_grading)
  values (pg_temp.cls(), pg_temp.a(p_a), v_rubric, 'Individual', 0, true) returning id into v_part;
  insert into public.rubric_criteria (class_id, assignment_id, rubric_id, rubric_part_id, name, total_points, is_additive, ordinal)
  values (pg_temp.cls(), pg_temp.a(p_a), v_rubric, v_part, 'Work', 100, true, 0) returning id into v_crit;
  insert into public.rubric_checks (class_id, assignment_id, rubric_id, rubric_criteria_id, name, ordinal, is_annotation, points)
  values (pg_temp.cls(), pg_temp.a(p_a), v_rubric, v_crit, 'Works', 0, false, 10) returning id into v_check;
  insert into fx_r values (p_name || '-rubric', v_rubric), (p_name || '-part', v_part), (p_name || '-crit', v_crit), (p_name || '-check', v_check);
end $$;
select pg_temp.mk_rubric('hand', 'grading-review');
select pg_temp.mk_rubric('walk', 'code-walk');
update public.assignments set grading_rubric_id = pg_temp.r('hand-rubric') where id = pg_temp.a('graded');

insert into fx_l select 'g-gone', pg_temp.mk_group('graded', 'gone', 's1', 's2');
insert into fx_l select 'g-here', pg_temp.mk_group('graded', 'here', 's3');
insert into fx_r select 'gone-sub', pg_temp.mk_sub('graded', pg_temp.l('g-gone'));
insert into fx_r select 'here-sub', pg_temp.mk_sub('graded', pg_temp.l('g-here'));
create or replace function pg_temp.review(p_sub text, p_rubric text) returns bigint language sql as $$
  select id from public.submission_reviews where submission_id = pg_temp.r(p_sub) and rubric_id = pg_temp.r(p_rubric)
$$;
create or replace function pg_temp.mk_comment(p_sub text, p_rubric text, p_student text) returns bigint language sql as $$
  insert into public.submission_comments
    (submission_id, class_id, author, comment, points, rubric_check_id, submission_review_id, target_student_profile_id)
  values (pg_temp.r(p_sub), pg_temp.cls(), pg_temp.priv('grader2'), 'ok', 10, pg_temp.r(p_rubric || '-check'),
          pg_temp.review(p_sub, p_rubric || '-rubric'), pg_temp.priv(p_student))
  returning id
$$;
insert into fx_r select 'c1', pg_temp.mk_comment('gone-sub', 'hand', 's1');
insert into fx_r select 'c2', pg_temp.mk_comment('gone-sub', 'hand', 's2');
insert into fx_r select 'c-walk', pg_temp.mk_comment('gone-sub', 'walk', 's1');
insert into fx_r select 'c3', pg_temp.mk_comment('here-sub', 'hand', 's3');
with f as (
  insert into public.submission_files (submission_id, class_id, name, contents, assignment_group_id)
  values (pg_temp.r('gone-sub'), pg_temp.cls(), 'a.txt', 'x', pg_temp.l('g-gone')) returning id
) insert into fx_r select 'file', id from f;
with c as (
  insert into public.submission_file_comments (submission_id, submission_file_id, class_id, author, comment, line)
  values (pg_temp.r('gone-sub'), pg_temp.r('file'), pg_temp.cls(), pg_temp.priv('grader2'), 'line', 1) returning id
) insert into fx_r select 'c-file', id from c;
update public.submission_reviews set completed_at = now(), completed_by = pg_temp.priv('grader2')
where id = pg_temp.review('gone-sub', 'walk-rubric');
select pg_temp.commit_triggers();

create temp table fx_frozen as select sr.* from public.submission_reviews sr where sr.submission_id = pg_temp.r('gone-sub');
create or replace function pg_temp.still_frozen() returns boolean language sql as $$
  select count(*) >= 2 and bool_and(to_jsonb(sr) = to_jsonb(f))
  from fx_frozen f left join public.submission_reviews sr on sr.id = f.id
$$;
select pg_temp.check('7a fixture: the group has per-student totals before it is archived',
  (select total_score = 20 and per_student_grading_totals ->> pg_temp.priv('s1')::text = '10'
     from public.submission_reviews where id = pg_temp.review('gone-sub', 'hand-rubric')),
  (select total_score || ' ' || coalesce(per_student_grading_totals::text, 'null') from public.submission_reviews where id = pg_temp.review('gone-sub', 'hand-rubric')));

delete from public.gradebook_row_recalc_state where class_id = pg_temp.cls();
select pg_temp.check('7b both members are taken out at once', pg_temp.try(format(
  $$select public.publish_assignment_group_changes(%s, %s, '[]', %L)$$, pg_temp.cls(), pg_temp.a('graded'),
  jsonb_build_array(jsonb_build_object('profile_id', pg_temp.priv('s1'), 'old_group_id', pg_temp.l('g-gone')),
                    jsonb_build_object('profile_id', pg_temp.priv('s2'), 'old_group_id', pg_temp.l('g-gone')))), 'instr') = 'ok');
select pg_temp.commit_triggers();
select pg_temp.check('7c the archived group''s grade targets are the members it had',
  public._grade_targets_for_submission(pg_temp.r('gone-sub')) = pg_temp.privs('s1', 's2'));
select pg_temp.check('7d its reviews did not change when the memberships went', pg_temp.still_frozen(),
  (select string_agg(per_student_grading_totals::text, ' ') from public.submission_reviews where submission_id = pg_temp.r('gone-sub')));
select pg_temp.check('7e the departed students'' gradebook rows are recalculated',
  (select count(distinct student_id) = 2 from public.gradebook_row_recalc_state
    where class_id = pg_temp.cls() and student_id = any(pg_temp.privs('s1', 's2')) and dirty));
select public._submission_review_recompute_scores(id) from public.submission_reviews where submission_id = pg_temp.r('gone-sub');
select pg_temp.check('7f an explicit recompute leaves them alone', pg_temp.still_frozen());

create or replace function pg_temp.refused(p_sql text) returns boolean language sql as $$
  select pg_temp.try(p_sql) like '23514: Submission % belongs to an archived group%'
     and pg_temp.try(p_sql, 'instr', 'service_role') like '23514: Submission % belongs to an archived group%'
$$;
select pg_temp.check('7g reviews can''t be changed, added or deleted',
  pg_temp.refused(format('update public.submission_reviews set tweak = 5 where id = %s', pg_temp.review('gone-sub', 'hand-rubric')))
  and pg_temp.refused(format('delete from public.submission_reviews where id = %s', pg_temp.review('gone-sub', 'walk-rubric')))
  and pg_temp.refused(format('insert into public.submission_reviews (submission_id, class_id, rubric_id, name, total_score, tweak) values (%s, %s, %s, ''x'', 0, 0)',
        pg_temp.r('gone-sub'), pg_temp.cls(), pg_temp.r('hand-rubric'))));
select pg_temp.check('7h nor can comments and regrade requests',
  pg_temp.refused(format('update public.submission_comments set points = 1 where id = %s', pg_temp.r('c1')))
  and pg_temp.refused(format('update public.submission_comments set deleted_at = now() where id = %s', pg_temp.r('c1')))
  and pg_temp.refused(format('update public.submission_file_comments set comment = ''changed'' where id = %s', pg_temp.r('c-file')))
  and pg_temp.refused(format('insert into public.submission_comments (submission_id, class_id, author, comment) values (%s, %s, %L, ''late'')',
        pg_temp.r('gone-sub'), pg_temp.cls(), pg_temp.priv('grader2')))
  and pg_temp.refused(format('insert into public.submission_regrade_requests (submission_id, class_id, assignment_id, created_by, assignee, status, submission_comment_id) values (%s, %s, %s, %L, %L, ''opened'', %s)',
        pg_temp.r('gone-sub'), pg_temp.cls(), pg_temp.a('graded'), pg_temp.priv('s1'), pg_temp.priv('grader2'), pg_temp.r('c1'))));
select pg_temp.check('7i an instructor gets the same refusal through the API',
  pg_temp.try(format('update public.submission_reviews set tweak = 5 where id = %s', pg_temp.review('gone-sub', 'hand-rubric')), 'instr') like '23514:%');
select set_config('pawtograder.allow_archived_review_delete', 'on', true);
select pg_temp.check('7j also with the exemption setting on',
  pg_temp.try(format('update public.submission_reviews set tweak = 5 where id = %s', pg_temp.review('gone-sub', 'hand-rubric')), 'instr') like '23514:%');
select set_config('pawtograder.allow_archived_review_delete', '', true);
select pg_temp.check('7k an active group''s review can still be edited',
  pg_temp.try(format('update public.submission_reviews set tweak = 1 where id = %s', pg_temp.review('here-sub', 'hand-rubric')), 'instr') = 'ok');

update public.submission_reviews set completed_at = now(), completed_by = pg_temp.priv('grader2')
where submission_id = pg_temp.r('here-sub');
create or replace function pg_temp.releases(p_fn text) returns boolean language sql as $$
  select pg_temp.try(format('select public.%I(%s)', p_fn, pg_temp.a('graded')), 'instr') = 'ok' and pg_temp.still_frozen()
$$;
create or replace function pg_temp.here_released(p_rubric text) returns boolean language sql as $$
  select released from public.submission_reviews where id = pg_temp.review('here-sub', p_rubric)
$$;
select pg_temp.check('7l releasing the assignment''s grades releases the others',
  pg_temp.releases('release_all_grading_reviews_for_assignment') and pg_temp.here_released('hand-rubric'));
select pg_temp.check('7m so does releasing the code walks',
  pg_temp.releases('release_code_walk_reviews_for_assignment') and pg_temp.here_released('walk-rubric'));
select pg_temp.check('7n and taking both back',
  pg_temp.releases('unrelease_all_grading_reviews_for_assignment') and pg_temp.releases('unrelease_code_walk_reviews_for_assignment')
  and not pg_temp.here_released('hand-rubric') and not pg_temp.here_released('walk-rubric'));
select pg_temp.check('7o releasing a selection skips the archived submission in it',
  pg_temp.try(format('select public.release_grading_reviews_for_submissions(%s, array[%s, %s]::bigint[])',
    pg_temp.a('graded'), pg_temp.r('gone-sub'), pg_temp.r('here-sub')), 'instr') = 'ok'
  and pg_temp.here_released('hand-rubric') and pg_temp.still_frozen()
  and pg_temp.try(format('select public.unrelease_grading_reviews_for_submissions(%s, array[%s, %s]::bigint[])',
    pg_temp.a('graded'), pg_temp.r('gone-sub'), pg_temp.r('here-sub')), 'instr') = 'ok');

insert into public.grading_conflicts (class_id, grader_profile_id, student_profile_id, created_by_profile_id)
values (pg_temp.cls(), pg_temp.priv('grader1'), pg_temp.priv('s1'), pg_temp.priv('instr'));
select pg_temp.check('7p a conflict with a former member still counts',
  public._submission_conflicted_grader_profile_ids(pg_temp.cls(), pg_temp.a('graded'), null, pg_temp.l('g-gone')) = array[pg_temp.priv('grader1')]);

select pg_temp.check('7q students can''t read archive snapshots; staff and administrators can',
  pg_temp.rows_as('select 1 from public.assignment_group_archive_snapshots', 's1') = 0
  and pg_temp.rows_as('select 1 from public.assignment_group_archive_snapshots where assignment_group_id = ' || pg_temp.l('g-gone'), 'grader1') = 1
  and pg_temp.rows_as('select 1 from public.assignment_group_archive_snapshots where assignment_group_id = ' || pg_temp.l('g-gone'), 'admin') = 1);
select pg_temp.check('7r nobody writes them through the API',
  pg_temp.try('delete from public.assignment_group_archive_snapshots', 'instr') like '42501:%'
  and pg_temp.try('update public.assignment_group_archive_snapshots set former_member_profile_ids = ''{}''', 'admin') like '42501:%');

-- ============================================================================
-- 8. Writers that cover a whole assignment
-- ============================================================================
-- What each save that went through reported.
create temp table fx_report (seq serial, report jsonb);
grant all on fx_report, fx_report_seq_seq to authenticated;
create or replace function pg_temp.save_rubric(p_points integer, p_with_check boolean, p_confirm bigint[] default '{}') returns text language sql as $$
  select pg_temp.try(format('insert into fx_report (report) select to_jsonb(r) from public.update_rubric_full_with_report(%L::jsonb, %L::bigint[], p_expected_active_item_keys => %L::text[]) r', jsonb_build_object(
    'id', r.id, 'class_id', r.class_id, 'assignment_id', r.assignment_id, 'review_round', r.review_round, 'name', r.name,
    'parts', jsonb_build_array(jsonb_build_object('id', pg_temp.r('hand-part'), 'name', 'Individual', 'ordinal', 0, 'is_individual_grading', true,
      'criteria', jsonb_build_array(jsonb_build_object('id', pg_temp.r('hand-crit'), 'name', 'Work', 'ordinal', 0, 'total_points', 100, 'is_additive', true,
        'checks', case when p_with_check then jsonb_build_array(
          jsonb_build_object('id', pg_temp.r('hand-check'), 'name', 'Works', 'ordinal', 0, 'is_annotation', false, 'points', p_points))
          else '[]'::jsonb end))))), p_confirm,
    -- What preview_rubric_check_deletions showed.
    array(select 'submission:' || id from public.submission_comments where rubric_check_id = any(p_confirm) and deleted_at is null
          union
          select 'bare_regrade:' || id || ':' || status from public.submission_regrade_requests
           where rubric_check_id = any(p_confirm) and submission_comment_id is null and status in ('draft', 'opened', 'escalated')
          union
          select 'comment_regrade:' || (app->'regrade_request'->>'regrade_request_id') || ':' || (app->'regrade_request'->>'status')
            from jsonb_array_elements(public._collect_rubric_check_usage(r.id, r.class_id, p_confirm)) chk,
                 jsonb_array_elements(coalesce(chk->'applications', '[]'::jsonb)) app
           where jsonb_typeof(app->'regrade_request') = 'object')), 'instr')
  from public.rubrics r where r.id = pg_temp.r('hand-rubric')
$$;
create or replace function pg_temp.comment_points(n text) returns numeric language sql as $$
  select points from public.submission_comments where id = pg_temp.r(n) and deleted_at is null
$$;
-- As if from before points_source existed. The save classifies such comments, but not an archived group's.
select pg_temp.commit_triggers();
alter table public.submission_comments disable trigger user;
update public.submission_comments set points_source = null where id in (pg_temp.r('c1'), pg_temp.r('c3'));
select pg_temp.commit_triggers();
alter table public.submission_comments enable trigger user;
create temp table fx_saved as select pg_temp.save_rubric(25, true) as result;
select pg_temp.check('8a changing a check''s points saves, and changes active submissions only',
  (select result = 'ok' from fx_saved) and pg_temp.comment_points('c3') = 25 and pg_temp.comment_points('c1') = 10 and pg_temp.still_frozen(),
  (select result from fx_saved));
-- The function takes an early lock on every review of the assignment, but the archived one is frozen and keeps its score.
select pg_temp.check('8a3 the report counts the active group''s review only, not the archived one',
  (select report->>'summary' like '%Recomputed scores on 1 submission review.%' from fx_report order by seq desc limit 1),
  (select report->>'summary' from fx_report order by seq desc limit 1));
select pg_temp.check('8a2 and records where the points of an active group''s older comments came from, not an archived group''s',
  (select points_source = 'check' from public.submission_comments where id = pg_temp.r('c3'))
  and (select points_source is null from public.submission_comments where id = pg_temp.r('c1')));
-- Regrade requests on the check in every state: on the archived group's comments, and an open one on an active
-- group's. Written with the exemption, as if from before the group was archived.
select set_config('pawtograder.allow_archived_review_delete', 'on', true);
create temp table fx_regrade(name text primary key, id bigint);
do $$
declare
  v_status public.regrade_status;
  v_comment bigint;
  v_id bigint;
begin
  foreach v_status in array array['draft', 'opened', 'escalated', 'resolved']::public.regrade_status[]
  loop
    v_comment := pg_temp.mk_comment('gone-sub', 'hand', 's1');
    insert into public.submission_regrade_requests
      (submission_id, class_id, assignment_id, created_by, assignee, status, submission_comment_id, submission_review_id, rubric_check_id,
       initial_points, resolved_points, resolved_by, resolved_at, escalated_by, escalated_at, last_updated_at)
    values (pg_temp.r('gone-sub'), pg_temp.cls(), pg_temp.a('graded'), pg_temp.priv('s1'), pg_temp.priv('grader2'), v_status, v_comment,
            pg_temp.review('gone-sub', 'hand-rubric'), pg_temp.r('hand-check'), 10,
            case when v_status = 'resolved' then 7 end, case when v_status = 'resolved' then pg_temp.priv('grader2') end,
            case when v_status = 'resolved' then now() - interval '2 days' end,
            case when v_status = 'escalated' then pg_temp.priv('s1') end, case when v_status = 'escalated' then now() - interval '1 day' end,
            now() - interval '1 day')
    returning id into v_id;
    update public.submission_comments set regrade_request_id = v_id where id = v_comment;
    insert into fx_regrade values (v_status::text, v_id);
  end loop;
end $$;
with q as (
  insert into public.submission_regrade_requests
    (submission_id, class_id, assignment_id, created_by, assignee, status, submission_comment_id, submission_review_id, rubric_check_id, initial_points)
  values (pg_temp.r('here-sub'), pg_temp.cls(), pg_temp.a('graded'), pg_temp.priv('s3'), pg_temp.priv('grader2'), 'opened', pg_temp.r('c3'),
          pg_temp.review('here-sub', 'hand-rubric'), pg_temp.r('hand-check'), 25)
  returning id
) insert into fx_regrade select 'live', id from q;
update public.submission_comments set regrade_request_id = (select id from fx_regrade where name = 'live') where id = pg_temp.r('c3');
with q as (
  insert into public.submission_regrade_requests
    (submission_id, class_id, assignment_id, created_by, assignee, status, submission_review_id, rubric_check_id)
  values (pg_temp.r('gone-sub'), pg_temp.cls(), pg_temp.a('graded'), pg_temp.priv('s2'), pg_temp.priv('grader2'), 'opened',
          pg_temp.review('gone-sub', 'hand-rubric'), pg_temp.r('hand-check'))
  returning id
) insert into fx_regrade select 'bare', id from q;
select set_config('pawtograder.allow_archived_review_delete', '', true);
select pg_temp.commit_triggers();
create temp table fx_regrade_before as select * from public.submission_regrade_requests where submission_id = pg_temp.r('gone-sub');
-- updated_at is bumped by the table's own trigger, and the link to the check is what the save removes.
create or replace function pg_temp.decisions_kept() returns boolean language sql as $$
  -- count(q.id): a deleted request joins as NULLs, which bool_and ignores.
  select count(*) >= 4 and count(q.id) = count(b.id) and bool_and(to_jsonb(q) - 'updated_at' - 'rubric_check_id' = to_jsonb(b) - 'updated_at' - 'rubric_check_id')
  from fx_regrade_before b left join public.submission_regrade_requests q on q.id = b.id
$$;
select pg_temp.check('8b1 a check that is all an archived group''s open request points at can''t be removed',
  (select x like '23514: A rubric check you removed%' from pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]) x)
  and pg_temp.decisions_kept() and exists (select 1 from public.rubric_checks where id = pg_temp.r('hand-check')),
  pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]));
-- A resolved or closed bare-check regrade request on an archived group also has only rubric_check_id to identify
-- what was regraded, so removing the check must be refused in those statuses too.
select set_config('pawtograder.allow_archived_review_delete', 'on', true);
update public.submission_regrade_requests
set status = 'resolved', resolved_by = pg_temp.priv('grader2'), resolved_at = now() - interval '1 day', resolved_points = 5
where id = (select id from fx_regrade where name = 'bare');
select set_config('pawtograder.allow_archived_review_delete', '', true);
select pg_temp.check('8b1b a resolved bare-check regrade request on an archived group also blocks removing its check',
  (select x like '23514: A rubric check you removed%' from pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]) x)
  and (select rubric_check_id = pg_temp.r('hand-check') from public.submission_regrade_requests where id = (select id from fx_regrade where name = 'bare'))
  and exists (select 1 from public.rubric_checks where id = pg_temp.r('hand-check')),
  pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]));
select set_config('pawtograder.allow_archived_review_delete', 'on', true);
update public.submission_regrade_requests
set status = 'closed', closed_by = pg_temp.priv('instr'), closed_at = now() - interval '12 hours', closed_points = 5
where id = (select id from fx_regrade where name = 'bare');
select set_config('pawtograder.allow_archived_review_delete', '', true);
select pg_temp.check('8b1c a closed bare-check regrade request on an archived group also blocks removing its check',
  (select x like '23514: A rubric check you removed%' from pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]) x)
  and (select rubric_check_id = pg_temp.r('hand-check') from public.submission_regrade_requests where id = (select id from fx_regrade where name = 'bare'))
  and exists (select 1 from public.rubric_checks where id = pg_temp.r('hand-check')),
  pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]));
select set_config('pawtograder.allow_archived_review_delete', 'on', true);
delete from public.submission_regrade_requests where id = (select id from fx_regrade where name = 'bare');
select set_config('pawtograder.allow_archived_review_delete', '', true);
delete from fx_regrade_before where id = (select id from fx_regrade where name = 'bare');
create temp table fx_removed as select pg_temp.save_rubric(25, false, array[pg_temp.r('hand-check')]) as result;
select pg_temp.check('8b removing a check deletes its comments on active submissions and keeps them on the archived one',
  (select result = 'ok' from fx_removed)
  and pg_temp.comment_points('c3') is null and pg_temp.comment_points('c1') = 10 and pg_temp.comment_points('c2') = 10
  and (select rubric_check_id is null from public.submission_comments where id = pg_temp.r('c1')) and pg_temp.still_frozen(),
  (select result from fx_removed));
select pg_temp.check('8b2 removing it changes no decision on an archived group''s regrade requests, in any state',
  pg_temp.decisions_kept() and (select bool_and(rubric_check_id is null) from public.submission_regrade_requests where submission_id = pg_temp.r('gone-sub')),
  (select string_agg(status || ' ' || coalesce(resolution_reason, '-'), ', ') from public.submission_regrade_requests where submission_id = pg_temp.r('gone-sub')));
select pg_temp.check('8b3 and resolves an active group''s',
  (select status = 'resolved' and resolution_reason = 'rubric_check_deleted' from public.submission_regrade_requests
    where id = (select id from fx_regrade where name = 'live')));
select pg_temp.check('8c the exemption does not outlive the save',
  pg_temp.refused(format('update public.submission_comments set points = 1 where id = %s', pg_temp.r('c1'))));
-- The first code walk makes room: a round has one rubric, which rubrics_keep_place doesn't let go.
select pg_temp.commit_triggers();
alter table public.rubrics disable trigger rubrics_keep_place;
update public.rubrics set review_round = null where id = pg_temp.r('walk-rubric');
select pg_temp.commit_triggers();
alter table public.rubrics enable trigger rubrics_keep_place;
select pg_temp.mk_rubric('walk2', 'code-walk');
select pg_temp.check('8d a new code walk covers active submissions only',
  pg_temp.review('here-sub', 'walk2-rubric') is not null and pg_temp.review('gone-sub', 'walk2-rubric') is null);
select pg_temp.check('8e an archived submission can''t be assigned for review',
  public._submission_review_unready_reason(pg_temp.r('gone-sub')) = 'group_archived'
  and public._submission_review_unready_reason(pg_temp.r('here-sub')) is distinct from 'group_archived');

-- A second, disabled enrollment of s2's account, which the merge folds into the first. s2 becomes a grader.
insert into fx_u values ('dup', 'grader', pg_temp.uid('s2'), gen_random_uuid(), gen_random_uuid(), null);
insert into public.profiles (id, class_id, is_private_profile, name)
select priv, pg_temp.cls(), true, name from fx_u where name = 'dup' union all select pub, pg_temp.cls(), false, name from fx_u where name = 'dup';
insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
select user_id, pg_temp.cls(), role, priv, pub, true from fx_u where name = 'dup';
update public.assignment_group_archive_snapshots set former_member_profile_ids = array_append(former_member_profile_ids, pg_temp.priv('dup'))
where assignment_group_id = pg_temp.l('g-gone');
select set_config('pawtograder.allow_archived_review_delete', 'on', true);
update public.submission_comments set target_student_profile_id = pg_temp.priv('dup') where id = pg_temp.r('c2');
-- The frozen review names s2 by the losing profile throughout. rubric_part_student_assignments has the profile
-- as the value, the others as the key.
create temp table fx_json as select id, individual_scores, per_student_grading_totals from public.submission_reviews
where id = pg_temp.review('gone-sub', 'hand-rubric');
update public.submission_reviews set
  individual_scores = replace(individual_scores::text, pg_temp.priv('s2')::text, pg_temp.priv('dup')::text)::jsonb,
  per_student_grading_totals = replace(per_student_grading_totals::text, pg_temp.priv('s2')::text, pg_temp.priv('dup')::text)::jsonb,
  per_student_tweaks = jsonb_build_object(pg_temp.priv('dup'), 2.5, pg_temp.priv('s1'), 1),
  per_student_tweak_notes = jsonb_build_object(pg_temp.priv('dup'), 'late start'),
  rubric_part_student_assignments = jsonb_build_object(pg_temp.r('hand-part'), pg_temp.priv('dup'), '999', pg_temp.priv('s1'))
where id = pg_temp.review('gone-sub', 'hand-rubric');
select set_config('pawtograder.allow_archived_review_delete', '', true);
insert into public.submissions (assignment_id, class_id, profile_id, sha, repository, run_attempt, run_number)
values (pg_temp.a('leave'), pg_temp.cls(), pg_temp.priv('s2'), 'sha', 'x/y', 1, 1);
select pg_temp.commit_triggers();
-- Both profiles hold a tweak, and they differ: neither may be dropped.
create temp table fx_conflict as select pg_temp.try(format($q$
  do $do$ begin
    perform set_config('pawtograder.allow_archived_review_delete', 'on', true);
    update public.submission_reviews set per_student_tweaks = per_student_tweaks || jsonb_build_object('%s', 4) where id = %s;
    perform public.merge_duplicate_class_enrollments(%s);
  end $do$ $q$, pg_temp.priv('s2'), pg_temp.review('gone-sub', 'hand-rubric'), pg_temp.cls())) as result;
select pg_temp.check('8f1 merging refuses when both profiles hold different grades on a frozen review',
  (select result like '23514: Cannot merge profile%per_student_tweaks%' from fx_conflict) and exists (select 1 from public.profiles where id = pg_temp.priv('dup')),
  (select result from fx_conflict));
create temp table fx_merge as select pg_temp.try(format('select public.merge_duplicate_class_enrollments(%s)', pg_temp.cls())) as result;
select pg_temp.check('8f merging a duplicate enrollment updates frozen comments and snapshots',
  (select result = 'ok' from fx_merge)
  and (select target_student_profile_id = pg_temp.priv('s2') from public.submission_comments where id = pg_temp.r('c2'))
  and public._grade_targets_for_submission(pg_temp.r('gone-sub')) = pg_temp.privs('s1', 's2'),
  (select result from fx_merge));
select pg_temp.check('8f2 and moves every per-student entry of a frozen review to the surviving profile, values unchanged',
  (select sr.individual_scores = f.individual_scores and sr.per_student_grading_totals = f.per_student_grading_totals
      and sr.per_student_grading_totals ? pg_temp.priv('s2')::text
      and sr.per_student_tweaks = jsonb_build_object(pg_temp.priv('s2'), 2.5, pg_temp.priv('s1'), 1)
      and sr.per_student_tweak_notes = jsonb_build_object(pg_temp.priv('s2'), 'late start')
      and sr.rubric_part_student_assignments = jsonb_build_object(pg_temp.r('hand-part'), pg_temp.priv('s2'), '999', pg_temp.priv('s1'))
      and strpos(to_jsonb(sr)::text, pg_temp.priv('dup')::text) = 0
     from public.submission_reviews sr join fx_json f on f.id = sr.id),
  (select to_jsonb(sr)::text from public.submission_reviews sr where id = pg_temp.review('gone-sub', 'hand-rubric')));
select pg_temp.check('8f3 the exemption does not outlive the merge', pg_temp.settings_off());
delete from fx_u where name = 'dup';

-- ============================================================================
-- 9. Joining a group and review assignments
-- ============================================================================
insert into fx_r select 'solo-old', pg_temp.mk_sub('graded', null, 's5');
insert into fx_r select 'solo-new', pg_temp.mk_sub('graded', null, 's5');
select pg_temp.commit_triggers();
with ra as (
  insert into public.review_assignments
    (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date, completed_at, completed_by)
  values (pg_temp.cls(), pg_temp.a('graded'), pg_temp.r('solo-new'), pg_temp.review('solo-new', 'hand-rubric'), pg_temp.r('hand-rubric'),
          pg_temp.priv('grader2'), now() + interval '1 day', now(), pg_temp.priv('grader2'))
  returning id
) insert into fx_r select 'ra', id from ra;
select pg_temp.check('9a fixture: the newer individual submission is active, the older one is not',
  (select is_active from public.submissions where id = pg_temp.r('solo-new')) and not (select is_active from public.submissions where id = pg_temp.r('solo-old')));
select pg_temp.join_group(pg_temp.l('g-here'), 's5');
select pg_temp.commit_triggers();
select pg_temp.check('9b joining deactivates the individual submission', not (select is_active from public.submissions where id = pg_temp.r('solo-new')));
select pg_temp.check('9c its finished review assignment stays on it, still finished',
  (select submission_id = pg_temp.r('solo-new') and completed_at is not null and completed_by = pg_temp.priv('grader2')
     from public.review_assignments where id = pg_temp.r('ra')));

-- ============================================================================
-- 10. Platform administrators
-- ============================================================================
delete from public.notifications where class_id = pg_temp.cls();
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('admin'), 'role', 'authenticated')::text, true);
insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by, added_by_user_id)
values (pg_temp.l('m-to'), pg_temp.a('move'), pg_temp.cls(), pg_temp.priv('s4'), null, pg_temp.uid('s1'));
select set_config('request.jwt.claims', '', true);
select pg_temp.check('10a a membership without added_by records the administrator, whatever the caller claims',
  (select added_by is null and added_by_user_id = pg_temp.uid('admin') from public.assignment_groups_members where id = pg_temp.membership('move', 's4')));
select pg_temp.check('10b the members are told an administrator did it',
  (select count(*) = 2 and bool_and(body->>'added_by_name' = 'an administrator' and body->'added_by' = 'null'::jsonb)
     from public.notifications where class_id = pg_temp.cls() and body->>'type' = 'assignment_group_member'),
  (select string_agg(body->>'added_by_name', ',') from public.notifications where class_id = pg_temp.cls()));

-- ============================================================================
-- 11. publish_assignment_group_changes
-- ============================================================================
select pg_temp.mk_assignment('publish', p_released => false);
insert into fx_l select 'p-worked', pg_temp.mk_group('publish', 'worked', 's1');
insert into fx_l select 'p-idle', pg_temp.mk_group('publish', 'idle', 's2');
select pg_temp.release('publish');
insert into fx_l select 'p-sub', pg_temp.mk_sub('publish', pg_temp.l('p-worked'));
insert into fx_l select 'p-solo', pg_temp.mk_sub('publish', null, 's3');
create temp table fx_pub(result jsonb);
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('instr'), 'role', 'authenticated')::text, true);
insert into fx_pub select public.publish_assignment_group_changes(pg_temp.cls(), pg_temp.a('publish'),
  jsonb_build_array(jsonb_build_object('name', 'team', 'member_ids', jsonb_build_array(pg_temp.priv('s1'), pg_temp.priv('s2'), pg_temp.priv('s3')))),
  jsonb_build_array(jsonb_build_object('profile_id', pg_temp.priv('s1'), 'old_group_id', pg_temp.l('p-worked')),
                    jsonb_build_object('profile_id', pg_temp.priv('s2'), 'old_group_id', pg_temp.l('p-idle'))));
select pg_temp.check('11a the batch reports one group archived, one deleted and no errors',
  (select result->>'groups_archived' = '1' and result->>'groups_dissolved' = '1' and result->>'groups_created' = '1'
      and result->>'members_added' = '3' and result->'errors' = '[]' from fx_pub), (select result::text from fx_pub));
select pg_temp.check('11b the archived one has its snapshot, repository and submission',
  (select former_member_profile_ids = pg_temp.privs('s1') and archived_reason = 'dissolved' from public.assignment_group_archive_snapshots
    where assignment_group_id = pg_temp.l('p-worked'))
  and exists (select 1 from public.repositories where assignment_group_id = pg_temp.l('p-worked'))
  and exists (select 1 from public.submissions where id = pg_temp.l('p-sub')));
select pg_temp.check('11c the student who joined from no group has no active individual submission',
  not (select is_active from public.submissions where id = pg_temp.l('p-solo')));
select pg_temp.check('11d no one got a personal repository on the way',
  not exists (select 1 from public.repositories where assignment_id = pg_temp.a('publish') and profile_id in (pg_temp.priv('s1'), pg_temp.priv('s2'))));
truncate fx_pub;
insert into fx_pub select public.publish_assignment_group_changes(pg_temp.cls(), pg_temp.a('publish'),
  jsonb_build_array(jsonb_build_object('name', 'worked', 'member_ids', jsonb_build_array(pg_temp.priv('s4')))),
  jsonb_build_array(jsonb_build_object('profile_id', pg_temp.priv('s5'), 'new_group_id', pg_temp.l('p-worked'))));
select set_config('request.jwt.claims', '', true);
select pg_temp.check('11e the archived name can be used again; the new repository is named after the new slug',
  (select result->>'groups_created' = '1' from fx_pub)
  and exists (select 1 from public.repositories where assignment_group_id = pg_temp.g('publish', 'worked')
                and repository = pg_temp.repo_name('publish', 'group-worked-' || pg_temp.g('publish', 'worked'))));
select pg_temp.check('11f a move into the archived group is reported, not made',
  (select result#>>'{errors,0,error}' = format('Group %s is archived', pg_temp.l('p-worked')) from fx_pub)
  and pg_temp.membership('publish', 's5') is null);
select pg_temp.check('11g the call leaves repository creation switched on', coalesce(current_setting('pawtograder.suppress_repo_sync', true), '') <> 'on',
  current_setting('pawtograder.suppress_repo_sync', true));

-- ============================================================================
-- 12. Repositories
-- ============================================================================
select pg_temp.mk_assignment('fork-src');
select pg_temp.mk_assignment('fork-dst', 'fork_from_prior_assignment', true, pg_temp.a('fork-src'));
insert into fx_l select 'f-src', pg_temp.mk_group('fork-src', 'pair', 's1');
update public.repositories set is_github_ready = true where assignment_group_id = pg_temp.l('f-src');
insert into fx_l select 'f-dst', pg_temp.mk_group('fork-dst', 'pair', 's1');
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork-dst'), false);
select pg_temp.check('12a a new fork records the repository it is made from',
  (select fork_upstream_repository = pg_temp.repo_name('fork-src', 'group-pair') from public.repositories where assignment_group_id = pg_temp.l('f-dst')));
-- The source group is archived and its name taken by another.
select pg_temp.mk_sub('fork-src', pg_temp.l('f-src'));
select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('fork-src', 's1')), 's1');
select pg_temp.mk_group('fork-src', 'pair', 's2');
update public.repositories set is_github_ready = true where assignment_id in (pg_temp.a('fork-src'), pg_temp.a('fork-dst'));
update public.assignments set template_repo = 'test-org-1278/handout-fork' where id = pg_temp.a('fork-dst');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('instr'), 'role', 'authenticated')::text, true);
select public.queue_repository_syncs(array(select id from public.repositories where assignment_id = pg_temp.a('fork-dst')));
select pg_temp.check('12b its handout syncs still come from there', (
  select count(*) = 1 and bool_and(q.message#>>'{args,upstream_repo_full_name}' = pg_temp.repo_name('fork-src', 'group-pair'))
  from (select message from pgmq.q_async_calls union all select message from pgmq.q_handout_sync) q
  where q.message->>'method' = 'sync_repo_to_handout'
    and q.message#>>'{args,repository_full_name}' = pg_temp.repo_name('fork-dst', 'group-pair')));
update public.repositories set is_github_ready = false where assignment_group_id = pg_temp.l('f-dst');
select public.enqueue_create_repo_for_repository(id) from public.repositories where assignment_group_id = pg_temp.l('f-dst');
select pg_temp.check('12c a retry forks the same repository', (
  select bool_and(j->>'sourceRepo' = pg_temp.repo_name('fork-src', 'group-pair')) from pg_temp.jobs('create_repo', pg_temp.repo_name('fork-dst', 'group-pair')) j));
select pg_temp.check('12d syncs skip an archived group''s repository and count it', (
  select (x->>'queued_count')::int = 0 and (x->>'skipped_count')::int = 1
  from (select public.queue_repository_syncs(array(select id from public.repositories where assignment_group_id = pg_temp.l('f-src')))) q(x)));
select set_config('request.jwt.claims', '', true);
delete from public.repositories where assignment_group_id = pg_temp.l('excused');
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('leave'), true);
select pg_temp.check('12e no repository is created for an archived group',
  not exists (select 1 from public.repositories where assignment_group_id = pg_temp.l('excused')));
select pg_temp.check('12f Forgejo''s claim of an archived group''s repository is refused',
  pg_temp.try(format('select public.save_forgejo_group_repo(%s, ''i1278-fj/x'', ''https://git.i1278.test'', ''{}'')', pg_temp.l('fj-worked'))) like '%is archived');
create temp table fx_manual as select pg_temp.try(format('select public.create_manual_submissions_for_non_submitters(%s, ''{}'', array[%s]::bigint[])',
  pg_temp.a('leave'), pg_temp.l('excused')), 'instr') as result;
select pg_temp.check('12g no manual submission is made for an archived group',
  pg_temp.try(format('select public.create_manual_submission(%s, null, %s)', pg_temp.a('leave'), pg_temp.l('worked')), 'instr') like '23514:%'
  and (select result = 'ok' from fx_manual)
  and not exists (select 1 from public.submissions where assignment_group_id = pg_temp.l('excused')));
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('admin'), 'role', 'authenticated')::text, true);
select pg_temp.check('12h configuration health counts active groups only',
  (public.get_assignment_config_health(pg_temp.a('leave'))->>'group_count')::int
    = (select count(*) from public.assignment_groups where assignment_id = pg_temp.a('leave') and archived_at is null));
select set_config('request.jwt.claims', '', true);

-- A pending fork whose upstream group is archived and whose name another group takes, then forced creation.
select pg_temp.mk_assignment('fork-src-2');
select pg_temp.mk_assignment('fork-dst-2', 'fork_from_prior_assignment', true, pg_temp.a('fork-src-2'));
insert into fx_l select 'f2-src', pg_temp.mk_group('fork-src-2', 'trio', 's3');
update public.repositories set is_github_ready = true where assignment_id = pg_temp.a('fork-src-2');
insert into fx_l select 'f2-dst', pg_temp.mk_group('fork-dst-2', 'trio', 's3');
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork-dst-2'), true);
select pg_temp.mk_sub('fork-src-2', pg_temp.l('f2-src'));
select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('fork-src-2', 's3')), 's3');
select pg_temp.mk_group('fork-src-2', 'trio', 's4');
update public.repositories set is_github_ready = true where assignment_id = pg_temp.a('fork-src-2');
create or replace function pg_temp.upstream(p_group text) returns text language sql as $$
  select fork_upstream_repository from public.repositories where assignment_group_id = pg_temp.l(p_group)
$$;
create or replace function pg_temp.fork_jobs() returns bigint language sql as $$
  select count(*) from pg_temp.jobs('create_repo', pg_temp.repo_name('fork-dst-2', 'group-trio'))
$$;
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork-dst-2'), true);
select pg_temp.check('12i forced creation of a pending fork keeps its recorded upstream when another group has the name now',
  pg_temp.archived(pg_temp.l('f2-src')) and pg_temp.upstream('f2-dst') = pg_temp.repo_name('fork-src-2', 'group-trio')
  and pg_temp.fork_jobs() >= 2
  and (select bool_and(j->>'sourceRepo' = pg_temp.repo_name('fork-src-2', 'group-trio'))
         from pg_temp.jobs('create_repo', pg_temp.repo_name('fork-dst-2', 'group-trio')) j),
  pg_temp.upstream('f2-dst'));
update public.repositories set is_github_ready = false, creation_error = 'failed' where assignment_group_id = pg_temp.l('f2-src');
create temp table fx_fork_jobs as select pg_temp.fork_jobs() as n;
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork-dst-2'), true);
create or replace function pg_temp.parked(p_reason text) returns boolean language sql as $$
  select creation_error like '%' || p_reason || '%' and pg_temp.fork_jobs() = (select n from fx_fork_jobs)
  from public.repositories where assignment_group_id = pg_temp.l('f2-dst')
$$;
select pg_temp.check('12j when the recorded upstream failed, forced creation parks the fork with the reason',
  pg_temp.parked('could not be created') and pg_temp.upstream('f2-dst') = pg_temp.repo_name('fork-src-2', 'group-trio'),
  (select creation_error from public.repositories where assignment_group_id = pg_temp.l('f2-dst')));
-- Drain the create_repo messages queued in 12i so Retry does not short-circuit on a still-queued job (20261225100000).
delete from pgmq.q_async_calls
  where message->>'method' = 'create_repo'
    and message->>'repo_id' = (select id::text from public.repositories where assignment_group_id = pg_temp.l('f2-dst'));
delete from pgmq.q_async_calls_low_priority
  where message->>'method' = 'create_repo'
    and message->>'repo_id' = (select id::text from public.repositories where assignment_group_id = pg_temp.l('f2-dst'));
update fx_fork_jobs set n = pg_temp.fork_jobs();
create temp table fx_retry as select pg_temp.try(format('select public.retry_repository_creation(%s)', id), 'instr') as result
  from public.repositories where assignment_group_id = pg_temp.l('f2-dst');
select pg_temp.check('12k so does Retry', (select result = 'ok' from fx_retry) and pg_temp.parked('could not be created'),
  (select result from fx_retry));
-- A ready fork: its handout sync reports the upstream instead of using the group with the same name.
update public.repositories set is_github_ready = true, creation_error = null where assignment_group_id = pg_temp.l('f2-dst');
update public.assignments set template_repo = 'test-org-1278/handout-fork-2' where id = pg_temp.a('fork-dst-2');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('instr'), 'role', 'authenticated')::text, true);
create temp table fx_sync as select public.queue_repository_syncs(array(select id from public.repositories where assignment_group_id = pg_temp.l('f2-dst'))) as result;
select set_config('request.jwt.claims', '', true);
select pg_temp.check('12l and its handout sync reports the upstream as an error',
  (select result->>'queued_count' = '0' and result->>'error_count' = '1' and result#>>'{errors,0,error}' like '%could not be created%' from fx_sync),
  (select result::text from fx_sync));
-- An upstream there is no record of can't be recorded for a fork that doesn't exist yet, except the assignment's own
-- handout. One that exists has that parent, so there it is recorded.
update public.repositories set is_github_ready = false, synced_repo_sha = null where assignment_group_id = pg_temp.l('f2-dst');
create temp table fx_gone as select pg_temp.try(format(
  'update public.repositories set fork_upstream_repository = %L where assignment_group_id = %s', upstream, pg_temp.l('f2-dst'))) as result, upstream
  from unnest(array['test-org-1278/gone', 'test-org-1278/Handout-fork-2']) upstream;
select pg_temp.check('12s a pending fork can''t record an upstream that is gone, but can record its handout',
  (select result = '23514: Upstream repository test-org-1278/gone no longer exists' from fx_gone where upstream like '%/gone')
  and (select result = 'ok' from fx_gone where upstream like '%/Handout%'),
  (select string_agg(result, ', ') from fx_gone));
update public.repositories set synced_repo_sha = 'made', fork_upstream_repository = 'test-org-1278/gone' where assignment_group_id = pg_temp.l('f2-dst');
update public.repositories set synced_repo_sha = null where assignment_group_id = pg_temp.l('f2-dst');
select public.enqueue_create_repo_for_repository(id) from public.repositories where assignment_group_id = pg_temp.l('f2-dst');
select pg_temp.check('12m an upstream there is no record of parks it too', pg_temp.parked('no longer has a record of'));
-- The same for a student working alone.
insert into public.repositories (assignment_id, class_id, profile_id, repository, is_github_ready, git_provider, fork_upstream_repository) values
  (pg_temp.a('fork-src-2'), pg_temp.cls(), pg_temp.priv('s5'), pg_temp.repo_name('fork-src-2', 'solo-new'), true, 'github', null),
  (pg_temp.a('fork-src-2'), pg_temp.cls(), pg_temp.priv('s6'), pg_temp.repo_name('fork-src-2', 'solo-first'), false, 'github', null);
update public.repositories set creation_error = 'failed' where repository = pg_temp.repo_name('fork-src-2', 'solo-first');
delete from public.repositories where assignment_id = pg_temp.a('fork-dst-2') and profile_id = pg_temp.priv('s5');
insert into public.repositories (assignment_id, class_id, profile_id, repository, git_provider, fork_upstream_repository)
values (pg_temp.a('fork-dst-2'), pg_temp.cls(), pg_temp.priv('s5'), pg_temp.repo_name('fork-dst-2', 'solo'), 'github', pg_temp.repo_name('fork-src-2', 'solo-first'));
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork-dst-2'), true);
select public.enqueue_create_repo_for_repository(id) from public.repositories where repository = pg_temp.repo_name('fork-dst-2', 'solo');
select pg_temp.check('12n a student''s own fork is parked as well, not moved to another repository of theirs',
  (select creation_error like '%could not be created%' and fork_upstream_repository = pg_temp.repo_name('fork-src-2', 'solo-first')
     from public.repositories where repository = pg_temp.repo_name('fork-dst-2', 'solo'))
  and not exists (select 1 from pg_temp.jobs('create_repo', pg_temp.repo_name('fork-dst-2', 'solo'))));
-- Choosing another source assignment is the way out for a fork that does not exist yet.
update public.repositories set synced_repo_sha = 'made' where repository = pg_temp.repo_name('fork-dst-2', 'solo');
update public.assignments set source_assignment_id = pg_temp.a('fork-src') where id = pg_temp.a('fork-dst-2');
select pg_temp.check('12o another source assignment clears the upstream of forks not made yet, and of no other',
  pg_temp.upstream('f2-dst') is null
  and (select fork_upstream_repository is not null from public.repositories where repository = pg_temp.repo_name('fork-dst-2', 'solo')));

-- A group whose repository is only the recorded upstream of a pending fork. Names are compared ignoring case.
select pg_temp.mk_assignment('fork-src-3');
select pg_temp.mk_assignment('fork-dst-3', 'fork_from_prior_assignment', true, pg_temp.a('fork-src-3'));
insert into fx_l select 'f3-src', pg_temp.mk_group('fork-src-3', 'quad', 's3');
insert into fx_l select 'f3-unused', pg_temp.mk_group('fork-src-3', 'unforked', 's4');
insert into fx_l select 'f3-repo', id from public.repositories where assignment_group_id = pg_temp.l('f3-src');
update public.repositories set is_github_ready = true where assignment_id = pg_temp.a('fork-src-3');
insert into fx_l select 'f3-dst', pg_temp.mk_group('fork-dst-3', 'quad', 's3');
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork-dst-3'), true);
update public.repositories set fork_upstream_repository = upper(fork_upstream_repository) where assignment_group_id = pg_temp.l('f3-dst');
create temp table fx_leave_forked as
  select m, pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('fork-src-3', m)), m) as result
  from unnest(array['s3', 's4']) m;
select pg_temp.check('12q a group whose repository has a fork is archived, not deleted, and keeps its repository and slug',
  (select bool_and(result = 'ok') from fx_leave_forked)
  and pg_temp.archived(pg_temp.l('f3-src')) and pg_temp.slug(pg_temp.l('f3-src')) = 'quad'
  and (select repository = pg_temp.repo_name('fork-src-3', 'group-quad') and assignment_group_id = pg_temp.l('f3-src')
         from public.repositories where id = pg_temp.l('f3-repo'))
  and not exists (select 1 from pg_temp.jobs('archive_repo_and_lock', pg_temp.repo_name('fork-src-3', 'group-quad')))
  and not exists (select 1 from public.assignment_groups where id = pg_temp.l('f3-unused')),
  (select string_agg(m || ' ' || result, ', ') from fx_leave_forked));
insert into fx_l select 'f3-new', pg_temp.mk_group('fork-src-3', 'quad', 's5');
select pg_temp.check('12r a new group with its name gets another repository, and the fork keeps its upstream',
  pg_temp.slug(pg_temp.l('f3-new')) = 'quad-' || pg_temp.l('f3-new')
  and (select count(*) = 1 from public.repositories where lower(repository) = lower(pg_temp.upstream('f3-dst')))
  and lower(pg_temp.upstream('f3-dst')) = lower(pg_temp.repo_name('fork-src-3', 'group-quad')),
  pg_temp.slug(pg_temp.l('f3-new')));

-- Marking a repository ready: only with a commit, and never for an archived group.
create or replace function pg_temp.mark_ready(p_group text, p_sha text) returns boolean language plpgsql as $$
declare
  v_result boolean;
begin
  update public.repositories set is_github_ready = false, synced_repo_sha = p_sha, creation_error = 'old error'
   where assignment_group_id = pg_temp.l(p_group);
  select public.mark_repository_github_ready(id) into v_result from public.repositories where assignment_group_id = pg_temp.l(p_group);
  return v_result = (select is_github_ready and creation_error is null from public.repositories where assignment_group_id = pg_temp.l(p_group))
     and v_result;
end $$;
create temp table fx_ready as
  select pg_temp.mark_ready('f3-dst', 'made') as created, pg_temp.mark_ready('f3-src', 'made') as archived,
         public.mark_repository_github_ready(-1) as gone;
create temp table fx_ready_unfinished as select pg_temp.mark_ready('f3-dst', null) as unfinished;
select pg_temp.check('12t a created repository is marked ready; an unfinished, an archived group''s and a deleted one are not',
  (select created and not archived and not gone from fx_ready) and (select not unfinished from fx_ready_unfinished)
  and (select not is_github_ready from public.repositories where assignment_group_id = pg_temp.l('f3-src')),
  (select fx_ready::text from fx_ready));
select pg_temp.check('12u only the service role can call it',
  has_function_privilege('service_role', 'public.mark_repository_github_ready(bigint)', 'execute')
  and not has_function_privilege('authenticated', 'public.mark_repository_github_ready(bigint)', 'execute')
  and not has_function_privilege('anon', 'public.mark_repository_github_ready(bigint)', 'execute'));

-- An archived group's repository is not created again.
update public.repositories set is_github_ready = false, creation_error = 'old error' where assignment_group_id = pg_temp.l('worked');
create temp table fx_retry_archived as select pg_temp.try(format('select public.retry_repository_creation(%s)', id), 'instr') as result
  from public.repositories where assignment_group_id = pg_temp.l('worked');
select public.enqueue_create_repo_for_repository(id) from public.repositories where assignment_group_id = pg_temp.l('worked');
select pg_temp.check('12p Retry on an archived group''s repository is refused before its error is cleared',
  pg_temp.archived(pg_temp.l('worked')) and (select result like '23514: This repository belongs to an archived group%' from fx_retry_archived)
  and (select creation_error = 'old error' from public.repositories where assignment_group_id = pg_temp.l('worked')),
  (select result from fx_retry_archived));

-- ============================================================================
-- 13. Transitions
-- ============================================================================
insert into fx_l select 't-src', pg_temp.mk_group('graded', 'split-me');
insert into fx_l select 't-dst', pg_temp.mk_group('graded', 'split-into');
-- safe_broadcast sends nothing without a subscriber, so record what it is asked to send.
create temp table t_sent(payload jsonb, channel text);
create or replace function public.safe_broadcast(p_payload jsonb, p_event text, p_channel text, p_private boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into pg_temp.t_sent values (p_payload, p_channel);
end $$;
insert into public.assignment_group_transitions
  (class_id, assignment_id, transition_type, actor_user_id, client_transition_id, source_group_ids, target_group_ids)
values (pg_temp.cls(), pg_temp.a('graded'), 'split_to_groups', pg_temp.uid('instr'), gen_random_uuid(),
        array[pg_temp.l('t-src')], array[pg_temp.l('t-dst')]);
select pg_temp.check('13a a transition alone keeps its source and target groups',
  public.dissolve_or_archive_empty_assignment_group(pg_temp.l('t-src'), 'split') = 'archived'
  and public.dissolve_or_archive_empty_assignment_group(pg_temp.l('t-dst'), 'merged') = 'archived'
  and public.dissolve_or_archive_empty_assignment_group(pg_temp.l('t-dst'), 'merged') = 'already_archived'
  and public.dissolve_or_archive_empty_assignment_group(pg_temp.l('g-here'), 'merged') = 'not_empty');
select pg_temp.check('13b a client transition id is used once per assignment', pg_temp.try(
  'insert into public.assignment_group_transitions (class_id, assignment_id, transition_type, actor_user_id, client_transition_id) '
  || 'select class_id, assignment_id, transition_type, actor_user_id, client_transition_id from public.assignment_group_transitions where assignment_id = '
  || pg_temp.a('graded')) like '23505:%');
select pg_temp.check('13c staff and administrators read transitions, students don''t, and no client writes them',
  pg_temp.rows_as('select 1 from public.assignment_group_transitions where assignment_id = ' || pg_temp.a('graded'), 'grader1') = 1
  and pg_temp.rows_as('select 1 from public.assignment_group_transitions where assignment_id = ' || pg_temp.a('graded'), 'admin') = 1
  and pg_temp.rows_as('select 1 from public.assignment_group_transitions', 's1') = 0
  and pg_temp.try('delete from public.assignment_group_transitions', 'instr') like '42501:%');
select pg_temp.check('13d a transition is announced on the staff channel only', (
  select count(*) = 1 and bool_and(channel = 'class:' || pg_temp.cls() || ':staff') from t_sent
  where payload->>'table' = 'assignment_group_transitions'));

-- ============================================================================
-- 14. Self-reviews
-- ============================================================================
-- For each change, one student who finished the self-review before it and one who did not. A group's self-review
-- is finished for all of its members at once.
select pg_temp.mk_assignment('self', 'none', false);
select pg_temp.mk_rubric('self', 'self-review', 'self');
update public.assignment_self_review_settings set enabled = true, deadline_offset = 24
where id = (select self_review_setting_id from public.assignments where id = pg_temp.a('self'));
update public.assignments set self_review_rubric_id = pg_temp.r('self-rubric'), due_date = now() - interval '1 hour' where id = pg_temp.a('self');
-- 8f made s2 a grader.
update public.user_roles set role = 'student' where private_profile_id = pg_temp.priv('s2');
insert into fx_r select 'self-solo-1', pg_temp.mk_sub('self', null, 's1');
insert into fx_r select 'self-solo-2', pg_temp.mk_sub('self', null, 's2');
insert into fx_l select 'self-a', pg_temp.mk_group('self', 'a', 's3', 's4');
insert into fx_l select 'self-b', pg_temp.mk_group('self', 'b', 's5', 's6');
insert into fx_r select 'self-sub-a', pg_temp.mk_sub('self', pg_temp.l('self-a'));
insert into fx_r select 'self-sub-b', pg_temp.mk_sub('self', pg_temp.l('self-b'));
select pg_temp.commit_triggers();
select public.check_assignment_deadlines_passed();
create temp table fx_self_old as select ra.* from public.review_assignments ra where ra.assignment_id = pg_temp.a('self');
select pg_temp.check('14a fixture: everyone has a self-review of their first submission', (select count(*) = 6 from fx_self_old));
update public.review_assignments set completed_at = now(), completed_by = assignee_profile_id
where assignment_id = pg_temp.a('self') and assignee_profile_id in (pg_temp.priv('s1'), pg_temp.priv('s3'));
truncate fx_self_old;
insert into fx_self_old select ra.* from public.review_assignments ra where ra.assignment_id = pg_temp.a('self');
create or replace function pg_temp.self_status(p_member text) returns text language sql as $$
  select status from public.self_review_statuses(pg_temp.a('self'), pg_temp.r('self-rubric')) where student_profile_id = pg_temp.priv(p_member)
$$;
select pg_temp.check('14b their statuses', pg_temp.self_status('s1') = 'Completed' and pg_temp.self_status('s2') = 'Pending'
  and pg_temp.self_status('s3') = 'Completed' and pg_temp.self_status('s4') = 'Completed'
  and pg_temp.self_status('s5') = 'Pending' and pg_temp.self_status('s6') = 'Pending');

-- s1 and s2 join a group. The others leave theirs, which are archived: s3 and s5 for a new one, s4 and s6 to work alone.
insert into fx_l select 'self-c', pg_temp.mk_group('self', 'c', 's1', 's2');
select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('self', m)), m) from unnest(array['s3', 's4', 's5', 's6']) m;
insert into fx_l select 'self-d', pg_temp.mk_group('self', 'd', 's3', 's5');
select pg_temp.commit_triggers();
select pg_temp.check('14c a self-review of an earlier submission no longer gives a status',
  pg_temp.archived(pg_temp.l('self-a')) and pg_temp.archived(pg_temp.l('self-b'))
  and not exists (select 1 from public.self_review_statuses(pg_temp.a('self'), pg_temp.r('self-rubric'))));
insert into fx_r select 'self-sub-c', pg_temp.mk_sub('self', pg_temp.l('self-c'));
insert into fx_r select 'self-sub-d', pg_temp.mk_sub('self', pg_temp.l('self-d'));
insert into fx_r select 'self-solo-4', pg_temp.mk_sub('self', null, 's4');
insert into fx_r select 'self-solo-6', pg_temp.mk_sub('self', null, 's6');
select pg_temp.commit_triggers();
select public.check_assignment_deadlines_passed();
create or replace function pg_temp.new_self_review(p_member text, p_sub text) returns boolean language sql as $$
  select count(*) = 1 and bool_and(submission_id = pg_temp.r(p_sub) and completed_at is null)
  from public.review_assignments
  where assignment_id = pg_temp.a('self') and assignee_profile_id = pg_temp.priv(p_member) and id not in (select id from fx_self_old)
$$;
select pg_temp.check('14d from solo to a group: both get one for the group''s submission',
  pg_temp.new_self_review('s1', 'self-sub-c') and pg_temp.new_self_review('s2', 'self-sub-c'));
select pg_temp.check('14e from an archived group to a new one', pg_temp.new_self_review('s3', 'self-sub-d') and pg_temp.new_self_review('s5', 'self-sub-d'));
select pg_temp.check('14f from an archived group to working alone', pg_temp.new_self_review('s4', 'self-solo-4') and pg_temp.new_self_review('s6', 'self-solo-6'));
select pg_temp.check('14g every status is that of the new one', (select count(*) = 6 and bool_and(status = 'Pending')
  from public.self_review_statuses(pg_temp.a('self'), pg_temp.r('self-rubric'))),
  (select string_agg(status, ', ') from public.self_review_statuses(pg_temp.a('self'), pg_temp.r('self-rubric'))));
select pg_temp.check('14h the earlier ones are kept as they were, finished or not',
  (select count(*) = 6 and bool_and(to_jsonb(ra) - 'updated_at' = to_jsonb(o) - 'updated_at')
     from fx_self_old o left join public.review_assignments ra on ra.id = o.id));
select public.check_assignment_deadlines_passed();
select pg_temp.check('14i another run adds none', (select count(*) = 12 from public.review_assignments where assignment_id = pg_temp.a('self')));

-- ============================================================================
-- 15. Ingestion and activation in an archived group
-- ============================================================================
select pg_temp.mk_assignment('ingest', 'none', false);
select pg_temp.mk_rubric('ing', 'grading-review', 'ingest');
update public.assignments set grading_rubric_id = pg_temp.r('ing-rubric') where id = pg_temp.a('ingest');
insert into fx_l select 'i-g', pg_temp.mk_group('ingest', 'slow', 's1');
insert into public.repositories (class_id, assignment_id, assignment_group_id, repository, git_provider, is_github_ready)
values (pg_temp.cls(), pg_temp.a('ingest'), pg_temp.l('i-g'), 'o/ingest-slow', 'github', true);
insert into fx_r select 'i-old', pg_temp.mk_sub('ingest', pg_temp.l('i-g'));
insert into fx_r select 'i-done', pg_temp.mk_sub('ingest', pg_temp.l('i-g'));
insert into fx_r select 'i-new', pg_temp.mk_sub('ingest', pg_temp.l('i-g'));
insert into fx_r select 'i-staged', pg_temp.mk_sub('ingest', pg_temp.l('i-g'));
select pg_temp.commit_triggers();
-- i-old is what the group was graded on, i-done another finished submission, i-new still arriving,
-- and i-staged an outstanding graded deadline-regrade preview created before the group was archived.
update public.submissions set is_active = false where assignment_id = pg_temp.a('ingest');
update public.submissions set is_active = true where id = pg_temp.r('i-old');
update public.submissions set ingestion_pending = true, activate_on_ingestion_complete = true where id = pg_temp.r('i-new');
update public.submissions set is_staged = true where id = pg_temp.r('i-staged');
insert into public.grader_results (class_id, submission_id, score, max_score, lint_passed, lint_output, lint_output_format)
values (pg_temp.cls(), pg_temp.r('i-staged'), 95, 100, true, '', 'text');
create temp table fx_regrade_batch as
  with ins as (
    insert into public.deadline_regrade_batches (class_id, assignment_id, created_by, old_due_date, new_due_date, status)
    values (pg_temp.cls(), pg_temp.a('ingest'), pg_temp.priv('instr'), now() - interval '2 days', now() + interval '2 days', 'open')
    returning id
  ) select id from ins;
create temp table fx_regrade_cand as
  with ins as (
    insert into public.deadline_regrade_candidates
      (batch_id, class_id, assignment_id, assignment_group_id, repository_id, repository, sha, pushed_at,
       current_submission_id, staged_submission_id, staged_score, staged_status, decision)
    select (select id from fx_regrade_batch), pg_temp.cls(), pg_temp.a('ingest'), pg_temp.l('i-g'),
           (select id from public.repositories where assignment_group_id = pg_temp.l('i-g') limit 1),
           'o/ingest-slow', 'staged-sha', now() - interval '1 day',
           pg_temp.r('i-old'), pg_temp.r('i-staged'), 95, 'graded', 'pending'
    returning id
  ) select id from ins;
insert into public.submission_ingestion_leases (submission_id, lease_token) values (pg_temp.r('i-new'), '00000000-0000-4000-8000-000000127800');
insert into public.review_assignments (class_id, assignment_id, submission_id, submission_review_id, rubric_id, assignee_profile_id, due_date)
select pg_temp.cls(), pg_temp.a('ingest'), pg_temp.r('i-old'), pg_temp.review('i-old', 'ing-rubric'), pg_temp.r('ing-rubric'),
       pg_temp.priv('grader2'), now() + interval '1 day';
select pg_temp.commit_triggers();
select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('ingest', 's1')), 's1');
select pg_temp.commit_triggers();
create or replace function pg_temp.ingest_state() returns jsonb language sql as $$
  select jsonb_build_object(
    'reviews', (select jsonb_agg(to_jsonb(sr) order by sr.id) from public.submission_reviews sr join public.submissions s on s.id = sr.submission_id
                 where s.assignment_id = pg_temp.a('ingest')),
    'assignments', (select jsonb_agg(to_jsonb(ra) order by ra.id) from public.review_assignments ra where ra.assignment_id = pg_temp.a('ingest')),
    'active', (select jsonb_agg(id) from public.submissions where assignment_id = pg_temp.a('ingest') and is_active))
$$;
create temp table fx_ingest as select pg_temp.ingest_state() as before;
create temp table fx_lease as select public.complete_submission_ingestion_lease(pg_temp.r('i-new'), '00000000-0000-4000-8000-000000127800', true) as done;
select pg_temp.commit_triggers();
select pg_temp.check('15a an ingestion that finishes after the group was archived completes, and its lease goes',
  pg_temp.archived(pg_temp.l('i-g')) and (select done from fx_lease)
  and not exists (select 1 from public.submission_ingestion_leases where submission_id = pg_temp.r('i-new'))
  and (select not ingestion_pending and not activate_on_ingestion_complete and not is_active from public.submissions where id = pg_temp.r('i-new')));
select pg_temp.check('15b the submission the group was graded on stays active, with its reviews and review assignments',
  (select before = pg_temp.ingest_state() and before->'active' = jsonb_build_array(pg_temp.r('i-old')) from fx_ingest));
create temp table fx_active(result boolean);
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('instr'), 'role', 'authenticated')::text, true);
insert into fx_active select public.submission_set_active(pg_temp.r('i-done'));
select set_config('request.jwt.claims', '', true);
select pg_temp.commit_triggers();
select pg_temp.check('15c staff can''t choose another one either', (select not result from fx_active) and (select before = pg_temp.ingest_state() from fx_ingest));

-- 15d: a delayed force-push / push-direct promotion for an archived group returns 'archived_group' and
-- leaves the archived group's active submission and reviews untouched.
create temp table fx_push_direct as
  select public.promote_push_direct_submission(pg_temp.r('i-done'), pg_temp.r('i-old'), 0, true) as outcome;
select pg_temp.commit_triggers();
select pg_temp.check('15d promote_push_direct_submission returns archived_group and leaves active submission unchanged',
  (select outcome = 'archived_group' from fx_push_direct)
  and (select before = pg_temp.ingest_state() from fx_ingest),
  (select outcome from fx_push_direct));

-- 15e: apply_deadline_regrade refuses to promote an outstanding graded preview for an archived group.
create temp table fx_apply_archived as
  select pg_temp.try(
    format('select public.apply_deadline_regrade(%s, %s, %s, %s, %s, true, null)',
           (select id from fx_regrade_cand), pg_temp.r('i-old'), 'null::numeric', pg_temp.r('i-staged'), 95),
    'instr'
  ) as result;
select pg_temp.commit_triggers();
select pg_temp.check('15e apply_deadline_regrade refuses to promote a graded preview for an archived group',
  (select result like '23514: Cannot promote a late commit for an archived group%' from fx_apply_archived)
  and (select decision = 'pending' from public.deadline_regrade_candidates where id = (select id from fx_regrade_cand))
  and (select is_active and not is_staged from public.submissions where id = pg_temp.r('i-old'))
  and (select not is_active and is_staged from public.submissions where id = pg_temp.r('i-staged'))
  and (select before = pg_temp.ingest_state() from fx_ingest),
  (select result from fx_apply_archived));

-- ============================================================================
-- 16. Deleting the assignment
-- ============================================================================
select pg_temp.commit_triggers();
create temp table fx_del as select pg_temp.try(format('select public.delete_assignment_with_all_data(%s, %s)', pg_temp.a('graded'), pg_temp.cls())) as result;
select pg_temp.check('16a an assignment with archived groups, snapshots, frozen reviews and transitions is deleted',
  (select result = 'ok' from fx_del), (select result from fx_del));
select pg_temp.commit_triggers();
select pg_temp.check('16b nothing of it is left',
  not exists (select 1 from public.assignments where id = pg_temp.a('graded'))
  and not exists (select 1 from public.assignment_groups where assignment_id = pg_temp.a('graded'))
  and not exists (select 1 from public.assignment_group_archive_snapshots where assignment_id = pg_temp.a('graded'))
  and not exists (select 1 from public.assignment_group_transitions where assignment_id = pg_temp.a('graded'))
  and not exists (select 1 from public.submission_reviews where submission_id = pg_temp.r('gone-sub')));

select pg_temp.check('16c the settings it uses are off again', pg_temp.settings_off());

-- Released reviews of an archived group can't be unreleased, so only the others stand in the way.
select pg_temp.mk_assignment('rel', 'none', false);
select pg_temp.mk_rubric('rh', 'grading-review', 'rel');
select pg_temp.mk_rubric('rw', 'code-walk', 'rel');
update public.assignments set grading_rubric_id = pg_temp.r('rh-rubric') where id = pg_temp.a('rel');
insert into fx_l select 'rel-gone', pg_temp.mk_group('rel', 'gone', 's1');
insert into fx_l select 'rel-here', pg_temp.mk_group('rel', 'here', 's3');
insert into fx_r select 'rel-gone', pg_temp.mk_sub('rel', pg_temp.l('rel-gone'));
insert into fx_r select 'rel-here', pg_temp.mk_sub('rel', pg_temp.l('rel-here'));
insert into fx_r select 'rel-solo', pg_temp.mk_sub('rel', null, 's4');
update public.submission_reviews set completed_at = now(), completed_by = pg_temp.priv('grader2')
where submission_id in (pg_temp.r('rel-gone'), pg_temp.r('rel-here'), pg_temp.r('rel-solo'));
select pg_temp.try(format('select public.%I(%s)', f, pg_temp.a('rel')), 'instr')
from unnest(array['release_all_grading_reviews_for_assignment', 'release_code_walk_reviews_for_assignment']) f;
select pg_temp.commit_triggers();
select pg_temp.try(format('select public.leave_assignment_group(%s)', pg_temp.membership('rel', 's1')), 's1');
select pg_temp.commit_triggers();
create or replace function pg_temp.delete_rel() returns text language sql as $$
  select pg_temp.try(format('select public.delete_assignment_with_all_data(%s, %s)', pg_temp.a('rel'), pg_temp.cls()))
$$;
select pg_temp.check('16d fixture: both reviews of the archived group are released',
  pg_temp.archived(pg_temp.l('rel-gone')) and (select count(*) = 2 from public.submission_reviews where submission_id = pg_temp.r('rel-gone') and released));
select pg_temp.check('16e an active group''s released review still blocks deleting', pg_temp.delete_rel() like '23514: Cannot delete assignment: This assignment has released%');
select pg_temp.try(format('select public.%I(%s)', f, pg_temp.a('rel')), 'instr')
from unnest(array['unrelease_all_grading_reviews_for_assignment', 'unrelease_code_walk_reviews_for_assignment']) f;
update public.submission_reviews set released = true where id = pg_temp.review('rel-solo', 'rh-rubric');
select pg_temp.check('16f so does a released review of a student working alone', pg_temp.delete_rel() like '23514: Cannot delete assignment: This assignment has released%');
update public.submission_reviews set released = false where id = pg_temp.review('rel-solo', 'rh-rubric');
create temp table fx_del_rel as select pg_temp.delete_rel() as result;
select pg_temp.check('16g with those unreleased the assignment is deleted, though the archived group''s are still released',
  (select result = 'ok' from fx_del_rel) and not exists (select 1 from public.assignments where id = pg_temp.a('rel')),
  (select result from fx_del_rel));

-- ============================================================================
-- 17. PR #1572 review hardening: helper privilege gates & student-only moves
-- ============================================================================
select pg_temp.mk_assignment('sec-gate', 'none', false);
insert into fx_l select 'sec-g1', pg_temp.mk_group('sec-gate', 'g1', 's1');
insert into fx_l select 'sec-g2', pg_temp.mk_group('sec-gate', 'g2', 's3');
insert into fx_r select 'sec-sub', pg_temp.mk_sub('sec-gate', pg_temp.l('sec-g1'));
select pg_temp.check('17a unauthorized student cannot probe _submission_in_archived_group',
  pg_temp.try(format('select public._submission_in_archived_group(%s)', pg_temp.r('sec-sub')), 's3') like '42501%'
  and pg_temp.try('select public._submission_in_archived_group(999999999)', 's3') like '42501%');
select pg_temp.check('17b unauthorized student cannot lock via _lock_submission_group_is_archived',
  pg_temp.try(format('select public._lock_submission_group_is_archived(%s)', pg_temp.r('sec-sub')), 's3') like '42501%'
  and pg_temp.try('select public._lock_submission_group_is_archived(999999999)', 's3') like '42501%');
select pg_temp.check('17c unauthorized student cannot lock via _lock_assignment_groups_for_review_write',
  pg_temp.try(format('select public._lock_assignment_groups_for_review_write(%s)', pg_temp.a('sec-gate')), 's3') like '42501%');
select pg_temp.check('17d authorized member and grader can call archive helpers',
  pg_temp.try(format('select public._submission_in_archived_group(%s)', pg_temp.r('sec-sub')), 's1') = 'ok'
  and pg_temp.try(format('select public._lock_submission_group_is_archived(%s)', pg_temp.r('sec-sub')), 's1') = 'ok'
  and pg_temp.try(format('select public._lock_assignment_groups_for_review_write(%s)', pg_temp.a('sec-gate')), 'grader2') = 'ok');
select pg_temp.check('17e instructor_move_student_between_groups refuses non-student role',
  pg_temp.try(format('select public.instructor_move_student_between_groups(%s, %s, %L, null, %s)',
    pg_temp.cls(), pg_temp.a('sec-gate'), pg_temp.priv('grader2'), pg_temp.l('sec-g1')), 'instr') like '22023%');

\o
select case when ok then 'PASS' else 'FAIL' end as result, name, coalesce(detail, '') as detail
  from t_result order by seq;
\o /dev/null
do $$
begin
  if exists (select 1 from t_result where not ok) then
    raise exception 'assignment-group-archival-and-lineage: % of % checks failed',
      (select count(*) from t_result where not ok), (select count(*) from t_result);
  end if;
end $$;
\o
\echo assignment-group-archival-and-lineage: all checks passed
rollback;
