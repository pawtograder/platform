import { scrollToHashTargetWhenReady } from "@/lib/scrollToHashTarget";
import { type RefObject, useEffect } from "react";

/**
 * Scrolls to `targetId` when it matches the URL hash, waiting for the target to render and
 * keeping it in view while asynchronously loaded content settles. Pass `ref` when the component
 * owns the target element; otherwise the element is looked up by id.
 */
export function useScrollToHashTarget(targetId: string | undefined, ref?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!targetId) return;
    return scrollToHashTargetWhenReady(targetId, ref ? () => ref.current : undefined);
  }, [targetId, ref]);
}
