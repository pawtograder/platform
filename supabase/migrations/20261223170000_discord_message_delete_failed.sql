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
-- and still dead-letters the delete once, with a Sentry event fingerprinted by method and Discord
-- error code. The row itself is kept: it is the record that a private post may still be visible on
-- Discord. A successful delete removes the row. Disconnecting the class from its guild
-- (clear_discord_tracking_for_class) removes the rows as before.
--
-- The hourly sweep (no thread given) skips a marked row for a week, then tries it again, so a delete
-- whose access comes back is retried without anyone acting. A row that fails terminally again is
-- marked again and waits another week. Each row's wait is staggered by up to a week (id % 168
-- hours) so a batch that failed together is retried spread across the week rather than in one hour,
-- which would otherwise trip PawtograderDiscordDLQGrowing (> 20 in an hour) every week.
--
-- A call for one thread (the thread was made private again) clears that thread's marks and queues
-- every row: it is a fresh request, and a new terminal failure marks the row again.

ALTER TABLE public.discord_messages
  ADD COLUMN IF NOT EXISTS delete_failed_at timestamptz,
  ADD COLUMN IF NOT EXISTS delete_failed_reason text;

COMMENT ON COLUMN public.discord_messages.delete_failed_at IS
  'When a delete of this message last failed terminally (e.g. 403 Missing Access). The hourly sweep in queue_discussion_discord_deletes skips the row for 7 days plus (id % 168) hours, then retries it.';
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
  IF p_thread_id IS NOT NULL THEN
    UPDATE public.discord_messages dm
    SET delete_failed_at = NULL, delete_failed_reason = NULL
    WHERE dm.resource_type::text = 'discussion_thread'
      AND dm.resource_id = p_thread_id
      AND dm.delete_failed_at IS NOT NULL;
  END IF;

  FOR v_msg IN
    SELECT dm.class_id, dm.resource_id, dm.discord_channel_id, dm.discord_message_id
    FROM public.discord_messages dm
    JOIN public.discussion_threads t ON t.id = dm.resource_id AND t.class_id = dm.class_id
    WHERE dm.resource_type::text = 'discussion_thread'
      AND t.instructors_only
      AND (p_thread_id IS NULL OR dm.resource_id = p_thread_id)
      -- The sweep (no thread given) skips a delete that failed terminally until its staggered
      -- week has passed; a call for one thread has just cleared its marks above.
      AND (
        p_thread_id IS NOT NULL
        OR dm.delete_failed_at IS NULL
        OR dm.delete_failed_at < now() - interval '7 days' - make_interval(hours => (dm.id % 168)::integer)
      )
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
