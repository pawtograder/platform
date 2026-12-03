-- Course Gemini API key (#1126): global integrity check, at the moment it runs.
-- Playbook: docs/operations/course-gemini-api-key.md
--
-- Shows: whether the migration is applied, whether instructors hold EXECUTE on the three RPCs, whether
-- the functions' owners still hold the Vault privileges they need, and
-- whether every course key mapping and its Vault secret agree (three drift counts, each expect 0).
-- Does NOT show: whether the settings page works, whether any save has failed (see the
-- playbook's failure log), whether keys stored before a restore onto another Vault root key still
-- decrypt (the playbook's smoke test checks only keys it writes itself), whether a key works with
-- Google, or anything about AI grading.
--
-- Read-only and metadata-only: never reads vault.decrypted_secrets or the secret, nonce or key_id
-- columns. The mapping table has RLS with no policies, so a role that can SELECT it without
-- bypassing RLS would see no rows and every count would read 0. The visibility guard below makes
-- the query fail instead ("invalid input syntax for type integer: ...insufficient visibility...").
--
-- Studio SQL editor: paste and run.
-- psql: PGOPTIONS='-c default_transaction_read_only=on' psql -v ON_ERROR_STOP=1 -x -f scripts/course-gemini-key-health.sql
WITH guard AS (
  -- An error, not a row, when this session cannot see every mapping row and every Vault secret.
  SELECT (CASE
    WHEN has_table_privilege('course_secrets.course_gemini_api_keys', 'SELECT')
      AND has_table_privilege('vault.secrets', 'SELECT')
      AND NOT row_security_active('course_secrets.course_gemini_api_keys')
      AND NOT row_security_active('vault.secrets')
      AND NOT row_security_active('public.classes')
    THEN '1'
    ELSE 'insufficient visibility for ' || current_user || ': needs SELECT on course_secrets.course_gemini_api_keys and vault.secrets without RLS; counts would read 0'
  END)::int AS ok
),
configured AS (
  -- a mapping counts as configured only when its Vault secret exists
  SELECT m.class_id
  FROM course_secrets.course_gemini_api_keys m
  JOIN vault.secrets v ON v.id = m.vault_secret_id
),
setup_enabled AS (
  -- only a JSON boolean true on the gemini-api-key-setup entry counts (first entry wins)
  SELECT c.id AS class_id
  FROM public.classes c
  WHERE COALESCE((
    SELECT CASE WHEN jsonb_typeof(f -> 'enabled') = 'boolean' THEN (f -> 'enabled')::boolean END
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.features) = 'array' THEN c.features ELSE '[]'::jsonb END) AS f
    WHERE f ->> 'name' = 'gemini-api-key-setup'
    LIMIT 1
  ), false)
)
SELECT
  current_user AS observer,
  -- deployment: expect true / true
  EXISTS (
    SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261108110000'
  ) AS migration_applied,
  has_function_privilege('authenticated', 'public.get_course_gemini_key_status(bigint)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.set_course_gemini_key(bigint, text)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.remove_course_gemini_key(bigint)', 'EXECUTE')
    AS rpc_grants_ok,
  -- the functions' owners still hold the Vault privileges the migration required. When this is f,
  -- saves and removes answer "Access denied" (42501) and write no failure log line, so it looks
  -- like an instructor without permission. Expect true. Always true when the owner is a superuser
  -- (supabase_admin, which the Helm chart migrates as).
  (
    SELECT bool_and(
      has_function_privilege(p.proowner, 'vault.create_secret(text, text, text, uuid)', 'EXECUTE')
      AND has_function_privilege(p.proowner, 'vault.update_secret(uuid, text, text, text, uuid)', 'EXECUTE')
      AND has_table_privilege(p.proowner, 'vault.secrets', 'SELECT')
      AND has_table_privilege(p.proowner, 'vault.secrets', 'DELETE')
      AND has_table_privilege(p.proowner, 'vault.decrypted_secrets', 'SELECT'))
    FROM pg_proc p
    WHERE p.oid IN ('public.set_course_gemini_key(bigint, text)'::regprocedure,
                    'public.remove_course_gemini_key(bigint)'::regprocedure,
                    'public.get_course_gemini_key_status(bigint)'::regprocedure,
                    'course_secrets.delete_owned_vault_secret()'::regprocedure)
  ) AS owner_vault_privileges_ok,
  -- drift: expect 0 however many courses use the feature
  (
    SELECT count(*) FROM course_secrets.course_gemini_api_keys m
    WHERE NOT EXISTS (SELECT 1 FROM vault.secrets v WHERE v.id = m.vault_secret_id)
  ) AS dangling_mappings,
  (
    SELECT count(*) FROM vault.secrets v
    WHERE v.name LIKE 'course\_gemini\_api\_key:%'
      AND NOT EXISTS (SELECT 1 FROM course_secrets.course_gemini_api_keys m WHERE m.vault_secret_id = v.id)
  ) AS orphan_secrets,
  (
    SELECT count(*) FROM course_secrets.course_gemini_api_keys m
    JOIN vault.secrets v ON v.id = m.vault_secret_id
    WHERE v.name IS DISTINCT FROM 'course_gemini_api_key:' || m.class_id::text
  ) AS name_mismatches,
  -- context: legitimate states, never alarms
  (SELECT count(*) FROM configured) AS keys_configured,
  (SELECT count(*) FROM setup_enabled) AS courses_setup_enabled,
  (
    SELECT count(*) FROM configured k
    WHERE NOT EXISTS (SELECT 1 FROM setup_enabled s WHERE s.class_id = k.class_id)
  ) AS configured_while_disabled,
  (SELECT max(updated_at) FROM course_secrets.course_gemini_api_keys) AS last_change
FROM guard
WHERE guard.ok = 1;
