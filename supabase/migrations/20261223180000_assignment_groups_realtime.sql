-- Realtime for assignment groups and their members (#1279).
--
-- The course controller caches every assignment group in the class, with its members embedded,
-- for as long as the course stays open. Nothing broadcast changes to assignment_groups or
-- assignment_groups_members, so Manage Groups kept showing the groups as they were when the cache
-- loaded: groups students formed, moves made by the instructor-move edge function, another staff
-- member's publish or Copy Groups all stayed invisible until a full page reload.
--
-- Both tables now broadcast on the staff channel. Every message is about assignment_groups rows,
-- because that is what the client caches, and every message means the same thing: refetch these
-- group ids. A changed membership names the group the student left and the group they joined. A
-- deleted group comes back missing from the refetch and the client drops it. Messages carry ids
-- only. Students get nothing: their group widgets do not read this cache.
--
-- publish_assignment_group_changes writes one statement per group and one per member, so a
-- publish of 300 groups of two runs 900 statements. Realtime delivers messages after commit, and
-- one refetch after commit sees the group's final state, so each group id is sent at most once
-- per transaction. Using a single operation (UPDATE) lets the client merge the messages of one
-- commit into one batch of refetches. Once a transaction has named more than MAX_IDS groups of a
-- class, the class gets one requires_refetch message (a full reload) and nothing more. MAX_IDS is
-- 50, the client's bulk threshold, so a publish of any size sends at most 51 messages to the staff
-- channel (the realtime tenant allows 1000 events per second in all).

CREATE OR REPLACE FUNCTION public.broadcast_assignment_groups_statement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_class_ids bigint[] := '{}';
  v_group_ids bigint[] := '{}';
  v_more_class_ids bigint[];
  v_more_group_ids bigint[];
  v_class record;
  v_payload jsonb;
  -- Groups already sent in this transaction, as ",<class_id>:<group_id>," tokens, plus
  -- ",<class_id>:*," once a class has been sent a full reload. A session that used the setting
  -- in an earlier transaction reads '' rather than NULL, hence the nullif.
  v_sent text := coalesce(nullif(current_setting('pawtograder.assignment_groups_broadcast_sent', true), ''), ',');
  v_class_prefix text;
  v_sent_for_class integer;
  MAX_IDS CONSTANT integer := 50;
BEGIN
  -- Each branch reads only the transition tables its trigger declares.
  IF TG_TABLE_NAME = 'assignment_groups' THEN
    IF TG_OP = 'DELETE' THEN
      SELECT array_agg(o.class_id), array_agg(o.id) INTO v_class_ids, v_group_ids FROM old_rows o;
    ELSE
      SELECT array_agg(n.class_id), array_agg(n.id) INTO v_class_ids, v_group_ids FROM new_rows n;
    END IF;
  ELSE
    -- assignment_groups_members: the group a member left (UPDATE, DELETE) and the group a member
    -- joined (INSERT, UPDATE).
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
    FROM unnest(coalesce(v_class_ids, '{}'), coalesce(v_group_ids, '{}')) AS t(class_id, group_id)
    WHERE t.class_id IS NOT NULL
      AND t.group_id IS NOT NULL
      AND strpos(v_sent, ',' || t.class_id || ':' || t.group_id || ',') = 0
      AND strpos(v_sent, ',' || t.class_id || ':*,') = 0
    GROUP BY t.class_id
  LOOP
    v_class_prefix := ',' || v_class.class_id || ':';
    v_sent_for_class := (length(v_sent) - length(replace(v_sent, v_class_prefix, ''))) / length(v_class_prefix);

    v_payload := jsonb_build_object(
      'type', 'table_change',
      'operation', 'UPDATE',
      'table', 'assignment_groups',
      'class_id', v_class.class_id,
      'target_audience', 'staff',
      'timestamp', now()
    );
    IF v_sent_for_class + cardinality(v_class.group_ids) > MAX_IDS THEN
      v_payload := v_payload || jsonb_build_object(
        'requires_refetch', true,
        'affected_count', v_sent_for_class + cardinality(v_class.group_ids)
      );
      v_sent := v_sent || v_class.class_id || ':*,';
    ELSE
      v_payload := v_payload || jsonb_build_object(
        'row_ids', v_class.group_ids,
        'affected_count', cardinality(v_class.group_ids),
        'requires_refetch', false
      );
      v_sent := v_sent || v_class.class_id || ':'
        || array_to_string(v_class.group_ids, ',' || v_class.class_id || ':') || ',';
    END IF;

    PERFORM public.safe_broadcast(v_payload, 'broadcast', 'class:' || v_class.class_id || ':staff', true);
  END LOOP;

  PERFORM set_config('pawtograder.assignment_groups_broadcast_sent', v_sent, true);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_assignment_groups_statement() FROM PUBLIC, anon, authenticated;

-- Creating a trigger locks its table against writes. Each migration file runs in one transaction
-- (psql --single-transaction in the deploy image, and the supabase CLI), so a wait on the second
-- table would hold the lock on the first. Wait at most 5 seconds for each, then fail.
SET LOCAL lock_timeout = '5s';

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
