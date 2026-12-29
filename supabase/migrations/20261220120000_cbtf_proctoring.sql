-- CBTF proctoring and ID-card check-in: schema, facility-scoped RBAC, and RLS (Phase 1).
--
-- Design record: docs/cbtf-proctoring/adr-architecture.md (decision 1).
--
-- Proctors staff a physical testing facility across every course that runs exams there, so their
-- permissions are scoped to a testing center, not to a class. Nothing here touches user_roles,
-- class_roles or capabilities. Platform admins are the callers public.authorize_for_admin() accepts
-- (an enabled user_roles row with role 'admin', or the service role).
--
-- No column holds a student photo or a raw card serial. proctor_check_in_events.card_fingerprint is
-- a short non-reversible fingerprint written by the edge functions (or NULL).

-- ---------------------------------------------------------------------------------------------
-- 1. Types
-- ---------------------------------------------------------------------------------------------

CREATE TYPE public.testing_center_staff_role AS ENUM ('center_admin', 'proctor');

CREATE TYPE public.proctor_check_in_method AS ENUM ('card_tap', 'manual_nuid', 'manual_email');

-- lookup_ok / lookup_rejected record every proctor-lookup-student call (who looked whom up, and
-- what came of it). They are not broadcast and the desk's Recent Check-Ins list filters them out.
CREATE TYPE public.proctor_check_in_action AS ENUM ('check_in', 'undo_check_in', 'lookup_ok', 'lookup_rejected');

-- ---------------------------------------------------------------------------------------------
-- 2. JSON config validators (used by CHECK constraints and the desk-settings RPC)
-- ---------------------------------------------------------------------------------------------
-- These mirror hidConfigSchema and locationsConfigSchema in lib/cbtf/schemas.ts; change both
-- together. They are plain IMMUTABLE functions (not SECURITY DEFINER): they read nothing but their
-- argument. authenticated needs EXECUTE because CHECK constraints run as the writing user.

-- The validators return strictly true or false, never NULL: a CHECK constraint accepts NULL, so a
-- NULL from a missing key (cfg -> 'version' = '1' is NULL when 'version' is absent) would let an
-- incomplete config through. Each is wrapped in coalesce(..., false), every required key is
-- checked with `?`, and numeric casts sit behind CASE so they only run on a JSON number.
CREATE FUNCTION public.cbtf_json_is_int_between(v jsonb, lo numeric, hi numeric)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce((
    CASE
      WHEN v IS NULL OR jsonb_typeof(v) IS DISTINCT FROM 'number' THEN false
      ELSE (v #>> '{}')::numeric = trunc((v #>> '{}')::numeric)
       AND (v #>> '{}')::numeric BETWEEN lo AND hi
    END
  ), false);
$$;

CREATE FUNCTION public.cbtf_hid_config_is_valid(cfg jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce((
    CASE
      WHEN cfg IS NULL OR jsonb_typeof(cfg) IS DISTINCT FROM 'object' THEN false
      ELSE
        -- Every key is required.
        cfg ? 'version'
        AND cfg ? 'min_length'
        AND cfg ? 'max_length'
        AND cfg ? 'max_inter_key_ms'
        AND cfg ? 'terminator'
        AND cfg ? 'strip_prefix'
        AND cfg ? 'strip_suffix'
        AND cfg ? 'debounce_ms'
        -- Only known keys, so a typo cannot silently fall back to a default in the browser.
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_object_keys(cfg) k
          WHERE k NOT IN ('version', 'min_length', 'max_length', 'max_inter_key_ms', 'terminator',
                          'strip_prefix', 'strip_suffix', 'debounce_ms')
        )
        AND (cfg -> 'version') IS NOT DISTINCT FROM '1'::jsonb
        AND public.cbtf_json_is_int_between(cfg -> 'min_length', 1, 256)
        AND public.cbtf_json_is_int_between(cfg -> 'max_length', 1, 256)
        AND public.cbtf_json_is_int_between(cfg -> 'max_inter_key_ms', 5, 1000)
        AND public.cbtf_json_is_int_between(cfg -> 'debounce_ms', 0, 60000)
        AND jsonb_typeof(cfg -> 'terminator') IS NOT DISTINCT FROM 'string'
        AND (cfg ->> 'terminator') IN ('Enter', 'Tab')
        AND jsonb_typeof(cfg -> 'strip_prefix') IS NOT DISTINCT FROM 'string'
        AND char_length(cfg ->> 'strip_prefix') <= 32
        AND jsonb_typeof(cfg -> 'strip_suffix') IS NOT DISTINCT FROM 'string'
        AND char_length(cfg ->> 'strip_suffix') <= 32
        AND CASE
              WHEN jsonb_typeof(cfg -> 'min_length') = 'number' AND jsonb_typeof(cfg -> 'max_length') = 'number'
                THEN (cfg ->> 'max_length')::numeric >= (cfg ->> 'min_length')::numeric
              ELSE false
            END
    END
  ), false);
$$;

CREATE FUNCTION public.cbtf_locations_config_is_valid(cfg jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce((
    CASE
      WHEN cfg IS NULL OR jsonb_typeof(cfg) IS DISTINCT FROM 'array' THEN false
      ELSE
        jsonb_array_length(cfg) <= 100
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(cfg) e
          WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
             OR NOT (e ? 'id' AND e ? 'name')
             OR EXISTS (SELECT 1 FROM jsonb_object_keys(e) k WHERE k NOT IN ('id', 'name'))
             OR jsonb_typeof(e -> 'id') IS DISTINCT FROM 'string'
             OR jsonb_typeof(e -> 'name') IS DISTINCT FROM 'string'
             OR coalesce(char_length(btrim(e ->> 'id')), 0) NOT BETWEEN 1 AND 128
             OR coalesce(char_length(btrim(e ->> 'name')), 0) NOT BETWEEN 1 AND 200
        )
        -- Location ids (PrairieTest location_id) are unique within a center.
        AND (SELECT count(DISTINCT e ->> 'id') FROM jsonb_array_elements(cfg) e) = jsonb_array_length(cfg)
    END
  ), false);
$$;

REVOKE ALL ON FUNCTION public.cbtf_json_is_int_between(jsonb, numeric, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cbtf_hid_config_is_valid(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cbtf_locations_config_is_valid(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cbtf_json_is_int_between(jsonb, numeric, numeric) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cbtf_hid_config_is_valid(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cbtf_locations_config_is_valid(jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Tables
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.testing_centers (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  time_zone text NOT NULL DEFAULT 'America/New_York',
  -- External PrairieTest binding. Only platform admins can change these (section 6).
  prairietest_center_id text NOT NULL UNIQUE,
  prairietest_base_url text NOT NULL DEFAULT 'https://us.prairietest.com',
  -- Suffix of the edge-function secret PRAIRIETEST_API_TOKEN_<KEY> for a center with its own
  -- token; NULL uses PRAIRIETEST_API_TOKEN. Never a secret itself.
  prairietest_token_key text NULL,
  -- Rooms for the room filter and wrong-room warnings: [{ "id": <PT location_id>, "name": ... }].
  locations_config jsonb NOT NULL DEFAULT '[]'::jsonb,
  check_in_lead_minutes integer NOT NULL DEFAULT 30,
  allow_late_check_in boolean NOT NULL DEFAULT true,
  photo_idle_clear_seconds integer NOT NULL DEFAULT 60,
  hid_config jsonb NOT NULL DEFAULT '{"version":1,"min_length":6,"max_length":64,"max_inter_key_ms":50,"terminator":"Enter","strip_prefix":"","strip_suffix":"","debounce_ms":3000}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT testing_centers_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 64),
  CONSTRAINT testing_centers_name_not_blank CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT testing_centers_time_zone_not_blank CHECK (btrim(time_zone) <> ''),
  CONSTRAINT testing_centers_prairietest_center_id_not_blank
    CHECK (char_length(btrim(prairietest_center_id)) BETWEEN 1 AND 128),
  CONSTRAINT testing_centers_prairietest_base_url_https
    CHECK (prairietest_base_url ~ '^https://[^\s/?#]+(/[^\s?#]*)?$' AND char_length(prairietest_base_url) <= 2048),
  CONSTRAINT testing_centers_prairietest_token_key_format
    CHECK (prairietest_token_key IS NULL OR prairietest_token_key ~ '^[A-Z0-9_]{1,64}$'),
  CONSTRAINT testing_centers_check_in_lead_minutes_range CHECK (check_in_lead_minutes BETWEEN 0 AND 240),
  CONSTRAINT testing_centers_photo_idle_clear_seconds_range CHECK (photo_idle_clear_seconds BETWEEN 10 AND 600),
  CONSTRAINT testing_centers_locations_config_valid CHECK (public.cbtf_locations_config_is_valid(locations_config)),
  CONSTRAINT testing_centers_hid_config_valid CHECK (public.cbtf_hid_config_is_valid(hid_config))
);

COMMENT ON TABLE public.testing_centers IS
  'A physical computer-based testing facility bound to one PrairieTest center. Holds no secrets: staff of the center read it directly through RLS.';
COMMENT ON COLUMN public.testing_centers.prairietest_token_key IS
  'Suffix of the PRAIRIETEST_API_TOKEN_<KEY> edge-function secret for this center; NULL uses PRAIRIETEST_API_TOKEN. Not a secret.';

CREATE TABLE public.testing_center_staff (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  testing_center_id bigint NOT NULL REFERENCES public.testing_centers (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users (user_id) ON DELETE CASCADE,
  role public.testing_center_staff_role NOT NULL DEFAULT 'proctor',
  disabled boolean NOT NULL DEFAULT false,
  -- Filled by trigger from auth.uid() for end-user writes; NULL for service-role inserts.
  assigned_by uuid NULL REFERENCES public.users (user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT testing_center_staff_center_user_key UNIQUE (testing_center_id, user_id)
);

COMMENT ON TABLE public.testing_center_staff IS
  'Who staffs a testing center, as center_admin or proctor. Separate from user_roles: a proctor holds no course permissions.';

CREATE INDEX idx_testing_center_staff_user_active
  ON public.testing_center_staff (user_id, testing_center_id)
  WHERE disabled = false;

CREATE INDEX idx_testing_center_staff_assigned_by
  ON public.testing_center_staff (assigned_by)
  WHERE assigned_by IS NOT NULL;

-- Append-only audit log of proctor lookups, check-ins and undos. Check-in and undo rows also feed
-- the Recent Check-Ins list on sibling desks. Written only by the proctor-* edge functions with the
-- service role. NEVER stores student photos or raw card serials.
--
-- actor_user_id is SET NULL when the proctor's account is deleted, so the account can be deleted;
-- the name and email snapshots taken at write time keep the row attributable.
CREATE TABLE public.proctor_check_in_events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  testing_center_id bigint NOT NULL REFERENCES public.testing_centers (id) ON DELETE RESTRICT,
  actor_user_id uuid NULL REFERENCES public.users (user_id) ON DELETE SET NULL,
  actor_name_snapshot text NULL,
  actor_email_snapshot text NULL,
  action public.proctor_check_in_action NOT NULL,
  method public.proctor_check_in_method NOT NULL,
  -- Short non-reversible fingerprint (truncated keyed hash) or NULL; cannot be used to replay a card.
  card_fingerprint text NULL,
  -- PrairieTest correlation ids and display summary (NULL when PrairieTest omits them).
  prairietest_session_id text NULL,
  prairietest_reservation_id text NULL,
  prairietest_exam_uuid text NULL,
  course_short_name text NULL,
  exam_name text NULL,
  location_name text NULL,
  -- Student identifiers (classified as PII in lib/bugReport/privacy.ts).
  student_sis_user_id integer NULL,
  student_uid text NULL,
  student_display_name text NULL,
  -- Operational details.
  manual_verification_reason text NULL,
  proctor_note text NULL,
  assigned_seat text NULL,
  is_paper_exam boolean NULL,
  outcome text NOT NULL,
  outcome_code text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT proctor_check_in_events_outcome_valid CHECK (outcome IN ('success', 'rejected', 'error')),
  CONSTRAINT proctor_check_in_events_outcome_code_format
    CHECK (outcome_code IS NULL OR outcome_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT proctor_check_in_events_card_fingerprint_short
    CHECK (card_fingerprint IS NULL OR card_fingerprint ~ '^[A-Za-z0-9_-]{1,64}$'),
  CONSTRAINT proctor_check_in_events_proctor_note_length CHECK (char_length(proctor_note) <= 500),
  CONSTRAINT proctor_check_in_events_manual_reason_length CHECK (char_length(manual_verification_reason) <= 200),
  CONSTRAINT proctor_check_in_events_text_lengths CHECK (
    coalesce(char_length(prairietest_session_id), 0) <= 128
    AND coalesce(char_length(prairietest_reservation_id), 0) <= 128
    AND coalesce(char_length(prairietest_exam_uuid), 0) <= 128
    AND coalesce(char_length(course_short_name), 0) <= 200
    AND coalesce(char_length(exam_name), 0) <= 300
    AND coalesce(char_length(location_name), 0) <= 200
    AND coalesce(char_length(student_uid), 0) <= 320
    AND coalesce(char_length(student_display_name), 0) <= 300
    AND coalesce(char_length(assigned_seat), 0) <= 64
    AND coalesce(char_length(actor_name_snapshot), 0) <= 300
    AND coalesce(char_length(actor_email_snapshot), 0) <= 320
  ),
  -- A successful manual (no card) check-in must record how the proctor verified identity.
  CONSTRAINT proctor_check_in_events_manual_check_in_has_reason CHECK (
    NOT (action = 'check_in' AND outcome = 'success' AND method <> 'card_tap'
         AND (manual_verification_reason IS NULL OR btrim(manual_verification_reason) = ''))
  )
);

COMMENT ON TABLE public.proctor_check_in_events IS
  'Append-only audit log of proctor check-in desk actions. Inserted only by the proctor-* edge functions (service role). Never stores student photos or raw card serials.';
COMMENT ON COLUMN public.proctor_check_in_events.card_fingerprint IS
  'Short non-reversible fingerprint of the tapped card (or NULL). Never the raw serial.';

CREATE INDEX idx_proctor_events_center_created
  ON public.proctor_check_in_events (testing_center_id, created_at DESC);

CREATE INDEX idx_proctor_events_reservation
  ON public.proctor_check_in_events (prairietest_reservation_id)
  WHERE prairietest_reservation_id IS NOT NULL;

CREATE INDEX idx_proctor_events_actor
  ON public.proctor_check_in_events (actor_user_id)
  WHERE actor_user_id IS NOT NULL;

-- Append-only log of proctor-staff-lookup calls (a center admin searching users by exact email or
-- NUID). Records the kind of query and who matched, never the query string itself.
CREATE TABLE public.proctor_staff_lookup_events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  testing_center_id bigint NOT NULL REFERENCES public.testing_centers (id) ON DELETE RESTRICT,
  actor_user_id uuid NULL REFERENCES public.users (user_id) ON DELETE SET NULL,
  actor_name_snapshot text NULL,
  actor_email_snapshot text NULL,
  query_kind text NOT NULL,
  matched_user_id uuid NULL REFERENCES public.users (user_id) ON DELETE SET NULL,
  outcome text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT proctor_staff_lookup_events_query_kind_valid CHECK (query_kind IN ('email', 'nuid')),
  CONSTRAINT proctor_staff_lookup_events_outcome_valid CHECK (outcome IN ('found', 'not_found', 'rate_limited')),
  CONSTRAINT proctor_staff_lookup_events_text_lengths CHECK (
    coalesce(char_length(actor_name_snapshot), 0) <= 300
    AND coalesce(char_length(actor_email_snapshot), 0) <= 320
  )
);

COMMENT ON TABLE public.proctor_staff_lookup_events IS
  'Append-only log of proctor-staff-lookup calls. Inserted only by that edge function (service role). Holds the query kind and the matched user, never the query string.';

CREATE INDEX idx_proctor_staff_lookup_events_center_created
  ON public.proctor_staff_lookup_events (testing_center_id, created_at DESC);

CREATE INDEX idx_proctor_staff_lookup_events_actor
  ON public.proctor_staff_lookup_events (actor_user_id)
  WHERE actor_user_id IS NOT NULL;

CREATE INDEX idx_proctor_staff_lookup_events_matched_user
  ON public.proctor_staff_lookup_events (matched_user_id)
  WHERE matched_user_id IS NOT NULL;

-- Per-proctor request counters for the proctor-* edge functions, one row per (actor, endpoint,
-- fixed window). Service role only: written through consume_proctor_rate_limit().
CREATE TABLE public.proctor_rate_limits (
  actor_user_id uuid NOT NULL,
  endpoint text NOT NULL,
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL DEFAULT 1,
  PRIMARY KEY (actor_user_id, endpoint, window_start),
  CONSTRAINT proctor_rate_limits_endpoint_format CHECK (endpoint ~ '^[a-z][a-z0-9_]{0,63}$')
);

COMMENT ON TABLE public.proctor_rate_limits IS
  'Fixed-window request counters for the proctor-* edge functions. Service role only; rows older than an hour are purged by consume_proctor_rate_limit().';

-- No FK to users: a counter is not worth blocking an account deletion over, and stale rows are
-- purged within the hour anyway.
CREATE INDEX idx_proctor_rate_limits_window_start
  ON public.proctor_rate_limits (window_start);

-- ---------------------------------------------------------------------------------------------
-- 4. Triggers
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER set_updated_at_on_testing_centers
  BEFORE UPDATE ON public.testing_centers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER set_updated_at_on_testing_center_staff
  BEFORE UPDATE ON public.testing_center_staff
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- time_zone must be an IANA name Postgres knows (a CHECK cannot read pg_timezone_names).
CREATE FUNCTION public.testing_centers_validate_time_zone()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = NEW.time_zone) THEN
    RAISE EXCEPTION 'Unknown time zone: %', NEW.time_zone USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.testing_centers_validate_time_zone() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.testing_centers_validate_time_zone() TO service_role;

CREATE TRIGGER testing_centers_validate_time_zone
  BEFORE INSERT OR UPDATE OF time_zone ON public.testing_centers
  FOR EACH ROW EXECUTE FUNCTION public.testing_centers_validate_time_zone();

-- assigned_by records who made an end-user assignment; the client cannot choose it.
CREATE FUNCTION public.testing_center_staff_set_assigned_by()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    IF TG_OP = 'INSERT' THEN
      NEW.assigned_by := auth.uid();
    ELSE
      NEW.assigned_by := OLD.assigned_by;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.testing_center_staff_set_assigned_by() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.testing_center_staff_set_assigned_by() TO service_role;

CREATE TRIGGER testing_center_staff_set_assigned_by
  BEFORE INSERT OR UPDATE ON public.testing_center_staff
  FOR EACH ROW EXECUTE FUNCTION public.testing_center_staff_set_assigned_by();

-- Audit rows are never edited, even by the service role, and never deleted or truncated except by a
-- retention purge that opts in for its own transaction with
--   SET LOCAL pawtograder.cbtf_retention_purge = 'on';
-- An UPDATE is refused even then. The ON DELETE SET NULL of actor_user_id / matched_user_id is an
-- UPDATE that Postgres runs for the foreign key; it is let through only when it changes nothing but
-- those columns to NULL, so deleting a user account still works.
CREATE FUNCTION public.cbtf_audit_log_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_new jsonb;
  v_old jsonb;
  c_user_cols CONSTANT text[] := ARRAY['actor_user_id', 'matched_user_id'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_new := pg_catalog.to_jsonb(NEW);
    v_old := pg_catalog.to_jsonb(OLD);
    -- Only a foreign-key action (run from Postgres's RI trigger, so trigger depth > 1) that sets
    -- user columns to NULL and leaves every other column alone.
    IF pg_catalog.pg_trigger_depth() > 1
       AND (v_new OPERATOR(pg_catalog.-) c_user_cols) = (v_old OPERATOR(pg_catalog.-) c_user_cols)
       AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.unnest(c_user_cols) AS k
         WHERE v_new ? k
           AND (v_new -> k) IS DISTINCT FROM 'null'::jsonb
           AND (v_new -> k) IS DISTINCT FROM (v_old -> k)
       )
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.current_setting('pawtograder.cbtf_retention_purge', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.cbtf_audit_log_immutable() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cbtf_audit_log_immutable() TO service_role;

CREATE TRIGGER proctor_check_in_events_immutable
  BEFORE UPDATE OR DELETE ON public.proctor_check_in_events
  FOR EACH ROW EXECUTE FUNCTION public.cbtf_audit_log_immutable();

CREATE TRIGGER proctor_check_in_events_no_truncate
  BEFORE TRUNCATE ON public.proctor_check_in_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.cbtf_audit_log_immutable();

CREATE TRIGGER proctor_staff_lookup_events_immutable
  BEFORE UPDATE OR DELETE ON public.proctor_staff_lookup_events
  FOR EACH ROW EXECUTE FUNCTION public.cbtf_audit_log_immutable();

CREATE TRIGGER proctor_staff_lookup_events_no_truncate
  BEFORE TRUNCATE ON public.proctor_staff_lookup_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.cbtf_audit_log_immutable();

-- ---------------------------------------------------------------------------------------------
-- 5. Authorization helper
-- ---------------------------------------------------------------------------------------------
-- The testing centers the caller may act on with at least min_role: every center for a platform
-- admin, otherwise the centers with an enabled testing_center_staff row for auth.uid(). 'proctor'
-- includes center_admins. Takes no per-row argument, so a policy runs it once per statement.

CREATE FUNCTION public.user_testing_center_ids(
  min_role public.testing_center_staff_role DEFAULT 'proctor'
)
RETURNS SETOF bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT tc.id
  FROM public.testing_centers tc
  WHERE public.authorize_for_admin()
  UNION
  SELECT s.testing_center_id
  FROM public.testing_center_staff s
  WHERE s.user_id = auth.uid()
    AND s.disabled = false
    AND (min_role = 'proctor' OR s.role = 'center_admin');
$$;

REVOKE ALL ON FUNCTION public.user_testing_center_ids(public.testing_center_staff_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_testing_center_ids(public.testing_center_staff_role) TO authenticated, service_role;

COMMENT ON FUNCTION public.user_testing_center_ids(public.testing_center_staff_role) IS
  'Testing centers the caller staffs with at least min_role (all centers for a platform admin). The one place the CBTF facility RBAC rule lives; policies use it as <center id> IN (SELECT public.user_testing_center_ids(...)).';

-- ---------------------------------------------------------------------------------------------
-- 6. Desk settings RPC for center admins
-- ---------------------------------------------------------------------------------------------
-- center_admins have no UPDATE policy on testing_centers, so they cannot re-point the PrairieTest
-- binding (prairietest_center_id, prairietest_base_url, prairietest_token_key) or enable/disable
-- the center. This RPC changes only the desk, HID and room settings. A NULL argument keeps the
-- current value.

CREATE FUNCTION public.update_testing_center_desk_settings(
  p_testing_center_id bigint,
  p_check_in_lead_minutes integer DEFAULT NULL,
  p_allow_late_check_in boolean DEFAULT NULL,
  p_photo_idle_clear_seconds integer DEFAULT NULL,
  p_locations_config jsonb DEFAULT NULL,
  p_hid_config jsonb DEFAULT NULL
)
RETURNS public.testing_centers
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.testing_centers;
BEGIN
  IF p_testing_center_id IS NULL
     OR p_testing_center_id NOT IN (SELECT public.user_testing_center_ids('center_admin')) THEN
    RAISE EXCEPTION 'Not authorized to change settings for this testing center' USING ERRCODE = '42501';
  END IF;

  IF p_check_in_lead_minutes IS NOT NULL AND p_check_in_lead_minutes NOT BETWEEN 0 AND 240 THEN
    RAISE EXCEPTION 'check_in_lead_minutes must be between 0 and 240' USING ERRCODE = '22023';
  END IF;
  IF p_photo_idle_clear_seconds IS NOT NULL AND p_photo_idle_clear_seconds NOT BETWEEN 10 AND 600 THEN
    RAISE EXCEPTION 'photo_idle_clear_seconds must be between 10 and 600' USING ERRCODE = '22023';
  END IF;
  IF p_locations_config IS NOT NULL AND NOT (public.cbtf_locations_config_is_valid(p_locations_config) IS TRUE) THEN
    RAISE EXCEPTION 'locations_config must be an array of at most 100 { id, name } objects with unique ids'
      USING ERRCODE = '22023';
  END IF;
  IF p_hid_config IS NOT NULL AND NOT (public.cbtf_hid_config_is_valid(p_hid_config) IS TRUE) THEN
    RAISE EXCEPTION 'hid_config is not a valid version 1 card reader configuration' USING ERRCODE = '22023';
  END IF;

  UPDATE public.testing_centers tc
  SET check_in_lead_minutes = coalesce(p_check_in_lead_minutes, tc.check_in_lead_minutes),
      allow_late_check_in = coalesce(p_allow_late_check_in, tc.allow_late_check_in),
      photo_idle_clear_seconds = coalesce(p_photo_idle_clear_seconds, tc.photo_idle_clear_seconds),
      locations_config = coalesce(p_locations_config, tc.locations_config),
      hid_config = coalesce(p_hid_config, tc.hid_config)
  WHERE tc.id = p_testing_center_id
  RETURNING tc.* INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Testing center not found' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.update_testing_center_desk_settings(bigint, integer, boolean, integer, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_testing_center_desk_settings(bigint, integer, boolean, integer, jsonb, jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. RLS and table grants
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.testing_centers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.testing_center_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctor_check_in_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctor_staff_lookup_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctor_rate_limits ENABLE ROW LEVEL SECURITY;

-- Supabase grants ALL (including TRUNCATE, which skips RLS) to anon and authenticated by default.
REVOKE ALL ON public.testing_centers FROM anon, authenticated;
REVOKE ALL ON public.testing_center_staff FROM anon, authenticated;
REVOKE ALL ON public.proctor_check_in_events FROM anon, authenticated;
REVOKE ALL ON public.proctor_staff_lookup_events FROM anon, authenticated;
REVOKE ALL ON public.proctor_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.testing_centers TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.testing_center_staff TO authenticated;
-- Column-level SELECT excludes actor_email_snapshot from authenticated clients (including plain
-- proctors) so direct PostgREST queries cannot read colleagues' or platform admins' emails. The
-- snapshot stays intact for service_role forensic/admin audits.
GRANT SELECT (
  id,
  testing_center_id,
  actor_user_id,
  actor_name_snapshot,
  action,
  method,
  card_fingerprint,
  prairietest_session_id,
  prairietest_reservation_id,
  prairietest_exam_uuid,
  course_short_name,
  exam_name,
  location_name,
  student_sis_user_id,
  student_uid,
  student_display_name,
  manual_verification_reason,
  proctor_note,
  assigned_seat,
  is_paper_exam,
  outcome,
  outcome_code,
  created_at
) ON public.proctor_check_in_events TO authenticated;
GRANT SELECT ON public.proctor_staff_lookup_events TO authenticated;
GRANT ALL ON public.testing_centers TO service_role;
GRANT ALL ON public.testing_center_staff TO service_role;
-- The service role writes the audit logs and never rewrites them: no UPDATE or TRUNCATE. DELETE is
-- kept for a retention purge, which the immutability triggers still refuse without the purge GUC.
REVOKE ALL ON public.proctor_check_in_events FROM service_role;
REVOKE ALL ON public.proctor_staff_lookup_events FROM service_role;
GRANT SELECT, INSERT, DELETE ON public.proctor_check_in_events TO service_role;
GRANT SELECT, INSERT, DELETE ON public.proctor_staff_lookup_events TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.proctor_rate_limits TO service_role;

-- testing_centers --------------------------------------------------------------------------------

CREATE POLICY "center staff can view their centers"
ON public.testing_centers
FOR SELECT
TO authenticated
USING (id IN (SELECT public.user_testing_center_ids('proctor')));

CREATE POLICY "platform admins create centers"
ON public.testing_centers
FOR INSERT
TO authenticated
WITH CHECK (public.authorize_for_admin());

CREATE POLICY "platform admins update centers"
ON public.testing_centers
FOR UPDATE
TO authenticated
USING (public.authorize_for_admin())
WITH CHECK (public.authorize_for_admin());

CREATE POLICY "platform admins delete centers"
ON public.testing_centers
FOR DELETE
TO authenticated
USING (public.authorize_for_admin());

-- testing_center_staff ---------------------------------------------------------------------------
-- A center_admin manages only proctor rows of their own center, and never their own row. UPDATE
-- applies the rule to both the old row (USING) and the new row (WITH CHECK), so a center_admin
-- cannot demote or edit another center_admin, promote a proctor, move a row to another center, or
-- edit themselves.

CREATE POLICY "center staff can view their center's staff"
ON public.testing_center_staff
FOR SELECT
TO authenticated
USING (testing_center_id IN (SELECT public.user_testing_center_ids('proctor')));

CREATE POLICY "admins and center admins add staff"
ON public.testing_center_staff
FOR INSERT
TO authenticated
WITH CHECK (
  public.authorize_for_admin()
  OR (
    testing_center_id IN (SELECT public.user_testing_center_ids('center_admin'))
    AND role = 'proctor'
    AND user_id <> (SELECT auth.uid())
  )
);

CREATE POLICY "admins and center admins update staff"
ON public.testing_center_staff
FOR UPDATE
TO authenticated
USING (
  public.authorize_for_admin()
  OR (
    testing_center_id IN (SELECT public.user_testing_center_ids('center_admin'))
    AND role = 'proctor'
    AND user_id <> (SELECT auth.uid())
  )
)
WITH CHECK (
  public.authorize_for_admin()
  OR (
    testing_center_id IN (SELECT public.user_testing_center_ids('center_admin'))
    AND role = 'proctor'
    AND user_id <> (SELECT auth.uid())
  )
);

CREATE POLICY "admins and center admins remove staff"
ON public.testing_center_staff
FOR DELETE
TO authenticated
USING (
  public.authorize_for_admin()
  OR (
    testing_center_id IN (SELECT public.user_testing_center_ids('center_admin'))
    AND role = 'proctor'
    AND user_id <> (SELECT auth.uid())
  )
);

-- proctor_check_in_events ------------------------------------------------------------------------
-- Read-only. No INSERT/UPDATE/DELETE policy or grant: the proctor-* edge functions write with the
-- service role after checking the caller. A center admin (or platform admin) reads the center's
-- full history; a plain proctor reads only the last 24 hours, which is all the desk needs.

CREATE POLICY "center admins can view their center's check-in events"
ON public.proctor_check_in_events
FOR SELECT
TO authenticated
USING (testing_center_id IN (SELECT public.user_testing_center_ids('center_admin')));

CREATE POLICY "proctors can view their center's recent check-in events"
ON public.proctor_check_in_events
FOR SELECT
TO authenticated
USING (
  created_at >= now() - interval '24 hours'
  AND testing_center_id IN (SELECT public.user_testing_center_ids('proctor'))
);

-- proctor_staff_lookup_events --------------------------------------------------------------------
-- Center admins (and platform admins) only; written by proctor-staff-lookup with the service role.

CREATE POLICY "center admins can view their center's staff lookups"
ON public.proctor_staff_lookup_events
FOR SELECT
TO authenticated
USING (testing_center_id IN (SELECT public.user_testing_center_ids('center_admin')));

-- proctor_rate_limits has RLS enabled and no policy: only the service role (which bypasses RLS)
-- reaches it, through consume_proctor_rate_limit().

-- ---------------------------------------------------------------------------------------------
-- 7a. Per-proctor rate limit
-- ---------------------------------------------------------------------------------------------
-- Counts one request by p_actor_user_id to p_endpoint in the current fixed window of
-- p_window_seconds and returns true if it is within p_limit, false (without counting it) if not.
-- One INSERT ... ON CONFLICT DO UPDATE, so concurrent requests cannot both take the last slot.
-- About one call in fifty also deletes windows older than an hour.

CREATE FUNCTION public.consume_proctor_rate_limit(
  p_actor_user_id uuid,
  p_endpoint text,
  p_limit integer,
  p_window_seconds integer DEFAULT 60
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_window_start timestamptz;
  v_count integer;
BEGIN
  IF p_actor_user_id IS NULL OR p_endpoint IS NULL THEN
    RAISE EXCEPTION 'actor and endpoint are required' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'p_limit must be a positive integer' USING ERRCODE = '22023';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'p_window_seconds must be between 1 and 3600' USING ERRCODE = '22023';
  END IF;

  v_window_start := pg_catalog.to_timestamp(
    pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.now()) / p_window_seconds) * p_window_seconds
  );

  INSERT INTO public.proctor_rate_limits AS rl (actor_user_id, endpoint, window_start, request_count)
  VALUES (p_actor_user_id, p_endpoint, v_window_start, 1)
  ON CONFLICT (actor_user_id, endpoint, window_start) DO UPDATE
    SET request_count = rl.request_count + 1
    WHERE rl.request_count < p_limit
  RETURNING rl.request_count INTO v_count;

  IF pg_catalog.random() < 0.02 THEN
    DELETE FROM public.proctor_rate_limits
    WHERE window_start < pg_catalog.now() - interval '1 hour';
  END IF;

  -- No row comes back when the WHERE refused the update: the window is full.
  RETURN v_count IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_proctor_rate_limit(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_proctor_rate_limit(uuid, text, integer, integer) TO service_role;

COMMENT ON FUNCTION public.consume_proctor_rate_limit(uuid, text, integer, integer) IS
  'Count one request against a per-actor, per-endpoint fixed-window limit. True if allowed, false if the window is full. Service role only.';

-- ---------------------------------------------------------------------------------------------
-- 8. Realtime: cbtf-center:<testing_center_id> broadcast channel
-- ---------------------------------------------------------------------------------------------
-- The proctor-check-in and proctor-undo-check-in edge functions broadcast a non-PII delta here so
-- sibling desks re-read proctor_check_in_events. Joining needs the same access as reading the
-- events. A separate permissive policy (like discussion_thread_channel_access), so
-- check_unified_realtime_authorization() is unchanged. Like that function's policy it reads the
-- channel being joined from realtime.topic(). The CASE keeps the bigint cast from running on
-- another channel's topic.

CREATE POLICY cbtf_center_channel_access ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    CASE
      WHEN realtime.topic() ~ '^cbtf-center:[0-9]{1,18}$' THEN
        (substring(realtime.topic() FROM 13))::bigint IN (SELECT public.user_testing_center_ids('proctor'))
      ELSE false
    END
  );

COMMENT ON POLICY cbtf_center_channel_access ON realtime.messages IS
  'Staff of a testing center (and platform admins) can join cbtf-center:<testing_center_id>, which carries non-PII check-in deltas.';
