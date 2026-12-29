/**
 * @jest-environment jsdom
 *
 * #1015: the regrade request setting defaults to All whatever the Discord status. Discord never
 * posts regrade request comments, so the help request rule (None if the user has linked Discord and
 * the class has a Discord server) does not apply to it. Until the user chooses, the stored value is
 * NULL and the dialog shows the value the database resolves, fetched with
 * get_my_regrade_request_notification_setting. Save leaves it unset unless the user changes it. The
 * helper text says All with no Discord condition; the help request text keeps the Discord rule.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import NotificationPreferencesPanel from "@/components/notifications/notification-preferences";

type RpcResult = { data: string | null; error: { message: string } | null };
let mockRpcResults: Record<string, RpcResult | Promise<RpcResult>> = {};
const mockRpc = jest.fn((name: string) => mockRpcResults[name] ?? { data: null, error: { message: `no ${name}` } });
const mockUpsert = jest.fn();
const mockFrom = jest.fn(() => ({ upsert: mockUpsert }));

let mockPreferenceRows: unknown[] = [];
let mockIsStaff = true;
let mockListResult: { key: unknown; value: unknown } = { key: null, value: null };

jest.mock("@refinedev/core", () => ({
  useList: () => {
    if (mockListResult.key !== mockPreferenceRows) {
      mockListResult = {
        key: mockPreferenceRows,
        value: { isLoading: false, isFetchedAfterMount: true, isError: false, data: { data: mockPreferenceRows } }
      };
    }
    return mockListResult.value;
  }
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

let mockIdentities: { provider: string }[] = [];
jest.mock("@/hooks/useIdentities", () => ({
  useIdentity: () => ({ identities: mockIdentities })
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useIsGraderOrInstructor: () => mockIsStaff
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

const panel = () => (
  <ChakraProvider value={defaultSystem}>
    <NotificationPreferencesPanel />
  </ChakraProvider>
);

const ROW = {
  id: 3,
  user_id: "user-1",
  class_id: 7,
  help_request_creation_notification: "all",
  regrade_request_notification: null,
  discussion_notification: "immediate",
  discussion_discord_notification: "all"
};

const HELP_DEFAULT_TEXT =
  "Until you choose, the default is None if you have linked Discord and this class has a Discord server, and All otherwise.";
const REGRADE_HELPER_TEXT =
  "Choose whether you are notified about new comments on regrade requests you are assigned to or have commented on. Until you choose, the default is All.";

const regradeSelect = () => screen.getByLabelText("Regrade Request Notifications");
const discussionSelect = () => screen.getByLabelText("Discussion Board Notifications");
const saveButton = () => screen.getByRole("button", { name: "Save Preferences" });
const rpcNames = () => mockRpc.mock.calls.map((call) => call[0]);

beforeAll(() => {
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  mockRpc.mockClear();
  mockUpsert.mockReset().mockResolvedValue({ data: null, error: null });
  mockRpcResults = {
    get_my_help_request_creation_notification_setting: { data: "all", error: null },
    // What the database now returns for a staff member who has not chosen.
    get_my_regrade_request_notification_setting: { data: "all", error: null }
  };
  mockPreferenceRows = [];
  mockIsStaff = true;
  mockIdentities = [{ provider: "discord" }];
});

describe("regrade request setting (#1015)", () => {
  // Every Discord combination the form can see: Discord linked or not, a saved row (with the regrade
  // setting unchosen) or none. Whether the class has a Discord server is not known to the form; the
  // SQL test covers it.
  describe.each([
    { discord: true, row: false },
    { discord: true, row: true },
    { discord: false, row: false },
    { discord: false, row: true }
  ])("Discord linked: $discord, saved row: $row", ({ discord, row }) => {
    it("shows All for an unchosen regrade setting, says the default is All, and keeps the help request rule", async () => {
      mockIdentities = discord ? [{ provider: "discord" }] : [];
      mockPreferenceRows = row ? [ROW] : [];
      render(panel());
      await waitFor(() => expect(regradeSelect()).toHaveValue("all"));
      expect(mockRpc).toHaveBeenCalledWith("get_my_regrade_request_notification_setting", { p_class_id: 7 });
      // The regrade helper text is exactly this, with no Discord condition.
      expect(screen.getByText(REGRADE_HELPER_TEXT)).toBeInTheDocument();
      // The Discord rule appears once, under the help request setting only.
      // A plain substring match (exact: false): the helper text starts with the setting's own sentence.
      expect(screen.getAllByText(HELP_DEFAULT_TEXT, { exact: false })).toHaveLength(1);
      expect(screen.queryByText(/Default is NO email notifications/)).not.toBeInTheDocument();
    });
  });

  it("a stored None still wins, Discord linked or not", async () => {
    for (const identities of [[{ provider: "discord" }], []]) {
      mockIdentities = identities;
      mockRpc.mockClear();
      mockPreferenceRows = [{ ...ROW, regrade_request_notification: "none" }];
      const { unmount } = render(panel());
      await waitFor(() => expect(regradeSelect()).toHaveValue("none"));
      expect(mockRpc).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("says what each option does: the setting covers new comments only", async () => {
    render(panel());
    await waitFor(() => expect(regradeSelect()).toHaveValue("all"));
    const options = Array.from(regradeSelect().querySelectorAll("option")).map((o) =>
      o.textContent?.replace(/\s+/g, " ")
    );
    expect(options).toEqual([
      "All: Get a notification and an email when someone else comments on these regrade requests.",
      "None: No notifications or emails about new comments. This setting does not affect notifications about opened or escalated requests."
    ]);
    expect(
      screen.getByText(/Choose whether you are notified about new comments on regrade requests you are assigned to/)
    ).toBeInTheDocument();
    // The old wording claimed None stopped all regrade email.
    expect(screen.queryByText(/No email notifications for regrade requests/)).not.toBeInTheDocument();
  });

  it("an unchosen regrade setting is not saved when another setting changes", async () => {
    mockPreferenceRows = [ROW];
    render(panel());
    await waitFor(() => expect(regradeSelect()).toHaveValue("all"));
    // The help request setting is stored, so only the regrade default is looked up.
    expect(rpcNames()).toEqual(["get_my_regrade_request_notification_setting"]);

    fireEvent.change(discussionSelect(), { target: { value: "digest" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockUpsert).toHaveBeenCalled());
    expect(mockUpsert.mock.calls[0][0]).toMatchObject({ discussion_notification: "digest" });
    expect(mockUpsert.mock.calls[0][0]).not.toHaveProperty("regrade_request_notification");
    expect(mockUpsert.mock.calls[0][0]).not.toHaveProperty("help_request_creation_notification");
  });

  it("saves a regrade setting the user chooses", async () => {
    mockPreferenceRows = [ROW];
    render(panel());
    await waitFor(() => expect(regradeSelect()).toHaveValue("all"));
    fireEvent.change(regradeSelect(), { target: { value: "none" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockUpsert).toHaveBeenCalled());
    expect(mockUpsert.mock.calls[0][0]).toMatchObject({ regrade_request_notification: "none" });
    expect(mockUpsert.mock.calls[0][0]).not.toHaveProperty("discussion_notification");
  });

  it("shows a stored regrade choice without looking up the default", async () => {
    mockPreferenceRows = [{ ...ROW, regrade_request_notification: "none" }];
    mockRpcResults.get_my_regrade_request_notification_setting = { data: "all", error: null };
    render(panel());
    await waitFor(() => expect(regradeSelect()).toHaveValue("none"));
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("offers nothing to edit until the regrade default arrives, and reports a failed lookup", async () => {
    let resolveRegrade: (v: RpcResult) => void = () => {};
    mockPreferenceRows = [ROW];
    mockRpcResults.get_my_regrade_request_notification_setting = new Promise((resolve) => (resolveRegrade = resolve));
    render(panel());
    expect(screen.queryByLabelText("Regrade Request Notifications")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Preferences" })).not.toBeInTheDocument();

    await act(async () => resolveRegrade({ data: null, error: { message: "boom" } }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("could not be loaded"));
    expect(screen.queryByRole("button", { name: "Save Preferences" })).not.toBeInTheDocument();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("a viewer who is not shown the setting (a student, or staff viewing as one) never looks it up or sends it", async () => {
    mockIsStaff = false;
    render(panel());
    await waitFor(() => expect(discussionSelect()).toBeInTheDocument());
    expect(screen.queryByLabelText("Regrade Request Notifications")).not.toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalled();

    fireEvent.change(discussionSelect(), { target: { value: "digest" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockUpsert).toHaveBeenCalled());
    expect(mockUpsert.mock.calls[0][0]).not.toHaveProperty("regrade_request_notification");
  });
});
