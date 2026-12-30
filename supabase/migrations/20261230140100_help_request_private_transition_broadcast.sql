-- Tell student queue topics when a public help request turns private (#1310).
--
-- broadcast_help_requests_to_class() already sends an ID-only payload ({ "id": <row id> }) on
-- class:<id>:students for every private request; OfficeHoursController.helpRequests listens on
-- ClassRealTimeController, refetches under RLS, evicts the row for unauthorized students, and
-- tears down the per-request help_request:<id> channel and child caches.
--
-- broadcast_help_queue_data_change() (last defined in
-- 20261119200000_restore_class_scoped_help_queue_broadcast.sql) sends every update to a private
-- help request only to help_queues:<class_id>:staff. On a false -> true transition of is_private,
-- this version also sends an ID-only queue_change ({ "id": <row id> }) to
-- help_queue:<OLD.help_queue> and help_queues:<class_id>. That keeps the queue-topic contract
-- consistent for any consumer subscribed to those topics (including OfficeHoursController when
-- help_request:<id> was opened without instantiating the class-level helpRequests list). The
-- queue topic is the old queue because that is where students subscribed while the request was
-- public; when the same update also moves the request to another queue, the new queue's
-- subscribers never had the public copy, and the old queue's subscribers would otherwise keep it.
-- The payload carries no row data, so nothing private reaches the student topics, and the full
-- row still goes only to help_queues:<class_id>:staff.
--
-- Same function as 20261119200000 plus the transition branch.

SET LOCAL lock_timeout = '5s';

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

-- Also redact private related-row payloads on help_request:<id> (#1310).
--
-- Supabase Realtime evaluates check_unified_realtime_authorization() only at channel JOIN time,
-- so an unrelated student who joined help_request:<id> while the request was public may still
-- be connected during the window before their client unsubscribes (or if they never unsubscribe).
-- Previously broadcast_help_request_data_change() (20250929004834) fetched hr.is_private into a
-- local variable but still broadcast to_jsonb(NEW)/to_jsonb(OLD) verbatim to help_request:<id>.
--
-- Sending an ID-only payload ({ "id": row_id }) whenever is_private IS NOT FALSE ensures private
-- chat messages, file references, and other related rows never cross the wire on help_request:<id>.
-- TableController refetches the row by id under RLS: authorized participants and staff receive the
-- full row, while any stale unauthorized viewer receives nothing.

CREATE OR REPLACE FUNCTION public.broadcast_help_request_data_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    help_request_id BIGINT;
    class_id BIGINT;
    row_id BIGINT;
    is_private BOOLEAN;
    main_payload JSONB;
BEGIN
    IF TG_TABLE_NAME = 'help_requests' THEN
        IF TG_OP = 'INSERT' THEN
            help_request_id := NEW.id;
            class_id := NEW.class_id;
            row_id := NEW.id;
            is_private := NEW.is_private;
        ELSIF TG_OP = 'UPDATE' THEN
            help_request_id := NEW.id;
            class_id := NEW.class_id;
            row_id := NEW.id;
            is_private := NEW.is_private;
        ELSIF TG_OP = 'DELETE' THEN
            help_request_id := OLD.id;
            class_id := OLD.class_id;
            row_id := OLD.id;
            is_private := OLD.is_private;
        END IF;
    ELSE
        IF TG_TABLE_NAME = 'help_request_message_read_receipts' THEN
            IF TG_OP = 'INSERT' THEN
                help_request_id := COALESCE(NEW.help_request_id, (
                    SELECT hrm.help_request_id FROM public.help_request_messages hrm WHERE hrm.id = NEW.message_id
                ));
                row_id := NEW.id;
            ELSIF TG_OP = 'UPDATE' THEN
                help_request_id := COALESCE(NEW.help_request_id, (
                    SELECT hrm.help_request_id FROM public.help_request_messages hrm WHERE hrm.id = NEW.message_id
                ));
                row_id := NEW.id;
            ELSIF TG_OP = 'DELETE' THEN
                help_request_id := COALESCE(OLD.help_request_id, (
                    SELECT hrm.help_request_id FROM public.help_request_messages hrm WHERE hrm.id = OLD.message_id
                ));
                row_id := OLD.id;
            END IF;
        ELSE
            IF TG_OP = 'INSERT' THEN
                help_request_id := NEW.help_request_id;
                class_id := NEW.class_id;
                row_id := NEW.id;
            ELSIF TG_OP = 'UPDATE' THEN
                help_request_id := COALESCE(NEW.help_request_id, OLD.help_request_id);
                class_id := COALESCE(NEW.class_id, OLD.class_id);
                row_id := NEW.id;
            ELSIF TG_OP = 'DELETE' THEN
                help_request_id := OLD.help_request_id;
                class_id := OLD.class_id;
                row_id := OLD.id;
            END IF;
        END IF;
    END IF;

    IF (class_id IS NULL OR is_private IS NULL) AND help_request_id IS NOT NULL THEN
        SELECT hr.class_id, hr.is_private INTO class_id, is_private
        FROM public.help_requests hr
        WHERE hr.id = help_request_id;
    END IF;

    IF help_request_id IS NOT NULL AND class_id IS NOT NULL THEN
        main_payload := jsonb_build_object(
            'type', 'request_change',
            'operation', TG_OP,
            'table', TG_TABLE_NAME,
            'row_id', row_id,
            'help_request_id', help_request_id,
            'class_id', class_id,
            'data', CASE
                WHEN is_private IS NOT FALSE THEN jsonb_build_object('id', row_id)
                WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD)
                ELSE to_jsonb(NEW)
            END,
            'timestamp', NOW()
        );

        PERFORM public.safe_broadcast(
            main_payload,
            'broadcast',
            'help_request:' || help_request_id,
            true
        );
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    ELSE
        RETURN NEW;
    END IF;
END;
$function$;
