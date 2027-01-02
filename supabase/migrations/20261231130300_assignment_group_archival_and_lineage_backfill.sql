-- Backfills for assignment group archival and repository slugs (#1278, PR 1).
--
-- Runs in its own transaction WITHOUT ALTER TABLE ... DISABLE TRIGGER USER, so no long-lived
-- ACCESS EXCLUSIVE lock is held on public.assignment_groups. Instead, per-row repository sync is
-- suppressed via pawtograder.suppress_repo_sync and lifecycle-column writes are authorized via
-- pawtograder.allow_group_lifecycle_write (both reset before returning). Pass 1 computes all
-- repository-derived slugs in a temporary table and applies them in a single set-based UPDATE.
--
-- At commit time, a NOT VALID check constraint ensures all future rows have non-null repo_slug
-- without scanning the table; 20261231130400 validates it under SHARE UPDATE EXCLUSIVE, and
-- 20261231130500 promotes it to SET NOT NULL instantaneously with zero table scan.

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  v_prev_suppress text := coalesce(current_setting('pawtograder.suppress_repo_sync', true), '');
  v_prev_lifecycle text := coalesce(current_setting('pawtograder.allow_group_lifecycle_write', true), '');
  r record;
  v_prefix text;
  v_repo_name text;
  v_slug text;
  v_counter integer;
BEGIN
  PERFORM set_config('pawtograder.suppress_repo_sync', 'on', true);
  PERFORM set_config('pawtograder.allow_group_lifecycle_write', 'on', true);

  -- Pass 1: groups that have a repository keep its name. Computed into a temp table so all
  -- repository-backed groups are updated in one set-based statement (ROW EXCLUSIVE only).
  CREATE TEMP TABLE _bf_repo_slugs (
    id bigint PRIMARY KEY,
    assignment_id bigint NOT NULL,
    repo_slug text NOT NULL
  ) ON COMMIT DROP;
  CREATE INDEX _bf_repo_slugs_assignment_lower_idx ON _bf_repo_slugs (assignment_id, lower(repo_slug));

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
               WHERE o.assignment_id = r.assignment_id AND lower(o.repo_slug) = lower(v_slug))
       OR EXISTS (SELECT 1 FROM _bf_repo_slugs b
                  WHERE b.assignment_id = r.assignment_id AND lower(b.repo_slug) = lower(v_slug)) THEN
      RAISE WARNING 'Group % (id %) on assignment %: repository % has the same slug as another group''s; choosing a new slug',
        r.name, r.id, r.assignment_id, r.repository;
      CONTINUE;
    END IF;
    -- The existing repository keeps its own name either way; a new one could not be created under this one.
    IF length(v_prefix) + length(v_slug) > 100 THEN
      RAISE WARNING 'Group % (id %) on assignment %: slug "%" from repository % is too long for the current course and assignment slugs',
        r.name, r.id, r.assignment_id, v_slug, r.repository;
    END IF;
    INSERT INTO _bf_repo_slugs (id, assignment_id, repo_slug) VALUES (r.id, r.assignment_id, v_slug);
  END LOOP;

  UPDATE public.assignment_groups ag
  SET repo_slug = b.repo_slug
  FROM _bf_repo_slugs b
  WHERE ag.id = b.id;

  -- Pass 2: groups without a repository (or whose repository slug collided in Pass 1).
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

  -- Existing forks: the upstream that name matching resolves to today, before any name is reused. Handout syncs
  -- already use that match, so this does not change where a fork's updates come from. A group renamed on one of
  -- the two assignments matches nothing. Its upstream stays NULL (unknown) rather than guessed, and is looked up
  -- by name when it is next needed.
  UPDATE public.repositories repo
  SET fork_upstream_repository = up.repository
  FROM public.assignments a,
       public.assignment_groups this_ag,
       public.assignment_groups prior_ag,
       public.repositories up
  WHERE a.id = repo.assignment_id AND a.repo_mode = 'fork_from_prior_assignment'
    AND repo.fork_upstream_repository IS NULL
    AND this_ag.id = repo.assignment_group_id
    AND prior_ag.assignment_id = a.source_assignment_id AND prior_ag.name = this_ag.name
    AND up.assignment_id = a.source_assignment_id AND up.assignment_group_id = prior_ag.id;

  UPDATE public.repositories repo
  SET fork_upstream_repository = up.repository
  FROM public.assignments a, public.repositories up
  WHERE a.id = repo.assignment_id AND a.repo_mode = 'fork_from_prior_assignment'
    AND repo.fork_upstream_repository IS NULL
    AND repo.assignment_group_id IS NULL
    AND up.assignment_id = a.source_assignment_id AND up.profile_id = repo.profile_id;

  -- Groups already empty that hold submissions or due date exceptions are archived. Their members come
  -- from the audit log: everyone whose membership was deleted while the log still covers it.
  WITH emptied AS (
    UPDATE public.assignment_groups ag
    SET archived_at = now(), archived_reason = 'empty'
    WHERE ag.archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.assignment_groups_members m WHERE m.assignment_group_id = ag.id)
      AND (
        EXISTS (SELECT 1 FROM public.submissions s WHERE s.assignment_group_id = ag.id)
        OR EXISTS (SELECT 1 FROM public.submissions s JOIN public.repositories rp ON rp.id = s.repository_id
                   WHERE rp.assignment_group_id = ag.id)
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

  -- Pending invitations/requests and repository access cleanup for groups archived in this transaction.
  FOR r IN
    SELECT snap.assignment_group_id, snap.former_member_profile_ids
    FROM public.assignment_group_archive_snapshots snap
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

  PERFORM set_config('pawtograder.suppress_repo_sync', v_prev_suppress, true);
  PERFORM set_config('pawtograder.allow_group_lifecycle_write', v_prev_lifecycle, true);
END;
$$;

-- Instant metadata-only check constraint (NOT VALID skips existing rows); validated without
-- ACCESS EXCLUSIVE in 20261231130400 and promoted to SET NOT NULL without a table scan in 20261231130500.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.assignment_groups'::regclass
      AND conname = 'assignment_groups_repo_slug_not_null'
  ) THEN
    ALTER TABLE public.assignment_groups
      ADD CONSTRAINT assignment_groups_repo_slug_not_null CHECK (repo_slug IS NOT NULL) NOT VALID;
  END IF;
END;
$$;
