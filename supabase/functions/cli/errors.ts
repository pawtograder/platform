/**
 * CLI-specific error class for command failures.
 */

export class CLICommandError extends Error {
  status: number;
  /** Sent with the message as `details`, e.g. what a partly written comment import committed. */
  details?: Record<string, unknown>;

  constructor(message: string, status: number = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = "CLICommandError";
    this.status = status;
    this.details = details;
  }
}
