/**
 * VoiceOver answers AppleScript before its cursor can move. Guidepup's start()
 * waits for the first, so a move sent straight afterwards can fail with
 * errAEEventNotHandled ("right doesn't understand the "move" message", -1708).
 */
const MOVE_NOT_HANDLED = "(-1708)";

export function isMoveNotHandled(error: unknown): boolean {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e.message.includes(MOVE_NOT_HANDLED)) return true;
  }
  return false;
}

export interface FirstMoveOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * Repeat `move` while VoiceOver reports -1708, and return how many attempts it
 * took. Any other error is thrown at once; the last -1708 is thrown when time
 * runs out.
 */
export async function waitForFirstMove(
  move: () => Promise<unknown>,
  { timeoutMs = 20_000, intervalMs = 1_000 }: FirstMoveOptions = {}
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    try {
      await move();
      return attempt;
    } catch (error) {
      if (!isMoveNotHandled(error) || Date.now() + intervalMs > deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
