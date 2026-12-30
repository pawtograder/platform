import { HASH_TARGET_SCROLL_EVENT, scrollToHashTargetWhenReady } from "@/lib/scrollToHashTarget";
import { type RefObject, useEffect } from "react";

/**
 * Scrolls to `targetId` when it matches the URL hash, waiting for the target to render and
 * keeping it in view while asynchronously loaded content settles. Re-runs on `hashchange`
 * (including same-page jumps and Back/Forward) and on explicit same-hash re-scroll requests.
 * Pass `ref` when the component owns the target element; otherwise the element is looked up by id.
 *
 * When duplicate DOM elements share the same `targetId` (e.g. an individually graded group rubric
 * rendering the same bare-check regrade request per student), only the first connected element
 * (`document.getElementById(targetId)`) owns scrolling so instances never fight over `scrollIntoView`.
 */
export function useScrollToHashTarget(targetId: string | undefined, ref?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!targetId) return;
    const getElement = ref
      ? () => {
          const element = ref.current;
          if (!element) return null;
          const canonical = document.getElementById(targetId);
          if (canonical && canonical !== element) return null;
          return element;
        }
      : undefined;

    const start = () => {
      if (ref) {
        const element = ref.current;
        const canonical = document.getElementById(targetId);
        if (element && canonical && canonical !== element) {
          return () => {};
        }
      }
      return scrollToHashTargetWhenReady(targetId, getElement);
    };

    let cancel = start();

    const run = () => {
      cancel();
      cancel = start();
    };

    const onRequestScroll = (event: Event) => {
      if ((event as CustomEvent<string>).detail === targetId) {
        run();
      }
    };

    window.addEventListener("hashchange", run);
    window.addEventListener(HASH_TARGET_SCROLL_EVENT, onRequestScroll);

    return () => {
      window.removeEventListener("hashchange", run);
      window.removeEventListener(HASH_TARGET_SCROLL_EVENT, onRequestScroll);
      cancel();
    };
  }, [targetId, ref]);
}
