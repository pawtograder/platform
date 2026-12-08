-- Course Gemini API key (#1126): one course, point in time. Read-only; metadata only.
-- Playbook: docs/operations/course-gemini-api-key.md
--
-- Set the course id on the line marked EDIT. Unedited, class_found is false and the other
-- columns mean nothing.
--   Studio SQL editor: replace NULL with the course id, then run.
--   psql: sed 's/NULL::bigint AS class_id/123::bigint AS class_id/' scripts/course-gemini-key-course.sql \
--           | PGOPTIONS='-c default_transaction_read_only=on' psql -v ON_ERROR_STOP=1 -f -
--
-- Healthy: configured = (mapping_rows = 1), and secrets_named_for_course = mapping_rows.
-- secret_id_digest is an md5 of the Vault secret id, so a replace can be checked to keep the
-- same secret without showing the id. Like course-gemini-key-health.sql, it repeats the logic of
-- the course_secrets helper functions instead of calling them.
-- Fails with "insufficient visibility" rather than reporting configured=f when this session cannot
-- see every mapping row and Vault secret (same guard as course-gemini-key-health.sql).
WITH params AS (
  SELECT NULL::bigint AS class_id -- EDIT: course id
),
guard AS (
  SELECT (CASE
    WHEN has_table_privilege('course_secrets.course_gemini_api_keys', 'SELECT')
      AND has_table_privilege('vault.secrets', 'SELECT')
      AND NOT row_security_active('course_secrets.course_gemini_api_keys')
      AND NOT row_security_active('vault.secrets')
      AND NOT row_security_active('public.classes')
    THEN '1'
    ELSE 'insufficient visibility for ' || current_user || ': needs SELECT on course_secrets.course_gemini_api_keys and vault.secrets without RLS; results would be empty'
  END)::int AS ok
)
SELECT
  p.class_id,
  EXISTS (SELECT 1 FROM public.classes c WHERE c.id = p.class_id) AS class_found,
  COALESCE((
    SELECT CASE WHEN jsonb_typeof(f -> 'enabled') = 'boolean' THEN (f -> 'enabled')::boolean END
    FROM public.classes c,
         jsonb_array_elements(CASE WHEN jsonb_typeof(c.features) = 'array' THEN c.features ELSE '[]'::jsonb END) AS f
    WHERE c.id = p.class_id AND f ->> 'name' = 'gemini-api-key-setup'
    LIMIT 1
  ), false) AS setup_enabled,
  EXISTS (
    SELECT 1 FROM course_secrets.course_gemini_api_keys m
    JOIN vault.secrets v ON v.id = m.vault_secret_id
    WHERE m.class_id = p.class_id
  ) AS configured,
  (
    SELECT count(*) FROM course_secrets.course_gemini_api_keys m WHERE m.class_id = p.class_id
  ) AS mapping_rows,
  (
    SELECT count(*) FROM vault.secrets v WHERE v.name = 'course_gemini_api_key:' || p.class_id::text
  ) AS secrets_named_for_course,
  (
    SELECT md5(m.vault_secret_id::text) FROM course_secrets.course_gemini_api_keys m
    WHERE m.class_id = p.class_id
  ) AS secret_id_digest,
  (SELECT m.created_at FROM course_secrets.course_gemini_api_keys m WHERE m.class_id = p.class_id) AS created_at,
  (SELECT m.updated_at FROM course_secrets.course_gemini_api_keys m WHERE m.class_id = p.class_id) AS updated_at
FROM params p, guard
WHERE guard.ok = 1;
