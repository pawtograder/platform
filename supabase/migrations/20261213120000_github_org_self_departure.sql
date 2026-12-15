-- ---------------------------------------------------------------------------
-- A user who LEAVES a course's GitHub org themselves stays out.
-- ---------------------------------------------------------------------------
-- Until now, `member_removed` was handled the same way whoever did the removing. The webhook called
-- clear_org_membership_and_repair(), which un-confirmed the enrollment and enqueued a forced
-- re-invitation on the spot. After that, the hourly sweep (reconcile_stale_org_invitations) re-sent
-- the invitation every staleness period, and get_stuck_org_membership_alerts() reported the class
-- to Sentry for the day before each re-send, until the term window closed.
--
-- That is the right response when SOMEONE ELSE removed the member: an owner's mistake, or a bug in
-- our own sync. It is the wrong one when the member left on purpose. In production on 2026-11-29,
-- a CS 2100 student clicked "Leave organization" (the audit log shows the student as actor, a
-- browser user agent and no programmatic access). 21 seconds later our bot re-invited them, and
-- the class then raised "Enrolled users are still outside the class GitHub org after
-- re-invitation". Automation cannot and should not fix that: the student declined, and the
-- question of whether they are still in the course is for the instructor.
--
-- The webhook can tell the two apart: GitHub sends the acting account as `sender`, and on a
-- self-departure it is the removed member. This migration records that case in a new column, and
-- every automated re-invite and alert path skips rows that have it set:
--
--   user_roles.github_org_left_at   When the user left this enrollment's org themselves. NULL
--                                   otherwise. Cleared automatically when the enrollment is
--                                   confirmed again, which happens if the user accepts an
--                                   invitation they asked for (the "Sync GitHub Account" button,
--                                   or the reconciliation the login callback runs) or an instructor
--                                   re-syncs them. Also cleared when the user rejoins the org
--                                   without the team, and when the class moves to another org.
--
-- What deliberately still re-invites a self-departed user: github-user-sync. It runs only for an
-- action by the user (signing in, pressing "Sync GitHub Account") or by an instructor, and it is
-- the documented escape hatch when everything else has failed. Coming back to the course is a
-- choice the user is entitled to make.

alter table public.user_roles
  add column if not exists github_org_left_at timestamptz;

comment on column public.user_roles.github_org_left_at is
  'When the user left this enrollment''s GitHub org themselves (member_removed with sender = the member). NULL if they never did, or if the enrollment has been org-confirmed since. Automated re-invites and the stuck-membership alert skip rows where this is set.';

-- ---------------------------------------------------------------------------
-- Rejoining clears the marker.
-- ---------------------------------------------------------------------------
-- A trigger rather than an edit at each writer, because many code paths set github_org_confirmed
-- (the membership webhook, the team sync, github-user-sync, autograder-create-repos-for-student,
-- autograder-sync-student-team). Missing one would leave a rejoined member marked as departed, and
-- the next time they lost access the sweep would ignore them.
create or replace function public.clear_github_org_left_at_on_confirm()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.github_org_confirmed is true then
    new.github_org_left_at := null;
  end if;
  return new;
end;
$$;

revoke all on function public.clear_github_org_left_at_on_confirm() from public, anon, authenticated;

drop trigger if exists clear_github_org_left_at_on_confirm on public.user_roles;
create trigger clear_github_org_left_at_on_confirm
  before update of github_org_confirmed on public.user_roles
  for each row
  when (new.github_org_confirmed is true and new.github_org_left_at is not null)
  execute function public.clear_github_org_left_at_on_confirm();

-- ---------------------------------------------------------------------------
-- The departure webhook: record a self-departure, and repair only the other kind.
-- ---------------------------------------------------------------------------
-- Same body as 20260909140000 with one new argument. p_self_departed = false (the default, and what
-- an edge function deployed before this migration sends) keeps the old behavior exactly, except
-- that it also clears any earlier self-departure marker: being removed by someone else is new
-- evidence, and it calls for a repair.
--
-- The signature changes, so the old two-argument overload is dropped. PostgREST resolves a call with
-- named arguments p_user_id and p_org to the new function through the default, so the webhook keeps
-- working during the window between this migration and the edge function deploy.
drop function if exists public.clear_org_membership_and_repair(uuid, text);

create or replace function public.clear_org_membership_and_repair(
  p_user_id uuid,
  p_org text,
  p_self_departed boolean default false
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_enqueued integer := 0;
  v_class_ids bigint[];
begin
  -- Serialize with a concurrent move of a class to another org. That UPDATE clears the class's
  -- markers in an AFTER trigger, and without this lock a departure that read the old org could stamp
  -- a marker after the trigger ran, leaving it on a class that is no longer in p_org. FOR SHARE (not
  -- FOR KEY SHARE, which a non-key UPDATE does not wait for) blocks until the move commits, and READ
  -- COMMITTED then re-checks the org against the committed row, so a moved class drops out here.
  -- In id order, so two callers lock in the same order.
  select array_agg(id order by id) into v_class_ids
    from (
      select c.id
        from public.classes c
       -- Case-insensitive: GitHub reports its canonical casing while the column holds whatever an
       -- instructor typed.
       where lower(c.github_org) = lower(p_org)
       order by c.id
         for share
    ) locked;

  update public.user_roles ur
     set github_org_confirmed = false,
         github_org_left_at = case when p_self_departed then now() else null end
    from public.classes c
   where c.id = ur.class_id
     and c.id = any(v_class_ids)
     and lower(c.github_org) = lower(p_org)
     and ur.user_id = p_user_id
     -- A dropped student removed from the org must stay removed.
     and ur.disabled = false;

  -- The user chose to leave. Do not mail them straight back an invitation.
  if p_self_departed then
    return 0;
  end if;

  for r in
    select ur.id, ur.class_id, ur.user_id, ur.role, c.github_org, c.slug
      from public.user_roles ur
      join public.users u on u.user_id = ur.user_id
      join public.classes c on c.id = ur.class_id
     where ur.user_id = p_user_id
       and ur.disabled = false
       and lower(c.github_org) = lower(p_org)
       and c.slug is not null
       and u.github_username is not null
       and coalesce(c.is_demo, false) = false
       and not (c.github_org = 'pawtograder-playground' and c.slug like 'e2e-ignore-%')
       -- Only for a class actually in session: leaving a finished course is not a defect to repair.
       and public.github_org_invite_window_open(c.archived, c.start_date, c.end_date)
  loop
    -- Deliberately NOT wrapped in an exception handler: see 20260909140000. Raising rolls back the
    -- confirmation clear along with it, so GitHub's redelivery re-applies both.
    perform public.enqueue_github_org_reinvite(
      r.class_id::bigint,
      r.github_org,
      r.slug,
      r.user_id,
      r.role in ('instructor', 'grader', 'admin'),
      'departure-role-' || r.id || '-' || extract(epoch from now())::bigint
    );
    v_enqueued := v_enqueued + 1;
  end loop;

  return v_enqueued;
end;
$$;

revoke all on function public.clear_org_membership_and_repair(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.clear_org_membership_and_repair(uuid, text, boolean) to service_role;

-- ---------------------------------------------------------------------------
-- The hourly sweep: never re-invite a self-departed enrollment.
-- ---------------------------------------------------------------------------
-- Same body as 20260909140000 plus the github_org_left_at filter. Same signature, so the grants
-- from 20261015120000 survive the replace.
create or replace function public.reconcile_stale_org_invitations(
  p_stale_days int default 7,
  p_new_role_grace_minutes int default 30,
  p_max int default 10,
  p_max_per_class int default 3
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_count integer := 0;
  v_stamped_at timestamptz := now();
begin
  for r in
    with candidates as (
      select ur.id,
             ur.class_id,
             ur.user_id,
             ur.role,
             ur.invitation_date,
             c.github_org,
             c.slug,
             row_number() over (
               partition by ur.class_id
               order by ur.invitation_date asc nulls first, ur.id
             ) as rank_in_class
        from public.user_roles ur
        join public.users u on u.user_id = ur.user_id
        join public.classes c on c.id = ur.class_id
       where ur.disabled = false
       and ur.github_org_confirmed is not true
       -- The user left the org themselves. Re-inviting them every week is not a repair.
       and ur.github_org_left_at is null
       and u.github_username is not null
       and c.github_org is not null
       and c.slug is not null
       and coalesce(c.is_demo, false) = false
       and not (c.github_org = 'pawtograder-playground' and c.slug like 'e2e-ignore-%')
       and public.github_org_invite_window_open(c.archived, c.start_date, c.end_date)
       and (
             (ur.invitation_date is null
              and ur.updated_at < now() - make_interval(mins => p_new_role_grace_minutes))
             or ur.invitation_date < now() - make_interval(days => p_stale_days)
           )
    )
    select cand.id, cand.class_id, cand.user_id, cand.role, cand.github_org, cand.slug
      from candidates cand
      join public.user_roles ur on ur.id = cand.id
     where cand.rank_in_class <= p_max_per_class
     -- Repeated outside the CTE on purpose. FOR UPDATE re-evaluates only the outer query against
     -- the locked row version, so a departure committed after the CTE's snapshot would otherwise
     -- slip through.
     and ur.github_org_left_at is null
     order by cand.invitation_date asc nulls first, cand.id
     limit p_max
     for update of ur skip locked
  loop
    begin
      update public.user_roles set invitation_date = v_stamped_at where id = r.id;
      perform public.enqueue_github_org_reinvite(
        r.class_id::bigint,
        r.github_org,
        r.slug,
        r.user_id,
        r.role in ('instructor', 'grader', 'admin'),
        'reinvite-role-' || r.id || '-' || extract(epoch from v_stamped_at)::bigint
      );
      v_count := v_count + 1;
    exception
      when others then
        raise warning 'reconcile_stale_org_invitations: failed to enqueue user_role %: %', r.id, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- The stuck-membership alert: a self-departure is not "stuck".
-- ---------------------------------------------------------------------------
-- Same body as 20260909140000 plus the github_org_left_at filter. Same signature, so the grants
-- survive the replace. Whether a departed student is still taking the course is a roster question
-- for the instructor, not an infrastructure failure, and nothing in the error tracker can resolve it.
create or replace function public.get_stuck_org_membership_alerts(
  p_days int default 14,
  p_invitation_age_days int default 6
) returns table (
  class_id bigint,
  class_slug text,
  github_org text,
  term_start date,
  term_end date,
  window_open boolean,
  missing_term_dates boolean,
  stuck_count bigint,
  oldest_invitation timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select c.id::bigint,
         c.slug,
         c.github_org,
         c.start_date,
         c.end_date,
         public.github_org_invite_window_open(c.archived, c.start_date, c.end_date),
         (c.start_date is null or c.end_date is null),
         count(*)::bigint,
         min(ur.invitation_date)
    from public.user_roles ur
    join public.users u on u.user_id = ur.user_id
    join public.classes c on c.id = ur.class_id
   where ur.disabled = false
     and ur.github_org_confirmed is not true
     and ur.github_org_left_at is null
     and u.github_username is not null
     and c.github_org is not null
     and c.slug is not null
     and coalesce(c.archived, false) = false
     and coalesce(c.is_demo, false) = false
     and not (c.github_org = 'pawtograder-playground' and c.slug like 'e2e-ignore-%')
     and (
           case when c.start_date is not null
                then c.start_date <= current_date - p_days
                else c.created_at < now() - make_interval(days => p_days)
           end
         )
     and (c.end_date is null or c.end_date >= current_date - 30)
     and c.created_at > now() - interval '365 days'
     and coalesce(ur.invitation_date, ur.updated_at) < now() - make_interval(days => p_invitation_age_days)
   group by c.id, c.slug, c.github_org, c.start_date, c.end_date, c.archived
$$;

-- ---------------------------------------------------------------------------
-- The join webhook: a rejoin releases the marker and repairs the team.
-- ---------------------------------------------------------------------------
-- The trigger above clears github_org_left_at only when the enrollment is confirmed, and
-- confirmation needs the user to join the class's TEAM. An owner can add a departed user back to the
-- org without assigning the team. Without this function the row would then stay marked as departed
-- indefinitely, and the sweep, which used to add such a user to the team through reinviteToOrgTeam,
-- would never look at it again.
--
-- Called by github-repo-webhook on organization.member_added. Clears the marker on all of the
-- user's enrollments in this org's classes, disabled ones included, and, for the active enrollments
-- in classes in session, enqueues the same forced team sync a removal does. The worker finds the user already active in the org and adds them to the
-- team, and the membership webhook for that team confirms the enrollment. github_org_confirmed is
-- not set here: org membership does not prove team membership, and a role confirmed too early drops
-- out of the sweep and the stuck alert.
--
-- Only rows that carry the marker are touched, so an ordinary first join enqueues nothing. Returns
-- the number of syncs enqueued.
--
-- p_max_left_at is the newest marker the caller saw before it asked GitHub whether the user is an
-- active member. A self-departure committed while that API call was in flight carries a later
-- timestamp, and this function leaves it alone. NULL clears every marker.
create or replace function public.clear_org_self_departure_and_repair(
  p_user_id uuid,
  p_org text,
  p_max_left_at timestamptz default null
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_enqueued integer := 0;
begin
  for r in
    update public.user_roles ur
       set github_org_left_at = null
      from public.classes c
      join public.users u on u.user_id = p_user_id
     where c.id = ur.class_id
       and lower(c.github_org) = lower(p_org)
       and ur.user_id = p_user_id
       -- Disabled enrollments too: the marker records a fact about the user and this org, and a
       -- stale one would hide the row from the sweep and the alert if the enrollment is re-enabled.
       and ur.github_org_left_at is not null
       and (p_max_left_at is null or ur.github_org_left_at <= p_max_left_at)
    returning ur.id,
              ur.class_id,
              ur.user_id,
              ur.role,
              c.github_org,
              c.slug,
              -- The same eligibility as the departure repair in clear_org_membership_and_repair.
              (ur.disabled = false
               and c.slug is not null
               and u.github_username is not null
               and coalesce(c.is_demo, false) = false
               and not (c.github_org = 'pawtograder-playground' and c.slug like 'e2e-ignore-%')
               and public.github_org_invite_window_open(c.archived, c.start_date, c.end_date)) as repairable
  loop
    if r.repairable then
      -- No exception handler, as in clear_org_membership_and_repair: a failed enqueue rolls the
      -- marker clear back too, and GitHub's redelivery retries both.
      perform public.enqueue_github_org_reinvite(
        r.class_id::bigint,
        r.github_org,
        r.slug,
        r.user_id,
        r.role in ('instructor', 'grader', 'admin'),
        'rejoin-role-' || r.id || '-' || extract(epoch from now())::bigint
      );
      v_enqueued := v_enqueued + 1;
    end if;
  end loop;

  return v_enqueued;
end;
$$;

revoke all on function public.clear_org_self_departure_and_repair(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.clear_org_self_departure_and_repair(uuid, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- Moving a class to another GitHub org releases its markers.
-- ---------------------------------------------------------------------------
-- github_org_left_at records leaving the class's org as it was at the time. Once an instructor
-- points the class at a different org, the departure says nothing about the new one, and keeping
-- the marker would exclude those enrollments from the sweep and the stuck alert in the new org.
-- The comparison is case-insensitive like every other org match here, so fixing the casing of the
-- same org keeps the markers.
create or replace function public.clear_github_org_left_at_on_class_org_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.user_roles
     set github_org_left_at = null
   where class_id = new.id
     and github_org_left_at is not null;
  return new;
end;
$$;

revoke all on function public.clear_github_org_left_at_on_class_org_change() from public, anon, authenticated;

drop trigger if exists clear_github_org_left_at_on_class_org_change on public.classes;
create trigger clear_github_org_left_at_on_class_org_change
  after update of github_org on public.classes
  for each row
  when (lower(coalesce(old.github_org, '')) is distinct from lower(coalesce(new.github_org, '')))
  execute function public.clear_github_org_left_at_on_class_org_change();
