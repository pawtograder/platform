/**
 * @jest-environment jsdom
 *
 * #1015: staff can override their help request creation notification setting per queue. The list
 * under the class-wide setting shows one select per queue with the stored override (or "Class-wide
 * setting"), and a change calls set_help_queue_notification_override straight away: with the chosen
 * setting, or with no setting to remove the override. Nothing is editable until both the queues and
 * the overrides have loaded, and a failed load says so instead of looking like defaults.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import HelpQueueNotificationOverrides from "@/components/notifications/help-queue-notification-overrides";

const mockRpc = jest.fn();
const mockRefetch = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const listCalls: { resource: string; filters: unknown }[] = [];

type QueryState = "loaded" | "loading" | "error";
const queryState: { help_queues: QueryState; help_queue_notification_overrides: QueryState } = {
  help_queues: "loaded",
  help_queue_notification_overrides: "loaded"
};
const LOADED_DATA: Record<string, unknown[]> = {
  help_queues: [
    { id: 11, name: "Lab queue", is_active: true, ordinal: 0 },
    { id: 12, name: "Instructor OH", is_active: false, ordinal: 1 }
  ],
  help_queue_notification_overrides: [{ help_queue_id: 11, setting: "none" }]
};

jest.mock("@refinedev/core", () => ({
  useList: (args: { resource: "help_queues" | "help_queue_notification_overrides"; filters: unknown }) => {
    listCalls.push({ resource: args.resource, filters: args.filters });
    const state = queryState[args.resource];
    return {
      isLoading: state === "loading",
      isFetchedAfterMount: state !== "loading",
      isError: state === "error",
      data: state === "loaded" ? { data: LOADED_DATA[args.resource] } : undefined,
      refetch: mockRefetch
    };
  }
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: mockRpc })
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { success: (...a: unknown[]) => mockToastSuccess(...a), error: (...a: unknown[]) => mockToastError(...a) }
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useViewerErrorRole: () => "instructor"
}));

function renderList() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <HelpQueueNotificationOverrides classId={7} userId="user-1" />
    </ChakraProvider>
  );
}

beforeEach(() => {
  mockRpc.mockReset().mockResolvedValue({ error: null });
  mockRefetch.mockReset().mockResolvedValue({});
  mockToastSuccess.mockReset();
  mockToastError.mockReset();
  listCalls.length = 0;
  queryState.help_queues = "loaded";
  queryState.help_queue_notification_overrides = "loaded";
});

describe("HelpQueueNotificationOverrides (#1015)", () => {
  it("lists the class's non-demo queues with each one's stored override", () => {
    renderList();
    expect(screen.getByLabelText("Lab queue")).toHaveValue("none");
    expect(screen.getByLabelText("Instructor OH (inactive)")).toHaveValue("");
    expect(screen.getAllByRole("option", { name: "Class-wide setting", hidden: true })).toHaveLength(2);

    const queuesCall = listCalls.find((c) => c.resource === "help_queues");
    expect(queuesCall?.filters).toEqual(
      expect.arrayContaining([
        { field: "class_id", operator: "eq", value: 7 },
        { field: "is_demo", operator: "eq", value: false }
      ])
    );
    const overridesCall = listCalls.find((c) => c.resource === "help_queue_notification_overrides");
    expect(overridesCall?.filters).toEqual(
      expect.arrayContaining([
        { field: "user_id", operator: "eq", value: "user-1" },
        { field: "class_id", operator: "eq", value: 7 }
      ])
    );
  });

  it("saves a chosen setting for one queue immediately", async () => {
    renderList();
    fireEvent.change(screen.getByLabelText("Instructor OH (inactive)"), { target: { value: "all" } });
    await waitFor(() => expect(mockRefetch).toHaveBeenCalled());
    expect(mockRpc).toHaveBeenCalledWith("set_help_queue_notification_override", {
      p_help_queue_id: 12,
      p_setting: "all"
    });
    expect(mockToastSuccess).toHaveBeenCalled();
  });

  it("removes the override when Class-wide setting is chosen", async () => {
    renderList();
    fireEvent.change(screen.getByLabelText("Lab queue"), { target: { value: "" } });
    await waitFor(() => expect(mockRefetch).toHaveBeenCalled());
    expect(mockRpc).toHaveBeenCalledWith("set_help_queue_notification_override", { p_help_queue_id: 11 });
  });

  it("holds every select while a save is in flight, and shows the chosen value meanwhile", async () => {
    // Overlapping saves could land out of order, leaving an older choice stored for a queue.
    let finish: (v: { error: null }) => void = () => {};
    mockRpc.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    renderList();
    fireEvent.change(screen.getByLabelText("Lab queue"), { target: { value: "all" } });

    expect(screen.getByLabelText("Lab queue")).toHaveValue("all");
    expect(screen.getByLabelText("Lab queue")).toBeDisabled();
    expect(screen.getByLabelText("Instructor OH (inactive)")).toBeDisabled();

    finish({ error: null });
    await waitFor(() => expect(screen.getByLabelText("Instructor OH (inactive)")).toBeEnabled());
    expect(mockRpc).toHaveBeenCalledTimes(1);
  });

  it("does not report Saved when the list cannot be reloaded after the save", async () => {
    mockRefetch.mockResolvedValue({ isError: true, error: new Error("network") });
    renderList();
    fireEvent.change(screen.getByLabelText("Lab queue"), { target: { value: "all" } });
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError.mock.calls[0][0].description).toMatch(/saved/i);
  });

  it("reports a refused save", async () => {
    mockRpc.mockResolvedValue({ error: { message: "Not authorized", code: "42501" } });
    renderList();
    fireEvent.change(screen.getByLabelText("Lab queue"), { target: { value: "all" } });
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it("shows nothing editable while the overrides are still loading", () => {
    queryState.help_queue_notification_overrides = "loading";
    renderList();
    expect(screen.getByText("Loading queues...")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("reports a failed override load instead of showing every queue as Class-wide setting", () => {
    queryState.help_queue_notification_overrides = "error";
    renderList();
    expect(screen.getByRole("alert")).toHaveTextContent("could not be loaded");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("reports a failed queue load instead of an empty class", () => {
    queryState.help_queues = "error";
    renderList();
    expect(screen.getByRole("alert")).toHaveTextContent("could not be loaded");
    expect(screen.queryByText("This class has no office hours queues.")).not.toBeInTheDocument();
  });
});
