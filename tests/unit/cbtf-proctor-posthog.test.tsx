/**
 * The CBTF check-in desk shows student photos, NUIDs and accommodations, so PostHog must never
 * record or autocapture it:
 *   - instrumentation-client.ts starts neither session recording nor autocapture in a tab that
 *     opens on /proctor or /proctor/*;
 *   - ProctorPostHogGuard stops a recording that was already running when the desk mounts;
 *   - app/proctor/layout.tsx wraps the page in `ph-no-capture`, and the verification card marks
 *     the photo itself.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

const mockStopSessionRecording = jest.fn();
const mockPosthogInit = jest.fn();
jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    init: (...args: unknown[]) => mockPosthogInit(...args),
    stopSessionRecording: () => mockStopSessionRecording()
  }
}));
jest.mock("@/lib/cbtf/proctorAccess", () => ({
  requireProctorUser: jest.fn(async () => ({
    user: { id: "u1" },
    access: {
      isPlatformAdmin: false,
      centers: [{ center: { id: 3, name: "WVH CBTF", enabled: true, time_zone: "America/New_York" }, role: "proctor" }]
    }
  })),
  canManageCenter: () => false
}));
jest.mock("@/components/SessionUserRecovery", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/proctor/ProctorNav", () => ({ ProctorNav: () => <nav>nav</nav> }));
jest.mock("@/lib/TimeZoneProvider", () => ({ TimeZoneProvider: ({ children }: { children: ReactNode }) => children }));
jest.mock("@/lib/branding", () => ({ getBranding: () => ({ name: "Pawtograder" }) }));
jest.mock("next/navigation", () => ({ redirect: jest.fn(), useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock("@/lib/edgeFunctions", () => ({ proctorCheckIn: jest.fn() }));
jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({}) }));

import ProctorLayout from "@/app/proctor/layout";
import { ProctorPostHogGuard } from "@/components/proctor/ProctorPostHogGuard";
import { StudentVerificationCard } from "@/components/proctor/StudentVerificationCard";
import type { ProctorLookupStudentResponse } from "@/supabase/functions/_shared/FunctionTypes";

const wrap = (ui: ReactNode) => render(<ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>);

beforeEach(() => mockStopSessionRecording.mockReset());

describe("ProctorPostHogGuard", () => {
  it("stops session recording on mount", () => {
    wrap(<ProctorPostHogGuard />);
    expect(mockStopSessionRecording).toHaveBeenCalledTimes(1);
  });

  it("does not throw when PostHog is not initialized", () => {
    mockStopSessionRecording.mockImplementation(() => {
      throw new Error("not loaded");
    });
    expect(() => wrap(<ProctorPostHogGuard />)).not.toThrow();
  });
});

describe("proctor layout", () => {
  it("mounts the guard and wraps the desk in ph-no-capture", async () => {
    const ui = await ProctorLayout({ children: <p data-testid="desk-child">desk</p> });
    wrap(ui);
    const root = screen.getByTestId("proctor-layout-root");
    expect(root).toHaveClass("ph-no-capture");
    expect(root).toHaveAttribute("data-ph-capture-attribute-ignore", "true");
    expect(root).toContainElement(screen.getByTestId("desk-child"));
    expect(mockStopSessionRecording).toHaveBeenCalled();
  });
});

describe("StudentVerificationCard", () => {
  it("marks the photo and the card ph-no-capture", () => {
    const lookup: ProctorLookupStudentResponse = {
      testing_center_id: 3,
      method: "card_tap",
      looked_up_at: "2026-12-17T14:50:00Z",
      location_id: null,
      card_fingerprint: "fp_0123456789ab",
      khoury_status: "found",
      khoury_unavailable: false,
      student: {
        nuid: "001234567",
        email: "husky.j@northeastern.edu",
        first_name: "Jane",
        last_name: "Husky",
        preferred_name: null,
        display_name: "Jane Husky",
        card_status: "active",
        photo_data_url: "data:image/png;base64,iVBORw0KGgo=",
        photo_rejected: false
      },
      prairietest_status: "ok",
      prairietest_unavailable: false,
      photo_withheld_no_reservation: false,
      candidates: [],
      recommended_reservation_id: null,
      identity_mismatch: false,
      warnings: []
    };
    wrap(
      <StudentVerificationCard
        sessionKey="s1"
        center={{ id: 3, name: "WVH", time_zone: "America/New_York", photo_idle_clear_seconds: 60 }}
        lookup={lookup}
        locationId={null}
        isWithinScanGuard={() => false}
        onClear={jest.fn()}
        onCheckedIn={jest.fn()}
      />
    );
    const photo = screen.getByTestId("cbtf-student-photo");
    expect(photo).toHaveClass("ph-no-capture");
    expect(photo).toHaveAttribute("data-ph-capture-attribute-ignore", "true");
    expect(screen.getByTestId("cbtf-verification-card")).toHaveClass("ph-no-capture");
  });
});

describe("instrumentation-client PostHog init", () => {
  const initOptionsAt = (pathname: string): Record<string, unknown> => {
    window.history.pushState({}, "", pathname);
    const saved = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    let options: Record<string, unknown> = {};
    try {
      mockPosthogInit.mockReset();
      jest.isolateModules(() => {
        jest.doMock("@sentry/nextjs", () => ({ init: jest.fn(), captureRouterTransitionStart: jest.fn() }));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require("@/instrumentation-client");
        expect(mockPosthogInit).toHaveBeenCalledTimes(1);
        options = mockPosthogInit.mock.calls[0][1];
      });
    } finally {
      process.env.NEXT_PUBLIC_POSTHOG_KEY = saved;
      window.history.pushState({}, "", "/");
    }
    return options;
  };

  it.each(["/proctor", "/proctor/3", "/proctor/3/audit"])("starts neither recording nor autocapture on %s", (path) => {
    const options = initOptionsAt(path);
    expect(options.disable_session_recording).toBe(true);
    expect(options.autocapture).toBe(false);
  });

  it.each(["/course", "/proctors", "/admin/testing-centers"])("leaves the defaults alone on %s", (path) => {
    const options = initOptionsAt(path);
    expect(options).not.toHaveProperty("disable_session_recording");
    expect(options).not.toHaveProperty("autocapture");
  });
});
