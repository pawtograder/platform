-- 20261223160000_help_queue_notification_overrides.sql against a database that still has duplicate
-- notification_preferences rows (#1015). Before the migration nothing treated one duplicate as
-- current: each reader combined them in its own way. The migration merges each user's rows field
-- by field into one row with a new id. This checks:
--   * the merge rule: an opt-out in any row is kept, except where no reader honoured it;
--   * the readers whose outcome the merge keeps give each user the same answer as before:
--       - notify_regrade_request_participants (20251218220000): notified if ANY row's
--         regrade_request_notification was not 'none' (no reader honoured a 'none' row while
--         another allowed, so the merge keeps that);
--       - discussion_threads_notification (20261128120000): sent nothing if ANY row's
--         discussion_notification was 'disabled';
--   * help_request_creation_notification takes the quietest explicit value. On staging the
--     in-app notification went out if ANY row allowed it, so with conflicting rows this is
--     deliberately quieter. NULL ("not chosen") never overrides an explicit value;
--   * an old dialog's save against a merged-away id (UPDATE ... WHERE id = old id) matches no row,
--     so discussion suppression survives it;
--   * rows of users with a single row keep their id and values.
-- Run against a disposable, fully migrated Supabase database (never production), with psql -f so
-- the \ir below resolves, e.g.
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/help-queue-notification-overrides-migration.sql
-- It takes the database back to just before the migration, adds duplicates, applies the migration
-- file, checks the result and rolls everything back. Rows already in the database (e.g. seed data)
-- are included in the reader and id checks. Prints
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

CREATE FUNCTION pg_temp.prefs(n int) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT row(help_request_creation_notification, regrade_request_notification,
             discussion_notification, discussion_discord_notification)::text
  FROM public.notification_preferences WHERE user_id = pg_temp.u(n) AND class_id = 995301
$$;

-- Undo what the migration added that cannot be applied twice. help_request_creation_notification and
-- regrade_request_notification stay nullable, so the merge's handling of NULL ("not chosen") can be
-- checked; before the migration neither column held NULL.
DROP TABLE public.help_queue_notification_overrides;
ALTER TABLE public.help_queues DROP CONSTRAINT help_queues_id_class_id_key;
ALTER TABLE public.notification_preferences DROP CONSTRAINT notification_preferences_user_id_class_id_key;

INSERT INTO auth.users (id, email) SELECT pg_temp.u(n), 'hqnom-' || n || '@example.test' FROM generate_series(1, 6) n;
INSERT INTO public.classes (id, name, slug) VALUES (995301, 'HQNOM', 'hqnom-995301');

-- User 1: an older row with every opt-out, a newer one with the old form's defaults (help all+none).
-- User 2: values that differ, two rows saved at the same moment (help all+only_active_queue).
-- User 3: a single row, left as it is. User 4: two identical rows.
-- User 5: help and regrade explicit+NULL. User 6: help and regrade NULL+NULL.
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
  (99530502, pg_temp.u(5), 995301, NULL, NULL, 'immediate', 'all', '2026-12-02T00:00:00Z'),
  (99530601, pg_temp.u(6), 995301, NULL, NULL, 'immediate', 'all', '2026-12-01T00:00:00Z'),
  (99530602, pg_temp.u(6), 995301, NULL, NULL, 'immediate', 'all', '2026-12-02T00:00:00Z');

-- Before the migration: what the ordered readers did for each user and class, every id, and the
-- rows of users with a single row. A NULL regrade value (possible only in this test) counts as no
-- row, so a group with only NULLs has no answer (NULL) and must merge to NULL.
CREATE TEMP TABLE before_readers AS
SELECT user_id, class_id,
  bool_or(regrade_request_notification <> 'none') AS regrade_notified,
  bool_or(discussion_notification = 'disabled') AS discussion_suppressed
FROM public.notification_preferences
GROUP BY user_id, class_id;

CREATE TEMP TABLE before_ids AS SELECT id FROM public.notification_preferences;

CREATE TEMP TABLE before_single AS
SELECT np.* FROM public.notification_preferences np
WHERE (SELECT count(*) FROM public.notification_preferences o
       WHERE o.user_id = np.user_id AND o.class_id = np.class_id) = 1;

\ir ../../supabase/migrations/20261223160000_help_queue_notification_overrides.sql

DO $$
DECLARE r record;
BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.notification_preferences)
                       = (SELECT count(*) FROM before_readers),
                     'one row per user and class is left');

  -- The ordered readers behave as before, for every user and class in the database.
  FOR r IN
    SELECT b.user_id, b.class_id, b.regrade_notified, b.discussion_suppressed,
           np.regrade_request_notification <> 'none' AS regrade_now,
           np.discussion_notification = 'disabled' AS suppressed_now
    FROM before_readers b
    JOIN public.notification_preferences np ON np.user_id = b.user_id AND np.class_id = b.class_id
  LOOP
    PERFORM pg_temp.ok(r.regrade_notified IS NOT DISTINCT FROM r.regrade_now,
                       'regrade notifications unchanged for ' || r.user_id || ' in ' || r.class_id);
    PERFORM pg_temp.ok(r.discussion_suppressed = r.suppressed_now,
                       'discussion suppression unchanged for ' || r.user_id || ' in ' || r.class_id);
  END LOOP;

  -- Users with a single row keep its id and values.
  PERFORM pg_temp.ok(NOT EXISTS (
                       SELECT 1 FROM before_single b
                       WHERE NOT EXISTS (
                         SELECT 1 FROM public.notification_preferences np
                         WHERE np.id = b.id AND np.user_id = b.user_id AND np.class_id = b.class_id
                           AND np.help_request_creation_notification IS NOT DISTINCT FROM b.help_request_creation_notification
                           AND np.regrade_request_notification IS NOT DISTINCT FROM b.regrade_request_notification
                           AND np.discussion_notification = b.discussion_notification
                           AND np.discussion_discord_notification = b.discussion_discord_notification)),
                     'rows of users with a single row keep their id and values');
  PERFORM pg_temp.ok((SELECT id FROM public.notification_preferences WHERE user_id = pg_temp.u(3)) = 99530301,
                     'user 3 keeps id 99530301');

  -- Merged rows get an id no tab can have loaded.
  PERFORM pg_temp.ok(NOT EXISTS (
                       SELECT 1 FROM public.notification_preferences np
                       WHERE np.id IN (SELECT id FROM before_ids)
                         AND np.id NOT IN (SELECT id FROM before_single)),
                     'every merged row has a new id');

  -- Field by field.
  PERFORM pg_temp.ok(pg_temp.prefs(1) = '(none,all,disabled,none)',
                     'user 1: help none beats all; regrade stays on, as any non-none row turned it on; the discussion and Discord opt-outs survive');
  PERFORM pg_temp.ok(pg_temp.prefs(2) = '(only_active_queue,only_active_queue,digest,followed_only)',
                     'user 2: help only_active_queue beats all; regrade stays on; the quieter discussion and Discord values win');
  PERFORM pg_temp.ok(pg_temp.prefs(3) = '(all,none,digest,followed_only)',
                     'user 3: a single row is not changed');
  PERFORM pg_temp.ok(pg_temp.prefs(4) = '(none,all,immediate,all)',
                     'user 4: identical rows merge to the same values');
  PERFORM pg_temp.ok(pg_temp.prefs(5) = '(only_active_queue,none,immediate,all)',
                     'user 5: NULL (not chosen) does not override an explicit help or regrade value');
  PERFORM pg_temp.ok(pg_temp.prefs(6) = '(,,immediate,all)',
                     'user 6: rows that are all NULL stay NULL, so the default applies');

  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM pg_constraint
                             WHERE conname = 'notification_preferences_user_id_class_id_key' AND contype = 'u'),
                     'the unique constraint exists');
  PERFORM pg_temp.ok((SELECT attnotnull FROM pg_attribute
                      WHERE attrelid = 'public.notification_preferences'::regclass
                        AND attname = 'help_request_creation_notification') = false,
                     'help_request_creation_notification accepts NULL');
  PERFORM pg_temp.ok((SELECT NOT a.attnotnull AND NOT a.atthasdef FROM pg_attribute a
                      WHERE a.attrelid = 'public.notification_preferences'::regclass
                        AND a.attname = 'regrade_request_notification'),
                     'regrade_request_notification accepts NULL and has no default');
END $$;

-- A tab opened before the deploy saves the way the old dialog does, every field by the id it
-- loaded, as the signed-in user under RLS. User 1's tab loaded the newest duplicate (99530102),
-- or the older one.
CREATE TEMP TABLE stale_saves (id bigint, updated integer);
GRANT ALL ON stale_saves TO authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true) \gset
SET LOCAL ROLE authenticated;
DO $$
DECLARE v_id bigint; v_count integer;
BEGIN
  FOREACH v_id IN ARRAY ARRAY[99530102, 99530101]::bigint[] LOOP
    UPDATE public.notification_preferences
    SET help_request_creation_notification = 'all',
        regrade_request_notification = 'all',
        discussion_notification = 'immediate',
        discussion_discord_notification = 'all',
        updated_at = now()
    WHERE id = v_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    INSERT INTO stale_saves VALUES (v_id, v_count);
  END LOOP;
END $$;
RESET ROLE;

DO $$
BEGIN
  PERFORM pg_temp.ok((SELECT sum(updated) FROM stale_saves) = 0,
                     'a save against a merged-away id matches no row');
  PERFORM pg_temp.ok(pg_temp.prefs(1) = '(none,all,disabled,none)',
                     'user 1: discussion stays suppressed, and help stays none, after the stale save');
END $$;

\echo help-queue-notification-overrides-migration: all checks passed
ROLLBACK;
