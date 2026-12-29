-- Proof harness for the answer cleanup in section 11 of 20261128120000_discussion_by_capability.sql:
-- an answer marked before the rule existed, pointing at a reply that some of the question's readers
-- can't read, is cleared, and a valid answer is kept. The UPDATE below is section 11's statement;
-- the rule itself is public.discussion_reply_can_answer(), the same one the guard uses.
--
-- Run from the repo root against local Supabase. Everything happens in one transaction that ends in
-- ROLLBACK, so it leaves nothing behind:
--
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 < tests/manual/discussion_answer_cleanup.sql
--
-- Seeding runs with no signed-in user, so the guard doesn't stop the bad answers. Ends with "ALL PASS".

BEGIN;

CREATE TEMP TABLE seeded (label text PRIMARY KEY, question bigint) ON COMMIT DROP;

DO $$
DECLARE
  v_class bigint;
  v_author uuid;
  v_topic bigint;
  v_case record;
  v_root bigint;
  v_reply bigint;
BEGIN
  SELECT ur.class_id, ur.private_profile_id INTO v_class, v_author
  FROM public.user_roles ur WHERE ur.role = 'student' AND ur.disabled = false LIMIT 1;
  IF v_class IS NULL THEN
    RAISE EXCEPTION 'No student enrollment to test with: seed the database first';
  END IF;
  SELECT t.id INTO v_topic FROM public.discussion_topics t WHERE t.class_id = v_class LIMIT 1;

  -- One answered question per case. The reply guard sets each reply's visibility: a reply asked to be
  -- private is private on its own, and one with no value in a private thread is private with it.
  FOR v_case IN
    SELECT * FROM (VALUES
      ('private_alone', false, true),     -- public question, reply private on its own: cleared
      ('public', false, NULL),            -- public question, public reply: kept
      ('with_thread', true, NULL),        -- private question, reply private with the thread: kept
      ('alone_in_private', true, true)    -- private question, reply private on its own: cleared
    ) AS c(label, question_private, reply_private)
  LOOP
    INSERT INTO public.discussion_threads (class_id, topic_id, author, subject, body, is_question, instructors_only, draft)
    VALUES (v_class, v_topic, v_author, 'Cleanup', 'Q', true, v_case.question_private, false)
    RETURNING id INTO v_root;
    INSERT INTO public.discussion_threads (class_id, topic_id, author, subject, body, parent, root, instructors_only)
    VALUES (v_class, v_topic, v_author, 'Re', 'A', v_root, v_root, COALESCE(v_case.reply_private, false))
    RETURNING id INTO v_reply;
    UPDATE public.discussion_threads SET answer = v_reply WHERE id = v_root;
    INSERT INTO seeded VALUES (v_case.label, v_root);
  END LOOP;

  IF (SELECT count(*) FROM public.discussion_threads t JOIN seeded s ON s.question = t.id WHERE t.answer IS NOT NULL) <> 4 THEN
    RAISE EXCEPTION 'FAIL seeding: every question should start with an answer';
  END IF;
END $$;

-- Section 11's statement.
UPDATE public.discussion_threads q
SET answer = NULL
WHERE q.answer IS NOT NULL
  AND NOT public.discussion_reply_can_answer(q.id, q.answer);

DO $$
DECLARE
  v_kept text;
BEGIN
  SELECT string_agg(s.label, ',' ORDER BY s.label) INTO v_kept
  FROM seeded s JOIN public.discussion_threads t ON t.id = s.question
  WHERE t.answer IS NOT NULL;
  IF v_kept IS DISTINCT FROM 'public,with_thread' THEN
    RAISE EXCEPTION 'FAIL kept answers: %', v_kept;
  END IF;
  RAISE NOTICE 'PASS an answer some readers can''t read is cleared, and readable ones are kept';
  RAISE NOTICE 'ALL PASS';
END $$;

ROLLBACK;
