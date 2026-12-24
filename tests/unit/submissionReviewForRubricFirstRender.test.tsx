import { render, waitFor } from "@testing-library/react";
import * as React from "react";

jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({}) }));
jest.mock("@/hooks/useCourseController", () => ({ useCourseController: () => ({}) }));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({}),
  useCapabilityOnceLoaded: () => false,
  useIsReadOnly: () => false
}));

import { SubmissionContext, useSubmissionReviewForRubric, useSubmissionReviewsLoaded } from "@/hooks/useSubmission";

const review = { id: 5, submission_id: 2, rubric_id: 9, released: true };

function controllerWith(table: Record<string, unknown>) {
  return { submissionController: { submission: { id: 2 }, submission_reviews: table } } as unknown as React.ContextType<
    typeof SubmissionContext
  >;
}

function loadedTable() {
  return {
    rows: [review],
    ready: true,
    readyPromise: Promise.resolve(),
    list: () => ({ unsubscribe: () => {}, data: [review] }),
    getById: () => ({ unsubscribe: () => {}, data: review })
  };
}

describe("useSubmissionReviewForRubric", () => {
  it("has a loaded review on the first render, so the sidebar never flashes the criterion's worth", () => {
    const seen: (number | undefined)[] = [];
    function Probe() {
      seen.push(useSubmissionReviewForRubric(9)?.id);
      return null;
    }
    render(
      <SubmissionContext.Provider value={controllerWith(loadedTable())}>
        <Probe />
      </SubmissionContext.Provider>
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((id) => id === 5)).toBe(true);
  });
});

describe("useSubmissionReviewsLoaded", () => {
  it("is false until the reviews table is ready, then true", async () => {
    let resolve!: () => void;
    const table = {
      ...loadedTable(),
      rows: [],
      ready: false,
      readyPromise: new Promise<void>((r) => (resolve = r))
    };
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useSubmissionReviewsLoaded());
      return null;
    }
    render(
      <SubmissionContext.Provider value={controllerWith(table)}>
        <Probe />
      </SubmissionContext.Provider>
    );
    expect(seen[seen.length - 1]).toBe(false);
    table.ready = true;
    resolve();
    await waitFor(() => expect(seen[seen.length - 1]).toBe(true));
  });

  it("is true outside a submission, where there is nothing to wait for", () => {
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useSubmissionReviewsLoaded());
      return null;
    }
    render(<Probe />);
    expect(seen).toEqual([true]);
  });
});
