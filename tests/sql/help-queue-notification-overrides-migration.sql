-- 20261222145000_help_queue_notification_overrides.sql against a database that still has duplicate
-- notification_preferences rows (#1015). Before the migration nothing treated one duplicate as
-- current: each reader combined them in its own way. The migration merges each user's rows field
-- by field into one; this checks that what each reader did with the duplicates is what it now
-- does with the merged row, and that the quieter value wins where the old outcome had no order.
-- The readers, before the migration:
--   * notify_regrade_request_participants (20251218220000): notified if ANY row's
--     regrade_request_notification was not 'none'.
--   * discussion_threads_notification (20261128120000): sent nothing if ANY row's
--     discussion_notification was 'disabled'; otherwise the email processor chose digest or
--     immediate from whichever row it read last.
--   * create_help_request_notification (20260122080057): the in-app notification always if ANY
--     row's help_request_creation_notification was 'all', else while working the queue if ANY row
--     was 'only_active_queue'. The email follows that notification, kept or skipped by whichever
--     row the processor read last.
--   * discussion_discord_notification: only the settings dialog, one row in no defined order.
-- Run against a disposable, fully migrated Supabase database (never production), with psql -f so
-- the \ir below resolves, e.g.
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/help-queue-notification-overrides-migration.sql
-- It takes the database back to just before the migration, adds duplicates, applies the migration
-- file, checks the result and rolls everything back. Prints
-- "help-queue-notification-overrides-migration: all checks passed" at the end.
\set QUIET on
SET client_min_messages = error;
BEGIN;

CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

CREATE FUNCTION pg_temp.u(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009953' || lpad(n::text, 2, '0'))::uuid
$$;

-- Undo what the migration added that cannot be applied twice.
DROP TABLE public.help_queue_notification_overrides;
ALTER TABLE public.help_queues DROP CONSTRAINT help_queues_id_class_id_key;
ALTER TABLE public.notification_preferences DROP CONSTRAINT notification_preferences_user_id_class_id_key;
UPDATE public.notification_preferences SET help_request_creation_notification = 'all'
WHERE help_request_creation_notification IS NULL;
ALTER TABLE public.notification_preferences ALTER COLUMN help_request_creation_notification SET NOT NULL;

INSERT INTO auth.users (id, email) SELECT pg_temp.u(n), 'hqnom-' || n || '@example.test' FROM generate_series(1, 5) n;
INSERT INTO public.classes (id, name, slug) VALUES (995301, 'HQNOM', 'hqnom-995301');

-- User 1: an older row with every opt-out, a newer one with the old form's defaults.
-- User 2: values that differ without opting out, two rows saved at the same moment.
-- User 3: a single row, left as it is. User 4: two identical rows.
-- User 5: help none and only_active_queue.
INSERT INTO public.notification_preferences
  (id, user_id, class_id, help_request_creation_notification, regrade_request_notification,
   discussion_notification, discussion_discord_notification, updated_at)
OVERRIDING SYSTEM VALUE VALUES
  (99530101, pg_temp.u(1), 995301, 'none', 'none', 'disabled', 'none', '2026-12-01T00:00:00Z'),
  (99530102, pg_temp.u(1), 995301, 'all', 'all', 'immediate', 'all', '2026-12-03T00:00:00Z'),
  (99530201, pg_temp.u(2), 995301, 'only_active_queue', 'none', 'digest', 'followed_only', '2026-12-05T00:00:00Z'),
  (99530202, pg_temp.u(2), 995301, 'all', 'only_active_queue', 'immediate', 'all', '2026-12-05T00:00:00Z'),
  (99530301, pg_temp.u(3), 995301, 'all', 'none', 'digest', 'followed_only', '2026-12-05T00:00:00Z'),
  (99530401, pg_temp.u(4), 995301, 'none', 'all', 'immediate', 'all', '2026-12-01T00:00:00Z'),
  (99530402, pg_temp.u(4), 995301, 'none', 'all', 'immediate', 'all', '2026-12-02T00:00:00Z'),
  (99530501, pg_temp.u(5), 995301, 'only_active_queue', 'none', 'immediate', 'all', '2026-12-01T00:00:00Z'),
  (99530502, pg_temp.u(5), 995301, 'none', 'none', 'immediate', 'all', '2026-12-02T00:00:00Z');

-- What the ordered readers did with the duplicates, before the migration.
CREATE TEMP TABLE before_readers AS
SELECT user_id,
  bool_or(help_request_creation_notification = 'all') AS help_always,
  bool_or(help_request_creation_notification <> 'none') AS help_when_working,
  bool_or(regrade_request_notification <> 'none') AS regrade_notified,
  bool_or(discussion_notification = 'disabled') AS discussion_suppressed
FROM public.notification_preferences
WHERE class_id = 995301
GROUP BY user_id;

\ir ../../supabase/migrations/20261222145000_help_queue_notification_overrides.sql

DO $$
DECLARE r record;
BEGIN
  PERFORM pg_temp.ok((SELECT array_agg(id ORDER BY id) FROM public.notification_preferences WHERE class_id = 995301)
                       = ARRAY[99530102, 99530202, 99530301, 99530402, 99530502]::bigint[],
                     'one row per user and class is left, the newest (latest updated_at, then highest id)');

  -- The ordered readers behave as before.
  FOR r IN
    SELECT b.user_id, b.help_always, b.help_when_working, b.regrade_notified, b.discussion_suppressed,
           np.help_request_creation_notification = 'all' AS help_always_now,
           np.help_request_creation_notification <> 'none' AS help_when_working_now,
           np.regrade_request_notification <> 'none' AS regrade_now,
           np.discussion_notification = 'disabled' AS suppressed_now
    FROM before_readers b
    JOIN public.notification_preferences np ON np.user_id = b.user_id AND np.class_id = 995301
  LOOP
    PERFORM pg_temp.ok(r.help_always = r.help_always_now, 'help request notifications (any queue) unchanged for ' || r.user_id);
    PERFORM pg_temp.ok(r.help_when_working = r.help_when_working_now, 'help request notifications (queue being worked) unchanged for ' || r.user_id);
    PERFORM pg_temp.ok(r.regrade_notified = r.regrade_now, 'regrade notifications unchanged for ' || r.user_id);
    PERFORM pg_temp.ok(r.discussion_suppressed = r.suppressed_now, 'discussion suppression unchanged for ' || r.user_id);
  END LOOP;

  -- Field by field.
  PERFORM pg_temp.ok((SELECT row(help_request_creation_notification, regrade_request_notification,
                                 discussion_notification, discussion_discord_notification)::text
                      FROM public.notification_preferences WHERE user_id = pg_temp.u(1))
                     = '(all,all,disabled,none)',
                     'user 1: discussion and Discord opt-outs survive the newer defaults row; help and regrade, which any allowing row turned on, stay on');
  PERFORM pg_temp.ok((SELECT row(help_request_creation_notification, regrade_request_notification,
                                 discussion_notification, discussion_discord_notification)::text
                      FROM public.notification_preferences WHERE user_id = pg_temp.u(2))
                     = '(all,only_active_queue,digest,followed_only)',
                     'user 2: the quieter value where the old outcome had no order; help and regrade stay on');
  PERFORM pg_temp.ok((SELECT row(help_request_creation_notification, regrade_request_notification,
                                 discussion_notification, discussion_discord_notification)::text
                      FROM public.notification_preferences WHERE user_id = pg_temp.u(3))
                     = '(all,none,digest,followed_only)',
                     'user 3: a single row is not changed');
  PERFORM pg_temp.ok((SELECT help_request_creation_notification::text
                      FROM public.notification_preferences WHERE user_id = pg_temp.u(5))
                     = 'only_active_queue',
                     'user 5: help stays on while working the queue, from the older row');

  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM pg_constraint
                             WHERE conname = 'notification_preferences_user_id_class_id_key' AND contype = 'u'),
                     'the unique constraint exists');
  PERFORM pg_temp.ok((SELECT attnotnull FROM pg_attribute
                      WHERE attrelid = 'public.notification_preferences'::regclass
                        AND attname = 'help_request_creation_notification') = false,
                     'help_request_creation_notification accepts NULL');
END $$;

\echo help-queue-notification-overrides-migration: all checks passed
ROLLBACK;
