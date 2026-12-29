-- QA B-5: discussion_threads.edited_at was `timestamp without time zone` holding UTC wall time,
-- so PostgREST serialized it without an offset (e.g. `2026-12-03T00:48:01.951841`), which browsers
-- parsed as local time and displayed as "Edited tomorrow at 12:48 AM" for America/New_York viewers.
--
-- Convert edited_at to `timestamp with time zone`, interpreting existing naive UTC wall times as
-- UTC, and update discussion_threads_guard_moderation() to assign `now()` directly instead of
-- `now() AT TIME ZONE 'UTC'` (which returns `timestamp without time zone`).

-- Drop the moderation trigger before altering edited_at's type because its UPDATE OF column list
-- names edited_at explicitly (Postgres refuses ALTER COLUMN TYPE while a trigger references it).
DROP TRIGGER IF EXISTS discussion_threads_guard_moderation ON public.discussion_threads;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'discussion_threads'
      AND column_name = 'edited_at'
      AND data_type = 'timestamp without time zone'
  ) THEN
    ALTER TABLE public.discussion_threads
      ALTER COLUMN edited_at TYPE timestamp with time zone
      USING edited_at AT TIME ZONE 'UTC';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.discussion_threads_guard_moderation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_is_moderator boolean;
  v_root_topic_id bigint;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.answer IS NOT NULL THEN
      RAISE EXCEPTION 'A new post can''t start with an answer'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.pinned AND NOT (NEW.class_id IN (SELECT public.user_class_ids_with_capability('moderate_discussion'))) THEN
      RAISE EXCEPTION 'Only a discussion moderator can create a pinned post'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A reply locks its thread's question first (#1010), the same lock the visibility change, the
    -- merge and the topic move take. So a reply can't slip in while its thread is made private and
    -- stay public: discussion_threads_guard_reply_target, which runs next (triggers run in name
    -- order), reads the question after this lock and so sees the committed visibility. It is taken
    -- here because this function runs as its owner; the reply guard runs as the user, whose UPDATE
    -- policies wouldn't allow the lock. FOR NO KEY UPDATE, not FOR SHARE: the reply's own insert
    -- then bumps the question's children_count, and a share lock held by two replies at once would
    -- deadlock on that update. The reply takes its question's topic, read after the lock, so a reply
    -- posted while (or after) the thread moved to another topic follows it.
    IF NEW.parent IS NOT NULL AND NEW.root IS NOT NULL THEN
      SELECT q.topic_id INTO v_root_topic_id
      FROM public.discussion_threads q
      WHERE q.id = NEW.root AND q.class_id = NEW.class_id
      FOR NO KEY UPDATE;
      IF FOUND THEN
        NEW.topic_id := v_root_topic_id;
      END IF;
    END IF;
    IF NEW.topic_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.discussion_topics t WHERE t.id = NEW.topic_id AND t.class_id = NEW.class_id
    ) THEN
      RAISE EXCEPTION 'A post''s topic must be in the post''s class'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- root_class_id marks a class's questions (DiscussionSummary lists them by it): the class for a
    -- new question, empty for a reply. The client sends it, so it is set here instead of trusted.
    NEW.root_class_id := CASE WHEN NEW.parent IS NULL THEN NEW.class_id END;
    RETURN NEW;
  END IF;

  -- UPDATE: the moderator check is for the post's class, looked up only when a change needs it.
  IF NEW.pinned IS DISTINCT FROM OLD.pinned OR NEW.topic_id IS DISTINCT FROM OLD.topic_id
     OR NEW.answer IS DISTINCT FROM OLD.answer THEN
    v_is_moderator := OLD.class_id IN (SELECT public.user_class_ids_with_capability('moderate_discussion'));
  END IF;

  IF NEW.pinned IS DISTINCT FROM OLD.pinned AND NOT v_is_moderator THEN
    RAISE EXCEPTION 'Only a discussion moderator can pin or unpin a post'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.topic_id IS DISTINCT FROM OLD.topic_id THEN
    IF NOT v_is_moderator THEN
      RAISE EXCEPTION 'Only a discussion moderator can move a post to another topic'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.topic_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.discussion_topics t WHERE t.id = NEW.topic_id AND t.class_id = OLD.class_id
    ) THEN
      RAISE EXCEPTION 'A post''s topic must be in the post''s class'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  -- The author can only switch between the two profiles (named and anonymous) of the same person
  -- in this class, for everyone signed in: a moderator can't hand a post to someone else.
  -- toggle_discussion_thread_author_anonymity makes exactly this switch.
  IF NEW.author IS DISTINCT FROM OLD.author AND NOT EXISTS (
    SELECT 1
    FROM public.user_roles ur
    WHERE ur.class_id = OLD.class_id
      AND OLD.author IN (ur.private_profile_id, ur.public_profile_id)
      AND NEW.author IN (ur.private_profile_id, ur.public_profile_id)
  ) THEN
    RAISE EXCEPTION 'A post''s author can only switch between their own named and anonymous profile'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The edit time is the server's, not the client's.
  IF NEW.edited_at IS DISTINCT FROM OLD.edited_at THEN
    NEW.edited_at := now();
  END IF;

  IF NEW.answer IS DISTINCT FROM OLD.answer THEN
    IF NOT v_is_moderator AND NOT public.authorizeforprofile_in_class(OLD.author, OLD.class_id) THEN
      RAISE EXCEPTION 'Only the question''s author or a discussion moderator can mark an answer'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.answer IS NOT NULL AND NOT public.discussion_reply_can_answer(OLD.id, NEW.answer) THEN
      RAISE EXCEPTION 'An answer must be a reply in the same thread that everyone who can read the question can read'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.discussion_threads_guard_moderation() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER discussion_threads_guard_moderation
  BEFORE INSERT OR UPDATE OF pinned, answer, topic_id, author, edited_at ON public.discussion_threads
  FOR EACH ROW EXECUTE FUNCTION public.discussion_threads_guard_moderation();
