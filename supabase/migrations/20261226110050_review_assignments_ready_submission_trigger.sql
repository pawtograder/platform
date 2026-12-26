-- 20261226110050_review_assignments_ready_submission_trigger.sql
--
-- Refuses a signed-in user's direct insert of a review assignment on a submission that is not ready
-- to grade (Assign Single Review), with SQLSTATE 23514 and the reason. The check itself,
-- _require_review_assignment_submission_ready, and the readiness rule,
-- _submission_review_unready_reason, are in 20261226110000_submission_ingestion_leases.sql
-- (sections 7 and 9).
--
-- A separate migration so it runs in its own transaction. 20261226110000 holds ACCESS EXCLUSIVE on
-- submissions from its ALTER TABLE until it commits; creating this trigger there would also take
-- SHARE ROW EXCLUSIVE on review_assignments, and bulk_assign_reviews, which writes review_assignments
-- and then reads submissions, could deadlock with it. 20261226110000 takes only ACCESS SHARE on
-- review_assignments (validating a LANGUAGE sql body that reads it), which no writer conflicts with.
-- This file locks review_assignments only.
--
-- Order with 20261226105000's review_assignments_direct_write_rules (#1547): both are BEFORE
-- triggers on review_assignments that act only when current_user is 'authenticated', and
-- PostgreSQL fires them in name order, so #1547's fires first. A caller without
-- manage_review_assignments, an inconsistent target or a refused assignee therefore gets #1547's
-- 42501 before this trigger reads the submission, and learns nothing about it. #1547's trigger also
-- refuses any UPDATE that changes submission_id, so this trigger's UPDATE branch only matters if that
-- rule is ever relaxed.
SET LOCAL lock_timeout = '10s';

-- Acts only on statements a signed-in user sends through PostgREST (current_user 'authenticated'),
-- as review_assignments_direct_write_rules does. The function is SECURITY INVOKER, so inside a
-- SECURITY DEFINER function current_user is its owner and nothing is checked: bulk_assign_reviews
-- (which skips instead), the auto-assign engine, finalize_submission_early and
-- check_assignment_deadlines_passed (self-review assignments), and
-- update_review_assignments_on_submission_deactivation. The CLI runs as service_role.
CREATE OR REPLACE FUNCTION public.review_assignments_require_ready_submission()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.submission_id IS NOT DISTINCT FROM OLD.submission_id THEN
    RETURN NEW;
  END IF;
  PERFORM public._require_review_assignment_submission_ready(NEW.class_id, NEW.submission_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.review_assignments_require_ready_submission() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS review_assignments_require_ready_submission ON public.review_assignments;
CREATE TRIGGER review_assignments_require_ready_submission
BEFORE INSERT OR UPDATE OF submission_id
ON public.review_assignments
FOR EACH ROW EXECUTE FUNCTION public.review_assignments_require_ready_submission();
