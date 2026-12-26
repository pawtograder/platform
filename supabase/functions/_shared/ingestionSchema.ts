/**
 * The deploy window of 20261226110000_submission_ingestion_leases.sql.
 *
 * Migrations run as a Job beside the edge-function rollout, so for a few minutes these functions can
 * run against a database that lacks the ingestion-lease RPCs and the new submissions columns, or a
 * PostgREST schema cache that has not reloaded yet. Treating that as a server fault would record a
 * workflow error on the student's run and report it to Sentry. Callers answer 503 instead, which
 * the grading action, EventBridge and the PR panel retry.
 */

/**
 * PostgREST: function (PGRST202) or column (PGRST204) not in the schema cache. PostgreSQL: undefined
 * function (42883) or column (42703).
 */
const SCHEMA_NOT_READY_CODES = new Set(["PGRST202", "PGRST204", "42883", "42703"]);

export const INGESTION_SCHEMA_UPDATING_MESSAGE =
  "Pawtograder is being updated and could not save this submission yet. It will be retried; if it is not, re-run the workflow in a few minutes.";

/** Whether a Supabase error says a function or column the ingestion code needs does not exist yet. */
export function isIngestionSchemaNotReadyError(error: { code?: string | null } | null | undefined): boolean {
  return typeof error?.code === "string" && SCHEMA_NOT_READY_CODES.has(error.code);
}

/** Thrown by shared ingestion code when {@link isIngestionSchemaNotReadyError} holds. */
export class IngestionSchemaNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestionSchemaNotReadyError";
  }
}
