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

-- ============================================================================================
\echo '=== #1403 legacy comments are classified when a check''s options change, not only its fallback ==='
-- ============================================================================================
-- Payload for a saved rubric as it stands, with per-check overrides keyed by check name.
CREATE OR REPLACE FUNCTION pg_temp.rubric_payload(p_rubric bigint, p_overrides jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('id', r.id, 'class_id', r.class_id, 'assignment_id', r.assignment_id,
    'review_round', r.review_round, 'name', r.name,
    'parts', jsonb_build_array(jsonb_build_object('id', p.id, 'name', p.name, 'criteria', jsonb_build_array(
      jsonb_build_object('id', c.id, 'name', c.name, 'checks', (
        SELECT jsonb_agg(jsonb_build_object('id', k.id, 'name', k.name, 'data', k.data, 'points', k.points)
                         || COALESCE(p_overrides->k.name, '{}'::jsonb) ORDER BY k.id)
        FROM public.rubric_checks k WHERE k.rubric_id = r.id))))))
  FROM public.rubrics r JOIN public.rubric_parts p ON p.rubric_id = r.id JOIN public.rubric_criteria c ON c.rubric_id = r.id
  WHERE r.id = p_rubric
$$;

DO $$
DECLARE v_rubric bigint; v_k bigint; v_u bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":10,"review_round":"grading-review","name":"g10","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"K","points":5,"data":{"options":[{"label":"Full","points":5},{"label":"Partial","points":3}]}},
         {"name":"U","points":5,"data":{"options":[{"label":"Full","points":5},{"label":"Partial","points":3}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 10;
  SELECT id INTO v_k FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K';
  SELECT id INTO v_u FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'U';
  PERFORM set_config('t.r10', v_rubric::text, false);

  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  ALTER TABLE public.submission_artifact_comments DISABLE TRIGGER submission_artifact_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (101, v_k, 3, E'Partial\nlegacy', 86),   -- scored from Partial (3)
    (102, v_k, 5, 'legacy fallback', 86),    -- took the fallback
    (103, v_k, 4, 'legacy typed', 86),       -- typed
    (104, v_k, 5, E'Full\nlegacy', 86),      -- scored from Full (5 = fallback)
    (106, v_u, 3, E'Partial\nlegacy', 86);   -- on a check the saves leave alone
  INSERT INTO public.submission_artifact_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (105, v_k, 3, E'Partial\nlegacy', 87);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;
  ALTER TABLE public.submission_artifact_comments ENABLE TRIGGER submission_artifact_comments_points_source;

  -- Save 1: the fallback stays 5; Partial is renamed and repriced (3 -> 2), Full is removed.
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric,
    '{"K":{"data":{"options":[{"label":"Half","points":2}]}}}'::jsonb));

  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 101) = '3/option',
    'options edit alone: legacy Partial comment classified option against the old options');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 102) = '5/check',
    'options edit alone: legacy fallback comment classified check');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 103) = '4/custom',
    'options edit alone: legacy typed comment classified custom');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 104) = '5/option',
    'options edit alone: legacy comment from the removed Full option classified option');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_artifact_comments WHERE id = 105) = '3/option',
    'options edit alone: legacy artifact comment classified option');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 106) IS NULL,
    'a check whose fallback and options did not change leaves its legacy comments unclassified');

  -- Save 2: only the fallback changes, 5 -> 6. The options already changed in save 1.
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"K":{"points":6}}'::jsonb));

  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 101) = '3/option',
    'fallback change after an options edit: legacy Partial comment keeps 3');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 102) = '6/check',
    'fallback change after an options edit: legacy fallback comment moves to 6');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 103) = '4/custom',
    'fallback change after an options edit: legacy typed comment keeps 4');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 104) = '5/option',
    'fallback change after an options edit: legacy Full comment keeps 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_artifact_comments WHERE id = 105) = '3/option',
    'fallback change after an options edit: legacy artifact comment keeps 3');
END $$;

-- ============================================================================================
\echo '=== #1403 moving a comment to another check keeps a source that holds there ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_a bigint; v_b bigint; v_n bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":11,"review_round":"grading-review","name":"g11","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"A","points":4,"data":{"options":[{"label":"Good","points":4},{"label":"Ok","points":1}]}},
         {"name":"B","points":5,"data":{"options":[{"label":"Full","points":5},{"label":"Partial","points":3}]}},
         {"name":"N","points":2}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 11;
  SELECT id INTO v_a FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'A';
  SELECT id INTO v_b FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'B';
  SELECT id INTO v_n FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'N';

  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (111, v_a, 1, 'see line 3', 88, 'option'),   -- picked Ok on A
    (112, v_a, 1, 'see line 4', 88, 'option'),
    (113, v_a, 3, 'typed', 88, 'custom'),
    (114, v_n, 2, 'fallback', 88, 'check'),
    (115, v_a, 1, 'see line 5', 88, 'option');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.submission_file_comments WHERE id IN (111, 112, 115) AND points_source = 'option') = 3,
    'move fixtures start option-sourced');

  -- The check selector moves the annotation to B and fills B's first option (5, also B's fallback),
  -- restating 'option'. The comment text has no option label.
  UPDATE public.submission_file_comments SET rubric_check_id = v_b, points = 5, points_source = 'option' WHERE id = 111;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 111) = 'option',
    'move restating option onto an option worth the new fallback stays option');
  -- The same move by a writer that leaves points_source out: OLD's 'option' holds on B, so it is kept.
  UPDATE public.submission_file_comments SET rubric_check_id = v_b, points = 5 WHERE id = 112;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 112) = 'option',
    'move omitting the source keeps a carried option that holds on the new check');
  -- Hand-set points moved without restating stay custom.
  UPDATE public.submission_file_comments SET rubric_check_id = v_b, points = 5 WHERE id = 113;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 113) = 'custom',
    'move omitting the source keeps custom');
  -- A carried check that does not hold on the new check is inferred again.
  UPDATE public.submission_file_comments SET rubric_check_id = v_b WHERE id = 114;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 114) = 'custom',
    'move carrying check that no longer holds (2 vs fallback 5, no option 2) is inferred custom');
  -- A restated option that does not hold on the new check is corrected.
  UPDATE public.submission_file_comments SET rubric_check_id = v_n, points = 2, points_source = 'option' WHERE id = 115;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 115) = 'check',
    'move restating option onto a check without options is corrected to check');

  -- B's fallback 5 -> 6: the moved option comment keeps the grader's 5.
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"B":{"points":6}}'::jsonb));
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 111) = '5/option',
    'fallback change after a move keeps the moved option comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 112) = '5/option',
    'fallback change after a move keeps the moved (source omitted) option comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 113) = '5/custom',
    'fallback change after a move keeps the moved custom comment at 5');
END $$;

-- ============================================================================================
\echo '=== #1403 a typed score equal to the fallback is kept as custom ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_e bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":12,"review_round":"grading-review","name":"g12","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"E","points":5,"data":{"options":[{"label":"Full","points":5},{"label":"Partial","points":3}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 12;
  SELECT id INTO v_e FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'E';

  -- The grader picked Partial (the form writes its label first), then typed 5 over the 3. The UI
  -- states custom (rubricCommentPointsSource with manuallyEdited).
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (121, v_e, 5, E'Partial\ntyped five', 89, 'custom'),
    (122, v_e, 5, 'typed five', 89, 'custom'),
    (123, v_e, 5, 'fallback', 89, NULL);
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 121) = 'custom',
    'stated custom equal to the fallback, with an option label, is kept');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 122) = 'custom',
    'stated custom equal to the fallback is kept');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 123) = 'check',
    'control: the same points with no stated source infer check');

  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"E":{"points":7}}'::jsonb));
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 121) = 5,
    'fallback change keeps the typed 5 (option label in text)');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 122) = 5,
    'fallback change keeps the typed 5');
  PERFORM pg_temp.ok((SELECT points FROM public.submission_comments WHERE id = 123) = 7,
    'control: the fallback comment moves to 7');
END $$;

-- ============================================================================================
\echo '=== #1403 a regrade or score edit equal to the fallback stays custom and survives a fallback change ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_r bigint; v_req public.submission_regrade_requests; v_mat bigint;
BEGIN
  -- R's fallback is 5 and no option is worth 5.
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":13,"review_round":"grading-review","name":"g13","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"R","points":5,"data":{"options":[{"label":"Partial","points":3},{"label":"Good","points":4}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 13;
  SELECT id INTO v_r FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'R';

  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (131, v_r, 3, E'Partial\nmissing case', 90, 'option'),
    (133, v_r, 5, 'fallback', 90, 'check'),
    (134, v_r, 3, E'Partial\nok', 90, 'option'),
    (135, v_r, 5, 'fallback control', 90, 'check');
  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (137, v_r, 3, 'Partial', 90, 'option');
  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (132, v_r, 3, E'Partial\nlegacy', 90);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;

  -- The statements update_regrade_request_status (resolve, close) and update_regrade_request_points
  -- run: points only, no source.
  UPDATE public.submission_comments SET points = 5 WHERE id = 131;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 131) = 'custom',
    'regrade 3 -> 5 (= fallback, no option 5) on an option comment -> custom');
  UPDATE public.submission_comments SET points = 5 WHERE id = 132;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 132) = 'custom',
    'regrade 3 -> 5 (= fallback) on a legacy comment with no source -> custom');
  UPDATE public.submission_comments SET points = 3 WHERE id = 133;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 133) = 'custom',
    'regrade 5 -> 3 on a fallback comment -> custom, though 3 is an option''s points');
  UPDATE public.submission_file_comments SET points = 5 WHERE id = 137;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 137) = 'custom',
    'file comment: regrade 3 -> 5 (= fallback) -> custom');
  -- The grading UI's score control picks another option and restates 'option'.
  UPDATE public.submission_comments SET points = 4, points_source = 'option' WHERE id = 134;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 134) = 'option',
    'score control 3 -> 4 (another option) restating option stays option');

  -- A regrade on a check that was never applied materializes the comment with the decided points.
  PERFORM setval(pg_get_serial_sequence('public.submission_comments', 'id'), 10000);
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, class_id, submission_review_id, status)
  VALUES (v_r, 13, 1, 90, 'opened') RETURNING * INTO v_req;
  SELECT m.o_submission_comment_id INTO v_mat
  FROM public._materialize_bare_check_regrade_comment(
    v_req, '00000000-0000-0000-0000-0000000000aa', 5, v_req.id, NULL, NULL, NULL) m;
  PERFORM set_config('t.mat', v_mat::text, false);
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = v_mat) = '5/custom',
    'regrade materializing an unapplied check at 5 (= fallback) -> custom');

  -- R's fallback 5 -> 8: only the untouched fallback comment moves.
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"R":{"points":8}}'::jsonb));
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 131) = '5/custom',
    'fallback change keeps the regraded option comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 132) = '5/custom',
    'fallback change keeps the regraded legacy comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 133) = '3/custom',
    'fallback change keeps the regraded fallback comment at 3');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 134) = '4/option',
    'fallback change keeps the re-picked option at 4');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 137) = '5/custom',
    'fallback change keeps the regraded file comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = v_mat) = '5/custom',
    'fallback change keeps the materialized regrade comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 135) = '8/check',
    'control: the cascade moves the fallback comment to 8 and it stays check');
  PERFORM pg_temp.ok(COALESCE(current_setting('pawtograder.rubric_cascade', true), '') <> 'on',
    'the cascade setting is cleared after the save');

  -- After the save, in the same transaction, a points-only change is still a person's.
  UPDATE public.submission_comments SET points = 8 WHERE id = 133;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 133) = 'custom',
    'a score edit to the new fallback after a save in the same transaction -> custom');
END $$;

-- ============================================================================================
\echo '=== #1403 an option label counts only as the whole first line ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_l bigint;
BEGIN
  -- L's option "No" is worth the fallback, so only the label tells them apart.
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":14,"review_round":"grading-review","name":"g14","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"L","points":5,"data":{"options":[{"label":"No","points":5},{"label":"Yes","points":0}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 14;
  SELECT id INTO v_l FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'L';

  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (141, v_l, 5, 'Not enough detail', 91),
    (142, v_l, 5, 'No', 91),
    (143, v_l, 5, E'No\nextra', 91),
    (144, v_l, 5, E'No\r\nextra', 91),
    (145, v_l, 5, 'No extra', 91);
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 141) = 'check',
    '"Not enough detail" with option "No" -> check');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 142) = 'option',
    '"No" alone -> option');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 143) = 'option',
    '"No\nextra" -> option');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 144) = 'option',
    '"No\r\nextra" -> option');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 145) = 'check',
    '"No extra" on one line -> check');

  -- The same rule classifies legacy rows when a save changes the fallback.
  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (146, v_l, 5, 'Not enough detail', 91),
    (147, v_l, 5, E'No\nlegacy', 91);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"L":{"points":6}}'::jsonb));
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 146) = '6/check',
    'legacy "Not enough detail" classified check and moved to 6');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 147) = '5/option',
    'legacy "No\nlegacy" classified option and kept at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 141) = '6/check',
    '"Not enough detail" follows the fallback to 6');
END $$;

-- ============================================================================================
\echo '=== #1403 regrade adjudicated at the fallback value (new & legacy) survives a fallback change ==='
-- ============================================================================================
DO $$
DECLARE
  v_rubric bigint;
  v_k bigint;
  v_staff uuid := '00000000-0000-0000-0000-0000000000aa';
  v_req_res_sc bigint;
  v_req_res_sfc bigint;
  v_req_res_sac bigint;
  v_req_cls_sc bigint;
  v_req_pts_sc bigint;
  v_req_leg_res bigint;
  v_req_leg_esc bigint;
  v_req_leg_cls bigint;
  v_req_leg_open bigint;
  v_req_leg_del bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":15,"review_round":"grading-review","name":"g15","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"K","points":5,"data":{"options":[{"label":"Partial","points":3}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 15;
  SELECT id INTO v_k FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K';

  INSERT INTO public.submissions (id, profile_id) VALUES (150, '00000000-0000-0000-0000-0000000000cc');

  -- Post-migration check-sourced comments at fallback = 5.
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, submission_id, points_source) VALUES
    (151, v_k, 5, 'check fallback', 92, 150, 'check'),
    (154, v_k, 5, 'check fallback closed', 92, 150, 'check'),
    (155, v_k, 5, 'check fallback points-edit', 92, 150, 'check'),
    (159, v_k, 5, 'untouched fallback control', 92, 150, 'check');
  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id, submission_id, points_source) VALUES
    (152, v_k, 5, 'file fallback', 92, 150, 'check');
  INSERT INTO public.submission_artifact_comments (id, rubric_check_id, points, comment, submission_review_id, submission_id, points_source) VALUES
    (153, v_k, 5, 'artifact fallback', 92, 150, 'check');

  -- Create opened regrade requests and resolve/close them AT 5 (= current fallback, unchanged points!).
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, submission_comment_id, status)
  VALUES (v_k, 150, 15, 1, 92, 151, 'opened') RETURNING id INTO v_req_res_sc;
  UPDATE public.submission_comments SET regrade_request_id = v_req_res_sc WHERE id = 151;

  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, submission_file_comment_id, status)
  VALUES (v_k, 150, 15, 1, 92, 152, 'opened') RETURNING id INTO v_req_res_sfc;
  UPDATE public.submission_file_comments SET regrade_request_id = v_req_res_sfc WHERE id = 152;

  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, submission_artifact_comment_id, status)
  VALUES (v_k, 150, 15, 1, 92, 153, 'opened') RETURNING id INTO v_req_res_sac;
  UPDATE public.submission_artifact_comments SET regrade_request_id = v_req_res_sac WHERE id = 153;

  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, submission_comment_id, status)
  VALUES (v_k, 150, 15, 1, 92, 154, 'opened') RETURNING id INTO v_req_cls_sc;
  UPDATE public.submission_comments SET regrade_request_id = v_req_cls_sc WHERE id = 154;

  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, submission_comment_id, status, resolved_points)
  VALUES (v_k, 150, 15, 1, 92, 155, 'resolved', 5) RETURNING id INTO v_req_pts_sc;
  UPDATE public.submission_comments SET regrade_request_id = v_req_pts_sc WHERE id = 155;

  PERFORM public.update_regrade_request_status(v_req_res_sc, 'resolved', v_staff, 5, NULL);
  PERFORM public.update_regrade_request_status(v_req_res_sfc, 'resolved', v_staff, 5, NULL);
  PERFORM public.update_regrade_request_status(v_req_res_sac, 'resolved', v_staff, 5, NULL);
  PERFORM public.update_regrade_request_status(v_req_cls_sc, 'closed', v_staff, NULL, 5);
  PERFORM public.update_regrade_request_points(v_req_pts_sc, v_staff, 5, NULL);

  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 151) = 'custom',
    'update_regrade_request_status(resolved) at fallback 5 -> custom on submission_comments');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 152) = 'custom',
    'update_regrade_request_status(resolved) at fallback 5 -> custom on submission_file_comments');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_artifact_comments WHERE id = 153) = 'custom',
    'update_regrade_request_status(resolved) at fallback 5 -> custom on submission_artifact_comments');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 154) = 'custom',
    'update_regrade_request_status(closed) at fallback 5 -> custom');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 155) = 'custom',
    'update_regrade_request_points at unchanged fallback 5 -> custom');

  -- Pre-migration legacy comments (points_source IS NULL) with equal-to-fallback regrades.
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, status, resolved_points, resolution_reason)
  VALUES (v_k, 150, 15, 1, 92, 'resolved', 5, 'grader') RETURNING id INTO v_req_leg_res;
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, status, resolved_points, resolution_reason)
  VALUES (v_k, 150, 15, 1, 92, 'escalated', 5, 'grader') RETURNING id INTO v_req_leg_esc;
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, status, closed_points, resolution_reason)
  VALUES (v_k, 150, 15, 1, 92, 'closed', 5, NULL) RETURNING id INTO v_req_leg_cls;
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, status)
  VALUES (v_k, 150, 15, 1, 92, 'opened') RETURNING id INTO v_req_leg_open;
  INSERT INTO public.submission_regrade_requests (rubric_check_id, submission_id, assignment_id, class_id, submission_review_id, status, resolved_points, resolution_reason)
  VALUES (v_k, 150, 15, 1, 92, 'resolved', 5, 'comment_deleted') RETURNING id INTO v_req_leg_del;

  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  ALTER TABLE public.submission_file_comments DISABLE TRIGGER submission_file_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, regrade_request_id) VALUES
    (156, v_k, 5, 'legacy resolved at fallback', 92, v_req_leg_res),
    (157, v_k, 5, 'legacy escalated at fallback', 92, v_req_leg_esc),
    (158, v_k, 5, 'legacy closed (null reason) at fallback', 92, v_req_leg_cls),
    (160, v_k, 5, 'legacy opened (unadjudicated) at fallback', 92, v_req_leg_open),
    (161, v_k, 5, 'legacy comment_deleted auto-resolved', 92, v_req_leg_del);
  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id, regrade_request_id) VALUES
    (162, v_k, 5, 'legacy file resolved at fallback', 92, v_req_leg_res);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;
  ALTER TABLE public.submission_file_comments ENABLE TRIGGER submission_file_comments_points_source;

  -- Now change fallback 5 -> 7: adjudicated regrades (both new & legacy) must stay at 5!
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"K":{"points":7}}'::jsonb));

  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 151) = '5/custom',
    'fallback 5 -> 7 keeps resolved regrade comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 152) = '5/custom',
    'fallback 5 -> 7 keeps resolved regrade file comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_artifact_comments WHERE id = 153) = '5/custom',
    'fallback 5 -> 7 keeps resolved regrade artifact comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 154) = '5/custom',
    'fallback 5 -> 7 keeps closed regrade comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 155) = '5/custom',
    'fallback 5 -> 7 keeps update_regrade_request_points comment at 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 156) = '5/custom',
    'fallback 5 -> 7 classifies legacy resolved regrade as custom and keeps 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 157) = '5/custom',
    'fallback 5 -> 7 classifies legacy escalated regrade as custom and keeps 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 158) = '5/custom',
    'fallback 5 -> 7 classifies legacy closed regrade (null reason) as custom and keeps 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_file_comments WHERE id = 162) = '5/custom',
    'fallback 5 -> 7 classifies legacy file resolved regrade as custom and keeps 5');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 160) = '7/check',
    'fallback 5 -> 7 classifies unadjudicated opened regrade as check and moves it to 7');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 161) = '7/check',
    'fallback 5 -> 7 does not treat comment_deleted auto-resolve as adjudicated');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 159) = '7/check',
    'control: untouched fallback comment moves to 7');
END $$;

-- ============================================================================================
\echo '=== #1403 NULL check-associated points stay NULL across fallback edits ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_k bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":16,"review_round":"grading-review","name":"g16","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"K","points":5,"data":{"options":[{"label":"Full","points":5}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 16;
  SELECT id INTO v_k FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K';

  -- Post-migration unscored check-associated annotations (both unstated and erroneously stating 'check').
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, points_source) VALUES
    (171, v_k, NULL, 'unscored annotation', 93, NULL),
    (172, v_k, NULL, 'unscored claiming check', 93, 'check'),
    (176, v_k, 5, 'scored then cleared', 93, 'check'),
    (177, v_k, 5, 'control scored fallback', 93, 'check');
  INSERT INTO public.submission_file_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (173, v_k, NULL, 'autograder unscored file annotation', 93);
  INSERT INTO public.submission_artifact_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (174, v_k, NULL, 'unscored artifact annotation', 93);

  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 171) IS NULL,
    'insert with check and NULL points -> points_source NULL');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 172) IS NULL,
    'insert with check, NULL points, stated check -> points_source NULL');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_file_comments WHERE id = 173) IS NULL,
    'file comment with check and NULL points -> points_source NULL');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_artifact_comments WHERE id = 174) IS NULL,
    'artifact comment with check and NULL points -> points_source NULL');

  -- Clearing points to NULL clears points_source to NULL.
  UPDATE public.submission_comments SET points = NULL WHERE id = 176;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 176) IS NULL,
    'updating points to NULL clears points_source to NULL');

  -- Pre-migration legacy row with check, NULL points, NULL points_source.
  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (175, v_k, NULL, 'legacy unscored check annotation', 93);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;

  -- Fallback 5 -> 9: NONE of the NULL-point comments may gain a score!
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"K":{"points":9}}'::jsonb));

  PERFORM pg_temp.ok((SELECT points IS NULL AND points_source IS NULL FROM public.submission_comments WHERE id = 171),
    'fallback edit preserves NULL points and NULL source on submission_comments');
  PERFORM pg_temp.ok((SELECT points IS NULL AND points_source IS NULL FROM public.submission_comments WHERE id = 172),
    'fallback edit preserves NULL points when insert erroneously claimed check');
  PERFORM pg_temp.ok((SELECT points IS NULL AND points_source IS NULL FROM public.submission_file_comments WHERE id = 173),
    'fallback edit preserves NULL points on submission_file_comments');
  PERFORM pg_temp.ok((SELECT points IS NULL AND points_source IS NULL FROM public.submission_artifact_comments WHERE id = 174),
    'fallback edit preserves NULL points on submission_artifact_comments');
  PERFORM pg_temp.ok((SELECT points IS NULL AND points_source IS NULL FROM public.submission_comments WHERE id = 175),
    'fallback edit skips legacy NULL-point row (stays NULL/NULL)');
  PERFORM pg_temp.ok((SELECT points IS NULL AND points_source IS NULL FROM public.submission_comments WHERE id = 176),
    'fallback edit preserves cleared NULL-point comment');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 177) = '9/check',
    'control: scored fallback comment moves 5 -> 9');

  -- Later assigning numeric points to an unscored comment classifies it cleanly.
  UPDATE public.submission_comments SET points = 9 WHERE id = 171;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 171) = 'custom',
    'unstated score added to NULL-point comment -> custom');
  UPDATE public.submission_comments SET points = 9, points_source = 'check' WHERE id = 172;
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 172) = 'check',
    'stated check score added to NULL-point comment -> check');
END $$;

-- ============================================================================================
\echo '=== #1403 legacy option comment edited to fallback via CheckScoreEditor stays custom ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_k bigint;
BEGIN
  PERFORM public.update_rubric_full_with_report(
    '{"class_id":1,"assignment_id":17,"review_round":"grading-review","name":"g17","parts":[
       {"name":"P","criteria":[{"name":"C","checks":[
         {"name":"K","points":5,"data":{"options":[{"label":"Partial","points":3},{"label":"Full","points":5}]}}]}]}]}'::jsonb);
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 17;
  SELECT id INTO v_k FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K';

  -- Legacy comments (points_source IS NULL): grader picked Partial (3 pts), then used
  -- CheckScoreEditor to set points = 5 (= fallback), leaving "Partial" in comment text.
  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id) VALUES
    (181, v_k, 5, 'Partial', 94),
    (182, v_k, 5, E'Partial\nedited via CheckScoreEditor', 94),
    (183, v_k, 5, E'Full\npicked full option', 94),
    (184, v_k, 5, 'Partially related plain comment', 94);
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;

  -- Fallback changes 5 -> 7: 181 & 182 must classify as custom and keep 5; 183 keeps 5 as option;
  -- 184 ("Partially..." is not the whole label "Partial") classifies as check and moves to 7.
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric, '{"K":{"points":7}}'::jsonb));

  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 181) = '5/custom',
    'legacy "Partial" (3pt option) edited to fallback 5 -> custom and survives 5 -> 7');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 182) = '5/custom',
    'legacy "Partial\\n..." edited to fallback 5 -> custom and survives 5 -> 7');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 183) = '5/option',
    'legacy "Full\\n..." matching 5pt option -> option and survives 5 -> 7');
  PERFORM pg_temp.ok((SELECT points || '/' || points_source FROM public.submission_comments WHERE id = 184) = '7/check',
    'control: prefix-only "Partially..." -> check and follows 5 -> 7');
END $$;

-- ============================================================================================
\echo '=== #1403 points_source-only updates skip submissionreviewrecompute ==='
-- ============================================================================================
DO $$
DECLARE v_rubric bigint; v_k bigint; v_prev_updated_at timestamptz; v_prev_185_updated_at timestamptz;
BEGIN
  SELECT id INTO v_rubric FROM public.rubrics WHERE assignment_id = 17;
  SELECT id INTO v_k FROM public.rubric_checks WHERE rubric_id = v_rubric AND name = 'K';

  ALTER TABLE public.submission_comments DISABLE TRIGGER submission_comments_points_source;
  INSERT INTO public.submission_comments (id, rubric_check_id, points, comment, submission_review_id, updated_at) VALUES
    (185, v_k, 7, 'legacy check for recompute test', 95, now() - interval '1 hour'),
    (186, v_k, 3, E'Partial\nlegacy option for recompute test', 96, now() - interval '1 hour');
  ALTER TABLE public.submission_comments ENABLE TRIGGER submission_comments_points_source;
  SELECT updated_at INTO v_prev_updated_at FROM public.submission_comments WHERE id = 185;

  -- 1. Options-only edit triggers lazy classification (points_source-only UPDATE, with
  --    set_updated_at advancing updated_at) and MUST NOT invoke _submission_review_recompute_scores().
  DELETE FROM public._recomputed;
  PERFORM public.update_rubric_full_with_report(pg_temp.rubric_payload(v_rubric,
    '{"K":{"data":{"options":[{"label":"Partial","points":2},{"label":"Full","points":5}]}}}'::jsonb));
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 185) = 'check',
    'options-only edit classified legacy comment 185 as check');
  PERFORM pg_temp.ok((SELECT points_source FROM public.submission_comments WHERE id = 186) = 'option',
    'options-only edit classified legacy comment 186 as option');
  PERFORM pg_temp.ok((SELECT updated_at > v_prev_updated_at FROM public.submission_comments WHERE id = 185),
    'set_updated_at advanced updated_at during lazy classification');
  PERFORM pg_temp.ok((SELECT count(*) FROM public._recomputed WHERE review_id IN (95, 96)) = 0,
    'lazy classification (points_source + updated_at only) does NOT invoke submissionreviewrecompute');

  -- 2. Direct points_source-only UPDATE skips recompute even as updated_at advances.
  SELECT updated_at INTO v_prev_185_updated_at FROM public.submission_comments WHERE id = 185;
  DELETE FROM public._recomputed;
  UPDATE public.submission_comments SET points_source = 'custom' WHERE id = 185;
  PERFORM pg_temp.ok((SELECT updated_at > v_prev_185_updated_at FROM public.submission_comments WHERE id = 185),
    'set_updated_at advanced updated_at during direct points_source update');
  PERFORM pg_temp.ok((SELECT count(*) FROM public._recomputed WHERE review_id = 95) = 0,
    'direct points_source-only update skips submissionreviewrecompute even with updated_at change');

  -- 3. Real points UPDATE DOES invoke recompute.
  DELETE FROM public._recomputed;
  UPDATE public.submission_comments SET points = 4 WHERE id = 185;
  PERFORM pg_temp.ok((SELECT count(*) FROM public._recomputed WHERE review_id = 95) = 1,
    'real points update invokes submissionreviewrecompute');

  -- 4. Soft-delete (deleted_at) UPDATE DOES invoke recompute.
  DELETE FROM public._recomputed;
  UPDATE public.submission_comments SET deleted_at = now() WHERE id = 186;
  PERFORM pg_temp.ok((SELECT count(*) FROM public._recomputed WHERE review_id = 96) = 1,
    'deleted_at soft-delete update invokes submissionreviewrecompute');
END $$;

-- ============================================================================================
\echo '=== #1402 legacy duplicate exclusions are restricted to their original groups ==='
-- ============================================================================================
DO $$
DECLARE v_hint text;
BEGIN
  -- 1. Moving legacy duplicate 201 (assignment 2, meta-grading-review) into another group that
  --    already has a rubric (assignment 4, grading-review, rubric 401) must be refused.
  BEGIN
    UPDATE public.rubrics SET assignment_id = 4, review_round = 'grading-review' WHERE id = 201;
    PERFORM pg_temp.ok(false, 'moving legacy duplicate into another occupied group is refused');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(true, 'moving legacy duplicate into another occupied group is refused');
  END;

  -- 2. Moving legacy duplicate 201 into a different occupied round on the same assignment (first
  --    give assignment 2 a grading-review rubric) must be refused.
  INSERT INTO public.rubrics (name, assignment_id, class_id, review_round) VALUES ('g2', 2, 1, 'grading-review');
  BEGIN
    UPDATE public.rubrics SET review_round = 'grading-review' WHERE id = 201;
    PERFORM pg_temp.ok(false, 'changing legacy duplicate review_round to an occupied round is refused');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(true, 'changing legacy duplicate review_round to an occupied round is refused');
  END;

  -- 3. Deleting keeper 202 leaves only legacy duplicate 201 in (2, meta-grading-review).
  --    Inserting a brand-new rubric into (2, meta-grading-review) must STILL be refused
  --    (both direct INSERT and update_rubric_full_with_report).
  UPDATE public.assignments SET meta_grading_rubric_id = NULL WHERE id = 2;
  DELETE FROM public.rubrics WHERE id = 202;
  BEGIN
    INSERT INTO public.rubrics (name, assignment_id, class_id, review_round)
    VALUES ('new meta after keeper delete', 2, 1, 'meta-grading-review');
    PERFORM pg_temp.ok(false, 'direct insert after deleting keeper of legacy group is refused');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(true, 'direct insert after deleting keeper of legacy group is refused');
  END;

  BEGIN
    PERFORM public.update_rubric_full_with_report(
      '{"class_id":1,"assignment_id":2,"review_round":"meta-grading-review","name":"rpc meta after keeper delete","parts":[]}'::jsonb);
    PERFORM pg_temp.ok(false, 'RPC create after deleting keeper of legacy group is refused');
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM pg_temp.ok(v_hint = 'rubric_round_conflict',
      'RPC create after deleting keeper of legacy group is refused with hint rubric_round_conflict');
  END;

  -- 4. Moving legacy duplicate 302 into an empty group (1, code-walk) succeeds, and then
  --    inserting a second rubric into (1, code-walk) is refused!
  UPDATE public.rubrics SET assignment_id = 1, review_round = 'code-walk' WHERE id = 302;
  BEGIN
    INSERT INTO public.rubrics (name, assignment_id, class_id, review_round)
    VALUES ('dup after legacy move', 1, 1, 'code-walk');
    PERFORM pg_temp.ok(false, 'insert next to a moved legacy duplicate is refused');
  EXCEPTION WHEN unique_violation THEN
    PERFORM pg_temp.ok(true, 'insert next to a moved legacy duplicate is refused');
  END;
END $$;

-- ============================================================================================
\echo '=== #1402 RLS WITH CHECK (42501) runs before the AFTER uniqueness trigger (23505) ==='
-- ============================================================================================
BEGIN;
  GRANT INSERT, SELECT ON public.rubrics TO authenticated;
  GRANT USAGE, SELECT ON SEQUENCE public.rubrics_id_seq TO authenticated;
  ALTER TABLE public.rubrics ENABLE ROW LEVEL SECURITY;
  CREATE POLICY test_deny_insert ON public.rubrics FOR INSERT TO authenticated WITH CHECK (false);
  SET LOCAL ROLE authenticated;

  DO $$
  DECLARE v_state text;
  BEGIN
    -- Occupied non-legacy group (assignment 4, grading-review has rubric 401): must raise 42501, not 23505.
    BEGIN
      INSERT INTO public.rubrics (name, assignment_id, class_id, review_round)
      VALUES ('unauth dup non-legacy', 4, 1, 'grading-review');
      PERFORM pg_temp.ok(false, 'unauthorized insert into occupied round raises 42501 (RLS), not 23505');
    EXCEPTION WHEN OTHERS THEN
      v_state := SQLSTATE;
      PERFORM pg_temp.ok(v_state = '42501',
        'unauthorized insert into occupied round raises 42501 (RLS), not 23505');
    END;

    -- Occupied legacy-only group (assignment 2, meta-grading-review has only legacy 201): must also raise 42501.
    BEGIN
      INSERT INTO public.rubrics (name, assignment_id, class_id, review_round)
      VALUES ('unauth dup legacy-only', 2, 1, 'meta-grading-review');
      PERFORM pg_temp.ok(false, 'unauthorized insert into legacy-only round raises 42501 (RLS), not 23505');
    EXCEPTION WHEN OTHERS THEN
      v_state := SQLSTATE;
      PERFORM pg_temp.ok(v_state = '42501',
        'unauthorized insert into legacy-only round raises 42501 (RLS), not 23505');
    END;
  END $$;
ROLLBACK;
