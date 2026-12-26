/**
 * Run from supabase/functions:  deno test _shared/ingestionSchema.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import { isIngestionSchemaNotReadyError } from "./ingestionSchema.ts";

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
