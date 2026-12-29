-- Atomically increment surveys.version when an already-published survey is edited in place (QA J-5).
--
-- Surveys are edited in place so existing survey_responses and survey_assignments (which FK to
-- surveys.id) remain intact. Computing `version + 1` in the client races across concurrent editor
-- tabs and lets an older tab move `version` backwards; doing it in a BEFORE UPDATE trigger under
-- Postgres's row lock guarantees monotonic increments without changing status-only updates
-- (published -> closed), soft-deletes, or draft edits.

CREATE OR REPLACE FUNCTION public.increment_published_survey_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.status = 'published'::public.survey_status
     AND NEW.status = 'published'::public.survey_status
     AND NEW.deleted_at IS NULL
     AND (
       OLD.title IS DISTINCT FROM NEW.title
       OR OLD.description IS DISTINCT FROM NEW.description
       OR OLD.json IS DISTINCT FROM NEW.json
       OR OLD.allow_response_editing IS DISTINCT FROM NEW.allow_response_editing
       OR OLD.due_date IS DISTINCT FROM NEW.due_date
       OR OLD.available_at IS DISTINCT FROM NEW.available_at
       OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id
       OR OLD.assigned_to_all IS DISTINCT FROM NEW.assigned_to_all
       OR OLD.series_id IS DISTINCT FROM NEW.series_id
       OR OLD.series_ordinal IS DISTINCT FROM NEW.series_ordinal
       OR OLD.analytics_config IS DISTINCT FROM NEW.analytics_config
     )
  THEN
    -- Serialize version allocation per logical (class_id, survey_id) across sibling rows.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('increment_published_survey_version'),
      pg_catalog.hashtext(OLD.class_id::text || ':' || OLD.survey_id::text)
    );

    SELECT COALESCE(MAX(s.version), OLD.version) + 1
      INTO NEW.version
      FROM public.surveys s
     WHERE s.survey_id = OLD.survey_id
       AND s.class_id = OLD.class_id;
  ELSE
    -- Preserve OLD.version whenever no published edit increment applies so a stale
    -- client payload on a no-op, draft, close, or soft-delete update cannot regress version.
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.increment_published_survey_version() IS
  'BEFORE UPDATE trigger on public.surveys: atomically increments version when an already-published survey''s configuration or questions are updated in place.';

REVOKE ALL ON FUNCTION public.increment_published_survey_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_published_survey_version() TO service_role;

DROP TRIGGER IF EXISTS increment_published_survey_version_trigger ON public.surveys;

CREATE TRIGGER increment_published_survey_version_trigger
  BEFORE UPDATE ON public.surveys
  FOR EACH ROW
  EXECUTE FUNCTION public.increment_published_survey_version();
