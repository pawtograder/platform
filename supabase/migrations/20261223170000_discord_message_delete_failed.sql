-- Stop re-queuing a Discord delete that cannot succeed.
--
-- A discussion thread made private has its Discord message deleted (#1010). The hourly
-- discord-discussion-stats-update run calls queue_discussion_discord_deletes(), which re-queues a
-- delete for every private thread that still has a discord_messages row, so a delete that failed
-- once is retried. That is right for a transient failure. It is wrong for a terminal one: when the
-- bot has lost access to the channel (403, code 50001 Missing Access -- typically a past term's
-- guild), the worker dead-letters the delete, the row stays, and the next hourly run queues it
-- again. On prod after the chart 0.4.19 deploy that was 126 dead-lettered deletes every hour from two
-- Spring 2026 classes, and PawtograderDiscordDLQGrowing never cleared.
--
-- Now the worker records the terminal failure on the row (delete_failed_at / delete_failed_reason)
-- and still dead-letters the delete once, so the alert fires once with the evidence. The hourly sweep
-- skips marked rows. The row itself is kept: it is the record that a private post may still be
-- visible on Discord. A call for one thread (the thread was made private again) still tries every
-- row, marked or not, and a successful delete removes the row. Disconnecting the class from its
-- guild (clear_discord_tracking_for_class) removes the rows as before.

ALTER TABLE public.discord_messages
  ADD COLUMN IF NOT EXISTS delete_failed_at timestamptz,
  ADD COLUMN IF NOT EXISTS delete_failed_reason text;

COMMENT ON COLUMN public.discord_messages.delete_failed_at IS
  'When a delete of this message last failed terminally (e.g. 403 Missing Access). The hourly sweep in queue_discussion_discord_deletes skips rows with this set.';
COMMENT ON COLUMN public.discord_messages.delete_failed_reason IS
  'Why the delete recorded in delete_failed_at failed (Discord status, code and reason).';

CREATE OR REPLACE FUNCTION public.queue_discussion_discord_deletes(
  p_thread_id bigint DEFAULT NULL,
  p_delay_seconds integer DEFAULT 0
)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_msg record;
  v_count integer := 0;
BEGIN
  FOR v_msg IN
    SELECT dm.class_id, dm.resource_id, dm.discord_channel_id, dm.discord_message_id
    FROM public.discord_messages dm
    JOIN public.discussion_threads t ON t.id = dm.resource_id AND t.class_id = dm.class_id
    WHERE dm.resource_type::text = 'discussion_thread'
      AND t.instructors_only
      AND (p_thread_id IS NULL OR dm.resource_id = p_thread_id)
      -- The sweep (no thread given) skips a delete that already failed terminally; a call for one
      -- thread retries it.
      AND (p_thread_id IS NOT NULL OR dm.delete_failed_at IS NULL)
  LOOP
    PERFORM pgmq_public.send(
      queue_name := 'discord_async_calls',
      message := jsonb_build_object(
        'method', 'delete_message',
        'args', jsonb_build_object(
          'channel_id', v_msg.discord_channel_id,
          'message_id', v_msg.discord_message_id
        ),
        'class_id', v_msg.class_id,
        'resource_type', 'discussion_thread',
        'resource_id', v_msg.resource_id
      ),
      sleep_seconds := p_delay_seconds
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.queue_discussion_discord_deletes(bigint, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.queue_discussion_discord_deletes(bigint, integer) TO service_role;
