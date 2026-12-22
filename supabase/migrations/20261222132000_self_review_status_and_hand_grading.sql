-- A read-only RPC for #1052.
--
-- ---------------------------------------------------------------------------------------------
-- 1. get_self_review_status_for_assignment (#1052): self-review status per student for the
--    Assignment Home table.
-- ---------------------------------------------------------------------------------------------
-- Assignment Home lists one row per student (a group submission appears once per member), and
-- each student gets their own self-review `review_assignments` row (auto_assign_self_reviews), so
-- this returns one status per student who has a self-review on the assignment. Students without
-- one (no submission yet, or the deadline has not passed) are absent.
--
-- `status` uses the same rules as getReviewStatus in the Grading Assignments "Self reviews" tab
-- (app/course/[course_id]/manage/assignments/[assignment_id]/reviews/ReviewsTable.tsx), so both
-- screens agree:
--   Completed    review_assignments.completed_at is set, or the matching submission review
--                (same submission and rubric, graded by the assignee) has completed_at set
--   Late         otherwise, the review's due date has passed
--   In Progress  otherwise, a matching submission review exists
--   Pending      otherwise
-- Completing a group's shared self-review completes every member's review assignment
-- (complete_remaining_review_assignments), so group members read Completed together.
--
-- Access: every instructor and grader of the class, deliberately. Default graders cannot read
-- other people's review_assignments rows (#1010 limits that SELECT to manage_review_assignments),
-- but the maintainer decided that every grader may see every student's self-review STATUS on
-- Assignment Home. That is why the function is SECURITY DEFINER, and why it returns only the
-- status: no review assignment ids, submission ids, due dates or completion times.
--
-- The result is one jsonb object, {"<student private profile id>": "<status>", ...}, rather than
-- a set of rows, so PostgREST's max_rows limit (1000) cannot truncate a large roster.

create function public.get_self_review_status_for_assignment(p_assignment_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_class_id bigint;
  v_self_review_rubric_id bigint;
  v_result jsonb;
begin
  select a.class_id, a.self_review_rubric_id
    into v_class_id, v_self_review_rubric_id
    from public.assignments a
   where a.id = p_assignment_id;

  if v_class_id is null or not public.authorizeforclassgrader(v_class_id) then
    raise exception 'not authorized to read self-review status for this assignment'
      using errcode = '42501';
  end if;

  if v_self_review_rubric_id is null then
    return '{}'::jsonb;
  end if;

  select coalesce(jsonb_object_agg(x.student_profile_id, x.status), '{}'::jsonb)
    into v_result
    from (
      select distinct on (ra.assignee_profile_id)
             ra.assignee_profile_id as student_profile_id,
             case
               when ra.completed_at is not null or sr.completed_at is not null then 'Completed'
               when ra.due_date is not null and ra.due_date < now() then 'Late'
               when sr.id is not null then 'In Progress'
               else 'Pending'
             end as status
        from public.review_assignments ra
        left join public.submissions s on s.id = ra.submission_id
        left join lateral (
          select sr.id, sr.completed_at
            from public.submission_reviews sr
           where sr.submission_id = ra.submission_id
             and sr.rubric_id = ra.rubric_id
             and sr.grader = ra.assignee_profile_id
           order by sr.completed_at desc nulls last, sr.id desc
           limit 1
        ) sr on true
       where ra.assignment_id = p_assignment_id
         and ra.rubric_id = v_self_review_rubric_id
       -- A student can hold more than one self-review row after resubmitting; report the one on
       -- the active submission, then the newest.
       order by ra.assignee_profile_id,
                s.is_active desc nulls last,
                ra.created_at desc,
                ra.id desc
    ) x;

  return v_result;
end;
$$;

revoke all on function public.get_self_review_status_for_assignment(bigint) from public, anon;
grant execute on function public.get_self_review_status_for_assignment(bigint) to authenticated, service_role;
