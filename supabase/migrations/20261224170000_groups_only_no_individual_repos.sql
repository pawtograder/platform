-- #1195: Stop creating individual repositories (and auto-provisioned individual
-- manual submissions) for ungrouped students on groups-only (`group_config = 'groups'`)
-- assignments, and reject non-group submissions from students on groups-only
-- upload and PR assignments.
--
-- Background:
--   1. `create_all_repos_for_assignment_internal` ran its "Enqueue individual repos
--      for students not in groups" loop unconditionally, without checking
--      `a.group_config`. On a `group_config = 'groups'` assignment with
--      student-formed groups, almost no students are in a group at release, so
--      the whole class got solo repos (and kept them as orphans after joining a
--      group). Every trigger/RPC caller (`create_all_repos_for_assignment`,
--      `sync_repos_after_assignment_group_change`, `copy_groups_from_assignment`)
--      inherited this bug.
--   2. `create_all_manual_submissions_for_assignment` and
--      `tg_create_manual_submissions_on_enrollment` similarly auto-provisioned
--      individual 'manual' submission stubs for ungrouped students on
--      `no_submission` + `group_config = 'groups'` assignments. Staff can still
--      grade ungrouped students via `submissions_with_grades_for_assignment_nice`
--      and explicit `create_manual_submission` calls.
--   3. `create_no_repo_submission` (student file upload) and `ingest_pr_submission`
--      (PR-mode ingest) did not reject individual submissions from ungrouped
--      students when `group_config = 'groups'`.
--
-- Only the individual loops are gated. The group loops are not: an assignment
-- switched from groups to individual after its groups formed still gives those
-- groups their repository or stub, as before, because the individual loops skip
-- their members.
--
-- Fail-safe-deletes: this migration modifies functions only and NEVER deletes
-- existing production repositories or submissions.

-- ============================================================================
-- 1. create_all_repos_for_assignment_internal
--    Latest body from 20261224150000_assignment_repo_source_guards.sql (#1282), which
--    must stay: the assignment_has_repo_source() warning-and-return in place of the two
--    template/source exceptions, and the (is_github_ready or creation_error is null)
--    filter on both fork-source lookups. #1195 adds a.group_config and gates the
--    individual-repo loop on it.
-- ============================================================================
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
  v_group_config public.assignment_group_mode;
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
         a.repo_mode, a.group_config, a.source_assignment_id,
         jsonb_build_object(
           'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
         )
    into v_slug, v_org, v_template_repo, v_assignment_slug, v_latest_template_sha,
         v_repo_mode, v_group_config, v_source_assignment_id, v_branch_protection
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

  -- Enqueue individual repos for students not in groups. Not on a groups-only assignment (#1195): there a student
  -- submits from their group's repository, so a personal one is never graded. The group loop below is not gated; an
  -- assignment switched away from groups after its groups were formed still gives those groups their repositories.
  if v_group_config is distinct from 'groups' then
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
  end if;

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

revoke all on function public.create_all_repos_for_assignment_internal(bigint, bigint, boolean) from public, anon, authenticated;
grant execute on function public.create_all_repos_for_assignment_internal(bigint, bigint, boolean) to postgres, service_role;

comment on function public.create_all_repos_for_assignment_internal(bigint, bigint, boolean) is
  'Enqueue repo creation for an assignment per its repo_mode (template/fork/none) and group_config (no individual repos when group_config=groups) without auth.uid()/instructor checks; for triggers and other trusted callers. Creates nothing, with a warning, when the assignment has no handout or source assignment (#1282). Skips students/groups that already have a repository row for this assignment, keyed on identity (profile_id / assignment_group_id) to match enqueue_github_create_repo -- never on a derived repo name, which cannot converge once it diverges.';

-- ============================================================================
-- 2. create_all_manual_submissions_for_assignment & enrollment trigger
--    Latest bodies from 20260530120200_assignment-repo-config.sql. Skip
--    auto-provisioning individual manual stubs when group_config = 'groups'.
--    Staff can still grade ungrouped students explicitly via
--    create_manual_submission / create_manual_submissions_for_non_submitters.
-- ============================================================================
create or replace function public.create_all_manual_submissions_for_assignment(
  p_class_id bigint, p_assignment_id bigint
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_repo_mode public.assignment_repo_mode;
  v_group_config public.assignment_group_mode;
  v_class_id bigint;
  r_profile_id uuid;
  r_group_id bigint;
begin
  if p_assignment_id is null then
    return;
  end if;
  select a.repo_mode, a.group_config, a.class_id
    into v_repo_mode, v_group_config, v_class_id
    from public.assignments a where a.id = p_assignment_id;
  if v_repo_mode is distinct from 'no_submission' then
    return;
  end if;
  if p_class_id is not null and p_class_id <> v_class_id then
    return;
  end if;

  -- Individual stubs for students not in a group on this assignment (individual and both modes only;
  -- groups-only assignments only auto-provision stubs for formed groups, #1195).
  if v_group_config is distinct from 'groups' then
    for r_profile_id in
      select ur.private_profile_id
        from public.user_roles ur
       where ur.class_id = v_class_id
         and ur.role = 'student'
         and ur.disabled = false
         and ur.private_profile_id is not null
         and not exists (
           select 1 from public.assignment_groups_members agm
           join public.assignment_groups ag on ag.id = agm.assignment_group_id
           where ag.assignment_id = p_assignment_id and agm.profile_id = ur.private_profile_id
         )
    loop
      perform public.create_manual_submission_internal(p_assignment_id, r_profile_id, null);
    end loop;
  end if;

  -- Group stubs. Not gated on group_config: an assignment switched from groups to individual after its
  -- groups formed still gives those groups a stub, since the loop above skips their members.
  for r_group_id in
    select ag.id from public.assignment_groups ag where ag.assignment_id = p_assignment_id
  loop
    perform public.create_manual_submission_internal(p_assignment_id, null, r_group_id);
  end loop;
end;
$$;

revoke all on function public.create_all_manual_submissions_for_assignment(bigint, bigint) from public, anon, authenticated;
grant execute on function public.create_all_manual_submissions_for_assignment(bigint, bigint) to postgres, service_role;

create or replace function public.tg_create_manual_submissions_on_enrollment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r_assignment_id bigint;
begin
  if NEW.role <> 'student' or NEW.disabled = true or NEW.private_profile_id is null then
    return NEW;
  end if;
  for r_assignment_id in
    select a.id
      from public.assignments a
     where a.class_id = NEW.class_id
       and a.repo_mode = 'no_submission'
       and a.group_config is distinct from 'groups'
       and a.release_date is not null
       and a.release_date <= now()
  loop
    if not exists (
      select 1 from public.assignment_groups_members agm
      join public.assignment_groups ag on ag.id = agm.assignment_group_id
      where ag.assignment_id = r_assignment_id and agm.profile_id = NEW.private_profile_id
    ) then
      perform public.create_manual_submission_internal(r_assignment_id, NEW.private_profile_id, null);
    end if;
  end loop;
  return NEW;
end;
$$;

-- ============================================================================
-- 3. create_no_repo_submission
--    Latest body from 20261204120000_no_repo_upload_code_only.sql. Enforce
--    group_config = 'groups' so ungrouped students cannot create individual
--    file-upload submissions on groups-only assignments.
-- ============================================================================
create or replace function public.create_no_repo_submission(
  p_assignment_id bigint,
  p_files jsonb  -- array of { name, storage_key, file_size, mime_type }
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_repo_mode public.assignment_repo_mode;
  v_assignment_type public.assignment_type;
  v_group_config public.assignment_group_mode;
  v_release timestamptz;
  v_profile_id uuid;
  v_assignment_group_id bigint;
  v_submission_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  select a.class_id, a.repo_mode, a.assignment_type, a.group_config, a.release_date
    into v_class_id, v_repo_mode, v_assignment_type, v_group_config, v_release
    from public.assignments a
   where a.id = p_assignment_id;

  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  if v_repo_mode <> 'none' then
    -- 'no_submission' deliberately falls through to this branch: students
    -- cannot upload anything for that mode, instructors call
    -- create_manual_submission instead.
    raise exception 'Assignment % does not accept student uploads (repo_mode=%)', p_assignment_id, v_repo_mode;
  end if;
  -- #1459: exams, quizzes and surveys are repo_mode 'none' too, but their submission comes from
  -- somewhere else (the staff-created scan, quiz_submit, survey completion). An upload here would
  -- become the active submission and push the graded one aside.
  if v_assignment_type <> 'code' then
    raise exception 'Assignment % is a % and does not accept student uploads', p_assignment_id, v_assignment_type
      using errcode = '42501';
  end if;

  -- Must be an active student in this class.
  if not exists (
    select 1 from public.user_roles ur
    where ur.user_id = v_user_id
      and ur.class_id = v_class_id
      and ur.role = 'student'
      and ur.disabled = false
  ) then
    raise exception 'User is not an active student in class %', v_class_id;
  end if;

  if v_release is null or v_release > now() then
    raise exception 'Assignment % is not yet released', p_assignment_id;
  end if;

  -- Resolve profile / group.
  select ur.private_profile_id into v_profile_id
    from public.user_roles ur
   where ur.user_id = v_user_id and ur.class_id = v_class_id and ur.role = 'student' and ur.disabled = false
   limit 1;

  select agm.assignment_group_id into v_assignment_group_id
    from public.assignment_groups_members agm
    join public.assignment_groups ag on ag.id = agm.assignment_group_id
   where ag.assignment_id = p_assignment_id and agm.profile_id = v_profile_id
   limit 1;

  -- #1195: Groups-only assignments require the student to belong to a group to submit.
  if v_group_config = 'groups' and v_assignment_group_id is null then
    raise exception 'This assignment requires group submissions. You must be in a group to submit.'
      using errcode = '42501';
  end if;

  -- Files are registered in a second phase (attach_no_repo_submission_files)
  -- once the submission id exists, so their storage keys can be scoped to the
  -- submission and satisfy the submission-files read RLS. Reject inline files
  -- here so a caller can't persist keys that would never be readable.
  if p_files is not null and jsonb_array_length(p_files) > 0 then
    raise exception 'Pass files to attach_no_repo_submission_files after creating the submission, not to create_no_repo_submission'
      using errcode = '22023';
  end if;

  -- Create the empty active 'upload' submission (deactivating any prior active
  -- one for this scope) via the shared internal helper, so the staff
  -- "create on behalf of a student" RPC produces identical rows.
  v_submission_id := public.create_no_repo_submission_internal(p_assignment_id, v_profile_id, v_assignment_group_id);

  return v_submission_id;
end;
$$;

revoke all on function public.create_no_repo_submission(bigint, jsonb) from public, anon;
grant execute on function public.create_no_repo_submission(bigint, jsonb) to authenticated, service_role;

-- ============================================================================
-- 4. ingest_pr_submission
--    Latest body from 20260605010000_pr_submission_ingest.sql. Enforce
--    group_config = 'groups' so ungrouped students cannot ingest individual PR
--    submissions (while preserving staff test-assignment PRs).
-- ============================================================================
create or replace function public.ingest_pr_submission(
  p_assignment_id bigint,
  p_pr_repo text,
  p_pr_number integer,
  p_base_sha text default null,
  p_head_sha text default null,
  p_pr_state text default null,
  p_profile_id uuid default null,
  p_assignment_group_id bigint default null,
  p_auto_confirm boolean default true
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_class_id bigint;
  v_group_config public.assignment_group_mode;
  v_link_id bigint;
  v_link_confirmed boolean;
  v_total int;
  v_confirmed int;
  v_existing bigint;
  v_submission_id bigint;
  v_ordinal int;
begin
  if (p_profile_id is null) = (p_assignment_group_id is null) then
    raise exception 'Exactly one of p_profile_id or p_assignment_group_id must be provided';
  end if;
  if p_pr_repo is null or p_pr_number is null then
    raise exception 'p_pr_repo and p_pr_number are required';
  end if;

  select a.class_id, a.group_config
    into v_class_id, v_group_config
    from public.assignments a where a.id = p_assignment_id;
  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;

  -- #1195: Groups-only assignments reject individual student PR submissions.
  -- Staff profiles (instructor/grader/admin) remain allowed for Instructor Test Assignment.
  if v_group_config = 'groups' and p_assignment_group_id is null then
    if not exists (
      select 1
        from public.user_roles ur
       where ur.class_id = v_class_id
         and ur.private_profile_id = p_profile_id
         and ur.role in ('instructor', 'grader', 'admin')
         and ur.disabled = false
    ) then
      raise exception 'This assignment requires group submissions. You must be in a group to submit.'
        using errcode = '42501';
    end if;
  end if;

  -- Serialize concurrent ingests for this assignment + submitter so links and
  -- submission ordinals stay consistent under rapid pushes / webhook retries.
  perform pg_advisory_xact_lock(
    hashtextextended(
      format(
        'ingest_pr_submission:%s:%s:%s',
        p_assignment_id,
        coalesce(p_assignment_group_id::text, ''),
        coalesce(p_profile_id::text, '')
      ),
      0
    )
  );

  -- Record (or no-op) the candidate link for this PR.
  insert into public.submission_pr_links(
    class_id, assignment_id, profile_id, assignment_group_id, pr_repo, pr_number, confirmed
  ) values (
    v_class_id, p_assignment_id, p_profile_id, p_assignment_group_id, p_pr_repo, p_pr_number, false
  )
  on conflict (assignment_id, profile_id, assignment_group_id, pr_repo, pr_number) do nothing;

  select id, confirmed into v_link_id, v_link_confirmed
    from public.submission_pr_links
   where assignment_id = p_assignment_id
     and profile_id is not distinct from p_profile_id
     and assignment_group_id is not distinct from p_assignment_group_id
     and pr_repo = p_pr_repo
     and pr_number = p_pr_number;

  -- How many candidates does this submitter have, and is any confirmed?
  select count(*), count(*) filter (where confirmed)
    into v_total, v_confirmed
    from public.submission_pr_links
   where assignment_id = p_assignment_id
     and profile_id is not distinct from p_profile_id
     and assignment_group_id is not distinct from p_assignment_group_id;

  -- Auto-confirm the sole candidate when identification allows it.
  if p_auto_confirm and not v_link_confirmed and v_confirmed = 0 and v_total = 1 then
    update public.submission_pr_links set confirmed = true where id = v_link_id;
    v_link_confirmed := true;
  end if;

  -- Nothing to ingest until this specific PR is the confirmed one.
  if not v_link_confirmed then
    return null;
  end if;

  -- Idempotent on webhook re-delivery: a version for this head already exists.
  select id into v_existing
    from public.submissions
   where assignment_id = p_assignment_id
     and pr_number = p_pr_number
     and head_sha = p_head_sha
     and (
       (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id)
       or (p_assignment_group_id is null and profile_id = p_profile_id and assignment_group_id is null)
     )
   limit 1;
  if v_existing is not null then
    update public.submissions
       set pr_state = coalesce(p_pr_state, pr_state),
           base_sha = coalesce(p_base_sha, base_sha)
     where id = v_existing;
    return v_existing;
  end if;

  -- New version: deactivate the submitter's current active submission, including
  -- any active row in the *other* scope (per-profile vs per-group) so a student
  -- never ends up with two active submissions on one assignment.
  if p_assignment_group_id is not null then
    update public.submissions s
       set is_active = false
     where s.assignment_id = p_assignment_id
       and s.is_active = true
       and (
         s.assignment_group_id = p_assignment_group_id
         or (
           s.assignment_group_id is null
           and s.profile_id in (
             select agm.profile_id from public.assignment_groups_members agm
              where agm.assignment_group_id = p_assignment_group_id
           )
         )
       );
  else
    update public.submissions s
       set is_active = false
     where s.assignment_id = p_assignment_id
       and s.is_active = true
       and (
         (s.profile_id = p_profile_id and s.assignment_group_id is null)
         or s.assignment_group_id in (
           select agm.assignment_group_id from public.assignment_groups_members agm
            where agm.profile_id = p_profile_id
         )
       );
  end if;

  select coalesce(max(ordinal), 0) + 1 into v_ordinal
    from public.submissions
   where assignment_id = p_assignment_id
     and (
       (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id)
       or (p_assignment_group_id is null and profile_id = p_profile_id and assignment_group_id is null)
     );

  -- run_number / run_attempt mean "GitHub Actions run number / attempt" everywhere
  -- else (views, exports, the workflow-runs UI). PR-mode submissions are not backed
  -- by an Actions run, so run_number is 0 -- the same sentinel the push-direct path
  -- (`createPushDirectSubmission` in github-repo-webhook) uses. The PR number lives
  -- solely in the dedicated `pr_number` column; never overload run_number with it.
  --
  -- run_attempt carries the per-submitter version ordinal (NOT 0). In PR mode the
  -- repository is the shared UPSTREAM repo (not a per-student repo), so uniqueness
  -- is keyed per submitter by the `submissions_pr_repository_sha_run_unique` partial
  -- index (20260605010000_pr_submission_ingest.sql, Step 5): (repository, sha, run_number, run_attempt, profile_id,
  -- assignment_group_id). Keying run_attempt to the ordinal keeps successive
  -- versions of ONE submitter distinct (e.g. close a PR, reopen a new one from the
  -- same branch tip) without resurrecting the PR-number overload, while the submitter
  -- columns in the index keep DIFFERENT students from colliding on a shared head sha.
  insert into public.submissions(
    assignment_id, class_id, profile_id, assignment_group_id,
    repository, sha, head_sha, base_sha, pr_number, pr_state,
    run_attempt, run_number, ordinal, is_active, submitted_via
  ) values (
    p_assignment_id, v_class_id, p_profile_id, p_assignment_group_id,
    p_pr_repo, p_head_sha, p_head_sha, p_base_sha, p_pr_number, p_pr_state,
    v_ordinal, 0, v_ordinal, true, 'pr'
  )
  returning id into v_submission_id;

  return v_submission_id;
end;
$$;

revoke all on function public.ingest_pr_submission(bigint, text, integer, text, text, text, uuid, bigint, boolean) from public, anon, authenticated;
grant execute on function public.ingest_pr_submission(bigint, text, integer, text, text, text, uuid, bigint, boolean) to service_role;
