-- Issue #1009: joining a group has to respect assignments.max_group_size, and two joins racing for the last
-- seat must not both get in. assignment-group-join (invitation accept) and assignment-group-approve-request
-- (join request approval) used to count members and then insert in separate requests, so both could read the
-- same count. The two functions below do the whole join in one transaction.
--
-- Lock order is always:
--   1. public.assignments (FOR SHARE) — matches delete_assignment_with_all_data (FOR UPDATE) and
--      leave_forgejo_assignment_group (FOR SHARE), preventing AB/BA deadlocks between assignment deletion
--      and group admission, and pinning max_group_size for the transaction.
--   2. public.assignment_groups (FOR UPDATE) — serializes invitation accepts, join-request approvals, and
--      group departures for the same group so the member count cannot go stale before the insert commits.
--   3. public.assignment_group_invitations or public.assignment_group_join_request (FOR UPDATE) — serializes
--      against client-side revoke, withdraw, or reject paths, which touch only that row.
--   4. (approval only) public.assignment_groups_members (FOR KEY SHARE on the approver's row) — ensures a
--      concurrent leave by the approver either commits first (returning not_group_member) or waits until
--      approval commits.
--
-- Capacity rule: max_group_size IS NULL means unlimited; any non-null value (including 0) is an upper bound
-- (member_count >= max_group_size rejects admission), matching app/.../manageGroupWidget.tsx.
--
-- CREATE OR REPLACE FUNCTION takes no lock on a table. Deploy (charts/pawtograder/images/migrations/
-- migrate.sh) runs this file with psql --single-transaction, so SET LOCAL lasts until it commits;
-- give up after 5 seconds rather than queue behind a long transaction.
SET LOCAL lock_timeout = '5s';

-- accept_assignment_group_invitation: a student accepts an invitation to a group.
--
-- Returns jsonb:
--   {"ok": true,  "member_id": <id>}
--   {"ok": false, "error": "invitation_not_found"}
--   {"ok": false, "error": "already_member"}
--   {"ok": false, "error": "already_in_assignment_group"}
--   {"ok": false, "error": "group_full", "member_count": <n>, "max_group_size": <m>}
--
-- Only assignment-group-join (service role) calls this. It has already checked the group formation deadline
-- and that the caller is enrolled in the class.
create or replace function public.accept_assignment_group_invitation(
  p_invitation_id bigint,
  p_profile_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_group_id bigint;
  v_assignment_id bigint;
  v_invitation public.assignment_group_invitations%rowtype;
  v_group public.assignment_groups%rowtype;
  v_max_group_size integer;
  v_member_count integer;
  v_member_id bigint;
  v_constraint text;
begin
  -- Resolve group and assignment without taking row locks so we can lock assignments first.
  select i.assignment_group_id, g.assignment_id
  into v_group_id, v_assignment_id
  from public.assignment_group_invitations i
  join public.assignment_groups g on g.id = i.assignment_group_id
  where i.id = p_invitation_id
    and i.invitee = p_profile_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Lock the assignment row FOR SHARE first, matching delete_assignment_with_all_data (FOR UPDATE) and
  -- leave_forgejo_assignment_group (FOR SHARE), so assignment deletion cannot AB/BA deadlock with group
  -- admission. Holding FOR SHARE also pins max_group_size for this transaction.
  select a.max_group_size into v_max_group_size
  from public.assignments a
  where a.id = v_assignment_id
  for share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Every accept, approval, or departure for this group queues behind this lock, so the count below cannot
  -- go stale before the insert commits. Re-verify assignment_id under the lock.
  select * into v_group
  from public.assignment_groups
  where id = v_group_id
    and assignment_id = v_assignment_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Re-read and lock the invitation under the group lock. A concurrent accept of the same invitation may have
  -- consumed it, and an inviter revoking it (a plain DELETE) either committed first, so no row comes back, or
  -- now waits for this transaction to commit.
  select * into v_invitation
  from public.assignment_group_invitations
  where id = p_invitation_id
    and invitee = p_profile_id
    and assignment_group_id = v_group.id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_group_id = v_group.id
      and profile_id = p_profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_member');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_id = v_group.assignment_id
      and profile_id = p_profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
  end if;

  select count(*) into v_member_count
  from public.assignment_groups_members
  where assignment_group_id = v_group.id;

  -- NULL means unbounded; any non-null max_group_size (including 0) is a hard cap.
  if v_max_group_size is not null and v_member_count >= v_max_group_size then
    return jsonb_build_object(
      'ok', false,
      'error', 'group_full',
      'member_count', v_member_count,
      'max_group_size', v_max_group_size
    );
  end if;

  begin
    insert into public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by)
    values (v_group.id, p_profile_id, v_group.assignment_id, v_group.class_id, v_invitation.inviter)
    returning id into v_member_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'unique_assignment_group_member' then
        return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
      end if;
      raise;
  end;

  -- The row lock above means this always deletes one row. If it ever does not, raise so the membership insert
  -- rolls back with it instead of admitting a student whose invitation is gone.
  delete from public.assignment_group_invitations where id = p_invitation_id;
  if not found then
    raise exception 'invitation % disappeared while it was locked', p_invitation_id;
  end if;

  return jsonb_build_object('ok', true, 'member_id', v_member_id);
end;
$$;

revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from public;
revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from anon;
revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from authenticated;
grant execute on function public.accept_assignment_group_invitation(bigint, uuid) to service_role;

-- approve_assignment_group_join_request: a group member approves another student's pending join request.
--
-- Returns jsonb:
--   {"ok": true,  "member_id": <id>}
--   {"ok": false, "error": "join_request_not_found"}
--   {"ok": false, "error": "join_request_not_pending", "status": <status>}
--   {"ok": false, "error": "not_group_member"}
--   {"ok": false, "error": "already_member"}
--   {"ok": false, "error": "already_in_assignment_group"}
--   {"ok": false, "error": "group_full", "member_count": <n>, "max_group_size": <m>}
--
-- Only assignment-group-approve-request (service role) calls this. It has already checked that the approver
-- is enrolled in p_class_id and that the group formation deadline has not passed. The approver's membership
-- is checked here, under the group lock, so an approver who leaves the group concurrently cannot approve.
create or replace function public.approve_assignment_group_join_request(
  p_join_request_id bigint,
  p_class_id bigint,
  p_decision_maker uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_group_id bigint;
  v_assignment_id bigint;
  v_request public.assignment_group_join_request%rowtype;
  v_group public.assignment_groups%rowtype;
  v_max_group_size integer;
  v_member_count integer;
  v_member_id bigint;
  v_constraint text;
begin
  -- Resolve group and assignment without taking row locks so we can lock assignments first.
  select r.assignment_group_id, g.assignment_id
  into v_group_id, v_assignment_id
  from public.assignment_group_join_request r
  join public.assignment_groups g on g.id = r.assignment_group_id
  where r.id = p_join_request_id
    and r.class_id = p_class_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- Lock the assignment row FOR SHARE first, matching delete_assignment_with_all_data (FOR UPDATE) and
  -- leave_forgejo_assignment_group (FOR SHARE), so assignment deletion cannot AB/BA deadlock with join
  -- approval. Holding FOR SHARE also pins max_group_size for this transaction.
  select a.max_group_size into v_max_group_size
  from public.assignments a
  where a.id = v_assignment_id
  for share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- Same lock accept_assignment_group_invitation takes, so approvals, invitation accepts, and departures for
  -- one group queue behind each other and the count below cannot go stale before the insert commits.
  -- Re-verify assignment_id and class_id under the lock.
  select * into v_group
  from public.assignment_groups
  where id = v_group_id
    and assignment_id = v_assignment_id
    and class_id = p_class_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- Re-read and lock the join request under the group lock. A concurrent approval, rejection or withdrawal
  -- either committed first, so the status below is no longer pending, or waits for this transaction.
  select * into v_request
  from public.assignment_group_join_request
  where id = p_join_request_id
    and class_id = p_class_id
    and assignment_group_id = v_group.id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;
  if v_request.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_pending', 'status', v_request.status);
  end if;

  -- Lock the approver's membership row so assignment-group-leave cannot delete it between this check and
  -- commit. FOR KEY SHARE conflicts with DELETE; if a leave committed first, the row is gone and this
  -- returns not_group_member.
  perform 1
  from public.assignment_groups_members
  where assignment_group_id = v_group.id
    and profile_id = p_decision_maker
  for key share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_group_member');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_group_id = v_group.id
      and profile_id = v_request.profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_member');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_id = v_group.assignment_id
      and profile_id = v_request.profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
  end if;

  select count(*) into v_member_count
  from public.assignment_groups_members
  where assignment_group_id = v_group.id;

  -- NULL means unbounded; any non-null max_group_size (including 0) is a hard cap.
  if v_max_group_size is not null and v_member_count >= v_max_group_size then
    return jsonb_build_object(
      'ok', false,
      'error', 'group_full',
      'member_count', v_member_count,
      'max_group_size', v_max_group_size
    );
  end if;

  begin
    insert into public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by)
    values (v_group.id, v_request.profile_id, v_group.assignment_id, v_group.class_id, p_decision_maker)
    returning id into v_member_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'unique_assignment_group_member' then
        return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
      end if;
      raise;
  end;

  update public.assignment_group_join_request
  set status = 'approved',
      decision_maker = p_decision_maker
  where id = p_join_request_id;

  return jsonb_build_object('ok', true, 'member_id', v_member_id);
end;
$$;

revoke all on function public.approve_assignment_group_join_request(bigint, bigint, uuid) from public;
revoke all on function public.approve_assignment_group_join_request(bigint, bigint, uuid) from anon;
revoke all on function public.approve_assignment_group_join_request(bigint, bigint, uuid) from authenticated;
grant execute on function public.approve_assignment_group_join_request(bigint, bigint, uuid) to service_role;
