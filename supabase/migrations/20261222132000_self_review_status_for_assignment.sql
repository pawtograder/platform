-- #1052: self-review status per student for the Assignment Home table.
--
-- Assignment Home lists one row per student (a group submission appears once per member), and
-- each student gets their own self-review `review_assignments` row (auto_assign_self_reviews), so
-- this returns one row per student who has a self-review on the assignment. Students without one
-- (no submission yet, or the deadline has not passed) are simply absent.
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
-- SECURITY DEFINER because default graders cannot read other people's review_assignments rows
-- (#1010 limits that SELECT to manage_review_assignments), and Assignment Home shows the same
-- table to every staff member. The guard admits instructors and graders of the assignment's
-- class only, and the function returns nothing but self-review rows.

create or replace function public.get_self_review_status_for_assignment(p_assignment_id bigint)
returns table (
  student_profile_id uuid,
  review_assignment_id bigint,
  submission_id bigint,
  due_date timestamptz,
  completed_at timestamptz,
  status text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_class_id bigint;
  v_self_review_rubric_id bigint;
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
    return;
  end if;

  return query
  select distinct on (ra.assignee_profile_id)
         ra.assignee_profile_id,
         ra.id,
         ra.submission_id,
         ra.due_date,
         ra.completed_at,
         case
           when ra.completed_at is not null or sr.completed_at is not null then 'Completed'
           when ra.due_date is not null and ra.due_date < now() then 'Late'
           when sr.id is not null then 'In Progress'
           else 'Pending'
         end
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
   -- A student can hold more than one self-review row after resubmitting; report the one on the
   -- active submission, then the newest.
   order by ra.assignee_profile_id,
            s.is_active desc nulls last,
            ra.created_at desc,
            ra.id desc;
end;
$$;

revoke all on function public.get_self_review_status_for_assignment(bigint) from public, anon;
grant execute on function public.get_self_review_status_for_assignment(bigint) to authenticated, service_role;
