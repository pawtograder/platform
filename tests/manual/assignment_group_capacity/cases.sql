-- Deterministic single-session SQL test cases for:
--   public.accept_assignment_group_invitation
--   public.approve_assignment_group_join_request
--
-- Covers grants, capacity semantics (under, at, over, 0, NULL), and all structured error returns.

-- 1. Privilege check: only service_role (and superuser/owner) may execute either RPC.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.accept_assignment_group_invitation(bigint, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon must not have EXECUTE on accept_assignment_group_invitation';
  END IF;
  IF has_function_privilege('authenticated', 'public.accept_assignment_group_invitation(bigint, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated must not have EXECUTE on accept_assignment_group_invitation';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.accept_assignment_group_invitation(bigint, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must have EXECUTE on accept_assignment_group_invitation';
  END IF;

  IF has_function_privilege('anon', 'public.approve_assignment_group_join_request(bigint, bigint, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon must not have EXECUTE on approve_assignment_group_join_request';
  END IF;
  IF has_function_privilege('authenticated', 'public.approve_assignment_group_join_request(bigint, bigint, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated must not have EXECUTE on approve_assignment_group_join_request';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.approve_assignment_group_join_request(bigint, bigint, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must have EXECUTE on approve_assignment_group_join_request';
  END IF;

  RAISE NOTICE 'PASS [SQL-1]: EXECUTE privileges restricted to service_role';
END
$$;

-- 2. accept_assignment_group_invitation: capacity enforcement (under, at, over, 0, NULL) & error paths.
DO $$
DECLARE
  v_class_id bigint;
  v_u1 uuid := '00000000-0000-0000-0000-000000000001';
  v_u2 uuid := '00000000-0000-0000-0000-000000000002';
  v_u3 uuid := '00000000-0000-0000-0000-000000000003';
  v_u4 uuid := '00000000-0000-0000-0000-000000000004';
  v_u5 uuid := '00000000-0000-0000-0000-000000000005';
  v_u6 uuid := '00000000-0000-0000-0000-000000000006';
  v_a_cap2 bigint;
  v_a_cap0 bigint;
  v_a_null bigint;
  v_g_cap2 bigint;
  v_g_cap2_other bigint;
  v_g_cap0 bigint;
  v_g_null bigint;
  v_inv bigint;
  v_res jsonb;
  v_cnt integer;
BEGIN
  INSERT INTO public.classes DEFAULT VALUES RETURNING id INTO v_class_id;
  INSERT INTO public.profiles (id) VALUES (v_u1), (v_u2), (v_u3), (v_u4), (v_u5), (v_u6);

  INSERT INTO public.assignments (class_id, max_group_size) VALUES (v_class_id, 2) RETURNING id INTO v_a_cap2;
  INSERT INTO public.assignments (class_id, max_group_size) VALUES (v_class_id, 0) RETURNING id INTO v_a_cap0;
  INSERT INTO public.assignments (class_id, max_group_size) VALUES (v_class_id, NULL) RETURNING id INTO v_a_null;

  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('g-cap2', v_class_id, v_a_cap2) RETURNING id INTO v_g_cap2;
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('g-cap2-other', v_class_id, v_a_cap2) RETURNING id INTO v_g_cap2_other;
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('g-cap0', v_class_id, v_a_cap0) RETURNING id INTO v_g_cap0;
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('g-null', v_class_id, v_a_null) RETURNING id INTO v_g_null;

  -- Seed 1 member in g-cap2 (under limit 2).
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES (v_g_cap2, v_u1, v_class_id, v_a_cap2, v_u1);

  -- 2a. UNDER capacity (1 < 2): accept succeeds and deletes invitation.
  INSERT INTO public.assignment_group_invitations (assignment_group_id, inviter, invitee, class_id)
  VALUES (v_g_cap2, v_u1, v_u2, v_class_id) RETURNING id INTO v_inv;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u2);
  IF v_res->>'ok' <> 'true' OR (v_res->>'member_id') IS NULL THEN
    RAISE EXCEPTION 'expected ok=true for under-capacity accept, got %', v_res;
  END IF;
  IF EXISTS (SELECT 1 FROM public.assignment_group_invitations WHERE id = v_inv) THEN
    RAISE EXCEPTION 'invitation % should have been deleted on accept', v_inv;
  END IF;

  -- 2b. AT capacity (2 >= 2): accept fails with group_full and preserves invitation.
  INSERT INTO public.assignment_group_invitations (assignment_group_id, inviter, invitee, class_id)
  VALUES (v_g_cap2, v_u1, v_u3, v_class_id) RETURNING id INTO v_inv;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u3);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'group_full', 'member_count', 2, 'max_group_size', 2) THEN
    RAISE EXCEPTION 'expected group_full(2/2) for at-capacity accept, got %', v_res;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.assignment_group_invitations WHERE id = v_inv) THEN
    RAISE EXCEPTION 'invitation % should be preserved on group_full', v_inv;
  END IF;

  -- 2c. OVER capacity (instructor added u4 -> 3 >= 2): reports actual count 3 of 2.
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES (v_g_cap2, v_u4, v_class_id, v_a_cap2, v_u1);
  v_res := public.accept_assignment_group_invitation(v_inv, v_u3);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'group_full', 'member_count', 3, 'max_group_size', 2) THEN
    RAISE EXCEPTION 'expected group_full(3/2) for over-capacity accept, got %', v_res;
  END IF;

  -- 2d. ZERO capacity (max_group_size = 0, 0 members): must be treated as FULL, not unlimited.
  INSERT INTO public.assignment_group_invitations (assignment_group_id, inviter, invitee, class_id)
  VALUES (v_g_cap0, v_u1, v_u2, v_class_id) RETURNING id INTO v_inv;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u2);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'group_full', 'member_count', 0, 'max_group_size', 0) THEN
    RAISE EXCEPTION 'expected group_full(0/0) for max_group_size=0 accept, got %', v_res;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.assignment_groups_members WHERE assignment_group_id = v_g_cap0;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'expected 0 members in max_group_size=0 group, got %', v_cnt;
  END IF;

  -- 2e. NULL capacity (max_group_size IS NULL): unlimited, 5 -> 6 members succeeds.
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES
    (v_g_null, v_u1, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u2, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u3, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u4, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u5, v_class_id, v_a_null, v_u1);
  INSERT INTO public.assignment_group_invitations (assignment_group_id, inviter, invitee, class_id)
  VALUES (v_g_null, v_u1, v_u6, v_class_id) RETURNING id INTO v_inv;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u6);
  IF v_res->>'ok' <> 'true' THEN
    RAISE EXCEPTION 'expected ok=true for NULL max_group_size accept, got %', v_res;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.assignment_groups_members WHERE assignment_group_id = v_g_null;
  IF v_cnt <> 6 THEN
    RAISE EXCEPTION 'expected 6 members in NULL max_group_size group, got %', v_cnt;
  END IF;

  -- 2f. already_member (same group) and already_in_assignment_group (different group, same assignment).
  INSERT INTO public.assignment_group_invitations (assignment_group_id, inviter, invitee, class_id)
  VALUES (v_g_cap2, v_u1, v_u2, v_class_id) RETURNING id INTO v_inv;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u2);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'already_member') THEN
    RAISE EXCEPTION 'expected already_member, got %', v_res;
  END IF;

  INSERT INTO public.assignment_group_invitations (assignment_group_id, inviter, invitee, class_id)
  VALUES (v_g_cap2_other, v_u5, v_u2, v_class_id) RETURNING id INTO v_inv;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u2);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'already_in_assignment_group') THEN
    RAISE EXCEPTION 'expected already_in_assignment_group, got %', v_res;
  END IF;

  -- 2g. invitation_not_found (missing id and wrong invitee).
  v_res := public.accept_assignment_group_invitation(999999, v_u3);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'invitation_not_found') THEN
    RAISE EXCEPTION 'expected invitation_not_found for missing id, got %', v_res;
  END IF;
  v_res := public.accept_assignment_group_invitation(v_inv, v_u6);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'invitation_not_found') THEN
    RAISE EXCEPTION 'expected invitation_not_found for wrong invitee, got %', v_res;
  END IF;

  RAISE NOTICE 'PASS [SQL-2]: accept_assignment_group_invitation capacity (under/at/over/0/NULL) & errors';
END
$$;

-- 3. approve_assignment_group_join_request: capacity enforcement (under, at, over, 0, NULL) & error paths.
DO $$
DECLARE
  v_class_id bigint;
  v_other_class_id bigint;
  v_u1 uuid := '00000000-0000-0000-0000-000000000101';
  v_u2 uuid := '00000000-0000-0000-0000-000000000102';
  v_u3 uuid := '00000000-0000-0000-0000-000000000103';
  v_u4 uuid := '00000000-0000-0000-0000-000000000104';
  v_u5 uuid := '00000000-0000-0000-0000-000000000105';
  v_u6 uuid := '00000000-0000-0000-0000-000000000106';
  v_a_cap2 bigint;
  v_a_cap0 bigint;
  v_a_null bigint;
  v_g_cap2 bigint;
  v_g_cap2_other bigint;
  v_g_cap0 bigint;
  v_g_null bigint;
  v_req bigint;
  v_res jsonb;
  v_status public.assignment_group_join_status;
  v_dm uuid;
BEGIN
  INSERT INTO public.classes DEFAULT VALUES RETURNING id INTO v_class_id;
  INSERT INTO public.classes DEFAULT VALUES RETURNING id INTO v_other_class_id;
  INSERT INTO public.profiles (id) VALUES (v_u1), (v_u2), (v_u3), (v_u4), (v_u5), (v_u6);

  INSERT INTO public.assignments (class_id, max_group_size) VALUES (v_class_id, 2) RETURNING id INTO v_a_cap2;
  INSERT INTO public.assignments (class_id, max_group_size) VALUES (v_class_id, 0) RETURNING id INTO v_a_cap0;
  INSERT INTO public.assignments (class_id, max_group_size) VALUES (v_class_id, NULL) RETURNING id INTO v_a_null;

  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('ag-cap2', v_class_id, v_a_cap2) RETURNING id INTO v_g_cap2;
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('ag-cap2-other', v_class_id, v_a_cap2) RETURNING id INTO v_g_cap2_other;
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('ag-cap0', v_class_id, v_a_cap0) RETURNING id INTO v_g_cap0;
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('ag-null', v_class_id, v_a_null) RETURNING id INTO v_g_null;

  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES (v_g_cap2, v_u1, v_class_id, v_a_cap2, v_u1);
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES (v_g_cap2_other, v_u5, v_class_id, v_a_cap2, v_u5);

  -- 3a. UNDER capacity (1 < 2): approval succeeds and marks request approved.
  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_cap2, v_u2, v_class_id, v_a_cap2, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res->>'ok' <> 'true' OR (v_res->>'member_id') IS NULL THEN
    RAISE EXCEPTION 'expected ok=true for under-capacity approval, got %', v_res;
  END IF;
  SELECT status, decision_maker INTO v_status, v_dm
  FROM public.assignment_group_join_request WHERE id = v_req;
  IF v_status <> 'approved' OR v_dm <> v_u1 THEN
    RAISE EXCEPTION 'expected approved by u1, got status=% dm=%', v_status, v_dm;
  END IF;

  -- Re-approving an already approved request returns join_request_not_pending.
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'join_request_not_pending', 'status', 'approved') THEN
    RAISE EXCEPTION 'expected join_request_not_pending(approved), got %', v_res;
  END IF;

  -- 3b. AT capacity (2 >= 2): fails with group_full and leaves request pending.
  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_cap2, v_u3, v_class_id, v_a_cap2, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'group_full', 'member_count', 2, 'max_group_size', 2) THEN
    RAISE EXCEPTION 'expected group_full(2/2) for at-capacity approval, got %', v_res;
  END IF;
  SELECT status INTO v_status FROM public.assignment_group_join_request WHERE id = v_req;
  IF v_status <> 'pending' THEN
    RAISE EXCEPTION 'expected request to remain pending after group_full, got %', v_status;
  END IF;

  -- 3c. OVER capacity (3 >= 2): reports actual count 3 of 2.
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES (v_g_cap2, v_u4, v_class_id, v_a_cap2, v_u1);
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'group_full', 'member_count', 3, 'max_group_size', 2) THEN
    RAISE EXCEPTION 'expected group_full(3/2) for over-capacity approval, got %', v_res;
  END IF;

  -- 3d. ZERO capacity (max_group_size = 0, 1 member as approver): must reject with group_full(1/0).
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES (v_g_cap0, v_u1, v_class_id, v_a_cap0, v_u1);
  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_cap0, v_u2, v_class_id, v_a_cap0, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'group_full', 'member_count', 1, 'max_group_size', 0) THEN
    RAISE EXCEPTION 'expected group_full(1/0) for max_group_size=0 approval, got %', v_res;
  END IF;
  SELECT status INTO v_status FROM public.assignment_group_join_request WHERE id = v_req;
  IF v_status <> 'pending' THEN
    RAISE EXCEPTION 'expected request to remain pending after 0-cap rejection, got %', v_status;
  END IF;

  -- 3e. NULL capacity (max_group_size IS NULL): unlimited, 5 -> 6 succeeds.
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
  VALUES
    (v_g_null, v_u1, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u2, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u3, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u4, v_class_id, v_a_null, v_u1),
    (v_g_null, v_u5, v_class_id, v_a_null, v_u1);
  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_null, v_u6, v_class_id, v_a_null, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res->>'ok' <> 'true' THEN
    RAISE EXCEPTION 'expected ok=true for NULL max_group_size approval, got %', v_res;
  END IF;

  -- 3f. not_group_member, already_member, already_in_assignment_group, join_request_not_found.
  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_cap2_other, v_u3, v_class_id, v_a_cap2, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u6);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'not_group_member') THEN
    RAISE EXCEPTION 'expected not_group_member, got %', v_res;
  END IF;
  v_res := public.approve_assignment_group_join_request(v_req, v_other_class_id, v_u5);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'join_request_not_found') THEN
    RAISE EXCEPTION 'expected join_request_not_found for wrong class, got %', v_res;
  END IF;

  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_cap2, v_u2, v_class_id, v_a_cap2, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u1);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'already_member') THEN
    RAISE EXCEPTION 'expected already_member, got %', v_res;
  END IF;

  INSERT INTO public.assignment_group_join_request (assignment_group_id, profile_id, class_id, assignment_id, status)
  VALUES (v_g_cap2_other, v_u2, v_class_id, v_a_cap2, 'pending') RETURNING id INTO v_req;
  v_res := public.approve_assignment_group_join_request(v_req, v_class_id, v_u5);
  IF v_res <> jsonb_build_object('ok', false, 'error', 'already_in_assignment_group') THEN
    RAISE EXCEPTION 'expected already_in_assignment_group, got %', v_res;
  END IF;

  RAISE NOTICE 'PASS [SQL-3]: approve_assignment_group_join_request capacity (under/at/over/0/NULL) & errors';
END
$$;
