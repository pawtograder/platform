-- 20261222145000_help_queue_notification_overrides.sql against a database that still has duplicate
-- notification_preferences rows (#1015): the migration keeps one row per (user_id, class_id), the
-- one help_request_creation_notification_setting() treated as current before it (latest updated_at,
-- then highest id), and then enforces uniqueness.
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

-- Undo what the migration added that cannot be applied twice.
DROP TABLE public.help_queue_notification_overrides;
ALTER TABLE public.help_queues DROP CONSTRAINT help_queues_id_class_id_key;
ALTER TABLE public.notification_preferences DROP CONSTRAINT notification_preferences_user_id_class_id_key;
UPDATE public.notification_preferences SET help_request_creation_notification = 'all'
WHERE help_request_creation_notification IS NULL;
ALTER TABLE public.notification_preferences ALTER COLUMN help_request_creation_notification SET NOT NULL;

INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-000000995301', 'hqnom-1@example.test'),
  ('00000000-0000-4000-8000-000000995302', 'hqnom-2@example.test');
INSERT INTO public.classes (id, name, slug) VALUES (995301, 'HQNOM', 'hqnom-995301');

-- User 1: three rows; the newest by updated_at is the middle id. User 2: two rows saved at the same
-- moment; the higher id wins. A row in no conflict stays as it is.
INSERT INTO public.notification_preferences (id, user_id, class_id, help_request_creation_notification, updated_at)
OVERRIDING SYSTEM VALUE VALUES
  (99530101, '00000000-0000-4000-8000-000000995301', 995301, 'all', '2026-12-01T00:00:00Z'),
  (99530102, '00000000-0000-4000-8000-000000995301', 995301, 'none', '2026-12-03T00:00:00Z'),
  (99530103, '00000000-0000-4000-8000-000000995301', 995301, 'only_active_queue', '2026-12-02T00:00:00Z'),
  (99530201, '00000000-0000-4000-8000-000000995302', 995301, 'all', '2026-12-05T00:00:00Z'),
  (99530202, '00000000-0000-4000-8000-000000995302', 995301, 'none', '2026-12-05T00:00:00Z');

\ir ../../supabase/migrations/20261222145000_help_queue_notification_overrides.sql

DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT array_agg(id ORDER BY id) FROM public.notification_preferences WHERE class_id = 995301)
                       = ARRAY[99530102, 99530202]::bigint[],
                     'one row per user and class is left: the latest updated_at, then the highest id');
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(
                       '00000000-0000-4000-8000-000000995301', 995301, NULL) = 'none',
                     'user 1 keeps the setting the rule used before the migration');
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(
                       '00000000-0000-4000-8000-000000995302', 995301, NULL) = 'none',
                     'user 2 keeps the higher-id row of two saved at the same moment');
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM pg_constraint
                             WHERE conname = 'notification_preferences_user_id_class_id_key' AND contype = 'u'),
                     'the unique constraint exists');
  PERFORM pg_temp.ok((SELECT attnotnull FROM pg_attribute
                      WHERE attrelid = 'public.notification_preferences'::regclass
                        AND attname = 'help_request_creation_notification') = false,
                     'help_request_creation_notification accepts NULL');
  PERFORM pg_temp.ok(current_setting('lock_timeout') = '5s', 'the migration waits at most 5 seconds for a lock');
END $$;

\echo help-queue-notification-overrides-migration: all checks passed
ROLLBACK;
