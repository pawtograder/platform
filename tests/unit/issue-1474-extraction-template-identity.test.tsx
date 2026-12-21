/**
 * Extraction jobs must be tied to the template pages they were drawn from (#1474).
 *
 * Replacing an exam template upserts the same exam row and deletes/reinserts exam_template_pages
 * with new identity ids. Without pinning jobs to template_page_ids, a job that succeeded before
 * the replacement (or finished after it) can still be offered and imported onto the new template's
 * pages even when the page counts match.
 */
import { render, screen, waitFor, act } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import RegionEditor from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/RegionEditor";
import { toaster } from "@/components/ui/toaster";
import {
  isLegacyUnpinnedJob,
  jobMatchesTemplate,
  templatePageIdsOf,
  type ExtractionJob
} from "@/lib/exam/examExtraction";

const OLD_TEMPLATE_PAGES = [
  { id: 101, page_number: 1, image_path: "classes/1/exams/3/template/page-1.png", width: 850, height: 1100 },
  { id: 102, page_number: 2, image_path: "classes/1/exams/3/template/page-2.png", width: 850, height: 1100 }
];
const NEW_TEMPLATE_PAGES = [
  { id: 201, page_number: 1, image_path: "classes/1/exams/3/template/page-1.png", width: 850, height: 1100 },
  { id: 202, page_number: 2, image_path: "classes/1/exams/3/template/page-2.png", width: 850, height: 1100 }
];

let currentTemplatePages = NEW_TEMPLATE_PAGES;
let mockedLatestJob: ExtractionJob | null = null;
let mockedFetchedJob: ExtractionJob | null = null;

function makeJob(over: Partial<ExtractionJob> = {}): ExtractionJob {
  return {
    id: 7,
    exam_id: 3,
    status: "succeeded",
    groups_total: 1,
    groups_done: 1,
    result: {
      questions: [{ client_id: "q1", level: 1, ordinal: 0, label: "STALE PROPOSED QUESTION" }],
      regions: []
    },
    error: null,
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    template_page_ids: [101, 102],
    ...over
  };
}

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }) }) },
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      const rows = table === "exam_template_pages" ? currentTemplatePages : [];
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
  saveExamStructure: async () => ({ rubric: null, rubricError: null })
}));

jest.mock("@/lib/exam/examExtraction", () => {
  const actual = jest.requireActual("@/lib/exam/examExtraction");
  return {
    ...actual,
    latestExtractionJob: jest.fn(async () => mockedLatestJob),
    startTemplateExtraction: jest.fn(async () => 42),
    fetchExtractionJob: jest.fn(async () => mockedFetchedJob)
  };
});

/** Minimal Supabase double for exercising the real latestExtractionJob query logic. */
function fakeSupabaseForLatest(opts: {
  pages: Array<{ id: number; page_number: number }>;
  job: ExtractionJob | null;
}): SupabaseClient<Database> {
  return {
    from: (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "order", "limit"]) builder[m] = () => builder;
      builder.maybeSingle = async () => ({
        data: table === "exam_template_extraction_jobs" ? opts.job : null,
        error: null
      });
      builder.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: table === "exam_template_pages" ? opts.pages : [], error: null }).then(resolve);
      return builder;
    }
  } as unknown as SupabaseClient<Database>;
}

describe("template identity helpers (#1474)", () => {
  it("orders template page ids by page_number, then id", () => {
    expect(
      templatePageIdsOf([
        { id: 30, page_number: 2 },
        { id: 10, page_number: 1 },
        { id: 20, page_number: 2 }
      ])
    ).toEqual([10, 20, 30]);
  });

  it("matches only identical non-empty template page id sequences", () => {
    expect(jobMatchesTemplate({ template_page_ids: [101, 102] }, [101, 102])).toBe(true);
    // Same page count, different page ids (template replaced).
    expect(jobMatchesTemplate({ template_page_ids: [101, 102] }, [201, 202])).toBe(false);
    // Different order or length.
    expect(jobMatchesTemplate({ template_page_ids: [102, 101] }, [101, 102])).toBe(false);
    expect(jobMatchesTemplate({ template_page_ids: [101] }, [101, 102])).toBe(false);
    // Legacy/unpinned jobs or empty templates never match.
    expect(jobMatchesTemplate({ template_page_ids: null }, [101, 102])).toBe(false);
    expect(jobMatchesTemplate({ template_page_ids: [] }, [])).toBe(false);
    expect(isLegacyUnpinnedJob({ template_page_ids: null })).toBe(true);
    expect(isLegacyUnpinnedJob({ template_page_ids: [] })).toBe(true);
    expect(isLegacyUnpinnedJob({ template_page_ids: [101] })).toBe(false);
  });

  it("real latestExtractionJob ignores succeeded jobs from a previous template or legacy null rows", async () => {
    const actual = jest.requireActual<typeof import("@/lib/exam/examExtraction")>("@/lib/exam/examExtraction");
    const oldJob = makeJob({ template_page_ids: [101, 102] });
    const legacyJob = makeJob({ template_page_ids: null });
    const currentJob = makeJob({ id: 9, template_page_ids: [201, 202] });

    const staleClient = fakeSupabaseForLatest({ pages: NEW_TEMPLATE_PAGES, job: oldJob });
    expect(await actual.latestExtractionJob(staleClient, 3)).toBeNull();

    const legacyClient = fakeSupabaseForLatest({ pages: NEW_TEMPLATE_PAGES, job: legacyJob });
    expect(await actual.latestExtractionJob(legacyClient, 3)).toBeNull();

    const freshClient = fakeSupabaseForLatest({ pages: NEW_TEMPLATE_PAGES, job: currentJob });
    expect(await actual.latestExtractionJob(freshClient, 3)).toEqual(currentJob);
  });
});

describe("RegionEditor rejects extraction results from a previous template (#1474)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    currentTemplatePages = NEW_TEMPLATE_PAGES;
    mockedLatestJob = null;
    mockedFetchedJob = null;
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("does not offer a recovered job whose template_page_ids do not match the loaded template", async () => {
    // Even if latestExtractionJob returned an old-template job before the replacement landed,
    // once RegionEditor loads the new template pages [201, 202], the stale offer is dropped.
    mockedLatestJob = makeJob({ template_page_ids: [101, 102] });

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Save structure/i })).toBeEnabled());
    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("STALE PROPOSED QUESTION")).not.toBeInTheDocument();
  });

  it("drops an offered recovered job when a reload reveals the template was replaced", async () => {
    // Editor initially loads template A ([101, 102]) and offers its succeeded job.
    currentTemplatePages = OLD_TEMPLATE_PAGES;
    mockedLatestJob = makeJob({ template_page_ids: [101, 102] });

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled());

    // Another tab replaces the template with [201, 202], and a save triggers a reload here.
    currentTemplatePages = NEW_TEMPLATE_PAGES;
    await act(async () => {
      screen.getByRole("button", { name: /Save structure/i }).click();
    });

    await waitFor(() => expect(screen.getByRole("button", { name: /Save structure/i })).toBeEnabled());
    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();
  });

  it("refuses to auto-import a job whose template_page_ids do not match the loaded template", async () => {
    currentTemplatePages = NEW_TEMPLATE_PAGES;
    mockedLatestJob = null;
    mockedFetchedJob = makeJob({ id: 42, status: "succeeded", template_page_ids: [101, 102] });

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    expect(screen.queryByDisplayValue("STALE PROPOSED QUESTION")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();
  });

  it("does not re-offer a recovered proposal after importing and saving", async () => {
    currentTemplatePages = OLD_TEMPLATE_PAGES;
    mockedLatestJob = makeJob({ template_page_ids: [101, 102] });

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled());
    await act(async () => {
      screen.getByRole("button", { name: /Import proposed structure/i }).click();
    });
    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();

    await act(async () => {
      screen.getByRole("button", { name: /Save structure/i }).click();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /Save structure/i })).toBeEnabled());
    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();
  });

  it("reports a template mismatch discovered during retry polling", async () => {
    jest.useFakeTimers();
    currentTemplatePages = NEW_TEMPLATE_PAGES;
    mockedLatestJob = null;
    const examExtraction = jest.requireMock("@/lib/exam/examExtraction") as {
      fetchExtractionJob: jest.Mock;
    };
    examExtraction.fetchExtractionJob
      .mockRejectedValueOnce(new Error("502 Bad Gateway"))
      .mockResolvedValueOnce(makeJob({ id: 42, status: "running", template_page_ids: [101, 102] }));

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());
    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });
    expect(screen.getByText(/Auto-extract is running/i)).toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.queryByText(/Auto-extract is running/i)).not.toBeInTheDocument());
    expect(toaster.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Template changed"
      })
    );
  });

  it("revalidates template pages on click so a cross-tab replacement blocks importing a stale recovered proposal", async () => {
    currentTemplatePages = OLD_TEMPLATE_PAGES;
    mockedLatestJob = makeJob({ template_page_ids: [101, 102] });

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled());

    // Another tab replaces the template without reloading this editor.
    currentTemplatePages = NEW_TEMPLATE_PAGES;

    await act(async () => {
      screen.getByRole("button", { name: /Import proposed structure/i }).click();
    });

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument()
    );
    expect(screen.queryByDisplayValue("STALE PROPOSED QUESTION")).not.toBeInTheDocument();
    expect(toaster.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Template changed"
      })
    );
  });

  it("revalidates template pages before automatic import so a cross-tab replacement after success cannot import stale coordinates", async () => {
    jest.useFakeTimers();
    currentTemplatePages = OLD_TEMPLATE_PAGES;
    mockedLatestJob = null;
    const examExtraction = jest.requireMock("@/lib/exam/examExtraction") as {
      fetchExtractionJob: jest.Mock;
    };
    examExtraction.fetchExtractionJob
      .mockResolvedValueOnce(makeJob({ id: 42, status: "running", result: null, template_page_ids: [101, 102] }))
      .mockResolvedValueOnce(makeJob({ id: 42, status: "succeeded", template_page_ids: [101, 102] }));

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());
    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    // Job succeeds on the old template, and another tab replaces the template before this tab polls.
    currentTemplatePages = NEW_TEMPLATE_PAGES;
    await act(async () => {
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(toaster.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Template changed"
        })
      )
    );
    expect(screen.queryByDisplayValue("STALE PROPOSED QUESTION")).not.toBeInTheDocument();
  });

  it("reports a pre-deploy unpinned job (template_page_ids: null) accurately instead of claiming the template was replaced", async () => {
    currentTemplatePages = NEW_TEMPLATE_PAGES;
    mockedLatestJob = null;
    const examExtraction = jest.requireMock("@/lib/exam/examExtraction") as {
      fetchExtractionJob: jest.Mock;
    };
    examExtraction.fetchExtractionJob.mockResolvedValueOnce(
      makeJob({ id: 42, status: "running", result: null, template_page_ids: null })
    );

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());
    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    await waitFor(() =>
      expect(toaster.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Auto-extract needs to be re-run",
          description: expect.stringMatching(/template-version tracking/i)
        })
      )
    );
  });
});
