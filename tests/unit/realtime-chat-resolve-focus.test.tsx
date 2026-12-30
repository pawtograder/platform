/**
 * @jest-environment jsdom
 *
 * When a help request is resolved or closed while the student is in the message composer, the
 * composer is replaced by the read-only notice (#1383). The chat must announce the change through a
 * polite live region that is mounted from the start, and move focus to the notice instead of
 * letting it fall to <body>, unless something else (the check-in dialog) has already taken focus.
 */
import { act, render, screen } from "@testing-library/react";
import * as React from "react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { RealtimeChat } from "@/components/realtime-chat";

let mockRequest: { id: number; status: string; is_video_live: boolean } | undefined;
let mockIsViewingAsStudent = false;

jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "42" }) }));
jest.mock("@/hooks/use-chat-scroll", () => ({
  useChatScroll: () => ({ containerRef: { current: null }, scrollToBottom: jest.fn() })
}));
jest.mock("@/hooks/useAuthState", () => ({ __esModule: true, default: () => ({ user: { id: "user-1" } }) }));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ private_profile_id: "priv-1", isReadOnly: mockIsViewingAsStudent })
}));
jest.mock("@/hooks/useMessageNotifications", () => ({ useMessageNotifications: () => undefined }));
jest.mock("@/hooks/useModerationStatus", () => ({
  useModerationStatus: () => ({ isBanned: false }),
  formatTimeRemaining: () => ""
}));
jest.mock("@/hooks/useCourseController", () => ({ useAllProfilesForClass: () => [] }));
jest.mock("@/hooks/useMeetingWindows", () => ({ useMeetingWindows: () => ({ openMeetingWindow: jest.fn() }) }));
jest.mock("@refinedev/core", () => ({ useCreate: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("@/components/ui/toaster", () => ({ toaster: { error: jest.fn() } }));
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}));
jest.mock("@/components/chat-message", () => ({ ChatMessageItem: () => null }));
jest.mock("@/components/ui/message-input", () => ({
  __esModule: true,
  default: ({ ariaLabel }: { ariaLabel?: string }) => (
    <div>
      <textarea aria-label={ariaLabel} />
      <button type="button">Send</button>
    </div>
  )
}));
const MOCK_MESSAGES: never[] = [];
const MOCK_CONTROLLER = { isMessageMarkedAsRead: () => false };
const MOCK_CHAT = {
  sendMessage: jest.fn(),
  markMessageAsRead: jest.fn(),
  isConnected: true,
  isValidating: false,
  isAuthorized: true,
  connectionError: null,
  readReceipts: []
};
jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useHelpRequestMessages: () => MOCK_MESSAGES,
  useOfficeHoursController: () => MOCK_CONTROLLER,
  useRealtimeChat: () => MOCK_CHAT,
  useHelpRequest: () => mockRequest
}));

function Harness({ readOnly, dialog = false }: { readOnly: boolean; dialog?: boolean }) {
  return (
    <ChakraProvider value={defaultSystem}>
      <RealtimeChat request_id={1} readOnly={readOnly} />
      {dialog && (
        <div role="dialog" aria-modal="true" aria-label="Did your problem get fixed?">
          <button type="button" autoFocus>
            Yes, it&apos;s fixed
          </button>
        </div>
      )}
    </ChakraProvider>
  );
}

function liveRegion() {
  return screen.getByRole("status");
}

describe("RealtimeChat resolve transition (#1383)", () => {
  beforeAll(() => {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
      observe() {}
      disconnect() {}
    };
  });

  beforeEach(() => {
    mockRequest = { id: 1, status: "in_progress", is_video_live: false };
    mockIsViewingAsStudent = false;
  });

  const withStatus = (status: string) => ({ id: 1, status, is_video_live: false });

  it("mounts an empty polite live region before anything changes", () => {
    render(<Harness readOnly={false} />);
    const region = liveRegion();
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveTextContent("");
  });

  it("does not announce a chat that was already historical when it opened", () => {
    mockRequest = withStatus("resolved");
    render(<Harness readOnly />);
    expect(liveRegion()).toHaveTextContent("");
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
  });

  it("announces the resolve and moves focus from the composer to the read-only notice", () => {
    const { rerender } = render(<Harness readOnly={false} />);
    const input = screen.getByRole("textbox", { name: "Type your message" });
    act(() => input.focus());
    expect(input).toHaveFocus();

    mockRequest = withStatus("resolved");
    rerender(<Harness readOnly />);

    expect(screen.queryByRole("textbox", { name: "Type your message" })).not.toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent("This help request was resolved. The chat is now read-only.");
    const notice = screen.getByTestId("chat-read-only-notice");
    expect(notice).toHaveAttribute("tabindex", "-1");
    expect(notice).toHaveFocus();
    expect(notice).toHaveTextContent("This is a historical chat view. New messages cannot be sent.");
  });

  it("moves focus when the Send button had focus, and says closed for a closed ticket", () => {
    const { rerender } = render(<Harness readOnly={false} />);
    act(() => screen.getByRole("button", { name: "Send" }).focus());

    mockRequest = withStatus("closed");
    rerender(<Harness readOnly />);

    expect(liveRegion()).toHaveTextContent("This help request was closed. The chat is now read-only.");
    expect(screen.getByTestId("chat-read-only-notice")).toHaveFocus();
  });

  it("leaves focus in the check-in dialog when it took focus first", () => {
    const { rerender } = render(<Harness readOnly={false} />);
    const input = screen.getByRole("textbox", { name: "Type your message" });
    act(() => input.focus());

    // The check-in dialog opens and focuses its first button; the composer gets a blur.
    rerender(<Harness readOnly={false} dialog />);
    const dialogButton = screen.getByRole("button", { name: "Yes, it's fixed" });
    act(() => dialogButton.focus());
    expect(dialogButton).toHaveFocus();

    mockRequest = withStatus("resolved");
    rerender(<Harness readOnly dialog />);

    expect(dialogButton).toHaveFocus();
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
    expect(liveRegion()).toHaveTextContent("This help request was resolved. The chat is now read-only.");
  });

  it("does not move focus into the chat when a modal dialog is open, even if focus was lost", () => {
    const { rerender } = render(<Harness readOnly={false} />);
    act(() => screen.getByRole("textbox", { name: "Type your message" }).focus());

    // Same commit: the composer unmounts (no blur) and a modal dialog appears.
    mockRequest = withStatus("resolved");
    rerender(<Harness readOnly dialog />);
    // The dialog button may not have focused yet; either way the notice must not grab focus.
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
  });

  it("ignores a closed dialog that is still mounted with hidden", () => {
    const closedDialog = (
      <div role="dialog" aria-modal="true" hidden aria-label="Closed dialog">
        <button type="button">Inside closed dialog</button>
      </div>
    );
    const { rerender } = render(
      <>
        {closedDialog}
        <Harness readOnly={false} />
      </>
    );
    act(() => screen.getByRole("textbox", { name: "Type your message" }).focus());

    mockRequest = withStatus("resolved");
    rerender(
      <>
        {closedDialog}
        <Harness readOnly />
      </>
    );
    expect(screen.getByTestId("chat-read-only-notice")).toHaveFocus();
  });

  it("does not move focus when the student was elsewhere on the page", () => {
    const { rerender } = render(
      <>
        <button type="button">Elsewhere</button>
        <Harness readOnly={false} />
      </>
    );
    const input = screen.getByRole("textbox", { name: "Type your message" });
    act(() => input.focus());
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());

    mockRequest = withStatus("resolved");
    rerender(
      <>
        <button type="button">Elsewhere</button>
        <Harness readOnly />
      </>
    );

    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
    expect(liveRegion()).toHaveTextContent("This help request was resolved. The chat is now read-only.");
  });

  it("announces closure when staff end a resolved ticket, without moving focus again", () => {
    const { rerender } = render(
      <>
        <button type="button">Elsewhere</button>
        <Harness readOnly={false} />
      </>
    );
    act(() => screen.getByRole("textbox", { name: "Type your message" }).focus());

    mockRequest = withStatus("resolved");
    rerender(
      <>
        <button type="button">Elsewhere</button>
        <Harness readOnly />
      </>
    );
    expect(liveRegion()).toHaveTextContent("This help request was resolved. The chat is now read-only.");
    expect(screen.getByTestId("chat-read-only-notice")).toHaveFocus();

    // The student moves on while the check-in is pending; staff then click "End ticket".
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    mockRequest = withStatus("closed");
    rerender(
      <>
        <button type="button">Elsewhere</button>
        <Harness readOnly />
      </>
    );

    expect(liveRegion()).toHaveTextContent("This help request was closed. The chat is now read-only.");
    expect(elsewhere).toHaveFocus();
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
  });

  it("announces closure of a resolved ticket that was already read-only when the chat opened", () => {
    mockRequest = withStatus("resolved");
    const { rerender } = render(<Harness readOnly />);
    expect(liveRegion()).toHaveTextContent("");

    mockRequest = withStatus("closed");
    rerender(<Harness readOnly />);
    expect(liveRegion()).toHaveTextContent("This help request was closed. The chat is now read-only.");
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
  });

  it("clears the announcement when the ticket reopens, so the next resolve is announced again", () => {
    const { rerender } = render(<Harness readOnly={false} />);
    mockRequest = withStatus("resolved");
    rerender(<Harness readOnly />);
    expect(liveRegion()).toHaveTextContent("resolved");

    mockRequest = withStatus("open");
    rerender(<Harness readOnly={false} />);
    expect(liveRegion()).toHaveTextContent("");
    expect(screen.getByRole("textbox", { name: "Type your message" })).toBeInTheDocument();
  });

  it("does not announce resolved when readOnly toggles on while status stays open", () => {
    mockRequest = { id: 1, status: "open", is_video_live: false };
    const { rerender } = render(<Harness readOnly={false} />);
    act(() => screen.getByRole("textbox", { name: "Type your message" }).focus());

    rerender(<Harness readOnly />);

    expect(liveRegion()).toHaveTextContent("");
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
  });

  it("does not announce resolved when view-as-student enables read-only on an open request", () => {
    mockRequest = { id: 1, status: "open", is_video_live: false };
    const { rerender } = render(<Harness readOnly={false} />);
    expect(screen.getByRole("textbox", { name: "Type your message" })).toBeInTheDocument();

    mockIsViewingAsStudent = true;
    rerender(<Harness readOnly={false} />);

    expect(liveRegion()).toHaveTextContent("");
    expect(screen.getByTestId("chat-read-only-notice")).toHaveTextContent(
      "Read-only preview of the student's view. Replies are disabled."
    );
  });

  it("does not announce resolved when a historical read-only chat hydrates its resolved status", () => {
    mockRequest = undefined;
    const { rerender } = render(<Harness readOnly />);
    expect(liveRegion()).toHaveTextContent("");

    mockRequest = { id: 1, status: "resolved", is_video_live: false };
    rerender(<Harness readOnly />);

    expect(liveRegion()).toHaveTextContent("");
    expect(screen.getByTestId("chat-read-only-notice")).not.toHaveFocus();
  });
});
