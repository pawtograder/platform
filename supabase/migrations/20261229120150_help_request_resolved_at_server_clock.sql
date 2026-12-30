-- Stamp help_requests.resolved_at from the database clock when a request is resolved or closed.
--
-- Clients resolve a request with resolved_at: new Date().toISOString(), which is the browser's
-- clock. In the same UPDATE, trigger_help_request_work_sessions() ends the open work session with
-- ended_at = NOW(), which is the database's clock. The wait-time calculation in
-- lib/helpRequestEscalation.ts compares the two, so a browser clock that runs fast makes
-- resolved_at land after the session end and adds a wait that never happened.
--
-- This BEFORE UPDATE trigger sets resolved_at := NOW() only when status moves from a non-terminal
-- value into 'resolved' or 'closed'. NOW() is the transaction start time, so it equals the
-- ended_at written by the AFTER UPDATE work-session trigger for the same statement.
--
-- Other updates keep the written value:
--   - resolved -> closed, and edits to an already terminal row (for example the CLI's --force
--     correction, which preserves the original resolved_at) are not transitions into a terminal
--     status;
--   - INSERTs are not touched, so seeders that create resolved requests with a backdated
--     resolved_at keep working;
--   - reopening (terminal -> open) is left to the code that already clears resolved_at.
--
-- The trigger name sorts after enforce_help_request_update_columns_tr and
-- forbid_help_request_privacy_downgrade_tr, so those checks see the row as the client wrote it.

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.stamp_help_request_resolved_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
    IF NEW.status IN ('resolved', 'closed')
       AND OLD.status NOT IN ('resolved', 'closed') THEN
        NEW.resolved_at := NOW();
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.stamp_help_request_resolved_at() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS stamp_help_request_resolved_at_tr ON public.help_requests;
CREATE TRIGGER stamp_help_request_resolved_at_tr
BEFORE UPDATE OF status ON public.help_requests
FOR EACH ROW
EXECUTE FUNCTION public.stamp_help_request_resolved_at();
