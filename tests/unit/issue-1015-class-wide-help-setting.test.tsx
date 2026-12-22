/**
 * @jest-environment jsdom
 *
 * #1015: per-queue overrides fall back to the class-wide help request setting, so that setting has to
 * be shown as the database resolves it. A staff member with no saved preferences row gets the
 * database default (none with Discord linked, otherwise all), not the dialog's "all" placeholder,
 * and Save waits until that default is known so it cannot write the placeholder. When there are
 * several rows, the dialog reads the latest-saved one, the same row SQL picks.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import NotificationPreferencesPanel from "@/components/notifications/notification-preferences";

const mockRpc = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const listArgs: { resource: string; sorters?: unknown }[] = [];
let mockPreferenceRows: unknown[] = [];
// Stable across renders, as react-query's result is: the panel's effects depend on its identity.
let mockListResult: { data: { data: unknown[] } } = { data: { data: [] } };

jest.mock("@refinedev/core", () => ({
  useList: (args: { resource: string; sorters?: unknown }) => {
    listArgs.push(args);
    if (mockListResult.data.data !== mockPreferenceRows) mockListResult = { data: { data: mockPreferenceRows } };
    return mockListResult;
  },
  useCreate: () => ({ mutateAsync: mockCreate }),
  useUpdate: () => ({ mutateAsync: mockUpdate })
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: mockRpc })
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "7" })
}));

jest.mock("@/hooks/useAuthState", () => ({
  __esModule: true,
  default: () => ({ user: { id: "user-1" } })
}));

jest.mock("@/hooks/useIdentities", () => ({
  useIdentity: () => ({ identities: [{ provider: "discord" }] })
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useIsGraderOrInstructor: () => true
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useViewerErrorRole: () => "instructor"
}));

jest.mock("@/lib/notifications", () => ({
  getNotificationManager: () => ({
    getPreferences: () => ({
      soundEnabled: true,
      browserEnabled: true,
      titleFlashEnabled: true,
      faviconBadgeEnabled: true,
      volume: 0.5
    }),
    getPermissionState: () => "default",
    setPreferences: jest.fn()
  })
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { success: jest.fn(), error: jest.fn(), info: jest.fn() }
}));

jest.mock("@/components/notifications/help-queue-notification-overrides", () => ({
  __esModule: true,
  default: () => null
}));

function renderPanel() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <NotificationPreferencesPanel />
    </ChakraProvider>
  );
}

const helpSelect = () => screen.getByLabelText("Help Request Creation Notifications");
const saveButton = () => screen.getByRole("button", { name: "Save Preferences" });

// The volume slider in the same dialog measures itself with ResizeObserver (absent in jsdom).
beforeAll(() => {
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  mockRpc.mockReset();
  mockCreate.mockReset().mockResolvedValue({});
  mockUpdate.mockReset().mockResolvedValue({});
  listArgs.length = 0;
  mockPreferenceRows = [];
});

describe("class-wide help request setting (#1015)", () => {
  it("shows the database default when there is no saved row, and Save waits for it", async () => {
    let resolveRpc: (v: { data: string; error: null }) => void = () => {};
    mockRpc.mockReturnValue(new Promise((resolve) => (resolveRpc = resolve)));
    renderPanel();

    expect(mockRpc).toHaveBeenCalledWith("get_my_help_request_creation_notification_setting", { p_class_id: 7 });
    expect(saveButton()).toBeDisabled();

    await act(async () => resolveRpc({ data: "none", error: null }));
    await waitFor(() => expect(helpSelect()).toHaveValue("none"));
    expect(saveButton()).toBeEnabled();

    fireEvent.click(saveButton());
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0].values.help_request_creation_notification).toBe("none");
  });

  it("does not overwrite a choice made before the default arrived", async () => {
    let resolveRpc: (v: { data: string; error: null }) => void = () => {};
    mockRpc.mockReturnValue(new Promise((resolve) => (resolveRpc = resolve)));
    renderPanel();
    fireEvent.change(helpSelect(), { target: { value: "only_active_queue" } });
    await act(async () => resolveRpc({ data: "none", error: null }));
    expect(helpSelect()).toHaveValue("only_active_queue");
  });

  it("shows a saved row as is and reads the latest-saved row", async () => {
    mockPreferenceRows = [
      {
        id: 3,
        user_id: "user-1",
        class_id: 7,
        help_request_creation_notification: "only_active_queue",
        regrade_request_notification: "all",
        discussion_notification: "immediate",
        discussion_discord_notification: "all"
      }
    ];
    renderPanel();
    await waitFor(() => expect(helpSelect()).toHaveValue("only_active_queue"));
    expect(mockRpc).not.toHaveBeenCalled();
    expect(saveButton()).toBeEnabled();
    expect(listArgs.find((a) => a.resource === "notification_preferences")?.sorters).toEqual([
      { field: "updated_at", order: "desc" },
      { field: "id", order: "desc" }
    ]);
  });
});
