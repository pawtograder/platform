-- Regression proof harness for 20261224170000_groups_only_no_individual_repos.sql (#1195).
--
-- Makes its own fixtures and ends in ROLLBACK. Run against local Supabase PG17:
--
--   psql postgresql://postgres:postgres@127.0.0.1:54322/postgres -v ON_ERROR_STOP=1 -f tests/manual/groups_only_no_individual_repos.sql
--
-- Scenarios:
--   1. create_all_repos_for_assignment_internal:
--      - group_config='groups': creates group repos for formed groups, ZERO individual repos for ungrouped students
--      - group_config='both': creates group repos for formed groups AND individual repos for ungrouped students
--      - group_config='individual': creates individual repos for all active students
--   2. sync_repos_after_assignment_group_change trigger:
--      - adding/removing members on a released 'groups' assignment NEVER creates individual repos
--      - removing a member on a released 'both' assignment DOES create their individual repo
--   3. copy_groups_from_assignment into a released 'groups' target:
--      - creates group repos for copied groups and ZERO individual repos for ungrouped students
--   4. create_repos_for_student (late enrollee / org-join / re-enabled student):
--      - creates NO individual repo on 'groups', DOES create individual repos on 'both' and 'individual'
--   5. no_submission path (create_all_manual_submissions_for_assignment & tg_create_manual_submissions_on_enrollment):
--      - 'groups' + 'no_submission': auto-provisions stubs for formed groups only; ungrouped students & late enrollees get NO individual stub
--      - 'both' + 'no_submission': auto-provisions stubs for formed groups AND ungrouped students / late enrollees
--   6. create_no_repo_submission (file upload, repo_mode='none'):
--      - 'groups': rejects ungrouped student with SQLSTATE 42501; accepts grouped student
--      - 'both': accepts ungrouped student
--   7. ingest_pr_submission (PR mode):
--      - 'groups': rejects ungrouped student profile with SQLSTATE 42501; accepts group PR; accepts staff profile (Test Assignment)
--      - 'both': accepts ungrouped student profile
--   8. get_assignments_for_student_dashboard:
--      - ungrouped student on a 'groups' assignment with NO repository gets 1 row cleanly with NULL repository columns

\set ON_ERROR_STOP on
\timing off
begin;

create temp table t_result(name text, ok boolean, detail text);
create or replace function pg_temp.check(p_name text, p_ok boolean, p_detail text default null) returns void
language sql as $$ insert into t_result values (p_name, coalesce(p_ok, false), p_detail) $$;

create temp table fx_class(id bigint, slug text);
with c as (
  insert into public.classes (name, slug, github_org, time_zone)
  values ('Issue 1195 Class', 'i1195-' || left(gen_random_uuid()::text, 8), 'test-org-1195', 'America/New_York')
  returning id, slug
)
insert into fx_class select id, slug from c;
create or replace function pg_temp.cls() returns bigint language sql as $$ select id from fx_class $$;

-- Users: s1, s2 (in group), s3 (ungrouped), s4 (late enrollee), instr (instructor)
create temp table fx_u(name text primary key, role public.app_role, user_id uuid, priv uuid, pub uuid, gh text);
insert into fx_u values
  ('s1', 'student', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'gh-s1-' || left(gen_random_uuid()::text, 6)),
  ('s2', 'student', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'gh-s2-' || left(gen_random_uuid()::text, 6)),
  ('s3', 'student', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'gh-s3-' || left(gen_random_uuid()::text, 6)),
  ('s4', 'student', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'gh-s4-' || left(gen_random_uuid()::text, 6)),
  ('instr', 'instructor', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'gh-inst-' || left(gen_random_uuid()::text, 6));

insert into auth.users (id, email, aud, role)
select user_id, name || '-' || left(user_id::text, 8) || '@i1195.test', 'authenticated', 'authenticated' from fx_u;

insert into public.users (user_id, email, name, github_username)
select user_id, name || '-' || left(user_id::text, 8) || '@i1195.test', name, gh from fx_u
on conflict (user_id) do update set github_username = excluded.github_username;

insert into public.profiles (id, class_id, is_private_profile, name)
select priv, pg_temp.cls(), true, name from fx_u
union all
select pub, pg_temp.cls(), false, name || ' (public)' from fx_u;

-- Enroll s1, s2, s3, instr initially (s4 enrolls later as a late enrollee).
insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, github_org_confirmed)
select user_id, pg_temp.cls(), role, priv, pub, true from fx_u where name <> 's4';

create or replace function pg_temp.uid(n text) returns uuid language sql as $$ select user_id from fx_u where name = n $$;
create or replace function pg_temp.priv(n text) returns uuid language sql as $$ select priv from fx_u where name = n $$;

-- Helper to create an assignment (starts unreleased so we control release timing explicitly).
create or replace function pg_temp.mk_assignment(
  p_slug text,
  p_group public.assignment_group_mode,
  p_repo_mode public.assignment_repo_mode default 'template_only_staff',
  p_sub_mode public.submission_mode default 'push'
) returns bigint language sql as $$
  with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id)
  insert into public.assignments (
    class_id, title, slug, due_date, release_date,
    group_config, repo_mode, submission_mode, template_repo,
    protect_block_force_push,
    git_provider, self_review_setting_id
  )
  select
    pg_temp.cls(), p_slug, p_slug,
    now() + interval '7 days', now() + interval '1 day',
    p_group, p_repo_mode, p_sub_mode,
    case when p_repo_mode in ('none', 'no_submission') then null else 'test-org-1195/handout-' || p_slug end,
    case when p_repo_mode in ('none', 'no_submission') then false else true end,
    'github', s.id
  from s returning id
$$;

create temp table fx_a(name text primary key, id bigint);
insert into fx_a values
  ('grp_repo',     pg_temp.mk_assignment('grp-repo',     'groups',     'template_only_staff', 'push')),
  ('both_repo',    pg_temp.mk_assignment('both-repo',    'both',       'template_only_staff', 'push')),
  ('indiv_repo',   pg_temp.mk_assignment('indiv-repo',   'individual', 'template_only_staff', 'push')),
  ('copy_target',  pg_temp.mk_assignment('copy-target',  'groups',     'template_only_staff', 'push')),
  ('grp_nosub',    pg_temp.mk_assignment('grp-nosub',    'groups',     'no_submission',       'push')),
  ('both_nosub',   pg_temp.mk_assignment('both-nosub',   'both',       'no_submission',       'push')),
  ('grp_upload',   pg_temp.mk_assignment('grp-upload',   'groups',     'none',                'push')),
  ('both_upload',  pg_temp.mk_assignment('both-upload',  'both',       'none',                'push')),
  ('grp_pr',       pg_temp.mk_assignment('grp-pr',       'groups',     'template_with_student_forks', 'pr')),
  ('both_pr',      pg_temp.mk_assignment('both-pr',      'both',       'template_with_student_forks', 'pr'));

create or replace function pg_temp.a(n text) returns bigint language sql as $$ select id from fx_a where name = n $$;

-- Form one group (s1 + s2) on each group-capable assignment; leave s3 ungrouped everywhere.
create temp table fx_g(a_name text primary key, id bigint);
with g as (
  insert into public.assignment_groups (assignment_id, class_id, name)
  select id, pg_temp.cls(), 'TeamAlpha'
  from fx_a where name in ('grp_repo', 'both_repo', 'grp_nosub', 'both_nosub', 'grp_upload', 'grp_pr')
  returning id, assignment_id
)
insert into fx_g select a.name, g.id from g join fx_a a on a.id = g.assignment_id;
create or replace function pg_temp.g(n text) returns bigint language sql as $$ select id from fx_g where a_name = n $$;

insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
select g.id, a.id, pg_temp.cls(), u.priv, pg_temp.priv('instr')
from fx_g g
join fx_a a on a.name = g.a_name
cross join (select priv from fx_u where name in ('s1', 's2')) u;

-- ============================================================================
-- 1. create_all_repos_for_assignment_internal across groups / both / individual
-- ============================================================================
update public.assignments set release_date = now() - interval '1 hour'
 where id in (pg_temp.a('grp_repo'), pg_temp.a('both_repo'), pg_temp.a('indiv_repo'));

select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('grp_repo'), false);
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('both_repo'), false);
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('indiv_repo'), false);

select pg_temp.check(
  '1a groups-only creates ZERO individual repos for ungrouped students',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_repo') and profile_id is not null) = 0,
  'indiv_count=' || (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_repo') and profile_id is not null)
);
select pg_temp.check(
  '1b groups-only creates group repo for formed group',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_repo') and assignment_group_id = pg_temp.g('grp_repo')) = 1
);
select pg_temp.check(
  '1c both creates group repo for formed group AND individual repo for ungrouped s3 only',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('both_repo') and assignment_group_id = pg_temp.g('both_repo')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('both_repo') and profile_id = pg_temp.priv('s3')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('both_repo') and profile_id in (pg_temp.priv('s1'), pg_temp.priv('s2'))) = 0
);
select pg_temp.check(
  '1d individual creates individual repos for all 3 active students',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('indiv_repo') and profile_id is not null) = 3
);

-- ============================================================================
-- 2. sync_repos_after_assignment_group_change trigger (join + leave)
-- ============================================================================
-- s2 leaves TeamAlpha on both grp_repo and both_repo
delete from public.assignment_groups_members
 where assignment_id = pg_temp.a('grp_repo') and profile_id = pg_temp.priv('s2');
delete from public.assignment_groups_members
 where assignment_id = pg_temp.a('both_repo') and profile_id = pg_temp.priv('s2');

select pg_temp.check(
  '2a leaving a group on released groups-only creates ZERO individual repos',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_repo') and profile_id is not null) = 0
);
select pg_temp.check(
  '2b leaving a group on released both DOES create an individual repo for the student who left',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('both_repo') and profile_id = pg_temp.priv('s2')) = 1
);

-- ============================================================================
-- 3. copy_groups_from_assignment into a released groups-only assignment
-- ============================================================================
update public.assignments set release_date = now() - interval '1 hour' where id = pg_temp.a('copy_target');

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('instr')::text, 'role', 'authenticated')::text, true);
select public.copy_groups_from_assignment(pg_temp.cls(), pg_temp.a('grp_repo'), pg_temp.a('copy_target'));

select pg_temp.check(
  '3a copy_groups into released groups-only creates group repo for copied group and ZERO individual repos',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('copy_target') and assignment_group_id is not null) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('copy_target') and profile_id is not null) = 0
);

-- ============================================================================
-- 4. Late enrollee & re-enabled student (create_repos_for_student + triggers)
-- ============================================================================
-- Release no_submission assignments BEFORE enrolling s4 so enrollment trigger runs for s4 too
update public.assignments set release_date = now() - interval '1 hour'
 where id in (pg_temp.a('grp_nosub'), pg_temp.a('both_nosub'), pg_temp.a('grp_upload'), pg_temp.a('both_upload'), pg_temp.a('grp_pr'), pg_temp.a('both_pr'));

select set_config('request.jwt.claims', '', true);
insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, github_org_confirmed)
select user_id, pg_temp.cls(), role, priv, pub, true from fx_u where name = 's4';

select pg_temp.check(
  '4a late enrollee gets NO individual repo on released groups-only assignment',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_repo') and profile_id = pg_temp.priv('s4')) = 0
);
select pg_temp.check(
  '4b late enrollee DOES get individual repos on released both and individual assignments',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('both_repo') and profile_id = pg_temp.priv('s4')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('indiv_repo') and profile_id = pg_temp.priv('s4')) = 1
);

-- Disable and re-enable s3
update public.user_roles set disabled = true where private_profile_id = pg_temp.priv('s3');
update public.user_roles set disabled = false where private_profile_id = pg_temp.priv('s3');
select pg_temp.check(
  '4c re-enabled ungrouped student gets NO individual repo on released groups-only assignment',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_repo') and profile_id = pg_temp.priv('s3')) = 0
);

-- ============================================================================
-- 5. no_submission path (create_all_manual_submissions_for_assignment + enrollment trigger)
-- ============================================================================
select public.create_all_manual_submissions_for_assignment(pg_temp.cls(), pg_temp.a('grp_nosub'));
select public.create_all_manual_submissions_for_assignment(pg_temp.cls(), pg_temp.a('both_nosub'));

select pg_temp.check(
  '5a groups-only + no_submission creates group stub and ZERO individual stubs (including late enrollee s4)',
  (select count(*) from public.submissions where assignment_id = pg_temp.a('grp_nosub') and assignment_group_id = pg_temp.g('grp_nosub')) = 1
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('grp_nosub') and assignment_group_id is null) = 0
);
select pg_temp.check(
  '5b both + no_submission creates group stub AND individual stubs for ungrouped s3 and late enrollee s4',
  (select count(*) from public.submissions where assignment_id = pg_temp.a('both_nosub') and assignment_group_id = pg_temp.g('both_nosub')) = 1
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('both_nosub') and profile_id = pg_temp.priv('s3') and assignment_group_id is null) = 1
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('both_nosub') and profile_id = pg_temp.priv('s4') and assignment_group_id is null) = 1
);

-- ============================================================================
-- 6. create_no_repo_submission (student file upload)
-- ============================================================================
-- Ungrouped s3 tries to upload on groups-only assignment -> must fail with 42501
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('s3')::text, 'role', 'authenticated')::text, true);
do $$
declare
  v_errcode text;
begin
  perform public.create_no_repo_submission(pg_temp.a('grp_upload'), '[]'::jsonb);
  perform pg_temp.check('6a ungrouped student upload on groups-only is rejected with 42501', false, 'call succeeded');
exception when others then
  get stacked diagnostics v_errcode = returned_sqlstate;
  perform pg_temp.check('6a ungrouped student upload on groups-only is rejected with 42501', v_errcode = '42501', 'sqlstate=' || v_errcode || ' msg=' || sqlerrm);
end $$;

-- Ungrouped s3 uploads on 'both' assignment -> succeeds
select pg_temp.check(
  '6b ungrouped student upload on both succeeds',
  public.create_no_repo_submission(pg_temp.a('both_upload'), '[]'::jsonb) is not null
);

-- Grouped s1 uploads on groups-only assignment -> succeeds
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('s1')::text, 'role', 'authenticated')::text, true);
select pg_temp.check(
  '6c grouped student upload on groups-only succeeds',
  public.create_no_repo_submission(pg_temp.a('grp_upload'), '[]'::jsonb) is not null
);

-- ============================================================================
-- 7. ingest_pr_submission (PR mode)
-- ============================================================================
select set_config('request.jwt.claims', '', true);
do $$
declare
  v_errcode text;
begin
  perform public.ingest_pr_submission(
    p_assignment_id => pg_temp.a('grp_pr'),
    p_pr_repo => 'test-org-1195/upstream',
    p_pr_number => 1,
    p_base_sha => '1111111',
    p_head_sha => '2222222',
    p_pr_state => 'open',
    p_profile_id => pg_temp.priv('s3'),
    p_assignment_group_id => null,
    p_auto_confirm => true
  );
  perform pg_temp.check('7a ungrouped student PR on groups-only is rejected with 42501', false, 'call succeeded');
exception when others then
  get stacked diagnostics v_errcode = returned_sqlstate;
  perform pg_temp.check('7a ungrouped student PR on groups-only is rejected with 42501', v_errcode = '42501', 'sqlstate=' || v_errcode || ' msg=' || sqlerrm);
end $$;

select pg_temp.check(
  '7b group PR on groups-only succeeds',
  public.ingest_pr_submission(
    p_assignment_id => pg_temp.a('grp_pr'),
    p_pr_repo => 'test-org-1195/upstream',
    p_pr_number => 2,
    p_base_sha => '1111111',
    p_head_sha => '3333333',
    p_pr_state => 'open',
    p_profile_id => null,
    p_assignment_group_id => pg_temp.g('grp_pr'),
    p_auto_confirm => true
  ) is not null
);

select pg_temp.check(
  '7c staff test PR on groups-only succeeds',
  public.ingest_pr_submission(
    p_assignment_id => pg_temp.a('grp_pr'),
    p_pr_repo => 'test-org-1195/upstream',
    p_pr_number => 3,
    p_base_sha => '1111111',
    p_head_sha => '4444444',
    p_pr_state => 'open',
    p_profile_id => pg_temp.priv('instr'),
    p_assignment_group_id => null,
    p_auto_confirm => true
  ) is not null
);

select pg_temp.check(
  '7d ungrouped student PR on both succeeds',
  public.ingest_pr_submission(
    p_assignment_id => pg_temp.a('both_pr'),
    p_pr_repo => 'test-org-1195/upstream',
    p_pr_number => 4,
    p_base_sha => '1111111',
    p_head_sha => '5555555',
    p_pr_state => 'open',
    p_profile_id => pg_temp.priv('s3'),
    p_assignment_group_id => null,
    p_auto_confirm => true
  ) is not null
);

-- ============================================================================
-- 8. Student dashboard RPC for ungrouped student with no repo
-- ============================================================================
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('s3')::text, 'role', 'authenticated')::text, true);
select pg_temp.check(
  '8a get_assignments_for_student_dashboard returns 1 clean row with NULL repo for ungrouped student on groups-only',
  (select count(*) from public.get_assignments_for_student_dashboard(pg_temp.cls(), pg_temp.priv('s3'))
    where id = pg_temp.a('grp_repo') and repository_id is null and repository is null) = 1
);

select case when ok then 'PASS' else 'FAIL' end as result, name, coalesce(detail, '') as detail
  from t_result order by name;
select count(*) filter (where not ok) as failures, count(*) as checks from t_result;
do $$ begin if exists (select 1 from t_result where not ok) then raise exception 'groups_only_no_individual_repos checks failed'; end if; end $$;

rollback;
