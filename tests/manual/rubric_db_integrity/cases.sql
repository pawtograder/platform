-- Cases for 20261229120200 (#1402, #1403). Each check prints `PASS <label>` (NOTICE) or
-- `FAIL <label>` (WARNING); run.sh counts them. ON_ERROR_STOP is off so a baseline run against the
-- old function reports every case it gets wrong instead of stopping at the first.
\set ON_ERROR_STOP off

CREATE OR REPLACE FUNCTION pg_temp.ok(p_cond boolean, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_cond IS TRUE THEN
    RAISE NOTICE 'PASS %', p_label;
  ELSE
    RAISE WARNING 'FAIL %', p_label;
  END IF;
END $$;

-- ============================================================================================
\echo '=== #1402 index: legacy duplicates left out, keeper chosen by link then age ==='
-- ============================================================================================
DO $$
DECLARE v_def text;
BEGIN
  v_def := pg_get_indexdef('public.rubrics_assignment_id_review_round_key'::regclass);
  RAISE NOTICE 'index: %', v_def;
  PERFORM pg_temp.ok(v_def LIKE 'CREATE UNIQUE INDEX%(assignment_id, review_round)%', 'index is unique on (assignment_id, review_round)');
  PERFORM pg_temp.ok(v_def LIKE '%201%' AND v_def NOT LIKE '%202%', 'meta: linked newer rubric 202 kept, older unlinked 201 left out');
  PERFORM pg_temp.ok(v_def LIKE '%302%' AND v_def NOT LIKE '%301%', 'code-walk: oldest 301 kept, 302 left out');
  PERFORM pg_temp.ok(v_def NOT LIKE '%401%' AND v_def NOT LIKE '%701%', 'single rubrics stay inside the index');
END $$;

DO $$
BEGIN
  BEGIN
    INSERT INTO public.rubrics (name, assignment_id, class_id, review_round) VALUES ('third code walk', 3, 1, 'code-walk');
    PERFORM pg_temp.ok(false, 'direct insert of a 3rd code-walk rubric next to legacy duplicates is refused');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(true, 'direct insert of a 3rd code-walk rubric next to legacy duplicates is refused');
  END;
  BEGIN
    INSERT INTO public.rubrics (name, assignment_id, class_id, review_round) VALUES ('no round 3', 4, 1, NULL);
    PERFORM pg_temp.ok(true, 'rubrics with no review_round stay unconstrained');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(false, 'rubrics with no review_round stay unconstrained');
  END;
  -- Legacy rows stay editable.
  UPDATE public.rubrics SET name = 'renamed legacy' WHERE id = 302;
  PERFORM pg_temp.ok(true, 'a legacy duplicate can still be updated');
END $$;

-- ============================================================================================
\echo '=== #1402 create guard in update_rubric_full_with_report ==='
-- ============================================================================================
DO $$
DECLARE v_hint text; v_state text; v_id bigint;
BEGIN
  -- Assignment 7 has an UNLINKED meta rubric: #1333's link check let this create through.
  BEGIN
    PERFORM public.update_rubric_full_with_report(
      '{"class_id":1,"assignment_id":7,"review_round":"meta-grading-review","name":"second meta","parts":[]}'::jsonb);
    PERFORM pg_temp.ok(false, 'meta create next to an unlinked meta rubric is refused');
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM pg_temp.ok(v_hint = 'rubric_round_conflict', 'meta create next to an unlinked meta rubric is refused with hint rubric_round_conflict');
  END;
  PERFORM pg_temp.ok((SELECT count(*) FROM public.rubrics WHERE assignment_id = 7) = 1, 'assignment 7 still has one meta rubric');

  -- Code-walk: first create works, second is refused.
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":6,"review_round":"code-walk","name":"code walk","parts":[]}'::jsonb);
  BEGIN
    PERFORM public.update_rubric_full_with_report(
      '{"class_id":1,"assignment_id":6,"review_round":"code-walk","name":"code walk 2","parts":[]}'::jsonb);
    PERFORM pg_temp.ok(false, 'second code-walk create is refused');
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM pg_temp.ok(v_hint = 'rubric_round_conflict', 'second code-walk create is refused with hint rubric_round_conflict');
  END;

  -- A direct insert (CLI copy, scripts) hits the index.
  BEGIN
    INSERT INTO public.rubrics (name, assignment_id, class_id, review_round) VALUES ('dup', 6, 1, 'code-walk');
    PERFORM pg_temp.ok(false, 'direct duplicate code-walk insert is refused by the index');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(true, 'direct duplicate code-walk insert is refused by the index');
  END;

  -- Other rounds on the same assignment are fine.
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":6,"review_round":"self-review","name":"self","parts":[]}'::jsonb);
  PERFORM pg_temp.ok((SELECT count(*) FROM public.rubrics WHERE assignment_id = 6) = 2, 'a different round on the same assignment is created');
END $$;

-- ============================================================================================
\echo '=== #1402 ids resolved once: a foreign PART id equal to the id a new part gets ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_next bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":5,"review_round":"grading-review","name":"g5","parts":[]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 5 AND review_round = 'grading-review';
  PERFORM setval(pg_get_serial_sequence('public.rubric_parts', 'id'), 5000);
  v_next := 5001;  -- the id part A is about to be given; part B carries it from "another rubric"
  PERFORM public.update_rubric_full_with_report(jsonb_build_object(
    'id', v_rubric, 'class_id', 1, 'assignment_id', 5, 'review_round', 'grading-review', 'name', 'g5',
    'parts', jsonb_build_array(
      jsonb_build_object('name', 'A', 'ordinal', 0, 'criteria', jsonb_build_array(
        jsonb_build_object('name', 'cA', 'checks', jsonb_build_array(jsonb_build_object('name', 'kA', 'points', 1))))),
      jsonb_build_object('id', v_next, 'name', 'B', 'ordinal', 1, 'criteria', jsonb_build_array(
        jsonb_build_object('name', 'cB', 'checks', jsonb_build_array(jsonb_build_object('name', 'kB', 'points', 2)))))
    )));
  PERFORM pg_temp.ok((SELECT array_agg(name ORDER BY name) FROM public.rubric_parts WHERE rubric_id = v_rubric) = ARRAY['A', 'B'],
    'both parts exist (A and B), none overwritten');
  PERFORM pg_temp.ok((SELECT array_agg(p.name || '/' || c.name ORDER BY c.name)
                        FROM public.rubric_criteria c JOIN public.rubric_parts p ON p.id = c.rubric_part_id
                       WHERE c.rubric_id = v_rubric) = ARRAY['A/cA', 'B/cB'],
    'each criterion sits under its own part');
END $$;

-- ============================================================================================
\echo '=== #1402 ids resolved once: a foreign CHECK id equal to the id a new check gets ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_summary jsonb;
BEGIN
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 5 AND review_round = 'grading-review';
  PERFORM setval(pg_get_serial_sequence('public.rubric_checks', 'id'), 7000);
  v_summary := public.update_rubric_full_with_report(jsonb_build_object(
    'id', v_rubric, 'class_id', 1, 'assignment_id', 5, 'review_round', 'grading-review', 'name', 'g5',
    'parts', jsonb_build_array(
      jsonb_build_object('name', 'P', 'criteria', jsonb_build_array(
        jsonb_build_object('name', 'C', 'checks', jsonb_build_array(
          jsonb_build_object('name', 'k1', 'points', 1),
          jsonb_build_object('id', 7001, 'name', 'k2', 'points', 2),
          jsonb_build_object('id', -1, 'name', 'k3', 'points', 3),
          jsonb_build_object('id', -1, 'name', 'k4', 'points', 4))))))));
  RAISE NOTICE 'summary: %', v_summary->>'summary';
  PERFORM pg_temp.ok((SELECT array_agg(name || '=' || points ORDER BY name) FROM public.rubric_checks WHERE rubric_id = v_rubric)
                       = ARRAY['k1=1', 'k2=2', 'k3=3', 'k4=4'],
    'four checks, k2 not merged into the new k1, duplicate -1 placeholders not collapsed');
END $$;

-- ============================================================================================
\echo '=== #1402 an existing id repeated in the payload claims its row once ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_part bigint; v_crit bigint; v_check bigint; v_summary jsonb;
BEGIN
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 5 AND review_round = 'grading-review';
  SELECT id INTO v_part FROM public.rubric_parts WHERE rubric_id = v_rubric;
  SELECT id INTO v_crit FROM public.rubric_criteria WHERE rubric_id = v_rubric;
  SELECT id INTO v_check FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'k1';
  v_summary := public.update_rubric_full_with_report(jsonb_build_object(
    'id', v_rubric, 'class_id', 1, 'assignment_id', 5, 'review_round', 'grading-review', 'name', 'g5',
    'parts', jsonb_build_array(
      jsonb_build_object('id', v_part, 'name', 'P', 'criteria', jsonb_build_array(
        jsonb_build_object('id', v_crit, 'name', 'C', 'checks', jsonb_build_array(
          jsonb_build_object('id', v_check, 'name', 'k1', 'points', 1),
          jsonb_build_object('id', v_check, 'name', 'k1 copy', 'points', 1))))))));
  RAISE NOTICE 'summary: %', v_summary->>'summary';
  PERFORM pg_temp.ok((SELECT array_agg(name ORDER BY name) FROM public.rubric_checks WHERE rubric_id = v_rubric) = ARRAY['k1', 'k1 copy'],
    'the repeat is created as a new check and the original keeps its row');
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.rubric_checks WHERE id = v_check AND name = 'k1'), 'the original id still names k1');
  PERFORM pg_temp.ok(v_summary->>'summary' LIKE '%1 item(s) with unrecognized or repeated ids treated as new.%', 'summary reports the repeated id');

  -- A plain re-save keeps every id and inserts nothing.
  v_summary := public.update_rubric_full_with_report(jsonb_build_object(
    'id', v_rubric, 'class_id', 1, 'assignment_id', 5, 'review_round', 'grading-review', 'name', 'g5',
    'parts', jsonb_build_array(
      jsonb_build_object('id', v_part, 'name', 'P', 'criteria', jsonb_build_array(
        jsonb_build_object('id', v_crit, 'name', 'C', 'checks', (
          SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'points', points) ORDER BY id)
          FROM public.rubric_checks WHERE rubric_id = v_rubric)))))));
  RAISE NOTICE 'summary: %', v_summary->>'summary';
  PERFORM pg_temp.ok(v_summary->>'summary' NOT LIKE '%added%' AND v_summary->>'summary' NOT LIKE '%removed%',
    'a re-save with the rubric''s own ids adds and removes nothing');
END $$;

-- ============================================================================================
\echo '=== #1403 points_source on insert ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_k bigint; v_k2 bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":8,"review_round":"grading-review","name":"g8","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"K","points":5,"data":{"options":[{"label":"Full","points":5},{"label":"Partial","points":3}]}},
         {"name":"K2","points":2}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 8;
  SELECT id INTO v_k FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K';
  SELECT id INTO v_k2 FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K2';
  PERFORM set_config('t.k', v_k::text, false);
  PERFORM set_config('t.k2', v_k2::text, false);
  PERFORM set_config('t.rubric', v_rubric::text, false);

  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (1, v_k, 5, 'great', 81, NULL),            -- fallback
    (2, v_k, 3, E'Partial\nmeh', 81, NULL),    -- option
    (3, v_k, 4, 'typed', 81, NULL),            -- custom
    (4, v_k, 5, E'Full\nnice', 81, NULL),      -- tie, label says option
    (5, v_k, 5, '', 81, 'option'),             -- tie, UI said option
    (6, v_k, 4, '', 81, 'check'),              -- UI claim that does not hold
    (9, NULL, 7, 'plain comment', 81, 'check');-- no check
  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (7, v_k2, 2, '', 82);
  INSERT INTO public.submission_artifact_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (8, v_k, 3, '', 83, 'option');

  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 1) = 'check', 'fallback points infer check');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 2) = 'option', 'option points infer option');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 3) = 'custom', 'other points infer custom');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 4) = 'option', 'tie with the option label first infers option');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 5) = 'option', 'a stated option on a tie is kept');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 6) = 'custom', 'a stated check that does not hold is corrected');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 9) IS NULL, 'no rubric check -> NULL');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 7) = 'check', 'file comment on a check without options -> check');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_artifact_comments WHERE id = 8) = 'option', 'artifact comment stated option kept');

  -- Legacy rows from before the migration: no source recorded.
  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  ALTER TABLE public.submission_file_comments DISABLE TRIGGER submission_file_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (11, v_k, 5, 'legacy fallback', 84),
    (12, v_k, 3, E'Partial\nlegacy', 84),
    (13, v_k, 4, 'legacy typed', 84),
    (14, v_k, 5, E'Full\nlegacy', 84);
  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (15, v_k, 5, '', 85);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;
  ALTER TABLE public.submission_file_comments ENABLE TRIGGER submission_file_comments_points_source;
  PERFORM pg_temp.ok((SELECT count(*) FROM public.submission_comments WHERE id BETWEEN 11 AND 14 AND points_source IS NULL) = 4,
    'legacy rows start with no source');
END $$;

-- ============================================================================================
\echo '=== #1403 changing the fallback 5 -> 6 moves only fallback comments ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint := current_setting('t.rubric')::bigint; v_payload jsonb; v_summary jsonb;
BEGIN
  SELECT jsonb_build_object('id', r.id, 'class_id', 1, 'assignment_id', 8, 'review_round', 'grading-review', 'name', 'g8',
    'parts', jsonb_build_array(jsonb_build_object('id', p.id, 'name', 'P', 'criteria', jsonb_build_array(
      jsonb_build_object('id', c.id, 'name', 'C', 'checks', (
        SELECT jsonb_agg(jsonb_build_object('id', k.id, 'name', k.name, 'data', k.data,
                 'points', CASE WHEN k.name = 'K' THEN 6 ELSE k.points END) ORDER BY k.id)
        FROM public.rubric_checks k WHERE k.rubric_id = r.id))))))
  INTO v_payload
  FROM public.rubrics r JOIN public.rubric_parts p ON p.rubric_id = r.id JOIN public.rubric_criteria c ON c.rubric_id = r.id
  WHERE r.id = v_rubric;

  DELETE FROM public._recomputed;
  v_summary := public.update_rubric_full_with_report(v_payload);
  RAISE NOTICE 'summary: %', v_summary->>'summary';

  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 1) = 6, 'fallback comment follows the new fallback (5 -> 6)');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 2) = 3, 'option comment keeps its option points (3)');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 3) = 4, 'custom comment keeps its points (4)');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 4) = 5, 'labelled option tie keeps 5');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 5) = 5, 'stated option tie keeps 5');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_artifact_comments WHERE id = 8) = 3, 'artifact option comment keeps 3');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_file_comments WHERE id = 7) = 2, 'comment on an unchanged check is untouched');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 11) = '6/check', 'legacy fallback comment classified check and moved to 6');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 12) = '3/option', 'legacy option comment classified option and kept');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 13) = '4/custom', 'legacy typed comment classified custom and kept');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 14) = '5/option', 'legacy labelled tie classified option and kept');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 15) = '6/check', 'legacy file fallback comment moved to 6');
  PERFORM pg_temp.ok(v_summary->>'summary' LIKE '%Kept the points of 9 comments scored from an option or by hand.%', 'summary counts the 9 comments that kept their points');
  PERFORM pg_temp.ok((SELECT array_agg(DISTINCT review_id ORDER BY review_id) FROM public._recomputed) @> ARRAY[81::bigint, 83, 84, 85],
    'reviews holding comments on the changed check are recomputed');
END $$;

-- ============================================================================================
\echo '=== #1403 later edits to a comment ==='
-- ============================================================================================
DO $$
DECLARE v_k2 bigint := current_setting('t.k2')::bigint;
BEGIN
  -- A regrade (or score edit) that does not restate the source: a held source is kept.
  UPDATE public.submission_comments SET points = 6 WHERE id = 3;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 3) = 'custom', 'custom stays custom when its points change');
  UPDATE public.submission_comments SET points = 2 WHERE id = 1;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 1) = 'custom', 'check no longer holding after a points change -> custom');
  -- Moving a comment to another check without restating the source: inferred for the new check.
  UPDATE public.submission_comments SET rubric_check_id = v_k2, points = 2 WHERE id = 2;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 2) = 'check', 'moved to K2 at its fallback -> check');
  -- Detaching the check clears it.
  UPDATE public.submission_comments SET rubric_check_id = NULL WHERE id = 4;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 4) IS NULL, 'detached comment -> NULL');
  -- A text-only edit does not fire the trigger.
  UPDATE public.submission_comments SET comment = 'edited' WHERE id = 5;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 5) = 'option', 'text edit keeps the source');
END $$;
