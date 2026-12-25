-- Follow-ups to the reviews of #815, #1531 and #1538: findings that were still open on staging at cb9ebe8d.
--
-- #815 (20261223200000_regrade-late-commits-after-extension.sql), what Promote may replace:
--   * A person's edit of a grading comment's points, rubric check or text now stamps edited_at and edited_by
--     (stamp_comment_edit), and _deadline_regrade_active_state counts an autograder annotation a person edited as
--     hand grading. The preview's grader posts the annotation again as it was, so the edit would be lost.
--   * What the instructor confirms (state_token) includes the count of grading comments, which opening a regrade
--     request on an annotation changes without changing the comment.
--   * An annotation deleted with its rubric check is not hand grading even if it had a regrade request: deleting the
--     check resolves the request, which made the annotation count and asked for an acknowledgement.
--   * A comment by someone assigned to review the submission (review_assignments) is a person's, even after their
--     user_roles row is deleted.
--   * create_regrade_request keeps a comment's fractional points as the request's initial points.
--
-- #1531: two comments in 20261224100000_assignment_groups_realtime.sql are wrong, and an applied migration cannot be
-- edited (migrate.sh refuses to deploy when an applied file's hash changes). Nothing here changes; the corrections:
--   * "Students get nothing: their group widgets do not read this cache." The student assignment page finds the
--     student's own group in that cache (the course controller's assignmentGroupsWithMembers), and nothing refreshes
--     a student's copy when someone else changes a group.
--   * "Creating a trigger locks its table against writes." Its DROP TRIGGER IF EXISTS statements take ACCESS
--     EXCLUSIVE even when the trigger does not exist, so while each waits (up to 5 seconds) and until that deploy
--     committed, reads of the table were blocked too.
--
-- #1538 (20261224150000_assignment_repo_source_guards.sql), assignments without a repository source:
--   * A released Forgejo assignment may switch from no repositories to template_only_staff again.
--   * reconcile_stuck_repo_creations waits for a save of the assignment in flight before it parks or queues a row.
--   * requeue_uncreated_repositories leaves the own row of someone no longer enrolled as a student.
--   * retry_repository_creation queues nothing when a create job for the row is still queued.
--
-- stamp_comment_edit is new. Every other function below is redefined from its newest body on staging, named above it.
--
-- Creating the triggers at the end takes SHARE ROW EXCLUSIVE locks on the three comment tables: it waits for open
-- writes and holds new ones (not reads) until the deploy commits. Deploy (charts/pawtograder/images/migrations/
-- migrate.sh) runs this file with psql --single-transaction, so SET LOCAL lasts until then. Give up after 5 seconds
-- and fail the deploy rather than queue writes behind a long transaction.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. A person's edit of a grading comment leaves a mark
-- ---------------------------------------------------------------------------------------------
-- The grading page writes a comment's check, points and text straight to the table as the signed-in user, and set
-- neither edited_at nor edited_by. Nothing else stamped them, so an edit could not be told from what the comment's
-- author posted. This stamps both when a person changes any of the three on a comment that is not deleted.
--
-- "A person" is current_user = authenticated: a write through the API. The other writers of these columns are not a
-- person editing this comment, and none of them runs as authenticated: the rubric editor copying a check's new points
-- onto its comments and deleting them with the check (update_rubric_full_with_report), a regrade decision
-- (update_regrade_request_status) and the CLI import (cli_import_submission_comments_batch) are SECURITY DEFINER, so
-- current_user is their owner, and edge functions run as service_role. Deletions are left alone: they set deleted_at,
-- and the deleting paths keep their own edited_at (update_rubric_full_with_report sets it equal to deleted_at).
--
-- Invoker rights, because current_user is the test. The user_roles read is the caller's own row, which RLS shows
-- them. Trigger functions need no EXECUTE grant: PostgreSQL does not check it when a trigger fires.
create or replace function public.stamp_comment_edit()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  new.edited_at := now();
  -- The profile the person grades as in this class, as update_rubric_full_with_report records it.
  new.edited_by := coalesce(
    (select ur.private_profile_id
       from public.user_roles ur
      where ur.user_id = auth.uid() and ur.class_id = new.class_id and not ur.disabled
      order by ur.id
      limit 1),
    new.edited_by);
  return new;
end;
$$;

comment on function public.stamp_comment_edit() is
  'BEFORE UPDATE trigger on the three grading comment tables: when a signed-in user (current_user authenticated) changes a live comment''s points, rubric_check_id or comment text, sets edited_at to now() and edited_by to their private profile in the class. SECURITY DEFINER writers and service_role are not stamped.';

revoke all on function public.stamp_comment_edit() from public, anon, authenticated;

-- _deadline_regrade_active_state: from 20261223200000_regrade-late-commits-after-extension.sql.
--
-- The active submission a promotion for this student or group would replace.
--
-- Hand grading leaves out the autograder's annotations. autograder-submit-feedback
-- (insertComments) writes them as grading comments by the author the grader
-- names: a profile of that name in the class, or a new private profile that no
-- user holds. A person's comment always has an author they hold
-- (authorizeforprofile(author) in the comment insert policies), so a comment
-- whose author no user_roles row holds, and who is not assigned to review the
-- submission, is the autograder's.
--
-- An annotation a person has acted on is hand grading, because the preview's
-- grader posts it again as it was: one a person deleted (the grading page and
-- a CLI comment import in sync mode set only deleted_at), one a person edited
-- (its points, rubric check or text; stamp_comment_edit sets edited_at), or one
-- with a regrade request past draft (resolving it can change its points).
-- Deleting a rubric check deletes every comment on it in one statement that
-- also sets edited_at to the same time and clears rubric_check_id; the check is
-- gone for the preview too, so those deletions are not hand grading, even of an
-- annotation with a regrade request (the deletion resolves it). Hand-graded
-- points count what a person changed: a deleted annotation's points, and a
-- regraded one's change from its initial points.
--
-- Four cases come out wrong:
--  * An edit made before 20261225100000 left no mark, so it still counts as the
--    autograder's.
--  * An edited annotation counts as a grading comment, but its change in points
--    is not in the hand-graded points: the points it was posted with are not
--    kept.
--  * Annotations by an author named like an enrolled person count as hand
--    grading.
--  * A staff member's comments count as the autograder's once their
--    user_roles row is deleted (an enrollment sync that removes them), unless
--    they were assigned to review the submission.
create or replace function public._deadline_regrade_active_state(
  p_assignment_id bigint, p_profile_id uuid, p_assignment_group_id bigint
) returns table (
  submission_id bigint,
  score numeric,
  autograder_score numeric,
  released boolean,
  completed boolean,
  -- The review total less the autograder's tests and annotations: hand grading,
  -- tweak and individual adjustments.
  hand_points numeric,
  -- Grading comments, not counting the autograder's annotations unless a
  -- person deleted or edited one or a regrade request was opened on it.
  comment_count integer,
  pushed_at timestamptz,
  hand_graded boolean,
  -- Individual adjustments (per_student_tweaks) that are numbers other than 0.
  student_tweak_count integer,
  -- What the instructor confirms: changes whenever the review, its release or
  -- completion, its total or adjustments, a group member's line or which
  -- member an assign-to-student part belongs to, any grading comment
  -- changes (annotations included), or the count of grading comments does.
  -- apply_deadline_regrade compares it with the one the page showed.
  state_token text,
  -- Each group member's released line (per_student_grading_totals).
  per_student_totals jsonb
)
language sql
stable
set search_path = public, pg_temp
as $$
  with active as (
    select s.id
    from public.submissions s
    where s.assignment_id = p_assignment_id
      and s.is_active
      and (
        (p_assignment_group_id is not null and s.assignment_group_id = p_assignment_group_id)
        or (p_assignment_group_id is null and s.profile_id = p_profile_id and s.assignment_group_id is null)
      )
    order by s.id desc
    limit 1
  ),
  comments as (
    select x.*,
           not exists (
             select 1 from public.user_roles ur
             where ur.private_profile_id = x.author or ur.public_profile_id = x.author
           )
           -- Nor a person assigned to review this submission, whose user_roles
           -- row may since have been deleted.
           and not exists (
             select 1 from public.review_assignments ra
             where ra.submission_id = a.id and ra.assignee_profile_id = x.author
           ) as annotation,
           rr.regraded is not null as regraded,
           rr.initial_points
    from active a
    cross join lateral (
      select c.author, c.submission_review_id, c.rubric_check_id, c.points, c.deleted_at, c.edited_at,
             c.regrade_request_id, greatest(c.created_at, c.updated_at, c.edited_at, c.deleted_at) as changed_at
      from public.submission_comments c where c.submission_id = a.id
      union all
      select c.author, c.submission_review_id, c.rubric_check_id, c.points, c.deleted_at, c.edited_at,
             c.regrade_request_id, greatest(c.created_at, c.updated_at, c.edited_at, c.deleted_at)
      from public.submission_file_comments c where c.submission_id = a.id
      union all
      select c.author, c.submission_review_id, c.rubric_check_id, c.points, c.deleted_at, c.edited_at,
             c.regrade_request_id, greatest(c.created_at, c.updated_at, c.edited_at, c.deleted_at)
      from public.submission_artifact_comments c where c.submission_id = a.id
    ) x
    left join lateral (
      select true as regraded, r.initial_points
      from public.submission_regrade_requests r
      where r.id = x.regrade_request_id and r.status <> 'draft'
    ) rr on true
  ),
  classified as (
    select c.*,
           c.annotation
             -- Not deleted with its rubric check, whatever a regrade request did to it.
             and not (c.deleted_at is not null and c.rubric_check_id is null
                      and c.edited_at is not distinct from c.deleted_at)
             and (c.regraded
                  or c.deleted_at is not null
                  -- Edited by a person (stamp_comment_edit).
                  or c.edited_at is not null) as touched
    from comments c
  )
  select
    s.id,
    public._deadline_regrade_submission_score(s.id),
    (select gr.score from public.grader_results gr
     where gr.submission_id = s.id and gr.rerun_for_submission_id is null
     order by gr.id desc limit 1),
    coalesce(sr.released, false),
    sr.completed_at is not null,
    sr.total_score - sr.total_autograde_score - ag.points,
    cm.n,
    public._deadline_regrade_submission_pushed_at(s.id),
    coalesce(sr.released, false) or sr.completed_at is not null or cm.n > 0 or coalesce(sr.tweak, 0) <> 0
      or tw.n > 0,
    tw.n,
    -- Times as epoch seconds: format('%s') of a timestamptz depends on the
    -- session's TimeZone and DateStyle.
    -- cm.n: opening a regrade request on an annotation makes it hand grading
    -- without changing the comment.
    md5(format('%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s',
      s.id, sr.id, coalesce(sr.released, false), extract(epoch from sr.completed_at), sr.total_score, sr.tweak,
      sr.per_student_tweaks, sr.per_student_grading_totals, sr.rubric_part_student_assignments,
      cm.n_all, extract(epoch from cm.last_change), cm.n)),
    sr.per_student_grading_totals
  from active a
  join public.submissions s on s.id = a.id
  left join public.submission_reviews sr on sr.id = s.grading_review_id
  cross join lateral (
    select count(*) filter (where (x.deleted_at is null and not x.annotation) or x.touched)::integer as n,
           count(*) filter (where x.deleted_at is null)::integer as n_all,
           max(x.changed_at) as last_change
    from classified x
  ) cm
  -- What the annotations add to the review total as the autograder posted
  -- them: each criterion's score with the people's comments and the
  -- annotations (a deleted one included, a regraded one at its initial
  -- points), less its score with the people's comments alone, scored the way
  -- _submission_review_recompute_scores scores a criterion. (The total's cap
  -- at the assignment's points and floor at 0 are not taken into account.)
  cross join lateral (
    select coalesce(sum(
      case
        when cr.is_deduction_only then greatest(-p.all_points, -cr.total_points)
        when cr.is_additive then least(p.all_points, cr.total_points)
        else greatest(cr.total_points - p.all_points, 0)
      end
      - case
        when cr.is_deduction_only then greatest(-p.hand_points, -cr.total_points)
        when cr.is_additive then least(p.hand_points, cr.total_points)
        else greatest(cr.total_points - p.hand_points, 0)
      end), 0) as points
    from (
      select ch.rubric_criteria_id,
             coalesce(sum(case when x.touched then coalesce(x.initial_points, x.points) else x.points end), 0)
               as all_points,
             coalesce(sum(x.points) filter (where not x.annotation), 0) as hand_points
      from classified x
      join public.rubric_checks ch on ch.id = x.rubric_check_id
      where x.submission_review_id = sr.id and (x.deleted_at is null or x.touched)
      group by ch.rubric_criteria_id
      having bool_or(x.annotation)
    ) p
    join public.rubric_criteria cr on cr.id = p.rubric_criteria_id and cr.rubric_id = sr.rubric_id
  ) ag
  -- The recompute adds every map entry that casts to a finite number; count
  -- the ones that change a score (not empty, not zero, not junk).
  cross join lateral (
    select count(*)::integer as n
    from jsonb_each(case when jsonb_typeof(sr.per_student_tweaks) = 'object'
                         then sr.per_student_tweaks else '{}'::jsonb end) e
    where trim(e.value #>> '{}') ~ '^[+-]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][+-]?[0-9]+)?$'
      and trim(e.value #>> '{}') !~ '^[+-]?0*[.]?0*([eE][+-]?[0-9]+)?$'
  ) tw;
$$;

revoke all on function public._deadline_regrade_active_state(bigint, uuid, bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. A regrade request keeps the comment's fractional points
-- ---------------------------------------------------------------------------------------------
-- create_regrade_request: from 20251213193759_add-regrade-deadline.sql. Only comment_points changes, from integer
-- to numeric. Comment points and initial_points are numeric (20251213194246), but the integer variable rounded a
-- 2.5-point comment's initial points to 3. The request showed the wrong starting points, and
-- _deadline_regrade_active_state, which scores a regraded annotation at its initial points, reported half a point of
-- hand grading nobody gave. Requests made before this keep their rounded initial_points.
CREATE OR REPLACE FUNCTION public.create_regrade_request(
    private_profile_id uuid,
    submission_file_comment_id bigint DEFAULT NULL,
    submission_comment_id bigint DEFAULT NULL,
    submission_artifact_comment_id bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
    comment_submission_id bigint;
    comment_submission_review_id bigint;
    comment_class_id bigint;
    comment_assignment_id bigint;
    comment_author_id uuid;
    comment_points numeric;
    comment_regrade_request_id bigint;
    param_count int;
    new_regrade_request_id bigint;
    grading_rubric_id bigint;
    assignment_regrade_deadline timestamptz;
begin
    -- Count how many non-null parameters were provided
    param_count := 0;
    if submission_file_comment_id is not null then
        param_count := param_count + 1;
    end if;
    if submission_comment_id is not null then
        param_count := param_count + 1;
    end if;
    if submission_artifact_comment_id is not null then
        param_count := param_count + 1;
    end if;
    
    -- Exactly one parameter must be provided
    if param_count != 1 then
        raise exception 'Exactly one comment ID must be provided';
    end if;
    
    -- Get submission info based on which comment type was provided
    if submission_file_comment_id is not null then
        select sfc.submission_id, sfc.submission_review_id, sfc.class_id, sfc.author, s.assignment_id, sfc.points, sfc.regrade_request_id
        into comment_submission_id, comment_submission_review_id, comment_class_id, comment_author_id, comment_assignment_id, comment_points, comment_regrade_request_id
        from public.submission_file_comments sfc
        inner join public.submissions s on s.id = sfc.submission_id
        where sfc.id = submission_file_comment_id;

        if not found then
            raise exception 'Submission file comment not found';
        end if;

        if comment_regrade_request_id is not null then
            raise exception 'A regrade request already exists for this comment';
        end if;
    elsif submission_comment_id is not null then
        select sc.submission_id, sc.submission_review_id, sc.class_id, sc.author, s.assignment_id, sc.points, sc.regrade_request_id
        into comment_submission_id, comment_submission_review_id, comment_class_id, comment_author_id, comment_assignment_id, comment_points, comment_regrade_request_id
        from public.submission_comments sc
        inner join public.submissions s on s.id = sc.submission_id
        where sc.id = submission_comment_id;

        if not found then
            raise exception 'Submission comment not found';
        end if;

        if comment_regrade_request_id is not null then
            raise exception 'A regrade request already exists for this comment';
        end if;
    elsif submission_artifact_comment_id is not null then
        select sac.submission_id, sac.submission_review_id, sac.class_id, sac.author, s.assignment_id, sac.points, sac.regrade_request_id
        into comment_submission_id, comment_submission_review_id, comment_class_id, comment_author_id, comment_assignment_id, comment_points, comment_regrade_request_id
        from public.submission_artifact_comments sac
        inner join public.submissions s on s.id = sac.submission_id
        where sac.id = submission_artifact_comment_id;

        if not found then
            raise exception 'Submission artifact comment not found';
        end if;

        if comment_regrade_request_id is not null then
            raise exception 'A regrade request already exists for this comment';
        end if;
    end if;
    
    -- Check authorization for the submission
    if not public.authorize_for_submission(comment_submission_id) then
        raise exception 'Unauthorized access to submission';
    end if;

    if not public.authorizeforprofile(private_profile_id) then
        raise exception 'Unauthorized access to profile';
    end if;
    
    -- Check if regrade deadline has passed
    select a.regrade_deadline
    into assignment_regrade_deadline
    from public.assignments a
    where a.id = comment_assignment_id;
    
    -- If regrade_deadline is set (not null), check if we're past the deadline
    if assignment_regrade_deadline is not null then
        if now() > assignment_regrade_deadline then
            raise exception 'The regrade request deadline has passed. Regrade requests were due by %.', 
                to_char(assignment_regrade_deadline, 'Mon DD, YYYY at HH12:MI AM TZ');
        end if;
    end if;
    
    -- Create the regrade request
    insert into public.submission_regrade_requests (
        submission_id,
        class_id,
        assignment_id,
        created_by,
        assignee,
        status,
        submission_file_comment_id,
        submission_comment_id,
        submission_artifact_comment_id,
        initial_points
    ) values (
        comment_submission_id,
        comment_class_id,
        comment_assignment_id,
        private_profile_id,
        comment_author_id,
        'draft',
        submission_file_comment_id,
        submission_comment_id,
        submission_artifact_comment_id,
        comment_points
    ) returning id into new_regrade_request_id;
    
    -- Update the comment with the regrade request ID
    if submission_file_comment_id is not null then
        update public.submission_file_comments
        set regrade_request_id = new_regrade_request_id
        where id = submission_file_comment_id;
    elsif submission_comment_id is not null then
        update public.submission_comments
        set regrade_request_id = new_regrade_request_id
        where id = submission_comment_id;
    elsif submission_artifact_comment_id is not null then
        update public.submission_artifact_comments
        set regrade_request_id = new_regrade_request_id
        where id = submission_artifact_comment_id;
    end if;
    
    return new_regrade_request_id;
end;
$function$;

REVOKE ALL ON FUNCTION public.create_regrade_request(uuid, bigint, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_regrade_request(uuid, bigint, bigint, bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. A released Forgejo assignment may switch from no repositories to a template handout
-- ---------------------------------------------------------------------------------------------
-- assignments_require_repo_source: from 20261224150000_assignment_repo_source_guards.sql. It allowed a released
-- assignment without repositories to switch to a template mode only when that update queues the GitHub handout job,
-- so on Forgejo the switch was refused with "already released": the instructor had to move the release date to the
-- future, save, click Retry and release again. On staging before 20261224150000 the switch saved, and the setup
-- panel showed the missing Forgejo handout with a Retry button, which calls assignment-create-handout-repo. That is
-- allowed again for template_only_staff, the only mode Forgejo creates a handout for. Until Retry runs, every path
-- that queues repository work skips an assignment without a source, as for a new assignment. The allowance now
-- reads:
--   * the switch is from none/no_submission and no handout setup row is ready; and
--   * on GitHub, to template_only_staff or template_with_student_forks with skip_repo_setup off and a GitHub
--     organization on the course (the conditions under which enqueue_assignment_repo_setup_on_repo_mode_change
--     queues the job); or on Forgejo, to template_only_staff.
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
  -- The handout comes after this update: on GitHub a job this update queues, on Forgejo the Retry button.
  if old.repo_mode in ('none', 'no_submission')
     and not exists (select 1 from public.assignment_repo_setup s
                      where s.assignment_id = new.id and s.kind = 'handout' and s.state = 'ready')
     and ((new.git_provider <> 'forgejo'
           and new.repo_mode in ('template_only_staff', 'template_with_student_forks')
           and not new.skip_repo_setup
           and exists (select 1 from public.classes c
                        where c.id = new.class_id and nullif(c.github_org, '') is not null))
          or (new.git_provider = 'forgejo' and new.repo_mode = 'template_only_staff')) then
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
  'Refuses an assignments update that newly leaves a released assignment set to create repositories with no handout or source assignment and no handout coming (#1282). Inserts, updates to an assignment already in that state, a switch from no repositories to a template mode that queues the GitHub handout job, and a Forgejo switch from no repositories to template_only_staff (its handout comes from the Retry button) are allowed.';

revoke all on function public.assignments_require_repo_source() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 4. The reconciler waits for a save that sets the handout
-- ---------------------------------------------------------------------------------------------
-- reconcile_stuck_repo_creations: from 20261020150000_assignment_git_provider.sql. A save that sets the handout or the
-- release date holds the assignment while requeue_uncreated_repositories() (20261224150000) queues its never-created
-- rows, and it skips a row another transaction has locked. The reconciler read the assignment without a lock, inside
-- enqueue_create_repo_for_repository. Running during such a save, it could read the assignment from before it, park a
-- row with a "no handout" error that the save had just made untrue, and hold the row so that the save's requeue
-- skipped it. The row then stayed failed, with a wrong message, until someone clicked Retry.
--
-- Now each stale row first takes FOR SHARE on its assignment, the lock enqueue_github_create_repo takes anyway, which
-- waits for the save to commit. Then the row is read again: a row the save queued has a new updated_at, so it is no
-- longer stale and is left to its job. The save never waits on the reconciler's rows, so there is no lock cycle.
--
-- One window remains. The two bulk UPDATEs at the start park rows that ran out of attempts or whose job was
-- dead-lettered, and hold them until the reconciler commits. A save that sets the handout meanwhile skips them, so
-- they keep that error until Retry. Since 20261224150000 a row without a source is parked rather than queued, so it
-- no longer runs out of attempts or reaches the dead-letter queue for lack of a handout: apart from rows left from
-- before that migration, a row those UPDATEs park failed for another reason.
create or replace function public.reconcile_stuck_repo_creations(p_stale_minutes integer default 15)
returns integer language plpgsql security definer set search_path = public as $$
declare
  r record; v_count integer := 0; v_max_attempts constant integer := 8;
  v_max_backoff_doublings constant integer := 5;  -- caps the interval at 32x p_stale_minutes
  v_inflight_repo_ids text[];
begin
  v_inflight_repo_ids := public.repo_ids_with_queued_create();
  update public.repositories rp set creation_error = format(
           'Repository creation did not succeed after %s automatic attempts. Check the assignment template repository and GitHub org configuration, then use Retry.',
           v_max_attempts) from public.assignments a where a.id = rp.assignment_id and rp.is_github_ready = false
     and rp.git_provider = 'github' and rp.creation_error is null and rp.creation_attempts >= v_max_attempts
     and rp.id::text <> all (v_inflight_repo_ids) and rp.updated_at < now() - make_interval(
           mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
     and a.repo_mode not in ('none', 'no_submission');
  update public.repositories rp
     set creation_error = 'Repository creation failed and the job was dead-lettered, so automatic retries have stopped. Check the assignment template repository and GitHub org configuration (a private template needs org permission to be forked), then use Retry.'
    from public.assignments a where a.id = rp.assignment_id and rp.is_github_ready = false and rp.git_provider = 'github'
     and rp.creation_error is null and rp.last_creation_attempt_at is not null and rp.id::text <> all (v_inflight_repo_ids)
     and a.repo_mode not in ('none', 'no_submission') and exists ( select 1 from public.repo_ids_with_dead_lettered_create() d
            where d.repo_id = rp.id::text and d.dead_lettered_at >= rp.last_creation_attempt_at );
  for r in
    select rp.id, rp.assignment_id from public.repositories rp join public.assignments a on a.id = rp.assignment_id
      join public.classes c on c.id = rp.class_id where rp.is_github_ready = false and rp.git_provider = 'github'
       and rp.creation_error is null and rp.creation_attempts < v_max_attempts and a.repo_mode not in ('none', 'no_submission') and (
         public.is_class_active(c.archived, c.end_date) or rp.last_creation_attempt_at > now() - interval '7 days' )
       and rp.id::text <> all (v_inflight_repo_ids) and rp.updated_at < now() - make_interval(
             mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
  loop
    begin
      -- Wait for a save of the assignment that is in flight, then look at the row again (see above).
      perform 1 from public.assignments where id = r.assignment_id for share;
      if not exists (
        select 1 from public.repositories rp
         where rp.id = r.id and rp.is_github_ready = false and rp.creation_error is null
           and rp.creation_attempts < v_max_attempts
           and rp.updated_at < now() - make_interval(
                 mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )) then
        continue;
      end if;
      perform public.enqueue_create_repo_for_repository(r.id);
      v_count := v_count + 1;
    exception
      when others then
        raise warning 'reconcile: failed to enqueue repository %: %', r.id, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$$;


REVOKE ALL ON FUNCTION public.reconcile_stuck_repo_creations(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_stuck_repo_creations(integer) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. The late-handout catch-up leaves the own row of someone who is no longer a student
-- ---------------------------------------------------------------------------------------------
-- requeue_uncreated_repositories: from 20261224150000_assignment_repo_source_guards.sql, plus ur.role = 'student'.
-- A never-created row of a student who has since become a TA was queued again, though
-- create_all_repos_for_assignment_internal makes repositories for students only.
--
-- A student's own row is now queued when the student is enrolled as a student, the enrollment is not disabled, the
-- assignment is not groups-only, and the student is in no group for it. That is what
-- create_all_repos_for_assignment_internal requires, with two differences:
--   * On staging it still creates a student's own repository on a groups-only assignment; #1537 stops that. Until
--     #1537 lands, such an assignment can show failed own rows left by this next to new ones create_all made.
--   * It also requires the student's GitHub username. This doesn't, and enqueue_create_repo_for_repository queues
--     the row with no collaborator, as it did before 20261224150000.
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
                          where ur.private_profile_id = r.profile_id and ur.class_id = r.class_id
                            and ur.role = 'student' and not ur.disabled)))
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
  'Queue again the GitHub repositories of a released assignment that have a row but were never created. Skips a student''s own row on a groups-only assignment, when the student is in a group for the assignment, and when their enrollment is gone, disabled or no longer a student''s. Internal: called at release and when the handout is set.';

revoke all on function public.requeue_uncreated_repositories(bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 6. Retry does not queue a second job for a row whose job is still queued
-- ---------------------------------------------------------------------------------------------
-- retry_repository_creation: from 20261224150000_assignment_repo_source_guards.sql. Retry queued a create job even
-- when one was still queued for the row. Since 20261224150000 it waits for a save that releases the assignment or
-- sets its handout, and that save queues the row through requeue_uncreated_repositories(), so a Retry clicked during
-- the save queued it a second time. Retry now clears the error and returns null, as it does when it queues nothing,
-- when the row's id is in repo_ids_with_queued_create(). That reads both async queues, once per click.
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

  -- A create job for this row is still queued: the release or the new handout queued it while this waited for the
  -- assignment, or an earlier Retry did. Clearing the error is enough. A second job could reach GitHub while the
  -- first one's repository is still empty, and createRepo then deletes it and generates it again.
  if p_repository_id::text = any (public.repo_ids_with_queued_create()) then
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


REVOKE ALL ON FUNCTION public.retry_repository_creation(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retry_repository_creation(bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- Triggers last: their locks are held until the deploy commits.
-- ---------------------------------------------------------------------------------------------
create trigger submission_comments_stamp_edit
  before update of points, rubric_check_id, comment on public.submission_comments
  for each row
  when (old.deleted_at is null and new.deleted_at is null
        and (old.points is distinct from new.points
             or old.rubric_check_id is distinct from new.rubric_check_id
             or old.comment is distinct from new.comment))
  execute function public.stamp_comment_edit();

create trigger submission_file_comments_stamp_edit
  before update of points, rubric_check_id, comment on public.submission_file_comments
  for each row
  when (old.deleted_at is null and new.deleted_at is null
        and (old.points is distinct from new.points
             or old.rubric_check_id is distinct from new.rubric_check_id
             or old.comment is distinct from new.comment))
  execute function public.stamp_comment_edit();

create trigger submission_artifact_comments_stamp_edit
  before update of points, rubric_check_id, comment on public.submission_artifact_comments
  for each row
  when (old.deleted_at is null and new.deleted_at is null
        and (old.points is distinct from new.points
             or old.rubric_check_id is distinct from new.rubric_check_id
             or old.comment is distinct from new.comment))
  execute function public.stamp_comment_edit();
