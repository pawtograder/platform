import SessionUserRecovery from "@/components/SessionUserRecovery";
import { ProctorNav } from "@/components/proctor/ProctorNav";
import { ProctorPostHogGuard } from "@/components/proctor/ProctorPostHogGuard";
import { getBranding } from "@/lib/branding";
import { canManageCenter, requireProctorUser } from "@/lib/cbtf/proctorAccess";
import { TimeZoneProvider } from "@/lib/TimeZoneProvider";
import { Box } from "@chakra-ui/react";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const brandName = getBranding().name;
  return {
    title: {
      default: `Check-In Desk · ${brandName}`,
      template: `%s · Check-In Desk · ${brandName}`
    }
  };
}

/**
 * Chrome for the CBTF check-in desk. Runs beside the PrairieTest window, so it is one compact row.
 *
 * No BugReportIdentity here, and `/proctor` is not in ROUTE_POLICY (lib/bugReport/routePolicy.ts):
 * the bug-report recorder stays off on these pages, which show student photos and NUIDs.
 *
 * PostHog is kept out too: `ProctorPostHogGuard` stops session recording, and the `ph-no-capture`
 * wrapper blocks recording and autocapture of everything on the page.
 */
export default async function ProctorLayout({ children }: { children: ReactNode }) {
  const { user, access } = await requireProctorUser("/proctor");
  if (access.centers.length === 0 && !access.isPlatformAdmin) redirect("/course");

  const timeZone = access.centers[0]?.center.time_zone ?? "America/New_York";
  const centers = access.centers.map(({ center, role }) => ({
    id: center.id,
    name: center.name,
    enabled: center.enabled,
    canManage: canManageCenter(role)
  }));

  return (
    <TimeZoneProvider courseTimeZone={timeZone}>
      <SessionUserRecovery userId={user.id} />
      <ProctorPostHogGuard />
      <Box
        minH="100vh"
        bg="bg.canvas"
        className="ph-no-capture"
        data-ph-capture-attribute-ignore="true"
        data-testid="proctor-layout-root"
      >
        <ProctorNav centers={centers} isPlatformAdmin={access.isPlatformAdmin} />
        <Box
          as="main"
          id="main-content"
          tabIndex={-1}
          maxW="8xl"
          mx="auto"
          px={{ base: 2, md: 4 }}
          py={{ base: 2, md: 4 }}
          _focusVisible={{ outline: "2px solid", outlineColor: "orange.500", outlineOffset: "2px" }}
        >
          {children}
        </Box>
      </Box>
    </TimeZoneProvider>
  );
}
