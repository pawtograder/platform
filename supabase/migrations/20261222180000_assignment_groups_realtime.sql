-- Realtime for assignment groups and their members (#1279).
--
-- The course controller caches every assignment group in the class, with its members embedded,
-- for as long as the course stays open. Nothing broadcast changes to assignment_groups or
-- assignment_groups_members, so Manage Groups kept showing the groups as they were when the cache
-- loaded: groups students formed, moves made by the instructor-move edge function, another staff
-- member's publish or Copy Groups all stayed invisible until a full page reload.
--
-- Both tables now broadcast on the staff channel. Every message is about assignment_groups rows,
-- because that is what the client caches: a change to a membership is sent as an UPDATE of the
-- group(s) the student left and joined, and the client refetches those groups with their members.
-- Messages carry ids only. Students get nothing: their group widgets do not read this cache.
--
-- Statement-level triggers, so a publish or copy that writes many rows sends one message per class
-- per statement rather than one per row. One trigger function serves both tables so that no new
-- callable function appears in the API.

CREATE OR REPLACE FUNCTION public.broadcast_assignment_groups_statement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_operation text;
  v_class_ids bigint[] := '{}';
  v_group_ids bigint[] := '{}';
  v_more_class_ids bigint[];
  v_more_group_ids bigint[];
  v_class record;
  v_payload jsonb;
  -- Above this many groups in one statement the client refetches the whole table instead.
  MAX_IDS CONSTANT integer := 500;
BEGIN
  -- Each branch reads only the transition tables its trigger declares.
  IF TG_TABLE_NAME = 'assignment_groups' THEN
    v_operation := TG_OP;
    IF TG_OP = 'DELETE' THEN
      SELECT array_agg(o.class_id), array_agg(o.id) INTO v_class_ids, v_group_ids FROM old_rows o;
    ELSE
      SELECT array_agg(n.class_id), array_agg(n.id) INTO v_class_ids, v_group_ids FROM new_rows n;
    END IF;
  ELSE
    -- assignment_groups_members: the group row did not change, its embedded members did. Send the
    -- group a member left (UPDATE, DELETE) and the group a member joined (INSERT, UPDATE). A group
    -- deleted in the same transaction is refetched, comes back missing, and the client drops it.
    v_operation := 'UPDATE';
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      SELECT array_agg(o.class_id), array_agg(o.assignment_group_id)
        INTO v_more_class_ids, v_more_group_ids
      FROM old_rows o;
      v_class_ids := v_class_ids || coalesce(v_more_class_ids, '{}');
      v_group_ids := v_group_ids || coalesce(v_more_group_ids, '{}');
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      SELECT array_agg(n.class_id), array_agg(n.assignment_group_id)
        INTO v_more_class_ids, v_more_group_ids
      FROM new_rows n;
      v_class_ids := v_class_ids || coalesce(v_more_class_ids, '{}');
      v_group_ids := v_group_ids || coalesce(v_more_group_ids, '{}');
    END IF;
  END IF;

  FOR v_class IN
    SELECT t.class_id, array_agg(DISTINCT t.group_id ORDER BY t.group_id) AS group_ids
    FROM unnest(v_class_ids, v_group_ids) AS t(class_id, group_id)
    WHERE t.class_id IS NOT NULL AND t.group_id IS NOT NULL
    GROUP BY t.class_id
  LOOP
    v_payload := jsonb_build_object(
      'type', 'table_change',
      'operation', v_operation,
      'table', 'assignment_groups',
      'class_id', v_class.class_id,
      'affected_count', cardinality(v_class.group_ids),
      'target_audience', 'staff',
      'timestamp', now()
    );
    IF cardinality(v_class.group_ids) > MAX_IDS THEN
      v_payload := v_payload || jsonb_build_object('requires_refetch', true);
    ELSE
      v_payload := v_payload || jsonb_build_object('row_ids', v_class.group_ids, 'requires_refetch', false);
    END IF;

    PERFORM public.safe_broadcast(v_payload, 'broadcast', 'class:' || v_class.class_id || ':staff', true);
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_assignment_groups_statement() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_assignment_groups_insert ON public.assignment_groups;
CREATE TRIGGER broadcast_assignment_groups_insert
  AFTER INSERT ON public.assignment_groups
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_groups_statement();

DROP TRIGGER IF EXISTS broadcast_assignment_groups_update ON public.assignment_groups;
CREATE TRIGGER broadcast_assignment_groups_update
  AFTER UPDATE ON public.assignment_groups
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_groups_statement();

DROP TRIGGER IF EXISTS broadcast_assignment_groups_delete ON public.assignment_groups;
CREATE TRIGGER broadcast_assignment_groups_delete
  AFTER DELETE ON public.assignment_groups
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_groups_statement();

DROP TRIGGER IF EXISTS broadcast_assignment_groups_members_insert ON public.assignment_groups_members;
CREATE TRIGGER broadcast_assignment_groups_members_insert
  AFTER INSERT ON public.assignment_groups_members
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_groups_statement();

DROP TRIGGER IF EXISTS broadcast_assignment_groups_members_update ON public.assignment_groups_members;
CREATE TRIGGER broadcast_assignment_groups_members_update
  AFTER UPDATE ON public.assignment_groups_members
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_groups_statement();

DROP TRIGGER IF EXISTS broadcast_assignment_groups_members_delete ON public.assignment_groups_members;
CREATE TRIGGER broadcast_assignment_groups_members_delete
  AFTER DELETE ON public.assignment_groups_members
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_groups_statement();
