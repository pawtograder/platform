-- Office hours realtime broadcast fixes (#1490, #1491):
--
-- 1. #1490: Extend help_request_students member broadcasts so group help
--    request roster changes stay complete on every member's already-open tab
--    without reloading:
--      * On INSERT (row trigger broadcast_help_request_students_to_member):
--        send the new row to the added student AND to every existing co-member
--        on the request, and send each existing co-member's row to the newly
--        added student. When create_help_request_with_participants inserts
--        [Alice, Bob], Bob receives both Bob's and Alice's rows on
--        class:<class_id>:user:<Bob>; when Carol is added later, Carol receives
--        Alice's and Bob's rows too while Alice and Bob receive Carol's row.
--      * On UPDATE (statement trigger broadcast_help_request_students_update_to_members
--        with REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows):
--        handle profile/request/class reassignment cleanly as DELETE for the
--        old target (including peer rows moved away from the same request in
--        the same bulk UPDATE) and UPDATE (upsert in TableController) for the
--        new target and co-members, and deliver metadata-only updates to the
--        member and all co-members.
--      * On DELETE (statement trigger broadcast_help_request_students_delete_to_members
--        with REFERENCING OLD TABLE AS old_rows):
--        send DELETE of each removed row to the removed student and to
--        surviving co-members, send ID-only DELETEs for peer rows removed by
--        the same statement on the same request, and on a private request where
--        the removed student no longer has access (not creator and no surviving
--        membership row), send ID-only DELETEs for surviving co-members so
--        their client cache evicts them completely even on multi-row deletes.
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
BEGIN
  IF NEW.class_id IS NOT NULL AND NEW.profile_id IS NOT NULL THEN
    -- Serialize concurrent roster additions on the same request so two parallel
    -- transactions never miss each other when querying existing co-members.
    PERFORM pg_advisory_xact_lock(
      hashtextextended('help_request_students:' || NEW.help_request_id::text, 0)
    );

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
      -- Send UPDATE (upsert in TableController) so if the newly added student already
      -- cached this row ID under a stale profile on a public request, it is updated
      -- in place instead of ignored by TableController._handleInsert.
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'UPDATE',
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

  RETURN NULL;
END;
$$;

-- Only the trigger calls it.
REVOKE ALL ON FUNCTION public.broadcast_help_request_students_to_member() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_help_request_students_to_member ON public.help_request_students;
CREATE TRIGGER broadcast_help_request_students_to_member
AFTER INSERT ON public.help_request_students
FOR EACH ROW EXECUTE FUNCTION public.broadcast_help_request_students_to_member();

-- Statement-level UPDATE trigger using OLD/NEW transition tables so bulk
-- reassignments also evict peer memberships moved away from the same request
-- in the same statement.
CREATE OR REPLACE FUNCTION public.broadcast_help_request_students_update_to_members()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_lock_request_id bigint;
  v_pair record;
  v_peer record;
  v_member record;
  v_is_private boolean;
  v_old_still_has_access boolean;
BEGIN
  -- Serialize roster mutations per request in deterministic ascending order so
  -- concurrent INSERT/UPDATE/DELETE transactions never read stale co-members.
  FOR v_lock_request_id IN
    SELECT DISTINCT req_id
    FROM (
      SELECT help_request_id AS req_id FROM old_rows WHERE help_request_id IS NOT NULL
      UNION
      SELECT help_request_id AS req_id FROM new_rows WHERE help_request_id IS NOT NULL
    ) reqs
    ORDER BY req_id
  LOOP
    PERFORM pg_advisory_xact_lock(
      hashtextextended('help_request_students:' || v_lock_request_id::text, 0)
    );
  END LOOP;

  -- Phase 1: emit all evictions/DELETEs before any upserts so multi-row swaps
  -- (e.g. swapping two profiles on the same request in one UPDATE) never delete
  -- a row after its new owner already received its UPDATE.
  FOR v_pair IN
    SELECT
      o.id AS old_id,
      o.help_request_id AS old_help_request_id,
      o.class_id AS old_class_id,
      o.profile_id AS old_profile_id,
      to_jsonb(o) AS old_json,
      n.id AS new_id,
      n.help_request_id AS new_help_request_id,
      n.class_id AS new_class_id,
      n.profile_id AS new_profile_id
    FROM old_rows o
    JOIN new_rows n ON n.id = o.id
    WHERE o.profile_id IS DISTINCT FROM n.profile_id
       OR o.help_request_id IS DISTINCT FROM n.help_request_id
       OR o.class_id IS DISTINCT FROM n.class_id
  LOOP
    IF v_pair.old_class_id IS NOT NULL AND v_pair.old_profile_id IS NOT NULL THEN
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'DELETE',
          'table', TG_TABLE_NAME,
          'row_id', v_pair.old_id,
          'help_request_id', v_pair.old_help_request_id,
          'class_id', v_pair.old_class_id,
          'data', v_pair.old_json,
          'timestamp', now()
        ),
        'broadcast',
        'class:' || v_pair.old_class_id || ':user:' || v_pair.old_profile_id,
        true
      );

      SELECT hr.is_private
      INTO v_is_private
      FROM public.help_requests hr
      WHERE hr.id = v_pair.old_help_request_id;

      IF v_is_private IS TRUE THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.help_requests hr
          WHERE hr.id = v_pair.old_help_request_id
            AND hr.created_by = v_pair.old_profile_id
        ) OR EXISTS (
          SELECT 1
          FROM public.help_request_students hrs
          WHERE hrs.help_request_id = v_pair.old_help_request_id
            AND hrs.class_id = v_pair.old_class_id
            AND hrs.profile_id = v_pair.old_profile_id
        )
        INTO v_old_still_has_access;
      ELSE
        v_old_still_has_access := true;
      END IF;

      -- Evict peer rows that also left (old_help_request_id, old_class_id) in
      -- this statement, unless the recipient (old_profile_id) still owns or
      -- shares the peer's final (new_help_request_id, new_class_id) after the statement.
      FOR v_peer IN
        SELECT o2.id, o2.help_request_id, o2.class_id
        FROM old_rows o2
        JOIN new_rows n2 ON n2.id = o2.id
        WHERE o2.help_request_id = v_pair.old_help_request_id
          AND o2.class_id = v_pair.old_class_id
          AND o2.id <> v_pair.old_id
          AND o2.profile_id IS NOT NULL
          AND o2.profile_id <> v_pair.old_profile_id
          AND (
            o2.help_request_id IS DISTINCT FROM n2.help_request_id
            OR o2.class_id IS DISTINCT FROM n2.class_id
            OR o2.profile_id IS DISTINCT FROM n2.profile_id
          )
          AND n2.profile_id IS DISTINCT FROM v_pair.old_profile_id
          AND NOT EXISTS (
            SELECT 1
            FROM public.help_request_students hrs_final
            WHERE hrs_final.help_request_id = n2.help_request_id
              AND hrs_final.class_id = n2.class_id
              AND hrs_final.profile_id = v_pair.old_profile_id
          )
      LOOP
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'DELETE',
            'table', TG_TABLE_NAME,
            'row_id', v_peer.id,
            'help_request_id', v_peer.help_request_id,
            'class_id', v_peer.class_id,
            'timestamp', now()
          ),
          'broadcast',
          'class:' || v_pair.old_class_id || ':user:' || v_pair.old_profile_id,
          true
        );
      END LOOP;

      FOR v_member IN
        SELECT hrs.*
        FROM public.help_request_students hrs
        WHERE hrs.help_request_id = v_pair.old_help_request_id
          AND hrs.class_id = v_pair.old_class_id
          AND hrs.id <> v_pair.new_id
          AND hrs.profile_id IS NOT NULL
          AND hrs.profile_id <> v_pair.old_profile_id
          -- Only consider recipients who were already on old_help_request_id before
          -- this statement, never a student newly moved into it in the same UPDATE.
          AND NOT EXISTS (
            SELECT 1
            FROM old_rows o_in
            JOIN new_rows n_in ON n_in.id = o_in.id
            WHERE n_in.id = hrs.id
              AND (
                o_in.help_request_id IS DISTINCT FROM v_pair.old_help_request_id
                OR o_in.class_id IS DISTINCT FROM v_pair.old_class_id
                OR o_in.profile_id IS DISTINCT FROM n_in.profile_id
              )
          )
      LOOP
        IF v_pair.old_help_request_id IS DISTINCT FROM v_pair.new_help_request_id
           OR v_pair.old_class_id IS DISTINCT FROM v_pair.new_class_id THEN
          -- Send ID-only DELETE so former private participant metadata is never exposed.
          PERFORM public.safe_broadcast(
            jsonb_build_object(
              'type', 'table_change',
              'operation', 'DELETE',
              'table', TG_TABLE_NAME,
              'row_id', v_pair.old_id,
              'help_request_id', v_pair.old_help_request_id,
              'class_id', v_pair.old_class_id,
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
            'class:' || v_pair.old_class_id || ':user:' || v_pair.old_profile_id,
            true
          );
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- Phase 2: emit all upserts/UPDATEs for the final state of every updated row.
  -- Using operation UPDATE upserts in TableController whether the row is absent
  -- or already cached under a previous profile/request.
  FOR v_pair IN
    SELECT
      o.profile_id AS old_profile_id,
      o.help_request_id AS old_help_request_id,
      o.class_id AS old_class_id,
      n.id AS new_id,
      n.help_request_id AS new_help_request_id,
      n.class_id AS new_class_id,
      n.profile_id AS new_profile_id,
      to_jsonb(n) AS new_json
    FROM old_rows o
    JOIN new_rows n ON n.id = o.id
  LOOP
    IF v_pair.new_class_id IS NOT NULL AND v_pair.new_profile_id IS NOT NULL THEN
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'UPDATE',
          'table', TG_TABLE_NAME,
          'row_id', v_pair.new_id,
          'help_request_id', v_pair.new_help_request_id,
          'class_id', v_pair.new_class_id,
          'data', v_pair.new_json,
          'timestamp', now()
        ),
        'broadcast',
        'class:' || v_pair.new_class_id || ':user:' || v_pair.new_profile_id,
        true
      );

      FOR v_member IN
        SELECT hrs.*
        FROM public.help_request_students hrs
        WHERE hrs.help_request_id = v_pair.new_help_request_id
          AND hrs.class_id = v_pair.new_class_id
          AND hrs.id <> v_pair.new_id
          AND hrs.profile_id IS NOT NULL
          AND hrs.profile_id <> v_pair.new_profile_id
      LOOP
        PERFORM public.safe_broadcast(
          jsonb_build_object(
            'type', 'table_change',
            'operation', 'UPDATE',
            'table', TG_TABLE_NAME,
            'row_id', v_pair.new_id,
            'help_request_id', v_pair.new_help_request_id,
            'class_id', v_pair.new_class_id,
            'data', v_pair.new_json,
            'timestamp', now()
          ),
          'broadcast',
          'class:' || v_member.class_id || ':user:' || v_member.profile_id,
          true
        );

        IF v_pair.old_profile_id IS DISTINCT FROM v_pair.new_profile_id
           OR v_pair.old_help_request_id IS DISTINCT FROM v_pair.new_help_request_id
           OR v_pair.old_class_id IS DISTINCT FROM v_pair.new_class_id THEN
          PERFORM public.safe_broadcast(
            jsonb_build_object(
              'type', 'table_change',
              'operation', 'UPDATE',
              'table', TG_TABLE_NAME,
              'row_id', v_member.id,
              'help_request_id', v_member.help_request_id,
              'class_id', v_member.class_id,
              'data', to_jsonb(v_member),
              'timestamp', now()
            ),
            'broadcast',
            'class:' || v_pair.new_class_id || ':user:' || v_pair.new_profile_id,
            true
          );
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

-- Only the trigger calls it.
REVOKE ALL ON FUNCTION public.broadcast_help_request_students_update_to_members() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_help_request_students_update_to_members ON public.help_request_students;
CREATE TRIGGER broadcast_help_request_students_update_to_members
AFTER UPDATE ON public.help_request_students
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_help_request_students_update_to_members();

-- Statement-level DELETE trigger using OLD transition table so multi-row deletes
-- also evict sibling deleted rows from each removed student's cache (especially on
-- private requests where multiple co-members are removed in a single DELETE).
CREATE OR REPLACE FUNCTION public.broadcast_help_request_students_delete_to_members()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_lock_request_id bigint;
  v_old record;
  v_peer record;
  v_member record;
  v_is_private boolean;
  v_old_still_has_access boolean;
BEGIN
  -- Serialize roster mutations per request in deterministic ascending order so
  -- concurrent INSERT/UPDATE/DELETE transactions never read stale co-members.
  FOR v_lock_request_id IN
    SELECT DISTINCT help_request_id
    FROM old_rows
    WHERE help_request_id IS NOT NULL
    ORDER BY help_request_id
  LOOP
    PERFORM pg_advisory_xact_lock(
      hashtextextended('help_request_students:' || v_lock_request_id::text, 0)
    );
  END LOOP;

  FOR v_old IN
    SELECT *
    FROM old_rows
    WHERE class_id IS NOT NULL
      AND profile_id IS NOT NULL
  LOOP
    -- Deliver the removal to the removed student.
    PERFORM public.safe_broadcast(
      jsonb_build_object(
        'type', 'table_change',
        'operation', 'DELETE',
        'table', TG_TABLE_NAME,
        'row_id', v_old.id,
        'help_request_id', v_old.help_request_id,
        'class_id', v_old.class_id,
        'data', to_jsonb(v_old),
        'timestamp', now()
      ),
      'broadcast',
      'class:' || v_old.class_id || ':user:' || v_old.profile_id,
      true
    );

    -- Evict peer rows deleted in the same statement for the same request so
    -- co-members removed together don't retain each other's cached roster rows.
    FOR v_peer IN
      SELECT o.id, o.help_request_id, o.class_id
      FROM old_rows o
      WHERE o.help_request_id = v_old.help_request_id
        AND o.class_id = v_old.class_id
        AND o.id <> v_old.id
        AND o.profile_id IS NOT NULL
        AND o.profile_id <> v_old.profile_id
    LOOP
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'DELETE',
          'table', TG_TABLE_NAME,
          'row_id', v_peer.id,
          'help_request_id', v_peer.help_request_id,
          'class_id', v_peer.class_id,
          'timestamp', now()
        ),
        'broadcast',
        'class:' || v_old.class_id || ':user:' || v_old.profile_id,
        true
      );
    END LOOP;

    SELECT hr.is_private
    INTO v_is_private
    FROM public.help_requests hr
    WHERE hr.id = v_old.help_request_id;

    IF v_is_private IS TRUE THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.help_requests hr
        WHERE hr.id = v_old.help_request_id
          AND hr.created_by = v_old.profile_id
      ) OR EXISTS (
        SELECT 1
        FROM public.help_request_students hrs
        WHERE hrs.help_request_id = v_old.help_request_id
          AND hrs.class_id = v_old.class_id
          AND hrs.profile_id = v_old.profile_id
      )
      INTO v_old_still_has_access;
    ELSE
      v_old_still_has_access := true;
    END IF;

    FOR v_member IN
      SELECT hrs.*
      FROM public.help_request_students hrs
      WHERE hrs.help_request_id = v_old.help_request_id
        AND hrs.class_id = v_old.class_id
        AND hrs.profile_id IS NOT NULL
        AND hrs.profile_id <> v_old.profile_id
    LOOP
      -- Notify surviving co-members about the removal.
      PERFORM public.safe_broadcast(
        jsonb_build_object(
          'type', 'table_change',
          'operation', 'DELETE',
          'table', TG_TABLE_NAME,
          'row_id', v_old.id,
          'help_request_id', v_old.help_request_id,
          'class_id', v_old.class_id,
          'data', to_jsonb(v_old),
          'timestamp', now()
        ),
        'broadcast',
        'class:' || v_member.class_id || ':user:' || v_member.profile_id,
        true
      );

      -- On a private request, if the removed student no longer has access,
      -- send an ID-only DELETE (no row data) so their cache evicts surviving co-members.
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
          'class:' || v_old.class_id || ':user:' || v_old.profile_id,
          true
        );
      END IF;
    END LOOP;
  END LOOP;

  RETURN NULL;
END;
$$;

-- Only the trigger calls it.
REVOKE ALL ON FUNCTION public.broadcast_help_request_students_delete_to_members() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_help_request_students_delete_to_members ON public.help_request_students;
CREATE TRIGGER broadcast_help_request_students_delete_to_members
AFTER DELETE ON public.help_request_students
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_help_request_students_delete_to_members();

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

  IF TG_OP = 'UPDATE' AND OLD.class_id IS DISTINCT FROM NEW.class_id AND OLD.class_id IS NOT NULL THEN
    -- Evict the reference from the previous class's staff cache when moved across classes.
    PERFORM public.safe_broadcast(
      jsonb_build_object(
        'type', 'request_change',
        'operation', 'DELETE',
        'table', TG_TABLE_NAME,
        'row_id', OLD.id,
        'help_request_id', OLD.help_request_id,
        'class_id', OLD.class_id,
        'timestamp', now()
      ),
      'broadcast',
      'help_queues:' || OLD.class_id || ':staff',
      true
    );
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
