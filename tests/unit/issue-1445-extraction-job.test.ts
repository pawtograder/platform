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
import { isLive, progressLabel, type ExtractionJob } from "@/lib/exam/examExtraction";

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
    ...over
  };
}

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
