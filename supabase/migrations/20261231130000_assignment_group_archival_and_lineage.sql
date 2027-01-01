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
-- For dissolve_or_archive_empty_assignment_group, which looks for forks of a group's repository.
CREATE INDEX IF NOT EXISTS repositories_fork_upstream_lower_idx
  ON public.repositories (lower(fork_upstream_repository)) WHERE fork_upstream_repository IS NOT NULL;
-- For lock_fork_upstream_group_on_repository_write, which looks up the upstream of every new fork.
CREATE INDEX IF NOT EXISTS repositories_repository_lower_idx ON public.repositories (lower(repository));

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

-- ---------------------------------------------------------------------------------------------
-- 2. Repository slugs
-- ---------------------------------------------------------------------------------------------
-- sanitize_repo_name_component without the exception: NULL when nothing usable is left.
CREATE OR REPLACE FUNCTION public.try_sanitize_repo_name_component(raw text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
BEGIN
  RETURN public.sanitize_repo_name_component(raw);
EXCEPTION WHEN raise_exception THEN
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.try_sanitize_repo_name_component(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_sanitize_repo_name_component(text) TO service_role;

-- The slug for a group: its sanitized name, then name-<group id>, then name-<group id>-<n>, taking the
-- first that no other group, repository or repository waiting to be archived uses. Archiving runs
-- outside the database, so a deleted group's repository can still exist under its old name; creating
-- the new one would then adopt it.
--
-- Callers hold the assignment's 'assignment_group_name' advisory lock.
CREATE OR REPLACE FUNCTION public.allocate_assignment_group_repo_slug(
  p_assignment_id bigint,
  p_group_id bigint,
  p_name text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  -- GitHub's and Forgejo's limit on a repository name.
  MAX_REPO_NAME CONSTANT integer := 100;
  v_class_id bigint;
  v_course_slug text;
  v_assignment_slug text;
  v_provider text;
  v_owner text;
  v_creates_repos boolean;
  v_base text;
  v_suffix text := '';
  v_budget integer;
  v_candidate text;
  v_full_name text;
  v_counter integer := 0;
BEGIN
  SELECT a.class_id, coalesce(c.slug, ''), coalesce(a.slug, ''), a.git_provider,
         CASE WHEN a.git_provider = 'forgejo' THEN coalesce(nullif(c.forgejo_org, ''), c.slug) ELSE c.github_org END,
         a.repo_mode NOT IN ('none', 'no_submission')
  INTO v_class_id, v_course_slug, v_assignment_slug, v_provider, v_owner, v_creates_repos
  FROM public.assignments a
  JOIN public.classes c ON c.id = a.class_id
  WHERE a.id = p_assignment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment % not found', p_assignment_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  v_base := coalesce(public.try_sanitize_repo_name_component(p_name), 'group-' || p_group_id::text);

  LOOP
    v_budget := MAX_REPO_NAME - length(v_course_slug) - 1 - length(v_assignment_slug) - length('-group-') - length(v_suffix);
    IF v_budget < 1 THEN
      IF v_creates_repos THEN
        RAISE EXCEPTION 'The course slug "%" and assignment slug "%" are too long to name a repository for group "%": repository names have at most % characters',
          v_course_slug, v_assignment_slug, p_name, MAX_REPO_NAME
          USING ERRCODE = 'check_violation';
      END IF;
      -- No repository is ever created here, so the group must not be refused over its name.
      v_budget := MAX_REPO_NAME;
    END IF;
    -- Cutting the name can leave a separator at the end, which the sanitizer would have removed.
    v_candidate := regexp_replace(left(v_base, v_budget), '[-_.]+$', '') || v_suffix;
    v_full_name := lower(v_owner || '/' || v_course_slug || '-' || v_assignment_slug || '-group-' || v_candidate);

    EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.assignment_groups ag
        WHERE ag.assignment_id = p_assignment_id AND ag.id <> p_group_id
          AND lower(ag.repo_slug) = lower(v_candidate)
      )
      -- v_full_name is NULL for a class with no organization, which then has no repositories either.
      -- Names start with the course slug, so another class can only collide by sharing that too.
      AND NOT EXISTS (
        SELECT 1 FROM public.repositories r
        WHERE r.class_id = v_class_id AND r.git_provider = v_provider
          AND lower(r.repository) = v_full_name
          AND r.assignment_group_id IS DISTINCT FROM p_group_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.forgejo_repo_archives fa
        WHERE v_provider = 'forgejo' AND fa.archived_at IS NULL AND lower(fa.repository) = v_full_name
      )
      AND NOT EXISTS (
        SELECT 1
        FROM (
          SELECT q.message FROM pgmq.q_async_calls q
          WHERE v_provider = 'github' AND q.message->>'method' = 'archive_repo_and_lock'
          UNION ALL
          SELECT q.message FROM pgmq.q_async_calls_low_priority q
          WHERE v_provider = 'github' AND q.message->>'method' = 'archive_repo_and_lock'
        ) m
        -- args.repo is a bare name or owner/name; see enqueue_github_archive_repo.
        WHERE lower(CASE WHEN strpos(m.message->'args'->>'repo', '/') > 0 THEN m.message->'args'->>'repo'
                         ELSE (m.message->'args'->>'org') || '/' || (m.message->'args'->>'repo') END) = v_full_name
      );

    v_suffix := '-' || p_group_id::text || CASE WHEN v_counter > 0 THEN '-' || v_counter::text ELSE '' END;
    v_counter := v_counter + 1;
  END LOOP;

  RETURN v_candidate;
END;
$$;
REVOKE ALL ON FUNCTION public.allocate_assignment_group_repo_slug(bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_assignment_group_repo_slug(bigint, bigint, text) TO service_role;

-- Backfill. The row triggers on assignment_groups run repository creation for the whole assignment on
-- every update, which must not happen for every group in history. ALTER TABLE above already holds the
-- table's strongest lock, and the triggers come back in this transaction.
ALTER TABLE public.assignment_groups DISABLE TRIGGER USER;

-- Pass 1: groups that have a repository keep its name. This runs for every group before pass 2, so a
-- group without a repository cannot take a name that a later group's repository already has. Within an
-- assignment, repositories known to exist go first: a row whose repository was never created must not take
-- the name from one that was.
DO $$
DECLARE
  r record;
  v_prefix text;
  v_repo_name text;
  v_slug text;
BEGIN
  FOR r IN
    SELECT ag.id, ag.assignment_id, ag.name, repo.repository, c.slug AS course_slug, a.slug AS assignment_slug
    FROM public.assignment_groups ag
    JOIN public.assignments a ON a.id = ag.assignment_id
    JOIN public.classes c ON c.id = a.class_id
    JOIN LATERAL (
      SELECT rp.id, rp.repository,
             -- synced_repo_sha is written once the repository has a commit.
             CASE WHEN rp.is_github_ready THEN 0 WHEN rp.synced_repo_sha IS NOT NULL THEN 1
                  WHEN rp.creation_error IS NULL THEN 2 ELSE 3 END AS certainty
      FROM public.repositories rp
      WHERE rp.assignment_group_id = ag.id AND rp.repository IS NOT NULL
      ORDER BY certainty, rp.id
      LIMIT 1
    ) repo ON true
    WHERE ag.repo_slug IS NULL
    ORDER BY ag.assignment_id, repo.certainty, ag.id
  LOOP
    v_prefix := coalesce(r.course_slug, '') || '-' || coalesce(r.assignment_slug, '') || '-group-';
    v_repo_name := substring(r.repository from position('/' in r.repository) + 1);
    -- Forgejo names are stored in lower case, so compare the prefix without case.
    IF lower(left(v_repo_name, length(v_prefix))) = lower(v_prefix) THEN
      v_slug := substr(v_repo_name, length(v_prefix) + 1);
    ELSE
      -- The course or assignment slug changed after the repository was created. The slug is what follows
      -- '-group-'. When that occurs more than once, either the old prefix or the group name contains it. The
      -- group's own name decides if it matches one of the endings; otherwise keep the longest one, which
      -- loses nothing from the group's name.
      SELECT e.ending INTO v_slug
      FROM (
        SELECT substr(v_repo_name, p.pos + length('-group-')) AS ending, p.pos
        FROM generate_series(1, length(v_repo_name)) AS p(pos)
        WHERE substr(v_repo_name, p.pos, length('-group-')) = '-group-'
      ) e
      WHERE e.ending <> ''
      ORDER BY (lower(e.ending) = lower(public.try_sanitize_repo_name_component(r.name))) DESC NULLS LAST, e.pos
      LIMIT 1;
      IF (length(v_repo_name) - length(replace(v_repo_name, '-group-', ''))) > length('-group-') THEN
        RAISE WARNING 'Group % (id %) on assignment %: repository % contains "-group-" more than once; using "%" as its slug',
          r.name, r.id, r.assignment_id, r.repository, v_slug;
      END IF;
    END IF;
    IF coalesce(v_slug, '') = '' THEN
      CONTINUE;
    END IF;
    -- Two old rows can differ only by case when the second repository never got created.
    IF EXISTS (SELECT 1 FROM public.assignment_groups o
               WHERE o.assignment_id = r.assignment_id AND lower(o.repo_slug) = lower(v_slug)) THEN
      RAISE WARNING 'Group % (id %) on assignment %: repository % has the same slug as another group''s; choosing a new slug',
        r.name, r.id, r.assignment_id, r.repository;
      CONTINUE;
    END IF;
    -- The existing repository keeps its own name either way; a new one could not be created under this one.
    IF length(v_prefix) + length(v_slug) > 100 THEN
      RAISE WARNING 'Group % (id %) on assignment %: slug "%" from repository % is too long for the current course and assignment slugs',
        r.name, r.id, r.assignment_id, v_slug, r.repository;
    END IF;
    UPDATE public.assignment_groups SET repo_slug = v_slug WHERE id = r.id;
  END LOOP;
END;
$$;

-- Pass 2: everything else.
DO $$
DECLARE
  r record;
  v_slug text;
  v_counter integer;
BEGIN
  FOR r IN
    SELECT ag.id, ag.assignment_id, ag.name
    FROM public.assignment_groups ag
    WHERE ag.repo_slug IS NULL
    ORDER BY ag.assignment_id, ag.id
  LOOP
    BEGIN
      v_slug := public.allocate_assignment_group_repo_slug(r.assignment_id, r.id, r.name);
    EXCEPTION WHEN check_violation THEN
      -- The course and assignment slugs leave no room for a name. No repository could be created for this
      -- group before either; do not fail the deploy over it. Another group can be called "group-<this id>".
      RAISE WARNING 'Group % (id %): %', r.name, r.id, SQLERRM;
      v_slug := 'group-' || r.id::text;
      v_counter := 0;
      WHILE EXISTS (SELECT 1 FROM public.assignment_groups o
                    WHERE o.assignment_id = r.assignment_id AND o.id <> r.id AND lower(o.repo_slug) = v_slug) LOOP
        v_counter := v_counter + 1;
        v_slug := 'group-' || r.id::text || '-' || v_counter::text;
      END LOOP;
    END;
    UPDATE public.assignment_groups SET repo_slug = v_slug WHERE id = r.id;
  END LOOP;
END;
$$;

-- Existing forks: the upstream that name matching resolves to today, before any name is reused. Handout syncs
-- already use that match, so this does not change where a fork's updates come from. A group renamed on one of
-- the two assignments matches nothing. Its upstream stays NULL (unknown) rather than guessed, and is looked up
-- by name when it is next needed.
UPDATE public.repositories r
SET fork_upstream_repository = up.repository
FROM public.assignments a,
     public.assignment_groups this_ag,
     public.assignment_groups prior_ag,
     public.repositories up
WHERE a.id = r.assignment_id AND a.repo_mode = 'fork_from_prior_assignment'
  AND r.fork_upstream_repository IS NULL
  AND this_ag.id = r.assignment_group_id
  AND prior_ag.assignment_id = a.source_assignment_id AND prior_ag.name = this_ag.name
  AND up.assignment_id = a.source_assignment_id AND up.assignment_group_id = prior_ag.id;

UPDATE public.repositories r
SET fork_upstream_repository = up.repository
FROM public.assignments a, public.repositories up
WHERE a.id = r.assignment_id AND a.repo_mode = 'fork_from_prior_assignment'
  AND r.fork_upstream_repository IS NULL
  AND r.assignment_group_id IS NULL
  AND up.assignment_id = a.source_assignment_id AND up.profile_id = r.profile_id;

-- Groups already empty that hold submissions or due date exceptions are archived. Their members come
-- from the audit log: everyone whose membership was deleted while the log still covers it.
WITH emptied AS (
  UPDATE public.assignment_groups ag
  SET archived_at = now(), archived_reason = 'empty'
  WHERE ag.archived_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.assignment_groups_members m WHERE m.assignment_group_id = ag.id)
    AND (
      EXISTS (SELECT 1 FROM public.submissions s WHERE s.assignment_group_id = ag.id)
      OR EXISTS (SELECT 1 FROM public.submissions s JOIN public.repositories r ON r.id = s.repository_id
                 WHERE r.assignment_group_id = ag.id)
      OR EXISTS (SELECT 1 FROM public.assignment_due_date_exceptions e WHERE e.assignment_group_id = ag.id)
    )
  RETURNING ag.id, ag.class_id, ag.assignment_id, ag.archived_at
), departed AS (
  SELECT (au.old->>'assignment_group_id')::bigint AS assignment_group_id,
         array_agg(DISTINCT p.id ORDER BY p.id) AS profile_ids
  FROM public.audit au
  JOIN public.profiles p ON p.id = (au.old->>'profile_id')::uuid
  WHERE au.class_id IN (SELECT e.class_id FROM emptied e)
    AND au."table" = 'assignment_groups_members'
    AND au.old IS NOT NULL AND au.new IS NULL
    AND (au.old->>'assignment_group_id')::bigint IN (SELECT e.id FROM emptied e)
  GROUP BY 1
)
INSERT INTO public.assignment_group_archive_snapshots
  (assignment_group_id, class_id, assignment_id, former_member_profile_ids, archived_at, archived_reason)
SELECT e.id, e.class_id, e.assignment_id, coalesce(d.profile_ids, '{}'::uuid[]), e.archived_at, 'empty'
FROM emptied e
LEFT JOIN departed d ON d.assignment_group_id = e.id
ON CONFLICT (assignment_group_id) DO NOTHING;

ALTER TABLE public.assignment_groups ENABLE TRIGGER USER;

ALTER TABLE public.assignment_groups ALTER COLUMN repo_slug SET NOT NULL;
-- The trigger below always replaces this. The default only makes the column optional for inserts in the
-- generated TypeScript types.
ALTER TABLE public.assignment_groups ALTER COLUMN repo_slug SET DEFAULT '';

-- Names are unique among active groups only.
ALTER TABLE public.assignment_groups DROP CONSTRAINT IF EXISTS unique_assignment_group_name;
DROP INDEX IF EXISTS public.unique_assignment_group_name;
DROP INDEX IF EXISTS public.unique_assignment_groups_name_assignment_id;
CREATE UNIQUE INDEX IF NOT EXISTS unique_active_assignment_group_name
  ON public.assignment_groups (assignment_id, name) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS unique_active_assignment_group_name_lower
  ON public.assignment_groups (assignment_id, lower(name)) WHERE archived_at IS NULL;
-- After the name indexes: Postgres checks unique indexes in the order they were created, so inserting a
-- duplicate name reports the name and not the slug.
CREATE UNIQUE INDEX IF NOT EXISTS unique_assignment_group_repo_slug_lower
  ON public.assignment_groups (assignment_id, lower(repo_slug));

-- validate_assignment_group_name: from 20260816120000_bound_repo_creation_retries.sql. It now also
-- chooses repo_slug on insert, for every assignment, and compares names with active groups only.
CREATE OR REPLACE FUNCTION public.validate_assignment_group_name()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_repo_mode text;
  v_sanitized text;
  v_other text;
  v_existing_slug text;
  r record;
BEGIN
  -- Serializes every writer of group names in one assignment: the sibling scan and the slug search below
  -- read committed rows, so two concurrent inserts would otherwise not see each other. Taken after the
  -- assignment and group locks by the functions that take those, and re-entrant within a transaction.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(pg_catalog.format('assignment_group_name:%s', NEW.assignment_id), 0)
  );

  -- An active group already has exactly this name. This is copy_groups_from_assignment's INSERT ... ON CONFLICT
  -- (assignment_id, name), whose BEFORE INSERT trigger runs before Postgres finds the existing row. That row is
  -- only updated, so it needs no new slug and its name is not judged again: a new slug might not fit, and the
  -- name can be older than the rules below. A plain insert of a duplicate name still fails on
  -- unique_active_assignment_group_name.
  IF TG_OP = 'INSERT' AND NEW.archived_at IS NULL THEN
    SELECT ag.repo_slug INTO v_existing_slug
    FROM public.assignment_groups ag
    WHERE ag.assignment_id = NEW.assignment_id AND ag.name = NEW.name AND ag.archived_at IS NULL;
    IF FOUND THEN
      NEW.repo_slug := v_existing_slug;
      RETURN NEW;
    END IF;
  END IF;

  SELECT a.repo_mode::text INTO v_repo_mode FROM public.assignments a WHERE a.id = NEW.assignment_id;

  -- The name rules protect repository names, so they do not apply where no repository is ever created: `---`
  -- is a fine name for a group that submits on paper. They are not applied again if the assignment changes
  -- mode later; repo_slug is always usable.
  IF v_repo_mode NOT IN ('none', 'no_submission') AND NEW.archived_at IS NULL THEN
    v_sanitized := public.try_sanitize_repo_name_component(NEW.name);
    IF v_sanitized IS NULL THEN
      RAISE EXCEPTION 'Group name "%" cannot be used: a group name needs at least one letter or number in it. This group''s repository is named after it, and GitHub will not accept a name made only of dashes, underscores or dots. Pick a different name for the group.', NEW.name
        USING ERRCODE = 'check_violation';
    END IF;

    -- Skip a sibling with exactly this name, for a rename. unique_active_assignment_group_name rejects it.
    FOR r IN
      SELECT ag.name
      FROM public.assignment_groups ag
      WHERE ag.assignment_id = NEW.assignment_id
        AND ag.archived_at IS NULL
        AND ag.id IS DISTINCT FROM NEW.id
        AND ag.name IS DISTINCT FROM NEW.name
    LOOP
      v_other := public.try_sanitize_repo_name_component(r.name);
      IF lower(v_other) = lower(v_sanitized) THEN
        RAISE EXCEPTION 'Group name "%" is too similar to the existing group "%" on this assignment. GitHub ignores capitalization and treats repeated dashes as one, so both group names turn into the same repository name ("%") and only one of the two groups could ever get its repository. Rename one of them so they differ by a letter or a number, not only by punctuation or capitalization.', NEW.name, r.name, v_sanitized
          USING ERRCODE = 'unique_violation';
      END IF;
    END LOOP;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Whatever the caller sent is replaced.
    NEW.repo_slug := public.allocate_assignment_group_repo_slug(NEW.assignment_id, NEW.id, NEW.name);
  END IF;

  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.validate_assignment_group_name() IS
  'Reject an assignment group name that cannot become a repository name: one that sanitize_repo_name_component() empties, or one that normalizes to the same component as another active group in the assignment (ignoring case, as GitHub does). Chooses repo_slug on insert.';

DROP TRIGGER IF EXISTS validate_assignment_group_name ON public.assignment_groups;
CREATE TRIGGER validate_assignment_group_name
  BEFORE INSERT OR UPDATE OF name ON public.assignment_groups
  FOR EACH ROW EXECUTE FUNCTION public.validate_assignment_group_name();

-- ---------------------------------------------------------------------------------------------
-- 3. Lifecycle guards
-- ---------------------------------------------------------------------------------------------
-- Replaces assignment_groups_keep_assignment_and_class (20261122210600_groups_by_capability.sql).
-- SECURITY INVOKER on purpose: current_user is then the role running the statement, which is the
-- function owner inside a SECURITY DEFINER function and the API role for a direct write. The setting
-- alone is not proof, because a client might be able to set it.
CREATE OR REPLACE FUNCTION public.assignment_groups_lifecycle_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_lifecycle_write boolean :=
    coalesce(current_setting('pawtograder.allow_group_lifecycle_write', true), '') = 'on'
    AND current_user NOT IN ('anon', 'authenticated', 'service_role', 'authenticator');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF (NEW.archived_at IS NOT NULL OR NEW.archived_reason IS NOT NULL) AND NOT v_lifecycle_write THEN
      RAISE EXCEPTION 'A new group cannot be created archived' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  -- A group keeps its assignment and class: its memberships carry the assignment too, and nothing makes the
  -- two match.
  IF NEW.assignment_id IS DISTINCT FROM OLD.assignment_id OR NEW.class_id IS DISTINCT FROM OLD.class_id THEN
    RAISE EXCEPTION 'group % can''t move to another assignment or class', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.repo_slug IS DISTINCT FROM OLD.repo_slug THEN
    RAISE EXCEPTION 'the repository slug of group % can''t change', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.archived_at IS DISTINCT FROM OLD.archived_at OR NEW.archived_reason IS DISTINCT FROM OLD.archived_reason)
     AND NOT v_lifecycle_write THEN
    RAISE EXCEPTION 'group % can''t be archived or restored directly', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assignment_groups_lifecycle_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assignment_groups_keep_assignment_and_class ON public.assignment_groups;
DROP FUNCTION IF EXISTS public.assignment_groups_keep_assignment_and_class();
DROP TRIGGER IF EXISTS assignment_groups_lifecycle_guard ON public.assignment_groups;
CREATE TRIGGER assignment_groups_lifecycle_guard
  BEFORE INSERT OR UPDATE ON public.assignment_groups
  FOR EACH ROW EXECUTE FUNCTION public.assignment_groups_lifecycle_guard();

-- No one joins an archived group. The assignment is locked before the group, as every other group writer does:
-- the membership's foreign key would otherwise lock it after the group, and deleting the assignment takes the
-- two in the opposite order. FOR KEY SHARE is the lock the foreign key takes. The group lock orders the check against archiving, which holds FOR UPDATE.
-- FOR NO KEY UPDATE rather than FOR SHARE: forgejo_groups_need_grants takes that lock after the insert, and
-- two joins that both held FOR SHARE would deadlock upgrading to it.
CREATE OR REPLACE FUNCTION public.assignment_groups_members_require_active_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_archived_at timestamptz;
BEGIN
  PERFORM 1 FROM public.assignments a WHERE a.id = NEW.assignment_id FOR KEY SHARE;
  SELECT ag.archived_at INTO v_archived_at
  FROM public.assignment_groups ag WHERE ag.id = NEW.assignment_group_id
  FOR NO KEY UPDATE;
  IF v_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Assignment group % is archived and can''t take members', NEW.assignment_group_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- A caller can't name someone else. Service-role writers have no auth.uid() and may supply one.
  IF TG_OP = 'INSERT' AND auth.uid() IS NOT NULL THEN
    NEW.added_by_user_id := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assignment_groups_members_require_active_group() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS assignment_groups_members_require_active_group ON public.assignment_groups_members;
CREATE TRIGGER assignment_groups_members_require_active_group
  BEFORE INSERT OR UPDATE ON public.assignment_groups_members
  FOR EACH ROW EXECUTE FUNCTION public.assignment_groups_members_require_active_group();

-- Invitations and join requests never reach the Forgejo lock, so FOR SHARE is enough. The assignment first, as
-- above; an invitation has no assignment_id of its own, so it comes from the group.
-- Rejecting or withdrawing a request takes neither lock. The UPDATE holds the request by the time this runs, while
-- approving, archiving and deleting the assignment lock the request last, so waiting for them here would deadlock. It
-- needs no lock either: such a request never lets anyone in, and archiving deletes only the ones still pending, which
-- it checks again after waiting for the request.
CREATE OR REPLACE FUNCTION public.assignment_group_requests_require_active_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_archived_at timestamptz;
BEGIN
  -- Decided join requests of an archived group stay, and merging two enrollments of a student changes the
  -- profile on them. Only a new or changed decision is refused.
  IF TG_OP = 'UPDATE' AND NEW.assignment_group_id = OLD.assignment_group_id
     AND to_jsonb(NEW)->>'status' IS NOT DISTINCT FROM to_jsonb(OLD)->>'status' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.assignment_group_id = OLD.assignment_group_id
     AND to_jsonb(NEW)->>'status' IN ('rejected', 'withdrawn') THEN
    SELECT ag.archived_at INTO v_archived_at
    FROM public.assignment_groups ag WHERE ag.id = NEW.assignment_group_id;
  ELSE
    PERFORM 1 FROM public.assignments a
    WHERE a.id = (SELECT ag.assignment_id FROM public.assignment_groups ag WHERE ag.id = NEW.assignment_group_id)
    FOR KEY SHARE;
    SELECT ag.archived_at INTO v_archived_at
    FROM public.assignment_groups ag WHERE ag.id = NEW.assignment_group_id
    FOR SHARE;
  END IF;
  IF v_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Assignment group % is archived and can''t be joined', NEW.assignment_group_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assignment_group_requests_require_active_group() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS assignment_group_invitations_require_active_group ON public.assignment_group_invitations;
CREATE TRIGGER assignment_group_invitations_require_active_group
  BEFORE INSERT OR UPDATE ON public.assignment_group_invitations
  FOR EACH ROW EXECUTE FUNCTION public.assignment_group_requests_require_active_group();
DROP TRIGGER IF EXISTS assignment_group_join_request_require_active_group ON public.assignment_group_join_request;
CREATE TRIGGER assignment_group_join_request_require_active_group
  BEFORE INSERT OR UPDATE ON public.assignment_group_join_request
  FOR EACH ROW EXECUTE FUNCTION public.assignment_group_requests_require_active_group();

-- Whether a submission's group is archived, for reads and filters. It reads the statement's snapshot, so a
-- writer that depends on the answer uses _lock_submission_group_is_archived instead. SECURITY DEFINER, because
-- the caller may not be allowed to see the submission. Clients need EXECUTE: the release functions run as them.
CREATE OR REPLACE FUNCTION public._submission_in_archived_group(p_submission_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.submissions s
    JOIN public.assignment_groups ag ON ag.id = s.assignment_group_id
    WHERE s.id = p_submission_id AND ag.archived_at IS NOT NULL
  );
$$;
REVOKE ALL ON FUNCTION public._submission_in_archived_group(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._submission_in_archived_group(bigint) TO authenticated, service_role;

-- The same answer for a writer: locks the group first, so archiving it waits for this transaction, or this
-- waits for the archiving and then sees it. Taking the lock returns the newest version of the group's row, not
-- the one in the statement's snapshot. VOLATILE, because a STABLE function cannot lock rows.
CREATE OR REPLACE FUNCTION public._lock_submission_group_is_archived(p_submission_id bigint)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_archived_at timestamptz;
BEGIN
  SELECT ag.archived_at INTO v_archived_at
  FROM public.submissions s
  JOIN public.assignment_groups ag ON ag.id = s.assignment_group_id
  WHERE s.id = p_submission_id
  FOR KEY SHARE OF ag;
  RETURN v_archived_at IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public._lock_submission_group_is_archived(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lock_submission_group_is_archived(bigint) TO authenticated, service_role;

-- For a statement that writes the reviews of many groups: takes the same lock on every active group of the
-- assignment, by id, before any review row is locked. The statement that follows then skips the groups that
-- were archived meanwhile, instead of failing on one of them halfway.
CREATE OR REPLACE FUNCTION public._lock_assignment_groups_for_review_write(p_assignment_id bigint)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT 1 FROM public.assignment_groups ag
  WHERE ag.assignment_id = p_assignment_id AND ag.archived_at IS NULL
  ORDER BY ag.id
  FOR KEY SHARE;
$$;
REVOKE ALL ON FUNCTION public._lock_assignment_groups_for_review_write(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lock_assignment_groups_for_review_write(bigint) TO authenticated, service_role;

-- Reviews, comments and regrade requests of an archived group's submissions don't change.
-- SECURITY INVOKER for the reason given at assignment_groups_lifecycle_guard. The functions that set the
-- exemption delete the data for good (an assignment, a rejected submission, a rubric check) or merge two
-- enrollments of one student.
CREATE OR REPLACE FUNCTION public.archived_group_review_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_archived boolean;
BEGIN
  v_archived := CASE TG_OP
    WHEN 'INSERT' THEN public._lock_submission_group_is_archived(NEW.submission_id)
    WHEN 'DELETE' THEN public._lock_submission_group_is_archived(OLD.submission_id)
    ELSE public._lock_submission_group_is_archived(OLD.submission_id)
         OR (NEW.submission_id IS DISTINCT FROM OLD.submission_id
             AND public._lock_submission_group_is_archived(NEW.submission_id))
  END;
  IF v_archived
     AND NOT (coalesce(current_setting('pawtograder.allow_archived_review_delete', true), '') = 'on'
              AND current_user NOT IN ('anon', 'authenticated', 'service_role', 'authenticator'))
     -- An update that changes nothing is harmless.
     AND NOT (TG_OP = 'UPDATE' AND to_jsonb(NEW) = to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'Submission % belongs to an archived group, so its reviews, comments and regrade requests can''t change',
      CASE WHEN TG_OP = 'INSERT' THEN NEW.submission_id ELSE OLD.submission_id END
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
REVOKE ALL ON FUNCTION public.archived_group_review_guard() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['submission_reviews', 'submission_file_comments', 'submission_comments',
                                 'submission_artifact_comments', 'submission_regrade_requests']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS archived_group_review_guard ON public.%I', v_table);
    EXECUTE format('CREATE TRIGGER archived_group_review_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
                   'FOR EACH ROW EXECUTE FUNCTION public.archived_group_review_guard()', v_table);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. Dissolving, leaving and moving
-- ---------------------------------------------------------------------------------------------
-- enqueue_github_sync_repo_permissions: from 20261224150000_assignment_repo_source_guards.sql. A GitHub repository
-- stored without its owner now counts as being on GitHub, by the rule the worker finds its row with
-- (findGitHubRepositoryByName). Otherwise a Forgejo repository with its full name suppressed the sync, and the former
-- members of an archived group kept their access.
CREATE OR REPLACE FUNCTION public.enqueue_github_sync_repo_permissions(p_class_id bigint, p_org text, p_repo text, p_course_slug text, p_github_usernames text[], p_debug_id text DEFAULT NULL::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  log_id bigint; message_id bigint;
  v_full_name text := case when strpos(p_repo, '/') > 0 then p_repo else p_org || '/' || p_repo end;
begin
  -- GitHubWrapper treats a supplied owner/name as authoritative, regardless of p_org.
  -- Skip only a name that is on another host and not on GitHub: a name is unique per provider.
  if exists (select 1 from public.repositories where class_id = p_class_id and repository = v_full_name
                and git_provider <> 'github')
     and not exists (select 1 from public.repositories where class_id = p_class_id and repository = v_full_name
                and git_provider = 'github')
     -- A name without an owner is in the class's organization.
     and not exists (select 1 from public.repositories r join public.classes c on c.id = r.class_id
                where r.class_id = p_class_id and r.git_provider = 'github'
                  and r.repository = substring(v_full_name from position('/' in v_full_name) + 1)
                  and lower(c.github_org) = lower(split_part(v_full_name, '/', 1))) then
    return null;
  end if;
  -- #1282: a repository that is not ready and that nothing can create will never exist on GitHub. The worker
  -- requeues its permission sync as "not ready" until it is dead-lettered, once per group change.
  if exists (
    select 1 from public.repositories r join public.assignments a on a.id = r.assignment_id
     where r.class_id = p_class_id and r.repository = v_full_name and r.git_provider = 'github' and not r.is_github_ready
       and (a.repo_mode in ('none', 'no_submission')
            or not public.assignment_has_repo_source(a.repo_mode, a.template_repo, a.source_assignment_id))
  ) then
    return null;
  end if;
  insert into public.api_gateway_calls(method, status_code, class_id, debug_id) values ('sync_repo_permissions', 0, p_class_id, p_debug_id)
  returning id into log_id;
  select pgmq_public.send('async_calls', jsonb_build_object( 'method', 'sync_repo_permissions', 'class_id', p_class_id,
      'debug_id', p_debug_id, 'log_id', log_id, 'args', jsonb_build_object( 'org', p_org, 'repo', p_repo,
        'courseSlug', p_course_slug, 'githubUsernames', p_github_usernames ) )) into message_id;
  return message_id;
end;
$function$;
REVOKE ALL ON FUNCTION public.enqueue_github_sync_repo_permissions(bigint, text, text, text, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_github_sync_repo_permissions(bigint, text, text, text, text[], text) TO service_role;

-- Queues one collaborator sync per GitHub repository of the group, with its current members. A group with
-- no members syncs to an empty list, which removes every student.
CREATE OR REPLACE FUNCTION public._sync_assignment_group_repo_permissions(p_group_id bigint, p_debug_id text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_repo record;
  v_usernames text[];
  v_queued integer := 0;
BEGIN
  SELECT coalesce(array_agg(DISTINCT u.github_username), '{}') INTO v_usernames
  FROM public.assignment_groups_members m
  JOIN public.user_roles ur ON ur.private_profile_id = m.profile_id AND ur.class_id = m.class_id
  JOIN public.users u ON u.user_id = ur.user_id
  WHERE m.assignment_group_id = p_group_id
    AND ur.role = 'student' AND NOT ur.disabled AND ur.github_org_confirmed = true
    AND coalesce(u.github_username, '') <> '';

  FOR v_repo IN
    -- A name without an owner is in the class's organization.
    SELECT r.class_id, c.slug,
           CASE WHEN position('/' in r.repository) > 0 THEN r.repository
                ELSE c.github_org || '/' || r.repository END AS repository
    FROM public.repositories r
    JOIN public.classes c ON c.id = r.class_id
    WHERE r.assignment_group_id = p_group_id AND r.git_provider = 'github'
      AND coalesce(r.repository, '') <> ''
      AND (position('/' in r.repository) > 0 OR coalesce(c.github_org, '') <> '')
    ORDER BY r.id
  LOOP
    IF public.enqueue_github_sync_repo_permissions(
         v_repo.class_id, split_part(v_repo.repository, '/', 1),
         -- Everything after the first slash; the name itself can contain one.
         substring(v_repo.repository from position('/' in v_repo.repository) + 1),
         v_repo.slug, v_usernames, p_debug_id
       ) IS NOT NULL THEN
      v_queued := v_queued + 1;
    END IF;
  END LOOP;
  RETURN v_queued;
END;
$$;
REVOKE ALL ON FUNCTION public._sync_assignment_group_repo_permissions(bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._sync_assignment_group_repo_permissions(bigint, text) TO service_role;

-- What sync_repos_after_assignment_group_change does per row, for callers that suppressed it: creates the
-- repositories a released GitHub group assignment is missing.
CREATE OR REPLACE FUNCTION public._create_missing_repos_after_group_change(p_class_id bigint, p_assignment_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.assignments a
    JOIN public.classes c ON c.id = a.class_id
    WHERE a.id = p_assignment_id AND a.class_id = p_class_id
      AND a.group_config IN ('groups', 'both')
      AND a.git_provider = 'github' AND c.github_org IS NOT NULL
      AND coalesce(a.template_repo, '') <> ''
      AND a.release_date <= now()
  ) THEN
    PERFORM public.create_all_repos_for_assignment_internal(p_class_id, p_assignment_id, false);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._create_missing_repos_after_group_change(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._create_missing_repos_after_group_change(bigint, bigint) TO service_role;

-- The one place a group ends. Archives it when anything refers to its history, deletes it otherwise.
-- Callers authorize, lock the assignment first, and pass the members the group had before they removed
-- them. Returns 'archived', 'deleted', 'not_empty' or 'already_archived'.
CREATE OR REPLACE FUNCTION public.dissolve_or_archive_empty_assignment_group(
  p_group_id bigint,
  p_reason text,
  p_former_member_ids uuid[] DEFAULT '{}',
  p_actor_user_id uuid DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group public.assignment_groups%ROWTYPE;
  v_former uuid[] := coalesce(p_former_member_ids, '{}');
  v_previous_setting text;
  v_has_history boolean;
  -- Only leaving a group passes 'empty'. The ids are those of 20261229130000_leave_github_assignment_group.sql.
  v_leave_debug_id text := CASE WHEN p_reason = 'empty' THEN 'assignment-group-leave-' || p_group_id::text END;
  v_repo record;
BEGIN
  SELECT * INTO v_group FROM public.assignment_groups ag WHERE ag.id = p_group_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment group % not found', p_group_id USING ERRCODE = 'no_data_found';
  END IF;
  IF v_group.archived_at IS NOT NULL THEN
    RETURN 'already_archived';
  END IF;
  IF EXISTS (SELECT 1 FROM public.assignment_groups_members m WHERE m.assignment_group_id = p_group_id) THEN
    RETURN 'not_empty';
  END IF;
  -- The group ends here, so wait for the writers of its reviews. Not before the check above: a group that stays
  -- has its reviews recalculated at commit, which would deadlock with a grader who waits for this lock.
  PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = p_group_id FOR UPDATE;

  v_has_history := EXISTS (SELECT 1 FROM public.submissions s WHERE s.assignment_group_id = p_group_id)
     OR EXISTS (SELECT 1 FROM public.submissions s JOIN public.repositories r ON r.id = s.repository_id
                WHERE r.assignment_group_id = p_group_id)
     OR EXISTS (SELECT 1 FROM public.assignment_group_transitions t WHERE t.source_group_ids @> ARRAY[p_group_id])
     OR EXISTS (SELECT 1 FROM public.assignment_group_transitions t WHERE t.target_group_ids @> ARRAY[p_group_id])
     OR EXISTS (SELECT 1 FROM public.assignment_due_date_exceptions e WHERE e.assignment_group_id = p_group_id)
     -- A fork records its upstream by name only. Deleting this group would free the name for a new group, whose
     -- repository the fork would then be created from or synced with.
     OR EXISTS (SELECT 1 FROM public.repositories upstream
                JOIN public.repositories downstream
                  ON lower(downstream.fork_upstream_repository) = lower(upstream.repository)
                 AND downstream.fork_upstream_repository IS NOT NULL
                 AND downstream.id <> upstream.id
                WHERE upstream.assignment_group_id = p_group_id);

  IF NOT v_has_history THEN
    BEGIN
      DELETE FROM public.assignment_group_invitations WHERE assignment_group_id = p_group_id;
      DELETE FROM public.assignment_group_join_request WHERE assignment_group_id = p_group_id;
      FOR v_repo IN
        SELECT r.id, r.class_id, r.git_provider,
               CASE WHEN position('/' in r.repository) > 0 THEN r.repository
                    ELSE c.github_org || '/' || nullif(r.repository, '') END AS repository
        FROM public.repositories r
        JOIN public.classes c ON c.id = r.class_id
        WHERE r.assignment_group_id = p_group_id
        ORDER BY r.id
      LOOP
        IF v_repo.git_provider = 'github' AND v_repo.repository LIKE '_%/_%' THEN
          -- On the queue that creates repositories, so that the archiving can't overtake a create of the same name (D3).
          PERFORM public.enqueue_github_archive_repo(
            v_repo.class_id, split_part(v_repo.repository, '/', 1),
            substring(v_repo.repository from position('/' in v_repo.repository) + 1),
            coalesce(v_leave_debug_id, 'dissolve-group-' || p_group_id::text),
            -- Without the host, a Forgejo repository of the same full name would stop the archiving of one that is
            -- stored without its owner.
            'github'
          );
        END IF;
        -- A Forgejo repository is queued for archiving by the repositories delete trigger.
        PERFORM public.delete_repository_rows(ARRAY[v_repo.id]);
      END LOOP;
      DELETE FROM public.assignment_groups WHERE id = p_group_id;
      RETURN 'deleted';
    EXCEPTION WHEN foreign_key_violation THEN
      -- A submission inserted meanwhile, or another reference that isn't checked above, needs the group or its
      -- repository. What this block did is undone, the queued archiving of the repository too. Archive the group.
      NULL;
    END;
  END IF;

  -- Before the group is archived: the guards on these two tables refuse writes afterwards. Decided join
  -- requests stay as history.
  DELETE FROM public.assignment_group_invitations WHERE assignment_group_id = p_group_id;
  DELETE FROM public.assignment_group_join_request WHERE assignment_group_id = p_group_id AND status = 'pending';

  INSERT INTO public.assignment_group_archive_snapshots
    (assignment_group_id, class_id, assignment_id, former_member_profile_ids, archived_at, archived_reason, actor_user_id)
  VALUES (p_group_id, v_group.class_id, v_group.assignment_id,
          ARRAY(SELECT DISTINCT f FROM unnest(v_former) f WHERE f IS NOT NULL ORDER BY f),
          now(), p_reason, p_actor_user_id);

  v_previous_setting := coalesce(current_setting('pawtograder.allow_group_lifecycle_write', true), '');
  PERFORM set_config('pawtograder.allow_group_lifecycle_write', 'on', true);
  UPDATE public.assignment_groups SET archived_at = now(), archived_reason = p_reason WHERE id = p_group_id;
  PERFORM set_config('pawtograder.allow_group_lifecycle_write', v_previous_setting, true);

  PERFORM public._sync_assignment_group_repo_permissions(p_group_id,
    coalesce(v_leave_debug_id, 'archive-group-' || p_group_id::text));
  -- Forgejo: the membership delete trigger has queued these already; the upsert repeats that safely for a
  -- caller whose former members left earlier.
  PERFORM public.forgejo_group_members_left(
    array_fill(p_group_id, ARRAY[cardinality(v_former)]), v_former
  );
  RETURN 'archived';
END;
$$;
REVOKE ALL ON FUNCTION public.dissolve_or_archive_empty_assignment_group(bigint, text, uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dissolve_or_archive_empty_assignment_group(bigint, text, uuid[], uuid) TO service_role;

-- The groups the backfill in section 2 archived get what the function above does for a group it archives:
-- pending invitations and requests are removed, and their former members lose access to the repository. It
-- runs here because the helpers are defined above. A group whose departed members the audit log no longer
-- covers has nobody to name to Forgejo; GitHub gets an empty list, which removes every student.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT snap.assignment_group_id, snap.former_member_profile_ids
    FROM public.assignment_group_archive_snapshots snap
    -- Written by this transaction.
    WHERE snap.created_at = now() AND snap.archived_reason = 'empty'
    ORDER BY snap.assignment_group_id
  LOOP
    DELETE FROM public.assignment_group_invitations WHERE assignment_group_id = r.assignment_group_id;
    DELETE FROM public.assignment_group_join_request
    WHERE assignment_group_id = r.assignment_group_id AND status = 'pending';
    PERFORM public._sync_assignment_group_repo_permissions(
      r.assignment_group_id, 'archive-group-backfill-' || r.assignment_group_id::text
    );
    IF cardinality(r.former_member_profile_ids) > 0 THEN
      PERFORM public.forgejo_group_members_left(
        array_fill(r.assignment_group_id, ARRAY[cardinality(r.former_member_profile_ids)]), r.former_member_profile_ids
      );
    END IF;
  END LOOP;
END;
$$;

-- The body both leave functions share, without authorization. NULL when the membership is gone.
CREATE OR REPLACE FUNCTION public._leave_assignment_group(p_membership_id bigint, p_actor_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_assignment_id bigint;
  v_group_id bigint;
  v_former uuid[];
  v_outcome text;
BEGIN
  SELECT m.assignment_id, m.assignment_group_id INTO v_assignment_id, v_group_id
  FROM public.assignment_groups_members m WHERE m.id = p_membership_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- The assignment first, in the same order as assignment deletion. The group lock orders the last-member
  -- check against joins and other departures.
  PERFORM 1 FROM public.assignments a WHERE a.id = v_assignment_id FOR SHARE;
  PERFORM 1 FROM public.assignment_groups g
  WHERE g.id = v_group_id AND g.assignment_id = v_assignment_id AND g.archived_at IS NULL
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    -- Archived meanwhile: its members are gone, and nothing about it changes any more.
    RETURN NULL;
  END IF;

  SELECT coalesce(array_agg(m.profile_id ORDER BY m.profile_id), '{}') INTO v_former
  FROM public.assignment_groups_members m WHERE m.assignment_group_id = v_group_id;

  DELETE FROM public.assignment_groups_members m
  WHERE m.id = p_membership_id AND m.assignment_group_id = v_group_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_outcome := public.dissolve_or_archive_empty_assignment_group(v_group_id, 'empty', v_former, p_actor_user_id);
  IF v_outcome = 'not_empty' THEN
    PERFORM public._sync_assignment_group_repo_permissions(v_group_id, 'assignment-group-leave-' || v_group_id::text);
  END IF;
  RETURN jsonb_build_object(
    'assignment_id', v_assignment_id,
    'assignment_group_id', v_group_id,
    'group_outcome', v_outcome
  );
END;
$$;
REVOKE ALL ON FUNCTION public._leave_assignment_group(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._leave_assignment_group(bigint, uuid) TO service_role;

-- A student leaves their group. GitHub and Forgejo alike.
CREATE OR REPLACE FUNCTION public.leave_assignment_group(p_membership_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_deadline timestamptz;
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The assignment stays locked from here, so its deadline can't move under the check.
  SELECT a.group_formation_deadline INTO v_deadline
  FROM public.assignment_groups_members m
  JOIN public.user_roles ur ON ur.private_profile_id = m.profile_id AND ur.class_id = m.class_id
  JOIN public.assignments a ON a.id = m.assignment_id
  WHERE m.id = p_membership_id AND ur.user_id = auth.uid() AND NOT ur.disabled
  FOR SHARE OF a;
  IF NOT FOUND THEN
    -- The same answer whether the membership is someone else's or does not exist. The hint tells it apart from a
    -- privilege that is missing in the database, which has the same code.
    RAISE EXCEPTION 'You are not a member of this group'
      USING ERRCODE = 'insufficient_privilege', HINT = 'assignment_group_membership_not_found';
  END IF;
  IF v_deadline < now() THEN
    RAISE EXCEPTION 'Group formation deadline has passed' USING ERRCODE = 'check_violation';
  END IF;

  v_result := public._leave_assignment_group(p_membership_id, auth.uid());
  IF v_result IS NULL THEN
    RAISE EXCEPTION 'You are not a member of this group'
      USING ERRCODE = 'insufficient_privilege', HINT = 'assignment_group_membership_not_found';
  END IF;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.leave_assignment_group(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_assignment_group(bigint) TO authenticated, service_role;

-- leave_forgejo_assignment_group: from 20261123170300_forgejo_archive_review_fixes.sql, and
-- leave_github_assignment_group: from 20261229130000_leave_github_assignment_group.sql. Kept for the
-- assignment-group-leave edge function until the version that calls leave_assignment_group is deployed. The last
-- member leaving a Forgejo group used to queue the repository for archiving even when it had submissions.
-- The GitHub rules (D2) are those of _leave_assignment_group: a group with members left syncs their access, an
-- emptied group without history is deleted and its repository queued for archiving, and one with history keeps its
-- row and repository, with nobody left to push. Such a group is now archived as well, so it can't be joined again.
CREATE OR REPLACE FUNCTION public.leave_forgejo_assignment_group(p_membership_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.assignment_groups_members m
    JOIN public.assignments a ON a.id = m.assignment_id
    WHERE m.id = p_membership_id AND a.git_provider = 'forgejo'
  ) THEN
    RETURN false;
  END IF;
  RETURN public._leave_assignment_group(p_membership_id, NULL) IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.leave_forgejo_assignment_group(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leave_forgejo_assignment_group(bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.leave_github_assignment_group(p_membership_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.assignment_groups_members m
    JOIN public.assignments a ON a.id = m.assignment_id
    WHERE m.id = p_membership_id AND a.git_provider = 'github'
  ) THEN
    RETURN false;
  END IF;
  RETURN public._leave_assignment_group(p_membership_id, NULL) IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.leave_github_assignment_group(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leave_github_assignment_group(bigint) TO service_role;
COMMENT ON FUNCTION public.leave_github_assignment_group(bigint) IS
  'Atomically removes a member from an active GitHub assignment group (D2), through _leave_assignment_group: deletes an emptied group with no history (and enqueues archive_repo_and_lock), archives one with history (and enqueues sync_repo_permissions with an empty list, no archive), and syncs remaining members otherwise. service_role only.';

-- accept_assignment_group_invitation and approve_assignment_group_join_request: from
-- 20261230140600_atomic_assignment_group_invitation_accept.sql, which describes their results and lock order. Three
-- changes: both refuse an archived group with {"ok": false, "error": "group_archived"}, checked under the group lock;
-- both record who added the member in added_by_user_id, because their caller is the service role; and both lock the
-- group FOR NO KEY UPDATE instead of FOR UPDATE. That still makes every join, departure and archiving of the group
-- wait, so the count can't go stale. But the group stays, and with FOR UPDATE a grader who is saving its review
-- would deadlock with the recalculation at commit (see the lock order at the top).
create or replace function public.accept_assignment_group_invitation(
  p_invitation_id bigint,
  p_profile_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_group_id bigint;
  v_assignment_id bigint;
  v_invitation public.assignment_group_invitations%rowtype;
  v_group public.assignment_groups%rowtype;
  v_max_group_size integer;
  v_member_count integer;
  v_member_id bigint;
  v_constraint text;
begin
  -- Resolve group and assignment without taking row locks so we can lock assignments first.
  select i.assignment_group_id, g.assignment_id
  into v_group_id, v_assignment_id
  from public.assignment_group_invitations i
  join public.assignment_groups g on g.id = i.assignment_group_id
  where i.id = p_invitation_id
    and i.invitee = p_profile_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Lock the assignment row FOR SHARE first, matching delete_assignment_with_all_data (FOR UPDATE) and
  -- leave_forgejo_assignment_group (FOR SHARE), so assignment deletion cannot AB/BA deadlock with group
  -- admission. Holding FOR SHARE also pins max_group_size for this transaction.
  select a.max_group_size into v_max_group_size
  from public.assignments a
  where a.id = v_assignment_id
  for share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- Every accept, approval, or departure for this group queues behind this lock, so the count below cannot
  -- go stale before the insert commits. Re-verify assignment_id under the lock.
  select * into v_group
  from public.assignment_groups
  where id = v_group_id
    and assignment_id = v_assignment_id
  for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  -- The lock returned the group's newest row, so this sees an archiving that committed while it waited.
  if v_group.archived_at is not null then
    return jsonb_build_object('ok', false, 'error', 'group_archived');
  end if;

  -- Re-read and lock the invitation under the group lock. A concurrent accept of the same invitation may have
  -- consumed it, and an inviter revoking it (a plain DELETE) either committed first, so no row comes back, or
  -- now waits for this transaction to commit.
  select * into v_invitation
  from public.assignment_group_invitations
  where id = p_invitation_id
    and invitee = p_profile_id
    and assignment_group_id = v_group.id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invitation_not_found');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_group_id = v_group.id
      and profile_id = p_profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_member');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_id = v_group.assignment_id
      and profile_id = p_profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
  end if;

  select count(*) into v_member_count
  from public.assignment_groups_members
  where assignment_group_id = v_group.id;

  -- NULL means unbounded; any non-null max_group_size (including 0) is a hard cap.
  if v_max_group_size is not null and v_member_count >= v_max_group_size then
    return jsonb_build_object(
      'ok', false,
      'error', 'group_full',
      'member_count', v_member_count,
      'max_group_size', v_max_group_size
    );
  end if;

  begin
    insert into public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by, added_by_user_id)
    values (v_group.id, p_profile_id, v_group.assignment_id, v_group.class_id, v_invitation.inviter,
            -- The student who accepts the invitation adds themselves.
            (select ur.user_id from public.user_roles ur
             where ur.private_profile_id = p_profile_id and ur.class_id = v_group.class_id))
    returning id into v_member_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'unique_assignment_group_member' then
        return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
      end if;
      raise;
  end;

  -- The row lock above means this always deletes one row. If it ever does not, raise so the membership insert
  -- rolls back with it instead of admitting a student whose invitation is gone.
  delete from public.assignment_group_invitations where id = p_invitation_id;
  if not found then
    raise exception 'invitation % disappeared while it was locked', p_invitation_id;
  end if;

  return jsonb_build_object('ok', true, 'member_id', v_member_id);
end;
$$;
revoke all on function public.accept_assignment_group_invitation(bigint, uuid) from public, anon, authenticated;
grant execute on function public.accept_assignment_group_invitation(bigint, uuid) to service_role;

create or replace function public.approve_assignment_group_join_request(
  p_join_request_id bigint,
  p_class_id bigint,
  p_decision_maker uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_group_id bigint;
  v_assignment_id bigint;
  v_request public.assignment_group_join_request%rowtype;
  v_group public.assignment_groups%rowtype;
  v_max_group_size integer;
  v_member_count integer;
  v_member_id bigint;
  v_constraint text;
begin
  -- Resolve group and assignment without taking row locks so we can lock assignments first.
  select r.assignment_group_id, g.assignment_id
  into v_group_id, v_assignment_id
  from public.assignment_group_join_request r
  join public.assignment_groups g on g.id = r.assignment_group_id
  where r.id = p_join_request_id
    and r.class_id = p_class_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- Lock the assignment row FOR SHARE first, matching delete_assignment_with_all_data (FOR UPDATE) and
  -- leave_forgejo_assignment_group (FOR SHARE), so assignment deletion cannot AB/BA deadlock with join
  -- approval. Holding FOR SHARE also pins max_group_size for this transaction.
  select a.max_group_size into v_max_group_size
  from public.assignments a
  where a.id = v_assignment_id
  for share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- Same lock accept_assignment_group_invitation takes, so approvals, invitation accepts, and departures for
  -- one group queue behind each other and the count below cannot go stale before the insert commits.
  -- Re-verify assignment_id and class_id under the lock.
  select * into v_group
  from public.assignment_groups
  where id = v_group_id
    and assignment_id = v_assignment_id
    and class_id = p_class_id
  for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;

  -- As in accept_assignment_group_invitation. Before the membership check: an archived group has no members.
  if v_group.archived_at is not null then
    return jsonb_build_object('ok', false, 'error', 'group_archived');
  end if;

  -- Re-read and lock the join request under the group lock. A concurrent approval, rejection or withdrawal
  -- either committed first, so the status below is no longer pending, or waits for this transaction.
  select * into v_request
  from public.assignment_group_join_request
  where id = p_join_request_id
    and class_id = p_class_id
    and assignment_group_id = v_group.id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_found');
  end if;
  if v_request.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'join_request_not_pending', 'status', v_request.status);
  end if;

  -- Lock the approver's membership row so assignment-group-leave cannot delete it between this check and
  -- commit. FOR KEY SHARE conflicts with DELETE; if a leave committed first, the row is gone and this
  -- returns not_group_member.
  perform 1
  from public.assignment_groups_members
  where assignment_group_id = v_group.id
    and profile_id = p_decision_maker
  for key share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_group_member');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_group_id = v_group.id
      and profile_id = v_request.profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_member');
  end if;

  if exists (
    select 1
    from public.assignment_groups_members
    where assignment_id = v_group.assignment_id
      and profile_id = v_request.profile_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
  end if;

  select count(*) into v_member_count
  from public.assignment_groups_members
  where assignment_group_id = v_group.id;

  -- NULL means unbounded; any non-null max_group_size (including 0) is a hard cap.
  if v_max_group_size is not null and v_member_count >= v_max_group_size then
    return jsonb_build_object(
      'ok', false,
      'error', 'group_full',
      'member_count', v_member_count,
      'max_group_size', v_max_group_size
    );
  end if;

  begin
    insert into public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by, added_by_user_id)
    values (v_group.id, v_request.profile_id, v_group.assignment_id, v_group.class_id, p_decision_maker,
            (select ur.user_id from public.user_roles ur
             where ur.private_profile_id = p_decision_maker and ur.class_id = v_group.class_id))
    returning id into v_member_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'unique_assignment_group_member' then
        return jsonb_build_object('ok', false, 'error', 'already_in_assignment_group');
      end if;
      raise;
  end;

  update public.assignment_group_join_request
  set status = 'approved',
      decision_maker = p_decision_maker
  where id = p_join_request_id;

  return jsonb_build_object('ok', true, 'member_id', v_member_id);
end;
$$;
revoke all on function public.approve_assignment_group_join_request(bigint, bigint, uuid) from public, anon, authenticated;
grant execute on function public.approve_assignment_group_join_request(bigint, bigint, uuid) to service_role;

-- Moves a student out of p_old_group_id (NULL: not in a group) and into p_new_group_id (NULL: none).
CREATE OR REPLACE FUNCTION public.instructor_move_student_between_groups(
  p_class_id bigint,
  p_assignment_id bigint,
  p_profile_id uuid,
  p_old_group_id bigint,
  p_new_group_id bigint
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_profile_id uuid;
  v_group_id bigint;
  v_group record;
  v_former uuid[] := '{}';
  v_previous_setting text;
  v_outcome text;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_privileges up
    WHERE up.user_id = auth.uid()
      AND (up.role = 'admin' OR (up.class_id = p_class_id AND up.role = 'instructor'))
  ) THEN
    RAISE EXCEPTION 'Only instructors can move students between groups' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_old_group_id IS NULL AND p_new_group_id IS NULL THEN
    RAISE EXCEPTION 'Name the group to move the student out of, into, or both' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_old_group_id = p_new_group_id THEN
    RAISE EXCEPTION 'Student is already in that group' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM 1 FROM public.assignments a WHERE a.id = p_assignment_id AND a.class_id = p_class_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment % not found in class %', p_assignment_id, p_class_id USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.assignment_groups ag WHERE ag.id IN (p_old_group_id, p_new_group_id) ORDER BY ag.id FOR NO KEY UPDATE;

  FOREACH v_group_id IN ARRAY array_remove(ARRAY[p_old_group_id, p_new_group_id], NULL)
  LOOP
    SELECT ag.archived_at INTO v_group FROM public.assignment_groups ag
    WHERE ag.id = v_group_id AND ag.assignment_id = p_assignment_id AND ag.class_id = p_class_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Group % does not belong to assignment %', v_group_id, p_assignment_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_group.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Group % is archived', v_group_id USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  SELECT ur.private_profile_id INTO v_actor_profile_id
  FROM public.user_roles ur
  WHERE ur.user_id = auth.uid() AND ur.class_id = p_class_id AND ur.role = 'instructor' AND NOT ur.disabled
  LIMIT 1;

  -- Per-row repository creation would see the student in no group between the two statements and create a
  -- personal repository.
  v_previous_setting := coalesce(current_setting('pawtograder.suppress_repo_sync', true), '');
  PERFORM set_config('pawtograder.suppress_repo_sync', 'on', true);

  -- Delete, then insert: a student has one membership per assignment. Joining deactivates their individual
  -- submission (trg_deactivate_individual_on_group_join); doing it here first would run the review
  -- assignment trigger while they are in no group.
  IF p_old_group_id IS NOT NULL THEN
    SELECT coalesce(array_agg(m.profile_id ORDER BY m.profile_id), '{}') INTO v_former
    FROM public.assignment_groups_members m WHERE m.assignment_group_id = p_old_group_id;
    DELETE FROM public.assignment_groups_members m
    WHERE m.assignment_group_id = p_old_group_id AND m.profile_id = p_profile_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Student not in group' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;

  IF p_new_group_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.user_roles ur
      WHERE ur.private_profile_id = p_profile_id AND ur.class_id = p_class_id AND NOT ur.disabled
    ) THEN
      RAISE EXCEPTION 'Profile % is not active in class %', p_profile_id, p_class_id USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF EXISTS (SELECT 1 FROM public.assignment_groups_members m
               WHERE m.assignment_id = p_assignment_id AND m.profile_id = p_profile_id) THEN
      RAISE EXCEPTION 'Student is already in another group for this assignment' USING ERRCODE = 'unique_violation';
    END IF;
    INSERT INTO public.assignment_groups_members
      (assignment_group_id, profile_id, assignment_id, class_id, added_by, added_by_user_id)
    VALUES (p_new_group_id, p_profile_id, p_assignment_id, p_class_id, v_actor_profile_id, auth.uid());
  END IF;

  IF p_old_group_id IS NOT NULL THEN
    v_outcome := public.dissolve_or_archive_empty_assignment_group(p_old_group_id, 'dissolved', v_former, auth.uid());
  END IF;

  PERFORM set_config('pawtograder.suppress_repo_sync', v_previous_setting, true);
  PERFORM public._create_missing_repos_after_group_change(p_class_id, p_assignment_id);
  -- An archived group's sync is already queued.
  IF v_outcome = 'not_empty' THEN
    PERFORM public._sync_assignment_group_repo_permissions(p_old_group_id, 'instructor-move-student-' || p_old_group_id::text);
  END IF;
  IF p_new_group_id IS NOT NULL THEN
    PERFORM public._sync_assignment_group_repo_permissions(p_new_group_id, 'instructor-move-student-' || p_new_group_id::text);
  END IF;

  RETURN jsonb_build_object(
    'old_group_id', p_old_group_id,
    'new_group_id', p_new_group_id,
    'old_group_outcome', v_outcome
  );
END;
$$;
REVOKE ALL ON FUNCTION public.instructor_move_student_between_groups(bigint, bigint, uuid, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.instructor_move_student_between_groups(bigint, bigint, uuid, bigint, bigint) TO authenticated, service_role;

-- publish_assignment_group_changes: from 20261224150000_assignment_repo_source_guards.sql. Uses the
-- stored repo_slug, archives through the shared helper, creates repositories once at the end, and
-- no longer deactivates submissions before the student joins.
CREATE OR REPLACE FUNCTION public.publish_assignment_group_changes(p_class_id bigint, p_assignment_id bigint, p_groups_to_create jsonb DEFAULT '[]'::jsonb, p_moves_to_fulfill jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
    v_caller_profile_id uuid;
    v_course_slug       text;
    v_github_org        text;
    v_template_repo     text;
    v_latest_sha        text;
    v_assignment_slug   text;
    v_release_date      timestamptz;

    v_repo_mode            public.assignment_repo_mode;
    v_source_assignment_id bigint;
    v_branch_protection    jsonb;
    v_creation_method      text;
    v_group_source_repo    text;

    v_group             jsonb;
    v_move              jsonb;
    v_group_name        text;
    v_new_group_id      bigint;
    v_member_id         uuid;
    v_member_ids        jsonb;

    v_old_gid           bigint;
    v_new_gid           bigint;
    v_profile_id        uuid;
    v_empty_gid         bigint;

    v_membership_id     bigint;
    v_repo_record       record;

    v_affected_groups   bigint[] := '{}';
    v_deleted_groups    bigint[] := '{}';
    v_archived_groups   bigint[] := '{}';

    -- assignment_groups.id (as text) -> the profile ids that were members when the call started
    v_former_members    jsonb;
    v_repo_slug         text;
    v_outcome           text;
    v_previous_suppress text;

    v_groups_created    integer := 0;
    v_members_added     integer := 0;
    v_members_moved     integer := 0;
    v_groups_dissolved  integer := 0;
    v_groups_archived   integer := 0;
    v_syncs_enqueued    integer := 0;
    v_repos_deferred    integer := 0;
    v_repos_skipped     integer := 0;
    v_errors            jsonb[] := '{}';
begin
    -- auth
    if auth.uid() is null then
        raise exception 'Not authenticated';
    end if;
    if not exists (
        select 1 from public.user_privileges up
        where up.user_id = auth.uid()
          and (up.role = 'admin' or (up.class_id = p_class_id and up.role = 'instructor'))
    ) then
        raise exception 'Only instructors can publish group changes'
            using errcode = 'insufficient_privilege';
    end if;

    select private_profile_id into v_caller_profile_id
    from public.user_roles
    where user_id = auth.uid()
      and class_id = p_class_id
      and role = 'instructor'
    limit 1;

    -- Hold the assignment, then its active groups, before reading memberships: a student who joins or leaves
    -- meanwhile waits, so a group is dissolved with the members it really had.
    perform 1 from public.assignments a where a.id = p_assignment_id and a.class_id = p_class_id for share;
    if not found then
        raise exception 'Assignment % not found in class %', p_assignment_id, p_class_id;
    end if;
    perform 1 from public.assignment_groups ag
    where ag.assignment_id = p_assignment_id and ag.class_id = p_class_id and ag.archived_at is null
    order by ag.id
    for no key update;

    -- class + assignment metadata (one query), incl. repo_mode config. Read under the lock: an edit that was
    -- being saved has committed by now, and none can start until this commits.
    select c.slug, c.github_org, a.slug, a.template_repo, a.latest_template_sha,
           a.repo_mode, a.source_assignment_id, a.release_date,
           jsonb_build_object(
             'blockForcePush', coalesce(a.protect_block_force_push, true),
             'requirePullRequest', coalesce(a.protect_require_pull_request, false),
             'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
           )
    into   v_course_slug, v_github_org, v_assignment_slug, v_template_repo, v_latest_sha,
           v_repo_mode, v_source_assignment_id, v_release_date, v_branch_protection
    from   public.assignments a
    join   public.classes c on c.id = a.class_id
    where  a.id = p_assignment_id and a.class_id = p_class_id;

    if v_course_slug is null then
        raise exception 'Assignment % not found in class %', p_assignment_id, p_class_id;
    end if;

    select coalesce(jsonb_object_agg(m.assignment_group_id::text, m.profile_ids), '{}'::jsonb)
    into v_former_members
    from (
        select agm.assignment_group_id, jsonb_agg(agm.profile_id order by agm.profile_id) as profile_ids
        from public.assignment_groups_members agm
        where agm.assignment_id = p_assignment_id
        group by agm.assignment_group_id
    ) m;

    -- Without this, every membership row runs repository creation for the whole assignment, and a student
    -- between two groups gets a personal repository. It runs once, after Phase 2b.
    v_previous_suppress := coalesce(current_setting('pawtograder.suppress_repo_sync', true), '');
    perform set_config('pawtograder.suppress_repo_sync', 'on', true);

    -- Phase 1: process moves on existing groups
    for v_move in select * from jsonb_array_elements(p_moves_to_fulfill)
    loop
        v_profile_id := (v_move->>'profile_id')::uuid;
        v_old_gid    := (v_move->>'old_group_id')::bigint;
        v_new_gid    := (v_move->>'new_group_id')::bigint;

        begin
            if v_old_gid is not null and not exists (
                select 1 from public.assignment_groups
                where id = v_old_gid
                  and assignment_id = p_assignment_id
                  and class_id = p_class_id
            ) then
                v_errors := array_append(v_errors, jsonb_build_object(
                    'profile_id', v_profile_id,
                    'error', format('Group %s does not belong to assignment %s', v_old_gid, p_assignment_id)
                ));
                continue;
            end if;
            if exists (select 1 from public.assignment_groups where id = v_old_gid and archived_at is not null) then
                v_errors := array_append(v_errors, jsonb_build_object(
                    'profile_id', v_profile_id,
                    'error', format('Group %s is archived', v_old_gid)
                ));
                continue;
            end if;
            if v_new_gid is not null and not exists (
                select 1 from public.assignment_groups
                where id = v_new_gid
                  and assignment_id = p_assignment_id
                  and class_id = p_class_id
            ) then
                v_errors := array_append(v_errors, jsonb_build_object(
                    'profile_id', v_profile_id,
                    'error', format('Group %s does not belong to assignment %s', v_new_gid, p_assignment_id)
                ));
                continue;
            end if;
            if exists (select 1 from public.assignment_groups where id = v_new_gid and archived_at is not null) then
                v_errors := array_append(v_errors, jsonb_build_object(
                    'profile_id', v_profile_id,
                    'error', format('Group %s is archived', v_new_gid)
                ));
                continue;
            end if;

            if v_old_gid is not null then
                select id into v_membership_id
                from public.assignment_groups_members
                where assignment_group_id = v_old_gid
                  and profile_id = v_profile_id
                  and class_id = p_class_id;

                if v_membership_id is null then
                    v_errors := array_append(v_errors, jsonb_build_object(
                        'profile_id', v_profile_id,
                        'error', format('Student not in group %s', v_old_gid)
                    ));
                    continue;
                end if;

                delete from public.assignment_groups_members where id = v_membership_id;
                v_affected_groups := array_append(v_affected_groups, v_old_gid);
            end if;

            if v_new_gid is not null then
                -- Joining deactivates the student's individual submission (trg_deactivate_individual_on_group_join).
                insert into public.assignment_groups_members
                    (assignment_group_id, profile_id, assignment_id, class_id, added_by, added_by_user_id)
                values
                    (v_new_gid, v_profile_id, p_assignment_id, p_class_id, v_caller_profile_id, auth.uid());

                v_affected_groups := array_append(v_affected_groups, v_new_gid);
            end if;

            v_members_moved := v_members_moved + 1;

        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object(
                'profile_id', v_profile_id,
                'error', SQLERRM
            ));
        end;
    end loop;

    -- Phase 2: create new groups and add their initial members
    for v_group in select * from jsonb_array_elements(p_groups_to_create)
    loop
        v_group_name := trim(v_group->>'name');
        v_member_ids := v_group->'member_ids';

        begin
            if v_group_name = '' or v_group_name is null then
                raise exception 'Group name cannot be empty';
            end if;
            if length(v_group_name) > 36 then
                raise exception 'Group name too long (max 36 chars)';
            end if;
            if v_group_name !~ '^[a-zA-Z0-9_-]+$' then
                raise exception 'Group name must be alphanumeric, hyphens, or underscores';
            end if;

            if exists (
                select 1 from public.assignment_groups
                where assignment_id = p_assignment_id and lower(name) = lower(v_group_name)
                  and archived_at is null
            ) then
                raise exception 'Group "%" already exists', v_group_name;
            end if;

            -- Resolve the creation strategy from repo_mode. A group with nothing to create its
            -- repo from is still created, without a repo, and counted in repos_skipped (#1282).
            v_creation_method := null;
            v_group_source_repo := null;
            if v_repo_mode not in ('none', 'no_submission') then
                if v_repo_mode = 'fork_from_prior_assignment' then
                    select r.repository into v_group_source_repo
                      from public.repositories r
                      join public.assignment_groups ag on ag.id = r.assignment_group_id
                     where r.assignment_id = v_source_assignment_id
                       and ag.name = v_group_name
                       and ag.archived_at is null
                       and (r.is_github_ready or r.creation_error is null)
                     limit 1;
                    v_creation_method := 'fork';
                elsif v_repo_mode = 'template_with_student_forks' then
                    v_group_source_repo := v_template_repo;
                    v_creation_method := 'fork';
                else  -- template_only_staff
                    v_group_source_repo := v_template_repo;
                    v_creation_method := 'template';
                end if;
            end if;

            insert into public.assignment_groups (name, assignment_id, class_id)
            values (v_group_name, p_assignment_id, p_class_id)
            returning id, repo_slug into v_new_group_id, v_repo_slug;

            v_groups_created := v_groups_created + 1;

            -- Nothing to create it from comes first: release would skip it too (#1282).
            if v_creation_method is not null
               and public.repo_source_name(v_group_source_repo) is null then
                v_repos_skipped := v_repos_skipped + 1;
            -- Before release, leave the repo to the release fan-out so it starts on the
            -- latest template commit and students get no access early (#1174). Fork
            -- mode is excluded: the release cron filters on template_repo and never
            -- reaches it.
            elsif v_creation_method is not null
               and v_release_date is not null
               and v_release_date > now()
               and v_repo_mode <> 'fork_from_prior_assignment' then
                v_repos_deferred := v_repos_deferred + 1;
            -- enqueue repo creation per repo_mode (empty usernames; permission sync below)
            elsif v_creation_method is not null
               and v_github_org is not null then
                perform public.enqueue_github_create_repo(
                    p_class_id,
                    v_github_org,
                    v_course_slug || '-' || v_assignment_slug || '-group-' || v_repo_slug,
                    coalesce(v_template_repo, v_group_source_repo),
                    v_course_slug,
                    '{}'::text[],
                    false,
                    'batch-group-create-' || v_new_group_id::text,
                    p_assignment_id,
                    null::uuid,
                    v_new_group_id,
                    v_latest_sha,
                    v_creation_method,
                    v_group_source_repo,
                    v_branch_protection,
                    null
                );
            end if;

            if v_member_ids is not null and jsonb_array_length(v_member_ids) > 0 then
                for v_member_id in
                    select (value#>>'{}')::uuid from jsonb_array_elements(v_member_ids) as value
                loop
                    insert into public.assignment_groups_members
                        (assignment_group_id, profile_id, assignment_id, class_id, added_by, added_by_user_id)
                    values
                        (v_new_group_id, v_member_id, p_assignment_id, p_class_id, v_caller_profile_id, auth.uid());

                    v_members_added := v_members_added + 1;
                end loop;
            end if;

            v_affected_groups := array_append(v_affected_groups, v_new_group_id);

        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object(
                'group_name', v_group_name,
                'error', SQLERRM
            ));
        end;
    end loop;

    -- Phase 2b: dissolve empty groups (batch-final state after moves + creates)
    for v_empty_gid in
        select ag.id
        from public.assignment_groups ag
        where ag.assignment_id = p_assignment_id
          and ag.class_id = p_class_id
          and ag.archived_at is null
          and not exists (
              select 1 from public.assignment_groups_members agm
              where agm.assignment_group_id = ag.id
          )
        order by ag.id
    loop
        -- A group with submissions, a due date exception or a transition is archived with its repository. Any
        -- other is deleted.
        v_outcome := public.dissolve_or_archive_empty_assignment_group(
            v_empty_gid,
            'dissolved',
            array(select e::uuid from jsonb_array_elements_text(coalesce(v_former_members->(v_empty_gid::text), '[]'::jsonb)) e),
            auth.uid()
        );
        if v_outcome = 'archived' then
            v_archived_groups := array_append(v_archived_groups, v_empty_gid);
            v_groups_archived := v_groups_archived + 1;
        elsif v_outcome = 'deleted' then
            v_deleted_groups := array_append(v_deleted_groups, v_empty_gid);
            v_groups_dissolved := v_groups_dissolved + 1;
        end if;
    end loop;

    perform set_config('pawtograder.suppress_repo_sync', v_previous_suppress, true);
    if cardinality(v_affected_groups) + cardinality(v_deleted_groups) + cardinality(v_archived_groups) > 0 then
        begin
            perform public._create_missing_repos_after_group_change(p_class_id, p_assignment_id);
        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object('error', SQLERRM));
        end;
    end if;

    -- Phase 3: enqueue ONE permission sync per affected repo
    -- Deduplicate and exclude deleted groups. Archived groups are excluded too: archiving them queued a sync
    -- with no usernames, which removes every student.
    -- Enqueue the sync even for repos that aren't GitHub-ready yet: newly-created
    -- group repos are created via enqueue_github_create_repo with an EMPTY
    -- collaborator list, so this sync is the only path that grants member access.
    -- The async worker requeues sync_repo_permissions until is_github_ready=true
    -- (so it can't race create_repo), then applies the real member list. Skipping
    -- not-ready repos here would strand those members without GitHub access.
    for v_repo_record in
        select distinct r.id           as repo_id,
               r.repository,
               r.assignment_group_id,
               r.is_github_ready
        from   unnest(v_affected_groups) as gid(g)
        join   public.repositories r on r.assignment_group_id = gid.g
        where  not (gid.g = any(v_deleted_groups))
          and  not (gid.g = any(v_archived_groups))
          -- Forgejo grants come from forgejo-reconciler, which the member insert trigger kicks
          and  r.git_provider = 'github'
    loop
        begin
            declare
                v_usernames text[];
                v_sync_msg_id bigint;
            begin
                select coalesce(array_remove(array_agg(u.github_username), null), '{}')
                into v_usernames
                from public.assignment_groups_members agm
                join public.user_roles ur on ur.private_profile_id = agm.profile_id
                join public.users u on u.user_id = ur.user_id
                where agm.assignment_group_id = v_repo_record.assignment_group_id
                  and ur.class_id = p_class_id
                  and ur.role = 'student'
                  and ur.github_org_confirmed = true
                  and u.github_username is not null
                  and u.github_username != '';

                if v_repo_record.repository is not null and position('/' in v_repo_record.repository) > 0 then
                    -- null when nothing was queued, e.g. for a repo that can never be created
                    v_sync_msg_id := public.enqueue_github_sync_repo_permissions(
                        p_class_id,
                        v_github_org,
                        -- everything after the FIRST slash; see the archive call above
                        substring(v_repo_record.repository from position('/' in v_repo_record.repository) + 1),
                        v_course_slug,
                        coalesce(v_usernames, '{}'),
                        'batch-publish-' || p_assignment_id::text || '-g' || v_repo_record.assignment_group_id::text
                    );
                    if v_sync_msg_id is not null then
                        v_syncs_enqueued := v_syncs_enqueued + 1;
                    end if;
                end if;
            end;
        exception when others then
            v_errors := array_append(v_errors, jsonb_build_object(
                'repository_id', v_repo_record.repo_id,
                'error', SQLERRM
            ));
        end;
    end loop;

    return jsonb_build_object(
        'groups_created',   v_groups_created,
        'members_added',    v_members_added,
        'members_moved',    v_members_moved,
        'groups_dissolved', v_groups_dissolved,
        'groups_archived',  v_groups_archived,
        'syncs_enqueued',   v_syncs_enqueued,
        'repos_deferred',   v_repos_deferred,
        'repos_skipped',    v_repos_skipped,
        'errors',           to_jsonb(v_errors)
    );
end;
$function$;

-- copy_groups_from_assignment: from 20261122210600_groups_by_capability.sql. Copies active groups
-- only, locks both assignments in a fixed order before reading their configuration, archives emptied
-- target groups that have history (counted in groups_preserved), and lets a platform administrator copy.
CREATE OR REPLACE FUNCTION public.copy_groups_from_assignment(p_class_id bigint, p_source_assignment_id bigint, p_target_assignment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_profile_id uuid;
  v_course_slug text;
  v_github_org text;
  v_template_repo text;
  v_group_config text;
  v_release_date timestamptz;
  v_git_provider text;
  v_groups_processed int := 0;
  v_members_copied int := 0;
  v_memberships_removed int := 0;
  v_groups_deleted int := 0;
  v_groups_preserved int := 0;
  v_empty_gid bigint;
  v_former_members jsonb;
  v_outcome text;
  v_repo_record record;
  v_is_admin boolean;
  v_previous_suppress text;
BEGIN
  set local statement_timeout to '3min';

  v_is_admin := EXISTS (
    SELECT 1 FROM public.user_privileges up WHERE up.user_id = auth.uid() AND up.role = 'admin'
  );
  IF p_class_id IS NULL
     OR NOT (v_is_admin OR p_class_id IN (SELECT public.user_class_ids_with_capability('manage_groups'))) THEN
    RAISE EXCEPTION 'Permission denied'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The caller's profile is recorded as added_by on the copied memberships. A Head TA holding
  -- manage_groups is a grader, so look among instructors and graders. A platform administrator may have no
  -- profile in the class, as when publishing or moving: added_by is then NULL and added_by_user_id names them.
  SELECT private_profile_id INTO v_caller_profile_id
  FROM user_roles
  WHERE user_id = auth.uid()
    AND class_id = p_class_id
    AND role IN ('instructor', 'grader')
    AND disabled = false
  LIMIT 1;

  IF v_caller_profile_id IS NULL AND NOT v_is_admin THEN
    RAISE EXCEPTION 'Could not find a staff profile for caller'
      USING ERRCODE = 'data_exception';
  END IF;

  IF p_source_assignment_id = p_target_assignment_id THEN
    RAISE EXCEPTION 'Source and target assignments must be different'
      USING ERRCODE = 'data_exception';
  END IF;

  -- Both assignments, lowest id first, so copies in opposite directions wait for each other instead of
  -- deadlocking on the group locks below.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    format('copy_groups:%s:%s', p_class_id, LEAST(p_source_assignment_id, p_target_assignment_id)), 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(
    format('copy_groups:%s:%s', p_class_id, GREATEST(p_source_assignment_id, p_target_assignment_id)), 0));
  PERFORM 1 FROM assignments
  WHERE id IN (p_source_assignment_id, p_target_assignment_id)
  ORDER BY id
  FOR SHARE;

  -- Read under the locks, so a release or configuration change that was being saved is seen.
  IF NOT EXISTS (
    SELECT 1 FROM assignments
    WHERE id = p_source_assignment_id
      AND class_id = p_class_id
      AND group_config IN ('groups', 'both')
  ) THEN
    RAISE EXCEPTION 'Source assignment not found in this class or is not a group assignment'
      USING ERRCODE = 'data_exception';
  END IF;

  SELECT c.slug, c.github_org, a.template_repo, a.group_config, a.release_date, a.git_provider
  INTO v_course_slug, v_github_org, v_template_repo, v_group_config, v_release_date, v_git_provider
  FROM assignments a
  JOIN classes c ON c.id = a.class_id
  WHERE a.id = p_target_assignment_id
    AND a.class_id = p_class_id
    AND a.group_config IN ('groups', 'both');

  IF v_group_config IS NULL THEN
    RAISE EXCEPTION 'Target assignment not found in this class or is not a group assignment'
      USING ERRCODE = 'data_exception';
  END IF;

  -- Lock the source groups until the copy commits. The copy matches target groups to source groups
  -- by name in several statements; a rename in between would match none and leave the target with
  -- no members. With the lock, a rename, an archive or a delete waits for the copy to finish.
  -- FOR SHARE, not FOR KEY SHARE: name is now in partial unique indexes only, so a rename takes a lock
  -- that KEY SHARE does not block.
  PERFORM 1
  FROM assignment_groups
  WHERE assignment_id = p_source_assignment_id
    AND class_id = p_class_id
    AND archived_at IS NULL
  ORDER BY id
  FOR SHARE;
  PERFORM 1
  FROM assignment_groups
  WHERE assignment_id = p_target_assignment_id
    AND class_id = p_class_id
    AND archived_at IS NULL
  ORDER BY id
  FOR NO KEY UPDATE;

  -- Without this, every row runs repository creation for the whole assignment. It runs once, below.
  v_previous_suppress := coalesce(current_setting('pawtograder.suppress_repo_sync', true), '');
  PERFORM set_config('pawtograder.suppress_repo_sync', 'on', true);

  -- Who was in each target group, for the ones that end up archived.
  SELECT coalesce(jsonb_object_agg(m.assignment_group_id::text, m.profile_ids), '{}'::jsonb)
  INTO v_former_members
  FROM (
    SELECT agm.assignment_group_id, jsonb_agg(agm.profile_id ORDER BY agm.profile_id) AS profile_ids
    FROM assignment_groups_members agm
    WHERE agm.assignment_id = p_target_assignment_id
    GROUP BY agm.assignment_group_id
  ) m;

  SELECT COUNT(*) INTO v_groups_processed
  FROM assignment_groups
  WHERE assignment_id = p_source_assignment_id
    AND class_id = p_class_id
    AND archived_at IS NULL;

  IF v_groups_processed = 0 THEN
    RAISE EXCEPTION 'Source assignment has no groups'
      USING ERRCODE = 'data_exception';
  END IF;

  -- Copy the source group names and mentors onto the target. Existing target
  -- groups with the same name are reused so repository/history links survive.
  INSERT INTO assignment_groups (assignment_id, class_id, name, mentor_profile_id)
  SELECT p_target_assignment_id, class_id, name, mentor_profile_id
  FROM assignment_groups
  WHERE assignment_id = p_source_assignment_id
    AND class_id = p_class_id
    AND archived_at IS NULL
  ON CONFLICT (assignment_id, name) WHERE archived_at IS NULL
  DO UPDATE SET mentor_profile_id = EXCLUDED.mentor_profile_id;

  -- Submissions are left alone: a member has no active individual submission, and joining deactivates one
  -- (trg_deactivate_individual_on_group_join).
  DELETE FROM assignment_groups_members
  WHERE assignment_id = p_target_assignment_id
    AND class_id = p_class_id;
  GET DIAGNOSTICS v_memberships_removed = ROW_COUNT;

  WITH inserted_members AS (
    INSERT INTO assignment_groups_members (
      assignment_id,
      class_id,
      profile_id,
      assignment_group_id,
      added_by,
      added_by_user_id
    )
    SELECT
      p_target_assignment_id,
      p_class_id,
      sm.profile_id,
      tg.id,
      v_caller_profile_id,
      auth.uid()
    FROM assignment_groups_members sm
    JOIN assignment_groups sg ON sg.id = sm.assignment_group_id
    JOIN assignment_groups tg ON tg.name = sg.name
      AND tg.assignment_id = p_target_assignment_id
      AND tg.class_id = p_class_id
      AND tg.archived_at IS NULL
    WHERE sm.assignment_id = p_source_assignment_id
      AND sm.class_id = p_class_id
      AND sg.archived_at IS NULL
    ON CONFLICT (assignment_id, profile_id)
    DO UPDATE SET
      assignment_group_id = EXCLUDED.assignment_group_id,
      added_by = EXCLUDED.added_by,
      added_by_user_id = EXCLUDED.added_by_user_id
    RETURNING id
  )
  SELECT COUNT(*) INTO v_members_copied FROM inserted_members;

  FOR v_empty_gid IN
    SELECT ag.id
    FROM assignment_groups ag
    WHERE ag.assignment_id = p_target_assignment_id
      AND ag.class_id = p_class_id
      AND ag.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM assignment_groups_members agm
        WHERE agm.assignment_group_id = ag.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM assignment_groups source_group
        WHERE source_group.assignment_id = p_source_assignment_id
          AND source_group.class_id = p_class_id
          AND source_group.name = ag.name
          AND source_group.archived_at IS NULL
      )
    ORDER BY ag.id
  LOOP
    v_outcome := public.dissolve_or_archive_empty_assignment_group(
      v_empty_gid,
      'dissolved',
      ARRAY(SELECT e::uuid FROM jsonb_array_elements_text(coalesce(v_former_members->(v_empty_gid::text), '[]'::jsonb)) e),
      auth.uid()
    );
    IF v_outcome = 'archived' THEN
      v_groups_preserved := v_groups_preserved + 1;
    ELSIF v_outcome = 'deleted' THEN
      v_groups_deleted := v_groups_deleted + 1;
    END IF;
  END LOOP;

  PERFORM set_config('pawtograder.suppress_repo_sync', v_previous_suppress, true);

  -- A Forgejo target's repos come from forgejo-reconciler, which the member inserts above kick. The
  -- GitHub path raises for a class with no github_org.
  IF v_git_provider = 'github'
     AND v_group_config IN ('groups', 'both')
     AND v_template_repo IS NOT NULL AND v_template_repo != ''
     AND v_release_date IS NOT NULL AND v_release_date <= now()
  THEN
    PERFORM create_all_repos_for_assignment_internal(p_class_id, p_target_assignment_id, false);
  END IF;

  -- Sync collaborator permissions for every target group that already has a repo.
  -- create_all_repos_for_assignment_internal only CREATES missing repos; it never
  -- re-syncs members on repos that already exist, so members copied into a
  -- pre-existing group repo would otherwise never be granted write access. The
  -- async worker requeues sync_repo_permissions until the repo is GitHub-ready.
  FOR v_repo_record IN
    SELECT r.repository, r.assignment_group_id
    FROM repositories r
    JOIN assignment_groups ag ON ag.id = r.assignment_group_id
    WHERE ag.assignment_id = p_target_assignment_id
      AND ag.class_id = p_class_id
      AND ag.archived_at IS NULL
      AND r.repository IS NOT NULL
      AND position('/' in r.repository) > 0
      AND r.git_provider = 'github'
  LOOP
    DECLARE
      v_usernames text[];
    BEGIN
      SELECT coalesce(array_remove(array_agg(u.github_username), null), '{}')
        INTO v_usernames
      FROM assignment_groups_members agm
      JOIN user_roles ur ON ur.private_profile_id = agm.profile_id
      JOIN users u ON u.user_id = ur.user_id
      WHERE agm.assignment_group_id = v_repo_record.assignment_group_id
        AND ur.class_id = p_class_id
        AND ur.role = 'student'
        AND ur.github_org_confirmed = true
        AND u.github_username IS NOT NULL
        AND u.github_username <> '';

      -- Enqueue even when v_usernames is empty so the worker reconciles (revokes) stale access on
      -- repos whose membership changed; v_usernames is coalesced to '{}' above, never null.
      IF v_github_org IS NOT NULL THEN
        PERFORM enqueue_github_sync_repo_permissions(
          p_class_id,
          v_github_org,
          substring(v_repo_record.repository from position('/' in v_repo_record.repository) + 1),
          v_course_slug,
          v_usernames,
          'copy-groups-sync-' || v_repo_record.assignment_group_id::text
        );
      END IF;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'groups_processed', v_groups_processed,
    'members_copied', v_members_copied,
    'memberships_removed', v_memberships_removed,
    'groups_deleted', v_groups_deleted,
    'groups_preserved', v_groups_preserved
  );
END;
$function$;

-- sync_repos_after_assignment_group_change: from 20261122210600_groups_by_capability.sql. Honors
-- suppression for platform administrators and the service role too.
CREATE OR REPLACE FUNCTION public.sync_repos_after_assignment_group_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_assignment_id bigint;
  v_class_id bigint;
  v_group_config public.assignment_group_mode;
  v_release timestamptz;
  v_template text;
  v_provider text;
BEGIN
  -- Determine the affected assignment + class up front: needed both for the
  -- suppression authorization check below and the reconciliation logic.
  IF TG_TABLE_NAME = 'assignment_groups' THEN
    IF TG_OP = 'DELETE' THEN
      v_assignment_id := OLD.assignment_id;
      v_class_id := OLD.class_id;
    ELSE
      v_assignment_id := NEW.assignment_id;
      v_class_id := NEW.class_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'assignment_groups_members' THEN
    IF TG_OP = 'DELETE' THEN
      v_assignment_id := OLD.assignment_id;
      v_class_id := OLD.class_id;
    ELSE
      v_assignment_id := NEW.assignment_id;
      v_class_id := NEW.class_id;
    END IF;
  ELSE
    RAISE WARNING 'sync_repos_after_assignment_group_change: unexpected table %', TG_TABLE_NAME;
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  -- Batch callers (copy_groups_from_assignment) suppress the
  -- per-row reconciliation and run it once at the end instead. Only honor the flag for callers
  -- with manage_groups in the class (#1010; every instructor holds it): students can mutate
  -- assignment_groups_members via RLS, so without this check a student could set the GUC to
  -- disable repo reconciliation / permission sync (e.g. retaining GitHub access after leaving a
  -- group). Other callers fall through to normal reconciliation. The capability check is
  -- short-circuited so it only runs when the flag is set.
  IF current_setting('pawtograder.suppress_repo_sync', true) = 'on'
     AND (
       v_class_id IN (SELECT public.user_class_ids_with_capability('manage_groups'))
       -- A platform administrator holds no capability in the class, and can publish and move groups.
       OR EXISTS (SELECT 1 FROM public.user_privileges up WHERE up.user_id = auth.uid() AND up.role = 'admin')
       -- No signed-in user: the service role, which is trusted. delete_assignment_with_all_data runs as it.
       OR auth.uid() IS NULL
     ) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  SELECT a.group_config, a.release_date, a.template_repo, a.git_provider
  INTO v_group_config, v_release, v_template, v_provider
  FROM public.assignments a
  WHERE a.id = v_assignment_id AND a.class_id = v_class_id;

  IF v_group_config IS NULL THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  -- Forgejo groups are forgejo-reconciler's (forgejo_group_member_added above). The GitHub path
  -- raised "Invalid class/assignment" for a class with no github_org, failing the group change.
  IF v_group_config NOT IN ('groups', 'both') OR v_provider = 'forgejo' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF v_template IS NULL OR v_template = '' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF v_release IS NULL OR v_release > now() THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  RAISE NOTICE 'sync_repos_after_assignment_group_change: enqueue repos for assignment_id=%, class_id=% (source=% %)',
    v_assignment_id, v_class_id, TG_TABLE_NAME, TG_OP;

  PERFORM public.create_all_repos_for_assignment_internal(v_class_id, v_assignment_id, false);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 5. Historical grading
-- ---------------------------------------------------------------------------------------------
-- _grade_targets_for_submission: from 20260322100000_individual_grading_completion_validation.sql.
-- An archived group's targets come from its snapshot.
CREATE OR REPLACE FUNCTION public._grade_targets_for_submission(p_submission_id bigint)
 RETURNS uuid[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_group_id bigint;
  v_assignment_id bigint;
  v_profile_id uuid;
  v_targets uuid[];
BEGIN
  SELECT assignment_group_id, assignment_id, profile_id
  INTO v_group_id, v_assignment_id, v_profile_id
  FROM public.submissions
  WHERE id = p_submission_id;

  IF v_group_id IS NOT NULL THEN
    -- An archived group has no members left; its grades belong to the ones it had.
    IF EXISTS (SELECT 1 FROM public.assignment_groups ag WHERE ag.id = v_group_id AND ag.archived_at IS NOT NULL) THEN
      SELECT s.former_member_profile_ids INTO v_targets
      FROM public.assignment_group_archive_snapshots s
      WHERE s.assignment_group_id = v_group_id;
      RETURN COALESCE(v_targets, ARRAY[]::uuid[]);
    END IF;
    SELECT COALESCE(array_agg(agm.profile_id ORDER BY agm.profile_id), ARRAY[]::uuid[])
    INTO v_targets
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_group_id = v_group_id
      AND agm.assignment_id = v_assignment_id;
    RETURN v_targets;
  ELSIF v_profile_id IS NOT NULL THEN
    RETURN ARRAY[v_profile_id];
  ELSE
    RETURN ARRAY[]::uuid[];
  END IF;
END;
$function$;

-- _submission_review_recompute_scores: from
-- 20261213120100_per_student_totals_full_credit_and_recompute_coverage.sql. Skips archived groups.
CREATE OR REPLACE FUNCTION public._submission_review_recompute_scores(p_submission_review_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  calculated_score numeric;
  calculated_autograde_score numeric;
  v_submission_id bigint;
  is_grading_review boolean;
  should_cap boolean;
  assignment_total_points numeric;
  current_tweak numeric;
  individual_scores_result jsonb;
  shared_hand_score numeric;
  per_student_totals jsonb;
  v_has_split_rubric boolean;
  v_sole_target uuid;
  v_targets uuid[];
  v_student uuid;
  v_ind numeric;
  v_line numeric;
  shared_base numeric;
  v_shared_base_stored numeric;
  v_per_student_tweaks jsonb;
  v_extra numeric;
  v_sum_per_student_tweaks numeric;
  v_tweak_value numeric;
  r_tweak record;
BEGIN
  IF p_submission_review_id IS NULL THEN
    RETURN;
  END IF;

  SELECT submission_id INTO v_submission_id
  FROM public.submission_reviews
  WHERE id = p_submission_review_id;

  IF v_submission_id IS NULL THEN
    RETURN;
  END IF;

  -- An archived group's scores stay as they were when it was archived, also when the rubric changes later.
  IF public._submission_in_archived_group(v_submission_id) THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(p_submission_review_id);

  -- Grade targets are resolved up front because the per-student slice below needs them to give
  -- every target a row for every individual-grading criterion, not only targets with comments.
  -- v_sole_target is set only for a submission without a group: its one submitter owns every
  -- individual-grading and assign-to-student part, so a NULL comment target and an unassigned
  -- assign-to-student part both resolve to that student.
  v_targets := public._grade_targets_for_submission(v_submission_id);
  SELECT CASE
           WHEN s.assignment_group_id IS NULL AND s.profile_id IS NOT NULL THEN s.profile_id
         END
  INTO v_sole_target
  FROM public.submissions s
  WHERE s.id = v_submission_id;

  SELECT EXISTS (
    SELECT 1 FROM public.submissions
    WHERE grading_review_id = p_submission_review_id
  ) INTO is_grading_review;

  calculated_autograde_score := 0;
  IF is_grading_review THEN
    SELECT coalesce(sum(t.score), 0) INTO calculated_autograde_score
    FROM public.grader_results r
    INNER JOIN public.grader_result_tests t ON t.grader_result_id = r.id
    WHERE r.submission_id = v_submission_id
      AND r.rerun_for_submission_id IS NULL
      AND r.autograder_regression_test IS NULL;
  END IF;

  SELECT sum(score) INTO calculated_score FROM (
    SELECT c.id, c.name,
      CASE
        WHEN c.is_deduction_only THEN greatest(-coalesce(sum(comments.points), 0), -c.total_points)
        WHEN c.is_additive THEN least(coalesce(sum(comments.points), 0), c.total_points)
        ELSE greatest(c.total_points - coalesce(sum(comments.points), 0), 0)
      END AS score
    FROM public.submission_reviews sr
    INNER JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
    INNER JOIN public.rubric_checks ch ON ch.rubric_criteria_id = c.id
    LEFT JOIN (
      SELECT sum(sc.points) AS points, sc.rubric_check_id FROM public.submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL AND sc.points IS NOT NULL
      GROUP BY sc.rubric_check_id
      UNION ALL
      SELECT sum(sfc.points) AS points, sfc.rubric_check_id FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL AND sfc.points IS NOT NULL
      GROUP BY sfc.rubric_check_id
      UNION ALL
      SELECT sum(sac.points) AS points, sac.rubric_check_id FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL AND sac.points IS NOT NULL
      GROUP BY sac.rubric_check_id
    ) AS comments ON comments.rubric_check_id = ch.id
    WHERE sr.id = p_submission_review_id
    GROUP BY c.id
  ) AS combo;

  IF calculated_score IS NULL THEN
    calculated_score := 0;
  END IF;
  IF calculated_autograde_score IS NULL THEN
    calculated_autograde_score := 0;
  END IF;

  SELECT coalesce(tweak, 0), per_student_tweaks
  INTO current_tweak, v_per_student_tweaks
  FROM public.submission_reviews
  WHERE id = p_submission_review_id;

  -- total_score carries the whole group's tweaks, so sum every entry in the map.
  -- Values may be JSON numbers or strings (the UI writes numbers; hand-edited rows
  -- have shipped both), hence the #>> '{}' read. Un-castable junk is skipped rather
  -- than aborting the recompute for the whole review -- one bad map entry must not
  -- leave every score on the submission stale.
  --
  -- Deliberately sums EVERY key, including profile ids that are no longer grade
  -- targets, whereas per_student_grading_totals below only covers
  -- _grade_targets_for_submission. That asymmetry is the pre-existing behavior from
  -- 20260329120001; changing it is a grading change, not a restore.
  --
  -- NaN and out-of-range are handled explicitly, because neither is an
  -- invalid_text_representation. `'NaN'::numeric` is a VALID cast, and Postgres orders NaN above
  -- every other numeric -- so a single "NaN" entry made calculated_score NaN, and
  -- `least(NaN, assignment_total_points)` then returned the assignment total, silently awarding full
  -- marks under cap_score_to_assignment_points. `'1e999999'::numeric` raises 22003
  -- numeric_value_out_of_range, which an invalid_text_representation-only handler does not catch, so
  -- it escaped the trigger and aborted the caller's whole grading transaction -- the opposite of
  -- "skipped rather than aborting the recompute".
  v_sum_per_student_tweaks := 0;
  IF v_per_student_tweaks IS NOT NULL AND jsonb_typeof(v_per_student_tweaks) = 'object' THEN
    FOR r_tweak IN SELECT value FROM jsonb_each(v_per_student_tweaks) AS e(k, value)
    LOOP
      BEGIN
        v_tweak_value := coalesce((r_tweak.value #>> '{}')::numeric, 0);
        -- NaN AND the two infinities. Postgres accepts 'Infinity'/'-Infinity' as valid numeric
        -- input, so neither raises invalid_text_representation nor equals NaN -- they slipped
        -- through the handler below and reached the score. `least(Infinity, assignment_total_points)`
        -- then returns the assignment total, silently awarding full marks under
        -- cap_score_to_assignment_points, which is exactly the NaN failure this guard was written
        -- for. Uncapped, an infinite total_score is stored instead.
        IF v_tweak_value = 'NaN'::numeric
           OR v_tweak_value = 'Infinity'::numeric
           OR v_tweak_value = '-Infinity'::numeric THEN
          v_tweak_value := 0;
        END IF;
        v_sum_per_student_tweaks := v_sum_per_student_tweaks + v_tweak_value;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        NULL;
      END;
    END LOOP;
  END IF;

  SELECT r.cap_score_to_assignment_points INTO should_cap
  FROM public.rubrics r
  INNER JOIN public.submission_reviews sr ON sr.rubric_id = r.id
  WHERE sr.id = p_submission_review_id;

  calculated_score := calculated_score + calculated_autograde_score + current_tweak + v_sum_per_student_tweaks;

  IF should_cap THEN
    SELECT a.total_points INTO assignment_total_points
    FROM public.assignments a
    INNER JOIN public.submissions s ON s.assignment_id = a.id
    WHERE s.id = v_submission_id;

    IF assignment_total_points IS NOT NULL THEN
      calculated_score := least(calculated_score, assignment_total_points);
    END IF;
  END IF;

  -- Floor the overall total at 0: a negative tweak / net deductions must not produce a negative grade.
  calculated_score := greatest(calculated_score, 0);

  WITH
  -- One row per assign-to-student part of THIS review's rubric, with its owner. An unassigned
  -- part (missing key or '') belongs to the sole submitter on a submission without a group, and to
  -- nobody on a group submission (completion is blocked until a grader assigns it).
  part_assignments AS (
    SELECT rp.id::text AS key,
           coalesce(nullif(sr.rubric_part_student_assignments ->> rp.id::text, ''), v_sole_target::text) AS value
    FROM public.submission_reviews sr
    INNER JOIN public.rubric_parts rp ON rp.rubric_id = sr.rubric_id AND rp.is_assign_to_student = true
    WHERE sr.id = p_submission_review_id
  ),
  -- Individual-grading criteria of this review's rubric. The EXISTS mirrors the INNER JOIN on
  -- rubric_checks in the total_score sum above, so both totals see the same set of criteria.
  individual_criteria AS (
    SELECT c.id AS rubric_criteria_id
    FROM public.submission_reviews sr
    INNER JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
    INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id AND rp.is_individual_grading = true
    WHERE sr.id = p_submission_review_id
      AND EXISTS (SELECT 1 FROM public.rubric_checks ch WHERE ch.rubric_criteria_id = c.id)
  ),
  individual_comments AS (
    SELECT coalesce(x.target_student_profile_id, v_sole_target)::text AS student_id,
           ch.rubric_criteria_id,
           x.points
    FROM (
      SELECT sfc.rubric_check_id, sfc.target_student_profile_id, sfc.points
      FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL
      UNION ALL
      SELECT sc.rubric_check_id, sc.target_student_profile_id, sc.points
      FROM public.submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL
      UNION ALL
      SELECT sac.rubric_check_id, sac.target_student_profile_id, sac.points
      FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL
    ) x
    INNER JOIN public.rubric_checks ch ON ch.id = x.rubric_check_id
    WHERE ch.rubric_criteria_id IN (SELECT rubric_criteria_id FROM individual_criteria)
  ),
  -- Every grade target, plus anyone a comment targets (a student who has since left the group keeps
  -- the slice their comments describe in individual_scores; per_student_grading_totals below still
  -- covers grade targets only).
  individual_students AS (
    SELECT t::text AS student_id FROM unnest(coalesce(v_targets, ARRAY[]::uuid[])) AS t
    UNION
    SELECT student_id FROM individual_comments WHERE student_id IS NOT NULL
  ),
  -- The cross join is the fix: before it, a (student, criterion) pair with no comments produced
  -- no row, so a deduct-from-total criterion scored 0 for that student instead of total_points.
  individual_raw AS (
    SELECT st.student_id,
           ic.rubric_criteria_id,
           (SELECT sum(cm.points) FROM individual_comments cm
             WHERE cm.student_id = st.student_id AND cm.rubric_criteria_id = ic.rubric_criteria_id) AS pts
    FROM individual_students st
    CROSS JOIN individual_criteria ic
  ),
  assigned_raw AS (
    SELECT pa.value AS student_id, ch.rubric_criteria_id, sum(comments.points) AS pts
    FROM part_assignments pa
    INNER JOIN public.rubric_parts rp ON rp.id = pa.key::bigint AND rp.is_assign_to_student = true
    INNER JOIN public.rubric_criteria c ON c.rubric_part_id = rp.id
    INNER JOIN public.rubric_checks ch ON ch.rubric_criteria_id = c.id
    LEFT JOIN (
      SELECT sc.rubric_check_id, sc.points FROM public.submission_comments sc
      WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL AND sc.points IS NOT NULL
      UNION ALL
      SELECT sfc.rubric_check_id, sfc.points FROM public.submission_file_comments sfc
      WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL AND sfc.points IS NOT NULL
      UNION ALL
      SELECT sac.rubric_check_id, sac.points FROM public.submission_artifact_comments sac
      WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL AND sac.points IS NOT NULL
    ) comments ON comments.rubric_check_id = ch.id
    WHERE pa.value IS NOT NULL AND pa.value != ''
    GROUP BY pa.value, ch.rubric_criteria_id
  ),
  all_raw AS (
    SELECT * FROM individual_raw
    UNION ALL
    SELECT * FROM assigned_raw
  ),
  merged_points AS (
    SELECT student_id, rubric_criteria_id, sum(pts) AS total_pts
    FROM all_raw GROUP BY student_id, rubric_criteria_id
  ),
  capped_scores AS (
    SELECT mp.student_id,
      CASE WHEN c.is_deduction_only THEN greatest(-coalesce(mp.total_pts, 0), -c.total_points)
           WHEN c.is_additive THEN least(coalesce(mp.total_pts, 0), c.total_points)
           ELSE greatest(c.total_points - coalesce(mp.total_pts, 0), 0) END AS score
    FROM merged_points mp
    INNER JOIN public.rubric_criteria c ON c.id = mp.rubric_criteria_id
  ),
  student_scores AS (
    SELECT student_id, sum(score) AS student_score
    FROM capped_scores GROUP BY student_id
  )
  SELECT jsonb_object_agg(student_id, student_score)
  INTO individual_scores_result
  FROM student_scores;

  per_student_totals := NULL;
  v_shared_base_stored := NULL;

  SELECT EXISTS (
    SELECT 1 FROM public.rubric_parts rp
    WHERE rp.rubric_id = (SELECT rubric_id FROM public.submission_reviews WHERE id = p_submission_review_id)
      AND (rp.is_individual_grading = true OR rp.is_assign_to_student = true)
  ) INTO v_has_split_rubric;

  -- Every review round, not only the grading review: a code walk with assign-to-student parts
  -- needs per-student lines too (#1492, migration 20261211120000). Keeping the old
  -- `AND is_grading_review` gate here would undo #1492 whenever this migration applies after it.
  IF v_has_split_rubric THEN
    SELECT sum(score) INTO shared_hand_score FROM (
      SELECT c.id,
        CASE
          WHEN c.is_deduction_only THEN greatest(-coalesce(sum(comments.points), 0), -c.total_points)
          WHEN c.is_additive THEN least(coalesce(sum(comments.points), 0), c.total_points)
          ELSE greatest(c.total_points - coalesce(sum(comments.points), 0), 0)
        END AS score
      FROM public.submission_reviews sr
      INNER JOIN public.rubric_criteria c ON c.rubric_id = sr.rubric_id
      INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id
      INNER JOIN public.rubric_checks ch ON ch.rubric_criteria_id = c.id
      LEFT JOIN (
        SELECT sum(sc.points) AS points, sc.rubric_check_id FROM public.submission_comments sc
        WHERE sc.submission_review_id = p_submission_review_id AND sc.deleted_at IS NULL AND sc.points IS NOT NULL
        GROUP BY sc.rubric_check_id
        UNION ALL
        SELECT sum(sfc.points) AS points, sfc.rubric_check_id FROM public.submission_file_comments sfc
        WHERE sfc.submission_review_id = p_submission_review_id AND sfc.deleted_at IS NULL AND sfc.points IS NOT NULL
        GROUP BY sfc.rubric_check_id
        UNION ALL
        SELECT sum(sac.points) AS points, sac.rubric_check_id FROM public.submission_artifact_comments sac
        WHERE sac.submission_review_id = p_submission_review_id AND sac.deleted_at IS NULL AND sac.points IS NOT NULL
        GROUP BY sac.rubric_check_id
      ) AS comments ON comments.rubric_check_id = ch.id
      WHERE sr.id = p_submission_review_id
        AND rp.is_individual_grading = false
        AND rp.is_assign_to_student = false
      GROUP BY c.id
    ) AS shared_combo;

    IF shared_hand_score IS NULL THEN
      shared_hand_score := 0;
    END IF;

    -- Same tweak + autograde applied to every group member's line (shared_base + individual slice).
    shared_base := shared_hand_score + calculated_autograde_score + current_tweak;
    v_shared_base_stored := shared_base;

    IF v_targets IS NOT NULL AND cardinality(v_targets) > 0 THEN
      per_student_totals := '{}'::jsonb;
      FOREACH v_student IN ARRAY v_targets
      LOOP
        v_ind := coalesce((coalesce(individual_scores_result, '{}'::jsonb) ->> v_student::text)::numeric, 0);
        v_extra := 0;
        IF v_per_student_tweaks IS NOT NULL AND jsonb_typeof(v_per_student_tweaks) = 'object' THEN
          BEGIN
            v_extra := coalesce((nullif(trim(v_per_student_tweaks ->> v_student::text), ''))::numeric, 0);
            -- Same NaN / infinity / out-of-range reasoning as the sum above.
            IF v_extra = 'NaN'::numeric
               OR v_extra = 'Infinity'::numeric
               OR v_extra = '-Infinity'::numeric THEN
              v_extra := 0;
            END IF;
          EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
            v_extra := 0;
          END;
        END IF;
        v_line := shared_base + v_ind + v_extra;
        IF should_cap AND assignment_total_points IS NOT NULL THEN
          v_line := least(v_line, assignment_total_points);
        END IF;
        -- Floor each per-student line at 0, mirroring the overall total.
        v_line := greatest(v_line, 0);
        per_student_totals := per_student_totals || jsonb_build_object(v_student::text, v_line);
      END LOOP;
    END IF;
  END IF;

  UPDATE public.submission_reviews
  SET total_score = calculated_score,
      total_autograde_score = calculated_autograde_score,
      individual_scores = individual_scores_result,
      per_student_grading_totals = per_student_totals,
      per_student_grading_shared_base = v_shared_base_stored
  WHERE id = p_submission_review_id;
END;
$function$;

-- _recompute_grading_reviews_after_group_membership_change: from
-- 20261213120100_per_student_totals_full_credit_and_recompute_coverage.sql. Skips archived groups'
-- reviews and still recalculates the gradebook.
CREATE OR REPLACE FUNCTION public._recompute_grading_reviews_after_group_membership_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_group_id bigint;
  r record;
  v_member record;
  v_review_ids bigint[];
BEGIN
  FOR v_group_id IN
    SELECT DISTINCT g FROM unnest(ARRAY[
      CASE WHEN TG_OP <> 'INSERT' THEN OLD.assignment_group_id END,
      CASE WHEN TG_OP <> 'DELETE' THEN NEW.assignment_group_id END
    ]) AS g
    WHERE g IS NOT NULL
  LOOP
    CONTINUE WHEN NOT public._deferred_recompute_claim('group:' || v_group_id);
    -- Every review of the group's submissions, not only submissions.grading_review_id: the
    -- recompute writes per-student totals in every round (code walks included), and each of them
    -- reads the grade targets.
    SELECT coalesce(array_agg(sr.id ORDER BY sr.id), '{}') INTO v_review_ids
    FROM public.submissions s
    INNER JOIN public.submission_reviews sr ON sr.submission_id = s.id
    -- None for an archived group: its reviews are frozen. The gradebook loop below still runs, because the
    -- student who left no longer has the group's grade.
    INNER JOIN public.assignment_groups ag ON ag.id = s.assignment_group_id AND ag.archived_at IS NULL
    WHERE s.assignment_group_id = v_group_id;
    -- Lock the review rows (in id order) before any recompute takes its advisory lock:
    -- lock_submission_review_for_comment takes the row lock first and the comment trigger then
    -- asks for the advisory lock, so taking them in the other order here could deadlock.
    PERFORM 1 FROM public.submission_reviews WHERE id = ANY(v_review_ids) ORDER BY id FOR UPDATE;
    FOR r IN SELECT unnest(v_review_ids) AS id
    LOOP
      PERFORM public._submission_review_recompute_scores(r.id);
    END LOOP;
  END LOOP;

  -- Gradebook rows of the students whose membership changed. The departing student's row is the
  -- one the review UPDATE above cannot reach; the joining student's is enqueued here too, so it
  -- does not depend on the review map changing (a rubric without split parts has none).
  FOR v_member IN
    SELECT DISTINCT m.profile_id, m.assignment_id
    FROM (
      SELECT OLD.profile_id AS profile_id, OLD.assignment_id AS assignment_id
      WHERE TG_OP = 'DELETE'
         OR (TG_OP = 'UPDATE' AND (OLD.profile_id IS DISTINCT FROM NEW.profile_id
                                   OR OLD.assignment_group_id IS DISTINCT FROM NEW.assignment_group_id
                                   OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id))
      UNION ALL
      SELECT NEW.profile_id, NEW.assignment_id
      WHERE TG_OP = 'INSERT'
         OR (TG_OP = 'UPDATE' AND (OLD.profile_id IS DISTINCT FROM NEW.profile_id
                                   OR OLD.assignment_group_id IS DISTINCT FROM NEW.assignment_group_id
                                   OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id))
    ) m
    WHERE m.profile_id IS NOT NULL AND m.assignment_id IS NOT NULL
  LOOP
    CONTINUE WHEN NOT public._deferred_recompute_claim(
      'group_member_gradebook:' || v_member.assignment_id || ':' || v_member.profile_id
    );
    FOR r IN
      SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
      FROM public.gradebook_columns gc
      INNER JOIN public.gradebook_column_students gcs
        ON gcs.gradebook_column_id = gc.id AND gcs.student_id = v_member.profile_id
      WHERE gc.dependencies->'assignments' @> to_jsonb(ARRAY[v_member.assignment_id]::bigint[])
    LOOP
      PERFORM public.enqueue_gradebook_row_recalculation(
        r.class_id, r.gradebook_id, r.student_id, r.is_private, 'group_membership_change', NULL
      );
    END LOOP;
  END LOOP;

  RETURN NULL;
END;
$function$;

-- _submission_conflicted_grader_profile_ids: from
-- 20261225110000_grading_automation_profiles_and_reminders.sql. Includes the former members of an
-- archived group.
CREATE OR REPLACE FUNCTION public._submission_conflicted_grader_profile_ids(p_class_id bigint, p_assignment_id bigint, p_profile_id uuid, p_assignment_group_id bigint)
 RETURNS uuid[]
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  WITH submitter_profiles AS (
    SELECT p_profile_id AS pid WHERE p_profile_id IS NOT NULL
    UNION
    SELECT agm.profile_id AS pid
    FROM public.assignment_groups_members agm
    WHERE p_assignment_group_id IS NOT NULL
      AND agm.assignment_group_id = p_assignment_group_id
      AND agm.assignment_id = p_assignment_id
    UNION
    -- An archived group's submission is the work of the members it had.
    SELECT unnest(snap.former_member_profile_ids) AS pid
    FROM public.assignment_group_archive_snapshots snap
    WHERE p_assignment_group_id IS NOT NULL
      AND snap.assignment_group_id = p_assignment_group_id
  )
  SELECT COALESCE(array_agg(DISTINCT gc.grader_profile_id), '{}'::uuid[])
  FROM public.grading_conflicts gc
  JOIN submitter_profiles sp ON sp.pid = gc.student_profile_id
  WHERE gc.class_id = p_class_id;
$function$;

-- update_review_assignments_on_submission_deactivation: from
-- 20261223200000_regrade-late-commits-after-extension.sql. Leaves review assignments in place when
-- the student has joined a group, and in an archived group.
CREATE OR REPLACE FUNCTION public.update_review_assignments_on_submission_deactivation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    new_active_submission_id bigint;
    successor_is_active boolean := false;
    moved_rubric_ids bigint[] := '{}'::bigint[];
    blocking_conflicts_count integer := 0;
    deleted_conflicting_assignments integer := 0;
    updated_assignments_count integer := 0;
    updated_links_count integer := 0;
    reset_submission_reviews_count integer := 0;
    unreleased_grading_reviews_count integer := 0;
BEGIN
    -- Only proceed if is_active changed from true to false.
    IF OLD.is_active = true AND NEW.is_active = false THEN
        -- Find the replacement submission for the same assignment and student/group.
        -- Prefer currently-active successors, but fall back to the most recent
        -- non-staged submission to support out-of-order activation/deactivation flows.
        IF OLD.assignment_group_id IS NOT NULL THEN
            -- An archived group's reviews stay on the submission they were written for.
            IF public._lock_submission_group_is_archived(OLD.id) THEN
                RETURN NEW;
            END IF;

            SELECT id INTO new_active_submission_id
            FROM public.submissions
            WHERE assignment_id = OLD.assignment_id
              AND assignment_group_id = OLD.assignment_group_id
              AND is_active = true
              AND id != OLD.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1;
            successor_is_active := new_active_submission_id IS NOT NULL;

            IF new_active_submission_id IS NULL THEN
                SELECT id INTO new_active_submission_id
                FROM public.submissions
                WHERE assignment_id = OLD.assignment_id
                  AND assignment_group_id = OLD.assignment_group_id
                  AND NOT is_staged
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        ELSE
            -- The student joined a group, which deactivated this submission. Nothing replaces it: an older
            -- individual submission is not a successor, and moving finished review assignments there would
            -- also reopen them (ADR 4, section 5).
            IF EXISTS (
                SELECT 1 FROM public.assignment_groups_members agm
                WHERE agm.assignment_id = OLD.assignment_id
                  AND agm.profile_id = OLD.profile_id
            ) THEN
                RETURN NEW;
            END IF;

            SELECT id INTO new_active_submission_id
            FROM public.submissions
            WHERE assignment_id = OLD.assignment_id
              AND profile_id = OLD.profile_id
              AND is_active = true
              AND id != OLD.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1;
            successor_is_active := new_active_submission_id IS NOT NULL;

            IF new_active_submission_id IS NULL THEN
                SELECT id INTO new_active_submission_id
                FROM public.submissions
                WHERE assignment_id = OLD.assignment_id
                  AND profile_id = OLD.profile_id
                  AND NOT is_staged
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        END IF;

        IF new_active_submission_id IS NOT NULL THEN
            SELECT COALESCE(array_agg(DISTINCT ra.rubric_id), '{}'::bigint[])
            INTO moved_rubric_ids
            FROM public.review_assignments ra
            WHERE ra.submission_id = OLD.id;

            INSERT INTO public.submission_reviews (
                submission_id,
                rubric_id,
                class_id,
                name,
                total_score,
                total_autograde_score,
                tweak
            )
            SELECT
                new_active_submission_id,
                ra.rubric_id,
                ra.class_id,
                (SELECT name FROM public.rubrics WHERE id = ra.rubric_id),
                0,
                0,
                0
            FROM public.review_assignments ra
            WHERE ra.submission_id = OLD.id
            ON CONFLICT (submission_id, rubric_id) DO NOTHING;

            SELECT COUNT(*)
            INTO blocking_conflicts_count
            FROM public.review_assignments ra_target
            WHERE ra_target.submission_id = new_active_submission_id
              AND EXISTS (
                  SELECT 1
                  FROM public.review_assignments ra_old
                  WHERE ra_old.submission_id = OLD.id
                    AND ra_old.assignee_profile_id = ra_target.assignee_profile_id
                    AND ra_old.rubric_id = ra_target.rubric_id
              )
              AND (
                  ra_target.completed_at IS NOT NULL
                  OR EXISTS (
                      SELECT 1
                      FROM public.submission_comments sc
                      WHERE sc.submission_review_id = ra_target.submission_review_id
                        AND sc.author = ra_target.assignee_profile_id
                        AND sc.deleted_at IS NULL
                      UNION ALL
                      SELECT 1
                      FROM public.submission_file_comments sfc
                      WHERE sfc.submission_review_id = ra_target.submission_review_id
                        AND sfc.author = ra_target.assignee_profile_id
                        AND sfc.deleted_at IS NULL
                      UNION ALL
                      SELECT 1
                      FROM public.submission_artifact_comments sac
                      WHERE sac.submission_review_id = ra_target.submission_review_id
                        AND sac.author = ra_target.assignee_profile_id
                        AND sac.deleted_at IS NULL
                  )
              );

            IF blocking_conflicts_count > 0 THEN
                RAISE EXCEPTION
                    'Cannot move review assignments from submission % to %: % conflicting target assignment(s) already have progress.',
                    OLD.id,
                    new_active_submission_id,
                    blocking_conflicts_count;
            END IF;

            DELETE FROM public.review_assignments ra_target
            WHERE ra_target.submission_id = new_active_submission_id
              AND ra_target.completed_at IS NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.submission_comments sc
                  WHERE sc.submission_review_id = ra_target.submission_review_id
                    AND sc.author = ra_target.assignee_profile_id
                    AND sc.deleted_at IS NULL
                  UNION ALL
                  SELECT 1
                  FROM public.submission_file_comments sfc
                  WHERE sfc.submission_review_id = ra_target.submission_review_id
                    AND sfc.author = ra_target.assignee_profile_id
                    AND sfc.deleted_at IS NULL
                  UNION ALL
                  SELECT 1
                  FROM public.submission_artifact_comments sac
                  WHERE sac.submission_review_id = ra_target.submission_review_id
                    AND sac.author = ra_target.assignee_profile_id
                    AND sac.deleted_at IS NULL
              )
              AND EXISTS (
                  SELECT 1
                  FROM public.review_assignments ra_old
                  WHERE ra_old.submission_id = OLD.id
                    AND ra_old.assignee_profile_id = ra_target.assignee_profile_id
                    AND ra_old.rubric_id = ra_target.rubric_id
              );
            GET DIAGNOSTICS deleted_conflicting_assignments = ROW_COUNT;

            UPDATE public.review_assignments
            SET submission_id = new_active_submission_id,
                completed_at = NULL,
                completed_by = NULL
            WHERE submission_id = OLD.id;
            GET DIAGNOSTICS updated_assignments_count = ROW_COUNT;

            UPDATE public.review_assignments AS ra
            SET submission_review_id = sr.id
            FROM public.submission_reviews AS sr
            WHERE ra.submission_id = new_active_submission_id
              AND ra.rubric_id = ANY(moved_rubric_ids)
              AND sr.submission_id = new_active_submission_id
              AND sr.rubric_id = ra.rubric_id;
            GET DIAGNOSTICS updated_links_count = ROW_COUNT;

            IF array_length(moved_rubric_ids, 1) > 0 THEN
                UPDATE public.submission_reviews
                SET completed_at = NULL,
                    completed_by = NULL
                WHERE submission_id = new_active_submission_id
                  AND rubric_id = ANY(moved_rubric_ids);
                GET DIAGNOSTICS reset_submission_reviews_count = ROW_COUNT;

                IF successor_is_active THEN
                    UPDATE public.submission_reviews AS sr
                    SET released = false
                    FROM public.submissions AS s
                    WHERE s.id = new_active_submission_id
                      AND sr.id = s.grading_review_id
                      AND sr.rubric_id = ANY(moved_rubric_ids)
                      AND sr.released;
                    GET DIAGNOSTICS unreleased_grading_reviews_count = ROW_COUNT;
                END IF;
            END IF;

            RAISE LOG 'Updated submission % -> % (successor active: %): deleted % conflicting assignments, moved % assignments, updated % submission_review links, reset % submission_reviews, unreleased % grading reviews. Comments intentionally left on old submission.',
                OLD.id,
                new_active_submission_id,
                successor_is_active,
                deleted_conflicting_assignments,
                updated_assignments_count,
                updated_links_count,
                reset_submission_reviews_count,
                unreleased_grading_reviews_count;
        ELSE
            RAISE LOG 'No new active submission found for deactivated submission_id %', OLD.id;
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;

-- _submission_review_unready_reason: from 20261226110000_submission_ingestion_leases.sql. A
-- submission of an archived group can't be graded, so bulk assignment skips it.
CREATE OR REPLACE FUNCTION public._submission_review_unready_reason(p_submission_id bigint)
 RETURNS text
 LANGUAGE sql
 STABLE COST 10000
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN EXISTS (
           SELECT 1 FROM public.assignment_groups ag
           WHERE ag.id = s.assignment_group_id AND ag.archived_at IS NOT NULL
         )
      THEN 'group_archived'
    WHEN s.ingestion_pending THEN 'ingestion_pending'
    WHEN s.submitted_via IN ('upload', 'pr')
         AND NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = s.id)
      THEN 'no_files'
    WHEN s.submitted_via = 'git' AND COALESCE(s.run_number, 0) = 0
         AND EXISTS (SELECT 1 FROM public.workflow_run_error w WHERE w.submission_id = s.id)
      THEN 'rejected_push'
    WHEN s.submitted_via = 'manual'
         AND EXISTS (
           SELECT 1 FROM public.exam_scanned_submissions e
           WHERE e.submission_id = s.id AND e.finalized_at IS NULL
         )
      THEN 'exam_scan_unfinalized'
    WHEN EXISTS (
           SELECT 1
           FROM public.submissions r
           JOIN public.submission_ingestion_leases l
             ON l.submission_id = r.id
            AND l.leased_at > now() - interval '120 seconds'
           WHERE r.assignment_id = s.assignment_id
             AND r.id <> s.id
             AND r.ingestion_pending
             AND r.activate_on_ingestion_complete
             AND (
                   (s.assignment_group_id IS NOT NULL AND r.assignment_group_id = s.assignment_group_id)
                OR (s.assignment_group_id IS NULL AND r.assignment_group_id IS NULL AND r.profile_id = s.profile_id)
             )
         )
      THEN 'replacement_syncing'
  END
  FROM public.submissions s
  WHERE s.id = p_submission_id;
$function$;

-- _require_review_assignment_submission_ready: from 20261226110000_submission_ingestion_leases.sql.
-- Adds the message for group_archived.
CREATE OR REPLACE FUNCTION public._require_review_assignment_submission_ready(p_class_id bigint, p_submission_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_reason text;
BEGIN
  IF (
       public.authorizeforclassgrader(p_class_id)
       OR p_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))
     ) IS NOT TRUE THEN
    RAISE EXCEPTION 'Access denied: grader or manage_review_assignments permission is required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_reason := public._submission_review_unready_reason(p_submission_id);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'Submission % is not ready to be assigned for grading: %', p_submission_id,
      CASE v_reason
        WHEN 'group_archived' THEN 'its group is archived'
        WHEN 'ingestion_pending' THEN 'its files are still syncing'
        WHEN 'no_files' THEN 'it has no files'
        WHEN 'rejected_push' THEN 'the push was rejected'
        WHEN 'exam_scan_unfinalized' THEN 'its exam scan is not finalized'
        WHEN 'replacement_syncing' THEN 'a newer submission is still syncing'
        ELSE v_reason
      END
      USING ERRCODE = 'check_violation',
            DETAIL = v_reason;
  END IF;
END;
$function$;

-- release_all_grading_reviews_for_assignment: from 20260811130000_release_grading_review_only.sql.
-- Skips archived groups.
CREATE OR REPLACE FUNCTION public.release_all_grading_reviews_for_assignment(assignment_id bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SET statement_timeout TO '3min'
AS $function$
DECLARE
    affected_rows integer;
BEGIN

    -- Validate that the assignment exists
    IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = assignment_id) THEN
        RAISE EXCEPTION 'Assignment with id % does not exist', assignment_id
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM public._lock_assignment_groups_for_review_write(release_all_grading_reviews_for_assignment.assignment_id);
    -- Release the GRADING review of every active submission for this assignment. Self-review and
    -- meta-grading rounds are left alone: releasing them exposes meta-grader comments to students.
    UPDATE public.submission_reviews
    SET released = true
    FROM public.submissions s
    WHERE submission_reviews.submission_id = s.id
    AND submission_reviews.id = s.grading_review_id
    AND s.assignment_id = release_all_grading_reviews_for_assignment.assignment_id
    AND submission_reviews.released = false
    AND s.is_active = true
    AND NOT public._submission_in_archived_group(s.id);

    GET DIAGNOSTICS affected_rows = ROW_COUNT;

    RETURN affected_rows;
END;
$function$;

-- unrelease_all_grading_reviews_for_assignment: from
-- 20260811130000_release_grading_review_only.sql. Skips archived groups.
CREATE OR REPLACE FUNCTION public.unrelease_all_grading_reviews_for_assignment(assignment_id bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SET statement_timeout TO '3min'
AS $function$
DECLARE
    affected_rows integer;
BEGIN
    -- Validate that the assignment exists
    IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = assignment_id) THEN
        RAISE EXCEPTION 'Assignment with id % does not exist', assignment_id
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM public._lock_assignment_groups_for_review_write(unrelease_all_grading_reviews_for_assignment.assignment_id);
    -- Unrelease the GRADING review only, mirroring the release direction above.
    UPDATE public.submission_reviews
    SET released = false
    FROM public.submissions s
    WHERE submission_reviews.submission_id = s.id
    AND submission_reviews.id = s.grading_review_id
    AND s.assignment_id = unrelease_all_grading_reviews_for_assignment.assignment_id
    AND submission_reviews.released = true
    AND s.is_active = true
    AND NOT public._submission_in_archived_group(s.id);

    GET DIAGNOSTICS affected_rows = ROW_COUNT;

    RETURN affected_rows;
END;
$function$;

-- release_code_walk_reviews_for_assignment: from
-- 20261020120000_release_code_walk_reviews_for_assignment.sql. Skips archived groups.
CREATE OR REPLACE FUNCTION public.release_code_walk_reviews_for_assignment(p_assignment_id bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET statement_timeout TO '3min'
AS $function$
DECLARE
  affected_rows integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = p_assignment_id) THEN
    RAISE EXCEPTION 'Assignment with id % does not exist', p_assignment_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public._lock_assignment_groups_for_review_write(p_assignment_id);
  UPDATE public.submission_reviews sr
  SET released = true
  FROM public.submissions s, public.rubrics r
  WHERE sr.submission_id = s.id
    AND sr.rubric_id = r.id
    AND r.review_round = 'code-walk'
    AND r.assignment_id = p_assignment_id
    AND s.assignment_id = p_assignment_id
    AND s.is_active = true
    AND NOT public._submission_in_archived_group(s.id)
    AND sr.completed_at IS NOT NULL
    AND sr.released = false;

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows;
END;
$function$;

-- unrelease_code_walk_reviews_for_assignment: from
-- 20261020120000_release_code_walk_reviews_for_assignment.sql. Skips archived groups.
CREATE OR REPLACE FUNCTION public.unrelease_code_walk_reviews_for_assignment(p_assignment_id bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET statement_timeout TO '3min'
AS $function$
DECLARE
  affected_rows integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = p_assignment_id) THEN
    RAISE EXCEPTION 'Assignment with id % does not exist', p_assignment_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public._lock_assignment_groups_for_review_write(p_assignment_id);
  UPDATE public.submission_reviews sr
  SET released = false
  FROM public.submissions s, public.rubrics r
  WHERE sr.submission_id = s.id
    AND sr.rubric_id = r.id
    AND r.review_round = 'code-walk'
    AND r.assignment_id = p_assignment_id
    AND s.assignment_id = p_assignment_id
    AND s.is_active = true
    AND NOT public._submission_in_archived_group(s.id)
    AND sr.released = true;

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows;
END;
$function$;

-- release_grading_reviews_for_submissions: from 20260811130000_release_grading_review_only.sql.
-- Skips archived groups.
CREATE OR REPLACE FUNCTION public.release_grading_reviews_for_submissions(p_assignment_id bigint, p_submission_ids bigint[])
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE
  affected_rows integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = p_assignment_id) THEN
    RAISE EXCEPTION 'Assignment with id % does not exist', p_assignment_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_submission_ids IS NULL OR cardinality(p_submission_ids) = 0 THEN
    RETURN 0;
  END IF;

  PERFORM public._lock_assignment_groups_for_review_write(p_assignment_id);
  UPDATE public.submission_reviews sr
  SET released = true
  FROM public.submissions s
  WHERE sr.submission_id = s.id
    AND sr.id = s.grading_review_id
    AND s.assignment_id = p_assignment_id
    AND s.is_active = true
    AND NOT public._submission_in_archived_group(s.id)
    AND s.id = ANY (p_submission_ids)
    AND sr.released = false;

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows;
END;
$function$;

-- unrelease_grading_reviews_for_submissions: from 20260811130000_release_grading_review_only.sql.
-- Skips archived groups.
CREATE OR REPLACE FUNCTION public.unrelease_grading_reviews_for_submissions(p_assignment_id bigint, p_submission_ids bigint[])
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE
  affected_rows integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE id = p_assignment_id) THEN
    RAISE EXCEPTION 'Assignment with id % does not exist', p_assignment_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_submission_ids IS NULL OR cardinality(p_submission_ids) = 0 THEN
    RETURN 0;
  END IF;

  PERFORM public._lock_assignment_groups_for_review_write(p_assignment_id);
  UPDATE public.submission_reviews sr
  SET released = false
  FROM public.submissions s
  WHERE sr.submission_id = s.id
    AND sr.id = s.grading_review_id
    AND s.assignment_id = p_assignment_id
    AND s.is_active = true
    AND NOT public._submission_in_archived_group(s.id)
    AND s.id = ANY (p_submission_ids)
    AND sr.released = true;

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows;
END;
$function$;

-- create_submission_reviews_for_code_walk_rubric: from 20250822193218_code-walk-rubrics.sql. A code
-- walk added later has nothing to grade in an archived group.
CREATE OR REPLACE FUNCTION public.create_submission_reviews_for_code_walk_rubric()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  submission_record RECORD;
  assignment_class_id bigint;
BEGIN
  -- Only process for code-walk rubrics with an assignment
  IF NEW.assignment_id IS NOT NULL AND NEW.review_round::text = 'code-walk' THEN

    -- Handle INSERT: always create submission reviews for all existing submissions
    -- Handle UPDATE: only if review_round changed TO code-walk or assignment_id changed
    IF TG_OP = 'INSERT' OR
       (TG_OP = 'UPDATE' AND
        ((OLD.review_round IS DISTINCT FROM NEW.review_round AND NEW.review_round::text = 'code-walk') OR
         (OLD.assignment_id IS DISTINCT FROM NEW.assignment_id))) THEN

      -- Get the class_id from the assignment
      SELECT a.class_id INTO assignment_class_id
      FROM public.assignments a
      WHERE a.id = NEW.assignment_id;

      PERFORM public._lock_assignment_groups_for_review_write(NEW.assignment_id);

      -- Loop through all existing submissions for this assignment
      FOR submission_record IN
        SELECT s.id as submission_id, s.class_id
        FROM public.submissions s
        WHERE s.assignment_id = NEW.assignment_id
          AND NOT public._submission_in_archived_group(s.id)
      LOOP
        -- Check if a submission review already exists for this rubric and submission
        -- This prevents duplicate reviews if the trigger runs multiple times
        IF NOT EXISTS (
          SELECT 1
          FROM public.submission_reviews sr
          WHERE sr.submission_id = submission_record.submission_id
            AND sr.rubric_id = NEW.id
        ) THEN
          -- Create the submission review for this code-walk rubric
          INSERT INTO public.submission_reviews (
            total_score,
            tweak,
            class_id,
            submission_id,
            name,
            rubric_id,
            total_autograde_score,
            released
          ) VALUES (
            0,
            0,
            submission_record.class_id,
            submission_record.submission_id,
            COALESCE(NEW.name, 'Code Walk'),
            NEW.id,
            0,
            false
          );
        END IF;
      END LOOP;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- update_rubric_full_with_report: from 20261230140200_rubric_round_uniqueness_and_comment_points_source.sql.
-- Leaves the comments and regrade decisions of archived groups' submissions as they are when a check
-- changes points or options, or is removed.
CREATE OR REPLACE FUNCTION public.update_rubric_full_with_report(p_rubric jsonb, p_confirm_delete_check_ids bigint[] DEFAULT ARRAY[]::bigint[], p_previewed_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_expected_active_comment_count integer DEFAULT NULL::integer, p_expected_active_item_keys text[] DEFAULT NULL::text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET statement_timeout TO '3min'
AS $function$
DECLARE
  v_rubric_id bigint;
  v_class_id bigint;
  v_assignment_id bigint;
  v_review_round review_round;

  v_is_new_rubric boolean := false;
  v_broad_change boolean := false;

  v_old_name text;
  v_old_description text;
  v_old_is_private boolean;
  v_old_cap boolean;
  v_old_hide_unless_assigned boolean;
  v_old_assignment_id bigint;
  v_old_review_round review_round;
  v_link_round review_round;
  v_linked_rubric_id bigint;
  v_link_rows int := 0;

  v_new_name text;
  v_new_description text;
  v_new_is_private boolean;
  v_new_cap boolean;
  v_new_hide_unless_assigned boolean;

  v_parts_added int := 0;
  v_parts_updated int := 0;
  v_parts_removed int := 0;
  v_criteria_added int := 0;
  v_criteria_updated int := 0;
  v_criteria_removed int := 0;
  v_checks_added int := 0;
  v_checks_updated int := 0;
  v_checks_removed int := 0;
  v_checks_points_cascaded int := 0;
  v_comments_deleted int := 0;
  v_tmp_count int := 0;
  v_refs_added int := 0;
  v_refs_removed int := 0;
  v_reviews_recomputed int := 0;
  v_foreign_ids_remapped int := 0;
  v_ref_ids bigint[];

  -- Input map key -> real DB id, after insert/update phases.
  v_part_id_map jsonb := '{}'::jsonb;
  v_criteria_id_map jsonb := '{}'::jsonb;
  v_check_id_map jsonb := '{}'::jsonb;

  v_part jsonb;
  v_criterion jsonb;
  v_check jsonb;
  v_ref jsonb;

  v_input_part_id bigint;
  v_input_criteria_id bigint;
  v_input_check_id bigint;
  v_part_id bigint;
  v_criteria_id bigint;
  v_check_id bigint;
  v_review_id bigint;

  v_part_ord int;
  v_crit_ord int;
  v_check_ord int;
  v_part_map_key text;
  v_criteria_map_key text;
  v_check_map_key text;

  -- (#1402) What each payload item resolved to, decided once before any write: position key
  -- ('p', 'p_c', 'p_c_k') -> id of the existing row it updates. A key that is absent is new.
  v_part_target jsonb := '{}'::jsonb;
  v_criteria_target jsonb := '{}'::jsonb;
  v_check_target jsonb := '{}'::jsonb;
  v_kept_part_ids bigint[] := ARRAY[]::bigint[];
  v_kept_criteria_ids bigint[] := ARRAY[]::bigint[];
  v_kept_check_ids bigint[] := ARRAY[]::bigint[];
  v_comments_points_kept int := 0;
  v_constraint_name text;

  v_points_changed_check_ids bigint[] := ARRAY[]::bigint[];
  v_removed_check_ids bigint[] := ARRAY[]::bigint[];
  v_in_use_check_ids bigint[] := ARRAY[]::bigint[];
  v_affected_review_ids bigint[] := ARRAY[]::bigint[];
  v_actual_active_comment_count int := 0;
  v_actual_active_item_keys text[] := ARRAY[]::text[];
  v_expected_active_item_keys text[] := ARRAY[]::text[];
  v_open_comment_regrade_ids bigint[] := ARRAY[]::bigint[];
  v_affected_comment_regrade_ids bigint[] := ARRAY[]::bigint[];
  v_has_newer_activity boolean := false;
  v_actor_profile_id uuid;
  v_deleted_checks_report jsonb := NULL;

  v_old_is_individual_grading boolean;
  v_old_is_assign_to_student boolean;
  v_old_rubric_part_id bigint;
  v_old_total_points int;
  v_old_is_additive boolean;
  v_old_is_deduction_only boolean;
  v_old_points numeric;
  v_old_options jsonb;
  v_old_criteria_id bigint;

  -- Submissions of archived groups on this assignment. Their comments keep their points and stay.
  v_archived_submission_ids bigint[] := ARRAY[]::bigint[];
  v_previous_review_write text;

  v_bad_name text;
  v_bad_parent_name text;
  v_bad_points numeric;

  v_changes text[] := ARRAY[]::text[];
  v_summary text;
BEGIN
  v_rubric_id := NULLIF((p_rubric->>'id')::bigint, 0);
  v_class_id := (p_rubric->>'class_id')::bigint;
  v_assignment_id := (p_rubric->>'assignment_id')::bigint;
  v_review_round := (p_rubric->>'review_round')::review_round;
  v_new_name := p_rubric->>'name';
  v_new_description := p_rubric->>'description';
  v_new_is_private := COALESCE((p_rubric->>'is_private')::boolean, false);
  v_new_cap := COALESCE((p_rubric->>'cap_score_to_assignment_points')::boolean, false);
  v_new_hide_unless_assigned := CASE
    WHEN p_rubric ? 'hide_unless_assigned'
    THEN (p_rubric->>'hide_unless_assigned')::boolean
  END;

  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'class_id is required';
  END IF;
  IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_rubrics')) THEN
    RAISE EXCEPTION 'Not authorized to edit rubrics in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_assignment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.assignments a WHERE a.id = v_assignment_id AND a.class_id = v_class_id
  ) THEN
    RAISE EXCEPTION 'Assignment % does not belong to class %', v_assignment_id, v_class_id;
  END IF;

  -- Held until the save commits, so a group is archived either before this list is read or after the save.
  PERFORM public._lock_assignment_groups_for_review_write(v_assignment_id);
  SELECT COALESCE(array_agg(s.id), ARRAY[]::bigint[]) INTO v_archived_submission_ids
  FROM public.assignment_groups ag
  JOIN public.submissions s ON s.assignment_group_id = ag.id
  WHERE ag.assignment_id = v_assignment_id AND ag.archived_at IS NOT NULL;
  IF v_new_name IS NULL OR length(trim(v_new_name)) = 0 THEN
    RAISE EXCEPTION 'Rubric name is required';
  END IF;

  SELECT ur.private_profile_id
  INTO v_actor_profile_id
  FROM public.user_roles ur
  WHERE ur.user_id = auth.uid()
    AND ur.class_id = v_class_id
    AND ur.disabled = false
  ORDER BY ur.id ASC
  LIMIT 1;

  SELECT array_agg(DISTINCT (ref->>'referenced_rubric_check_id')::bigint)
  INTO v_ref_ids
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
       jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk,
       jsonb_array_elements(COALESCE(chk->'references', '[]'::jsonb)) ref
  WHERE ref->>'referenced_rubric_check_id' IS NOT NULL;

  IF v_ref_ids IS NOT NULL AND cardinality(v_ref_ids) <> (
    SELECT count(*) FROM public.rubric_checks rc
    WHERE rc.id = ANY (v_ref_ids) AND rc.class_id = v_class_id
  ) THEN
    RAISE EXCEPTION 'Referenced rubric check does not belong to class %', v_class_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  ----------------------------------------------------------------
  -- Reject negative points before touching anything.
  ----------------------------------------------------------------
  SELECT crit->>'name', part->>'name', (crit->>'total_points')::numeric
  INTO v_bad_name, v_bad_parent_name, v_bad_points
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit
  WHERE COALESCE((crit->>'total_points')::numeric, 0) < 0
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Criterion "%" in part "%" has negative total_points (%). Total points must be zero or greater; for deductions set the criterion scoring mode to deduct-from-total or deduction-only instead of using negative points.',
      COALESCE(v_bad_name, '(unnamed)'), COALESCE(v_bad_parent_name, '(unnamed)'), v_bad_points
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT chk->>'name', crit->>'name', (chk->>'points')::numeric
  INTO v_bad_name, v_bad_parent_name, v_bad_points
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
       jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk
  WHERE COALESCE((chk->>'points')::numeric, 0) < 0
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Check "%" in criterion "%" has negative points (%). Points must be zero or greater; for deductions set the criterion scoring mode to deduct-from-total or deduction-only instead of using negative points.',
      COALESCE(v_bad_name, '(unnamed)'), COALESCE(v_bad_parent_name, '(unnamed)'), v_bad_points
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT opt->>'label', chk->>'name', (opt->>'points')::numeric
  INTO v_bad_name, v_bad_parent_name, v_bad_points
  FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
       jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
       jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk,
       jsonb_array_elements(
         CASE WHEN jsonb_typeof(chk->'data'->'options') = 'array'
              THEN chk->'data'->'options'
              ELSE '[]'::jsonb
         END
       ) opt
  WHERE COALESCE((opt->>'points')::numeric, 0) < 0
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Option "%" in check "%" has negative points (%). Points must be zero or greater; for deductions set the criterion scoring mode to deduct-from-total or deduction-only instead of using negative points.',
      COALESCE(v_bad_name, '(unnamed)'), COALESCE(v_bad_parent_name, '(unnamed)'), v_bad_points
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_rubric_id IS NULL THEN
    -- (#1402) One rubric per (assignment, review round), for every round. #1333 refused a
    -- second grading or self-review rubric only through the assignments link below, which
    -- let a meta-grading create through when an older, unlinked meta rubric existed, and
    -- never checked code-walk. This refuses them all, linked or not, including the legacy
    -- duplicates that rubrics_assignment_id_review_round_key leaves out. The unique index
    -- decides a race between two creates; its violation is reported the same way.
    IF v_review_round IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.rubrics r
      WHERE r.assignment_id = v_assignment_id AND r.review_round = v_review_round
    ) THEN
      -- Same message as the race below and as #1333's link check: to the editor these are one
      -- case (someone else's rubric holds the round), and tests/e2e/rubrics-by-capability-db
      -- matches it.
      RAISE EXCEPTION 'A rubric for this round was just created by someone else, so your changes weren''t saved. Copy your unsaved YAML before reloading the page to edit it.'
        USING ERRCODE = 'unique_violation', HINT = 'rubric_round_conflict';
    END IF;

    BEGIN
      INSERT INTO public.rubrics (
        name, description, assignment_id, class_id, is_private, review_round,
        cap_score_to_assignment_points, hide_unless_assigned
      )
      VALUES (
        v_new_name, v_new_description, v_assignment_id, v_class_id, v_new_is_private,
        v_review_round, v_new_cap, COALESCE(v_new_hide_unless_assigned, false)
      )
      RETURNING id INTO v_rubric_id;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
      IF v_constraint_name = 'rubrics_assignment_id_review_round_key' THEN
        RAISE EXCEPTION 'A rubric for this round was just created by someone else, so your changes weren''t saved. Copy your unsaved YAML before reloading the page to edit it.'
          USING ERRCODE = 'unique_violation', HINT = 'rubric_round_conflict';
      END IF;
      RAISE;
    END;
    v_is_new_rubric := true;
    v_broad_change := true;
  ELSE
    SELECT name, description, is_private, cap_score_to_assignment_points, hide_unless_assigned,
           assignment_id, review_round
    INTO v_old_name, v_old_description, v_old_is_private, v_old_cap, v_old_hide_unless_assigned,
         v_old_assignment_id, v_old_review_round
    FROM public.rubrics
    WHERE id = v_rubric_id AND class_id = v_class_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Rubric % not found in class %', v_rubric_id, v_class_id;
    END IF;

    IF v_assignment_id IS DISTINCT FROM v_old_assignment_id THEN
      RAISE EXCEPTION 'assignment_id % does not match rubric %''s assignment %',
        v_assignment_id, v_rubric_id, v_old_assignment_id;
    END IF;

    IF v_old_name IS DISTINCT FROM v_new_name
       OR v_old_description IS DISTINCT FROM v_new_description
       OR v_old_is_private IS DISTINCT FROM v_new_is_private
       OR v_old_cap IS DISTINCT FROM v_new_cap
       OR (v_new_hide_unless_assigned IS NOT NULL AND v_old_hide_unless_assigned IS DISTINCT FROM v_new_hide_unless_assigned) THEN
      UPDATE public.rubrics
      SET name = v_new_name,
          description = v_new_description,
          is_private = v_new_is_private,
          cap_score_to_assignment_points = v_new_cap,
          hide_unless_assigned = COALESCE(v_new_hide_unless_assigned, hide_unless_assigned)
      WHERE id = v_rubric_id;
    END IF;

    IF v_old_cap IS DISTINCT FROM v_new_cap THEN
      v_broad_change := true;
    END IF;
  END IF;

  v_link_round := CASE WHEN v_is_new_rubric THEN v_review_round ELSE v_old_review_round END;
  IF v_assignment_id IS NOT NULL
     AND v_link_round IN ('grading-review', 'self-review', 'meta-grading-review') THEN
    SELECT CASE v_link_round
             WHEN 'grading-review' THEN a.grading_rubric_id
             WHEN 'self-review' THEN a.self_review_rubric_id
             ELSE a.meta_grading_rubric_id
           END
    INTO v_linked_rubric_id
    FROM public.assignments a
    WHERE a.id = v_assignment_id;

    IF v_linked_rubric_id IS NULL THEN
      CASE v_link_round
        WHEN 'grading-review' THEN
          UPDATE public.assignments SET grading_rubric_id = v_rubric_id
          WHERE id = v_assignment_id AND grading_rubric_id IS NULL;
          GET DIAGNOSTICS v_link_rows = ROW_COUNT;
        WHEN 'self-review' THEN
          UPDATE public.assignments SET self_review_rubric_id = v_rubric_id
          WHERE id = v_assignment_id AND self_review_rubric_id IS NULL;
          GET DIAGNOSTICS v_link_rows = ROW_COUNT;
        ELSE
          UPDATE public.assignments SET meta_grading_rubric_id = v_rubric_id
          WHERE id = v_assignment_id AND meta_grading_rubric_id IS NULL;
          GET DIAGNOSTICS v_link_rows = ROW_COUNT;
      END CASE;
    END IF;

    IF v_is_new_rubric AND v_link_rows = 0 THEN
      RAISE EXCEPTION 'A rubric for this round was just created by someone else, so your changes weren''t saved. Copy your unsaved YAML before reloading the page to edit it.'
        USING ERRCODE = 'unique_violation', HINT = 'rubric_round_conflict';
    END IF;
  END IF;

  ----------------------------------------------------------------
  -- Resolve every payload item's id once, before any write (#1402).
  --
  -- Each part, criterion and check in the payload is keyed by its position ('p', 'p_c',
  -- 'p_c_k', 1-based) and resolved here, against the rubric as it stands before this call,
  -- to either an existing row of this rubric or "new". Every phase below reads that
  -- decision. Before, each phase looked the input id up in the table again, after earlier
  -- phases had inserted rows: an import carrying ids from another rubric (or another
  -- database) could name the id a new row had just been given, and a later phase then took
  -- the item for that new row and updated it instead of inserting its own.
  --
  -- An id may claim a row only once. A second item carrying the same id (a part, criterion
  -- or check copied inside the YAML) is created as new rather than updating the same row
  -- twice. Non-positive ids (the editor's -1 placeholders) are always new.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_input_part_id := COALESCE((v_part->>'id')::bigint, 0);
    IF v_input_part_id > 0 THEN
      IF NOT v_input_part_id = ANY(v_kept_part_ids)
         AND EXISTS (
           SELECT 1 FROM public.rubric_parts
           WHERE id = v_input_part_id AND rubric_id = v_rubric_id
         ) THEN
        v_kept_part_ids := array_append(v_kept_part_ids, v_input_part_id);
        v_part_target := v_part_target || jsonb_build_object(v_part_ord::text, v_input_part_id);
      ELSE
        v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
      END IF;
    END IF;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_input_criteria_id := COALESCE((v_criterion->>'id')::bigint, 0);
      IF v_input_criteria_id > 0 THEN
        IF NOT v_input_criteria_id = ANY(v_kept_criteria_ids)
           AND EXISTS (
             SELECT 1 FROM public.rubric_criteria
             WHERE id = v_input_criteria_id AND rubric_id = v_rubric_id
           ) THEN
          v_kept_criteria_ids := array_append(v_kept_criteria_ids, v_input_criteria_id);
          v_criteria_target := v_criteria_target
            || jsonb_build_object(v_part_ord::text || '_' || v_crit_ord::text, v_input_criteria_id);
        ELSE
          v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
        END IF;
      END IF;

      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_input_check_id := COALESCE((v_check->>'id')::bigint, 0);
        IF v_input_check_id > 0 THEN
          IF NOT v_input_check_id = ANY(v_kept_check_ids)
             AND EXISTS (
               SELECT 1 FROM public.rubric_checks
               WHERE id = v_input_check_id AND rubric_id = v_rubric_id
             ) THEN
            v_kept_check_ids := array_append(v_kept_check_ids, v_input_check_id);
            v_check_target := v_check_target
              || jsonb_build_object(
                   v_part_ord::text || '_' || v_crit_ord::text || '_' || v_check_ord::text,
                   v_input_check_id
                 );
          ELSE
            v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  ----------------------------------------------------------------
  -- Phase 0: deletes (leaf -> root). A row is kept exactly when a payload item resolved to it.
  ----------------------------------------------------------------
  SELECT COALESCE(array_agg(id), ARRAY[]::bigint[]) INTO v_removed_check_ids
  FROM public.rubric_checks
  WHERE rubric_id = v_rubric_id
    AND id <> ALL (v_kept_check_ids);

  IF array_length(v_removed_check_ids, 1) > 0 THEN
    -- Lock removed rubric_checks rows in deterministic order so concurrent comment or regrade
    -- inserts referencing these checks wait until this save completes, and any already-running
    -- FK-holding transactions commit before we inspect active_usage.
    PERFORM 1
    FROM public.rubric_checks
    WHERE id = ANY(v_removed_check_ids)
    ORDER BY id
    FOR UPDATE;

    -- An archived group's comment-backed regrade request keeps its comment, so clearing rubric_check_id leaves
    -- its target intact. A bare-check regrade request (no backing comment) has only rubric_check_id to identify
    -- what was regraded — in any status (draft, opened, escalated, resolved, or closed) — so its check has to stay.
    IF EXISTS (
      SELECT 1 FROM public.submission_regrade_requests srr
      WHERE srr.rubric_check_id = ANY(v_removed_check_ids)
        AND srr.submission_id = ANY(v_archived_submission_ids)
        AND srr.submission_comment_id IS NULL
        AND srr.submission_file_comment_id IS NULL
        AND srr.submission_artifact_comment_id IS NULL
    ) THEN
      RAISE EXCEPTION 'A rubric check you removed is referenced by a bare-check regrade request from an archived group. That group''s grading history can''t change, so the check has to stay.'
        USING ERRCODE = 'check_violation', HINT = 'rubric_checks_in_archived_regrade_requests';
    END IF;

    -- Identify which removed checks currently have active comments or active bare-check regrade requests.
    WITH active_usage AS (
      SELECT rubric_check_id AS id FROM public.submission_comments
      WHERE rubric_check_id = ANY(v_removed_check_ids) AND deleted_at IS NULL
      UNION
      SELECT rubric_check_id AS id FROM public.submission_file_comments
      WHERE rubric_check_id = ANY(v_removed_check_ids) AND deleted_at IS NULL
      UNION
      SELECT rubric_check_id AS id FROM public.submission_artifact_comments
      WHERE rubric_check_id = ANY(v_removed_check_ids) AND deleted_at IS NULL
      UNION
      SELECT rubric_check_id AS id FROM public.submission_regrade_requests
      WHERE rubric_check_id = ANY(v_removed_check_ids)
        AND submission_comment_id IS NULL
        AND submission_file_comment_id IS NULL
        AND submission_artifact_comment_id IS NULL
        AND status IN ('draft', 'opened', 'escalated')
    )
    SELECT COALESCE(array_agg(id), ARRAY[]::bigint[]) INTO v_in_use_check_ids
    FROM active_usage;

    IF array_length(v_in_use_check_ids, 1) > 0 THEN
      -- Every in-use check must have been explicitly confirmed by the caller.
      IF NOT (v_in_use_check_ids <@ COALESCE(p_confirm_delete_check_ids, ARRAY[]::bigint[])) THEN
        RAISE EXCEPTION 'One or more rubric checks being deleted are currently applied to submissions. Review affected submissions and confirm deletion.'
          USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_checks_in_use';
      END IF;

      -- Lock affected active comments and regrade requests in deterministic id order before
      -- checking timestamps and active_item_keys so concurrent create_regrade_request or
      -- update_regrade_request_status calls cannot mutate them between validation and deletion.
      PERFORM 1
      FROM public.submission_comments
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE;

      PERFORM 1
      FROM public.submission_file_comments
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE;

      PERFORM 1
      FROM public.submission_artifact_comments
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE;

      PERFORM 1
      FROM public.submission_regrade_requests srr
      WHERE srr.id IN (
        SELECT id FROM public.submission_regrade_requests
        WHERE rubric_check_id = ANY(v_in_use_check_ids)
        UNION
        SELECT sc.regrade_request_id FROM public.submission_comments sc
        WHERE sc.rubric_check_id = ANY(v_in_use_check_ids) AND sc.deleted_at IS NULL AND sc.regrade_request_id IS NOT NULL
        UNION
        SELECT sfc.regrade_request_id FROM public.submission_file_comments sfc
        WHERE sfc.rubric_check_id = ANY(v_in_use_check_ids) AND sfc.deleted_at IS NULL AND sfc.regrade_request_id IS NOT NULL
        UNION
        SELECT sac.regrade_request_id FROM public.submission_artifact_comments sac
        WHERE sac.rubric_check_id = ANY(v_in_use_check_ids) AND sac.deleted_at IS NULL AND sac.regrade_request_id IS NOT NULL
      )
      ORDER BY srr.id
      FOR UPDATE;

      -- Guard against new comments or bare-check regrade requests arriving after preview.
      SELECT
        (SELECT count(*)::int FROM public.submission_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL) +
        (SELECT count(*)::int FROM public.submission_file_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL) +
        (SELECT count(*)::int FROM public.submission_artifact_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL)
      INTO v_actual_active_comment_count;

      IF p_previewed_at IS NOT NULL THEN
        SELECT (
          EXISTS (SELECT 1 FROM public.submission_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL AND created_at > p_previewed_at)
          OR EXISTS (SELECT 1 FROM public.submission_file_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL AND created_at > p_previewed_at)
          OR EXISTS (SELECT 1 FROM public.submission_artifact_comments WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL AND created_at > p_previewed_at)
          OR EXISTS (
            SELECT 1 FROM public.submission_regrade_requests
            WHERE rubric_check_id = ANY(v_in_use_check_ids)
              AND submission_comment_id IS NULL
              AND submission_file_comment_id IS NULL
              AND submission_artifact_comment_id IS NULL
              AND status IN ('draft', 'opened', 'escalated')
              AND created_at > p_previewed_at
          )
          OR EXISTS (
            SELECT 1
            FROM (
              SELECT sc.regrade_request_id FROM public.submission_comments sc
              WHERE sc.rubric_check_id = ANY(v_in_use_check_ids) AND sc.deleted_at IS NULL AND sc.regrade_request_id IS NOT NULL
              UNION
              SELECT sfc.regrade_request_id FROM public.submission_file_comments sfc
              WHERE sfc.rubric_check_id = ANY(v_in_use_check_ids) AND sfc.deleted_at IS NULL AND sfc.regrade_request_id IS NOT NULL
              UNION
              SELECT sac.regrade_request_id FROM public.submission_artifact_comments sac
              WHERE sac.rubric_check_id = ANY(v_in_use_check_ids) AND sac.deleted_at IS NULL AND sac.regrade_request_id IS NOT NULL
            ) active_c_rr
            JOIN public.submission_regrade_requests srr ON srr.id = active_c_rr.regrade_request_id
            WHERE srr.last_updated_at > p_previewed_at
          )
          OR EXISTS (
            SELECT 1 FROM public.submission_regrade_requests srr
            WHERE srr.rubric_check_id = ANY(v_in_use_check_ids)
              AND srr.last_updated_at > p_previewed_at
              AND (
                srr.submission_comment_id IN (
                  SELECT id FROM public.submission_comments
                  WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
                )
                OR srr.submission_file_comment_id IN (
                  SELECT id FROM public.submission_file_comments
                  WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
                )
                OR srr.submission_artifact_comment_id IN (
                  SELECT id FROM public.submission_artifact_comments
                  WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
                )
              )
          )
        ) INTO v_has_newer_activity;
      END IF;

      IF p_expected_active_item_keys IS NULL THEN
        RAISE EXCEPTION 'Confirmed rubric check deletion requires expected active item keys from preview_rubric_check_deletions.'
          USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_checks_in_use';
      END IF;

      SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[])
      INTO v_actual_active_item_keys
      FROM (
        SELECT 'submission:' || id::text AS k
        FROM public.submission_comments
        WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
        UNION ALL
        SELECT 'file:' || id::text AS k
        FROM public.submission_file_comments
        WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
        UNION ALL
        SELECT 'artifact:' || id::text AS k
        FROM public.submission_artifact_comments
        WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
        UNION ALL
        SELECT 'bare_regrade:' || id::text AS k
        FROM public.submission_regrade_requests
        WHERE rubric_check_id = ANY(v_in_use_check_ids)
          AND submission_comment_id IS NULL
          AND submission_file_comment_id IS NULL
          AND submission_artifact_comment_id IS NULL
          AND status IN ('draft', 'opened', 'escalated')
        UNION ALL
        SELECT 'comment_regrade:' || (app->'regrade_request'->>'regrade_request_id') || ':' || (app->'regrade_request'->>'status') AS k
        FROM jsonb_array_elements(public._collect_rubric_check_usage(v_rubric_id, v_class_id, v_in_use_check_ids)) chk,
             jsonb_array_elements(COALESCE(chk->'applications', '[]'::jsonb)) app
        WHERE app->'regrade_request' IS NOT NULL
          AND jsonb_typeof(app->'regrade_request') = 'object'
      ) actual_items;

      SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::text[])
      INTO v_expected_active_item_keys
      FROM unnest(p_expected_active_item_keys) AS k;

      IF v_actual_active_item_keys IS DISTINCT FROM v_expected_active_item_keys THEN
        v_has_newer_activity := true;
      END IF;

      IF v_has_newer_activity
         OR (p_expected_active_comment_count IS NOT NULL AND v_actual_active_comment_count > p_expected_active_comment_count) THEN
        RAISE EXCEPTION 'Comments or regrade requests on a rubric check being deleted changed while you were reviewing. Review the updated list and confirm again.'
          USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_checks_in_use';
      END IF;

      -- Snapshot ground-truth report before soft-deleting comments and detaching checks.
      v_deleted_checks_report := jsonb_build_object(
        'deleted_at', now(),
        'rubric_id', v_rubric_id,
        'rubric_name', v_new_name,
        'checks', public._collect_rubric_check_usage(v_rubric_id, v_class_id, v_in_use_check_ids)
      );

      -- Capture open/draft comment-backed regrade requests on the checks being soft-deleted
      -- BEFORE updating the comments so we can relabel ONLY the requests resolved by this save
      -- (and leave earlier comment_deleted history untouched).
      SELECT COALESCE(array_agg(srr.id), ARRAY[]::bigint[])
      INTO v_open_comment_regrade_ids
      FROM public.submission_regrade_requests srr
      WHERE srr.status IN ('draft', 'opened')
        AND NOT (srr.submission_id = ANY(v_archived_submission_ids))
        AND (
          srr.submission_comment_id IN (
            SELECT id FROM public.submission_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_file_comment_id IN (
            SELECT id FROM public.submission_file_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_artifact_comment_id IN (
            SELECT id FROM public.submission_artifact_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
        );

      -- Also capture resolved/escalated comment-backed regrade requests whose active backing
      -- comment is being soft-deleted right now, so deleting the check flags those undone
      -- decisions/escalations with resolution_reason = 'rubric_check_deleted' while leaving
      -- historical already-soft-deleted comment_deleted rows untouched.
      SELECT COALESCE(array_agg(srr.id), ARRAY[]::bigint[])
      INTO v_affected_comment_regrade_ids
      FROM public.submission_regrade_requests srr
      WHERE srr.status IN ('resolved', 'escalated')
        AND NOT (srr.submission_id = ANY(v_archived_submission_ids))
        AND (
          srr.submission_comment_id IN (
            SELECT id FROM public.submission_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_file_comment_id IN (
            SELECT id FROM public.submission_file_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
          OR srr.submission_artifact_comment_id IN (
            SELECT id FROM public.submission_artifact_comments
            WHERE rubric_check_id = ANY(v_in_use_check_ids) AND deleted_at IS NULL
          )
        );

      -- An archived group's comments are not deleted. They only lose their link to the check, which is about to
      -- go; the exemption from archived_group_review_guard covers that.
      v_previous_review_write := COALESCE(current_setting('pawtograder.allow_archived_review_delete', true), '');
      PERFORM set_config('pawtograder.allow_archived_review_delete', 'on', true);
      UPDATE public.submission_comments SET rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids) AND submission_id = ANY(v_archived_submission_ids);
      UPDATE public.submission_file_comments SET rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids) AND submission_id = ANY(v_archived_submission_ids);
      UPDATE public.submission_artifact_comments SET rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids) AND submission_id = ANY(v_archived_submission_ids);

      -- Soft-delete confirmed active comments across all three comment tables and detach rubric_check_id.
      UPDATE public.submission_comments
      SET deleted_at = now(),
          edited_at = now(),
          edited_by = COALESCE(v_actor_profile_id, edited_by),
          rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL;
      GET DIAGNOSTICS v_tmp_count = ROW_COUNT;
      v_comments_deleted := v_comments_deleted + v_tmp_count;

      UPDATE public.submission_file_comments
      SET deleted_at = now(),
          edited_at = now(),
          edited_by = COALESCE(v_actor_profile_id, edited_by),
          rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL;
      GET DIAGNOSTICS v_tmp_count = ROW_COUNT;
      v_comments_deleted := v_comments_deleted + v_tmp_count;

      UPDATE public.submission_artifact_comments
      SET deleted_at = now(),
          edited_at = now(),
          edited_by = COALESCE(v_actor_profile_id, edited_by),
          rubric_check_id = NULL
      WHERE rubric_check_id = ANY(v_in_use_check_ids)
        AND deleted_at IS NULL;
      GET DIAGNOSTICS v_tmp_count = ROW_COUNT;
      v_comments_deleted := v_comments_deleted + v_tmp_count;
    END IF;

    IF v_previous_review_write IS NULL THEN
      v_previous_review_write := COALESCE(current_setting('pawtograder.allow_archived_review_delete', true), '');
      PERFORM set_config('pawtograder.allow_archived_review_delete', 'on', true);
    END IF;

    -- Detach rubric_check_id from already-soft-deleted comments so checks with only
    -- previously-deleted comments can be removed cleanly without FK errors.
    UPDATE public.submission_comments
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND deleted_at IS NOT NULL;

    UPDATE public.submission_file_comments
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND deleted_at IS NOT NULL;

    UPDATE public.submission_artifact_comments
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND deleted_at IS NOT NULL;

    -- An archived group's comment-backed regrade requests lose the link and nothing else: not their status,
    -- decision or last_updated_at. Bare-check archived requests were already blocked above.
    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND submission_id = ANY(v_archived_submission_ids)
      AND (
        submission_comment_id IS NOT NULL
        OR submission_file_comment_id IS NOT NULL
        OR submission_artifact_comment_id IS NOT NULL
      );

    -- Detach comment-backed regrade requests from deleted checks (their comment FK remains intact).
    -- Open/draft requests are auto-resolved with resolution_reason = 'rubric_check_deleted'.
    -- Resolved/escalated requests whose active comment was just soft-deleted (or escalated requests
    -- still pointing at a removed check) keep their status and get resolution_reason =
    -- 'rubric_check_deleted' so staff and students see the check removal and undone decision.
    -- Historical requests on comments that were already soft-deleted keep their prior resolution_reason.
    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        status = CASE
          WHEN status IN ('draft', 'opened') THEN 'resolved'::regrade_status
          ELSE status
        END,
        resolved_by = CASE
          WHEN status IN ('draft', 'opened') THEN COALESCE(v_actor_profile_id, assignee)
          ELSE resolved_by
        END,
        resolved_at = CASE
          WHEN status IN ('draft', 'opened') THEN now()
          ELSE resolved_at
        END,
        resolved_points = CASE
          WHEN status IN ('draft', 'opened') THEN COALESCE(resolved_points, initial_points)
          ELSE resolved_points
        END,
        resolution_reason = CASE
          WHEN status IN ('draft', 'opened', 'escalated')
               OR (id = ANY(v_open_comment_regrade_ids) AND status = 'resolved' AND resolution_reason = 'comment_deleted')
               OR id = ANY(v_affected_comment_regrade_ids)
            THEN 'rubric_check_deleted'
          ELSE resolution_reason
        END,
        last_updated_at = now()
    WHERE (
      rubric_check_id = ANY(v_removed_check_ids)
      OR id = ANY(v_open_comment_regrade_ids)
      OR id = ANY(v_affected_comment_regrade_ids)
    )
      AND NOT (submission_id = ANY(v_archived_submission_ids))
      AND (
        submission_comment_id IS NOT NULL
        OR submission_file_comment_id IS NOT NULL
        OR submission_artifact_comment_id IS NOT NULL
      );

    -- Detach and resolve bare-check regrade requests targeting deleted checks.
    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        status = 'resolved',
        resolved_by = COALESCE(v_actor_profile_id, assignee),
        resolved_at = now(),
        resolution_reason = 'rubric_check_deleted',
        last_updated_at = now()
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND NOT (submission_id = ANY(v_archived_submission_ids))
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status IN ('draft', 'opened');

    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        resolution_reason = 'rubric_check_deleted',
        last_updated_at = now()
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND NOT (submission_id = ANY(v_archived_submission_ids))
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status = 'escalated';

    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND NOT (submission_id = ANY(v_archived_submission_ids))
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status IN ('resolved', 'closed');

    PERFORM set_config('pawtograder.allow_archived_review_delete', v_previous_review_write, true);

    DELETE FROM public.rubric_checks WHERE id = ANY(v_removed_check_ids);
    v_checks_removed := array_length(v_removed_check_ids, 1);
    v_broad_change := true;
  END IF;

  WITH del AS (
    DELETE FROM public.rubric_criteria
    WHERE rubric_id = v_rubric_id
      AND id <> ALL (v_kept_criteria_ids)
    RETURNING id
  )
  SELECT count(*) INTO v_criteria_removed FROM del;

  IF v_criteria_removed > 0 THEN
    v_broad_change := true;
  END IF;

  WITH del AS (
    DELETE FROM public.rubric_parts
    WHERE rubric_id = v_rubric_id
      AND id <> ALL (v_kept_part_ids)
    RETURNING id
  )
  SELECT count(*) INTO v_parts_removed FROM del;

  IF v_parts_removed > 0 THEN
    v_broad_change := true;
  END IF;

  ----------------------------------------------------------------
  -- Phase 1: upsert parts.
  --
  -- Every phase below reads the target an item resolved to before any write (#1402); none
  -- of them looks an input id up in the table again.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_part_map_key := v_part_ord::text;
    v_part_id := (v_part_target->>v_part_map_key)::bigint;

    IF v_part_id IS NOT NULL THEN
      SELECT is_individual_grading, is_assign_to_student
      INTO v_old_is_individual_grading, v_old_is_assign_to_student
      FROM public.rubric_parts WHERE id = v_part_id;

      IF v_old_is_individual_grading IS DISTINCT FROM COALESCE((v_part->>'is_individual_grading')::boolean, false)
         OR v_old_is_assign_to_student IS DISTINCT FROM COALESCE((v_part->>'is_assign_to_student')::boolean, false) THEN
        v_broad_change := true;
      END IF;

      UPDATE public.rubric_parts
      SET name = v_part->>'name',
          description = v_part->>'description',
          ordinal = COALESCE((v_part->>'ordinal')::int, 0),
          data = v_part->'data',
          is_individual_grading = COALESCE((v_part->>'is_individual_grading')::boolean, false),
          is_assign_to_student = COALESCE((v_part->>'is_assign_to_student')::boolean, false)
      WHERE id = v_part_id AND rubric_id = v_rubric_id;

      v_parts_updated := v_parts_updated + 1;
    ELSE
      INSERT INTO public.rubric_parts (
        name, description, ordinal, rubric_id, class_id, assignment_id,
        data, is_individual_grading, is_assign_to_student
      ) VALUES (
        v_part->>'name',
        v_part->>'description',
        COALESCE((v_part->>'ordinal')::int, 0),
        v_rubric_id, v_class_id, v_assignment_id,
        v_part->'data',
        COALESCE((v_part->>'is_individual_grading')::boolean, false),
        COALESCE((v_part->>'is_assign_to_student')::boolean, false)
      ) RETURNING id INTO v_part_id;

      v_parts_added := v_parts_added + 1;
      v_broad_change := true;
    END IF;

    v_part_id_map := v_part_id_map || jsonb_build_object(v_part_map_key, v_part_id);
  END LOOP;

  ----------------------------------------------------------------
  -- Phase 2: upsert criteria.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_part_id := (v_part_id_map->>v_part_ord::text)::bigint;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_criteria_map_key := v_part_ord::text || '_' || v_crit_ord::text;
      v_criteria_id := (v_criteria_target->>v_criteria_map_key)::bigint;

      IF v_criteria_id IS NOT NULL THEN
        SELECT total_points, is_additive, is_deduction_only, rubric_part_id
        INTO v_old_total_points, v_old_is_additive, v_old_is_deduction_only, v_old_rubric_part_id
        FROM public.rubric_criteria WHERE id = v_criteria_id;

        IF v_old_total_points IS DISTINCT FROM COALESCE((v_criterion->>'total_points')::int, 0)
           OR v_old_is_additive IS DISTINCT FROM COALESCE((v_criterion->>'is_additive')::boolean, false)
           OR v_old_is_deduction_only IS DISTINCT FROM COALESCE((v_criterion->>'is_deduction_only')::boolean, false)
           OR v_old_rubric_part_id IS DISTINCT FROM v_part_id THEN
          v_broad_change := true;
        END IF;

        UPDATE public.rubric_criteria
        SET name = v_criterion->>'name',
            description = v_criterion->>'description',
            ordinal = COALESCE((v_criterion->>'ordinal')::int, 0),
            rubric_part_id = v_part_id,
            data = v_criterion->'data',
            is_additive = COALESCE((v_criterion->>'is_additive')::boolean, false),
            is_deduction_only = COALESCE((v_criterion->>'is_deduction_only')::boolean, false),
            total_points = COALESCE((v_criterion->>'total_points')::int, 0),
            max_checks_per_submission = NULLIF(v_criterion->>'max_checks_per_submission', '')::int,
            min_checks_per_submission = NULLIF(v_criterion->>'min_checks_per_submission', '')::int
        WHERE id = v_criteria_id AND rubric_id = v_rubric_id;

        v_criteria_updated := v_criteria_updated + 1;
      ELSE
        INSERT INTO public.rubric_criteria (
          name, description, ordinal, rubric_id, rubric_part_id, class_id, assignment_id,
          data, is_additive, is_deduction_only, total_points,
          max_checks_per_submission, min_checks_per_submission
        ) VALUES (
          v_criterion->>'name',
          v_criterion->>'description',
          COALESCE((v_criterion->>'ordinal')::int, 0),
          v_rubric_id, v_part_id, v_class_id, v_assignment_id,
          v_criterion->'data',
          COALESCE((v_criterion->>'is_additive')::boolean, false),
          COALESCE((v_criterion->>'is_deduction_only')::boolean, false),
          COALESCE((v_criterion->>'total_points')::int, 0),
          NULLIF(v_criterion->>'max_checks_per_submission', '')::int,
          NULLIF(v_criterion->>'min_checks_per_submission', '')::int
        ) RETURNING id INTO v_criteria_id;

        v_criteria_added := v_criteria_added + 1;
        v_broad_change := true;
      END IF;

      v_criteria_id_map := v_criteria_id_map || jsonb_build_object(v_criteria_map_key, v_criteria_id);
    END LOOP;
  END LOOP;

  ----------------------------------------------------------------
  -- Phase 3: upsert checks.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_criteria_map_key := v_part_ord::text || '_' || v_crit_ord::text;
      v_criteria_id := (v_criteria_id_map->>v_criteria_map_key)::bigint;

      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_check_map_key := v_criteria_map_key || '_' || v_check_ord::text;
        v_check_id := (v_check_target->>v_check_map_key)::bigint;

        IF v_check_id IS NOT NULL THEN
          SELECT points, data->'options', rubric_criteria_id
          INTO v_old_points, v_old_options, v_old_criteria_id
          FROM public.rubric_checks WHERE id = v_check_id;

          IF v_old_points IS DISTINCT FROM COALESCE((v_check->>'points')::numeric, 0) THEN
            v_points_changed_check_ids := array_append(v_points_changed_check_ids, v_check_id);
          END IF;

          -- (#1403) Before the check's fallback or options change, give every comment on it whose
          -- points have no recorded source one, judged against the check as it stands now (the
          -- fallback and options those comments were scored against). Setting points_source to
          -- NULL asks set_rubric_comment_points_source() to infer it. Waiting for the fallback to
          -- change is not enough: if an option is renamed, repriced or removed first, a legacy
          -- option comment no longer matches anything on the check, and a later fallback change
          -- would classify it against the edited options as 'check' and overwrite it. The cascade
          -- below then moves only the comments that took the fallback.
          -- An archived group's comments are left alone: archived_group_review_guard refuses the
          -- write, and no later change cascades to them.
          IF v_old_points IS DISTINCT FROM COALESCE((v_check->>'points')::numeric, 0)
             OR v_old_options IS DISTINCT FROM (v_check->'data'->'options') THEN
            UPDATE public.submission_comments SET points_source = NULL
            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL
              AND NOT (submission_id = ANY(v_archived_submission_ids));
            UPDATE public.submission_file_comments SET points_source = NULL
            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL
              AND NOT (submission_id = ANY(v_archived_submission_ids));
            UPDATE public.submission_artifact_comments SET points_source = NULL
            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL
              AND NOT (submission_id = ANY(v_archived_submission_ids));
          END IF;

          IF v_old_criteria_id IS DISTINCT FROM v_criteria_id THEN
            v_broad_change := true;
          END IF;

          UPDATE public.rubric_checks
          SET name = v_check->>'name',
              description = v_check->>'description',
              ordinal = COALESCE((v_check->>'ordinal')::int, 0),
              rubric_criteria_id = v_criteria_id,
              data = v_check->'data',
              file = v_check->>'file',
              artifact = v_check->>'artifact',
              "group" = v_check->>'group',
              is_annotation = COALESCE((v_check->>'is_annotation')::boolean, false),
              is_comment_required = COALESCE((v_check->>'is_comment_required')::boolean, false),
              is_required = COALESCE((v_check->>'is_required')::boolean, false),
              max_annotations = NULLIF(v_check->>'max_annotations', '')::int,
              points = COALESCE((v_check->>'points')::numeric, 0),
              annotation_target = v_check->>'annotation_target',
              student_visibility = COALESCE(
                (v_check->>'student_visibility')::rubric_check_student_visibility,
                'always'::rubric_check_student_visibility
              ),
              kpi_category = NULLIF(v_check->>'kpi_category', '')::repo_analytics_kpi_category
          WHERE id = v_check_id AND rubric_id = v_rubric_id;

          v_checks_updated := v_checks_updated + 1;
        ELSE
          INSERT INTO public.rubric_checks (
            name, description, ordinal, rubric_criteria_id, rubric_id, class_id, assignment_id,
            data, file, artifact, "group",
            is_annotation, is_comment_required, is_required,
            max_annotations, points, annotation_target, student_visibility, kpi_category
          ) VALUES (
            v_check->>'name',
            v_check->>'description',
            COALESCE((v_check->>'ordinal')::int, 0),
            v_criteria_id, v_rubric_id, v_class_id, v_assignment_id,
            v_check->'data',
            v_check->>'file',
            v_check->>'artifact',
            v_check->>'group',
            COALESCE((v_check->>'is_annotation')::boolean, false),
            COALESCE((v_check->>'is_comment_required')::boolean, false),
            COALESCE((v_check->>'is_required')::boolean, false),
            NULLIF(v_check->>'max_annotations', '')::int,
            COALESCE((v_check->>'points')::numeric, 0),
            v_check->>'annotation_target',
            COALESCE((v_check->>'student_visibility')::rubric_check_student_visibility, 'always'::rubric_check_student_visibility),
            NULLIF(v_check->>'kpi_category', '')::repo_analytics_kpi_category
          ) RETURNING id INTO v_check_id;

          v_checks_added := v_checks_added + 1;
          v_broad_change := true;
        END IF;

        v_check_id_map := v_check_id_map || jsonb_build_object(v_check_map_key, v_check_id);
      END LOOP;
    END LOOP;
  END LOOP;

  -- (#1403) Cascade a changed fallback only to the comments that took the fallback. A comment
  -- scored from one of the check's options, or given its points by hand (an exam check's points
  -- box, a regrade decision), keeps them. Deleted comments follow the same rule as before.
  IF array_length(v_points_changed_check_ids, 1) > 0 THEN
    -- Tells set_rubric_comment_points_source() these points follow the fallback, so the rows stay
    -- 'check' instead of being read as a person's score change. Cleared right after.
    PERFORM pg_catalog.set_config('pawtograder.rubric_cascade', 'on', true);

    UPDATE public.submission_comments sc
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sc.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids)
      AND sc.points_source = 'check'
      AND sc.points IS NOT NULL
      AND NOT (sc.submission_id = ANY(v_archived_submission_ids));

    UPDATE public.submission_file_comments sfc
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sfc.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids)
      AND sfc.points_source = 'check'
      AND sfc.points IS NOT NULL
      AND NOT (sfc.submission_id = ANY(v_archived_submission_ids));

    UPDATE public.submission_artifact_comments sac
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sac.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids)
      AND sac.points_source = 'check'
      AND sac.points IS NOT NULL
      AND NOT (sac.submission_id = ANY(v_archived_submission_ids));

    PERFORM pg_catalog.set_config('pawtograder.rubric_cascade', 'off', true);

    SELECT
      (SELECT count(*)::int FROM public.submission_comments
        WHERE rubric_check_id = ANY(v_points_changed_check_ids) AND deleted_at IS NULL
          AND points_source IN ('option', 'custom')
          AND NOT (submission_id = ANY(v_archived_submission_ids))) +
      (SELECT count(*)::int FROM public.submission_file_comments
        WHERE rubric_check_id = ANY(v_points_changed_check_ids) AND deleted_at IS NULL
          AND points_source IN ('option', 'custom')
          AND NOT (submission_id = ANY(v_archived_submission_ids))) +
      (SELECT count(*)::int FROM public.submission_artifact_comments
        WHERE rubric_check_id = ANY(v_points_changed_check_ids) AND deleted_at IS NULL
          AND points_source IN ('option', 'custom')
          AND NOT (submission_id = ANY(v_archived_submission_ids)))
    INTO v_comments_points_kept;

    v_checks_points_cascaded := array_length(v_points_changed_check_ids, 1);
  END IF;

  ----------------------------------------------------------------
  -- Phase 4: rubric_check_references.
  ----------------------------------------------------------------
  CREATE TEMP TABLE IF NOT EXISTS _desired_refs (
    referencing_check_id bigint NOT NULL,
    referenced_check_id bigint NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE _desired_refs;

  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_check_map_key := v_part_ord::text || '_' || v_crit_ord::text || '_' || v_check_ord::text;
        v_check_id := (v_check_id_map->>v_check_map_key)::bigint;

        FOR v_ref IN SELECT * FROM jsonb_array_elements(COALESCE(v_check->'references', '[]'::jsonb))
        LOOP
          INSERT INTO _desired_refs (referencing_check_id, referenced_check_id)
          VALUES (v_check_id, (v_ref->>'referenced_rubric_check_id')::bigint);
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;

  WITH del AS (
    DELETE FROM public.rubric_check_references rcr
    WHERE rcr.rubric_id = v_rubric_id
      AND NOT EXISTS (
        SELECT 1 FROM _desired_refs d
        WHERE d.referencing_check_id = rcr.referencing_rubric_check_id
          AND d.referenced_check_id = rcr.referenced_rubric_check_id
      )
    RETURNING id
  )
  SELECT count(*) INTO v_refs_removed FROM del;

  WITH ins AS (
    INSERT INTO public.rubric_check_references (
      referencing_rubric_check_id, referenced_rubric_check_id,
      rubric_id, class_id, assignment_id
    )
    SELECT d.referencing_check_id, d.referenced_check_id,
           v_rubric_id, v_class_id, v_assignment_id
    FROM _desired_refs d
    WHERE NOT EXISTS (
      SELECT 1 FROM public.rubric_check_references rcr
      WHERE rcr.referencing_rubric_check_id = d.referencing_check_id
        AND rcr.referenced_rubric_check_id = d.referenced_check_id
        AND rcr.rubric_id = v_rubric_id
    )
    RETURNING id
  )
  SELECT count(*) INTO v_refs_added FROM ins;

  ----------------------------------------------------------------
  -- Phase 5: recompute affected submission reviews.
  ----------------------------------------------------------------
  IF v_is_new_rubric THEN
    v_affected_review_ids := ARRAY[]::bigint[];
  ELSIF v_broad_change THEN
    SELECT COALESCE(array_agg(DISTINCT sr.id), ARRAY[]::bigint[])
    INTO v_affected_review_ids
    FROM public.submission_reviews sr
    WHERE sr.rubric_id = v_rubric_id;
  ELSE
    WITH touched_check_ids AS (
      SELECT unnest(v_points_changed_check_ids || v_removed_check_ids) AS id
    ),
    touched AS (
      SELECT submission_review_id FROM public.submission_comments
      WHERE rubric_check_id IN (SELECT id FROM touched_check_ids)
        AND deleted_at IS NULL AND submission_review_id IS NOT NULL
      UNION
      SELECT submission_review_id FROM public.submission_file_comments
      WHERE rubric_check_id IN (SELECT id FROM touched_check_ids)
        AND deleted_at IS NULL AND submission_review_id IS NOT NULL
      UNION
      SELECT submission_review_id FROM public.submission_artifact_comments
      WHERE rubric_check_id IN (SELECT id FROM touched_check_ids)
        AND deleted_at IS NULL AND submission_review_id IS NOT NULL
    )
    SELECT COALESCE(array_agg(DISTINCT submission_review_id), ARRAY[]::bigint[])
    INTO v_affected_review_ids
    FROM touched;
  END IF;
  -- An archived group's reviews are frozen. Recomputing one does nothing, so it must not be counted either.
  SELECT COALESCE(array_agg(sr.id), ARRAY[]::bigint[]) INTO v_affected_review_ids
  FROM public.submission_reviews sr
  WHERE sr.id = ANY(v_affected_review_ids)
    AND NOT (sr.submission_id = ANY(v_archived_submission_ids));

  FOREACH v_review_id IN ARRAY v_affected_review_ids LOOP
    PERFORM public._submission_review_recompute_scores(v_review_id);
    v_reviews_recomputed := v_reviews_recomputed + 1;
  END LOOP;

  v_summary := CASE WHEN v_is_new_rubric THEN 'Created rubric.' ELSE 'Saved rubric.' END;

  IF v_parts_added > 0 THEN v_changes := v_changes || (v_parts_added || ' part' || CASE WHEN v_parts_added = 1 THEN '' ELSE 's' END || ' added'); END IF;
  IF v_parts_updated > 0 THEN v_changes := v_changes || (v_parts_updated || ' part' || CASE WHEN v_parts_updated = 1 THEN '' ELSE 's' END || ' updated'); END IF;
  IF v_parts_removed > 0 THEN v_changes := v_changes || (v_parts_removed || ' part' || CASE WHEN v_parts_removed = 1 THEN '' ELSE 's' END || ' removed'); END IF;
  IF v_criteria_added > 0 THEN v_changes := v_changes || (v_criteria_added || ' criteri' || CASE WHEN v_criteria_added = 1 THEN 'on' ELSE 'a' END || ' added'); END IF;
  IF v_criteria_updated > 0 THEN v_changes := v_changes || (v_criteria_updated || ' criteri' || CASE WHEN v_criteria_updated = 1 THEN 'on' ELSE 'a' END || ' updated'); END IF;
  IF v_criteria_removed > 0 THEN v_changes := v_changes || (v_criteria_removed || ' criteri' || CASE WHEN v_criteria_removed = 1 THEN 'on' ELSE 'a' END || ' removed'); END IF;
  IF v_checks_added > 0 THEN v_changes := v_changes || (v_checks_added || ' check' || CASE WHEN v_checks_added = 1 THEN '' ELSE 's' END || ' added'); END IF;
  IF v_checks_updated > 0 THEN v_changes := v_changes || (v_checks_updated || ' check' || CASE WHEN v_checks_updated = 1 THEN '' ELSE 's' END || ' updated'); END IF;
  IF v_checks_removed > 0 THEN v_changes := v_changes || (v_checks_removed || ' check' || CASE WHEN v_checks_removed = 1 THEN '' ELSE 's' END || ' removed'); END IF;
  IF v_refs_added > 0 THEN v_changes := v_changes || (v_refs_added || ' reference' || CASE WHEN v_refs_added = 1 THEN '' ELSE 's' END || ' added'); END IF;
  IF v_refs_removed > 0 THEN v_changes := v_changes || (v_refs_removed || ' reference' || CASE WHEN v_refs_removed = 1 THEN '' ELSE 's' END || ' removed'); END IF;

  IF array_length(v_changes, 1) > 0 THEN
    v_summary := v_summary || ' ' || array_to_string(v_changes, ', ') || '.';
  ELSIF NOT v_is_new_rubric THEN
    v_summary := v_summary || ' No structural changes.';
  END IF;

  IF v_foreign_ids_remapped > 0 THEN
    v_summary := v_summary || ' ' || v_foreign_ids_remapped || ' item(s) with unrecognized or repeated ids treated as new.';
  END IF;

  IF v_comments_deleted > 0 THEN
    v_summary := v_summary || ' Deleted ' || v_comments_deleted || ' applied comment'
              || CASE WHEN v_comments_deleted = 1 THEN '' ELSE 's' END || '.';
  END IF;

  IF v_checks_points_cascaded > 0 THEN
    v_summary := v_summary || ' Cascaded new points to existing comments on '
              || v_checks_points_cascaded || ' check'
              || CASE WHEN v_checks_points_cascaded = 1 THEN '' ELSE 's' END || '.';
    IF v_comments_points_kept > 0 THEN
      v_summary := v_summary || ' Kept the points of ' || v_comments_points_kept || ' comment'
                || CASE WHEN v_comments_points_kept = 1 THEN '' ELSE 's' END
                || ' scored from an option or by hand.';
    END IF;
  END IF;

  IF v_reviews_recomputed > 0 THEN
    v_summary := v_summary || ' Recomputed scores on '
              || v_reviews_recomputed || ' submission review'
              || CASE WHEN v_reviews_recomputed = 1 THEN '' ELSE 's' END || '.';
  END IF;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'deleted_checks_report', v_deleted_checks_report
  );
END;
$function$;

-- enforce_rubric_comment_target_student: from
-- 20261213120100_per_student_totals_full_credit_and_recompute_coverage.sql. Accepts the former
-- members of an archived group.
CREATE OR REPLACE FUNCTION public.enforce_rubric_comment_target_student()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_individual boolean;
  v_assign boolean;
  v_group_id bigint;
  v_profile_id uuid;
BEGIN
  IF NEW.rubric_check_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT rp.is_individual_grading, rp.is_assign_to_student
  INTO v_individual, v_assign
  FROM public.rubric_checks rc
  INNER JOIN public.rubric_criteria c ON c.id = rc.rubric_criteria_id
  INNER JOIN public.rubric_parts rp ON rp.id = c.rubric_part_id
  WHERE rc.id = NEW.rubric_check_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF v_individual THEN
    IF NEW.target_student_profile_id IS NULL THEN
      -- Without a group there is exactly one student to grade, and the grading UI offers no
      -- picker, so the target is implicit. Filling it keeps the comment attributable in
      -- individual_scores instead of rejecting every check on the part.
      SELECT s.assignment_group_id, s.profile_id
      INTO v_group_id, v_profile_id
      FROM public.submissions s
      WHERE s.id = NEW.submission_id;

      IF v_group_id IS NULL AND v_profile_id IS NOT NULL THEN
        NEW.target_student_profile_id := v_profile_id;
      ELSE
        RAISE EXCEPTION
          'Rubric comments for individual grading parts require target_student_profile_id (rubric_check_id=%)',
          NEW.rubric_check_id;
      END IF;
    END IF;
    -- Validate the target is a grade target: group member, or sole submitter when there is no group
    IF NOT EXISTS (
      SELECT 1 FROM public.submissions s
      WHERE s.id = NEW.submission_id
        AND (
          (s.assignment_group_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.assignment_groups_members agm
            WHERE agm.assignment_group_id = s.assignment_group_id
              AND agm.assignment_id = s.assignment_id
              AND agm.profile_id = NEW.target_student_profile_id
          ))
          -- An archived group's comments keep targeting the members it had. Only a merge of two enrollments
          -- gets here: archived_group_review_guard refuses other changes.
          OR (s.assignment_group_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.assignment_group_archive_snapshots snap
            WHERE snap.assignment_group_id = s.assignment_group_id
              AND NEW.target_student_profile_id = ANY (snap.former_member_profile_ids)
          ))
          OR (s.assignment_group_id IS NULL AND s.profile_id = NEW.target_student_profile_id)
        )
    ) THEN
      RAISE EXCEPTION
        'target_student_profile_id (%) is not a grade target for this submission (submission_id=%)',
        NEW.target_student_profile_id, NEW.submission_id;
    END IF;
  ELSIF NOT v_assign THEN
    IF NEW.target_student_profile_id IS NOT NULL THEN
      RAISE EXCEPTION
        'target_student_profile_id must be null for rubric checks that are not individual or assign-to-student (rubric_check_id=%)',
        NEW.rubric_check_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- submission_set_active: from 20261228120000_group_deadlines_late_tokens_early_finalization.sql. Returns
-- false for an archived group's submission.
CREATE OR REPLACE FUNCTION public.submission_set_active(_submission_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
    submission_record RECORD;
    is_staff boolean;
    final_due_date timestamp with time zone;
    v_submitter text;
BEGIN
    -- Get the submission details
    SELECT * INTO submission_record
    FROM submissions
    WHERE id = _submission_id;

    -- Check if submission exists
    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    -- Check if user is staff
    SELECT EXISTS (
        SELECT 1
        FROM user_privileges
        WHERE user_id = auth.uid()
        AND class_id = submission_record.class_id
        AND role IN ('instructor','grader')
    ) INTO is_staff;

    -- SECURITY CHECK: Verify user has permission to modify this submission
    IF NOT authorize_for_submission(_submission_id) and NOT is_staff THEN
        RETURN FALSE;
    END IF;

    -- Prevent NOT-GRADED submissions from becoming active
    IF submission_record.is_not_graded THEN
        RETURN FALSE;
    END IF;

    -- A staged deadline-regrade preview is promoted only by apply_deadline_regrade, which records
    -- the decision and notifies students. Checked on the unlocked read, before any lock: the
    -- preview row is locked by apply_deadline_regrade before the counter, so it must not be
    -- touched here after the counter. is_staged only ever goes from true to false.
    IF submission_record.is_staged THEN
        RETURN FALSE;
    END IF;

    -- A submission whose files are still being ingested (or never arrived) cannot be made active;
    -- complete_submission_ingestion_lease activates it once they land. Read unlocked, like the
    -- checks above: a row that completes meanwhile can be selected again.
    IF COALESCE(submission_record.ingestion_pending, false) THEN
        RETURN FALSE;
    END IF;

    -- Nor a row with nothing to grade, which the switcher and commit history also hide: an
    -- upload whose files never arrived, or a push-direct row rejected with a workflow error.
    -- This holds for staff too.
    IF (submission_record.submitted_via = 'upload'
        AND NOT EXISTS (SELECT 1 FROM public.submission_files sf WHERE sf.submission_id = submission_record.id))
       OR (submission_record.submitted_via = 'git'
           AND COALESCE(submission_record.run_number, 0) = 0
           AND EXISTS (SELECT 1 FROM public.workflow_run_error wre WHERE wre.submission_id = submission_record.id)) THEN
        RETURN FALSE;
    END IF;

    -- Nobody, staff included, can choose an individual row once its student has joined a group on
    -- this assignment: it would leave them with an active individual and an active group
    -- submission. trg_guard_individual_active_when_in_group (20260424200000) already raises
    -- check_violation for this; refusing here first returns FALSE like the other refusals.
    -- complete_submission_ingestion_lease refuses the same.
    IF submission_record.assignment_group_id IS NULL
       AND submission_record.profile_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM public.assignment_groups_members agm
         WHERE agm.assignment_id = submission_record.assignment_id
           AND agm.profile_id = submission_record.profile_id
       ) THEN
        RETURN FALSE;
    END IF;

    -- An archived group's active submission is the one its members were graded on. Locked, so this and the
    -- archiving happen one after the other. The group before the promote lock and the counter: archiving
    -- takes neither of those.
    IF public._lock_submission_group_is_archived(_submission_id) THEN
        RETURN FALSE;
    END IF;

    v_submitter := coalesce('g' || submission_record.assignment_group_id::text, 'p' || submission_record.profile_id::text);
    PERFORM pg_advisory_xact_lock(
        hashtextextended('promote_push_direct_submission:' || submission_record.assignment_id::text || ':' || v_submitter, 0)
    );

    -- Serialize with apply_deadline_regrade and new submissions, which both
    -- hold this student's (or group's) submission_ordinal_counters row lock
    -- while they change which submission is active.
    INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (
        submission_record.assignment_id,
        COALESCE(submission_record.assignment_group_id, 0),
        CASE WHEN submission_record.assignment_group_id IS NOT NULL
             THEN '00000000-0000-0000-0000-000000000000'::uuid
             ELSE submission_record.profile_id END,
        1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1 FROM public.submission_ordinal_counters
    WHERE assignment_id = submission_record.assignment_id
      AND assignment_group_id = COALESCE(submission_record.assignment_group_id, 0)
      AND profile_id = CASE WHEN submission_record.assignment_group_id IS NOT NULL
                            THEN '00000000-0000-0000-0000-000000000000'::uuid
                            ELSE submission_record.profile_id END
    FOR UPDATE;

    IF NOT is_staff THEN
        PERFORM public.acquire_assignment_due_date_exception_lock(
            submission_record.assignment_id,
            CASE WHEN submission_record.assignment_group_id IS NULL THEN submission_record.profile_id END,
            submission_record.assignment_group_id
        );

        -- Finalizing early fixed which submission the self-review is about.
        IF public._active_early_finalization_at(
            submission_record.assignment_id,
            CASE WHEN submission_record.assignment_group_id IS NULL THEN submission_record.profile_id END,
            submission_record.assignment_group_id
        ) IS NOT NULL THEN
            RETURN FALSE;
        END IF;

        -- Only staff can set active submissions after the effective due date
        final_due_date := public.calculate_final_due_date(submission_record.assignment_id, submission_record.profile_id, submission_record.assignment_group_id);
        IF NOW() > final_due_date THEN
            RETURN FALSE;
        END IF;
    END IF;

    -- Set all other submissions for this assignment/student to inactive
    -- Handle individual vs group submissions separately to avoid cross-contamination
    -- Only rows that are active, and never a staged preview: lock order here is
    -- counter, then the active rows, then the target. apply_deadline_regrade
    -- locks the preview before the counter, so touching the preview here
    -- (after the counter) could deadlock with it, and an inactive row has
    -- nothing to change.
    IF submission_record.assignment_group_id IS NOT NULL THEN
        -- Group submission: deactivate other submissions for the same group
        UPDATE submissions
        SET is_active = false
        WHERE assignment_id = submission_record.assignment_id
        AND assignment_group_id = submission_record.assignment_group_id
        AND id != _submission_id
        AND is_active
        AND NOT is_staged;
    ELSE
        -- Individual submission: deactivate other submissions for the same student
        UPDATE submissions
        SET is_active = false
        WHERE assignment_id = submission_record.assignment_id
        AND profile_id = submission_record.profile_id
        AND assignment_group_id IS NULL  -- Ensure we only match individual submissions
        AND id != _submission_id
        AND is_active
        AND NOT is_staged;
    END IF;

    -- A manual choice wins over a deferred activation still in flight: a sibling that is still
    -- ingesting must not take over when its files land. Never a staged preview (see above).
    UPDATE public.submissions s
    SET activate_on_ingestion_complete = false
    WHERE s.assignment_id = submission_record.assignment_id
      AND s.id != _submission_id
      AND s.activate_on_ingestion_complete
      AND NOT s.is_staged
      AND (
        (submission_record.assignment_group_id IS NOT NULL AND s.assignment_group_id = submission_record.assignment_group_id)
        OR (submission_record.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = submission_record.profile_id)
      );

    -- Set this submission as active
    UPDATE submissions
    SET is_active = true,
        activate_on_ingestion_complete = false
    WHERE id = _submission_id;

    RETURN TRUE;
END;
$$;

-- complete_submission_ingestion_lease: from
-- 20261228120000_group_deadlines_late_tokens_early_finalization.sql. Does not activate a submission of an
-- archived group.
CREATE OR REPLACE FUNCTION public.complete_submission_ingestion_lease(
  p_submission_id bigint,
  p_lease_token uuid,
  p_activate_if_latest boolean DEFAULT true
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_sub record;
  v_token uuid;
  v_submitter text;
  v_counter_group_id bigint;
  v_counter_profile_id uuid;
  v_may_activate boolean := false;
  v_pr_link_confirmed boolean := true;
  v_in_group boolean := false;
  v_newer_active_exists boolean := false;
  v_activated boolean := false;
  r record;
BEGIN
  -- Unlocked read for the submitter key, so the advisory and counter locks are taken before the
  -- row lock (see the lock order in the header).
  SELECT s.assignment_id, s.profile_id, s.assignment_group_id, s.is_not_graded, s.is_staged,
         s.staff_triggered
  INTO v_sub
  FROM public.submissions s
  WHERE s.id = p_submission_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- An archived group keeps the active submission it had. The ingestion still completes and its lease goes.
  -- The group is locked before the promote lock and the counter, as in submission_set_active.
  v_may_activate := NOT public._lock_submission_group_is_archived(p_submission_id)
    AND COALESCE(p_activate_if_latest, false)
    AND NOT COALESCE(v_sub.is_not_graded, false)
    AND NOT COALESCE(v_sub.is_staged, false)
    AND (v_sub.assignment_group_id IS NOT NULL OR v_sub.profile_id IS NOT NULL);

  IF v_may_activate THEN
    v_submitter := coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text);
    PERFORM pg_advisory_xact_lock(
      hashtextextended('promote_push_direct_submission:' || v_sub.assignment_id::text || ':' || v_submitter, 0)
    );

    IF v_sub.assignment_group_id IS NOT NULL THEN
      v_counter_group_id := v_sub.assignment_group_id;
      v_counter_profile_id := '00000000-0000-0000-0000-000000000000'::uuid;
    ELSE
      v_counter_group_id := 0;
      v_counter_profile_id := v_sub.profile_id;
    END IF;

    INSERT INTO public.submission_ordinal_counters
      (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (v_sub.assignment_id, v_counter_group_id, v_counter_profile_id, 1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;

    PERFORM 1
    FROM public.submission_ordinal_counters
    WHERE assignment_id = v_sub.assignment_id
      AND assignment_group_id = v_counter_group_id
      AND profile_id = v_counter_profile_id
    FOR UPDATE;

    -- An early finalization in force keeps the submission the student finalized: a run or PR
    -- version created before it completes here but does not take over. finalize_submission_early
    -- writes the finalization under this promote lock and counter.
    IF NOT COALESCE(v_sub.staff_triggered, false)
       AND public._active_early_finalization_at(
             v_sub.assignment_id,
             CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id END,
             v_sub.assignment_group_id
           ) IS NOT NULL THEN
      v_may_activate := false;
    END IF;
  END IF;

  SELECT s.id, s.assignment_id, s.profile_id, s.assignment_group_id, s.is_active, s.is_not_graded,
         s.is_staged, s.ordinal, s.activate_on_ingestion_complete, s.submitted_via, s.repository,
         s.pr_number
  INTO v_sub
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT l.lease_token
  INTO v_token
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND OR v_token IS DISTINCT FROM p_lease_token THEN
    RETURN false;
  END IF;

  DELETE FROM public.submission_ingestion_leases
  WHERE submission_id = p_submission_id;

  IF v_may_activate
     AND COALESCE(v_sub.activate_on_ingestion_complete, false)
     AND NOT COALESCE(v_sub.is_active, false)
     AND NOT COALESCE(v_sub.is_not_graded, false)
     AND NOT COALESCE(v_sub.is_staged, false) THEN

    IF v_sub.submitted_via = 'pr' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.submission_pr_links l
        WHERE l.assignment_id = v_sub.assignment_id
          AND l.pr_repo = v_sub.repository
          AND l.pr_number = v_sub.pr_number
          AND l.confirmed = true
          AND (
            (v_sub.assignment_group_id IS NOT NULL AND l.assignment_group_id = v_sub.assignment_group_id)
            OR (v_sub.assignment_group_id IS NULL AND l.profile_id = v_sub.profile_id AND l.assignment_group_id IS NULL)
          )
      ) INTO v_pr_link_confirmed;
    END IF;

    IF v_sub.assignment_group_id IS NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.assignment_groups_members agm
        WHERE agm.assignment_id = v_sub.assignment_id
          AND agm.profile_id = v_sub.profile_id
      ) INTO v_in_group;
    END IF;

    IF v_pr_link_confirmed AND NOT v_in_group THEN
      -- A newer row that is itself still pending with a deferred activation does not block: it
      -- activates on its own if it completes, and this one should be active until then.
      SELECT EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.assignment_id = v_sub.assignment_id
          AND (
            (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
            OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
          )
          AND s.is_active = true
          AND s.id <> p_submission_id
          AND (
            COALESCE(s.ingestion_pending, false) = false
            OR COALESCE(s.activate_on_ingestion_complete, false) = false
          )
          AND (
            v_sub.submitted_via IS DISTINCT FROM 'pr'
            OR (s.repository = v_sub.repository AND s.pr_number = v_sub.pr_number)
          )
          AND (
            COALESCE(s.ordinal, 0) > COALESCE(v_sub.ordinal, 0)
            OR (COALESCE(s.ordinal, 0) = COALESCE(v_sub.ordinal, 0) AND s.id > p_submission_id)
          )
      ) INTO v_newer_active_exists;

      IF NOT v_newer_active_exists THEN
        UPDATE public.submissions s
        SET is_active = false
        WHERE s.assignment_id = v_sub.assignment_id
          AND (
            (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
            OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
          )
          AND s.is_active = true
          AND s.id <> p_submission_id;

        IF v_sub.assignment_group_id IS NOT NULL THEN
          -- Same demotion of members' individual rows as submissions_insert_hook_optimized.
          FOR r IN (
            WITH demoted AS (
              UPDATE public.submissions s
              SET is_active = false
              FROM public.assignment_groups_members agm
              WHERE agm.assignment_id = v_sub.assignment_id
                AND agm.assignment_group_id = v_sub.assignment_group_id
                AND s.assignment_id = v_sub.assignment_id
                AND s.profile_id = agm.profile_id
                AND s.assignment_group_id IS NULL
                AND s.is_active = true
              RETURNING s.profile_id
            )
            SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
            FROM demoted d
            JOIN public.gradebook_column_students gcs ON gcs.student_id = d.profile_id
            JOIN public.gradebook_columns gc
              ON gc.id = gcs.gradebook_column_id
             AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[v_sub.assignment_id]::bigint[])
          ) LOOP
            PERFORM public.enqueue_gradebook_row_recalculation(
              r.class_id, r.gradebook_id, r.student_id, r.is_private, 'group_submission_demote_individual', NULL
            );
          END LOOP;
        END IF;

        v_activated := true;
      END IF;
    END IF;
  END IF;

  UPDATE public.submissions
  SET ingestion_pending = false,
      ingestion_leased_at = NULL,
      activate_on_ingestion_complete = false,
      is_active = CASE WHEN v_activated THEN true ELSE is_active END
  WHERE id = p_submission_id;

  -- Once this row is (or stays) the active one, older rows of the same submitter (and, for a PR
  -- row, rows of other PRs) must not activate later and override it.
  IF v_may_activate AND (v_activated OR COALESCE(v_sub.is_active, false)) AND v_pr_link_confirmed THEN
    UPDATE public.submissions s
    SET activate_on_ingestion_complete = false
    WHERE s.assignment_id = v_sub.assignment_id
      AND (
        (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
        OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
      )
      AND s.id <> p_submission_id
      AND s.activate_on_ingestion_complete = true
      AND (
        COALESCE(s.ordinal, 0) < COALESCE(v_sub.ordinal, 0)
        OR (COALESCE(s.ordinal, 0) = COALESCE(v_sub.ordinal, 0) AND s.id < p_submission_id)
        OR (
          v_sub.submitted_via = 'pr'
          AND (s.repository IS DISTINCT FROM v_sub.repository OR s.pr_number IS DISTINCT FROM v_sub.pr_number)
        )
      );
  END IF;

  -- A submission that just became gradable may be due for auto-assignment now, even when the
  -- policy's next_check_at was deferred. Skip a policy row the engine is updating right now
  -- rather than wait on it; that run re-reads the submissions anyway.
  IF v_activated OR COALESCE(v_sub.is_active, false) THEN
    UPDATE public.assignment_grading_policies gp
    SET next_check_at = NULL
    WHERE gp.assignment_id IN (
      SELECT p.assignment_id
      FROM public.assignment_grading_policies p
      WHERE p.assignment_id = v_sub.assignment_id
        AND p.enabled = true
        AND p.next_check_at IS NOT NULL
      FOR UPDATE SKIP LOCKED
    );
  END IF;

  RETURN true;
END;
$$;

-- promote_push_direct_submission: from
-- 20261228120000_group_deadlines_late_tokens_early_finalization.sql. Returns 'archived_group' for an
-- archived group's submission instead of replacing the active submission its members were graded on.
CREATE OR REPLACE FUNCTION public.promote_push_direct_submission(
  p_submission_id bigint,
  p_newer_than_submission_id bigint,
  p_expected_promotion_version bigint,
  p_bypass_early_finalization boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_sub public.submissions%ROWTYPE;
  v_submitter text;
  v_version bigint;
BEGIN
  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  -- An archived group's active submission is frozen. Lock the group before the promote lock,
  -- matching submission_set_active and complete_submission_ingestion_lease.
  IF v_sub.assignment_group_id IS NOT NULL
     AND public._lock_submission_group_is_archived(p_submission_id) THEN
    RETURN 'archived_group';
  END IF;

  v_submitter := coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text);

  PERFORM pg_advisory_xact_lock(
    hashtextextended('promote_push_direct_submission:' || v_sub.assignment_id::text || ':' || v_submitter, 0)
  );

  IF NOT COALESCE(p_bypass_early_finalization, false)
     AND (v_sub.assignment_group_id IS NOT NULL OR v_sub.profile_id IS NOT NULL) THEN
    PERFORM public.acquire_assignment_due_date_exception_lock(
      v_sub.assignment_id,
      CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id END,
      v_sub.assignment_group_id
    );

    IF public._active_early_finalization_at(
      v_sub.assignment_id,
      CASE WHEN v_sub.assignment_group_id IS NULL THEN v_sub.profile_id END,
      v_sub.assignment_group_id
    ) IS NOT NULL THEN
      RETURN 'finalized_early';
    END IF;
  END IF;

  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  -- A staged deadline-regrade preview is promoted only by apply_deadline_regrade.
  IF v_sub.is_staged THEN
    RETURN 'not_promotable';
  END IF;

  SELECT v.version INTO v_version
    FROM public.push_direct_promotion_versions v
   WHERE v.assignment_id = v_sub.assignment_id AND v.submitter = v_submitter;
  IF coalesce(v_version, 0) <> coalesce(p_expected_promotion_version, 0) THEN
    RETURN 'superseded';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.submissions s
    WHERE s.assignment_id = v_sub.assignment_id
      AND s.id > p_newer_than_submission_id
      AND s.id <> v_sub.id
      -- A staged regrade preview is not a newer delivery: it never becomes
      -- active on its own, so it must not stop this promotion.
      AND NOT s.is_staged
      AND (
        (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
        OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
      )
  ) THEN
    RETURN 'superseded';
  END IF;

  UPDATE public.submissions s
     SET is_active = false
   WHERE s.assignment_id = v_sub.assignment_id
     AND s.is_active
     AND s.id <> v_sub.id
     AND (
       (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
       OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
     );

  UPDATE public.submissions SET is_active = true WHERE id = v_sub.id AND NOT is_active;

  INSERT INTO public.push_direct_promotion_versions (assignment_id, submitter, version)
  VALUES (v_sub.assignment_id, v_submitter, 1)
  ON CONFLICT (assignment_id, submitter) DO UPDATE
    SET version = public.push_direct_promotion_versions.version + 1;
  RETURN 'promoted';
END;
$$;
REVOKE ALL ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint, boolean) TO service_role;

-- apply_deadline_regrade: from 20261223200000_regrade-late-commits-after-extension.sql. Refuses to
-- promote a late commit for an archived group, locking the group FOR KEY SHARE so archival and
-- promotion serialize cleanly.
CREATE OR REPLACE FUNCTION public.apply_deadline_regrade(
  p_candidate_id bigint,
  p_expected_current_submission_id bigint,
  p_expected_current_score numeric,
  p_expected_staged_submission_id bigint,
  p_expected_staged_score numeric,
  p_acknowledge_hand_grading boolean DEFAULT false,
  p_expected_current_state text DEFAULT null
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_batch_id bigint;
  v_cand record;
  v_group_archived_at timestamptz;
  v_staged_id bigint;
  v_straggler_sub_id bigint;
  v_old_sub_id bigint;
  v_old_score numeric;
  v_creator uuid;
  v_creator_name text;
  v_counter_group bigint;
  v_counter_profile uuid;
  v_ordinal integer;
  v_new_score numeric;
  v_deadline timestamptz;
  v_staged_errors json;
  v_staged_has_result boolean;
  v_state record;
  v_assignment_title text;
  v_notified integer;
  v_new_visible_score numeric;
  v_class_id bigint;
  v_assignment_id bigint;
  r RECORD;
BEGIN
  -- Authorize before taking any lock, so a caller from another class cannot
  -- hold this class's rows. class_id, batch_id and assignment_id never change
  -- on a candidate row, so an unlocked read is enough.
  SELECT c.batch_id, c.class_id, c.assignment_id INTO v_batch_id, v_class_id, v_assignment_id
  FROM public.deadline_regrade_candidates c WHERE c.id = p_candidate_id;
  IF v_batch_id IS NULL THEN
    RAISE EXCEPTION 'Regrade candidate % not found', p_candidate_id;
  END IF;
  IF NOT public.authorizeforclassinstructor(v_class_id) THEN
    RAISE EXCEPTION 'Only instructors can apply regrades' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Total lock order across regrade RPCs: the per-assignment settle lock
  -- (shared; see _deadline_regrade_settle_lock), then deadline_regrade_batches,
  -- then deadline_regrade_candidates.
  PERFORM public._deadline_regrade_settle_lock(v_assignment_id);
  PERFORM 1 FROM public.deadline_regrade_batches b
  WHERE b.id = v_batch_id
  FOR UPDATE;

  -- Then the preview the page showed, and its result, BEFORE the candidate.
  -- autograder-submit-feedback writes a preview's grader_results row (taking
  -- a key-share lock on the submission, or the row lock on a rewrite) and the
  -- backfill trigger then updates the candidate. Taking the candidate first
  -- here would wait on those rows while that transaction waits on the
  -- candidate: a deadlock. The staged id is re-checked under the candidate
  -- lock below.
  IF p_expected_staged_submission_id IS NOT NULL THEN
    PERFORM 1 FROM public.submissions s WHERE s.id = p_expected_staged_submission_id FOR UPDATE OF s;
    PERFORM 1 FROM public.grader_results gr
    WHERE gr.submission_id = p_expected_staged_submission_id AND gr.rerun_for_submission_id IS NULL
    FOR UPDATE OF gr;
  END IF;

  -- Lock the candidate so overlapping calls (double click, two instructors)
  -- serialize: the second one sees decision = 'applied' and returns early
  -- instead of promoting and notifying a second time.
  SELECT * INTO v_cand FROM public.deadline_regrade_candidates WHERE id = p_candidate_id FOR UPDATE;
  IF v_cand.id IS NULL THEN
    RAISE EXCEPTION 'Regrade candidate % not found', p_candidate_id;
  END IF;
  IF v_cand.decision = 'applied' THEN
    RETURN jsonb_build_object('status', 'already_applied');
  END IF;
  IF v_cand.decision <> 'pending' THEN
    RAISE EXCEPTION 'Candidate % was %; only pending candidates can be promoted', p_candidate_id, v_cand.decision;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.deadline_regrade_batches b
    WHERE b.id = v_cand.batch_id AND b.status = 'open'
  ) THEN
    RAISE EXCEPTION 'Candidate % belongs to a regrade review that is no longer open', p_candidate_id;
  END IF;

  -- An archived group's active submission is frozen. Lock the group FOR KEY SHARE so concurrent
  -- archival (FOR UPDATE) waits for this transaction, or this waits for archival and sees archived_at.
  -- Archival takes none of the regrade locks above, so this lock order cannot deadlock.
  IF v_cand.assignment_group_id IS NOT NULL THEN
    SELECT ag.archived_at INTO v_group_archived_at
    FROM public.assignment_groups ag
    WHERE ag.id = v_cand.assignment_group_id
    FOR KEY SHARE;
    IF v_group_archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot promote a late commit for an archived group (id %): archived groups'' submissions are frozen',
        v_cand.assignment_group_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v_cand.staged_submission_id IS NULL THEN
    RAISE EXCEPTION 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  END IF;
  v_staged_id := v_cand.staged_submission_id;
  -- A different preview is attached than the one the page showed (a retry
  -- finished in between). Its row was not locked above, so return before
  -- touching it and let the instructor look at the new one.
  IF v_staged_id IS DISTINCT FROM p_expected_staged_submission_id THEN
    RETURN jsonb_build_object(
      'status', 'active_changed',
      'old_submission_id', v_cand.current_submission_id,
      'old_score', v_cand.current_score,
      'new_submission_id', v_staged_id,
      'new_score', v_cand.staged_score
    );
  END IF;
  -- Only a complete result is promotable: autograder-submit-feedback has
  -- written all of it (regrade_finalize_preview_result marked it graded), one
  -- exists (a re-ingested run deletes the earlier one first) and feedback was
  -- written without errors.
  IF v_cand.staged_status <> 'graded' THEN
    RAISE EXCEPTION 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  END IF;
  SELECT true, gr.errors INTO v_staged_has_result, v_staged_errors
  FROM public.grader_results gr
  WHERE gr.submission_id = v_staged_id AND gr.rerun_for_submission_id IS NULL
  ORDER BY gr.id DESC
  LIMIT 1;
  IF v_staged_has_result IS NULL THEN
    RAISE EXCEPTION 'Candidate % has no graded staged submission to promote yet', p_candidate_id;
  END IF;
  IF v_staged_errors IS NOT NULL THEN
    RAISE EXCEPTION 'The preview for candidate % failed to record its feedback; grade it again before promoting', p_candidate_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.submissions WHERE id = v_staged_id AND is_not_graded) THEN
    RAISE EXCEPTION 'Candidate % is a #NOT-GRADED submission and cannot be promoted', p_candidate_id;
  END IF;

  -- Take the same per-student (or per-group) submission_ordinal_counters row
  -- lock that submissions_insert_hook_optimized takes for every insert. That
  -- serializes this promotion with ordinary submissions: one committed before
  -- the lock is visible to the snapshot read below, and one arriving later
  -- waits until this transaction commits. The row is created if the student
  -- has never submitted (next_ordinal = 1 matches what the hook would assign).
  IF v_cand.assignment_group_id IS NOT NULL THEN
    v_counter_group := v_cand.assignment_group_id;
    v_counter_profile := '00000000-0000-0000-0000-000000000000'::uuid;
  ELSE
    v_counter_group := 0;
    v_counter_profile := v_cand.profile_id;
  END IF;
  INSERT INTO public.submission_ordinal_counters
    (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
  VALUES (v_cand.assignment_id, v_counter_group, v_counter_profile, 1, now())
  ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
  PERFORM 1 FROM public.submission_ordinal_counters
  WHERE assignment_id = v_cand.assignment_id
    AND assignment_group_id = v_counter_group
    AND profile_id = v_counter_profile
  FOR UPDATE;

  -- A group promotion also demotes members' individual submissions, and
  -- submission_set_active serializes an individual activation on the
  -- member's OWN counter. So lock every member's individual counter too
  -- (profile order, to keep a consistent lock order).
  IF v_cand.assignment_group_id IS NOT NULL THEN
    INSERT INTO public.submission_ordinal_counters
      (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    SELECT v_cand.assignment_id, 0, agm.profile_id, 1, now()
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_group_id = v_cand.assignment_group_id
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1 FROM public.submission_ordinal_counters soc
    WHERE soc.assignment_id = v_cand.assignment_id
      AND soc.assignment_group_id = 0
      AND soc.profile_id IN (
        SELECT agm.profile_id FROM public.assignment_groups_members agm
        WHERE agm.assignment_group_id = v_cand.assignment_group_id
      )
    ORDER BY soc.profile_id
    FOR UPDATE;

    -- Refuse to promote a group preview while any member still has a straggler
    -- active individual submission: the review UI only compares against the
    -- group's active submission, so demoting an individual submission here
    -- could silently replace a higher individual grade without confirmation
    -- and report old_score = null in the student's notification.
    SELECT s.id INTO v_straggler_sub_id
    FROM public.submissions s
    JOIN public.assignment_groups_members agm
      ON agm.assignment_id = v_cand.assignment_id
     AND agm.assignment_group_id = v_cand.assignment_group_id
     AND agm.profile_id = s.profile_id
    WHERE s.assignment_id = v_cand.assignment_id
      AND s.assignment_group_id IS NULL
      AND s.is_active
    ORDER BY s.id
    LIMIT 1;
    IF v_straggler_sub_id IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot promote group commit while a group member still has an active individual submission (id %); resolve or deactivate individual submissions first',
        v_straggler_sub_id;
    END IF;
  END IF;

  -- Lock the grader results of the active submission and the preview, then
  -- their grading reviews, then the submissions, and only then read the
  -- comparison. In this order:
  --   * grader result before review: feedback ingestion holds the result (its
  --     own row, or the key-share lock of a test row's foreign key) when the
  --     review recompute asks for the review.
  --   * review before submissions: a grading comment's insert holds the review
  --     (lock_submission_review_for_comment) when its foreign-key check asks
  --     for a key-share lock on the submission, which FOR UPDATE below blocks.
  -- Holding the review keeps a release, completion, tweak or comment change
  -- from landing between the comparison and the promotion.
  -- FOR UPDATE on the submissions conflicts with the FOR KEY SHARE lock that a
  -- new grader_results row's foreign-key check takes on its submission, so
  -- autograder-submit-feedback cannot insert a FIRST result for either one
  -- between the comparison below and the promotion. (A first result arriving
  -- in the same instant can still deadlock with this; PostgreSQL then aborts
  -- one of the two and the instructor presses Promote again.)
  PERFORM 1 FROM public.grader_results gr
  WHERE gr.rerun_for_submission_id IS NULL
    AND gr.submission_id IN (
      SELECT s.id FROM public.submissions s
      WHERE s.assignment_id = v_cand.assignment_id
        AND (s.is_active OR s.id = v_staged_id)
        AND (
          (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
          OR (v_cand.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id AND s.assignment_group_id IS NULL)
        )
    )
  ORDER BY gr.id
  FOR UPDATE OF gr;

  -- The preview's review too: its total is the staged score compared below.
  PERFORM 1 FROM public.submission_reviews sr
  WHERE sr.id IN (
    SELECT s.grading_review_id FROM public.submissions s
    WHERE s.assignment_id = v_cand.assignment_id
      AND (s.is_active OR s.id = v_staged_id)
      AND (
        (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
        OR (v_cand.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id AND s.assignment_group_id IS NULL)
      )
  )
  ORDER BY sr.id
  FOR UPDATE OF sr;

  PERFORM 1 FROM public.submissions s
  WHERE s.assignment_id = v_cand.assignment_id
    AND (s.is_active OR s.id = v_staged_id)
    AND (
      (v_cand.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_cand.assignment_group_id)
      OR (v_cand.assignment_group_id IS NULL AND s.profile_id = v_cand.profile_id AND s.assignment_group_id IS NULL)
    )
  ORDER BY s.id
  FOR UPDATE OF s;

  -- The currently-active submission and its score (the "before"), and the
  -- preview's score, both as the page shows them (6c).
  SELECT * INTO v_state
  FROM public._deadline_regrade_active_state(v_cand.assignment_id, v_cand.profile_id, v_cand.assignment_group_id);
  v_old_sub_id := v_state.submission_id;
  v_old_score := v_state.score;
  v_new_score := public._deadline_regrade_submission_score(v_staged_id);

  -- The student pushed again after the commit under review, and that push is
  -- the active submission now (an on-time push after the exception was
  -- saved). Replacing it with an older commit is never what the extension
  -- meant, whatever the scores, so refuse outright rather than ask again.
  IF v_state.submission_id IS NOT NULL
     AND v_state.pushed_at > coalesce(v_cand.pushed_at, v_cand.commit_date) THEN
    UPDATE public.deadline_regrade_candidates
    SET current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
    WHERE id = p_candidate_id;
    RETURN jsonb_build_object(
      'status', 'newer_submission',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'current_pushed_at', v_state.pushed_at,
      'candidate_pushed_at', coalesce(v_cand.pushed_at, v_cand.commit_date)
    );
  END IF;

  -- Compare against what the instructor saw, not against the candidate row:
  -- the backfill trigger can refresh the row (a re-scored preview) after the
  -- page loaded, and the decision was made on the page's numbers. Either
  -- submission can also have been re-scored (a workflow retry rewrites its
  -- grader result), which changes the comparison just as much.
  IF v_old_sub_id IS DISTINCT FROM p_expected_current_submission_id
     OR coalesce(abs(v_old_score - p_expected_current_score) > 0.000001,
                 (v_old_score IS NULL) <> (p_expected_current_score IS NULL))
     OR v_state.state_token IS DISTINCT FROM p_expected_current_state
     OR coalesce(abs(v_new_score - p_expected_staged_score) > 0.000001,
                 (v_new_score IS NULL) <> (p_expected_staged_score IS NULL)) THEN
    UPDATE public.deadline_regrade_candidates
    SET current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
    WHERE id = p_candidate_id;
    RETURN jsonb_build_object(
      'status', 'active_changed',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'new_submission_id', v_staged_id,
      'new_score', v_new_score
    );
  END IF;

  -- Promote drops the active submission's hand grading (its comments stay on
  -- that submission) and its release (the promoted row's review starts
  -- unreleased). Only with the instructor's explicit acknowledgement.
  IF v_state.hand_graded AND NOT coalesce(p_acknowledge_hand_grading, false) THEN
    RETURN jsonb_build_object(
      'status', 'needs_acknowledgement',
      'old_submission_id', v_old_sub_id,
      'old_score', v_old_score,
      'old_released', v_state.released,
      'old_completed', v_state.completed,
      'old_hand_points', v_state.hand_points,
      'old_comment_count', v_state.comment_count,
      'old_student_tweak_count', v_state.student_tweak_count,
      'new_submission_id', v_staged_id,
      'new_score', v_new_score
    );
  END IF;

  -- The deadline may have been shortened again after the review was opened
  -- (the editor also dismisses the open review then). Promote only a commit
  -- that is on time under the student's CURRENT deadline.
  SELECT public.calculate_final_due_date(
    v_cand.assignment_id,
    coalesce(v_cand.profile_id, public._deadline_regrade_group_member(v_cand.assignment_group_id)),
    v_cand.assignment_group_id
  ) INTO v_deadline;
  IF coalesce(v_cand.pushed_at, v_cand.commit_date) > v_deadline THEN
    RAISE EXCEPTION 'Commit % was pushed after the current deadline (%); the extension it relied on is no longer in effect',
      left(v_cand.sha, 7), v_deadline;
  END IF;

  -- Promote: deactivate prior active submission(s), activate + un-stage the candidate.
  -- Predicated on is_active so already-inactive history is not rewritten
  -- (same reasoning as 20260828120000).
  IF v_cand.assignment_group_id IS NOT NULL THEN
    UPDATE public.submissions
    SET is_active = false
    WHERE assignment_id = v_cand.assignment_id
      AND assignment_group_id = v_cand.assignment_group_id
      AND id <> v_staged_id
      AND is_active;
    -- Like a normal group submission (submissions_insert_hook_optimized), also
    -- demote any straggler active INDIVIDUAL submission of a group member, so
    -- no student ends up with two active rows. Their gradebook rows are
    -- recalculated by the loop below, which covers every group member.
    UPDATE public.submissions s
    SET is_active = false
    FROM public.assignment_groups_members agm
    WHERE agm.assignment_id = v_cand.assignment_id
      AND agm.assignment_group_id = v_cand.assignment_group_id
      AND s.assignment_id = v_cand.assignment_id
      AND s.profile_id = agm.profile_id
      AND s.assignment_group_id IS NULL
      AND s.is_active;
  ELSE
    UPDATE public.submissions
    SET is_active = false
    WHERE assignment_id = v_cand.assignment_id
      AND profile_id = v_cand.profile_id
      AND assignment_group_id IS NULL
      AND id <> v_staged_id
      AND is_active;
  END IF;

  -- Staged previews do not take an ordinal (see the insert hook), so the
  -- promoted row gets the next one now, as if it had just been submitted.
  UPDATE public.submission_ordinal_counters
  SET next_ordinal = next_ordinal + 1, updated_at = now()
  WHERE assignment_id = v_cand.assignment_id
    AND assignment_group_id = v_counter_group
    AND profile_id = v_counter_profile
  RETURNING next_ordinal - 1 INTO v_ordinal;

  UPDATE public.submissions
  SET is_active = true, is_staged = false, ordinal = v_ordinal
  WHERE id = v_staged_id;

  UPDATE public.deadline_regrade_candidates
  SET decision = 'applied', current_submission_id = v_old_sub_id, current_score = v_old_score, updated_at = now()
  WHERE id = p_candidate_id;

  -- Enqueue gradebook recalculation for affected student(s).
  FOR r IN (
    SELECT DISTINCT gcs.class_id, gcs.gradebook_id, gcs.student_id, gcs.is_private
    FROM public.gradebook_column_students gcs
    JOIN public.gradebook_columns gc
      ON gc.id = gcs.gradebook_column_id
     AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[v_cand.assignment_id]::bigint[])
    WHERE gcs.student_id IN (
      SELECT v_cand.profile_id WHERE v_cand.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id FROM public.assignment_groups_members agm
      WHERE v_cand.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_cand.assignment_group_id
    )
  ) LOOP
    PERFORM public.enqueue_gradebook_row_recalculation(
      r.class_id, r.gradebook_id, r.student_id, r.is_private, 'deadline_extension_regrade_promote', NULL
    );
  END LOOP;

  -- Notify the affected student(s) with the score differential + links.
  SELECT private_profile_id INTO v_creator
  FROM public.user_roles WHERE user_id = auth.uid() AND class_id = v_cand.class_id LIMIT 1;
  SELECT name INTO v_creator_name FROM public.profiles WHERE id = v_creator;
  SELECT title INTO v_assignment_title FROM public.assignments WHERE id = v_cand.assignment_id;
  SELECT gr.score INTO v_new_visible_score
  FROM public.grader_results gr
  WHERE gr.submission_id = v_staged_id AND gr.rerun_for_submission_id IS NULL
  ORDER BY gr.id DESC
  LIMIT 1;

  INSERT INTO public.notifications (class_id, subject, body, style, user_id)
  SELECT
    v_cand.class_id,
    '{}'::jsonb,
    jsonb_build_object(
      'type', 'submission_regraded',
      'action', 'promoted_after_extension',
      'submission_id', v_staged_id,
      'old_submission_id', v_old_sub_id,
      'assignment_id', v_cand.assignment_id,
      'assignment_name', coalesce(v_assignment_title, 'an assignment'),
      'old_score', o.score,
      'new_score', v_new_visible_score,
      'old_score_text', coalesce(o.score::text, 'no score'),
      'new_score_text', coalesce(v_new_visible_score::text, 'no score'),
      'regraded_by', v_creator,
      'regraded_by_name', coalesce(v_creator_name, 'An instructor')
    ),
    'info',
    ur.user_id
  FROM public.user_roles ur
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN v_state.released THEN coalesce(
        (v_state.per_student_totals ->> ur.private_profile_id::text)::numeric, v_old_score)
      ELSE v_state.autograder_score
    END AS score
  ) o
  WHERE ur.class_id = v_cand.class_id
    AND ur.role = 'student'
    AND NOT ur.disabled
    AND ur.private_profile_id IN (
      SELECT v_cand.profile_id WHERE v_cand.profile_id IS NOT NULL
      UNION
      SELECT agm.profile_id FROM public.assignment_groups_members agm
      WHERE v_cand.assignment_group_id IS NOT NULL
        AND agm.assignment_group_id = v_cand.assignment_group_id
    );
  GET DIAGNOSTICS v_notified = row_count;

  RETURN jsonb_build_object(
    'status', 'applied',
    'old_submission_id', v_old_sub_id,
    'new_submission_id', v_staged_id,
    'old_score', v_old_score,
    'new_score', v_new_score,
    'notified', v_notified
  );
END;
$$;
REVOKE ALL ON FUNCTION public.apply_deadline_regrade(bigint, bigint, numeric, bigint, numeric, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_deadline_regrade(bigint, bigint, numeric, bigint, numeric, boolean, text) TO authenticated, service_role;

-- check_assignment_deadlines_passed: from
-- 20261228120000_group_deadlines_late_tokens_early_finalization.sql. A self-review from an earlier group, or
-- from before the student joined one, no longer stops the one for their current submission.
CREATE OR REPLACE FUNCTION public.check_assignment_deadlines_passed()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
    v_class record;
    v_attempted integer := 0;
    v_failed integer := 0;
    v_last_class bigint;
    v_last_state text;
    v_last_error text;
    v_refreshed integer;
BEGIN
    -- One statement per class: broadcast_submission_reviews_statement() refuses a statement that
    -- writes submission_reviews in more than one class.
    --
    -- Window: due_date or release_at in [now - 30 days, now + 7 days], as before. Lookback: an
    -- assignment due 30 to 180 days ago, without release_at, whose latest possible deadline still
    -- falls inside the window. That bound is due_date + minutes_due_after_lab (the lab deadline is
    -- the last lab meeting before due_date plus that offset) + the largest individual extension +
    -- the largest group extension on the assignment. It reads only assignment_due_date_exceptions
    -- (indexed by assignment_id), so a student with a long extension still gets a self-review
    -- without scanning submissions for every recent assignment each minute.
    FOR v_class IN
        SELECT a.class_id, ARRAY_AGG(a.id ORDER BY a.id) AS assignment_ids
        FROM public.assignments a
        INNER JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
        WHERE a.archived_at IS NULL
            AND ars.enabled = true
            AND a.self_review_rubric_id IS NOT NULL
            AND (
                a.due_date BETWEEN (NOW() - INTERVAL '30 days') AND (NOW() + INTERVAL '7 days')
                OR (
                    ars.release_at IS NOT NULL
                    AND ars.release_at BETWEEN (NOW() - INTERVAL '30 days') AND (NOW() + INTERVAL '7 days')
                )
                OR (
                    ars.release_at IS NULL
                    AND a.due_date >= NOW() - INTERVAL '180 days'
                    AND a.due_date < NOW() - INTERVAL '30 days'
                    AND a.due_date
                        + (GREATEST(COALESCE(a.minutes_due_after_lab, 0), 0) * INTERVAL '1 minute')
                        + COALESCE((
                            SELECT (COALESCE(MAX(x.total) FILTER (WHERE x.is_group), 0)
                                    + COALESCE(MAX(x.total) FILTER (WHERE NOT x.is_group), 0))
                                   * INTERVAL '1 minute'
                            FROM (
                                SELECT
                                    e.assignment_group_id IS NOT NULL AS is_group,
                                    SUM(GREATEST(COALESCE(e.hours, 0) * 60 + COALESCE(e.minutes, 0), 0)) AS total
                                FROM public.assignment_due_date_exceptions e
                                WHERE e.assignment_id = a.id
                                GROUP BY e.assignment_group_id, CASE WHEN e.assignment_group_id IS NULL THEN e.student_id END
                            ) x
                        ), INTERVAL '0')
                        >= NOW() - INTERVAL '30 days'
                )
            )
        GROUP BY a.class_id
        ORDER BY a.class_id
    LOOP
        -- Each class in its own block, i.e. a subtransaction. An error undoes only this class's
        -- writes in this run (the submission reviews and review assignments of its one statement),
        -- is logged as a WARNING to the Postgres log, as run_grading_automation_cron_proc does, and
        -- the loop goes on; the class is tried again next minute. Nothing in the run relies on an
        -- error aborting it: the cron sets no lock_timeout and takes no advisory lock, a lock
        -- timeout or deadlock in one class says nothing about the others, and locks taken in a
        -- block that fails are released with it. OTHERS does not match query_canceled, so a
        -- statement_timeout or a cancel still stops the whole run. When every class fails, the run
        -- raises after the loop (below).
        v_attempted := v_attempted + 1;
        BEGIN
            WITH eligible_assignments AS MATERIALIZED (
                SELECT
                    a.id AS assignment_id,
                    a.class_id,
                    a.self_review_rubric_id,
                    ars.deadline_offset,
                    ars.release_at
                FROM public.assignments a
                INNER JOIN public.assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
                WHERE a.id = ANY (v_class.assignment_ids)
            ),
            students_without_review_assignments AS MATERIALIZED (
                -- Pre-filter (student, assignment) pairs without a self-review of the submission that is
                -- theirs now: the active one of their group, or their own when they are in no group. One left
                -- from before they changed groups stays as history and does not count. The same rule as
                -- self_review_statuses.
                SELECT DISTINCT
                    ur.private_profile_id AS student_profile_id,
                    ur.class_id,
                    ea.assignment_id,
                    ea.self_review_rubric_id,
                    ea.deadline_offset,
                    ea.release_at
                FROM public.user_roles ur
                CROSS JOIN eligible_assignments ea
                WHERE ur.role = 'student'
                    AND ur.disabled = false
                    AND ur.class_id = ea.class_id
                    AND NOT EXISTS (
                        SELECT 1 FROM public.review_assignments ra
                        INNER JOIN public.submissions cur ON cur.id = ra.submission_id AND cur.is_active
                        LEFT JOIN public.assignment_groups_members cur_agm
                            ON cur_agm.assignment_id = ea.assignment_id
                            AND cur_agm.profile_id = ur.private_profile_id
                        WHERE ra.assignment_id = ea.assignment_id
                            AND ra.assignee_profile_id = ur.private_profile_id
                            AND ra.rubric_id = ea.self_review_rubric_id
                            AND (cur.assignment_group_id = cur_agm.assignment_group_id
                                 OR (cur_agm.id IS NULL AND cur.assignment_group_id IS NULL))
                    )
            ),
            students_past_deadline AS MATERIALIZED (
                -- Individual submissions. A student in a group has no active individual submission
                -- (20260424200000's join trigger and guard), so the group branch covers them.
                --
                -- Skipped until ready for review by #1544's _submission_review_unready_reason, the
                -- rule review assignments use: files still being ingested; an upload or PR submission
                -- with no files yet; a refused push; an exam scan not finalized; or a newer submission
                -- still syncing that will replace this one. COST 10000, so the planner runs it after
                -- the cheaper filters; NOT s.ingestion_pending in the join drops the common case first.
                SELECT DISTINCT
                    sw.assignment_id,
                    sw.class_id,
                    sw.self_review_rubric_id,
                    sw.deadline_offset,
                    sw.release_at,
                    sw.student_profile_id,
                    s.id AS submission_id,
                    NULL::bigint AS assignment_group_id
                FROM students_without_review_assignments sw
                INNER JOIN public.submissions s ON (
                    s.assignment_id = sw.assignment_id
                    AND s.profile_id = sw.student_profile_id
                    AND s.is_active = true
                    AND s.assignment_group_id IS NULL
                    AND NOT s.ingestion_pending
                )
                WHERE public._submission_review_unready_reason(s.id) IS NULL
                AND (
                    (sw.release_at IS NOT NULL AND sw.release_at <= NOW())
                    OR (
                        sw.release_at IS NULL
                        AND public.calculate_final_due_date(sw.assignment_id, sw.student_profile_id, NULL) <= NOW()
                    )
                )

                UNION ALL

                -- Group submissions (the same readiness filter).
                SELECT DISTINCT
                    sw.assignment_id,
                    sw.class_id,
                    sw.self_review_rubric_id,
                    sw.deadline_offset,
                    sw.release_at,
                    agm.profile_id AS student_profile_id,
                    s.id AS submission_id,
                    s.assignment_group_id
                FROM students_without_review_assignments sw
                INNER JOIN public.assignment_groups_members agm ON (
                    agm.profile_id = sw.student_profile_id
                    AND agm.assignment_id = sw.assignment_id
                )
                INNER JOIN public.submissions s ON (
                    s.assignment_group_id = agm.assignment_group_id
                    AND s.assignment_id = agm.assignment_id
                    AND s.is_active = true
                    AND NOT s.ingestion_pending
                )
                WHERE public._submission_review_unready_reason(s.id) IS NULL
                AND (
                    (sw.release_at IS NOT NULL AND sw.release_at <= NOW())
                    OR (
                        sw.release_at IS NULL
                        AND public.calculate_final_due_date(sw.assignment_id, agm.profile_id, s.assignment_group_id) <= NOW()
                    )
                )
            ),
            missing_submission_reviews AS (
                -- One row per (submission, rubric): group members who pass the deadline in the same run
                -- share it. ON CONFLICT covers a row finalize_submission_early wrote concurrently.
                INSERT INTO public.submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
                SELECT DISTINCT ON (spd.submission_id, spd.self_review_rubric_id)
                    0, false, 0,
                    spd.class_id,
                    spd.submission_id,
                    'Self Review',
                    spd.self_review_rubric_id
                FROM students_past_deadline spd
                WHERE NOT EXISTS (
                    SELECT 1 FROM public.submission_reviews sr
                    WHERE sr.submission_id = spd.submission_id
                        AND sr.rubric_id = spd.self_review_rubric_id
                )
                ORDER BY spd.submission_id, spd.self_review_rubric_id
                ON CONFLICT (submission_id, rubric_id) DO NOTHING
                RETURNING id, submission_id, rubric_id
            ),
            all_submission_reviews AS (
                -- The final INSERT cannot see rows the CTE above wrote, so take them from RETURNING.
                SELECT msr.id, msr.submission_id, msr.rubric_id FROM missing_submission_reviews msr
                UNION ALL
                SELECT sr.id, sr.submission_id, sr.rubric_id
                FROM public.submission_reviews sr
                WHERE EXISTS (
                    SELECT 1 FROM students_past_deadline spd
                    WHERE spd.submission_id = sr.submission_id
                        AND spd.self_review_rubric_id = sr.rubric_id
                )
            )
            -- Create review assignments for every student past their deadline.
            INSERT INTO public.review_assignments (
                due_date,
                assignee_profile_id,
                submission_id,
                submission_review_id,
                assignment_id,
                rubric_id,
                class_id
            )
            SELECT
                CASE
                    -- release_at + offset + the student's extensions: the non-negative exceptions
                    -- of the student and of their group, the rows #1411 added to review assignments.
                    -- The syncs give the same target, so an extension moves the self-review to the
                    -- same place whether it was granted before or after this run.
                    WHEN spd.release_at IS NOT NULL
                        THEN spd.release_at
                            + (INTERVAL '1 hour' * COALESCE(spd.deadline_offset, 0))
                            + (
                                SELECT COALESCE(SUM(make_interval(hours => e.hours, mins => e.minutes)), INTERVAL '0')
                                FROM public.assignment_due_date_exceptions e
                                WHERE e.assignment_id = spd.assignment_id
                                    AND (e.student_id = spd.student_profile_id
                                         OR e.assignment_group_id = spd.assignment_group_id)
                                    AND e.hours >= 0
                                    AND e.minutes >= 0
                            )
                    ELSE public._self_review_readiness_baseline(
                            spd.submission_id,
                            public.calculate_final_due_date(spd.assignment_id, spd.student_profile_id, spd.assignment_group_id)
                        ) + (INTERVAL '1 hour' * COALESCE(spd.deadline_offset, 0))
                END,
                spd.student_profile_id,
                spd.submission_id,
                sr.id,
                spd.assignment_id,
                spd.self_review_rubric_id,
                spd.class_id
            FROM students_past_deadline spd
            INNER JOIN all_submission_reviews sr ON (
                sr.submission_id = spd.submission_id
                AND sr.rubric_id = spd.self_review_rubric_id
            )
            ON CONFLICT (assignee_profile_id, submission_review_id) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            v_failed := v_failed + 1;
            v_last_class := v_class.class_id;
            v_last_state := SQLSTATE;
            v_last_error := SQLERRM;
            RAISE WARNING 'check_assignment_deadlines_passed: class % failed: % (SQLSTATE %)',
                v_class.class_id, SQLERRM, SQLSTATE;
        END;
    END LOOP;

    -- After the classes, and in its own block: an error in the daily repo analytics refresh is
    -- logged and never undoes the self-reviews above. Before 02:00 UTC, or once the day's refresh
    -- is done, it only reads one system_settings row.
    BEGIN
        v_refreshed := public._enqueue_daily_repo_analytics_refresh(now());
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'check_assignment_deadlines_passed: daily repo analytics refresh failed: % (SQLSTATE %)',
            SQLERRM, SQLSTATE;
    END;

    -- Every class failed: nothing was written, so fail the run, and cron.job_run_details records
    -- it as failed with this message (a WARNING alone is only in the Postgres log, and nothing
    -- alerts on it). An error that hits every class, such as a column a later migration renamed,
    -- shows there every minute. The raise rolls back the whole run, so the one run a day in which
    -- the daily refresh did its work (it returned a count) does not raise: otherwise a failure
    -- of every class would also stop the refresh until it was fixed.
    IF v_attempted > 0 AND v_failed = v_attempted AND v_refreshed IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = v_last_state,
            MESSAGE = format(
                'check_assignment_deadlines_passed: all %s classes failed; the last, class %s: %s',
                v_attempted, v_last_class, v_last_error
            );
    END IF;
END;
$$;

-- self_review_statuses: from 20261224110000_self_review_status_and_hand_grading.sql. Counts only the
-- self-review of the student's current submission; a student who has none yet gets no row, which callers show
-- as 'Not assigned'.
CREATE OR REPLACE FUNCTION public.self_review_statuses(p_assignment_id bigint, p_self_review_rubric_id bigint)
RETURNS TABLE (student_profile_id uuid, status text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select distinct on (ra.assignee_profile_id)
         ra.assignee_profile_id,
         case
           when ra.completed_at is not null or sr.completed_at is not null then 'Completed'
           when ra.due_date is not null and ra.due_date < now() then 'Late'
           when sr.id is not null then 'In Progress'
           else 'Pending'
         end
    from public.review_assignments ra
    join public.submissions s on s.id = ra.submission_id and s.is_active
    left join public.assignment_groups_members agm
      on agm.assignment_id = ra.assignment_id and agm.profile_id = ra.assignee_profile_id
    left join lateral (
      select sr.id, sr.completed_at
        from public.submission_reviews sr
       where sr.submission_id = ra.submission_id
         and sr.rubric_id = ra.rubric_id
         and sr.grader = ra.assignee_profile_id
       order by sr.completed_at desc nulls last, sr.id desc
       limit 1
    ) sr on true
   where ra.assignment_id = p_assignment_id
     and ra.rubric_id = p_self_review_rubric_id
     -- Their group's submission, or their own when they are in no group.
     and (s.assignment_group_id = agm.assignment_group_id
          or (agm.id is null and s.assignment_group_id is null))
   order by ra.assignee_profile_id,
            ra.created_at desc,
            ra.id desc
$$;

-- delete_rejected_submission_with_lease: from 20261226110000_submission_ingestion_leases.sql. Can
-- withdraw a rejected submission of an archived group.
CREATE OR REPLACE FUNCTION public.delete_rejected_submission_with_lease(p_submission_id bigint, p_lease_token uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_is_active boolean;
  v_token uuid;
  v_previous_exemption text;
BEGIN
  SELECT s.is_active
  INTO v_is_active
  FROM public.submissions s
  WHERE s.id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT l.lease_token
  INTO v_token
  FROM public.submission_ingestion_leases l
  WHERE l.submission_id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND OR v_token IS DISTINCT FROM p_lease_token THEN
    RAISE EXCEPTION 'Lost the ingestion lease before deleting rejected submission %', p_submission_id
      USING ERRCODE = 'lock_not_available';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.submission_reviews sr
    WHERE sr.submission_id = p_submission_id
      AND (
        sr.completed_at IS NOT NULL
        OR sr.completed_by IS NOT NULL
        OR sr.checked_at IS NOT NULL
        OR sr.checked_by IS NOT NULL
        OR sr.released = true
        OR sr.grader IS NOT NULL
        OR sr.meta_grader IS NOT NULL
        OR COALESCE(sr.tweak, 0) <> 0
        OR NULLIF(btrim(COALESCE(sr.tweak_note, '')), '') IS NOT NULL
        OR COALESCE(sr.total_score, 0) <> 0
        OR COALESCE(sr.total_autograde_score, 0) <> 0
        OR sr.per_student_grading_shared_base IS NOT NULL
        OR (sr.per_student_tweaks IS NOT NULL AND sr.per_student_tweaks NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
        OR (sr.per_student_tweak_notes IS NOT NULL AND sr.per_student_tweak_notes NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
        OR (sr.individual_scores IS NOT NULL AND sr.individual_scores NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
        OR (sr.per_student_grading_totals IS NOT NULL AND sr.per_student_grading_totals NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
        OR (sr.rubric_part_student_assignments IS NOT NULL AND sr.rubric_part_student_assignments NOT IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb))
      )
  ) THEN
    RAISE EXCEPTION 'Refusing to delete submission % with existing grading review data', p_submission_id
      USING ERRCODE = 'check_violation';
  END IF;

  -- Break the submissions.grading_review_id -> submission_reviews cycle.
  UPDATE public.submissions
  SET grading_review_id = NULL,
      is_active = false
  WHERE id = p_submission_id;

  -- A rejected row is normally never active (create_submission_with_ingestion_lease inserts it
  -- inactive). If it was, run the deferred deactivation trigger now so its review assignments
  -- move before the delete, then defer it again, its declared state (INITIALLY DEFERRED). Naming
  -- it leaves the caller's other deferrable constraints as they were.
  IF COALESCE(v_is_active, false) THEN
    SET CONSTRAINTS public.trigger_update_review_assignments_on_submission_deactivation IMMEDIATE;
    SET CONSTRAINTS public.trigger_update_review_assignments_on_submission_deactivation DEFERRED;
  END IF;

  INSERT INTO public.pending_storage_deletions (submission_id_ref, bucket, storage_key)
  SELECT p_submission_id, 'submission-files', sf.storage_key
  FROM public.submission_files sf
  WHERE sf.submission_id = p_submission_id
    AND sf.is_binary = true
    AND sf.storage_key IS NOT NULL
    AND length(sf.storage_key) > 0;

  -- (#1543 review L1, carried into this function) Grading automation may have assigned the
  -- submission between its insert and this rollback. Review assignments reference
  -- submission_reviews with NO ACTION, so they go first. The submission is being withdrawn, not
  -- unassigned, so no auto-assign tombstone is recorded; any tombstone already recorded for it
  -- references the submission with NO ACTION and goes too. In one transaction, so a failure leaves
  -- no tombstone that would stop automation for this student's later submissions.
  -- A push rejected after its group was archived is still withdrawn.
  v_previous_exemption := COALESCE(pg_catalog.current_setting('pawtograder.allow_archived_review_delete', true), '');
  PERFORM pg_catalog.set_config('pawtograder.allow_archived_review_delete', 'on', true);
  PERFORM pg_catalog.set_config('pawtograder.suppress_auto_assign_tombstone', '1', true);
  DELETE FROM public.review_assignments
  WHERE submission_id = p_submission_id;
  PERFORM pg_catalog.set_config('pawtograder.suppress_auto_assign_tombstone', '0', true);

  DELETE FROM public.auto_assign_review_tombstones
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_reviews
  WHERE submission_id = p_submission_id;
  PERFORM pg_catalog.set_config('pawtograder.allow_archived_review_delete', v_previous_exemption, true);

  DELETE FROM public.submission_files
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submission_ingestion_leases
  WHERE submission_id = p_submission_id;

  DELETE FROM public.submissions
  WHERE id = p_submission_id;

  RETURN true;
END;
$function$;

-- One of a frozen review's per-student maps (profile id -> score, tweak or note) with p_from's entry moved
-- to p_to. When both have an entry and the two differ, keeping either one would drop a grade, so it raises.
CREATE OR REPLACE FUNCTION public._merge_review_profile_key(
  p_map jsonb, p_from uuid, p_to uuid, p_submission_review_id bigint, p_column text
) RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_from jsonb;
  v_to jsonb;
BEGIN
  IF p_map IS NULL OR jsonb_typeof(p_map) <> 'object' OR NOT p_map ? p_from::text THEN
    RETURN p_map;
  END IF;
  v_from := nullif(p_map->(p_from::text), 'null'::jsonb);
  v_to := nullif(p_map->(p_to::text), 'null'::jsonb);
  -- jsonb compares numbers by value, so 5 and 5.0 are the same grade.
  IF v_from IS NOT NULL AND v_to IS NOT NULL AND v_from <> v_to THEN
    RAISE EXCEPTION 'Cannot merge profile % into %: submission review % of an archived group has a different % for each (% and %). Decide which one is right before merging.',
      p_from, p_to, p_submission_review_id, p_column, v_from, v_to
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN (p_map - p_from::text) || jsonb_build_object(p_to::text, coalesce(v_to, v_from, 'null'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public._merge_review_profile_key(jsonb, uuid, uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._merge_review_profile_key(jsonb, uuid, uuid, bigint, text) TO service_role;

-- merge_duplicate_class_enrollments: from 20260522120001_dedupe_enrollment_profiles.sql. Covers
-- frozen reviews, the profile ids in their per-student data, and those in snapshots and transitions.
CREATE OR REPLACE FUNCTION public.merge_duplicate_class_enrollments(p_class_id bigint DEFAULT NULL::bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_merged integer := 0;
  grp RECORD;
  loser RECORD;
  fk RECORD;
  v_canon_role_id bigint;
  v_canon_private uuid;
  v_canon_public uuid;
  v_best_role public.app_role;
  v_any_active boolean;
  v_previous_exemption text;
BEGIN
  -- Merging changes which profile a review names, not the review, so archived groups are included.
  v_previous_exemption := COALESCE(current_setting('pawtograder.allow_archived_review_delete', true), '');
  PERFORM set_config('pawtograder.allow_archived_review_delete', 'on', true);

  -- Discover every profiles(id) foreign key once (the catalog does not change
  -- mid-run), rather than re-querying information_schema for each losing row.
  DROP TABLE IF EXISTS tmp_profile_fks;
  CREATE TEMP TABLE tmp_profile_fks (table_schema text, table_name text, column_name text) ON COMMIT DROP;
  INSERT INTO tmp_profile_fks (table_schema, table_name, column_name)
  SELECT tc.table_schema, tc.table_name, kcu.column_name
  FROM information_schema.table_constraints tc
  JOIN information_schema.key_column_usage kcu
    ON kcu.constraint_name = tc.constraint_name
   AND kcu.constraint_schema = tc.constraint_schema
  JOIN information_schema.constraint_column_usage ccu
    ON ccu.constraint_name = tc.constraint_name
   AND ccu.constraint_schema = tc.constraint_schema
  WHERE tc.constraint_type = 'FOREIGN KEY'
    AND ccu.table_schema = 'public'
    AND ccu.table_name = 'profiles'
    AND ccu.column_name = 'id'
    AND NOT (tc.table_schema = 'public' AND tc.table_name = 'user_roles');

  FOR grp IN
    SELECT ur.user_id, ur.class_id
    FROM public.user_roles ur
    WHERE p_class_id IS NULL OR ur.class_id = p_class_id
    GROUP BY ur.user_id, ur.class_id
    HAVING count(*) > 1
  LOOP
    -- Canonical row = the one whose private profile carries the most real data
    -- (submissions), preferring active rows, then the oldest row.
    SELECT ur.id, ur.private_profile_id, ur.public_profile_id
      INTO v_canon_role_id, v_canon_private, v_canon_public
    FROM public.user_roles ur
    WHERE ur.user_id = grp.user_id AND ur.class_id = grp.class_id
    ORDER BY
      (SELECT count(*) FROM public.submissions s WHERE s.profile_id = ur.private_profile_id) DESC,
      COALESCE(ur.disabled, false) ASC,
      ur.id ASC
    LIMIT 1;

    -- Strongest role and whether any duplicate was active: the survivor adopts both.
    SELECT
      (ARRAY_AGG(ur.role ORDER BY
        CASE ur.role WHEN 'instructor' THEN 3 WHEN 'grader' THEN 2 ELSE 1 END DESC))[1],
      bool_or(NOT COALESCE(ur.disabled, false))
      INTO v_best_role, v_any_active
    FROM public.user_roles ur
    WHERE ur.user_id = grp.user_id AND ur.class_id = grp.class_id;

    FOR loser IN
      SELECT ur.id, ur.private_profile_id, ur.public_profile_id
      FROM public.user_roles ur
      WHERE ur.user_id = grp.user_id AND ur.class_id = grp.class_id
        AND ur.id <> v_canon_role_id
    LOOP
      -- Profile ids kept in arrays, which no foreign key covers. Before the comments below: their target
      -- must be a grade target, and an archived group's come from its snapshot.
      UPDATE public.assignment_group_archive_snapshots
      SET former_member_profile_ids = ARRAY(
        SELECT DISTINCT p FROM unnest(array_replace(former_member_profile_ids, loser.private_profile_id, v_canon_private)) p ORDER BY p
      )
      WHERE class_id = grp.class_id AND loser.private_profile_id = ANY (former_member_profile_ids);
      UPDATE public.assignment_group_transitions
      SET affected_profile_ids = ARRAY(
            SELECT DISTINCT p FROM unnest(array_replace(affected_profile_ids, loser.private_profile_id, v_canon_private)) p ORDER BY p
          ),
          snapshot_members = replace(snapshot_members::text, loser.private_profile_id::text, v_canon_private::text)::jsonb
      WHERE class_id = grp.class_id
        AND (loser.private_profile_id = ANY (affected_profile_ids)
             OR strpos(snapshot_members::text, loser.private_profile_id::text) > 0);

      -- The per-student data of an archived group's reviews names profiles too, and nothing recomputes it.
      UPDATE public.submission_reviews sr
      SET individual_scores = public._merge_review_profile_key(
            sr.individual_scores, loser.private_profile_id, v_canon_private, sr.id, 'individual_scores'),
          per_student_grading_totals = public._merge_review_profile_key(
            sr.per_student_grading_totals, loser.private_profile_id, v_canon_private, sr.id, 'per_student_grading_totals'),
          per_student_tweaks = public._merge_review_profile_key(
            sr.per_student_tweaks, loser.private_profile_id, v_canon_private, sr.id, 'per_student_tweaks'),
          per_student_tweak_notes = public._merge_review_profile_key(
            sr.per_student_tweak_notes, loser.private_profile_id, v_canon_private, sr.id, 'per_student_tweak_notes'),
          -- Rubric part id -> the profile id it is assigned to: the profile is the value here, so nothing collides.
          rubric_part_student_assignments = CASE
            WHEN sr.rubric_part_student_assignments IS NULL THEN NULL
            ELSE replace(sr.rubric_part_student_assignments::text, loser.private_profile_id::text, v_canon_private::text)::jsonb
          END
      FROM public.submissions s
      JOIN public.assignment_groups ag ON ag.id = s.assignment_group_id AND ag.archived_at IS NOT NULL
      WHERE sr.submission_id = s.id
        AND sr.class_id = grp.class_id
        AND strpos(concat(sr.individual_scores, sr.per_student_grading_totals, sr.per_student_tweaks,
                          sr.per_student_tweak_notes, sr.rubric_part_student_assignments),
                   loser.private_profile_id::text) > 0;

      -- Repoint every profiles(id) foreign key (except user_roles itself, whose
      -- losing row we are about to delete) from the loser's profiles onto the
      -- canonical profiles. On a unique/FK collision the loser's row is redundant
      -- duplicate data, so we drop it instead.
      FOR fk IN SELECT table_schema, table_name, column_name FROM tmp_profile_fks
      LOOP
        -- private profile references
        BEGIN
          EXECUTE format('UPDATE %I.%I SET %I = $1 WHERE %I = $2',
            fk.table_schema, fk.table_name, fk.column_name, fk.column_name)
          USING v_canon_private, loser.private_profile_id;
        EXCEPTION WHEN unique_violation OR foreign_key_violation THEN
          RAISE NOTICE 'merge_duplicate_class_enrollments: dropping conflicting rows in %.% (%) referencing loser private profile %',
            fk.table_schema, fk.table_name, fk.column_name, loser.private_profile_id;
          EXECUTE format('DELETE FROM %I.%I WHERE %I = $1',
            fk.table_schema, fk.table_name, fk.column_name)
          USING loser.private_profile_id;
        END;

        -- public profile references
        BEGIN
          EXECUTE format('UPDATE %I.%I SET %I = $1 WHERE %I = $2',
            fk.table_schema, fk.table_name, fk.column_name, fk.column_name)
          USING v_canon_public, loser.public_profile_id;
        EXCEPTION WHEN unique_violation OR foreign_key_violation THEN
          RAISE NOTICE 'merge_duplicate_class_enrollments: dropping conflicting rows in %.% (%) referencing loser public profile %',
            fk.table_schema, fk.table_name, fk.column_name, loser.public_profile_id;
          EXECUTE format('DELETE FROM %I.%I WHERE %I = $1',
            fk.table_schema, fk.table_name, fk.column_name)
          USING loser.public_profile_id;
        END;
      END LOOP;

      DELETE FROM public.user_roles WHERE id = loser.id;
      DELETE FROM public.profiles WHERE id IN (loser.private_profile_id, loser.public_profile_id);

      v_merged := v_merged + 1;
    END LOOP;

    -- Survivor adopts the strongest role and stays active if any duplicate was.
    UPDATE public.user_roles
    SET role = v_best_role,
        disabled = CASE WHEN v_any_active THEN false ELSE disabled END
    WHERE id = v_canon_role_id;
  END LOOP;

  PERFORM set_config('pawtograder.allow_archived_review_delete', v_previous_exemption, true);
  RETURN v_merged;
END;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 6. Repositories, submissions, notifications and deletion
-- ---------------------------------------------------------------------------------------------
-- Why a recorded upstream can't be forked from or synced with; NULL when it can. Pass the assignment's own
-- template too: a fork of the handout records that, and the handout has no repositories row.
CREATE OR REPLACE FUNCTION public._fork_upstream_problem(p_upstream text, p_template_repo text DEFAULT NULL)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN lower(p_upstream) = lower(public.repo_source_name(p_template_repo)) THEN NULL
    WHEN EXISTS (SELECT 1 FROM public.repositories r
                 WHERE lower(r.repository) = lower(p_upstream) AND (r.is_github_ready OR r.creation_error IS NULL)) THEN NULL
    WHEN EXISTS (SELECT 1 FROM public.repositories r WHERE lower(r.repository) = lower(p_upstream))
      THEN format('This repository is a fork of %s, which could not be created. Fix that repository on the earlier assignment first, then use Retry.', p_upstream)
    ELSE format('This repository is a fork of %s, which Pawtograder no longer has a record of. Restore that repository, or choose another assignment to fork from, then use Retry.', p_upstream)
  END;
$$;
REVOKE ALL ON FUNCTION public._fork_upstream_problem(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fork_upstream_problem(text, text) TO service_role;

-- Choosing another source assignment, or another way to create repositories, is a decision to fork from
-- something else. Repositories that don't exist yet forget the upstream recorded for them; one that has a
-- commit already has a parent on GitHub, and keeps it. BEFORE, so the triggers that queue repositories after
-- the update see the cleared rows.
CREATE OR REPLACE FUNCTION public.forget_fork_upstreams_on_source_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.repositories r
  SET fork_upstream_repository = NULL
  WHERE r.assignment_id = NEW.id
    AND r.fork_upstream_repository IS NOT NULL
    AND NOT r.is_github_ready AND r.synced_repo_sha IS NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.forget_fork_upstreams_on_source_change() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS forget_fork_upstreams_on_source_change ON public.assignments;
CREATE TRIGGER forget_fork_upstreams_on_source_change
  BEFORE UPDATE OF repo_mode, source_assignment_id ON public.assignments
  FOR EACH ROW
  WHEN (OLD.repo_mode IS DISTINCT FROM NEW.repo_mode OR OLD.source_assignment_id IS DISTINCT FROM NEW.source_assignment_id)
  EXECUTE FUNCTION public.forget_fork_upstreams_on_source_change();

-- Recording a fork's upstream waits for the upstream's group to finish dissolving, and the other way round
-- (dissolve_or_archive_empty_assignment_group locks the group FOR UPDATE). If this write is first, the
-- dissolution then sees the fork and archives the group. If the dissolution is first and deleted the
-- repository, a fork that doesn't exist yet is refused, because its upstream's name can go to another group.
-- A fork with a commit is recorded anyway: it has that parent on GitHub. As in _fork_upstream_problem, a fork
-- of the assignment's own handout has no upstream row.
CREATE OR REPLACE FUNCTION public.lock_fork_upstream_group_on_repository_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_upstream_group_id bigint;
BEGIN
  IF NEW.fork_upstream_repository IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.fork_upstream_repository IS NOT DISTINCT FROM OLD.fork_upstream_repository) THEN
    RETURN NEW;
  END IF;

  SELECT u.assignment_group_id INTO v_upstream_group_id
  FROM public.repositories u
  WHERE lower(u.repository) = lower(NEW.fork_upstream_repository) AND u.id IS DISTINCT FROM NEW.id
  ORDER BY u.assignment_group_id NULLS LAST
  LIMIT 1;
  IF v_upstream_group_id IS NOT NULL THEN
    PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = v_upstream_group_id FOR KEY SHARE;
  END IF;

  -- A new statement, so it sees what a dissolution committed while the lock above was waited for.
  IF NEW.synced_repo_sha IS NULL
     AND EXISTS (SELECT 1 FROM public.assignments a
                 WHERE a.id = NEW.assignment_id AND a.repo_mode = 'fork_from_prior_assignment'
                   AND lower(NEW.fork_upstream_repository) IS DISTINCT FROM lower(public.repo_source_name(a.template_repo)))
     AND NOT EXISTS (SELECT 1 FROM public.repositories u
                     WHERE lower(u.repository) = lower(NEW.fork_upstream_repository) AND u.id IS DISTINCT FROM NEW.id)
  THEN
    RAISE EXCEPTION 'Upstream repository % no longer exists', NEW.fork_upstream_repository
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_fork_upstream_group_on_repository_write() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS lock_fork_upstream_group_on_repository_write ON public.repositories;
CREATE TRIGGER lock_fork_upstream_group_on_repository_write
  BEFORE INSERT OR UPDATE OF fork_upstream_repository ON public.repositories
  FOR EACH ROW EXECUTE FUNCTION public.lock_fork_upstream_group_on_repository_write();

-- Marks a created repository ready, unless its group was archived or the row is gone. Returns whether it did.
-- FOR KEY SHARE waits for an archiving in progress, and an archiving that comes second waits for this and then
-- queues the removal of every collaborator. The group is locked before the repository, as when a group ends.
CREATE OR REPLACE FUNCTION public.mark_repository_github_ready(p_repo_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group_id bigint;
  v_archived_at timestamptz;
BEGIN
  SELECT r.assignment_group_id INTO v_group_id FROM public.repositories r WHERE r.id = p_repo_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_group_id IS NOT NULL THEN
    SELECT ag.archived_at INTO v_archived_at FROM public.assignment_groups ag WHERE ag.id = v_group_id FOR KEY SHARE;
    IF NOT FOUND OR v_archived_at IS NOT NULL THEN
      RETURN false;
    END IF;
  END IF;
  -- Without a commit the creation did not finish, and is_github_ready = false is what gets it finished.
  UPDATE public.repositories r
  SET is_github_ready = true, creation_error = NULL
  WHERE r.id = p_repo_id AND r.synced_repo_sha IS NOT NULL
    AND r.assignment_group_id IS NOT DISTINCT FROM v_group_id;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.mark_repository_github_ready(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_repository_github_ready(bigint) TO service_role;

-- enqueue_github_create_repo: from 20261224150000_assignment_repo_source_guards.sql. Records the
-- repository a fork is made from. For a fork of an earlier assignment's repository, one already recorded
-- replaces whatever the caller resolved, and the row is parked when it can't be used.
CREATE OR REPLACE FUNCTION public.enqueue_github_create_repo(p_class_id bigint, p_org text, p_repo_name text, p_template_repo text, p_course_slug text, p_github_usernames text[], p_is_template_repo boolean DEFAULT false, p_debug_id text DEFAULT NULL::text, p_assignment_id bigint DEFAULT NULL::bigint, p_profile_id uuid DEFAULT NULL::uuid, p_assignment_group_id bigint DEFAULT NULL::bigint, p_latest_template_sha text DEFAULT NULL::text, p_creation_method text DEFAULT 'template'::text, p_source_repo text DEFAULT NULL::text, p_branch_protection jsonb DEFAULT NULL::jsonb, p_student_team_permission text DEFAULT NULL::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  log_id bigint; message_id bigint; repo_id bigint; full_repo_name text; v_repo_name text;
  v_existing_name text; v_args jsonb;
  -- A blank name is no name. github-async-worker forks or generates from sourceRepo, else templateRepo.
  v_template_repo text := public.repo_source_name(p_template_repo);
  v_source_repo text := public.repo_source_name(p_source_repo);
  v_repo_mode public.assignment_repo_mode; v_handout text; v_recorded_upstream text; v_upstream_problem text;
begin
  -- Take the same parent lock as repository insertion before checking the chosen host.
  perform 1 from public.assignments where id = p_assignment_id for share;
  if exists (select 1 from public.assignments where id = p_assignment_id and git_provider <> 'github')
     -- With an assignment, its provider is authoritative: a Forgejo repo with the same name is a different repo.
     or (p_assignment_id is null and exists (select 1 from public.repositories where class_id = p_class_id
                  and repository = p_org || '/' || p_repo_name and git_provider <> 'github')) then
    return null;
  end if;
  -- #1282: a create_repo job with nothing to create from fails on every retry and is dead-lettered. Refuse it
  -- before writing the repositories row, which would otherwise stay stuck. NULL, not an exception: callers
  -- include triggers on group changes, and the group must still be saved.
  if v_template_repo is null and v_source_repo is null then
    raise warning 'Not queueing repository %/% (assignment %): there is no handout or source repository to create it from',
      p_org, p_repo_name, p_assignment_id;
    return null;
  end if;
  select repo_mode, template_repo into v_repo_mode, v_handout from public.assignments where id = p_assignment_id;
  if v_repo_mode in ('none', 'no_submission') then
    raise warning 'Not queueing repository %/%: assignment % does not create repositories', p_org, p_repo_name, p_assignment_id;
    return null;
  end if;
  v_repo_name := p_repo_name;
  full_repo_name := p_org || '/' || v_repo_name;
  if p_assignment_id is not null then
    select id, repository into repo_id, v_existing_name from public.repositories where assignment_id = p_assignment_id and (
        (p_profile_id is not null and profile_id = p_profile_id) or
        (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id) )
    order by (repository = p_org || '/' || p_repo_name) desc, id limit 1;
    if repo_id is null then
      insert into public.repositories( profile_id, assignment_group_id, assignment_id, repository,
        class_id, synced_handout_sha, is_github_ready ) values ( p_profile_id, p_assignment_group_id, p_assignment_id, full_repo_name,
        p_class_id, p_latest_template_sha, false ) on conflict do nothing returning id into repo_id;
      if repo_id is null then
        select id, repository into repo_id, v_existing_name from public.repositories where repository = full_repo_name
          and assignment_id = p_assignment_id and ( (p_profile_id is not null and profile_id = p_profile_id) or
            (p_assignment_group_id is not null and assignment_group_id = p_assignment_group_id) );
        if repo_id is null then raise exception 'Repository name % is already used by a different assignment, student or group', full_repo_name; end if;
        v_repo_name := substring(v_existing_name from position('/' in v_existing_name) + 1);
      end if;
    else
      v_repo_name := substring(v_existing_name from position('/' in v_existing_name) + 1);
    end if;
  end if;
  if repo_id is not null then
    if v_repo_mode = 'fork_from_prior_assignment' and p_creation_method = 'fork' then
      select fork_upstream_repository into v_recorded_upstream from public.repositories where id = repo_id;
      if v_recorded_upstream is not null then
        -- The assignment's handout, not p_template_repo: callers pass the source they resolved there.
        v_upstream_problem := public._fork_upstream_problem(v_recorded_upstream, v_handout);
        if v_upstream_problem is not null then
          -- A fork that already exists is not broken by this; only its next creation attempt is refused.
          update public.repositories set creation_error = v_upstream_problem, last_creation_attempt_at = now()
           where id = repo_id and not is_github_ready;
          raise warning 'Not queueing repository %: %', full_repo_name, v_upstream_problem;
          return null;
        end if;
        v_source_repo := v_recorded_upstream;
      end if;
    end if;
    update public.repositories
       set last_creation_attempt_at = now(),
           -- For a fork of the handout, the handout of the latest attempt until the fork exists. After that
           -- GitHub's parent does not change. A fork of an earlier assignment keeps the first one (above).
           fork_upstream_repository = case when p_creation_method = 'fork' and not is_github_ready
             then coalesce(v_source_repo, v_template_repo) else fork_upstream_repository end
     where id = repo_id;
  end if;
  insert into public.api_gateway_calls(method, status_code, class_id, debug_id) values ('create_repo', 0, p_class_id, p_debug_id)
  returning id into log_id;
  v_args := jsonb_build_object( 'org', p_org, 'repoName', v_repo_name,
    'templateRepo', v_template_repo, 'isTemplateRepo', p_is_template_repo,
    'courseSlug', p_course_slug, 'githubUsernames', p_github_usernames );
  if p_creation_method is not null and p_creation_method <> 'template' then v_args := v_args || jsonb_build_object('creationMethod', p_creation_method); end if;
  if v_source_repo is not null then v_args := v_args || jsonb_build_object('sourceRepo', v_source_repo); end if;
  if p_branch_protection is not null then v_args := v_args || jsonb_build_object('branchProtection', p_branch_protection); end if;
  if p_student_team_permission is not null then v_args := v_args || jsonb_build_object('studentTeamPermission', p_student_team_permission); end if;
  select pgmq_public.send('async_calls', jsonb_build_object( 'method', 'create_repo', 'class_id', p_class_id,
      'debug_id', p_debug_id, 'log_id', log_id, 'repo_id', repo_id, 'args', v_args )) into message_id;
  return message_id;
end;
$function$;

-- enqueue_create_repo_for_repository: from 20261224150000_assignment_repo_source_guards.sql.
-- Uses the recorded upstream, and parks the repository when that can't be used. Only a repository with none
-- recorded is matched by the student or by the name of an active group. Does nothing for an archived group.
CREATE OR REPLACE FUNCTION public.enqueue_create_repo_for_repository(p_repository_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  r record; v_creation_method text; v_source_repo text; v_usernames text[]; v_repo_name text; v_msg_id bigint; v_upstream_problem text;
begin
  select rp.git_provider, rp.id, rp.class_id, rp.assignment_id, rp.profile_id, rp.assignment_group_id, rp.repository, rp.fork_upstream_repository,
         a.repo_mode, a.template_repo, a.source_assignment_id, a.latest_template_sha, a.slug as assignment_slug,
         c.slug as course_slug, c.github_org, jsonb_build_object( 'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0) ) as branch_protection into r from public.repositories rp
    join public.assignments a on a.id = rp.assignment_id join public.classes c on c.id = rp.class_id where rp.id = p_repository_id;
  if not found then raise exception 'Repository % not found', p_repository_id; end if;
  if r.git_provider <> 'github' then return null; end if;
  if exists (select 1 from public.assignment_groups ag where ag.id = r.assignment_group_id and ag.archived_at is not null) then
    raise notice 'Repository % belongs to an archived group; nothing to enqueue', p_repository_id;
    return null;
  end if;
  if r.repo_mode in ('none', 'no_submission') then
    raise notice 'Repository % assignment repo_mode=%; nothing to enqueue', p_repository_id, r.repo_mode;
    return null;
  end if;
  -- #1282: park the row with the reason instead of queueing a job that cannot succeed. Setting the handout later
  -- queues it again (check_assignment_for_repo_creation), and so does Retry. A fork is missing its source
  -- assignment, not a handout; the assignments_source_assignment_iff_fork constraint keeps that from happening today.
  if not public.assignment_has_repo_source(r.repo_mode, r.template_repo, r.source_assignment_id) then
    update public.repositories set creation_error = case when r.repo_mode = 'fork_from_prior_assignment' then
             'This assignment forks student repositories from an earlier assignment, but no earlier assignment is chosen, so there is nothing to create this repository from. Choose the assignment to fork from, or switch the assignment to a configuration without repositories.'
           else
             'This assignment has no handout repository, so there is nothing to create this repository from. Set the handout repository on the assignment, or switch the assignment to a configuration without repositories.'
           end,
           last_creation_attempt_at = now(), updated_at = now() where id = p_repository_id;
    raise warning 'Repository % has no % to be created from; parked', p_repository_id,
      case when r.repo_mode = 'fork_from_prior_assignment' then 'source assignment' else 'handout' end;
    return null;
  end if;
  if r.repo_mode = 'fork_from_prior_assignment' and r.fork_upstream_repository is not null then
    v_upstream_problem := public._fork_upstream_problem(r.fork_upstream_repository, r.template_repo);
    if v_upstream_problem is not null then
      update public.repositories set creation_error = v_upstream_problem, last_creation_attempt_at = now(), updated_at = now()
       where id = p_repository_id;
      raise warning 'Repository % parked: %', p_repository_id, v_upstream_problem;
      return null;
    end if;
    v_source_repo := r.fork_upstream_repository;
  end if;
  v_creation_method := case when r.repo_mode = 'template_only_staff' then 'template' else 'fork' end;
  -- Keep everything after the first slash. Legacy stored repo names may contain more slashes.
  -- See section 5 of 20260816120000_bound_repo_creation_retries.sql.
  v_repo_name := substring(r.repository from position('/' in r.repository) + 1);
  if r.assignment_group_id is not null then
    select array_remove(array_agg(u.github_username), null) into v_usernames from public.assignment_groups_members agm
      join public.user_roles ur on ur.private_profile_id = agm.profile_id and ur.disabled = false
      join public.users u on u.user_id = ur.user_id where agm.assignment_group_id = r.assignment_group_id;
    if r.repo_mode = 'fork_from_prior_assignment' and v_source_repo is null then
      select pr.repository into v_source_repo from public.repositories pr join public.assignment_groups ag on ag.id = pr.assignment_group_id
        join public.assignment_groups cur on cur.id = r.assignment_group_id where pr.assignment_id = r.source_assignment_id
         and ag.name = cur.name and ag.archived_at is null and (pr.is_github_ready or pr.creation_error is null) limit 1;
    elsif r.repo_mode <> 'fork_from_prior_assignment' then
      v_source_repo := r.template_repo;
    end if;
  else
    select array[u.github_username] into v_usernames from public.user_roles ur join public.users u on u.user_id = ur.user_id
     where ur.private_profile_id = r.profile_id and ur.disabled = false and u.github_username is not null limit 1;
    if r.repo_mode = 'fork_from_prior_assignment' and v_source_repo is null then
      select pr.repository into v_source_repo from public.repositories pr where pr.assignment_id = r.source_assignment_id
         and pr.profile_id = r.profile_id and (pr.is_github_ready or pr.creation_error is null) limit 1;
    elsif r.repo_mode <> 'fork_from_prior_assignment' then
      v_source_repo := r.template_repo;
    end if;
  end if;
  if v_usernames is null then v_usernames := array[]::text[]; end if;
  if r.repo_mode = 'fork_from_prior_assignment' and v_source_repo is null then
    update public.repositories set creation_error = format(
             'No repository found on the source assignment (id %s) to fork from. Create the source repositories first, then use Retry.',
             r.source_assignment_id), last_creation_attempt_at = now(), updated_at = now() where id = p_repository_id;
    raise warning 'No source repository resolved for repository % (fork_from_prior_assignment); parked for instructor retry', p_repository_id;
    return null;
  end if;
  select public.enqueue_github_create_repo( r.class_id, r.github_org, v_repo_name,
    coalesce(r.template_repo, v_source_repo), r.course_slug, v_usernames, false, -- p_is_template_repo
    'reconcile-repo-' || p_repository_id || '-' || extract(epoch from now())::bigint, -- p_debug_id
    r.assignment_id, r.profile_id, r.assignment_group_id, r.latest_template_sha, v_creation_method, v_source_repo, r.branch_protection,
    null -- p_student_team_permission
  ) into v_msg_id;
  update public.repositories set updated_at = now(), creation_attempts = creation_attempts + 1, last_creation_attempt_at = now()
   where id = p_repository_id;
  return v_msg_id;
end;
$function$;

-- retry_repository_creation: from 20261225100000_review_followups.sql. Refuses an archived
-- group's repository and preserves the queued-create guard so Retry doesn't queue a second job.
CREATE OR REPLACE FUNCTION public.retry_repository_creation(p_repository_id bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_class_id bigint;
  v_assignment_id bigint;
  v_git_provider text;
  v_group_id bigint;
  v_msg_id bigint;
begin
  select class_id, assignment_id, git_provider, assignment_group_id into v_class_id, v_assignment_id, v_git_provider, v_group_id
    from public.repositories where id = p_repository_id;
  if not found then
    raise exception 'Repository % not found', p_repository_id;
  end if;
  -- #1010: manage_student_repositories in the repository's own class (loaded above, not passed in).
  if v_class_id not in (select public.user_class_ids_with_capability('manage_student_repositories')) then
    raise exception 'Not authorized to retry repository creation for this class'
      using errcode = 'insufficient_privilege';
  end if;

  -- #1282: lock the assignment before the repository. A save that releases the assignment or sets its handout holds
  -- the assignment while requeue_uncreated_repositories() updates its repositories, so the other order deadlocks.
  -- Waiting here also means the source check below sees the handout that save set.
  perform 1 from public.assignments where id = v_assignment_id for share;

  -- Refused before the error is cleared. Its students are gone from the group, so there is nobody to create the
  -- repository for. The lock makes this wait for an archiving that is under way.
  perform 1 from public.assignment_groups ag where ag.id = v_group_id for key share;
  if exists (select 1 from public.assignment_groups ag where ag.id = v_group_id and ag.archived_at is not null) then
    raise exception 'This repository belongs to an archived group, so it can''t be created again'
      using errcode = 'check_violation';
  end if;

  update public.repositories
     set creation_error = null
   where id = p_repository_id;

  if v_git_provider = 'forgejo' then
    -- forgejo-reconciler retries every not-ready Forgejo repo on each pass; the kick starts one now
    -- rather than at the next hourly run. Nothing is queued here, so there is no message id.
    perform public.kick_forgejo_reconciler();
    return null;
  end if;

  -- A create job for this row is still queued: the release or the new handout queued it while this waited for the
  -- assignment, or an earlier Retry did. Clearing the error is enough. A second job could reach GitHub while the
  -- first one's repository is still empty, and createRepo then deletes it and generates it again.
  if p_repository_id::text = any (public.repo_ids_with_queued_create()) then
    return null;
  end if;

  v_msg_id := public.enqueue_create_repo_for_repository(p_repository_id);

  if v_msg_id is null then
    -- Nothing was queued, so clearing the error above would strand the row: it would sit
    -- at is_github_ready = false with no error, which the UI reads as "creation pending"
    -- and which hides the Retry button, while the reconciler skips it too. That is the
    -- same dead end this migration keeps closing, reached through the Retry button.
    --
    -- enqueue_create_repo_for_repository returns null in two cases. For repo_mode 'none'
    -- and 'no_submission' it queues nothing because those assignments never get a
    -- repository -- most likely a leftover row from before the mode was changed, which an
    -- instructor should be told about rather than left to click Retry forever. For an
    -- unresolvable fork source it has already written its own, more specific error, so
    -- coalesce keeps that rather than overwriting it with this generic one.
    update public.repositories
       set creation_error = coalesce(
             creation_error,
             'This assignment no longer creates GitHub repositories, so this leftover repository row cannot be created. It can be removed.')
     where id = p_repository_id;
    return null;
  end if;

  -- Zero the counter AFTER the enqueue, not before: enqueue_create_repo_for_repository
  -- increments it, so resetting first would leave the instructor with seven automatic
  -- retries rather than the full budget. A deliberate manual retry states that the
  -- underlying problem is fixed, so it does not spend an automatic attempt. The
  -- updated_at bump from the enqueue survives (this write refreshes it again), so the
  -- reconciler's stale window still keeps a second job from racing this one.
  update public.repositories
     set creation_attempts = 0
   where id = p_repository_id;

  return v_msg_id;
end;
$function$;

-- create_all_repos_for_assignment_internal: from
-- 20261224170000_groups_only_no_individual_repos.sql. Names group repositories from repo_slug, skips
-- archived groups, and keeps the upstream recorded for an existing fork.
CREATE OR REPLACE FUNCTION public.create_all_repos_for_assignment_internal(course_id bigint, assignment_id bigint, p_force boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_course_id bigint := course_id;
  v_assignment_id bigint := assignment_id;
  v_slug text;
  v_org text;
  v_template_repo text;
  v_assignment_slug text;
  v_latest_template_sha text;
  v_repo_mode public.assignment_repo_mode;
  v_group_config public.assignment_group_mode;
  v_source_assignment_id bigint;
  v_branch_protection jsonb;
  v_creation_method text;
  v_default_source text;
  r_user_id uuid;
  r_username text;
  r_profile_id uuid;
  r_group_id bigint;
  r_group_name text;
  r_group_slug text;
  r_members text[];
  r_source_repo text;
begin
  if v_course_id is null or v_assignment_id is null then
    raise warning 'create_all_repos_for_assignment_internal called with NULL parameters, skipping';
    return;
  end if;

  select c.slug, c.github_org, a.template_repo, a.slug, a.latest_template_sha,
         a.repo_mode, a.group_config, a.source_assignment_id,
         jsonb_build_object(
           'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
         )
    into v_slug, v_org, v_template_repo, v_assignment_slug, v_latest_template_sha,
         v_repo_mode, v_group_config, v_source_assignment_id, v_branch_protection
    from public.assignments a
    join public.classes c on c.id = a.class_id
   where a.id = v_assignment_id and a.class_id = v_course_id;

  if v_slug is null or v_org is null then
    raise exception 'Invalid class/assignment (class_id %, assignment_id %)', course_id, assignment_id;
  end if;

  if v_repo_mode = 'no_submission' then
    -- No git repos for this mode; instead make sure every student/group has an
    -- empty 'manual' submission so graders see a row for everyone.
    perform public.create_all_manual_submissions_for_assignment(v_course_id, v_assignment_id);
    return;
  end if;

  if v_repo_mode = 'none' then
    raise notice 'Assignment % has repo_mode=none; nothing to enqueue', v_assignment_id;
    return;
  end if;

  -- #1282: skip, don't raise. This runs inside the membership triggers and the every-minute release check, where
  -- an exception would undo the group change or stop the other assignments being released.
  -- check_assignment_for_repo_creation runs it again when the handout is set.
  if not public.assignment_has_repo_source(v_repo_mode, v_template_repo, v_source_assignment_id) then
    raise warning 'Assignment % has repo_mode=% but no handout or source assignment; no repositories created', v_assignment_id, v_repo_mode;
    return;
  end if;

  v_creation_method := case
    when v_repo_mode = 'template_only_staff' then 'template'
    else 'fork'
  end;
  v_default_source := v_template_repo;

  -- Enqueue individual repos for students not in groups. Not on a groups-only assignment (#1195): there a student
  -- submits from their group's repository, so a personal one is never graded. The group loop below is not gated; an
  -- assignment switched away from groups after its groups were formed still gives those groups their repositories.
  if v_group_config is distinct from 'groups' then
    for r_user_id, r_username, r_profile_id in
      select ur.user_id, u.github_username, ur.private_profile_id
      from public.user_roles ur
      join public.users u on u.user_id = ur.user_id
      where ur.class_id = v_course_id
        and ur.role = 'student'
        and ur.disabled = false
        and u.github_username is not null
        and not exists (
          select 1 from public.assignment_groups_members agm
          join public.assignment_groups ag on ag.id = agm.assignment_group_id
          where ag.assignment_id = v_assignment_id and agm.profile_id = ur.private_profile_id
        )
        and (
          p_force
          -- Identity, not name: this is the key enqueue_github_create_repo dedupes on.
          or not exists (
            select 1 from public.repositories r
            where r.assignment_id = v_assignment_id
              and r.profile_id = ur.private_profile_id
          )
        )
    loop
      if v_repo_mode = 'fork_from_prior_assignment' then
        -- p_force also passes over repositories that have a row. The upstream recorded there is the source;
        -- enqueue_github_create_repo parks the row when that upstream can't be used.
        select r.fork_upstream_repository into r_source_repo
          from public.repositories r
         where r.assignment_id = v_assignment_id and r.profile_id = r_profile_id
           and r.fork_upstream_repository is not null
         order by r.id
         limit 1;
        if r_source_repo is null then
          select r.repository into r_source_repo
            from public.repositories r
           where r.assignment_id = v_source_assignment_id
             and r.profile_id = r_profile_id
             and (r.is_github_ready or r.creation_error is null)
           limit 1;
        end if;
        if r_source_repo is null then
          raise warning 'No source repository for profile % on assignment %; skipping', r_profile_id, v_source_assignment_id;
          continue;
        end if;
      else
        r_source_repo := v_default_source;
      end if;

      perform public.enqueue_github_create_repo(
        v_course_id,
        v_org,
        v_slug || '-' || v_assignment_slug || '-' || r_username,
        coalesce(v_template_repo, r_source_repo),
        v_slug,
        array[r_username],
        false,
        null,
        v_assignment_id,
        r_profile_id,
        null,
        v_latest_template_sha,
        v_creation_method,
        r_source_repo,
        v_branch_protection,
        null
      );
    end loop;
  end if;

  -- Enqueue group repos.
  for r_group_id, r_group_name, r_group_slug, r_members in
    select distinct on (ag.id)
           ag.id as group_id,
           ag.name as group_name,
           ag.repo_slug as group_slug,
           array_remove(array_agg(u.github_username), null) as members
    from public.assignment_groups ag
    left join public.assignment_groups_members agm on agm.assignment_group_id = ag.id
    left join public.user_roles ur on ur.private_profile_id = agm.profile_id and ur.disabled = false
    left join public.users u on u.user_id = ur.user_id
    where ag.assignment_id = v_assignment_id
      and ag.archived_at is null
      and (
        p_force
        -- Identity, not name. A renamed group used to miss here forever.
        or not exists (
          select 1 from public.repositories r
          where r.assignment_id = v_assignment_id
            and r.assignment_group_id = ag.id
        )
      )
    group by ag.id, ag.name, ag.repo_slug
    having array_length(array_remove(array_agg(u.github_username), null), 1) > 0
  loop
    if v_repo_mode = 'fork_from_prior_assignment' then
      -- As above: the recorded upstream, and the group with this name only when none is recorded.
      select r.fork_upstream_repository into r_source_repo
        from public.repositories r
       where r.assignment_id = v_assignment_id and r.assignment_group_id = r_group_id
         and r.fork_upstream_repository is not null
       order by r.id
       limit 1;
      if r_source_repo is null then
        select r.repository into r_source_repo
          from public.repositories r
          join public.assignment_groups ag on ag.id = r.assignment_group_id
         where r.assignment_id = v_source_assignment_id
           and ag.name = r_group_name
           and ag.archived_at is null
           and (r.is_github_ready or r.creation_error is null)
         limit 1;
      end if;
      if r_source_repo is null then
        raise warning 'No source repository for group % on assignment %; skipping', r_group_name, v_source_assignment_id;
        continue;
      end if;
    else
      r_source_repo := v_default_source;
    end if;

    -- One group that cannot get its repository must not take down the assignment-wide pass. This runs
    -- inside the FOR EACH ROW trigger on assignment_groups_members, so an exception here
    -- aborts whatever transaction touched membership -- a student's group join, say.
    -- repo_slug is unique in the assignment, so what is left is another assignment's repository with the
    -- same full name.
    begin
      perform public.enqueue_github_create_repo(
        v_course_id,
        v_org,
        v_slug || '-' || v_assignment_slug || '-group-' || r_group_slug,
        coalesce(v_template_repo, r_source_repo),
        v_slug,
        r_members,
        false,
        null,
        v_assignment_id,
        null,
        r_group_id,
        v_latest_template_sha,
        v_creation_method,
        r_source_repo,
        v_branch_protection,
        null
      );
    exception
      -- Narrow on purpose. raise_exception covers the same-name-different-identity guard in
      -- enqueue_github_create_repo, and unique_violation the constraint behind it. check_violation is an
      -- upstream whose group dissolved since it was looked up above (lock_fork_upstream_group_on_repository_write).
      -- Everything else (a pgmq send failure, a deadlock, a permission error) propagates
      -- as before: those are not a property of this group's name, they affect every
      -- group in the pass, and swallowing them would report a success that never
      -- happened.
      when raise_exception or unique_violation or check_violation then
        raise warning 'Could not enqueue a repo for group "%" (id %) on assignment %: %',
          r_group_name, r_group_id, v_assignment_id, sqlerrm;
    end;
  end loop;
end;
$function$;

-- forgejo_group_repos_needed: from 20261118140200_forgejo_group_repos.sql. Names repositories from
-- repo_slug and skips archived groups.
CREATE OR REPLACE FUNCTION public.forgejo_group_repos_needed(p_instance_url text, p_limit integer)
 RETURNS TABLE(assignment_id bigint, class_id bigint, assignment_group_id bigint, owner text, name text, template_repo text, logins text[], all_members_have_logins boolean)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Lowercase with the class slug first, for the reasons in forgejo_repos_needed below.
  SELECT a.id, a.class_id, g.id,
         lower(coalesce(nullif(c.forgejo_org, ''), c.slug)),
         lower(c.slug || '-' || a.slug || '-group-' || g.repo_slug),
         a.template_repo,
         coalesce(array_agg(ga.login ORDER BY ga.login) FILTER (WHERE ga.login IS NOT NULL), '{}'),
         bool_and(ga.login IS NOT NULL)
  FROM public.assignments a
  JOIN public.classes c ON c.id = a.class_id
  JOIN public.assignment_groups g ON g.assignment_id = a.id AND g.archived_at IS NULL
  JOIN public.assignment_groups_members m ON m.assignment_group_id = g.id
  JOIN public.user_roles ur ON ur.class_id = a.class_id AND ur.private_profile_id = m.profile_id AND NOT ur.disabled
  LEFT JOIN public.git_accounts ga ON ga.user_id = ur.user_id AND ga.provider = 'forgejo'
    AND ga.instance_url = p_instance_url AND ga.login IS NOT NULL
  WHERE a.git_provider = 'forgejo'
    AND a.repo_mode = 'template_only_staff'
    AND a.group_config IN ('groups', 'both')
    AND coalesce(a.template_repo, '') <> ''
    AND a.release_date <= now()
    AND public.cloud_workspaces_enabled(c.features)
    AND NOT EXISTS (
      SELECT 1 FROM public.repositories r
      WHERE r.assignment_id = a.id AND r.assignment_group_id = g.id AND r.is_github_ready
    )
  GROUP BY a.id, a.class_id, g.id, c.forgejo_org, c.slug, a.slug, g.repo_slug, a.template_repo
  -- Random, not by id: a row that keeps failing stays listed, and a fixed order would let 50 of them
  -- fill every pass. Each pass samples the backlog, so everything is reached eventually.
  ORDER BY random()
  LIMIT p_limit;
$function$;

-- save_forgejo_group_repo: from 20261118140200_forgejo_group_repos.sql. Refuses an archived group,
-- which may have been archived after the reconciler listed it.
CREATE OR REPLACE FUNCTION public.save_forgejo_group_repo(p_assignment_group_id bigint, p_repository text, p_instance_url text, p_granted text[])
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_group public.assignment_groups%ROWTYPE;
  v_ready boolean;
BEGIN
  SELECT * INTO v_group FROM public.assignment_groups WHERE id = p_assignment_group_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'assignment group % not found', p_assignment_group_id;
  END IF;
  IF v_group.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'assignment group % is archived', p_assignment_group_id;
  END IF;
  SELECT coalesce(bool_and(ga.login IS NOT NULL AND ga.login = ANY (p_granted)), false) INTO v_ready
  FROM public.assignment_groups_members m
  JOIN public.user_roles ur ON ur.class_id = v_group.class_id AND ur.private_profile_id = m.profile_id
    AND NOT ur.disabled
  LEFT JOIN public.git_accounts ga ON ga.user_id = ur.user_id AND ga.provider = 'forgejo'
    AND ga.instance_url = p_instance_url AND ga.login IS NOT NULL
  WHERE m.assignment_group_id = p_assignment_group_id;
  -- No grants is the pass claiming the name before any Forgejo call: it inserts the row if it's missing
  -- and leaves an existing row's readiness alone, which an overlapping pass may have just set.
  UPDATE public.repositories r
  SET is_github_ready = CASE WHEN cardinality(p_granted) = 0 THEN r.is_github_ready ELSE v_ready END
  WHERE git_provider = 'forgejo' AND repository = p_repository AND assignment_group_id = p_assignment_group_id;
  IF NOT FOUND THEN
    INSERT INTO public.repositories
      (assignment_id, class_id, profile_id, assignment_group_id, repository, git_provider, is_github_ready)
    VALUES (v_group.assignment_id, v_group.class_id, NULL, p_assignment_group_id, p_repository, 'forgejo', v_ready);
  END IF;
  RETURN v_ready;
END;
$function$;

-- queue_repository_syncs: from 20261222130000_handout_sync_queue_and_routing.sql. Uses the
-- recorded upstream, reporting an error when it can't be used, and skips archived groups, which are counted in skipped_count.
CREATE OR REPLACE FUNCTION public.queue_repository_syncs(p_repository_ids bigint[], p_force boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
    v_class_id bigint;
    v_repo_record record;
    v_queued_count integer := 0;
    v_skipped_count integer := 0;
    v_skipped_in_flight_count integer := 0;
    v_skipped_forgejo_count integer := 0;
    v_error_count integer := 0;
    v_errors jsonb[] := '{}';
    v_sync_strategy text;
    v_upstream_repo_full_name text;
    v_upstream_problem text;
    v_sync_already_queued boolean;
    v_claimed_id bigint;
    v_engine_setting jsonb;
    v_route_git boolean := false;
    v_send_shadow boolean := false;
    v_message jsonb;
begin
    if auth.uid() is null then
        raise exception 'Not authenticated';
    end if;

    select r.class_id into v_class_id
    from public.repositories r
    where r.id = any(p_repository_ids)
    limit 1;

    if v_class_id is null then
        raise exception 'No repositories found with provided IDs';
    end if;

    if (select count(distinct r.class_id)
        from public.repositories r
        where r.id = any(p_repository_ids)) > 1 then
        raise exception 'All repositories must belong to the same class';
    end if;

    -- Admins of any course, or holders of manage_assignments in this class (#1010): Edit Assignment
    -- queues these syncs through assignment-sync-autograder-workflow with the editor's own JWT.
    -- Carried over unchanged from 20261106140000_assignments_save_by_capability.sql.
    if not (
        exists (select 1 from public.user_privileges up where up.user_id = auth.uid() and up.role = 'admin')
        or v_class_id in (select public.user_class_ids_with_capability('manage_assignments'))
    ) then
        raise exception 'manage_assignments is required to queue repository syncs for class %', v_class_id;
    end if;

    -- The routing switch (section 3 of 20261222130000). Strict comparisons on purpose: a missing
    -- row, a non-object value or a mistyped field all leave both flags false, which is the REST
    -- path this function took before the switch existed. `->` on a jsonb scalar or array yields
    -- NULL rather than raising, so no shape of the value can make this statement fail.
    --
    -- FOR SHARE lets concurrent queue_repository_syncs() calls run in parallel without blocking
    -- each other, while making an operator's UPDATE to `handout_sync_engine` (FOR NO KEY UPDATE)
    -- wait until every in-flight enqueue transaction that read the outgoing engine has committed
    -- or rolled back. Once the UPDATE commits, no uncommitted transaction can still materialize
    -- messages on the outgoing queue, so the subsequent zero-depth drain check is exact.
    select s.value into v_engine_setting
    from public.system_settings s
    where s.key = 'handout_sync_engine'
    for share;

    v_route_git := coalesce(v_engine_setting -> 'engine' = '"git"'::jsonb, false);
    v_send_shadow := coalesce(v_engine_setting -> 'engine' = '"rest"'::jsonb, false)
        and coalesce(v_engine_setting -> 'shadow' = 'true'::jsonb, false);

    -- Carried over from 20261123120000_queue_repository_syncs_skip_forgejo.sql. The git worker,
    -- like the edge path, authenticates with GitHub App installation tokens (spec §8), so a Forgejo
    -- repository is skipped whichever queue the switch names.
    -- Counted before the template and readiness filters below, so every Forgejo repository asked
    -- for is reported, not only the ones that would otherwise have been queued.
    select count(*) into v_skipped_forgejo_count
    from public.repositories r
    where r.id = any(p_repository_ids)
      and r.git_provider = 'forgejo';

    -- An archived group's repository stays as it was.
    select count(*) into v_skipped_count
    from public.repositories r
    join public.assignment_groups ag on ag.id = r.assignment_group_id
    where r.id = any(p_repository_ids)
      and r.git_provider <> 'forgejo'
      and ag.archived_at is not null;

    for v_repo_record in
        select
            r.id,
            r.repository,
            r.profile_id,
            r.assignment_group_id,
            r.synced_handout_sha,
            r.synced_repo_sha,
            r.desired_handout_sha,
            r.sync_blocked_at,
            r.sync_data,
            r.fork_upstream_repository,
            r.class_id,
            a.id as assignment_id,
            a.template_repo,
            a.latest_template_sha,
            a.title as assignment_title,
            a.repo_mode,
            a.source_assignment_id
        from public.repositories r
        join public.assignments a on r.assignment_id = a.id
        where r.id = any(p_repository_ids)
          and a.template_repo is not null
          and a.template_repo <> ''
          and a.latest_template_sha is not null
          and r.is_github_ready = true
          and r.git_provider <> 'forgejo'
          and not exists (
              select 1 from public.assignment_groups ag
              where ag.id = r.assignment_group_id and ag.archived_at is not null
          )
        -- Lock each repository as it is read, so a concurrent call sees this one's claim
        -- instead of the state it started from. `of r` locks the repository alone: the
        -- assignment is read for its template and must not be locked by a sync press, or one
        -- instructor queueing a sync would block another editing the assignment. `order by
        -- r.id` fixes the order two overlapping bulk presses take the locks in, which is what
        -- keeps them waiting for each other instead of deadlocking.
        order by r.id
        for update of r
    loop
        begin
            -- Resolve sync strategy + upstream from repo_mode.
            v_upstream_repo_full_name := null;
            if v_repo_record.repo_mode = 'template_with_student_forks' then
                v_sync_strategy := 'fork_merge_upstream';
                v_upstream_repo_full_name := v_repo_record.template_repo;
            elsif v_repo_record.repo_mode = 'fork_from_prior_assignment' then
                v_sync_strategy := 'fork_merge_upstream';
                -- The repository it was forked from, when recorded. Otherwise match the student's or
                -- group's prior-assignment repo. Group repos are matched via assignment_group_id directly (group rows live on
                -- both assignments under different group ids but with the same name —
                -- we resolve by name here to mirror the create-time mapping).
                v_upstream_repo_full_name := v_repo_record.fork_upstream_repository;
                if v_upstream_repo_full_name is not null then
                    -- Reported in this repository's entry in errors (the handler below). Matching by name
                    -- instead could merge another group's work into this fork.
                    v_upstream_problem := public._fork_upstream_problem(v_upstream_repo_full_name, v_repo_record.template_repo);
                    if v_upstream_problem is not null then
                        raise exception '%', v_upstream_problem;
                    end if;
                elsif v_repo_record.assignment_group_id is not null then
                    select prior_r.repository into v_upstream_repo_full_name
                    from public.repositories prior_r
                    join public.assignment_groups prior_ag on prior_ag.id = prior_r.assignment_group_id
                    join public.assignment_groups this_ag on this_ag.id = v_repo_record.assignment_group_id
                    where prior_r.assignment_id = v_repo_record.source_assignment_id
                      and prior_ag.name = this_ag.name
                      and prior_ag.archived_at is null
                    limit 1;
                else
                    select prior_r.repository into v_upstream_repo_full_name
                    from public.repositories prior_r
                    where prior_r.assignment_id = v_repo_record.source_assignment_id
                      and prior_r.profile_id = v_repo_record.profile_id
                    limit 1;
                end if;
            else
                -- template_only_staff (or any future repo-bearing mode without a
                -- direct fork relationship) — keep the existing template_pr flow.
                v_sync_strategy := 'template_pr';
            end if;

            -- Is a sync for this repository at this revision already queued or running?
            --
            -- Asked of pgmq's own queue table, and of every message in it whether the worker can
            -- currently see it or not: a message whose visibility timeout has it hidden is a
            -- message being worked on right now, which is precisely the one a second job must
            -- not join. The row appears in this transaction when the claim is made and is gone
            -- when the worker archives it, which happens after the terminal write -- so the
            -- claim covers the job's whole life without a timestamp to expire or renew.
            --
            -- Every queue a sync can be on, whichever engine the switch currently names: the
            -- other engine's queue can still hold a job queued before the switch last moved.
            -- async_calls_low_priority has never held a sync; it is scanned, matching
            -- `repo_ids_with_queued_create`, so that a routing change cannot silently turn the
            -- claim off. Shadow copies in handout_sync are not claims (see the migration header).
            --
            -- One scan per repository this call is considering, deliberately not one scan
            -- hoisted out of the loop: the answer has to be read AFTER `for update of r` has
            -- been granted, or a concurrent caller that started before this one committed would
            -- read a snapshot with no message in it and queue a duplicate -- the exact race the
            -- lock is here to stop. The table holds only unarchived messages, so each scan is
            -- over a live queue rather than a history.
            v_sync_already_queued := false;
            begin
                select exists (
                    select 1
                    from (
                        select q.message
                        from pgmq.q_async_calls q
                        where q.message ->> 'method' = 'sync_repo_to_handout'
                        union all
                        select q.message
                        from pgmq.q_async_calls_low_priority q
                        where q.message ->> 'method' = 'sync_repo_to_handout'
                        union all
                        select q.message
                        from pgmq.q_handout_sync q
                        where q.message ->> 'method' = 'sync_repo_to_handout'
                          and q.message -> 'shadow' is distinct from 'true'::jsonb
                    ) m
                    where m.message -> 'args' ->> 'repository_id' = v_repo_record.id::text
                      and m.message -> 'args' ->> 'to_sha' = v_repo_record.latest_template_sha
                ) into v_sync_already_queued;
            exception when others then
                -- See the header: an unreadable queue answers "nothing pending" rather than
                -- failing the repository, because a duplicate costs GitHub calls and a raise
                -- costs the instructor the ability to sync at all.
                v_sync_already_queued := false;
            end;

            if v_sync_already_queued then
                v_skipped_in_flight_count := v_skipped_in_flight_count + 1;
            elsif p_force or
               v_repo_record.desired_handout_sha is null or
               v_repo_record.desired_handout_sha <> v_repo_record.latest_template_sha or
               v_repo_record.sync_blocked_at is not null then

                -- sync_data is deliberately NOT written here. The message is the claim, so
                -- there is nothing to record, and writing a 'queued' status into it would
                -- replace the one the page is reading -- dropping a repository out of the
                -- "Sync Blocked" badge, and out of the list of files that explains it, at the
                -- exact moment an instructor pressed Sync to deal with them.
                --
                -- Reset explicitly rather than trusting an UPDATE that matches nothing to
                -- clear it: this runs once per repository in the loop, and a value left over
                -- from the previous one would read as a successful claim.
                v_claimed_id := null;

                update public.repositories
                set desired_handout_sha = v_repo_record.latest_template_sha
                where id = v_repo_record.id
                returning id into v_claimed_id;

                if v_claimed_id is null then
                    -- The row vanished between the read and the write. Nothing to queue, and
                    -- nothing that would tell a worker where to send it.
                    v_skipped_count := v_skipped_count + 1;
                else
                    v_message := jsonb_build_object(
                        'method', 'sync_repo_to_handout',
                        'args', jsonb_build_object(
                            'repository_id', v_repo_record.id,
                            'repository_full_name', v_repo_record.repository,
                            'template_repo', v_repo_record.template_repo,
                            'from_sha', v_repo_record.synced_handout_sha,
                            'to_sha', v_repo_record.latest_template_sha,
                            'assignment_title', v_repo_record.assignment_title,
                            'sync_strategy', v_sync_strategy,
                            'upstream_repo_full_name', v_upstream_repo_full_name
                        ),
                        'class_id', v_repo_record.class_id,
                        'repo_id', v_repo_record.id
                    );

                    perform pgmq_public.send(
                        case when v_route_git then 'handout_sync' else 'async_calls' end,
                        v_message
                    );

                    if v_send_shadow then
                        begin
                            perform pgmq_public.send(
                                'handout_sync',
                                v_message
                                    || jsonb_build_object('shadow', true)
                                    || jsonb_build_object('args', (v_message -> 'args')
                                        || jsonb_build_object('synced_repo_sha', v_repo_record.synced_repo_sha))
                            );
                        exception when others then
                            -- See the header: a shadow copy is an observation of the REST job,
                            -- and losing one must not cost the instructor the sync it observes.
                            -- The warning lands in the Postgres log, which is the only trace.
                            raise warning 'queue_repository_syncs: shadow copy for repository % not sent: %',
                                v_repo_record.id, sqlerrm;
                        end;
                    end if;

                    v_queued_count := v_queued_count + 1;
                end if;
            else
                v_skipped_count := v_skipped_count + 1;
            end if;
        exception when others then
            v_error_count := v_error_count + 1;
            v_errors := array_append(v_errors, jsonb_build_object(
                'repository_id', v_repo_record.id,
                'repository', v_repo_record.repository,
                'error', sqlerrm
            ));
        end;
    end loop;

    return jsonb_build_object(
        'success', true,
        'queued_count', v_queued_count,
        'skipped_count', v_skipped_count,
        'skipped_in_flight_count', v_skipped_in_flight_count,
        'skipped_forgejo_count', v_skipped_forgejo_count,
        'error_count', v_error_count,
        'errors', v_errors
    );
end;
$function$;

-- reconcile_stuck_repo_creations: from 20261226100000_review_followups_2.sql. Skips archived
-- groups.
CREATE OR REPLACE FUNCTION public.reconcile_stuck_repo_creations(p_stale_minutes integer DEFAULT 15)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  r record; v_count integer := 0; v_max_attempts constant integer := 8;
  v_max_backoff_doublings constant integer := 5;  -- caps the interval at 32x p_stale_minutes
  v_inflight_repo_ids text[];
begin
  v_inflight_repo_ids := public.repo_ids_with_queued_create();
  update public.repositories rp set creation_error = format(
           'Repository creation did not succeed after %s automatic attempts. Check the assignment template repository and GitHub org configuration, then use Retry.',
           v_max_attempts) from public.assignments a where a.id = rp.assignment_id and rp.is_github_ready = false
     and rp.git_provider = 'github' and rp.creation_error is null and rp.creation_attempts >= v_max_attempts
     and rp.id::text <> all (v_inflight_repo_ids) and rp.updated_at < now() - make_interval(
           mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
     and a.repo_mode not in ('none', 'no_submission')
     and not exists (select 1 from public.assignment_groups ag
                       where ag.id = rp.assignment_group_id and ag.archived_at is not null);
  update public.repositories rp
     set creation_error = 'Repository creation failed and the job was dead-lettered, so automatic retries have stopped. Check the assignment template repository and GitHub org configuration (a private template needs org permission to be forked), then use Retry.'
    from public.assignments a where a.id = rp.assignment_id and rp.is_github_ready = false and rp.git_provider = 'github'
     and rp.creation_error is null and rp.last_creation_attempt_at is not null and rp.id::text <> all (v_inflight_repo_ids)
     and a.repo_mode not in ('none', 'no_submission')
     and not exists (select 1 from public.assignment_groups ag
                       where ag.id = rp.assignment_group_id and ag.archived_at is not null)
     and exists ( select 1 from public.repo_ids_with_dead_lettered_create() d
            where d.repo_id = rp.id::text and d.dead_lettered_at >= rp.last_creation_attempt_at );
  for r in
    select rp.id, rp.assignment_id from public.repositories rp join public.assignments a on a.id = rp.assignment_id
      join public.classes c on c.id = rp.class_id where rp.is_github_ready = false and rp.git_provider = 'github'
       and rp.creation_error is null and rp.creation_attempts < v_max_attempts and a.repo_mode not in ('none', 'no_submission')
       and not exists (select 1 from public.assignment_groups ag
                       where ag.id = rp.assignment_group_id and ag.archived_at is not null)
       and (
         public.is_class_active(c.archived, c.end_date) or rp.last_creation_attempt_at > now() - interval '7 days' )
       and rp.id::text <> all (v_inflight_repo_ids) and rp.updated_at < now() - make_interval(
             mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
  loop
    begin
      -- Wait for a save of the assignment that is in flight, then look at the row again (see above).
      perform 1 from public.assignments where id = r.assignment_id for share;
      -- Lock the row while looking: a Retry in flight holds it, so the row is skipped and left to
      -- the Retry's job. Without the lock this read saw the row as it was before the Retry, and
      -- queued a second job before blocking on the row. Assignment, then row, as Retry and the
      -- save lock them.
      perform 1 from public.repositories rp
       where rp.id = r.id and rp.is_github_ready = false and rp.creation_error is null
         and rp.creation_attempts < v_max_attempts
         and rp.updated_at < now() - make_interval(
               mins => p_stale_minutes * (2 ^ least(rp.creation_attempts, v_max_backoff_doublings))::int )
         for update skip locked;
      if not found then
        continue;
      end if;
      perform public.enqueue_create_repo_for_repository(r.id);
      v_count := v_count + 1;
    exception
      when others then
        raise warning 'reconcile: failed to enqueue repository %: %', r.id, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$function$;

-- requeue_uncreated_repositories: from 20261226100000_review_followups_2.sql. Skips archived
-- groups.
CREATE OR REPLACE FUNCTION public.requeue_uncreated_repositories(p_assignment_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_repository_id bigint;
  v_queued text[];
begin
  if not exists (select 1 from public.assignments a
                  where a.id = p_assignment_id and a.git_provider = 'github' and a.repo_mode not in ('none', 'no_submission')
                    and public.assignment_has_repo_source(a.repo_mode, a.template_repo, a.source_assignment_id)) then
    return;
  end if;
  v_queued := public.repo_ids_with_queued_create();
  for v_repository_id in
    -- synced_repo_sha is set once a repository has been created, so a row with one is a different problem.
    select r.id from public.repositories r
      join public.assignments a on a.id = r.assignment_id
     where r.assignment_id = p_assignment_id and r.git_provider = 'github'
       and not r.is_github_ready and r.synced_repo_sha is null
       and r.id::text <> all (v_queued)
       and not exists (select 1 from public.assignment_groups ag
                       where ag.id = r.assignment_group_id and ag.archived_at is not null)
       and (r.profile_id is null or (
             a.group_config <> 'groups'
             and not exists (select 1 from public.assignment_groups_members agm
                               join public.assignment_groups ag on ag.id = agm.assignment_group_id
                              where ag.assignment_id = r.assignment_id and agm.profile_id = r.profile_id)
             and exists (select 1 from public.user_roles ur
                          where ur.private_profile_id = r.profile_id and ur.class_id = r.class_id
                            and ur.role = 'student' and not ur.disabled)))
    -- The caller holds the assignment. A row another transaction holds is in use, by Retry, the reconciler or the
    -- worker, so it is skipped rather than waited for, as cleanup_unprovisioned_repositories() does. Retry queues it if
    -- it is left stuck. Skipping means this never waits on a row, whatever order others lock in: Retry and the loop in
    -- reconcile_stuck_repo_creations() lock the assignment, then the row, and the loop skips a locked row, but the
    -- reconciler's leading bulk updates lock rows without the assignment.
    for update of r skip locked
  loop
    begin
      update public.repositories set creation_error = null, creation_attempts = 0 where id = v_repository_id;
      perform public.enqueue_create_repo_for_repository(v_repository_id);
    exception when others then
      -- One bad row must not undo the instructor's save, or the release of other assignments. The
      -- subtransaction restores its error, so Retry stays.
      raise warning 'Could not queue repository % of assignment %: %', v_repository_id, p_assignment_id, sqlerrm;
    end;
  end loop;
end;
$function$;

-- get_assignment_config_health: from 20261224150000_assignment_repo_source_guards.sql. Counts
-- active groups and leaves out archived groups' repositories.
CREATE OR REPLACE FUNCTION public.get_assignment_config_health(p_assignment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_a record;
begin
  select a.id, a.class_id, a.repo_mode, a.template_repo, a.source_assignment_id, a.release_date
    into v_a
    from public.assignments a
   where a.id = p_assignment_id;
  if not found then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  -- Whoever may open the edit page: admins, or holders of manage_assignments in the class (#1010).
  if not (
    exists (select 1 from public.user_privileges up where up.user_id = auth.uid() and up.role = 'admin')
    or v_a.class_id in (select public.user_class_ids_with_capability('manage_assignments'))
  ) then
    raise exception 'Not authorized to view this assignment''s configuration'
      using errcode = 'insufficient_privilege';
  end if;

  return (
    select jsonb_build_object(
      'missing_repo_source',
        not public.assignment_has_repo_source(v_a.repo_mode, v_a.template_repo, v_a.source_assignment_id),
      -- Students see an assignment without a release date.
      'released', coalesce(v_a.release_date <= now(), true),
      'group_count', (select count(*) from public.assignment_groups g
                      where g.assignment_id = v_a.id and g.archived_at is null),
      'repos_ready', count(*) filter (where r.is_github_ready),
      'repos_failed', count(*) filter (where not r.is_github_ready and r.creation_error is not null),
      'repos_pending', count(*) filter (where not r.is_github_ready and r.creation_error is null),
      'submission_count', (select count(*) from public.submissions s where s.assignment_id = v_a.id)
    )
    from public.repositories r
    where r.assignment_id = v_a.id
      and not exists (select 1 from public.assignment_groups ag
                      where ag.id = r.assignment_group_id and ag.archived_at is not null)
  );
end;
$function$;

-- guard_release_date_cleared_with_deferred_group_repos: from
-- 20261031120000_fail_safe_group_repo_deletes.sql. An archived group is not waiting for a
-- repository.
CREATE OR REPLACE FUNCTION public.guard_release_date_cleared_with_deferred_group_repos()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
    if old.release_date > now()
       and new.template_repo is not null and new.template_repo <> ''
       and new.repo_mode not in ('none', 'no_submission', 'fork_from_prior_assignment')
       and exists (
           select 1
           from public.assignment_groups ag
           where ag.assignment_id = new.id
             and ag.archived_at is null
             and not exists (
                 select 1 from public.repositories r
                 where r.assignment_id = new.id and r.assignment_group_id = ag.id
             )
       ) then
        raise exception 'Cannot clear the release date of assignment %: its groups have no repositories yet, and they are only created at release', new.id
            using errcode = 'check_violation',
                  hint = 'Set release_date to a past time to release now, or keep a future date.';
    end if;
    return new;
end;
$function$;

-- create_all_manual_submissions_for_assignment: from
-- 20261224170000_groups_only_no_individual_repos.sql. Skips archived groups.
CREATE OR REPLACE FUNCTION public.create_all_manual_submissions_for_assignment(p_class_id bigint, p_assignment_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_repo_mode public.assignment_repo_mode;
  v_group_config public.assignment_group_mode;
  v_class_id bigint;
  r_profile_id uuid;
  r_group_id bigint;
begin
  if p_assignment_id is null then
    return;
  end if;
  select a.repo_mode, a.group_config, a.class_id
    into v_repo_mode, v_group_config, v_class_id
    from public.assignments a where a.id = p_assignment_id;
  if v_repo_mode is distinct from 'no_submission' then
    return;
  end if;
  if p_class_id is not null and p_class_id <> v_class_id then
    return;
  end if;

  -- Individual stubs for students not in a group on this assignment (individual and both modes only;
  -- groups-only assignments only auto-provision stubs for formed groups, #1195).
  if v_group_config is distinct from 'groups' then
    for r_profile_id in
      select ur.private_profile_id
        from public.user_roles ur
       where ur.class_id = v_class_id
         and ur.role = 'student'
         and ur.disabled = false
         and ur.private_profile_id is not null
         and not exists (
           select 1 from public.assignment_groups_members agm
           join public.assignment_groups ag on ag.id = agm.assignment_group_id
           where ag.assignment_id = p_assignment_id and agm.profile_id = ur.private_profile_id
         )
    loop
      perform public.create_manual_submission_internal(p_assignment_id, r_profile_id, null);
    end loop;
  end if;

  -- Group stubs. Not gated on group_config: an assignment switched from groups to individual after its
  -- groups formed still gives those groups a stub, since the loop above skips their members.
  for r_group_id in
    select ag.id from public.assignment_groups ag
     where ag.assignment_id = p_assignment_id and ag.archived_at is null
  loop
    perform public.create_manual_submission_internal(p_assignment_id, null, r_group_id);
  end loop;
end;
$function$;

-- create_manual_submission: from 20260707120000_grade_students_without_submissions.sql. Refuses an
-- archived group.
CREATE OR REPLACE FUNCTION public.create_manual_submission(p_assignment_id bigint, p_profile_id uuid DEFAULT NULL::uuid, p_assignment_group_id bigint DEFAULT NULL::bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_group_assignment_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  if (p_profile_id is null) = (p_assignment_group_id is null) then
    raise exception 'Exactly one of p_profile_id or p_assignment_group_id must be provided';
  end if;

  select a.class_id
    into v_class_id
    from public.assignments a
   where a.id = p_assignment_id;

  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;

  -- Instructors and graders (and admins) can create a stub submission for any
  -- assignment so they can grade a student/group that has not submitted.
  if not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid()
      and (up.role = 'admin' or (up.class_id = v_class_id::bigint and up.role in ('instructor', 'grader')))
  ) then
    raise exception 'Access denied: only instructors and graders can create manual submissions for class %', v_class_id
      using errcode = '42501';
  end if;

  -- If a profile was passed, verify it belongs to a student enrolled in this
  -- assignment's class. The internal helper trusts p_profile_id, so this guard
  -- prevents creating a submission for a profile from another class.
  if p_profile_id is not null then
    if not exists (
      select 1 from public.user_roles ur
      where ur.class_id = v_class_id
        and ur.private_profile_id = p_profile_id
        and ur.role = 'student'
        and ur.disabled = false
    ) then
      raise exception 'Profile % is not an active student enrolled in class %', p_profile_id, v_class_id
        using errcode = '42501';
    end if;
  end if;

  -- If a group id was passed, verify it belongs to this assignment.
  if p_assignment_group_id is not null then
    select ag.assignment_id into v_group_assignment_id
      from public.assignment_groups ag
     where ag.id = p_assignment_group_id;
    if v_group_assignment_id is null then
      raise exception 'Assignment group % not found', p_assignment_group_id;
    end if;
    if v_group_assignment_id <> p_assignment_id then
      raise exception 'Assignment group % belongs to assignment %, not %',
        p_assignment_group_id, v_group_assignment_id, p_assignment_id;
    end if;
    if exists (select 1 from public.assignment_groups ag
                where ag.id = p_assignment_group_id and ag.archived_at is not null) then
      raise exception 'Assignment group % is archived', p_assignment_group_id using errcode = 'check_violation';
    end if;
  end if;

  -- Validation done; the idempotent create itself lives in the no-auth internal
  -- helper so the auto-create triggers for no_submission assignments share one
  -- source of truth.
  return public.create_manual_submission_internal(p_assignment_id, p_profile_id, p_assignment_group_id);
end;
$function$;

-- create_submission_for_student: from 20260530120200_assignment-repo-config.sql. Refuses an
-- archived group.
CREATE OR REPLACE FUNCTION public.create_submission_for_student(p_assignment_id bigint, p_profile_id uuid DEFAULT NULL::uuid, p_assignment_group_id bigint DEFAULT NULL::bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_repo_mode public.assignment_repo_mode;
  v_group_assignment_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;
  if (p_profile_id is null) = (p_assignment_group_id is null) then
    raise exception 'Exactly one of p_profile_id or p_assignment_group_id must be provided';
  end if;

  select a.class_id, a.repo_mode into v_class_id, v_repo_mode
    from public.assignments a where a.id = p_assignment_id;
  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  if v_repo_mode <> 'none' then
    raise exception 'Assignment % does not accept uploads (repo_mode=%)', p_assignment_id, v_repo_mode;
  end if;
  if not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid()
      and (up.role = 'admin' or (up.class_id = v_class_id::bigint and up.role in ('instructor', 'grader')))
  ) then
    raise exception 'Access denied: only graders/instructors can create submissions on behalf of students for class %', v_class_id
      using errcode = '42501';
  end if;

  if p_assignment_group_id is not null then
    select ag.assignment_id into v_group_assignment_id
      from public.assignment_groups ag where ag.id = p_assignment_group_id;
    if v_group_assignment_id is null then
      raise exception 'Assignment group % not found', p_assignment_group_id;
    end if;
    if v_group_assignment_id <> p_assignment_id then
      raise exception 'Assignment group % belongs to assignment %, not %',
        p_assignment_group_id, v_group_assignment_id, p_assignment_id;
    end if;
    if exists (select 1 from public.assignment_groups ag
                where ag.id = p_assignment_group_id and ag.archived_at is not null) then
      raise exception 'Assignment group % is archived', p_assignment_group_id using errcode = 'check_violation';
    end if;
  else
    if not exists (
      select 1 from public.user_roles ur
      where ur.private_profile_id = p_profile_id
        and ur.class_id = v_class_id
        and ur.role = 'student'
        and ur.disabled = false
    ) then
      raise exception 'Profile % is not an active student in class %', p_profile_id, v_class_id;
    end if;
  end if;

  return public.create_no_repo_submission_internal(p_assignment_id, p_profile_id, p_assignment_group_id);
end;
$function$;

-- create_manual_submissions_for_non_submitters: from
-- 20260707120000_grade_students_without_submissions.sql. Skips archived groups.
CREATE OR REPLACE FUNCTION public.create_manual_submissions_for_non_submitters(p_assignment_id bigint, p_profile_ids uuid[] DEFAULT '{}'::uuid[], p_assignment_group_ids bigint[] DEFAULT '{}'::bigint[])
 RETURNS bigint[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_profile_id uuid;
  v_group_id bigint;
  v_group_assignment_id bigint;
  v_submission_id bigint;
  v_result bigint[] := '{}';
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  select a.class_id
    into v_class_id
    from public.assignments a
   where a.id = p_assignment_id;

  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;

  if not exists (
    select 1 from public.user_privileges up
    where up.user_id = auth.uid()
      and (up.role = 'admin' or (up.class_id = v_class_id::bigint and up.role in ('instructor', 'grader')))
  ) then
    raise exception 'Access denied: only instructors and graders can create manual submissions for class %', v_class_id
      using errcode = '42501';
  end if;

  if p_profile_ids is not null then
    foreach v_profile_id in array p_profile_ids
    loop
      -- The internal helper trusts the profile id, so verify each profile is a
      -- student enrolled in this class before creating a stub for it.
      if not exists (
        select 1 from public.user_roles ur
        where ur.class_id = v_class_id
          and ur.private_profile_id = v_profile_id
          and ur.role = 'student'
          and ur.disabled = false
      ) then
        raise exception 'Profile % is not an active student enrolled in class %', v_profile_id, v_class_id
          using errcode = '42501';
      end if;
      v_submission_id := public.create_manual_submission_internal(p_assignment_id, v_profile_id, null);
      v_result := array_append(v_result, v_submission_id);
    end loop;
  end if;

  if p_assignment_group_ids is not null then
    foreach v_group_id in array p_assignment_group_ids
    loop
      -- Verify each group belongs to this assignment before creating a stub.
      select ag.assignment_id into v_group_assignment_id
        from public.assignment_groups ag
       where ag.id = v_group_id;
      if v_group_assignment_id is null then
        raise exception 'Assignment group % not found', v_group_id;
      end if;
      if v_group_assignment_id <> p_assignment_id then
        raise exception 'Assignment group % belongs to assignment %, not %',
          v_group_id, v_group_assignment_id, p_assignment_id;
      end if;
      -- Skipped, not refused: the caller's list can be older than the archive.
      continue when exists (select 1 from public.assignment_groups ag
                             where ag.id = v_group_id and ag.archived_at is not null);
      v_submission_id := public.create_manual_submission_internal(p_assignment_id, null, v_group_id);
      v_result := array_append(v_result, v_submission_id);
    end loop;
  end if;

  return v_result;
end;
$function$;

-- notification_assignment_group_member: from
-- 20260311000000_suppress_group_notifications_before_release.sql. Names an administrator when
-- added_by is NULL.
CREATE OR REPLACE FUNCTION public.notification_assignment_group_member()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
   body jsonb;
   subject jsonb;
   style text;
   member_name text;
   added_by_name text;
   group_name text;
   assignment_name text;
   v_release_date timestamptz;
BEGIN
   -- Look up the release date once; skip notification when the assignment is unreleased.
   CASE TG_OP
   WHEN 'INSERT' THEN
      SELECT a.release_date INTO v_release_date FROM assignments a WHERE a.id = NEW.assignment_id;
      IF v_release_date IS NULL OR v_release_date > now() THEN
         RETURN NEW;
      END IF;

      SELECT name into group_name FROM assignment_groups WHERE id=NEW.assignment_group_id;
      select name into member_name FROM profiles WHERE id=NEW.profile_id;
      select name into added_by_name FROM profiles WHERE id=NEW.added_by;
      -- A platform administrator without a profile in the class.
      IF NEW.added_by IS NULL THEN
         added_by_name := 'an administrator';
      END IF;
      select title into assignment_name FROM assignments WHERE id=NEW.assignment_id;
      body := jsonb_build_object(
         'type', 'assignment_group_member',
         'action', 'join',
         'added_by',NEW.added_by,
         'added_by_name',added_by_name,
         'profile_id',NEW.profile_id,
         'name',member_name,
         'assignment_id',NEW.assignment_id,
         'assignment_name',assignment_name,
         'assignment_group_name',group_name,
         'assignment_group_id',NEW.assignment_group_id
      );
      subject := '{}';
      style := 'info';
      INSERT INTO notifications (class_id, subject, body, style, user_id)
      SELECT NEW.class_id,subject, body, style, user_id FROM
      user_roles r inner join
      assignment_groups_members m on m.profile_id=r.private_profile_id
      WHERE m.assignment_group_id = NEW.assignment_group_id and m.profile_id != NEW.profile_id;
   WHEN 'DELETE' then
      SELECT a.release_date INTO v_release_date FROM assignments a WHERE a.id = OLD.assignment_id;
      IF v_release_date IS NULL OR v_release_date > now() THEN
         RETURN OLD;
      END IF;

      SELECT name into group_name FROM assignment_groups WHERE id=OLD.assignment_group_id;
      select name into member_name FROM profiles WHERE id=OLD.profile_id;
      select name into added_by_name FROM profiles WHERE id=OLD.added_by;
      select title into assignment_name FROM assignments WHERE id=OLD.assignment_id;
      body := jsonb_build_object(
         'type', 'assignment_group_member',
         'action', 'leave',
         'added_by',OLD.added_by,
         'profile_id',OLD.profile_id,
         'name',member_name,
         'assignment_id',OLD.assignment_id,
         'assignment_name',assignment_name,
         'assignment_group_name',group_name,
         'assignment_group_id',OLD.assignment_group_id
      );
      subject := '{}';
      style := 'info';
      INSERT INTO notifications (class_id, subject, body, style, user_id)
      SELECT OLD.class_id,subject, body, style, user_id FROM
      user_roles r inner join
      assignment_groups_members m on m.profile_id=r.private_profile_id
      WHERE m.assignment_group_id = OLD.assignment_group_id;
   ELSE
      RAISE EXCEPTION 'Unexpected TG_OP: "%". Should not occur!', TG_OP;
   END CASE;

   RETURN NEW;
END
$function$;

-- delete_assignment_with_all_data: from 20261226110000_submission_ingestion_leases.sql. Deletes
-- archive snapshots, transitions and frozen reviews, and creates no repositories while it deletes
-- groups.
CREATE OR REPLACE FUNCTION public.delete_assignment_with_all_data(p_assignment_id bigint, p_class_id bigint, p_enqueue_github_archives boolean DEFAULT false, p_expected_repository_ids bigint[] DEFAULT NULL::bigint[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_assignment_title text;
    v_git_provider text;
    v_forgejo_names text[];
    v_forgejo_repositories jsonb := '[]'::jsonb;
    v_template_repo text;
    v_grader_repo text;
    v_assignment_group_ids bigint[];
    v_gradebook_column_id bigint;
    v_repository_ids bigint[];
    v_repository_names text[];
    v_github_repositories jsonb := '[]'::jsonb;
    v_target record;
    v_index integer := 0;
    v_archives_queued integer := 0;
    v_sync_msg_ids bigint[];
    v_low_priority_sync_msg_ids bigint[];
    v_handout_sync_msg_ids bigint[];
    v_syncs_in_flight integer := 0;
    v_syncs_cancelled integer := 0;
    v_previous_exemption text;
    v_previous_suppress text;
BEGIN
    -- Only service_role and postgres may call this (the grants set by
    -- 20261016120000_assignment_delete_atomic_archive.sql, which CREATE OR REPLACE keeps); authorization
    -- of the human behind the request is the calling edge function's job.

    -- Check if assignment exists and belongs to the specified class
    SELECT title, template_repo, git_provider INTO v_assignment_title, v_template_repo, v_git_provider
    FROM public.assignments
    WHERE id = p_assignment_id AND class_id = p_class_id FOR UPDATE; -- Lock the assignment row

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment not found or does not belong to this class'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Check for released submission reviews (safety check)
    IF EXISTS (
        SELECT 1 FROM public.submission_reviews sr
        JOIN public.submissions s ON sr.submission_id = s.id
        WHERE s.assignment_id = p_assignment_id AND sr.released = true
          -- An archived group's reviews can't be unreleased, so they don't count. Keep the same rule in
          -- assertNoReleasedSubmissionReviews (supabase/functions/assignment-delete).
          AND NOT EXISTS (SELECT 1 FROM public.assignment_groups ag
                          WHERE ag.id = s.assignment_group_id AND ag.archived_at IS NOT NULL)
    ) THEN
        RAISE EXCEPTION 'Cannot delete assignment: This assignment has released submission reviews. Delete cannot proceed.'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Read before the autograder row is deleted below.
    SELECT grader_repo INTO v_grader_repo FROM public.autograder WHERE id = p_assignment_id;

    -- Lock this assignment's repository rows before looking at the queue. The only producer of
    -- handout syncs, queue_repository_syncs, locks the same rows (`FOR UPDATE OF r`, ordered by
    -- id, as here) before it enqueues. So a sync press either committed before this point, and
    -- its message is visible to the scan below, or it waits here and, once this transaction
    -- commits, finds the rows deleted and queues nothing. Without this lock it could enqueue
    -- after the scan and a worker could start on a repository this delete is about to archive.
    SELECT array_agg(id ORDER BY id) INTO v_repository_ids
      FROM (
        SELECT id FROM public.repositories
         WHERE assignment_id = p_assignment_id
         ORDER BY id
         FOR UPDATE
      ) locked;

    -- The repositories the caller ran its safety checks on (that each holds only template
    -- commits). A row created since then, e.g. by a repository-creation job that committed in
    -- between, has not been checked, and this call would archive it or, on the synchronous
    -- path, the edge function would DELETE it from GitHub, student work included. Now that the
    -- rows are locked the set cannot change, so compare it and let the caller re-check.
    IF p_expected_repository_ids IS NOT NULL
       AND COALESCE(v_repository_ids, ARRAY[]::bigint[])
           IS DISTINCT FROM COALESCE(ARRAY(SELECT DISTINCT u FROM unnest(p_expected_repository_ids) u ORDER BY u), ARRAY[]::bigint[])
    THEN
        RAISE EXCEPTION 'Cannot delete assignment: its repositories changed while the delete was being checked. Try again.'
            USING ERRCODE = 'serialization_failure';
    END IF;

    -- Handout syncs already queued for those repositories, on every queue a sync can be on:
    -- async_calls and async_calls_low_priority (the edge worker) and handout_sync (the git
    -- worker, 20261222130000, whose running test is different and is described at git_q).
    -- An unclaimed one would write a sync branch into a repository that is about to be
    -- archived, so it is cancelled. A RUNNING one (defined below) cannot be
    -- stopped from here: deleting its queue row does not stop the worker holding the envelope,
    -- which may be past its row check and mutating GitHub. So the delete refuses and the
    -- caller retries once it finishes. FOR UPDATE keeps the answer true for the rest of this
    -- transaction, because pgmq.read claims with FOR UPDATE SKIP LOCKED. (read_ct = 0 with a
    -- future vt is a delayed requeue, not a claim.)
    --
    -- The refusal applies only to a caller that leaves GitHub cleanup to this function. A
    -- caller passing p_enqueue_github_archives = false is an assignment-delete from before this
    -- migration, which has ALREADY committed its archive jobs: refusing it would leave those
    -- jobs archiving an assignment that stays live, the very failure this migration fixes. It
    -- gets the old behaviour (delete, cancel only what is not running) during the rollout.
    IF v_repository_ids IS NOT NULL THEN
        -- What counts as RUNNING, not merely queued:
        --   * a claimed message: read_ct > 0 and still invisible; or
        --   * a message whose handler has planted its marker on the repository row. A handler
        --     that outlives its visibility timeout (a batch of 4 has been measured at ~420s
        --     against the chart's 300s default) has a message that LOOKS unclaimed again while
        --     its worker is still mutating GitHub. Before any GitHub write the handler sets
        --     sync_data = {status: in_progress, msg_id, ...} and overwrites it when it ends,
        --     so the marker lasts exactly as long as the handler. Only markers whose message is
        --     still in the queue count: one whose message has left it (archived when the
        --     handler ended, dead-lettered, or replaced by a requeue under a new msg_id) is
        --     stale, so a crashed worker cannot pin an assignment for good.
        --   * a message some worker has read (read_ct > 0) while a drain lease for its org is
        --     live. The marker is one value per repository, so two overlapping handlers for the
        --     same repository (H2 and H3: queue_repository_syncs serializes nothing per
        --     repository) share it, and the newer one can overwrite and then clear it while the
        --     older one, past its timeout, is still running. What does last for every handler is
        --     the org slot it runs under: a leaseholder renews async_worker_slots while it works
        --     and releases it only after every in-flight message finishes. The org is the one
        --     the slot allocator charges a sync to (claim_org_slot_and_read,
        --     20260914120000_async_lease_pin_org.sql): the owner in args.repository_full_name,
        --     lowercased, on the same queue. No new handler can pick these messages up while
        --     this transaction holds them, so a live slot means one that already has may still
        --     be running. It is coarse (any work for the org keeps the slot live), so it is
        --     applied only to messages that have been read at least once.
        --     With org slots disabled (orgSlotGlobalCap 0, the chart default) there is no lease
        --     to consult and this arm never fires; production runs with them enabled.
        -- The window before the marker is written needs no check: the worker plants it with a
        -- guarded UPDATE of these repository rows, which this transaction holds locked; after
        -- the commit that UPDATE matches nothing and the worker drops the job without touching
        -- GitHub (retireStaleSync: "the repository row is gone").
        --
        -- One locked scan per queue (FOR UPDATE is not allowed under UNION, but is in a CTE).
        --
        -- The running tests use EXISTS against markers, never IN: an IN over a set holding a NULL
        -- yields NULL for a non-match, and a NULL `running` matches neither `WHERE running` nor
        -- `WHERE NOT running`, which would let the delete commit with that message still queued.
        WITH raw_markers AS (
            -- CASE, not a WHERE conjunct: SQL does not promise to test the pattern before
            -- the cast, and a malformed marker must be ignored rather than fail the delete.
            SELECT CASE WHEN sync_data->>'msg_id' ~ '^[0-9]{1,18}$' THEN (sync_data->>'msg_id')::bigint END AS msg_id
              FROM public.repositories
             WHERE id = ANY (v_repository_ids)
               AND sync_data->>'status' = 'in_progress'
        ), markers AS (
            -- A missing or malformed msg_id marks nothing as running.
            SELECT msg_id FROM raw_markers WHERE msg_id IS NOT NULL
        ), main_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        ), low_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls_low_priority'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls_low_priority q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        ), git_q AS (
            -- The git worker's queue (20261222130000). Its heartbeat keeps vt in the future for
            -- as long as a job runs, so a claimed message is a running one and there is no org
            -- slot to consult; the marker arm still covers a heartbeat that failed mid-job. A
            -- shadow copy pushes nothing and writes nothing to the repository, so it is never
            -- running and is always cancelled.
            SELECT q.msg_id,
                   q.message->'shadow' IS DISTINCT FROM 'true'::jsonb
                   AND ((q.read_ct > 0 AND q.vt > clock_timestamp())
                        OR EXISTS (SELECT 1 FROM markers m WHERE m.msg_id = q.msg_id)) AS running
              FROM pgmq.q_handout_sync q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        )
        SELECT (SELECT array_agg(msg_id) FROM main_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM low_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM git_q WHERE NOT running),
               (SELECT count(*) FROM main_q WHERE running) + (SELECT count(*) FROM low_q WHERE running)
                 + (SELECT count(*) FROM git_q WHERE running)
          INTO v_sync_msg_ids, v_low_priority_sync_msg_ids, v_handout_sync_msg_ids, v_syncs_in_flight;

        IF v_syncs_in_flight > 0 AND p_enqueue_github_archives THEN
            RAISE EXCEPTION 'Cannot delete assignment: % handout sync(s) for its repositories are running right now. Try again in a few minutes.',
                v_syncs_in_flight
                USING ERRCODE = 'object_in_use';
        END IF;

        IF v_sync_msg_ids IS NOT NULL THEN
            SELECT count(*) INTO v_syncs_cancelled FROM pgmq.delete('async_calls', v_sync_msg_ids);
        END IF;
        IF v_low_priority_sync_msg_ids IS NOT NULL THEN
            v_syncs_cancelled := v_syncs_cancelled
                + (SELECT count(*) FROM pgmq.delete('async_calls_low_priority', v_low_priority_sync_msg_ids));
        END IF;
        IF v_handout_sync_msg_ids IS NOT NULL THEN
            v_syncs_cancelled := v_syncs_cancelled
                + (SELECT count(*) FROM pgmq.delete('handout_sync', v_handout_sync_msg_ids));
        END IF;
    END IF;

    -- Get assignment group IDs for this assignment
    SELECT array_agg(id) INTO v_assignment_group_ids
    FROM public.assignment_groups
    WHERE assignment_id = p_assignment_id;

    -- Get the gradebook column ID for this assignment
    SELECT gradebook_column_id INTO v_gradebook_column_id
    FROM public.assignments
    WHERE id = p_assignment_id;

    v_previous_exemption := COALESCE(current_setting('pawtograder.allow_archived_review_delete', true), '');
    v_previous_suppress := COALESCE(current_setting('pawtograder.suppress_repo_sync', true), '');
    -- The reviews of archived groups are deleted too.
    PERFORM set_config('pawtograder.allow_archived_review_delete', 'on', true);
    -- Deleting memberships would otherwise create personal repositories for the students, after the
    -- assignment's repository rows are gone, and the assignment could not be deleted (23503).
    PERFORM set_config('pawtograder.suppress_repo_sync', 'on', true);

    -- Start transaction
    BEGIN
        -- Remove gradebook column dependencies first (if this assignment has a gradebook column)
        IF v_gradebook_column_id IS NOT NULL THEN
            UPDATE public.gradebook_columns
            SET dependencies = jsonb_set(
                COALESCE(dependencies, '{}'::jsonb),
                '{gradebook_columns}',
                to_jsonb(
                    array_remove(
                        ARRAY(SELECT jsonb_array_elements_text(COALESCE(dependencies->'gradebook_columns', '[]'::jsonb)))::bigint[],
                        v_gradebook_column_id
                    )
                )
            )
            WHERE class_id = p_class_id
              AND id != v_gradebook_column_id
              AND dependencies IS NOT NULL
              AND dependencies->'gradebook_columns' IS NOT NULL
              AND dependencies->'gradebook_columns' @> to_jsonb(ARRAY[v_gradebook_column_id]::bigint[]);
        END IF;

        -- Delete in order to respect foreign key constraints

        -- Delete submission regrade request comments
        DELETE FROM public.submission_regrade_request_comments srrc
        USING public.submission_regrade_requests srr
        WHERE srrc.submission_regrade_request_id = srr.id AND srr.assignment_id = p_assignment_id;

        -- Handle circular FK constraints: clear regrade_request_id references first
        UPDATE public.submission_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        UPDATE public.submission_file_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        UPDATE public.submission_artifact_comments
        SET regrade_request_id = NULL
        WHERE regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id
        );

        -- Delete submission regrade requests (now safe after clearing circular FK)
        DELETE FROM public.submission_regrade_requests WHERE assignment_id = p_assignment_id;

        -- Delete submission artifact comments first (before submission artifacts)
        DELETE FROM public.submission_artifact_comments sac
        USING public.submission_artifacts sa
        JOIN public.submissions s ON sa.submission_id = s.id
        WHERE sac.submission_artifact_id = sa.id AND s.assignment_id = p_assignment_id;

        -- Delete submission artifacts (before submission files due to FK constraint)
        DELETE FROM public.submission_artifacts sa
        USING public.submissions s
        WHERE sa.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission file comments
        DELETE FROM public.submission_file_comments sfc
        USING public.submission_files sf
        JOIN public.submissions s ON sf.submission_id = s.id
        WHERE sfc.submission_file_id = sf.id AND s.assignment_id = p_assignment_id;

        -- Delete submission files
        DELETE FROM public.submission_files sf
        USING public.submissions s
        WHERE sf.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission comments (only those that don't reference regrade requests)
        DELETE FROM public.submission_comments sc
        USING public.submissions s
        WHERE sc.submission_id = s.id AND s.assignment_id = p_assignment_id
          AND sc.regrade_request_id IS NULL;

        -- Delete grader result test output first (before grader result tests)
        DELETE FROM public.grader_result_test_output grto
        USING public.grader_result_tests grt
        JOIN public.grader_results gr ON grt.grader_result_id = gr.id
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grto.grader_result_test_id = grt.id AND s.assignment_id = p_assignment_id;

        -- Delete grader result tests (before grader results)
        DELETE FROM public.grader_result_tests grt
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grt.grader_result_id = gr.id AND s.assignment_id = p_assignment_id;

        -- Delete grader result output (before grader results)
        DELETE FROM public.grader_result_output gro
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE gro.grader_result_id = gr.id AND s.assignment_id = p_assignment_id;

        -- Delete grader results
        DELETE FROM public.grader_results gr
        USING public.submissions s
        WHERE gr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Clear grading_review_id references before deleting submission reviews
        UPDATE public.submissions
        SET grading_review_id = NULL
        WHERE assignment_id = p_assignment_id AND grading_review_id IS NOT NULL;

        -- Delete review assignments (before submission reviews due to FK constraint)
        DELETE FROM public.review_assignments WHERE assignment_id = p_assignment_id;

        -- Deleting the review assignments above records auto-assign tombstones, which reference
        -- submissions with NO ACTION.
        DELETE FROM public.auto_assign_review_tombstones t
        USING public.submissions s
        WHERE t.submission_id = s.id AND s.assignment_id = p_assignment_id;

        DELETE FROM public.submission_ingestion_leases l
        USING public.submissions s
        WHERE l.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- Delete submission reviews
        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- A check run can reference a submission even if its own repository will be kept.
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        FROM public.submissions s
        WHERE s.id = rcr.target_submission_id AND s.assignment_id = p_assignment_id;

        -- Delete deadline regrade reviews before deleting submissions and repositories.
        DELETE FROM public.deadline_regrade_candidates WHERE assignment_id = p_assignment_id;
        DELETE FROM public.deadline_regrade_batches WHERE assignment_id = p_assignment_id;

        -- Delete submissions
        DELETE FROM public.submissions WHERE assignment_id = p_assignment_id;

        -- Capture cleanup targets from the locked rows. The shared delete helper fires the
        -- repositories AFTER DELETE trigger, which queues Forgejo rows in the same transaction.
        SELECT array_agg(repository ORDER BY id) FILTER (WHERE git_provider = 'github'),
               array_agg(repository ORDER BY id) FILTER (WHERE git_provider = 'forgejo')
          INTO v_repository_names, v_forgejo_names
          FROM public.repositories
         WHERE id = ANY (v_repository_ids);

        PERFORM public.delete_repository_rows(v_repository_ids);

        -- Delete assignment group members
        DELETE FROM public.assignment_groups_members WHERE assignment_id = p_assignment_id;

        -- Delete assignment group invitations for this assignment's groups
        IF v_assignment_group_ids IS NOT NULL AND array_length(v_assignment_group_ids, 1) > 0 THEN
            DELETE FROM public.assignment_group_invitations
            WHERE assignment_group_id = ANY(v_assignment_group_ids);
        END IF;

        -- Delete assignment group join requests
        DELETE FROM public.assignment_group_join_request WHERE assignment_id = p_assignment_id;

        -- Delete due date exceptions before the groups: a group's exception
        -- references its group (NO ACTION).
        DELETE FROM public.assignment_due_date_exceptions WHERE assignment_id = p_assignment_id;

        -- Both hold group history. The snapshots reference their group with NO ACTION.
        DELETE FROM public.assignment_group_archive_snapshots WHERE assignment_id = p_assignment_id;
        DELETE FROM public.assignment_group_transitions WHERE assignment_id = p_assignment_id;

        -- Delete assignment groups
        DELETE FROM public.assignment_groups WHERE assignment_id = p_assignment_id;

        -- Clear rubric references in assignments before deleting rubrics
        UPDATE public.assignments
        SET grading_rubric_id = NULL,
            meta_grading_rubric_id = NULL,
            self_review_rubric_id = NULL
        WHERE id = p_assignment_id AND (
            grading_rubric_id IS NOT NULL OR
            meta_grading_rubric_id IS NOT NULL OR
            self_review_rubric_id IS NOT NULL
        );

        -- Delete rubric-related data (in dependency order)
        DELETE FROM public.rubric_checks rc
        USING public.rubric_criteria rcrit
        JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
        JOIN public.rubrics r ON rp.rubric_id = r.id
        WHERE rc.rubric_criteria_id = rcrit.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubric_criteria rcrit
        USING public.rubric_parts rp
        JOIN public.rubrics r ON rp.rubric_id = r.id
        WHERE rcrit.rubric_part_id = rp.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubric_parts rp
        USING public.rubrics r
        WHERE rp.rubric_id = r.id AND r.assignment_id = p_assignment_id;

        DELETE FROM public.rubrics WHERE assignment_id = p_assignment_id;

        -- Delete assignment handout commits (before assignment due to FK constraint)
        DELETE FROM public.assignment_handout_commits WHERE assignment_id = p_assignment_id;

        -- Delete autograder commits (before autograder due to FK constraint)
        DELETE FROM public.autograder_commits ac
        USING public.autograder a
        WHERE ac.autograder_id = a.id AND a.id = p_assignment_id;

        -- Delete autograder regression tests (before autograder due to FK constraint)
        DELETE FROM public.autograder_regression_test art
        USING public.autograder a
        WHERE art.autograder_id = a.id AND a.id = p_assignment_id;

        -- Delete autograder if exists
        DELETE FROM public.autograder WHERE id = p_assignment_id;

        -- Delete gradebook column students (before gradebook column due to FK constraint)
        IF v_gradebook_column_id IS NOT NULL THEN
            DELETE FROM public.gradebook_column_students
            WHERE gradebook_column_id = v_gradebook_column_id;
        END IF;

        -- Delete gradebook column (using the assignment's gradebook_column_id)
        DELETE FROM public.gradebook_columns
        WHERE id = (SELECT gradebook_column_id FROM public.assignments WHERE id = p_assignment_id);

        -- Finally, delete the assignment itself
        DELETE FROM public.assignments
        WHERE id = p_assignment_id AND class_id = p_class_id;

        -- GitHub targets: students, then template, then solution, deduplicated case-insensitively
        -- A Forgejo assignment's students and template are on Forgejo (handled below); its
        -- solution (grader) repo stays on GitHub (D6), so it is still a GitHub target.
        -- and limited to well-formed owner/repo names, matching collectGitHubRepoTargets in
        -- supabase/functions/assignment-delete/repositoryCleanup.ts. Malformed student names are
        -- skipped; the edge function rejects a malformed template/solution before calling.
        FOR v_target IN
            -- Parsed exactly like parseGitHubRepoFullName: trim ASCII spaces, split on '/', require
            -- exactly two parts, trim each, and require GitHub's name characters in both. "Org /
            -- repo" is Org/repo on both sides; a tab, newline or non-breaking space is invalid on
            -- both sides. Any difference would let the edge function validate a target that this
            -- loop drops or queues malformed.
            WITH raw AS (
                SELECT 'student'::text AS kind, name AS value, ord AS ord
                  FROM unnest(COALESCE(v_repository_names, ARRAY[]::text[])) WITH ORDINALITY AS u(name, ord)
                UNION ALL SELECT 'template', v_template_repo, 1000000001 WHERE v_git_provider = 'github'
                UNION ALL SELECT 'solution', v_grader_repo, 1000000002
            ), parts AS (
                SELECT kind, ord, string_to_array(btrim(value, ' '), '/') AS p
                  FROM raw WHERE btrim(value, ' ') <> ''
            ), parsed AS (
                SELECT kind, ord, btrim(p[1], ' ') AS org, btrim(p[2], ' ') AS repo
                  FROM parts WHERE cardinality(p) = 2
            ), valid AS (
                SELECT kind, ord, org, repo, org || '/' || repo AS full_name,
                       row_number() OVER (PARTITION BY lower(org || '/' || repo) ORDER BY ord) AS dup
                  FROM parsed
                 WHERE org ~ '^[A-Za-z0-9._-]+$' AND repo ~ '^[A-Za-z0-9._-]+$'
            )
            SELECT kind, full_name, org, repo
              FROM valid WHERE dup = 1 ORDER BY ord
        LOOP
            v_github_repositories := v_github_repositories
                || jsonb_build_object('kind', v_target.kind, 'full_name', v_target.full_name);
            IF p_enqueue_github_archives THEN
                -- Same debug_id shape as buildAssignmentDeleteArchiveDebugId.
                PERFORM public.enqueue_github_archive_repo(
                    p_class_id,
                    v_target.org,
                    v_target.repo,
                    format('assignment-delete-%s-%s-%s-%s', p_assignment_id, v_target.kind, v_index + 1,
                           left(regexp_replace(v_target.repo, '[^a-zA-Z0-9_.-]+', '-', 'g'), 80)),
                    -- The GitHub row is already deleted, so the host can't be read back by name.
                    p_git_provider => 'github'
                );
                v_archives_queued := v_archives_queued + 1;
            END IF;
            v_index := v_index + 1;
        END LOOP;

        -- Forgejo targets: students, then the template, in the same {kind, full_name} shape,
        -- lowercased like every Forgejo name Pawtograder stores. All of them are queued for
        -- forgejo-reconciler to archive, inside this transaction, whatever cleanup the caller
        -- then does: the queue is the guarantee and an immediate delete only an optimisation,
        -- as on GitHub. Students were queued by the trigger; ON CONFLICT makes this a no-op
        -- for them. The template is queued here (and by the assignments AFTER DELETE trigger).
        WITH raw AS (
            SELECT 'student'::text AS kind, lower(btrim(name)) AS full_name, ord
              FROM unnest(COALESCE(v_forgejo_names, ARRAY[]::text[])) WITH ORDINALITY AS u(name, ord)
            UNION ALL
            SELECT 'template', lower(btrim(v_template_repo)), 1000000001 WHERE v_git_provider = 'forgejo'
        ), valid AS (
            SELECT kind, full_name, ord,
                   row_number() OVER (PARTITION BY full_name ORDER BY ord) AS dup
              FROM raw
             WHERE full_name ~ '^[a-z0-9._-]+/[a-z0-9._-]+$'
        )
        SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', kind, 'full_name', full_name) ORDER BY ord), '[]'::jsonb)
          INTO v_forgejo_repositories
          FROM valid WHERE dup = 1;

        PERFORM public.queue_forgejo_repo_archives(
            ARRAY(SELECT p_class_id FROM jsonb_array_elements(v_forgejo_repositories)),
            ARRAY(SELECT t->>'full_name' FROM jsonb_array_elements(v_forgejo_repositories) t)
        );

        PERFORM set_config('pawtograder.allow_archived_review_delete', v_previous_exemption, true);
        PERFORM set_config('pawtograder.suppress_repo_sync', v_previous_suppress, true);

        RETURN jsonb_build_object(
            'success', true,
            'message', format('Assignment "%s" has been successfully deleted along with all related data.', v_assignment_title),
            'assignment_id', p_assignment_id,
            'class_id', p_class_id,
            'github_repositories', v_github_repositories,
            'github_archives_queued', v_archives_queued,
            'forgejo_repositories', v_forgejo_repositories,
            'handout_syncs_cancelled', v_syncs_cancelled
        );

    EXCEPTION
        WHEN OTHERS THEN
            RAISE;
    END;
END;
$function$;
