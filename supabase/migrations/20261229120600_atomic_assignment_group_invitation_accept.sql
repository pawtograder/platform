-- Issue #1009: accepting an invitation has to respect assignments.max_group_size, and two accepts racing for
-- the last seat must not both get in. assignment-group-join used to count members and then insert in separate
-- requests, so both accepts could read the same count. This function does the whole accept in one
-- transaction: it locks the group row, re-checks capacity, inserts the membership and deletes the invitation.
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

  -- Re-read the invitation under the lock: a concurrent accept of the same invitation may have consumed it.
  perform 1 from public.assignment_group_invitations where id = p_invitation_id;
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

  delete from public.assignment_group_invitations where id = p_invitation_id;

  return jsonb_build_object('ok', true, 'member_id', v_member_id);
end;
$$;

revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from public;
revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from anon;
revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from authenticated;
grant execute on function public.accept_assignment_group_invitation(bigint, uuid) to service_role;
