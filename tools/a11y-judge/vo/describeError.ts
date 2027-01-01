/**
 * One line with an error and everything that caused it. Guidepup puts the real
 * failure (an osascript permission error, say) in `cause`, not in the message.
 */
export function describeError(error: unknown): string {
  const parts: string[] = [];
  for (let e = error; e !== undefined && e !== null; e = e instanceof Error ? e.cause : undefined) {
    parts.push((e instanceof Error ? e.message : String(e)).replace(/\s*\n\s*/g, " ").trim());
  }
  return parts.join(" ← ");
}
