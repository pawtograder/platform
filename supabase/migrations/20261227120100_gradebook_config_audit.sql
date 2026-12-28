-- Audit all gradebook configuration tables and expose a manage_gradebook-gated history RPC.
--
-- public.gradebook_columns was already wired to public.audit_statement_trigger() in
-- 20251228143943_partitioned_audit_system.sql, but gradebooks (grading_policy, expression_prefix),
-- gradebook_column_groups (name, summary_column_id, collapsed_mode), and gradebook_topics
-- (name, standing_column_id, standing_rule) had no audit triggers.
--
-- Down path: 20261227120100_gradebook_config_audit.down.sql.txt (not applied by the CLI).

-- Deploy (charts/pawtograder/images/migrations/migrate.sh) runs this file with psql
-- --single-transaction, so SET LOCAL lasts until it commits. The triggers lock gradebooks,
-- gradebook_column_groups and gradebook_topics against writes, and the index build in section 2
-- locks audit (every partition) against writes while it runs. Wait at most 5 seconds for each
-- lock, then fail. The timeout bounds the wait, not the index build.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Statement-level audit triggers on gradebooks, gradebook_column_groups, gradebook_topics
-- ---------------------------------------------------------------------------------------------

-- gradebooks
DROP TRIGGER IF EXISTS audit_gradebooks_insert ON public.gradebooks;
CREATE TRIGGER audit_gradebooks_insert
  AFTER INSERT ON public.gradebooks
  REFERENCING NEW TABLE AS NEW_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

DROP TRIGGER IF EXISTS audit_gradebooks_update ON public.gradebooks;
CREATE TRIGGER audit_gradebooks_update
  AFTER UPDATE ON public.gradebooks
  REFERENCING OLD TABLE AS OLD_TABLE NEW TABLE AS NEW_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

DROP TRIGGER IF EXISTS audit_gradebooks_delete ON public.gradebooks;
CREATE TRIGGER audit_gradebooks_delete
  AFTER DELETE ON public.gradebooks
  REFERENCING OLD TABLE AS OLD_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

-- gradebook_column_groups
DROP TRIGGER IF EXISTS audit_gradebook_column_groups_insert ON public.gradebook_column_groups;
CREATE TRIGGER audit_gradebook_column_groups_insert
  AFTER INSERT ON public.gradebook_column_groups
  REFERENCING NEW TABLE AS NEW_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

DROP TRIGGER IF EXISTS audit_gradebook_column_groups_update ON public.gradebook_column_groups;
CREATE TRIGGER audit_gradebook_column_groups_update
  AFTER UPDATE ON public.gradebook_column_groups
  REFERENCING OLD TABLE AS OLD_TABLE NEW TABLE AS NEW_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

DROP TRIGGER IF EXISTS audit_gradebook_column_groups_delete ON public.gradebook_column_groups;
CREATE TRIGGER audit_gradebook_column_groups_delete
  AFTER DELETE ON public.gradebook_column_groups
  REFERENCING OLD TABLE AS OLD_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

-- gradebook_topics
DROP TRIGGER IF EXISTS audit_gradebook_topics_insert ON public.gradebook_topics;
CREATE TRIGGER audit_gradebook_topics_insert
  AFTER INSERT ON public.gradebook_topics
  REFERENCING NEW TABLE AS NEW_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

DROP TRIGGER IF EXISTS audit_gradebook_topics_update ON public.gradebook_topics;
CREATE TRIGGER audit_gradebook_topics_update
  AFTER UPDATE ON public.gradebook_topics
  REFERENCING OLD TABLE AS OLD_TABLE NEW TABLE AS NEW_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

DROP TRIGGER IF EXISTS audit_gradebook_topics_delete ON public.gradebook_topics;
CREATE TRIGGER audit_gradebook_topics_delete
  AFTER DELETE ON public.gradebook_topics
  REFERENCING OLD TABLE AS OLD_TABLE
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_statement_trigger();

-- ---------------------------------------------------------------------------------------------
-- 2. Composite index for fast per-class gradebook config audit lookups
-- ---------------------------------------------------------------------------------------------

DROP INDEX IF EXISTS public.idx_audit_class_table_created;
CREATE INDEX idx_audit_class_table_created
  ON public.audit (class_id, "table", created_at DESC, id DESC);

-- ---------------------------------------------------------------------------------------------
-- 3. Capability-gated RPC for instructors / gradebook managers to inspect config change history
-- ---------------------------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.gradebook_config_audit_history(bigint, integer, timestamptz);

CREATE OR REPLACE FUNCTION public.gradebook_config_audit_history(
  p_gradebook_id bigint,
  p_limit integer DEFAULT 100,
  p_before timestamptz DEFAULT NULL,
  p_before_id bigint DEFAULT NULL
)
RETURNS TABLE (
  id bigint,
  created_at timestamptz,
  table_name text,
  user_id uuid,
  actor_name text,
  old jsonb,
  new jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_class_id bigint;
  v_limit integer;
BEGIN
  v_class_id := public.gradebook_require_instructor(p_gradebook_id);
  v_limit := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 250);

  RETURN QUERY
  SELECT
    a.id,
    a.created_at,
    a."table" AS table_name,
    a.user_id,
    COALESCE(p.name, u.name) AS actor_name,
    a.old,
    a.new
  FROM public.audit a
  LEFT JOIN LATERAL (
    SELECT pr.name
    FROM public.user_roles ur
    JOIN public.profiles pr ON pr.id = ur.private_profile_id
    WHERE ur.user_id = a.user_id
      AND ur.class_id = a.class_id
      AND ur.disabled = false
    ORDER BY ur.id ASC
    LIMIT 1
  ) p ON a.user_id IS NOT NULL
  LEFT JOIN public.users u ON u.user_id = a.user_id
  WHERE a.class_id = v_class_id
    AND a."table" IN ('gradebooks', 'gradebook_columns', 'gradebook_column_groups', 'gradebook_topics')
    AND (
      p_before IS NULL
      OR a.created_at < p_before
      OR (p_before_id IS NOT NULL AND a.created_at = p_before AND a.id < p_before_id)
    )
    AND (
      (a."table" = 'gradebooks' AND COALESCE((a.new->>'id')::bigint, (a.old->>'id')::bigint) = p_gradebook_id)
      OR (a."table" <> 'gradebooks' AND COALESCE((a.new->>'gradebook_id')::bigint, (a.old->>'gradebook_id')::bigint) = p_gradebook_id)
    )
  ORDER BY a.created_at DESC, a.id DESC
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.gradebook_config_audit_history(bigint, integer, timestamptz, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gradebook_config_audit_history(bigint, integer, timestamptz, bigint) TO authenticated, service_role;

COMMENT ON FUNCTION public.gradebook_config_audit_history(bigint, integer, timestamptz, bigint) IS
  'Returns recent configuration audit log rows (gradebooks, gradebook_columns, gradebook_column_groups, gradebook_topics) for a gradebook. Requires manage_gradebook capability in the gradebook''s class.';
