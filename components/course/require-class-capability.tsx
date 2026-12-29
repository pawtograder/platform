import { userHasClassCapability } from "@/lib/ssrUtils";
import type { ReactNode } from "react";
import { NoAccessPage } from "./no-access";

/**
 * Server gate for a page that needs a capability (#1010). Without it, the viewer sees
 * {@link NoAccessPage} with a link to `fallbackHref`, instead of a silent redirect. A list means
 * any one of them is enough. The database still enforces every action on the page.
 */
export async function RequireClassCapability({
  courseId,
  capability,
  fallbackHref,
  fallbackLabel,
  children
}: {
  courseId: number;
  capability: string | readonly string[];
  fallbackHref: string;
  fallbackLabel: string;
  children: ReactNode;
}) {
  if (!(await userHasClassCapability(courseId, capability))) {
    return <NoAccessPage href={fallbackHref} linkLabel={fallbackLabel} />;
  }
  return <>{children}</>;
}
