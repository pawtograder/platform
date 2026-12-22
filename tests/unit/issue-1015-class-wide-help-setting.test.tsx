/**
 * @jest-environment jsdom
 *
 * #1015: per-queue overrides fall back to the class-wide help request setting, so the dialog has to
 * show and save that setting as the database resolves it. The email preferences form is not shown,
 * so nothing can be edited or saved, until everything it starts from has loaded: the saved
 * preferences row (the latest-saved one, the row SQL picks) and, for staff with no row, the
 * database default (none with Discord linked, otherwise all). If either lookup fails, the dialog
 * says so and offers no Save. Earlier versions let an edit made during loading block the saved row,
 * or fell back to "all" when the default lookup failed, and Save then wrote "all" over a muted
 * setting.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import NotificationPreferencesPanel from "@/components/notifications/notification-preferences";

const mockRpc = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
// Save looks up a row saved in another tab before inserting one; here there is none.
const mockFrom = jest.fn(() => {
  const query = {
    select: () => query,
    eq: () => query,
    order: () => query,
    limit: async () => ({ data: [], error: null })
  };
  return query;
});
const listArgs: { resource: string; sorters?: unknown }[] = [];

type ListState = "loading" | "loaded" | "error";
let mockListState: ListState = "loaded";
let mockPreferenceRows: unknown[] = [];
let mockIdentities: { provider: string }[] = [{ provider: "discord" }];
// Stable across renders while the inputs are unchanged, as react-query's result is: the panel's
// effects depend on its identity.
let mockListResult: { key: unknown; value: unknown } = { key: null, value: null };

jest.mock("@refinedev/core", () => ({
  useList: (args: { resource: string; sorters?: unknown }) => {
    listArgs.push(args);
    const key = [mockListState, mockPreferenceRows];
    const prev = mockListResult.key as unknown[] | null;
    if (!prev || prev[0] !== key[0] || prev[1] !== key[1]) {
      mockListResult = {
        key,
        value: {
          isLoading: mockListState === "loading",
          isFetchedAfterMount: mockListState !== "loading",
          isError: mockListState === "error",
          data: mockListState === "loaded" ? { data: mockPreferenceRows } : undefined
        }
      };
    }
    return mockListResult.value;
  },
  useCreate: () => ({ mutateAsync: mockCreate }),
  useUpdate: () => ({ mutateAsync: mockUpdate })
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: mockRpc, from: mockFrom })
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "7" })
}));

jest.mock("@/hooks/useAuthState", () => ({
  __esModule: true,
  default: () => ({ user: { id: "user-1" } })
}));

jest.mock("@/hooks/useIdentities", () => ({
  useIdentity: () => ({ identities: mockIdentities })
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

// A new element each call: rerendering with the same element would let React skip the update.
const panel = () => (
  <ChakraProvider value={defaultSystem}>
    <NotificationPreferencesPanel />
  </ChakraProvider>
);

const SAVED_ROW = {
  id: 3,
  user_id: "user-1",
  class_id: 7,
  help_request_creation_notification: "none",
  regrade_request_notification: "all",
  discussion_notification: "immediate",
  discussion_discord_notification: "all"
};

const helpSelect = () => screen.getByLabelText("Help Request Creation Notifications");
const discussionSelect = () => screen.queryByLabelText("Discussion Board Notifications");
const saveButton = () => screen.queryByRole("button", { name: "Save Preferences" });

function expectNothingEditable() {
  expect(discussionSelect()).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Help Request Creation Notifications")).not.toBeInTheDocument();
  const save = saveButton();
  if (save) expect(save).toBeDisabled();
}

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
  mockListState = "loaded";
  mockPreferenceRows = [];
  mockIdentities = [{ provider: "discord" }];
});

describe("class-wide help request setting (#1015)", () => {
  it("shows the database default when there is no saved row, and offers nothing to edit until it arrives", async () => {
    let resolveRpc: (v: { data: string; error: null }) => void = () => {};
    mockRpc.mockReturnValue(new Promise((resolve) => (resolveRpc = resolve)));
    render(panel());

    expect(mockRpc).toHaveBeenCalledWith("get_my_help_request_creation_notification_setting", { p_class_id: 7 });
    expectNothingEditable();

    await act(async () => resolveRpc({ data: "none", error: null }));
    await waitFor(() => expect(helpSelect()).toHaveValue("none"));
    expect(saveButton()).toBeEnabled();

    fireEvent.click(saveButton()!);
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0].values.help_request_creation_notification).toBe("none");
  });

  it("an edit attempted while the saved row is loading cannot make Save write a duplicate 'all' row", async () => {
    mockListState = "loading";
    const { rerender } = render(panel());
    // Codex's reproduction: change the discussion setting before the saved row arrives.
    const early = discussionSelect();
    if (early) fireEvent.change(early, { target: { value: "digest" } });
    expectNothingEditable();

    mockListState = "loaded";
    mockPreferenceRows = [SAVED_ROW];
    rerender(panel());
    await waitFor(() => expect(helpSelect()).toHaveValue("none"));

    fireEvent.change(discussionSelect()!, { target: { value: "digest" } });
    fireEvent.click(saveButton()!);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockCreate).not.toHaveBeenCalled();
    // Only the changed field is written; the muted help request setting is left alone.
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({ id: 3, values: { discussion_notification: "digest" } });
    expect(mockUpdate.mock.calls[0][0].values).not.toHaveProperty("help_request_creation_notification");
  });

  it("reports a failed default lookup and offers no Save, even when Discord identities arrive later", async () => {
    mockIdentities = [];
    mockRpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    const { rerender } = render(panel());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("could not be loaded"));
    expectNothingEditable();

    mockIdentities = [{ provider: "discord" }];
    rerender(panel());
    expectNothingEditable();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("reports a failed preferences load and offers no Save", () => {
    mockListState = "error";
    render(panel());
    expect(screen.getByRole("alert")).toHaveTextContent("could not be loaded");
    expectNothingEditable();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("shows a saved row as is and reads the latest-saved row", async () => {
    mockPreferenceRows = [{ ...SAVED_ROW, help_request_creation_notification: "only_active_queue" }];
    render(panel());
    await waitFor(() => expect(helpSelect()).toHaveValue("only_active_queue"));
    expect(mockRpc).not.toHaveBeenCalled();
    expect(saveButton()).toBeEnabled();
    expect(listArgs.find((a) => a.resource === "notification_preferences")?.sorters).toEqual([
      { field: "updated_at", order: "desc" },
      { field: "id", order: "desc" }
    ]);
  });
});
