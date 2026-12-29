-- Tell student queue topics when a public help request turns private (#1310).
--
-- broadcast_help_queue_data_change() (last defined in
-- 20261119200000_restore_class_scoped_help_queue_broadcast.sql) sends every update to a private
-- help request only to help_queues:<class_id>:staff. That includes the update that makes a public
-- request private, for example adding a code reference. Clients that loaded the request from
-- help_queue:<id> or help_queues:<class_id> while it was public got no message at all, so they
-- kept showing the public copy until a reload.
--
-- On a false -> true transition of is_private, this version also sends an ID-only queue_change
-- ({ "id": <row id> }) to help_queue:<OLD.help_queue> and help_queues:<class_id>. The queue topic is
-- the old queue because that is where students subscribed while the request was public; when the
-- same update also moves the request to another queue, the new queue's subscribers never had the
-- public copy, and the old queue's subscribers would otherwise keep it. The payload carries no row
-- data, so nothing private reaches the student topics, and TableController treats an ID-only
-- update for a cached row as "refetch this id": the refetch returns nothing under RLS for a
-- student who is not on the request, and the row is evicted. The full row still goes only to
-- help_queues:<class_id>:staff.
--
-- broadcast_help_requests_to_class() already sends an ID-only payload on class:<id>:students for
-- every private request, so no change is needed there.
--
-- Same function as 20261119200000 plus the transition branch.

CREATE OR REPLACE FUNCTION public.broadcast_help_queue_data_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    help_queue_id BIGINT;
    class_id BIGINT;
    row_id BIGINT;
    is_private_request BOOLEAN;
    became_private BOOLEAN := false;
    public_queue_id BIGINT;
    queue_payload JSONB;
    id_only_payload JSONB;
BEGIN
    IF TG_TABLE_NAME = 'help_queues' THEN
        IF TG_OP = 'DELETE' THEN
            help_queue_id := OLD.id;
            class_id := OLD.class_id;
            row_id := OLD.id;
        ELSE
            help_queue_id := NEW.id;
            class_id := NEW.class_id;
            row_id := NEW.id;
        END IF;
    ELSIF TG_TABLE_NAME = 'help_queue_assignments' THEN
        IF TG_OP = 'DELETE' THEN
            help_queue_id := OLD.help_queue_id;
            class_id := OLD.class_id;
            row_id := OLD.id;
        ELSE
            help_queue_id := NEW.help_queue_id;
            class_id := NEW.class_id;
            row_id := NEW.id;
        END IF;
    ELSIF TG_TABLE_NAME = 'help_requests' THEN
        IF TG_OP = 'INSERT' THEN
            help_queue_id := NEW.help_queue;
            class_id := NEW.class_id;
            row_id := NEW.id;
            is_private_request := NEW.is_private;
        ELSIF TG_OP = 'UPDATE' THEN
            help_queue_id := COALESCE(NEW.help_queue, OLD.help_queue);
            class_id := COALESCE(NEW.class_id, OLD.class_id);
            row_id := NEW.id;
            is_private_request := COALESCE(NEW.is_private, OLD.is_private);
            became_private := OLD.is_private IS NOT TRUE AND NEW.is_private IS TRUE;
            -- The queue students were watching while the request was public.
            public_queue_id := COALESCE(OLD.help_queue, NEW.help_queue);
        ELSIF TG_OP = 'DELETE' THEN
            help_queue_id := OLD.help_queue;
            class_id := OLD.class_id;
            row_id := OLD.id;
            is_private_request := OLD.is_private;
        END IF;
    END IF;

    IF help_queue_id IS NULL OR class_id IS NULL THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;

    queue_payload := jsonb_build_object(
        'type', 'queue_change',
        'operation', TG_OP,
        'table', TG_TABLE_NAME,
        'row_id', row_id,
        'help_queue_id', help_queue_id,
        'class_id', class_id,
        'data', CASE
            WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD)
            ELSE to_jsonb(NEW)
        END,
        'timestamp', NOW()
    );

    IF TG_TABLE_NAME = 'help_requests' AND is_private_request IS TRUE THEN
        -- Private help requests go to office-hours staff only.
        PERFORM public.safe_broadcast(
            queue_payload,
            'broadcast',
            'help_queues:' || class_id || ':staff',
            true
        );

        IF became_private THEN
            -- Students may hold the public copy; send only the id so they refetch and drop it.
            -- help_queue:<OLD.help_queue>, not NEW: if this update also moved the request, the old
            -- queue's subscribers are the ones holding the public row.
            id_only_payload := jsonb_build_object(
                'type', 'queue_change',
                'operation', TG_OP,
                'table', TG_TABLE_NAME,
                'row_id', row_id,
                'help_queue_id', public_queue_id,
                'class_id', class_id,
                'data', jsonb_build_object('id', row_id),
                'timestamp', NOW()
            );

            PERFORM public.safe_broadcast(
                id_only_payload,
                'broadcast',
                'help_queue:' || public_queue_id,
                true
            );

            PERFORM public.safe_broadcast(
                id_only_payload,
                'broadcast',
                'help_queues:' || class_id,
                true
            );
        END IF;
    ELSE
        PERFORM public.safe_broadcast(
            queue_payload,
            'broadcast',
            'help_queue:' || help_queue_id,
            true
        );

        PERFORM public.safe_broadcast(
            queue_payload,
            'broadcast',
            'help_queues:' || class_id,
            true
        );
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$function$;
