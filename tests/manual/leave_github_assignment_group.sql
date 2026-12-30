-- Proof harness for leave_github_assignment_group (D2): 20261229130000_leave_github_assignment_group.sql, and
-- 20261231130000_assignment_group_archival_and_lineage.sql, which also archives the groups that are kept below.
--
-- Makes its own fixtures and ends in ROLLBACK. Run against a migrated local Supabase DB:
--
--   psql postgresql://postgres:postgres@127.0.0.1:54322/postgres -v ON_ERROR_STOP=1 -f tests/manual/leave_github_assignment_group.sql
--
-- Scenarios:
--   1. Last member leaves a group with no submissions: invitations, join requests, repository row,
--      and group row are deleted; archive_repo_and_lock is enqueued on async_calls; no permission sync.
--   2. Last member leaves a group with a submission referencing assignment_group_id: group, repo row,
--      invitations, and submission are kept; sync_repo_permissions is enqueued with '{}'; no archive.
--   3. Last member leaves a group with a submission referencing only repository_id: group and repo row
--      are kept; sync_repo_permissions is enqueued with '{}'; no archive.
--   4. Non-last member leaves a 2-member group: only that membership is deleted; group and repo row
--      are kept; sync_repo_permissions is enqueued with the remaining confirmed student's username; no archive.
--   5. Last member leaves a group whose only history is a due date exception: group and repo row are kept;
--      sync_repo_permissions is enqueued with '{}'; no archive.
--   5b. An empty group without history that an unknown table refers to (NO ACTION) can't be deleted. What was done
--      to delete it is rolled back (the repo row is still there, no archive is left on the queue), and the
--      group is archived with sync_repo_permissions '{}'.
--   6. Missing membership id returns false; Forgejo assignment membership returns false without deleting.
\set ON_ERROR_STOP on
\timing off
begin;

create temp table t_result(name text, ok boolean, detail text);
create or replace function pg_temp.check(p_name text, p_ok boolean, p_detail text default null) returns void
language sql as $$ insert into t_result values (p_name, coalesce(p_ok, false), p_detail) $$;

create temp table fx_run(s text);
insert into fx_run values (left(replace(gen_random_uuid()::text, '-', ''), 8));

create temp table fx_class(id bigint);
with c as (
  insert into public.classes (name, slug, github_org, forgejo_org, features)
  values ('d2-test', 'd2-' || (select s from fx_run), 'd2-gh-org', 'd2-fj-org',
          '[{"name": "cloud-workspaces", "enabled": true}]')
  returning id
)
insert into fx_class select id from c;
create or replace function pg_temp.cls() returns bigint language sql as $$ select id from fx_class $$;

-- Two student users + profiles + confirmed student roles
create temp table fx_students(tag text, user_id uuid, profile_id uuid, gh text);
do $$
declare
  v_tag text;
  v_uid uuid;
  v_pid uuid;
  v_gh text;
begin
  for v_tag, v_gh in values ('alice', 'gh-alice-' || (select s from fx_run)),
                            ('bob',   'gh-bob-'   || (select s from fx_run))
  loop
    v_uid := gen_random_uuid();
    insert into auth.users (id, email, aud, role, encrypted_password, created_at, updated_at)
    values (v_uid, v_tag || '-' || (select s from fx_run) || '@example.edu', 'authenticated', 'authenticated', '', now(), now());

    insert into public.users (user_id, email, github_username)
    values (v_uid, v_tag || '-' || (select s from fx_run) || '@example.edu', v_gh)
    on conflict (user_id) do update set github_username = excluded.github_username;

    insert into public.profiles (name, class_id, is_private_profile)
    values (v_tag, pg_temp.cls(), true)
    returning id into v_pid;

    insert into public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, github_org_confirmed, disabled)
    values (v_uid, pg_temp.cls(), 'student', v_pid, v_pid, true, false);

    insert into fx_students values (v_tag, v_uid, v_pid, v_gh);
  end loop;
end $$;

create or replace function pg_temp.pid(p_tag text) returns uuid language sql as $$
  select profile_id from fx_students where tag = p_tag
$$;
create or replace function pg_temp.gh(p_tag text) returns text language sql as $$
  select gh from fx_students where tag = p_tag
$$;

-- One GitHub assignment and one Forgejo assignment
create temp table fx_asgn(provider text, id bigint);
with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id),
a as (
  insert into public.assignments (class_id, title, slug, due_date, release_date, group_config, repo_mode,
                                  template_repo, git_provider, self_review_setting_id)
  select pg_temp.cls(), 'hw-gh', 'hw-gh', now() + interval '7 days', now() - interval '1 hour', 'groups',
         'template_only_staff', 'd2-gh-org/handout-' || (select s from fx_run), 'github', s.id
  from s
  returning id
)
insert into fx_asgn select 'github', id from a;

with s as (insert into public.assignment_self_review_settings (class_id) values (pg_temp.cls()) returning id),
a as (
  insert into public.assignments (class_id, title, slug, due_date, release_date, group_config, repo_mode,
                                  template_repo, git_provider, self_review_setting_id)
  select pg_temp.cls(), 'hw-fj', 'hw-fj', now() + interval '7 days', now() - interval '1 hour', 'groups',
         'template_only_staff', 'd2-fj-org/handout-' || (select s from fx_run), 'forgejo', s.id
  from s
  returning id
)
insert into fx_asgn select 'forgejo', id from a;

create or replace function pg_temp.asgn(p_provider text) returns bigint language sql as $$
  select id from fx_asgn where provider = p_provider
$$;

-- Helper: count queued messages on async_calls for this class + debug_id + method
create or replace function pg_temp.queued_msgs(p_method text, p_debug_id text) returns bigint language sql as $$
  select count(*) from pgmq.q_async_calls
  where (message->>'class_id')::bigint = pg_temp.cls()
    and message->>'method' = p_method
    and message->>'debug_id' = p_debug_id
$$;

create or replace function pg_temp.latest_sync_users(p_debug_id text) returns jsonb language sql as $$
  select message->'args'->'githubUsernames'
  from pgmq.q_async_calls
  where (message->>'class_id')::bigint = pg_temp.cls()
    and message->>'method' = 'sync_repo_permissions'
    and message->>'debug_id' = p_debug_id
  order by msg_id desc
  limit 1
$$;

-- ── Scenario 1: last member leaves with no submissions ────────────────────────
do $$
declare
  v_gid bigint;
  v_rid bigint;
  v_mid bigint;
  v_ok boolean;
  v_dbg text;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('github'), pg_temp.cls(), 'g-empty-' || (select s from fx_run))
  returning id into v_gid;
  v_dbg := 'assignment-group-leave-' || v_gid::text;

  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, git_provider, is_github_ready)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, 'd2-gh-org/g-empty-' || (select s from fx_run), 'github', true)
  returning id into v_rid;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid;

  insert into public.assignment_group_invitations (assignment_group_id, class_id, inviter, invitee)
  values (v_gid, pg_temp.cls(), pg_temp.pid('alice'), pg_temp.pid('bob'));

  insert into public.assignment_group_join_request (assignment_group_id, assignment_id, class_id, profile_id, status)
  values (v_gid, pg_temp.asgn('github'), pg_temp.cls(), pg_temp.pid('bob'), 'pending');

  v_ok := public.leave_github_assignment_group(v_mid);

  perform pg_temp.check('s1_returns_true', v_ok is true);
  perform pg_temp.check('s1_group_deleted', not exists (select 1 from public.assignment_groups where id = v_gid));
  perform pg_temp.check('s1_repo_deleted', not exists (select 1 from public.repositories where id = v_rid));
  perform pg_temp.check('s1_invitations_deleted', not exists (select 1 from public.assignment_group_invitations where assignment_group_id = v_gid));
  perform pg_temp.check('s1_join_requests_deleted', not exists (select 1 from public.assignment_group_join_request where assignment_group_id = v_gid));
  perform pg_temp.check('s1_archive_enqueued', pg_temp.queued_msgs('archive_repo_and_lock', v_dbg) = 1);
  perform pg_temp.check('s1_no_sync_enqueued', pg_temp.queued_msgs('sync_repo_permissions', v_dbg) = 0);
end $$;

-- ── Scenario 2: last member leaves with submission on assignment_group_id ─────
do $$
declare
  v_gid bigint;
  v_rid bigint;
  v_mid bigint;
  v_ok boolean;
  v_dbg text;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('github'), pg_temp.cls(), 'g-sub-grp-' || (select s from fx_run))
  returning id into v_gid;
  v_dbg := 'assignment-group-leave-' || v_gid::text;

  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, git_provider, is_github_ready)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, 'd2-gh-org/g-sub-grp-' || (select s from fx_run), 'github', true)
  returning id into v_rid;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid;

  insert into public.submissions (assignment_id, class_id, assignment_group_id, repository_id, sha, repository, run_number, run_attempt)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, v_rid, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          'd2-gh-org/g-sub-grp-' || (select s from fx_run), 1, 1);

  v_ok := public.leave_github_assignment_group(v_mid);

  perform pg_temp.check('s2_returns_true', v_ok is true);
  perform pg_temp.check('s2_member_deleted', not exists (select 1 from public.assignment_groups_members where id = v_mid));
  perform pg_temp.check('s2_group_kept', exists (select 1 from public.assignment_groups where id = v_gid));
  perform pg_temp.check('s2_repo_kept', exists (select 1 from public.repositories where id = v_rid));
  perform pg_temp.check('s2_no_archive', pg_temp.queued_msgs('archive_repo_and_lock', v_dbg) = 0);
  perform pg_temp.check('s2_sync_enqueued', pg_temp.queued_msgs('sync_repo_permissions', v_dbg) = 1);
  perform pg_temp.check('s2_sync_empty_list', pg_temp.latest_sync_users(v_dbg) = '[]'::jsonb);
end $$;

-- ── Scenario 3: last member leaves with submission on repository_id only ──────
do $$
declare
  v_gid bigint;
  v_rid bigint;
  v_mid bigint;
  v_ok boolean;
  v_dbg text;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('github'), pg_temp.cls(), 'g-sub-repo-' || (select s from fx_run))
  returning id into v_gid;
  v_dbg := 'assignment-group-leave-' || v_gid::text;

  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, git_provider, is_github_ready)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, 'd2-gh-org/g-sub-repo-' || (select s from fx_run), 'github', true)
  returning id into v_rid;

  -- From before alice joined: a member's individual submission is refused.
  insert into public.submissions (assignment_id, class_id, profile_id, repository_id, sha, repository, run_number, run_attempt)
  values (pg_temp.asgn('github'), pg_temp.cls(), pg_temp.pid('alice'), v_rid, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          'd2-gh-org/g-sub-repo-' || (select s from fx_run), 1, 1);

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid;

  v_ok := public.leave_github_assignment_group(v_mid);

  perform pg_temp.check('s3_returns_true', v_ok is true);
  perform pg_temp.check('s3_group_kept', exists (select 1 from public.assignment_groups where id = v_gid));
  perform pg_temp.check('s3_repo_kept', exists (select 1 from public.repositories where id = v_rid));
  perform pg_temp.check('s3_no_archive', pg_temp.queued_msgs('archive_repo_and_lock', v_dbg) = 0);
  perform pg_temp.check('s3_sync_empty_list', pg_temp.latest_sync_users(v_dbg) = '[]'::jsonb);
end $$;

-- ── Scenario 4: non-last member leaves ────────────────────────────────────────
do $$
declare
  v_gid bigint;
  v_rid bigint;
  v_mid_alice bigint;
  v_mid_bob bigint;
  v_ok boolean;
  v_dbg text;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('github'), pg_temp.cls(), 'g-two-' || (select s from fx_run))
  returning id into v_gid;
  v_dbg := 'assignment-group-leave-' || v_gid::text;

  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, git_provider, is_github_ready)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, 'd2-gh-org/g-two-' || (select s from fx_run), 'github', true)
  returning id into v_rid;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid_alice;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('bob'), pg_temp.pid('alice'))
  returning id into v_mid_bob;

  v_ok := public.leave_github_assignment_group(v_mid_alice);

  perform pg_temp.check('s4_returns_true', v_ok is true);
  perform pg_temp.check('s4_alice_removed', not exists (select 1 from public.assignment_groups_members where id = v_mid_alice));
  perform pg_temp.check('s4_bob_kept', exists (select 1 from public.assignment_groups_members where id = v_mid_bob));
  perform pg_temp.check('s4_group_kept', exists (select 1 from public.assignment_groups where id = v_gid));
  perform pg_temp.check('s4_repo_kept', exists (select 1 from public.repositories where id = v_rid));
  perform pg_temp.check('s4_no_archive', pg_temp.queued_msgs('archive_repo_and_lock', v_dbg) = 0);
  perform pg_temp.check('s4_sync_enqueued', pg_temp.queued_msgs('sync_repo_permissions', v_dbg) = 1);
  perform pg_temp.check('s4_sync_has_bob', pg_temp.latest_sync_users(v_dbg) = jsonb_build_array(pg_temp.gh('bob')));
end $$;

-- ── Scenario 5: last member leaves a group that has only a due date exception ──
do $$
declare
  v_gid bigint;
  v_rid bigint;
  v_mid bigint;
  v_ok boolean;
  v_dbg text;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('github'), pg_temp.cls(), 'g-fk-' || (select s from fx_run))
  returning id into v_gid;
  v_dbg := 'assignment-group-leave-' || v_gid::text;

  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, git_provider, is_github_ready)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, 'd2-gh-org/g-fk-' || (select s from fx_run), 'github', true)
  returning id into v_rid;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid;

  insert into public.assignment_due_date_exceptions (assignment_id, class_id, assignment_group_id, creator_id, hours, tokens_consumed)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), 24, 0);

  v_ok := public.leave_github_assignment_group(v_mid);

  perform pg_temp.check('s5_returns_true', v_ok is true);
  perform pg_temp.check('s5_group_kept', exists (select 1 from public.assignment_groups where id = v_gid));
  perform pg_temp.check('s5_repo_kept', exists (select 1 from public.repositories where id = v_rid));
  perform pg_temp.check('s5_no_archive', pg_temp.queued_msgs('archive_repo_and_lock', v_dbg) = 0);
  perform pg_temp.check('s5_sync_empty_list', pg_temp.latest_sync_users(v_dbg) = '[]'::jsonb);
end $$;

-- ── Scenario 5b: a reference the function doesn't know rolls the deletion back ─
-- Not a temporary table: those can't refer to a permanent one. The rollback at the end removes it.
create table public._test_unexpected_group_fk (
  assignment_group_id bigint references public.assignment_groups(id) on delete no action
);
do $$
declare
  v_gid bigint;
  v_rid bigint;
  v_mid bigint;
  v_ok boolean;
  v_dbg text;
begin
  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('github'), pg_temp.cls(), 'g-fk-unknown-' || (select s from fx_run))
  returning id into v_gid;
  v_dbg := 'assignment-group-leave-' || v_gid::text;

  insert into public.repositories (assignment_id, class_id, assignment_group_id, repository, git_provider, is_github_ready)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, 'd2-gh-org/g-fk-unknown-' || (select s from fx_run), 'github', true)
  returning id into v_rid;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('github'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid;

  insert into public._test_unexpected_group_fk values (v_gid);

  v_ok := public.leave_github_assignment_group(v_mid);

  perform pg_temp.check('s5b_returns_true', v_ok is true);
  perform pg_temp.check('s5b_member_deleted', not exists (select 1 from public.assignment_groups_members where id = v_mid));
  perform pg_temp.check('s5b_group_archived', exists (
    select 1 from public.assignment_groups where id = v_gid and archived_at is not null and archived_reason = 'empty'));
  perform pg_temp.check('s5b_repo_delete_rolled_back', exists (
    select 1 from public.repositories where id = v_rid and assignment_group_id = v_gid));
  perform pg_temp.check('s5b_archive_rolled_back', pg_temp.queued_msgs('archive_repo_and_lock', v_dbg) = 0);
  perform pg_temp.check('s5b_sync_enqueued', pg_temp.queued_msgs('sync_repo_permissions', v_dbg) = 1);
  perform pg_temp.check('s5b_sync_empty_list', pg_temp.latest_sync_users(v_dbg) = '[]'::jsonb);

  -- Without the reference the same group would have been deleted, so it was the reference that kept it.
  delete from public._test_unexpected_group_fk;
  perform pg_temp.check('s5b_no_history', not exists (select 1 from public.submissions where assignment_group_id = v_gid or repository_id = v_rid)
    and not exists (select 1 from public.assignment_due_date_exceptions where assignment_group_id = v_gid)
    and not exists (select 1 from public.assignment_group_transitions where source_group_ids @> array[v_gid] or target_group_ids @> array[v_gid]));
end $$;

-- ── Scenario 6: missing membership and Forgejo assignment return false ────────
do $$
declare
  v_gid bigint;
  v_mid bigint;
begin
  perform pg_temp.check('s6_missing_returns_false', public.leave_github_assignment_group(-1) is false);

  insert into public.assignment_groups (assignment_id, class_id, name)
  values (pg_temp.asgn('forgejo'), pg_temp.cls(), 'g-fj-' || (select s from fx_run))
  returning id into v_gid;

  insert into public.assignment_groups_members (assignment_id, class_id, assignment_group_id, profile_id, added_by)
  values (pg_temp.asgn('forgejo'), pg_temp.cls(), v_gid, pg_temp.pid('alice'), pg_temp.pid('alice'))
  returning id into v_mid;

  perform pg_temp.check('s6_forgejo_returns_false', public.leave_github_assignment_group(v_mid) is false);
  perform pg_temp.check('s6_forgejo_member_untouched', exists (select 1 from public.assignment_groups_members where id = v_mid));
end $$;

select name, ok, detail from t_result order by name;
do $$
declare
  v_failed integer;
begin
  select count(*) into v_failed from t_result where not ok;
  if v_failed > 0 then
    raise exception '% check(s) failed', v_failed;
  end if;
end $$;

rollback;
