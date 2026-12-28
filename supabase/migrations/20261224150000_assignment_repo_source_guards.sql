-- #1282: an assignment can't be left set to create repositories with nothing to create them from.
--
-- On 2026-11-12 an assignment meant only for forming groups had repo_mode 'template_only_staff' (the form's
-- default) and no template_repo. Creating and publishing groups queued create_repo jobs with a null template:
-- 188 dead-lettered jobs, and 39 repositories rows stuck with a creation_error.
--
-- What:
--   1. assignment_has_repo_source(): the one SQL definition of "there is something to create repos from".
--   2. A trigger on assignments that refuses an update that newly leaves a released assignment without a source,
--      unless the update itself queues the handout job.
--   3. The queueing functions skip repository work when there is no source. The group change, release or
--      publish they run in still succeeds.
--   4. When the handout is set on a released assignment, repositories that were skipped or failed are queued. Set
--      earlier, they are queued at release. Most of this existed (check_assignment_for_repo_creation and
--      check_assignment_release_dates); its gaps are closed.
--      Retry now locks the assignment first, so that it can't deadlock with this.
--   5. get_assignment_config_health() and cleanup_unprovisioned_repositories() for the assignment form.
--
-- Forgejo needs no definition of its own: forgejo_repos_needed and forgejo_group_repos_needed also create
-- student repos from template_repo and skip an assignment without one. The SQL queueing functions already
-- leave Forgejo assignments to forgejo-reconciler.
--
-- Before deploying, list the assignments that are already in this state, or will be at release and have groups
-- waiting (read-only). They stay editable, and nothing here changes them. Students see an assignment without a
-- release date, so it counts as released:
--
--   select a.id, a.class_id, c.name as class_name, a.title, a.repo_mode, a.git_provider, a.release_date,
--          (select count(*) from public.assignment_groups g where g.assignment_id = a.id) as groups,
--          (select count(*) from public.repositories r where r.assignment_id = a.id) as repositories,
--          (select count(*) from public.submissions s where s.assignment_id = a.id) as submissions
--     from public.assignments a
--     join public.classes c on c.id = a.class_id
--    where a.repo_mode not in ('none', 'no_submission')
--      and case when a.repo_mode = 'fork_from_prior_assignment' then a.source_assignment_id is null
--               else coalesce(a.template_repo, '') !~ '\S' end
--      and (a.release_date is null or a.release_date <= now()
--           or exists (select 1 from public.assignment_groups g where g.assignment_id = a.id))
--    order by a.class_id, a.id;
--
-- Rollback: drop the trigger assignments_require_repo_source and the two RPCs. The queueing functions can stay.

-- CREATE TRIGGER needs a SHARE ROW EXCLUSIVE lock on assignments, which waits for open writes and then queues
-- later ones behind it. Give up after 5 seconds and fail the deploy instead. Deploy
-- (charts/pawtograder/images/migrations/migrate.sh) runs each file with psql --single-transaction, so SET LOCAL
-- would work too. This is a plain SET, reset at the end of the file.
SET lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. The definition
-- ---------------------------------------------------------------------------------------------
-- What JavaScript's trim() leaves of a repository name, or null. github-async-worker and the edge functions decide
-- with trim() whether there is a source, and btrim(text) alone strips only spaces, so a tab or a newline
-- passed here and failed there.
create or replace function public.repo_source_name(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(btrim(p_name, E' \t\n\r\f\u000b\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'), '');
$$;

comment on function public.repo_source_name(text) is
  'A repository name without surrounding whitespace, or null when nothing is left. Strips the same characters as JavaScript trim().';

revoke all on function public.repo_source_name(text) from public, anon;
grant execute on function public.repo_source_name(text) to authenticated, service_role;

create or replace function public.assignment_has_repo_source(
  p_repo_mode public.assignment_repo_mode,
  p_template_repo text,
  p_source_assignment_id bigint
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case p_repo_mode
    when 'none' then true
    when 'no_submission' then true
    -- Each student's or group's repo is forked from its own repo on the source assignment. One without a repo
    -- there is skipped on its own, wherever repos are queued.
    when 'fork_from_prior_assignment' then p_source_assignment_id is not null
    else public.repo_source_name(p_template_repo) is not null
  end;
$$;

comment on function public.assignment_has_repo_source(public.assignment_repo_mode, text, bigint) is
  'Whether an assignment has what its repo_mode creates repositories from: template_repo for the template modes, source_assignment_id for fork_from_prior_assignment, nothing for none/no_submission. resolveRepoCreationStrategy in supabase/functions/_shared/repoCreationStrategy.ts skips by the same rule.';

revoke all on function public.assignment_has_repo_source(public.assignment_repo_mode, text, bigint) from public, anon;
grant execute on function public.assignment_has_repo_source(public.assignment_repo_mode, text, bigint) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Queueing skips an assignment without a source
-- ---------------------------------------------------------------------------------------------
-- Each body below is the latest definition, taken from pg_get_functiondef, with the changes marked #1282.
-- CREATE OR REPLACE keeps the grants.
--
-- A fork's source row is used only if its repository exists or is still being created. One with a creation_error
-- that is not ready has nothing to fork.

-- enqueue_github_create_repo: from 20261118140100_repository_names_per_provider.sql.
CREATE OR REPLACE FUNCTION public.enqueue_github_create_repo(p_class_id bigint, p_org text, p_repo_name text, p_template_repo text, p_course_slug text, p_github_usernames text[], p_is_template_repo boolean DEFAULT false, p_debug_id text DEFAULT NULL::text, p_assignment_id bigint DEFAULT NULL::bigint, p_profile_id uuid DEFAULT NULL::uuid, p_assignment_group_id bigint DEFAULT NULL::bigint, p_latest_template_sha text DEFAULT NULL::text, p_creation_method text DEFAULT 'template'::text, p_source_repo text DEFAULT NULL::text, p_branch_protection jsonb DEFAULT NULL::jsonb, p_student_team_permission text DEFAULT NULL::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  log_id bigint; message_id bigint; repo_id bigint; full_repo_name text; v_repo_name text;
  v_existing_name text; v_args jsonb;
  -- A blank name is no name. github-async-worker forks or generates from sourceRepo, else templateRepo.
  v_template_repo text := public.repo_source_name(p_template_repo);
  v_source_repo text := public.repo_source_name(p_source_repo);
begin
  -- Take the same parent lock as repository insertion before checking the chosen host.
  perform 1 from public.assignments where id = p_assignment_id for share;
  if exists (select 1 from public.assignments where id = p_assignment_id and git_provider <> 'github')
     -- With an assignment, its provider is authoritative: a Forgejo repo with the same name is a different repo.
     or (p_assignment_id is null and exists (select 1 from public.repositories where class_id = p_class_id
                  and repository = p_org || '/' || p_repo_name and git_provider <> 'github')) then
    return null;
  end if;
  -- #1282: a create_repo job with nothing to create from fails on every retry and is dead-lettered. Refuse it
  -- before writing the repositories row, which would otherwise stay stuck. NULL, not an exception: callers
  -- include triggers on group changes, and the group must still be saved.
  if v_template_repo is null and v_source_repo is null then
    raise warning 'Not queueing repository %/% (assignment %): there is no handout or source repository to create it from',
      p_org, p_repo_name, p_assignment_id;
    return null;
  end if;
  if exists (select 1 from public.assignments where id = p_assignment_id and repo_mode in ('none', 'no_submission')) then
    raise warning 'Not queueing repository %/%: assignment % does not create repositories', p_org, p_repo_name, p_assignment_id;
    return null;
  end if;
  v_repo_name := p_repo_name;
  full_repo_name := p_org || '/' || v_repo_name;
  insert into public.api_gateway_calls(method, status_code, class_id, debug_id) values ('create_repo', 0, p_class_id, p_debug_id)
  returning id into log_id;
  if p_assignment_id is not null then
    select id, repository into repo_id, v_existing_name from public.repositories where assignment_id = p_assignment_id and (
        (p_profile_id is not null and profile_id = p_profile_id) or
        (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id) )
    order by (repository = p_org || '/' || p_repo_name) desc, id limit 1;
    if repo_id is null then
      insert into public.repositories( profile_id, assignment_group_id, assignment_id, repository,
        class_id, synced_handout_sha, is_github_ready ) values ( p_profile_id, p_assignment_group_id, p_assignment_id, full_repo_name,
        p_class_id, p_latest_template_sha, false ) on conflict do nothing returning id into repo_id;
      if repo_id is null then
        select id, repository into repo_id, v_existing_name from public.repositories where repository = full_repo_name
          and assignment_id = p_assignment_id and ( (p_profile_id is not null and profile_id = p_profile_id) or
            (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id) );
        if repo_id is null then raise exception 'Repository name % is already used by a different assignment, student or group', full_repo_name; end if;
        v_repo_name := substring(v_existing_name from position('/' in v_existing_name) + 1);
      end if;
    else
      v_repo_name := substring(v_existing_name from position('/' in v_existing_name) + 1);
    end if;
  end if;
  if repo_id is not null then update public.repositories set last_creation_attempt_at = now() where id = repo_id; end if;
  v_args := jsonb_build_object( 'org', p_org, 'repoName', v_repo_name,
    'templateRepo', v_template_repo, 'isTemplateRepo', p_is_template_repo,
    'courseSlug', p_course_slug, 'githubUsernames', p_github_usernames );
  if p_creation_method is not null and p_creation_method <> 'template' then v_args := v_args || jsonb_build_object('creationMethod', p_creation_method); end if;
  if v_source_repo is not null then v_args := v_args || jsonb_build_object('sourceRepo', v_source_repo); end if;
  if p_branch_protection is not null then v_args := v_args || jsonb_build_object('branchProtection', p_branch_protection); end if;
  if p_student_team_permission is not null then v_args := v_args || jsonb_build_object('studentTeamPermission', p_student_team_permission); end if;
  select pgmq_public.send('async_calls', jsonb_build_object( 'method', 'create_repo', 'class_id', p_class_id,
      'debug_id', p_debug_id, 'log_id', log_id, 'repo_id', repo_id, 'args', v_args )) into message_id;
  return message_id;
end;
$function$;

comment on function public.enqueue_github_create_repo(bigint, text, text, text, text, text[], boolean, text, bigint, uuid, bigint, text, text, text, jsonb, text) is
  'Queue a create_repo job, and create its repositories row when p_assignment_id is given. Returns NULL, having written nothing, when there is no template or source repository to create from, when the assignment does not create repositories, and for Forgejo assignments.';

-- enqueue_github_sync_repo_permissions: from 20261118140100_repository_names_per_provider.sql. Every
-- permission sync goes through it: publish, copy, the group edge functions, and joining the organization.
CREATE OR REPLACE FUNCTION public.enqueue_github_sync_repo_permissions(p_class_id bigint, p_org text, p_repo text, p_course_slug text, p_github_usernames text[], p_debug_id text DEFAULT NULL::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  log_id bigint; message_id bigint;
  v_full_name text := case when strpos(p_repo, '/') > 0 then p_repo else p_org || '/' || p_repo end;
begin
  -- GitHubWrapper treats a supplied owner/name as authoritative, regardless of p_org.
  -- Skip only a name that is on another host and not on GitHub: a name is unique per provider.
  if exists (select 1 from public.repositories where class_id = p_class_id and repository = v_full_name
                and git_provider <> 'github')
     and not exists (select 1 from public.repositories where class_id = p_class_id and repository = v_full_name
                and git_provider = 'github') then
    return null;
  end if;
  -- #1282: a repository that is not ready and that nothing can create will never exist on GitHub. The worker
  -- requeues its permission sync as "not ready" until it is dead-lettered, once per group change.
  if exists (
    select 1 from public.repositories r join public.assignments a on a.id = r.assignment_id
     where r.class_id = p_class_id and r.repository = v_full_name and r.git_provider = 'github' and not r.is_github_ready
       and (a.repo_mode in ('none', 'no_submission')
            or not public.assignment_has_repo_source(a.repo_mode, a.template_repo, a.source_assignment_id))
  ) then
    return null;
  end if;
  insert into public.api_gateway_calls(method, status_code, class_id, debug_id) values ('sync_repo_permissions', 0, p_class_id, p_debug_id)
  returning id into log_id;
  select pgmq_public.send('async_calls', jsonb_build_object( 'method', 'sync_repo_permissions', 'class_id', p_class_id,
      'debug_id', p_debug_id, 'log_id', log_id, 'args', jsonb_build_object( 'org', p_org, 'repo', p_repo,
        'courseSlug', p_course_slug, 'githubUsernames', p_github_usernames ) )) into message_id;
  return message_id;
end;
$function$;

-- create_all_repos_for_assignment_internal: from 20260816120000_bound_repo_creation_retries.sql.
CREATE OR REPLACE FUNCTION public.create_all_repos_for_assignment_internal(course_id bigint, assignment_id bigint, p_force boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_course_id bigint := course_id;
  v_assignment_id bigint := assignment_id;
  v_slug text;
  v_org text;
  v_template_repo text;
  v_assignment_slug text;
  v_latest_template_sha text;
  v_repo_mode public.assignment_repo_mode;
  v_source_assignment_id bigint;
  v_branch_protection jsonb;
  v_creation_method text;
  v_default_source text;
  r_user_id uuid;
  r_username text;
  r_profile_id uuid;
  r_group_id bigint;
  r_group_name text;
  r_members text[];
  r_source_repo text;
begin
  if v_course_id is null or v_assignment_id is null then
    raise warning 'create_all_repos_for_assignment_internal called with NULL parameters, skipping';
    return;
  end if;

  select c.slug, c.github_org, a.template_repo, a.slug, a.latest_template_sha,
         a.repo_mode, a.source_assignment_id,
         jsonb_build_object(
           'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
         )
    into v_slug, v_org, v_template_repo, v_assignment_slug, v_latest_template_sha,
         v_repo_mode, v_source_assignment_id, v_branch_protection
    from public.assignments a
    join public.classes c on c.id = a.class_id
   where a.id = v_assignment_id and a.class_id = v_course_id;

  if v_slug is null or v_org is null then
    raise exception 'Invalid class/assignment (class_id %, assignment_id %)', course_id, assignment_id;
  end if;

  if v_repo_mode = 'no_submission' then
    -- No git repos for this mode; instead make sure every student/group has an
    -- empty 'manual' submission so graders see a row for everyone.
    perform public.create_all_manual_submissions_for_assignment(v_course_id, v_assignment_id);
    return;
  end if;

  if v_repo_mode = 'none' then
    raise notice 'Assignment % has repo_mode=none; nothing to enqueue', v_assignment_id;
    return;
  end if;

  -- #1282: skip, don't raise. This runs inside the membership triggers and the every-minute release check, where
  -- an exception would undo the group change or stop the other assignments being released.
  -- check_assignment_for_repo_creation runs it again when the handout is set.
  if not public.assignment_has_repo_source(v_repo_mode, v_template_repo, v_source_assignment_id) then
    raise warning 'Assignment % has repo_mode=% but no handout or source assignment; no repositories created', v_assignment_id, v_repo_mode;
    return;
  end if;

  v_creation_method := case
    when v_repo_mode = 'template_only_staff' then 'template'
    else 'fork'
  end;
  v_default_source := v_template_repo;

  -- Enqueue individual repos for students not in groups.
  for r_user_id, r_username, r_profile_id in
    select ur.user_id, u.github_username, ur.private_profile_id
    from public.user_roles ur
    join public.users u on u.user_id = ur.user_id
    where ur.class_id = v_course_id
      and ur.role = 'student'
      and ur.disabled = false
      and u.github_username is not null
      and not exists (
        select 1 from public.assignment_groups_members agm
        join public.assignment_groups ag on ag.id = agm.assignment_group_id
        where ag.assignment_id = v_assignment_id and agm.profile_id = ur.private_profile_id
      )
      and (
        p_force
        -- Identity, not name: this is the key enqueue_github_create_repo dedupes on.
        or not exists (
          select 1 from public.repositories r
          where r.assignment_id = v_assignment_id
            and r.profile_id = ur.private_profile_id
        )
      )
  loop
    if v_repo_mode = 'fork_from_prior_assignment' then
      select r.repository into r_source_repo
        from public.repositories r
       where r.assignment_id = v_source_assignment_id
         and r.profile_id = r_profile_id
         and (r.is_github_ready or r.creation_error is null)
       limit 1;
      if r_source_repo is null then
        raise warning 'No source repository for profile % on assignment %; skipping', r_profile_id, v_source_assignment_id;
        continue;
      end if;
    else
      r_source_repo := v_default_source;
    end if;

    perform public.enqueue_github_create_repo(
      v_course_id,
      v_org,
      v_slug || '-' || v_assignment_slug || '-' || r_username,
      coalesce(v_template_repo, r_source_repo),
      v_slug,
      array[r_username],
      false,
      null,
      v_assignment_id,
      r_profile_id,
      null,
      v_latest_template_sha,
      v_creation_method,
      r_source_repo,
      v_branch_protection,
      null
    );
  end loop;

  -- Enqueue group repos.
  for r_group_id, r_group_name, r_members in
    select distinct on (ag.id)
           ag.id as group_id,
           ag.name as group_name,
           array_remove(array_agg(u.github_username), null) as members
    from public.assignment_groups ag
    left join public.assignment_groups_members agm on agm.assignment_group_id = ag.id
    left join public.user_roles ur on ur.private_profile_id = agm.profile_id and ur.disabled = false
    left join public.users u on u.user_id = ur.user_id
    where ag.assignment_id = v_assignment_id
      and (
        p_force
        -- Identity, not name. A renamed group used to miss here forever.
        or not exists (
          select 1 from public.repositories r
          where r.assignment_id = v_assignment_id
            and r.assignment_group_id = ag.id
        )
      )
    group by ag.id, ag.name
    having array_length(array_remove(array_agg(u.github_username), null), 1) > 0
  loop
    if v_repo_mode = 'fork_from_prior_assignment' then
      select r.repository into r_source_repo
        from public.repositories r
        join public.assignment_groups ag on ag.id = r.assignment_group_id
       where r.assignment_id = v_source_assignment_id
         and ag.name = r_group_name
         and (r.is_github_ready or r.creation_error is null)
       limit 1;
      if r_source_repo is null then
        raise warning 'No source repository for group % on assignment %; skipping', r_group_name, v_source_assignment_id;
        continue;
      end if;
    else
      r_source_repo := v_default_source;
    end if;

    -- One unusable group name must not take down the assignment-wide pass. This runs
    -- inside the FOR EACH ROW trigger on assignment_groups_members, so an exception here
    -- aborts whatever transaction touched membership -- a student's group join, say.
    -- Two reachable cases, both allowed by the group-name validators
    -- (`^[a-zA-Z0-9_-]{1,36}$` in the UI and edge functions, `^[a-zA-Z0-9_-]+$` in the
    -- SQL RPCs), neither of which the sanitizer can express:
    --   * separator-only names ("---", "_") trim to an empty component and raise;
    --   * "Team-One" and "Team--One" both collapse to "Team-One" and collide on
    --     unique_repo_name.
    -- The TypeScript paths hit exactly the same two walls, since they call
    -- sanitizeRepoNameComponent on the same input -- so skipping is the consistent
    -- outcome, not a SQL-only quirk. Warn, skip that group, keep going. Validating
    -- names against the sanitizer at group-creation time (with post-sanitization
    -- uniqueness) is the real fix and belongs with the group-creation paths.
    begin
      perform public.enqueue_github_create_repo(
        v_course_id,
        v_org,
        -- Sanitize the group name as its own COMPONENT, exactly as the TypeScript paths
        -- do, so a name derived here and the same name derived there agree. Netting only
        -- the assembled name would leave "Team--One" uncollapsed in SQL while TypeScript
        -- collapses it -- the divergence this migration exists to close.
        v_slug || '-' || v_assignment_slug || '-group-' || public.sanitize_repo_name_component(r_group_name),
        coalesce(v_template_repo, r_source_repo),
        v_slug,
        r_members,
        false,
        null,
        v_assignment_id,
        null,
        r_group_id,
        v_latest_template_sha,
        v_creation_method,
        r_source_repo,
        v_branch_protection,
        null
      );
    exception
      -- Narrow on purpose. raise_exception covers the two name failures this handler
      -- exists for -- sanitize_repo_name_component rejecting a separator-only name, and
      -- the same-name-different-identity guard in enqueue_github_create_repo --
      -- and unique_violation covers two allowed names colliding after collapse.
      -- Everything else (a pgmq send failure, a deadlock, a permission error) propagates
      -- as before: those are not a property of this group's name, they affect every
      -- group in the pass, and swallowing them would report a success that never
      -- happened.
      when raise_exception or unique_violation then
        raise warning 'Could not enqueue a repo for group "%" (id %) on assignment %: %. Rename the group to something that survives repo-name normalization; no repository will be created for it until then.',
          r_group_name, r_group_id, v_assignment_id, sqlerrm;
    end;
  end loop;
end;
$function$;

-- create_repos_for_student: from 20260909170000_org_join_sync_skips_archived_assignments.sql. Only the blank check
-- and the fork source changed.
CREATE OR REPLACE FUNCTION public.create_repos_for_student(user_id uuid, class_id integer DEFAULT NULL::integer, p_force boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_username text;
  v_user_id uuid := user_id;
  v_class_id integer := class_id;
  r_assignment_id bigint;
  r_assignment_slug text;
  r_template_repo text;
  r_course_id bigint;
  r_course_slug text;
  r_github_org text;
  r_latest_template_sha text;
  r_profile_id uuid;
  r_repo_mode public.assignment_repo_mode;
  r_source_assignment_id bigint;
  r_branch_protection jsonb;
  r_creation_method text;
  r_source_repo text;
begin
  if user_id is null then
    raise warning 'create_repos_for_student called with NULL user_id, skipping';
    return;
  end if;

  select u.github_username into v_username from public.users u where u.user_id = v_user_id;
  if v_username is null or v_username = '' then
    raise exception 'User % has no GitHub username linked', user_id;
  end if;

  if p_force then
    if auth.uid() is not null then
      if class_id is null then
        raise exception 'Force create for all classes requires service role';
      end if;
      if not exists (
        select 1 from public.user_privileges up
        where up.user_id = auth.uid()
          and (up.role = 'admin' or (up.class_id = v_class_id::bigint and up.role = 'instructor'))
      ) then
        raise exception 'Access denied: Only instructors can force-create repos for class %', class_id;
      end if;
    end if;
  end if;

  for r_assignment_id, r_assignment_slug, r_template_repo, r_course_id, r_course_slug, r_github_org,
      r_latest_template_sha, r_profile_id, r_repo_mode, r_source_assignment_id, r_branch_protection in
    select a.id, a.slug, a.template_repo, c.id, c.slug, c.github_org, a.latest_template_sha,
           ur.private_profile_id, a.repo_mode, a.source_assignment_id,
           jsonb_build_object(
             'blockForcePush', coalesce(a.protect_block_force_push, true),
             'requirePullRequest', coalesce(a.protect_require_pull_request, false),
             'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
           )
    from public.assignments a
    join public.classes c on c.id = a.class_id
    join public.user_roles ur on ur.class_id = c.id
    where ur.user_id = v_user_id
      and ur.private_profile_id is not null                  -- safety check for NULL profiles
      and ur.disabled = false                                -- skip disabled/dropped students
      and (v_class_id is null or c.id = v_class_id)
      and c.github_org is not null and c.github_org <> ''    -- skip classes with no GitHub org configured
      and a.release_date is not null and a.release_date <= now()  -- only create repos for released assignments
      and a.archived_at is null                              -- an archived assignment is over; do not create repos for it
      and a.repo_mode not in ('none', 'no_submission')
      and a.group_config <> 'groups'
      and (
        a.repo_mode = 'fork_from_prior_assignment'
        or public.repo_source_name(a.template_repo) is not null
      )
      and (
        p_force
        or not exists (
          select 1 from public.repositories r
          where r.assignment_id = a.id and r.profile_id = ur.private_profile_id
        )
      )
  loop
    if r_repo_mode = 'fork_from_prior_assignment' then
      select r.repository into r_source_repo
        from public.repositories r
       where r.assignment_id = r_source_assignment_id
         and r.profile_id = r_profile_id
         and (r.is_github_ready or r.creation_error is null)
       limit 1;
      if r_source_repo is null then
        raise warning 'No source repository for profile % on assignment %; skipping', r_profile_id, r_source_assignment_id;
        continue;
      end if;
      r_creation_method := 'fork';
    elsif r_repo_mode = 'template_with_student_forks' then
      r_source_repo := r_template_repo;
      r_creation_method := 'fork';
    else
      r_source_repo := r_template_repo;
      r_creation_method := 'template';
    end if;

    perform public.enqueue_github_create_repo(
      r_course_id,
      r_github_org,
      r_course_slug || '-' || r_assignment_slug || '-' || v_username,
      coalesce(r_template_repo, r_source_repo),
      r_course_slug,
      array[v_username],
      false,
      null,
      r_assignment_id,
      r_profile_id,
      null,
      r_latest_template_sha,
      r_creation_method,
      r_source_repo,
      r_branch_protection,
      null
    );
  end loop;
end;
$function$;

-- enqueue_create_repo_for_repository: from 20261020150000_assignment_git_provider.sql. The reconciler and Retry
-- both use it.
CREATE OR REPLACE FUNCTION public.enqueue_create_repo_for_repository(p_repository_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r record; v_creation_method text; v_source_repo text; v_usernames text[]; v_repo_name text; v_msg_id bigint;
begin
  select rp.git_provider, rp.id, rp.class_id, rp.assignment_id, rp.profile_id, rp.assignment_group_id, rp.repository,
         a.repo_mode, a.template_repo, a.source_assignment_id, a.latest_template_sha, a.slug as assignment_slug,
         c.slug as course_slug, c.github_org, jsonb_build_object( 'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0) ) as branch_protection into r from public.repositories rp
    join public.assignments a on a.id = rp.assignment_id join public.classes c on c.id = rp.class_id where rp.id = p_repository_id;
  if not found then raise exception 'Repository % not found', p_repository_id; end if;
  if r.git_provider <> 'github' then return null; end if;
  if r.repo_mode in ('none', 'no_submission') then
    raise notice 'Repository % assignment repo_mode=%; nothing to enqueue', p_repository_id, r.repo_mode;
    return null;
  end if;
  -- #1282: park the row with the reason instead of queueing a job that cannot succeed. Setting the handout later
  -- queues it again (check_assignment_for_repo_creation), and so does Retry. A fork is missing its source
  -- assignment, not a handout; the assignments_source_assignment_iff_fork constraint keeps that from happening today.
  if not public.assignment_has_repo_source(r.repo_mode, r.template_repo, r.source_assignment_id) then
    update public.repositories set creation_error = case when r.repo_mode = 'fork_from_prior_assignment' then
             'This assignment forks student repositories from an earlier assignment, but no earlier assignment is chosen, so there is nothing to create this repository from. Choose the assignment to fork from, or switch the assignment to a configuration without repositories.'
           else
             'This assignment has no handout repository, so there is nothing to create this repository from. Set the handout repository on the assignment, or switch the assignment to a configuration without repositories.'
           end,
           last_creation_attempt_at = now(), updated_at = now() where id = p_repository_id;
    raise warning 'Repository % has no % to be created from; parked', p_repository_id,
      case when r.repo_mode = 'fork_from_prior_assignment' then 'source assignment' else 'handout' end;
    return null;
  end if;
  v_creation_method := case when r.repo_mode = 'template_only_staff' then 'template' else 'fork' end;
  -- Keep everything after the first slash. Legacy stored repo names may contain more slashes.
  -- See section 5 of 20260816120000_bound_repo_creation_retries.sql.
  v_repo_name := substring(r.repository from position('/' in r.repository) + 1);
  if r.assignment_group_id is not null then
    select array_remove(array_agg(u.github_username), null) into v_usernames from public.assignment_groups_members agm
      join public.user_roles ur on ur.private_profile_id = agm.profile_id and ur.disabled = false
      join public.users u on u.user_id = ur.user_id where agm.assignment_group_id = r.assignment_group_id;
    if r.repo_mode = 'fork_from_prior_assignment' then
      select pr.repository into v_source_repo from public.repositories pr join public.assignment_groups ag on ag.id = pr.assignment_group_id
        join public.assignment_groups cur on cur.id = r.assignment_group_id where pr.assignment_id = r.source_assignment_id
         and ag.name = cur.name and (pr.is_github_ready or pr.creation_error is null) limit 1;
    else
      v_source_repo := r.template_repo;
    end if;
  else
    select array[u.github_username] into v_usernames from public.user_roles ur join public.users u on u.user_id = ur.user_id
     where ur.private_profile_id = r.profile_id and ur.disabled = false and u.github_username is not null limit 1;
    if r.repo_mode = 'fork_from_prior_assignment' then
      select pr.repository into v_source_repo from public.repositories pr where pr.assignment_id = r.source_assignment_id
         and pr.profile_id = r.profile_id and (pr.is_github_ready or pr.creation_error is null) limit 1;
    else
      v_source_repo := r.template_repo;
    end if;
  end if;
  if v_usernames is null then v_usernames := array[]::text[]; end if;
  if r.repo_mode = 'fork_from_prior_assignment' and v_source_repo is null then
    update public.repositories set creation_error = format(
             'No repository found on the source assignment (id %s) to fork from. Create the source repositories first, then use Retry.',
             r.source_assignment_id), last_creation_attempt_at = now(), updated_at = now() where id = p_repository_id;
    raise warning 'No source repository resolved for repository % (fork_from_prior_assignment); parked for instructor retry', p_repository_id;
    return null;
  end if;
  select public.enqueue_github_create_repo( r.class_id, r.github_org, v_repo_name,
    coalesce(r.template_repo, v_source_repo), r.course_slug, v_usernames, false, -- p_is_template_repo
    'reconcile-repo-' || p_repository_id || '-' || extract(epoch from now())::bigint, -- p_debug_id
    r.assignment_id, r.profile_id, r.assignment_group_id, r.latest_template_sha, v_creation_method, v_source_repo, r.branch_protection,
    null -- p_student_team_permission
  ) into v_msg_id;
  update public.repositories set updated_at = now(), creation_attempts = creation_attempts + 1, last_creation_attempt_at = now()
   where id = p_repository_id;
  return v_msg_id;
end;
$function$;

-- publish_assignment_group_changes: from 20261124150200_publish_group_changes_refusal_code.sql.
CREATE OR REPLACE FUNCTION public.publish_assignment_group_changes(p_class_id bigint, p_assignment_id bigint, p_groups_to_create jsonb DEFAULT '[]'::jsonb, p_moves_to_fulfill jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
    v_caller_profile_id uuid;
    v_course_slug       text;
    v_github_org        text;
    v_template_repo     text;
    v_latest_sha        text;
    v_assignment_slug   text;
    v_release_date      timestamptz;

    v_repo_mode            public.assignment_repo_mode;
    v_source_assignment_id bigint;
    v_branch_protection    jsonb;
    v_creation_method      text;
    v_group_source_repo    text;

    v_group             jsonb;
    v_move              jsonb;
    v_group_name        text;
    v_new_group_id      bigint;
    v_member_id         uuid;
    v_member_ids        jsonb;

    v_old_gid           bigint;
    v_new_gid           bigint;
    v_profile_id        uuid;
    v_empty_gid         bigint;

    v_membership_id     bigint;
    v_repo_record       record;

    v_affected_groups   bigint[] := '{}';
    v_deleted_groups    bigint[] := '{}';

    v_groups_created    integer := 0;
    v_members_added     integer := 0;
    v_members_moved     integer := 0;
    v_groups_dissolved  integer := 0;
    v_syncs_enqueued    integer := 0;
    v_repos_deferred    integer := 0;
    v_repos_skipped     integer := 0;
    v_errors            jsonb[] := '{}';
begin
    -- auth
    if auth.uid() is null then
        raise exception 'Not authenticated';
    end if;
    if not exists (
        select 1 from public.user_privileges up
        where up.user_id = auth.uid()
          and (up.role = 'admin' or (up.class_id = p_class_id and up.role = 'instructor'))
    ) then
        raise exception 'Only instructors can publish group changes'
            using errcode = 'insufficient_privilege';
    end if;

    select private_profile_id into v_caller_profile_id
    from public.user_roles
    where user_id = auth.uid()
      and class_id = p_class_id
      and role = 'instructor'
    limit 1;

    -- class + assignment metadata (one query), incl. repo_mode config
    select c.slug, c.github_org, a.slug, a.template_repo, a.latest_template_sha,
           a.repo_mode, a.source_assignment_id, a.release_date,
           jsonb_build_object(
             'blockForcePush', coalesce(a.protect_block_force_push, true),
             'requirePullRequest', coalesce(a.protect_require_pull_request, false),
             'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
           )
    into   v_course_slug, v_github_org, v_assignment_slug, v_template_repo, v_latest_sha,
           v_repo_mode, v_source_assignment_id, v_release_date, v_branch_protection
    from   public.assignments a
    join   public.classes c on c.id = a.class_id
    where  a.id = p_assignment_id and a.class_id = p_class_id;

    if v_course_slug is null then
        raise exception 'Assignment % not found in class %', p_assignment_id, p_class_id;
    end if;

    -- Phase 1: process moves on existing groups
    for v_move in select * from jsonb_array_elements(p_moves_to_fulfill)
    loop
        v_profile_id := (v_move->>'profile_id')::uuid;
        v_old_gid    := (v_move->>'old_group_id')::bigint;
        v_new_gid    := (v_move->>'new_group_id')::bigint;

        begin
            if v_old_gid is not null and not exists (
                select 1 from public.assignment_groups
                where id = v_old_gid
                  and assignment_id = p_assignment_id
                  and class_id = p_class_id
            ) then
                v_errors := array_append(v_errors, jsonb_build_object(
                    'profile_id', v_profile_id,
                    'error', format('Group %s does not belong to assignment %s', v_old_gid, p_assignment_id)
                ));
                continue;
            end if;
            if v_new_gid is not null and not exists (
                select 1 from public.assignment_groups
                where id = v_new_gid
                  and assignment_id = p_assignment_id
                  and class_id = p_class_id
            ) then
                v_errors := array_append(v_errors, jsonb_build_object(
                    'profile_id', v_profile_id,
                    'error', format('Group %s does not belong to assignment %s', v_new_gid, p_assignment_id)
                ));
                continue;
            end if;

            if v_old_gid is not null then
                select id into v_membership_id
                from public.assignment_groups_members
                where assignment_group_id = v_old_gid
                  and profile_id = v_profile_id
                  and class_id = p_class_id;

                if v_membership_id is null then
                    v_errors := array_append(v_errors, jsonb_build_object(
                        'profile_id', v_profile_id,
                        'error', format('Student not in group %s', v_old_gid)
                    ));
                    continue;
                end if;

                delete from public.assignment_groups_members where id = v_membership_id;
                v_affected_groups := array_append(v_affected_groups, v_old_gid);
            end if;

            if v_new_gid is not null then
                if v_old_gid is null then
                    update public.submissions
                    set is_active = false
                    where assignment_id = p_assignment_id
                      and profile_id = v_profile_id;
                end if;

                insert into public.assignment_groups_members
                    (assignment_group_id, profile_id, assignment_id, class_id, added_by)
                values
                    (v_new_gid, v_profile_id, p_assignment_id, p_class_id, v_caller_profile_id);

                v_affected_groups := array_append(v_affected_groups, v_new_gid);
            end if;

            v_members_moved := v_members_moved + 1;

        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object(
                'profile_id', v_profile_id,
                'error', SQLERRM
            ));
        end;
    end loop;

    -- Phase 2: create new groups and add their initial members
    for v_group in select * from jsonb_array_elements(p_groups_to_create)
    loop
        v_group_name := trim(v_group->>'name');
        v_member_ids := v_group->'member_ids';

        begin
            if v_group_name = '' or v_group_name is null then
                raise exception 'Group name cannot be empty';
            end if;
            if length(v_group_name) > 36 then
                raise exception 'Group name too long (max 36 chars)';
            end if;
            if v_group_name !~ '^[a-zA-Z0-9_-]+$' then
                raise exception 'Group name must be alphanumeric, hyphens, or underscores';
            end if;

            if exists (
                select 1 from public.assignment_groups
                where assignment_id = p_assignment_id and lower(name) = lower(v_group_name)
            ) then
                raise exception 'Group "%" already exists', v_group_name;
            end if;

            -- Resolve the creation strategy from repo_mode. A group with nothing to create its
            -- repo from is still created, without a repo, and counted in repos_skipped (#1282).
            v_creation_method := null;
            v_group_source_repo := null;
            if v_repo_mode not in ('none', 'no_submission') then
                if v_repo_mode = 'fork_from_prior_assignment' then
                    select r.repository into v_group_source_repo
                      from public.repositories r
                      join public.assignment_groups ag on ag.id = r.assignment_group_id
                     where r.assignment_id = v_source_assignment_id
                       and ag.name = v_group_name
                       and (r.is_github_ready or r.creation_error is null)
                     limit 1;
                    v_creation_method := 'fork';
                elsif v_repo_mode = 'template_with_student_forks' then
                    v_group_source_repo := v_template_repo;
                    v_creation_method := 'fork';
                else  -- template_only_staff
                    v_group_source_repo := v_template_repo;
                    v_creation_method := 'template';
                end if;
            end if;

            insert into public.assignment_groups (name, assignment_id, class_id)
            values (v_group_name, p_assignment_id, p_class_id)
            returning id into v_new_group_id;

            v_groups_created := v_groups_created + 1;

            -- Nothing to create it from comes first: release would skip it too (#1282).
            if v_creation_method is not null
               and public.repo_source_name(v_group_source_repo) is null then
                v_repos_skipped := v_repos_skipped + 1;
            -- Before release, leave the repo to the release fan-out so it starts on the
            -- latest template commit and students get no access early (#1174). Fork
            -- mode is excluded: the release cron filters on template_repo and never
            -- reaches it.
            elsif v_creation_method is not null
               and v_release_date is not null
               and v_release_date > now()
               and v_repo_mode <> 'fork_from_prior_assignment' then
                v_repos_deferred := v_repos_deferred + 1;
            -- enqueue repo creation per repo_mode (empty usernames; permission sync below)
            elsif v_creation_method is not null
               and v_github_org is not null then
                perform public.enqueue_github_create_repo(
                    p_class_id,
                    v_github_org,
                    v_course_slug || '-' || v_assignment_slug || '-group-' || public.sanitize_repo_name_component(v_group_name),
                    coalesce(v_template_repo, v_group_source_repo),
                    v_course_slug,
                    '{}'::text[],
                    false,
                    'batch-group-create-' || v_new_group_id::text,
                    p_assignment_id,
                    null::uuid,
                    v_new_group_id,
                    v_latest_sha,
                    v_creation_method,
                    v_group_source_repo,
                    v_branch_protection,
                    null
                );
            end if;

            if v_member_ids is not null and jsonb_array_length(v_member_ids) > 0 then
                for v_member_id in
                    select (value#>>'{}')::uuid from jsonb_array_elements(v_member_ids) as value
                loop
                    update public.submissions
                    set is_active = false
                    where assignment_id = p_assignment_id
                      and profile_id = v_member_id;

                    insert into public.assignment_groups_members
                        (assignment_group_id, profile_id, assignment_id, class_id, added_by)
                    values
                        (v_new_group_id, v_member_id, p_assignment_id, p_class_id, v_caller_profile_id);

                    v_members_added := v_members_added + 1;
                end loop;
            end if;

            v_affected_groups := array_append(v_affected_groups, v_new_group_id);

        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object(
                'group_name', v_group_name,
                'error', SQLERRM
            ));
        end;
    end loop;

    -- Phase 2b: dissolve empty groups (batch-final state after moves + creates)
    for v_empty_gid in
        select ag.id
        from public.assignment_groups ag
        where ag.assignment_id = p_assignment_id
          and ag.class_id = p_class_id
          and not exists (
              select 1 from public.assignment_groups_members agm
              where agm.assignment_group_id = ag.id
          )
    loop
        -- Preserve groups that still have submissions. Their repo holds
        -- graded/active work and is referenced by submissions (repository_id and
        -- repository_check_run_id), so deleting it would violate those FKs and
        -- destroy history. Keep the group, repo, check runs, and submissions
        -- intact; only fully dissolve groups whose repos have no submissions.
        if exists (
            select 1 from public.submissions s
            where s.assignment_group_id = v_empty_gid
        ) or exists (
            select 1
            from public.submissions s
            join public.repositories r on r.id = s.repository_id
            where r.assignment_group_id = v_empty_gid
        ) then
            -- Kept, but still in v_affected_groups: Phase 3 syncs its repo to the
            -- now-empty member list, which revokes the students who left.
            continue;
        end if;

        delete from public.assignment_group_invitations
        where assignment_group_id = v_empty_gid;
        delete from public.assignment_group_join_request
        where assignment_group_id = v_empty_gid;

        for v_repo_record in
            select r.id, r.repository, r.git_provider
            from public.repositories r
            where r.assignment_group_id = v_empty_gid
              and r.repository is not null
              and position('/' in r.repository) > 0
        loop
            if v_github_org is not null and v_repo_record.git_provider = 'github' then
                perform public.enqueue_github_archive_repo(
                    p_class_id,
                    v_github_org,
                    -- everything after the FIRST slash: the org is one segment, the repo
                    -- name that follows can itself contain a slash
                    substring(v_repo_record.repository from position('/' in v_repo_record.repository) + 1),
                    'batch-dissolve-' || v_empty_gid::text
                );
            end if;
            perform public.delete_repository_rows(array[v_repo_record.id]);
        end loop;

        delete from public.assignment_groups where id = v_empty_gid;
        v_deleted_groups := array_append(v_deleted_groups, v_empty_gid);
        v_groups_dissolved := v_groups_dissolved + 1;
    end loop;

    -- Phase 3: enqueue ONE permission sync per affected repo
    -- Deduplicate and exclude dissolved groups. Preserved (empty, with submissions)
    -- groups are included on purpose: their sync has no usernames, so the worker
    -- removes every student collaborator. Students who leave a group lose access
    -- to its repo even when the repo is kept for its submissions.
    -- Enqueue the sync even for repos that aren't GitHub-ready yet: newly-created
    -- group repos are created via enqueue_github_create_repo with an EMPTY
    -- collaborator list, so this sync is the only path that grants member access.
    -- The async worker requeues sync_repo_permissions until is_github_ready=true
    -- (so it can't race create_repo), then applies the real member list. Skipping
    -- not-ready repos here would strand those members without GitHub access.
    for v_repo_record in
        select distinct r.id           as repo_id,
               r.repository,
               r.assignment_group_id,
               r.is_github_ready
        from   unnest(v_affected_groups) as gid(g)
        join   public.repositories r on r.assignment_group_id = gid.g
        where  not (gid.g = any(v_deleted_groups))
          -- Forgejo grants come from forgejo-reconciler, which the member insert trigger kicks
          and  r.git_provider = 'github'
    loop
        begin
            declare
                v_usernames text[];
                v_sync_msg_id bigint;
            begin
                select coalesce(array_remove(array_agg(u.github_username), null), '{}')
                into v_usernames
                from public.assignment_groups_members agm
                join public.user_roles ur on ur.private_profile_id = agm.profile_id
                join public.users u on u.user_id = ur.user_id
                where agm.assignment_group_id = v_repo_record.assignment_group_id
                  and ur.class_id = p_class_id
                  and ur.role = 'student'
                  and ur.github_org_confirmed = true
                  and u.github_username is not null
                  and u.github_username != '';

                if v_repo_record.repository is not null and position('/' in v_repo_record.repository) > 0 then
                    -- null when nothing was queued, e.g. for a repo that can never be created
                    v_sync_msg_id := public.enqueue_github_sync_repo_permissions(
                        p_class_id,
                        v_github_org,
                        -- everything after the FIRST slash; see the archive call above
                        substring(v_repo_record.repository from position('/' in v_repo_record.repository) + 1),
                        v_course_slug,
                        coalesce(v_usernames, '{}'),
                        'batch-publish-' || p_assignment_id::text || '-g' || v_repo_record.assignment_group_id::text
                    );
                    if v_sync_msg_id is not null then
                        v_syncs_enqueued := v_syncs_enqueued + 1;
                    end if;
                end if;
            end;
        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object(
                'repository_id', v_repo_record.repo_id,
                'error', SQLERRM
            ));
        end;
    end loop;

    return jsonb_build_object(
        'groups_created',   v_groups_created,
        'members_added',    v_members_added,
        'members_moved',    v_members_moved,
        'groups_dissolved', v_groups_dissolved,
        'syncs_enqueued',   v_syncs_enqueued,
        'repos_deferred',   v_repos_deferred,
        'repos_skipped',    v_repos_skipped,
        'errors',           to_jsonb(v_errors)
    );
end;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 3. The handout arrives late
-- ---------------------------------------------------------------------------------------------
-- create_all_repos_for_assignment skips every student and group that has a repositories row, including rows whose
-- creation failed because there was no handout. This queues those again. It runs once the assignment is
-- released and has its handout, never before release: the worker gives students access as it creates.
--
-- A student's own row is queued only if create_all_repos_for_assignment_internal would create it today. So not on a
-- groups-only assignment, not for a student who has since joined a group for it, and not for a student who has
-- dropped the class or whose enrollment is disabled. Such a row keeps its error.
create or replace function public.requeue_uncreated_repositories(p_assignment_id bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_repository_id bigint;
  v_queued text[];
begin
  if not exists (select 1 from public.assignments a
                  where a.id = p_assignment_id and a.git_provider = 'github' and a.repo_mode not in ('none', 'no_submission')
                    and public.assignment_has_repo_source(a.repo_mode, a.template_repo, a.source_assignment_id)) then
    return;
  end if;
  v_queued := public.repo_ids_with_queued_create();
  for v_repository_id in
    -- synced_repo_sha is set once a repository has been created, so a row with one is a different problem.
    select r.id from public.repositories r
      join public.assignments a on a.id = r.assignment_id
     where r.assignment_id = p_assignment_id and r.git_provider = 'github'
       and not r.is_github_ready and r.synced_repo_sha is null
       and r.id::text <> all (v_queued)
       and (r.profile_id is null or (
             a.group_config <> 'groups'
             and not exists (select 1 from public.assignment_groups_members agm
                               join public.assignment_groups ag on ag.id = agm.assignment_group_id
                              where ag.assignment_id = r.assignment_id and agm.profile_id = r.profile_id)
             and exists (select 1 from public.user_roles ur
                          where ur.private_profile_id = r.profile_id and ur.class_id = r.class_id and not ur.disabled)))
    -- The caller holds the assignment. reconcile_stuck_repo_creations() locks repositories and then the assignment, so
    -- waiting for a row it holds could deadlock. A row another transaction holds is in use, by the reconciler or the
    -- worker, so it is skipped, as cleanup_unprovisioned_repositories() does. Retry queues it if it is left stuck.
    for update of r skip locked
  loop
    begin
      update public.repositories set creation_error = null, creation_attempts = 0 where id = v_repository_id;
      perform public.enqueue_create_repo_for_repository(v_repository_id);
    exception when others then
      -- One bad row must not undo the instructor's save, or the release of other assignments. The
      -- subtransaction restores its error, so Retry stays.
      raise warning 'Could not queue repository % of assignment %: %', v_repository_id, p_assignment_id, sqlerrm;
    end;
  end loop;
end;
$$;

comment on function public.requeue_uncreated_repositories(bigint) is
  'Queue again the GitHub repositories of a released assignment that have a row but were never created. Skips a student''s own row on a groups-only assignment, or when the student is in a group for the assignment or is no longer enrolled. Internal: called at release and when the handout is set.';

revoke all on function public.requeue_uncreated_repositories(bigint) from public, anon, authenticated;

-- retry_repository_creation: from 20261124150100_repository_status_forgejo_guards.sql, plus the assignment lock.
CREATE OR REPLACE FUNCTION public.retry_repository_creation(p_repository_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_class_id bigint;
  v_assignment_id bigint;
  v_git_provider text;
  v_msg_id bigint;
begin
  select class_id, assignment_id, git_provider into v_class_id, v_assignment_id, v_git_provider
    from public.repositories where id = p_repository_id;
  if not found then
    raise exception 'Repository % not found', p_repository_id;
  end if;
  -- #1010: manage_student_repositories in the repository's own class (loaded above, not passed in).
  if v_class_id not in (select public.user_class_ids_with_capability('manage_student_repositories')) then
    raise exception 'Not authorized to retry repository creation for this class'
      using errcode = 'insufficient_privilege';
  end if;

  -- #1282: lock the assignment before the repository. A save that releases the assignment or sets its handout holds
  -- the assignment while requeue_uncreated_repositories() updates its repositories, so the other order deadlocks.
  -- Waiting here also means the source check below sees the handout that save set.
  perform 1 from public.assignments where id = v_assignment_id for share;

  update public.repositories
     set creation_error = null
   where id = p_repository_id;

  if v_git_provider = 'forgejo' then
    -- forgejo-reconciler retries every not-ready Forgejo repo on each pass; the kick starts one now
    -- rather than at the next hourly run. Nothing is queued here, so there is no message id.
    perform public.kick_forgejo_reconciler();
    return null;
  end if;

  v_msg_id := public.enqueue_create_repo_for_repository(p_repository_id);

  if v_msg_id is null then
    -- Nothing was queued, so clearing the error above would strand the row: it would sit
    -- at is_github_ready = false with no error, which the UI reads as "creation pending"
    -- and which hides the Retry button, while the reconciler skips it too. That is the
    -- same dead end this migration keeps closing, reached through the Retry button.
    --
    -- enqueue_create_repo_for_repository returns null in two cases. For repo_mode 'none'
    -- and 'no_submission' it queues nothing because those assignments never get a
    -- repository -- most likely a leftover row from before the mode was changed, which an
    -- instructor should be told about rather than left to click Retry forever. For an
    -- unresolvable fork source it has already written its own, more specific error, so
    -- coalesce keeps that rather than overwriting it with this generic one.
    update public.repositories
       set creation_error = coalesce(
             creation_error,
             'This assignment no longer creates GitHub repositories, so this leftover repository row cannot be created. It can be removed.')
     where id = p_repository_id;
    return null;
  end if;

  -- Zero the counter AFTER the enqueue, not before: enqueue_create_repo_for_repository
  -- increments it, so resetting first would leave the instructor with seven automatic
  -- retries rather than the full budget. A deliberate manual retry states that the
  -- underlying problem is fixed, so it does not spend an automatic attempt. The
  -- updated_at bump from the enqueue survives (this write refreshes it again), so the
  -- reconciler's stale window still keeps a second job from racing this one.
  update public.repositories
     set creation_attempts = 0
   where id = p_repository_id;

  return v_msg_id;
end;
$function$;

-- check_assignment_for_repo_creation: from 20250805215257_update-delete-assignment-workflow-cleanup.sql, now with a
-- search_path. Every name it uses is schema-qualified, and the functions it calls set their own.
CREATE OR REPLACE FUNCTION public.check_assignment_for_repo_creation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  now_time_utc timestamp with time zone;
  should_create_repos boolean := false;
BEGIN
  -- Get current time in UTC for consistent timezone handling
  now_time_utc := NOW() AT TIME ZONE 'UTC';

  -- Handle INSERT: check if assignment has past release date
  IF TG_OP = 'INSERT' THEN
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date AT TIME ZONE 'UTC' <= now_time_utc - INTERVAL '1 minute'
       AND public.repo_source_name(NEW.template_repo) IS NOT NULL THEN

      should_create_repos := true;
      RAISE NOTICE 'New assignment inserted with past release date: assignment_id=%, class_id=%, release_date=% (UTC: %)',
        NEW.id, NEW.class_id, NEW.release_date, NEW.release_date AT TIME ZONE 'UTC';
    END IF;

  -- Handle UPDATE: check if release date changed from future/recent to past OR template repo was added
  ELSIF TG_OP = 'UPDATE' THEN
    -- Case 1: Release date changed and now qualifies for repo creation
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date AT TIME ZONE 'UTC' <= now_time_utc - INTERVAL '1 minute'
       AND public.repo_source_name(NEW.template_repo) IS NOT NULL
       AND NEW.release_date IS DISTINCT FROM OLD.release_date THEN

      -- Only create repos if the OLD release_date was either:
      -- 1. NULL (no previous release date)
      -- 2. In the future
      -- 3. Within the last minute (hasn't had repos created yet)
      IF OLD.release_date IS NULL
         OR OLD.release_date AT TIME ZONE 'UTC' > now_time_utc
         OR OLD.release_date AT TIME ZONE 'UTC' > now_time_utc - INTERVAL '1 minute' THEN

        should_create_repos := true;
        RAISE NOTICE 'Assignment updated with past release date: assignment_id=%, class_id=%, old_release_date=% (UTC: %), new_release_date=% (UTC: %)',
          NEW.id, NEW.class_id,
          OLD.release_date, OLD.release_date AT TIME ZONE 'UTC',
          NEW.release_date, NEW.release_date AT TIME ZONE 'UTC';
      END IF;
    END IF;

    -- Case 2: Template repo was added to an already released assignment. No one-minute allowance here, unlike
    -- case 1: the release check looks at a release once, in the minute after it, so a handout that
    -- arrived just after that check used to create nothing. The same save may also move the release
    -- date. Repositories that exist are skipped, so running twice is harmless.
    IF NEW.release_date IS NOT NULL
       AND NEW.release_date <= now()
       AND public.repo_source_name(NEW.template_repo) IS NOT NULL
       AND public.repo_source_name(OLD.template_repo) IS NULL THEN

      should_create_repos := true;
      RAISE NOTICE 'Assignment updated with template repo added to already released assignment: assignment_id=%, class_id=%, release_date=% (UTC: %), old_template_repo=%, new_template_repo=%',
        NEW.id, NEW.class_id, NEW.release_date, NEW.release_date AT TIME ZONE 'UTC',
        OLD.template_repo, NEW.template_repo;
    END IF;
  END IF;

  -- Create repos if needed
  IF should_create_repos THEN
    PERFORM public.create_all_repos_for_assignment(NEW.class_id, NEW.id);
    PERFORM public.requeue_uncreated_repositories(NEW.id);
  END IF;

  RETURN NEW;
END;
$function$;

-- check_assignment_release_dates: from 20250803015833_github-assignment-repo-triggers.sql. pg_cron runs it every
-- minute for the assignments released in the last one. Now with a search_path, and its tables schema-qualified.
CREATE OR REPLACE FUNCTION public.check_assignment_release_dates()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  assignment_record RECORD;
  now_time_utc timestamp with time zone;
BEGIN
  -- Get current time in UTC for consistent timezone handling
  now_time_utc := NOW() AT TIME ZONE 'UTC';

  RAISE NOTICE 'Checking for assignments that just passed their release date at % (UTC)', now_time_utc;

  -- Find assignments that have a release_date that just passed (within the last minute)
  -- Use explicit timezone conversion to UTC for consistent comparison
  FOR assignment_record IN
    SELECT
      a.id as assignment_id,
      a.class_id as course_id,
      a.release_date,
      c.time_zone,
      c.slug as class_slug,
      a.slug as assignment_slug
    FROM public.assignments a
    JOIN public.classes c ON a.class_id = c.id
    WHERE a.release_date IS NOT NULL
      AND a.release_date AT TIME ZONE 'UTC' <= now_time_utc
      AND a.release_date AT TIME ZONE 'UTC' > now_time_utc - INTERVAL '1 minute'
      AND public.repo_source_name(a.template_repo) IS NOT NULL
  LOOP
    RAISE NOTICE 'Found assignment that just passed release date: % (class: %, assignment: %, release_date UTC: %)',
      assignment_record.assignment_id,
      assignment_record.class_slug,
      assignment_record.assignment_slug,
      assignment_record.release_date AT TIME ZONE 'UTC';

    -- Call the edge function to create all repos for this assignment
    PERFORM public.create_all_repos_for_assignment(
      assignment_record.course_id,
      assignment_record.assignment_id
    );
    PERFORM public.requeue_uncreated_repositories(assignment_record.assignment_id);
  END LOOP;

  RAISE NOTICE 'Finished checking assignment release dates';
END;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 4. RPCs for the assignment form
-- ---------------------------------------------------------------------------------------------
create or replace function public.get_assignment_config_health(p_assignment_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_a record;
begin
  select a.id, a.class_id, a.repo_mode, a.template_repo, a.source_assignment_id, a.release_date
    into v_a
    from public.assignments a
   where a.id = p_assignment_id;
  if not found then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  -- Whoever may open the edit page: admins, or holders of manage_assignments in the class (#1010).
  if not (
    exists (select 1 from public.user_privileges up where up.user_id = auth.uid() and up.role = 'admin')
    or v_a.class_id in (select public.user_class_ids_with_capability('manage_assignments'))
  ) then
    raise exception 'Not authorized to view this assignment''s configuration'
      using errcode = 'insufficient_privilege';
  end if;

  return (
    select jsonb_build_object(
      'missing_repo_source',
        not public.assignment_has_repo_source(v_a.repo_mode, v_a.template_repo, v_a.source_assignment_id),
      -- Students see an assignment without a release date.
      'released', coalesce(v_a.release_date <= now(), true),
      'group_count', (select count(*) from public.assignment_groups g where g.assignment_id = v_a.id),
      'repos_ready', count(*) filter (where r.is_github_ready),
      'repos_failed', count(*) filter (where not r.is_github_ready and r.creation_error is not null),
      'repos_pending', count(*) filter (where not r.is_github_ready and r.creation_error is null),
      'submission_count', (select count(*) from public.submissions s where s.assignment_id = v_a.id)
    )
    from public.repositories r
    where r.assignment_id = v_a.id
  );
end;
$$;

comment on function public.get_assignment_config_health(bigint) is
  'Whether an assignment is set to create repositories without a source, and how many groups, repositories (by state) and submissions it has. submission_count includes inactive submissions. Requires manage_assignments.';

revoke all on function public.get_assignment_config_health(bigint) from public, anon;
grant execute on function public.get_assignment_config_health(bigint) to authenticated;

create or replace function public.cleanup_unprovisioned_repositories(p_assignment_id bigint)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_class_id bigint;
  v_repo_mode public.assignment_repo_mode;
  v_queued text[];
  v_locked bigint[];
  v_ids bigint[];
begin
  select a.class_id into v_class_id from public.assignments a where a.id = p_assignment_id;
  if not found then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  -- manage_student_repositories in the class, as for the other ways to delete repository rows
  -- (cleanup_individual_repositories_for_assignment) and for Retry (retry_repository_creation).
  if v_class_id not in (select public.user_class_ids_with_capability('manage_student_repositories')) then
    raise exception 'Not authorized to remove repositories for this assignment'
      using errcode = 'insufficient_privilege';
  end if;

  -- Hold the mode still. enqueue_github_create_repo takes FOR SHARE on this row, so a job being queued commits
  -- first and is seen below, and a later one finds a mode that creates no repositories.
  select a.repo_mode into v_repo_mode from public.assignments a where a.id = p_assignment_id for no key update;
  if v_repo_mode not in ('none', 'no_submission') then
    raise exception 'This assignment still creates repositories. Switch it to a configuration without repositories first.'
      using errcode = 'check_violation';
  end if;

  -- Lock first, then choose in a new statement: a submission or a finished job that got there before the lock
  -- is visible to it. SKIP LOCKED, because reconcile_stuck_repo_creations() locks repositories before the
  -- assignment, so waiting here could deadlock. A row that is locked is in use, so it stays.
  select array_agg(l.id) into v_locked
    from (select r.id from public.repositories r where r.assignment_id = p_assignment_id for update skip locked) l;

  -- "Not ready" does not mean "not on GitHub". The worker creates the repository and gives the student access
  -- before it records is_github_ready and synced_repo_sha, and that last write can fail. Such a row looks like
  -- any other failed one, and it is the only link to a repository that may hold student work.
  --
  -- So a row is removed only when creation cannot have reached GitHub:
  --   * every create_repo job that ended for it had no source. The worker files each dead-lettered job, and a
  --     job that succeeds sets synced_repo_sha. This is the proof.
  --   * the recorded error still says so. The null template of #1282 was a TypeError ("Cannot read properties of
  --     null (reading 'split')"), which the worker files with the job only. The row gets the reconciler's
  --     dead-letter text. Code that creates the repository without a job clears the error first.
  -- A row with no attempt and no error stays too: the functions that call GitHub directly insert the row without
  -- an attempt time, so that is what their half-finished creations look like.
  -- Forgejo rows stay: forgejo-reconciler adds the row before the repository and files no job.
  v_queued := public.repo_ids_with_queued_create();
  select array_agg(r.id) into v_ids
    from public.repositories r
    join (select d.envelope->>'repo_id' as repo_id
            from public.async_worker_dlq_messages d
           where d.class_id = v_class_id and d.method = 'create_repo'
           group by 1
          having bool_and(public.repo_source_name(
                   coalesce(d.envelope->'args'->>'sourceRepo', d.envelope->'args'->>'templateRepo')) is null)
         ) sourceless on sourceless.repo_id = r.id::text
   where r.id = any (v_locked)
     and r.git_provider = 'github'
     and not r.is_github_ready
     and r.synced_repo_sha is null
     and (r.creation_error like 'Repository creation failed and the job was dead-lettered%'
          or r.creation_error like 'This assignment has no handout repository, so there is nothing to create%'
          or r.creation_error like 'This assignment forks student repositories from an earlier assignment, but no earlier assignment is chosen, so there is nothing to create%'
          or r.creation_error like 'Cannot create %: the assignment has no handout or source repository%')
     and r.id::text <> all (v_queued)
     and not exists (select 1 from public.submissions s where s.repository_id = r.id)
     and not exists (select 1 from public.repository_check_runs c where c.repository_id = r.id)
     and not exists (select 1 from public.workflow_events w where w.repository_id = r.id);

  if v_ids is null then
    return 0;
  end if;
  -- Never deletes submissions: one that still points at a row makes this raise 23503 and undo everything.
  return public.delete_repository_rows(v_ids);
end;
$$;

comment on function public.cleanup_unprovisioned_repositories(bigint) is
  'Remove the GitHub repositories rows of an assignment that no longer creates repositories, where every creation job failed for lack of a handout or source repository. Keeps every other row, because its repository may exist on GitHub. Requires manage_student_repositories and repo_mode none/no_submission. Returns the number removed.';

revoke all on function public.cleanup_unprovisioned_repositories(bigint) from public, anon;
grant execute on function public.cleanup_unprovisioned_repositories(bigint) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 5. Refuse an update that newly leaves an assignment without a source
-- ---------------------------------------------------------------------------------------------
-- Refused when the row after the update has no source and is released, unless that was already true before it. So
-- a broken assignment can still be edited and repaired. Students see an assignment without a release date, so it
-- counts as released.
--
-- Groups don't matter here. An instructor may form groups first and switch to a handout later, and the handout is
-- created by a job that runs after that switch is saved.
--
-- Updates only. An insert is the creation window: a handout is named after the assignment, so it can only be
-- created once the row exists. enqueue_assignment_repo_setup (GitHub), assignment-create-handout-repo (Forgejo)
-- and `assignments copy` all set template_repo afterwards, and the assignment may be inserted already released.
-- Until then the functions above create no student repositories, and they do so when template_repo is set.
--
-- An update that queues its own handout is allowed too. The edit page lets an instructor switch an assignment
-- without repositories to a template mode, and its form has no template_repo field. In the same transaction,
-- enqueue_assignment_repo_setup_on_repo_mode_change (AFTER UPDATE, 20261221040100) queues the GitHub handout job.
-- The job sets template_repo, and check_assignment_for_repo_creation then creates the repositories. The test
-- below repeats the conditions under which that trigger and enqueue_assignment_repo_setup() queue the job:
--   * the switch is from none/no_submission to template_only_staff or template_with_student_forks;
--   * skip_repo_setup is off;
--   * the assignment is not on Forgejo. Its handout comes from assignment-create-handout-repo, which only the
--     new-assignment page and the Retry button call;
--   * the course has a GitHub organization. Without one, the setup row is marked failed and nothing is queued;
--   * no handout setup row is ready. The trigger skips a ready row.
-- A fork needs its source assignment, which no job sets, so this doesn't apply to fork_from_prior_assignment.
create or replace function public.assignments_require_repo_source()
returns trigger
language plpgsql
-- Definer, so that the classes and assignment_repo_setup reads below see the rows whatever the caller's RLS.
security definer
set search_path = ''
as $$
declare
  v_was_released boolean := old.release_date is null or old.release_date <= now();
begin
  if new.release_date > now()
     or public.assignment_has_repo_source(new.repo_mode, new.template_repo, new.source_assignment_id) then
    return new;
  end if;
  -- Already released without a source.
  if v_was_released
     and not public.assignment_has_repo_source(old.repo_mode, old.template_repo, old.source_assignment_id) then
    return new;
  end if;
  -- The handout job is queued by this update.
  if old.repo_mode in ('none', 'no_submission')
     and new.repo_mode in ('template_only_staff', 'template_with_student_forks')
     and new.git_provider <> 'forgejo'
     and not new.skip_repo_setup
     and exists (select 1 from public.classes c where c.id = new.class_id and nullif(c.github_org, '') is not null)
     and not exists (select 1 from public.assignment_repo_setup s
                      where s.assignment_id = new.id and s.kind = 'handout' and s.state = 'ready') then
    return new;
  end if;

  if new.repo_mode = 'fork_from_prior_assignment' then
    if v_was_released then
      raise exception 'This assignment is already released, and after this change it would fork student repositories from an earlier assignment without one being chosen. Choose the assignment to fork from, or a configuration without repositories.'
        using errcode = 'check_violation';
    end if;
    raise exception 'This assignment forks student repositories from an earlier assignment, but no earlier assignment is chosen, so it can''t be released. Choose the assignment to fork from, or a configuration without repositories.'
      using errcode = 'check_violation';
  end if;
  if v_was_released then
    raise exception 'This assignment is already released, and after this change it would create student repositories with no handout repository to create them from. Choose a configuration without repositories, or move the release date to the future, save, and release the assignment once its handout exists.'
      using errcode = 'check_violation';
  end if;
  raise exception 'This assignment creates student repositories but has no handout repository, so it can''t be released. Choose a configuration without repositories, or move the release date to the future, save, and release the assignment once its handout exists.'
    using errcode = 'check_violation';
end;
$$;

comment on function public.assignments_require_repo_source() is
  'Refuses an assignments update that newly leaves a released assignment set to create repositories with no handout or source assignment and no handout job coming (#1282). Inserts, updates to an assignment already in that state, and a switch from no repositories to a template mode that queues the GitHub handout job are allowed.';

revoke all on function public.assignments_require_repo_source() from public, anon, authenticated;

drop trigger if exists assignments_require_repo_source on public.assignments;
create trigger assignments_require_repo_source
  before update of repo_mode, template_repo, source_assignment_id, release_date on public.assignments
  for each row
  when (
    old.repo_mode is distinct from new.repo_mode
    or old.template_repo is distinct from new.template_repo
    or old.source_assignment_id is distinct from new.source_assignment_id
    or old.release_date is distinct from new.release_date
  )
  execute function public.assignments_require_repo_source();

RESET lock_timeout;
