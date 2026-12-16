-- =============================================================================================
-- PrairieTest CBTF Proctored Self-Reviews & Unique Generated Exams (Flattened Migration)
--
-- Sections:
--   1. Capability (manage_prairietest_exams) & per-course Vault webhook configuration
--   2. Core tables (exam bindings, allow/deny access, webhook log, DAS overrides, attempts, answer keys)
--   3. Client IP extraction, CIDR/window helpers, global deny_access, middleware & readiness RPCs
--   4. Per-student review identity (review_owner_profile_id), scheduling guards & Realtime routing
--   5. Submission freeze on CBTF check-in & post-freeze inactive push handling
--   6. Durable attempt lifecycle, webhook application, expiry cron & atomic exam provisioning
--   7. RLS policies across exam tables, rubrics, reviews, submissions, storage & deny_access lockdown
--   8. Submission/assignment delete paths & rubric-criteria answer-key deletion guard
-- =============================================================================================

-- =============================================================================================
-- SECTION 1: 20261216120000_prairietest_capability_and_webhook_config.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 1 of 8: the manage_prairietest_exams capability and the
-- per-course webhook configuration.
--
-- Capability: manage_prairietest_exams lets a staff member configure the course's PrairieTest
-- webhook (URL token and shared secret), link exams to assignments, see CBTF sessions and webhook
-- deliveries, manage DAS/manual overrides and unfreeze submissions. It goes on every existing
-- class's default instructor role; seed_default_class_roles() gives new classes' instructor role
-- every capability through its CROSS JOIN, so no change is needed there.
--
-- Webhook secret: stored exactly like the course Gemini key (20261108110000). The secret lives only
-- in vault.secrets; course_secrets.course_prairietest_webhook_secrets maps a class to the Vault
-- secret it owns. course_secrets is not exposed through PostgREST and no client role has USAGE on
-- it. An AFTER DELETE trigger removes the owned Vault secret, both for explicit removal and for the
-- ON DELETE CASCADE from classes.
--
-- Webhook URL token: public.course_prairietest_configs holds the unguessable token that names the
-- course in the webhook URL (POST /functions/v1/prairietest-webhook/<token>) and an enabled flag.
-- The token is not a credential on its own: every delivery must also carry a valid
-- PrairieTest-Signature made with the course secret.
--
-- RPCs (SECURITY DEFINER, fixed error messages, never echo the secret):
--   set_course_prairietest_webhook_secret(class, secret)     manage_prairietest_exams
--   clear_course_prairietest_webhook_secret(class)           manage_prairietest_exams
--   rotate_course_prairietest_webhook_token(class)           manage_prairietest_exams
--   get_course_prairietest_config_status(class)              manage_prairietest_exams
--   get_course_prairietest_webhook_auth(token)               service_role only (the Edge Function)

-- ---------------------------------------------------------------------------------------------
-- 1. Capability
-- ---------------------------------------------------------------------------------------------

INSERT INTO public.capabilities (name, description)
VALUES (
  'manage_prairietest_exams',
  'Configure PrairieTest webhook integration, link exams, monitor CBTF sessions, and manage DAS/CIDR overrides'
)
ON CONFLICT (name) DO NOTHING;

INSERT INTO public.role_capabilities (role_id, capability)
SELECT cr.id, 'manage_prairietest_exams'
FROM public.class_roles cr
WHERE cr.default_for = 'instructor'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- 2. Vault-backed secret mapping (private schema)
-- ---------------------------------------------------------------------------------------------

DO $vault_guard$
BEGIN
  IF NOT has_function_privilege(current_user, 'vault.create_secret(text, text, text, uuid)', 'EXECUTE')
     OR NOT has_function_privilege(current_user, 'vault.update_secret(uuid, text, text, text, uuid)', 'EXECUTE')
     OR NOT has_table_privilege(current_user, 'vault.secrets', 'SELECT')
     OR NOT has_table_privilege(current_user, 'vault.secrets', 'DELETE')
     OR NOT has_table_privilege(current_user, 'vault.decrypted_secrets', 'SELECT') THEN
    RAISE EXCEPTION 'course PrairieTest webhook secret storage requires Vault create/update/delete privileges for %', current_user;
  END IF;
END
$vault_guard$;

CREATE TABLE course_secrets.course_prairietest_webhook_secrets (
  class_id bigint PRIMARY KEY REFERENCES public.classes(id) ON DELETE CASCADE,
  vault_secret_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);
COMMENT ON TABLE course_secrets.course_prairietest_webhook_secrets IS
  'Maps a class to the Vault secret holding its PrairieTest webhook signing secret. At most one per class. Deleting a row deletes the owned Vault secret (trigger).';
ALTER TABLE course_secrets.course_prairietest_webhook_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE course_secrets.course_prairietest_webhook_secrets FROM PUBLIC, anon, authenticated, service_role;

-- course_secrets.delete_owned_vault_secret (20261108110000) reads only OLD.vault_secret_id, so it
-- serves this mapping too.
CREATE TRIGGER course_prairietest_webhook_secrets_delete_vault_secret
AFTER DELETE ON course_secrets.course_prairietest_webhook_secrets
FOR EACH ROW EXECUTE FUNCTION course_secrets.delete_owned_vault_secret();

CREATE FUNCTION course_secrets.forbid_prairietest_mapping_rekey()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.class_id IS DISTINCT FROM OLD.class_id OR NEW.vault_secret_id IS DISTINCT FROM OLD.vault_secret_id THEN
    RAISE EXCEPTION 'course_prairietest_webhook_secrets rows cannot change class or secret';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION course_secrets.forbid_prairietest_mapping_rekey() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER course_prairietest_webhook_secrets_forbid_rekey
BEFORE UPDATE ON course_secrets.course_prairietest_webhook_secrets
FOR EACH ROW EXECUTE FUNCTION course_secrets.forbid_prairietest_mapping_rekey();

CREATE FUNCTION course_secrets.forbid_prairietest_mapping_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'course_prairietest_webhook_secrets cannot be truncated; delete rows so their Vault secrets are removed';
END;
$$;
REVOKE ALL ON FUNCTION course_secrets.forbid_prairietest_mapping_truncate() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER course_prairietest_webhook_secrets_forbid_truncate
BEFORE TRUNCATE ON course_secrets.course_prairietest_webhook_secrets
FOR EACH STATEMENT EXECUTE FUNCTION course_secrets.forbid_prairietest_mapping_truncate();

CREATE FUNCTION course_secrets.prairietest_secret_configured(p_class_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM course_secrets.course_prairietest_webhook_secrets m
    JOIN vault.secrets s ON s.id = m.vault_secret_id
    WHERE m.class_id = p_class_id
  );
$$;
REVOKE ALL ON FUNCTION course_secrets.prairietest_secret_configured(bigint) FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Public course config (webhook URL token + enabled flag)
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.course_prairietest_configs (
  class_id bigint PRIMARY KEY REFERENCES public.classes(id) ON DELETE CASCADE,
  webhook_token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.course_prairietest_configs IS
  'Per-course PrairieTest webhook configuration: the URL token that names the course and whether deliveries are accepted. The signing secret lives in Vault (course_secrets.course_prairietest_webhook_secrets).';

ALTER TABLE public.course_prairietest_configs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.course_prairietest_configs FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.course_prairietest_configs TO authenticated;
GRANT ALL ON TABLE public.course_prairietest_configs TO service_role;

CREATE POLICY "PrairieTest managers read course config" ON public.course_prairietest_configs
  FOR SELECT TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));
CREATE POLICY "PrairieTest managers create course config" ON public.course_prairietest_configs
  FOR INSERT TO authenticated
  WITH CHECK (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));
CREATE POLICY "PrairieTest managers edit course config" ON public.course_prairietest_configs
  FOR UPDATE TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')))
  WITH CHECK (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));
CREATE POLICY "PrairieTest managers delete course config" ON public.course_prairietest_configs
  FOR DELETE TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));

CREATE TRIGGER set_updated_at_on_course_prairietest_configs
BEFORE UPDATE ON public.course_prairietest_configs
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- A config row also marks the class as using PrairieTest for the RLS prefilter in part 7
-- (prairietest_class_ids), which keeps student-owned exam reviews owner-only. So it stays while the
-- class has exam bindings or attempts; disable it instead. Deleting the class removes it.
CREATE FUNCTION public.course_prairietest_configs_guard_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.classes c WHERE c.id = OLD.class_id)
     AND (
       EXISTS (SELECT 1 FROM public.assignment_prairietest_exams ape WHERE ape.class_id = OLD.class_id)
       OR EXISTS (SELECT 1 FROM public.prairietest_exam_attempts pea WHERE pea.class_id = OLD.class_id)
     ) THEN
    RAISE EXCEPTION 'This course has PrairieTest exams or attempts; disable the webhook instead of deleting its configuration'
      USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.course_prairietest_configs_guard_delete() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER course_prairietest_configs_guard_delete
BEFORE DELETE ON public.course_prairietest_configs
FOR EACH ROW EXECUTE FUNCTION public.course_prairietest_configs_guard_delete();

-- ---------------------------------------------------------------------------------------------
-- 4. RPCs
-- ---------------------------------------------------------------------------------------------

-- Shared guard: signed-in caller with manage_prairietest_exams in the class.
CREATE FUNCTION public.authorize_prairietest_manager(p_class_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
     AND p_class_id IS NOT NULL
     AND p_class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'));
$$;
COMMENT ON FUNCTION public.authorize_prairietest_manager(bigint) IS
  'True when the signed-in caller holds manage_prairietest_exams in the class.';
REVOKE ALL ON FUNCTION public.authorize_prairietest_manager(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_prairietest_manager(bigint) TO authenticated, service_role;

CREATE FUNCTION public.get_course_prairietest_config_status(p_class_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_config public.course_prairietest_configs%ROWTYPE;
BEGIN
  IF NOT public.authorize_prairietest_manager(p_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_config FROM public.course_prairietest_configs WHERE class_id = p_class_id;

  RETURN jsonb_build_object(
    'configured', course_secrets.prairietest_secret_configured(p_class_id),
    'webhook_token', v_config.webhook_token,
    'enabled', COALESCE(v_config.enabled, false)
  );
END;
$$;
COMMENT ON FUNCTION public.get_course_prairietest_config_status(bigint) IS
  'manage_prairietest_exams: whether a webhook secret is stored, the webhook URL token, and whether deliveries are accepted. Never returns secret material or Vault ids.';
REVOKE ALL ON FUNCTION public.get_course_prairietest_config_status(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_course_prairietest_config_status(bigint) TO authenticated, service_role;

CREATE FUNCTION public.set_course_prairietest_webhook_secret(p_class_id bigint, p_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  v_secret text;
  v_secret_id uuid;
  v_outcome text;
BEGIN
  IF NOT public.authorize_prairietest_manager(p_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  v_secret := regexp_replace(
    COALESCE(p_secret, ''),
    '^[[:space:]   -​    　﻿]+|[[:space:]   -​    　﻿]+$',
    '',
    'g'
  );
  IF v_secret = '' THEN
    RAISE EXCEPTION 'Webhook secret is required' USING ERRCODE = '22023';
  END IF;
  IF length(v_secret) > 4096 THEN
    RAISE EXCEPTION 'Webhook secret is too long' USING ERRCODE = '22023';
  END IF;

  BEGIN
    PERFORM 1 FROM public.classes WHERE id = p_class_id FOR NO KEY UPDATE;
    IF NOT FOUND OR NOT public.authorize_prairietest_manager(p_class_id) THEN
      RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    END IF;

    SELECT m.vault_secret_id INTO v_secret_id
    FROM course_secrets.course_prairietest_webhook_secrets m
    WHERE m.class_id = p_class_id;

    IF v_secret_id IS NOT NULL THEN
      PERFORM 1 FROM vault.secrets s WHERE s.id = v_secret_id;
      IF FOUND THEN
        PERFORM vault.update_secret(v_secret_id, v_secret);
        IF NOT EXISTS (
          SELECT 1 FROM vault.decrypted_secrets d WHERE d.id = v_secret_id AND d.decrypted_secret = v_secret
        ) THEN
          RAISE EXCEPTION 'vault secret update did not apply';
        END IF;
        UPDATE course_secrets.course_prairietest_webhook_secrets
        SET updated_at = now(), updated_by = auth.uid()
        WHERE class_id = p_class_id;
        v_outcome := 'replaced';
      ELSE
        DELETE FROM course_secrets.course_prairietest_webhook_secrets WHERE class_id = p_class_id;
        v_secret_id := NULL;
      END IF;
    END IF;

    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_secret,
        'course_prairietest_webhook_secret:' || p_class_id::text,
        'Course-owned PrairieTest webhook signing secret'
      );
      INSERT INTO course_secrets.course_prairietest_webhook_secrets (class_id, vault_secret_id, updated_by)
      VALUES (p_class_id, v_secret_id, auth.uid());
      v_outcome := 'saved';
    END IF;

    -- A course gets its webhook URL token the first time a secret is saved.
    INSERT INTO public.course_prairietest_configs (class_id) VALUES (p_class_id)
    ON CONFLICT (class_id) DO NOTHING;
  EXCEPTION
    WHEN lock_not_available THEN
      RAISE EXCEPTION 'The course is busy; try again' USING ERRCODE = '55P03';
    WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    WHEN OTHERS THEN
      RAISE LOG 'set_course_prairietest_webhook_secret failed for class %: sqlstate %', p_class_id, SQLSTATE;
      RAISE EXCEPTION 'Credential operation failed' USING ERRCODE = 'XX000';
  END;

  RETURN jsonb_build_object('configured', true, 'outcome', v_outcome);
END;
$$;
COMMENT ON FUNCTION public.set_course_prairietest_webhook_secret(bigint, text) IS
  'manage_prairietest_exams: save or replace the course PrairieTest webhook signing secret in Vault, creating the course webhook config on first save. Never echoes the secret.';
REVOKE ALL ON FUNCTION public.set_course_prairietest_webhook_secret(bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_course_prairietest_webhook_secret(bigint, text) TO authenticated, service_role;

CREATE FUNCTION public.clear_course_prairietest_webhook_secret(p_class_id bigint)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
  IF NOT public.authorize_prairietest_manager(p_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  BEGIN
    PERFORM 1 FROM public.classes WHERE id = p_class_id FOR NO KEY UPDATE;
    IF NOT FOUND OR NOT public.authorize_prairietest_manager(p_class_id) THEN
      RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    END IF;
    -- The AFTER DELETE trigger removes the owned Vault secret in this transaction.
    DELETE FROM course_secrets.course_prairietest_webhook_secrets WHERE class_id = p_class_id;
  EXCEPTION
    WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    WHEN lock_not_available THEN
      RAISE EXCEPTION 'The course is busy; try again' USING ERRCODE = '55P03';
    WHEN OTHERS THEN
      RAISE LOG 'clear_course_prairietest_webhook_secret failed for class %: sqlstate %', p_class_id, SQLSTATE;
      RAISE EXCEPTION 'Credential operation failed' USING ERRCODE = 'XX000';
  END;
END;
$$;
COMMENT ON FUNCTION public.clear_course_prairietest_webhook_secret(bigint) IS
  'manage_prairietest_exams: remove the course PrairieTest webhook secret and its Vault secret. Deliveries then fail signature verification. Succeeds when no secret is stored.';
REVOKE ALL ON FUNCTION public.clear_course_prairietest_webhook_secret(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.clear_course_prairietest_webhook_secret(bigint) TO authenticated, service_role;

CREATE FUNCTION public.rotate_course_prairietest_webhook_token(p_class_id bigint)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token uuid := gen_random_uuid();
BEGIN
  IF NOT public.authorize_prairietest_manager(p_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.course_prairietest_configs (class_id, webhook_token)
  VALUES (p_class_id, v_token)
  ON CONFLICT (class_id) DO UPDATE SET webhook_token = EXCLUDED.webhook_token;

  RETURN v_token;
END;
$$;
COMMENT ON FUNCTION public.rotate_course_prairietest_webhook_token(bigint) IS
  'manage_prairietest_exams: issue a new webhook URL token for the course (creating its config if needed). The old URL stops working immediately.';
REVOKE ALL ON FUNCTION public.rotate_course_prairietest_webhook_token(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rotate_course_prairietest_webhook_token(bigint) TO authenticated, service_role;

CREATE FUNCTION public.get_course_prairietest_webhook_auth(p_webhook_token uuid)
RETURNS TABLE (class_id bigint, enabled boolean, secret text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.class_id, c.enabled, d.decrypted_secret
  FROM public.course_prairietest_configs c
  LEFT JOIN course_secrets.course_prairietest_webhook_secrets m ON m.class_id = c.class_id
  LEFT JOIN vault.decrypted_secrets d ON d.id = m.vault_secret_id
  WHERE c.webhook_token = p_webhook_token;
$$;
COMMENT ON FUNCTION public.get_course_prairietest_webhook_auth(uuid) IS
  'Service role only (prairietest-webhook Edge Function): resolves a webhook URL token to its class, enabled flag and decrypted signing secret.';
REVOKE ALL ON FUNCTION public.get_course_prairietest_webhook_auth(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_course_prairietest_webhook_auth(uuid) TO service_role;

-- =============================================================================================
-- SECTION 2: 20261216120100_prairietest_core_tables.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 2 of 8: tables and columns.
--
-- Entities, kept separate on purpose (Codex review H3):
--   assignment_prairietest_exams       exam binding: one PrairieTest exam_uuid per assignment, and one
--                                      assignment per (class, exam_uuid). Not copied with assignments.
--   prairietest_webhook_events         immutable delivery history, deduplicated on (class, event id).
--   prairietest_allow_access           latest external scheduling state per (class, exam, user_uid).
--   prairietest_deny_access            latest CBTF lockdown ranges per (class, deny_uuid).
--   assignment_prairietest_overrides   DAS/instructor accommodations per (assignment, student).
--   prairietest_exam_attempts          the student's durable sitting: binds one student to one frozen
--                                      submission, their own self-review and its review assignment.
--   submission_criterion_answer_keys   staff-only per-submission, per-criterion answer keys.
--
-- Column changes:
--   submission_reviews.review_owner_profile_id   NULL for shared reviews (grading, code walk, legacy
--       self-review); a student's profile for a student-owned exam self-review. The single
--       (submission_id, rubric_id) unique constraint becomes two partial unique indexes, so a group
--       submission can carry one exam self-review per member (Codex B1). Every SQL caller that relied
--       on the old constraint is updated in part 4; ON CONFLICT targets must now name the predicate.
--   review_assignments.deadline_source            'assignment' (default), 'manual' or 'prairietest'.
--       Ordinary due-date machinery skips 'prairietest' rows (Codex H1).
--   review_assignments.completion_source          'student', 'expired', 'revoked' or 'staff'. Expiry
--       and revocation bypass rubric completeness validation; voluntary completion does not (B3).
--   submissions.frozen_at / frozen_reason         a frozen active submission stays active: new pushes
--       are recorded inactive and promotion is refused until staff unfreeze it (B4).
--   submissions.provisioned_import_digest         digest of an instructor-provisioned exam import, for
--       idempotent CLI retries (Use Case 2).
--
-- Every new foreign key into submissions is NO ACTION and is registered in
-- scripts/CheckDeletePaths.ts (B6). The delete paths are updated in part 8.

-- ---------------------------------------------------------------------------------------------
-- 1. Exam binding
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.assignment_prairietest_exams (
  assignment_id bigint PRIMARY KEY REFERENCES public.assignments(id) ON DELETE CASCADE,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  exam_uuid uuid NOT NULL,
  release_rubric_id bigint NOT NULL REFERENCES public.rubrics(id) ON DELETE RESTRICT,
  freeze_submission_on_exam_start boolean NOT NULL DEFAULT true,
  hide_submission_until_exam_access boolean NOT NULL DEFAULT false,
  disallow_student_uploads boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assignment_prairietest_exams_class_exam_unique UNIQUE (class_id, exam_uuid)
);
COMMENT ON TABLE public.assignment_prairietest_exams IS
  'Binds an assignment to one PrairieTest exam (exam_uuid). The assignment''s self-review rubric becomes a proctored, window-bounded self-review; release_rubric_id (a grading-review or code-walk rubric of the same assignment) controls post-exam visibility.';
CREATE INDEX idx_assignment_prairietest_exams_release_rubric ON public.assignment_prairietest_exams (release_rubric_id);

-- ---------------------------------------------------------------------------------------------
-- 2. External webhook state
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.prairietest_webhook_events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  event_name text NOT NULL CHECK (event_name IN ('allow_access', 'deny_access')),
  event_created_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN (
    'applied', 'duplicate', 'ignored_stale', 'unmatched_exam', 'unmatched_user', 'missing_submission', 'error'
  )),
  detail text NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prairietest_webhook_events_class_event_unique UNIQUE (class_id, event_id)
);
COMMENT ON TABLE public.prairietest_webhook_events IS
  'Every PrairieTest webhook delivery accepted for a course, one row per event id. A redelivery of an event that ended in status ''error'' is processed again; any other redelivery is a duplicate. Pruned after 90 days.';
CREATE INDEX idx_prairietest_webhook_events_class_received ON public.prairietest_webhook_events (class_id, received_at DESC);
CREATE INDEX idx_prairietest_webhook_events_received ON public.prairietest_webhook_events (received_at);

CREATE TABLE public.prairietest_allow_access (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  exam_uuid uuid NOT NULL,
  user_uid text NOT NULL CHECK (user_uid = lower(btrim(user_uid)) AND user_uid <> ''),
  user_uin text NULL,
  resolved_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_profile_id uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  access_start timestamptz NOT NULL,
  access_end timestamptz NOT NULL,
  cidr_blocks cidr[] NOT NULL DEFAULT '{}',
  event_created_at timestamptz NOT NULL,
  last_event_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prairietest_allow_access_class_exam_user_unique UNIQUE (class_id, exam_uuid, user_uid)
);
COMMENT ON TABLE public.prairietest_allow_access IS
  'Latest PrairieTest allow_access state per (class, exam, user_uid). A newer event (created, then event id as tie-break) replaces an older one. An empty cidr_blocks grants no access.';
CREATE INDEX idx_prairietest_allow_access_user_window ON public.prairietest_allow_access (resolved_user_id, access_start, access_end);
CREATE INDEX idx_prairietest_allow_access_exam_end ON public.prairietest_allow_access (class_id, exam_uuid, access_end);

CREATE TABLE public.prairietest_deny_access (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  deny_uuid uuid NOT NULL,
  deny_start timestamptz NOT NULL,
  deny_end timestamptz NOT NULL,
  cidr_blocks cidr[] NOT NULL DEFAULT '{}',
  event_created_at timestamptz NOT NULL,
  last_event_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prairietest_deny_access_class_deny_unique UNIQUE (class_id, deny_uuid)
);
COMMENT ON TABLE public.prairietest_deny_access IS
  'Latest PrairieTest deny_access ranges. A non-staff request from an address in an active range is locked out of Pawtograder in every course, except the exam it currently holds allow_access for. An empty cidr_blocks blocks nothing.';
CREATE INDEX idx_prairietest_deny_access_window ON public.prairietest_deny_access (deny_start, deny_end);

-- ---------------------------------------------------------------------------------------------
-- 3. Accommodations
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.assignment_prairietest_overrides (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  assignment_id bigint NOT NULL REFERENCES public.assignments(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  bypass_cidr boolean NOT NULL DEFAULT false,
  override_cidr_blocks cidr[] NULL,
  manual_access_start timestamptz NULL,
  manual_access_end timestamptz NULL,
  window_revision timestamptz NOT NULL DEFAULT now(),
  reason text NULL,
  created_by uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assignment_prairietest_overrides_assignment_profile_unique UNIQUE (assignment_id, profile_id),
  CONSTRAINT assignment_prairietest_overrides_manual_window_pair
    CHECK ((manual_access_start IS NULL) = (manual_access_end IS NULL)),
  CONSTRAINT assignment_prairietest_overrides_manual_window_order
    CHECK (manual_access_start IS NULL OR manual_access_start < manual_access_end)
);
COMMENT ON TABLE public.assignment_prairietest_overrides IS
  'Per-student PrairieTest accommodations: skip the CIDR check, allow other networks, or open a manual exam window. reason is sensitive accommodation text.';
CREATE INDEX idx_assignment_prairietest_overrides_profile ON public.assignment_prairietest_overrides (profile_id);
CREATE INDEX idx_assignment_prairietest_overrides_class ON public.assignment_prairietest_overrides (class_id);

-- ---------------------------------------------------------------------------------------------
-- 4. Per-student review identity, scheduling source, completion source, freeze
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.submission_reviews
  ADD COLUMN review_owner_profile_id uuid NULL REFERENCES public.profiles(id) ON DELETE CASCADE;
COMMENT ON COLUMN public.submission_reviews.review_owner_profile_id IS
  'NULL for a shared review (one per submission and rubric). Set for a student-owned PrairieTest exam self-review: only staff and that student can read it or its comments.';

ALTER TABLE public.submission_reviews DROP CONSTRAINT submission_reviews_submission_rubric_unique;
CREATE UNIQUE INDEX idx_submission_reviews_shared_unique
  ON public.submission_reviews (submission_id, rubric_id)
  WHERE review_owner_profile_id IS NULL;
CREATE UNIQUE INDEX idx_submission_reviews_per_student_unique
  ON public.submission_reviews (submission_id, rubric_id, review_owner_profile_id)
  WHERE review_owner_profile_id IS NOT NULL;
CREATE INDEX idx_submission_reviews_owner
  ON public.submission_reviews (review_owner_profile_id)
  WHERE review_owner_profile_id IS NOT NULL;

ALTER TABLE public.review_assignments
  ADD COLUMN deadline_source text NOT NULL DEFAULT 'assignment'
    CONSTRAINT review_assignments_deadline_source_check CHECK (deadline_source IN ('assignment', 'manual', 'prairietest')),
  ADD COLUMN completion_source text NULL
    CONSTRAINT review_assignments_completion_source_check CHECK (completion_source IN ('student', 'expired', 'revoked', 'staff'));
COMMENT ON COLUMN public.review_assignments.deadline_source IS
  'Who owns due_date: the assignment schedule (default), a manual staff edit, or a PrairieTest exam window. Assignment due-date changes and extensions never move a prairietest row.';
COMMENT ON COLUMN public.review_assignments.completion_source IS
  'How the review assignment was completed: by its assignee (student), by staff, or automatically when a PrairieTest window expired or was revoked. Only expired/revoked skip rubric completeness validation.';

ALTER TABLE public.submissions
  ADD COLUMN frozen_at timestamptz NULL,
  ADD COLUMN frozen_reason text NULL,
  ADD COLUMN provisioned_import_digest text NULL;
COMMENT ON COLUMN public.submissions.frozen_at IS
  'Set while the submission is bound to a PrairieTest exam attempt. A frozen active submission stays active: later pushes are recorded inactive, and promotion is refused until staff unfreeze it.';
COMMENT ON COLUMN public.submissions.provisioned_import_digest IS
  'Digest of the instructor-provisioned exam import that created this submission (publish_provisioned_exam_submission), used to make CLI retries idempotent.';

-- ---------------------------------------------------------------------------------------------
-- 5. Durable exam attempts
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.prairietest_exam_attempts (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  assignment_id bigint NOT NULL REFERENCES public.assignments(id) ON DELETE CASCADE,
  exam_uuid uuid NULL,
  student_profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  submission_id bigint NULL REFERENCES public.submissions(id) ON DELETE NO ACTION,
  submission_review_id bigint NULL REFERENCES public.submission_reviews(id) ON DELETE NO ACTION,
  review_assignment_id bigint NULL REFERENCES public.review_assignments(id) ON DELETE NO ACTION,
  state text NOT NULL CHECK (state IN ('waiting_for_submission', 'active', 'submitted', 'expired', 'revoked')),
  effective_start timestamptz NOT NULL,
  effective_end timestamptz NOT NULL,
  last_applied_event_created_at timestamptz NULL,
  reopen_count integer NOT NULL DEFAULT 0,
  completed_at timestamptz NULL,
  completion_source text NULL CHECK (completion_source IN ('student', 'expired', 'revoked', 'staff')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prairietest_exam_attempts_assignment_student_unique UNIQUE (assignment_id, student_profile_id),
  CONSTRAINT prairietest_exam_attempts_bound_unless_waiting CHECK (
    state = 'waiting_for_submission'
    OR (submission_id IS NOT NULL AND submission_review_id IS NOT NULL AND review_assignment_id IS NOT NULL)
  )
);
COMMENT ON TABLE public.prairietest_exam_attempts IS
  'One durable, resumable PrairieTest exam sitting per student per assignment. Binds the student to a frozen submission, their own self-review (submission_reviews.review_owner_profile_id) and its review assignment. Later allow_access events resume and may reopen the same row.';
CREATE INDEX idx_prairietest_exam_attempts_active_end
  ON public.prairietest_exam_attempts (class_id, effective_end)
  WHERE state = 'active';
CREATE INDEX idx_prairietest_exam_attempts_waiting
  ON public.prairietest_exam_attempts (assignment_id)
  WHERE state = 'waiting_for_submission';
CREATE INDEX idx_prairietest_exam_attempts_submission ON public.prairietest_exam_attempts (submission_id);
CREATE INDEX idx_prairietest_exam_attempts_review ON public.prairietest_exam_attempts (submission_review_id);
CREATE INDEX idx_prairietest_exam_attempts_review_assignment ON public.prairietest_exam_attempts (review_assignment_id);
CREATE INDEX idx_prairietest_exam_attempts_student ON public.prairietest_exam_attempts (student_profile_id);
CREATE INDEX idx_prairietest_exam_attempts_class ON public.prairietest_exam_attempts (class_id);

-- ---------------------------------------------------------------------------------------------
-- 6. Staff-only answer keys
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.submission_criterion_answer_keys (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  class_id bigint NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  submission_id bigint NOT NULL REFERENCES public.submissions(id) ON DELETE NO ACTION,
  rubric_criteria_id bigint NOT NULL REFERENCES public.rubric_criteria(id) ON DELETE RESTRICT,
  content text NOT NULL,
  metadata jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT submission_criterion_answer_keys_submission_criterion_unique UNIQUE (submission_id, rubric_criteria_id)
);
COMMENT ON TABLE public.submission_criterion_answer_keys IS
  'Staff-only answer key for one rubric criterion on one (typically instructor-provisioned) submission. Never readable by students. Deleting a criterion that still has keys is refused unless confirmed (update_rubric_full_with_report).';
CREATE INDEX idx_submission_criterion_answer_keys_criteria ON public.submission_criterion_answer_keys (rubric_criteria_id);
CREATE INDEX idx_submission_criterion_answer_keys_class ON public.submission_criterion_answer_keys (class_id);

-- Staging-path lookups in can_access_submission_storage_path (part 7) resolve a storage key to its
-- submission_files row.
CREATE INDEX idx_submission_files_storage_key
  ON public.submission_files (storage_key)
  WHERE storage_key IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- 7. Grants, RLS enablement and staff policies (student policies are in part 7)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.assignment_prairietest_exams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prairietest_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prairietest_allow_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prairietest_deny_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignment_prairietest_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prairietest_exam_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submission_criterion_answer_keys ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.assignment_prairietest_exams,
  public.prairietest_webhook_events,
  public.prairietest_allow_access,
  public.prairietest_deny_access,
  public.assignment_prairietest_overrides,
  public.prairietest_exam_attempts,
  public.submission_criterion_answer_keys
FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE
  public.assignment_prairietest_exams,
  public.prairietest_webhook_events,
  public.prairietest_allow_access,
  public.prairietest_deny_access,
  public.assignment_prairietest_overrides,
  public.prairietest_exam_attempts,
  public.submission_criterion_answer_keys
TO service_role;

-- Exam bindings change through upsert/delete_assignment_prairietest_exam (part 6), which validate
-- the binding; clients only read.
GRANT SELECT ON TABLE public.assignment_prairietest_exams TO authenticated;
-- Webhook state and attempts are written only by SECURITY DEFINER functions.
GRANT SELECT ON TABLE public.prairietest_webhook_events, public.prairietest_allow_access,
  public.prairietest_deny_access, public.prairietest_exam_attempts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.assignment_prairietest_overrides,
  public.submission_criterion_answer_keys TO authenticated;

CREATE POLICY "PrairieTest managers read webhook events" ON public.prairietest_webhook_events
  FOR SELECT TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));

CREATE POLICY "PrairieTest managers read allow_access" ON public.prairietest_allow_access
  FOR SELECT TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));

CREATE POLICY "PrairieTest managers read deny_access" ON public.prairietest_deny_access
  FOR SELECT TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));

CREATE POLICY "PrairieTest managers read overrides" ON public.assignment_prairietest_overrides
  FOR SELECT TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));
CREATE POLICY "PrairieTest managers create overrides" ON public.assignment_prairietest_overrides
  FOR INSERT TO authenticated
  WITH CHECK (
    class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
    AND created_by = auth.uid()
  );
CREATE POLICY "PrairieTest managers edit overrides" ON public.assignment_prairietest_overrides
  FOR UPDATE TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')))
  WITH CHECK (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));
CREATE POLICY "PrairieTest managers delete overrides" ON public.assignment_prairietest_overrides
  FOR DELETE TO authenticated
  USING (class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams')));

-- Answer keys: staff only, at every point in the exam lifecycle. There is deliberately no student
-- branch.
CREATE POLICY "Graders and PrairieTest managers read answer keys" ON public.submission_criterion_answer_keys
  FOR SELECT TO authenticated
  USING (
    class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
    OR class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
  );
CREATE POLICY "Exam managers create answer keys" ON public.submission_criterion_answer_keys
  FOR INSERT TO authenticated
  WITH CHECK (
    class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
    OR class_id IN (SELECT public.user_class_ids_with_capability('manage_assignments'))
  );
CREATE POLICY "Exam managers edit answer keys" ON public.submission_criterion_answer_keys
  FOR UPDATE TO authenticated
  USING (
    class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
    OR class_id IN (SELECT public.user_class_ids_with_capability('manage_assignments'))
  )
  WITH CHECK (
    class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
    OR class_id IN (SELECT public.user_class_ids_with_capability('manage_assignments'))
  );
CREATE POLICY "Exam managers delete answer keys" ON public.submission_criterion_answer_keys
  FOR DELETE TO authenticated
  USING (
    class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
    OR class_id IN (SELECT public.user_class_ids_with_capability('manage_assignments'))
  );

CREATE FUNCTION public.prairietest_override_bump_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := greatest(now(), COALESCE(OLD.updated_at, now()) + interval '1 microsecond');
  IF NEW.manual_access_start IS DISTINCT FROM OLD.manual_access_start
     OR NEW.manual_access_end IS DISTINCT FROM OLD.manual_access_end THEN
    NEW.window_revision := greatest(now(), COALESCE(OLD.window_revision, now()) + interval '1 microsecond');
  ELSE
    NEW.window_revision := OLD.window_revision;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_override_bump_updated_at() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER set_updated_at_on_assignment_prairietest_exams
BEFORE UPDATE ON public.assignment_prairietest_exams
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER set_updated_at_on_assignment_prairietest_overrides
BEFORE UPDATE ON public.assignment_prairietest_overrides
FOR EACH ROW EXECUTE FUNCTION public.prairietest_override_bump_updated_at();
CREATE TRIGGER set_updated_at_on_prairietest_exam_attempts
BEFORE UPDATE ON public.prairietest_exam_attempts
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER set_updated_at_on_submission_criterion_answer_keys
BEFORE UPDATE ON public.submission_criterion_answer_keys
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------------------------
-- 8. Integrity triggers
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.assignment_prairietest_exams_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_assignment public.assignments%ROWTYPE;
  v_self_rubric public.rubrics%ROWTYPE;
  v_release_rubric public.rubrics%ROWTYPE;
  v_has_started boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.assignment_id IS DISTINCT FROM OLD.assignment_id OR NEW.class_id IS DISTINCT FROM OLD.class_id) THEN
    RAISE EXCEPTION 'A PrairieTest exam binding cannot move to another assignment or class' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_assignment FROM public.assignments WHERE id = NEW.assignment_id;
  IF NOT FOUND OR v_assignment.class_id <> NEW.class_id THEN
    RAISE EXCEPTION 'Assignment % does not belong to class %', NEW.assignment_id, NEW.class_id USING ERRCODE = '22023';
  END IF;

  IF v_assignment.self_review_rubric_id IS NULL THEN
    RAISE EXCEPTION 'Assignment % has no self-review rubric; a PrairieTest exam is a proctored self-review', NEW.assignment_id
      USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_self_rubric FROM public.rubrics WHERE id = v_assignment.self_review_rubric_id;
  -- The self-review rubric must stay hidden from students until their exam starts; enforce it here
  -- rather than refusing, so linking an exam is one step.
  IF NOT v_self_rubric.hide_unless_assigned THEN
    UPDATE public.rubrics SET hide_unless_assigned = true WHERE id = v_self_rubric.id;
  END IF;

  SELECT * INTO v_release_rubric FROM public.rubrics WHERE id = NEW.release_rubric_id;
  IF NOT FOUND
     OR v_release_rubric.class_id <> NEW.class_id
     OR v_release_rubric.assignment_id IS DISTINCT FROM NEW.assignment_id
     OR v_release_rubric.review_round::text NOT IN ('grading-review', 'code-walk') THEN
    RAISE EXCEPTION 'The release rubric must be a grading-review or code-walk rubric of assignment %', NEW.assignment_id
      USING ERRCODE = '22023';
  END IF;

  -- The class config row marks the class as using PrairieTest (RLS prefilter in part 7).
  INSERT INTO public.course_prairietest_configs (class_id) VALUES (NEW.class_id)
  ON CONFLICT (class_id) DO NOTHING;

  IF (NEW.hide_submission_until_exam_access OR NEW.disallow_student_uploads)
     AND v_assignment.repo_mode::text <> 'none' THEN
    RAISE EXCEPTION 'Instructor-provisioned exams (hidden submissions, no student uploads) need an assignment with repo_mode none'
      USING ERRCODE = '22023';
  END IF;

  -- Prevent linking a different PrairieTest exam_uuid when ANY attempt (including waiting_for_submission)
  -- already exists for this assignment (Codex H3), even if the previous binding was unlinked first.
  IF current_setting('pawtograder.prairietest_force_binding_change', true) IS DISTINCT FROM 'on' THEN
    IF EXISTS (
      SELECT 1 FROM public.prairietest_exam_attempts pea
      WHERE pea.assignment_id = NEW.assignment_id
        AND pea.exam_uuid IS DISTINCT FROM NEW.exam_uuid
    ) THEN
      RAISE EXCEPTION 'PrairieTest attempts exist for a different exam UUID on this assignment'
        USING ERRCODE = '55000', HINT = 'prairietest_exam_started';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (NEW.exam_uuid IS DISTINCT FROM OLD.exam_uuid
          OR (OLD.hide_submission_until_exam_access AND NOT NEW.hide_submission_until_exam_access))
     AND current_setting('pawtograder.prairietest_force_binding_change', true) IS DISTINCT FROM 'on' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.prairietest_exam_attempts pea
      WHERE pea.assignment_id = NEW.assignment_id
        AND pea.state IN ('active', 'submitted', 'expired', 'revoked')
    ) INTO v_has_started;
    IF v_has_started THEN
      RAISE EXCEPTION 'Students have already started this PrairieTest exam; its exam UUID and submission hiding cannot change'
        USING ERRCODE = '55000', HINT = 'prairietest_exam_started';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assignment_prairietest_exams_validate() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER assignment_prairietest_exams_validate
BEFORE INSERT OR UPDATE ON public.assignment_prairietest_exams
FOR EACH ROW EXECUTE FUNCTION public.assignment_prairietest_exams_validate();

CREATE FUNCTION public.assignment_prairietest_overrides_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.assignments a WHERE a.id = NEW.assignment_id AND a.class_id = NEW.class_id
  ) THEN
    RAISE EXCEPTION 'Assignment % does not belong to class %', NEW.assignment_id, NEW.class_id USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.private_profile_id = NEW.profile_id AND ur.class_id = NEW.class_id AND ur.role = 'student'
  ) THEN
    RAISE EXCEPTION 'Profile % is not a student in class %', NEW.profile_id, NEW.class_id USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assignment_prairietest_overrides_validate() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER assignment_prairietest_overrides_validate
BEFORE INSERT OR UPDATE OF class_id, assignment_id, profile_id ON public.assignment_prairietest_overrides
FOR EACH ROW EXECUTE FUNCTION public.assignment_prairietest_overrides_validate();

CREATE FUNCTION public.prairietest_exam_attempts_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.assignments a WHERE a.id = NEW.assignment_id AND a.class_id = NEW.class_id
  ) THEN
    RAISE EXCEPTION 'Assignment % does not belong to class %', NEW.assignment_id, NEW.class_id USING ERRCODE = '22023';
  END IF;
  IF NEW.submission_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.submissions s
    WHERE s.id = NEW.submission_id AND s.assignment_id = NEW.assignment_id AND s.class_id = NEW.class_id
  ) THEN
    RAISE EXCEPTION 'Submission % is not a submission of assignment %', NEW.submission_id, NEW.assignment_id
      USING ERRCODE = '22023';
  END IF;
  IF NEW.submission_review_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.submission_reviews sr
    WHERE sr.id = NEW.submission_review_id
      AND sr.submission_id = NEW.submission_id
      AND sr.review_owner_profile_id = NEW.student_profile_id
  ) THEN
    RAISE EXCEPTION 'Review % is not the student''s own review of submission %', NEW.submission_review_id, NEW.submission_id
      USING ERRCODE = '22023';
  END IF;
  -- The bound submission never changes once set (it is what the student annotated), except by the
  -- delete paths, which return the attempt to waiting_for_submission.
  IF TG_OP = 'UPDATE' AND OLD.submission_id IS NOT NULL AND NEW.submission_id IS NOT NULL
     AND NEW.submission_id <> OLD.submission_id THEN
    RAISE EXCEPTION 'An exam attempt''s bound submission cannot change' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_exam_attempts_validate() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prairietest_exam_attempts_validate
BEFORE INSERT OR UPDATE OF class_id, assignment_id, submission_id, submission_review_id ON public.prairietest_exam_attempts
FOR EACH ROW EXECUTE FUNCTION public.prairietest_exam_attempts_validate();

CREATE FUNCTION public.submission_criterion_answer_keys_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_submission_assignment bigint;
  v_submission_class bigint;
  v_criteria_assignment bigint;
  v_criteria_class bigint;
BEGIN
  SELECT s.assignment_id, s.class_id INTO v_submission_assignment, v_submission_class
  FROM public.submissions s WHERE s.id = NEW.submission_id;
  SELECT rc.assignment_id, rc.class_id INTO v_criteria_assignment, v_criteria_class
  FROM public.rubric_criteria rc WHERE rc.id = NEW.rubric_criteria_id;

  IF v_submission_class IS DISTINCT FROM NEW.class_id OR v_criteria_class IS DISTINCT FROM NEW.class_id THEN
    RAISE EXCEPTION 'Answer key submission, criterion and class do not match' USING ERRCODE = '22023';
  END IF;
  IF v_criteria_assignment IS DISTINCT FROM v_submission_assignment THEN
    RAISE EXCEPTION 'Rubric criterion % is not on submission %''s assignment', NEW.rubric_criteria_id, NEW.submission_id
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.submission_criterion_answer_keys_validate() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER submission_criterion_answer_keys_validate
BEFORE INSERT OR UPDATE OF class_id, submission_id, rubric_criteria_id ON public.submission_criterion_answer_keys
FOR EACH ROW EXECUTE FUNCTION public.submission_criterion_answer_keys_validate();

-- Signed-in users cannot rewrite the columns that carry exam identity, scheduling or freeze state.
-- SECURITY DEFINER functions (which run as their owner) and the service role are not affected; the
-- functions in parts 5-6 are the supported writers.
CREATE FUNCTION public.prairietest_protect_exam_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'submission_reviews' THEN
    IF NEW.review_owner_profile_id IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.review_owner_profile_id END) THEN
      RAISE EXCEPTION 'review_owner_profile_id is set only by the PrairieTest exam lifecycle' USING ERRCODE = '42501';
    END IF;
  ELSIF TG_TABLE_NAME = 'review_assignments' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.deadline_source = 'prairietest' OR NEW.completion_source IN ('expired', 'revoked') THEN
        RAISE EXCEPTION 'PrairieTest review assignments are created only by the exam lifecycle' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF (NEW.deadline_source IS DISTINCT FROM OLD.deadline_source
          AND (OLD.deadline_source = 'prairietest' OR NEW.deadline_source = 'prairietest'))
         OR (NEW.completion_source IS DISTINCT FROM OLD.completion_source AND NEW.completion_source IN ('expired', 'revoked')) THEN
        RAISE EXCEPTION 'PrairieTest scheduling and automatic completion are set only by the exam lifecycle' USING ERRCODE = '42501';
      END IF;
      -- A staff edit of an exam review's due date would be silently overwritten by the next
      -- PrairieTest event; exam windows change through allow_access or a manual override.
      IF OLD.deadline_source = 'prairietest' AND NEW.due_date IS DISTINCT FROM OLD.due_date THEN
        RAISE EXCEPTION 'This review is scheduled by PrairieTest; change the exam window with an override instead'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'submissions' THEN
    IF NEW.frozen_at IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.frozen_at END)
       OR NEW.frozen_reason IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.frozen_reason END)
       OR NEW.provisioned_import_digest IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.provisioned_import_digest END) THEN
      RAISE EXCEPTION 'Use unfreeze_submission to change a submission''s exam freeze' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_protect_exam_columns() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prairietest_protect_exam_columns
BEFORE INSERT OR UPDATE ON public.submission_reviews
FOR EACH ROW EXECUTE FUNCTION public.prairietest_protect_exam_columns();
CREATE TRIGGER prairietest_protect_exam_columns
BEFORE INSERT OR UPDATE ON public.review_assignments
FOR EACH ROW EXECUTE FUNCTION public.prairietest_protect_exam_columns();
CREATE TRIGGER prairietest_protect_exam_columns
BEFORE INSERT OR UPDATE ON public.submissions
FOR EACH ROW EXECUTE FUNCTION public.prairietest_protect_exam_columns();

-- Record how a PrairieTest review assignment was completed when the writer did not say: by the
-- student it belongs to, or by staff. The expiry and revocation paths always set completion_source
-- explicitly. Other review assignments are left as the writer set them (NULL unless stated), so a
-- grader completing their own grading assignment is never labelled 'student'.
CREATE FUNCTION public.review_assignments_set_completion_source()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.completed_at IS NULL THEN
    NEW.completion_source := NULL;
  ELSIF NEW.deadline_source = 'prairietest'
        AND OLD.completed_at IS NULL
        AND NEW.completion_source IS NOT DISTINCT FROM OLD.completion_source THEN
    NEW.completion_source := CASE
      WHEN NEW.completed_by IS NOT NULL AND NEW.completed_by = NEW.assignee_profile_id THEN 'student'
      WHEN NEW.completed_by IS NOT NULL THEN 'staff'
      ELSE NEW.completion_source
    END;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.review_assignments_set_completion_source() FROM PUBLIC, anon, authenticated;

-- Named to sort before enforce_review_assignment_completion_validation, which reads completion_source.
CREATE TRIGGER a_review_assignments_set_completion_source
BEFORE UPDATE OF completed_at, completed_by, completion_source ON public.review_assignments
FOR EACH ROW EXECUTE FUNCTION public.review_assignments_set_completion_source();

-- =============================================================================================
-- SECTION 3: 20261216120200_prairietest_access_helpers.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 3 of 8: client address and exam-access helpers.
--
-- Client address contract (spec section 3): the first entry of the X-Forwarded-For request header,
-- exactly what public.audit records (20251228143943), unless app.settings.prairietest_ip_header names
-- another header. Missing or unparsable means NULL. A NULL address never matches a CIDR block, so
-- exam access fails closed unless a DAS override skips the CIDR check, and the global deny list does
-- not apply (non-HTTP and service contexts).
--
-- Exam access is the half-open window [start, end): it ends the instant access_end passes.
--
-- Helpers used by RLS are SECURITY DEFINER so they read the exam tables regardless of the caller's
-- policies, and are granted to authenticated (CheckFunctionGrants.ts requires it for policy
-- functions). Each reports only on the caller unless the caller is staff in the class.

-- ---------------------------------------------------------------------------------------------
-- 1. Client address and deny list
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.prairietest_request_ip()
RETURNS inet
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_header text;
  v_raw text;
  v_first text;
BEGIN
  v_header := lower(COALESCE(NULLIF(btrim(current_setting('app.settings.prairietest_ip_header', true)), ''), 'x-forwarded-for'));
  BEGIN
    v_raw := current_setting('request.headers', true)::json ->> v_header;
    v_first := btrim(split_part(v_raw, ',', 1));
    IF v_first IS NULL OR v_first = '' THEN
      RETURN NULL;
    END IF;
    RETURN v_first::inet;
  EXCEPTION
    WHEN invalid_text_representation OR invalid_parameter_value THEN
      RETURN NULL;
  END;
END;
$$;
COMMENT ON FUNCTION public.prairietest_request_ip() IS
  'Client address of the current PostgREST request: first X-Forwarded-For entry (or the header named by app.settings.prairietest_ip_header). NULL when absent or invalid.';
REVOKE ALL ON FUNCTION public.prairietest_request_ip() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_request_ip() TO authenticated, service_role;

-- Staff (or admin) in any class bypass the global CBTF lockdown.
CREATE FUNCTION public.prairietest_is_staff_anywhere(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_privileges up
    WHERE up.user_id = p_user_id
      AND up.role IN ('admin', 'instructor', 'grader')
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_is_staff_anywhere(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_is_staff_anywhere(uuid) TO service_role;

CREATE FUNCTION public.prairietest_ip_denied(p_ip inet)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_ip IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.prairietest_deny_access d
    WHERE now() >= d.deny_start
      AND now() < d.deny_end
      AND p_ip <<= ANY (d.cidr_blocks)
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_ip_denied(inet) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_ip_denied(inet) TO service_role;

CREATE FUNCTION public.is_request_in_cbtf_deny_list()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ip inet;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  v_ip := public.prairietest_request_ip();
  IF v_ip IS NULL OR NOT public.prairietest_ip_denied(v_ip) THEN
    RETURN false;
  END IF;
  RETURN NOT public.prairietest_is_staff_anywhere(auth.uid());
END;
$$;
COMMENT ON FUNCTION public.is_request_in_cbtf_deny_list() IS
  'True when a signed-in non-staff user''s request comes from an address in an active PrairieTest deny_access range (any course).';
REVOKE ALL ON FUNCTION public.is_request_in_cbtf_deny_list() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_request_in_cbtf_deny_list() TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Exam access
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.prairietest_is_class_staff(p_class_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_privileges up
    WHERE up.user_id = auth.uid()
      AND up.class_id = p_class_id
      AND up.role IN ('instructor', 'grader')
  );
$$;
COMMENT ON FUNCTION public.prairietest_is_class_staff(bigint) IS
  'True when the signed-in caller is an active instructor or grader in the class (same test as authorizeforclassgrader).';
REVOKE ALL ON FUNCTION public.prairietest_is_class_staff(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_is_class_staff(bigint) TO authenticated, service_role;

-- The exam windows that apply to one student, from both sources: their PrairieTest allow_access
-- session (matched by resolved profile, or for a row not resolved yet by user id or email) and their
-- manual override window. revision orders changes: the event's created time for a PrairieTest window,
-- the override's updated_at for a manual one.
--
-- This is the one definition of "which windows apply" (Codex H2). Two readings are taken from it:
--   * live access (prairietest_access_active_for_ip): now() is inside ANY window, from that window's
--     networks. A gap between two disjoint windows grants nothing.
--   * the attempt's effective window (prairietest_effective_window): from the earliest start to the
--     latest end of all windows. A manual window that extends a PrairieTest one extends the attempt,
--     a shorter one never cuts it short, and clearing one falls back to what remains.
-- The effective window therefore always covers live access: an attempt never expires while the student
-- can still use the exam. sync_prairietest_exam_attempt stores it (effective_start/effective_end), and
-- expiry, review deadlines and the middleware read the stored copy.
CREATE FUNCTION public.prairietest_student_windows(p_assignment_id bigint, p_profile_id uuid)
RETURNS TABLE (source text, window_start timestamptz, window_end timestamptz, cidr_blocks cidr[], revision timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT 'prairietest'::text, aa.access_start, aa.access_end, aa.cidr_blocks, aa.event_created_at
  FROM public.assignment_prairietest_exams ape
  JOIN public.prairietest_allow_access aa
    ON aa.class_id = ape.class_id AND aa.exam_uuid = ape.exam_uuid
  WHERE ape.assignment_id = p_assignment_id
    AND (
      aa.resolved_profile_id = p_profile_id
      OR (aa.resolved_profile_id IS NULL AND EXISTS (
        SELECT 1 FROM public.user_roles ur
        JOIN public.users u ON u.user_id = ur.user_id
        WHERE ur.private_profile_id = p_profile_id AND ur.class_id = ape.class_id
          AND (aa.resolved_user_id = ur.user_id OR aa.user_uid = lower(u.email))
      ))
    )
  UNION ALL
  SELECT 'manual'::text, o.manual_access_start, o.manual_access_end, o.override_cidr_blocks, o.window_revision
  FROM public.assignment_prairietest_overrides o
  WHERE o.assignment_id = p_assignment_id AND o.profile_id = p_profile_id AND o.manual_access_start IS NOT NULL;
$$;
COMMENT ON FUNCTION public.prairietest_student_windows(bigint, uuid) IS
  'Every exam window that applies to the student: their PrairieTest allow_access session(s) and their manual override window, with the networks and revision of each.';
REVOKE ALL ON FUNCTION public.prairietest_student_windows(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_student_windows(bigint, uuid) TO service_role;

-- No row when no window applies.
CREATE FUNCTION public.prairietest_effective_window(p_assignment_id bigint, p_profile_id uuid)
RETURNS TABLE (effective_start timestamptz, effective_end timestamptz, revision timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT min(w.window_start), max(w.window_end), max(w.revision)
  FROM public.prairietest_student_windows(p_assignment_id, p_profile_id) w
  HAVING count(*) > 0;
$$;
COMMENT ON FUNCTION public.prairietest_effective_window(bigint, uuid) IS
  'The student''s effective exam window: earliest start to latest end over prairietest_student_windows, and the newest revision. No row when no window applies.';
REVOKE ALL ON FUNCTION public.prairietest_effective_window(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_effective_window(bigint, uuid) TO service_role;

-- Whether p_user_id may use exam p_assignment_id right now from address p_ip: an enabled binding,
-- an active student enrollment, and now() inside one of their windows (prairietest_student_windows),
-- from an allowed network or with bypass_cidr. A PrairieTest window allows its own networks and the
-- override's; a manual window allows the override's networks and the student's PrairieTest networks.
CREATE FUNCTION public.prairietest_access_active_for_ip(p_assignment_id bigint, p_user_id uuid, p_ip inet)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.assignment_prairietest_exams ape
    JOIN public.user_roles ur
      ON ur.class_id = ape.class_id
     AND ur.user_id = p_user_id
     AND ur.role = 'student'
     AND NOT ur.disabled
    LEFT JOIN public.assignment_prairietest_overrides o
      ON o.assignment_id = ape.assignment_id
     AND o.profile_id = ur.private_profile_id
    CROSS JOIN LATERAL public.prairietest_student_windows(ape.assignment_id, ur.private_profile_id) w
    WHERE ape.assignment_id = p_assignment_id
      AND ape.enabled
      AND now() >= w.window_start
      AND now() < w.window_end
      AND (
        COALESCE(o.bypass_cidr, false)
        OR (p_ip IS NOT NULL AND (
          p_ip <<= ANY (COALESCE(o.override_cidr_blocks, '{}'::cidr[]))
          OR (w.source = 'prairietest' AND p_ip <<= ANY (w.cidr_blocks))
          OR (w.source = 'manual' AND EXISTS (
            SELECT 1 FROM public.prairietest_student_windows(ape.assignment_id, ur.private_profile_id) x
            WHERE x.source = 'prairietest' AND p_ip <<= ANY (x.cidr_blocks)
          ))
        ))
      )
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_access_active_for_ip(bigint, uuid, inet) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_access_active_for_ip(bigint, uuid, inet) TO service_role;

-- A signed-in caller may only ask about themselves unless they are staff in the assignment's class.
CREATE FUNCTION public.prairietest_may_inspect_user(p_assignment_id bigint, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_user_id IS NOT NULL AND (
    auth.role() IS DISTINCT FROM 'authenticated'
    OR p_user_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.assignments a
      WHERE a.id = p_assignment_id AND public.prairietest_is_class_staff(a.class_id)
    )
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_may_inspect_user(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_may_inspect_user(bigint, uuid) TO service_role;

CREATE FUNCTION public.has_active_prairietest_access(p_assignment_id bigint, p_user_id uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.prairietest_may_inspect_user(p_assignment_id, p_user_id)
     AND public.prairietest_access_active_for_ip(p_assignment_id, p_user_id, public.prairietest_request_ip());
$$;
COMMENT ON FUNCTION public.has_active_prairietest_access(bigint, uuid) IS
  'True while the student holds live access to the PrairieTest exam: inside an allow_access or manual override window, from an allowed network (or with bypass_cidr). Fails closed when the request address is unknown.';
REVOKE ALL ON FUNCTION public.has_active_prairietest_access(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_active_prairietest_access(bigint, uuid) TO authenticated, service_role;

-- The submission a student's exam is about: the attempt's bound submission, else the student's (or
-- their group's) active submission.
CREATE FUNCTION public.prairietest_exam_submission_id(p_assignment_id bigint, p_profile_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (
      SELECT pea.submission_id FROM public.prairietest_exam_attempts pea
      WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = p_profile_id
    ),
    (
      SELECT s.id FROM public.submissions s
      WHERE s.assignment_id = p_assignment_id
        AND s.is_active
        AND (
          (s.assignment_group_id IS NULL AND s.profile_id = p_profile_id)
          OR s.assignment_group_id IN (
            SELECT agm.assignment_group_id FROM public.assignment_groups_members agm
            WHERE agm.assignment_id = p_assignment_id AND agm.profile_id = p_profile_id
          )
        )
      ORDER BY s.id DESC
      LIMIT 1
    )
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_exam_submission_id(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_exam_submission_id(bigint, uuid) TO service_role;

CREATE FUNCTION public.is_prairietest_exam_released(p_assignment_id bigint, p_user_id uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ape public.assignment_prairietest_exams%ROWTYPE;
  v_profile_id uuid;
  v_submission_id bigint;
BEGIN
  IF NOT public.prairietest_may_inspect_user(p_assignment_id, p_user_id) THEN
    RETURN false;
  END IF;
  -- Sitting in the CBTF for another exam never reopens a past one.
  IF public.is_request_in_cbtf_deny_list() THEN
    RETURN false;
  END IF;

  SELECT * INTO v_ape FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT ur.private_profile_id INTO v_profile_id
  FROM public.user_roles ur
  WHERE ur.user_id = p_user_id AND ur.class_id = v_ape.class_id AND ur.role = 'student' AND NOT ur.disabled
  LIMIT 1;
  IF v_profile_id IS NULL THEN
    RETURN false;
  END IF;

  v_submission_id := public.prairietest_exam_submission_id(p_assignment_id, v_profile_id);
  IF v_submission_id IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.submission_reviews sr
    WHERE sr.submission_id = v_submission_id
      AND sr.rubric_id = v_ape.release_rubric_id
      AND sr.review_owner_profile_id IS NULL
      AND sr.released
  );
END;
$$;
COMMENT ON FUNCTION public.is_prairietest_exam_released(bigint, uuid) IS
  'True when the student''s exam submission has a released review on the binding''s release_rubric_id. Always false from an address in the CBTF deny list.';
REVOKE ALL ON FUNCTION public.is_prairietest_exam_released(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_prairietest_exam_released(bigint, uuid) TO authenticated, service_role;

CREATE FUNCTION public.can_student_view_prairietest_exam(p_assignment_id bigint, p_user_id uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.has_active_prairietest_access(p_assignment_id, p_user_id)
      OR (NOT public.is_request_in_cbtf_deny_list() AND public.is_prairietest_exam_released(p_assignment_id, p_user_id));
$$;
COMMENT ON FUNCTION public.can_student_view_prairietest_exam(bigint, uuid) IS
  'Live exam access, or (outside the CBTF deny list) the release rubric review has been released.';
REVOKE ALL ON FUNCTION public.can_student_view_prairietest_exam(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_student_view_prairietest_exam(bigint, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Row-gating helpers used by the policies in part 7
-- ---------------------------------------------------------------------------------------------

-- The assignment whose enabled PrairieTest exam uses p_rubric_id as its self-review rubric.
CREATE FUNCTION public.prairietest_self_review_assignment(p_rubric_id bigint)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT ape.assignment_id
  FROM public.assignment_prairietest_exams ape
  JOIN public.assignments a ON a.id = ape.assignment_id
  WHERE ape.enabled AND a.self_review_rubric_id = p_rubric_id
  LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.prairietest_self_review_assignment(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_self_review_assignment(bigint) TO authenticated, service_role;

CREATE FUNCTION public.prairietest_rubric_visible(p_rubric_id bigint, p_class_id bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_assignment_id bigint;
BEGIN
  v_assignment_id := public.prairietest_self_review_assignment(p_rubric_id);
  IF v_assignment_id IS NULL OR public.prairietest_is_class_staff(p_class_id) THEN
    RETURN true;
  END IF;
  RETURN public.can_student_view_prairietest_exam(v_assignment_id, auth.uid());
END;
$$;
COMMENT ON FUNCTION public.prairietest_rubric_visible(bigint, bigint) IS
  'RLS helper: false for a non-staff caller when the rubric is an enabled PrairieTest exam''s self-review rubric and the caller can neither use nor (after release) review the exam.';
REVOKE ALL ON FUNCTION public.prairietest_rubric_visible(bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_rubric_visible(bigint, bigint) TO authenticated, service_role;

CREATE FUNCTION public.prairietest_review_visible(p_submission_review_id bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid;
  v_rubric_id bigint;
  v_class_id bigint;
BEGIN
  SELECT sr.review_owner_profile_id, sr.rubric_id, sr.class_id
  INTO v_owner, v_rubric_id, v_class_id
  FROM public.submission_reviews sr
  WHERE sr.id = p_submission_review_id;
  IF NOT FOUND THEN
    RETURN true;  -- the review's own policies decide
  END IF;
  IF v_owner IS NULL AND public.prairietest_self_review_assignment(v_rubric_id) IS NULL THEN
    RETURN true;
  END IF;
  IF public.prairietest_is_class_staff(v_class_id) THEN
    RETURN true;
  END IF;
  IF v_owner IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.user_privileges up
    WHERE up.user_id = auth.uid() AND up.private_profile_id = v_owner
  ) THEN
    RETURN false;
  END IF;
  RETURN public.prairietest_rubric_visible(v_rubric_id, v_class_id);
END;
$$;
COMMENT ON FUNCTION public.prairietest_review_visible(bigint) IS
  'RLS helper for a review and its comments: a student-owned review is readable only by staff and its owner, and a PrairieTest self-review only while the exam is viewable.';
REVOKE ALL ON FUNCTION public.prairietest_review_visible(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_review_visible(bigint) TO authenticated, service_role;

CREATE FUNCTION public.prairietest_review_writable(p_submission_review_id bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid;
  v_rubric_id bigint;
  v_class_id bigint;
  v_assignment_id bigint;
BEGIN
  SELECT sr.review_owner_profile_id, sr.rubric_id, sr.class_id
  INTO v_owner, v_rubric_id, v_class_id
  FROM public.submission_reviews sr
  WHERE sr.id = p_submission_review_id;
  IF NOT FOUND THEN
    RETURN true;  -- the comment's own policies decide
  END IF;
  v_assignment_id := public.prairietest_self_review_assignment(v_rubric_id);
  IF v_owner IS NULL AND v_assignment_id IS NULL THEN
    RETURN true;
  END IF;
  IF public.prairietest_is_class_staff(v_class_id) THEN
    RETURN true;
  END IF;
  -- A student-owned review outside an enabled exam is read-only for students.
  IF v_assignment_id IS NULL THEN
    RETURN false;
  END IF;
  RETURN public.has_active_prairietest_access(v_assignment_id, auth.uid())
     AND EXISTS (
       SELECT 1
       FROM public.review_assignments ra
       JOIN public.user_privileges up ON up.private_profile_id = ra.assignee_profile_id
       WHERE ra.submission_review_id = p_submission_review_id
         AND up.user_id = auth.uid()
         AND ra.completed_at IS NULL
         AND (v_owner IS NULL OR ra.assignee_profile_id = v_owner)
     );
END;
$$;
COMMENT ON FUNCTION public.prairietest_review_writable(bigint) IS
  'RLS helper for comment writes: on a PrairieTest self-review a student may write only to their own open review, during live exam access (window + network/DAS).';
REVOKE ALL ON FUNCTION public.prairietest_review_writable(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_review_writable(bigint) TO authenticated, service_role;

-- Use Case 2: an instructor-provisioned exam hides the student's submission rows (and blobs) except
-- during live access or after release.
CREATE FUNCTION public.prairietest_assignment_rows_visible(p_assignment_id bigint, p_class_id bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.assignment_prairietest_exams ape
    WHERE ape.assignment_id = p_assignment_id AND ape.enabled AND ape.hide_submission_until_exam_access
  ) THEN
    RETURN true;
  END IF;
  IF public.prairietest_is_class_staff(p_class_id) THEN
    RETURN true;
  END IF;
  RETURN public.can_student_view_prairietest_exam(p_assignment_id, auth.uid());
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_assignment_rows_visible(bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_assignment_rows_visible(bigint, bigint) TO authenticated, service_role;

CREATE FUNCTION public.prairietest_submission_rows_visible(p_submission_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT public.prairietest_assignment_rows_visible(s.assignment_id, s.class_id)
     FROM public.submissions s WHERE s.id = p_submission_id),
    true
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_submission_rows_visible(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_submission_rows_visible(bigint) TO authenticated, service_role;

-- Deny-list exception for rows keyed by submission: the submission's assignment is an exam the
-- caller holds live access to.
CREATE FUNCTION public.prairietest_submission_has_active_access(p_submission_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT public.has_active_prairietest_access(s.assignment_id, auth.uid())
     FROM public.submissions s WHERE s.id = p_submission_id),
    false
  );
$$;
REVOKE ALL ON FUNCTION public.prairietest_submission_has_active_access(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_submission_has_active_access(bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Middleware state
-- ---------------------------------------------------------------------------------------------

-- One call per Next.js request that needs it. p_client_ip is the address the middleware read from
-- its own request (lib/prairietest/requestIp.ts), since the PostgREST request it makes carries the
-- server's address. Reveals only whether that address is locked down and the caller's own exams.
CREATE FUNCTION public.get_cbtf_middleware_state(p_client_ip inet)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_ip_denied boolean;
  v_is_staff boolean;
  v_exams jsonb;
BEGIN
  v_ip_denied := public.prairietest_ip_denied(p_client_ip);
  v_is_staff := v_user IS NOT NULL AND public.prairietest_is_staff_anywhere(v_user);

  IF v_user IS NULL OR v_is_staff THEN
    v_exams := '[]'::jsonb;
  ELSE
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'class_id', ape.class_id,
             'assignment_id', ape.assignment_id,
             'submission_id', public.prairietest_exam_submission_id(ape.assignment_id, ur.private_profile_id),
             'attempt_id', pea.id,
             'attempt_state', pea.state,
             'review_assignment_id', pea.review_assignment_id,
             'submission_review_id', pea.submission_review_id,
             'effective_end', pea.effective_end,
             'hide_submission_until_exam_access', ape.hide_submission_until_exam_access
           ) ORDER BY ape.assignment_id), '[]'::jsonb)
    INTO v_exams
    FROM public.user_roles ur
    JOIN public.assignment_prairietest_exams ape ON ape.class_id = ur.class_id AND ape.enabled
    LEFT JOIN public.prairietest_exam_attempts pea
      ON pea.assignment_id = ape.assignment_id AND pea.student_profile_id = ur.private_profile_id
    WHERE ur.user_id = v_user
      AND ur.role = 'student'
      AND NOT ur.disabled
      AND public.prairietest_access_active_for_ip(ape.assignment_id, v_user, p_client_ip);
  END IF;

  RETURN jsonb_build_object(
    'server_now', now(),
    'ip_denied', v_ip_denied,
    'is_staff', v_is_staff,
    'denied', v_ip_denied AND NOT v_is_staff,
    'active_exams', v_exams
  );
END;
$$;
COMMENT ON FUNCTION public.get_cbtf_middleware_state(inet) IS
  'Next.js middleware: whether p_client_ip is in an active CBTF deny range, whether the caller bypasses it as staff, and the caller''s exams with live access from that address (with server time).';
REVOKE ALL ON FUNCTION public.get_cbtf_middleware_state(inet) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_cbtf_middleware_state(inet) TO authenticated, service_role;

-- Authoritative student exam clock & attempt state for the browser banner/controller (Codex C2 + H1).
CREATE FUNCTION public.get_student_prairietest_exam_state(p_assignment_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_ape public.assignment_prairietest_exams;
  v_profile_id uuid;
  v_attempt public.prairietest_exam_attempts;
  v_active boolean := false;
BEGIN
  SELECT * INTO v_ape FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id;
  IF v_ape.assignment_id IS NULL OR NOT v_ape.enabled OR v_user IS NULL THEN
    RETURN jsonb_build_object(
      'server_now', now(),
      'enabled', false,
      'has_active_access', false,
      'attempt', NULL
    );
  END IF;

  SELECT ur.private_profile_id INTO v_profile_id
  FROM public.user_roles ur
  WHERE ur.class_id = v_ape.class_id
    AND ur.user_id = v_user
    AND ur.role = 'student'
    AND NOT ur.disabled
  LIMIT 1;

  IF v_profile_id IS NULL THEN
    RETURN jsonb_build_object(
      'server_now', now(),
      'enabled', true,
      'has_active_access', false,
      'attempt', NULL
    );
  END IF;

  v_active := public.has_active_prairietest_access(p_assignment_id, v_user);
  SELECT * INTO v_attempt
  FROM public.prairietest_exam_attempts pea
  WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = v_profile_id;

  RETURN jsonb_build_object(
    'server_now', now(),
    'enabled', true,
    'has_active_access', v_active,
    'attempt', CASE
      WHEN v_attempt.id IS NULL THEN NULL
      ELSE jsonb_build_object(
        'id', v_attempt.id,
        'state', v_attempt.state,
        'effective_start', v_attempt.effective_start,
        'effective_end', v_attempt.effective_end,
        'reopen_count', v_attempt.reopen_count,
        'completed_at', v_attempt.completed_at,
        'completion_source', v_attempt.completion_source,
        'submission_id', v_attempt.submission_id,
        'submission_review_id', v_attempt.submission_review_id,
        'review_assignment_id', v_attempt.review_assignment_id
      )
    END
  );
END;
$$;
COMMENT ON FUNCTION public.get_student_prairietest_exam_state(bigint) IS
  'Authenticated student view: authoritative server_now, live access status, and the caller''s own exam attempt for countdown and lifecycle sync.';
REVOKE ALL ON FUNCTION public.get_student_prairietest_exam_state(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_student_prairietest_exam_state(bigint) TO authenticated, service_role;

-- Staff aggregate for Use Case 2 provisioning readiness without the 1,000-row PostgREST cap (Codex H10).
CREATE FUNCTION public.get_assignment_prairietest_readiness(p_assignment_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_class_id bigint;
  v_active_students integer := 0;
  v_provisioned integer := 0;
  v_with_keys integer := 0;
  v_missing jsonb := '[]'::jsonb;
BEGIN
  SELECT a.class_id INTO v_class_id FROM public.assignments a WHERE a.id = p_assignment_id;
  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'Assignment % not found', p_assignment_id USING ERRCODE = '22023';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role'
     AND NOT public.authorize_prairietest_manager(v_class_id)
     AND NOT public.prairietest_is_class_staff(v_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  WITH enrolled AS (
    SELECT ur.private_profile_id, p.name
    FROM public.user_roles ur
    JOIN public.profiles p ON p.id = ur.private_profile_id
    WHERE ur.class_id = v_class_id AND ur.role = 'student' AND NOT ur.disabled
  ),
  active_subs AS (
    SELECT DISTINCT s.id, s.profile_id
    FROM public.submissions s
    WHERE s.assignment_id = p_assignment_id AND s.is_active AND s.assignment_group_id IS NULL AND s.profile_id IS NOT NULL
  ),
  keyed_subs AS (
    SELECT DISTINCT k.submission_id
    FROM public.submission_criterion_answer_keys k
    JOIN active_subs a ON a.id = k.submission_id
  )
  SELECT
    (SELECT count(*)::integer FROM enrolled),
    (SELECT count(*)::integer FROM enrolled e JOIN active_subs a ON a.profile_id = e.private_profile_id),
    (SELECT count(*)::integer FROM keyed_subs),
    COALESCE((
      SELECT jsonb_agg(e.name ORDER BY e.name)
      FROM (
        SELECT e2.name
        FROM enrolled e2
        WHERE NOT EXISTS (SELECT 1 FROM active_subs a2 WHERE a2.profile_id = e2.private_profile_id)
        ORDER BY e2.name
        LIMIT 25
      ) e
    ), '[]'::jsonb)
  INTO v_active_students, v_provisioned, v_with_keys, v_missing;

  RETURN jsonb_build_object(
    'active_students', v_active_students,
    'provisioned_students', v_provisioned,
    'submissions_with_answer_keys', v_with_keys,
    'missing_students_count', GREATEST(v_active_students - v_provisioned, 0),
    'missing_students_sample', v_missing
  );
END;
$$;
COMMENT ON FUNCTION public.get_assignment_prairietest_readiness(bigint) IS
  'Staff aggregate: exact counts of enrolled students, provisioned exam submissions, answer-keyed submissions, and missing student sample.';
REVOKE ALL ON FUNCTION public.get_assignment_prairietest_readiness(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_assignment_prairietest_readiness(bigint) TO authenticated, service_role;

-- =============================================================================================
-- SECTION 4: 20261216120300_prairietest_review_identity_and_scheduling.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 4 of 8: per-student review identity and independent exam
-- scheduling.
--
-- Review identity (Codex B1). submission_reviews is now unique by (submission_id, rubric_id) only
-- among shared reviews (review_owner_profile_id IS NULL), and by (submission_id, rubric_id, owner)
-- among student-owned exam self-reviews. Each SQL function that looked a review up, or inserted
-- one, by (submission_id, rubric_id) now names the shared-review predicate:
--   * bulk_assign_reviews (body from 20260221120000): ON CONFLICT targets and the successor join;
--     its Phase 2 retargeting skips exam review assignments.
--   * update_review_assignments_on_submission_deactivation (body from 20261213120400): exam review
--     assignments (deadline_source = 'prairietest') never move to a successor submission or reopen;
--     the attempt stays bound to the submission the student annotated (invariant 3).
--   * submissions_after_insert_hook: no shared self-review is pre-created for an assignment with an
--     enabled PrairieTest exam; sync_prairietest_exam_attempt creates one per student at check-in.
--   * check_assignment_deadlines_passed and finalize_submission_early skip enabled exams entirely.
-- Each body is the live definition with only those changes.
--
-- Realtime (spec 5.2.6). broadcast_submission_reviews_statement and broadcast_submission_data_change
-- send a student-owned review, and every comment on one, to the submission's graders channel and
-- the owner's own channel only, never to the other group members' channels.
--
-- Scheduling (Codex H1). The assignment due-date shift (20260329120100), the due-date exception
-- extension (20261207120300) and bulk_update_review_assignment_due_dates (20260413120000) skip
-- review assignments whose deadline_source is 'prairietest'.
--
-- Completion (Codex B3). validate_review_assignment_completion (body from 20261213120200) returns
-- early only when completion_source is 'expired' or 'revoked', which only the exam lifecycle can
-- set; voluntary completion keeps full rubric validation.
--
-- Grants: trigger functions get no client EXECUTE; RPCs keep exactly their previous grants.

-- ---------------------------------------------------------------------------------------------
-- 1. Review identity
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.bulk_assign_reviews(p_class_id bigint, p_assignment_id bigint, p_rubric_id bigint, p_draft_assignments jsonb, p_due_date timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '3min'
AS $function$
DECLARE
    v_result jsonb := jsonb_build_object('success', true);
    v_assignment record;
    v_assignments_created integer := 0;
    v_assignments_updated integer := 0;
    v_assignments_retargeted integer := 0;
    v_assignments_reopened integer := 0;  -- NEW: Track assignments that had completed_at cleared
    v_parts_created integer := 0;
    v_submission_reviews_created integer := 0;
    v_current_review_assignment_id bigint;
    v_draft_assignment jsonb;
    v_submission_review_id bigint;
    v_sr_was_inserted boolean := false;
    v_assignee_profile_id uuid;
    v_submission_id bigint;
    v_rubric_part_id bigint;
    v_has_specific_parts boolean;
    v_review_assignment_ids bigint[] := '{}';
    v_existing_completed_at timestamp with time zone;  -- NEW: Track if existing assignment was completed
BEGIN
    set statement_timeout to '3min';

    -- Authorization check: only instructors can bulk assign reviews
    IF NOT authorizeforclassinstructor(p_class_id) THEN
        RAISE EXCEPTION 'Access denied: Only instructors can bulk assign reviews'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Validate that the assignment belongs to the class
    SELECT * INTO v_assignment 
    FROM public.assignments 
    WHERE id = p_assignment_id AND class_id = p_class_id;
    
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment % not found in class %', p_assignment_id, p_class_id;
    END IF;

    -- Validate that the rubric exists and belongs to the assignment
    IF NOT EXISTS (
        SELECT 1 FROM public.rubrics 
        WHERE id = p_rubric_id AND assignment_id = p_assignment_id
    ) THEN
        RAISE EXCEPTION 'Rubric % not found for assignment %', p_rubric_id, p_assignment_id;
    END IF;

    -- Process each draft assignment (optimistic, no locking)
    FOR v_draft_assignment IN SELECT * FROM jsonb_array_elements(p_draft_assignments)
    LOOP
        -- Reset variables for this iteration
        v_current_review_assignment_id := NULL;
        v_existing_completed_at := NULL;  -- NEW: Reset for each iteration
        v_assignee_profile_id := (v_draft_assignment->>'assignee_profile_id')::uuid;
        v_submission_id := (v_draft_assignment->>'submission_id')::bigint;
        v_rubric_part_id := CASE 
            WHEN v_draft_assignment->>'rubric_part_id' = 'null' OR v_draft_assignment->>'rubric_part_id' IS NULL 
            THEN NULL 
            ELSE (v_draft_assignment->>'rubric_part_id')::bigint 
        END;
        v_has_specific_parts := v_rubric_part_id IS NOT NULL;

        -- If specific rubric part specified, validate it belongs to rubric
        IF v_has_specific_parts THEN
            PERFORM 1 FROM public.rubric_parts rp WHERE rp.id = v_rubric_part_id AND rp.rubric_id = p_rubric_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Rubric part % does not belong to rubric %', v_rubric_part_id, p_rubric_id
                USING ERRCODE = 'foreign_key_violation';
            END IF;
        END IF;

        -- Validate the submission belongs to this class/assignment (do not require is_active)
        PERFORM 1
        FROM public.submissions s
        WHERE s.id = v_submission_id
          AND s.assignment_id = p_assignment_id
          AND s.class_id = p_class_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Invalid submission_id % for assignment % / class %', v_submission_id, p_assignment_id, p_class_id
                USING ERRCODE = 'foreign_key_violation';
        END IF;

        -- Validate assignee is enrolled in class with grader/instructor role
        PERFORM 1
        FROM public.user_roles ur
        WHERE ur.private_profile_id = v_assignee_profile_id
          AND ur.class_id = p_class_id
          AND ur.role IN ('grader','instructor');
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Assignee % is not authorized for class %', v_assignee_profile_id, p_class_id
                USING ERRCODE = 'insufficient_privilege';
        END IF;

        -- Ensure submission_review exists (idempotent operation)
        INSERT INTO public.submission_reviews (
            submission_id,
            rubric_id,
            class_id,
            name,
            total_score,
            total_autograde_score,
            tweak
        ) VALUES (
            v_submission_id,
            p_rubric_id,
            p_class_id,
            (SELECT name FROM public.rubrics WHERE id = p_rubric_id),
            0,
            0,
            0
        ) 
        ON CONFLICT (submission_id, rubric_id) WHERE review_owner_profile_id IS NULL DO UPDATE SET 
            tweak = public.submission_reviews.tweak
        RETURNING id, (xmax = 0) AS was_inserted INTO v_submission_review_id, v_sr_was_inserted;

        -- Only increment counter when an actual insert occurred
        IF v_sr_was_inserted THEN
            v_submission_reviews_created := v_submission_reviews_created + 1;
        END IF;

        -- Ensure we have a valid submission_review_id before proceeding
        IF v_submission_review_id IS NULL THEN
            SELECT id INTO v_submission_review_id
            FROM public.submission_reviews
            WHERE submission_id = v_submission_id AND rubric_id = p_rubric_id AND review_owner_profile_id IS NULL;
        END IF;

        IF v_submission_review_id IS NULL THEN
            RAISE EXCEPTION 'Failed to create or retrieve submission_review for submission_id % and rubric_id %', 
                v_submission_id, p_rubric_id
                USING ERRCODE = 'internal_error';
        END IF;

        -- Check if review_assignment already exists for this assignee + submission_review
        -- NEW: Also capture completed_at to know if we need to reopen it later
        SELECT id, completed_at 
        INTO v_current_review_assignment_id, v_existing_completed_at
        FROM public.review_assignments
        WHERE assignee_profile_id = v_assignee_profile_id
          AND submission_review_id = v_submission_review_id;

        IF v_current_review_assignment_id IS NOT NULL THEN
            -- Row exists, just update due_date (completed_at handling moved to after rubric part insertion)
            UPDATE public.review_assignments
            SET due_date = p_due_date
            WHERE id = v_current_review_assignment_id;
            
            v_assignments_updated := v_assignments_updated + 1;
        ELSE
            -- Row doesn't exist, insert new
            INSERT INTO public.review_assignments (
                assignee_profile_id,
                submission_id,
                submission_review_id,
                assignment_id,
                rubric_id,
                class_id,
                due_date,
                completed_at
            ) VALUES (
                v_assignee_profile_id,
                v_submission_id,
                v_submission_review_id,
                p_assignment_id,
                p_rubric_id,
                p_class_id,
                p_due_date,
                NULL
            )
            RETURNING id INTO v_current_review_assignment_id;
            
            v_assignments_created := v_assignments_created + 1;
        END IF;

        -- Track IDs we just touched for later retargeting
        v_review_assignment_ids := array_append(v_review_assignment_ids, v_current_review_assignment_id);

        -- Handle rubric parts if specified
        IF v_has_specific_parts THEN
            -- Check if this part assignment already exists
            IF NOT EXISTS (
                SELECT 1 FROM public.review_assignment_rubric_parts
                WHERE review_assignment_id = v_current_review_assignment_id
                  AND rubric_part_id = v_rubric_part_id
            ) THEN
                INSERT INTO public.review_assignment_rubric_parts (
                    review_assignment_id,
                    rubric_part_id,
                    class_id
                ) VALUES (
                    v_current_review_assignment_id,
                    v_rubric_part_id,
                    p_class_id
                );
                
                v_parts_created := v_parts_created + 1;
                
                -- FIX: If we just added a NEW rubric part to an existing COMPLETED review_assignment,
                -- we need to clear completed_at and completed_by so the new work shows as pending.
                -- This handles the case where a TA completed grading one rubric part, and is now
                -- being assigned additional rubric parts for the same submission.
                IF v_existing_completed_at IS NOT NULL THEN
                    UPDATE public.review_assignments
                    SET completed_at = NULL,
                        completed_by = NULL
                    WHERE id = v_current_review_assignment_id;
                    
                    v_assignments_reopened := v_assignments_reopened + 1;
                END IF;
            END IF;
        END IF;
    END LOOP;

    -- Phase 2: Retarget any assignments that point at inactive submissions
    -- to the currently active submission for the same assignment and
    -- student/group. Also ensure corresponding submission_reviews exist.
    WITH candidate_ra AS (
        SELECT ra.id AS review_assignment_id,
               ra.rubric_id,
               ra.submission_id AS old_submission_id,
               s_old.assignment_id,
               s_old.class_id,
               s_old.profile_id,
               s_old.assignment_group_id
        FROM public.review_assignments ra
        JOIN public.submissions s_old ON s_old.id = ra.submission_id
        WHERE ra.id = ANY (v_review_assignment_ids)
          AND s_old.is_active = false
          AND ra.deadline_source <> 'prairietest'
    ), new_active AS (
        SELECT cra.review_assignment_id,
               cra.rubric_id,
               cra.old_submission_id,
               s_new.id AS new_submission_id
        FROM candidate_ra cra
        JOIN LATERAL (
            SELECT s2.id
            FROM public.submissions s2
            WHERE s2.assignment_id = cra.assignment_id
              AND s2.class_id = cra.class_id
              AND s2.is_active = true
              AND (
                    (cra.assignment_group_id IS NOT NULL AND s2.assignment_group_id = cra.assignment_group_id)
                 OR (cra.assignment_group_id IS NULL AND s2.assignment_group_id IS NULL AND s2.profile_id = cra.profile_id)
              )
            ORDER BY s2.created_at DESC
            LIMIT 1
        ) s_new ON TRUE
    ), ensured_sr AS (
        -- Use DISTINCT ON to prevent duplicate (submission_id, rubric_id) inserts
        -- when multiple review assignments retarget to the same submission/rubric combination
        INSERT INTO public.submission_reviews (
            submission_id,
            rubric_id,
            class_id,
            name,
            total_score,
            total_autograde_score,
            tweak
        )
        SELECT DISTINCT ON (na.new_submission_id, na.rubric_id)
               na.new_submission_id,
               na.rubric_id,
               p_class_id,
               (SELECT name FROM public.rubrics WHERE id = na.rubric_id),
               0,
               0,
               0
        FROM new_active na
        ORDER BY na.new_submission_id, na.rubric_id, na.review_assignment_id
        ON CONFLICT (submission_id, rubric_id) WHERE review_owner_profile_id IS NULL DO UPDATE SET tweak = public.submission_reviews.tweak
        RETURNING submission_id, rubric_id, id
    ), updated_ra AS (
        SELECT ra.id AS review_assignment_id,
               na.new_submission_id,
               sr.id AS new_submission_review_id
        FROM new_active na
        JOIN public.review_assignments ra ON ra.id = na.review_assignment_id
        JOIN public.submission_reviews sr ON sr.submission_id = na.new_submission_id AND sr.rubric_id = ra.rubric_id
         AND sr.review_owner_profile_id IS NULL
    )
    UPDATE public.review_assignments ra
    SET submission_id = ura.new_submission_id,
        submission_review_id = ura.new_submission_review_id,
        completed_at = NULL,
        completed_by = NULL
    FROM updated_ra ura
    WHERE ra.id = ura.review_assignment_id;

    GET DIAGNOSTICS v_assignments_retargeted = ROW_COUNT;

    -- Build result (NEW: includes assignments_reopened count)
    v_result := jsonb_build_object(
        'success', true,
        'assignments_created', v_assignments_created,
        'assignments_updated', v_assignments_updated,
        'assignments_retargeted', v_assignments_retargeted,
        'assignments_reopened', v_assignments_reopened,
        'parts_created', v_parts_created,
        'submission_reviews_created', v_submission_reviews_created,
        'total_processed', jsonb_array_length(p_draft_assignments)
    );

    RETURN v_result;

EXCEPTION
    WHEN OTHERS THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', SQLERRM,
            'error_code', SQLSTATE
        );
END;
$function$;
REVOKE ALL ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_assign_reviews(bigint, bigint, bigint, jsonb, timestamp with time zone) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_review_assignments_on_submission_deactivation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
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
        -- Prefer currently-active successors, but fall back to the most recent submission
        -- to support out-of-order activation/deactivation flows.
        IF OLD.assignment_group_id IS NOT NULL THEN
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
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        ELSE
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
                  AND id != OLD.id
                ORDER BY created_at DESC, id DESC
                LIMIT 1;
            END IF;
        END IF;

        IF new_active_submission_id IS NOT NULL THEN
            -- Capture the rubrics used by assignments that are being moved.
            SELECT COALESCE(array_agg(DISTINCT ra.rubric_id), '{}'::bigint[])
            INTO moved_rubric_ids
            FROM public.review_assignments ra
            WHERE ra.submission_id = OLD.id
              AND ra.deadline_source <> 'prairietest';

            -- Ensure a submission_reviews row exists for the new submission/rubric pairs.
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
              AND ra.deadline_source <> 'prairietest'
            ON CONFLICT (submission_id, rubric_id) WHERE review_owner_profile_id IS NULL DO NOTHING;

            -- Detect conflicting target assignments with existing progress to avoid data loss.
            -- "Progress" includes completion or authored rubric comments on the target submission_review.
            SELECT COUNT(*)
            INTO blocking_conflicts_count
            FROM public.review_assignments ra_target
            WHERE ra_target.submission_id = new_active_submission_id
              AND ra_target.deadline_source <> 'prairietest'
              AND EXISTS (
                  SELECT 1
                  FROM public.review_assignments ra_old
                  WHERE ra_old.submission_id = OLD.id
                    AND ra_old.deadline_source <> 'prairietest'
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

            -- Delete only unstarted conflicting target assignments to avoid unique violations
            -- when moving old assignments over.
            DELETE FROM public.review_assignments ra_target
            WHERE ra_target.submission_id = new_active_submission_id
              AND ra_target.deadline_source <> 'prairietest'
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
                    AND ra_old.deadline_source <> 'prairietest'
                    AND ra_old.assignee_profile_id = ra_target.assignee_profile_id
                    AND ra_old.rubric_id = ra_target.rubric_id
              );
            GET DIAGNOSTICS deleted_conflicting_assignments = ROW_COUNT;

            -- Move review assignments to the new active submission and reopen them.
            UPDATE public.review_assignments
            SET submission_id = new_active_submission_id,
                completed_at = NULL,
                completed_by = NULL
            WHERE submission_id = OLD.id
              AND deadline_source <> 'prairietest';
            GET DIAGNOSTICS updated_assignments_count = ROW_COUNT;

            -- Point moved review assignments at the corresponding new submission_review rows.
            UPDATE public.review_assignments AS ra
            SET submission_review_id = sr.id
            FROM public.submission_reviews AS sr
            WHERE ra.submission_id = new_active_submission_id
              AND ra.rubric_id = ANY(moved_rubric_ids)
              AND sr.submission_id = new_active_submission_id
              AND sr.rubric_id = ra.rubric_id
              AND sr.review_owner_profile_id IS NULL
              AND ra.deadline_source <> 'prairietest';
            GET DIAGNOSTICS updated_links_count = ROW_COUNT;

            -- Reopen the new submission_reviews for moved rubrics as well.
            IF array_length(moved_rubric_ids, 1) > 0 THEN
                UPDATE public.submission_reviews
                SET completed_at = NULL,
                    completed_by = NULL
                WHERE submission_id = new_active_submission_id
                  AND rubric_id = ANY(moved_rubric_ids)
                  AND review_owner_profile_id IS NULL;
                GET DIAGNOSTICS reset_submission_reviews_count = ROW_COUNT;

                -- A reopened grading review is a regrade in progress: take it back from the
                -- student until staff release it again. Otherwise the student keeps seeing (and
                -- the gradebook keeps counting) the total of a review that is being redone.
                -- Only the grading review: self-review and other rounds keep their release state.
                -- Only an active successor: the inactive fallback is inferred, not chosen, so it
                -- may not be the submission that ends up active (see the header).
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

            -- Keep comments pinned to the old submission/submission_review.
            -- No comment tables are updated here by design.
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
REVOKE ALL ON FUNCTION public.update_review_assignments_on_submission_deactivation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_review_assignments_on_submission_deactivation() TO service_role;

CREATE OR REPLACE FUNCTION public.submissions_after_insert_hook()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  new_review_id bigint;
  the_grading_rubric_id bigint;
  the_meta_grading_rubric_id bigint;
  the_self_review_rubric_id bigint;
  cw_rubric RECORD;
BEGIN
  CASE TG_OP
  WHEN 'INSERT' THEN
    -- Existing behavior: load assignment rubric pointers
    SELECT grading_rubric_id, meta_grading_rubric_id, self_review_rubric_id
      INTO the_grading_rubric_id, the_meta_grading_rubric_id, the_self_review_rubric_id
      FROM public.assignments WHERE id = NEW.assignment_id;

    -- Grading Review
    IF the_grading_rubric_id IS NOT NULL THEN
      INSERT INTO public.submission_reviews (
        total_score, tweak, class_id, submission_id, name, rubric_id, total_autograde_score, released
      ) VALUES (
        0, 0, NEW.class_id, NEW.id, 'Grading', the_grading_rubric_id, 0, false
      ) RETURNING id INTO new_review_id;

      UPDATE public.submissions SET grading_review_id = new_review_id WHERE id = NEW.id;
    END IF;

    -- Meta-Grading Review
    IF the_meta_grading_rubric_id IS NOT NULL THEN
      INSERT INTO public.submission_reviews (
        total_score, tweak, class_id, submission_id, name, rubric_id, total_autograde_score, released
      ) VALUES (
        0, 0, NEW.class_id, NEW.id, 'Meta-Grading', the_meta_grading_rubric_id, 0, false
      );
    END IF;

    -- Self Review
    -- A linked PrairieTest exam creates one self-review per student at check-in
    -- (sync_prairietest_exam_attempt), not a shared one per submission.
    IF the_self_review_rubric_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.assignment_prairietest_exams ape
      WHERE ape.assignment_id = NEW.assignment_id AND ape.enabled
    ) THEN
      INSERT INTO public.submission_reviews (
        total_score, tweak, class_id, submission_id, name, rubric_id, total_autograde_score, released
      ) VALUES (
        0, 0, NEW.class_id, NEW.id, 'Self-Review', the_self_review_rubric_id, 0, false
      );
    END IF;

    -- Code Walk: find rubric(s) for this assignment with review_round = 'code-walk'
    FOR cw_rubric IN
      SELECT id, name FROM public.rubrics WHERE assignment_id = NEW.assignment_id AND review_round::text = 'code-walk'
    LOOP
      -- Create a submission review for each code-walk rubric if not already created in this INSERT (should not exist yet)
      INSERT INTO public.submission_reviews (
        total_score, tweak, class_id, submission_id, name, rubric_id, total_autograde_score, released
      ) VALUES (
        0, 0, NEW.class_id, NEW.id, COALESCE(cw_rubric.name, 'Code Walk'), cw_rubric.id, 0, false
      );
    END LOOP;

    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'Unexpected TG_OP: %', TG_OP;
  END CASE;
END
$function$;
REVOKE ALL ON FUNCTION public.submissions_after_insert_hook() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submissions_after_insert_hook() TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Realtime scoping for student-owned reviews
-- ---------------------------------------------------------------------------------------------

-- Body from 20251102112812_reduce-rt-spam.sql. The small-statement branch now sends shared reviews
-- to every member of the submission (as before) and each student-owned review only to its owner.
CREATE OR REPLACE FUNCTION public.broadcast_submission_reviews_statement()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    affected_row_ids BIGINT[];
    affected_count INTEGER;
    submission_ids BIGINT[];
    submission_id BIGINT;
    class_ids BIGINT[];
    class_id_value BIGINT;
    grader_payload JSONB;
    user_payload JSONB;
    operation_type TEXT;
    affected_profile_ids UUID[];
    profile_id UUID;
    affected_rows JSONB;
    shared_row_ids BIGINT[];
    owner_row RECORD;
    BULK_THRESHOLD CONSTANT INTEGER := 50;
    MAX_IDS CONSTANT INTEGER := 49;
BEGIN
    operation_type := TG_OP;

    -- Collect affected row IDs and submission IDs, plus each row's owner for per-student routing.
    IF operation_type = 'DELETE' THEN
        SELECT
            ARRAY_AGG(old_table.id ORDER BY old_table.id),
            COUNT(*),
            ARRAY_AGG(DISTINCT old_table.submission_id ORDER BY old_table.submission_id),
            ARRAY_AGG(DISTINCT old_table.class_id ORDER BY old_table.class_id),
            jsonb_agg(jsonb_build_object('id', old_table.id, 'submission_id', old_table.submission_id,
                                         'owner', old_table.review_owner_profile_id))
        INTO affected_row_ids, affected_count, submission_ids, class_ids, affected_rows
        FROM old_table;
    ELSE
        SELECT
            ARRAY_AGG(new_table.id ORDER BY new_table.id),
            COUNT(*),
            ARRAY_AGG(DISTINCT new_table.submission_id ORDER BY new_table.submission_id),
            ARRAY_AGG(DISTINCT new_table.class_id ORDER BY new_table.class_id),
            jsonb_agg(jsonb_build_object('id', new_table.id, 'submission_id', new_table.submission_id,
                                         'owner', new_table.review_owner_profile_id))
        INTO affected_row_ids, affected_count, submission_ids, class_ids, affected_rows
        FROM new_table;
    END IF;

    IF affected_count IS NULL OR affected_count = 0 THEN
        RETURN NULL;
    END IF;

    -- Enforce single-class constraint
    IF class_ids IS NULL OR array_length(class_ids, 1) IS NULL OR array_length(class_ids, 1) = 0 THEN
        RETURN NULL;
    END IF;

    IF array_length(class_ids, 1) > 1 THEN
        RAISE EXCEPTION 'broadcast_submission_reviews_statement: Operation affects multiple classes (%), but single-class constraint is enforced. class_ids: %',
            array_length(class_ids, 1), class_ids;
    END IF;

    class_id_value := class_ids[1];

    -- Build payload based on affected count
    IF affected_count >= BULK_THRESHOLD THEN
        grader_payload := jsonb_build_object(
            'type', 'table_change',
            'operation', operation_type,
            'table', 'submission_reviews',
            'class_id', class_id_value,
            'affected_count', affected_count,
            'requires_refetch', true,
            'timestamp', NOW()
        );
    ELSE
        IF array_length(affected_row_ids, 1) > MAX_IDS THEN
            affected_row_ids := affected_row_ids[1:MAX_IDS];
        END IF;

        grader_payload := jsonb_build_object(
            'type', 'table_change',
            'operation', operation_type,
            'table', 'submission_reviews',
            'row_ids', affected_row_ids,
            'affected_count', affected_count,
            'class_id', class_id_value,
            'requires_refetch', false,
            'timestamp', NOW()
        );
    END IF;

    -- For large bulk operations, broadcast to general class channels
    -- For small operations, broadcast to specific submission channels
    IF affected_count >= BULK_THRESHOLD THEN
        -- Large bulk: broadcast to general class channels (clients will refetch)
        PERFORM public.safe_broadcast(
            grader_payload,
            'broadcast',
            'class:' || class_id_value || ':staff',
            true
        );
    ELSE
        -- Small bulk: broadcast to specific submission channels
        FOREACH submission_id IN ARRAY submission_ids
        LOOP
            -- Broadcast to graders channel for this submission
            PERFORM public.safe_broadcast(
                grader_payload || jsonb_build_object('submission_id', submission_id),
                'broadcast',
                'submission:' || submission_id || ':graders',
                true
            );

            -- Shared reviews of this submission go to every member's channel.
            SELECT ARRAY_AGG((r->>'id')::bigint ORDER BY (r->>'id')::bigint)
            INTO shared_row_ids
            FROM jsonb_array_elements(affected_rows) r
            WHERE (r->>'submission_id')::bigint = submission_id
              AND r->>'owner' IS NULL;

            IF shared_row_ids IS NOT NULL THEN
                -- Get affected profile IDs for this submission
                SELECT ARRAY(
                    SELECT DISTINCT COALESCE(s.profile_id, agm.profile_id)
                    FROM public.submissions s
                    LEFT JOIN public.assignment_groups ag ON s.assignment_group_id = ag.id
                    LEFT JOIN public.assignment_groups_members agm ON ag.id = agm.assignment_group_id
                    WHERE s.id = submission_id
                ) INTO affected_profile_ids;

                -- Broadcast to affected user channels
                user_payload := grader_payload || jsonb_build_object(
                    'submission_id', submission_id,
                    'row_ids', to_jsonb(shared_row_ids),
                    'target_audience', 'user'
                );
                FOREACH profile_id IN ARRAY affected_profile_ids
                LOOP
                    IF profile_id IS NOT NULL THEN
                        PERFORM public.safe_broadcast(
                            user_payload,
                            'broadcast',
                            'submission:' || submission_id || ':profile_id:' || profile_id,
                            true
                        );
                    END IF;
                END LOOP;
            END IF;

            -- A student-owned PrairieTest self-review goes only to its owner's channel.
            FOR owner_row IN
                SELECT (r->>'owner')::uuid AS owner,
                       ARRAY_AGG((r->>'id')::bigint ORDER BY (r->>'id')::bigint) AS ids
                FROM jsonb_array_elements(affected_rows) r
                WHERE (r->>'submission_id')::bigint = submission_id
                  AND r->>'owner' IS NOT NULL
                GROUP BY r->>'owner'
            LOOP
                PERFORM public.safe_broadcast(
                    grader_payload || jsonb_build_object(
                        'submission_id', submission_id,
                        'row_ids', to_jsonb(owner_row.ids),
                        'target_audience', 'user'
                    ),
                    'broadcast',
                    'submission:' || submission_id || ':profile_id:' || owner_row.owner,
                    true
                );
            END LOOP;
        END LOOP;
    END IF;

    RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.broadcast_submission_reviews_statement() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.broadcast_submission_reviews_statement() TO service_role;

CREATE OR REPLACE FUNCTION public.broadcast_submission_data_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    class_id BIGINT;
    submission_id BIGINT;
    comment_id BIGINT;
    grader_payload JSONB;
    user_payload JSONB;
    affected_profile_ids UUID[];
    profile_id UUID;
    review_id BIGINT;
    review_owner UUID;
BEGIN
    -- Get the comment ID, submission_id, and class_id
    IF TG_OP = 'INSERT' THEN
        comment_id := NEW.id;
        submission_id := NEW.submission_id;
        class_id := NEW.class_id;
        review_id := NEW.submission_review_id;
    ELSIF TG_OP = 'UPDATE' THEN
        comment_id := NEW.id;
        submission_id := COALESCE(NEW.submission_id, OLD.submission_id);
        class_id := COALESCE(NEW.class_id, OLD.class_id);
        review_id := COALESCE(NEW.submission_review_id, OLD.submission_review_id);
    ELSIF TG_OP = 'DELETE' THEN
        comment_id := OLD.id;
        submission_id := OLD.submission_id;
        class_id := OLD.class_id;
        review_id := OLD.submission_review_id;
    END IF;

    -- Only broadcast if there's a submission_id and class_id
    IF submission_id IS NOT NULL AND class_id IS NOT NULL THEN
        -- Create payload with submission-specific information
        grader_payload := jsonb_build_object(
            'type', 'table_change',
            'operation', TG_OP,
            'table', TG_TABLE_NAME,
            'row_id', comment_id,
            'submission_id', submission_id,
            'class_id', class_id,
            'timestamp', NOW()
        );

        -- Broadcast to graders channel for this submission
        PERFORM public.safe_broadcast(
            grader_payload,
            'broadcast',
            'submission:' || submission_id || ':graders',
            true
        );

        -- Get affected profile IDs (submission author and group members)
        SELECT ARRAY(
            SELECT DISTINCT COALESCE(s.profile_id, agm.profile_id)
            FROM public.submissions s
            LEFT JOIN public.assignment_groups ag ON s.assignment_group_id = ag.id
            LEFT JOIN public.assignment_groups_members agm ON ag.id = agm.assignment_group_id
            WHERE s.id = submission_id
        ) INTO affected_profile_ids;

        -- A comment on a student-owned PrairieTest self-review reaches only its owner, never the
        -- rest of the group.
        IF review_id IS NOT NULL THEN
            SELECT sr.review_owner_profile_id INTO review_owner
            FROM public.submission_reviews sr WHERE sr.id = review_id;
            IF review_owner IS NOT NULL THEN
                affected_profile_ids := ARRAY[review_owner];
            END IF;
        END IF;

        -- Create user payload (same as grader payload but marked for users)
        user_payload := grader_payload || jsonb_build_object('target_audience', 'user');

        -- Broadcast to affected user channels for this specific submission
        FOREACH profile_id IN ARRAY affected_profile_ids
        LOOP
            PERFORM public.safe_broadcast(
                user_payload,
                'broadcast',
                'submission:' || submission_id || ':profile_id:' || profile_id,
                true
            );
        END LOOP;
    END IF;

    -- Return the appropriate record
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    ELSE
        RETURN NEW;
    END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.broadcast_submission_data_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.broadcast_submission_data_change() TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Independent exam scheduling
-- ---------------------------------------------------------------------------------------------

-- Body from 20260329120100 with deadline_source = 'prairietest' rows skipped.
CREATE OR REPLACE FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    delta interval;
BEGIN
    IF TG_OP <> 'UPDATE' OR NEW.due_date IS NOT DISTINCT FROM OLD.due_date THEN
        RETURN NEW;
    END IF;

    delta := NEW.due_date - OLD.due_date;

    IF delta = interval '0' THEN
        RETURN NEW;
    END IF;

    UPDATE public.review_assignments ra
    SET due_date = ra.due_date + delta
    FROM public.rubrics r
    WHERE ra.assignment_id = NEW.id
      AND ra.rubric_id = r.id
      AND r.review_round = 'self-review'
      AND ra.completed_at IS NULL
      AND ra.deadline_source <> 'prairietest';

    RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change() IS
'When assignments.due_date changes, adds the same interval to incomplete self-review review_assignments for that assignment (issue #504). PrairieTest-scheduled rows keep their exam window.';
REVOKE ALL ON FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shift_self_review_assignments_on_assignment_due_date_change() TO service_role;

-- Body from 20261207120300 with deadline_source = 'prairietest' rows skipped.
CREATE OR REPLACE FUNCTION public.extend_review_assignments_on_due_date_exception()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    extension_interval INTERVAL;
    affected_student_ids UUID[];
BEGIN
    IF COALESCE(NEW.hours, 0) < 0 OR COALESCE(NEW.minutes, 0) < 0 THEN
        RETURN NEW;
    END IF;

    IF COALESCE(NEW.hours, 0) = 0 AND COALESCE(NEW.minutes, 0) = 0 THEN
        RETURN NEW;
    END IF;

    extension_interval := make_interval(hours => COALESCE(NEW.hours, 0), mins => COALESCE(NEW.minutes, 0));

    IF NEW.student_id IS NOT NULL THEN
        affected_student_ids := ARRAY[NEW.student_id];
    ELSIF NEW.assignment_group_id IS NOT NULL THEN
        SELECT ARRAY_AGG(profile_id) INTO affected_student_ids
        FROM public.assignment_groups_members
        WHERE assignment_group_id = NEW.assignment_group_id;
    ELSE
        RETURN NEW;
    END IF;

    UPDATE public.review_assignments
    SET due_date = due_date + extension_interval
    WHERE assignment_id = NEW.assignment_id
      AND assignee_profile_id = ANY(affected_student_ids)
      AND deadline_source <> 'prairietest';

    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.extend_review_assignments_on_due_date_exception() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.extend_review_assignments_on_due_date_exception() TO service_role;

CREATE OR REPLACE FUNCTION public.bulk_update_review_assignment_due_dates(p_class_id bigint, p_assignment_id bigint, p_rubric_id bigint, p_due_date timestamp with time zone, p_only_incomplete boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_updated integer := 0;
BEGIN
    IF NOT authorizeforclassinstructor(p_class_id) THEN
        RAISE EXCEPTION 'Access denied: Only instructors can update review assignment due dates'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.assignments
        WHERE id = p_assignment_id AND class_id = p_class_id
    ) THEN
        RAISE EXCEPTION 'Assignment % not found in class %', p_assignment_id, p_class_id;
    END IF;

    IF p_rubric_id IS NULL THEN
        RAISE EXCEPTION 'p_rubric_id is required';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.rubrics
        WHERE id = p_rubric_id AND assignment_id = p_assignment_id AND class_id = p_class_id
    ) THEN
        RAISE EXCEPTION 'Rubric % not found for assignment %', p_rubric_id, p_assignment_id;
    END IF;

    UPDATE public.review_assignments ra
    SET due_date = p_due_date
    WHERE ra.id IN (
        SELECT ra2.id
        FROM public.review_assignments ra2
        LEFT JOIN public.submission_reviews sr ON sr.id = ra2.submission_review_id
        WHERE ra2.class_id = p_class_id
          AND ra2.deadline_source <> 'prairietest'
          AND ra2.assignment_id = p_assignment_id
          AND ra2.rubric_id = p_rubric_id
          AND (
              NOT p_only_incomplete
              OR (ra2.completed_at IS NULL AND sr.completed_at IS NULL)
          )
    );

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'updated', v_updated
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.bulk_update_review_assignment_due_dates(bigint, bigint, bigint, timestamp with time zone, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_update_review_assignment_due_dates(bigint, bigint, bigint, timestamp with time zone, boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.check_assignment_deadlines_passed()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
BEGIN
    WITH eligible_assignments AS MATERIALIZED (
        -- Find assignments with self-review enabled AND recent deadlines.
        -- Window covers due_date OR explicit release_at in [NOW()-30d, NOW()+7d].
        SELECT
            a.id AS assignment_id,
            a.class_id,
            a.self_review_rubric_id,
            ars.deadline_offset,
            ars.release_at
        FROM assignments a
        INNER JOIN assignment_self_review_settings ars ON ars.id = a.self_review_setting_id
        WHERE a.archived_at IS NULL
            AND ars.enabled = true
            AND a.self_review_rubric_id IS NOT NULL
            AND NOT EXISTS (
                SELECT 1 FROM public.assignment_prairietest_exams ape
                WHERE ape.assignment_id = a.id AND ape.enabled
            )
            AND (
                a.due_date BETWEEN (NOW() - INTERVAL '30 days') AND (NOW() + INTERVAL '7 days')
                OR (
                    ars.release_at IS NOT NULL
                    AND ars.release_at BETWEEN (NOW() - INTERVAL '30 days') AND (NOW() + INTERVAL '7 days')
                )
            )
    ),
    students_without_review_assignments AS MATERIALIZED (
        -- Pre-filter (student, assignment) pairs without a review assignment.
        SELECT DISTINCT
            ur.private_profile_id AS student_profile_id,
            ur.class_id,
            ea.assignment_id,
            ea.self_review_rubric_id,
            ea.deadline_offset,
            ea.release_at
        FROM user_roles ur
        CROSS JOIN eligible_assignments ea
        WHERE ur.role = 'student'
            AND ur.disabled = false
            AND ur.class_id = ea.class_id
            AND NOT EXISTS (
                SELECT 1 FROM review_assignments ra
                WHERE ra.assignment_id = ea.assignment_id
                    AND ra.assignee_profile_id = ur.private_profile_id
            )
    ),
    students_past_deadline AS (
        -- Individual submissions.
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
        INNER JOIN submissions s ON (
            s.assignment_id = sw.assignment_id
            AND s.profile_id = sw.student_profile_id
            AND s.is_active = true
            AND s.assignment_group_id IS NULL
        )
        WHERE (
            (sw.release_at IS NOT NULL AND sw.release_at <= NOW())
            OR (
                sw.release_at IS NULL
                AND public.calculate_final_due_date(sw.assignment_id, sw.student_profile_id, NULL) <= NOW()
            )
        )

        UNION ALL

        -- Group submissions.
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
        INNER JOIN assignment_groups_members agm ON (
            agm.profile_id = sw.student_profile_id
            AND agm.assignment_id = sw.assignment_id
        )
        INNER JOIN submissions s ON (
            s.assignment_group_id = agm.assignment_group_id
            AND s.assignment_id = agm.assignment_id
            AND s.is_active = true
        )
        WHERE (
            (sw.release_at IS NOT NULL AND sw.release_at <= NOW())
            OR (
                sw.release_at IS NULL
                AND public.calculate_final_due_date(sw.assignment_id, agm.profile_id, s.assignment_group_id) <= NOW()
            )
        )
    ),
    missing_submission_reviews AS (
        -- Create any missing submission reviews first.
        INSERT INTO submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
        SELECT
            0, false, 0,
            spd.class_id,
            spd.submission_id,
            'Self Review',
            spd.self_review_rubric_id
        FROM students_past_deadline spd
        WHERE NOT EXISTS (
            SELECT 1 FROM submission_reviews sr
            WHERE sr.submission_id = spd.submission_id
                AND sr.rubric_id = spd.self_review_rubric_id
                AND sr.review_owner_profile_id IS NULL
        )
        RETURNING id, submission_id, rubric_id, class_id
    )
    -- Create review assignments for ALL students past deadline.
    INSERT INTO review_assignments (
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
            WHEN spd.release_at IS NOT NULL
                THEN spd.release_at + (INTERVAL '1 hour' * spd.deadline_offset)
            ELSE public.calculate_final_due_date(spd.assignment_id, spd.student_profile_id, spd.assignment_group_id)
                + (INTERVAL '1 hour' * spd.deadline_offset)
        END,
        spd.student_profile_id,
        spd.submission_id,
        sr.id,
        spd.assignment_id,
        spd.self_review_rubric_id,
        spd.class_id
    FROM students_past_deadline spd
    INNER JOIN submission_reviews sr ON (
        sr.submission_id = spd.submission_id
        AND sr.rubric_id = spd.self_review_rubric_id
        AND sr.review_owner_profile_id IS NULL
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.check_assignment_deadlines_passed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_assignment_deadlines_passed() TO service_role;

CREATE OR REPLACE FUNCTION public.finalize_submission_early(this_assignment_id bigint, this_profile_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    this_assignment public.assignments;
    this_group_id bigint;
    this_self_review_setting public.assignment_self_review_settings;
    this_active_submission_id bigint;
    existing_submission_review_id bigint;
    hours_to_subtract integer;
    minutes_to_subtract integer;
    utc_now TIMESTAMP WITH TIME ZONE := date_trunc('minute', now() + interval '59 second');
    effective_due_date timestamp with time zone;
BEGIN
    -- Get the assignment first
    SELECT * INTO this_assignment FROM public.assignments WHERE id = this_assignment_id;

    -- Check if assignment exists
    IF this_assignment.id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'Assignment not found');
    END IF;

    -- Confirm this is a private profile for a student in this class, else abort
    IF NOT EXISTS (
        SELECT 1 FROM user_roles
        WHERE private_profile_id = this_profile_id
        AND role = 'student'
        AND class_id = this_assignment.class_id
        AND user_id = auth.uid()
    ) THEN
        RETURN json_build_object('success', false, 'error', 'Not authorized');
    END IF;

    -- Get the group of the student for this assignment
    SELECT assignment_group_id INTO this_group_id
    FROM public.assignment_groups_members
    WHERE profile_id = this_profile_id
    AND class_id = this_assignment.class_id
    AND assignment_id = this_assignment.id
    LIMIT 1;

    -- Serialize all finalize attempts for this assignment + group/profile tuple.
    PERFORM public.acquire_assignment_due_date_exception_lock(this_assignment_id, this_profile_id, this_group_id);

    -- Get the self review setting
    SELECT * INTO this_self_review_setting
    FROM public.assignment_self_review_settings
    WHERE id = this_assignment.self_review_setting_id;

    -- If self reviews are not enabled for this assignment, abort
    IF this_self_review_setting.enabled IS NOT TRUE THEN
        RETURN json_build_object('success', false, 'error', 'Self reviews not enabled for this assignment');
    END IF;

    -- A PrairieTest exam's self-review opens at CBTF check-in, so there is nothing to finalize early.
    IF EXISTS (
        SELECT 1 FROM public.assignment_prairietest_exams ape
        WHERE ape.assignment_id = this_assignment_id AND ape.enabled
    ) THEN
        RETURN json_build_object('success', false, 'error', 'This self review is a proctored PrairieTest exam and cannot be finalized early');
    END IF;

    -- Check if there's already a finalize exception (negative hours) for this student/group.
    IF EXISTS (
        SELECT 1 FROM assignment_due_date_exceptions
        WHERE assignment_id = this_assignment_id
        AND (
            student_id = this_profile_id OR
            (this_group_id IS NOT NULL AND assignment_group_id = this_group_id)
        )
        AND (hours < 0 OR (hours = 0 AND minutes < 0))
    ) THEN
        RETURN json_build_object('success', false, 'error', 'Submission already finalized');
    END IF;

    -- Get the FINAL due date including all existing extensions (late tokens, instructor grants, etc.)
    -- calculate_effective_due_date only returns the base date; calculate_final_due_date includes extensions.
    effective_due_date := public.calculate_final_due_date(this_assignment_id, this_profile_id, this_group_id);

    -- Reject if the student is at or past their actual deadline
    IF utc_now >= effective_due_date THEN
        RETURN json_build_object('success', false, 'error', 'Cannot finalize early after the due date has passed');
    END IF;

    -- Calculate hours and minutes to subtract from the final due date
    hours_to_subtract := -1 * EXTRACT(EPOCH FROM (effective_due_date - utc_now)) / 3600;
    minutes_to_subtract := -1 * (EXTRACT(EPOCH FROM (effective_due_date - utc_now)) % 3600) / 60;

    -- Safety net: the result must always be negative (moving the deadline earlier)
    IF hours_to_subtract >= 0 AND minutes_to_subtract >= 0 THEN
        RETURN json_build_object('success', false, 'error', 'Cannot finalize early after the due date has passed');
    END IF;

    -- Get the active submission id for this profile
    SELECT id INTO this_active_submission_id
    FROM public.submissions
    WHERE ((profile_id IS NOT NULL AND profile_id = this_profile_id) OR (assignment_group_id IS NOT NULL AND assignment_group_id = this_group_id))
    AND assignment_id = this_assignment_id
    AND is_active = true
    LIMIT 1;

    -- If active submission does not exist, abort
    IF this_active_submission_id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'No active submission found');
    END IF;

    -- Check if there's already a self-review assignment for this student for this
    -- submission. Scope to the active submission + self-review rubric so an
    -- unrelated review task assigned to this student (e.g. a peer review) on the
    -- same assignment does not falsely report the self review as already assigned.
    IF EXISTS (
        SELECT 1 FROM review_assignments
        WHERE assignment_id = this_assignment.id
        AND assignee_profile_id = this_profile_id
        AND submission_id = this_active_submission_id
        AND rubric_id = this_assignment.self_review_rubric_id
    ) THEN
        RETURN json_build_object('success', false, 'error', 'Self review already assigned');
    END IF;

    -- Insert the negative due date exception only after validation checks pass
    IF this_group_id IS NOT NULL THEN
        INSERT INTO assignment_due_date_exceptions (
            class_id,
            assignment_id,
            assignment_group_id,
            creator_id,
            hours,
            minutes,
            tokens_consumed
        ) VALUES (
            this_assignment.class_id,
            this_assignment_id,
            this_group_id,
            this_profile_id,
            hours_to_subtract,
            minutes_to_subtract,
            0
        );
    ELSE
        INSERT INTO assignment_due_date_exceptions (
            class_id,
            assignment_id,
            student_id,
            creator_id,
            hours,
            minutes,
            tokens_consumed
        ) VALUES (
            this_assignment.class_id,
            this_assignment_id,
            this_profile_id,
            this_profile_id,
            hours_to_subtract,
            minutes_to_subtract,
            0
        );
    END IF;

    -- Create or get existing submission review
    SELECT id INTO existing_submission_review_id
    FROM public.submission_reviews
    WHERE submission_id = this_active_submission_id
    AND class_id = this_assignment.class_id
    AND rubric_id = this_assignment.self_review_rubric_id
    AND review_owner_profile_id IS NULL
    LIMIT 1;

    IF existing_submission_review_id IS NULL THEN
        INSERT INTO submission_reviews (total_score, released, tweak, class_id, submission_id, name, rubric_id)
        VALUES (0, false, 0, this_assignment.class_id, this_active_submission_id, 'Self Review', this_assignment.self_review_rubric_id)
        RETURNING id INTO existing_submission_review_id;
    END IF;

    -- Create the review assignment. When release_at is set, keep the rubric
    -- hidden until release_at by setting release_date, and anchor the review
    -- due_date on release_at; otherwise preserve the early-finalize behavior.
    INSERT INTO review_assignments (
        due_date,
        release_date,
        assignee_profile_id,
        submission_id,
        submission_review_id,
        assignment_id,
        rubric_id,
        class_id
    ) VALUES (
        CASE
            WHEN this_self_review_setting.release_at IS NOT NULL
                THEN this_self_review_setting.release_at + (INTERVAL '1 hour' * this_self_review_setting.deadline_offset)
            ELSE utc_now + (INTERVAL '1 hour' * this_self_review_setting.deadline_offset)
        END,
        this_self_review_setting.release_at,
        this_profile_id,
        this_active_submission_id,
        existing_submission_review_id,
        this_assignment.id,
        this_assignment.self_review_rubric_id,
        this_assignment.class_id
    );

    RETURN json_build_object('success', true, 'message', 'Submission finalized and self review assigned');
END;
$function$;
REVOKE ALL ON FUNCTION public.finalize_submission_early(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalize_submission_early(bigint, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Completion validation
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.validate_review_assignment_completion()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_submission_review_id bigint;
  v_rubric_id bigint;
  v_submission_id bigint;
  v_assigned_part_ids bigint[];
  v_assignments jsonb;
  v_targets uuid[];
  v_missing_checks text[] := ARRAY[]::text[];
  v_missing_criteria text[] := ARRAY[]::text[];
  v_exceeding_max text[] := ARRAY[]::text[];
  v_unverifiable text[] := ARRAY[]::text[];
  v_unassigned_parts text[] := ARRAY[]::text[];
  v_error_message text;
  v_check_record record;
  v_criteria_record record;
  v_val text;
  i int;
  v_target uuid;
  v_has_comment boolean;
  v_count int;
  v_num_targets int;
  v_is_group boolean;
  v_sole_target uuid;
BEGIN
  -- A PrairieTest window that expired or was revoked closes the review as it stands, complete or
  -- not, so it can still be graded. Voluntary completion (student or staff) is validated as usual.
  -- Signed-in users cannot set these values (prairietest_protect_exam_columns).
  IF NEW.completion_source IN ('expired', 'revoked') THEN
    RETURN NEW;
  END IF;

  v_submission_review_id := NEW.submission_review_id;
  v_rubric_id := NEW.rubric_id;

  IF v_submission_review_id IS NULL OR v_rubric_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT sr.submission_id, COALESCE(sr.rubric_part_student_assignments, '{}'::jsonb)
  INTO v_submission_id, v_assignments
  FROM public.submission_reviews sr
  WHERE sr.id = v_submission_review_id;

  IF v_submission_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_targets := public._grade_targets_for_submission(v_submission_id);
  v_num_targets := COALESCE(array_length(v_targets, 1), 0);
  SELECT s.assignment_group_id IS NOT NULL,
         CASE WHEN s.assignment_group_id IS NULL THEN s.profile_id END
  INTO v_is_group, v_sole_target
  FROM public.submissions s
  WHERE s.id = v_submission_id;
  v_is_group := COALESCE(v_is_group, false);

  SELECT ARRAY_AGG(rubric_part_id) INTO v_assigned_part_ids
  FROM public.review_assignment_rubric_parts
  WHERE review_assignment_id = NEW.id;

  -- Group submission: an assign-to-student part in this review assignment's scope must name its
  -- student before the assignment can be completed. Its points otherwise go to nobody.
  v_unassigned_parts := public._unassigned_assign_to_student_parts(
    v_submission_id, v_rubric_id, v_assignments, v_assigned_part_ids
  );

  FOR v_check_record IN
    SELECT rc.id AS check_id,
           rc.name AS check_name,
           rcrit.id AS criteria_id,
           rcrit.rubric_part_id AS part_id,
           rp.is_individual_grading,
           rp.is_assign_to_student
    FROM public.rubric_checks rc
    INNER JOIN public.rubric_criteria rcrit ON rc.rubric_criteria_id = rcrit.id
    INNER JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
    WHERE rc.rubric_id = v_rubric_id
      AND rc.is_required = true
      AND (
        v_assigned_part_ids IS NULL
        OR array_length(v_assigned_part_ids, 1) IS NULL
        OR array_length(v_assigned_part_ids, 1) = 0
        OR rcrit.rubric_part_id = ANY (v_assigned_part_ids)
      )
  LOOP
    -- Unassigned is skipped only on a group submission (where it blocks completion above).
    -- On a solo submission the part is the submitter's, so its requirements apply.
    IF v_check_record.is_assign_to_student AND v_is_group THEN
      v_val := v_assignments ->> v_check_record.part_id::text;
      IF v_val IS NULL OR v_val = '' THEN
        CONTINUE;
      END IF;
    END IF;

    IF v_check_record.is_individual_grading AND v_num_targets > 0 THEN
      FOR i IN 1..v_num_targets LOOP
        v_target := v_targets[i];
        SELECT EXISTS (
          SELECT 1 FROM public.submission_comments sc
          WHERE sc.submission_review_id = v_submission_review_id
            AND sc.rubric_check_id = v_check_record.check_id
            AND sc.deleted_at IS NULL
            AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
          UNION ALL
          SELECT 1 FROM public.submission_file_comments sfc
          WHERE sfc.submission_review_id = v_submission_review_id
            AND sfc.rubric_check_id = v_check_record.check_id
            AND sfc.deleted_at IS NULL
            AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
          UNION ALL
          SELECT 1 FROM public.submission_artifact_comments sac
          WHERE sac.submission_review_id = v_submission_review_id
            AND sac.rubric_check_id = v_check_record.check_id
            AND sac.deleted_at IS NULL
            AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
        ) INTO v_has_comment;
        IF NOT v_has_comment THEN
          v_missing_checks := array_append(v_missing_checks, v_check_record.check_name);
          EXIT;
        END IF;
      END LOOP;
    ELSIF v_check_record.is_individual_grading THEN
      -- FAIL CLOSED: per-student grading with no students to grade. This used to accept any single
      -- comment on the check, which let one comment stand in for a whole group.
      v_unverifiable := array_append(v_unverifiable, v_check_record.check_name);
    ELSE
      SELECT EXISTS (
        SELECT 1 FROM public.submission_comments sc
        WHERE sc.submission_review_id = v_submission_review_id
          AND sc.rubric_check_id = v_check_record.check_id
          AND sc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM public.submission_file_comments sfc
        WHERE sfc.submission_review_id = v_submission_review_id
          AND sfc.rubric_check_id = v_check_record.check_id
          AND sfc.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM public.submission_artifact_comments sac
        WHERE sac.submission_review_id = v_submission_review_id
          AND sac.rubric_check_id = v_check_record.check_id
          AND sac.deleted_at IS NULL
      ) INTO v_has_comment;
      IF NOT v_has_comment THEN
        v_missing_checks := array_append(v_missing_checks, v_check_record.check_name);
      END IF;
    END IF;
  END LOOP;

  FOR v_criteria_record IN
    SELECT
      rcrit.id,
      rcrit.name,
      rcrit.min_checks_per_submission,
      rcrit.max_checks_per_submission,
      rcrit.rubric_part_id AS part_id,
      rp.is_individual_grading,
      rp.is_assign_to_student
    FROM public.rubric_criteria rcrit
    INNER JOIN public.rubric_parts rp ON rcrit.rubric_part_id = rp.id
    WHERE rcrit.rubric_id = v_rubric_id
      AND (
        v_assigned_part_ids IS NULL
        OR array_length(v_assigned_part_ids, 1) IS NULL
        OR array_length(v_assigned_part_ids, 1) = 0
        OR rcrit.rubric_part_id = ANY (v_assigned_part_ids)
      )
  LOOP
    -- Unassigned is skipped only on a group submission (where it blocks completion above).
    -- On a solo submission the part is the submitter's, so its requirements apply.
    IF v_criteria_record.is_assign_to_student AND v_is_group THEN
      v_val := v_assignments ->> v_criteria_record.part_id::text;
      IF v_val IS NULL OR v_val = '' THEN
        CONTINUE;
      END IF;
    END IF;

    IF v_criteria_record.is_individual_grading AND v_num_targets > 0 THEN
      FOR i IN 1..v_num_targets LOOP
        v_target := v_targets[i];
        SELECT COALESCE(
          (
            SELECT COUNT(DISTINCT rc2.id)
            FROM public.rubric_checks rc2
            WHERE rc2.rubric_criteria_id = v_criteria_record.id
              AND EXISTS (
                SELECT 1 FROM public.submission_comments sc
                WHERE sc.submission_review_id = v_submission_review_id
                  AND sc.rubric_check_id = rc2.id
                  AND sc.deleted_at IS NULL
                  AND COALESCE(sc.target_student_profile_id, v_sole_target) = v_target
                UNION ALL
                SELECT 1 FROM public.submission_file_comments sfc
                WHERE sfc.submission_review_id = v_submission_review_id
                  AND sfc.rubric_check_id = rc2.id
                  AND sfc.deleted_at IS NULL
                  AND COALESCE(sfc.target_student_profile_id, v_sole_target) = v_target
                UNION ALL
                SELECT 1 FROM public.submission_artifact_comments sac
                WHERE sac.submission_review_id = v_submission_review_id
                  AND sac.rubric_check_id = rc2.id
                  AND sac.deleted_at IS NULL
                  AND COALESCE(sac.target_student_profile_id, v_sole_target) = v_target
              )
          ),
          0
        ) INTO v_count;

        IF v_criteria_record.min_checks_per_submission IS NOT NULL
           AND v_count < v_criteria_record.min_checks_per_submission THEN
          v_missing_criteria := array_append(
            v_missing_criteria,
            v_criteria_record.name || ' (need ' || v_criteria_record.min_checks_per_submission ||
            ', have ' || v_count || ' per student)'
          );
        END IF;

        IF v_criteria_record.max_checks_per_submission IS NOT NULL
           AND v_count > v_criteria_record.max_checks_per_submission THEN
          v_exceeding_max := array_append(
            v_exceeding_max,
            v_criteria_record.name || ' (max ' || v_criteria_record.max_checks_per_submission ||
            ', have ' || v_count || ' per student)'
          );
        END IF;
      END LOOP;
    ELSIF v_criteria_record.is_individual_grading THEN
      -- FAIL CLOSED: per-student grading with no students to grade. The submission-wide count that
      -- used to be applied here answers a different question than a per-student bound, so a
      -- per-student min or max cannot be verified at all. With neither bound set there is nothing
      -- per-student to verify and the criterion is ignored, as before.
      IF v_criteria_record.min_checks_per_submission IS NOT NULL
         OR v_criteria_record.max_checks_per_submission IS NOT NULL THEN
        v_unverifiable := array_append(
          v_unverifiable,
          v_criteria_record.name || ' (per-student check count)'
        );
      END IF;
    ELSE
      SELECT COALESCE(
        (
          SELECT COUNT(DISTINCT rc2.id)
          FROM public.rubric_checks rc2
          WHERE rc2.rubric_criteria_id = v_criteria_record.id
            AND EXISTS (
              SELECT 1 FROM public.submission_comments sc
              WHERE sc.submission_review_id = v_submission_review_id
                AND sc.rubric_check_id = rc2.id
                AND sc.deleted_at IS NULL
              UNION ALL
              SELECT 1 FROM public.submission_file_comments sfc
              WHERE sfc.submission_review_id = v_submission_review_id
                AND sfc.rubric_check_id = rc2.id
                AND sfc.deleted_at IS NULL
              UNION ALL
              SELECT 1 FROM public.submission_artifact_comments sac
              WHERE sac.submission_review_id = v_submission_review_id
                AND sac.rubric_check_id = rc2.id
                AND sac.deleted_at IS NULL
            )
        ),
        0
      ) INTO v_count;

      IF v_criteria_record.min_checks_per_submission IS NOT NULL
         AND v_count < v_criteria_record.min_checks_per_submission THEN
        v_missing_criteria := array_append(
          v_missing_criteria,
          v_criteria_record.name || ' (need ' || v_criteria_record.min_checks_per_submission ||
          ', have ' || v_count || ')'
        );
      END IF;

      IF v_criteria_record.max_checks_per_submission IS NOT NULL
         AND v_count > v_criteria_record.max_checks_per_submission THEN
        v_exceeding_max := array_append(
          v_exceeding_max,
          v_criteria_record.name || ' (max ' || v_criteria_record.max_checks_per_submission ||
          ', have ' || v_count || ')'
        );
      END IF;
    END IF;
  END LOOP;

  IF COALESCE(array_length(v_missing_checks, 1), 0) > 0
     OR COALESCE(array_length(v_missing_criteria, 1), 0) > 0
     OR COALESCE(array_length(v_exceeding_max, 1), 0) > 0
     OR COALESCE(array_length(v_unverifiable, 1), 0) > 0
     OR COALESCE(array_length(v_unassigned_parts, 1), 0) > 0 THEN
    v_error_message := '';

    -- First, like the section below it: applying checks cannot clear this one.
    IF COALESCE(array_length(v_unassigned_parts, 1), 0) > 0 THEN
      v_error_message := v_error_message || public._unassigned_assign_to_student_message(v_unassigned_parts) || E'\n';
    END IF;

    -- Named first, and with the cause spelled out: no amount of grading clears this one, so an
    -- instructor needs to be told that the submission has no students rather than being handed a
    -- list of checks to apply.
    IF COALESCE(array_length(v_unverifiable, 1), 0) > 0 THEN
      v_error_message := v_error_message ||
        'Cannot verify per-student grading for: ' || array_to_string(v_unverifiable, ', ') ||
        '. This submission has no students to grade (its assignment group is empty), so there is ' ||
        'no one to require a per-student check for. Add the group''s member(s) back to the ' ||
        'assignment group, or turn off per-student grading for the rubric part, then complete the ' ||
        'review.' || E'\n';
    END IF;

    IF COALESCE(array_length(v_missing_checks, 1), 0) > 0 THEN
      v_error_message := v_error_message || 'Missing required checks: ' ||
        array_to_string(v_missing_checks, ', ') || E'\n';
    END IF;

    IF COALESCE(array_length(v_missing_criteria, 1), 0) > 0 THEN
      v_error_message := v_error_message || 'Missing required criteria: ' ||
        array_to_string(v_missing_criteria, ', ') || E'\n';
    END IF;

    IF COALESCE(array_length(v_exceeding_max, 1), 0) > 0 THEN
      v_error_message := v_error_message || 'Too many checks applied: ' ||
        array_to_string(v_exceeding_max, ', ');
    END IF;

    v_error_message := rtrim(v_error_message, E'\n');
    RAISE EXCEPTION '%', v_error_message;
  END IF;

  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.validate_review_assignment_completion() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_review_assignment_completion() TO service_role;

-- =============================================================================================
-- SECTION 5: 20261216120400_prairietest_submission_freeze.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 5 of 8: freezing the submission an exam attempt is bound to.
--
-- When a student checks in for a Use Case 1 exam (freeze_submission_on_exam_start), the active
-- submission of their scope (their own, or their group's) gets submissions.frozen_at. While it is
-- frozen it stays active, and the shared activation machinery refuses to displace it (Codex B4):
--
--   * submissions_insert_hook_optimized: a new submission in a frozen scope is recorded INACTIVE and
--     demotes nothing, through the same branch as pawtograder.insert_inactive_submission (20261213).
--     is_not_graded is not touched, so a later unfreeze can still promote it. Push-direct and
--     autograder submissions keep their commit and build history; they just are not the graded one.
--   * submission_promote_to_active and promote_push_direct_submission return 'superseded' (another
--     submission is active; nothing changed), which their TypeScript callers already treat as "leave
--     it". No edge-function change is needed.
--   * submission_set_active (staff "make active") raises with HINT 'submission_frozen'.
--   * create_no_repo_submission refuses a student upload in a frozen scope, and refuses every
--     student upload for an instructor-provisioned exam (disallow_student_uploads, Use Case 2).
--   * A BEFORE UPDATE trigger refuses to deactivate a frozen submission by any other path (for
--     example create_submission_for_student, or a direct staff update), so the rule holds at the
--     database level even for writers this migration does not name.
--
-- unfreeze_submission(p_submission_id) clears the freeze (manage_prairietest_exams). It does not
-- change the attempt: the attempt stays bound to the submission the student annotated.
--
-- Lock order matches the existing writers: the submitter's ordinal-counter row (taken by the insert
-- hook before it reads the scope) is also taken by sync_prairietest_exam_attempt before it freezes,
-- so a push and a check-in for the same scope serialize.

-- ---------------------------------------------------------------------------------------------
-- 1. Insert hook: a frozen scope records new submissions inactive
-- ---------------------------------------------------------------------------------------------

-- Body from 20261213120400 with the frozen-scope check added to both branches.
CREATE OR REPLACE FUNCTION public.submissions_insert_hook_optimized()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  assigned_ordinal integer;
  v_in_group boolean;
  v_scope_frozen boolean;
  r RECORD;
BEGIN
  CASE TG_OP
  WHEN 'INSERT' THEN
    IF NEW.assignment_group_id IS NOT NULL THEN
      INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
      VALUES
        (NEW.assignment_id::bigint,
         NEW.assignment_group_id::bigint,
         '00000000-0000-0000-0000-000000000000'::uuid,
         2,
         now())
      ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO UPDATE SET
        next_ordinal = public.submission_ordinal_counters.next_ordinal + 1,
        updated_at = now()
      RETURNING (public.submission_ordinal_counters.next_ordinal - 1) INTO assigned_ordinal;

      NEW.ordinal = assigned_ordinal;

      -- PrairieTest: the group's active submission (or a member's straggler individual one) is
      -- bound to an exam attempt. Checked under the counter row lock taken just above.
      SELECT EXISTS (
        SELECT 1 FROM public.submissions s
        WHERE s.assignment_id = NEW.assignment_id
          AND s.is_active
          AND s.frozen_at IS NOT NULL
          AND (
            s.assignment_group_id = NEW.assignment_group_id
            OR (s.assignment_group_id IS NULL AND s.profile_id IN (
              SELECT agm.profile_id FROM public.assignment_groups_members agm
              WHERE agm.assignment_id = NEW.assignment_id
                AND agm.assignment_group_id = NEW.assignment_group_id
            ))
          )
      ) INTO v_scope_frozen;

      IF NOT NEW.is_not_graded
         AND NOT v_scope_frozen
         AND current_setting('pawtograder.insert_inactive_submission', true) IS DISTINCT FROM 'on' THEN
        NEW.is_active = true;
        -- `AND is_active` added 20260828: without it this rewrote every prior
        -- submission for the group, already-inactive ones included.
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = NEW.assignment_id
          AND assignment_group_id = NEW.assignment_group_id
          AND is_active;

        FOR r IN (
          WITH demoted AS (
            UPDATE public.submissions s
            SET is_active = false
            FROM public.assignment_groups_members agm
            WHERE agm.assignment_id = NEW.assignment_id
              AND agm.assignment_group_id = NEW.assignment_group_id
              AND s.assignment_id = NEW.assignment_id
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
           AND gc.dependencies->'assignments' @> to_jsonb(ARRAY[NEW.assignment_id]::bigint[])
        ) LOOP
          PERFORM public.enqueue_gradebook_row_recalculation(
            r.class_id, r.gradebook_id, r.student_id, r.is_private, 'group_submission_demote_individual', NULL
          );
        END LOOP;
      ELSIF v_scope_frozen
            OR current_setting('pawtograder.insert_inactive_submission', true) = 'on' THEN
        NEW.is_active = false;
      END IF;
    ELSE
      IF NEW.profile_id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.assignment_groups_members
          WHERE assignment_id = NEW.assignment_id
            AND profile_id = NEW.profile_id
        ) INTO v_in_group;
        IF v_in_group THEN
          RAISE EXCEPTION
            'Cannot create individual submission for profile % on assignment %: student is in an assignment group; submissions must go through the group repository.',
            NEW.profile_id, NEW.assignment_id
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;

      INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
      VALUES
        (NEW.assignment_id::bigint, 0::bigint, NEW.profile_id::uuid, 2, now())
      ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO UPDATE SET
        next_ordinal = public.submission_ordinal_counters.next_ordinal + 1,
        updated_at = now()
      RETURNING (public.submission_ordinal_counters.next_ordinal - 1) INTO assigned_ordinal;

      NEW.ordinal = assigned_ordinal;

      -- PrairieTest: the student's active submission is bound to an exam attempt.
      SELECT EXISTS (
        SELECT 1 FROM public.submissions s
        WHERE s.assignment_id = NEW.assignment_id
          AND s.profile_id = NEW.profile_id
          AND s.assignment_group_id IS NULL
          AND s.is_active
          AND s.frozen_at IS NOT NULL
      ) INTO v_scope_frozen;

      IF NOT NEW.is_not_graded
         AND NOT v_scope_frozen
         AND current_setting('pawtograder.insert_inactive_submission', true) IS DISTINCT FROM 'on' THEN
        NEW.is_active = true;
        -- `AND is_active` added 20260828: this is the hot one. Without it every
        -- insert rewrote the student's entire submission history for the
        -- assignment (1,483 rows for a single insert at the worst measured).
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = NEW.assignment_id
          AND profile_id = NEW.profile_id
          AND is_active;
      ELSIF v_scope_frozen
            OR current_setting('pawtograder.insert_inactive_submission', true) = 'on' THEN
        NEW.is_active = false;
      END IF;
    END IF;

    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'Unexpected TG_OP: "%". Should not occur!', TG_OP;
  END CASE;
END;
$$;

COMMENT ON FUNCTION public.submissions_insert_hook_optimized() IS
  'Assigns ordinals, manages is_active, rejects individual INSERT when the student is in a group, demotes straggler individual rows on new group submission and enqueues gradebook row recalc for demoted students. Deactivation UPDATEs are predicated on is_active so an insert does not rewrite already-inactive history (20260828). When transaction-local GUC pawtograder.insert_inactive_submission is ''on'', or the scope''s active submission is frozen for a PrairieTest exam (20261216), leaves NEW.is_active = false and demotes nothing.';
REVOKE ALL ON FUNCTION public.submissions_insert_hook_optimized() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submissions_insert_hook_optimized() TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Promotion and activation paths
-- ---------------------------------------------------------------------------------------------

-- Body from 20261213120400 with the frozen-scope check after the already_active test.
CREATE OR REPLACE FUNCTION public.submission_promote_to_active(p_submission_id bigint, p_expected_active_submission_id bigint DEFAULT NULL::bigint)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    target public.submissions%ROWTYPE;
    v_submitter text;
    counter_group_id bigint;
    counter_profile_id uuid;
BEGIN
    -- Unlocked read for the submitter key only; those columns do not change. The row is locked
    -- and re-read after the submitter locks, in the same order promote_push_direct_submission and
    -- submissions_insert_hook_optimized take them.
    SELECT * INTO target FROM public.submissions WHERE id = p_submission_id;
    IF NOT FOUND THEN
        RETURN 'not_promotable';
    END IF;

    -- Same advisory lock key as promote_push_direct_submission (20261124120000), acquired first
    -- so force-push promotion and rejection restoration serialize without deadlocking.
    v_submitter := coalesce('g' || target.assignment_group_id::text, 'p' || target.profile_id::text);
    PERFORM pg_advisory_xact_lock(
        hashtextextended('promote_push_direct_submission:' || target.assignment_id::text || ':' || v_submitter, 0)
    );

    -- Same key as submissions_insert_hook_optimized.
    IF target.assignment_group_id IS NOT NULL THEN
        counter_group_id := target.assignment_group_id;
        counter_profile_id := '00000000-0000-0000-0000-000000000000'::uuid;
    ELSE
        counter_group_id := 0;
        counter_profile_id := target.profile_id;
    END IF;
    INSERT INTO public.submission_ordinal_counters
        (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
    VALUES (target.assignment_id, counter_group_id, counter_profile_id, 1, now())
    ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
    PERFORM 1
    FROM public.submission_ordinal_counters
    WHERE assignment_id = target.assignment_id
      AND assignment_group_id = counter_group_id
      AND profile_id = counter_profile_id
    FOR UPDATE;

    SELECT * INTO target
    FROM public.submissions
    WHERE id = p_submission_id
    FOR UPDATE;

    -- ingestion_pending = true is the push-direct incomplete marker (ingestion still in progress,
    -- or cleanup started and did not finish; see 20261124120000_push_direct_submission_integrity.sql).
    -- grading_review_id IS NULL is NOT checked: an assignment without a grading rubric has complete
    -- submissions with NULL grading_review_id, and pre-existing incomplete rows were backfilled to
    -- ingestion_pending = true.
    IF NOT FOUND OR target.is_not_graded OR target.ingestion_pending THEN
        RETURN 'not_promotable';
    END IF;

    IF target.is_active THEN
        RETURN 'already_active';
    END IF;

    -- A frozen active submission is bound to a PrairieTest exam attempt. Report it like any other
    -- active submission the caller did not expect, so recovery leaves it alone; staff unfreeze it
    -- (unfreeze_submission) before anything else can be promoted.
    IF EXISTS (
        SELECT 1
        FROM public.submissions s
        WHERE s.assignment_id = target.assignment_id
          AND s.is_active
          AND s.frozen_at IS NOT NULL
          AND s.id <> target.id
          AND (
              (target.assignment_group_id IS NOT NULL AND s.assignment_group_id = target.assignment_group_id)
              OR (target.assignment_group_id IS NULL AND s.assignment_group_id IS NULL
                  AND s.profile_id = target.profile_id)
          )
    ) THEN
        RETURN 'superseded';
    END IF;

    IF p_expected_active_submission_id IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.submissions s
            WHERE s.assignment_id = target.assignment_id
              AND s.is_active
              AND s.id <> target.id
              AND s.id <> p_expected_active_submission_id
              AND (
                  (target.assignment_group_id IS NOT NULL AND s.assignment_group_id = target.assignment_group_id)
                  OR (target.assignment_group_id IS NULL AND s.assignment_group_id IS NULL
                      AND s.profile_id = target.profile_id)
              )
        ) THEN
            RETURN 'superseded';
        END IF;

        -- Conditional mode: demote ONLY p_expected_active_submission_id (never any other active
        -- row), and catch unique_violation (23505) from the one-active unique indexes in case a
        -- lockless writer (e.g. submission_set_active) activated another submission concurrently.
        BEGIN
            IF p_expected_active_submission_id <> target.id THEN
                IF target.assignment_group_id IS NOT NULL THEN
                    UPDATE public.submissions
                    SET is_active = false
                    WHERE id = p_expected_active_submission_id
                      AND assignment_id = target.assignment_id
                      AND assignment_group_id = target.assignment_group_id
                      AND is_active = true;
                ELSE
                    UPDATE public.submissions
                    SET is_active = false
                    WHERE id = p_expected_active_submission_id
                      AND assignment_id = target.assignment_id
                      AND profile_id = target.profile_id
                      AND assignment_group_id IS NULL
                      AND is_active = true;
                END IF;
            END IF;

            UPDATE public.submissions
            SET is_active = true
            WHERE id = target.id;
        EXCEPTION
            WHEN unique_violation THEN
                RETURN 'superseded';
        END;

        RETURN 'promoted';
    END IF;

    IF target.assignment_group_id IS NOT NULL THEN
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = target.assignment_id
          AND assignment_group_id = target.assignment_group_id
          AND is_active = true
          AND id != target.id;
    ELSE
        UPDATE public.submissions
        SET is_active = false
        WHERE assignment_id = target.assignment_id
          AND profile_id = target.profile_id
          AND assignment_group_id IS NULL
          AND is_active = true
          AND id != target.id;
    END IF;

    UPDATE public.submissions
    SET is_active = true
    WHERE id = target.id;

    RETURN 'promoted';
END;
$function$;
REVOKE ALL ON FUNCTION public.submission_promote_to_active(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submission_promote_to_active(bigint, bigint) TO service_role;

-- Body from 20261124120000 with the frozen-scope check before the demote.
CREATE OR REPLACE FUNCTION public.promote_push_direct_submission(p_submission_id bigint, p_newer_than_submission_id bigint, p_expected_promotion_version bigint)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_sub public.submissions%ROWTYPE;
  v_submitter text;
  v_version bigint;
BEGIN
  -- Lock order: the submitter's advisory lock first, then the target row. Taking the row lock first
  -- could deadlock: a concurrent reactivation can make the target active, so another promotion holding
  -- the advisory lock would then wait on this row in its demote step while this call waited on the
  -- advisory lock. So read the submitter scope without a lock, take the advisory lock, and only then
  -- lock and re-read the row. A submission's assignment and submitter never change, so the scope read
  -- unlocked is the one the locked row has.
  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  v_submitter := coalesce('g' || v_sub.assignment_group_id::text, 'p' || v_sub.profile_id::text);

  -- Serialize promotions for one submitter, so two deliveries cannot interleave their demote and
  -- activate steps, or both pass the version check before either bumps it.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('promote_push_direct_submission:' || v_sub.assignment_id::text || ':' || v_submitter, 0)
  );

  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  SELECT v.version INTO v_version
    FROM public.push_direct_promotion_versions v
   WHERE v.assignment_id = v_sub.assignment_id AND v.submitter = v_submitter;
  IF coalesce(v_version, 0) <> coalesce(p_expected_promotion_version, 0) THEN
    RETURN 'superseded';
  END IF;

  -- Scoped exactly like submissions_one_active_individual_per_student /
  -- submissions_one_active_group_per_group: the group for a group submission, the individual otherwise.
  IF EXISTS (
    SELECT 1 FROM public.submissions s
    WHERE s.assignment_id = v_sub.assignment_id
      AND s.id > p_newer_than_submission_id
      AND s.id <> v_sub.id
      AND (
        (v_sub.assignment_group_id IS NOT NULL AND s.assignment_group_id = v_sub.assignment_group_id)
        OR (v_sub.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = v_sub.profile_id)
      )
  ) THEN
    RETURN 'superseded';
  END IF;

  -- A frozen active submission is bound to a PrairieTest exam attempt; leave it active.
  IF EXISTS (
    SELECT 1 FROM public.submissions s
    WHERE s.assignment_id = v_sub.assignment_id
      AND s.is_active
      AND s.frozen_at IS NOT NULL
      AND s.id <> v_sub.id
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
$function$;
REVOKE ALL ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_push_direct_submission(bigint, bigint, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.submission_set_active(_submission_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
    submission_record RECORD;
    is_staff boolean;
    final_due_date timestamp with time zone;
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

    if NOT is_staff THEN
        -- Only staff can set active submissions after the effective due date
        final_due_date := public.calculate_final_due_date(submission_record.assignment_id, submission_record.profile_id, submission_record.assignment_group_id);
        IF NOW() > final_due_date THEN
            RETURN FALSE;
        END IF;
    END IF;
    
    -- A frozen active submission is bound to a PrairieTest exam attempt.
    IF EXISTS (
        SELECT 1 FROM public.submissions s
        WHERE s.assignment_id = submission_record.assignment_id
        AND s.is_active
        AND s.frozen_at IS NOT NULL
        AND s.id <> _submission_id
        AND (
            (submission_record.assignment_group_id IS NOT NULL AND s.assignment_group_id = submission_record.assignment_group_id)
            OR (submission_record.assignment_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = submission_record.profile_id)
        )
    ) THEN
        RAISE EXCEPTION 'The active submission is frozen for a PrairieTest exam; unfreeze it before activating another submission'
            USING ERRCODE = '55000', HINT = 'submission_frozen';
    END IF;

    -- Prevent NOT-GRADED submissions from becoming active
    IF submission_record.is_not_graded THEN
        RETURN FALSE;
    END IF;

    -- Set all other submissions for this assignment/student to inactive
    -- Handle individual vs group submissions separately to avoid cross-contamination
    IF submission_record.assignment_group_id IS NOT NULL THEN
        -- Group submission: deactivate other submissions for the same group
        UPDATE submissions 
        SET is_active = false 
        WHERE assignment_id = submission_record.assignment_id 
        AND assignment_group_id = submission_record.assignment_group_id
        AND id != _submission_id;
    ELSE
        -- Individual submission: deactivate other submissions for the same student
        UPDATE submissions 
        SET is_active = false 
        WHERE assignment_id = submission_record.assignment_id 
        AND profile_id = submission_record.profile_id
        AND assignment_group_id IS NULL  -- Ensure we only match individual submissions
        AND id != _submission_id;
    END IF;
    
    -- Set this submission as active
    UPDATE submissions 
    SET is_active = true 
    WHERE id = _submission_id;
    
    RETURN TRUE;
END;
$function$;
REVOKE ALL ON FUNCTION public.submission_set_active(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submission_set_active(bigint) TO authenticated, service_role;

-- Body from 20261204120000 with the Use Case 2 and frozen-scope refusals.
CREATE OR REPLACE FUNCTION public.create_no_repo_submission(p_assignment_id bigint, p_files jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_class_id bigint;
  v_repo_mode public.assignment_repo_mode;
  v_assignment_type public.assignment_type;
  v_release timestamptz;
  v_profile_id uuid;
  v_assignment_group_id bigint;
  v_submission_id bigint;
begin
  if v_user_id is null then
    raise exception 'Must be authenticated' using errcode = '42501';
  end if;

  select a.class_id, a.repo_mode, a.assignment_type, a.release_date
    into v_class_id, v_repo_mode, v_assignment_type, v_release
    from public.assignments a
   where a.id = p_assignment_id;

  if v_class_id is null then
    raise exception 'Assignment % not found', p_assignment_id;
  end if;
  if v_repo_mode <> 'none' then
    -- 'no_submission' deliberately falls through to this branch: students
    -- cannot upload anything for that mode, instructors call
    -- create_manual_submission instead.
    raise exception 'Assignment % does not accept student uploads (repo_mode=%)', p_assignment_id, v_repo_mode;
  end if;
  -- #1459: exams, quizzes and surveys are repo_mode 'none' too, but their submission comes from
  -- somewhere else (the staff-created scan, quiz_submit, survey completion). An upload here would
  -- become the active submission and push the graded one aside.
  if v_assignment_type <> 'code' then
    raise exception 'Assignment % is a % and does not accept student uploads', p_assignment_id, v_assignment_type
      using errcode = '42501';
  end if;

  -- PrairieTest Use Case 2: the instructor provisions each student's exam; students cannot upload.
  if exists (
    select 1 from public.assignment_prairietest_exams ape
    where ape.assignment_id = p_assignment_id and ape.enabled and ape.disallow_student_uploads
  ) then
    raise exception 'Assignment % is an instructor-provisioned exam and does not accept student uploads', p_assignment_id
      using errcode = '42501';
  end if;

  -- Must be an active student in this class.
  if not exists (
    select 1 from public.user_roles ur
    where ur.user_id = v_user_id
      and ur.class_id = v_class_id
      and ur.role = 'student'
      and ur.disabled = false
  ) then
    raise exception 'User is not an active student in class %', v_class_id;
  end if;

  if v_release is null or v_release > now() then
    raise exception 'Assignment % is not yet released', p_assignment_id;
  end if;

  -- Resolve profile / group. Mode-4 doesn't have any group-config restrictions:
  -- if the student is in a group for this assignment we use it, otherwise we
  -- attach the submission to their private profile.
  select ur.private_profile_id into v_profile_id
    from public.user_roles ur
   where ur.user_id = v_user_id and ur.class_id = v_class_id and ur.role = 'student' and ur.disabled = false
   limit 1;

  select agm.assignment_group_id into v_assignment_group_id
    from public.assignment_groups_members agm
    join public.assignment_groups ag on ag.id = agm.assignment_group_id
   where ag.assignment_id = p_assignment_id and agm.profile_id = v_profile_id
   limit 1;

  -- PrairieTest Use Case 1: the active submission is frozen while bound to an exam attempt.
  if exists (
    select 1 from public.submissions s
    where s.assignment_id = p_assignment_id
      and s.is_active
      and s.frozen_at is not null
      and (
        (v_assignment_group_id is not null and s.assignment_group_id = v_assignment_group_id)
        or (s.assignment_group_id is null and s.profile_id = v_profile_id)
      )
  ) then
    raise exception 'Your submission for assignment % is frozen for a PrairieTest exam', p_assignment_id
      using errcode = '55000', hint = 'submission_frozen';
  end if;

  -- Files are registered in a second phase (attach_no_repo_submission_files)
  -- once the submission id exists, so their storage keys can be scoped to the
  -- submission and satisfy the submission-files read RLS. Reject inline files
  -- here so a caller can't persist keys that would never be readable.
  if p_files is not null and jsonb_array_length(p_files) > 0 then
    raise exception 'Pass files to attach_no_repo_submission_files after creating the submission, not to create_no_repo_submission'
      using errcode = '22023';
  end if;

  -- Create the empty active 'upload' submission (deactivating any prior active
  -- one for this scope) via the shared internal helper, so the staff
  -- "create on behalf of a student" RPC produces identical rows.
  v_submission_id := public.create_no_repo_submission_internal(p_assignment_id, v_profile_id, v_assignment_group_id);

  return v_submission_id;
end;
$function$;
REVOKE ALL ON FUNCTION public.create_no_repo_submission(bigint, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_no_repo_submission(bigint, jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Database-level guard and unfreeze
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.submissions_guard_frozen_deactivation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.is_active AND NOT NEW.is_active AND OLD.frozen_at IS NOT NULL AND NEW.frozen_at IS NOT NULL THEN
    RAISE EXCEPTION 'Submission % is frozen for a PrairieTest exam; unfreeze it before deactivating it', OLD.id
      USING ERRCODE = '55000', HINT = 'submission_frozen';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.submissions_guard_frozen_deactivation() IS
  'Refuses to deactivate a submission while it is frozen for a PrairieTest exam attempt.';
REVOKE ALL ON FUNCTION public.submissions_guard_frozen_deactivation() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER submissions_guard_frozen_deactivation
BEFORE UPDATE OF is_active ON public.submissions
FOR EACH ROW
WHEN (OLD.is_active AND NOT NEW.is_active AND OLD.frozen_at IS NOT NULL)
EXECUTE FUNCTION public.submissions_guard_frozen_deactivation();

CREATE FUNCTION public.unfreeze_submission(p_submission_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub public.submissions%ROWTYPE;
BEGIN
  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Submission % not found', p_submission_id USING ERRCODE = 'P0002';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT public.authorize_prairietest_manager(v_sub.class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.submissions
  SET frozen_at = NULL, frozen_reason = NULL
  WHERE id = p_submission_id AND frozen_at IS NOT NULL;

  RETURN jsonb_build_object(
    'submission_id', p_submission_id,
    'was_frozen', v_sub.frozen_at IS NOT NULL,
    'frozen_reason', v_sub.frozen_reason
  );
END;
$$;
COMMENT ON FUNCTION public.unfreeze_submission(bigint) IS
  'manage_prairietest_exams: clear a submission''s PrairieTest freeze so a newer submission can become active. The exam attempt stays bound to this submission.';
REVOKE ALL ON FUNCTION public.unfreeze_submission(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unfreeze_submission(bigint) TO authenticated, service_role;

-- =============================================================================================
-- SECTION 6: 20261216120500_prairietest_lifecycle.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 6 of 8: exam binding RPCs, webhook application, the attempt
-- lifecycle, reconciliation, per-class expiry and atomic exam provisioning.
--
-- Webhook (Codex H4). apply_prairietest_webhook_event applies one verified delivery atomically:
-- the delivery log row, the external state (allow_access / deny_access) and the student's attempt
-- change in one transaction. Ordering follows PrairieTest's contract: an event replaces the stored
-- state for its key only if it is newer, by `created`, then by event id as a deterministic
-- tie-break. A redelivery of an event id already logged is a duplicate, except one whose processing
-- failed (status 'error'), which is processed again so PrairieTest's retry can succeed.
--
-- Attempt lifecycle (Codex H3, B3). sync_prairietest_exam_attempt is the only writer of an
-- attempt's binding. Under a per-(assignment, student) advisory lock, and the submitter's ordinal
-- counter row lock (the insert hook's lock), it recomputes the student's effective window from every
-- stored source (prairietest_effective_window: PrairieTest sessions and the manual override) and:
--   * binds the student's active (or group's active) submission, freezing it when the exam says
--     so; with no completed active submission (none, or a push still ingesting) the attempt waits
--     (waiting_for_submission);
--   * creates the student's own self-review (review_owner_profile_id) and its review assignment
--     (deadline_source 'prairietest', due at the effective end);
--   * moves the window of an active attempt. A window that has run out expires the attempt
--     (completed at the window's end), the same outcome as expire_prairietest_exam_attempts; only a
--     newer change that cuts short a window still open revokes it, as does removing the last window;
--   * reopens a submitted, expired or revoked attempt only for a strictly newer change whose window
--     ends in the future (annotations are kept: the review is reopened, not replaced).
-- Each change passes its own revision: a PrairieTest event's created time, or the override's
-- persisted updated_at. Reconciliation replays the newest stored revision, which is never newer than
-- what was applied, so a replay can bind, move or expire an attempt but never reopen or revoke it.
--
-- Expiry (Codex B3, H5, C1). expire_prairietest_exam_attempts runs every minute from pg_cron. It works
-- one class at a time, in id-ordered batches of at most 200 attempts, so every UPDATE touches a single
-- class (broadcast_submission_reviews_statement refuses multi-class statements). It takes every row
-- lock it needs with SKIP LOCKED, so it never waits on, or deadlocks with, a student completing at the
-- same moment; a skipped attempt is picked up on the next run. The attempt lock and the UPDATE both
-- re-check that the window has ended, so an extension committed after the batch was chosen wins.
-- Expiry records the review as it stands: completion_source 'expired', completed_by NULL, no rubric
-- completeness check.
--
-- Writers run with search_path = public, pg_temp (every name here is schema-qualified) because
-- existing triggers on submissions, submission_reviews and review_assignments resolve unqualified
-- table names through the caller's search_path (see record_rejected_push_submission, 20261213120400).
--
-- Provisioning (Codex B5). publish_provisioned_exam_submission publishes one student's generated
-- exam in one transaction: the new active submission, its files (inline text, or binary blobs the
-- CLI staged under classes/<class>/staging/exam-imports/), its staff answer keys, and the binding
-- of any waiting attempt. The previous active submission is demoted only at commit; any failure
-- rolls everything back.

-- ---------------------------------------------------------------------------------------------
-- 1. Exam binding RPCs
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.upsert_assignment_prairietest_exam(
  p_assignment_id bigint,
  p_exam_uuid uuid,
  p_release_rubric_id bigint,
  p_freeze_submission_on_exam_start boolean DEFAULT true,
  p_hide_submission_until_exam_access boolean DEFAULT false,
  p_disallow_student_uploads boolean DEFAULT false,
  p_enabled boolean DEFAULT true
)
RETURNS public.assignment_prairietest_exams
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_class_id bigint;
  v_row public.assignment_prairietest_exams%ROWTYPE;
BEGIN
  SELECT a.class_id INTO v_class_id FROM public.assignments a WHERE a.id = p_assignment_id;
  IF v_class_id IS NULL THEN
    RAISE EXCEPTION 'Assignment % not found', p_assignment_id USING ERRCODE = 'P0002';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT public.authorize_prairietest_manager(v_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;
  IF p_exam_uuid IS NULL OR p_release_rubric_id IS NULL THEN
    RAISE EXCEPTION 'An exam UUID and a release rubric are required' USING ERRCODE = '22023';
  END IF;

  BEGIN
    INSERT INTO public.assignment_prairietest_exams (
      assignment_id, class_id, exam_uuid, release_rubric_id, freeze_submission_on_exam_start,
      hide_submission_until_exam_access, disallow_student_uploads, enabled
    ) VALUES (
      p_assignment_id, v_class_id, p_exam_uuid, p_release_rubric_id,
      COALESCE(p_freeze_submission_on_exam_start, true),
      COALESCE(p_hide_submission_until_exam_access, false),
      COALESCE(p_disallow_student_uploads, false),
      COALESCE(p_enabled, true)
    )
    ON CONFLICT (assignment_id) DO UPDATE SET
      exam_uuid = EXCLUDED.exam_uuid,
      release_rubric_id = EXCLUDED.release_rubric_id,
      freeze_submission_on_exam_start = EXCLUDED.freeze_submission_on_exam_start,
      hide_submission_until_exam_access = EXCLUDED.hide_submission_until_exam_access,
      disallow_student_uploads = EXCLUDED.disallow_student_uploads,
      enabled = EXCLUDED.enabled
    RETURNING * INTO v_row;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'Another assignment in this course is already linked to PrairieTest exam %', p_exam_uuid
        USING ERRCODE = '23505', HINT = 'prairietest_exam_already_linked';
  END;

  RETURN v_row;
END;
$$;
COMMENT ON FUNCTION public.upsert_assignment_prairietest_exam(bigint, uuid, bigint, boolean, boolean, boolean, boolean) IS
  'manage_prairietest_exams: link an assignment to a PrairieTest exam, or change its link. Validated by assignment_prairietest_exams_validate.';
REVOKE ALL ON FUNCTION public.upsert_assignment_prairietest_exam(bigint, uuid, bigint, boolean, boolean, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_assignment_prairietest_exam(bigint, uuid, bigint, boolean, boolean, boolean, boolean) TO authenticated, service_role;

CREATE FUNCTION public.delete_assignment_prairietest_exam(p_assignment_id bigint, p_force boolean DEFAULT false)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_class_id bigint;
BEGIN
  SELECT ape.class_id INTO v_class_id FROM public.assignment_prairietest_exams ape WHERE ape.assignment_id = p_assignment_id;
  IF v_class_id IS NULL THEN
    RETURN false;
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT public.authorize_prairietest_manager(v_class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(p_force, false) AND EXISTS (
    SELECT 1 FROM public.prairietest_exam_attempts pea
    WHERE pea.assignment_id = p_assignment_id
  ) THEN
    RAISE EXCEPTION 'PrairieTest exam attempts already exist for this assignment; pass force to unlink it'
      USING ERRCODE = '55000', HINT = 'prairietest_exam_in_progress';
  END IF;

  -- Attempts, reviews and answer keys stay: they are graded work. Student-owned reviews remain
  -- readable only by their owner and staff.
  DELETE FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id;
  RETURN true;
END;
$$;
COMMENT ON FUNCTION public.delete_assignment_prairietest_exam(bigint, boolean) IS
  'manage_prairietest_exams: unlink an assignment from its PrairieTest exam. Refused while attempts are active or waiting unless forced. Attempts and reviews are kept.';
REVOKE ALL ON FUNCTION public.delete_assignment_prairietest_exam(bigint, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_assignment_prairietest_exam(bigint, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Attempt sync
-- ---------------------------------------------------------------------------------------------

-- Takes the submitter's submission_ordinal_counters row lock, the lock submissions_insert_hook_optimized
-- and submission_promote_to_active hold while they choose the active submission.
CREATE FUNCTION public.prairietest_lock_submitter_scope(p_assignment_id bigint, p_group_id bigint, p_profile_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_group bigint := COALESCE(p_group_id, 0);
  v_profile uuid := CASE WHEN p_group_id IS NOT NULL THEN '00000000-0000-0000-0000-000000000000'::uuid ELSE p_profile_id END;
BEGIN
  INSERT INTO public.submission_ordinal_counters (assignment_id, assignment_group_id, profile_id, next_ordinal, updated_at)
  VALUES (p_assignment_id, v_group, v_profile, 1, now())
  ON CONFLICT (assignment_id, assignment_group_id, profile_id) DO NOTHING;
  PERFORM 1 FROM public.submission_ordinal_counters
  WHERE assignment_id = p_assignment_id AND assignment_group_id = v_group AND profile_id = v_profile
  FOR UPDATE;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_lock_submitter_scope(bigint, bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_lock_submitter_scope(bigint, bigint, uuid) TO service_role;

CREATE FUNCTION public.sync_prairietest_exam_attempt(
  p_assignment_id bigint,
  p_profile_id uuid,
  p_revision timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ape public.assignment_prairietest_exams%ROWTYPE;
  v_self_rubric_id bigint;
  v_rubric_name text;
  v_attempt public.prairietest_exam_attempts%ROWTYPE;
  v_group_id bigint;
  v_submission public.submissions%ROWTYPE;
  v_review_id bigint;
  v_ra_id bigint;
  v_now timestamptz := now();
  v_start timestamptz;
  v_end timestamptz;
  v_is_newer boolean;
  v_state text;
  v_action text;
  v_completed_at timestamptz;
  v_frozen boolean := false;
BEGIN
  IF p_assignment_id IS NULL OR p_profile_id IS NULL OR p_revision IS NULL THEN
    RAISE EXCEPTION 'sync_prairietest_exam_attempt: all arguments are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_ape FROM public.assignment_prairietest_exams
  WHERE assignment_id = p_assignment_id AND enabled;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'unmatched_exam', 'assignment_id', p_assignment_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.private_profile_id = p_profile_id AND ur.class_id = v_ape.class_id
      AND ur.role = 'student' AND NOT ur.disabled
  ) THEN
    RETURN jsonb_build_object('status', 'unmatched_user', 'assignment_id', p_assignment_id);
  END IF;

  SELECT a.self_review_rubric_id INTO v_self_rubric_id FROM public.assignments a WHERE a.id = p_assignment_id;
  IF v_self_rubric_id IS NULL THEN
    RAISE EXCEPTION 'Assignment % has no self-review rubric', p_assignment_id USING ERRCODE = '55000';
  END IF;
  SELECT r.name INTO v_rubric_name FROM public.rubrics r WHERE r.id = v_self_rubric_id;

  -- Global lock order (Codex H4): always lock submitter scope (submission_ordinal_counters) BEFORE
  -- the per-student attempt advisory/row lock, matching submissions_insert_hook_optimized so
  -- concurrent submission arrival and PrairieTest webhook/override sync can never deadlock.
  SELECT agm.assignment_group_id INTO v_group_id
  FROM public.assignment_groups_members agm
  WHERE agm.assignment_id = p_assignment_id AND agm.profile_id = p_profile_id
  LIMIT 1;
  PERFORM public.prairietest_lock_submitter_scope(p_assignment_id, v_group_id, p_profile_id);

  PERFORM pg_advisory_xact_lock(hashtextextended('prairietest_attempt:' || p_assignment_id || ':' || p_profile_id, 0));

  SELECT * INTO v_attempt FROM public.prairietest_exam_attempts
  WHERE assignment_id = p_assignment_id AND student_profile_id = p_profile_id
  FOR UPDATE;

  -- The window is recomputed from the stored sources under the lock, never taken from the caller, so
  -- concurrent or out-of-order callers all converge on the same answer. The revision only decides
  -- whether this change is newer than the last one applied: only a newer change reopens a closed
  -- attempt, or turns an elapsed window into a revocation.
  SELECT w.effective_start, w.effective_end INTO v_start, v_end
  FROM public.prairietest_effective_window(p_assignment_id, p_profile_id) w;
  v_is_newer := v_attempt.id IS NULL
    OR p_revision > COALESCE(v_attempt.last_applied_event_created_at, '-infinity'::timestamptz);

  IF v_end IS NULL THEN
    -- No window applies any more (the only one was a manual window, now cleared or deleted).
    IF v_attempt.id IS NULL THEN
      RETURN jsonb_build_object('status', 'no_window', 'assignment_id', p_assignment_id);
    ELSIF v_attempt.state = 'waiting_for_submission' THEN
      -- Nothing was bound or annotated yet.
      DELETE FROM public.prairietest_exam_attempts WHERE id = v_attempt.id;
      RETURN jsonb_build_object('status', 'no_window', 'action', 'withdrawn', 'assignment_id', p_assignment_id);
    ELSIF v_attempt.state = 'active' THEN
      UPDATE public.review_assignments
      SET completed_at = v_now, completed_by = NULL, completion_source = 'revoked'
      WHERE id = v_attempt.review_assignment_id AND completed_at IS NULL;
      UPDATE public.submission_reviews
      SET completed_at = v_now, completed_by = NULL
      WHERE id = v_attempt.submission_review_id AND completed_at IS NULL;
      UPDATE public.prairietest_exam_attempts
      SET state = 'revoked',
          effective_end = LEAST(effective_end, v_now),
          completed_at = v_now,
          completion_source = 'revoked',
          last_applied_event_created_at = GREATEST(COALESCE(last_applied_event_created_at, p_revision), p_revision)
      WHERE id = v_attempt.id
      RETURNING * INTO v_attempt;
      v_action := 'revoked';
    ELSE
      v_action := 'unchanged';
    END IF;
    RETURN jsonb_build_object(
      'status', 'applied',
      'action', v_action,
      'attempt_id', v_attempt.id,
      'attempt_state', v_attempt.state,
      'assignment_id', p_assignment_id,
      'submission_id', v_attempt.submission_id,
      'submission_review_id', v_attempt.submission_review_id,
      'review_assignment_id', v_attempt.review_assignment_id,
      'froze_submission', false
    );
  END IF;

  IF v_attempt.submission_id IS NOT NULL THEN
    -- Bound for good: later events never move the attempt to another submission.
    SELECT * INTO v_submission FROM public.submissions WHERE id = v_attempt.submission_id FOR UPDATE;
  ELSE
    -- Submitter scope lock is already held from the start of sync_prairietest_exam_attempt (Codex H4).
    -- A push-direct submission still being ingested (ingestion_pending) is not bindable: its files and
    -- verdict are not written yet, and a rejection must still be able to retire it. The attempt keeps
    -- waiting; prairietest_bind_waiting_attempts_on_submission binds it once ingestion completes.
    SELECT * INTO v_submission
    FROM public.submissions s
    WHERE s.assignment_id = p_assignment_id
      AND s.is_active
      AND NOT s.ingestion_pending
      AND (
        (v_group_id IS NOT NULL AND s.assignment_group_id = v_group_id)
        OR (v_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = p_profile_id)
      )
    ORDER BY s.id DESC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_submission.id IS NULL THEN
    IF v_attempt.id IS NULL THEN
      INSERT INTO public.prairietest_exam_attempts (
        class_id, assignment_id, exam_uuid, student_profile_id, state, effective_start, effective_end, last_applied_event_created_at
      ) VALUES (
        v_ape.class_id, p_assignment_id, v_ape.exam_uuid, p_profile_id, 'waiting_for_submission', v_start, v_end, p_revision
      )
      RETURNING * INTO v_attempt;
    ELSE
      UPDATE public.prairietest_exam_attempts
      SET exam_uuid = COALESCE(exam_uuid, v_ape.exam_uuid),
          effective_start = v_start,
          effective_end = v_end,
          last_applied_event_created_at = GREATEST(COALESCE(last_applied_event_created_at, p_revision), p_revision)
      WHERE id = v_attempt.id
      RETURNING * INTO v_attempt;
    END IF;
    RETURN jsonb_build_object(
      'status', 'missing_submission',
      'attempt_id', v_attempt.id,
      'attempt_state', v_attempt.state,
      'assignment_id', p_assignment_id
    );
  END IF;

  -- A submission made before the exam was linked got the usual shared self-review placeholder from
  -- submissions_after_insert_hook. Drop it while it is unused, so the submission carries only
  -- per-student exam reviews; anything that still references it keeps it.
  BEGIN
    DELETE FROM public.submission_reviews sr
    WHERE sr.submission_id = v_submission.id
      AND sr.rubric_id = v_self_rubric_id
      AND sr.review_owner_profile_id IS NULL
      AND sr.completed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.review_assignments ra WHERE ra.submission_review_id = sr.id)
      AND NOT EXISTS (SELECT 1 FROM public.submission_comments c WHERE c.submission_review_id = sr.id)
      AND NOT EXISTS (SELECT 1 FROM public.submission_file_comments c WHERE c.submission_review_id = sr.id)
      AND NOT EXISTS (SELECT 1 FROM public.submission_artifact_comments c WHERE c.submission_review_id = sr.id);
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  -- The student's own self-review of the bound submission, and its review assignment.
  v_review_id := v_attempt.submission_review_id;
  IF v_review_id IS NULL THEN
    INSERT INTO public.submission_reviews (
      total_score, tweak, class_id, submission_id, name, rubric_id, total_autograde_score, released, review_owner_profile_id
    ) VALUES (
      0, 0, v_ape.class_id, v_submission.id, COALESCE(v_rubric_name, 'Self-Review'), v_self_rubric_id, 0, false, p_profile_id
    )
    ON CONFLICT (submission_id, rubric_id, review_owner_profile_id) WHERE review_owner_profile_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_review_id;
    IF v_review_id IS NULL THEN
      SELECT sr.id INTO v_review_id FROM public.submission_reviews sr
      WHERE sr.submission_id = v_submission.id AND sr.rubric_id = v_self_rubric_id
        AND sr.review_owner_profile_id = p_profile_id;
    END IF;
  END IF;

  v_ra_id := v_attempt.review_assignment_id;
  IF v_ra_id IS NULL THEN
    SELECT ra.id INTO v_ra_id FROM public.review_assignments ra
    WHERE ra.submission_review_id = v_review_id AND ra.assignee_profile_id = p_profile_id;
  END IF;
  IF v_ra_id IS NULL THEN
    INSERT INTO public.review_assignments (
      due_date, assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id,
      deadline_source, hard_deadline
    ) VALUES (
      v_end, p_profile_id, v_submission.id, v_review_id, p_assignment_id, v_self_rubric_id, v_ape.class_id,
      'prairietest', true
    )
    RETURNING id INTO v_ra_id;
  END IF;

  -- State transitions. An open (or new) attempt follows the window. When the window is already over,
  -- the attempt is revoked only if this is a newer change that cut short a window still open in the
  -- attempt's stored copy; otherwise the window simply ran out, which is expiry whoever notices it
  -- first (this function or expire_prairietest_exam_attempts), completed at the window's end.
  IF v_attempt.id IS NULL OR v_attempt.state IN ('waiting_for_submission', 'active') THEN
    IF v_end > v_now THEN
      v_state := 'active';
      v_action := CASE WHEN v_attempt.id IS NULL OR v_attempt.state = 'waiting_for_submission' THEN 'started' ELSE 'window_updated' END;
    ELSIF v_is_newer AND v_attempt.id IS NOT NULL AND v_attempt.effective_end > v_now THEN
      v_state := 'revoked';
      v_action := 'revoked';
      v_completed_at := v_now;
    ELSE
      v_state := 'expired';
      v_action := 'expired';
      v_completed_at := v_end;
    END IF;
  ELSIF v_is_newer AND v_end > v_now THEN
    v_state := 'active';
    v_action := 'reopened';
  ELSE
    v_state := v_attempt.state;
    v_action := 'unchanged';
  END IF;

  -- Freeze the bound submission while the attempt is (or becomes) active.
  IF v_state = 'active' AND v_ape.freeze_submission_on_exam_start
     AND v_submission.is_active AND v_submission.frozen_at IS NULL THEN
    UPDATE public.submissions
    SET frozen_at = v_now,
        frozen_reason = format('prairietest:assignment:%s', p_assignment_id)
    WHERE id = v_submission.id;
    v_frozen := true;
  END IF;

  IF v_action IN ('started', 'window_updated') THEN
    UPDATE public.review_assignments
    SET due_date = v_end
    WHERE id = v_ra_id AND due_date IS DISTINCT FROM v_end;
  ELSIF v_action = 'reopened' THEN
    UPDATE public.review_assignments
    SET completed_at = NULL, completed_by = NULL, completion_source = NULL, due_date = v_end
    WHERE id = v_ra_id;
    UPDATE public.submission_reviews
    SET completed_at = NULL, completed_by = NULL
    WHERE id = v_review_id AND completed_at IS NOT NULL;
  ELSIF v_action IN ('revoked', 'expired') THEN
    UPDATE public.review_assignments
    SET due_date = v_end
    WHERE id = v_ra_id AND due_date IS DISTINCT FROM v_end;
    UPDATE public.review_assignments
    SET completed_at = v_completed_at, completed_by = NULL, completion_source = v_action
    WHERE id = v_ra_id AND completed_at IS NULL;
    UPDATE public.submission_reviews
    SET completed_at = v_completed_at, completed_by = NULL
    WHERE id = v_review_id AND completed_at IS NULL;
  END IF;

  IF v_attempt.id IS NULL THEN
    INSERT INTO public.prairietest_exam_attempts (
      class_id, assignment_id, exam_uuid, student_profile_id, submission_id, submission_review_id, review_assignment_id,
      state, effective_start, effective_end, last_applied_event_created_at, completed_at, completion_source
    ) VALUES (
      v_ape.class_id, p_assignment_id, v_ape.exam_uuid, p_profile_id, v_submission.id, v_review_id, v_ra_id,
      v_state, v_start, v_end, p_revision,
      v_completed_at,
      CASE WHEN v_action IN ('revoked', 'expired') THEN v_action END
    )
    RETURNING * INTO v_attempt;
  ELSE
    UPDATE public.prairietest_exam_attempts
    SET exam_uuid = COALESCE(exam_uuid, v_ape.exam_uuid),
        submission_id = v_submission.id,
        submission_review_id = v_review_id,
        review_assignment_id = v_ra_id,
        state = v_state,
        effective_start = CASE WHEN v_action = 'unchanged' THEN effective_start ELSE v_start END,
        effective_end = CASE WHEN v_action = 'unchanged' THEN effective_end ELSE v_end END,
        last_applied_event_created_at = GREATEST(COALESCE(last_applied_event_created_at, p_revision), p_revision),
        reopen_count = reopen_count + CASE WHEN v_action = 'reopened' THEN 1 ELSE 0 END,
        completed_at = CASE
          WHEN v_action IN ('reopened', 'started', 'window_updated') THEN NULL
          WHEN v_action IN ('revoked', 'expired') THEN v_completed_at
          ELSE completed_at END,
        completion_source = CASE
          WHEN v_action IN ('reopened', 'started', 'window_updated') THEN NULL
          WHEN v_action IN ('revoked', 'expired') THEN v_action
          ELSE completion_source END
    WHERE id = v_attempt.id
    RETURNING * INTO v_attempt;
  END IF;

  RETURN jsonb_build_object(
    'status', 'applied',
    'action', v_action,
    'attempt_id', v_attempt.id,
    'attempt_state', v_attempt.state,
    'assignment_id', p_assignment_id,
    'submission_id', v_submission.id,
    'submission_review_id', v_review_id,
    'review_assignment_id', v_ra_id,
    'froze_submission', v_frozen
  );
END;
$$;
COMMENT ON FUNCTION public.sync_prairietest_exam_attempt(bigint, uuid, timestamptz) IS
  'Service role / internal: bring one student''s durable attempt in line with their effective window (prairietest_effective_window): bind and freeze the submission, create their own review and review assignment, move, expire, revoke or reopen the window. p_revision is the triggering change''s time. Returns {status: applied|missing_submission|no_window|unmatched_exam|unmatched_user, ...}.';
REVOKE ALL ON FUNCTION public.sync_prairietest_exam_attempt(bigint, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_prairietest_exam_attempt(bigint, uuid, timestamptz) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. Webhook application
-- ---------------------------------------------------------------------------------------------

-- Resolve a PrairieTest user to an enrolled, active student: the user_uid as email first, then the
-- UIN as email, then the UIN as the SIS user id. Falls back to any account with that email (with no
-- profile), so the deny-list exception can still recognise the person.
CREATE FUNCTION public.prairietest_resolve_student(p_class_id bigint, p_user_uid text, p_user_uin text)
RETURNS TABLE (user_id uuid, profile_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT m.user_id, m.profile_id
  FROM (
    SELECT ur.user_id, ur.private_profile_id AS profile_id, 1 AS priority
    FROM public.user_roles ur
    JOIN public.users u ON u.user_id = ur.user_id
    WHERE ur.class_id = p_class_id AND ur.role = 'student' AND NOT ur.disabled
      AND lower(u.email) = p_user_uid
    UNION ALL
    SELECT ur.user_id, ur.private_profile_id, 2
    FROM public.user_roles ur
    JOIN public.users u ON u.user_id = ur.user_id
    WHERE p_user_uin IS NOT NULL
      AND ur.class_id = p_class_id AND ur.role = 'student' AND NOT ur.disabled
      AND lower(u.email) = lower(p_user_uin)
    UNION ALL
    SELECT ur.user_id, ur.private_profile_id, 3
    FROM public.user_roles ur
    JOIN public.users u ON u.user_id = ur.user_id
    WHERE p_user_uin ~ '^[0-9]{1,18}$'
      AND ur.class_id = p_class_id AND ur.role = 'student' AND NOT ur.disabled
      AND u.sis_user_id = p_user_uin::bigint
    UNION ALL
    SELECT u.user_id, NULL::uuid, 4
    FROM public.users u
    WHERE lower(u.email) = p_user_uid
  ) m
  ORDER BY m.priority
  LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.prairietest_resolve_student(bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_resolve_student(bigint, text, text) TO service_role;

-- PrairieTest CIDR strings, normalized to their network (a host address becomes a /32 or /128).
CREATE FUNCTION public.prairietest_parse_cidr_blocks(p_blocks jsonb)
RETURNS cidr[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT COALESCE(array_agg(network(btrim(e)::inet) ORDER BY ord), '{}'::cidr[])
  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_blocks) = 'array' THEN p_blocks ELSE '[]'::jsonb END)
       WITH ORDINALITY AS t(e, ord);
$$;
REVOKE ALL ON FUNCTION public.prairietest_parse_cidr_blocks(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_parse_cidr_blocks(jsonb) TO service_role;

CREATE FUNCTION public.prairietest_apply_deny_access(
  p_class_id bigint, p_event_id text, p_event_created_at timestamptz, p_data jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id bigint;
  v_deny_uuid uuid := (p_data->>'deny_uuid')::uuid;
  v_start timestamptz := (p_data->>'start')::timestamptz;
  v_end timestamptz := (p_data->>'end')::timestamptz;
  v_blocks cidr[] := public.prairietest_parse_cidr_blocks(p_data->'cidr_blocks');
BEGIN
  IF v_deny_uuid IS NULL OR v_start IS NULL OR v_end IS NULL THEN
    RAISE EXCEPTION 'deny_access requires deny_uuid, start and end' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.prairietest_deny_access AS d (
    class_id, deny_uuid, deny_start, deny_end, cidr_blocks, event_created_at, last_event_id
  ) VALUES (
    p_class_id, v_deny_uuid, v_start, v_end, v_blocks, p_event_created_at, p_event_id
  )
  ON CONFLICT (class_id, deny_uuid) DO UPDATE SET
    deny_start = EXCLUDED.deny_start,
    deny_end = EXCLUDED.deny_end,
    cidr_blocks = EXCLUDED.cidr_blocks,
    event_created_at = EXCLUDED.event_created_at,
    last_event_id = EXCLUDED.last_event_id,
    updated_at = now()
  WHERE (EXCLUDED.event_created_at, EXCLUDED.last_event_id) > (d.event_created_at, d.last_event_id)
  RETURNING d.id INTO v_id;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_id IS NULL THEN 'ignored_stale' ELSE 'applied' END,
    'deny_uuid', v_deny_uuid,
    'cidr_blocks', to_jsonb(v_blocks::text[])
  );
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_apply_deny_access(bigint, text, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_apply_deny_access(bigint, text, timestamptz, jsonb) TO service_role;

CREATE FUNCTION public.prairietest_apply_allow_access(
  p_class_id bigint, p_event_id text, p_event_created_at timestamptz, p_data jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid text := lower(btrim(p_data->>'user_uid'));
  v_uin text := NULLIF(btrim(p_data->>'user_uin'), '');
  v_exam uuid := (p_data->>'exam_uuid')::uuid;
  v_start timestamptz := (p_data->>'start')::timestamptz;
  v_end timestamptz := (p_data->>'end')::timestamptz;
  v_blocks cidr[] := public.prairietest_parse_cidr_blocks(p_data->'cidr_blocks');
  v_user_id uuid;
  v_profile_id uuid;
  v_row_id bigint;
  v_assignment_id bigint;
  v_sync jsonb;
  v_base jsonb;
BEGIN
  IF v_uid IS NULL OR v_uid = '' OR v_exam IS NULL OR v_start IS NULL OR v_end IS NULL THEN
    RAISE EXCEPTION 'allow_access requires user_uid, exam_uuid, start and end' USING ERRCODE = '22023';
  END IF;

  SELECT r.user_id, r.profile_id INTO v_user_id, v_profile_id
  FROM public.prairietest_resolve_student(p_class_id, v_uid, v_uin) r;

  SELECT ape.assignment_id INTO v_assignment_id
  FROM public.assignment_prairietest_exams ape
  WHERE ape.class_id = p_class_id AND ape.exam_uuid = v_exam AND ape.enabled;

  v_base := jsonb_build_object(
    'class_id', p_class_id,
    'exam_uuid', v_exam,
    'assignment_id', v_assignment_id,
    'user_uid', v_uid,
    'user_uin', v_uin,
    'cidr_blocks', to_jsonb(v_blocks::text[]),
    'access_start', v_start,
    'access_end', v_end
  );

  INSERT INTO public.prairietest_allow_access AS aa (
    class_id, exam_uuid, user_uid, user_uin, resolved_user_id, resolved_profile_id,
    access_start, access_end, cidr_blocks, event_created_at, last_event_id
  ) VALUES (
    p_class_id, v_exam, v_uid, v_uin, v_user_id, v_profile_id,
    v_start, v_end, v_blocks, p_event_created_at, p_event_id
  )
  ON CONFLICT (class_id, exam_uuid, user_uid) DO UPDATE SET
    user_uin = EXCLUDED.user_uin,
    resolved_user_id = EXCLUDED.resolved_user_id,
    resolved_profile_id = EXCLUDED.resolved_profile_id,
    access_start = EXCLUDED.access_start,
    access_end = EXCLUDED.access_end,
    cidr_blocks = EXCLUDED.cidr_blocks,
    event_created_at = EXCLUDED.event_created_at,
    last_event_id = EXCLUDED.last_event_id,
    updated_at = now()
  WHERE (EXCLUDED.event_created_at, EXCLUDED.last_event_id) > (aa.event_created_at, aa.last_event_id)
  RETURNING aa.id INTO v_row_id;

  IF v_row_id IS NULL THEN
    RETURN v_base || jsonb_build_object('status', 'ignored_stale');
  END IF;
  IF v_assignment_id IS NULL THEN
    RETURN v_base || jsonb_build_object('status', 'unmatched_exam');
  END IF;
  IF v_profile_id IS NULL THEN
    RETURN v_base || jsonb_build_object('status', 'unmatched_user');
  END IF;

  v_sync := public.sync_prairietest_exam_attempt(v_assignment_id, v_profile_id, p_event_created_at);
  RETURN v_base || v_sync || jsonb_build_object('profile_id', v_profile_id);
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_apply_allow_access(bigint, text, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_apply_allow_access(bigint, text, timestamptz, jsonb) TO service_role;

CREATE FUNCTION public.apply_prairietest_webhook_event(
  p_class_id bigint,
  p_event_id text,
  p_event_name text,
  p_event_created_at timestamptz,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row_id bigint;
  v_result jsonb;
  v_message text;
  v_sqlstate text;
BEGIN
  IF p_class_id IS NULL OR NULLIF(btrim(p_event_id), '') IS NULL OR p_event_created_at IS NULL OR p_payload IS NULL THEN
    RAISE EXCEPTION 'class, event id, created time and payload are required' USING ERRCODE = '22023';
  END IF;
  IF p_event_name NOT IN ('allow_access', 'deny_access') THEN
    RAISE EXCEPTION 'Unknown PrairieTest event type %', p_event_name USING ERRCODE = '22023';
  END IF;

  -- One row per (class, event id). The status starts as 'error' and is replaced below in the same
  -- transaction; it survives only if processing failed, which lets a redelivery try again.
  INSERT INTO public.prairietest_webhook_events AS e (
    class_id, event_id, event_name, event_created_at, status, payload
  ) VALUES (
    p_class_id, p_event_id, p_event_name, p_event_created_at, 'error', p_payload
  )
  ON CONFLICT (class_id, event_id) DO UPDATE SET
    received_at = now(),
    event_name = EXCLUDED.event_name,
    event_created_at = EXCLUDED.event_created_at,
    payload = EXCLUDED.payload,
    detail = NULL
  WHERE e.status = 'error'
  RETURNING e.id INTO v_row_id;

  IF v_row_id IS NULL THEN
    RETURN jsonb_build_object('status', 'duplicate', 'class_id', p_class_id, 'event_id', p_event_id);
  END IF;

  BEGIN
    IF p_event_name = 'deny_access' THEN
      v_result := public.prairietest_apply_deny_access(p_class_id, p_event_id, p_event_created_at, p_payload->'data');
    ELSE
      v_result := public.prairietest_apply_allow_access(p_class_id, p_event_id, p_event_created_at, p_payload->'data');
    END IF;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_sqlstate = RETURNED_SQLSTATE;
    v_result := jsonb_build_object('status', 'error', 'detail', v_sqlstate || ': ' || left(v_message, 500));
  END;

  UPDATE public.prairietest_webhook_events
  SET status = v_result->>'status',
      detail = CASE
        WHEN v_result->>'status' = 'error' THEN v_result->>'detail'
        WHEN v_result ? 'action' THEN v_result->>'action'
        ELSE NULL END
  WHERE id = v_row_id;

  RETURN v_result || jsonb_build_object('event_row_id', v_row_id, 'event_id', p_event_id, 'class_id', p_class_id);
END;
$$;
COMMENT ON FUNCTION public.apply_prairietest_webhook_event(bigint, text, text, timestamptz, jsonb) IS
  'Service role only (prairietest-webhook): atomically log and apply one signature-verified PrairieTest delivery. Returns {status: applied|duplicate|ignored_stale|unmatched_exam|unmatched_user|missing_submission|error, ...}.';
REVOKE ALL ON FUNCTION public.apply_prairietest_webhook_event(bigint, text, text, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_prairietest_webhook_event(bigint, text, text, timestamptz, jsonb) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Reconciliation
-- ---------------------------------------------------------------------------------------------

-- Re-apply one student's effective window: resolve their PrairieTest sessions that were unmatched
-- (by the same rules as the webhook, prairietest_resolve_student), then sync the attempt with the
-- newest revision already stored. Idempotent: the stored revision is never newer than the last one
-- applied, so a replay binds, moves or expires but never reopens or revokes.
CREATE FUNCTION public.prairietest_reconcile_profile(p_assignment_id bigint, p_profile_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ape public.assignment_prairietest_exams%ROWTYPE;
  v_user_id uuid;
  v_revision timestamptz;
  v_has_window boolean;
BEGIN
  SELECT * INTO v_ape FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id AND enabled;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'unmatched_exam');
  END IF;

  SELECT ur.user_id INTO v_user_id
  FROM public.user_roles ur
  WHERE ur.private_profile_id = p_profile_id AND ur.class_id = v_ape.class_id AND ur.role = 'student' AND NOT ur.disabled;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unmatched_user');
  END IF;

  UPDATE public.prairietest_allow_access aa
  SET resolved_user_id = res.user_id, resolved_profile_id = res.profile_id
  FROM public.prairietest_allow_access aa2
  CROSS JOIN LATERAL public.prairietest_resolve_student(aa2.class_id, aa2.user_uid, aa2.user_uin) res
  WHERE aa.id = aa2.id
    AND aa2.class_id = v_ape.class_id AND aa2.exam_uuid = v_ape.exam_uuid
    AND aa2.resolved_profile_id IS NULL
    AND res.profile_id = p_profile_id;

  SELECT true, w.revision INTO v_has_window, v_revision
  FROM public.prairietest_effective_window(p_assignment_id, p_profile_id) w;
  IF v_has_window IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.prairietest_exam_attempts pea
    WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = p_profile_id
  ) THEN
    RETURN jsonb_build_object('status', 'no_window');
  END IF;

  RETURN public.sync_prairietest_exam_attempt(p_assignment_id, p_profile_id, COALESCE(v_revision, now()));
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_reconcile_profile(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prairietest_reconcile_profile(bigint, uuid) TO service_role;

CREATE FUNCTION public.reconcile_prairietest_attempts(p_assignment_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ape public.assignment_prairietest_exams%ROWTYPE;
  r record;
  v_result jsonb;
  v_counts jsonb := '{}'::jsonb;
  v_status text;
BEGIN
  SELECT * INTO v_ape FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment % is not linked to a PrairieTest exam', p_assignment_id USING ERRCODE = 'P0002';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT public.authorize_prairietest_manager(v_ape.class_id) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;
  IF NOT v_ape.enabled THEN
    RETURN jsonb_build_object('assignment_id', p_assignment_id, 'enabled', false);
  END IF;

  -- Resolve sessions whose student was unknown when the event arrived (enrolled since, or email fixed).
  UPDATE public.prairietest_allow_access aa
  SET resolved_user_id = r2.user_id, resolved_profile_id = r2.profile_id
  FROM (
    SELECT aa2.id, res.user_id, res.profile_id
    FROM public.prairietest_allow_access aa2
    CROSS JOIN LATERAL public.prairietest_resolve_student(aa2.class_id, aa2.user_uid, aa2.user_uin) res
    WHERE aa2.class_id = v_ape.class_id AND aa2.exam_uuid = v_ape.exam_uuid AND aa2.resolved_profile_id IS NULL
  ) r2
  WHERE aa.id = r2.id AND r2.profile_id IS NOT NULL;

  FOR r IN
    SELECT DISTINCT p.profile_id FROM (
      SELECT aa.resolved_profile_id AS profile_id FROM public.prairietest_allow_access aa
      WHERE aa.class_id = v_ape.class_id AND aa.exam_uuid = v_ape.exam_uuid AND aa.resolved_profile_id IS NOT NULL
      UNION
      SELECT o.profile_id FROM public.assignment_prairietest_overrides o
      WHERE o.assignment_id = p_assignment_id AND o.manual_access_start IS NOT NULL
      UNION
      SELECT pea.student_profile_id FROM public.prairietest_exam_attempts pea
      WHERE pea.assignment_id = p_assignment_id AND pea.state IN ('waiting_for_submission', 'active')
    ) p
  LOOP
    v_result := public.prairietest_reconcile_profile(p_assignment_id, r.profile_id);
    v_status := COALESCE(v_result->>'attempt_state', v_result->>'status');
    v_counts := jsonb_set(v_counts, ARRAY[v_status], to_jsonb(COALESCE((v_counts->>v_status)::int, 0) + 1));
  END LOOP;

  RETURN jsonb_build_object(
    'assignment_id', p_assignment_id,
    'enabled', true,
    'by_state', v_counts,
    'unmatched_users', (
      SELECT count(*) FROM public.prairietest_allow_access aa
      WHERE aa.class_id = v_ape.class_id AND aa.exam_uuid = v_ape.exam_uuid AND aa.resolved_profile_id IS NULL
    )
  );
END;
$$;
COMMENT ON FUNCTION public.reconcile_prairietest_attempts(bigint) IS
  'manage_prairietest_exams / service role: re-resolve unmatched PrairieTest users and re-apply every known exam window, binding attempts that were waiting for a submission. Idempotent.';
REVOKE ALL ON FUNCTION public.reconcile_prairietest_attempts(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_prairietest_attempts(bigint) TO authenticated, service_role;

-- A submission becoming bindable for a student whose attempt is waiting binds it right away: an active
-- submission inserted complete, promoted, or (push-direct) finishing ingestion (ingestion_pending
-- true -> false). A pending submission is skipped by sync_prairietest_exam_attempt.
CREATE FUNCTION public.prairietest_bind_waiting_attempts_on_submission()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT pea.student_profile_id
    FROM public.prairietest_exam_attempts pea
    WHERE pea.assignment_id = NEW.assignment_id
      AND pea.state = 'waiting_for_submission'
      AND (
        (NEW.assignment_group_id IS NULL AND pea.student_profile_id = NEW.profile_id)
        OR pea.student_profile_id IN (
          SELECT agm.profile_id FROM public.assignment_groups_members agm
          WHERE agm.assignment_group_id = NEW.assignment_group_id
        )
      )
    ORDER BY pea.student_profile_id
  LOOP
    PERFORM public.prairietest_reconcile_profile(NEW.assignment_id, r.student_profile_id);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_bind_waiting_attempts_on_submission() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prairietest_bind_waiting_attempts_on_submission
AFTER INSERT OR UPDATE OF is_active, ingestion_pending ON public.submissions
FOR EACH ROW
WHEN (NEW.is_active AND NOT NEW.ingestion_pending)
EXECUTE FUNCTION public.prairietest_bind_waiting_attempts_on_submission();

-- A student enrolling (or being re-enabled) after their PrairieTest event arrived gets matched, by the
-- webhook's own rules (prairietest_resolve_student: user_uid, UIN as email, UIN as SIS id), and a
-- manual window recorded while they were not an active student takes effect.
CREATE FUNCTION public.prairietest_reconcile_on_enrollment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT ape.assignment_id
    FROM public.prairietest_allow_access aa
    JOIN public.assignment_prairietest_exams ape
      ON ape.class_id = aa.class_id AND ape.exam_uuid = aa.exam_uuid AND ape.enabled
    CROSS JOIN LATERAL public.prairietest_resolve_student(aa.class_id, aa.user_uid, aa.user_uin) res
    WHERE aa.class_id = NEW.class_id
      AND aa.resolved_profile_id IS NULL
      AND res.profile_id = NEW.private_profile_id
    UNION
    SELECT o.assignment_id
    FROM public.assignment_prairietest_overrides o
    JOIN public.assignment_prairietest_exams ape ON ape.assignment_id = o.assignment_id AND ape.enabled
    WHERE o.profile_id = NEW.private_profile_id AND o.manual_access_start IS NOT NULL
  LOOP
    PERFORM public.prairietest_reconcile_profile(r.assignment_id, NEW.private_profile_id);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_reconcile_on_enrollment() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prairietest_reconcile_on_enrollment
AFTER INSERT OR UPDATE OF disabled ON public.user_roles
FOR EACH ROW
WHEN (NEW.role = 'student' AND NOT NEW.disabled)
EXECUTE FUNCTION public.prairietest_reconcile_on_enrollment();

-- A manual override window is one of the student's windows (prairietest_student_windows): creating,
-- moving, clearing or deleting it re-syncs their attempt. The revision is the override's persisted
-- updated_at, the same value reconciliation replays (Codex C3); a deletion has no row left, so it uses
-- the transaction time. Changes that leave the window alone (bypass_cidr, networks, reason) skip it.
CREATE FUNCTION public.prairietest_sync_on_override()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.manual_access_start IS NULL THEN
      RETURN NULL;
    END IF;
    -- Deleted with its assignment or student: nothing left to sync.
    IF NOT EXISTS (SELECT 1 FROM public.assignments a WHERE a.id = OLD.assignment_id)
       OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = OLD.profile_id) THEN
      RETURN NULL;
    END IF;
    PERFORM public.sync_prairietest_exam_attempt(OLD.assignment_id, OLD.profile_id, now());
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.manual_access_start IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.manual_access_start IS NOT DISTINCT FROM OLD.manual_access_start
     AND NEW.manual_access_end IS NOT DISTINCT FROM OLD.manual_access_end THEN
    RETURN NULL;
  END IF;
  PERFORM public.sync_prairietest_exam_attempt(NEW.assignment_id, NEW.profile_id, NEW.window_revision);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_sync_on_override() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prairietest_sync_on_override
AFTER INSERT OR DELETE OR UPDATE OF manual_access_start, manual_access_end ON public.assignment_prairietest_overrides
FOR EACH ROW
EXECUTE FUNCTION public.prairietest_sync_on_override();

-- A student (or staff) completing the exam review records the attempt as submitted.
CREATE FUNCTION public.prairietest_attempt_on_review_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.prairietest_exam_attempts
  SET state = CASE NEW.completion_source WHEN 'expired' THEN 'expired' WHEN 'revoked' THEN 'revoked' ELSE 'submitted' END,
      completed_at = NEW.completed_at,
      completion_source = COALESCE(NEW.completion_source, 'student')
  WHERE review_assignment_id = NEW.id AND state = 'active';
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_attempt_on_review_completion() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prairietest_attempt_on_review_completion
AFTER UPDATE OF completed_at ON public.review_assignments
FOR EACH ROW
WHEN (NEW.deadline_source = 'prairietest' AND OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL)
EXECUTE FUNCTION public.prairietest_attempt_on_review_completion();

-- ---------------------------------------------------------------------------------------------
-- 5. Expiry and retention
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.expire_prairietest_exam_attempts()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  BATCH_SIZE CONSTANT integer := 200;
  -- At most 100,000 attempts per run; the rest wait for the next minute.
  MAX_BATCHES CONSTANT integer := 500;
  v_class_id bigint;
  v_last_id bigint;
  v_candidates bigint[];
  v_ra_locked bigint[];
  v_sr_locked bigint[];
  v_attempts_locked bigint[];
  v_expired_ids bigint[];
  v_expired integer := 0;
  v_batch integer;
  v_batches integer := 0;
  v_classes integer := 0;
  v_deferred integer := 0;
BEGIN
  <<classes>>
  FOR v_class_id IN
    SELECT DISTINCT pea.class_id FROM public.prairietest_exam_attempts pea
    WHERE pea.state = 'active' AND pea.effective_end <= now()
    ORDER BY pea.class_id
  LOOP
    v_classes := v_classes + 1;
    v_last_id := 0;
    -- Keyset pagination by id: each batch starts after the last candidate of the one before, so an
    -- attempt left behind (locked by a concurrent writer) is never scanned again in this run.
    LOOP
      EXIT classes WHEN v_batches >= MAX_BATCHES;
      SELECT array_agg(c.id ORDER BY c.id) INTO v_candidates
      FROM (
        SELECT pea.id FROM public.prairietest_exam_attempts pea
        WHERE pea.class_id = v_class_id AND pea.state = 'active' AND pea.effective_end <= now()
          AND pea.id > v_last_id
        ORDER BY pea.id
        LIMIT BATCH_SIZE
      ) c;
      EXIT WHEN v_candidates IS NULL;
      v_batches := v_batches + 1;
      v_last_id := v_candidates[array_length(v_candidates, 1)];

      -- Same order as a student's completion (review assignment, then review, then attempt), and
      -- never waiting: whatever is locked by someone else is left for the next run.
      SELECT array_agg(x.id) INTO v_ra_locked FROM (
        SELECT ra.id FROM public.review_assignments ra
        WHERE ra.id IN (SELECT pea.review_assignment_id FROM public.prairietest_exam_attempts pea WHERE pea.id = ANY (v_candidates))
        FOR UPDATE SKIP LOCKED
      ) x;
      SELECT array_agg(x.id) INTO v_sr_locked FROM (
        SELECT sr.id FROM public.submission_reviews sr
        WHERE sr.id IN (SELECT pea.submission_review_id FROM public.prairietest_exam_attempts pea WHERE pea.id = ANY (v_candidates))
        FOR UPDATE SKIP LOCKED
      ) x;
      -- The candidate list is a snapshot from before these locks. A proctor extension (or any other
      -- sync) committed since may have moved the window into the future, so the lock re-checks the
      -- state and the deadline against the row it actually locks (Codex C1).
      SELECT array_agg(x.id) INTO v_attempts_locked FROM (
        SELECT pea.id FROM public.prairietest_exam_attempts pea
        WHERE pea.id = ANY (v_candidates)
          AND pea.state = 'active'
          AND pea.effective_end <= now()
          AND pea.review_assignment_id = ANY (COALESCE(v_ra_locked, ARRAY[]::bigint[]))
          AND pea.submission_review_id = ANY (COALESCE(v_sr_locked, ARRAY[]::bigint[]))
        FOR UPDATE SKIP LOCKED
      ) x;

      v_expired_ids := NULL;
      IF v_attempts_locked IS NOT NULL THEN
        WITH expired AS (
          UPDATE public.prairietest_exam_attempts
          SET state = 'expired', completed_at = effective_end, completion_source = 'expired'
          WHERE id = ANY (v_attempts_locked) AND state = 'active' AND effective_end <= now()
          RETURNING id
        )
        SELECT array_agg(id) INTO v_expired_ids FROM expired;
      END IF;
      v_batch := COALESCE(array_length(v_expired_ids, 1), 0);
      v_expired := v_expired + v_batch;
      v_deferred := v_deferred + array_length(v_candidates, 1) - v_batch;
      CONTINUE WHEN v_batch = 0;

      -- Only the reviews of attempts this statement expired. Review assignments first: completing the
      -- review first would complete them through the ordinary path (complete_remaining_review_assignments)
      -- with full validation.
      UPDATE public.review_assignments ra
      SET completed_at = pea.effective_end, completed_by = NULL, completion_source = 'expired'
      FROM public.prairietest_exam_attempts pea
      WHERE pea.id = ANY (v_expired_ids) AND ra.id = pea.review_assignment_id AND ra.completed_at IS NULL;

      UPDATE public.submission_reviews sr
      SET completed_at = pea.effective_end, completed_by = NULL
      FROM public.prairietest_exam_attempts pea
      WHERE pea.id = ANY (v_expired_ids) AND sr.id = pea.submission_review_id AND sr.completed_at IS NULL;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('classes', v_classes, 'expired', v_expired, 'deferred', v_deferred, 'batches', v_batches);
END;
$$;
COMMENT ON FUNCTION public.expire_prairietest_exam_attempts() IS
  'pg_cron, every minute: close active PrairieTest attempts whose window has ended (state expired, completion_source expired, completed_by NULL, no rubric completeness check), one class and at most 200 attempts per statement, in id order, at most 500 batches per run. Rows locked by a concurrent completion, or whose window moved since they were selected, are left alone.';
REVOKE ALL ON FUNCTION public.expire_prairietest_exam_attempts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_prairietest_exam_attempts() TO service_role;

CREATE FUNCTION public.prune_prairietest_webhook_events()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.prairietest_webhook_events WHERE received_at < now() - interval '90 days';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
COMMENT ON FUNCTION public.prune_prairietest_webhook_events() IS
  'pg_cron, daily: delete PrairieTest webhook delivery rows older than 90 days.';
REVOKE ALL ON FUNCTION public.prune_prairietest_webhook_events() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_prairietest_webhook_events() TO service_role;

SELECT cron.unschedule('prairietest-expire-attempts')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'prairietest-expire-attempts');
SELECT cron.schedule(
  'prairietest-expire-attempts',
  '* * * * *',
  $$SELECT public.expire_prairietest_exam_attempts();$$
);

SELECT cron.unschedule('prairietest-prune-webhook-events')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'prairietest-prune-webhook-events');
SELECT cron.schedule(
  'prairietest-prune-webhook-events',
  '40 3 * * *',
  $$SELECT public.prune_prairietest_webhook_events();$$
);

-- ---------------------------------------------------------------------------------------------
-- 6. Atomic exam provisioning (Operator CLI, Use Case 2)
-- ---------------------------------------------------------------------------------------------

-- p_files: [{ name, contents? , storage_key?, is_binary?, mime_type?, file_size? }]. Inline text
--   files carry `contents` (at most 5,000,000 characters, as attach_no_repo_submission_files);
--   binary files carry a storage_key the CLI staged under
--   classes/<class_id>/staging/exam-imports/ (at most 50 MiB, the bucket limit).
-- p_answer_keys: [{ rubric_criteria_id, content, metadata? }].
--   Each binary blob must already exist in the submission-files bucket at that key, with the declared
--   file_size (when one is given); otherwise publication fails and nothing is written.
-- p_replace: allow replacing an existing active submission. p_force: also allow it when the
--   student, or for a group submission any member of the group, has already started the exam (their
--   attempts stay bound to the old submission).
-- p_import_digest: when it matches the active submission's digest, nothing is written ('skip').
CREATE FUNCTION public.publish_provisioned_exam_submission(
  p_assignment_id bigint,
  p_profile_id uuid,
  p_files jsonb,
  p_answer_keys jsonb DEFAULT '[]'::jsonb,
  p_import_digest text DEFAULT NULL,
  p_replace boolean DEFAULT false,
  p_force boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ape public.assignment_prairietest_exams%ROWTYPE;
  v_assignment public.assignments%ROWTYPE;
  v_group_id bigint;
  v_active public.submissions%ROWTYPE;
  v_attempt public.prairietest_exam_attempts%ROWTYPE;
  v_submission_id bigint;
  v_file jsonb;
  v_key jsonb;
  v_is_binary boolean;
  v_storage_key text;
  v_staging_prefix text;
  v_file_count integer := 0;
  v_key_count integer := 0;
  v_reconcile jsonb := NULL;
  v_member uuid;
  v_members uuid[];
  v_started text;
  v_declared_size bigint;
  v_actual_size bigint;
  v_object_found boolean;
BEGIN
  SELECT * INTO v_ape FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assignment % is not linked to a PrairieTest exam', p_assignment_id USING ERRCODE = 'P0002';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role'
     AND v_ape.class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
     AND v_ape.class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_assignments')) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_assignment FROM public.assignments WHERE id = p_assignment_id;
  IF v_assignment.repo_mode::text <> 'none' THEN
    RAISE EXCEPTION 'Provisioned exams need an assignment with repo_mode none' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.private_profile_id = p_profile_id AND ur.class_id = v_ape.class_id AND ur.role = 'student' AND NOT ur.disabled
  ) THEN
    RAISE EXCEPTION 'Profile % is not an active student in this class', p_profile_id USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(COALESCE(p_files, '[]'::jsonb)) <> 'array' OR jsonb_typeof(COALESCE(p_answer_keys, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'p_files and p_answer_keys must be JSON arrays' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(p_files, '[]'::jsonb)) f
    GROUP BY f->>'name' HAVING count(*) > 1 OR f->>'name' IS NULL OR btrim(f->>'name') = ''
  ) THEN
    RAISE EXCEPTION 'Every file needs a name, and names must be unique' USING ERRCODE = '22023';
  END IF;

  SELECT agm.assignment_group_id INTO v_group_id
  FROM public.assignment_groups_members agm
  WHERE agm.assignment_id = p_assignment_id AND agm.profile_id = p_profile_id
  LIMIT 1;
  -- Unique generated exams are strictly per-student (Codex C4): reject grouped students so
  -- preflight and publication always share the exact same per-student submission scope.
  IF v_group_id IS NOT NULL THEN
    RAISE EXCEPTION 'Student % belongs to assignment group %; unique generated exams must be provisioned for individual students',
      p_profile_id, v_group_id
      USING ERRCODE = '22023', HINT = 'group_provisioning_not_supported';
  END IF;

  -- Everyone whose exam this submission is: the student, or every member of their group (Codex H3).
  SELECT array_agg(m.profile_id ORDER BY m.profile_id) INTO v_members
  FROM (
    SELECT p_profile_id AS profile_id WHERE v_group_id IS NULL
    UNION
    SELECT agm.profile_id FROM public.assignment_groups_members agm WHERE agm.assignment_group_id = v_group_id
  ) m;

  -- Global lock order (Codex H4): lock submitter scope (submission_ordinal_counters) BEFORE
  -- per-student attempt locks, matching sync_prairietest_exam_attempt and submissions_insert_hook_optimized.
  PERFORM public.prairietest_lock_submitter_scope(p_assignment_id, NULL, p_profile_id);
  FOREACH v_member IN ARRAY v_members LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('prairietest_attempt:' || p_assignment_id || ':' || v_member, 0));
  END LOOP;
  PERFORM 1 FROM public.prairietest_exam_attempts pea
  WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = ANY (v_members)
  ORDER BY pea.id
  FOR UPDATE;
  SELECT * INTO v_attempt FROM public.prairietest_exam_attempts
  WHERE assignment_id = p_assignment_id AND student_profile_id = p_profile_id;
  SELECT string_agg(format('%s (%s)', pea.student_profile_id, pea.state), ', ' ORDER BY pea.student_profile_id)
  INTO v_started
  FROM public.prairietest_exam_attempts pea
  WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = ANY (v_members)
    AND pea.state IN ('active', 'submitted', 'expired', 'revoked');

  SELECT * INTO v_active FROM public.submissions s
  WHERE s.assignment_id = p_assignment_id
    AND s.is_active
    AND (
      (v_group_id IS NOT NULL AND s.assignment_group_id = v_group_id)
      OR (v_group_id IS NULL AND s.assignment_group_id IS NULL AND s.profile_id = p_profile_id)
    )
  LIMIT 1
  FOR UPDATE;

  IF v_active.id IS NOT NULL AND p_import_digest IS NOT NULL
     AND v_active.provisioned_import_digest IS NOT DISTINCT FROM p_import_digest THEN
    RETURN jsonb_build_object('status', 'skip', 'submission_id', v_active.id);
  END IF;
  IF v_started IS NOT NULL AND NOT COALESCE(p_force, false) THEN
    RAISE EXCEPTION 'A student has already started this exam on this submission (%); pass force to replace it', v_started
      USING ERRCODE = '55000', HINT = 'blocked_active_attempt';
  END IF;
  IF v_active.id IS NOT NULL AND NOT (COALESCE(p_replace, false) OR COALESCE(p_force, false)) THEN
    RAISE EXCEPTION 'The student already has a provisioned submission (%); pass replace to replace it', v_active.id
      USING ERRCODE = '23505', HINT = 'provisioned_submission_exists';
  END IF;

  IF v_active.frozen_at IS NOT NULL THEN
    UPDATE public.submissions SET frozen_at = NULL, frozen_reason = NULL WHERE id = v_active.id;
  END IF;

  v_submission_id := public.create_no_repo_submission_internal(
    p_assignment_id,
    CASE WHEN v_group_id IS NULL THEN p_profile_id END,
    v_group_id
  );
  UPDATE public.submissions SET provisioned_import_digest = p_import_digest WHERE id = v_submission_id;

  v_staging_prefix := format('classes/%s/staging/exam-imports/', v_ape.class_id);
  FOR v_file IN SELECT * FROM jsonb_array_elements(COALESCE(p_files, '[]'::jsonb)) LOOP
    v_storage_key := v_file->>'storage_key';
    v_is_binary := COALESCE((v_file->>'is_binary')::boolean, v_storage_key IS NOT NULL);
    IF v_is_binary THEN
      IF v_storage_key IS NULL OR left(v_storage_key, length(v_staging_prefix)) <> v_staging_prefix
         OR v_storage_key LIKE '%..%' THEN
        RAISE EXCEPTION 'Binary file % must reference a blob staged under %', v_file->>'name', v_staging_prefix
          USING ERRCODE = '42501';
      END IF;
      -- The blob must be fully uploaded (Codex H4): its object exists and has the declared size. Raising
      -- here rolls back the whole publication, including the new submission, so the previous active
      -- submission stays as it was.
      v_declared_size := (v_file->>'file_size')::bigint;
      v_object_found := false;
      SELECT true, (o.metadata->>'size')::bigint INTO v_object_found, v_actual_size
      FROM storage.objects o
      WHERE o.bucket_id = 'submission-files' AND o.name = v_storage_key;
      IF NOT COALESCE(v_object_found, false) THEN
        RAISE EXCEPTION 'Binary file % has no staged object at %', v_file->>'name', v_storage_key
          USING ERRCODE = '22023', HINT = 'staged_object_missing';
      END IF;
      IF v_actual_size IS NULL OR (v_declared_size IS NOT NULL AND v_actual_size <> v_declared_size) THEN
        RAISE EXCEPTION 'Binary file % is incomplete: staged object has % bytes, expected %',
          v_file->>'name', COALESCE(v_actual_size::text, 'unknown'), v_declared_size
          USING ERRCODE = '22023', HINT = 'staged_object_size_mismatch';
      END IF;
      IF v_actual_size > 50 * 1024 * 1024 THEN
        RAISE EXCEPTION 'Binary file % is larger than 50 MiB', v_file->>'name' USING ERRCODE = '22001';
      END IF;
    ELSE
      v_storage_key := NULL;
      IF char_length(COALESCE(v_file->>'contents', '')) > 5000000 THEN
        RAISE EXCEPTION 'Inline file % is longer than 5,000,000 characters', v_file->>'name' USING ERRCODE = '22001';
      END IF;
    END IF;
    INSERT INTO public.submission_files (
      class_id, submission_id, profile_id, assignment_group_id, name, contents, is_binary, file_size, mime_type, storage_key
    ) VALUES (
      v_ape.class_id, v_submission_id,
      CASE WHEN v_group_id IS NULL THEN p_profile_id END, v_group_id,
      v_file->>'name',
      CASE WHEN v_is_binary THEN NULL ELSE COALESCE(v_file->>'contents', '') END,
      v_is_binary,
      CASE WHEN v_is_binary THEN v_actual_size
           ELSE COALESCE((v_file->>'file_size')::bigint, octet_length(COALESCE(v_file->>'contents', ''))) END,
      v_file->>'mime_type',
      v_storage_key
    );
    v_file_count := v_file_count + 1;
  END LOOP;

  FOR v_key IN SELECT * FROM jsonb_array_elements(COALESCE(p_answer_keys, '[]'::jsonb)) LOOP
    IF (v_key->>'rubric_criteria_id') IS NULL OR NULLIF(v_key->>'content', '') IS NULL THEN
      RAISE EXCEPTION 'Every answer key needs rubric_criteria_id and content' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.submission_criterion_answer_keys (class_id, submission_id, rubric_criteria_id, content, metadata)
    VALUES (v_ape.class_id, v_submission_id, (v_key->>'rubric_criteria_id')::bigint, v_key->>'content', v_key->'metadata');
    v_key_count := v_key_count + 1;
  END LOOP;

  -- Reconcile every member with an attempt (the insert trigger already bound waiting ones, but only
  -- before the files existed; this is idempotent). A member who had started keeps their binding to
  -- the old submission.
  FOREACH v_member IN ARRAY v_members LOOP
    IF EXISTS (
      SELECT 1 FROM public.prairietest_exam_attempts pea
      WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = v_member
    ) THEN
      IF v_member = p_profile_id THEN
        v_reconcile := public.prairietest_reconcile_profile(p_assignment_id, v_member);
      ELSE
        PERFORM public.prairietest_reconcile_profile(p_assignment_id, v_member);
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_active.id IS NULL THEN 'created' ELSE 'replaced' END,
    'submission_id', v_submission_id,
    'previous_submission_id', v_active.id,
    'files', v_file_count,
    'answer_keys', v_key_count,
    'attempt_state', COALESCE(
      (SELECT pea.state FROM public.prairietest_exam_attempts pea
       WHERE pea.assignment_id = p_assignment_id AND pea.student_profile_id = p_profile_id),
      'none'),
    'reconcile', v_reconcile
  );
END;
$$;
COMMENT ON FUNCTION public.publish_provisioned_exam_submission(bigint, uuid, jsonb, jsonb, text, boolean, boolean) IS
  'Operator CLI (manage_prairietest_exams or manage_assignments): atomically publish one student''s instructor-provisioned exam: new active submission, files, staff answer keys, and binding of a waiting attempt. The previous active submission is demoted only at commit. Returns {status: created|replaced|skip, ...}.';
REVOKE ALL ON FUNCTION public.publish_provisioned_exam_submission(bigint, uuid, jsonb, jsonb, text, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.publish_provisioned_exam_submission(bigint, uuid, jsonb, jsonb, text, boolean, boolean) TO authenticated, service_role;

-- =============================================================================================
-- SECTION 7: 20261216120600_prairietest_rls.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 7 of 8: row-level security.
--
-- Every gate here is a RESTRICTIVE policy layered on the existing permissive ones, so it can only
-- take rows away; nobody gains access. Each policy first asks whether the row's class uses
-- PrairieTest at all (prairietest_class_ids(), evaluated once per statement as an
-- InitPlan), so classes that never used PrairieTest pay only an array membership test per row. Only rows in exam
-- classes reach the per-row SECURITY DEFINER helpers from part 3.
--
--   1. Self-review rubrics (rubrics, rubric_parts, rubric_criteria, rubric_checks): an enabled exam's
--      self-review rubric is readable by a student only during live exam access (window + network or
--      DAS override), and again after the binding's release rubric review is released; never from
--      an address in the CBTF deny list. Staff always.
--   2. Student-owned reviews and their comments (submission_reviews, submission_comments,
--      submission_file_comments, submission_artifact_comments): readable only by staff and the owning
--      student, under the same exam visibility. Teammates never see each other's.
--   3. Comment INSERT, UPDATE and DELETE on an exam self-review: only the owner, only while their
--      review assignment is open, only during live exam access. (DELETE has no permissive policy
--      today; the restrictive one keeps it closed if one is added.) The same rule covers updating
--      the exam review itself and its review assignment (completing it).
--   4. Use Case 2 (hide_submission_until_exam_access): the student's submissions, submission_files,
--      submission_artifacts and storage blobs only during live access or after release.
--   5. Global CBTF lockdown: a signed-in non-staff request from an active deny_access address reads
--      nothing from the listed student-facing tables, except rows of an exam it holds live access
--      to. get_student_submission_feedback is SECURITY INVOKER and inherits the submissions policy.
--   6. Policies for the new tables that students may read: the exam binding (class members) and
--      their own attempt (while the exam is viewable).

-- ---------------------------------------------------------------------------------------------
-- 0. Per-statement prefilters
-- ---------------------------------------------------------------------------------------------

-- Classes that use PrairieTest: a course config row (kept while the class has bindings or attempts,
-- see course_prairietest_configs_guard_delete) or an exam binding. Student-owned reviews only exist
-- in these classes, so the owner-only rule still applies after an exam is unlinked.
CREATE FUNCTION public.prairietest_class_ids()
RETURNS bigint[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(array_agg(DISTINCT c.class_id), '{}'::bigint[])
  FROM (
    SELECT cfg.class_id FROM public.course_prairietest_configs cfg
    UNION
    SELECT ape.class_id FROM public.assignment_prairietest_exams ape
  ) c;
$$;
COMMENT ON FUNCTION public.prairietest_class_ids() IS
  'RLS prefilter: classes that use PrairieTest. Wrap as (SELECT ...) so it runs once per statement.';
REVOKE ALL ON FUNCTION public.prairietest_class_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_class_ids() TO authenticated, service_role;

CREATE FUNCTION public.prairietest_hidden_exam_class_ids()
RETURNS bigint[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(array_agg(DISTINCT ape.class_id), '{}'::bigint[])
  FROM public.assignment_prairietest_exams ape
  WHERE ape.enabled AND ape.hide_submission_until_exam_access;
$$;
COMMENT ON FUNCTION public.prairietest_hidden_exam_class_ids() IS
  'RLS prefilter: classes with an enabled instructor-provisioned exam that hides submissions until exam access.';
REVOKE ALL ON FUNCTION public.prairietest_hidden_exam_class_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_hidden_exam_class_ids() TO authenticated, service_role;

-- Row form of prairietest_review_visible, for submission_reviews itself (no self-lookup).
CREATE FUNCTION public.prairietest_review_row_visible(p_owner uuid, p_rubric_id bigint, p_class_id bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_owner IS NULL AND public.prairietest_self_review_assignment(p_rubric_id) IS NULL THEN
    RETURN true;
  END IF;
  IF public.prairietest_is_class_staff(p_class_id) THEN
    RETURN true;
  END IF;
  IF p_owner IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.user_privileges up WHERE up.user_id = auth.uid() AND up.private_profile_id = p_owner
  ) THEN
    RETURN false;
  END IF;
  RETURN public.prairietest_rubric_visible(p_rubric_id, p_class_id);
END;
$$;
REVOKE ALL ON FUNCTION public.prairietest_review_row_visible(uuid, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prairietest_review_row_visible(uuid, bigint, bigint) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 1. Self-review rubrics
-- ---------------------------------------------------------------------------------------------

CREATE POLICY "PrairieTest self-review rubric window" ON public.rubrics
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_rubric_visible(id, class_id)
  );

CREATE POLICY "PrairieTest self-review rubric window" ON public.rubric_parts
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_rubric_visible(rubric_id, class_id)
  );

CREATE POLICY "PrairieTest self-review rubric window" ON public.rubric_criteria
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_rubric_visible(rubric_id, class_id)
  );

CREATE POLICY "PrairieTest self-review rubric window" ON public.rubric_checks
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_rubric_visible(rubric_id, class_id)
  );

-- ---------------------------------------------------------------------------------------------
-- 2. Student-owned reviews and their comments: read
-- ---------------------------------------------------------------------------------------------

-- Student-owned reviews only exist in classes that use PrairieTest (see prairietest_class_ids).
CREATE POLICY "PrairieTest per-student review isolation" ON public.submission_reviews
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    (review_owner_profile_id IS NULL AND NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id]))
    OR public.prairietest_review_row_visible(review_owner_profile_id, rubric_id, class_id)
  );

CREATE POLICY "PrairieTest per-student review isolation" ON public.submission_comments
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    submission_review_id IS NULL
    OR NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_review_visible(submission_review_id)
  );

CREATE POLICY "PrairieTest per-student review isolation" ON public.submission_file_comments
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    submission_review_id IS NULL
    OR NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_review_visible(submission_review_id)
  );

CREATE POLICY "PrairieTest per-student review isolation" ON public.submission_artifact_comments
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    submission_review_id IS NULL
    OR NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_review_visible(submission_review_id)
  );

-- ---------------------------------------------------------------------------------------------
-- 3. Writes during the exam only
-- ---------------------------------------------------------------------------------------------

CREATE POLICY "PrairieTest exam comment insert" ON public.submission_comments
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));
CREATE POLICY "PrairieTest exam comment update" ON public.submission_comments
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id))
  WITH CHECK (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));
CREATE POLICY "PrairieTest exam comment delete" ON public.submission_comments
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));

CREATE POLICY "PrairieTest exam comment insert" ON public.submission_file_comments
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));
CREATE POLICY "PrairieTest exam comment update" ON public.submission_file_comments
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id))
  WITH CHECK (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));
CREATE POLICY "PrairieTest exam comment delete" ON public.submission_file_comments
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));

CREATE POLICY "PrairieTest exam comment insert" ON public.submission_artifact_comments
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));
CREATE POLICY "PrairieTest exam comment update" ON public.submission_artifact_comments
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id))
  WITH CHECK (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));
CREATE POLICY "PrairieTest exam comment delete" ON public.submission_artifact_comments
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING (submission_review_id IS NULL OR public.prairietest_review_writable(submission_review_id));

-- Completing (or otherwise editing) the exam review or its review assignment follows the same rule.
CREATE POLICY "PrairieTest exam review update" ON public.submission_reviews
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (
    (review_owner_profile_id IS NULL AND NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id]))
    OR public.prairietest_review_writable(id)
  )
  WITH CHECK (
    (review_owner_profile_id IS NULL AND NOT ((SELECT public.prairietest_class_ids()) @> ARRAY[class_id]))
    OR public.prairietest_review_writable(id)
  );

CREATE POLICY "PrairieTest exam review assignment update" ON public.review_assignments
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (
    deadline_source <> 'prairietest'
    OR public.prairietest_is_class_staff(class_id)
    OR public.has_active_prairietest_access(assignment_id)
  )
  WITH CHECK (
    deadline_source <> 'prairietest'
    OR public.prairietest_is_class_staff(class_id)
    OR public.has_active_prairietest_access(assignment_id)
  );

-- ---------------------------------------------------------------------------------------------
-- 4. Use Case 2: provisioned exam submissions hidden until exam access
-- ---------------------------------------------------------------------------------------------

CREATE POLICY "PrairieTest provisioned exam hidden until access" ON public.submissions
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_hidden_exam_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_assignment_rows_visible(assignment_id, class_id)
  );

CREATE POLICY "PrairieTest provisioned exam hidden until access" ON public.submission_files
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_hidden_exam_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_submission_rows_visible(submission_id)
  );

CREATE POLICY "PrairieTest provisioned exam hidden until access" ON public.submission_artifacts
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    NOT ((SELECT public.prairietest_hidden_exam_class_ids()) @> ARRAY[class_id])
    OR public.prairietest_submission_rows_visible(submission_id)
  );

-- Storage (submission-files and submission-artifacts buckets). Body from 20260217000000 plus:
--   * PrairieTest gating for the submitter (hidden provisioned exams, CBTF lockdown);
--   * staged exam blobs (classes/<class>/staging/exam-imports/...) registered by
--     publish_provisioned_exam_submission, authorized through the submission_files row that owns them.
CREATE OR REPLACE FUNCTION public.can_access_submission_storage_path(path text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  path_parts text[];
  class_id_bigint bigint;
  submission_id_bigint bigint;
BEGIN
  path_parts := string_to_array(path, '/');

  -- Instructor-provisioned exam blob, staged by the CLI and registered on a submission_files row.
  IF array_length(path_parts, 1) >= 5 AND path_parts[1] = 'classes' AND path_parts[3] = 'staging' THEN
    BEGIN
      class_id_bigint := path_parts[2]::bigint;
    EXCEPTION WHEN OTHERS THEN
      RETURN false;
    END;
    IF public.authorizeforclassgrader(class_id_bigint) THEN
      RETURN true;
    END IF;
    SELECT sf.submission_id INTO submission_id_bigint
    FROM public.submission_files sf
    WHERE sf.storage_key = path AND sf.class_id = class_id_bigint
    LIMIT 1;
    IF submission_id_bigint IS NULL THEN
      RETURN false;
    END IF;
    RETURN public.authorize_for_submission(submission_id_bigint)
      AND public.prairietest_submission_rows_visible(submission_id_bigint)
      AND (NOT public.is_request_in_cbtf_deny_list()
           OR public.prairietest_submission_has_active_access(submission_id_bigint));
  END IF;

  -- Validate path format (min 6 segments for class_id, submission_id)
  IF array_length(path_parts, 1) < 6 THEN
    RETURN false;
  END IF;
  IF path_parts[1] != 'classes' OR path_parts[3] != 'profiles' OR path_parts[5] != 'submissions' THEN
    RETURN false;
  END IF;
  BEGIN
    class_id_bigint := path_parts[2]::bigint;
    submission_id_bigint := path_parts[6]::bigint;
  EXCEPTION WHEN OTHERS THEN
    RETURN false;
  END;

  IF public.authorizeforclassgrader(class_id_bigint) THEN
    RETURN true;
  END IF;
  RETURN public.authorize_for_submission(submission_id_bigint)
    AND public.prairietest_submission_rows_visible(submission_id_bigint)
    AND (NOT public.is_request_in_cbtf_deny_list()
         OR public.prairietest_submission_has_active_access(submission_id_bigint));
END;
$function$;
REVOKE ALL ON FUNCTION public.can_access_submission_storage_path(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_submission_storage_path(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. Global CBTF lockdown (deny_access)
-- ---------------------------------------------------------------------------------------------

CREATE POLICY "CBTF lockdown" ON public.assignments
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE OR public.has_active_prairietest_access(id));

CREATE POLICY "CBTF lockdown" ON public.submissions
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE OR public.has_active_prairietest_access(assignment_id));

CREATE POLICY "CBTF lockdown" ON public.submission_files
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE OR public.prairietest_submission_has_active_access(submission_id));

CREATE POLICY "CBTF lockdown" ON public.submission_artifacts
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE OR public.prairietest_submission_has_active_access(submission_id));

CREATE POLICY "CBTF lockdown" ON public.repositories
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE OR public.has_active_prairietest_access(assignment_id));

CREATE POLICY "CBTF lockdown" ON public.discussion_threads
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE);

CREATE POLICY "CBTF lockdown" ON public.help_requests
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE);

CREATE POLICY "CBTF lockdown" ON public.flashcard_decks
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE);

CREATE POLICY "CBTF lockdown" ON public.surveys
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE);

CREATE POLICY "CBTF lockdown" ON public.live_polls
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE);

CREATE POLICY "CBTF lockdown" ON public.gradebook_column_students
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_request_in_cbtf_deny_list()) IS NOT TRUE);

-- ---------------------------------------------------------------------------------------------
-- 6. Student access to the new tables
-- ---------------------------------------------------------------------------------------------

CREATE POLICY "Class members read exam bindings" ON public.assignment_prairietest_exams
  FOR SELECT TO authenticated
  USING (public.authorizeforclass(class_id));

CREATE POLICY "Staff read exam attempts" ON public.prairietest_exam_attempts
  FOR SELECT TO authenticated
  USING (
    class_id IN (SELECT public.user_class_ids_with_capability('manage_prairietest_exams'))
    OR class_id IN (SELECT public.user_class_ids_with_capability('grade_submissions'))
  );

CREATE POLICY "Students read their own viewable attempt" ON public.prairietest_exam_attempts
  FOR SELECT TO authenticated
  USING (
    student_profile_id IN (SELECT up.private_profile_id FROM public.user_privileges up WHERE up.user_id = auth.uid())
    AND public.can_student_view_prairietest_exam(assignment_id)
  );

-- =============================================================================================
-- SECTION 8: 20261216120700_prairietest_delete_paths_and_answer_key_guard.sql
-- =============================================================================================

-- PrairieTest CBTF integration, part 8 of 8: delete paths and the rubric answer-key guard.
--
-- Delete paths (Codex B6). prairietest_exam_attempts.submission_id and
-- submission_criterion_answer_keys.submission_id are NO ACTION foreign keys into submissions, listed
-- in FOREIGN_KEYS in scripts/CheckDeletePaths.ts. The SQL paths that delete submissions now clear
-- them first:
--   * cleanup_individual_repositories_for_assignment (live body, last redefined in 20261123170300): deletes the
--     submissions' answer keys, and returns any exam attempt bound to one of them to
--     waiting_for_submission (the external window is still valid; reconcile can rebind it). This
--     has to happen before the review assignments and reviews the attempt points at are deleted.
--   * delete_assignment_with_all_data (live body, last redefined in 20261123170200): deletes the assignment's answer keys, attempts and exam binding (which holds its release
--     rubric with ON DELETE RESTRICT) before its
--     review assignments, reviews and submissions.
--   * delete_repository_rows never deletes submissions (a repository with submissions cannot be
--     deleted), so it has nothing to clear for either table.
-- The TypeScript rollbacks (safeCleanupRejectedSubmission, cleanupPushDirectSubmission) delete a
-- submission they have just created. If a student checked in with no submission, the insert trigger
-- (prairietest_bind_waiting_attempts_on_submission) binds and may freeze that new row, so both call
-- release_prairietest_exam_submission first: it unfreezes the row, deletes its answer keys and exam
-- review assignments, and returns the attempt to waiting_for_submission.
--
-- Answer keys and rubric edits (Codex M4). submission_criterion_answer_keys.rubric_criteria_id is
-- ON DELETE RESTRICT, so a rubric save that drops a criterion with keys used to fail with a bare
-- foreign key error. update_rubric_full_with_report now checks first: it refuses with SQLSTATE 23503
-- and HINT 'rubric_criteria_answer_keys_in_use' (DETAIL lists the criterion ids) unless every such
-- criterion is in the new p_confirm_delete_answer_key_criteria_ids argument; confirmed keys are
-- deleted and counted in the result (deleted_answer_keys_count) and summary.
-- preview_rubric_check_deletions takes the removed criterion ids (new, optional) and reports
-- answer_key_criteria: [{rubric_criteria_id, name, answer_key_count}]. Both bodies are from
-- 20261125120000. The old signatures are dropped so PostgREST resolves one function each; existing
-- callers pass named arguments (the rubric page) or five positional ones (update_rubric_full), and
-- both resolve to the new signatures with the new argument defaulted.

-- ---------------------------------------------------------------------------------------------
-- 1. Delete paths
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cleanup_individual_repositories_for_assignment(p_class_id bigint, p_assignment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_github_org text;
    v_repo record;
    v_org_name text;
    v_repo_name text;
    v_individual_repo_ids bigint[];
    v_submission_ids bigint[];
    v_enqueued integer := 0;
    v_deleted_repos integer := 0;
    v_repositories_skipped_unparseable integer := 0;
    v_skipped_org_mismatch integer := 0;
    v_skipped_org_mismatch_details jsonb := '[]'::jsonb;
    v_forgejo_queued integer := 0;
    v_skipped_not_in_group integer := 0;
    v_kept_message text;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;
    -- #1010: manage_student_repositories in p_class_id. The assignment check and every query below stay
    -- inside that class.
    IF p_class_id IS NULL OR p_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_student_repositories')) THEN
        RAISE EXCEPTION 'Not authorized to clean up individual repositories in this class'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT github_org INTO v_github_org
    FROM public.classes
    WHERE id = p_class_id;

    IF NOT EXISTS (
        SELECT 1 FROM public.assignments a
        WHERE a.id = p_assignment_id AND a.class_id = p_class_id
    ) THEN
        RAISE EXCEPTION 'Assignment not found for this course';
    END IF;

    -- Lock the membership that makes each Forgejo repo eligible. A concurrent leave either
    -- happens first, preserving the repo, or waits until cleanup has finished.
    SELECT coalesce(array_agg(r.id) FILTER (
               WHERE r.git_provider <> 'forgejo' OR membership.found
           ), '{}'),
           count(*) FILTER (WHERE r.git_provider = 'forgejo' AND membership.found IS NULL)::integer
    INTO v_individual_repo_ids, v_skipped_not_in_group
    FROM public.repositories r
    LEFT JOIN LATERAL (
        SELECT true AS found
        FROM public.assignment_groups_members m
        WHERE r.git_provider = 'forgejo'
          AND m.assignment_id = r.assignment_id AND m.profile_id = r.profile_id
        LIMIT 1
        FOR UPDATE OF m
    ) membership ON true
    WHERE r.class_id = p_class_id
      AND r.assignment_id = p_assignment_id
      AND r.assignment_group_id IS NULL
      AND r.profile_id IS NOT NULL;

    IF v_skipped_not_in_group > 0 THEN
        v_kept_message := format(
            'Kept %s Forgejo %s for students who are not in a group.',
            v_skipped_not_in_group,
            CASE WHEN v_skipped_not_in_group = 1 THEN 'repository' ELSE 'repositories' END
        );
    END IF;

    IF cardinality(v_individual_repo_ids) = 0 THEN
        RETURN jsonb_build_object(
            'message', coalesce(v_kept_message, 'No individual repositories found for this assignment.'),
            'summary', jsonb_build_object(
                'repositories_enqueued_for_archive', 0,
                'repositories_deleted', 0,
                'submissions_deleted', 0,
                'repositories_skipped_unparseable', 0,
                'skipped_org_mismatch', 0,
                'skipped_org_mismatch_details', '[]'::jsonb,
                'forgejo_repositories_queued_for_archive', 0,
                'skipped_not_in_group', v_skipped_not_in_group
            )
        );
    END IF;

    SELECT coalesce(array_agg(s.id), '{}')
    INTO v_submission_ids
    FROM public.submissions s
    WHERE s.repository_id = ANY (v_individual_repo_ids);

    -- Enqueue GitHub archive for each individual repo that exists on GitHub
    FOR v_repo IN
        SELECT r.id, r.repository, r.is_github_ready, r.git_provider
        FROM public.repositories r
        WHERE r.id = ANY (v_individual_repo_ids)
    LOOP
        -- A Forgejo repo is queued in forgejo_repo_archives by the repositories delete trigger below.
        IF v_repo.git_provider = 'forgejo' THEN
            IF v_repo.repository LIKE '%_/_%' THEN
                v_forgejo_queued := v_forgejo_queued + 1;
            END IF;
            CONTINUE;
        END IF;

        -- Only GitHub cleanup requires a GitHub organization.
        IF v_github_org IS NULL OR v_github_org = '' THEN
            RAISE EXCEPTION 'Course has no GitHub organization configured';
        END IF;

        IF v_repo.repository IS NULL
           OR v_repo.repository = ''
           OR position('/' IN v_repo.repository) = 0
        THEN
            v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
            CONTINUE;
        END IF;

        v_org_name := split_part(v_repo.repository, '/', 1);
        v_repo_name := split_part(v_repo.repository, '/', 2);

        IF v_org_name IS NULL OR v_org_name = '' OR v_repo_name IS NULL OR v_repo_name = '' THEN
            v_repositories_skipped_unparseable := v_repositories_skipped_unparseable + 1;
            CONTINUE;
        END IF;

        IF v_org_name != v_github_org THEN
            v_skipped_org_mismatch := v_skipped_org_mismatch + 1;
            v_skipped_org_mismatch_details := v_skipped_org_mismatch_details || jsonb_build_array(
                jsonb_build_object(
                    'repository', v_repo.repository,
                    'org_name', v_org_name
                )
            );
            CONTINUE;
        END IF;

        IF coalesce(v_repo.is_github_ready, false) THEN
            PERFORM public.enqueue_github_archive_repo(
                p_class_id,
                v_org_name,
                v_repo_name,
                'cleanup-individual-repos-' || v_repo.id::text,
                'github'
            );
            v_enqueued := v_enqueued + 1;
        END IF;
    END LOOP;

    -- Delete submission graph for affected submissions (subset of delete_assignment_with_all_data)
    IF v_submission_ids IS NOT NULL AND cardinality(v_submission_ids) > 0 THEN
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        WHERE rcr.target_submission_id = ANY (v_submission_ids);

        UPDATE public.grader_results gr
        SET rerun_for_submission_id = NULL
        WHERE gr.rerun_for_submission_id = ANY (v_submission_ids);

        UPDATE public.assignment_leaderboard al
        SET submission_id = NULL
        WHERE al.submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_regrade_request_comments srrc
        USING public.submission_regrade_requests srr
        WHERE srrc.submission_regrade_request_id = srr.id
          AND srr.submission_id = ANY (v_submission_ids);

        UPDATE public.submission_comments sc
        SET regrade_request_id = NULL
        WHERE sc.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        UPDATE public.submission_file_comments sfc
        SET regrade_request_id = NULL
        WHERE sfc.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        UPDATE public.submission_artifact_comments sac
        SET regrade_request_id = NULL
        WHERE sac.regrade_request_id IN (
            SELECT id FROM public.submission_regrade_requests
            WHERE submission_id = ANY (v_submission_ids)
        );

        DELETE FROM public.submission_regrade_requests
        WHERE submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_artifact_comments sac
        USING public.submission_artifacts sa
        JOIN public.submissions s ON sa.submission_id = s.id
        WHERE sac.submission_artifact_id = sa.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_artifacts sa
        USING public.submissions s
        WHERE sa.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_file_comments sfc
        USING public.submission_files sf
        JOIN public.submissions s ON sf.submission_id = s.id
        WHERE sfc.submission_file_id = sf.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_files sf
        USING public.submissions s
        WHERE sf.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submission_comments sc
        USING public.submissions s
        WHERE sc.submission_id = s.id
          AND s.id = ANY (v_submission_ids)
          AND sc.regrade_request_id IS NULL;

        DELETE FROM public.grader_result_test_output grto
        USING public.grader_result_tests grt
        JOIN public.grader_results gr ON grt.grader_result_id = gr.id
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grto.grader_result_test_id = grt.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_result_tests grt
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE grt.grader_result_id = gr.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_result_output gro
        USING public.grader_results gr
        JOIN public.submissions s ON gr.submission_id = s.id
        WHERE gro.grader_result_id = gr.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.grader_results gr
        USING public.submissions s
        WHERE gr.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        UPDATE public.submissions s
        SET grading_review_id = NULL
        WHERE s.id = ANY (v_submission_ids)
          AND s.grading_review_id IS NOT NULL;

        -- PrairieTest: staff answer keys go with their submission. An exam attempt bound to a deleted
        -- submission returns to waiting_for_submission (its external window is still valid, and
        -- reconcile_prairietest_attempts can bind it again).
        DELETE FROM public.submission_criterion_answer_keys ak
        WHERE ak.submission_id = ANY (v_submission_ids);

        UPDATE public.prairietest_exam_attempts pea
        SET submission_id = NULL,
            submission_review_id = NULL,
            review_assignment_id = NULL,
            state = 'waiting_for_submission',
            completed_at = NULL,
            completion_source = NULL
        WHERE pea.submission_id = ANY (v_submission_ids);

        DELETE FROM public.review_assignments ra
        WHERE ra.submission_id = ANY (v_submission_ids);

        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id
          AND s.id = ANY (v_submission_ids);

        DELETE FROM public.submissions s
        WHERE s.id = ANY (v_submission_ids);
    END IF;

    v_deleted_repos := public.delete_repository_rows(v_individual_repo_ids);

    RETURN jsonb_build_object(
        'message', format(
            'Queued %s individual repositories for archival on GitHub and %s on Forgejo, and removed %s repository row(s) locally.',
            v_enqueued,
            v_forgejo_queued,
            v_deleted_repos
        ) || coalesce(' ' || v_kept_message, ''),
        'summary', jsonb_build_object(
            'repositories_enqueued_for_archive', v_enqueued,
            'repositories_deleted', v_deleted_repos,
            'submissions_deleted', coalesce(cardinality(v_submission_ids), 0)::integer,
            'repositories_skipped_unparseable', v_repositories_skipped_unparseable,
            'skipped_org_mismatch', v_skipped_org_mismatch,
            'skipped_org_mismatch_details', v_skipped_org_mismatch_details,
            'forgejo_repositories_queued_for_archive', v_forgejo_queued,
            'skipped_not_in_group', v_skipped_not_in_group
        )
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.cleanup_individual_repositories_for_assignment(bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cleanup_individual_repositories_for_assignment(bigint, bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_assignment_with_all_data(p_assignment_id bigint, p_class_id bigint, p_enqueue_github_archives boolean DEFAULT false, p_expected_repository_ids bigint[] DEFAULT NULL::bigint[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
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
    v_syncs_in_flight integer := 0;
    v_syncs_cancelled integer := 0;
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

    -- Handout syncs already queued for those repositories, on either queue the worker drains.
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
        WITH markers AS (
            -- CASE, not a WHERE conjunct: SQL does not promise to test the pattern before
            -- the cast, and a malformed marker must be ignored rather than fail the delete.
            SELECT CASE WHEN sync_data->>'msg_id' ~ '^[0-9]{1,18}$' THEN (sync_data->>'msg_id')::bigint END AS msg_id
              FROM public.repositories
             WHERE id = ANY (v_repository_ids)
               AND sync_data->>'status' = 'in_progress'
        ), main_q AS (
            SELECT q.msg_id,
                   (q.read_ct > 0 AND q.vt > clock_timestamp())
                   OR q.msg_id IN (SELECT msg_id FROM markers)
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
                   OR q.msg_id IN (SELECT msg_id FROM markers)
                   OR (q.read_ct > 0 AND EXISTS (
                         SELECT 1 FROM public.async_worker_slots sl
                          WHERE sl.queue_name = 'async_calls_low_priority'
                            AND sl.org = lower(split_part(q.message->'args'->>'repository_full_name', '/', 1))
                            AND sl.expires_at > clock_timestamp())) AS running
              FROM pgmq.q_async_calls_low_priority q
             WHERE q.message->>'method' = 'sync_repo_to_handout'
               AND q.message->'args'->>'repository_id' = ANY (v_repository_ids::text[])
               FOR UPDATE OF q
        )
        SELECT (SELECT array_agg(msg_id) FROM main_q WHERE NOT running),
               (SELECT array_agg(msg_id) FROM low_q WHERE NOT running),
               (SELECT count(*) FROM main_q WHERE running) + (SELECT count(*) FROM low_q WHERE running)
          INTO v_sync_msg_ids, v_low_priority_sync_msg_ids, v_syncs_in_flight;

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
    END IF;

    -- Get assignment group IDs for this assignment
    SELECT array_agg(id) INTO v_assignment_group_ids
    FROM public.assignment_groups
    WHERE assignment_id = p_assignment_id;

    -- Get the gradebook column ID for this assignment
    SELECT gradebook_column_id INTO v_gradebook_column_id
    FROM public.assignments
    WHERE id = p_assignment_id;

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

        -- PrairieTest: staff answer keys and exam attempts reference submissions, reviews and
        -- review assignments; the attempts would also cascade with the assignment, but only after
        -- those rows are gone.
        DELETE FROM public.submission_criterion_answer_keys ak
        USING public.submissions s
        WHERE ak.submission_id = s.id AND s.assignment_id = p_assignment_id;

        DELETE FROM public.prairietest_exam_attempts WHERE assignment_id = p_assignment_id;

        -- The exam binding holds its release rubric with ON DELETE RESTRICT; rubrics go below.
        DELETE FROM public.assignment_prairietest_exams WHERE assignment_id = p_assignment_id;

        -- Delete review assignments (before submission reviews due to FK constraint)
        DELETE FROM public.review_assignments WHERE assignment_id = p_assignment_id;

        -- Delete submission reviews
        DELETE FROM public.submission_reviews sr
        USING public.submissions s
        WHERE sr.submission_id = s.id AND s.assignment_id = p_assignment_id;

        -- A check run can reference a submission even if its own repository will be kept.
        UPDATE public.repository_check_runs rcr
        SET target_submission_id = NULL
        FROM public.submissions s
        WHERE s.id = rcr.target_submission_id AND s.assignment_id = p_assignment_id;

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

        -- Delete assignment groups
        DELETE FROM public.assignment_groups WHERE assignment_id = p_assignment_id;

        -- Delete due date exceptions
        DELETE FROM public.assignment_due_date_exceptions WHERE assignment_id = p_assignment_id;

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
REVOKE ALL ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_assignment_with_all_data(bigint, bigint, boolean, bigint[]) TO service_role;

CREATE FUNCTION public.release_prairietest_exam_submission(p_submission_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempts integer;
  v_keys integer;
BEGIN
  UPDATE public.submissions SET frozen_at = NULL, frozen_reason = NULL
  WHERE id = p_submission_id AND frozen_at IS NOT NULL;

  DELETE FROM public.submission_criterion_answer_keys WHERE submission_id = p_submission_id;
  GET DIAGNOSTICS v_keys = ROW_COUNT;

  UPDATE public.prairietest_exam_attempts
  SET submission_id = NULL,
      submission_review_id = NULL,
      review_assignment_id = NULL,
      state = 'waiting_for_submission',
      completed_at = NULL,
      completion_source = NULL
  WHERE submission_id = p_submission_id;
  GET DIAGNOSTICS v_attempts = ROW_COUNT;

  DELETE FROM public.review_assignments
  WHERE submission_id = p_submission_id AND deadline_source = 'prairietest';

  RETURN jsonb_build_object('attempts_released', v_attempts, 'answer_keys_deleted', v_keys);
END;
$$;
COMMENT ON FUNCTION public.release_prairietest_exam_submission(bigint) IS
  'Service role only (create-submission rollbacks): before deleting a just-created submission, unfreeze it, delete its staff answer keys and exam review assignments, and return any exam attempt bound to it to waiting_for_submission.';
REVOKE ALL ON FUNCTION public.release_prairietest_exam_submission(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_prairietest_exam_submission(bigint) TO service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Rubric editor: answer-key deletion guard
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION public.preview_rubric_check_deletions(bigint, bigint[]);
CREATE FUNCTION public.preview_rubric_check_deletions(p_rubric_id bigint, p_removed_check_ids bigint[], p_removed_criteria_ids bigint[] DEFAULT NULL::bigint[])
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_class_id bigint;
  v_checks jsonb;
  v_answer_key_criteria jsonb;
BEGIN
  IF p_rubric_id IS NULL THEN
    RAISE EXCEPTION 'p_rubric_id is required';
  END IF;

  SELECT r.class_id INTO v_class_id
  FROM public.rubrics r
  WHERE r.id = p_rubric_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Rubric % not found', p_rubric_id;
  END IF;

  IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_rubrics')) THEN
    RAISE EXCEPTION 'Not authorized to inspect rubric check usage in this class'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Removed criteria that still carry staff answer keys; update_rubric_full_with_report refuses to
  -- delete them unless each id is passed in p_confirm_delete_answer_key_criteria_ids.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'rubric_criteria_id', rc.id,
           'name', rc.name,
           'answer_key_count', k.n
         ) ORDER BY rc.id), '[]'::jsonb)
  INTO v_answer_key_criteria
  FROM public.rubric_criteria rc
  JOIN (
    SELECT ak.rubric_criteria_id, count(*) AS n
    FROM public.submission_criterion_answer_keys ak
    WHERE ak.rubric_criteria_id = ANY (COALESCE(p_removed_criteria_ids, ARRAY[]::bigint[]))
    GROUP BY ak.rubric_criteria_id
  ) k ON k.rubric_criteria_id = rc.id
  WHERE rc.rubric_id = p_rubric_id;

  IF p_removed_check_ids IS NULL OR COALESCE(array_length(p_removed_check_ids, 1), 0) = 0 THEN
    RETURN jsonb_build_object(
      'previewed_at', now(),
      'checks', '[]'::jsonb,
      'active_item_keys', '[]'::jsonb,
      'answer_key_criteria', v_answer_key_criteria
    );
  END IF;

  v_checks := public._collect_rubric_check_usage(p_rubric_id, v_class_id, p_removed_check_ids);

  RETURN jsonb_build_object(
    'previewed_at', now(),
    'checks', v_checks,
    'active_item_keys', COALESCE(
      (
        SELECT jsonb_agg(k ORDER BY k)
        FROM (
          SELECT (app->>'comment_type') || ':' || (app->>'comment_id') AS k
          FROM jsonb_array_elements(v_checks) chk,
               jsonb_array_elements(COALESCE(chk->'applications', '[]'::jsonb)) app
          UNION
          SELECT 'bare_regrade:' || (br->>'regrade_request_id') AS k
          FROM jsonb_array_elements(v_checks) chk,
               jsonb_array_elements(COALESCE(chk->'bare_regrade_requests', '[]'::jsonb)) br
        ) keys
      ),
      '[]'::jsonb
    ),
    'answer_key_criteria', v_answer_key_criteria
  );
END;
$function$;
COMMENT ON FUNCTION public.preview_rubric_check_deletions(bigint, bigint[], bigint[]) IS
  'Returns active comment applications and active bare-check regrade requests for rubric checks slated for deletion, with real grader identities resolved via user_roles, and the removed criteria that still have staff answer keys. Requires manage_rubrics.';
REVOKE ALL ON FUNCTION public.preview_rubric_check_deletions(bigint, bigint[], bigint[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_rubric_check_deletions(bigint, bigint[], bigint[]) TO authenticated, service_role;

DROP FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[]);
CREATE FUNCTION public.update_rubric_full_with_report(p_rubric jsonb, p_confirm_delete_check_ids bigint[] DEFAULT ARRAY[]::bigint[], p_previewed_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_expected_active_comment_count integer DEFAULT NULL::integer, p_expected_active_item_keys text[] DEFAULT NULL::text[], p_confirm_delete_answer_key_criteria_ids bigint[] DEFAULT NULL::bigint[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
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

  v_points_changed_check_ids bigint[] := ARRAY[]::bigint[];
  v_removed_check_ids bigint[] := ARRAY[]::bigint[];
  v_in_use_check_ids bigint[] := ARRAY[]::bigint[];
  v_affected_review_ids bigint[] := ARRAY[]::bigint[];
  v_actual_active_comment_count int := 0;
  v_actual_active_item_keys text[] := ARRAY[]::text[];
  v_expected_active_item_keys text[] := ARRAY[]::text[];
  v_open_comment_regrade_ids bigint[] := ARRAY[]::bigint[];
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
  v_old_criteria_id bigint;

  v_bad_name text;
  v_bad_parent_name text;
  v_bad_points numeric;

  v_changes text[] := ARRAY[]::text[];
  v_summary text;
  v_answer_key_criteria_ids bigint[] := ARRAY[]::bigint[];
  v_answer_keys_deleted int := 0;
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
    INSERT INTO public.rubrics (
      name, description, assignment_id, class_id, is_private, review_round,
      cap_score_to_assignment_points, hide_unless_assigned
    )
    VALUES (
      v_new_name, v_new_description, v_assignment_id, v_class_id, v_new_is_private,
      v_review_round, v_new_cap, COALESCE(v_new_hide_unless_assigned, false)
    )
    RETURNING id INTO v_rubric_id;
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
  -- Phase 0: deletes (leaf -> root).
  ----------------------------------------------------------------
  WITH input_check_ids AS (
    SELECT (chk->>'id')::bigint AS id
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
         jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit,
         jsonb_array_elements(COALESCE(crit->'checks', '[]'::jsonb)) chk
    WHERE COALESCE((chk->>'id')::bigint, 0) > 0
      AND EXISTS (
        SELECT 1 FROM public.rubric_checks rc
        WHERE rc.id = (chk->>'id')::bigint AND rc.rubric_id = v_rubric_id
      )
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::bigint[]) INTO v_removed_check_ids
  FROM public.rubric_checks
  WHERE rubric_id = v_rubric_id
    AND id NOT IN (SELECT id FROM input_check_ids);

  IF array_length(v_removed_check_ids, 1) > 0 THEN
    -- Lock removed rubric_checks rows in deterministic order so concurrent comment or regrade
    -- inserts referencing these checks wait until this save completes, and any already-running
    -- FK-holding transactions commit before we inspect active_usage.
    PERFORM 1
    FROM public.rubric_checks
    WHERE id = ANY(v_removed_check_ids)
    ORDER BY id
    FOR UPDATE;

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

    -- Detach comment-backed regrade requests from deleted checks (their comment FK remains intact).
    -- Any still-open/draft request (or one just auto-resolved by auto_resolve_regrade_on_comment_delete
    -- during the soft-delete above) gets resolution_reason = 'rubric_check_deleted'.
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
          WHEN status IN ('draft', 'opened')
               OR (id = ANY(v_open_comment_regrade_ids) AND status = 'resolved' AND resolution_reason = 'comment_deleted')
            THEN 'rubric_check_deleted'
          ELSE resolution_reason
        END,
        last_updated_at = now()
    WHERE rubric_check_id = ANY(v_removed_check_ids)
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
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status IN ('draft', 'opened');

    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL,
        resolution_reason = 'rubric_check_deleted',
        last_updated_at = now()
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status = 'escalated';

    UPDATE public.submission_regrade_requests
    SET rubric_check_id = NULL
    WHERE rubric_check_id = ANY(v_removed_check_ids)
      AND submission_comment_id IS NULL
      AND submission_file_comment_id IS NULL
      AND submission_artifact_comment_id IS NULL
      AND status IN ('resolved', 'closed');

    DELETE FROM public.rubric_checks WHERE id = ANY(v_removed_check_ids);
    v_checks_removed := array_length(v_removed_check_ids, 1);
    v_broad_change := true;
  END IF;

  -- Removed criteria that still carry staff-only answer keys (submission_criterion_answer_keys,
  -- usually imported per student for a provisioned exam). Refuse unless the caller confirmed each
  -- one; confirmed keys are deleted and counted in the report.
  SELECT COALESCE(array_agg(DISTINCT ak.rubric_criteria_id ORDER BY ak.rubric_criteria_id), ARRAY[]::bigint[])
  INTO v_answer_key_criteria_ids
  FROM public.submission_criterion_answer_keys ak
  JOIN public.rubric_criteria rc ON rc.id = ak.rubric_criteria_id
  WHERE rc.rubric_id = v_rubric_id
    AND rc.id NOT IN (
      SELECT (crit->>'id')::bigint
      FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
           jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit
      WHERE COALESCE((crit->>'id')::bigint, 0) > 0
    );

  IF COALESCE(array_length(v_answer_key_criteria_ids, 1), 0) > 0 THEN
    IF NOT (v_answer_key_criteria_ids <@ COALESCE(p_confirm_delete_answer_key_criteria_ids, ARRAY[]::bigint[])) THEN
      RAISE EXCEPTION 'One or more rubric criteria being deleted have staff answer keys. Review them and confirm deletion.'
        USING ERRCODE = 'foreign_key_violation', HINT = 'rubric_criteria_answer_keys_in_use',
              DETAIL = 'rubric_criteria_ids=' || array_to_string(v_answer_key_criteria_ids, ',');
    END IF;
    DELETE FROM public.submission_criterion_answer_keys
    WHERE rubric_criteria_id = ANY(v_answer_key_criteria_ids);
    GET DIAGNOSTICS v_answer_keys_deleted = ROW_COUNT;
    v_broad_change := true;
  END IF;

  WITH input_criteria_ids AS (
    SELECT (crit->>'id')::bigint AS id
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) part,
         jsonb_array_elements(COALESCE(part->'criteria', '[]'::jsonb)) crit
    WHERE COALESCE((crit->>'id')::bigint, 0) > 0
      AND EXISTS (
        SELECT 1 FROM public.rubric_criteria rc
        WHERE rc.id = (crit->>'id')::bigint AND rc.rubric_id = v_rubric_id
      )
  ),
  del AS (
    DELETE FROM public.rubric_criteria
    WHERE rubric_id = v_rubric_id
      AND id NOT IN (SELECT id FROM input_criteria_ids)
    RETURNING id
  )
  SELECT count(*) INTO v_criteria_removed FROM del;

  IF v_criteria_removed > 0 THEN
    v_broad_change := true;
  END IF;

  WITH input_part_ids AS (
    SELECT (elem->>'id')::bigint AS id
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) elem
    WHERE COALESCE((elem->>'id')::bigint, 0) > 0
      AND EXISTS (
        SELECT 1 FROM public.rubric_parts rp
        WHERE rp.id = (elem->>'id')::bigint AND rp.rubric_id = v_rubric_id
      )
  ),
  del AS (
    DELETE FROM public.rubric_parts
    WHERE rubric_id = v_rubric_id
      AND id NOT IN (SELECT id FROM input_part_ids)
    RETURNING id
  )
  SELECT count(*) INTO v_parts_removed FROM del;

  IF v_parts_removed > 0 THEN
    v_broad_change := true;
  END IF;

  ----------------------------------------------------------------
  -- Phase 1: upsert parts.
  ----------------------------------------------------------------
  FOR v_part, v_part_ord IN
    SELECT elem, ord::int
    FROM jsonb_array_elements(COALESCE(p_rubric->'parts', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  LOOP
    v_input_part_id := COALESCE((v_part->>'id')::bigint, 0);

    IF v_input_part_id > 0
       AND EXISTS (
         SELECT 1 FROM public.rubric_parts
         WHERE id = v_input_part_id AND rubric_id = v_rubric_id
       ) THEN
      v_part_map_key := v_input_part_id::text;

      SELECT is_individual_grading, is_assign_to_student
      INTO v_old_is_individual_grading, v_old_is_assign_to_student
      FROM public.rubric_parts WHERE id = v_input_part_id;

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
      WHERE id = v_input_part_id AND rubric_id = v_rubric_id;

      v_part_id := v_input_part_id;
      v_parts_updated := v_parts_updated + 1;
    ELSE
      IF v_input_part_id > 0 THEN
        v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
      END IF;
      v_part_map_key := 'new_part_' || v_part_ord::text;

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
    v_input_part_id := COALESCE((v_part->>'id')::bigint, 0);
    IF v_input_part_id > 0
       AND EXISTS (
         SELECT 1 FROM public.rubric_parts
         WHERE id = v_input_part_id AND rubric_id = v_rubric_id
       ) THEN
      v_part_map_key := v_input_part_id::text;
    ELSE
      v_part_map_key := 'new_part_' || v_part_ord::text;
    END IF;
    v_part_id := (v_part_id_map->>v_part_map_key)::bigint;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_input_criteria_id := COALESCE((v_criterion->>'id')::bigint, 0);

      IF v_input_criteria_id > 0
         AND EXISTS (
           SELECT 1 FROM public.rubric_criteria
           WHERE id = v_input_criteria_id AND rubric_id = v_rubric_id
         ) THEN
        v_criteria_map_key := v_input_criteria_id::text;

        SELECT total_points, is_additive, is_deduction_only, rubric_part_id
        INTO v_old_total_points, v_old_is_additive, v_old_is_deduction_only, v_old_rubric_part_id
        FROM public.rubric_criteria WHERE id = v_input_criteria_id;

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
        WHERE id = v_input_criteria_id AND rubric_id = v_rubric_id;

        v_criteria_id := v_input_criteria_id;
        v_criteria_updated := v_criteria_updated + 1;
      ELSE
        IF v_input_criteria_id > 0 THEN
          v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
        END IF;
        v_criteria_map_key := 'new_crit_' || v_part_ord::text || '_' || v_crit_ord::text;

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
    v_input_part_id := COALESCE((v_part->>'id')::bigint, 0);
    IF v_input_part_id > 0
       AND EXISTS (
         SELECT 1 FROM public.rubric_parts
         WHERE id = v_input_part_id AND rubric_id = v_rubric_id
       ) THEN
      v_part_map_key := v_input_part_id::text;
    ELSE
      v_part_map_key := 'new_part_' || v_part_ord::text;
    END IF;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_input_criteria_id := COALESCE((v_criterion->>'id')::bigint, 0);
      IF v_input_criteria_id > 0
         AND EXISTS (
           SELECT 1 FROM public.rubric_criteria
           WHERE id = v_input_criteria_id AND rubric_id = v_rubric_id
         ) THEN
        v_criteria_map_key := v_input_criteria_id::text;
      ELSE
        v_criteria_map_key := 'new_crit_' || v_part_ord::text || '_' || v_crit_ord::text;
      END IF;
      v_criteria_id := (v_criteria_id_map->>v_criteria_map_key)::bigint;

      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_input_check_id := COALESCE((v_check->>'id')::bigint, 0);

        IF v_input_check_id > 0
           AND EXISTS (
             SELECT 1 FROM public.rubric_checks
             WHERE id = v_input_check_id AND rubric_id = v_rubric_id
           ) THEN
          v_check_map_key := v_input_check_id::text;

          SELECT points, rubric_criteria_id INTO v_old_points, v_old_criteria_id
          FROM public.rubric_checks WHERE id = v_input_check_id;

          IF v_old_points IS DISTINCT FROM COALESCE((v_check->>'points')::numeric, 0) THEN
            v_points_changed_check_ids := array_append(v_points_changed_check_ids, v_input_check_id);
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
          WHERE id = v_input_check_id AND rubric_id = v_rubric_id;

          v_check_id := v_input_check_id;
          v_checks_updated := v_checks_updated + 1;
        ELSE
          IF v_input_check_id > 0 THEN
            v_foreign_ids_remapped := v_foreign_ids_remapped + 1;
          END IF;
          v_check_map_key := 'new_check_' || v_part_ord::text || '_' || v_crit_ord::text || '_' || v_check_ord::text;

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

  IF array_length(v_points_changed_check_ids, 1) > 0 THEN
    UPDATE public.submission_comments sc
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sc.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids);

    UPDATE public.submission_file_comments sfc
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sfc.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids);

    UPDATE public.submission_artifact_comments sac
    SET points = rc.points
    FROM public.rubric_checks rc
    WHERE sac.rubric_check_id = rc.id
      AND rc.id = ANY(v_points_changed_check_ids);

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
    v_input_part_id := COALESCE((v_part->>'id')::bigint, 0);
    IF v_input_part_id > 0
       AND EXISTS (
         SELECT 1 FROM public.rubric_parts
         WHERE id = v_input_part_id AND rubric_id = v_rubric_id
       ) THEN
      v_part_map_key := v_input_part_id::text;
    ELSE
      v_part_map_key := 'new_part_' || v_part_ord::text;
    END IF;

    FOR v_criterion, v_crit_ord IN
      SELECT elem, ord::int
      FROM jsonb_array_elements(COALESCE(v_part->'criteria', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    LOOP
      v_input_criteria_id := COALESCE((v_criterion->>'id')::bigint, 0);
      IF v_input_criteria_id > 0
         AND EXISTS (
           SELECT 1 FROM public.rubric_criteria
           WHERE id = v_input_criteria_id AND rubric_id = v_rubric_id
         ) THEN
        v_criteria_map_key := v_input_criteria_id::text;
      ELSE
        v_criteria_map_key := 'new_crit_' || v_part_ord::text || '_' || v_crit_ord::text;
      END IF;

      FOR v_check, v_check_ord IN
        SELECT elem, ord::int
        FROM jsonb_array_elements(COALESCE(v_criterion->'checks', '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      LOOP
        v_input_check_id := COALESCE((v_check->>'id')::bigint, 0);
        IF v_input_check_id > 0
           AND EXISTS (
             SELECT 1 FROM public.rubric_checks
             WHERE id = v_input_check_id AND rubric_id = v_rubric_id
           ) THEN
          v_check_map_key := v_input_check_id::text;
        ELSE
          v_check_map_key := 'new_check_' || v_part_ord::text || '_' || v_crit_ord::text || '_' || v_check_ord::text;
        END IF;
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
    v_summary := v_summary || ' ' || v_foreign_ids_remapped || ' item(s) with unrecognized ids treated as new.';
  END IF;

  IF v_comments_deleted > 0 THEN
    v_summary := v_summary || ' Deleted ' || v_comments_deleted || ' applied comment'
              || CASE WHEN v_comments_deleted = 1 THEN '' ELSE 's' END || '.';
  END IF;

  IF v_checks_points_cascaded > 0 THEN
    v_summary := v_summary || ' Cascaded new points to existing comments on '
              || v_checks_points_cascaded || ' check'
              || CASE WHEN v_checks_points_cascaded = 1 THEN '' ELSE 's' END || '.';
  END IF;

  IF v_reviews_recomputed > 0 THEN
    v_summary := v_summary || ' Recomputed scores on '
              || v_reviews_recomputed || ' submission review'
              || CASE WHEN v_reviews_recomputed = 1 THEN '' ELSE 's' END || '.';
  END IF;

  IF v_answer_keys_deleted > 0 THEN
    v_summary := v_summary || ' Deleted ' || v_answer_keys_deleted || ' answer key'
              || CASE WHEN v_answer_keys_deleted = 1 THEN '' ELSE 's' END || '.';
  END IF;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'deleted_checks_report', v_deleted_checks_report,
    'deleted_answer_keys_count', v_answer_keys_deleted
  );
END;
$function$;
COMMENT ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[], bigint[]) IS
  'Atomically creates or updates a rubric (parts, criteria, checks, references), optionally soft-deleting and detaching comments on confirmed in-use rubric checks and deleting staff answer keys on confirmed removed criteria, recomputes affected submission_reviews, and returns { summary, deleted_checks_report, deleted_answer_keys_count }. Requires manage_rubrics.';
REVOKE ALL ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[], bigint[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_rubric_full_with_report(jsonb, bigint[], timestamptz, int, text[], bigint[]) TO authenticated, service_role;
