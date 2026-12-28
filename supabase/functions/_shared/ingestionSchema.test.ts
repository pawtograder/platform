/**
 * Run from supabase/functions:  deno test _shared/ingestionSchema.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  INGESTION_SCHEMA_REPORT_INTERVAL_MS,
  isIngestionSchemaNotReadyError,
  resetIngestionSchemaReportsForTest,
  shouldReportIngestionSchemaNotReady
} from "./ingestionSchema.ts";

Deno.test("a missing function or column is the deploy window", () => {
  for (const code of ["PGRST202", "PGRST204", "42883", "42703"]) {
    assertEquals(isIngestionSchemaNotReadyError({ code }), true, code);
  }
});

Deno.test("other errors are not", () => {
  for (const error of [
    null,
    undefined,
    {},
    { code: null },
    { code: "23505" },
    { code: "PGRST116" },
    { code: "57014" }
  ]) {
    assertEquals(isIngestionSchemaNotReadyError(error), false, JSON.stringify(error));
  }
});

Deno.test("a call site and code is reported once per interval, each separately", () => {
  resetIngestionSchemaReportsForTest();
  const t0 = 1_000_000;
  assertEquals(shouldReportIngestionSchemaNotReady("autograder-create-submission:42703", t0), true);
  assertEquals(shouldReportIngestionSchemaNotReady("autograder-create-submission:42703", t0 + 1000), false);
  assertEquals(shouldReportIngestionSchemaNotReady("autograder-create-submission:PGRST202", t0 + 1000), true);
  assertEquals(shouldReportIngestionSchemaNotReady("pr-link-confirm:42703", t0 + 1000), true);
  assertEquals(
    shouldReportIngestionSchemaNotReady(
      "autograder-create-submission:42703",
      t0 + INGESTION_SCHEMA_REPORT_INTERVAL_MS - 1
    ),
    false
  );
  assertEquals(
    shouldReportIngestionSchemaNotReady("autograder-create-submission:42703", t0 + INGESTION_SCHEMA_REPORT_INTERVAL_MS),
    true
  );
  resetIngestionSchemaReportsForTest();
});
