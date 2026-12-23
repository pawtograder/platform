-- RPCs for #1052 and #1201.
--
-- ---------------------------------------------------------------------------------------------
-- 1. Self-review status on Assignment Home (#1052)
-- ---------------------------------------------------------------------------------------------
-- Assignment Home lists one row per student (a group submission appears once per member), and
-- each student gets their own self-review `review_assignments` row (check_assignment_deadlines_passed
-- and finalize_submission_early create them, both only while the assignment's self-review setting
-- is enabled). Students without one (no submission yet, or the deadline has not passed) have no
-- status and read "Not assigned".
--
-- The status uses the same rules as getReviewStatus in the Grading Assignments "Self reviews" tab
-- (app/course/[course_id]/manage/assignments/[assignment_id]/reviews/ReviewsTable.tsx):
--   Completed    review_assignments.completed_at is set, or the matching submission review
--                (same submission and rubric, graded by the assignee) has completed_at set
--   Late         otherwise, the review's due date has passed
--   In Progress  otherwise, a matching submission review exists
--   Pending      otherwise
-- A student can hold more than one self-review row after resubmitting; the one on the active
-- submission counts, then the newest. Completing a group's shared self-review completes every
-- member's review assignment (complete_remaining_review_assignments), so members read Completed
-- together. Before that, members of one group can read differently, for example In Progress and
-- Pending.
--
-- Access: every instructor and grader of the class, deliberately. Default graders cannot read
-- other people's review_assignments rows (#1010 limits that SELECT to manage_review_assignments),
-- but the maintainer decided that every grader may see every student's self-review STATUS on
-- Assignment Home. So the functions below that read statuses are SECURITY DEFINER with a grader
-- guard, and return only profile ids, submission ids and statuses: no review assignment ids, due
-- dates or completion times.

-- self_review_statuses: the one status calculation, shared by the status RPC and the filtered
-- release check so the two cannot disagree. Internal: it has no guard of its own, so execute is
-- revoked from public, anon and authenticated (service_role keeps the project's default grant);
-- the SECURITY DEFINER callers below check access first.
create function public.self_review_statuses(p_assignment_id bigint, p_self_review_rubric_id bigint)
returns table (student_profile_id uuid, status text)
language sql
stable
set search_path = ''
as $$
  select distinct on (ra.assignee_profile_id)
         ra.assignee_profile_id,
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
     and ra.rubric_id = p_self_review_rubric_id
   order by ra.assignee_profile_id,
            s.is_active desc nulls last,
            ra.created_at desc,
            ra.id desc
$$;

revoke all on function public.self_review_statuses(bigint, bigint) from public, anon, authenticated;

-- get_self_review_status_for_assignment: every student's status, for the Self Review column.
-- One jsonb object, {"<student private profile id>": "<status>", ...}, rather than a set of rows,
-- so PostgREST's max_rows limit (1000) cannot truncate a large roster. When the assignment's
-- self-review setting is not enabled the result is '{}', even if review assignments remain.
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
  v_self_review_enabled boolean;
begin
  select a.class_id, a.self_review_rubric_id, coalesce(srs.enabled, false)
    into v_class_id, v_self_review_rubric_id, v_self_review_enabled
    from public.assignments a
    left join public.assignment_self_review_settings srs on srs.id = a.self_review_setting_id
   where a.id = p_assignment_id;

  if v_class_id is null or not public.authorizeforclassgrader(v_class_id) then
    raise exception 'not authorized to read self-review status for this assignment'
      using errcode = '42501';
  end if;

  if v_self_review_rubric_id is null or not v_self_review_enabled then
    return '{}'::jsonb;
  end if;

  return (
    select coalesce(jsonb_object_agg(x.student_profile_id, x.status), '{}'::jsonb)
      from public.self_review_statuses(p_assignment_id, v_self_review_rubric_id) x
  );
end;
$$;

revoke all on function public.get_self_review_status_for_assignment(bigint) from public, anon;
grant execute on function public.get_self_review_status_for_assignment(bigint) to authenticated, service_role;

-- check_self_review_filter_for_submissions: before a bulk release or unrelease chosen under a
-- Self Review filter, find every current member of the selected submissions whose status is not
-- one the filter allows. A group submission is released for all its members, so a partner who is
-- outside the filter blocks it just as the selected student would. Members are the enrolled (not
-- disabled) students among the submitter of an individual submission or the members of the group,
-- the same people Assignment Home lists for the submission.
--
-- p_allowed_statuses are the filter's values: 'Completed', 'In Progress', 'Late', 'Pending' and
-- 'Not assigned' (no self-review). Anything else, an empty list, or an assignment whose
-- self-review setting is off raises 22023 / 55000, so a bad filter never releases anything.
--
-- Returns {"submission_ids": [...], "mismatches": [{"submission_id", "student_profile_id",
-- "status"}]}. submission_ids are the submissions that were checked: active submissions of this
-- assignment and class, with at least one current member. Only these may be released, so a
-- submission that was inactive, or had no members, when checked is never released by the call
-- even if it changes before the release runs. An empty mismatch list means every checked member
-- matches.
--
-- Locking. It takes FOR SHARE locks, with NOWAIT, on the members' self-review review_assignments
-- rows and on the self-review submission_reviews rows of their submissions, then reads the
-- statuses. These locks last until the caller's transaction ends, so in the release RPCs below:
--   * A completion, or a start (setting the grader), is an UPDATE of one of those rows. If it is
--     already in progress, NOWAIT fails at once with 55P03 and nothing is released; the grader
--     tries again. If it starts after the lock, it waits and commits after the release.
--   * A completion committed before the lock is seen, because the status query runs after the
--     lock statement and READ COMMITTED gives each statement a fresh snapshot.
--   * NOWAIT means this function never waits for a lock, so it cannot be part of a deadlock cycle.
--     The completion triggers lock these rows in both orders (submission review then review
--     assignments, and review assignment then siblings then submission review), which is why it
--     must not wait. FOR SHARE does not conflict with another check's FOR SHARE, and the release
--     UPDATE that follows touches only the grading review, submissions and comment rows, not
--     these.
--   * NOWAIT applies to these two lock statements. The release UPDATE and its cascade triggers that
--     run afterwards take their own locks and can wait, as they do when the release functions are
--     called directly.
--   Not covered: rows inserted during the call (a new review assignment turning "Not assigned"
--   into "Pending", or a first matching submission review) are not locked; the due date passing
--   during the call is not a row change; and enrollment and group membership are read once, not
--   locked, so a partner added or reinstated during the call is not checked. Each window is the
--   length of one call.
create function public.check_self_review_filter_for_submissions(
  p_assignment_id bigint,
  p_submission_ids bigint[],
  p_allowed_statuses text[]
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_class_id bigint;
  v_self_review_rubric_id bigint;
  v_self_review_enabled boolean;
  v_members uuid[];
  v_member_submissions bigint[];
  v_mismatches jsonb;
begin
  select a.class_id, a.self_review_rubric_id, coalesce(srs.enabled, false)
    into v_class_id, v_self_review_rubric_id, v_self_review_enabled
    from public.assignments a
    left join public.assignment_self_review_settings srs on srs.id = a.self_review_setting_id
   where a.id = p_assignment_id;

  if v_class_id is null or not public.authorizeforclassgrader(v_class_id) then
    raise exception 'not authorized to read self-review status for this assignment'
      using errcode = '42501';
  end if;

  if p_allowed_statuses is null or cardinality(p_allowed_statuses) = 0
     or exists (
       select 1 from unnest(p_allowed_statuses) v
        where v is null or v not in ('Completed', 'In Progress', 'Late', 'Pending', 'Not assigned')
     ) then
    raise exception 'unknown self-review status in filter: %', p_allowed_statuses
      using errcode = '22023';
  end if;

  if v_self_review_rubric_id is null or not v_self_review_enabled then
    raise exception 'self-review is not enabled for this assignment'
      using errcode = '55000';
  end if;

  if p_submission_ids is null or cardinality(p_submission_ids) = 0 then
    return jsonb_build_object('submission_ids', '[]'::jsonb, 'mismatches', '[]'::jsonb);
  end if;

  with candidates as (
    select s.id, s.profile_id, s.assignment_group_id
      from public.submissions s
     where s.id = any (p_submission_ids)
       and s.assignment_id = p_assignment_id
       and s.class_id = v_class_id
       and s.is_active
  ), members as (
    select c.id as submission_id, c.profile_id as student_profile_id
      from candidates c
     where c.assignment_group_id is null and c.profile_id is not null
    union
    select c.id, agm.profile_id
      from candidates c
      join public.assignment_groups_members agm on agm.assignment_group_id = c.assignment_group_id
     where c.assignment_group_id is not null
  )
  select array_agg(m.submission_id order by m.submission_id, m.student_profile_id),
         array_agg(m.student_profile_id order by m.submission_id, m.student_profile_id)
    into v_member_submissions, v_members
    from members m
    join public.user_roles ur
      on ur.private_profile_id = m.student_profile_id
     and ur.class_id = v_class_id
     and ur.role = 'student'::public.app_role
     and ur.disabled = false;
  if v_members is null then
    return jsonb_build_object('submission_ids', '[]'::jsonb, 'mismatches', '[]'::jsonb);
  end if;

  begin
    perform 1
       from public.review_assignments ra
      where ra.assignment_id = p_assignment_id
        and ra.rubric_id = v_self_review_rubric_id
        and ra.assignee_profile_id = any (v_members)
      order by ra.id
        for share nowait;
    perform 1
       from public.submission_reviews sr
      where sr.rubric_id = v_self_review_rubric_id
        and sr.submission_id in (
          select ra.submission_id
            from public.review_assignments ra
           where ra.assignment_id = p_assignment_id
             and ra.rubric_id = v_self_review_rubric_id
             and ra.assignee_profile_id = any (v_members)
        )
      order by sr.id
        for share nowait;
  exception when lock_not_available then
    raise exception 'a self-review in this selection is being saved right now; try again'
      using errcode = '55P03';
  end;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'submission_id', m.submission_id,
               'student_profile_id', m.student_profile_id,
               'status', coalesce(st.status, 'Not assigned')
             )
             order by m.submission_id, m.student_profile_id
           ),
           '[]'::jsonb
         )
    into v_mismatches
    from unnest(v_member_submissions, v_members) as m(submission_id, student_profile_id)
    left join public.self_review_statuses(p_assignment_id, v_self_review_rubric_id) st
      on st.student_profile_id = m.student_profile_id
   where coalesce(st.status, 'Not assigned') <> all (p_allowed_statuses);

  return jsonb_build_object(
    'submission_ids', (select jsonb_agg(distinct x) from unnest(v_member_submissions) x),
    'mismatches', v_mismatches
  );
end;
$$;

revoke all on function public.check_self_review_filter_for_submissions(bigint, bigint[], text[]) from public, anon;
grant execute on function public.check_self_review_filter_for_submissions(bigint, bigint[], text[])
  to authenticated, service_role;

-- release_ / unrelease_grading_reviews_if_self_review_matches: the bulk
-- actions Assignment Home calls while a Self Review filter is on. One call checks and acts in one
-- transaction: if any member of the selected submissions is outside the filter, nothing changes
-- and the mismatches come back; otherwise the existing release or unrelease function runs on the
-- submissions the check verified, never on the raw input list.
-- SECURITY INVOKER, so that function's checks (RLS on submission_reviews) apply to the caller
-- exactly as when it is called directly. They set no search_path, so the release cascade
-- triggers run with the caller's usual one, as they do today.
-- Returns {"affected": <rows changed>, "mismatches": [...]}.
create function public.release_grading_reviews_if_self_review_matches(
  p_assignment_id bigint,
  p_submission_ids bigint[],
  p_allowed_statuses text[]
)
returns jsonb
language plpgsql
volatile
security invoker
as $$
declare
  v_check jsonb;
  v_verified bigint[];
begin
  v_check := public.check_self_review_filter_for_submissions(p_assignment_id, p_submission_ids, p_allowed_statuses);
  if jsonb_array_length(v_check -> 'mismatches') > 0 then
    return jsonb_build_object('affected', 0, 'mismatches', v_check -> 'mismatches');
  end if;
  select coalesce(array_agg(x::bigint), array[]::bigint[])
    into v_verified
    from jsonb_array_elements_text(v_check -> 'submission_ids') x;
  return jsonb_build_object(
    'affected', public.release_grading_reviews_for_submissions(p_assignment_id, v_verified),
    'mismatches', '[]'::jsonb
  );
end;
$$;

create function public.unrelease_grading_reviews_if_self_review_matches(
  p_assignment_id bigint,
  p_submission_ids bigint[],
  p_allowed_statuses text[]
)
returns jsonb
language plpgsql
volatile
security invoker
as $$
declare
  v_check jsonb;
  v_verified bigint[];
begin
  v_check := public.check_self_review_filter_for_submissions(p_assignment_id, p_submission_ids, p_allowed_statuses);
  if jsonb_array_length(v_check -> 'mismatches') > 0 then
    return jsonb_build_object('affected', 0, 'mismatches', v_check -> 'mismatches');
  end if;
  select coalesce(array_agg(x::bigint), array[]::bigint[])
    into v_verified
    from jsonb_array_elements_text(v_check -> 'submission_ids') x;
  return jsonb_build_object(
    'affected', public.unrelease_grading_reviews_for_submissions(p_assignment_id, v_verified),
    'mismatches', '[]'::jsonb
  );
end;
$$;

revoke all on function public.release_grading_reviews_if_self_review_matches(bigint, bigint[], text[])
  from public, anon;
revoke all on function public.unrelease_grading_reviews_if_self_review_matches(bigint, bigint[], text[])
  from public, anon;
grant execute on function public.release_grading_reviews_if_self_review_matches(bigint, bigint[], text[])
  to authenticated;
grant execute on function public.unrelease_grading_reviews_if_self_review_matches(bigint, bigint[], text[])
  to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. get_assignment_ids_with_hand_grading (#1201): which assignments in a class have hand
--    grading, so student pages can say "manual grading pending" until the grade is released.
-- ---------------------------------------------------------------------------------------------
-- An assignment has hand grading when its grading rubric (assignments.grading_rubric_id) has a
-- criterion with at least one check: _submission_review_recompute_scores scores only criteria
-- that have checks. This holds for every rubric mode, including penalty-only, whose criteria add
-- no points but can lower the total at release. It does not depend on total_points versus
-- autograder_points.
--
-- SECURITY DEFINER because students cannot always read the rubric: rubric_checks RLS hides checks
-- until they are applied or released, and a private grading rubric hides its criteria. The
-- function reveals only which assignment ids have hand grading. Students get released assignments
-- only, the same set their dashboard lists. One bigint[] value, so max_rows cannot truncate it.

create function public.get_assignment_ids_with_hand_grading(p_class_id bigint)
returns bigint[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_is_staff boolean;
  v_ids bigint[];
begin
  if p_class_id is null or not public.authorizeforclass(p_class_id) then
    raise exception 'not authorized to read hand grading for this class'
      using errcode = '42501';
  end if;
  v_is_staff := public.authorizeforclassgrader(p_class_id);

  select coalesce(array_agg(a.id order by a.id), array[]::bigint[])
    into v_ids
    from public.assignments a
   where a.class_id = p_class_id
     and a.grading_rubric_id is not null
     and (v_is_staff or a.release_date is null or a.release_date <= now())
     and exists (
       select 1
         from public.rubric_criteria c
         join public.rubric_checks ch on ch.rubric_criteria_id = c.id
        where c.rubric_id = a.grading_rubric_id
     );

  return v_ids;
end;
$$;

revoke all on function public.get_assignment_ids_with_hand_grading(bigint) from public, anon;
grant execute on function public.get_assignment_ids_with_hand_grading(bigint) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. get_assignments_for_student_dashboard (#1201): also return grader_run_failed.
-- ---------------------------------------------------------------------------------------------
-- The student Assignments tab labels the latest submission with its autograder score until the
-- grade is released. A workflow that ends without a grader run gets a placeholder row with score
-- 0, the default max_score of 100 and a failure in `errors` (missingGraderResult.ts), and the tab
-- showed it as a real 0/100 because the RPC said nothing about errors.
--
-- grader_run_failed is _grader_result_errors_indicate_failure(errors): the Grade tab's rule,
-- graderResultIndicatesFailure in lib/graderResultStatus.ts, in SQL. Any non-null payload is a
-- failure except an object whose is_warning is exactly true (the preserved-result warning).
-- The RPC returns only this boolean, never the errors payload: it is SECURITY DEFINER and joins
-- grader_results by the submission, while grader_results' own SELECT policy checks the row's
-- ownership fields, so for an inconsistent legacy row the two can disagree.
-- tests/sql/self-review-status-and-hand-grading.sql and tests/unit/graderRunFailedRule.test.ts
-- check the SQL and TypeScript rules against one shared list of cases.

create function public._grader_result_errors_indicate_failure(p_errors json)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_errors is null or json_typeof(p_errors) = 'null' then false
    when json_typeof(p_errors) = 'object'
         and json_typeof(p_errors -> 'is_warning') = 'boolean'
         and (p_errors ->> 'is_warning') = 'true' then false
    else true
  end
$$;

revoke all on function public._grader_result_errors_indicate_failure(json) from public, anon, authenticated;
grant execute on function public._grader_result_errors_indicate_failure(json) to service_role;

-- Return type changes, so the function is dropped and recreated. Everything else is copied
-- verbatim from its latest definition, 20261220031500_dashboard_self_review_due_date_and_status.sql,
-- including the authorization gate, the `sr.released = true` release gate, the active-submission
-- preference and the execute grants. The new column is last so no existing column moves.

DROP FUNCTION IF EXISTS public.get_assignments_for_student_dashboard(bigint, uuid);

CREATE FUNCTION public.get_assignments_for_student_dashboard(
  p_class_id bigint,
  p_student_profile_id uuid
) RETURNS TABLE (
  id bigint,
  created_at timestamptz,
  class_id bigint,
  title text,
  release_date timestamptz,
  due_date timestamptz,
  student_repo_prefix text,
  total_points numeric,
  has_autograder boolean,
  has_handgrader boolean,
  description text,
  slug text,
  template_repo text,
  allow_student_formed_groups boolean,
  group_config public.assignment_group_mode,
  group_formation_deadline timestamptz,
  max_group_size integer,
  min_group_size integer,
  archived_at timestamptz,
  autograder_points bigint,
  grading_rubric_id bigint,
  max_late_tokens integer,
  latest_template_sha text,
  meta_grading_rubric_id bigint,
  self_review_rubric_id bigint,
  self_review_setting_id bigint,
  gradebook_column_id bigint,
  minutes_due_after_lab integer,
  allow_not_graded_submissions boolean,
  student_profile_id uuid,
  student_user_id uuid,
  submission_id bigint,
  submission_created_at timestamptz,
  submission_is_active boolean,
  submission_ordinal integer,
  grader_result_id bigint,
  grader_result_score numeric,
  grader_result_max_score numeric,
  repository_id bigint,
  repository text,
  is_github_ready boolean,
  assignment_self_review_setting_id bigint,
  self_review_enabled boolean,
  self_review_deadline_offset bigint,
  review_assignment_id bigint,
  review_submission_id bigint,
  submission_review_id bigint,
  submission_review_completed_at timestamptz,
  due_date_exception_id bigint,
  exception_hours integer,
  exception_minutes integer,
  exception_tokens_consumed integer,
  exception_created_at timestamptz,
  exception_creator_id uuid,
  exception_note text,
  grading_submission_review_id bigint,
  grading_submission_review_completed_at timestamptz,
  grading_total_score numeric,
  review_assignment_due_date timestamptz,
  review_assignment_completed_at timestamptz,
  grader_run_failed boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  -- Authorization gate (top of function, single explicit check).
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.class_id = p_class_id
      AND ur.user_id = auth.uid()
      AND ur.disabled = false
      AND (
        (ur.role = 'student'::public.app_role AND ur.private_profile_id = p_student_profile_id)
        OR ur.role = 'instructor'::public.app_role
        OR ur.role = 'grader'::public.app_role
      )
  ) THEN
    RAISE EXCEPTION 'not authorized to read assignments dashboard for this student'
      USING ERRCODE = '42501';
  END IF;

  -- Body: same CTE chain that the previous view used, but `ur_students` is bounded
  -- to the single requested (class, student) so every downstream join is O(assignments)
  -- rather than O(class_students * assignments).
  RETURN QUERY
  WITH ur_students AS (
    SELECT ur.class_id,
           ur.private_profile_id AS student_profile_id,
           ur.user_id AS student_user_id
    FROM public.user_roles ur
    WHERE ur.class_id = p_class_id
      AND ur.private_profile_id = p_student_profile_id
      AND ur.role = 'student'::public.app_role
      AND ur.disabled = false
  ), latest_submission AS (
    SELECT a.id AS assignment_id,
           s_ind.id AS submission_id,
           s_ind.created_at AS submission_created_at,
           s_ind.is_active AS submission_is_active,
           s_ind.ordinal AS submission_ordinal,
           ur.student_profile_id
    FROM public.assignments a
    JOIN ur_students ur ON ur.class_id = a.class_id
    LEFT JOIN LATERAL (
        SELECT s.id, s.created_at, s.is_active, s.ordinal
        FROM public.submissions s
        WHERE s.assignment_id = a.id
          AND s.profile_id = ur.student_profile_id
          AND s.assignment_group_id IS NULL
        -- Prefer the active submission; fall back to most recent. The grade shown should be
        -- the active/graded submission's, not a later not-for-grading scratch submission's.
        ORDER BY s.is_active DESC, s.created_at DESC
        LIMIT 1
    ) s_ind ON TRUE
  ), student_group AS (
    SELECT a.id AS assignment_id,
           ur.student_profile_id,
           agm.assignment_group_id
    FROM public.assignments a
    JOIN ur_students ur ON ur.class_id = a.class_id
    LEFT JOIN public.assignment_groups_members agm
      ON agm.assignment_id = a.id
     AND agm.profile_id = ur.student_profile_id
  ), latest_group_submission AS (
    SELECT sg.assignment_id,
           sg.student_profile_id,
           s_grp.id AS submission_id,
           s_grp.created_at AS submission_created_at,
           s_grp.is_active AS submission_is_active,
           s_grp.ordinal AS submission_ordinal
    FROM student_group sg
    LEFT JOIN LATERAL (
        SELECT s.id, s.created_at, s.is_active, s.ordinal
        FROM public.submissions s
        WHERE s.assignment_id = sg.assignment_id
          AND s.assignment_group_id = sg.assignment_group_id
        -- Prefer the active submission; fall back to most recent (see individual branch above).
        ORDER BY s.is_active DESC, s.created_at DESC
        LIMIT 1
    ) s_grp ON TRUE
  ), chosen_submission AS (
    SELECT DISTINCT ON (assignment_id, student_profile_id)
           assignment_id,
           student_profile_id,
           submission_id,
           submission_created_at,
           submission_is_active,
           submission_ordinal
    FROM (
        SELECT ls.assignment_id, ls.student_profile_id, ls.submission_id,
               ls.submission_created_at, ls.submission_is_active, ls.submission_ordinal
        FROM latest_submission ls
        UNION ALL
        SELECT lgs.assignment_id, lgs.student_profile_id, lgs.submission_id,
               lgs.submission_created_at, lgs.submission_is_active, lgs.submission_ordinal
        FROM latest_group_submission lgs
    ) x
    -- A student is in at most one mode per assignment, so exactly one branch yields a real
    -- row (the other has NULLs). NULLS LAST keeps the real row; the is_active tiebreaker
    -- matches the per-mode LATERAL preference for the active submission.
    ORDER BY assignment_id, student_profile_id,
             submission_is_active DESC NULLS LAST, submission_created_at DESC NULLS LAST
  ), grader_result_for_submission AS (
    SELECT cs.assignment_id,
           cs.student_profile_id,
           gr.id AS grader_result_id,
           gr.score AS grader_result_score,
           gr.max_score AS grader_result_max_score,
           -- No grader result, no failure. Never the errors payload itself (see above).
           CASE WHEN gr.id IS NULL THEN false
                ELSE public._grader_result_errors_indicate_failure(gr.errors)
           END AS grader_run_failed
    FROM chosen_submission cs
    LEFT JOIN public.grader_results gr ON gr.submission_id = cs.submission_id
  ), grading_review_for_submission AS (
    SELECT cs.assignment_id,
           cs.student_profile_id,
           sr.id AS grading_submission_review_id,
           sr.completed_at AS grading_submission_review_completed_at,
           COALESCE(
             CASE
               WHEN NULLIF(sr.per_student_grading_totals ->> cs.student_profile_id::text, '') ~ '^[+-]?[0-9]+(\.[0-9]+)?$'
               THEN (NULLIF(sr.per_student_grading_totals ->> cs.student_profile_id::text, ''))::numeric
               ELSE NULL
             END,
             CASE
               WHEN NULLIF(sr.individual_scores ->> cs.student_profile_id::text, '') ~ '^[+-]?[0-9]+(\.[0-9]+)?$'
               THEN (NULLIF(sr.individual_scores ->> cs.student_profile_id::text, ''))::numeric
               ELSE NULL
             END,
             sr.total_score
           ) AS grading_total_score
    FROM chosen_submission cs
    LEFT JOIN public.submissions s ON s.id = cs.submission_id
    -- Release gate: only join the grading review once it is released, mirroring the
    -- student RLS the prior security_invoker view relied on. Unreleased reviews yield
    -- NULL score columns and the frontend falls back to the autograder score.
    LEFT JOIN public.submission_reviews sr ON sr.id = s.grading_review_id AND sr.released = true
  ), chosen_repository AS (
    SELECT cs.assignment_id,
           cs.student_profile_id,
           repo.repository_id,
           repo.repository,
           repo.is_github_ready
    FROM chosen_submission cs
    LEFT JOIN student_group sg
      ON sg.assignment_id = cs.assignment_id AND sg.student_profile_id = cs.student_profile_id
    LEFT JOIN public.submissions sub ON sub.id = cs.submission_id
    LEFT JOIN LATERAL (
        SELECT r.id AS repository_id, r.repository, r.is_github_ready
        FROM public.repositories r
        WHERE r.assignment_id = cs.assignment_id
          AND (
            (sub.id IS NOT NULL AND sub.assignment_group_id IS NOT NULL
             AND r.assignment_group_id = sub.assignment_group_id)
            OR (sub.id IS NOT NULL AND sub.assignment_group_id IS NULL AND r.profile_id = cs.student_profile_id AND r.assignment_group_id IS NULL)
            OR (
              sub.id IS NULL
              AND (
                (sg.assignment_group_id IS NOT NULL AND r.assignment_group_id = sg.assignment_group_id)
                OR (r.profile_id = cs.student_profile_id AND r.assignment_group_id IS NULL)
              )
            )
          )
        ORDER BY
          CASE
            WHEN sub.id IS NOT NULL AND sub.assignment_group_id IS NOT NULL
                 AND r.assignment_group_id = sub.assignment_group_id THEN 0
            WHEN sub.id IS NOT NULL AND sub.assignment_group_id IS NULL
                 AND r.profile_id = cs.student_profile_id AND r.assignment_group_id IS NULL THEN 0
            WHEN sub.id IS NULL AND r.assignment_group_id IS NOT NULL THEN 1
            WHEN sub.id IS NULL AND r.profile_id = cs.student_profile_id AND r.assignment_group_id IS NULL THEN 2
            ELSE 3
          END,
          r.id
        LIMIT 1
    ) repo ON TRUE
  ), review_info AS (
    SELECT a.id AS assignment_id,
           ur.student_profile_id,
           ri.review_assignment_id,
           ri.review_submission_id,
           ri.review_assignment_due_date,
           ri.review_assignment_completed_at,
           ri.submission_review_id,
           ri.submission_review_completed_at
    FROM public.assignments a
    JOIN ur_students ur ON ur.class_id = a.class_id
    LEFT JOIN chosen_submission cs
      ON cs.assignment_id = a.id AND cs.student_profile_id = ur.student_profile_id
    LEFT JOIN LATERAL (
        SELECT ra.id AS review_assignment_id,
               ra.submission_id AS review_submission_id,
               ra.due_date AS review_assignment_due_date,
               ra.completed_at AS review_assignment_completed_at,
               sr.id AS submission_review_id,
               sr.completed_at AS submission_review_completed_at
        FROM public.review_assignments ra
        LEFT JOIN public.submission_reviews sr ON sr.id = ra.submission_review_id
        WHERE ra.assignment_id = a.id
          AND ra.assignee_profile_id = ur.student_profile_id
          -- Scope strictly to the self-review rubric so peer/other review assignments on the same
          -- assignment never masquerade as the student's self-review (#527, #1051).
          AND ra.rubric_id = a.self_review_rubric_id
          -- Release gate: mirror the review_assignments RLS the prior security_invoker view
          -- relied on, so an unreleased self-review's ids don't surface on the dashboard
          -- (the frontend renders a clickable "Self Review for X" row off review_assignment_id).
          AND (ra.release_date IS NULL OR ra.release_date <= now())
        ORDER BY (ra.submission_id = cs.submission_id) DESC NULLS LAST,
                 ra.created_at DESC,
                 ra.id DESC
        LIMIT 1
    ) ri ON TRUE
  ), due_date_ex AS (
    SELECT a.id AS assignment_id,
           ur.student_profile_id,
           ade.id AS due_date_exception_id,
           ade.hours AS exception_hours,
           ade.minutes AS exception_minutes,
           ade.tokens_consumed AS exception_tokens_consumed,
           ade.created_at AS exception_created_at,
           ade.creator_id AS exception_creator_id,
           ade.note AS exception_note
    FROM public.assignments a
    JOIN ur_students ur ON ur.class_id = a.class_id
    LEFT JOIN LATERAL (
        SELECT ade.*
        FROM public.assignment_due_date_exceptions ade
        WHERE ade.assignment_id = a.id
          AND (ade.student_id = ur.student_profile_id OR
               ade.assignment_group_id IN (
                   SELECT agm.assignment_group_id
                   FROM public.assignment_groups_members agm
                   WHERE agm.profile_id = ur.student_profile_id
                     AND agm.assignment_id = a.id
               ))
        ORDER BY ade.created_at DESC
        LIMIT 1
    ) ade ON TRUE
  )
  SELECT a.id,
         a.created_at,
         a.class_id,
         a.title,
         a.release_date,
         public.calculate_final_due_date(a.id, ur.student_profile_id, sg.assignment_group_id) AS due_date,
         a.student_repo_prefix,
         a.total_points,
         a.has_autograder,
         a.has_handgrader,
         a.description,
         a.slug,
         a.template_repo,
         a.allow_student_formed_groups,
         a.group_config,
         a.group_formation_deadline,
         a.max_group_size,
         a.min_group_size,
         a.archived_at,
         a.autograder_points,
         a.grading_rubric_id,
         a.max_late_tokens,
         a.latest_template_sha,
         a.meta_grading_rubric_id,
         a.self_review_rubric_id,
         a.self_review_setting_id,
         a.gradebook_column_id,
         a.minutes_due_after_lab,
         a.allow_not_graded_submissions,
         ur.student_profile_id,
         ur.student_user_id,
         cs.submission_id,
         cs.submission_created_at,
         cs.submission_is_active,
         cs.submission_ordinal,
         gr.grader_result_id,
         gr.grader_result_score,
         gr.grader_result_max_score,
         sr.repository_id,
         sr.repository,
         sr.is_github_ready,
         asrs.id AS assignment_self_review_setting_id,
         asrs.enabled AS self_review_enabled,
         asrs.deadline_offset AS self_review_deadline_offset,
         ri.review_assignment_id,
         ri.review_submission_id,
         ri.submission_review_id,
         ri.submission_review_completed_at,
         de.due_date_exception_id,
         de.exception_hours,
         de.exception_minutes,
         de.exception_tokens_consumed,
         de.exception_created_at,
         de.exception_creator_id,
         de.exception_note,
         gv.grading_submission_review_id,
         gv.grading_submission_review_completed_at,
         gv.grading_total_score,
         ri.review_assignment_due_date,
         ri.review_assignment_completed_at,
         gr.grader_run_failed
  FROM public.assignments a
  JOIN ur_students ur ON ur.class_id = a.class_id
  LEFT JOIN chosen_submission cs
    ON cs.assignment_id = a.id AND cs.student_profile_id = ur.student_profile_id
  LEFT JOIN grader_result_for_submission gr
    ON gr.assignment_id = a.id AND gr.student_profile_id = ur.student_profile_id
  LEFT JOIN grading_review_for_submission gv
    ON gv.assignment_id = a.id AND gv.student_profile_id = ur.student_profile_id
  LEFT JOIN chosen_repository sr
    ON sr.assignment_id = a.id AND sr.student_profile_id = ur.student_profile_id
  LEFT JOIN public.assignment_self_review_settings asrs
    ON asrs.id = a.self_review_setting_id
  LEFT JOIN review_info ri
    ON ri.assignment_id = a.id AND ri.student_profile_id = ur.student_profile_id
  -- student_group is the same CTE chosen_repository already uses; it is LEFT JOINed on
  -- (assignment_id, profile_id), which unique_assignment_group_member makes unique, so it
  -- cannot fan out. It supplies the group whose exceptions calculate_final_due_date must add.
  LEFT JOIN student_group sg
    ON sg.assignment_id = a.id AND sg.student_profile_id = ur.student_profile_id
  LEFT JOIN due_date_ex de
    ON de.assignment_id = a.id AND de.student_profile_id = ur.student_profile_id
  -- Release gate: hide assignments not yet released from the student dashboard. A NULL
  -- release_date is treated as released, matching the individual-assignment page redirect.
  WHERE a.archived_at IS NULL
    AND (a.release_date IS NULL OR a.release_date <= now());
END
$$;

REVOKE ALL ON FUNCTION public.get_assignments_for_student_dashboard(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_assignments_for_student_dashboard(bigint, uuid) TO authenticated, service_role;
