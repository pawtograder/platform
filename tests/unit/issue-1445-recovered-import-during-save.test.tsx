/**
 * The recovered-import button must not apply a proposal while the save request is in flight
 * (#1445).
 *
 * `issue-1445-import-during-save.test.tsx` covers the automatic path: a run this editor started
 * that succeeds inside the save request. The import effect waits on `saving` for it. This covers
 * the same window reached by clicking instead, which is the path a run the editor only discovered
 * takes: it is offered in an alert and applied by `importRecoveredJob`.
 *
 * `structureReady` does not close that window. `save` sets `saving` first and only puts the load
 * back to "loading" once `saveExamStructure` returns, so for the whole length of the request the
 * editor still reports itself ready and the button stays live. An import there is applied, the
 * alert is dismissed, and then the reload the save starts calls `setQuestions` with the saved tree
 * and the proposal is gone. The instructor is told it was imported and is looking at the saved
 * structure.
 */
import { render, screen, waitFor, act } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import RegionEditor from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/RegionEditor";

const SAVED_LABEL = "SAVED QUESTION";
const PROPOSED_LABEL = "PROPOSED QUESTION";

type SaveResult = { rubric: null; rubricError: null };

// Held open by the test, so the editor sits inside `save`'s await for as long as it takes to
// press the recovered-import button.
let settleSave: (() => void) | undefined;
let savePending: Promise<SaveResult>;

function openSaveGate() {
  savePending = new Promise<SaveResult>((resolve) => {
    settleSave = () => resolve({ rubric: null, rubricError: null });
  });
}
openSaveGate();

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
      builder.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
      return builder;
    }
  })
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { error: jest.fn(), success: jest.fn(), warning: jest.fn(), info: jest.fn() }
}));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));

jest.mock("@/lib/exam/examClient", () => ({
  ...jest.requireActual("@/lib/exam/examClient"),
  saveExamStructure: () => savePending
}));

// A run that finished while the editor was closed. The mount lookup finds it, so it is offered in
// the alert rather than applied, and the recovered-import button is on screen for the whole test.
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
      result: { questions: [{ level: 1, ordinal: 0, label: PROPOSED_LABEL }], regions: [] },
      error: null,
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      template_page_ids: [101]
    })
  };
});

const button = (name: RegExp) => screen.getByRole("button", { name });
const importButton = () => button(/Import proposed structure/i);

describe("pressing the recovered import while the save request is open (#1445)", () => {
  beforeEach(() => {
    openSaveGate();
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("refuses the import until the save and its reload have both landed", async () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    // The mount load lands: the saved tree is on screen and the offer is live.
    await waitFor(() => expect(button(/Save structure/i)).toBeEnabled());
    expect(await screen.findByDisplayValue(SAVED_LABEL)).toBeInTheDocument();
    expect(importButton()).toBeEnabled();

    // Press Save. saveExamStructure never settles, so the editor stays inside the await. Hold the
    // element: once it is loading its text is a spinner, so it no longer answers to its own name.
    const saveButton = button(/Save structure/i);
    await act(async () => {
      saveButton.click();
    });
    await waitFor(() => expect(saveButton).toHaveAttribute("data-loading"));

    // The window. The editor still reports ready, but a reload is coming, so the offer must shut.
    expect(importButton()).toBeDisabled();

    // And the callback must refuse too, not only the button: pressing it changes nothing.
    await act(async () => {
      importButton().click();
    });
    expect(screen.queryByDisplayValue(PROPOSED_LABEL)).not.toBeInTheDocument();
    expect(screen.getByDisplayValue(SAVED_LABEL)).toBeInTheDocument();

    // The save lands and its reload runs. The offer is still there, and now it is usable.
    await act(async () => {
      settleSave?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(importButton()).toBeEnabled(), { timeout: 15_000 });

    await act(async () => {
      importButton().click();
    });
    await waitFor(() => expect(screen.getByDisplayValue(PROPOSED_LABEL)).toBeInTheDocument());
  }, 60_000);
});
