-- QA-PR 6: Fix help_request_students SELECT privacy leak (G-4) and
-- live_poll_responses INSERT closed-poll / impersonation checks (J-2).
--
-- G-4: 20251017190202_improve_help_request_rls_perf.sql relaxed the SELECT policy
-- on help_request_students to allow every member of a class to read all membership
-- rows in that class in order to break circular RLS with help_requests. That let any
-- classmate query help_request_students via PostgREST to discover which students own
-- private office-hours tickets.
--
-- Replace the SELECT policy so:
--   * Staff (instructor, grader, admin in the class) keep full class visibility.
--   * Students see their own membership rows directly (short-circuited via CASE so
--     the LEFT JOIN in help_requests' SELECT policy does not invoke any extra helper).
--   * For other students' rows in the same class, access delegates to
--     public.can_access_help_request(help_request_id), which is SECURITY DEFINER
--     (avoiding RLS recursion with help_requests and help_request_students) and allows
--     classmates on public tickets (is_private = false) and co-members/creators on
--     private tickets (is_private = true).
--
-- J-2: public.can_access_poll_response(poll_id, profile_id) never verified that the
-- poll is live (is_live = true and not past deactivates_at) and returned true
-- unconditionally whenever require_login = false, letting anon or authenticated
-- callers submit responses to stopped polls or forge another student's
-- public_profile_id on no-login polls.
--
-- can_access_poll_response is used solely by the student/anon INSERT policy
-- ("live_polls_responses_insert"). Staff SELECT/INSERT/UPDATE/DELETE policies on
-- live_poll_responses are separate (20261124130100_surveys_polls_by_capability.sql)
-- and do not call this function, so staff retain access to stopped poll results.

-- ---------------------------------------------------------------------------
-- G-4: Tighten help_request_students SELECT policy without RLS recursion
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "Students can view help request members" ON public.help_request_students;

CREATE POLICY "Students can view help request members"
ON public.help_request_students
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.user_privileges up
    WHERE up.user_id = auth.uid()
      AND up.class_id = help_request_students.class_id
      AND (
        CASE
          WHEN up.role IN ('instructor', 'grader', 'admin') THEN true
          WHEN help_request_students.profile_id IN (up.private_profile_id, up.public_profile_id) THEN true
          ELSE public.can_access_help_request(help_request_students.help_request_id)
        END
      )
  )
);

-- ---------------------------------------------------------------------------
-- J-2: Enforce is_live and profile ownership in can_access_poll_response
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.can_access_poll_response(poll_id uuid, profile_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT COALESCE((
    SELECT
      lp.is_live = true
      AND (lp.deactivates_at IS NULL OR lp.deactivates_at > now())
      AND (
        (NOT lp.require_login AND profile_id IS NULL)
        OR (
          auth.uid() IS NOT NULL
          AND profile_id IS NOT NULL
          AND public.authorizeforclass(lp.class_id)
          AND public.authorizeforprofile_in_class(profile_id, lp.class_id)
        )
      )
    FROM public.live_polls lp
    WHERE lp.id = poll_id
  ), false);
$function$;

REVOKE ALL ON FUNCTION public.can_access_poll_response(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_access_poll_response(uuid, uuid) TO anon, authenticated, service_role;
