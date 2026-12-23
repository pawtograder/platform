-- Per-queue help request creation notification overrides (#1015).
--
-- notification_preferences.help_request_creation_notification is one setting per user and class, so
-- staff who care about some queues (an instructor who does not want a notification for every
-- student in a lab queue) could only turn help request notifications on or off for all of them.
-- help_queue_notification_overrides holds a setting for one queue that replaces the class-wide one
-- for that queue only.
--
-- The effective setting for (user, class, queue) is, in order:
--   1. the user's override for that queue,
--   2. the user's class-wide notification_preferences.help_request_creation_notification,
--   3. the default: 'none' when the user has linked Discord AND the class has a Discord server
--      (Discord then carries help requests), otherwise 'all'. users.discord_id is global, so
--      checking it alone muted staff of a class without Discord who had linked it for another
--      course, and a class whose staff had all done so got no in-app or email notifications.
-- help_request_creation_notification_setting() is the only place that rule is written down.
-- should_notify_help_request_creation() requires an enabled instructor or grader role in the class
-- and adds the 'only_active_queue' check on top of the setting, and is
-- what both create_help_request_notification() (which decides who gets the notification row) and
-- the notification-queue-processor email digest (through should_notify_help_request_creation_batch)
-- call, so the two cannot drift apart.
--
-- Only instructors and graders receive help request creation notifications, so only they can hold
-- overrides. Discord channel posts for help requests are not per-user and are unchanged.
--
-- Regrade request notifications for staff had a Discord-only default, written inline in
-- notify_regrade_request_participants(): 'none' when the user had linked Discord. Discord never
-- posts regrade request comments (trg_discord_regrade_request_notification fires only on status
-- changes), so that default left linked staff with no notice of new comments. The default is now
-- 'all' whatever the user's or the class's Discord status: regrade_request_notification_setting()
-- is the chosen notification_preferences value, else 'all', also when the user has no row. The
-- Discord rule in step 3 above is for help requests only.
-- That trigger also now notifies only users who can see the regrade request
-- (user_can_see_regrade_request(), the SELECT policy on submission_regrade_requests), so disabled
-- and demoted staff no longer get comment notifications for requests they cannot open.
--
-- notification_preferences also changes:
--   * help_request_creation_notification and regrade_request_notification may be NULL, meaning
--     "not chosen": help requests then use the default in step 3 above, and regrade requests use
--     'all'. The settings dialog writes each only when the user picks a value. Saving another
--     setting used to store the default of that moment ('all', the form's value and regrade's old
--     column default), and staff viewing the class as a student (who are not shown the settings)
--     stored 'all'. Stored values are kept: a stored 'all' cannot be told apart from a choice.
--   * One row per (user_id, class_id). Existing duplicates are merged first, field by field,
--     keeping opt-outs (details below), and the dialog saves through an upsert that writes only
--     the fields the user changed.
--
-- Deploys apply each migration file in one transaction (psql --single-transaction in
-- charts/pawtograder/images/migrations/migrate.sh), so CREATE INDEX CONCURRENTLY is not available.
-- The constraints below take ACCESS EXCLUSIVE locks on help_queues and notification_preferences
-- (the second before the duplicates are merged); waiting for one would queue every reader behind
-- it (help_requests inserts read help_queues), so give up after 5 seconds and fail the deploy
-- instead. A plain SET, reset at the end of the file: the supabase CLI runs a file
-- outside a transaction block, where SET LOCAL does nothing.
SET lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Table
-- ---------------------------------------------------------------------------------------------

-- Lets the override reference (queue, class) as a pair, so its class_id always matches the queue's.
ALTER TABLE public.help_queues
  ADD CONSTRAINT help_queues_id_class_id_key UNIQUE (id, class_id);

-- One preferences row per user and class. Before this migration the table allowed duplicates,
-- and nothing treated one of them as current: each reader combined them its own way. So each
-- user's duplicates are merged, field by field, into one row (the newest: latest updated_at, then
-- highest id), and the others are deleted. The rule is that an opt-out in any row is kept, unless
-- it never took effect on staging:
--   * help_request_creation_notification: the quietest explicit value (none, then
--     only_active_queue, then all). NULL means "not chosen, use the default", so it never
--     overrides a value someone picked, and a group whose rows are all NULL stays NULL (there
--     are none before this migration, which drops NOT NULL). On staging,
--     create_help_request_notification (20260122080057) sent the in-app notification if ANY row
--     allowed it, and the email processor kept or skipped the email by whichever row it read
--     last. So a user whose rows disagree may now get fewer in-app notifications than before; they
--     can change the setting in the dialog. Their opt-out no longer depends on row order.
--   * regrade_request_notification: notify_regrade_request_participants (20251218220000) notifies,
--     and the email follows, if ANY row is not 'none'; no reader honoured a 'none' row while
--     another row allowed. Keeping that means: all if any row says all, else only_active_queue if
--     any does (it also notifies), else none. As for help, NULL ("not chosen") never overrides an
--     explicit value (and, as the column was NOT NULL, no row is NULL before this migration).
--   * discussion_notification: discussion_threads_notification (20261128120000) sends nothing if
--     ANY row says 'disabled', so disabled wins. Otherwise the email processor picked digest or
--     immediate by whichever row it read last, so the quieter digest wins.
--   * discussion_discord_notification: read only by the settings dialog, one row in no defined
--     order; the quietest wins (none, then followed_only, then all).
-- The merged row gets a new id. A browser tab opened before the deploy runs the old dialog, which
-- saves every field with UPDATE ... WHERE id = <the row it loaded>. Without a new id, a tab that
-- loaded the newest duplicate could write its values over the merge (e.g. 'immediate' over a
-- 'disabled' kept from an older row). With one, that UPDATE matches no row and the dialog shows an
-- error; after a reload it loads the merged row. A user with a single row keeps its id. Nothing
-- references notification_preferences.id: no foreign key, function or edge function uses it.
-- ACCESS EXCLUSIVE up front, the lock ADD CONSTRAINT needs, so the lock is never upgraded while
-- readers wait, and no row can be written between the merge and the UNIQUE constraint. Lock order
-- matches the app's (help_queues, locked above, then notification_preferences: help_requests
-- inserts check the queue, then their trigger reads preferences). One DO block, so the lock, the
-- merge and the constraint are one statement even where the file is not run as one transaction.
DO $dedupe$
DECLARE
  v_pairs integer;
  v_conflicting_pairs integer;
  v_conflicting_users integer;
BEGIN
  LOCK TABLE public.notification_preferences IN ACCESS EXCLUSIVE MODE;

  SELECT count(*),
         count(*) FILTER (WHERE conflicting),
         count(DISTINCT user_id) FILTER (WHERE conflicting)
    INTO v_pairs, v_conflicting_pairs, v_conflicting_users
  FROM (
    SELECT np.user_id,
           count(DISTINCT np.help_request_creation_notification) > 1
             OR count(DISTINCT np.regrade_request_notification) > 1
             OR count(DISTINCT np.discussion_notification) > 1
             OR count(DISTINCT np.discussion_discord_notification) > 1 AS conflicting
    FROM public.notification_preferences np
    GROUP BY np.user_id, np.class_id
    HAVING count(*) > 1
  ) duplicated;
  -- Counts only: no ids or values.
  RAISE LOG 'notification_preferences dedupe (#1015): % user/class pairs had more than one row; % pairs (% users) had conflicting values',
    v_pairs, v_conflicting_pairs, v_conflicting_users;

  -- One statement, so the delete and the update use the same ranking.
  WITH ranked AS (
    SELECT np.*,
      row_number() OVER (PARTITION BY np.user_id, np.class_id
                         ORDER BY np.updated_at DESC NULLS LAST, np.id DESC) AS rn,
      count(*) OVER (PARTITION BY np.user_id, np.class_id) AS n
    FROM public.notification_preferences np
  ),
  merged AS (
    SELECT r.user_id, r.class_id,
      CASE
        WHEN bool_or(r.help_request_creation_notification = 'none') THEN 'none'
        WHEN bool_or(r.help_request_creation_notification = 'only_active_queue') THEN 'only_active_queue'
        WHEN bool_or(r.help_request_creation_notification = 'all') THEN 'all'
      END::public.help_request_creation_notification AS help_request_creation_notification,
      CASE
        WHEN bool_or(r.regrade_request_notification = 'all') THEN 'all'
        WHEN bool_or(r.regrade_request_notification = 'only_active_queue') THEN 'only_active_queue'
        WHEN bool_or(r.regrade_request_notification = 'none') THEN 'none'
      END::public.help_request_creation_notification AS regrade_request_notification,
      CASE
        WHEN bool_or(r.discussion_notification = 'disabled') THEN 'disabled'
        WHEN bool_or(r.discussion_notification = 'digest') THEN 'digest'
        ELSE 'immediate'
      END::public.discussion_notification_type AS discussion_notification,
      CASE
        WHEN bool_or(r.discussion_discord_notification = 'none') THEN 'none'
        WHEN bool_or(r.discussion_discord_notification = 'followed_only') THEN 'followed_only'
        ELSE 'all'
      END::public.discussion_discord_notification_type AS discussion_discord_notification
    FROM ranked r
    WHERE r.n > 1
    GROUP BY r.user_id, r.class_id
  ),
  removed AS (
    DELETE FROM public.notification_preferences np
    USING ranked r
    WHERE np.id = r.id
      AND r.rn > 1
    RETURNING np.id
  )
  UPDATE public.notification_preferences np
  SET id = DEFAULT,
      help_request_creation_notification = m.help_request_creation_notification,
      regrade_request_notification = m.regrade_request_notification,
      discussion_notification = m.discussion_notification,
      discussion_discord_notification = m.discussion_discord_notification
  FROM ranked r
  JOIN merged m ON m.user_id = r.user_id AND m.class_id = r.class_id
  WHERE np.id = r.id
    AND r.rn = 1;

  ALTER TABLE public.notification_preferences
    ADD CONSTRAINT notification_preferences_user_id_class_id_key UNIQUE (user_id, class_id);
END
$dedupe$;

-- NULL: not chosen, so help_request_creation_notification_setting() applies the default.
ALTER TABLE public.notification_preferences
  ALTER COLUMN help_request_creation_notification DROP NOT NULL;

COMMENT ON COLUMN public.notification_preferences.help_request_creation_notification IS
  'Class-wide help request creation notification setting. NULL means not chosen; help_request_creation_notification_setting() then applies the default (#1015).';

-- NULL: not chosen, so regrade_request_notification_setting() returns 'all'. The column default
-- was 'all', which a new row then stored as if chosen.
ALTER TABLE public.notification_preferences
  ALTER COLUMN regrade_request_notification DROP DEFAULT,
  ALTER COLUMN regrade_request_notification DROP NOT NULL;

COMMENT ON COLUMN public.notification_preferences.regrade_request_notification IS
  'Regrade request notification setting for staff. NULL means not chosen; regrade_request_notification_setting() then returns all (#1015).';

CREATE TABLE public.help_queue_notification_overrides (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users (user_id) ON UPDATE CASCADE ON DELETE CASCADE,
  class_id bigint NOT NULL REFERENCES public.classes (id) ON UPDATE CASCADE ON DELETE CASCADE,
  help_queue_id bigint NOT NULL,
  setting public.help_request_creation_notification NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT help_queue_notification_overrides_user_queue_key UNIQUE (user_id, help_queue_id),
  CONSTRAINT help_queue_notification_overrides_queue_fkey FOREIGN KEY (help_queue_id, class_id)
    REFERENCES public.help_queues (id, class_id) ON UPDATE CASCADE ON DELETE CASCADE
);

COMMENT ON TABLE public.help_queue_notification_overrides IS
  'Per-queue replacement for notification_preferences.help_request_creation_notification (#1015). Written only through set_help_queue_notification_override(); each staff member reads their own rows.';

CREATE INDEX idx_help_queue_notification_overrides_queue
  ON public.help_queue_notification_overrides (help_queue_id, class_id);
CREATE INDEX idx_help_queue_notification_overrides_class
  ON public.help_queue_notification_overrides (class_id);

ALTER TABLE public.help_queue_notification_overrides ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.help_queue_notification_overrides FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.help_queue_notification_overrides TO authenticated;
GRANT ALL ON public.help_queue_notification_overrides TO service_role;

CREATE POLICY "Staff read their own help queue notification overrides"
  ON public.help_queue_notification_overrides
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()) AND public.authorizeforclassgrader(class_id));

-- ---------------------------------------------------------------------------------------------
-- 2. The effective-setting rules
-- ---------------------------------------------------------------------------------------------

-- The default for a help request creation setting the user has not chosen. Regrade requests do not
-- use it: their default is 'all' (regrade_request_notification_setting() below).
CREATE OR REPLACE FUNCTION public.notification_setting_default(
  p_user_id uuid,
  p_class_id bigint
) RETURNS public.help_request_creation_notification
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM public.users u WHERE u.user_id = p_user_id AND u.discord_id IS NOT NULL)
     AND EXISTS (SELECT 1 FROM public.classes c WHERE c.id = p_class_id AND c.discord_server_id IS NOT NULL)
      THEN 'none'
    ELSE 'all'
  END::public.help_request_creation_notification;
$$;

COMMENT ON FUNCTION public.notification_setting_default(uuid, bigint) IS
  'Default help request creation notification setting when the user has not chosen one: none when the user has linked Discord and the class has a Discord server, all otherwise. Not used for regrade requests (#1015).';

REVOKE ALL ON FUNCTION public.notification_setting_default(uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notification_setting_default(uuid, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.help_request_creation_notification_setting(
  p_user_id uuid,
  p_class_id bigint,
  p_help_queue_id bigint
) RETURNS public.help_request_creation_notification
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT coalesce(
    (
      SELECT o.setting
      FROM public.help_queue_notification_overrides o
      WHERE o.user_id = p_user_id
        AND o.help_queue_id = p_help_queue_id
    ),
    (
      -- At most one row per (user_id, class_id); NULL when the user has not chosen.
      SELECT np.help_request_creation_notification
      FROM public.notification_preferences np
      WHERE np.user_id = p_user_id
        AND np.class_id = p_class_id
    ),
    public.notification_setting_default(p_user_id, p_class_id)
  );
$$;

COMMENT ON FUNCTION public.help_request_creation_notification_setting(uuid, bigint, bigint) IS
  'Effective help request creation notification setting: per-queue override, else class-wide preference, else notification_setting_default() (#1015).';

REVOKE ALL ON FUNCTION public.help_request_creation_notification_setting(uuid, bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.help_request_creation_notification_setting(uuid, bigint, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.should_notify_help_request_creation(
  p_user_id uuid,
  p_class_id bigint,
  p_help_queue_id bigint
) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  -- Only current, enabled instructors and graders of the class. A disabled or demoted staff member
  -- keeps their preference rows, so the setting alone must not let them through: help request
  -- notifications carry student names and request text.
  SELECT EXISTS (
      SELECT 1
      FROM public.user_roles ur
      WHERE ur.user_id = p_user_id
        AND ur.class_id = p_class_id
        AND ur.role IN ('instructor', 'grader')
        AND ur.disabled = false
    )
    AND CASE public.help_request_creation_notification_setting(p_user_id, p_class_id, p_help_queue_id)
      WHEN 'all' THEN true
      WHEN 'none' THEN false
      -- 'only_active_queue': only while the user is working this queue.
      ELSE EXISTS (
        SELECT 1
        FROM public.help_queue_assignments hqa
        JOIN public.user_roles ur
          ON ur.private_profile_id = hqa.ta_profile_id
         AND ur.class_id = p_class_id
         AND ur.user_id = p_user_id
        WHERE hqa.class_id = p_class_id
          AND hqa.help_queue_id = p_help_queue_id
          AND hqa.is_active = true
          AND hqa.ended_at IS NULL
      )
    END;
$$;

COMMENT ON FUNCTION public.should_notify_help_request_creation(uuid, bigint, bigint) IS
  'Whether a help request created in p_help_queue_id should notify p_user_id: an enabled instructor or grader of the class, by help_request_creation_notification_setting() and, for only_active_queue, an active help_queue_assignments row (#1015).';

REVOKE ALL ON FUNCTION public.should_notify_help_request_creation(uuid, bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.should_notify_help_request_creation(uuid, bigint, bigint) TO service_role;

-- The email digest's view of the same rule. p_user_ids, p_class_ids and p_help_queue_ids are
-- parallel arrays of (user, class, queue) triples, where the class is the notification's. A triple
-- whose queue no longer exists, or is not in that class, is left out, so a decision is never made
-- for a class other than the one the notification was created in.
CREATE OR REPLACE FUNCTION public.should_notify_help_request_creation_batch(
  p_user_ids uuid[],
  p_class_ids bigint[],
  p_help_queue_ids bigint[]
) RETURNS TABLE (user_id uuid, class_id bigint, help_queue_id bigint, notify boolean)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT DISTINCT
    triple.user_id,
    triple.class_id,
    triple.help_queue_id,
    public.should_notify_help_request_creation(triple.user_id, triple.class_id, triple.help_queue_id)
  FROM unnest(p_user_ids, p_class_ids, p_help_queue_ids) AS triple (user_id, class_id, help_queue_id)
  JOIN public.help_queues hq
    ON hq.id = triple.help_queue_id
   AND hq.class_id = triple.class_id;
$$;

REVOKE ALL ON FUNCTION public.should_notify_help_request_creation_batch(uuid[], bigint[], bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.should_notify_help_request_creation_batch(uuid[], bigint[], bigint[]) TO service_role;

-- The caller's class-wide setting, as the rule above resolves it with no override: the chosen
-- notification_preferences value, else the default. The notification settings dialog
-- shows this value, so a staff member with no saved row sees the default they actually get (and
-- that their "Class-wide setting" queues follow) rather than a hard-coded "all".
CREATE OR REPLACE FUNCTION public.get_my_help_request_creation_notification_setting(p_class_id bigint)
RETURNS public.help_request_creation_notification
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  -- NULL queue: no override can match, so this is the class-wide value. Only the caller's own data.
  RETURN public.help_request_creation_notification_setting(v_user_id, p_class_id, NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_help_request_creation_notification_setting(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_help_request_creation_notification_setting(bigint) TO authenticated, service_role;

-- Effective regrade request notification setting for staff: the chosen value, else 'all', whatever
-- the user's or the class's Discord status. Discord never posts regrade request comments, so the
-- help request default (notification_setting_default()) does not apply. 'only_active_queue' (the
-- enum is shared with help requests; the dialog does not offer it) notifies, as before.
CREATE OR REPLACE FUNCTION public.regrade_request_notification_setting(
  p_user_id uuid,
  p_class_id bigint
) RETURNS public.help_request_creation_notification
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT coalesce(
    (
      -- At most one row per (user_id, class_id); NULL when the user has not chosen.
      SELECT np.regrade_request_notification
      FROM public.notification_preferences np
      WHERE np.user_id = p_user_id
        AND np.class_id = p_class_id
    ),
    'all'
  );
$$;

COMMENT ON FUNCTION public.regrade_request_notification_setting(uuid, bigint) IS
  'Effective regrade request notification setting for staff: the chosen notification_preferences value, else all, also with no row and whatever the Discord status (#1015).';

REVOKE ALL ON FUNCTION public.regrade_request_notification_setting(uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.regrade_request_notification_setting(uuid, bigint) TO service_role;

-- The caller's regrade request setting as resolved above, for the dialog to show.
CREATE OR REPLACE FUNCTION public.get_my_regrade_request_notification_setting(p_class_id bigint)
RETURNS public.help_request_creation_notification
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  -- Only the caller's own data.
  RETURN public.regrade_request_notification_setting(v_user_id, p_class_id);
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_regrade_request_notification_setting(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_regrade_request_notification_setting(bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Writes
-- ---------------------------------------------------------------------------------------------

-- Sets the caller's override for one queue. A NULL (or omitted) setting removes the override, so the
-- queue follows the class-wide preference again.
CREATE OR REPLACE FUNCTION public.set_help_queue_notification_override(
  p_help_queue_id bigint,
  p_setting public.help_request_creation_notification DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_class_id bigint;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  SELECT hq.class_id INTO v_class_id
  FROM public.help_queues hq
  WHERE hq.id = p_help_queue_id;

  -- One message for "no such queue" and "not staff there", so the RPC does not reveal which queue
  -- ids exist in other classes.
  IF v_class_id IS NULL OR NOT public.authorizeforclassgrader(v_class_id) THEN
    RAISE EXCEPTION 'Not authorized to set notification overrides for this queue' USING ERRCODE = '42501';
  END IF;

  IF p_setting IS NULL THEN
    DELETE FROM public.help_queue_notification_overrides o
    WHERE o.user_id = v_user_id
      AND o.help_queue_id = p_help_queue_id;
  ELSE
    INSERT INTO public.help_queue_notification_overrides (user_id, class_id, help_queue_id, setting)
    VALUES (v_user_id, v_class_id, p_help_queue_id, p_setting)
    ON CONFLICT (user_id, help_queue_id)
    DO UPDATE SET setting = EXCLUDED.setting, updated_at = now();
  END IF;
END;
$$;

COMMENT ON FUNCTION public.set_help_queue_notification_override(bigint, public.help_request_creation_notification) IS
  'Sets (or, with a NULL setting, removes) the calling staff member''s help request creation notification override for one queue (#1015).';

REVOKE ALL ON FUNCTION public.set_help_queue_notification_override(bigint, public.help_request_creation_notification) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_help_queue_notification_override(bigint, public.help_request_creation_notification) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Who may receive a help request's content: user_can_see_help_request()
-- ---------------------------------------------------------------------------------------------
-- Watcher rows outlive a demotion or a disabled role, and notifications for later changes and new
-- messages carry the request and message text. Those recipients are therefore checked against the
-- help_requests SELECT policy ("Students can view help requests in their class with creator acc",
-- 20251026154250_grader-result-tests-submission-recalculate-bulk.sql), evaluated for the recipient
-- instead of auth.uid(): an enabled role in the request's class (user_privileges holds only
-- enabled roles) that is instructor, grader or admin; or student, for a public request, or for a
-- private one they created (private profile) or are a member of (private profile). Keep this in
-- step with that policy.
CREATE OR REPLACE FUNCTION public.user_can_see_help_request(p_user_id uuid, p_help_request_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.help_requests hr
    JOIN public.user_privileges up
      ON up.user_id = p_user_id
     AND up.class_id = hr.class_id
    WHERE hr.id = p_help_request_id
      AND (
        up.role IN ('instructor', 'grader', 'admin')
        OR (up.role = 'student' AND NOT hr.is_private)
        OR (up.role = 'student' AND hr.is_private AND hr.created_by = up.private_profile_id)
        OR (
          up.role = 'student'
          AND hr.is_private
          AND EXISTS (
            SELECT 1
            FROM public.help_request_students hrs
            WHERE hrs.help_request_id = hr.id
              AND hrs.profile_id = up.private_profile_id
          )
        )
      )
  );
$$;

COMMENT ON FUNCTION public.user_can_see_help_request(uuid, bigint) IS
  'Whether p_user_id can SELECT the help request under the help_requests SELECT policy; used to filter notification recipients (#1015).';

REVOKE ALL ON FUNCTION public.user_can_see_help_request(uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_can_see_help_request(uuid, bigint) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. create_help_request_notification: recipients through should_notify_help_request_creation()
-- ---------------------------------------------------------------------------------------------
-- Unchanged from 20260122080057_office_hours_queue_enhancements.sql except the recipient filters:
-- the 'created' branch inlined the class-wide rule three times, and the watcher branch checked only
-- the watcher row, so disabled or demoted watchers kept getting a private request's text.

CREATE OR REPLACE FUNCTION public.create_help_request_notification(
  p_class_id bigint,
  p_notification_type text,
  p_help_request_id bigint,
  p_help_queue_id bigint,
  p_help_queue_name text,
  p_creator_profile_id uuid,
  p_creator_name text,
  p_assignee_profile_id uuid DEFAULT NULL::uuid,
  p_assignee_name text DEFAULT NULL::text,
  p_status public.help_request_status DEFAULT NULL::public.help_request_status,
  p_request_preview text DEFAULT ''::text,
  p_is_private boolean DEFAULT false,
  p_action text DEFAULT 'created'::text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  notification_body jsonb;
  v_is_demo boolean;
begin
  -- Check if queue is demo - skip notifications for demo queues
  SELECT is_demo INTO v_is_demo
  FROM public.help_queues
  WHERE id = p_help_queue_id;

  IF v_is_demo THEN
    -- Skip all notifications for demo queues
    RETURN;
  END IF;

  if p_notification_type = 'help_request' then
    notification_body := jsonb_build_object(
      'type', 'help_request',
      'action', p_action,
      'help_request_id', p_help_request_id,
      'help_queue_id', p_help_queue_id,
      'help_queue_name', p_help_queue_name,
      'creator_profile_id', p_creator_profile_id,
      'creator_name', p_creator_name,
      'assignee_profile_id', p_assignee_profile_id,
      'assignee_name', p_assignee_name,
      'status', p_status,
      'request_preview', p_request_preview,
      -- Enrich with subject/body for email templates and digests
      'request_subject', coalesce(
        (
          select hrt.name
          from public.help_request_templates hrt
          where hrt.id = (
            select hr.template_id from public.help_requests hr where hr.id = p_help_request_id
          )
        ),
        'General'
      ),
      'request_body', (
        select hr.request from public.help_requests hr where hr.id = p_help_request_id
      ),
      'is_private', p_is_private
    );
  elsif p_notification_type is null then
    raise exception 'create_help_request_notification: p_notification_type must not be null';
  else
    -- Future-proof: explicitly reject unsupported types
    raise exception 'create_help_request_notification: unsupported p_notification_type=%', p_notification_type;
  end if;

  -- On creation: notify instructors and graders only (do NOT blast the entire class), filtered by
  -- each one's effective setting for this queue (#1015). should_notify_help_request_creation() also
  -- leaves out disabled staff, which this query used to include.
  if p_action = 'created' then
    insert into public.notifications (user_id, class_id, subject, body)
    select distinct
      ur.user_id,
      p_class_id,
      jsonb_build_object('text', 'Help Request ' || p_action),
      notification_body
    from public.user_roles ur
    where ur.class_id = p_class_id
      and ur.role in ('instructor', 'grader')
      and public.should_notify_help_request_creation(ur.user_id, p_class_id, p_help_queue_id);

    -- Ensure the creator is watching their own request
    insert into public.help_request_watchers (user_id, help_request_id, class_id, enabled)
    select ur.user_id, p_help_request_id, p_class_id, true
    from public.user_roles ur
    where ur.private_profile_id = p_creator_profile_id
      and ur.class_id = p_class_id
    on conflict (user_id, help_request_id) do nothing;

  else
    -- For assignment/status changes: notify watchers who can still see the request (the body
    -- carries its text; see user_can_see_help_request above).
    insert into public.notifications (user_id, class_id, subject, body)
    select
      hrw.user_id,
      p_class_id,
      jsonb_build_object('text', 'Help Request ' || p_action),
      notification_body
    from public.help_request_watchers hrw
    where hrw.help_request_id = p_help_request_id
      and hrw.enabled = true
      and public.user_can_see_help_request(hrw.user_id, p_help_request_id);
  end if;
end;
$function$;

REVOKE ALL ON FUNCTION public.create_help_request_notification(bigint, text, bigint, bigint, text, uuid, text, uuid, text, public.help_request_status, text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_help_request_notification(bigint, text, bigint, bigint, text, uuid, text, uuid, text, public.help_request_status, text, boolean, text) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 6. create_help_request_message_notification: watchers who can still see the request
-- ---------------------------------------------------------------------------------------------
-- Unchanged from 20250813234857_office-hours-and-notifications.sql (its latest definition; grants
-- from 20261015120000_lock_down_security_definer_functions.sql) except the last condition of the
-- recipient filter. Its role test read user_roles without checking disabled, so a disabled or
-- demoted watcher of a private request kept getting message previews.

CREATE OR REPLACE FUNCTION public.create_help_request_message_notification(p_class_id bigint, p_help_request_id bigint, p_help_queue_id bigint, p_help_queue_name text, p_message_id bigint, p_author_profile_id uuid, p_author_name text, p_message_preview text, p_help_request_creator_profile_id uuid, p_help_request_creator_name text, p_is_private boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  notification_body jsonb;
  target_user_id uuid;
  user_role text;
begin
  -- Build notification body
  notification_body := jsonb_build_object(
    'type', 'help_request_message',
    'help_request_id', p_help_request_id,
    'help_queue_id', p_help_queue_id,
    'help_queue_name', p_help_queue_name,
    'message_id', p_message_id,
    'author_profile_id', p_author_profile_id,
    'author_name', p_author_name,
    'message_preview', p_message_preview,
    'help_request_creator_profile_id', p_help_request_creator_profile_id,
    'help_request_creator_name', p_help_request_creator_name,
    'is_private', p_is_private
  );

  -- Send notifications only to users who are watching this help request
  insert into public.notifications (user_id, class_id, subject, body)
  select
    hrw.user_id,
    p_class_id,
    jsonb_build_object('text', 'New message in help request'),
    notification_body
  from public.help_request_watchers hrw
  join public.user_roles ur on ur.user_id = hrw.user_id and ur.class_id = p_class_id
  left join public.help_queue_assignments hqa on hqa.ta_profile_id = ur.private_profile_id
    and hqa.help_queue_id = p_help_queue_id
    and hqa.is_active = true
  where hrw.help_request_id = p_help_request_id
    and hrw.enabled = true
    and hrw.user_id != p_author_profile_id -- Don't notify the message author
    and (
      -- Always notify instructors and graders who are watching
      ur.role in ('instructor', 'grader')
      -- Always notify the help request creator if they're watching
      or ur.private_profile_id = p_help_request_creator_profile_id
      -- For public requests, notify students who are watching (unless private)
      or (not p_is_private and ur.role = 'student')
      -- Notify TAs who are actively working this queue and watching
      or hqa.id is not null
    )
    -- Only watchers who can still see the request (#1015)
    and public.user_can_see_help_request(hrw.user_id, p_help_request_id);
end;
$function$
;

REVOKE ALL ON FUNCTION public.create_help_request_message_notification(p_class_id bigint, p_help_request_id bigint, p_help_queue_id bigint, p_help_queue_name text, p_message_id bigint, p_author_profile_id uuid, p_author_name text, p_message_preview text, p_help_request_creator_profile_id uuid, p_help_request_creator_name text, p_is_private boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_help_request_message_notification(p_class_id bigint, p_help_request_id bigint, p_help_queue_id bigint, p_help_queue_name text, p_message_id bigint, p_author_profile_id uuid, p_author_name text, p_message_preview text, p_help_request_creator_profile_id uuid, p_help_request_creator_name text, p_is_private boolean) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. Regrade request comment notifications
-- ---------------------------------------------------------------------------------------------

-- Mirrors the SELECT policy "Staff and the submission's students read regrade requests" on
-- submission_regrade_requests (20261207120200) for any user: an enabled instructor or grader of the
-- request's class, or an enabled user whose private profile owns the submission or is in its group.
-- user_privileges holds only enabled roles.
CREATE OR REPLACE FUNCTION public.user_can_see_regrade_request(p_user_id uuid, p_regrade_request_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.submission_regrade_requests srr
    WHERE srr.id = p_regrade_request_id
      AND (
        srr.class_id IN (
          SELECT up.class_id FROM public.user_privileges up
          WHERE up.user_id = p_user_id AND up.role IN ('instructor', 'grader')
        )
        OR EXISTS (
          SELECT 1
          FROM public.submissions s
          JOIN public.user_privileges ur ON ur.private_profile_id = s.profile_id
          WHERE s.id = srr.submission_id AND ur.user_id = p_user_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.submissions s
          JOIN public.assignment_groups_members agm ON agm.assignment_group_id = s.assignment_group_id
          JOIN public.user_privileges ur ON ur.private_profile_id = agm.profile_id
          WHERE s.id = srr.submission_id AND ur.user_id = p_user_id
        )
      )
  );
$$;

COMMENT ON FUNCTION public.user_can_see_regrade_request(uuid, bigint) IS
  'Whether p_user_id can read the regrade request under the submission_regrade_requests SELECT policy; used to keep regrade notifications to users who can open the request (#1015).';

REVOKE ALL ON FUNCTION public.user_can_see_regrade_request(uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_can_see_regrade_request(uuid, bigint) TO service_role;

-- From its latest definition (20251218220000). Two changes: staff are filtered by
-- regrade_request_notification_setting() (default 'all') instead of an inline Discord-only
-- default, and every recipient must be able to see the request.
CREATE OR REPLACE FUNCTION public.notify_regrade_request_participants()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
    regrade_request_record record;
begin
    -- Get the regrade request details
    select *
    into regrade_request_record
    from public.submission_regrade_requests
    where id = NEW.submission_regrade_request_id;

    -- If no regrade request found, exit early (shouldn't happen due to FK constraint)
    if not found then
        return NEW;
    end if;

    -- Notify all participants except the comment author
    -- Staff are filtered by their regrade request setting (#1015)
    -- Updated to handle both private and public profile IDs for pseudonymous grading
    insert into public.notifications (class_id, subject, body, style, user_id)
    select distinct
        NEW.class_id,
        '{}'::jsonb as subject,
        jsonb_build_object(
            'type', 'regrade_request',
            'action', 'new_comment',
            'regrade_request_id', regrade_request_record.id,
            'submission_id', regrade_request_record.submission_id,
            'assignment_id', regrade_request_record.assignment_id,
            'comment_author', NEW.author,
            'comment_author_name', (select name from public.profiles where id = NEW.author),
            'comment_id', NEW.id
        ) as body,
        'info' as style,
        ur.user_id
    from public.user_roles ur
    where ur.class_id = NEW.class_id
      -- Match users by either their private or public profile ID
      and (ur.private_profile_id in (
        -- Get assignee of the regrade request (could be private or public profile)
        select regrade_request_record.assignee

        union

        -- Get submission owner profile (always private)
        select s.profile_id
        from public.submissions s
        where s.id = regrade_request_record.submission_id

        union

        -- Get all group members if submission belongs to a group (always private)
        select agm.profile_id
        from public.submissions s
        inner join public.assignment_groups_members agm
            on agm.assignment_group_id = s.assignment_group_id
        where s.id = regrade_request_record.submission_id
          and s.assignment_group_id is not null

        union

        -- Get all previous comment authors from this regrade request (could be private or public)
        select author from public.submission_regrade_request_comments
        where submission_regrade_request_id = NEW.submission_regrade_request_id
      )
      -- Also check public_profile_id for pseudonymous matching
      or ur.public_profile_id in (
        select regrade_request_record.assignee
        union
        select author from public.submission_regrade_request_comments
        where submission_regrade_request_id = NEW.submission_regrade_request_id
      ))
      -- Exclude the new comment author - check both private and public profile IDs
      and ur.private_profile_id != NEW.author
      and ur.public_profile_id != NEW.author
      -- For staff (instructor/grader), check their regrade request setting (#1015)
      and (
        ur.role NOT IN ('instructor', 'grader')
        or public.regrade_request_notification_setting(ur.user_id, NEW.class_id) <> 'none'
      )
      -- Only users who can see the regrade request: not disabled or demoted staff (#1015)
      and public.user_can_see_regrade_request(ur.user_id, regrade_request_record.id);

    return NEW;
end;
$function$;

COMMENT ON FUNCTION public.notify_regrade_request_participants() IS
'Notifies participants in a regrade request when a new comment is added, matching private or public profile IDs (pseudonymous grading). Staff are filtered by regrade_request_notification_setting(), and only users who can see the request are notified (#1015).';

RESET lock_timeout;
