-- Disposable-database fixture for cli_gradebook_schema_apply
-- (supabase/migrations/20261217080100_cli_gradebook_schema_apply.sql).
--
-- Run against a fully migrated, disposable Supabase database, never production:
--   psql "$DISPOSABLE_DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/cli-gradebook-schema-apply.sql
-- Everything runs in one transaction that is rolled back at the end. Each block raises on failure.
\set QUIET on
SET client_min_messages = error;
BEGIN;

-- The RPC is service_role only; the CLI Edge Function calls it with the service-role key.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

CREATE TEMP TABLE fx (k text PRIMARY KEY, v bigint) ON COMMIT DROP;

CREATE FUNCTION pg_temp.col(p_slug text) RETURNS public.gradebook_columns
LANGUAGE sql AS $$
  SELECT gc.* FROM public.gradebook_columns gc
  WHERE gc.gradebook_id = (SELECT v FROM fx WHERE k = 'gb') AND gc.slug = p_slug
$$;
CREATE FUNCTION pg_temp.fp() RETURNS text
LANGUAGE sql AS $$
  SELECT public.cli_gradebook_schema_fingerprint((SELECT v FROM fx WHERE k = 'class'), (SELECT v FROM fx WHERE k = 'gb'))
$$;
CREATE FUNCTION pg_temp.apply(p_plan jsonb, p_dry_run boolean DEFAULT false) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.cli_gradebook_schema_apply(
    (SELECT v FROM fx WHERE k = 'class'),
    jsonb_build_object('gradebook_id', (SELECT v FROM fx WHERE k = 'gb')) || p_plan,
    pg_temp.fp(),
    p_dry_run)
$$;

-- ---------------------------------------------------------------------------------------------
-- Setup: a class (its gradebook comes from the class insert trigger), manual columns, two groups,
-- two topics.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_class bigint;
  v_gb bigint;
  v_ga bigint;
  v_gbb bigint;
  v_ta bigint;
  v_tb bigint;
  s text;
  i integer := 0;
BEGIN
  INSERT INTO public.classes (name, slug) VALUES ('Schema apply fixture', 'schema-apply-fixture-' || md5(random()::text))
  RETURNING id INTO v_class;
  SELECT id INTO v_gb FROM public.gradebooks WHERE class_id = v_class;
  INSERT INTO fx VALUES ('class', v_class), ('gb', v_gb);

  FOREACH s IN ARRAY ARRAY['a', 'x', 'b', 't1', 't2', 't3', 'z', 'io', 'io2'] LOOP
    INSERT INTO public.gradebook_columns (class_id, gradebook_id, slug, name, max_score, sort_order)
    VALUES (v_class, v_gb, s, upper(s), 10, i);
    i := i + 1;
  END LOOP;
  UPDATE public.gradebook_columns SET instructor_only = true, released = false
  WHERE gradebook_id = v_gb AND slug IN ('io', 'io2');

  INSERT INTO public.gradebook_column_groups (class_id, gradebook_id, name) VALUES (v_class, v_gb, 'A') RETURNING id INTO v_ga;
  INSERT INTO public.gradebook_column_groups (class_id, gradebook_id, name) VALUES (v_class, v_gb, 'B') RETURNING id INTO v_gbb;
  UPDATE public.gradebook_columns SET group_id = v_ga WHERE gradebook_id = v_gb AND slug IN ('a', 'x');
  UPDATE public.gradebook_columns SET group_id = v_gbb WHERE gradebook_id = v_gb AND slug = 'b';
  INSERT INTO fx VALUES ('group_a', v_ga), ('group_b', v_gbb);

  INSERT INTO public.gradebook_topics (class_id, gradebook_id, name) VALUES (v_class, v_gb, 'TA') RETURNING id INTO v_ta;
  INSERT INTO public.gradebook_topics (class_id, gradebook_id, name) VALUES (v_class, v_gb, 'TB') RETURNING id INTO v_tb;
  UPDATE public.gradebook_columns SET topic_id = v_ta, attempt_number = 1 WHERE gradebook_id = v_gb AND slug = 't1';
  UPDATE public.gradebook_columns SET topic_id = v_ta, attempt_number = 2 WHERE gradebook_id = v_gb AND slug = 't2';
  UPDATE public.gradebook_columns SET topic_id = v_tb, attempt_number = 1 WHERE gradebook_id = v_gb AND slug = 't3';
  INSERT INTO fx VALUES ('topic_a', v_ta), ('topic_b', v_tb);
END $$;

-- ---------------------------------------------------------------------------------------------
-- Browser roles cannot call either function.
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF has_function_privilege('authenticated', 'public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.cli_gradebook_schema_apply(bigint, jsonb, text, boolean)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.cli_gradebook_schema_fingerprint(bigint, bigint)', 'EXECUTE') THEN
    RAISE EXCEPTION 'browser roles can execute the schema apply RPCs';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- #7: moving x from group A to group B with B listed first ends with x in B (and A keeps a).
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM pg_temp.apply(jsonb_build_object('groups', jsonb_build_object(
    'desired', jsonb_build_array(
      jsonb_build_object('id', (SELECT v FROM fx WHERE k = 'group_b'), 'name', 'B', 'columns', jsonb_build_array('b', 'x')),
      jsonb_build_object('id', (SELECT v FROM fx WHERE k = 'group_a'), 'name', 'A', 'columns', jsonb_build_array('a'))),
    'delete', '[]'::jsonb)));
  IF (pg_temp.col('x')).group_id IS DISTINCT FROM (SELECT v FROM fx WHERE k = 'group_b') THEN
    RAISE EXCEPTION '#7: x is in group %, expected B', (pg_temp.col('x')).group_id;
  END IF;
  IF (pg_temp.col('a')).group_id IS DISTINCT FROM (SELECT v FROM fx WHERE k = 'group_a') THEN
    RAISE EXCEPTION '#7: a left group A';
  END IF;
  -- B's members are contiguous after compaction.
  IF abs((pg_temp.col('x')).sort_order - (pg_temp.col('b')).sort_order) <> 1 THEN
    RAISE EXCEPTION '#7: group B is torn (b at %, x at %)', (pg_temp.col('b')).sort_order, (pg_temp.col('x')).sort_order;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- #19: moving attempt t2 from topic TA to topic TB with TB listed first ends with t2 in TB as
-- attempt 2; TA keeps t1.
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM pg_temp.apply(jsonb_build_object('topics', jsonb_build_object(
    'desired', jsonb_build_array(
      jsonb_build_object('id', (SELECT v FROM fx WHERE k = 'topic_b'), 'name', 'TB', 'standing_column', NULL, 'standing_rule', NULL,
        'attempts', jsonb_build_array(jsonb_build_object('column', 't3', 'attempt_number', 1),
                                      jsonb_build_object('column', 't2', 'attempt_number', 2))),
      jsonb_build_object('id', (SELECT v FROM fx WHERE k = 'topic_a'), 'name', 'TA', 'standing_column', NULL, 'standing_rule', NULL,
        'attempts', jsonb_build_array(jsonb_build_object('column', 't1', 'attempt_number', 1)))),
    'delete', '[]'::jsonb)));
  IF (pg_temp.col('t2')).topic_id IS DISTINCT FROM (SELECT v FROM fx WHERE k = 'topic_b')
     OR (pg_temp.col('t2')).attempt_number IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION '#19: t2 is (topic %, attempt %), expected TB attempt 2',
      (pg_temp.col('t2')).topic_id, (pg_temp.col('t2')).attempt_number;
  END IF;
  IF (pg_temp.col('t1')).topic_id IS DISTINCT FROM (SELECT v FROM fx WHERE k = 'topic_a') THEN
    RAISE EXCEPTION '#19: t1 left topic TA';
  END IF;
END $$;

-- Swapping attempt numbers inside one topic does not trip UNIQUE (topic_id, attempt_number).
DO $$
BEGIN
  PERFORM pg_temp.apply(jsonb_build_object('topics', jsonb_build_object(
    'desired', jsonb_build_array(
      jsonb_build_object('id', (SELECT v FROM fx WHERE k = 'topic_b'), 'name', 'TB', 'standing_column', NULL, 'standing_rule', NULL,
        'attempts', jsonb_build_array(jsonb_build_object('column', 't3', 'attempt_number', 2),
                                      jsonb_build_object('column', 't2', 'attempt_number', 1))),
      jsonb_build_object('id', (SELECT v FROM fx WHERE k = 'topic_a'), 'name', 'TA', 'standing_column', NULL, 'standing_rule', NULL,
        'attempts', jsonb_build_array(jsonb_build_object('column', 't1', 'attempt_number', 1)))),
    'delete', '[]'::jsonb)));
  IF (pg_temp.col('t3')).attempt_number IS DISTINCT FROM 2 OR (pg_temp.col('t2')).attempt_number IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'attempt swap did not apply';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- #18: clearing instructor_only on an unreleased column leaves it unreleased; a genuine release
-- (both flags in one plan) releases it.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_result jsonb;
BEGIN
  v_result := pg_temp.apply(jsonb_build_object('columns_update', jsonb_build_array(
    jsonb_build_object('id', (pg_temp.col('io')).id, 'slug', 'io', 'set', '{}'::jsonb,
                       'visibility', jsonb_build_object('released', false, 'instructor_only', false)),
    jsonb_build_object('id', (pg_temp.col('io2')).id, 'slug', 'io2', 'set', '{}'::jsonb,
                       'visibility', jsonb_build_object('released', true, 'instructor_only', false)))));
  IF (pg_temp.col('io')).instructor_only OR (pg_temp.col('io')).released THEN
    RAISE EXCEPTION '#18: io is (instructor_only %, released %), expected (false, false)',
      (pg_temp.col('io')).instructor_only, (pg_temp.col('io')).released;
  END IF;
  IF (pg_temp.col('io2')).instructor_only OR NOT (pg_temp.col('io2')).released THEN
    RAISE EXCEPTION '#18: io2 was not released';
  END IF;
  IF (v_result->>'columns_released')::integer <> 1 THEN
    RAISE EXCEPTION '#18: expected exactly one release, got %', v_result->>'columns_released';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- A stale fingerprint aborts with PT409 before any write.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_stale text := pg_temp.fp();
  v_state text;
BEGIN
  UPDATE public.gradebook_columns SET description = 'edited after the plan' WHERE id = (pg_temp.col('b')).id;
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(
      (SELECT v FROM fx WHERE k = 'class'),
      jsonb_build_object('gradebook_id', (SELECT v FROM fx WHERE k = 'gb'),
        'columns_update', jsonb_build_array(jsonb_build_object('id', (pg_temp.col('a')).id, 'slug', 'a',
                                                               'set', jsonb_build_object('name', 'Renamed'))),
        'columns_delete', jsonb_build_array((pg_temp.col('z')).id)),
      v_stale, false);
    RAISE EXCEPTION 'stale fingerprint was accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    GET STACKED DIAGNOSTICS v_state = MESSAGE_TEXT;
  END;
  IF (pg_temp.col('a')).name <> 'A' OR (pg_temp.col('z')).id IS NULL THEN
    RAISE EXCEPTION 'stale-fingerprint apply wrote something';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- A failure late in the plan rolls back everything before it.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_ok boolean := false;
BEGIN
  BEGIN
    PERFORM pg_temp.apply(jsonb_build_object(
      'columns_delete', jsonb_build_array((pg_temp.col('z')).id),
      'columns_create', jsonb_build_array(jsonb_build_object('slug', 'new-col', 'name', 'New', 'max_score', 5)),
      'columns_update', jsonb_build_array(jsonb_build_object('id', (pg_temp.col('a')).id, 'slug', 'a',
                                                             'set', jsonb_build_object('name', 'Renamed'))),
      'groups', jsonb_build_object('desired', jsonb_build_array(
        jsonb_build_object('name', 'Broken', 'columns', jsonb_build_array('no-such-column'))), 'delete', '[]'::jsonb)));
  EXCEPTION WHEN invalid_parameter_value THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'plan with an unknown group member was accepted';
  END IF;
  IF (pg_temp.col('z')).id IS NULL OR (pg_temp.col('new-col')).id IS NOT NULL OR (pg_temp.col('a')).name <> 'A'
     OR EXISTS (SELECT 1 FROM public.gradebook_column_groups WHERE name = 'Broken') THEN
    RAISE EXCEPTION 'failed apply left partial writes';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Dry run: returns the summary and writes nothing.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_before text := pg_temp.fp();
  v_result jsonb;
BEGIN
  v_result := pg_temp.apply(jsonb_build_object(
    'columns_delete', jsonb_build_array((pg_temp.col('z')).id),
    'columns_create', jsonb_build_array(jsonb_build_object('slug', 'dry', 'name', 'Dry', 'max_score', 5))), true);
  IF (v_result->>'dry_run')::boolean IS NOT TRUE OR (v_result->>'columns_deleted')::integer <> 1
     OR jsonb_array_length(v_result->'columns_created') <> 1 THEN
    RAISE EXCEPTION 'dry run summary is wrong: %', v_result;
  END IF;
  IF pg_temp.fp() <> v_before OR (pg_temp.col('dry')).id IS NOT NULL OR (pg_temp.col('z')).id IS NULL THEN
    RAISE EXCEPTION 'dry run wrote something';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Prune + create (a new column depending on another new column) + reorder + final grade column,
-- in one call.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_result jsonb;
  v_order text[];
BEGIN
  v_result := pg_temp.apply(jsonb_build_object(
    'columns_delete', jsonb_build_array((pg_temp.col('z')).id),
    'columns_create', jsonb_build_array(
      jsonb_build_object('slug', 'bonus', 'name', 'Bonus', 'max_score', 5),
      jsonb_build_object('slug', 'total', 'name', 'Total', 'max_score', 100,
        'score_expression', 'gradebook_columns("a") + gradebook_columns("bonus")',
        'dependencies', jsonb_build_object('gradebook_columns', jsonb_build_array('a', 'bonus')))),
    'column_order', jsonb_build_array('total', 'bonus', 'a', 'b', 'x', 't1', 't2', 't3', 'io', 'io2'),
    'gradebook', jsonb_build_object('final_grade_column', 'total', 'expression_prefix', 'scale = 1')));
  IF (pg_temp.col('z')).id IS NOT NULL THEN
    RAISE EXCEPTION 'prune did not delete z';
  END IF;
  IF (pg_temp.col('total')).dependencies IS DISTINCT FROM jsonb_build_object('gradebook_columns',
       (SELECT jsonb_agg(id ORDER BY id) FROM public.gradebook_columns
        WHERE gradebook_id = (SELECT v FROM fx WHERE k = 'gb') AND slug IN ('a', 'bonus'))) THEN
    RAISE EXCEPTION 'total dependencies are %', (pg_temp.col('total')).dependencies;
  END IF;
  SELECT array_agg(slug ORDER BY sort_order) INTO v_order
  FROM public.gradebook_columns WHERE gradebook_id = (SELECT v FROM fx WHERE k = 'gb');
  -- Group A is {a}; group B is {b, x}: listing b, x after a keeps both contiguous.
  IF v_order <> ARRAY['total', 'bonus', 'a', 'b', 'x', 't1', 't2', 't3', 'io', 'io2'] THEN
    RAISE EXCEPTION 'order is %', v_order;
  END IF;
  IF (SELECT final_grade_column FROM public.gradebooks WHERE id = (SELECT v FROM fx WHERE k = 'gb'))
     IS DISTINCT FROM (pg_temp.col('total')).id THEN
    RAISE EXCEPTION 'final_grade_column does not point at the new column';
  END IF;
  IF (SELECT expression_prefix FROM public.gradebooks WHERE id = (SELECT v FROM fx WHERE k = 'gb')) <> 'scale = 1' THEN
    RAISE EXCEPTION 'expression_prefix was not set';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- A no-op plan writes nothing (no new row version, so no update triggers or recalculation).
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_before tid := (SELECT ctid FROM public.gradebook_columns WHERE id = (pg_temp.col('a')).id);
  v_result jsonb;
BEGIN
  v_result := pg_temp.apply(jsonb_build_object(
    'columns_update', jsonb_build_array(jsonb_build_object('id', (pg_temp.col('a')).id, 'slug', 'a',
      'set', jsonb_build_object('name', 'A', 'max_score', 10),
      'visibility', jsonb_build_object('released', (pg_temp.col('a')).released, 'instructor_only', false)))));
  IF (v_result->>'columns_updated')::integer <> 0
     OR (SELECT ctid FROM public.gradebook_columns WHERE id = (pg_temp.col('a')).id) <> v_before THEN
    RAISE EXCEPTION 'no-op plan wrote rows: %', v_result;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Codex review follow-ups (need a student, so cells exist).
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_class bigint := (SELECT v FROM fx WHERE k = 'class');
  v_uid uuid := gen_random_uuid();
  v_priv uuid := gen_random_uuid();
  v_pub uuid := gen_random_uuid();
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_uid, 'schema-apply-' || v_uid || '@example.test');
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES (v_priv, v_class, true, 'Student private'), (v_pub, v_class, false, 'Student public');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
  VALUES (v_uid, v_class, 'student', v_priv, v_pub);
  CREATE TEMP TABLE fx_student ON COMMIT DROP AS SELECT v_priv AS student_id;
END $$;

-- A column created released has released cells (insert does not propagate released).
DO $$
DECLARE
  v_unreleased integer;
BEGIN
  PERFORM pg_temp.apply(jsonb_build_object('columns_create', jsonb_build_array(jsonb_build_object(
    'slug', 'rel', 'name', 'Released', 'max_score', 10, 'released', true))));
  IF NOT (pg_temp.col('rel')).released THEN
    RAISE EXCEPTION 'rel column is not released';
  END IF;
  SELECT count(*) INTO v_unreleased FROM public.gradebook_column_students
  WHERE gradebook_column_id = (pg_temp.col('rel')).id AND NOT released;
  IF v_unreleased <> 0 OR NOT EXISTS (
    SELECT 1 FROM public.gradebook_column_students WHERE gradebook_column_id = (pg_temp.col('rel')).id) THEN
    RAISE EXCEPTION 'rel cells not released (% unreleased)', v_unreleased;
  END IF;
END $$;

-- Pruning every old member of a group the schema keeps, while giving it a new member, keeps the
-- group (the empty-group trigger deletes it mid-apply; the RPC recreates it under the same name).
DO $$
DECLARE
  v_result jsonb;
  v_group bigint;
BEGIN
  SELECT group_id INTO v_group FROM public.gradebook_columns
  WHERE gradebook_id = (SELECT v FROM fx WHERE k = 'gb') AND slug = 'b';
  v_result := pg_temp.apply(jsonb_build_object(
    'columns_delete', (SELECT jsonb_agg(id) FROM public.gradebook_columns
                       WHERE gradebook_id = (SELECT v FROM fx WHERE k = 'gb') AND group_id = v_group),
    'columns_create', jsonb_build_array(jsonb_build_object('slug', 'nb', 'name', 'NB', 'max_score', 10)),
    'groups', jsonb_build_object(
      'desired', jsonb_build_array(jsonb_build_object('id', v_group,
        'name', (SELECT name FROM public.gradebook_column_groups WHERE id = v_group),
        'columns', jsonb_build_array('nb'))),
      'delete', '[]'::jsonb)));
  IF (pg_temp.col('nb')).group_id IS NULL
     OR (SELECT name FROM public.gradebook_column_groups WHERE id = (pg_temp.col('nb')).group_id) <> 'B' THEN
    RAISE EXCEPTION 'nb is not in a recreated group B: %', v_result;
  END IF;
END $$;

-- Changing the expression prefix enqueues recalculation for every student row.
DO $$
DECLARE
  v_student uuid := (SELECT student_id FROM fx_student);
  v_dirty integer;
BEGIN
  DELETE FROM public.gradebook_row_recalc_state WHERE student_id = v_student;
  UPDATE public.gradebooks SET expression_prefix = 'scale = 2' WHERE id = (SELECT v FROM fx WHERE k = 'gb');
  SELECT count(*) INTO v_dirty FROM public.gradebook_row_recalc_state
  WHERE student_id = v_student AND (dirty OR is_recalculating);
  IF v_dirty <> 2 THEN
    RAISE EXCEPTION 'prefix change dirtied % student rows, expected 2', v_dirty;
  END IF;
  DELETE FROM public.gradebook_row_recalc_state WHERE student_id = v_student;
  UPDATE public.gradebooks SET name = name WHERE id = (SELECT v FROM fx WHERE k = 'gb');
  IF EXISTS (SELECT 1 FROM public.gradebook_row_recalc_state WHERE student_id = v_student) THEN
    RAISE EXCEPTION 'an update that keeps the prefix enqueued recalculation';
  END IF;
END $$;

-- `columns delete` runs as a columns_delete-only plan. If final_grade_column moves onto the column
-- after the CLI read its fingerprint, the delete is refused and the cells survive; with a fresh
-- fingerprint, the cells and the column go together.
DO $$
DECLARE
  v_fp text;
  v_col bigint := (pg_temp.col('rel')).id;
  v_cells integer;
  v_plan jsonb;
  v_failed boolean := false;
BEGIN
  SELECT count(*) INTO v_cells FROM public.gradebook_column_students WHERE gradebook_column_id = v_col;
  IF v_cells = 0 THEN RAISE EXCEPTION 'fixture: rel has no cells'; END IF;
  v_fp := pg_temp.fp();
  UPDATE public.gradebooks SET final_grade_column = v_col WHERE id = (SELECT v FROM fx WHERE k = 'gb');
  v_plan := jsonb_build_object('gradebook_id', (SELECT v FROM fx WHERE k = 'gb'), 'gradebook', null,
    'columns_delete', jsonb_build_array(v_col), 'columns_create', '[]'::jsonb, 'columns_update', '[]'::jsonb,
    'groups', null, 'topics', null, 'column_order', null);
  BEGIN
    PERFORM public.cli_gradebook_schema_apply((SELECT v FROM fx WHERE k = 'class'), v_plan, v_fp, false);
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'stale delete was not refused'; END IF;
  IF (SELECT count(*) FROM public.gradebook_column_students WHERE gradebook_column_id = v_col) <> v_cells THEN
    RAISE EXCEPTION 'stale delete removed cells';
  END IF;
  UPDATE public.gradebooks SET final_grade_column = NULL WHERE id = (SELECT v FROM fx WHERE k = 'gb');
  PERFORM public.cli_gradebook_schema_apply((SELECT v FROM fx WHERE k = 'class'), v_plan, pg_temp.fp(), false);
  IF EXISTS (SELECT 1 FROM public.gradebook_columns WHERE id = v_col)
     OR EXISTS (SELECT 1 FROM public.gradebook_column_students WHERE gradebook_column_id = v_col) THEN
    RAISE EXCEPTION 'fresh delete left the column or its cells';
  END IF;
END $$;

-- An edit A -> B -> A committed by other transactions between the CLI's fingerprint read and the
-- apply still changes the fingerprint (row xmin), so a plan computed from B is refused. Each
-- BEGIN ... EXCEPTION block is a subtransaction with its own xid, standing in for another session.
DO $$
DECLARE
  v_fp text;
  v_col bigint;
  v_failed boolean := false;
BEGIN
  INSERT INTO public.gradebook_columns (class_id, gradebook_id, slug, name, max_score)
  VALUES ((SELECT v FROM fx WHERE k = 'class'), (SELECT v FROM fx WHERE k = 'gb'), 'aba', 'Original', 10)
  RETURNING id INTO v_col;
  v_fp := pg_temp.fp();
  BEGIN
    UPDATE public.gradebook_columns SET name = 'Target' WHERE id = v_col;
  EXCEPTION WHEN OTHERS THEN RAISE;
  END;
  BEGIN
    UPDATE public.gradebook_columns SET name = 'Original' WHERE id = v_col;
  EXCEPTION WHEN OTHERS THEN RAISE;
  END;
  IF pg_temp.fp() = v_fp THEN
    RAISE EXCEPTION 'an A -> B -> A edit left the fingerprint unchanged';
  END IF;
  BEGIN
    PERFORM public.cli_gradebook_schema_apply((SELECT v FROM fx WHERE k = 'class'),
      jsonb_build_object('gradebook_id', (SELECT v FROM fx WHERE k = 'gb'),
                         'gradebook', jsonb_build_object('description', 'aba')),
      v_fp, false);
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'a plan from before an A -> B -> A edit was accepted'; END IF;
END $$;

-- Columns the apply inserts do not fire the gradebook-column-inserted hook (it would rewrite other
-- columns' dependencies without the expression prefix); other inserts still do.
DO $$
DECLARE
  v_before bigint;
  v_after bigint;
BEGIN
  SELECT count(*) INTO v_before FROM net.http_request_queue WHERE url LIKE '%/gradebook-column-inserted';
  PERFORM pg_temp.apply(jsonb_build_object('columns_create', jsonb_build_array(
    jsonb_build_object('slug', 'hook-1', 'name', 'Hook 1', 'max_score', 10),
    jsonb_build_object('slug', 'hook-2', 'name', 'Hook 2', 'max_score', 10,
                       'score_expression', 'gradebook_columns("hook-1")',
                       'dependencies', jsonb_build_object('gradebook_columns', jsonb_build_array('hook-1'))))));
  SELECT count(*) INTO v_after FROM net.http_request_queue WHERE url LIKE '%/gradebook-column-inserted';
  IF v_after <> v_before THEN
    RAISE EXCEPTION 'schema apply fired the column-inserted hook % time(s)', v_after - v_before;
  END IF;
  IF (pg_temp.col('hook-2')).dependencies IS DISTINCT FROM
     jsonb_build_object('gradebook_columns', jsonb_build_array((pg_temp.col('hook-1')).id)) THEN
    RAISE EXCEPTION 'hook-2 dependencies: %', (pg_temp.col('hook-2')).dependencies;
  END IF;
  -- The opt-out ends with the apply.
  INSERT INTO public.gradebook_columns (class_id, gradebook_id, slug, name, max_score)
  VALUES ((SELECT v FROM fx WHERE k = 'class'), (SELECT v FROM fx WHERE k = 'gb'), 'hook-direct', 'Direct', 10);
  SELECT count(*) INTO v_after FROM net.http_request_queue WHERE url LIKE '%/gradebook-column-inserted';
  IF v_after <> v_before + 1 THEN
    RAISE EXCEPTION 'a direct insert after the apply did not fire the hook (% new)', v_after - v_before;
  END IF;
END $$;

-- A dependency-only change (expression unchanged) enqueues recalculation for the column's rows,
-- which the skipped hook used to do; the score_expression trigger does not cover it.
DO $$
DECLARE
  v_student uuid := (SELECT student_id FROM fx_student);
  v_result jsonb;
  v_dirty integer;
BEGIN
  DELETE FROM public.gradebook_row_recalc_state WHERE student_id = v_student;
  v_result := pg_temp.apply(jsonb_build_object('columns_update', jsonb_build_array(jsonb_build_object(
    'id', (pg_temp.col('hook-2')).id, 'slug', 'hook-2',
    'dependencies', jsonb_build_object('gradebook_columns', jsonb_build_array('hook-1', 'hook-direct'))))));
  IF (v_result->>'columns_dependencies_refreshed')::integer <> 1 THEN
    RAISE EXCEPTION 'expected one dependency refresh: %', v_result;
  END IF;
  SELECT count(*) INTO v_dirty FROM public.gradebook_row_recalc_state
  WHERE student_id = v_student AND (dirty OR is_recalculating);
  IF v_dirty <> 2 THEN
    RAISE EXCEPTION 'dependency refresh dirtied % student rows, expected 2', v_dirty;
  END IF;
END $$;

-- auto_group: groups an ungrouped gradebook inside the apply; a failing apply leaves no groups; a
-- plan that lists groups, or a gradebook that already has groups, is not auto-grouped.
DO $$
DECLARE
  v_class bigint;
  v_gb bigint;
  v_fp text;
  v_result jsonb;
  v_failed boolean := false;
  s text;
  i integer := 0;
BEGIN
  INSERT INTO public.classes (name, slug) VALUES ('Auto-group fixture', 'auto-group-fixture-' || md5(random()::text))
  RETURNING id INTO v_class;
  SELECT id INTO v_gb FROM public.gradebooks WHERE class_id = v_class;
  FOREACH s IN ARRAY ARRAY['hw-1', 'hw-2', 'hw-3', 'lab-1', 'lab-2', 'lab-3'] LOOP
    INSERT INTO public.gradebook_columns (class_id, gradebook_id, slug, name, max_score, sort_order)
    VALUES (v_class, v_gb, s, 'Column ' || s, 10, i);
    i := i + 1;
  END LOOP;

  -- Fails after auto-grouping has run (an unknown final_grade_column is checked in the settings
  -- step, which follows it): the groups it created roll back with the apply.
  v_fp := public.cli_gradebook_schema_fingerprint(v_class, v_gb);
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(v_class,
      jsonb_build_object('gradebook_id', v_gb, 'auto_group', true,
        'gradebook', jsonb_build_object('final_grade_column', 'no-such-column')), v_fp, false);
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'auto_group: the failing plan succeeded'; END IF;
  IF EXISTS (SELECT 1 FROM public.gradebook_column_groups WHERE gradebook_id = v_gb) THEN
    RAISE EXCEPTION 'auto_group: a failed apply left groups behind';
  END IF;

  -- Explicit groups win.
  v_result := public.cli_gradebook_schema_apply(v_class,
    jsonb_build_object('gradebook_id', v_gb, 'auto_group', true,
      'groups', jsonb_build_object('desired', '[]'::jsonb, 'delete', '[]'::jsonb)),
    public.cli_gradebook_schema_fingerprint(v_class, v_gb), true);
  IF (v_result->>'groups_auto_created')::integer <> 0 THEN
    RAISE EXCEPTION 'auto_group ran although the plan lists groups: %', v_result;
  END IF;

  v_result := public.cli_gradebook_schema_apply(v_class,
    jsonb_build_object('gradebook_id', v_gb, 'auto_group', true),
    public.cli_gradebook_schema_fingerprint(v_class, v_gb), false);
  IF (v_result->>'groups_auto_created')::integer = 0
     OR (v_result->>'groups_auto_created')::integer
        <> (SELECT count(*) FROM public.gradebook_column_groups WHERE gradebook_id = v_gb)
     OR NOT EXISTS (SELECT 1 FROM public.gradebook_columns WHERE gradebook_id = v_gb AND group_id IS NOT NULL) THEN
    RAISE EXCEPTION 'auto_group did not group the gradebook: %', v_result;
  END IF;

  -- Already grouped: a second request is a no-op.
  v_result := public.cli_gradebook_schema_apply(v_class,
    jsonb_build_object('gradebook_id', v_gb, 'auto_group', true),
    public.cli_gradebook_schema_fingerprint(v_class, v_gb), false);
  IF (v_result->>'groups_auto_created')::integer <> 0 THEN
    RAISE EXCEPTION 'auto_group regrouped an already grouped gradebook: %', v_result;
  END IF;
END $$;

-- auto_group runs after creates: on an empty gradebook, a plan that creates columns and turns
-- groups on groups the new columns, and writes the flag in the same transaction.
DO $$
DECLARE
  v_class bigint;
  v_gb bigint;
  v_result jsonb;
  v_failed boolean := false;
  v_fp text;
BEGIN
  INSERT INTO public.classes (name, slug) VALUES ('Auto-group create fixture', 'auto-group-create-' || md5(random()::text))
  RETURNING id INTO v_class;
  SELECT id INTO v_gb FROM public.gradebooks WHERE class_id = v_class;
  UPDATE public.classes SET features = '[{"name":"gradebook-column-groups","enabled":false}]'::jsonb WHERE id = v_class;

  -- A plan that fails in the last step (an unknown set_features key, checked after creates and
  -- auto-grouping) leaves no columns, no groups and no flag change.
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(v_class,
      jsonb_build_object('gradebook_id', v_gb, 'auto_group', true,
        'expected_features', jsonb_build_object('gradebook-column-groups', false),
        'set_features', jsonb_build_object('gradebook-column-groups', true),
        'columns_create', jsonb_build_array(
          jsonb_build_object('slug', 'hw-1', 'name', 'HW 1', 'max_score', 10),
          jsonb_build_object('slug', 'hw-2', 'name', 'HW 2', 'max_score', 10))) ||
        jsonb_build_object('set_features', jsonb_build_object('gradebook-column-groups', true, 'bogus-feature', true)),
      public.cli_gradebook_schema_fingerprint(v_class, v_gb), false);
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'auto_group create: the failing plan succeeded'; END IF;
  IF EXISTS (SELECT 1 FROM public.gradebook_columns WHERE gradebook_id = v_gb)
     OR EXISTS (SELECT 1 FROM public.gradebook_column_groups WHERE gradebook_id = v_gb) THEN
    RAISE EXCEPTION 'a failed apply left its created columns or auto-created groups behind';
  END IF;
  IF (SELECT features FROM public.classes WHERE id = v_class) <> '[{"name":"gradebook-column-groups","enabled":false}]'::jsonb THEN
    RAISE EXCEPTION 'a failed apply wrote the feature flag';
  END IF;

  v_result := public.cli_gradebook_schema_apply(v_class,
    jsonb_build_object('gradebook_id', v_gb, 'auto_group', true,
      'expected_features', jsonb_build_object('gradebook-column-groups', false),
      'set_features', jsonb_build_object('gradebook-column-groups', true, 'gradebook-topics', true),
      'columns_create', jsonb_build_array(
        jsonb_build_object('slug', 'hw-1', 'name', 'HW 1', 'max_score', 10),
        jsonb_build_object('slug', 'hw-2', 'name', 'HW 2', 'max_score', 10))),
    public.cli_gradebook_schema_fingerprint(v_class, v_gb), false);
  IF (v_result->>'groups_auto_created')::integer = 0
     OR EXISTS (SELECT 1 FROM public.gradebook_columns WHERE gradebook_id = v_gb AND group_id IS NULL) THEN
    RAISE EXCEPTION 'auto_group did not group the columns this apply created: %', v_result;
  END IF;
  IF (SELECT features FROM public.classes WHERE id = v_class)
     <> '[{"name":"gradebook-column-groups","enabled":true},{"name":"gradebook-topics","enabled":true}]'::jsonb THEN
    RAISE EXCEPTION 'set_features did not replace/append the flags: %', (SELECT features FROM public.classes WHERE id = v_class);
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(v_class,
      jsonb_build_object('gradebook_id', v_gb, 'set_features', jsonb_build_object('gradebook-what-if', true)),
      public.cli_gradebook_schema_fingerprint(v_class, v_gb), false);
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'set_features accepted a non-gradebook flag'; END IF;

  -- A feature-only plan is fingerprint-guarded too: a column edit after planning refuses it,
  -- and the flag stays as it was.
  v_fp := public.cli_gradebook_schema_fingerprint(v_class, v_gb);
  UPDATE public.gradebook_columns SET name = 'HW 1 (edited)' WHERE gradebook_id = v_gb AND slug = 'hw-1';
  v_failed := false;
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(v_class,
      jsonb_build_object('gradebook_id', v_gb,
        'expected_features', jsonb_build_object('gradebook-topics', true),
        'set_features', jsonb_build_object('gradebook-topics', false)),
      v_fp, false);
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'a feature-only plan ignored a stale fingerprint'; END IF;

  -- The empty dry-run plan the handler uses to confirm a no-work result: it refuses a stale
  -- fingerprint and a stale flag value, and writes nothing.
  v_failed := false;
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(v_class,
      jsonb_build_object('gradebook_id', v_gb, 'expected_features', jsonb_build_object('gradebook-topics', true)),
      v_fp, true);
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'the confirm check ignored a stale fingerprint'; END IF;
  v_failed := false;
  BEGIN
    PERFORM public.cli_gradebook_schema_apply(v_class,
      jsonb_build_object('gradebook_id', v_gb, 'expected_features', jsonb_build_object('gradebook-topics', false)),
      public.cli_gradebook_schema_fingerprint(v_class, v_gb), true);
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'the confirm check ignored a stale flag value'; END IF;
  v_result := public.cli_gradebook_schema_apply(v_class,
    jsonb_build_object('gradebook_id', v_gb, 'expected_features', jsonb_build_object('gradebook-topics', true)),
    public.cli_gradebook_schema_fingerprint(v_class, v_gb), true);
  IF (v_result->>'dry_run')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'the confirm check on a current plan did not return a dry-run summary: %', v_result;
  END IF;
  IF (SELECT f->>'enabled' FROM public.classes c, jsonb_array_elements(c.features) f
      WHERE c.id = v_class AND f->>'name' = 'gradebook-topics') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'a refused feature-only plan wrote the flag';
  END IF;
END $$;

-- The plan carries the feature flag values it was computed from; a mismatch is PT409.
DO $$
DECLARE
  v_failed boolean := false;
BEGIN
  BEGIN
    PERFORM pg_temp.apply(jsonb_build_object(
      'gradebook', jsonb_build_object('description', 'flag race'),
      'expected_features', jsonb_build_object('gradebook-topics', false)));
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'stale expected_features was not refused'; END IF;
  IF (SELECT description FROM public.gradebooks WHERE id = (SELECT v FROM fx WHERE k = 'gb')) = 'flag race' THEN
    RAISE EXCEPTION 'stale expected_features wrote the description';
  END IF;
  PERFORM pg_temp.apply(jsonb_build_object(
    'gradebook', jsonb_build_object('description', 'flag ok'),
    'expected_features', jsonb_build_object('gradebook-topics', true, 'gradebook-column-groups', true)));
  IF (SELECT description FROM public.gradebooks WHERE id = (SELECT v FROM fx WHERE k = 'gb')) IS DISTINCT FROM 'flag ok' THEN
    RAISE EXCEPTION 'matching expected_features did not apply';
  END IF;
END $$;

-- Releasing a calculated instructor_only column via schema apply mirrors
-- release_instructor_only_gradebook_column (#1500): scrubs stale calculated fields on student
-- rows without copying staff-computed score, carries over score_override/is_droppable/is_excused,
-- and flips released = true, instructor_only = false.
DO $$
DECLARE
  v_col_id bigint;
  v_pub public.gradebook_column_students;
BEGIN
  PERFORM pg_temp.apply(jsonb_build_object('columns_create', jsonb_build_array(jsonb_build_object(
    'slug', 'io-calc', 'name', 'IO Calc', 'max_score', 10,
    'score_expression', 'gradebook_columns("a")',
    'dependencies', jsonb_build_object('gradebook_columns', jsonb_build_array('a')),
    'instructor_only', true, 'released', false))));
  v_col_id := (pg_temp.col('io-calc')).id;

  UPDATE public.gradebook_column_students
  SET score = 9, score_override = 7.5, is_droppable = true, is_excused = true, is_missing = false
  WHERE gradebook_column_id = v_col_id AND is_private = true;

  UPDATE public.gradebook_column_students
  SET score = 99, incomplete_values = '{"stale":true}'::jsonb, is_missing = true, released = true
  WHERE gradebook_column_id = v_col_id AND is_private = false;

  PERFORM pg_temp.apply(jsonb_build_object('columns_update', jsonb_build_array(jsonb_build_object(
    'id', v_col_id, 'slug', 'io-calc', 'set', '{}'::jsonb,
    'visibility', jsonb_build_object('released', true, 'instructor_only', false)))));

  IF (pg_temp.col('io-calc')).instructor_only OR NOT (pg_temp.col('io-calc')).released THEN
    RAISE EXCEPTION 'io-calc was not released cleanly';
  END IF;

  SELECT * INTO v_pub FROM public.gradebook_column_students
  WHERE gradebook_column_id = v_col_id AND is_private = false
  LIMIT 1;
  IF v_pub.id IS NULL THEN
    RAISE EXCEPTION 'io-calc has no public cell';
  END IF;
  IF v_pub.score IS NOT NULL OR v_pub.incomplete_values IS NOT NULL
     OR v_pub.is_missing IS DISTINCT FROM false OR v_pub.released IS DISTINCT FROM false
     OR v_pub.score_override IS DISTINCT FROM 7.5
     OR v_pub.is_droppable IS DISTINCT FROM true
     OR v_pub.is_excused IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'io-calc public cell mismatch after release: score=%, incomplete=%, missing=%, released=%, override=%, droppable=%, excused=%',
      v_pub.score, v_pub.incomplete_values, v_pub.is_missing, v_pub.released,
      v_pub.score_override, v_pub.is_droppable, v_pub.is_excused;
  END IF;
END $$;

-- cli_gradebook_schema_apply refuses any create or update that would leave released=true AND
-- instructor_only=true (in either direction).
DO $$
DECLARE
  v_io_id bigint;
  v_rel_id bigint;
  v_failed boolean;
BEGIN
  -- 1) columns_create with both released=true and instructor_only=true is refused.
  v_failed := false;
  BEGIN
    PERFORM pg_temp.apply(jsonb_build_object('columns_create', jsonb_build_array(jsonb_build_object(
      'slug', 'bad-both', 'name', 'Bad Both', 'max_score', 10,
      'released', true, 'instructor_only', true))));
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed OR (pg_temp.col('bad-both')).id IS NOT NULL THEN
    RAISE EXCEPTION 'columns_create accepted released=true AND instructor_only=true';
  END IF;

  -- Setup an instructor-only column and a released column to test both update directions.
  PERFORM pg_temp.apply(jsonb_build_object('columns_create', jsonb_build_array(
    jsonb_build_object('slug', 'io-only', 'name', 'IO Only', 'max_score', 10, 'instructor_only', true, 'released', false),
    jsonb_build_object('slug', 'rel-only', 'name', 'Rel Only', 'max_score', 10, 'instructor_only', false, 'released', true)
  )));
  v_io_id := (pg_temp.col('io-only')).id;
  v_rel_id := (pg_temp.col('rel-only')).id;

  -- 2) Setting released=true on an instructor_only column without clearing instructor_only is refused.
  v_failed := false;
  BEGIN
    PERFORM pg_temp.apply(jsonb_build_object('columns_update', jsonb_build_array(jsonb_build_object(
      'id', v_io_id, 'slug', 'io-only', 'set', '{}'::jsonb,
      'visibility', jsonb_build_object('released', true)))));
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed OR (pg_temp.col('io-only')).released OR NOT (pg_temp.col('io-only')).instructor_only THEN
    RAISE EXCEPTION 'columns_update allowed released=true while instructor_only=true';
  END IF;

  -- 3) Setting instructor_only=true on an already-released column without clearing released is refused.
  v_failed := false;
  BEGIN
    PERFORM pg_temp.apply(jsonb_build_object('columns_update', jsonb_build_array(jsonb_build_object(
      'id', v_rel_id, 'slug', 'rel-only', 'set', '{}'::jsonb,
      'visibility', jsonb_build_object('instructor_only', true)))));
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed OR NOT (pg_temp.col('rel-only')).released OR (pg_temp.col('rel-only')).instructor_only THEN
    RAISE EXCEPTION 'columns_update allowed instructor_only=true while released=true';
  END IF;
END $$;

ROLLBACK;
\echo 'cli-gradebook-schema-apply.sql: all checks passed'
