import { Database } from "@/utils/supabase/SupabaseTypes";
import { SupabaseClient } from "@supabase/supabase-js";

/**
 * Code-walk grading state for the assignment grade export.
 *
 * Code walks are reviews on a rubric with review_round = 'code-walk'. They are released separately
 * from the grading review (see release_code_walk_reviews_for_assignment), so the submissions table
 * shows their state in its own column. The grade export did not include it, so an instructor could
 * not get a downloadable list of students whose code walks were not yet graded or released.
 */

export type CodeWalkStatus =
  | "no_submission"
  | "no_code_walk_review"
  | "not_started"
  | "in_progress"
  | "completed_not_released"
  | "released"
  | "released_not_completed";

export type CodeWalkRubric = { id: number; name: string };

export type CodeWalkReviewState = {
  review_id: number;
  rubric_id: number;
  submission_id: number;
  completed_at: string | null;
  completed_by: string | null;
  released: boolean;
  score: number;
  comment_count: number;
  comment_author_ids: string[];
};

export type CodeWalkExportCell = {
  status: CodeWalkStatus;
  score: number | null;
  completed_by: string;
  completed_at: string;
  released: boolean | null;
  comment_authors: string;
};

/**
 * in_progress means a grader has applied at least one rubric comment but not completed the review.
 * not_started means the review exists with no rubric comments yet.
 */
export function codeWalkStatus(
  submission_id: number | null | undefined,
  review: CodeWalkReviewState | undefined
): CodeWalkStatus {
  if (submission_id === null || submission_id === undefined) return "no_submission";
  if (!review) return "no_code_walk_review";
  if (review.released) return review.completed_at ? "released" : "released_not_completed";
  if (review.completed_at) return "completed_not_released";
  if (review.comment_count > 0) return "in_progress";
  return "not_started";
}

export function codeWalkExportCell(
  submission_id: number | null | undefined,
  review: CodeWalkReviewState | undefined,
  profileName: (profile_id: string) => string
): CodeWalkExportCell {
  const status = codeWalkStatus(submission_id, review);
  return {
    status,
    score: review ? review.score : null,
    completed_by: review?.completed_by ? profileName(review.completed_by) : "",
    completed_at: review?.completed_at ?? "",
    released: review ? review.released : null,
    comment_authors: review
      ? [...new Set(review.comment_author_ids.map(profileName))].sort((a, b) => a.localeCompare(b)).join("; ")
      : ""
  };
}

/**
 * Column-name prefix: plain "code_walk" for the usual single rubric; otherwise the rubric name and
 * id. Rubric names are not unique, so the id keeps every rubric's CSV columns separate.
 */
export function codeWalkColumnPrefix(rubric: CodeWalkRubric, rubricCount: number): string {
  return rubricCount === 1 ? "code_walk" : `code_walk (${rubric.name} #${rubric.id})`;
}

const PAGE_SIZE = 1000;
// Review ids go in the query string; keep each request well under the ingress header limit.
const ID_CHUNK_SIZE = 150;

/**
 * Keyset pagination on id: each page asks for ids above the last one seen, so rows deleted or
 * inserted between requests cannot shift later rows past the cursor the way offsets would.
 * `page` must order by id ascending and limit to PAGE_SIZE.
 */
async function fetchAllById<T extends { id: number }>(
  page: (afterId: number) => PromiseLike<{ data: T[] | null; error: unknown }>
): Promise<T[]> {
  const rows: T[] = [];
  for (let afterId = 0; ; ) {
    const { data, error } = await page(afterId);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) return rows;
    afterId = data[data.length - 1].id;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Loads the code-walk rubrics of an assignment and, for each, the review of every given active
 * submission, keyed `${rubric_id}:${submission_id}`. Returns no rubrics when the assignment has none.
 */
export async function fetchCodeWalkReviewStates({
  supabase,
  assignment_id,
  active_submission_ids
}: {
  supabase: SupabaseClient<Database>;
  assignment_id: number;
  active_submission_ids: Set<number>;
}): Promise<{
  rubrics: CodeWalkRubric[];
  reviews: Map<string, CodeWalkReviewState>;
  profileNames: Map<string, string>;
}> {
  const { data: rubricRows, error: rubricError } = await supabase
    .from("rubrics")
    .select("id, name")
    .eq("assignment_id", assignment_id)
    .eq("review_round", "code-walk")
    .order("id");
  if (rubricError) throw rubricError;
  const rubrics = rubricRows ?? [];
  const reviews = new Map<string, CodeWalkReviewState>();
  const profileNames = new Map<string, string>();
  if (rubrics.length === 0) return { rubrics, reviews, profileNames };

  const reviewRows = await fetchAllById((afterId) =>
    supabase
      .from("submission_reviews")
      .select("id, rubric_id, submission_id, completed_at, completed_by, released, total_score, tweak")
      .in(
        "rubric_id",
        rubrics.map((r) => r.id)
      )
      .gt("id", afterId)
      .order("id")
      .limit(PAGE_SIZE)
  );
  const byId = new Map<number, CodeWalkReviewState>();
  for (const r of reviewRows) {
    if (!active_submission_ids.has(r.submission_id)) continue;
    const state: CodeWalkReviewState = {
      review_id: r.id,
      rubric_id: r.rubric_id,
      submission_id: r.submission_id,
      completed_at: r.completed_at,
      completed_by: r.completed_by,
      released: r.released,
      score: (r.total_score ?? 0) + (r.tweak ?? 0),
      comment_count: 0,
      comment_author_ids: []
    };
    byId.set(r.id, state);
    reviews.set(`${r.rubric_id}:${r.submission_id}`, state);
  }

  const tables = ["submission_comments", "submission_file_comments", "submission_artifact_comments"] as const;
  for (const ids of chunk([...byId.keys()], ID_CHUNK_SIZE)) {
    for (const table of tables) {
      // Only rubric comments count as grading: an annotation without a rubric check does not move a
      // review out of not_started, and its author is not listed.
      const comments = await fetchAllById((afterId) =>
        supabase
          .from(table)
          .select("id, submission_review_id, author")
          .in("submission_review_id", ids)
          .is("deleted_at", null)
          .not("rubric_check_id", "is", null)
          .gt("id", afterId)
          .order("id")
          .limit(PAGE_SIZE)
      );
      for (const c of comments) {
        const state = c.submission_review_id === null ? undefined : byId.get(c.submission_review_id);
        if (!state) continue;
        state.comment_count += 1;
        state.comment_author_ids.push(c.author);
      }
    }
  }

  const profileIds = new Set<string>();
  for (const state of byId.values()) {
    if (state.completed_by) profileIds.add(state.completed_by);
    for (const author of state.comment_author_ids) profileIds.add(author);
  }
  for (const ids of chunk([...profileIds], ID_CHUNK_SIZE)) {
    const { data, error } = await supabase.from("profiles").select("id, name").in("id", ids);
    if (error) throw error;
    for (const p of data ?? []) profileNames.set(p.id, p.name || p.id);
  }
  return { rubrics, reviews, profileNames };
}
