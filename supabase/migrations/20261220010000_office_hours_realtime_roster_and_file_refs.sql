-- Office hours realtime broadcast fixes (#1490, #1491):
--
-- 1. #1490: Extend broadcast_help_request_students_to_member() so group help
--    request roster changes stay complete on every member's already-open tab
--    without reloading:
--      * On INSERT: send the new row to the added student AND to every
--        existing co-member on the request, and send each existing co-member's
--        row to the newly added student. When create_help_request_with_participants
--        inserts [Alice, Bob], Bob receives both Bob's and Alice's rows on
--        class:<class_id>:user:<Bob>; when Carol is added later, Carol receives
--        Alice's and Bob's rows too while Alice and Bob receive Carol's row.
--      * On DELETE: send DELETE of the removed row to the removed student and
--        to remaining co-members. On a private request, if the removed student
--        no longer has access (not creator and no remaining membership row),
--        also send ID-only DELETE messages for the remaining co-members' rows
--        to the removed student so their client cache evicts them.
--      * On UPDATE: handle profile/request/class reassignment cleanly as
--        removal from the old target and addition/update on the new target,
--        and deliver metadata-only updates to the member and all co-members.
--    Every send targets class:<class_id>:user:<profile_id>, which only that
--    student and class staff can join (check_unified_realtime_authorization),
--    so private request rosters never reach non-participant students or public
--    queue topics.
--
-- 2. #1491: Send help_request_file_references changes to
--    help_queues:<class_id>:staff (mirroring broadcast_help_request_students_to_staff
--    from 20261112020000_help_request_students_staff_broadcast.sql).
--    Previously broadcast_help_request_file_references_change sent only to
--    help_request:<id>, which nobody has joined when create_help_request_with_participants
--    runs, so a TA who had already opened another request earlier never got
--    the new request's code references until reload. Only graders and
--    instructors may join help_queues:<class_id>:staff, and staff can already
--    read every help_request_file_references row in their class.

-- ---------------------------------------------------------------------------
-- #1490: Co-member roster synchronization on class:<class_id>:user:<profile_id>
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.broadcast_help_request_students_to_member()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member record;
  v_is_private boolean;
  v_old_still_has_access boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.class_id IS NOT NULL AND NEW.profile_id IS NOT NULL THEN
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'INSERT',
          'table', TG_TABLE_NAME,
          'row_id', NEW.id,
          'help_request_id', NEW.help_request_id,
          'class_id', NEW.class_id,
          'data', to_jsonb(NEW),
          'timestamp', now()
        ),
        'broadcast',
        'class:' || NEW.class_id || ':user:' || NEW.profile_id,
        true
      );

      FOR v_member IN
        SELECT hrs.*
        FROM public.help_request_students hrs
        WHERE hrs.help_request_id = NEW.help_request_id
          AND hrs.class_id = NEW.class_id
          AND hrs.id <> NEW.id
          AND hrs.profile_id IS NOT NULL
          AND hrs.profile_id <> NEW.profile_id
      LOOP
        -- Notify existing co-member about the newly added student.
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'INSERT',
            'table', TG_TABLE_NAME,
            'row_id', NEW.id,
            'help_request_id', NEW.help_request_id,
            'class_id', NEW.class_id,
            'data', to_jsonb(NEW),
            'timestamp', now()
          ),
          'broadcast',
          'class:' || v_member.class_id || ':user:' || v_member.profile_id,
          true
        );

        -- Catch up the newly added student with the existing co-member's row.
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'INSERT',
            'table', TG_TABLE_NAME,
            'row_id', v_member.id,
            'help_request_id', v_member.help_request_id,
            'class_id', v_member.class_id,
            'data', to_jsonb(v_member),
            'timestamp', now()
          ),
          'broadcast',
          'class:' || NEW.class_id || ':user:' || NEW.profile_id,
          true
        );
      END LOOP;
    END IF;

  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.class_id IS NOT NULL AND OLD.profile_id IS NOT NULL THEN
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'DELETE',
          'table', TG_TABLE_NAME,
          'row_id', OLD.id,
          'help_request_id', OLD.help_request_id,
          'class_id', OLD.class_id,
          'data', to_jsonb(OLD),
          'timestamp', now()
        ),
        'broadcast',
        'class:' || OLD.class_id || ':user:' || OLD.profile_id,
        true
      );

      SELECT hr.is_private
      INTO v_is_private
      FROM public.help_requests hr
      WHERE hr.id = OLD.help_request_id;

      IF v_is_private IS TRUE THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.help_requests hr
          WHERE hr.id = OLD.help_request_id
            AND hr.created_by = OLD.profile_id
        ) OR EXISTS (
          SELECT 1
          FROM public.help_request_students hrs
          WHERE hrs.help_request_id = OLD.help_request_id
            AND hrs.class_id = OLD.class_id
            AND hrs.profile_id = OLD.profile_id
        )
        INTO v_old_still_has_access;
      ELSE
        v_old_still_has_access := true;
      END IF;

      FOR v_member IN
        SELECT hrs.*
        FROM public.help_request_students hrs
        WHERE hrs.help_request_id = OLD.help_request_id
          AND hrs.class_id = OLD.class_id
          AND hrs.profile_id IS NOT NULL
          AND hrs.profile_id <> OLD.profile_id
      LOOP
        -- Notify remaining co-members about the removal.
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'DELETE',
            'table', TG_TABLE_NAME,
            'row_id', OLD.id,
            'help_request_id', OLD.help_request_id,
            'class_id', OLD.class_id,
            'data', to_jsonb(OLD),
            'timestamp', now()
          ),
          'broadcast',
          'class:' || v_member.class_id || ':user:' || v_member.profile_id,
          true
        );

        -- On a private request, if the removed student no longer has access,
        -- send an ID-only DELETE (no row data) so their cache evicts co-members.
        IF v_is_private IS TRUE AND NOT v_old_still_has_access THEN
          PERFORM public.safe_broadcast(
            jsonb_build_object(
              'type', 'table_change',
              'operation', 'DELETE',
              'table', TG_TABLE_NAME,
              'row_id', v_member.id,
              'help_request_id', v_member.help_request_id,
              'class_id', v_member.class_id,
              'timestamp', now()
            ),
            'broadcast',
            'class:' || OLD.class_id || ':user:' || OLD.profile_id,
            true
          );
        END IF;
      END LOOP;
    END IF;

  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.profile_id IS DISTINCT FROM NEW.profile_id
       OR OLD.help_request_id IS DISTINCT FROM NEW.help_request_id
       OR OLD.class_id IS DISTINCT FROM NEW.class_id THEN
      IF OLD.class_id IS NOT NULL AND OLD.profile_id IS NOT NULL THEN
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'DELETE',
            'table', TG_TABLE_NAME,
            'row_id', OLD.id,
            'help_request_id', OLD.help_request_id,
            'class_id', OLD.class_id,
            'data', to_jsonb(OLD),
            'timestamp', now()
          ),
          'broadcast',
          'class:' || OLD.class_id || ':user:' || OLD.profile_id,
          true
        );

        SELECT hr.is_private
        INTO v_is_private
        FROM public.help_requests hr
        WHERE hr.id = OLD.help_request_id;

        IF v_is_private IS TRUE THEN
          SELECT EXISTS (
            SELECT 1
            FROM public.help_requests hr
            WHERE hr.id = OLD.help_request_id
              AND hr.created_by = OLD.profile_id
          ) OR EXISTS (
            SELECT 1
            FROM public.help_request_students hrs
            WHERE hrs.help_request_id = OLD.help_request_id
              AND hrs.class_id = OLD.class_id
              AND hrs.profile_id = OLD.profile_id
          )
          INTO v_old_still_has_access;
        ELSE
          v_old_still_has_access := true;
        END IF;

        FOR v_member IN
          SELECT hrs.*
          FROM public.help_request_students hrs
          WHERE hrs.help_request_id = OLD.help_request_id
            AND hrs.class_id = OLD.class_id
            AND hrs.id <> NEW.id
            AND hrs.profile_id IS NOT NULL
            AND hrs.profile_id <> OLD.profile_id
        LOOP
          IF OLD.help_request_id IS DISTINCT FROM NEW.help_request_id
             OR OLD.class_id IS DISTINCT FROM NEW.class_id THEN
            PERFORM public.safe_broadcast(
              jsonb_build_object(
                'type', 'table_change',
                'operation', 'DELETE',
                'table', TG_TABLE_NAME,
                'row_id', OLD.id,
                'help_request_id', OLD.help_request_id,
                'class_id', OLD.class_id,
                'data', to_jsonb(OLD),
                'timestamp', now()
              ),
              'broadcast',
              'class:' || v_member.class_id || ':user:' || v_member.profile_id,
              true
            );
          END IF;

          IF v_is_private IS TRUE AND NOT v_old_still_has_access THEN
            PERFORM public.safe_broadcast(
              jsonb_build_object(
                'type', 'table_change',
                'operation', 'DELETE',
                'table', TG_TABLE_NAME,
                'row_id', v_member.id,
                'help_request_id', v_member.help_request_id,
                'class_id', v_member.class_id,
                'timestamp', now()
              ),
              'broadcast',
              'class:' || OLD.class_id || ':user:' || OLD.profile_id,
              true
            );
          END IF;
        END LOOP;
      END IF;

      IF NEW.class_id IS NOT NULL AND NEW.profile_id IS NOT NULL THEN
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'INSERT',
            'table', TG_TABLE_NAME,
            'row_id', NEW.id,
            'help_request_id', NEW.help_request_id,
            'class_id', NEW.class_id,
            'data', to_jsonb(NEW),
            'timestamp', now()
          ),
          'broadcast',
          'class:' || NEW.class_id || ':user:' || NEW.profile_id,
          true
        );

        FOR v_member IN
          SELECT hrs.*
          FROM public.help_request_students hrs
          WHERE hrs.help_request_id = NEW.help_request_id
            AND hrs.class_id = NEW.class_id
            AND hrs.id <> NEW.id
            AND hrs.profile_id IS NOT NULL
            AND hrs.profile_id <> NEW.profile_id
        LOOP
          PERFORM public.safe_broadcast(
            jsonb_build_object(
              'type', 'table_change',
              'operation', CASE
                WHEN OLD.help_request_id IS NOT DISTINCT FROM NEW.help_request_id
                 AND OLD.class_id IS NOT DISTINCT FROM NEW.class_id
                THEN 'UPDATE'
                ELSE 'INSERT'
              END,
              'table', TG_TABLE_NAME,
              'row_id', NEW.id,
              'help_request_id', NEW.help_request_id,
              'class_id', NEW.class_id,
              'data', to_jsonb(NEW),
              'timestamp', now()
            ),
            'broadcast',
            'class:' || v_member.class_id || ':user:' || v_member.profile_id,
            true
          );

          PERFORM public.safe_broadcast(
            jsonb_build_object(
              'type', 'table_change',
              'operation', 'INSERT',
              'table', TG_TABLE_NAME,
              'row_id', v_member.id,
              'help_request_id', v_member.help_request_id,
              'class_id', v_member.class_id,
              'data', to_jsonb(v_member),
              'timestamp', now()
            ),
            'broadcast',
            'class:' || NEW.class_id || ':user:' || NEW.profile_id,
            true
          );
        END LOOP;
      END IF;
    ELSE
      IF NEW.class_id IS NOT NULL AND NEW.profile_id IS NOT NULL THEN
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'UPDATE',
            'table', TG_TABLE_NAME,
            'row_id', NEW.id,
            'help_request_id', NEW.help_request_id,
            'class_id', NEW.class_id,
            'data', to_jsonb(NEW),
            'timestamp', now()
          ),
          'broadcast',
          'class:' || NEW.class_id || ':user:' || NEW.profile_id,
          true
        );

        FOR v_member IN
          SELECT hrs.*
          FROM public.help_request_students hrs
          WHERE hrs.help_request_id = NEW.help_request_id
            AND hrs.class_id = NEW.class_id
            AND hrs.id <> NEW.id
            AND hrs.profile_id IS NOT NULL
            AND hrs.profile_id <> NEW.profile_id
        LOOP
          PERFORM public.safe_broadcast(
            jsonb_build_object(
              'type', 'table_change',
              'operation', 'UPDATE',
              'table', TG_TABLE_NAME,
              'row_id', NEW.id,
              'help_request_id', NEW.help_request_id,
              'class_id', NEW.class_id,
              'data', to_jsonb(NEW),
              'timestamp', now()
            ),
            'broadcast',
            'class:' || v_member.class_id || ':user:' || v_member.profile_id,
            true
          );
        END LOOP;
      END IF;
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

-- Only the trigger calls it.
REVOKE ALL ON FUNCTION public.broadcast_help_request_students_to_member() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- #1491: Broadcast help_request_file_references changes to office hours staff
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.broadcast_help_request_file_references_to_staff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_row := OLD;
  ELSE
    v_row := NEW;
  END IF;

  IF v_row.class_id IS NOT NULL THEN
    -- Same payload as the help_request:<id> broadcast, so the client handles both the same way.
    PERFORM public.safe_broadcast(
      jsonb_build_object(
        'type', 'request_change',
        'operation', TG_OP,
        'table', TG_TABLE_NAME,
        'row_id', v_row.id,
        'help_request_id', v_row.help_request_id,
        'class_id', v_row.class_id,
        'data', to_jsonb(v_row),
        'timestamp', now()
      ),
      'broadcast',
      'help_queues:' || v_row.class_id || ':staff',
      true
    );
  END IF;

  RETURN NULL;
END;
$$;

-- Only the trigger calls it.
REVOKE ALL ON FUNCTION public.broadcast_help_request_file_references_to_staff() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_help_request_file_references_to_staff ON public.help_request_file_references;
CREATE TRIGGER broadcast_help_request_file_references_to_staff
AFTER INSERT OR UPDATE OR DELETE ON public.help_request_file_references
FOR EACH ROW EXECUTE FUNCTION public.broadcast_help_request_file_references_to_staff();
