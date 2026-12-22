/**
 * The editor must not replace its question tree before the saved one has loaded (#1445).
 *
 * `confirmReplacesAnswerKey` counts saved questions out of `questions`. While the structure load
 * is still in flight that array is empty, so the count is zero, the confirmation never appears,
 * and an import goes through unasked. Worse, the load then lands and calls `setQuestions`, so the
 * instructor is told a proposal was imported and is then looking at the saved tree instead. A save
 * after either half of that writes `correct_answer: null` over answer keys they had saved.
 *
 * The same window reopens on every save, because saving bumps `reloadKey` and starts another load.
 * `hydrated` cannot see that: it only says some load finished once.
 *
 * This renders the real editor and holds the last query of the load open, which is the only way to
 * observe the window. The #1271 tests stub this component out precisely because it loads pages,
 * questions, regions and signed URLs before it renders, so those mocks live here.
 */
import { render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import RegionEditor from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/RegionEditor";

// Held open by the test: the load cannot finish until this resolves.
let releaseRegions: (() => void) | undefined;
const regionsPending = new Promise<void>((resolve) => {
  releaseRegions = resolve;
});

const QUESTION_WITH_ANSWER_KEY = {
  id: 1,
  parent_id: null,
  level: 1,
  ordinal: 0,
  label: "Q1",
  prompt: "",
  answer_type: "short_answer",
  choices: [],
  points: 5,
  correct_answer: "42",
  grading_tolerance: null
};

const TEMPLATE_PAGE = {
  id: 101,
  page_number: 1,
  image_path: "classes/1/exams/3/template/page-1.png",
  width: 850,
  height: 1100
};

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }) }) },
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      const rows =
        table === "exam_questions"
          ? [QUESTION_WITH_ANSWER_KEY]
          : table === "exam_template_pages"
            ? [TEMPLATE_PAGE]
            : [];
      // Every builder method returns the thenable itself, so any chain of .select/.eq/.order
      // the editor uses resolves to the same payload.
      const result: Record<string, unknown> = { data: rows, error: null, count: 0 };
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "order", "in", "limit"]) {
        builder[m] = () => builder;
      }
      builder.single = async () => ({ data: { delivery_mode: "paper" }, error: null });
      builder.maybeSingle = async () => ({ data: null, error: null });
      builder.then = (resolve: (v: unknown) => unknown) => {
        if (table === "exam_question_regions") return regionsPending.then(() => resolve(result));
        return Promise.resolve(result).then(resolve);
      };
      return builder;
    }
  })
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { error: jest.fn(), success: jest.fn(), info: jest.fn() }
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));

// A run that finished while the editor was closed, so the recovered-import button is on screen
// for the whole test. It must stay disabled until the saved structure is there to compare against.
jest.mock("@/lib/exam/examExtraction", () => {
  const actual = jest.requireActual("@/lib/exam/examExtraction");
  return {
    ...actual,
    latestExtractionJob: async () => ({
      id: 7,
      exam_id: 3,
      status: "succeeded",
      groups_total: 1,
      groups_done: 1,
      result: { questions: [], regions: [] },
      error: null,
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      template_page_ids: [101]
    })
  };
});

function renderEditor() {
  render(
    <ChakraProvider value={defaultSystem}>
      <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
    </ChakraProvider>
  );
}

const byName = (name: RegExp) => screen.getByRole("button", { name });

describe("replacing the question tree before the saved one has loaded (#1445)", () => {
  it("keeps Save, Auto-extract and the recovered import shut until the load lands", async () => {
    renderEditor();

    // The recovered run is offered as soon as the lookup returns, which is before the load
    // finishes. That is the window: the alert is up and its button must not be usable yet.
    const importButton = await screen.findByRole("button", { name: /Import proposed structure/i });
    expect(importButton).toBeDisabled();
    expect(byName(/Auto-extract/i)).toBeDisabled();
    expect(byName(/Save structure/i)).toBeDisabled();

    releaseRegions?.();

    await waitFor(() => expect(byName(/Save structure/i)).toBeEnabled());
    expect(byName(/Auto-extract/i)).toBeEnabled();
    expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled();
  });
});
