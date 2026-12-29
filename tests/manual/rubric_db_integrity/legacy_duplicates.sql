-- Duplicates that production may hold from before #1333, seeded BEFORE the migration runs so the
-- migration has to cope with them. See run.sh.
\set ON_ERROR_STOP on

-- Assignment 2: two meta-grading rubrics. The NEWER one is linked, so it must be the keeper.
INSERT INTO public.rubrics (id, name, assignment_id, class_id, review_round)
VALUES (201, 'old unlinked meta', 2, 1, 'meta-grading-review'),
       (202, 'linked meta', 2, 1, 'meta-grading-review');
UPDATE public.assignments SET meta_grading_rubric_id = 202 WHERE id = 2;

-- Assignment 3: two code-walk rubrics, nothing links code-walk: the oldest is the keeper.
INSERT INTO public.rubrics (id, name, assignment_id, class_id, review_round)
VALUES (301, 'code walk A', 3, 1, 'code-walk'),
       (302, 'code walk B', 3, 1, 'code-walk');

-- Assignment 4: a normal single grading rubric, and a rubric with no round (unconstrained).
INSERT INTO public.rubrics (id, name, assignment_id, class_id, review_round)
VALUES (401, 'grading', 4, 1, 'grading-review'),
       (402, 'no round 1', 4, 1, NULL),
       (403, 'no round 2', 4, 1, NULL);
UPDATE public.assignments SET grading_rubric_id = 401 WHERE id = 4;

-- Assignment 7: an unlinked meta-grading rubric (the case #1402 says #1333 missed).
INSERT INTO public.rubrics (id, name, assignment_id, class_id, review_round)
VALUES (701, 'unlinked meta', 7, 1, 'meta-grading-review');

SELECT setval(pg_get_serial_sequence('public.rubrics', 'id'), 1000);
