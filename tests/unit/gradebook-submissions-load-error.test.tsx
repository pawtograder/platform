/**
 * PostgREST errors are plain objects, and GradebookProvider passed them through String(), so a
 * student saw and heard "Error: [object Object]" under "Failed to Load Submissions".
 */
import { render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { GradebookProvider } from "@/hooks/useGradebook";

const mockFetchAllPages = jest.fn();

jest.mock("@/lib/TableController", () => ({
  __esModule: true,
  default: class {
    rows = [];
    isRefetching = false;
    readyPromise = Promise.resolve();
    list = () => ({ data: [], unsubscribe: () => {} });
    subscribeToRefetchStatus = () => () => {};
    close = () => {};
  },
  fetchPostgrestAllPages: (...args: unknown[]) => mockFetchAllPages(...args)
}));

jest.mock("@/utils/supabase/client", () => {
  // Every query builder call returns the builder; awaiting it gives an empty result.
  const result = Promise.resolve({ data: [], error: null });
  const builder: object = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === "then" || key === "catch" || key === "finally" ? result[key].bind(result) : () => builder
    }
  );
  return { createClient: () => ({ from: () => builder, rpc: () => builder }) };
});

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ role: { role: "student", classes: { id: 5, gradebook_id: 9 } } }),
  useIsInstructor: () => false,
  useOptionalCourseRole: () => "student"
}));

jest.mock("@/hooks/useCourseController", () => {
  const unsubscribe = () => {};
  const classRealTimeController = new Proxy({}, { get: () => () => unsubscribe });
  const controller = { classRealTimeController };
  return { useCourseController: () => controller };
});

jest.mock("@refinedev/core", () => ({ useList: () => ({ data: undefined, isLoading: true }) }));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

function renderProvider() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <GradebookProvider>
        <p>Grades</p>
      </GradebookProvider>
    </ChakraProvider>
  );
}

describe("GradebookProvider while submissions load, and when they fail to", () => {
  beforeEach(() => mockFetchAllPages.mockReset());

  it("shows a readable message for a PostgREST error object", async () => {
    mockFetchAllPages.mockRejectedValue({
      code: "57014",
      message: "canceling statement due to statement timeout",
      details: null,
      hint: null
    });
    renderProvider();
    expect(await screen.findByRole("heading", { name: "Failed to Load Submissions" })).toBeInTheDocument();
    expect(
      screen.getByText("Error: The request took too long and was canceled. Try again in a moment.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/\[object Object\]/)).not.toBeInTheDocument();
  });

  it("says the gradebook is loading while the submissions are still on their way", async () => {
    mockFetchAllPages.mockReturnValue(new Promise(() => {}));
    renderProvider();
    // The fetch starts once the controller exists, which is also when the first loading screen (for
    // MathJS) gives way to the second.
    await waitFor(() => expect(mockFetchAllPages).toHaveBeenCalled());
    expect(screen.getByText("Loading gradebook…")).toBeInTheDocument();
    expect(screen.queryByText("Grades")).not.toBeInTheDocument();
  });
});
