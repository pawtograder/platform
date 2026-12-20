/**
 * The client's view of an Auto-extract job (#1445).
 *
 * Auto-extract used to be one HTTP request, so the editor only had "worked" or "failed". Kong cut
 * that request off at 60s and the instructor got a bare 504 with no message. The run is now a job
 * row the editor polls, and these two functions decide what the editor does with it: whether a run
 * is still going (which disables the button and keeps the poll alive) and what the progress line
 * says.
 *
 * The states that matter are the ones a long run passes through, including the gap at the start
 * where the worker has claimed the job but not yet counted the pages.
 */
import {
  discoveredJobPlan,
  isLive,
  isStale,
  progressLabel,
  STALE_JOB_MS,
  type ExtractionJob
} from "@/lib/exam/examExtraction";

function job(over: Partial<ExtractionJob>): ExtractionJob {
  return {
    id: 1,
    exam_id: 1,
    status: "queued",
    groups_total: null,
    groups_done: 0,
    result: null,
    error: null,
    created_at: "2026-12-01T00:00:00Z",
    started_at: null,
    template_page_ids: [10, 11],
    ...over
  };
}

const NOW = Date.parse("2026-12-01T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("isLive", () => {
  it("treats queued and running as live", () => {
    // Both keep the poll going and the Auto-extract button disabled, so a second click cannot
    // start another paid run.
    expect(isLive(job({ status: "queued" }))).toBe(true);
    expect(isLive(job({ status: "running" }))).toBe(true);
  });

  it("treats succeeded and failed as finished", () => {
    expect(isLive(job({ status: "succeeded" }))).toBe(false);
    expect(isLive(job({ status: "failed" }))).toBe(false);
  });
});

describe("progressLabel", () => {
  it("says the job is waiting before a worker picks it up", () => {
    expect(progressLabel(job({ status: "queued" }))).toBe("Queued…");
  });

  it("does not claim progress it cannot count yet", () => {
    // The worker sets status to running when it claims the job, and groups_total only after it
    // has loaded the template pages. In that window "0 of 0 done" would read as a finished run,
    // and "0 of null" would render the word null.
    expect(progressLabel(job({ status: "running", groups_total: null }))).toBe("Reading the template…");
    expect(progressLabel(job({ status: "running", groups_total: 0 }))).toBe("Reading the template…");
  });

  it("counts page groups once the worker knows how many there are", () => {
    // The 4-page template from the report is two groups.
    expect(progressLabel(job({ status: "running", groups_total: 2, groups_done: 1 }))).toBe(
      "Reading the template… 1 of 2 page group(s) done"
    );
  });

  it("says nothing once the job has finished", () => {
    // A finished job is reported by the import toast or the failure alert, not by this line.
    expect(progressLabel(job({ status: "succeeded", groups_total: 2, groups_done: 2 }))).toBe("");
    expect(progressLabel(job({ status: "failed", groups_total: 2, groups_done: 2 }))).toBe("");
  });
});

describe("isStale", () => {
  // The editor disables Auto-extract while a job is live. If a worker dies after claiming one,
  // that row stays live forever, and the only code that clears it -- the reclaim inside
  // enqueue_exam_template_extraction -- is reached by pressing the button that is now disabled.
  // isStale is what breaks that deadlock, so it has to agree with the SQL exactly.
  it("measures from when a worker claimed the job, not from when it was queued", () => {
    // The bug this replaced: a job queued during a backlog and claimed much later was called dead
    // on created_at while its worker was still calling Gemini. Failing a live job is the worse
    // error, because the partial unique index stops covering a failed row and the next enqueue
    // starts a second paid extraction for the same exam.
    const claimedJustNow = job({
      status: "running",
      created_at: ago(55 * 60 * 1000),
      started_at: ago(30 * 1000)
    });
    expect(isStale(claimedJustNow, NOW)).toBe(false);
  });

  it("calls a claimed job dead once it goes quiet for the whole window", () => {
    expect(isStale(job({ status: "running", started_at: ago(STALE_JOB_MS + 1000) }), NOW)).toBe(true);
    expect(isStale(job({ status: "running", started_at: ago(STALE_JOB_MS - 1000) }), NOW)).toBe(false);
  });

  it("falls back to created_at while nothing has claimed the job", () => {
    // A queued job no worker ever picked up: a dead-lettered message, or a worker that never ran.
    // started_at is still null, so the only clock available is when it was queued.
    expect(isStale(job({ status: "queued", created_at: ago(STALE_JOB_MS + 1000) }), NOW)).toBe(true);
    expect(isStale(job({ status: "queued", created_at: ago(60 * 1000) }), NOW)).toBe(false);
  });

  it("never calls a finished job stale", () => {
    // succeeded and failed are terminal. Nothing is waiting on them, so there is nothing to break
    // out of, and reporting them as stale would put a "stopped responding" warning on a good run.
    for (const status of ["succeeded", "failed"] as const) {
      expect(isStale(job({ status, started_at: ago(STALE_JOB_MS * 10) }), NOW)).toBe(false);
    }
  });

  it("treats an unparseable timestamp as not stale", () => {
    // Guessing "dead" on a value we cannot read would hand the instructor a second paid run.
    expect(isStale(job({ status: "running", started_at: "not a date" }), NOW)).toBe(false);
  });
});

// The shape the worker stores on a succeeded job. Contents do not matter here: these tests are
// about whether the editor is allowed to apply it at all, not about what it applies.
const RESULT = { questions: [], regions: [] };

describe("a run the editor found rather than started (#1445)", () => {
  // The hole this closes: the mount lookup used to record only *finished* runs as already
  // imported. A run still going when the editor reopened was left eligible, so when the poll saw
  // it succeed the import effect applied it with no confirmation. importProposal rebuilds the
  // tree with correct_answer: null and grading_tolerance: null, and the save path writes every
  // column, so the next save wrote those NULLs over answer keys the instructor had saved after
  // the run started. Same data loss as the reopen-after-finish case, reached mid-run instead.
  it("never lets a discovered run import itself, in any state", () => {
    for (const status of ["queued", "running", "succeeded", "failed"] as const) {
      expect(discoveredJobPlan({ status, result: RESULT }).suppressAutoImport).toBe(true);
    }
  });

  it("suppresses the automatic import for a run that is still going", () => {
    // The one that fails if the decision is keyed off isLive again. A live run is precisely the
    // case the editor cannot tell apart later: it finishes under the poll looking exactly like a
    // run started from the button, which has already passed confirmReplacesAnswerKey.
    expect(discoveredJobPlan({ status: "running", result: null }).suppressAutoImport).toBe(true);
    expect(discoveredJobPlan({ status: "queued", result: null }).suppressAutoImport).toBe(true);
  });

  it("offers a run that had already succeeded when the editor opened", () => {
    expect(discoveredJobPlan({ status: "succeeded", result: RESULT }).offerNow).toBe(true);
  });

  it("offers nothing for a run that has not produced a result", () => {
    // A live run has nothing to offer yet; the editor offers it when the poll sees it succeed.
    // A failed run has nothing to offer at all, and a succeeded row with no result is a worker
    // that wrote a terminal status without its payload: importing undefined would empty the tree.
    expect(discoveredJobPlan({ status: "running", result: null }).offerNow).toBe(false);
    expect(discoveredJobPlan({ status: "queued", result: null }).offerNow).toBe(false);
    expect(discoveredJobPlan({ status: "failed", result: null }).offerNow).toBe(false);
    expect(discoveredJobPlan({ status: "succeeded", result: null }).offerNow).toBe(false);
  });
});
