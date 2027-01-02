-- Assignment group archival, stored repository slugs, and transactional leave, move and dissolution
-- (#1278, PR 1).
--
-- Design record: docs/adr/assignment-group-archival-and-lineage.md
-- (and docs/adr/group-split-grading-continuity.md, section 5, for the review deactivation fix).
--
-- What changes:
--   1. A group emptied after it has submissions, a due date exception, a transition or a fork of its
--      repository is archived (assignment_groups.archived_at) and keeps its repository, submissions and reviews. Its last
--      members are recorded in assignment_group_archive_snapshots, which only staff can read, because
--      every enrolled user can read assignment_groups. A group with none of those is deleted, as before.
--   2. An archived group's name can be used again. The repository name comes from repo_slug, which is
--      unique per assignment over active and archived groups, never changes, and is chosen by the
--      database.
--   3. Leaving a group and moving a student are one transaction each (leave_assignment_group,
--      instructor_move_student_between_groups). Leaving used to archive the repository of a group
--      whose submissions still referenced it.
--   4. Reviews and comments on an archived group's submissions are frozen. Grade targets come from the
--      snapshot, recomputation skips them, and release and bulk writers leave them out.
--   5. Joining a group no longer moves a student's review assignments onto an older individual
--      submission.
--   6. The upstream recorded for a fork (repositories.fork_upstream_repository) decides what it is created
--      from and synced with. When that repository is gone or failed, the fork is parked with an error; it
--      never falls back to a group that has the same name now.
--   7. Self-reviews are scheduled and reported for the student's current submission, and an archived
--      group's active submission does not change.
--
-- Lock order for group writers: the assignment (FOR SHARE), then its groups (FOR NO KEY UPDATE, by id),
-- then the group name advisory lock, then rows. A group that ends up empty is locked again FOR UPDATE by
-- dissolve_or_archive_empty_assignment_group. copy_groups_from_assignment first takes one advisory lock per
-- assignment, lowest id first.
--
-- Writers of reviews, comments and regrade requests, and functions that change a group's active submission,
-- take FOR KEY SHARE on the group. That conflicts with FOR UPDATE only, so they wait for archiving (and it
-- for them), but not for a join, a leave that keeps the group, or each other. A membership change locks the
-- group's review rows at commit; it must not hold FOR UPDATE on a group that stays, because a grader who
-- holds one of those rows could be waiting for the group.
--
-- Functions replaced here start from their newest body, named above each one.

-- ALTER TABLE takes ACCESS EXCLUSIVE locks. Fail after 5 seconds rather than queue every reader behind
-- this migration, as 20261224100000_assignment_groups_realtime.sql does.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Columns and tables
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.assignment_groups
  ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS archived_reason text NULL
    CONSTRAINT assignment_groups_archived_reason_check
    CHECK (archived_reason IN ('split', 'merged', 'dissolved', 'empty')),
  ADD COLUMN IF NOT EXISTS repo_slug text NULL;

COMMENT ON COLUMN public.assignment_groups.archived_at IS
  'When the group was archived; NULL while it is active. Only the group lifecycle functions set it.';
COMMENT ON COLUMN public.assignment_groups.repo_slug IS
  'The part of the group''s repository name after "<course>-<assignment>-group-". Chosen by the database on insert (a supplied value is ignored), unique per assignment ignoring case, and never changed.';

ALTER TABLE public.assignment_groups_members ALTER COLUMN added_by DROP NOT NULL;
ALTER TABLE public.assignment_groups_members ADD COLUMN IF NOT EXISTS added_by_user_id uuid NULL;
COMMENT ON COLUMN public.assignment_groups_members.added_by IS
  'Profile of whoever added the member. NULL when that was a platform administrator with no profile in the class; see added_by_user_id.';
COMMENT ON COLUMN public.assignment_groups_members.added_by_user_id IS
  'auth.uid() of whoever added the member, set on insert.';

ALTER TABLE public.repositories ADD COLUMN IF NOT EXISTS fork_upstream_repository text NULL;
COMMENT ON COLUMN public.repositories.fork_upstream_repository IS
  'owner/name of the repository this one was forked from. Handout syncs use it, so reusing the name of an archived upstream group does not change the upstream of an existing fork.';

CREATE TABLE IF NOT EXISTS public.assignment_group_archive_snapshots (
  assignment_group_id bigint PRIMARY KEY REFERENCES public.assignment_groups(id) ON DELETE NO ACTION,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE NO ACTION,
  assignment_id bigint NOT NULL REFERENCES public.assignments(id) ON DELETE NO ACTION,
  former_member_profile_ids uuid[] NOT NULL DEFAULT '{}',
  archived_at timestamptz NOT NULL DEFAULT now(),
  archived_reason text NOT NULL CHECK (archived_reason IN ('split', 'merged', 'dissolved', 'empty')),
  actor_user_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.assignment_group_archive_snapshots IS
  'The members an archived group had when it was archived. Kept apart from assignment_groups, which every enrolled user can read.';
CREATE INDEX IF NOT EXISTS idx_assignment_group_archive_snapshots_class_id
  ON public.assignment_group_archive_snapshots (class_id);
CREATE INDEX IF NOT EXISTS idx_assignment_group_archive_snapshots_assignment_id
  ON public.assignment_group_archive_snapshots (assignment_id);

CREATE TABLE IF NOT EXISTS public.assignment_group_transitions (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE NO ACTION,
  assignment_id bigint NOT NULL REFERENCES public.assignments(id) ON DELETE NO ACTION,
  client_transition_id uuid NULL,
  request_fingerprint text NULL,
  transition_type text NOT NULL
    CHECK (transition_type IN ('split_to_individuals', 'split_to_groups', 'merge_to_group', 'move_with_import')),
  actor_user_id uuid NOT NULL,
  actor_profile_id uuid NULL REFERENCES public.profiles(id) ON DELETE NO ACTION,
  source_group_ids bigint[] NOT NULL DEFAULT '{}',
  target_group_ids bigint[] NOT NULL DEFAULT '{}',
  affected_profile_ids uuid[] NOT NULL DEFAULT '{}',
  snapshot_members jsonb NOT NULL DEFAULT '[]'::jsonb,
  options jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.assignment_group_transitions IS
  'One row per group split, merge or move with import: which groups it took students from and which it put them in.';
CREATE UNIQUE INDEX IF NOT EXISTS unique_assignment_group_transitions_client_id
  ON public.assignment_group_transitions (assignment_id, client_transition_id)
  WHERE client_transition_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assignment_group_transitions_class_id
  ON public.assignment_group_transitions (class_id);
CREATE INDEX IF NOT EXISTS idx_assignment_group_transitions_assignment_id
  ON public.assignment_group_transitions (assignment_id);
CREATE INDEX IF NOT EXISTS idx_assignment_group_transitions_actor_profile_id
  ON public.assignment_group_transitions (actor_profile_id) WHERE actor_profile_id IS NOT NULL;
-- dissolve_or_archive_empty_assignment_group asks whether any transition names a group.
CREATE INDEX IF NOT EXISTS idx_assignment_group_transitions_source_group_ids
  ON public.assignment_group_transitions USING gin (source_group_ids);
CREATE INDEX IF NOT EXISTS idx_assignment_group_transitions_target_group_ids
  ON public.assignment_group_transitions USING gin (target_group_ids);

ALTER TABLE public.assignment_group_archive_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignment_group_transitions ENABLE ROW LEVEL SECURITY;

-- Read-only for clients. The default privileges in public grant everything.
REVOKE ALL ON TABLE public.assignment_group_archive_snapshots, public.assignment_group_transitions FROM anon, authenticated;
GRANT SELECT ON TABLE public.assignment_group_archive_snapshots, public.assignment_group_transitions TO authenticated;

DROP POLICY IF EXISTS "Class staff and admins can view group archive snapshots" ON public.assignment_group_archive_snapshots;
CREATE POLICY "Class staff and admins can view group archive snapshots"
  ON public.assignment_group_archive_snapshots FOR SELECT TO authenticated
  USING (
    public.authorizeforclassgrader(class_id)
    OR EXISTS (SELECT 1 FROM public.user_privileges WHERE user_id = auth.uid() AND role = 'admin')
  );

DROP POLICY IF EXISTS "Class staff and admins can view group transitions" ON public.assignment_group_transitions;
CREATE POLICY "Class staff and admins can view group transitions"
  ON public.assignment_group_transitions FOR SELECT TO authenticated
  USING (
    public.authorizeforclassgrader(class_id)
    OR EXISTS (SELECT 1 FROM public.user_privileges WHERE user_id = auth.uid() AND role = 'admin')
  );

-- Staff-channel broadcast, one message per class and statement, ids only. Past 10 rows it asks for a
-- reload, as broadcast_assignment_groups_statement does.
CREATE OR REPLACE FUNCTION public.broadcast_assignment_group_transitions_statement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_class record;
  v_payload jsonb;
  MAX_IDS CONSTANT integer := 10;
BEGIN
  FOR v_class IN
    SELECT c.class_id, array_agg(c.id ORDER BY c.id) AS row_ids
    FROM changed_rows c
    GROUP BY c.class_id
  LOOP
    v_payload := jsonb_build_object(
      'type', 'table_change',
      'operation', TG_OP,
      'table', 'assignment_group_transitions',
      'class_id', v_class.class_id,
      'target_audience', 'staff',
      'affected_count', cardinality(v_class.row_ids),
      'requires_refetch', false,
      'timestamp', now()
    );
    IF cardinality(v_class.row_ids) > MAX_IDS THEN
      v_payload := v_payload || jsonb_build_object('operation', 'BULK_UPDATE', 'requires_refetch', true);
    ELSE
      v_payload := v_payload || jsonb_build_object('row_ids', v_class.row_ids);
    END IF;
    PERFORM public.safe_broadcast(v_payload, 'broadcast', 'class:' || v_class.class_id || ':staff', true);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.broadcast_assignment_group_transitions_statement() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_assignment_group_transitions_insert ON public.assignment_group_transitions;
CREATE TRIGGER broadcast_assignment_group_transitions_insert
  AFTER INSERT ON public.assignment_group_transitions
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_group_transitions_statement();
DROP TRIGGER IF EXISTS broadcast_assignment_group_transitions_update ON public.assignment_group_transitions;
CREATE TRIGGER broadcast_assignment_group_transitions_update
  AFTER UPDATE ON public.assignment_group_transitions
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_group_transitions_statement();
DROP TRIGGER IF EXISTS broadcast_assignment_group_transitions_delete ON public.assignment_group_transitions;
CREATE TRIGGER broadcast_assignment_group_transitions_delete
  AFTER DELETE ON public.assignment_group_transitions
  REFERENCING OLD TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.broadcast_assignment_group_transitions_statement();

