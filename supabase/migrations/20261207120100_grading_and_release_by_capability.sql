-- #1010: grading follows grade_submissions, and releasing grades and changing a released grade
-- follow release_grades.
--
-- Why: who could grade, release and change a released grade was decided by app role in three
-- places that disagreed. The screens let only instructors release, but the submission_reviews
-- UPDATE policy let any grader release a completed review and unrelease an incomplete one, directly
-- or through the release RPCs (they are SECURITY INVOKER). The screens lock a TA's marks once a
-- review is released, but the comment INSERT policy let any grader add a comment or rubric check to
-- a released review. And an instructor had no way to let a TA fix a released grade, which CS2100
-- needs for redos (#1353).
--
-- What:
--   1. Two capabilities:
--        grade_submissions  on the default instructor and grader roles and every existing custom
--                           role (graders could all grade before), and on the grader role of new
--                           classes through seed_default_class_roles();
--        release_grades     on the default instructor role only.
--      seed_default_class_roles() gives the grader role of a new class the shared #1010 list
--      (moderate_discussion, grade_submissions, handle_regrades, grant_extensions, help_students,
--      manage_flashcards, run_polls); only the names that are capabilities yet join.
--   2. submission_reviews UPDATE: release_grades replaces the instructor check, grade_submissions
--      replaces the grader check (still only on a review that is unreleased or incomplete, #843).
--      The assignee branch is unchanged.
--   3. A BEFORE UPDATE OF released trigger refuses a change of `released` by a signed-in user
--      without release_grades. RLS can't compare old and new values, so the policy alone would
--      either keep the grader release path open or break #843 (a grader completing a released,
--      incomplete review). The trigger only checks statements run as the `authenticated` role:
--      SECURITY DEFINER functions (the quiz autograder, the release cascade) and the service role
--      are not affected, while the SECURITY INVOKER release RPCs are. A second trigger on
--      submission_comments, submission_file_comments and submission_artifact_comments refuses
--      released = true on a comment whose review isn't released, by insert or update, for a
--      signed-in user without release_grades: a student sees any released comment on their own
--      submission, so this would release one comment early. A third trigger refuses a change to
--      the score tweak (tweak, tweak_note, per_student_tweaks, per_student_tweak_notes) by a
--      signed-in user without release_grades: the screens show the tweak editor only to
--      release_grades holders, but the UPDATE policy lets grade_submissions holders and assignees
--      write the row. A fourth refuses a change to the score of a released review (total_score and
--      the other score columns the recompute writes, and rubric_part_student_assignments, which
--      makes the recompute rewrite the per-student totals) by a signed-in user without
--      release_grades: the grade_submissions branch lets a grader complete a released, incomplete
--      review (#843), and the same statement could change its score. A fifth refuses any change to
--      a review's class_id or submission_id by a signed-in user, and the release, tweak and score
--      triggers check the class the review was in before the update. The comment trigger also
--      locks the review row before it reads it on an insert, so a comment can't slip past a
--      release or unrelease running at the same time.
--   4. Comment INSERT on submission_comments, submission_file_comments and
--      submission_artifact_comments: every branch first requires the comment to belong where it
--      says it does. Its review, if it has one, must be a review of the comment's submission in the
--      comment's class, and a comment with no review must be on a submission of the comment's
--      class. The role branch becomes "release_grades, or grade_submissions on no review or an
--      unreleased one". The assignee branch keeps its hard-deadline check, and a staff member
--      without release_grades can no longer use it on a released review (isLockedByRelease in
--      hooks/useGradingPermissions.ts). The non-review branch (authorize_for_submission) is
--      otherwise copied unchanged from 20260417120000.
--   5. Comment UPDATE (edit, soft delete) on the same three tables: the same check applies to the
--      edited row, and release_grades replaces the instructor check. The author branch admits an
--      author who holds grade_submissions, a staff member assigned to the review, or a student
--      while the review is incomplete, and only while the comment itself is unreleased. The rest is
--      copied unchanged from 20260520120000. submissionreviewrecompute() also recomputes the
--      review a comment is moved off, not only the one it moves to.
--   6. cli_import_submission_comments_batch_unreleased wraps the CLI's comment import and sync for
--      a caller without release_grades: it locks the reviews the call touches and refuses if any
--      is released, in the same transaction as the write.
--   7. check_grading_completion_eligibility and complete_eligible_grading_reviews (Finalize
--      Grading) check grade_submissions instead of authorizeforclassgrader. Each is the body from
--      20260303140000 with only that check changed.
--
-- Who gains or loses:
--   * Instructors hold both capabilities, so nothing changes for them.
--   * Default graders and Head TAs keep grading as before, but can no longer release or unrelease
--     (through a direct update or the release RPCs), can no longer add a comment or rubric
--     check to a released review (even one they are assigned to), can no longer mark one comment
--     released before its review is, and can no longer change a score tweak. The screens already
--     hid all four from graders. They also can't write the score of a released review directly,
--     which the screens never do, reassign a released review's rubric parts to other students,
--     or edit their own comment once someone with release_grades has released it ahead of its
--     review.
--   * A grader on a custom role with release_grades turned on can release and unrelease grades
--     (including Release all and Unrelease all) and change a released grade the way an instructor
--     can: edit any review and its tweaks, and add, edit or delete any comment or rubric check.
--     That reaches only their own class: adding a comment that names their class but points at
--     another class's review is refused, and so is editing one to point there.
--   * A custom role with grade_submissions turned off can't grade, except an unreleased review
--     they are assigned to. That now holds for editing and deleting their own comments, too.
--   * Nobody signed in can move a review to another class or submission, or write a comment whose
--     class, submission and review don't match. A comment that already doesn't match can still be
--     edited by whoever could edit it before, but only into one that does.
--   * Students can do what the screens let them do before: self-review and their own submission
--     comments use the assignee and non-review branches, and the released-review lock on the
--     assignee branch is for staff only.
--
-- Not changed: the regrade request functions, the assignee branch of the UPDATE policies, the
-- review_assignments policies, the release RPCs' bodies (they follow the policy and the trigger),
-- the submissionreviewreleasecascade trigger, and the SELECT policies.
--
-- Number: this was 20261122150000 until 2026-11-23, when it collided with #1395's
-- 20261122150000_workflow_events_forgejo_completion_key.sql, then 20261123040000 until #1425 put
-- 20261123120000 on staging later that day, then 20261123180000 until #1299 and #1300 put
-- 20261124130000 and 20261124130100 on staging on 2026-11-24, then 20261124150200 until #1297
-- put its own 20261124150200 on staging and #1432 and #1433 put 20261125120000 and 20261125120100
-- there on 2026-11-25, then 20261126150200 until #1429 put 20261128120000 and #1319 put
-- 20261130120000 on staging, and then 20261204150200 until #1186 put 20261206120000 and #1470 put
-- 20261206130000 on staging. It now sorts after every migration on staging and in every open PR (the
-- newest is 20261207120000, in #1454), and before #1409 (20261207120200) and #1410
-- (20261207120300), which build on it. #1299, #1300 and #1429 (on staging) and #1301
-- (20261124130200) also redefine seed_default_class_roles(), and this one runs after all of them.
-- #1429's has the same list. #1299's, #1300's and #1301's leave out moderate_discussion, which this
-- one names.
--
-- Running it again: policies and triggers are dropped before they are created, and CREATE OR
-- REPLACE gives the same functions. The grant backfill, though, restores the default grants: ON
-- CONFLICT DO NOTHING skips grants that exist, but a grant removed since (grade_submissions taken
-- off a custom role, say) is added back. Rerunning it can undo later permission changes.

-- ---------------------------------------------------------------------------
-- 1. The capabilities
-- ---------------------------------------------------------------------------

INSERT INTO public.capabilities (name, description)
VALUES
  (
    'grade_submissions',
    'Grade submissions before grades are released: apply rubric checks, add and edit your own comments, mark reviews complete and use Finalize Grading'
  ),
  (
    'release_grades',
    'Release and unrelease grades, and change a released grade: edit any review, and add, edit or delete any comment or rubric check'
  )
ON CONFLICT (name) DO NOTHING;

-- Every grader could grade before, so every default grader role and every custom role (a copy of
-- the grader role made before this capability existed) gets it, as well as the instructor role.
INSERT INTO public.role_capabilities (role_id, capability)
SELECT cr.id, 'grade_submissions'
FROM public.class_roles cr
WHERE cr.default_for IN ('instructor', 'grader') OR cr.default_for IS NULL
ON CONFLICT DO NOTHING;

INSERT INTO public.role_capabilities (role_id, capability)
SELECT cr.id, 'release_grades'
FROM public.class_roles cr
WHERE cr.default_for = 'instructor'
ON CONFLICT DO NOTHING;

-- New classes: the instructor role gets every capability through the CROSS JOIN, and the grader
-- role gets the shared #1010 list, which includes grade_submissions. The body is the one from
-- 20261124130100_surveys_polls_by_capability.sql (#1300), the latest definition on staging, with
-- moderate_discussion added to the grader list.
CREATE OR REPLACE FUNCTION public.seed_default_class_roles(p_class_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  INSERT INTO public.class_roles (class_id, name, default_for)
  VALUES
    (p_class_id, 'instructor', 'instructor'),
    (p_class_id, 'grader', 'grader'),
    (p_class_id, 'student', 'student'),
    (p_class_id, 'admin', 'admin')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.role_capabilities (role_id, capability)
  SELECT cr.id, c.name
  FROM public.class_roles cr
  CROSS JOIN public.capabilities c
  WHERE cr.class_id = p_class_id AND cr.default_for = 'instructor'
  ON CONFLICT DO NOTHING;

  -- What the default grader role can do today, for new classes (#1010). One list for every #1010
  -- migration that redefines this function, so whichever runs last keeps the others' grants. A
  -- name joins only once its capability exists, so the list can name capabilities other open PRs
  -- add (grade_submissions, handle_regrades and grant_extensions are #1408-#1410's,
  -- moderate_discussion is #1429's and help_students is #1301's). Each of those PRs also gives
  -- its capability to existing grader roles.
  INSERT INTO public.role_capabilities (role_id, capability)
  SELECT cr.id, c.name
  FROM public.class_roles cr
  JOIN public.capabilities c ON c.name IN (
    'moderate_discussion', 'grade_submissions', 'handle_regrades', 'grant_extensions',
    'help_students', 'manage_flashcards', 'run_polls'
  )
  WHERE cr.class_id = p_class_id AND cr.default_for = 'grader'
  ON CONFLICT DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public.seed_default_class_roles(bigint) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. submission_reviews UPDATE
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "Instructors full; graders limited on released complete reviews" ON public.submission_reviews;
DROP POLICY IF EXISTS "Release managers full; graders limited on released complete reviews" ON public.submission_reviews;

CREATE POLICY "Release managers full; graders limited on released complete reviews"
ON public.submission_reviews
AS PERMISSIVE
FOR UPDATE
TO authenticated
USING (
  class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
  OR (
    class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
    AND (released = false OR completed_at IS NULL)
  )
  OR public.authorize_for_submission_review_writable(id)
)
WITH CHECK (
  class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
  OR (
    class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
    AND (released = false OR completed_at IS NOT NULL)
  )
  OR public.authorize_for_submission_review_writable(id)
);

COMMENT ON POLICY "Release managers full; graders limited on released complete reviews" ON public.submission_reviews IS
  'release_grades: any review in the class. grade_submissions: a review that is unreleased or incomplete (#843: a grader may complete a released, incomplete review). Assignee: while the review is incomplete. Changing released, the score tweak, or the score or student mapping of a released review also needs release_grades (triggers submission_reviews_release_needs_capability, submission_reviews_tweak_needs_capability and submission_reviews_score_needs_capability), and class_id and submission_id never change (submission_reviews_stay_with_their_submission).';

-- ---------------------------------------------------------------------------
-- 3. Changing `released` needs release_grades
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.submission_reviews_release_needs_capability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  -- Only statements run by a signed-in user. SECURITY DEFINER functions run as their owner and the
  -- service role as service_role, so neither reaches the capability check.
  IF current_user = 'authenticated' AND NEW.released IS DISTINCT FROM OLD.released THEN
    IF OLD.class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades')) THEN
      RAISE EXCEPTION 'Releasing or unreleasing grades needs the release_grades capability in this class'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_reviews_release_needs_capability() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS submission_reviews_release_needs_capability ON public.submission_reviews;
CREATE TRIGGER submission_reviews_release_needs_capability
BEFORE UPDATE OF released ON public.submission_reviews
FOR EACH ROW EXECUTE FUNCTION public.submission_reviews_release_needs_capability();

-- The score tweak is what the tweak editor writes, and the screens show that editor only to
-- release_grades holders. The UPDATE policy lets a grade_submissions holder or an assignee write the
-- rest of the row, so a trigger refuses a tweak change from a signed-in user without release_grades,
-- the same way as `released`.
CREATE OR REPLACE FUNCTION public.submission_reviews_tweak_needs_capability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user = 'authenticated'
     AND (NEW.tweak, NEW.tweak_note, NEW.per_student_tweaks, NEW.per_student_tweak_notes)
       IS DISTINCT FROM (OLD.tweak, OLD.tweak_note, OLD.per_student_tweaks, OLD.per_student_tweak_notes)
     AND OLD.class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades')) THEN
    RAISE EXCEPTION 'Changing a score tweak needs the release_grades capability in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_reviews_tweak_needs_capability() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS submission_reviews_tweak_needs_capability ON public.submission_reviews;
CREATE TRIGGER submission_reviews_tweak_needs_capability
BEFORE UPDATE OF tweak, tweak_note, per_student_tweaks, per_student_tweak_notes ON public.submission_reviews
FOR EACH ROW EXECUTE FUNCTION public.submission_reviews_tweak_needs_capability();

-- The grade_submissions branch lets a grader complete a released, incomplete review (#843), and RLS
-- can't tell that write from one that also changes the score. So a trigger refuses a change to the
-- score columns of a released review by a signed-in user without release_grades. Completing the
-- review with the score unchanged still works. The recompute after a comment changes runs as
-- SECURITY DEFINER (_submission_review_recompute_scores), so this doesn't reach it. That also
-- means the guard can't see the per-student totals the recompute rewrites after a change to
-- rubric_part_student_assignments (which student each rubric part is graded for), so the guard
-- refuses a change to that mapping itself.
CREATE OR REPLACE FUNCTION public.submission_reviews_score_needs_capability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user = 'authenticated'
     AND OLD.released
     AND (NEW.total_score, NEW.total_autograde_score, NEW.individual_scores, NEW.per_student_grading_totals,
          NEW.per_student_grading_shared_base, NEW.rubric_part_student_assignments)
       IS DISTINCT FROM (OLD.total_score, OLD.total_autograde_score, OLD.individual_scores,
          OLD.per_student_grading_totals, OLD.per_student_grading_shared_base,
          OLD.rubric_part_student_assignments)
     AND OLD.class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades')) THEN
    RAISE EXCEPTION 'Changing the score of a released review needs the release_grades capability in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_reviews_score_needs_capability() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS submission_reviews_score_needs_capability ON public.submission_reviews;
CREATE TRIGGER submission_reviews_score_needs_capability
BEFORE UPDATE OF total_score, total_autograde_score, individual_scores, per_student_grading_totals,
  per_student_grading_shared_base, rubric_part_student_assignments ON public.submission_reviews
FOR EACH ROW EXECUTE FUNCTION public.submission_reviews_score_needs_capability();

-- A review stays with the submission, and in the class, it was made for. The UPDATE policy checks
-- the old row and the new row each on its own, so without this a user with grade_submissions in
-- one class and release_grades in another could move a review into the second class and release it
-- in the same statement, and the review would still belong to a submission in the first class. And
-- the policy never looks at submission_id, so a grader could point a review of their class at
-- another class's submission. The comment policies trust a review's submission_id to be in the
-- review's class. Signed-in users can't insert reviews (submission_reviews has no INSERT policy),
-- so an update is the only way in. The release, tweak and score triggers above check OLD.class_id,
-- the class the review was in before the update.
--
-- Earlier drafts of this migration named this trigger submission_reviews_class_id_is_fixed, and
-- covered only class_id. Drop it where a local database still has it.
DROP TRIGGER IF EXISTS submission_reviews_class_id_is_fixed ON public.submission_reviews;
DROP FUNCTION IF EXISTS public.submission_reviews_class_id_is_fixed();

CREATE OR REPLACE FUNCTION public.submission_reviews_stay_with_their_submission()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user = 'authenticated'
     AND (NEW.class_id, NEW.submission_id) IS DISTINCT FROM (OLD.class_id, OLD.submission_id) THEN
    RAISE EXCEPTION 'A review can''t move to another class or submission'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_reviews_stay_with_their_submission() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS submission_reviews_stay_with_their_submission ON public.submission_reviews;
CREATE TRIGGER submission_reviews_stay_with_their_submission
BEFORE UPDATE OF class_id, submission_id ON public.submission_reviews
FOR EACH ROW EXECUTE FUNCTION public.submission_reviews_stay_with_their_submission();

-- Each comment has its own `released` flag, and a student sees a released comment on their own
-- submission whatever its review says. So a signed-in user without release_grades can't make a
-- comment released while its review isn't: not by inserting it released, not by flipping it, and
-- not by moving a released comment onto such a review. A trigger covers every INSERT and UPDATE
-- branch at once (a grader assigned to the review passes the assignee branch, too). Comments with
-- no review and comments on a released review are not affected, and the screens always write the
-- review's own flag.
--
-- The search_path is public, not empty, though every name below is schema-qualified. The function
-- runs as the caller, so reading submission_reviews applies its SELECT policy, and for a student
-- that policy calls authorize_for_submission_review(), which has no search_path of its own and
-- names its tables without a schema. With an empty path it would fail with "relation does not
-- exist" instead of the refusal below.
--
-- On an insert it first locks the review row (lock_submission_review_for_comment). The INSERT
-- policies read `released` from the statement's snapshot, and nothing else orders a new comment
-- against a release or unrelease of its review running at the same time. Without the lock, a
-- grader's check could commit just after a release (the recompute then adds its points to the
-- published total), and a comment inserted released could commit just after an unrelease, whose
-- cascade can't see it yet. With it, the release or unrelease waits for the insert to commit, or
-- the insert waits for the release or unrelease and then reads the review as it left it: a staff
-- member without release_grades is then refused on a released review, as the INSERT policies
-- would refuse them, and a released comment on an unreleased review is refused below.
-- An edit in place needs no lock: the UPDATE policies also need the comment itself to be
-- unreleased, and the release cascade updates every comment on the review, so an edit racing a
-- release is either ordered before it or finds the comment released.
--
-- A move to another review does need it. The cascade of a release of the review it moves to only
-- reaches comments already on that review, so it can't see the comment still moving in, and the
-- UPDATE policies read the destination's `released` from the statement's snapshot. Without the
-- lock the comment could land unreleased on a review released while it moved, and its recompute
-- would change that review's published total. So a move locks both reviews, in id order so two
-- moves in opposite directions can't deadlock in the recompute that updates both, and then
-- rereads the destination: a caller without release_grades is refused if it is released. A move
-- off a review that is being released can still deadlock with that release's cascade, as it
-- could before through the recompute; Postgres then aborts one of the two.
CREATE OR REPLACE FUNCTION public.lock_submission_review_for_comment(p_submission_review_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  -- FOR NO KEY UPDATE, not FOR SHARE: the insert's recompute then updates this row, and two
  -- inserts holding share locks on one review would deadlock upgrading them. Only staff of the
  -- review's class and its assignees, the callers an INSERT policy can admit with a review, may
  -- take the lock.
  PERFORM 1
  FROM public.submission_reviews sr
  WHERE sr.id = p_submission_review_id
    AND (
      public.authorizeforclassgrader(sr.class_id)
      OR public.authorize_for_submission_review_comment_writable(sr.id)
    )
  FOR NO KEY UPDATE OF sr;
END;
$$;

REVOKE ALL ON FUNCTION public.lock_submission_review_for_comment(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lock_submission_review_for_comment(bigint) TO authenticated;

CREATE OR REPLACE FUNCTION public.submission_comment_release_needs_capability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public
AS $$
DECLARE
  v_review_released boolean;
  v_review_class_id bigint;
BEGIN
  IF current_user <> 'authenticated' OR NEW.submission_review_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    PERFORM public.lock_submission_review_for_comment(NEW.submission_review_id);
    -- A new statement, so a new snapshot: it sees a release or unrelease the lock waited for.
    SELECT sr.released, sr.class_id INTO v_review_released, v_review_class_id
    FROM public.submission_reviews sr
    WHERE sr.id = NEW.submission_review_id;

    IF v_review_released
       AND public.authorizeforclassgrader(v_review_class_id)
       AND v_review_class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades')) THEN
      RAISE EXCEPTION 'Adding to a released review needs the release_grades capability in this class'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.submission_review_id IS DISTINCT FROM OLD.submission_review_id THEN
    IF OLD.submission_review_id IS NOT NULL AND OLD.submission_review_id < NEW.submission_review_id THEN
      PERFORM public.lock_submission_review_for_comment(OLD.submission_review_id);
      PERFORM public.lock_submission_review_for_comment(NEW.submission_review_id);
    ELSIF OLD.submission_review_id IS NOT NULL THEN
      PERFORM public.lock_submission_review_for_comment(NEW.submission_review_id);
      PERFORM public.lock_submission_review_for_comment(OLD.submission_review_id);
    ELSE
      PERFORM public.lock_submission_review_for_comment(NEW.submission_review_id);
    END IF;
    -- A new statement, so a new snapshot: it sees a release the lock waited for.
    SELECT sr.released, sr.class_id INTO v_review_released, v_review_class_id
    FROM public.submission_reviews sr
    WHERE sr.id = NEW.submission_review_id;

    IF v_review_released
       AND v_review_class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades')) THEN
      RAISE EXCEPTION 'Moving a comment to a released review needs the release_grades capability in this class'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF NOT NEW.released THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.released AND OLD.submission_review_id IS NOT DISTINCT FROM NEW.submission_review_id THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT sr.released, sr.class_id INTO v_review_released, v_review_class_id
    FROM public.submission_reviews sr
    WHERE sr.id = NEW.submission_review_id;
  END IF;

  IF v_review_released IS NOT TRUE
     AND (
       v_review_class_id IS NULL
       OR v_review_class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades'))
     ) THEN
    RAISE EXCEPTION 'Releasing a comment before its review is released needs the release_grades capability in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_comment_release_needs_capability() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS submission_comments_release_needs_capability ON public.submission_comments;
CREATE TRIGGER submission_comments_release_needs_capability
BEFORE INSERT OR UPDATE OF released, submission_review_id ON public.submission_comments
FOR EACH ROW EXECUTE FUNCTION public.submission_comment_release_needs_capability();

DROP TRIGGER IF EXISTS submission_file_comments_release_needs_capability ON public.submission_file_comments;
CREATE TRIGGER submission_file_comments_release_needs_capability
BEFORE INSERT OR UPDATE OF released, submission_review_id ON public.submission_file_comments
FOR EACH ROW EXECUTE FUNCTION public.submission_comment_release_needs_capability();

DROP TRIGGER IF EXISTS submission_artifact_comments_release_needs_capability ON public.submission_artifact_comments;
CREATE TRIGGER submission_artifact_comments_release_needs_capability
BEFORE INSERT OR UPDATE OF released, submission_review_id ON public.submission_artifact_comments
FOR EACH ROW EXECUTE FUNCTION public.submission_comment_release_needs_capability();

-- ---------------------------------------------------------------------------
-- 4. Comment INSERT
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "insert for self with deadline check" ON public.submission_comments;
DROP POLICY IF EXISTS "insert for self with deadline check" ON public.submission_file_comments;
DROP POLICY IF EXISTS "insert for self with deadline check" ON public.submission_artifact_comments;

-- Every policy starts by checking that the comment belongs where it says it does: its review, if
-- it has one, is a review of the comment's submission in the comment's class, and a comment with no
-- review is on a submission of the comment's class. Nothing else ties these columns together, and
-- the capabilities are checked in the comment's class_id. Without it a TA with release_grades in one
-- class could comment on another class's grade, an assignee could file a comment under another
-- class, and one rubric check could change one student's score while showing on another student's
-- submission. With a review, the check reads submission_reviews, which every caller that passes a
-- branch below can see (staff of the class, or an assignee through authorize_for_submission_review);
-- without one it reads submissions, which staff of the class and the submission's owners can see.
--
-- Then one of four branches. release_grades: anything. grade_submissions: no review, or an
-- unreleased one. The submission's owners: no review (authorize_for_submission, as in
-- 20260417120000). An assignee: the review they are assigned to, with its hard-deadline check. The
-- assignee branch follows isLockedByRelease in hooks/useGradingPermissions.ts: a staff member
-- (instructor or grader in the review's class) without release_grades can't add to a released
-- review, even one they are assigned to. A student's self-review isn't locked by its release.

CREATE POLICY "insert for self with deadline check" ON public.submission_comments
    FOR INSERT
    TO authenticated
    WITH CHECK (
        public.authorizeforprofile(author)
        AND (
            (
                submission_review_id IS NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.submissions s
                    WHERE s.id = submission_comments.submission_id
                      AND s.class_id = submission_comments.class_id
                )
            )
            OR EXISTS (
                SELECT 1
                FROM public.submission_reviews sr
                WHERE sr.id = submission_comments.submission_review_id
                  AND sr.class_id = submission_comments.class_id
                  AND sr.submission_id = submission_comments.submission_id
            )
        )
        AND (
            class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
            OR (
                class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                AND (
                    submission_review_id IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM public.submission_reviews sr
                        WHERE sr.id = submission_comments.submission_review_id
                          AND sr.released = false
                    )
                )
            )
            OR (
                (submission_review_id IS NULL)
                AND public.authorize_for_submission(submission_id)
            )
            OR (
                public.authorize_for_submission_review_comment_writable(submission_review_id)
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.review_assignments ra
                    WHERE ra.submission_review_id = submission_comments.submission_review_id
                      AND ra.assignee_profile_id IN (
                          SELECT up.private_profile_id
                          FROM public.user_privileges up
                          WHERE up.user_id = auth.uid()
                      )
                      AND ra.due_date < NOW()
                      AND ra.hard_deadline = true
                )
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.submission_reviews sr
                    WHERE sr.id = submission_comments.submission_review_id
                      AND sr.released
                      AND public.authorizeforclassgrader(sr.class_id)
                      AND sr.class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades'))
                )
            )
        )
    );

CREATE POLICY "insert for self with deadline check" ON public.submission_file_comments
    FOR INSERT
    TO authenticated
    WITH CHECK (
        public.authorizeforprofile(author)
        AND (
            (
                submission_review_id IS NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.submissions s
                    WHERE s.id = submission_file_comments.submission_id
                      AND s.class_id = submission_file_comments.class_id
                )
            )
            OR EXISTS (
                SELECT 1
                FROM public.submission_reviews sr
                WHERE sr.id = submission_file_comments.submission_review_id
                  AND sr.class_id = submission_file_comments.class_id
                  AND sr.submission_id = submission_file_comments.submission_id
            )
        )
        AND (
            class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
            OR (
                class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                AND (
                    submission_review_id IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM public.submission_reviews sr
                        WHERE sr.id = submission_file_comments.submission_review_id
                          AND sr.released = false
                    )
                )
            )
            OR (
                (submission_review_id IS NULL)
                AND public.authorize_for_submission(submission_id)
            )
            OR (
                public.authorize_for_submission_review_comment_writable(submission_review_id)
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.review_assignments ra
                    WHERE ra.submission_review_id = submission_file_comments.submission_review_id
                      AND ra.assignee_profile_id IN (
                          SELECT up.private_profile_id
                          FROM public.user_privileges up
                          WHERE up.user_id = auth.uid()
                      )
                      AND ra.due_date < NOW()
                      AND ra.hard_deadline = true
                )
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.submission_reviews sr
                    WHERE sr.id = submission_file_comments.submission_review_id
                      AND sr.released
                      AND public.authorizeforclassgrader(sr.class_id)
                      AND sr.class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades'))
                )
            )
        )
    );

CREATE POLICY "insert for self with deadline check" ON public.submission_artifact_comments
    FOR INSERT
    TO authenticated
    WITH CHECK (
        public.authorizeforprofile(author)
        AND (
            (
                submission_review_id IS NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.submissions s
                    WHERE s.id = submission_artifact_comments.submission_id
                      AND s.class_id = submission_artifact_comments.class_id
                )
            )
            OR EXISTS (
                SELECT 1
                FROM public.submission_reviews sr
                WHERE sr.id = submission_artifact_comments.submission_review_id
                  AND sr.class_id = submission_artifact_comments.class_id
                  AND sr.submission_id = submission_artifact_comments.submission_id
            )
        )
        AND (
            class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
            OR (
                class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                AND (
                    submission_review_id IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM public.submission_reviews sr
                        WHERE sr.id = submission_artifact_comments.submission_review_id
                          AND sr.released = false
                    )
                )
            )
            OR (
                (submission_review_id IS NULL)
                AND public.authorize_for_submission(submission_id)
            )
            OR (
                public.authorize_for_submission_review_comment_writable(submission_review_id)
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.review_assignments ra
                    WHERE ra.submission_review_id = submission_artifact_comments.submission_review_id
                      AND ra.assignee_profile_id IN (
                          SELECT up.private_profile_id
                          FROM public.user_privileges up
                          WHERE up.user_id = auth.uid()
                      )
                      AND ra.due_date < NOW()
                      AND ra.hard_deadline = true
                )
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.submission_reviews sr
                    WHERE sr.id = submission_artifact_comments.submission_review_id
                      AND sr.released
                      AND public.authorizeforclassgrader(sr.class_id)
                      AND sr.class_id NOT IN (SELECT public.user_class_ids_with_capability('release_grades'))
                )
            )
        )
    );

-- ---------------------------------------------------------------------------
-- 5. Comment UPDATE (edit, soft delete)
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "Instructors always; others only own comment if review not released" ON public.submission_comments;
DROP POLICY IF EXISTS "Instructors always; others only own comment if review not released" ON public.submission_file_comments;
DROP POLICY IF EXISTS "Instructors always; others only own comment if review not released" ON public.submission_artifact_comments;
DROP POLICY IF EXISTS "Release managers always; others only own comment if review not released" ON public.submission_comments;
DROP POLICY IF EXISTS "Release managers always; others only own comment if review not released" ON public.submission_file_comments;
DROP POLICY IF EXISTS "Release managers always; others only own comment if review not released" ON public.submission_artifact_comments;

-- WITH CHECK starts with the same check as the INSERT policies, so a comment can't be edited to
-- point at another class's review, another submission's review, or another class's submission.
-- USING doesn't have it. The INSERT policies before this migration didn't tie a comment's review to
-- its submission, so existing rows may not match. With the check in USING nobody could edit such a
-- row, not even to fix it. Without it, whoever an edit branch admits can repair the row, and WITH
-- CHECK refuses any edit that leaves a mismatch. Moving a comment to another review recomputes
-- both reviews (submissionreviewrecompute, below).
--
-- The author branch admits an author who holds grade_submissions, a staff member assigned to the
-- review (authorize_for_submission_review_comment_writable, as in 20260417120000), or a student
-- while the review is incomplete. Without the assignment check a staff member whose role lost
-- grade_submissions could still edit or delete their rubric checks through the student path. It
-- also needs the comment itself to be unreleased: a release_grades holder can release one comment
-- before its review, the student then sees it, and the comment-release trigger doesn't run on an
-- edit of points or deleted_at. Unreleasing a review unreleases its comments
-- (submissionreviewreleasecascade), so a grader can edit them again after an unrelease.
CREATE POLICY "Release managers always; others only own comment if review not released"
ON public.submission_comments
AS PERMISSIVE
FOR UPDATE
TO authenticated
USING (
  (
    class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
    OR (
      public.authorizeforprofile(author)
      AND (
        submission_review_id IS NULL
        OR (
          submission_comments.released = false
          AND EXISTS (
            SELECT 1
            FROM public.submission_reviews sr
            WHERE sr.id = submission_comments.submission_review_id
              AND sr.released = false
              AND (
                submission_comments.class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                OR (
                  public.authorizeforclassgrader(sr.class_id)
                  AND public.authorize_for_submission_review_comment_writable(sr.id)
                )
                OR (
                  NOT public.authorizeforclassgrader(sr.class_id)
                  AND sr.completed_at IS NULL
                )
              )
          )
        )
      )
    )
  )
)
WITH CHECK (
  (
    (
      submission_review_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.id = submission_comments.submission_id
          AND s.class_id = submission_comments.class_id
      )
    )
    OR EXISTS (
      SELECT 1
      FROM public.submission_reviews sr
      WHERE sr.id = submission_comments.submission_review_id
        AND sr.class_id = submission_comments.class_id
        AND sr.submission_id = submission_comments.submission_id
    )
  )
  AND (
    class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
    OR (
      public.authorizeforprofile(author)
      AND (
        submission_review_id IS NULL
        OR (
          submission_comments.released = false
          AND EXISTS (
            SELECT 1
            FROM public.submission_reviews sr
            WHERE sr.id = submission_comments.submission_review_id
              AND sr.released = false
              AND (
                submission_comments.class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                OR (
                  public.authorizeforclassgrader(sr.class_id)
                  AND public.authorize_for_submission_review_comment_writable(sr.id)
                )
                OR (
                  NOT public.authorizeforclassgrader(sr.class_id)
                  AND sr.completed_at IS NULL
                )
              )
          )
        )
      )
    )
  )
);

CREATE POLICY "Release managers always; others only own comment if review not released"
ON public.submission_file_comments
AS PERMISSIVE
FOR UPDATE
TO authenticated
USING (
  (
    class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
    OR (
      public.authorizeforprofile(author)
      AND (
        submission_review_id IS NULL
        OR (
          submission_file_comments.released = false
          AND EXISTS (
            SELECT 1
            FROM public.submission_reviews sr
            WHERE sr.id = submission_file_comments.submission_review_id
              AND sr.released = false
              AND (
                submission_file_comments.class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                OR (
                  public.authorizeforclassgrader(sr.class_id)
                  AND public.authorize_for_submission_review_comment_writable(sr.id)
                )
                OR (
                  NOT public.authorizeforclassgrader(sr.class_id)
                  AND sr.completed_at IS NULL
                )
              )
          )
        )
      )
    )
  )
)
WITH CHECK (
  (
    (
      submission_review_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.id = submission_file_comments.submission_id
          AND s.class_id = submission_file_comments.class_id
      )
    )
    OR EXISTS (
      SELECT 1
      FROM public.submission_reviews sr
      WHERE sr.id = submission_file_comments.submission_review_id
        AND sr.class_id = submission_file_comments.class_id
        AND sr.submission_id = submission_file_comments.submission_id
    )
  )
  AND (
    class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
    OR (
      public.authorizeforprofile(author)
      AND (
        submission_review_id IS NULL
        OR (
          submission_file_comments.released = false
          AND EXISTS (
            SELECT 1
            FROM public.submission_reviews sr
            WHERE sr.id = submission_file_comments.submission_review_id
              AND sr.released = false
              AND (
                submission_file_comments.class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                OR (
                  public.authorizeforclassgrader(sr.class_id)
                  AND public.authorize_for_submission_review_comment_writable(sr.id)
                )
                OR (
                  NOT public.authorizeforclassgrader(sr.class_id)
                  AND sr.completed_at IS NULL
                )
              )
          )
        )
      )
    )
  )
);

CREATE POLICY "Release managers always; others only own comment if review not released"
ON public.submission_artifact_comments
AS PERMISSIVE
FOR UPDATE
TO authenticated
USING (
  (
    class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
    OR (
      public.authorizeforprofile(author)
      AND (
        submission_review_id IS NULL
        OR (
          submission_artifact_comments.released = false
          AND EXISTS (
            SELECT 1
            FROM public.submission_reviews sr
            WHERE sr.id = submission_artifact_comments.submission_review_id
              AND sr.released = false
              AND (
                submission_artifact_comments.class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                OR (
                  public.authorizeforclassgrader(sr.class_id)
                  AND public.authorize_for_submission_review_comment_writable(sr.id)
                )
                OR (
                  NOT public.authorizeforclassgrader(sr.class_id)
                  AND sr.completed_at IS NULL
                )
              )
          )
        )
      )
    )
  )
)
WITH CHECK (
  (
    (
      submission_review_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.id = submission_artifact_comments.submission_id
          AND s.class_id = submission_artifact_comments.class_id
      )
    )
    OR EXISTS (
      SELECT 1
      FROM public.submission_reviews sr
      WHERE sr.id = submission_artifact_comments.submission_review_id
        AND sr.class_id = submission_artifact_comments.class_id
        AND sr.submission_id = submission_artifact_comments.submission_id
    )
  )
  AND (
    class_id IN (SELECT public.user_class_ids_with_capability('release_grades'))
    OR (
      public.authorizeforprofile(author)
      AND (
        submission_review_id IS NULL
        OR (
          submission_artifact_comments.released = false
          AND EXISTS (
            SELECT 1
            FROM public.submission_reviews sr
            WHERE sr.id = submission_artifact_comments.submission_review_id
              AND sr.released = false
              AND (
                submission_artifact_comments.class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
                OR (
                  public.authorizeforclassgrader(sr.class_id)
                  AND public.authorize_for_submission_review_comment_writable(sr.id)
                )
                OR (
                  NOT public.authorizeforclassgrader(sr.class_id)
                  AND sr.completed_at IS NULL
                )
              )
          )
        )
      )
    )
  )
);

COMMENT ON POLICY "Release managers always; others only own comment if review not released" ON public.submission_comments IS
  'release_grades: any comment in the class, released or not. grade_submissions: own unreleased rows on an unreleased review. Other staff: own unreleased rows on an unreleased review they are assigned to. Students: own unreleased rows while the review is unreleased and not completed. An edit must leave the comment belonging to its submission: its review, if any, is a review of that submission in the comment''s class, and a comment with no review is on a submission of the comment''s class. Own comments with no review are editable as before.';
COMMENT ON POLICY "Release managers always; others only own comment if review not released" ON public.submission_file_comments IS
  'release_grades: any comment in the class, released or not. grade_submissions: own unreleased rows on an unreleased review. Other staff: own unreleased rows on an unreleased review they are assigned to. Students: own unreleased rows while the review is unreleased and not completed. An edit must leave the comment belonging to its submission: its review, if any, is a review of that submission in the comment''s class, and a comment with no review is on a submission of the comment''s class. Own comments with no review are editable as before.';
COMMENT ON POLICY "Release managers always; others only own comment if review not released" ON public.submission_artifact_comments IS
  'release_grades: any comment in the class, released or not. grade_submissions: own unreleased rows on an unreleased review. Other staff: own unreleased rows on an unreleased review they are assigned to. Students: own unreleased rows while the review is unreleased and not completed. An edit must leave the comment belonging to its submission: its review, if any, is a review of that submission in the comment''s class, and a comment with no review is on a submission of the comment''s class. Own comments with no review are editable as before.';

-- The UPDATE policies let a comment move from one review of its submission to another (a
-- release_grades holder anywhere, a grade_submissions holder between unreleased reviews), and a
-- repair above moves one. The recompute trigger recomputed only the review the comment moved to,
-- so the one it left kept the comment's points in its stored total. This is the body from
-- 20260326120000_submissionreviewrecompute_soft_delete.sql with that second recompute added.
CREATE OR REPLACE FUNCTION public.submissionreviewrecompute()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  existing_submission_review_id int8;
  v_comment_deleted_at_changed boolean;
BEGIN
  v_comment_deleted_at_changed := false;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN (
    'submission_comments',
    'submission_file_comments',
    'submission_artifact_comments'
  ) THEN
    v_comment_deleted_at_changed := OLD.deleted_at IS DISTINCT FROM NEW.deleted_at;
  END IF;

  IF NOT v_comment_deleted_at_changed AND pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF 'rubric_check_id' = ANY (SELECT jsonb_object_keys(to_jsonb(NEW))) THEN
    IF (
      CASE
        WHEN TG_OP = 'UPDATE' THEN COALESCE(NEW.rubric_check_id, OLD.rubric_check_id)
        ELSE NEW.rubric_check_id
      END
    ) IS NULL THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'submission_reviews' THEN
    existing_submission_review_id := NEW.id;
  ELSIF 'submission_review_id' = ANY (SELECT jsonb_object_keys(to_jsonb(NEW))) THEN
    existing_submission_review_id :=
      CASE
        WHEN TG_OP = 'UPDATE' THEN COALESCE(NEW.submission_review_id, OLD.submission_review_id)
        ELSE NEW.submission_review_id
      END;
    IF existing_submission_review_id IS NULL THEN
      RETURN NEW;
    END IF;
  ELSE
    SELECT grading_review_id INTO existing_submission_review_id
    FROM public.submissions
    WHERE id = NEW.submission_id;
  END IF;

  IF existing_submission_review_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM public._submission_review_recompute_scores(existing_submission_review_id);

  -- A comment moved off a review: recompute that one too. Nested, so OLD.submission_review_id is
  -- only read on the comment tables, which have it.
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN (
    'submission_comments',
    'submission_file_comments',
    'submission_artifact_comments'
  ) THEN
    IF OLD.submission_review_id IS NOT NULL
       AND OLD.submission_review_id IS DISTINCT FROM existing_submission_review_id THEN
      PERFORM public._submission_review_recompute_scores(OLD.submission_review_id);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.submissionreviewrecompute() IS
  'Recompute submission review scores; on comment soft-delete/restore (deleted_at change), runs even at nested trigger depth and uses COALESCE(NEW, OLD) for rubric_check_id / submission_review_id. A comment moved to another review recomputes both reviews.';

-- ---------------------------------------------------------------------------
-- 6. CLI comment import and sync
-- ---------------------------------------------------------------------------

-- The CLI's comment import adds comments to each named submission's grading review, and its sync
-- soft-deletes rubric-check comments on the named submissions. cli_import_submission_comments_batch
-- runs as SECURITY DEFINER under the service role, so neither the comment policies nor the release
-- triggers apply to it, and it doesn't look at `released`. The edge function checks for released
-- reviews first, but a review could be released between that read and the write. So for a caller
-- without release_grades the edge function calls this instead: it locks every review of the
-- submissions the call writes to, refuses if any is released, and runs the batch in the same
-- transaction. A release waits for the lock, or the lock waits for the release and then sees it.
-- The lock is FOR NO KEY UPDATE, and taken in id order, because the batch's recompute updates
-- these rows afterwards (see lock_submission_review_for_comment).
--
-- The submissions the call writes to are the rows' submissions, plus p_sync_submission_ids when
-- the batch runs its soft-delete. An import passes p_skip_sync, and the batch then never reads
-- that list, so a released submission named only there doesn't refuse it. A row's submission_id
-- counts when it is anything the batch's `::bigint` cast accepts (pg_input_is_valid), so a padded
-- or hex id can't skip the lock and still be written.
--
-- A comment can be released before its review (by a release_grades holder), and a sync would
-- soft-delete it while the review is unreleased. So before a soft-delete the wrapper also locks
-- the comments the batch is about to delete and refuses if any is released. It finds them with
-- the batch's own predicate (20260803130000_numeric_points_in_rubric_and_comment_rpcs.sql, the
-- SYNC section): on the sync's submissions, not deleted, a rubric check named in the call, and no
-- row of the call for that submission and check. Locking the rows, not only reading them, makes
-- the check hold until the write: a release of one of them that is still running is waited for and
-- then seen, and one that starts later waits for this transaction. A release of one comment
-- locks the comment and then, in its recompute, the review, the opposite of the order here; if
-- the two meet, Postgres aborts one of them and neither writes anything.
CREATE OR REPLACE FUNCTION public.cli_import_submission_comments_batch_unreleased(
  p_class_id bigint,
  p_assignment_id bigint,
  p_mode text,
  p_dry_run boolean,
  p_file_comments jsonb,
  p_artifact_comments jsonb,
  p_submission_comments jsonb,
  p_sync_submission_ids bigint[],
  p_default_author uuid,
  p_authors_by_submission jsonb,
  p_skip_sync boolean DEFAULT false,
  p_run_sync_only boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_deletes boolean := coalesce((p_mode = 'sync' AND NOT p_skip_sync) OR p_run_sync_only, false);
  v_row_submission_ids bigint[];
  v_submission_ids bigint[];
  v_sync_ids bigint[];
  v_rubric_ids bigint[];
  v_released bigint[];
  v_comment_released bigint[];
BEGIN
  -- Malformed rows are left to the batch, which reports them one by one or fails on them.
  CREATE TEMP TABLE _cli_unreleased_rows ON COMMIT DROP AS
  SELECT
    CASE WHEN pg_input_is_valid(e.value->>'submission_id', 'bigint')
      THEN (e.value->>'submission_id')::bigint END AS submission_id,
    CASE WHEN pg_input_is_valid(NULLIF(e.value->>'rubric_check_id', ''), 'bigint')
      THEN NULLIF(e.value->>'rubric_check_id', '')::bigint END AS rubric_check_id
  FROM unnest(ARRAY[p_file_comments, p_artifact_comments, p_submission_comments]) AS rows(arr)
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(rows.arr) = 'array' THEN rows.arr ELSE '[]'::jsonb END
  ) AS e;

  SELECT coalesce(array_agg(DISTINCT r.submission_id), '{}') INTO v_row_submission_ids
  FROM _cli_unreleased_rows r
  WHERE r.submission_id IS NOT NULL;

  SELECT coalesce(array_agg(DISTINCT ids.id), '{}') INTO v_submission_ids
  FROM (
    SELECT unnest(v_row_submission_ids) AS id
    UNION
    SELECT unnest(CASE WHEN v_deletes THEN coalesce(p_sync_submission_ids, '{}') ELSE '{}' END)
  ) ids
  WHERE ids.id IS NOT NULL;

  -- `released` is read in the aggregate's FILTER, not in a WHERE: Postgres pushes a WHERE on the
  -- locking subquery's output down into its scan, below the lock, where it reads the statement's
  -- snapshot. A review whose release hasn't committed then fails it, is never locked, and the
  -- wrapper doesn't wait for the release. With FILTER every row the scan finds is locked, and the
  -- lock returns the row as the release left it.
  SELECT coalesce(
    array_agg(DISTINCT locked.submission_id ORDER BY locked.submission_id) FILTER (WHERE locked.released),
    '{}'
  ) INTO v_released
  FROM (
    SELECT sr.submission_id, sr.released
    FROM public.submission_reviews sr
    WHERE sr.class_id = p_class_id
      AND sr.submission_id = ANY (v_submission_ids)
    ORDER BY sr.id
    FOR NO KEY UPDATE OF sr
  ) locked;

  IF cardinality(v_released) > 0 THEN
    RAISE EXCEPTION 'Changing a released grade needs the release_grades capability in the class. These submissions have released grades: %',
      array_to_string(v_released[1:20], ', ') || CASE WHEN cardinality(v_released) > 20 THEN format(' (and %s more)', cardinality(v_released) - 20) ELSE '' END
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_deletes AND NOT p_dry_run THEN
    -- The batch's v_sync_ids and v_all_rubric_ids.
    v_sync_ids := CASE
      WHEN coalesce(array_length(p_sync_submission_ids, 1), 0) > 0 THEN p_sync_submission_ids
      WHEN p_mode = 'sync' THEN v_row_submission_ids
      ELSE '{}'
    END;
    SELECT coalesce(array_agg(DISTINCT r.rubric_check_id), '{}') INTO v_rubric_ids
    FROM _cli_unreleased_rows r
    WHERE r.rubric_check_id IS NOT NULL;

    -- In the batch's order: file, artifact, then submission comments. `released` is read in the
    -- FILTER, not a WHERE, for the reason given at the review lock above.
    SELECT coalesce(
      array_agg(DISTINCT locked.submission_id ORDER BY locked.submission_id) FILTER (WHERE locked.released),
      '{}'
    ) INTO v_released
    FROM (
      SELECT c.submission_id, c.released
      FROM public.submission_file_comments c
      WHERE c.submission_id = ANY (v_sync_ids)
        AND c.deleted_at IS NULL
        AND c.rubric_check_id = ANY (v_rubric_ids)
        AND NOT EXISTS (
          SELECT 1 FROM _cli_unreleased_rows r
          WHERE r.submission_id = c.submission_id AND r.rubric_check_id = c.rubric_check_id
        )
      ORDER BY c.id
      FOR NO KEY UPDATE OF c
    ) locked;

    SELECT coalesce(
      array_agg(DISTINCT locked.submission_id ORDER BY locked.submission_id) FILTER (WHERE locked.released),
      '{}'
    ) INTO v_comment_released
    FROM (
      SELECT c.submission_id, c.released
      FROM public.submission_artifact_comments c
      WHERE c.submission_id = ANY (v_sync_ids)
        AND c.deleted_at IS NULL
        AND c.rubric_check_id = ANY (v_rubric_ids)
        AND NOT EXISTS (
          SELECT 1 FROM _cli_unreleased_rows r
          WHERE r.submission_id = c.submission_id AND r.rubric_check_id = c.rubric_check_id
        )
      ORDER BY c.id
      FOR NO KEY UPDATE OF c
    ) locked;
    v_released := v_released || v_comment_released;

    SELECT coalesce(
      array_agg(DISTINCT locked.submission_id ORDER BY locked.submission_id) FILTER (WHERE locked.released),
      '{}'
    ) INTO v_comment_released
    FROM (
      SELECT c.submission_id, c.released
      FROM public.submission_comments c
      WHERE c.submission_id = ANY (v_sync_ids)
        AND c.deleted_at IS NULL
        AND c.rubric_check_id = ANY (v_rubric_ids)
        AND NOT EXISTS (
          SELECT 1 FROM _cli_unreleased_rows r
          WHERE r.submission_id = c.submission_id AND r.rubric_check_id = c.rubric_check_id
        )
      ORDER BY c.id
      FOR NO KEY UPDATE OF c
    ) locked;
    v_released := v_released || v_comment_released;

    SELECT coalesce(array_agg(DISTINCT ids.id ORDER BY ids.id), '{}') INTO v_released
    FROM unnest(v_released) AS ids(id);

    IF cardinality(v_released) > 0 THEN
      RAISE EXCEPTION 'Deleting a released comment needs the release_grades capability in the class. The sync would delete released comments on these submissions: %',
        array_to_string(v_released[1:20], ', ') || CASE WHEN cardinality(v_released) > 20 THEN format(' (and %s more)', cardinality(v_released) - 20) ELSE '' END
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  DROP TABLE _cli_unreleased_rows;

  RETURN public.cli_import_submission_comments_batch(
    p_class_id, p_assignment_id, p_mode, p_dry_run, p_file_comments, p_artifact_comments,
    p_submission_comments, p_sync_submission_ids, p_default_author, p_authors_by_submission,
    p_skip_sync, p_run_sync_only
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cli_import_submission_comments_batch_unreleased(bigint, bigint, text, boolean, jsonb, jsonb, jsonb, bigint[], uuid, jsonb, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cli_import_submission_comments_batch_unreleased(bigint, bigint, text, boolean, jsonb, jsonb, jsonb, bigint[], uuid, jsonb, boolean, boolean) TO service_role;

-- ---------------------------------------------------------------------------
-- 7. Finalize Grading
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.check_grading_completion_eligibility(p_assignment_id bigint)
RETURNS TABLE (
  total_incomplete bigint,
  completable bigint,
  missing_required_checks bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_class_id bigint;
  v_total bigint := 0;
  v_completable bigint := 0;
  v_missing bigint := 0;
  v_sr_id bigint;
BEGIN
  SELECT a.class_id INTO v_class_id FROM public.assignments a WHERE a.id = p_assignment_id;
  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'Assignment % does not exist', p_assignment_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- #1010: grade_submissions in the assignment's own class (loaded above, not passed in).
  IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('grade_submissions')) THEN
    RAISE EXCEPTION 'Access denied: insufficient permissions for assignment %', p_assignment_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Only grading reviews (s.grading_review_id = sr.id), not self-review or other rubric types.
  -- Only active submissions from non-dropped students (individual or group with enrolled member).
  FOR v_sr_id IN
    SELECT sr.id
    FROM public.submission_reviews sr
    INNER JOIN public.submissions s ON s.id = sr.submission_id AND s.grading_review_id = sr.id
    WHERE s.assignment_id = p_assignment_id
      AND s.is_active = true
      AND (sr.completed_at IS NULL OR sr.completed_by IS NULL)
      AND (
        (s.profile_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.user_roles ur
          WHERE ur.class_id = v_class_id
            AND ur.role = 'student'::public.app_role
            AND ur.disabled = false
            AND ur.private_profile_id = s.profile_id
        ))
        OR
        (s.assignment_group_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.assignment_groups_members agm
          INNER JOIN public.user_roles ur
            ON ur.private_profile_id = agm.profile_id
            AND ur.class_id = v_class_id
            AND ur.role = 'student'::public.app_role
            AND ur.disabled = false
          WHERE agm.assignment_group_id = s.assignment_group_id
            AND agm.assignment_id = s.assignment_id
        ))
      )
  LOOP
    v_total := v_total + 1;
    IF public._submission_review_is_completable(v_sr_id) THEN
      v_completable := v_completable + 1;
    ELSE
      v_missing := v_missing + 1;
    END IF;
  END LOOP;

  total_incomplete := v_total;
  completable := v_completable;
  missing_required_checks := v_missing;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_eligible_grading_reviews(p_assignment_id bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_class_id bigint;
  v_profile_id uuid;
  affected_rows integer;
BEGIN
  SELECT a.class_id INTO v_class_id FROM public.assignments a WHERE a.id = p_assignment_id;
  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'Assignment % does not exist', p_assignment_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- #1010: grade_submissions in the assignment's own class (loaded above, not passed in).
  IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('grade_submissions')) THEN
    RAISE EXCEPTION 'Access denied: insufficient permissions for assignment %', p_assignment_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- completed_by must reference profiles(id); get current user's private_profile_id for this class
  SELECT ur.private_profile_id INTO v_profile_id
  FROM public.user_roles ur
  WHERE ur.user_id = auth.uid()
    AND ur.class_id = v_class_id
    AND ur.role IN ('instructor', 'grader')
  LIMIT 1;
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'Could not resolve profile for current user in class %', v_class_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Only grading reviews (s.grading_review_id = sr.id), not self-review or other rubric types.
  -- Only active submissions from non-dropped students (individual or group with enrolled member).
  UPDATE public.submission_reviews sr
  SET completed_at = now(),
      completed_by = v_profile_id
  FROM public.submissions s
  WHERE s.id = sr.submission_id
    AND s.grading_review_id = sr.id
    AND s.assignment_id = p_assignment_id
    AND s.is_active = true
    AND (sr.completed_at IS NULL OR sr.completed_by IS NULL)
    AND public._submission_review_is_completable(sr.id)
    AND (
      (s.profile_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.user_roles ur
        WHERE ur.class_id = v_class_id
          AND ur.role = 'student'::public.app_role
          AND ur.disabled = false
          AND ur.private_profile_id = s.profile_id
      ))
      OR
      (s.assignment_group_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.assignment_groups_members agm
        INNER JOIN public.user_roles ur
          ON ur.private_profile_id = agm.profile_id
          AND ur.class_id = v_class_id
          AND ur.role = 'student'::public.app_role
          AND ur.disabled = false
        WHERE agm.assignment_group_id = s.assignment_group_id
          AND agm.assignment_id = s.assignment_id
      ))
    );

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows;
END;
$$;

-- Grants as left by 20261015120000_lock_down_security_definer_functions.sql (CREATE OR REPLACE keeps
-- them; restated so a fresh reader sees them here).
REVOKE ALL ON FUNCTION public.check_grading_completion_eligibility(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.complete_eligible_grading_reviews(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_grading_completion_eligibility(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_eligible_grading_reviews(bigint) TO authenticated, service_role;
