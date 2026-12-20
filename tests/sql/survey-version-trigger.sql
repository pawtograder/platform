-- Disposable-database fixture for increment_published_survey_version
-- (supabase/migrations/20261220040000_increment_survey_version_on_published_edit.sql).
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   psql "$DISPOSABLE_DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/survey-version-trigger.sql
-- Everything runs in one transaction that is rolled back at the end. Each block raises on failure.
\set QUIET on
SET client_min_messages = error;
BEGIN;

DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

CREATE TEMP TABLE fx (k text PRIMARY KEY, v_bigint bigint, v_uuid uuid) ON COMMIT DROP;

CREATE FUNCTION pg_temp.survey_version(p_id uuid) RETURNS integer
LANGUAGE sql AS $$
  SELECT s.version FROM public.surveys s WHERE s.id = p_id
$$;

-- ---------------------------------------------------------------------------------------------
-- Setup: a class, an instructor profile, and a draft survey (version 1).
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_class bigint;
  v_profile uuid;
  v_survey_row uuid;
  v_logical_survey uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.classes (name, slug)
  VALUES ('Survey version trigger fixture', 'survey-version-fixture-' || md5(random()::text))
  RETURNING id INTO v_class;

  INSERT INTO public.profiles (class_id, is_private_profile, name)
  VALUES (v_class, true, 'Fixture Instructor')
  RETURNING id INTO v_profile;

  INSERT INTO public.surveys (
    survey_id,
    class_id,
    created_by,
    title,
    description,
    json,
    status,
    allow_response_editing,
    version
  ) VALUES (
    v_logical_survey,
    v_class,
    v_profile,
    'Initial Draft Title',
    'Initial description',
    '{"pages":[{"name":"page1","elements":[{"type":"text","name":"q1","title":"Q1"}]}]}'::jsonb,
    'draft'::public.survey_status,
    false,
    1
  )
  RETURNING id INTO v_survey_row;

  INSERT INTO fx (k, v_bigint, v_uuid) VALUES
    ('class', v_class, NULL),
    ('profile', NULL, v_profile),
    ('survey_row', NULL, v_survey_row),
    ('logical_survey', NULL, v_logical_survey);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Browser roles cannot execute the trigger function directly.
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF has_function_privilege('authenticated', 'public.increment_published_survey_version()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.increment_published_survey_version()', 'EXECUTE') THEN
    RAISE EXCEPTION 'browser roles should not have EXECUTE privilege on increment_published_survey_version()';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Draft edit: editing fields while status = 'draft' does NOT increment version.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_id uuid := (SELECT v_uuid FROM fx WHERE k = 'survey_row');
  v_ver integer;
BEGIN
  UPDATE public.surveys
     SET title = 'Updated Draft Title',
         description = 'Updated draft description',
         json = '{"pages":[{"name":"page1","elements":[{"type":"text","name":"q1","title":"Q1 draft"}]}]}'::jsonb,
         allow_response_editing = true,
         due_date = now() + interval '7 days'
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'draft edit incremented version: expected 1, got %', v_ver;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. Publish: transitioning draft -> published (even with field edits) does NOT increment version.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_id uuid := (SELECT v_uuid FROM fx WHERE k = 'survey_row');
  v_ver integer;
BEGIN
  UPDATE public.surveys
     SET status = 'published'::public.survey_status,
         title = 'Published Title v1'
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'publish transition incremented version: expected 1, got %', v_ver;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. Published edit: editing tracked configuration/content fields while published increments
--    version atomically, and ignores stale client-supplied version values.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_id uuid := (SELECT v_uuid FROM fx WHERE k = 'survey_row');
  v_ver integer;
BEGIN
  -- 3a. Title edit: 1 -> 2
  UPDATE public.surveys
     SET title = 'Published Title v2'
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'published title edit: expected version 2, got %', v_ver;
  END IF;

  -- 3b. JSON/questions edit: 2 -> 3
  UPDATE public.surveys
     SET json = '{"pages":[{"name":"page1","elements":[{"type":"text","name":"q1","title":"Q1"},{"type":"comment","name":"q2","title":"Q2"}]}]}'::jsonb
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'published json edit: expected version 3, got %', v_ver;
  END IF;

  -- 3c. Schedule/setting edit (due_date): 3 -> 4
  UPDATE public.surveys
     SET due_date = now() + interval '14 days'
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION 'published due_date edit: expected version 4, got %', v_ver;
  END IF;

  -- 3d. Stale client attempting to write an older version value still increments monotonically: 4 -> 5
  UPDATE public.surveys
     SET description = 'Edited with stale client version',
         version = 1
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'published edit with stale version: expected 5, got %', v_ver;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. No-op update while published (and updates to untracked fields) do NOT increment version.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_id uuid := (SELECT v_uuid FROM fx WHERE k = 'survey_row');
  v_ver integer;
BEGIN
  -- Same tracked field values
  UPDATE public.surveys
     SET title = title,
         description = description,
         json = json,
         allow_response_editing = allow_response_editing,
         due_date = due_date,
         available_at = available_at,
         assignment_id = assignment_id,
         assigned_to_all = assigned_to_all,
         series_id = series_id,
         series_ordinal = series_ordinal,
         analytics_config = analytics_config
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'no-op update while published incremented version: expected 5, got %', v_ver;
  END IF;

  -- Untracked metadata column change only (and stale client version must not regress version)
  UPDATE public.surveys
     SET validation_errors = 'non-content metadata update',
         version = 1
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'untracked column update with stale version changed version: expected 5, got %', v_ver;
  END IF;

  -- Exact no-op carrying a stale client version also preserves current version
  UPDATE public.surveys
     SET title = title,
         version = 2
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'no-op update with stale version regressed version: expected 5, got %', v_ver;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Close: transitioning published -> closed (and editing while closed) does NOT increment
--    or regress version, even if a stale version is sent in the UPDATE payload.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_id uuid := (SELECT v_uuid FROM fx WHERE k = 'survey_row');
  v_ver integer;
BEGIN
  UPDATE public.surveys
     SET status = 'closed'::public.survey_status,
         version = 1
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'close transition with stale version changed version: expected 5, got %', v_ver;
  END IF;

  -- Edits while closed also do not increment version
  UPDATE public.surveys
     SET title = 'Closed Survey Retitled'
   WHERE id = v_id;

  v_ver := pg_temp.survey_version(v_id);
  IF v_ver IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'edit while closed incremented version: expected 5, got %', v_ver;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Soft-delete on a published survey does NOT increment version, and MAX(version) + 1 respects
--    soft-deleted sibling rows even when executed under an authenticated instructor's RLS.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_class bigint := (SELECT v_bigint FROM fx WHERE k = 'class');
  v_profile uuid := (SELECT v_uuid FROM fx WHERE k = 'profile');
  v_pub_profile uuid;
  v_instructor_uid uuid := gen_random_uuid();
  v_logical uuid := gen_random_uuid();
  v_active_id uuid;
  v_visible_count integer;
  v_ver integer;
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES (v_instructor_uid, 'survey-trigger-instructor-' || md5(random()::text) || '@example.test');

  INSERT INTO public.profiles (class_id, is_private_profile, name)
  VALUES (v_class, false, 'Fixture Instructor Public')
  RETURNING id INTO v_pub_profile;

  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
  VALUES (v_instructor_uid, v_class, 'instructor', v_profile, v_pub_profile);

  -- Historical soft-deleted sibling row at version 10 for the same logical survey_id
  INSERT INTO public.surveys (
    survey_id, class_id, created_by, title, json, status, version, deleted_at
  ) VALUES (
    v_logical,
    v_class,
    v_profile,
    'Historical v10',
    '{"pages":[{"name":"page1","elements":[{"type":"text","name":"q1","title":"Q1"}]}]}'::jsonb,
    'closed'::public.survey_status,
    10,
    now()
  );

  INSERT INTO public.surveys (
    survey_id, class_id, created_by, title, json, status, version
  ) VALUES (
    v_logical,
    v_class,
    v_profile,
    'Active Published',
    '{"pages":[{"name":"page1","elements":[{"type":"text","name":"q1","title":"Q1"}]}]}'::jsonb,
    'published'::public.survey_status,
    2
  )
  RETURNING id INTO v_active_id;

  -- Switch to the authenticated instructor role so RLS applies on public.surveys.
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_instructor_uid::text)::text,
    true
  );
  SET LOCAL ROLE authenticated;

  -- Confirm RLS hides the soft-deleted v10 sibling from the authenticated instructor.
  SELECT count(*) INTO v_visible_count
    FROM public.surveys
   WHERE survey_id = v_logical
     AND class_id = v_class;
  IF v_visible_count <> 1 THEN
    RAISE EXCEPTION 'expected authenticated instructor to see 1 non-deleted survey row, saw %', v_visible_count;
  END IF;

  -- Editing active published row as authenticated instructor still bumps past deleted sibling v10 -> 11.
  UPDATE public.surveys
     SET title = 'Active Published Edited By Instructor'
   WHERE id = v_active_id;

  SELECT version INTO v_ver FROM public.surveys WHERE id = v_active_id;
  IF v_ver IS DISTINCT FROM 11 THEN
    RAISE EXCEPTION 'authenticated published edit with deleted sibling history: expected version 11, got %', v_ver;
  END IF;

  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- Soft-deleting the published row (even with a title edit and stale version) does NOT change version.
  UPDATE public.surveys
     SET deleted_at = now(),
         title = 'Soft Deleted Title',
         version = 1
   WHERE id = v_active_id;

  v_ver := pg_temp.survey_version(v_active_id);
  IF v_ver IS DISTINCT FROM 11 THEN
    RAISE EXCEPTION 'soft-delete changed version: expected 11, got %', v_ver;
  END IF;
END $$;

ROLLBACK;
\echo 'survey-version-trigger.sql: all checks passed'
