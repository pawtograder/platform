-- #1459: a student could replace a graded, released paper exam by uploading a file.
--
-- The assignment form pins every non-code assignment (exam, quiz, survey) to repo_mode 'none',
-- and create_no_repo_submission only checked repo_mode. So a student's upload on a paper exam
-- passed every check, and create_no_repo_submission_internal deactivated the staff-created scan,
-- taking its grade out of the gradebook. A quiz or survey submission could be replaced the same
-- way. None of the three takes file uploads: an exam's submission is the scan staff create, a
-- quiz is submitted through quiz_submit, and a survey grades on completion.
--
-- This is the 20260530120200 body with one added check: only a 'code' assignment accepts a
-- student upload. The assignment page already hides the upload for non-code assignments
-- (isCodeAssignment in assignments/[assignment_id]/page.tsx); this makes the RPC agree, so a
-- direct call is refused too. Staff uploads on a student's behalf go through
-- create_submission_for_student and are unchanged.
--
-- create or replace keeps the existing grants (20261015120000: authenticated and service_role).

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
  v_release timestamptz;
  v_profile_id uuid;
  v_assignment_group_id bigint;
  v_submission_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  select a.class_id, a.repo_mode, a.assignment_type, a.release_date
    into v_class_id, v_repo_mode, v_assignment_type, v_release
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

  -- Resolve profile / group. Mode-4 doesn't have any group-config restrictions:
  -- if the student is in a group for this assignment we use it, otherwise we
  -- attach the submission to their private profile.
  select ur.private_profile_id into v_profile_id
    from public.user_roles ur
   where ur.user_id = v_user_id and ur.class_id = v_class_id and ur.role = 'student' and ur.disabled = false
   limit 1;

  select agm.assignment_group_id into v_assignment_group_id
    from public.assignment_groups_members agm
    join public.assignment_groups ag on ag.id = agm.assignment_group_id
   where ag.assignment_id = p_assignment_id and agm.profile_id = v_profile_id
   limit 1;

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
