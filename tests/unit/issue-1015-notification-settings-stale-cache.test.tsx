/**
 * @jest-environment jsdom
 *
 * #1015: the notification settings dialog must not write a stale or guessed help request setting.
 * These tests use the real Refine query cache with an in-memory "server": Refine's data provider
 * serves the reads, and the Supabase client's upsert on (user_id, class_id) serves the writes, with
 * the merge PostgREST does (only the columns sent are written; a new row takes the column defaults,
 * and help_request_creation_notification has none, so an unsent one stays NULL and follows the
 * database default).
 *
 * - Reopening the dialog shows cached preferences at first while the refetch runs. The form must
 *   start from the refetched row, not the cached one.
 * - Save sends only the fields the user changed, so a change made in another tab survives, and two
 *   tabs' first saves merge into one row.
 * - The help request setting is never written unless the user chose it: not by a first save while
 *   viewing as a student, and not by the deep-link auto-save.
 * - The per-queue override list must not show a cached override while its refetch runs.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { Refine, type DataProvider } from "@refinedev/core";
import NotificationPreferencesPanel from "@/components/notifications/notification-preferences";

type Row = Record<string, unknown> & { id: number };

// ---- The "server" ---------------------------------------------------------------------------
const server: Record<string, Row[]> = {};
const writes: { resource: string; values: Record<string, unknown> }[] = [];
let nextId = 100;
// When set, list reads wait for it: lets a test act while a refetch is in flight.
let listGate: Promise<void> | null = null;

function matches(row: Row, filters: { field: string; operator: string; value: unknown }[] = []) {
  return filters.every((f) => f.operator !== "eq" || row[f.field] === f.value);
}

const dataProvider = {
  getApiUrl: () => "",
  getList: async ({ resource, filters }) => {
    if (listGate) await listGate;
    const rows = (server[resource] ?? []).filter((r) => matches(r, filters as never)).map((r) => ({ ...r }));
    return { data: rows as never, total: rows.length };
  },
  getOne: async () => {
    throw new Error("not used");
  },
  create: async () => {
    throw new Error("the settings form writes through upsert");
  },
  update: async () => {
    throw new Error("the settings form writes through upsert");
  },
  deleteOne: async () => {
    throw new Error("not used");
  }
} as DataProvider;

/** PostgREST upsert with on_conflict=user_id,class_id and merge-duplicates. */
async function upsertPreferences(values: Record<string, unknown>, options?: { onConflict?: string }) {
  if (options?.onConflict !== "user_id,class_id") throw new Error(`unexpected onConflict ${options?.onConflict}`);
  writes.push({ resource: PREFS, values: { ...values } });
  const rows = (server[PREFS] ??= []);
  const existing = rows.find((r) => r.user_id === values.user_id && r.class_id === values.class_id);
  if (existing) {
    Object.assign(existing, values);
  } else {
    rows.push({
      id: nextId++,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      help_request_creation_notification: null,
      regrade_request_notification: "all",
      discussion_notification: "immediate",
      discussion_discord_notification: "all",
      ...values
    });
  }
  return { data: null, error: null };
}

// ---- Everything else the dialog uses --------------------------------------------------------
const mockRpc = jest.fn();
let mockIsStaff = true;

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: mockRpc,
    from: (table: string) => {
      if (table !== "notification_preferences") throw new Error(`unexpected table ${table}`);
      return { upsert: upsertPreferences };
    }
  })
}));
jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "7" }) }));
jest.mock("@/hooks/useAuthState", () => ({ __esModule: true, default: () => ({ user: { id: "user-1" } }) }));
jest.mock("@/hooks/useIdentities", () => ({ useIdentity: () => ({ identities: [{ provider: "discord" }] }) }));
// The effective role: false for a real student and for staff viewing the class as a student.
jest.mock("@/hooks/useClassProfiles", () => ({ useIsGraderOrInstructor: () => mockIsStaff }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useViewerErrorRole: () => "instructor" }));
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
jest.mock("@/components/ui/toaster", () => ({ toaster: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

// The panel's embedded override list is stubbed; the override test renders the real one directly.
jest.mock("@/components/notifications/help-queue-notification-overrides", () => ({
  __esModule: true,
  default: () => null
}));
const { default: RealOverrides } = jest.requireActual<
  typeof import("@/components/notifications/help-queue-notification-overrides")
>("@/components/notifications/help-queue-notification-overrides");

beforeAll(() => {
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  for (const k of Object.keys(server)) delete server[k];
  writes.length = 0;
  listGate = null;
  mockIsStaff = true;
  mockRpc.mockReset().mockResolvedValue({ data: "all", error: null });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const PREFS = "notification_preferences";
const savedRow = (overrides: Partial<Row> = {}): Row => ({
  id: 3,
  user_id: "user-1",
  class_id: 7,
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  help_request_creation_notification: "all",
  regrade_request_notification: "all",
  discussion_notification: "immediate",
  discussion_discord_notification: "all",
  ...overrides
});

type PanelProps = { initialDiscussionNotification?: "immediate" | "digest" | "disabled" };

/** One Refine (one query cache) per tab; `open` mounts or unmounts the dialog body. */
function App({ open, overrides, panel }: { open: boolean; overrides?: boolean; panel?: PanelProps }) {
  return (
    <ChakraProvider value={defaultSystem}>
      <Refine dataProvider={dataProvider} options={{ disableTelemetry: true }}>
        {open &&
          (overrides ? <RealOverrides classId={7} userId="user-1" /> : <NotificationPreferencesPanel {...panel} />)}
      </Refine>
    </ChakraProvider>
  );
}

type Scope = Pick<typeof screen, "queryByLabelText" | "queryByRole">;
const discussionSelect = (s: Scope = screen) => s.queryByLabelText("Discussion Board Notifications");
const helpSelect = (s: Scope = screen) => s.queryByLabelText("Help Request Creation Notifications");
const saveButton = (s: Scope = screen) => s.queryByRole("button", { name: "Save Preferences" });

async function changeAndSave(select: HTMLElement | null, value: string, s: Scope = screen) {
  const before = writes.length;
  fireEvent.change(select!, { target: { value } });
  fireEvent.click(saveButton(s)!);
  await waitFor(() => expect(writes.length).toBeGreaterThan(before));
}

describe("notification settings never save a stale help request setting (#1015)", () => {
  it("reopening the dialog starts from the refetched row, not the cached one", async () => {
    server[PREFS] = [savedRow()];
    const { rerender } = render(<App open />);
    await waitFor(() => expect(helpSelect()).toHaveValue("all"));
    rerender(<App open={false} />);

    // Another tab mutes help requests. The reopened dialog's refetch is held in flight.
    server[PREFS][0].help_request_creation_notification = "none";
    server[PREFS][0].updated_at = "2026-12-02T00:00:00.000Z";
    const gate = deferred();
    listGate = gate.promise;
    rerender(<App open />);

    // The cached row (help: all) must not be offered for editing while the refetch runs.
    expect(discussionSelect()).not.toBeInTheDocument();
    expect(helpSelect()).not.toBeInTheDocument();
    await act(async () => gate.resolve());
    await waitFor(() => expect(helpSelect()).toHaveValue("none"));
    await changeAndSave(discussionSelect(), "digest");

    expect(server[PREFS]).toHaveLength(1);
    expect(server[PREFS][0]).toMatchObject({
      help_request_creation_notification: "none",
      discussion_notification: "digest"
    });
  });

  it("a change made in another tab while the dialog is open survives saving another field", async () => {
    server[PREFS] = [savedRow()];
    render(<App open />);
    await waitFor(() => expect(helpSelect()).toHaveValue("all"));

    server[PREFS][0].help_request_creation_notification = "none";
    await changeAndSave(discussionSelect(), "digest");

    expect(writes).toHaveLength(1);
    expect(writes[0].values).toMatchObject({ user_id: "user-1", class_id: 7, discussion_notification: "digest" });
    expect(writes[0].values).not.toHaveProperty("help_request_creation_notification");
    expect(server[PREFS][0]).toMatchObject({
      help_request_creation_notification: "none",
      discussion_notification: "digest"
    });
  });

  it("two tabs' first saves merge into one row instead of the later one replacing the earlier", async () => {
    server[PREFS] = [];
    mockRpc.mockResolvedValue({ data: "none", error: null });
    const tabA = render(<App open />);
    const tabB = render(<App open />);
    const a = within(tabA.container);
    const b = within(tabB.container);
    await waitFor(() => expect(helpSelect(a)).toHaveValue("none"));
    await waitFor(() => expect(helpSelect(b)).toHaveValue("none"));

    // Both found no row. A chooses a help request setting; B then changes only the discussion setting.
    await changeAndSave(helpSelect(a), "only_active_queue", a);
    await changeAndSave(discussionSelect(b), "digest", b);

    expect(server[PREFS]).toHaveLength(1);
    expect(server[PREFS][0]).toMatchObject({
      help_request_creation_notification: "only_active_queue",
      discussion_notification: "digest"
    });
  });

  it("a first save made while viewing the class as a student does not write a help request setting", async () => {
    // A Discord-linked TA with no saved row, previewing as a student: the help request select is
    // hidden, and saving another setting must not store 'all' for the real user.
    server[PREFS] = [];
    mockIsStaff = false;
    render(<App open />);
    await waitFor(() => expect(discussionSelect()).toBeInTheDocument());
    expect(helpSelect()).not.toBeInTheDocument();

    await changeAndSave(discussionSelect(), "digest");

    expect(writes[0].values).not.toHaveProperty("help_request_creation_notification");
    expect(server[PREFS][0].help_request_creation_notification).toBeNull();
  });

  it("the deep-link auto-save writes only the discussion setting", async () => {
    server[PREFS] = [];
    mockRpc.mockResolvedValue({ data: "none", error: null });
    render(<App open panel={{ initialDiscussionNotification: "digest" }} />);
    await waitFor(() => expect(writes).toHaveLength(1));

    expect(writes[0].values).toMatchObject({ user_id: "user-1", class_id: 7, discussion_notification: "digest" });
    expect(writes[0].values).not.toHaveProperty("help_request_creation_notification");
    expect(server[PREFS][0].help_request_creation_notification).toBeNull();
  });

  it("a saved row with no help request choice shows the database default for it", async () => {
    server[PREFS] = [savedRow({ help_request_creation_notification: null })];
    mockRpc.mockResolvedValue({ data: "none", error: null });
    render(<App open />);
    await waitFor(() => expect(helpSelect()).toHaveValue("none"));
    expect(mockRpc).toHaveBeenCalledWith("get_my_help_request_creation_notification_setting", { p_class_id: 7 });
  });

  it("says the Discord default depends on this class having a Discord server", async () => {
    server[PREFS] = [];
    render(<App open />);
    await waitFor(() => expect(helpSelect()).toBeInTheDocument());
    // Under the help request and the regrade request settings, which share the default.
    expect(screen.getAllByText(/this class has a Discord server/)).toHaveLength(2);
  });

  it("the per-queue override list does not show a cached override while it refetches", async () => {
    server.help_queues = [{ id: 11, class_id: 7, is_demo: false, name: "Lab queue", is_active: true, ordinal: 0 }];
    server.help_queue_notification_overrides = [
      { id: 1, user_id: "user-1", class_id: 7, help_queue_id: 11, setting: "none" }
    ];
    const { rerender } = render(<App open overrides />);
    await waitFor(() => expect(screen.getByLabelText("Lab queue")).toHaveValue("none"));
    rerender(<App open={false} overrides />);

    // Another tab removes the override; the reopened list's refetch is held in flight.
    server.help_queue_notification_overrides = [];
    const gate = deferred();
    listGate = gate.promise;
    rerender(<App open overrides />);
    expect(screen.queryByLabelText("Lab queue")).not.toBeInTheDocument();

    await act(async () => gate.resolve());
    await waitFor(() => expect(screen.getByLabelText("Lab queue")).toHaveValue(""));
  });
});
