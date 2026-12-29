/**
 * A locally started Auto-extract run must not import while the save request itself is in flight
 * (#1445).
 *
 * `issue-1445-auto-import-reload.test.tsx` covers the reload window: once `save` bumps `reloadKey`
 * the load goes back to "loading" and the import effect waits. It does not cover the window before
 * that. `save` captures the tree, awaits `saveExamStructure`, and starts the reload only after that
 * call returns, so for the whole length of the request the editor still reports itself ready. A run
 * that succeeds there is imported and recorded in `importedJobs`, and the reload that follows calls
 * `setQuestions` with the saved tree. The proposal is gone and nothing will import it again.
 *
 * The second test is the other side of the gate. A save that fails never starts a reload, so a gate
 * that waited for one would hold the import forever. Releasing on `saving` alone is what makes the
 * failure path recover.
 */
import { render, screen, waitFor, act } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import RegionEditor from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/RegionEditor";

const SAVED_LABEL = "SAVED QUESTION";
const PROPOSED_LABEL = "PROPOSED QUESTION";

type SaveResult = { rubric: null; rubricError: null };

// The save request is held open by the test, so the editor sits inside `save`'s await.
let settleSave: (() => void) | undefined;
let failSave: (() => void) | undefined;
let savePending: Promise<SaveResult>;

function openSaveGate() {
  savePending = new Promise<SaveResult>((resolve, reject) => {
    settleSave = () => resolve({ rubric: null, rubricError: null });
    failSave = () => reject(new Error("save failed"));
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

// Nothing discovered at mount, so this run is one the editor started: the automatic path.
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

/** Mount a ready editor, start a run, press Save, and let the run succeed inside the request. */
async function runSucceedsDuringSave() {
  render(
    <ChakraProvider value={defaultSystem}>
      <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
    </ChakraProvider>
  );

  // The mount load lands, so the controls open and the saved tree is on screen.
  await waitFor(() => expect(button(/Save structure/i)).toBeEnabled());
  expect(await screen.findByDisplayValue(SAVED_LABEL)).toBeInTheDocument();

  await act(async () => {
    button(/Auto-extract/i).click();
  });
  // Press Save. saveExamStructure never settles, so the editor stays inside the await. Hold the
  // element: once it is loading its text is a spinner, so it no longer answers to its own name.
  const saveButton = button(/Save structure/i);
  await act(async () => {
    saveButton.click();
  });
  await waitFor(() => expect(saveButton).toHaveAttribute("data-loading"));

  // The run succeeds while the save request is still open.
  jobStatus = "succeeded";
  await new Promise((r) => setTimeout(r, 4000));
}

describe("a locally started run finishing while the save request is open (#1445)", () => {
  beforeEach(() => {
    jobStatus = "running";
    openSaveGate();
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("holds the import until the save and its reload have both landed", async () => {
    await runSucceedsDuringSave();

    // Nothing may be imported yet: the reload this save is about to start would discard it.
    expect(screen.queryByDisplayValue(PROPOSED_LABEL)).not.toBeInTheDocument();

    await act(async () => {
      settleSave?.();
      await Promise.resolve();
    });

    // The reload lands on its own here, and the run is applied rather than forgotten.
    await waitFor(() => expect(screen.getByDisplayValue(PROPOSED_LABEL)).toBeInTheDocument(), { timeout: 15_000 });
  }, 60_000);

  it("imports once a failed save releases the gate, rather than waiting for a reload", async () => {
    await runSucceedsDuringSave();

    expect(screen.queryByDisplayValue(PROPOSED_LABEL)).not.toBeInTheDocument();

    // The save throws. No reloadKey bump, so no reload is coming; the editor is still ready.
    await act(async () => {
      failSave?.();
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByDisplayValue(PROPOSED_LABEL)).toBeInTheDocument(), { timeout: 15_000 });
  }, 60_000);
});
