/**
 * The deploy window of 20261226110000_submission_ingestion_leases.sql.
 *
 * Migrations run as a Job beside the edge-function rollout, so for a few minutes these functions can
 * run against a database that lacks the ingestion-lease RPCs and the new submissions columns, or a
 * PostgREST schema cache that has not reloaded yet. Treating that as a server fault would record a
 * workflow error on the student's run. Callers answer 503 instead. EventBridge redelivers, the PR
 * panel offers a retry, and pawtograder/assignment-action retries a 5xx five times over about 40
 * seconds; a run that still meets the 503 fails, and the student re-runs it.
 *
 * The same codes after the rollout mean a real schema bug (a renamed column, a typo in a select, a
 * schema cache that never reloaded), and every submission would answer 503 until it is fixed. So
 * each occurrence is also reported to Sentry as a warning under one fingerprint per call site and
 * code, at most once every five minutes per isolate.
 */
import * as Sentry from "npm:@sentry/deno@10.10.0";

/**
 * PostgREST: function (PGRST202) or column (PGRST204) not in the schema cache. PostgreSQL: undefined
 * function (42883) or column (42703).
 */
const SCHEMA_NOT_READY_CODES = new Set(["PGRST202", "PGRST204", "42883", "42703"]);

export const INGESTION_SCHEMA_UPDATING_MESSAGE =
  "Pawtograder is being updated and could not save this submission yet. It will be retried; if it is not, re-run the workflow in a few minutes.";

/** The first element of every report's Sentry fingerprint. */
export const INGESTION_SCHEMA_NOT_READY_FINGERPRINT = "ingestion-schema-not-ready";

/** How often one isolate reports the same call site and code. */
export const INGESTION_SCHEMA_REPORT_INTERVAL_MS = 5 * 60 * 1000;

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

const lastReportedAt = new Map<string, number>();

/**
 * Whether to send a report for `key` now: the first time, then once per
 * {@link INGESTION_SCHEMA_REPORT_INTERVAL_MS}. Records the report when it says yes.
 */
export function shouldReportIngestionSchemaNotReady(key: string, nowMs: number = Date.now()): boolean {
  const last = lastReportedAt.get(key);
  if (last !== undefined && nowMs - last < INGESTION_SCHEMA_REPORT_INTERVAL_MS) return false;
  lastReportedAt.set(key, nowMs);
  return true;
}

/** Test hook: forget every recorded report. */
export function resetIngestionSchemaReportsForTest(): void {
  lastReportedAt.clear();
}

/**
 * Reports a schema-not-ready error to Sentry as a warning, throttled per isolate. `where` names the
 * call site and must be a constant: it is part of the fingerprint.
 */
export function reportIngestionSchemaNotReady(
  error: { code?: string | null; message?: string | null } | null | undefined,
  where: string,
  scope?: Sentry.Scope
): void {
  const code = error?.code ?? "unknown";
  if (!shouldReportIngestionSchemaNotReady(`${where}:${code}`)) return;
  const reportScope = scope ? scope.clone() : new Sentry.Scope();
  reportScope.setLevel("warning");
  reportScope.setFingerprint([INGESTION_SCHEMA_NOT_READY_FINGERPRINT, where, code]);
  reportScope.setTag("ingestion_schema_not_ready", code);
  reportScope.setContext("ingestion_schema", { where, code, detail: error?.message ?? null });
  Sentry.captureMessage(`Ingestion schema not ready (${code}) in ${where}; answering 503`, reportScope);
}
