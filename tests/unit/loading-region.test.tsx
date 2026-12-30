/**
 * Page-level loading states used to be a bare spinner or skeleton, so NVDA read an empty main
 * landmark. LoadingRegion adds hidden text in reading order, and one announcement for a slow load.
 */
import { act, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem, Skeleton } from "@chakra-ui/react";
import { LiveAnnouncer } from "@/components/ui/live-announcer";
import { LOADING_ANNOUNCE_DELAY_MS, LoadingRegion } from "@/components/ui/loading-region";
import { AppNestedRouteLoadingSkeleton } from "@/components/ui/route-loading-skeleton";

/** The announcer waits two animation frames before it sets its text. */
const ANNOUNCER_FRAMES_MS = 100;

function page(content: React.ReactNode) {
  return (
    <ChakraProvider value={defaultSystem}>
      <LiveAnnouncer>
        <main>{content}</main>
      </LiveAnnouncer>
    </ChakraProvider>
  );
}

const announced = () => screen.getByRole("status").textContent;
const advance = (ms: number) => act(() => jest.advanceTimersByTime(ms));

describe("LoadingRegion", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("puts readable text in the page at once, before the visual and outside any live region", () => {
    render(
      page(
        <LoadingRegion label="Loading gradebook…">
          <Skeleton data-testid="visual" height="20px" />
        </LoadingRegion>
      )
    );
    const text = screen.getByText("Loading gradebook…");
    const visual = screen.getByTestId("visual");
    expect(screen.getByRole("main")).toContainElement(text);
    expect(text.compareDocumentPosition(visual) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Chakra's Skeleton sets visibility: hidden on its children, which would silence the text.
    expect(visual).not.toContainElement(text);
    expect(text.closest("[aria-live], [role=status], [aria-hidden=true]")).toBeNull();
    expect(announced()).toBe("");
  });

  it("announces a slow load once", () => {
    render(page(<LoadingRegion label="Loading gradebook…" />));
    advance(LOADING_ANNOUNCE_DELAY_MS - 1);
    expect(announced()).toBe("");
    advance(1 + ANNOUNCER_FRAMES_MS);
    expect(announced()).toBe("Loading gradebook…");
    advance(60_000);
    expect(announced()).toBe("");
  });

  it("says nothing about a load that finishes before the delay", () => {
    const { rerender } = render(page(<LoadingRegion label="Loading gradebook…" />));
    advance(LOADING_ANNOUNCE_DELAY_MS - 1);
    rerender(page(<p>Grades</p>));
    advance(60_000);
    expect(announced()).toBe("");
    expect(screen.queryByText("Loading gradebook…")).not.toBeInTheDocument();
  });

  it("keeps the text but not the announcement with announce={false}", () => {
    render(page(<LoadingRegion label="Loading group information…" announce={false} />));
    advance(LOADING_ANNOUNCE_DELAY_MS + ANNOUNCER_FRAMES_MS);
    expect(screen.getByText("Loading group information…")).toBeInTheDocument();
    expect(announced()).toBe("");
  });

  it("does not queue an announcement in a background tab", () => {
    jest.spyOn(document, "hidden", "get").mockReturnValue(true);
    render(page(<LoadingRegion label="Loading gradebook…" />));
    advance(LOADING_ANNOUNCE_DELAY_MS + ANNOUNCER_FRAMES_MS);
    expect(announced()).toBe("");
  });

  it("gives a route skeleton one message, however many skeletons it draws", () => {
    render(page(<AppNestedRouteLoadingSkeleton label="Loading surveys…" />));
    expect(screen.getAllByText(/loading/i)).toHaveLength(1);
    expect(screen.getByText("Loading surveys…")).toBeInTheDocument();
  });
});
