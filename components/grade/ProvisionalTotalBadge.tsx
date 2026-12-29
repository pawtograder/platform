"use client";

import { Tooltip } from "@/components/ui/tooltip";
import { Badge } from "@chakra-ui/react";

/**
 * Staff-only marker for a grading total whose review is not released (#1201). The live total
 * counts every rubric criterion as it stands, so a deduct-from-total criterion nobody has graded
 * yet still counts at full credit. Students see the autograder score and "Manual grading pending"
 * until release.
 */
export default function ProvisionalTotalBadge({ size = "sm" }: { size?: "xs" | "sm" | "md" }) {
  return (
    <Tooltip content="Not released. Until you release this grade, students see their autograder score, if any, and 'Manual grading pending'.">
      <Badge colorPalette="orange" variant="subtle" size={size} data-testid="provisional-total-badge">
        Provisional
      </Badge>
    </Tooltip>
  );
}
