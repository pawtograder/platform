/**
 * #1276: the database refuses a duplicate (autograder_id, repository) row with 23505, and Save
 * treats that as "already added" rather than a failure.
 *
 * #1248: after saving regression tests, a failed list refresh is reported and Save stays off
 * until the list reloads, so a retry can't insert the same (autograder_id, repository) row twice.
 *
 * refine's hooks are replaced by a small store that behaves like React Query 4: a failed
 * refetch resolves with `isError: true` and keeps the old rows.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import AutograderConfiguration, {
  isUniqueViolation,
  REGRESSION_TEST_UNIQUE_CONSTRAINT
} from "@/components/ui/autograder-configuration";
import { toaster } from "@/components/ui/toaster";

type Row = { id: number; autograder_id: number; repository: string };
type ListState = { rows: { data: Row[] }; error: unknown };

const mockList = {
  state: { rows: { data: [] }, error: null } as ListState,
  listeners: new Set<() => void>(),
  set(patch: Partial<ListState>) {
    mockList.state = { ...mockList.state, ...patch };
    mockList.listeners.forEach((listener) => listener());
  },
  subscribe(listener: () => void) {
    mockList.listeners.add(listener);
    return () => mockList.listeners.delete(listener);
  },
  snapshot: () => mockList.state
};
const mockRepos = { data: [{ repository: "org/student-a" }, { repository: "org/student-b" }] };
const mockCreate = jest.fn();
const mockRefetch = jest.fn();

jest.mock("@refinedev/core", () => {
  const React = jest.requireActual("react");
  return {
    ...jest.requireActual("@refinedev/core"),
    useCreate: () => ({ mutateAsync: mockCreate }),
    useDelete: () => ({ mutateAsync: jest.fn() }),
    useUpdate: () => ({ mutateAsync: jest.fn() }),
    useList: ({ resource }: { resource: string }) => {
      const state: ListState = React.useSyncExternalStore(mockList.subscribe, mockList.snapshot);
      if (resource === "repositories") return { data: mockRepos, isLoading: false };
      return {
        data: state.rows,
        isLoading: false,
        isError: state.error !== null,
        isFetching: false,
        refetch: mockRefetch
      };
    }
  };
});
jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "1", assignment_id: "5" }) }));
jest.mock("@/hooks/useAssignment", () => ({ useAssignmentController: () => ({ assignment: undefined }) }));
jest.mock("@/lib/edgeFunctions", () => ({ repositoryGetFile: jest.fn() }));
jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({}) }));
jest.mock("@/components/ui/toaster", () => ({ toaster: { error: jest.fn(), success: jest.fn(), info: jest.fn() } }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));

const SAVED_ROW: Row = { id: 1, autograder_id: 5, repository: "org/student-a" };
const LOAD_ERROR = { message: "TypeError: Failed to fetch", code: "" };

/** A refetch that fails the way React Query 4 reports it: resolved, isError, old rows kept. */
async function failedRefetch() {
  mockList.set({ error: LOAD_ERROR });
  return { isError: true, error: LOAD_ERROR, data: mockList.state.rows };
}

function refetchReturning(rows: Row[]) {
  return async () => {
    const data = { data: rows };
    mockList.set({ rows: data, error: null });
    return { isError: false, error: null, data };
  };
}

function renderConfig() {
  render(
    <ChakraProvider value={defaultSystem}>
      <AutograderConfiguration graderRepo="" />
    </ChakraProvider>
  );
}

const saveButton = () => screen.getByRole("button", { name: "Save Testing Configuration" });

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

/**
 * Runs the button's onClick even though the button is disabled. React never calls onClick on a
 * disabled button, so a click can't show whether the save handler refuses a stale list by itself.
 * React 18 keeps a DOM node's props under a `__reactProps$…` key; this throws if that changes.
 */
async function runOnClick(element: HTMLElement) {
  const propsKey = Object.keys(element).find((key) => key.startsWith("__reactProps$"));
  const props = propsKey ? (element as unknown as Record<string, { onClick?: () => unknown }>)[propsKey] : undefined;
  if (!props?.onClick) throw new Error("No React onClick found on this element");
  const onClick = props.onClick;
  await act(async () => {
    await onClick();
  });
}

beforeEach(() => {
  mockList.state = { rows: { data: [] }, error: null };
  mockCreate.mockReset().mockResolvedValue({ data: SAVED_ROW });
  mockRefetch.mockReset();
  jest.mocked(toaster.error).mockClear();
  jest.mocked(toaster.info).mockClear();
});

/** How refine's Supabase data provider rejects a unique violation: PostgrestError fields + statusCode. */
const UNIQUE_VIOLATION = {
  code: "23505",
  statusCode: 23505,
  message: 'duplicate key value violates unique constraint "autograder_regression_test_autograder_id_repository_key"',
  details: "Key (autograder_id, repository)=(5, org/student-a) already exists.",
  hint: null
};
const ROW_B: Row = { id: 2, autograder_id: 5, repository: "org/student-b" };

describe("isUniqueViolation", () => {
  it("recognizes 23505 by code or by refine's statusCode", () => {
    expect(isUniqueViolation(UNIQUE_VIOLATION)).toBe(true);
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation({ statusCode: 23505 })).toBe(true);
  });

  it("narrows to a specific constraint name when provided", () => {
    expect(isUniqueViolation(UNIQUE_VIOLATION, REGRESSION_TEST_UNIQUE_CONSTRAINT)).toBe(true);
    expect(
      isUniqueViolation(
        {
          code: "23505",
          statusCode: 23505,
          message: 'duplicate key value violates unique constraint "autograder_regression_test_pkey"'
        },
        REGRESSION_TEST_UNIQUE_CONSTRAINT
      )
    ).toBe(false);
    expect(isUniqueViolation({ code: "23505" }, REGRESSION_TEST_UNIQUE_CONSTRAINT)).toBe(false);
  });

  it("rejects other errors", () => {
    expect(isUniqueViolation({ code: "23503", statusCode: 23503 })).toBe(false);
    expect(isUniqueViolation({ code: "42501" })).toBe(false);
    expect(isUniqueViolation(new Error("Failed to fetch"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
  });
});

describe("saving a regression test another tab already added (#1276)", () => {
  it("treats a 23505 on insert as already added: no error, an info toast, and a reload", async () => {
    mockCreate.mockReset().mockRejectedValue(UNIQUE_VIOLATION);
    mockRefetch.mockImplementation(refetchReturning([SAVED_ROW]));
    renderConfig();

    await click(screen.getByText("org/student-a"));
    await click(saveButton());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(toaster.error).not.toHaveBeenCalled();
    expect(toaster.info).toHaveBeenCalledWith(expect.objectContaining({ title: "That repository was already added" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(saveButton()).toBeEnabled();

    // The reloaded list holds the row, so saving again inserts nothing.
    await click(saveButton());
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("still reports a real failure alongside an already-added repository", async () => {
    const networkError = { message: "TypeError: Failed to fetch", code: "" };
    mockCreate
      .mockReset()
      .mockImplementation(({ values }: { values: { repository: string } }) =>
        Promise.reject(values.repository === "org/student-a" ? UNIQUE_VIOLATION : networkError)
      );
    mockRefetch.mockImplementation(refetchReturning([SAVED_ROW]));
    renderConfig();

    await click(screen.getByText("org/student-a"));
    await click(screen.getByText("org/student-b"));
    await click(saveButton());

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(toaster.info).toHaveBeenCalledWith(expect.objectContaining({ title: "That repository was already added" }));
    expect(toaster.error).toHaveBeenCalledTimes(1);
    expect(toaster.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Failed to save a regression test change",
        description: "TypeError: Failed to fetch"
      })
    );
  });

  it("counts several already-added repositories in one toast", async () => {
    mockCreate.mockReset().mockRejectedValue(UNIQUE_VIOLATION);
    mockRefetch.mockImplementation(refetchReturning([SAVED_ROW, ROW_B]));
    renderConfig();

    await click(screen.getByText("org/student-a"));
    await click(screen.getByText("org/student-b"));
    await click(saveButton());

    expect(toaster.error).not.toHaveBeenCalled();
    expect(toaster.info).toHaveBeenCalledWith(expect.objectContaining({ title: "2 repositories were already added" }));
  });

  it("reports an unrelated 23505 constraint violation as an error rather than already added", async () => {
    const unrelatedUniqueViolation = {
      code: "23505",
      statusCode: 23505,
      message: 'duplicate key value violates unique constraint "autograder_regression_test_pkey"'
    };
    mockCreate.mockReset().mockRejectedValue(unrelatedUniqueViolation);
    mockRefetch.mockImplementation(refetchReturning([]));
    renderConfig();

    await click(screen.getByText("org/student-a"));
    await click(saveButton());

    expect(toaster.info).not.toHaveBeenCalled();
    expect(toaster.error).toHaveBeenCalledTimes(1);
    expect(toaster.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Failed to save a regression test change",
        description: "This was already saved or conflicts with existing data. Refresh the page and try again."
      })
    );
  });
});

describe("saving regression tests", () => {
  it("saves and reloads the list", async () => {
    mockRefetch.mockImplementation(refetchReturning([SAVED_ROW]));
    renderConfig();

    await click(screen.getByText("org/student-a"));
    await click(saveButton());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith({ values: { autograder_id: 5, repository: "org/student-a" } });
    expect(toaster.error).not.toHaveBeenCalled();
    expect(saveButton()).toBeEnabled();
  });

  it("reports a failed reload after an insert and blocks a duplicate insert until the list reloads", async () => {
    renderConfig();
    await click(screen.getByText("org/student-a"));

    // The insert succeeds, then the reload fails: the list still shows no saved rows.
    mockRefetch.mockImplementationOnce(failedRefetch);
    await click(saveButton());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(toaster.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't reload the regression test list",
        description: "The server couldn't be reached. Check your connection and try again."
      })
    );
    expect(screen.getByText("The regression test list didn't load")).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    // The save handler itself refuses the stale list too: run it past the disabled button. Without
    // that check it would insert the row again and reload, and the reload would fail again.
    mockRefetch.mockImplementation(failedRefetch);
    await runOnClick(saveButton());
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    // A second failed reload keeps Save off.
    mockRefetch.mockImplementationOnce(failedRefetch);
    await click(screen.getByRole("button", { name: "Reload list" }));
    expect(saveButton()).toBeDisabled();

    // A successful reload shows the saved row and turns Save back on.
    mockRefetch.mockImplementation(refetchReturning([SAVED_ROW]));
    await click(screen.getByRole("button", { name: "Reload list" }));
    expect(screen.queryByText("The regression test list didn't load")).not.toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    // Saving now finds the row in the list and inserts nothing.
    await click(saveButton());
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("keeps Save off when the list never loaded", async () => {
    mockList.state = { rows: { data: [] }, error: LOAD_ERROR };
    renderConfig();

    expect(screen.getByText("The regression test list didn't load")).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });
});
