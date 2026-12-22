/**
 * A locally started Auto-extract run must not import while a save-triggered reload is in flight
 * (#1445).
 *
 * The earlier fix gated the three controls a person clicks: Save, Auto-extract and importing a
 * recovered run. It missed the one import that runs without a click. Start Auto-extract on a ready
 * editor, then save a label change: the save bumps `reloadKey`, the load effect goes back to
 * "loading", and if the run finishes in that window the import effect replaces the tree. The load
 * then lands and calls `setQuestions` with the saved tree, so the proposal disappears under a
 * toast that said it had been imported.
 *
 * The run is also recorded in `importedJobs` only when the import actually runs, so a run that is
 * held back here is applied once the load lands rather than marked done and silently dropped.
 * Both halves are asserted below.
 */
import { render, screen, waitFor, act } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import RegionEditor from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/RegionEditor";

const SAVED_LABEL = "SAVED QUESTION";
const PROPOSED_LABEL = "PROPOSED QUESTION";

// Load 1 (mount) resolves at once. Load 2 (after Save) is held open by the test.
let regionsCalls = 0;
let releaseReload: (() => void) | undefined;
const reloadHeld = new Promise<void>((resolve) => {
  releaseReload = resolve;
});

const savedQuestion = {
  id: 1,
  parent_id: null,
  level: 1,
  ordinal: 0,
  label: SAVED_LABEL,
  prompt: "",
  answer_type: "short_answer",
  choices: [],
  points: 5,
  correct_answer: "42",
  grading_tolerance: null
};

const templatePage = {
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
      const rows = table === "exam_questions" ? [savedQuestion] : table === "exam_template_pages" ? [templatePage] : [];
      const result: Record<string, unknown> = { data: rows, error: null, count: 0 };
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "order", "in", "limit"]) builder[m] = () => builder;
      builder.single = async () => ({ data: { delivery_mode: "paper" }, error: null });
      builder.maybeSingle = async () => ({ data: null, error: null });
      builder.then = (resolve: (v: unknown) => unknown) => {
        if (table === "exam_question_regions") {
          regionsCalls += 1;
          // The second read is the reload the save kicked off. Hold it open.
          if (regionsCalls >= 2) return reloadHeld.then(() => resolve(result));
        }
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

jest.mock("@/lib/exam/examClient", () => ({
  ...jest.requireActual("@/lib/exam/examClient"),
  saveExamStructure: async () => ({ rubric: null, rubricError: null })
}));

// Nothing discovered at mount, so this run is one the editor started: the automatic path.
// It is running when Auto-extract returns, then succeeds on the next poll.
let jobStatus: "running" | "succeeded" = "running";
const job = () => ({
  id: 42,
  exam_id: 3,
  status: jobStatus,
  groups_total: 1,
  groups_done: jobStatus === "succeeded" ? 1 : 0,
  result:
    jobStatus === "succeeded" ? { questions: [{ level: 1, ordinal: 0, label: PROPOSED_LABEL }], regions: [] } : null,
  error: null,
  created_at: new Date().toISOString(),
  started_at: new Date().toISOString(),
  finished_at: null,
  template_page_ids: [101]
});

jest.mock("@/lib/exam/examExtraction", () => {
  const actual = jest.requireActual("@/lib/exam/examExtraction");
  return {
    ...actual,
    latestExtractionJob: async () => null,
    startTemplateExtraction: async () => 42,
    fetchExtractionJob: async () => job()
  };
});

const button = (name: RegExp) => screen.getByRole("button", { name });

describe("a locally started run finishing during a save-triggered reload (#1445)", () => {
  it("holds the import until the reload lands, then applies it", async () => {
    jest.spyOn(window, "confirm").mockReturnValue(true);

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    // Load 1 lands, so the controls open and the saved tree is on screen.
    await waitFor(() => expect(button(/Save structure/i)).toBeEnabled());
    expect(await screen.findByDisplayValue(SAVED_LABEL)).toBeInTheDocument();

    // Start the run, then save. The save bumps reloadKey and load 2 hangs.
    await act(async () => {
      button(/Auto-extract/i).click();
    });
    await act(async () => {
      button(/Save structure/i).click();
    });
    await waitFor(() => expect(regionsCalls).toBeGreaterThanOrEqual(2));

    // The run succeeds while that reload is still in flight.
    jobStatus = "succeeded";

    // Nothing may be imported yet: the load is about to overwrite whatever lands now.
    await new Promise((r) => setTimeout(r, 4000));
    expect(screen.queryByDisplayValue(PROPOSED_LABEL)).not.toBeInTheDocument();

    // Once the reload lands, the run is applied rather than forgotten.
    await act(async () => {
      releaseReload?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByDisplayValue(PROPOSED_LABEL)).toBeInTheDocument(), { timeout: 15_000 });
  }, 60_000);
});
