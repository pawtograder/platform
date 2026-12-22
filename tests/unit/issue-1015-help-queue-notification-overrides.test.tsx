/**
 * @jest-environment jsdom
 *
 * #1015: staff can override their help request creation notification setting per queue. The list
 * under the class-wide setting shows one select per queue with the stored override (or "Class-wide
 * setting"), and a change calls set_help_queue_notification_override straight away: with the chosen
 * setting, or with no setting to remove the override.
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

jest.mock("@refinedev/core", () => ({
  useList: (args: { resource: string; filters: unknown }) => {
    listCalls.push({ resource: args.resource, filters: args.filters });
    if (args.resource === "help_queues") {
      return {
        isLoading: false,
        data: {
          data: [
            { id: 11, name: "Lab queue", is_active: true, ordinal: 0 },
            { id: 12, name: "Instructor OH", is_active: false, ordinal: 1 }
          ]
        }
      };
    }
    return { data: { data: [{ help_queue_id: 11, setting: "none" }] }, refetch: mockRefetch };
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

  it("reports a refused save", async () => {
    mockRpc.mockResolvedValue({ error: { message: "Not authorized", code: "42501" } });
    renderList();
    fireEvent.change(screen.getByLabelText("Lab queue"), { target: { value: "all" } });
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockRefetch).not.toHaveBeenCalled();
  });
});
