-- Issue #1009: joining a group has to respect assignments.max_group_size, and two joins racing for the last
-- seat must not both get in. assignment-group-join (invitation accept) and assignment-group-approve-request
-- (join request approval) used to count members and then insert in separate requests, so both could read the
-- same count. The two functions below do the whole join in one transaction. Both lock the assignment_groups
-- row FOR UPDATE before counting, so an accept and an approval for the same group serialize on that lock, and
-- both then lock the invitation or join request row, so a concurrent revoke, withdraw or reject either
-- commits first (and the join is refused) or waits until the join commits.
--
-- Lock order is always group row, then invitation or join request row. The client-side revoke, withdraw and
-- reject paths touch only the invitation or join request row, so they cannot deadlock with these functions.
--
-- accept_assignment_group_invitation: a student accepts an invitation to a group.
--
-- Returns jsonb:
--   {"ok": true,  "member_id": <id>}
--   {"ok": false, "error": "invitation_not_found"}
--   {"ok": false, "error": "already_member"}
--   {"ok": false, "error": "group_full", "member_count": <n>, "max_group_size": <m>}
--
-- A null or zero max_group_size means no upper bound, which matches groupHasRoomForAnotherMember in
-- supabase/functions/assignment-group-join/groupCapacity.ts and the student group picker.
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
  v_invitation public.assignment_group_invitations%rowtype;
  v_group public.assignment_groups%rowtype;
  v_max_group_size integer;
  v_member_count integer;
  v_member_id bigint;
begin
  select * into v_invitation
  from public.assignment_group_invitations
  where id = p_invitation_id
    and invitee = p_profile_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Every accept or join for this group queues behind this lock, so the count below cannot go stale before
  -- the insert commits.
  select * into v_group
  from public.assignment_groups
  where id = v_invitation.assignment_group_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Re-read and lock the invitation under the group lock. A concurrent accept of the same invitation may have
  -- consumed it, and an inviter revoking it (a plain DELETE) either committed first, so no row comes back, or
  -- now waits for this transaction to commit.
  perform 1
  from public.assignment_group_invitations
  where id = p_invitation_id
    and invitee = p_profile_id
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

  select a.max_group_size into v_max_group_size
  from public.assignments a
  where a.id = v_group.assignment_id;

  select count(*) into v_member_count
  from public.assignment_groups_members
  where assignment_group_id = v_group.id;

  if coalesce(v_max_group_size, 0) > 0 and v_member_count >= v_max_group_size then
    return jsonb_build_object(
      'ok', false,
      'error', 'group_full',
      'member_count', v_member_count,
      'max_group_size', v_max_group_size
    );
  end if;

  insert into public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by)
  values (v_group.id, p_profile_id, v_group.assignment_id, v_group.class_id, v_invitation.inviter)
  returning id into v_member_id;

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
--   {"ok": false, "error": "group_full", "member_count": <n>, "max_group_size": <m>}
--
-- A null or zero max_group_size means no upper bound, the same rule accept_assignment_group_invitation uses.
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
  v_request public.assignment_group_join_request%rowtype;
  v_group public.assignment_groups%rowtype;
  v_max_group_size integer;
  v_member_count integer;
  v_member_id bigint;
begin
  select * into v_request
  from public.assignment_group_join_request
  where id = p_join_request_id
    and class_id = p_class_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- Same lock accept_assignment_group_invitation takes, so approvals and invitation accepts for one group
  -- queue behind each other and the count below cannot go stale before the insert commits.
  select * into v_group
  from public.assignment_groups
  where id = v_request.assignment_group_id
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

  select a.max_group_size into v_max_group_size
  from public.assignments a
  where a.id = v_group.assignment_id;

  select count(*) into v_member_count
  from public.assignment_groups_members
  where assignment_group_id = v_group.id;

  if coalesce(v_max_group_size, 0) > 0 and v_member_count >= v_max_group_size then
    return jsonb_build_object(
      'ok', false,
      'error', 'group_full',
      'member_count', v_member_count,
      'max_group_size', v_max_group_size
    );
  end if;

  insert into public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by)
  values (v_group.id, v_request.profile_id, v_group.assignment_id, v_group.class_id, p_decision_maker)
  returning id into v_member_id;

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
