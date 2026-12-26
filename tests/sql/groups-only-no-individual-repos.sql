-- Disposable-database checks for supabase/migrations/20261224170000_groups_only_no_individual_repos.sql
-- (#1195): no individual repositories or manual stubs on groups-only assignments, and no individual
-- submissions there.
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/groups-only-no-individual-repos.sql
-- CI runs it in the "Run groups-only repository SQL tests" step of .github/workflows/deploy.yml.
-- Everything runs in one transaction that is rolled back. Prints a PASS/FAIL line per check, then
-- "groups-only-no-individual-repos: all checks passed"; any failed check raises at the end.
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
--   9. _deadline_regrade_enumerate (#815's late-commit regrade):
--      - 'groups': an ungrouped student's leftover personal repo is NOT a candidate; the group repo is
--      - 'both': the same personal repo IS a candidate
--  10. create_all_repos_for_assignment_internal keeps #1538's source guards (20261224150000) under the #1195 gating:
--      - no handout: warns and returns (no exception, no repositories), even with a group formed
--      - fork_from_prior_assignment: a source repo whose creation failed is not forked, individual or group
--  11. Group loops are not gated on group_config: an assignment switched from groups to individual after its
--      groups formed still gives the group a repository (and, for no_submission, a stub)
--  12. check_assignment_for_repo_creation (20261226100000, #1537 review L6): switching a released groups-only
--      assignment to 'both' creates the ungrouped students' personal repositories, as release would have
--  13. tg_create_manual_submissions_on_release (20261226100000, #1543 review L4): the same switch on a released
--      no_submission assignment creates the ungrouped students' manual stubs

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
  p_sub_mode public.submission_mode default 'push',
  -- fork_from_prior_assignment only: the assignment whose repositories are forked.
  p_source bigint default null
) returns bigint language sql as $$
  with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id)
  insert into public.assignments (
    class_id, title, slug, due_date, release_date,
    group_config, repo_mode, submission_mode, template_repo, source_assignment_id,
    protect_block_force_push,
    git_provider, self_review_setting_id
  )
  select
    pg_temp.cls(), p_slug, p_slug,
    now() + interval '7 days', now() + interval '1 day',
    p_group, p_repo_mode, p_sub_mode,
    case when p_repo_mode in ('none', 'no_submission', 'fork_from_prior_assignment') then null
         else 'test-org-1195/handout-' || p_slug end,
    p_source,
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

-- ============================================================================
-- 9. _deadline_regrade_enumerate (#815): late-commit candidates on groups vs both
-- ============================================================================
-- Each assignment has TeamAlpha (s1 + s2) with its group repository, and a personal repository
-- for ungrouped s3 left from before #1195 (inserted directly: release no longer creates it on
-- 'groups'). Both repositories have a push inside the window a class-wide extension opens, from
-- one day before the due date to the due date. The assignments stay unreleased so that no trigger
-- creates repositories; the enumeration does not look at the release date.
select set_config('request.jwt.claims', '', true);
insert into fx_a values
  ('grp_regrade',  pg_temp.mk_assignment('grp-regrade',  'groups', 'template_only_staff', 'push')),
  ('both_regrade', pg_temp.mk_assignment('both-regrade', 'both',   'template_only_staff', 'push'));

-- Groups by (assignment, name), for the assignments below that have more than one.
create or replace function pg_temp.gn(p_a text, p_name text) returns bigint language sql as $$
  select ag.id from public.assignment_groups ag where ag.assignment_id = pg_temp.a(p_a) and ag.name = p_name
$$;
create or replace function pg_temp.mk_group(p_a text, p_name text, p_members text[]) returns bigint language plpgsql as $$
declare v_id bigint;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.a(p_a), pg_temp.cls(), p_name) returning id into v_id;
  insert into public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  select v_id, pg_temp.a(p_a), pg_temp.cls(), pg_temp.priv(m), pg_temp.priv('instr') from unnest(p_members) m;
  return v_id;
end $$;
create or replace function pg_temp.mk_repo(
  p_a text, p_name text, p_profile uuid, p_group bigint,
  p_ready boolean default true, p_error text default null
) returns bigint language sql as $$
  insert into public.repositories (class_id, assignment_id, profile_id, assignment_group_id, repository,
                                   is_github_ready, creation_error)
  values (pg_temp.cls(), pg_temp.a(p_a), p_profile, p_group, 'test-org-1195/' || p_name, p_ready, p_error)
  returning id
$$;
create or replace function pg_temp.late_push(p_a text, p_repo bigint, p_sha text) returns void language sql as $$
  insert into public.repository_check_runs (class_id, repository_id, sha, commit_message, created_at, status)
  select pg_temp.cls(), p_repo, p_sha, 'late work', a.due_date - interval '2 hours',
         jsonb_build_object('created_by', 'github push by student', 'commit_date', a.due_date - interval '2 hours')
    from public.assignments a where a.id = pg_temp.a(p_a)
$$;

create temp table fx_r(name text primary key, id bigint);
select pg_temp.mk_group('grp_regrade', 'TeamAlpha', array['s1', 's2']);
select pg_temp.mk_group('both_regrade', 'TeamAlpha', array['s1', 's2']);
insert into fx_r values
  ('grp_regrade_group', pg_temp.mk_repo('grp_regrade', 'grp-regrade-group-TeamAlpha', null, pg_temp.gn('grp_regrade', 'TeamAlpha'))),
  ('grp_regrade_s3',    pg_temp.mk_repo('grp_regrade', 'grp-regrade-s3', pg_temp.priv('s3'), null)),
  ('both_regrade_group', pg_temp.mk_repo('both_regrade', 'both-regrade-group-TeamAlpha', null, pg_temp.gn('both_regrade', 'TeamAlpha'))),
  ('both_regrade_s3',   pg_temp.mk_repo('both_regrade', 'both-regrade-s3', pg_temp.priv('s3'), null));
create or replace function pg_temp.r(n text) returns bigint language sql as $$ select id from fx_r where name = n $$;

select pg_temp.late_push('grp_regrade', pg_temp.r('grp_regrade_group'), 'grp-group-late');
select pg_temp.late_push('grp_regrade', pg_temp.r('grp_regrade_s3'), 'grp-s3-late');
select pg_temp.late_push('both_regrade', pg_temp.r('both_regrade_group'), 'both-group-late');
select pg_temp.late_push('both_regrade', pg_temp.r('both_regrade_s3'), 'both-s3-late');

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('instr')::text, 'role', 'authenticated')::text, true);
create temp table fx_batch(a_name text primary key, id bigint);
-- The class-wide due date moved one day later: the same call enumerate_deadline_regrade_candidates makes.
insert into fx_batch
select f.name, public._deadline_regrade_enumerate(a.id, a.class_id, a.due_date - interval '1 day', null, '{}'::bigint[])
  from fx_a f join public.assignments a on a.id = f.id
 where f.name in ('grp_regrade', 'both_regrade');
create or replace function pg_temp.is_candidate(p_a text, p_repo text) returns boolean language sql as $$
  select exists (select 1 from public.deadline_regrade_candidates c
                  where c.batch_id = (select id from fx_batch where a_name = p_a) and c.repository_id = pg_temp.r(p_repo))
$$;

select pg_temp.check(
  '9a groups-only regrade lists the group repo but NOT an ungrouped student''s leftover personal repo',
  pg_temp.is_candidate('grp_regrade', 'grp_regrade_group') and not pg_temp.is_candidate('grp_regrade', 'grp_regrade_s3'),
  'group=' || pg_temp.is_candidate('grp_regrade', 'grp_regrade_group') || ' s3=' || pg_temp.is_candidate('grp_regrade', 'grp_regrade_s3')
);
select pg_temp.check(
  '9b both regrade lists the group repo AND the ungrouped student''s personal repo',
  pg_temp.is_candidate('both_regrade', 'both_regrade_group') and pg_temp.is_candidate('both_regrade', 'both_regrade_s3'),
  'group=' || pg_temp.is_candidate('both_regrade', 'both_regrade_group') || ' s3=' || pg_temp.is_candidate('both_regrade', 'both_regrade_s3')
);

-- ============================================================================
-- 10. create_all_repos_for_assignment_internal keeps #1538's source guards
-- ============================================================================
-- 10a. No handout on a groups-only assignment with a group formed: #1538 warns and returns
-- instead of raising (the raise used to undo group changes and stop the release cron). Unreleased,
-- so assignments_require_repo_source allows clearing the handout.
select set_config('request.jwt.claims', '', true);
insert into fx_a values ('grp_nosrc', pg_temp.mk_assignment('grp-nosrc', 'groups', 'template_only_staff', 'push'));
update public.assignments set template_repo = null where id = pg_temp.a('grp_nosrc');
select pg_temp.mk_group('grp_nosrc', 'TeamAlpha', array['s1', 's2']);
do $$
begin
  perform public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('grp_nosrc'), false);
  perform pg_temp.check(
    '10a no handout: create_all_repos warns and returns, creating no repositories',
    (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_nosrc')) = 0,
    'repos=' || (select count(*) from public.repositories where assignment_id = pg_temp.a('grp_nosrc'))
  );
exception when others then
  perform pg_temp.check('10a no handout: create_all_repos warns and returns, creating no repositories', false,
    'raised ' || sqlstate || ': ' || sqlerrm);
end $$;

-- 10b. fork_from_prior_assignment, individual: s1's source repository failed to create, s3's is
-- ready. Only s3 is forked; s2 and s4 have no source at all.
insert into fx_a values ('fork_src', pg_temp.mk_assignment('fork-src', 'individual', 'template_only_staff', 'push'));
insert into fx_a values
  ('fork_ind', pg_temp.mk_assignment('fork-ind', 'individual', 'fork_from_prior_assignment', 'push', pg_temp.a('fork_src')));
select pg_temp.mk_repo('fork_src', 'fork-src-s1', pg_temp.priv('s1'), null, false, 'creation failed');
select pg_temp.mk_repo('fork_src', 'fork-src-s3', pg_temp.priv('s3'), null);
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork_ind'), false);
select pg_temp.check(
  '10b individual fork: a ready source repo is forked, one whose creation failed is not',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('fork_ind') and profile_id = pg_temp.priv('s3')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('fork_ind') and profile_id <> pg_temp.priv('s3')) = 0,
  'repos=' || (select string_agg(repository, ',') from public.repositories where assignment_id = pg_temp.a('fork_ind'))
);

-- 10c. fork_from_prior_assignment, groups-only: the source's TeamAlpha repository failed to
-- create, TeamBeta's is ready. Only TeamBeta is forked, and no one gets a personal repository.
insert into fx_a values ('fork_src_grp', pg_temp.mk_assignment('fork-src-grp', 'groups', 'template_only_staff', 'push'));
insert into fx_a values
  ('fork_grp', pg_temp.mk_assignment('fork-grp', 'groups', 'fork_from_prior_assignment', 'push', pg_temp.a('fork_src_grp')));
insert into public.assignment_groups (assignment_id, class_id, name)
values (pg_temp.a('fork_src_grp'), pg_temp.cls(), 'TeamAlpha'), (pg_temp.a('fork_src_grp'), pg_temp.cls(), 'TeamBeta');
select pg_temp.mk_repo('fork_src_grp', 'fork-src-grp-TeamAlpha', null, pg_temp.gn('fork_src_grp', 'TeamAlpha'), false, 'creation failed');
select pg_temp.mk_repo('fork_src_grp', 'fork-src-grp-TeamBeta', null, pg_temp.gn('fork_src_grp', 'TeamBeta'));
select pg_temp.mk_group('fork_grp', 'TeamAlpha', array['s1', 's2']);
select pg_temp.mk_group('fork_grp', 'TeamBeta', array['s3']);
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('fork_grp'), false);
select pg_temp.check(
  '10c group fork: a ready source group repo is forked, one whose creation failed is not, and no personal repos',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('fork_grp') and assignment_group_id = pg_temp.gn('fork_grp', 'TeamBeta')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('fork_grp') and assignment_group_id = pg_temp.gn('fork_grp', 'TeamAlpha')) = 0
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('fork_grp') and profile_id is not null) = 0,
  'repos=' || (select string_agg(repository, ',') from public.repositories where assignment_id = pg_temp.a('fork_grp'))
);

-- ============================================================================
-- 11. Group loops are not gated on group_config
-- ============================================================================
-- Groups formed while the assignment was 'groups', then staff switched it to 'individual' before
-- any submission. The individual loops skip group members, so the group loops must still run.
insert into fx_a values
  ('switch_repo',  pg_temp.mk_assignment('switch-repo',  'groups', 'template_only_staff', 'push')),
  ('switch_nosub', pg_temp.mk_assignment('switch-nosub', 'groups', 'no_submission', 'push'));
select pg_temp.mk_group('switch_repo', 'TeamAlpha', array['s1', 's2']);
select pg_temp.mk_group('switch_nosub', 'TeamAlpha', array['s1', 's2']);
update public.assignments set group_config = 'individual' where id in (pg_temp.a('switch_repo'), pg_temp.a('switch_nosub'));
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('switch_repo'), false);
select public.create_all_manual_submissions_for_assignment(pg_temp.cls(), pg_temp.a('switch_nosub'));
select pg_temp.check(
  '11a groups switched to individual: the group still gets its repo, ungrouped s3 and s4 get personal repos',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_repo') and assignment_group_id = pg_temp.gn('switch_repo', 'TeamAlpha')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_repo') and profile_id in (pg_temp.priv('s3'), pg_temp.priv('s4'))) = 2
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_repo') and profile_id in (pg_temp.priv('s1'), pg_temp.priv('s2'))) = 0,
  'repos=' || (select string_agg(repository, ',') from public.repositories where assignment_id = pg_temp.a('switch_repo'))
);
select pg_temp.check(
  '11b no_submission switched to individual: the group still gets its stub, ungrouped s3 and s4 get personal stubs',
  (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_nosub') and assignment_group_id = pg_temp.gn('switch_nosub', 'TeamAlpha')) = 1
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_nosub') and assignment_group_id is null
         and profile_id in (pg_temp.priv('s3'), pg_temp.priv('s4'))) = 2
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_nosub') and assignment_group_id is null
         and profile_id in (pg_temp.priv('s1'), pg_temp.priv('s2'))) = 0
);

-- ============================================================================
-- 12. Switching a released assignment away from groups-only
-- ============================================================================
-- Release creates the group's repository only. Switching to 'both' afterwards (there are no
-- submissions yet) runs repo creation again, and ungrouped s3 and s4 get their personal repositories.
select set_config('request.jwt.claims', '', true);
insert into fx_a values ('switch_rel', pg_temp.mk_assignment('switch-rel', 'groups', 'template_only_staff', 'push'));
select pg_temp.mk_group('switch_rel', 'TeamAlpha', array['s1', 's2']);
update public.assignments set release_date = now() - interval '1 hour' where id = pg_temp.a('switch_rel');
-- As in section 1; the release trigger has already run it, and existing repositories are skipped.
select public.create_all_repos_for_assignment_internal(pg_temp.cls(), pg_temp.a('switch_rel'), false);
select pg_temp.check(
  '12a fixture: releasing the groups-only assignment creates the group repo and no personal repos',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_rel') and assignment_group_id = pg_temp.gn('switch_rel', 'TeamAlpha')) = 1
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_rel') and profile_id is not null) = 0,
  'repos=' || coalesce((select string_agg(repository, ',') from public.repositories where assignment_id = pg_temp.a('switch_rel')), '')
);
update public.assignments set group_config = 'both' where id = pg_temp.a('switch_rel');
select pg_temp.check(
  '12b switching it to both creates personal repos for ungrouped s3 and s4, none for group members, and no second group repo',
  (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_rel') and profile_id in (pg_temp.priv('s3'), pg_temp.priv('s4'))) = 2
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_rel') and profile_id in (pg_temp.priv('s1'), pg_temp.priv('s2'))) = 0
  and (select count(*) from public.repositories where assignment_id = pg_temp.a('switch_rel') and assignment_group_id = pg_temp.gn('switch_rel', 'TeamAlpha')) = 1,
  'repos=' || coalesce((select string_agg(repository, ',') from public.repositories where assignment_id = pg_temp.a('switch_rel')), '')
);

-- ============================================================================
-- 13. Switching a released no_submission assignment away from groups-only
-- ============================================================================
-- Release gives the group its stub only. Switching to 'both' afterwards gives ungrouped s3 and s4
-- theirs, as release would have, and no second stub to the group or its members.
insert into fx_a values ('switch_rel_nosub', pg_temp.mk_assignment('switch-rel-nosub', 'groups', 'no_submission', 'push'));
select pg_temp.mk_group('switch_rel_nosub', 'TeamAlpha', array['s1', 's2']);
update public.assignments set release_date = now() - interval '1 hour' where id = pg_temp.a('switch_rel_nosub');
select pg_temp.check(
  '13a fixture: releasing the groups-only no_submission assignment gives the group a stub and no one else',
  (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_rel_nosub') and assignment_group_id = pg_temp.gn('switch_rel_nosub', 'TeamAlpha')) = 1
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_rel_nosub') and assignment_group_id is null) = 0
);
update public.assignments set group_config = 'both' where id = pg_temp.a('switch_rel_nosub');
select pg_temp.check(
  '13b switching it to both gives ungrouped s3 and s4 stubs, none to group members, and no second group stub',
  (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_rel_nosub') and assignment_group_id is null
         and profile_id in (pg_temp.priv('s3'), pg_temp.priv('s4'))) = 2
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_rel_nosub') and assignment_group_id is null
         and profile_id in (pg_temp.priv('s1'), pg_temp.priv('s2'))) = 0
  and (select count(*) from public.submissions where assignment_id = pg_temp.a('switch_rel_nosub') and assignment_group_id = pg_temp.gn('switch_rel_nosub', 'TeamAlpha')) = 1,
  'stubs=' || coalesce((select string_agg(coalesce(profile_id::text, 'group ' || assignment_group_id), ',') from public.submissions where assignment_id = pg_temp.a('switch_rel_nosub')), '')
);

\o
select case when ok then 'PASS' else 'FAIL' end as result, name, coalesce(detail, '') as detail
  from t_result order by seq;
\o /dev/null
do $$
begin
  if exists (select 1 from t_result where not ok) then
    raise exception 'groups-only-no-individual-repos: % of % checks failed',
      (select count(*) from t_result where not ok), (select count(*) from t_result);
  end if;
end $$;
\o
\echo groups-only-no-individual-repos: all checks passed
rollback;
