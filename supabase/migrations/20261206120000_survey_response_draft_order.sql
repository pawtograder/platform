-- Keep a page's survey saves in order on the server (#977, CodeRabbit on #1186).
--
-- The student survey page sends one autosave at a time, but when the page is hidden or unloaded it
-- sends the newest answers at once with keepalive, while an older save may still be on the wire.
-- The two requests can reach the database in either order. If the older one commits last, it
-- overwrites the student's final answers, and the page is gone, so nothing resends them.
--
-- The page now tags each write with a random id for the page session (draft_session) and the edit
-- count of the snapshot it carries (draft_seq). A write from the same session with a lower count
-- than the stored one is older than what the row already holds, so the trigger keeps the stored
-- row. The request still succeeds and returns the stored row, so the page's queue moves on to its
-- newest snapshot instead of retrying the stale one.
--
-- Only writes from the same page session are compared. A different session (another tab, another
-- device, a reload) always writes, as before: comparing counts across sessions would need clocks
-- that agree, and a slow clock would silently drop real edits. Rows written without the columns
-- (older clients, staff tools, the grading paths) are never refused.

alter table public.survey_responses
  add column if not exists draft_session uuid,
  add column if not exists draft_seq bigint;

comment on column public.survey_responses.draft_session is
  'Random id of the student page session that last wrote this row. Used with draft_seq to drop late, older writes from that session.';
comment on column public.survey_responses.draft_seq is
  'Edit count, within draft_session, of the answers stored in this row.';

create or replace function public.survey_response_keep_newest_draft()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if new.draft_session is not null
     and new.draft_session = old.draft_session
     and new.draft_seq is not null
     and old.draft_seq is not null
     and new.draft_seq < old.draft_seq then
    -- Older than the stored answers from the same page: keep the row as it is.
    return old;
  end if;
  return new;
end;
$$;

comment on function public.survey_response_keep_newest_draft() is
  'BEFORE UPDATE on survey_responses: a write from the same page session (draft_session) carrying an older edit count (draft_seq) than the stored row leaves the row unchanged.';

-- BEFORE triggers fire in name order. This one sorts after set_survey_submitted_at_trigger, whose
-- change to NEW is discarded with the rest of a dropped write, and before
-- survey_response_no_unsubmit_trigger, which then sees NEW = OLD and doesn't fire. Only
-- update_survey_responses_updated_at still acts on a dropped write: it bumps updated_at.
drop trigger if exists survey_response_keep_newest_draft_trigger on public.survey_responses;
create trigger survey_response_keep_newest_draft_trigger
  before update on public.survey_responses
  for each row
  execute function public.survey_response_keep_newest_draft();
