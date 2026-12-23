-- Drop #1492's membership trigger now that staging and main share one migration chain.
--
-- #1492 (20261211120000, main only, applied on prod) added
-- assignment_groups_members_recompute_split_rounds for non-grading split reviews.
-- Staging's 20261213120100 replaced that job with assignment_groups_members_recompute_grading_reviews,
-- which recomputes every review of the group's submissions (all rounds) and locks the review rows
-- in id order before recomputing. With both present, a membership change recomputes the
-- non-grading reviews twice, and #1492's trigger takes no row locks first, so it can deadlock
-- against lock_submission_review_for_comment.
--
-- IF EXISTS on both: the staging database never ran 20261211120000 (its schema_migrations row
-- is recorded by hand at the merge), so neither object exists there.

DROP TRIGGER IF EXISTS assignment_groups_members_recompute_split_rounds ON public.assignment_groups_members;
DROP FUNCTION IF EXISTS public._recompute_split_rounds_after_group_membership_change();
