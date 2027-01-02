-- Publishing group splits and merges (#1278, PR 4, stage 1): publish_assignment_group_transitions.
--
-- Design: docs/adr/manage-groups-split-merge-ux.md (ADR 5). publish_assignment_group_changes, for ordinary moves,
-- is not touched. group_repo_transitions_enabled stays false, so transitions can't copy repositories yet.
--
-- LOCK ORDER. It continues the order of 20261231150000_group_split_grading_continuity.sql:
--   assignment (FOR SHARE) -> 'assignment_group_transitions' advisory lock -> every active group (by id)
--     -> 'assignment_group_name' advisory lock -> _seed_target_lock (groups by id, then students)
--     -> repositories (by id, FOR KEY SHARE) -> repository_git_leases -> repository_seed_jobs (by id)
--     -> the locks of _lock_transition_submitters
--   * Groups are locked FOR NO KEY UPDATE, as every other group writer locks them. FOR UPDATE would wait for
--     graders, who hold FOR KEY SHARE on the group of a review they write, and this transaction recalculates the
--     reviews of the groups that stay when it commits: a deadlock.
--   * The name lock comes before the target locks: a transaction that creates a group and then adds a student takes
--     them in that order.
--   * A publish has 5 seconds in all, which is below the 8-second statement timeout of a signed-in user. Each wait for a
--     lock is at most half a second, shorter than deadlock_timeout. After one that was too long, everything is given up,
--     by rolling back _publish_group_transitions_once, and tried again, so a writer that needs one of the locks held here
--     can go on. _limit_transition_lock_wait runs before every step that can wait, and at the end, and ends the publish
--     once the 5 seconds are over. So waits that each succeed can't add up to more. One statement that takes several locks
--     can pass the limit by its own waits, and is then undone.
--   * The locks of _lock_transition_submitters are waited for only briefly. There is no order that fits every other writer:
--     submission_set_active and apply_deadline_regrade lock the group and then the submitter, and inserting a
--     submission locks the submitter and then the group. Archiving needs both exclusively. So
--     _lock_transition_submitters gives all of them up when one is taken, and tries again.

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- 1. Reading the request
-- ---------------------------------------------------------------------------------------------
-- A JSON array of distinct UUIDs, sorted. An absent or null value is an empty array.
CREATE OR REPLACE FUNCTION public._transition_uuids(p_value jsonb, p_field text)
RETURNS uuid[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF p_value IS NULL OR p_value = 'null'::jsonb THEN
    RETURN '{}';
  END IF;
  IF jsonb_typeof(p_value) <> 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_value) e
    WHERE jsonb_typeof(e) <> 'string'
       OR e #>> '{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) THEN
    RAISE EXCEPTION '% must be a list of ids', p_field
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
  END IF;
  v_ids := ARRAY(SELECT DISTINCT (e #>> '{}')::uuid AS id FROM jsonb_array_elements(p_value) e ORDER BY id);
  IF cardinality(v_ids) <> jsonb_array_length(p_value) THEN
    RAISE EXCEPTION '% names the same student twice', p_field
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
  END IF;
  RETURN v_ids;
END;
$$;

-- A JSON number that is a positive bigint. NULL for an absent or null value.
CREATE OR REPLACE FUNCTION public._transition_id(p_value jsonb, p_field text)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  IF p_value IS NULL OR p_value = 'null'::jsonb THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_value) <> 'number' OR p_value #>> '{}' !~ '^[1-9][0-9]{0,17}$' THEN
    RAISE EXCEPTION '% must be a positive whole number', p_field
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
  END IF;
  RETURN (p_value #>> '{}')::bigint;
END;
$$;

-- Refuses what isn't an object and a field that isn't in p_keys: a misspelled option must not be read as one that is off.
CREATE OR REPLACE FUNCTION public._transition_check_keys(p_value jsonb, p_what text, p_keys text[])
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_key text;
BEGIN
  IF jsonb_typeof(p_value) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION '% must be an object', p_what USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_value) k WHERE k <> ALL (p_keys) ORDER BY k LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '% has no field "%"', p_what, v_key USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
  END IF;
END;
$$;

-- Checks everything about the request that does not depend on the database, and returns it in one shape: every key
-- present, ids sorted, and each destination of a source naming exactly one target. `solo_profile_ids` are the
-- students who are in no group yet, and `request_digest` is a hash of everything else but the fingerprint, which the caller
-- makes up. Raises 22023 with DETAIL 'invalid_transition', or 'batch_conflict' when two
-- transitions touch the same student, group or name.
--
-- A transition:
--   client_transition_id, request_fingerprint, transition_type
--   source_group_ids          the groups students come from
--   new_groups                [{ name, member_ids }]
--   target_group_id           an existing group, and target_member_ids, the students who join it
--   target_profile_ids        students who will work alone
--   stay_member_ids           students who stay in their source group
--   expected_source_rosters   { "<group id>": [profile ids] }, one per source group
--   expected_target_rosters   { "<group id>": [profile ids] } for target_group_id
--   expected_active_submission_ids  { "group:<id>" | "profile:<uuid>": submission id or null }, one per source group,
--                             student in no group, target group and student who will work alone
--   preview_target_shas       { "group:<id>" | "profile:<uuid>": head of the target's default branch }, for every existing group
--                             and student who will work alone that something is copied to. Null says that there was no
--                             repository, or one that isn't ready and has no head. A head that could not be read is not null:
--                             the page must ask again.
--   sources                   [{ source_repository_id, selected_sha, selection_mode, source_submission_id (with active_submission,
--                                and only then), import_mode,
--                                target_destinations: [{ new_group_index | new_group_name | target_group_id |
--                                                        target_profile_id, mode, target_branch, import_mode }] }]
--   seed_repos, trigger_submissions, cancel_incomplete_reviews, allow_replace_solo_profiles
CREATE OR REPLACE FUNCTION public._normalize_group_transitions(p_transitions jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  c_sha CONSTANT text := '^[0-9a-f]{40}$';
  t jsonb;
  v_result jsonb := '[]';
  v_key text;
  v_item jsonb;
  v_dest jsonb;
  v_type text;
  v_is_split boolean;
  v_seed boolean;
  v_trigger boolean;
  v_source_groups bigint[];
  v_target_group bigint;
  v_new_groups jsonb;
  v_name text;
  v_members uuid[];
  v_target_members uuid[];
  v_target_profiles uuid[];
  v_stay uuid[];
  v_movers uuid[];
  v_solo uuid[];
  v_replace uuid[];
  v_roster uuid[];
  v_source_members uuid[];
  v_source_rosters jsonb;
  v_target_roster uuid[];
  v_expected_keys text[];
  v_keys text[];
  v_target_keys text[];
  v_sources jsonb;
  v_source_repo bigint;
  v_import_mode text;
  v_dests jsonb;
  v_dest_group bigint;
  v_dest_profile uuid;
  v_dest_index integer;
  v_dest_key text;
  v_seen_dests text[];
  v_seen_repos bigint[];
  v_students uuid[];
  v_all_students uuid[] := '{}';
  v_all_groups bigint[] := '{}';
  v_all_names text[] := '{}';
  v_all_client_ids uuid[] := '{}';
BEGIN
  IF p_transitions IS NULL OR jsonb_typeof(p_transitions) <> 'array' OR jsonb_array_length(p_transitions) = 0 THEN
    RAISE EXCEPTION 'Name at least one transition' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
  END IF;

  FOR t IN SELECT * FROM jsonb_array_elements(p_transitions) LOOP
    PERFORM public._transition_check_keys(t, 'A transition', ARRAY[
      'client_transition_id', 'request_fingerprint', 'transition_type', 'source_group_ids', 'new_groups', 'target_group_id',
      'target_member_ids', 'target_profile_ids', 'stay_member_ids', 'expected_source_rosters', 'expected_target_rosters',
      'expected_active_submission_ids', 'preview_target_shas', 'sources', 'seed_repos', 'trigger_submissions',
      'cancel_incomplete_reviews', 'allow_replace_solo_profiles']);

    -- Identity
    IF cardinality(public._transition_uuids(jsonb_build_array(t->'client_transition_id'), 'client_transition_id')) <> 1 THEN
      RAISE EXCEPTION 'client_transition_id is required' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF jsonb_typeof(t->'request_fingerprint') IS DISTINCT FROM 'string' OR btrim(t->>'request_fingerprint') = '' THEN
      RAISE EXCEPTION 'request_fingerprint is required' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    v_type := t->>'transition_type';
    IF v_type IS NULL OR v_type NOT IN ('split_to_individuals', 'split_to_groups', 'merge_to_group', 'move_with_import') THEN
      RAISE EXCEPTION 'Unknown transition_type %', coalesce(v_type, 'null')
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    v_is_split := v_type LIKE 'split%';

    FOREACH v_key IN ARRAY ARRAY['seed_repos', 'trigger_submissions', 'cancel_incomplete_reviews'] LOOP
      IF coalesce(jsonb_typeof(t->v_key), 'null') NOT IN ('boolean', 'null') THEN
        RAISE EXCEPTION '% must be true or false', v_key USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
    END LOOP;
    v_seed := coalesce((t->>'seed_repos')::boolean, false);
    v_trigger := coalesce((t->>'trigger_submissions')::boolean, false);
    FOREACH v_key IN ARRAY ARRAY['source_group_ids', 'new_groups', 'sources'] LOOP
      IF coalesce(jsonb_typeof(t->v_key), 'null') NOT IN ('array', 'null') THEN
        RAISE EXCEPTION '% must be a list', v_key USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
    END LOOP;
    FOREACH v_key IN ARRAY ARRAY['expected_source_rosters', 'expected_target_rosters', 'expected_active_submission_ids', 'preview_target_shas'] LOOP
      IF coalesce(jsonb_typeof(t->v_key), 'null') NOT IN ('object', 'null') THEN
        RAISE EXCEPTION '% must be an object', v_key USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
    END LOOP;

    -- Groups and students
    v_source_groups := ARRAY(
      SELECT DISTINCT public._transition_id(e, 'source_group_ids') AS id
      FROM jsonb_array_elements(coalesce(nullif(t->'source_group_ids', 'null'), '[]')) e ORDER BY id
    );
    IF array_position(v_source_groups, NULL) IS NOT NULL
       OR cardinality(v_source_groups) <> jsonb_array_length(coalesce(nullif(t->'source_group_ids', 'null'), '[]')) THEN
      RAISE EXCEPTION 'source_group_ids must name each group once' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    v_target_group := public._transition_id(t->'target_group_id', 'target_group_id');
    v_target_members := public._transition_uuids(t->'target_member_ids', 'target_member_ids');
    v_target_profiles := public._transition_uuids(t->'target_profile_ids', 'target_profile_ids');
    v_stay := public._transition_uuids(t->'stay_member_ids', 'stay_member_ids');
    v_replace := public._transition_uuids(t->'allow_replace_solo_profiles', 'allow_replace_solo_profiles');
    v_movers := v_target_members || v_target_profiles;
    v_new_groups := '[]';
    FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(nullif(t->'new_groups', 'null'), '[]')) LOOP
      PERFORM public._transition_check_keys(v_item, 'A new group', ARRAY['name', 'member_ids']);
      -- The rules of publish_assignment_group_changes.
      v_name := CASE WHEN jsonb_typeof(v_item->'name') = 'string' THEN btrim(v_item->>'name') END;
      IF coalesce(v_name, '') = '' THEN
        RAISE EXCEPTION 'Group name cannot be empty' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_group_name';
      ELSIF length(v_name) > 36 THEN
        RAISE EXCEPTION 'Group name "%" is too long (max 36 chars)', v_name USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_group_name';
      ELSIF v_name !~ '^[a-zA-Z0-9_-]+$' THEN
        RAISE EXCEPTION 'Group name "%" must be alphanumeric, hyphens, or underscores', v_name
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_group_name';
      END IF;
      v_members := public._transition_uuids(v_item->'member_ids', 'member_ids');
      IF v_members = '{}' THEN
        RAISE EXCEPTION 'New group "%" has no members', v_name USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      IF lower(v_name) = ANY (v_all_names) THEN
        RAISE EXCEPTION 'Two new groups are named "%"', v_name USING ERRCODE = 'invalid_parameter_value', DETAIL = 'batch_conflict';
      END IF;
      v_all_names := v_all_names || lower(v_name);
      v_movers := v_movers || v_members;
      v_new_groups := v_new_groups || jsonb_build_object('name', v_name, 'member_ids', to_jsonb(v_members));
    END LOOP;

    -- What each type may do
    IF v_movers = '{}' THEN
      RAISE EXCEPTION 'The transition moves nobody' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF (v_target_group IS NULL) <> (v_target_members = '{}') THEN
      RAISE EXCEPTION 'target_group_id and target_member_ids go together' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF v_target_group = ANY (v_source_groups) THEN
      RAISE EXCEPTION 'Group % can''t be both a source and the target', v_target_group
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF v_is_split THEN
      IF cardinality(v_source_groups) <> 1 OR v_target_group IS NOT NULL
         OR (v_type = 'split_to_individuals' AND v_new_groups <> '[]')
         OR (v_type = 'split_to_groups' AND v_new_groups = '[]') THEN
        RAISE EXCEPTION 'A split takes one group apart, into %',
          CASE v_type WHEN 'split_to_groups' THEN 'new groups' ELSE 'students who work alone' END
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
    ELSIF v_target_profiles <> '{}' OR jsonb_array_length(v_new_groups) + (v_target_group IS NOT NULL)::integer <> 1 THEN
      RAISE EXCEPTION 'A merge or move has one target group, new or existing'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    ELSIF v_type = 'merge_to_group'
          AND (v_stay <> '{}' OR cardinality(v_source_groups) + (v_target_group IS NOT NULL)::integer < 2) THEN
      RAISE EXCEPTION 'A merge combines at least two whole groups' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;

    -- Rosters. Everyone in a source group goes somewhere.
    v_source_rosters := '{}';
    v_source_members := '{}';
    FOR v_key, v_item IN SELECT e.key, e.value FROM jsonb_each(coalesce(nullif(t->'expected_source_rosters', 'null'), '{}')) e LOOP
      IF v_key <> ALL (ARRAY(SELECT g::text FROM unnest(v_source_groups) g)) THEN
        RAISE EXCEPTION 'expected_source_rosters names group %, which is not a source', v_key
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      v_roster := public._transition_uuids(v_item, 'expected_source_rosters');
      IF v_type = 'merge_to_group' AND v_roster = '{}' THEN
        RAISE EXCEPTION 'Group % has no members to merge', v_key USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      -- Otherwise the work of a group that stays as it is could be handed to others, or an empty group be dissolved.
      IF NOT v_roster && v_movers THEN
        RAISE EXCEPTION 'Nobody moves out of group %, so it is not a source', v_key
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      v_source_rosters := v_source_rosters || jsonb_build_object(v_key, to_jsonb(v_roster));
      v_source_members := v_source_members || v_roster;
    END LOOP;
    IF (SELECT count(*) FROM jsonb_object_keys(v_source_rosters)) <> cardinality(v_source_groups) THEN
      RAISE EXCEPTION 'expected_source_rosters needs the members of every source group'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(coalesce(nullif(t->'expected_target_rosters', 'null'), '{}')) LOOP
      IF v_key IS DISTINCT FROM v_target_group::text THEN
        RAISE EXCEPTION 'expected_target_rosters names group %, which is not the target', v_key
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
    END LOOP;
    IF v_target_group IS NOT NULL AND NOT coalesce(t->'expected_target_rosters' ? v_target_group::text, false) THEN
      RAISE EXCEPTION 'expected_target_rosters needs the members of the target group'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    v_target_roster := public._transition_uuids(t->'expected_target_rosters'->(v_target_group::text), 'expected_target_rosters');

    IF EXISTS (SELECT 1 FROM unnest(v_movers || v_stay || v_target_roster) s GROUP BY s HAVING count(*) > 1)
       OR EXISTS (SELECT 1 FROM unnest(v_source_members || v_target_roster) s GROUP BY s HAVING count(*) > 1) THEN
      RAISE EXCEPTION 'A student is in two places in this transition' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_source_members) s WHERE s <> ALL (v_movers || v_stay)) THEN
      RAISE EXCEPTION 'Every member of a source group must be given a new group, work alone, or stay'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'unaccounted_members';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_stay || v_target_profiles) s WHERE s <> ALL (v_source_members)) THEN
      RAISE EXCEPTION 'Only a member of a source group can stay in it or leave it to work alone'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF v_replace <> '{}' AND NOT v_replace <@ v_target_profiles THEN
      RAISE EXCEPTION 'allow_replace_solo_profiles names a student who will not work alone'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    v_solo := ARRAY(SELECT s FROM unnest(v_movers) s WHERE s <> ALL (v_source_members) ORDER BY s);
    IF v_solo <> '{}' AND v_type <> 'move_with_import' THEN
      RAISE EXCEPTION 'Only a move can take students who are in no source group'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;

    -- Active submissions: of everyone the work comes from and everyone it goes to
    v_target_keys := array_remove(ARRAY['group:' || v_target_group], NULL) || ARRAY(SELECT 'profile:' || p FROM unnest(v_target_profiles) p);
    v_expected_keys := ARRAY(SELECT 'group:' || g FROM unnest(v_source_groups) g) || ARRAY(SELECT 'profile:' || p FROM unnest(v_solo) p)
      || v_target_keys;
    v_keys := ARRAY(SELECT jsonb_object_keys(coalesce(nullif(t->'expected_active_submission_ids', 'null'), '{}')));
    IF NOT (v_keys <@ v_expected_keys AND v_keys @> v_expected_keys) THEN
      RAISE EXCEPTION 'expected_active_submission_ids must have exactly these keys: %', array_to_string(v_expected_keys, ', ')
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    PERFORM public._transition_id(e.value, 'expected_active_submission_ids') FROM jsonb_each(t->'expected_active_submission_ids') e;
    FOR v_key, v_item IN SELECT e.key, e.value FROM jsonb_each(coalesce(nullif(t->'preview_target_shas', 'null'), '{}')) e LOOP
      IF v_key <> ALL (v_target_keys) OR (v_item <> 'null' AND (jsonb_typeof(v_item) <> 'string' OR v_item #>> '{}' !~ c_sha)) THEN
        RAISE EXCEPTION 'preview_target_shas: "%" must be an existing target with a full commit SHA', v_key
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
    END LOOP;

    -- What is copied
    v_sources := '[]';
    v_seen_dests := '{}';
    v_seen_repos := '{}';
    IF v_seed <> (jsonb_array_length(coalesce(nullif(t->'sources', 'null'), '[]')) > 0) THEN
      RAISE EXCEPTION 'seed_repos needs sources, and sources need seed_repos'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    IF v_trigger AND NOT (v_seed AND v_is_split) THEN
      RAISE EXCEPTION 'Submissions can only be started for a split that copies repositories: an import leaves the default branch as it is'
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
    END IF;
    FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(nullif(t->'sources', 'null'), '[]')) LOOP
      PERFORM public._transition_check_keys(v_item, 'A source', ARRAY[
        'source_repository_id', 'selected_sha', 'selection_mode', 'source_submission_id', 'import_mode', 'target_destinations']);
      v_source_repo := public._transition_id(v_item->'source_repository_id', 'source_repository_id');
      IF v_source_repo IS NULL OR v_source_repo = ANY (v_seen_repos) THEN
        RAISE EXCEPTION 'sources must name each source_repository_id once' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      v_seen_repos := v_seen_repos || v_source_repo;
      IF jsonb_typeof(v_item->'selected_sha') IS DISTINCT FROM 'string' OR v_item->>'selected_sha' !~ c_sha THEN
        RAISE EXCEPTION 'selected_sha must be 40 lowercase hex characters' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      IF coalesce(v_item->>'selection_mode', '') NOT IN ('active_submission', 'default_branch_head') THEN
        RAISE EXCEPTION 'selection_mode must be active_submission or default_branch_head'
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      IF v_item->>'selection_mode' = 'active_submission'
         AND public._transition_id(v_item->'source_submission_id', 'source_submission_id') IS NULL THEN
        RAISE EXCEPTION 'active_submission needs source_submission_id' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      ELSIF v_item->>'selection_mode' = 'default_branch_head' AND v_item->>'source_submission_id' IS NOT NULL THEN
        -- Which submission is active belongs in expected_active_submission_ids. This commit can be newer.
        RAISE EXCEPTION 'default_branch_head takes no source_submission_id' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;
      IF jsonb_typeof(v_item->'target_destinations') IS DISTINCT FROM 'array' OR v_item->'target_destinations' = '[]' THEN
        RAISE EXCEPTION 'Every source needs target_destinations' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
      END IF;

      v_dests := '[]';
      FOR v_dest IN SELECT * FROM jsonb_array_elements(v_item->'target_destinations') LOOP
        PERFORM public._transition_check_keys(v_dest, 'A destination', ARRAY[
          'new_group_index', 'new_group_name', 'target_group_id', 'target_profile_id', 'mode', 'target_branch', 'import_mode']);
        IF num_nonnulls(v_dest->>'new_group_index', v_dest->>'new_group_name',
                        v_dest->>'target_group_id', v_dest->>'target_profile_id') <> 1 THEN
          RAISE EXCEPTION 'A destination names one of new_group_index, new_group_name, target_group_id and target_profile_id'
            USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        IF v_dest->>'new_group_index' IS NOT NULL
           AND (jsonb_typeof(v_dest->'new_group_index') <> 'number' OR v_dest->>'new_group_index' !~ '^(0|[1-9][0-9]{0,8})$')
           OR coalesce(jsonb_typeof(v_dest->'new_group_name'), 'null') NOT IN ('string', 'null') THEN
          RAISE EXCEPTION 'new_group_index must be a whole number, and new_group_name a string'
            USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        v_dest_index := NULL;
        v_dest_group := public._transition_id(v_dest->'target_group_id', 'target_group_id');
        v_dest_profile := NULL;
        IF v_dest->>'target_profile_id' IS NOT NULL THEN
          v_dest_profile := (public._transition_uuids(jsonb_build_array(v_dest->'target_profile_id'), 'target_profile_id'))[1];
        ELSIF v_dest_group IS NULL THEN
          SELECT (g.ord - 1)::integer INTO v_dest_index
          FROM jsonb_array_elements(v_new_groups) WITH ORDINALITY g(value, ord)
          WHERE lower(g.value->>'name') = lower(btrim(v_dest->>'new_group_name')) OR (g.ord - 1)::text = v_dest->>'new_group_index';
        END IF;
        IF v_dest_index IS NULL AND v_dest_group IS DISTINCT FROM v_target_group
           OR v_dest_index IS NULL AND v_dest_group IS NULL AND NOT coalesce(v_dest_profile = ANY (v_target_profiles), false) THEN
          RAISE EXCEPTION 'A destination is not a target of this transition' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        IF v_dest->>'mode' IS DISTINCT FROM (CASE WHEN v_is_split THEN 'seed_main' ELSE 'import_branch' END) THEN
          RAISE EXCEPTION 'mode must be seed_main for a split and import_branch for a merge or move'
            USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        v_import_mode := coalesce(v_dest->>'import_mode', v_item->>'import_mode', 'merge_base');
        IF v_import_mode NOT IN ('merge_base', 'orphan_branch') OR (v_is_split AND v_import_mode <> 'merge_base') THEN
          RAISE EXCEPTION 'import_mode % is not valid here', v_import_mode USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        -- validateTransitionBranch in _shared/gitSync/validate.ts. import/split-job-* is for protected branches.
        IF v_dest->>'target_branch' IS NOT NULL
           AND (v_is_split OR v_dest->>'target_branch' !~ '^import/[a-z0-9]([a-z0-9-]{0,118}[a-z0-9])?$'
                OR v_dest->>'target_branch' LIKE 'import/split-job-%') THEN
          RAISE EXCEPTION 'target_branch must be import/<lowercase letters, digits and dashes>, for an import'
            USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        -- A split target starts from one source. Imports from different sources can share a target.
        v_dest_key := coalesce('new:' || v_dest_index, 'group:' || v_dest_group, 'profile:' || v_dest_profile)
          || CASE WHEN v_is_split THEN '' ELSE ':' || v_source_repo END;
        v_key := coalesce('group:' || v_dest_group, 'profile:' || v_dest_profile);
        IF v_key IS NOT NULL AND NOT coalesce(t->'preview_target_shas' ? v_key, false) THEN
          RAISE EXCEPTION 'preview_target_shas needs "%": the head of its default branch, or null when it has no repository or one that isn''t ready', v_key
            USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        IF v_dest_key = ANY (v_seen_dests) THEN
          RAISE EXCEPTION 'A target is named twice in target_destinations' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_transition';
        END IF;
        v_seen_dests := v_seen_dests || v_dest_key;
        v_dests := v_dests || jsonb_build_object(
          'new_group_index', v_dest_index, 'target_group_id', v_dest_group, 'target_profile_id', v_dest_profile,
          'mode', v_dest->>'mode', 'import_mode', v_import_mode, 'target_branch', v_dest->>'target_branch');
      END LOOP;
      v_sources := v_sources || jsonb_build_object(
        'source_repository_id', v_source_repo, 'selected_sha', v_item->>'selected_sha', 'selection_mode', v_item->>'selection_mode',
        'source_submission_id', public._transition_id(v_item->'source_submission_id', 'source_submission_id'),
        'target_destinations', v_dests);
    END LOOP;

    -- Against the transitions before it
    v_students := ARRAY(SELECT DISTINCT s FROM unnest(v_movers || v_source_members || v_target_roster) s);
    IF (t->>'client_transition_id')::uuid = ANY (v_all_client_ids) THEN
      RAISE EXCEPTION 'Two transitions have the same client_transition_id' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'batch_conflict';
    ELSIF v_students && v_all_students THEN
      RAISE EXCEPTION 'Two transitions name the same student' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'batch_conflict';
    ELSIF array_remove(v_source_groups || v_target_group, NULL) && v_all_groups THEN
      RAISE EXCEPTION 'Two transitions name the same group' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'batch_conflict';
    END IF;
    v_all_client_ids := v_all_client_ids || (t->>'client_transition_id')::uuid;
    v_all_students := v_all_students || v_students;
    v_all_groups := v_all_groups || array_remove(v_source_groups || v_target_group, NULL);

    v_result := v_result || jsonb_build_object(
      'client_transition_id', (t->>'client_transition_id')::uuid,
      'request_fingerprint', t->>'request_fingerprint',
      'transition_type', v_type,
      'source_group_ids', to_jsonb(v_source_groups),
      'new_groups', v_new_groups,
      'target_group_id', v_target_group,
      'target_member_ids', to_jsonb(v_target_members),
      'target_profile_ids', to_jsonb(v_target_profiles),
      'stay_member_ids', to_jsonb(v_stay),
      'mover_ids', to_jsonb(ARRAY(SELECT m FROM unnest(v_movers) m ORDER BY m)),
      'solo_profile_ids', to_jsonb(v_solo),
      'expected_source_rosters', v_source_rosters,
      'expected_target_roster', to_jsonb(v_target_roster),
      'expected_active_submission_ids', t->'expected_active_submission_ids',
      'preview_target_shas', coalesce(nullif(t->'preview_target_shas', 'null'), '{}'),
      'allow_replace_solo_profiles', to_jsonb(v_replace),
      'sources', v_sources,
      'seed_repos', v_seed,
      'trigger_submissions', v_trigger,
      'cancel_incomplete_reviews', coalesce((t->>'cancel_incomplete_reviews')::boolean, false)
    );
  END LOOP;
  RETURN (
    SELECT jsonb_agg(p.value || jsonb_build_object('request_digest', encode(sha256(convert_to((p.value - 'request_fingerprint')::text, 'UTF8')), 'hex')) ORDER BY p.ord)
    FROM jsonb_array_elements(v_result) WITH ORDINALITY p(value, ord)
  );
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Helpers of the publish
-- ---------------------------------------------------------------------------------------------
-- The submission that decides a submitter's grade. Pass the group or the student.
CREATE OR REPLACE FUNCTION public._transition_active_submission_id(p_assignment_id bigint, p_group_id bigint, p_profile_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id FROM public.submissions s
  WHERE s.assignment_id = p_assignment_id
    AND ((p_group_id IS NOT NULL AND s.assignment_group_id = p_group_id)
         OR (p_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = p_profile_id))
    AND s.is_active AND NOT s.is_staged AND NOT s.is_not_graded
  ORDER BY s.id DESC
  LIMIT 1;
$$;

-- Call it before each step that can wait for a lock. Limits each wait to what is left until p_deadline, and to half a
-- second, which is less than deadlock_timeout. Once p_deadline has passed, it raises 55P03 'busy', also when every lock so
-- far was free or came in time. The limit lasts until the function with a SET lock_timeout that called this ends.
CREATE OR REPLACE FUNCTION public._limit_transition_lock_wait(p_deadline timestamptz)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_remaining_ms numeric := extract(epoch FROM (p_deadline - clock_timestamp())) * 1000;
BEGIN
  IF v_remaining_ms <= 0 THEN
    RAISE EXCEPTION 'Transition publish timed out waiting for locks' USING ERRCODE = '55P03', DETAIL = 'busy';
  END IF;
  PERFORM set_config('lock_timeout', least(500, ceil(v_remaining_ms))::integer || 'ms', true);
END;
$$;

-- Takes the locks that keep the active submissions of p_group_ids and p_profile_ids as they are, and the ones that
-- archiving p_emptied_group_ids needs: the group FOR UPDATE, which waits for everyone who writes one of its reviews,
-- its invitations and open join requests, and with p_cancel_reviews its unfinished review assignments. Also the ones
-- that the deferred membership triggers take when this commits: the reviews of every group, and the gradebook rows of
-- p_student_ids (the keys of enqueue_gradebook_row_recalculation_batch). A grader holds a review while they wait for
-- its students' gradebook rows, so this can't hold those rows and then wait for the review. Other writers
-- take these in different orders (see the top of this file). Each is waited for 5 ms; then all of them are given up,
-- by rolling back to the start of the block, and the whole set is tried again, for a second and not after p_deadline. Then the
-- caller gives up its own locks too.
CREATE OR REPLACE FUNCTION public._lock_transition_submitters(
  p_assignment_id bigint, p_group_ids bigint[], p_profile_ids uuid[], p_student_ids uuid[], p_emptied_group_ids bigint[],
  p_cancel_reviews boolean, p_deadline timestamptz
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_give_up_at timestamptz := least(p_deadline, clock_timestamp() + interval '1 second');
  v_group_id bigint;
  v_profile_id uuid;
  v_key bigint;
BEGIN
  LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '5ms', true);
      FOR v_group_id IN SELECT g FROM unnest(p_group_ids) g ORDER BY g LOOP
        PERFORM public._lock_seed_submitter(p_assignment_id, v_group_id, NULL);
        -- create_manual_submission_internal takes this one and then the submitter's counter.
        PERFORM pg_advisory_xact_lock(hashtextextended(format('create_manual_submission:%s:%s:', p_assignment_id, v_group_id), 0));
      END LOOP;
      FOR v_profile_id IN SELECT p FROM unnest(p_profile_ids) p ORDER BY p LOOP
        PERFORM public._lock_seed_submitter(p_assignment_id, NULL, v_profile_id);
      END LOOP;
      PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = ANY (p_emptied_group_ids) ORDER BY ag.id FOR UPDATE;
      PERFORM 1 FROM public.assignment_group_invitations i
      WHERE i.assignment_group_id = ANY (p_emptied_group_ids) ORDER BY i.id FOR UPDATE;
      PERFORM 1 FROM public.assignment_group_join_request r
      WHERE r.assignment_group_id = ANY (p_emptied_group_ids) AND r.status = 'pending' ORDER BY r.id FOR UPDATE;
      IF p_cancel_reviews THEN
        PERFORM 1 FROM public.review_assignments ra
        JOIN public.submissions s ON s.id = ra.submission_id
        WHERE s.assignment_group_id = ANY (p_emptied_group_ids) AND ra.completed_at IS NULL
        ORDER BY ra.id FOR UPDATE OF ra;
      END IF;
      PERFORM 1 FROM public.submission_reviews sr
      JOIN public.submissions s ON s.id = sr.submission_id
      WHERE s.assignment_group_id = ANY (p_group_ids)
      ORDER BY sr.id FOR UPDATE OF sr;
      FOR v_key IN
        SELECT hashtextextended(k.class_id || ':' || k.gradebook_id || ':' || k.student_id || ':' || p.is_private::text, 42)
        FROM (
          SELECT DISTINCT gc.class_id, gc.gradebook_id, s.student_id
          FROM public.gradebook_columns gc CROSS JOIN unnest(p_student_ids) s(student_id)
          WHERE gc.class_id = (SELECT a.class_id FROM public.assignments a WHERE a.id = p_assignment_id)
            AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[p_assignment_id])
        ) k CROSS JOIN (VALUES (false), (true)) p(is_private)
        ORDER BY k.class_id, k.gradebook_id, k.student_id, p.is_private
      LOOP
        PERFORM pg_advisory_xact_lock(v_key);
      END LOOP;
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      NULL;
    END;
    IF clock_timestamp() > v_give_up_at THEN
      RAISE EXCEPTION 'Someone is submitting to or grading one of these groups right now. Try again in a minute.'
        USING ERRCODE = 'lock_not_available', DETAIL = 'busy';
    END IF;
    PERFORM pg_sleep(0.03 + random() * 0.05);
  END LOOP;
END;
$$;

-- The branch an import goes to. The same as importBranchFor in _shared/gitSync/seedRepo.ts.
CREATE OR REPLACE FUNCTION public._seed_import_branch(p_source_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT 'import/' || CASE WHEN slug = '' THEN 'source' WHEN slug LIKE 'split-job-%' THEN 'student-' || slug ELSE slug END
  FROM (
    SELECT btrim(left(regexp_replace(lower(normalize(coalesce(p_source_name, ''), NFKD)), '[^a-z0-9]+', '-', 'g'), 80), '-') AS slug
  ) s;
$$;

-- Queues the creation of a new group's GitHub repository. As in publish_assignment_group_changes: nothing when there
-- is nothing to create it from, and nothing before the release, which creates it. The repository starts without
-- students; the permission sync that follows adds them.
CREATE OR REPLACE FUNCTION public._enqueue_repo_for_new_assignment_group(p_group_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v record;
  v_source_repo text;
BEGIN
  SELECT ag.name, ag.repo_slug, ag.class_id, ag.assignment_id, c.slug AS course_slug, c.github_org, a.slug AS assignment_slug,
         a.template_repo, a.latest_template_sha, a.repo_mode, a.source_assignment_id, a.release_date, a.git_provider,
         jsonb_build_object(
           'blockForcePush', coalesce(a.protect_block_force_push, true),
           'requirePullRequest', coalesce(a.protect_require_pull_request, false),
           'requiredReviewers', coalesce(a.protect_required_reviewers, 0)
         ) AS branch_protection
  INTO STRICT v
  FROM public.assignment_groups ag
  JOIN public.assignments a ON a.id = ag.assignment_id
  JOIN public.classes c ON c.id = ag.class_id
  WHERE ag.id = p_group_id;

  IF v.git_provider <> 'github' OR v.github_org IS NULL OR v.repo_mode IN ('none', 'no_submission')
     OR (v.release_date > now() AND v.repo_mode <> 'fork_from_prior_assignment') THEN
    RETURN;
  END IF;
  v_source_repo := v.template_repo;
  IF v.repo_mode = 'fork_from_prior_assignment' THEN
    SELECT r.repository INTO v_source_repo
    FROM public.repositories r
    JOIN public.assignment_groups ag ON ag.id = r.assignment_group_id
    WHERE r.assignment_id = v.source_assignment_id AND ag.name = v.name AND ag.archived_at IS NULL
      AND (r.is_github_ready OR r.creation_error IS NULL)
    LIMIT 1;
  END IF;
  IF public.repo_source_name(v_source_repo) IS NULL THEN
    RETURN;
  END IF;
  PERFORM public.enqueue_github_create_repo(
    v.class_id, v.github_org, v.course_slug || '-' || v.assignment_slug || '-group-' || v.repo_slug,
    coalesce(v.template_repo, v_source_repo), v.course_slug, '{}'::text[], false, 'group-transition-create-' || p_group_id,
    v.assignment_id, NULL::uuid, p_group_id, v.latest_template_sha,
    CASE WHEN v.repo_mode = 'template_only_staff' THEN 'template' ELSE 'fork' END, v_source_repo, v.branch_protection, NULL
  );
END;
$$;

-- From 20261112120100_forgejo_reconciler.sql. Now a transaction can put its kicks off: with pawtograder.forgejo_kick =
-- 'deferred' a kick only sets it to 'pending', and whoever put them off kicks once at the end. The rows that say what the
-- reconciler has to do (revocations, and repositories that aren't ready) are written as before. Losing a kick is safe in any
-- case: it is best effort, never fails the write that caused it, and forgejo-reconciler also runs on a schedule.
CREATE OR REPLACE FUNCTION public.kick_forgejo_reconciler()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_setting('pawtograder.forgejo_kick', true) IN ('deferred', 'pending') THEN
    PERFORM set_config('pawtograder.forgejo_kick', 'pending', true);
    RETURN;
  END IF;
  PERFORM public.invoke_forgejo_reconciler_background_task();
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'forgejo-reconciler kick skipped: %', SQLERRM;
END;
$$;
REVOKE ALL ON FUNCTION public.kick_forgejo_reconciler() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public._transition_uuids(jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._transition_id(jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._transition_check_keys(jsonb, text, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._limit_transition_lock_wait(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._normalize_group_transitions(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._transition_active_submission_id(bigint, bigint, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._lock_transition_submitters(bigint, bigint[], uuid[], uuid[], bigint[], boolean, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._seed_import_branch(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._enqueue_repo_for_new_assignment_group(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._transition_uuids(jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._transition_id(jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._transition_check_keys(jsonb, text, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION public._limit_transition_lock_wait(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public._normalize_group_transitions(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public._transition_active_submission_id(bigint, bigint, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._lock_transition_submitters(bigint, bigint[], uuid[], uuid[], bigint[], boolean, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public._seed_import_branch(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._enqueue_repo_for_new_assignment_group(bigint) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. publish_assignment_group_transitions
-- ---------------------------------------------------------------------------------------------
-- One try of publish_assignment_group_transitions, which checked who is asking. p_plan is what _normalize_group_transitions
-- returned. Raises 55P03 or 40P01 when a lock could not be had; the caller then tries again.
CREATE OR REPLACE FUNCTION public._publish_group_transitions_once(
  p_class_id bigint, p_assignment_id bigint, p_plan jsonb, p_actor_user_id uuid, p_actor_profile_id uuid, p_deadline timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_plan jsonb := p_plan;
  v_assignment record;
  v_found integer;
  v_matching integer;
  v_results jsonb := '[]';
  v_result jsonb;
  t jsonb;
  v_index integer;
  v_item jsonb;
  v_dest jsonb;
  v_key text;
  v_value text;
  v_name text;
  v_group record;
  v_repo record;
  v_target_repo record;
  v_submission record;
  v_group_id bigint;
  v_profile_id uuid;
  v_ids bigint[];
  v_recipients uuid[];
  v_live uuid[];
  v_source_group_ids bigint[];
  v_target_group_ids bigint[];
  v_emptied_group_ids bigint[];
  v_mover_ids uuid[];
  v_student_ids uuid[];
  v_solo_ids uuid[];
  v_new_solo_ids uuid[];
  v_existing_solo_repos bigint[];
  v_new_group_ids bigint[] := '{}';
  v_created jsonb;
  v_snapshots jsonb;
  v_transition_id bigint;
  v_repository_id bigint;
  v_leased_until timestamptz;
  v_job_id bigint;
  v_job_ids bigint[];
  v_archived bigint[];
  v_deleted bigint[];
  v_branch text;
  v_preview_sha text;
  v_status text;
  v_outcome text;
  v_reviews integer;
  v_count integer;
  v_previous_suppress text;
  v_kick boolean;
BEGIN
  -- 1. Locks, part 1. The advisory lock orders two publishes of one assignment even when it has no groups yet, so the
  -- second sees the first one's transitions.
  PERFORM public._limit_transition_lock_wait(p_deadline);
  SELECT a.group_config::text AS group_config, a.repo_mode::text AS repo_mode, a.submission_mode::text AS submission_mode,
         a.git_provider, a.release_date, a.autograder_points
  INTO v_assignment
  FROM public.assignments a WHERE a.id = p_assignment_id AND a.class_id = p_class_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment % not found in class %', p_assignment_id, p_class_id USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM public._limit_transition_lock_wait(p_deadline);
  PERFORM pg_advisory_xact_lock(hashtextextended('assignment_group_transitions:' || p_assignment_id, 0));

  -- 2. Published before? The digest catches a plan that was changed under the same fingerprint.
  SELECT count(*), count(*) FILTER (WHERE agt.request_fingerprint = p.value->>'request_fingerprint'
                                      AND agt.options->>'_request_digest' = p.value->>'request_digest'),
         jsonb_agg(agt.options->'result' ORDER BY p.ord)
  INTO v_found, v_matching, v_results
  FROM jsonb_array_elements(v_plan) WITH ORDINALITY p(value, ord)
  JOIN public.assignment_group_transitions agt
    ON agt.assignment_id = p_assignment_id AND agt.client_transition_id = (p.value->>'client_transition_id')::uuid;
  IF v_found > 0 THEN
    IF v_matching < jsonb_array_length(v_plan) THEN
      RAISE EXCEPTION 'These changes were already published, with a different plan. Reload the page.'
        USING ERRCODE = 'unique_violation', DETAIL = 'idempotency_conflict';
    END IF;
    RETURN jsonb_build_object('idempotent_replay', true, 'transitions', v_results);
  END IF;
  v_results := '[]';

  -- 3. What the assignment allows
  IF v_assignment.group_config = 'individual' THEN
    RAISE EXCEPTION 'This assignment has no groups' USING ERRCODE = 'invalid_parameter_value', DETAIL = 'groups_not_enabled';
  ELSIF v_assignment.group_config = 'groups'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_plan) p WHERE p->'target_profile_ids' <> '[]') THEN
    RAISE EXCEPTION 'Every student on this assignment must be in a group, so nobody can be split off to work alone'
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'individual_target_not_allowed';
  END IF;
  IF v_plan @> '[{"seed_repos": true}]' THEN
    IF NOT public._group_repo_transitions_enabled() THEN
      RAISE EXCEPTION 'Copying repositories for group splits and merges is turned off'
        USING ERRCODE = 'insufficient_privilege', DETAIL = 'group_repo_transitions_disabled';
    ELSIF v_assignment.repo_mode NOT IN ('template_only_staff', 'template_with_student_forks') THEN
      RAISE EXCEPTION 'Repositories can''t be copied on an assignment with repo_mode %', v_assignment.repo_mode
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'repo_mode_unsupported';
    ELSIF v_plan @> '[{"trigger_submissions": true}]' AND v_assignment.submission_mode <> 'push' THEN
      RAISE EXCEPTION 'Submissions can''t be started for an assignment with submission_mode %', v_assignment.submission_mode
        USING ERRCODE = 'invalid_parameter_value', DETAIL = 'submission_mode_unsupported';
    END IF;
  END IF;

  -- 4. Locks, part 2. One row at a time, because the limit is for each wait and not for a statement.
  v_source_group_ids := ARRAY(SELECT g::bigint FROM jsonb_array_elements(v_plan) p, jsonb_array_elements_text(p->'source_group_ids') g ORDER BY 1);
  v_target_group_ids := ARRAY(SELECT (p->>'target_group_id')::bigint FROM jsonb_array_elements(v_plan) p WHERE p->>'target_group_id' IS NOT NULL ORDER BY 1);
  v_mover_ids := ARRAY(SELECT m::uuid FROM jsonb_array_elements(v_plan) p, jsonb_array_elements_text(p->'mover_ids') m ORDER BY 1);
  v_solo_ids := ARRAY(SELECT m::uuid FROM jsonb_array_elements(v_plan) p, jsonb_array_elements_text(p->'solo_profile_ids') m ORDER BY 1);
  v_new_solo_ids := ARRAY(SELECT m::uuid FROM jsonb_array_elements(v_plan) p, jsonb_array_elements_text(p->'target_profile_ids') m ORDER BY 1);

  FOR v_group_id IN
    SELECT ag.id FROM public.assignment_groups ag
    WHERE ag.assignment_id = p_assignment_id AND ag.class_id = p_class_id AND ag.archived_at IS NULL ORDER BY ag.id
  LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM 1 FROM public.assignment_groups ag WHERE ag.id = v_group_id FOR NO KEY UPDATE;
  END LOOP;
  PERFORM public._limit_transition_lock_wait(p_deadline);
  PERFORM pg_advisory_xact_lock(hashtextextended(format('assignment_group_name:%s', p_assignment_id), 0));
  FOR v_group_id IN SELECT g FROM unnest(v_source_group_ids || v_target_group_ids) g ORDER BY g LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM public._seed_target_lock(p_assignment_id, v_assignment.git_provider, v_group_id, NULL);
  END LOOP;
  FOREACH v_profile_id IN ARRAY v_mover_ids LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM public._seed_target_lock(p_assignment_id, v_assignment.git_provider, NULL, v_profile_id);
  END LOOP;
  v_ids := ARRAY(
    SELECT r.id FROM public.repositories r
    WHERE r.assignment_id = p_assignment_id
      AND (r.assignment_group_id = ANY (v_source_group_ids || v_target_group_ids)
           OR (r.assignment_group_id IS NULL AND r.profile_id = ANY (v_mover_ids)))
    ORDER BY r.id
  );
  FOREACH v_repository_id IN ARRAY v_ids LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM 1 FROM public.repositories r WHERE r.id = v_repository_id FOR KEY SHARE;
  END LOOP;

  -- 5. Who is in which group. The locks above keep this as it is.
  FOR t IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
    FOR v_group_id IN
      SELECT g::bigint FROM jsonb_array_elements_text(t->'source_group_ids') g
      UNION ALL SELECT (t->>'target_group_id')::bigint WHERE t->>'target_group_id' IS NOT NULL
    LOOP
      SELECT ag.name, ag.archived_at INTO v_group FROM public.assignment_groups ag
      WHERE ag.id = v_group_id AND ag.assignment_id = p_assignment_id AND ag.class_id = p_class_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Group % does not belong to assignment %', v_group_id, p_assignment_id
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'group_not_found';
      ELSIF v_group.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'Group "%" was archived. Reload the page.', v_group.name USING ERRCODE = 'raise_exception', DETAIL = 'stale_preview';
      END IF;
      v_live := ARRAY(SELECT m.profile_id FROM public.assignment_groups_members m WHERE m.assignment_group_id = v_group_id ORDER BY m.profile_id);
      IF to_jsonb(v_live) <> coalesce(t->'expected_source_rosters'->(v_group_id::text), t->'expected_target_roster') THEN
        RAISE EXCEPTION 'The members of group "%" have changed. Reload the page.', v_group.name
          USING ERRCODE = 'raise_exception', DETAIL = 'stale_preview';
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM public.assignment_groups_members m
               WHERE m.assignment_id = p_assignment_id
                 AND m.profile_id IN (SELECT s::uuid FROM jsonb_array_elements_text(t->'solo_profile_ids') s)) THEN
      RAISE EXCEPTION 'A student has joined a group since. Reload the page.' USING ERRCODE = 'raise_exception', DETAIL = 'stale_preview';
    END IF;
  END LOOP;
  -- Everyone who moves, is left behind or is joined.
  v_student_ids := ARRAY(
    SELECT unnest(v_mover_ids)
    UNION SELECT m.profile_id FROM public.assignment_groups_members m WHERE m.assignment_group_id = ANY (v_source_group_ids || v_target_group_ids)
  );
  -- The name only of somebody in this class: this function can read the profiles of others, and the caller chose the id.
  SELECT pr.name INTO v_name
  FROM unnest(v_student_ids) s(id)
  LEFT JOIN public.profiles pr ON pr.id = s.id AND pr.class_id = p_class_id
  WHERE NOT EXISTS (SELECT 1 FROM public.user_roles ur
                    WHERE ur.private_profile_id = s.id AND ur.class_id = p_class_id AND ur.role = 'student' AND NOT ur.disabled)
  ORDER BY pr.name NULLS LAST
  LIMIT 1;
  IF FOUND AND v_name IS NULL THEN
    RAISE EXCEPTION 'Someone in these changes is not an active student in this class. Reload the page.'
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'inactive_student';
  ELSIF FOUND THEN
    RAISE EXCEPTION '% is not an active student in this class. Remove them from their group first.', v_name
      USING ERRCODE = 'invalid_parameter_value', DETAIL = 'inactive_student';
  END IF;
  SELECT g->>'name' INTO v_name
  FROM jsonb_array_elements(v_plan) p, jsonb_array_elements(p->'new_groups') g
  WHERE EXISTS (SELECT 1 FROM public.assignment_groups ag
                WHERE ag.assignment_id = p_assignment_id AND ag.archived_at IS NULL AND lower(ag.name) = lower(g->>'name'))
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Group "%" already exists', v_name USING ERRCODE = 'unique_violation', DETAIL = 'group_name_taken';
  END IF;

  -- The membership trigger checks this too, for the students who move. FOR SHARE waits for a renewal in progress.
  FOREACH v_repository_id IN ARRAY v_ids LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    SELECT gl.leased_until INTO v_leased_until FROM public.repository_git_leases gl
    WHERE gl.repository_id = v_repository_id AND gl.operation = 'seed_repo_from_source' FOR SHARE;
    IF v_leased_until > clock_timestamp() THEN
      RAISE EXCEPTION 'Work is being copied into the repository of one of these groups or students. Try again in a minute.'
        USING ERRCODE = 'lock_not_available', DETAIL = 'seed_in_progress', HINT = 'seed_in_progress';
    END IF;
  END LOOP;
  FOR v_job_id IN
    SELECT j.id FROM public.repository_seed_jobs j
    WHERE j.assignment_id = p_assignment_id
      AND (j.target_group_id = ANY (v_source_group_ids || v_target_group_ids) OR j.target_profile_id = ANY (v_mover_ids))
      AND j.status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')
    ORDER BY j.id
  LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM 1 FROM public.repository_seed_jobs j WHERE j.id = v_job_id FOR UPDATE;
  END LOOP;

  v_emptied_group_ids := ARRAY(
    SELECT r.key::bigint FROM jsonb_array_elements(v_plan) p, jsonb_each(p->'expected_source_rosters') r
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.value) m WHERE p->'stay_member_ids' ? m)
    ORDER BY 1
  );
  PERFORM public._lock_transition_submitters(
    p_assignment_id, v_source_group_ids || v_target_group_ids, v_solo_ids || v_new_solo_ids,
    v_student_ids, v_emptied_group_ids, v_plan @> '[{"cancel_incomplete_reviews": true}]', p_deadline
  );
  -- Most of what follows finds its locks held. The rest, such as the rows that foreign keys check, still counts against
  -- p_deadline, so the limit is set again before each step.
  PERFORM public._limit_transition_lock_wait(p_deadline);

  -- 6. Submissions and what is copied
  FOR t IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
    FOR v_key, v_value IN SELECT e.key, e.value FROM jsonb_each_text(t->'expected_active_submission_ids') e LOOP
      IF v_value::bigint IS DISTINCT FROM public._transition_active_submission_id(
           p_assignment_id,
           CASE WHEN v_key LIKE 'group:%' THEN split_part(v_key, ':', 2)::bigint END,
           CASE WHEN v_key LIKE 'profile:%' THEN split_part(v_key, ':', 2)::uuid END
         ) THEN
        RAISE EXCEPTION 'A group or student has a different active submission now. Reload the page.'
          USING ERRCODE = 'raise_exception', DETAIL = 'stale_preview';
      END IF;
    END LOOP;

    FOR v_item IN SELECT * FROM jsonb_array_elements(t->'sources') LOOP
      SELECT r.repository, r.is_github_ready, r.assignment_group_id, r.profile_id INTO v_repo
      FROM public.repositories r
      WHERE r.id = (v_item->>'source_repository_id')::bigint AND r.class_id = p_class_id AND r.assignment_id = p_assignment_id
        AND r.git_provider = v_assignment.git_provider;
      IF NOT FOUND OR NOT (CASE WHEN v_repo.assignment_group_id IS NOT NULL THEN t->'source_group_ids' @> to_jsonb(v_repo.assignment_group_id)
                                ELSE coalesce(t->'solo_profile_ids' ? v_repo.profile_id::text, false) END) THEN
        RAISE EXCEPTION 'Repository % does not belong to a source of this transition', v_item->>'source_repository_id'
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_source';
      END IF;
      -- On Forgejo is_github_ready says that the members have access, which the git worker doesn't need (ADR 2, 2.4).
      IF NOT v_repo.is_github_ready AND v_assignment.git_provider = 'github' OR strpos(v_repo.repository, '/') = 0 THEN
        RAISE EXCEPTION 'Repository % has not been created yet, so there is nothing to copy', v_repo.repository
          USING ERRCODE = 'invalid_parameter_value', DETAIL = 'invalid_source';
      END IF;
      IF v_item->>'selection_mode' = 'active_submission' THEN
        SELECT s.id, s.sha, s.repository_id INTO v_submission FROM public.submissions s
        WHERE s.id = public._transition_active_submission_id(p_assignment_id, v_repo.assignment_group_id, v_repo.profile_id);
        IF NOT FOUND OR v_submission.id <> (v_item->>'source_submission_id')::bigint
           OR v_submission.sha IS DISTINCT FROM v_item->>'selected_sha'
           OR v_submission.repository_id IS DISTINCT FROM (v_item->>'source_repository_id')::bigint THEN
          RAISE EXCEPTION 'The commit to copy from % is not its active submission. Reload the page.', v_repo.repository
            USING ERRCODE = 'raise_exception', DETAIL = 'stale_preview';
        END IF;
      END IF;

      FOR v_dest IN SELECT * FROM jsonb_array_elements(v_item->'target_destinations') LOOP
        v_key := coalesce('group:' || (v_dest->>'target_group_id'), 'profile:' || (v_dest->>'target_profile_id'));
        CONTINUE WHEN v_key IS NULL;
        v_preview_sha := t->'preview_target_shas'->>v_key;
        -- Not synced_repo_sha: it can include the student's commits.
        SELECT r.repository, r.is_github_ready, r.desired_handout_sha, r.provisioning_base_sha
        INTO v_target_repo
        FROM public.repositories r
        WHERE r.assignment_id = p_assignment_id AND r.git_provider = v_assignment.git_provider
          AND (r.assignment_group_id = (v_dest->>'target_group_id')::bigint
               OR (r.assignment_group_id IS NULL AND r.profile_id = (v_dest->>'target_profile_id')::uuid))
        ORDER BY r.id LIMIT 1;
        -- One that isn't ready may have a head or not: on Forgejo a repository is not ready while new members get access.
        IF (NOT FOUND AND v_preview_sha IS NOT NULL) OR (FOUND AND v_target_repo.is_github_ready AND v_preview_sha IS NULL) THEN
          RAISE EXCEPTION 'The repository of a group or student was created or removed since, or could not be read. Reload the page.'
            USING ERRCODE = 'raise_exception', DETAIL = 'stale_preview';
        END IF;
        IF v_preview_sha IS DISTINCT FROM v_target_repo.provisioning_base_sha AND v_preview_sha IS DISTINCT FROM v_target_repo.desired_handout_sha
           AND v_preview_sha IS NOT NULL AND v_dest->>'target_profile_id' IS NOT NULL AND NOT t->'allow_replace_solo_profiles' ? (v_dest->>'target_profile_id') THEN
          RAISE EXCEPTION 'Repository % has the student''s own work in it. Confirm that it may be replaced.', v_target_repo.repository
            USING ERRCODE = 'invalid_parameter_value', DETAIL = 'replace_not_allowed';
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 7. Groups and memberships. sync_repos_after_assignment_group_change would create repositories for every row, and a
  -- student between two groups would get one of their own. It honors the setting for every instructor (they all have
  -- manage_groups) and platform administrator, and not for a student who sets it.
  v_snapshots := (
    SELECT coalesce(jsonb_object_agg(ag.id::text, jsonb_build_object(
      'assignment_group_id', ag.id, 'name', ag.name,
      'profile_ids', to_jsonb(ARRAY(SELECT m.profile_id FROM public.assignment_groups_members m
                                    WHERE m.assignment_group_id = ag.id ORDER BY m.profile_id)))), '{}')
    FROM public.assignment_groups ag WHERE ag.id = ANY (v_source_group_ids)
  );
  v_existing_solo_repos := ARRAY(
    SELECT r.id FROM public.repositories r
    WHERE r.assignment_id = p_assignment_id AND r.assignment_group_id IS NULL AND r.profile_id = ANY (v_new_solo_ids) AND r.git_provider = 'github'
    ORDER BY r.id
  );
  v_previous_suppress := coalesce(current_setting('pawtograder.suppress_repo_sync', true), '');
  PERFORM set_config('pawtograder.suppress_repo_sync', 'on', true);
  PERFORM set_config('pawtograder.forgejo_kick', 'deferred', true);

  FOR v_index IN 0 .. jsonb_array_length(v_plan) - 1 LOOP
    FOR v_count IN 0 .. jsonb_array_length(v_plan->v_index->'new_groups') - 1 LOOP
      PERFORM public._limit_transition_lock_wait(p_deadline);
      INSERT INTO public.assignment_groups (name, assignment_id, class_id)
      VALUES (v_plan->v_index->'new_groups'->v_count->>'name', p_assignment_id, p_class_id)
      RETURNING id, name, repo_slug INTO v_group;
      v_new_group_ids := v_new_group_ids || v_group.id;
      v_plan := jsonb_set(v_plan, ARRAY[v_index::text, 'new_groups', v_count::text],
        (v_plan->v_index->'new_groups'->v_count) || jsonb_build_object('id', v_group.id, 'repo_slug', v_group.repo_slug));
    END LOOP;
  END LOOP;

  -- Joining deactivates a student's own submission
  -- (trg_deactivate_individual_on_group_join). Doing that first would run the review assignment trigger while they are
  -- in no group. cancel_superseded_seed_jobs_on_membership_change cancels the copies these changes overtake.
  PERFORM public._limit_transition_lock_wait(p_deadline);
  DELETE FROM public.assignment_groups_members m WHERE m.assignment_id = p_assignment_id AND m.profile_id = ANY (v_mover_ids);
  PERFORM public._limit_transition_lock_wait(p_deadline);
  INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, assignment_id, class_id, added_by, added_by_user_id)
  SELECT j.group_id, j.profile_id, p_assignment_id, p_class_id, p_actor_profile_id, p_actor_user_id
  FROM (
    SELECT (g->>'id')::bigint AS group_id, m::uuid AS profile_id
    FROM jsonb_array_elements(v_plan) p, jsonb_array_elements(p->'new_groups') g, jsonb_array_elements_text(g->'member_ids') m
    UNION ALL
    SELECT (p->>'target_group_id')::bigint, m::uuid
    FROM jsonb_array_elements(v_plan) p, jsonb_array_elements_text(p->'target_member_ids') m
  ) j
  ORDER BY j.group_id, j.profile_id;

  -- Students merged into an existing group that already has a graded active submission inherit its score
  -- on the leaderboard (the target submission's is_active did not change, so the submission trigger did not fire).
  -- Delegate to upsert_assignment_leaderboard_entry so clamping (e.g. fractional max_score < 0.5) and
  -- best-effort exception handling match the normal grading trigger and never abort publish.
  IF cardinality(v_target_group_ids) > 0 THEN
    FOR t IN
      SELECT jsonb_build_object(
        'public_profile_id', ur.public_profile_id,
        'score', gr.score,
        'max_score', COALESCE(NULLIF(gr.max_score, 0), NULLIF(v_assignment.autograder_points, 0), 100),
        'submission_id', s.id
      )
      FROM (
        SELECT DISTINCT (p->>'target_group_id')::bigint AS group_id, m::uuid AS profile_id
        FROM jsonb_array_elements(v_plan) p,
             jsonb_array_elements_text(p->'target_member_ids') m
        WHERE p->>'target_group_id' IS NOT NULL
      ) moved
      JOIN public.user_roles ur
        ON ur.private_profile_id = moved.profile_id
       AND ur.class_id = p_class_id
      JOIN public.submissions s
        ON s.assignment_id = p_assignment_id
       AND s.assignment_group_id = moved.group_id
       AND s.is_active = true
      JOIN LATERAL (
        SELECT g.score, g.max_score
        FROM public.grader_results g
        WHERE g.submission_id = s.id
          AND g.rerun_for_submission_id IS NULL
        ORDER BY g.id DESC
        LIMIT 1
      ) gr ON true
    LOOP
      PERFORM public.upsert_assignment_leaderboard_entry(
        p_assignment_id,
        p_class_id,
        (t->>'public_profile_id')::uuid,
        (t->>'score')::numeric,
        (t->>'max_score')::numeric,
        (t->>'submission_id')::bigint
      );
    END LOOP;
  END IF;

  -- 8. Lineage, copies, reviews and archiving
  FOR t IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
    v_created := (
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.value->'id', 'name', g.value->'name', 'repo_slug', g.value->'repo_slug') ORDER BY g.ord), '[]')
      FROM jsonb_array_elements(t->'new_groups') WITH ORDINALITY g(value, ord)
    );
    PERFORM public._limit_transition_lock_wait(p_deadline);
    INSERT INTO public.assignment_group_transitions
      (class_id, assignment_id, client_transition_id, request_fingerprint, transition_type, actor_user_id, actor_profile_id,
       source_group_ids, target_group_ids, affected_profile_ids, snapshot_members, options)
    VALUES (
      p_class_id, p_assignment_id, (t->>'client_transition_id')::uuid, t->>'request_fingerprint', t->>'transition_type',
      p_actor_user_id, p_actor_profile_id,
      ARRAY(SELECT g::bigint FROM jsonb_array_elements_text(t->'source_group_ids') g),
      ARRAY(SELECT (g->>'id')::bigint FROM jsonb_array_elements(v_created) g
            UNION ALL SELECT (t->>'target_group_id')::bigint WHERE t->>'target_group_id' IS NOT NULL),
      ARRAY(SELECT m::uuid FROM jsonb_array_elements_text(t->'mover_ids') m),
      (SELECT coalesce(jsonb_agg(v_snapshots->g ORDER BY g::bigint), '[]') FROM jsonb_array_elements_text(t->'source_group_ids') g),
      jsonb_build_object(
        'seed_repos', t->'seed_repos', 'trigger_submissions', t->'trigger_submissions',
        'cancel_incomplete_reviews', t->'cancel_incomplete_reviews', 'allow_replace_solo_profiles', t->'allow_replace_solo_profiles',
        'sources', t->'sources', '_request_digest', t->'request_digest')
    ) RETURNING id INTO v_transition_id;

    v_job_ids := '{}';
    FOR v_item IN SELECT * FROM jsonb_array_elements(t->'sources') LOOP
      SELECT * INTO STRICT v_repo FROM public.repositories r WHERE r.id = (v_item->>'source_repository_id')::bigint;
      FOR v_dest IN SELECT * FROM jsonb_array_elements(v_item->'target_destinations') LOOP
        v_profile_id := (v_dest->>'target_profile_id')::uuid;
        v_group_id := coalesce((v_dest->>'target_group_id')::bigint,
                               (t->'new_groups'->((v_dest->>'new_group_index')::integer)->>'id')::bigint);
        v_recipients := public._seed_target_recipient_ids(p_assignment_id, v_group_id, v_profile_id);
        -- A job that runs without a lease is between two attempts. The membership trigger leaves it to its worker.
        IF EXISTS (SELECT 1 FROM public.repository_seed_jobs j
                   WHERE j.assignment_id = p_assignment_id AND j.mode = v_dest->>'mode'
                     AND (j.target_group_id = v_group_id OR j.target_profile_id = v_profile_id)
                     AND (j.mode = 'seed_main' OR j.source_repository_id = v_repo.id)
                     AND j.status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')) THEN
          RAISE EXCEPTION 'Work is still being copied into one of these repositories. Try again in a minute.'
            USING ERRCODE = 'lock_not_available', DETAIL = 'seed_in_progress', HINT = 'seed_in_progress';
        END IF;

        -- _seed_target_lock is held, so the repository can't become ready between this and the commit.
        SELECT r.id, r.is_github_ready INTO v_target_repo
        FROM public.repositories r
        WHERE r.assignment_id = p_assignment_id AND r.git_provider = v_assignment.git_provider
          AND (r.assignment_group_id = v_group_id OR (r.assignment_group_id IS NULL AND r.profile_id = v_profile_id))
        ORDER BY r.id LIMIT 1;
        v_status := CASE WHEN NOT FOUND THEN 'waiting_for_target' WHEN v_target_repo.is_github_ready THEN 'pending' ELSE 'waiting_for_repo' END;

        v_job_id := nextval(pg_get_serial_sequence('public.repository_seed_jobs', 'id'));
        v_branch := NULL;
        IF v_dest->>'mode' = 'import_branch' THEN
          v_branch := coalesce(v_dest->>'target_branch', public._seed_import_branch(CASE
            WHEN v_repo.assignment_group_id IS NOT NULL THEN 'group-' || (v_snapshots->(v_repo.assignment_group_id::text)->>'name')
            ELSE coalesce(
              (SELECT CASE WHEN v_repo.git_provider = 'github' THEN nullif(u.github_username, '') ELSE
                        (SELECT ga.login FROM public.git_accounts ga WHERE ga.user_id = u.user_id AND ga.provider = 'forgejo' AND ga.login IS NOT NULL
                         ORDER BY ga.id LIMIT 1) END
               FROM public.user_roles ur JOIN public.users u ON u.user_id = ur.user_id
               WHERE ur.private_profile_id = v_repo.profile_id LIMIT 1),
              substring(v_repo.repository from strpos(v_repo.repository, '/') + 1))
          END));
          IF EXISTS (SELECT 1 FROM public.repository_seed_jobs j WHERE j.target_group_id = v_group_id AND j.target_branch = v_branch) THEN
            v_branch := rtrim(left(v_branch, 90), '-') || '-job-' || v_job_id;
          END IF;
        END IF;

        PERFORM public._limit_transition_lock_wait(p_deadline);
        -- seed_ordered_at stays NULL: the worker sets it with the plan, and until then created_at counts (ADR 4).
        INSERT INTO public.repository_seed_jobs
          (id, class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id,
           target_profile_id, approved_recipient_profile_ids, mode, import_mode, target_branch, source_submission_id, source_sha,
           source_handout_sha, expected_target_sha, status, trigger_submission, triggered_by_user_id, triggered_by_profile_id)
        VALUES (
          v_job_id, p_class_id, p_assignment_id, v_transition_id, v_assignment.git_provider, v_repo.id,
          CASE WHEN v_status <> 'waiting_for_target' THEN v_target_repo.id END, v_group_id, v_profile_id, v_recipients,
          v_dest->>'mode', v_dest->>'import_mode', v_branch, (v_item->>'source_submission_id')::bigint, v_item->>'selected_sha',
          -- Only what is certain here (ADR 1, 3.1). For a later commit it takes the git history to tell.
          CASE WHEN v_repo.verified_handout_sha IS NOT NULL
                    AND v_item->>'selected_sha' = coalesce(v_repo.synced_repo_sha, v_repo.provisioning_base_sha) THEN v_repo.verified_handout_sha
               WHEN v_item->>'selected_sha' = v_repo.provisioning_base_sha THEN v_repo.provisioning_handout_sha END,
          t->'preview_target_shas'->>coalesce('group:' || v_group_id, 'profile:' || v_profile_id),
          v_status, (t->>'trigger_submissions')::boolean, p_actor_user_id, p_actor_profile_id
        );
        IF v_status = 'pending' THEN
          PERFORM public._enqueue_repository_seed_job(v_job_id);
        END IF;
        v_job_ids := v_job_ids || v_job_id;
      END LOOP;
    END LOOP;

    v_reviews := 0;
    v_archived := '{}';
    v_deleted := '{}';
    FOR v_group_id IN SELECT g FROM unnest(v_emptied_group_ids) g WHERE t->'source_group_ids' @> to_jsonb(g) ORDER BY g LOOP
      IF (t->>'cancel_incomplete_reviews')::boolean THEN
        PERFORM public._limit_transition_lock_wait(p_deadline);
        DELETE FROM public.review_assignments ra
        USING public.submissions s
        WHERE s.id = ra.submission_id AND s.assignment_group_id = v_group_id AND ra.completed_at IS NULL;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_reviews := v_reviews + v_count;
      END IF;
      PERFORM public._limit_transition_lock_wait(p_deadline);
      v_outcome := public.dissolve_or_archive_empty_assignment_group(
        v_group_id, CASE WHEN t->>'transition_type' LIKE 'split%' THEN 'split' ELSE 'merged' END,
        ARRAY(SELECT m::uuid FROM jsonb_array_elements_text(v_snapshots->(v_group_id::text)->'profile_ids') m), p_actor_user_id
      );
      IF v_outcome = 'archived' THEN
        v_archived := v_archived || v_group_id;
      ELSIF v_outcome = 'deleted' THEN
        v_deleted := v_deleted || v_group_id;
      ELSE
        RAISE EXCEPTION 'Group % could not be archived: %', v_group_id, v_outcome;
      END IF;
    END LOOP;

    v_result := jsonb_build_object(
      'transition_id', v_transition_id,
      'client_transition_id', t->'client_transition_id',
      'transition_type', t->'transition_type',
      'created_group_ids', (SELECT coalesce(jsonb_agg(g->'id'), '[]') FROM jsonb_array_elements(v_created) g),
      'created_groups', v_created,
      'archived_group_ids', to_jsonb(v_archived),
      'deleted_group_ids', to_jsonb(v_deleted),
      'seed_job_ids', to_jsonb(v_job_ids),
      'cancelled_review_count', v_reviews
    );
    -- For a replay.
    UPDATE public.assignment_group_transitions SET options = options || jsonb_build_object('result', v_result) WHERE id = v_transition_id;
    v_results := v_results || v_result;
  END LOOP;

  -- 9. Repositories and access, once, for the final memberships. Archiving already queued the removal of every
  -- student from the archived groups' repositories.
  PERFORM set_config('pawtograder.suppress_repo_sync', v_previous_suppress, true);
  FOREACH v_group_id IN ARRAY v_new_group_ids LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM public._enqueue_repo_for_new_assignment_group(v_group_id);
  END LOOP;
  -- This creates whatever the assignment is missing. When another transaction is creating the same repositories, e.g.
  -- because the assignment is being released, that one waits for the target locks held here.
  PERFORM public._limit_transition_lock_wait(p_deadline);
  BEGIN
    PERFORM public._create_missing_repos_after_group_change(p_class_id, p_assignment_id);
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'The repositories of this assignment are being created right now. Try again in a minute.'
      USING ERRCODE = 'lock_not_available', DETAIL = 'busy';
  END;
  FOR v_group_id IN
    SELECT g FROM unnest(v_source_group_ids || v_target_group_ids || v_new_group_ids) g WHERE g <> ALL (v_emptied_group_ids) ORDER BY g
  LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM public._sync_assignment_group_repo_permissions(v_group_id, 'group-transition-sync-' || v_group_id);
  END LOOP;
  -- A new personal repository is created with its student. One that was there before is synced.
  FOR v_repo IN
    SELECT r.class_id, r.repository, r.profile_id, c.slug FROM public.repositories r JOIN public.classes c ON c.id = r.class_id
    WHERE r.id = ANY (v_existing_solo_repos) AND strpos(r.repository, '/') > 0 ORDER BY r.id
  LOOP
    PERFORM public._limit_transition_lock_wait(p_deadline);
    PERFORM public.enqueue_github_sync_repo_permissions(
      v_repo.class_id, split_part(v_repo.repository, '/', 1), substring(v_repo.repository from strpos(v_repo.repository, '/') + 1), v_repo.slug,
      ARRAY(SELECT u.github_username FROM public.user_roles ur JOIN public.users u ON u.user_id = ur.user_id
            WHERE ur.private_profile_id = v_repo.profile_id AND ur.class_id = p_class_id AND ur.role = 'student' AND NOT ur.disabled
              AND ur.github_org_confirmed AND coalesce(u.github_username, '') <> ''),
      'group-transition-sync-' || v_repo.profile_id
    );
  END LOOP;
  -- On Forgejo the membership triggers have recorded whose access to grant and revoke, and asked for forgejo-reconciler. It
  -- starts once, for all of them. Nobody asks for it when students only start to work alone. This is best effort: a start
  -- that fails doesn't undo the publish, because its scheduled run does the same work.
  v_kick := current_setting('pawtograder.forgejo_kick', true) = 'pending';
  PERFORM set_config('pawtograder.forgejo_kick', '', true);
  IF v_kick OR (v_assignment.git_provider = 'forgejo' AND v_new_solo_ids <> '{}' AND v_assignment.release_date <= now()) THEN
    PERFORM public.kick_forgejo_reconciler();
  END IF;

  -- The last step can have waited, too.
  PERFORM public._limit_transition_lock_wait(p_deadline);
  RETURN jsonb_build_object('idempotent_replay', false, 'transitions', v_results);
END;
$$;
REVOKE ALL ON FUNCTION public._publish_group_transitions_once(bigint, bigint, jsonb, uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._publish_group_transitions_once(bigint, bigint, jsonb, uuid, uuid, timestamptz) TO service_role;

-- Publishes every transition of the request, or none: any error undoes all of them. The request is described at
-- _normalize_group_transitions. Instructors of the class and platform administrators only. The role is checked, not the
-- manage_groups capability, which graders can have: a transition hands one student's work to others.
--
-- Sending the same transitions again, e.g. because the response was lost, changes nothing and returns the first
-- response with idempotent_replay = true. That is answered before the settings and the state are checked, because both
-- can have changed since.
--
-- DETAIL tells the page what to do:
--   stale_preview         the groups or submissions changed since they were shown: load them again
--   idempotency_conflict  a client_transition_id was used for another plan, or only some of the batch were published (23505)
--   seed_in_progress, busy   somebody is working on one of these groups: try again (55P03)
--   group_repo_transitions_disabled, repo_mode_unsupported, submission_mode_unsupported, individual_target_not_allowed,
--   groups_not_enabled, inactive_student, group_name_taken, invalid_source, replace_not_allowed, and those of
--   _normalize_group_transitions: the request itself can't be published
CREATE OR REPLACE FUNCTION public.publish_assignment_group_transitions(
  p_class_id bigint,
  p_assignment_id bigint,
  p_transitions jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
-- What the tries set is undone when this returns or fails.
SET lock_timeout TO '500ms'
AS $$
DECLARE
  v_deadline timestamptz := clock_timestamp() + interval '5 seconds';
  v_actor_user_id uuid := auth.uid();
  v_actor_profile_id uuid;
  v_plan jsonb;
  v_message text;
  v_detail text;
  v_hint text;
  -- What the last try that failed on a lock said, when that was written for the instructor.
  v_reason text;
BEGIN
  -- 1. Who, and what they ask for
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.user_privileges up
    WHERE up.user_id = v_actor_user_id AND (up.role = 'admin' OR (up.class_id = p_class_id AND up.role = 'instructor'))
  ) THEN
    RAISE EXCEPTION 'Only instructors can split and merge groups' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_plan := public._normalize_group_transitions(p_transitions);
  -- As clear_unfinished_review_assignments (20261226105000), so a platform administrator needs it in the class too.
  IF v_plan @> '[{"cancel_incomplete_reviews": true}]'
     AND (p_class_id IN (SELECT public.user_class_ids_with_capability('manage_review_assignments'))) IS NOT TRUE THEN
    RAISE EXCEPTION 'Access denied: manage_review_assignments capability required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- NULL for a platform administrator who is not in the class.
  SELECT ur.private_profile_id INTO v_actor_profile_id
  FROM public.user_roles ur
  WHERE ur.user_id = v_actor_user_id AND ur.class_id = p_class_id AND ur.role IN ('instructor', 'admin') AND NOT ur.disabled
  ORDER BY ur.id LIMIT 1;

  -- 2. Try until every lock is held
  LOOP
    BEGIN
      RETURN public._publish_group_transitions_once(p_class_id, p_assignment_id, v_plan, v_actor_user_id, v_actor_profile_id, v_deadline);
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL, v_hint = PG_EXCEPTION_HINT;
      -- A copy takes longer than this can wait. The membership and enrollment triggers give only the hint.
      IF v_hint = 'seed_in_progress' THEN
        RAISE EXCEPTION '%', v_message USING ERRCODE = 'lock_not_available', DETAIL = 'seed_in_progress', HINT = 'seed_in_progress';
      END IF;
      -- Running out of time says nothing about who is in the way, so the try before keeps its say.
      IF v_message <> 'Transition publish timed out waiting for locks' THEN
        v_reason := CASE WHEN v_detail = 'busy' THEN v_message END;
      END IF;
    END;
    IF clock_timestamp() >= v_deadline THEN
      RAISE EXCEPTION '%', coalesce(v_reason,
        'Someone is changing the groups or repositories of this assignment right now. Try again in a minute.')
        USING ERRCODE = 'lock_not_available', DETAIL = 'busy';
    END IF;
    PERFORM pg_sleep(0.03 + random() * 0.05);
  END LOOP;
END;
$$;
COMMENT ON FUNCTION public.publish_assignment_group_transitions(bigint, bigint, jsonb) IS
  'Publishes group splits, merges and moves with import, all or none of them. Instructors of the class and platform administrators only.';
REVOKE ALL ON FUNCTION public.publish_assignment_group_transitions(bigint, bigint, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.publish_assignment_group_transitions(bigint, bigint, jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. What the page may offer
-- ---------------------------------------------------------------------------------------------
-- Whether the caller may split and merge groups of the class and retry copies: its instructors, and platform
-- administrators. The same rule as in publish_assignment_group_transitions and _lock_seed_job_for_retry.
CREATE OR REPLACE FUNCTION public._can_transition_groups(p_class_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_privileges up
    WHERE up.user_id = auth.uid() AND (up.role = 'admin' OR (up.class_id = p_class_id AND up.role = 'instructor'))
  );
$$;
REVOKE ALL ON FUNCTION public._can_transition_groups(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._can_transition_groups(bigint) TO service_role;

-- Only administrators can read system_settings. Manage Groups offers to copy repositories, and to retry a copy, only
-- while that is turned on, so an instructor's page has to know. The functions that act on the setting check it themselves.
CREATE OR REPLACE FUNCTION public.group_repo_transitions_enabled(p_class_id bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public._can_transition_groups(p_class_id) THEN
    RAISE EXCEPTION 'Only instructors can split and merge groups' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN public._group_repo_transitions_enabled();
END;
$$;
COMMENT ON FUNCTION public.group_repo_transitions_enabled(bigint) IS
  'Whether group splits and merges can copy repositories (system_settings key group_repo_transitions_enabled). Instructors of the class and platform administrators only.';
REVOKE ALL ON FUNCTION public.group_repo_transitions_enabled(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.group_repo_transitions_enabled(bigint) TO authenticated, service_role;

-- Which retries retry_repository_seed_job and retry_repository_seed_dispatch would accept now, for every copy of the
-- assignment. The page can't tell by itself: it doesn't see recipients, leases and claims as those functions do. They check
-- again, under locks, so an answer that is out of date does no harm.
--
-- The conditions are those of _lock_seed_job_for_retry and of the two functions, with three differences:
--   * nothing is locked. _seed_job_is_ingesting and _seed_dispatch_abandoned lock what they read, so what they check is
--     repeated here without that, and a submission or lease that somebody has locked just now doesn't count as being written;
--   * a live seed lease on the target rules out a transfer, and so does another active copy that its unique index allows
--     only once;
--   * only grading that the instructor asked for can be retried.
CREATE OR REPLACE FUNCTION public.get_assignment_seed_job_retry_eligibility(p_class_id bigint, p_assignment_id bigint)
RETURNS TABLE (seed_job_id bigint, can_retry_transfer boolean, can_retry_dispatch boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_enabled boolean;
BEGIN
  IF NOT public._can_transition_groups(p_class_id) THEN
    RAISE EXCEPTION 'Only instructors can retry copying a repository' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_enabled := public._group_repo_transitions_enabled();
  RETURN QUERY
  SELECT j.id,
    -- _seed_job_recipients_current is false for an archived group, too.
    v_enabled AND j.status IN ('failed', 'target_diverged', 'handout_conflict') AND j.target_repository_id IS NOT NULL
      AND public._seed_job_recipients_current(j.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.repository_git_leases l
        WHERE l.repository_id = j.target_repository_id AND l.operation = 'seed_repo_from_source' AND l.leased_until > clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM public.repository_seed_jobs o
        WHERE o.assignment_id = j.assignment_id AND o.id <> j.id AND o.mode = j.mode
          AND (o.target_group_id = j.target_group_id OR o.target_profile_id = j.target_profile_id)
          AND (j.mode = 'seed_main' OR o.source_repository_id = j.source_repository_id)
          AND o.status IN ('pending', 'waiting_for_target', 'waiting_for_repo', 'running', 'pr_opened')),
    v_enabled AND j.trigger_submission AND j.status IN ('completed', 'skipped_unchanged') AND j.result_sha IS NOT NULL
      AND public._seed_job_recipients_current(j.id)
      AND (j.submission_dispatch_status IN ('failed', 'dispatch_uncertain')
           OR (j.submission_dispatch_status IN ('reserved', 'dispatched', 'ingesting')
               AND coalesce(coalesce(j.dispatched_at, j.reserved_at) < now() - interval '15 minutes', false)))
      -- A failed dispatch has shut its request out already.
      AND (j.submission_dispatch_status = 'failed' OR NOT (
        (j.push_direct_claim_token IS NOT NULL AND coalesce(j.push_direct_claimed_at > clock_timestamp() - interval '10 minutes', false))
        OR EXISTS (
          SELECT 1 FROM public.submissions s
          JOIN public.submission_ingestion_leases l ON l.submission_id = s.id
          WHERE s.seed_job_id = j.id AND l.leased_at > clock_timestamp() - interval '120 seconds')))
  FROM public.repository_seed_jobs j
  WHERE j.class_id = p_class_id AND j.assignment_id = p_assignment_id
  ORDER BY j.id;
END;
$$;
COMMENT ON FUNCTION public.get_assignment_seed_job_retry_eligibility(bigint, bigint) IS
  'Which retries of an assignment''s repository copies, and of their grading, would be accepted now. Instructors of the class and platform administrators only.';
REVOKE ALL ON FUNCTION public.get_assignment_seed_job_retry_eligibility(bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_assignment_seed_job_retry_eligibility(bigint, bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. The verified handout belongs to the synced commit
-- ---------------------------------------------------------------------------------------------
-- From 20261231140000_repository_seeding_and_git_leases.sql, which describes the arguments. One change: a new
-- synced_repo_sha without a p_verified_handout_sha clears verified_handout_sha. A split or merge takes verified_handout_sha
-- for the handout under synced_repo_sha and everything built on it (ADR 1, section 3.1), so the two must never come from
-- different syncs. An unknown handout is safe: what needs it stops, or asks for another sync. No sync loses anything by it,
-- because a sync trusts verified_handout_sha only while it equals synced_handout_sha.
CREATE OR REPLACE FUNCTION public.update_repository_metadata_with_lease(
  p_repository_id bigint,
  p_owner_token uuid,
  p_synced_repo_sha text DEFAULT NULL,
  p_synced_handout_sha text DEFAULT NULL,
  p_verified_handout_sha text DEFAULT NULL,
  p_clear_verified_handout_sha boolean DEFAULT false,
  p_desired_handout_sha text DEFAULT NULL,
  p_clear_desired_handout_sha boolean DEFAULT false,
  p_clear_sync_block boolean DEFAULT false,
  p_clear_synced_handout_sha boolean DEFAULT false,
  p_check_expected_synced_handout_sha boolean DEFAULT false,
  p_expected_synced_handout_sha text DEFAULT NULL,
  p_expected_desired_handout_sha text DEFAULT NULL,
  p_expected_sync_msg_id bigint DEFAULT NULL,
  p_sync_data jsonb DEFAULT NULL,
  p_sync_blocked_at timestamptz DEFAULT NULL,
  p_sync_block_reason text DEFAULT NULL,
  p_check_expected_synced_repo_sha boolean DEFAULT false,
  p_expected_synced_repo_sha text DEFAULT NULL,
  p_check_expected_desired_handout_sha boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_leased_until timestamptz;
BEGIN
  IF (p_clear_verified_handout_sha AND p_verified_handout_sha IS NOT NULL)
     OR (p_clear_desired_handout_sha AND p_desired_handout_sha IS NOT NULL)
     OR (p_clear_synced_handout_sha AND p_synced_handout_sha IS NOT NULL)
     OR (p_clear_sync_block AND num_nonnulls(p_sync_blocked_at, p_sync_block_reason) > 0) THEN
    RAISE EXCEPTION 'Pass a new value or clear the column, not both' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_expected_synced_handout_sha IS NOT NULL AND NOT p_check_expected_synced_handout_sha THEN
    RAISE EXCEPTION 'p_expected_synced_handout_sha needs p_check_expected_synced_handout_sha'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_expected_synced_repo_sha IS NOT NULL AND NOT p_check_expected_synced_repo_sha THEN
    RAISE EXCEPTION 'p_expected_synced_repo_sha needs p_check_expected_synced_repo_sha'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM 1 FROM public.repositories r WHERE r.id = p_repository_id FOR NO KEY UPDATE;
  -- FOR SHARE, so nobody takes the lease over before this commits. The clock is read after the wait.
  SELECT l.leased_until INTO v_leased_until
  FROM public.repository_git_leases l
  WHERE l.repository_id = p_repository_id AND l.owner_token = p_owner_token
  FOR SHARE;
  IF v_leased_until IS NULL OR v_leased_until <= clock_timestamp() THEN
    RETURN false;
  END IF;

  UPDATE public.repositories r
  SET synced_repo_sha = coalesce(p_synced_repo_sha, r.synced_repo_sha),
      synced_handout_sha = CASE WHEN p_clear_synced_handout_sha THEN NULL
                                ELSE coalesce(p_synced_handout_sha, r.synced_handout_sha) END,
      verified_handout_sha = CASE WHEN p_clear_verified_handout_sha THEN NULL
                                  WHEN p_verified_handout_sha IS NOT NULL THEN p_verified_handout_sha
                                  -- The old one was verified at the commit that is being replaced.
                                  WHEN p_synced_repo_sha IS DISTINCT FROM r.synced_repo_sha AND p_synced_repo_sha IS NOT NULL THEN NULL
                                  ELSE r.verified_handout_sha END,
      desired_handout_sha = CASE WHEN p_check_expected_desired_handout_sha
                                   AND r.desired_handout_sha IS DISTINCT FROM p_expected_desired_handout_sha
                                   THEN r.desired_handout_sha
                                 WHEN p_clear_desired_handout_sha THEN NULL
                                 WHEN r.desired_handout_sha IS NULL
                                   OR r.desired_handout_sha = p_expected_desired_handout_sha
                                   THEN coalesce(p_desired_handout_sha, r.desired_handout_sha)
                                 ELSE r.desired_handout_sha END,
      sync_blocked_at = CASE WHEN p_clear_sync_block THEN NULL ELSE coalesce(p_sync_blocked_at, r.sync_blocked_at) END,
      sync_block_reason = CASE WHEN p_clear_sync_block THEN NULL ELSE coalesce(p_sync_block_reason, r.sync_block_reason) END,
      sync_data = CASE WHEN p_clear_sync_block THEN p_sync_data ELSE coalesce(p_sync_data, r.sync_data) END
  WHERE r.id = p_repository_id
    AND (NOT p_check_expected_synced_handout_sha OR r.synced_handout_sha IS NOT DISTINCT FROM p_expected_synced_handout_sha)
    AND (NOT p_check_expected_synced_repo_sha OR r.synced_repo_sha IS NOT DISTINCT FROM p_expected_synced_repo_sha)
    AND (p_expected_sync_msg_id IS NULL OR r.sync_data->>'msg_id' = p_expected_sync_msg_id::text);
  RETURN FOUND;
END;
$$;
COMMENT ON COLUMN public.repositories.verified_handout_sha IS
  'Handout commit verified to be delivered at synced_repo_sha. NULL when that is unknown. Unlike synced_handout_sha, never written optimistically.';
