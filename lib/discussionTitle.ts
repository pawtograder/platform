import { useEffect } from "react";

/**
 * Formats a discussion thread page `<title>` to match the course layout
 * template (`%s · course · brand`, `app/course/[course_id]/layout.tsx`), so it
 * always ends in the product brand name (WCAG 2.4.2) and never emits
 * `"undefined"` while the thread or course is still loading.
 */
export function formatDiscussionThreadTitle(
  subject: string | null | undefined,
  courseName: string | null | undefined,
  brandName: string | null | undefined
): string {
  const scope = [courseName, brandName].filter((part): part is string => Boolean(part)).join(" · ");
  const base = scope ? `Discussion · ${scope}` : "Discussion";
  return subject ? `${subject} · ${base}` : base;
}

/**
 * Keeps `document.title` synchronized for client-rendered discussion threads.
 * Always writes a conforming title — including while `subject` is still
 * loading — because `app/course/[course_id]/discussion/layout.tsx` exports a
 * static `metadata.title`, so navigating from thread A to thread B reconciles
 * to the same `<title>` element and would otherwise leave thread A's subject in
 * the tab until thread B arrives.
 */
export function useDiscussionThreadDocumentTitle({
  subject,
  courseName,
  brandName
}: {
  subject: string | null | undefined;
  courseName: string | null | undefined;
  brandName: string | null | undefined;
}): void {
  useEffect(() => {
    document.title = formatDiscussionThreadTitle(subject, courseName, brandName);
  }, [subject, courseName, brandName]);
}
