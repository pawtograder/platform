/// <reference lib="deno.ns" />
import { assertEquals } from "jsr:@std/assert@^1";
import { dedupeIncompleteValues, pickPreferredGradebookValue, pushMissingDependenciesToContext } from "./shared.ts";

// gradebook_columns.optional_for_completeness: a dependency marked optional never lands in the
// reading column's incomplete_values, whether it is blank, missing, or itself incomplete. A
// dependency not marked optional behaves exactly as before.

const dep = (
  column_slug: string,
  score: number | null,
  extra: {
    is_missing?: boolean;
    is_excused?: boolean;
    optional_for_completeness?: boolean | null;
    incomplete_values?: unknown;
  } = {}
) => ({ column_slug, score, score_override: null, is_missing: extra.is_missing ?? false, ...extra });

const missingOf = (ctx: { incomplete_values: { missing?: { gradebook_columns?: string[] } } | null }) =>
  dedupeIncompleteValues(ctx.incomplete_values)?.missing?.gradebook_columns ?? [];

Deno.test("optional_for_completeness: false: a blank score is recorded as missing", () => {
  const ctx = { incomplete_values: null };
  pushMissingDependenciesToContext(ctx, dep("dist-ladder", null, { optional_for_completeness: false }));
  assertEquals(missingOf(ctx), ["dist-ladder"]);
});

Deno.test("optional_for_completeness: unset: unchanged behavior, blank score is missing", () => {
  const ctx = { incomplete_values: null };
  pushMissingDependenciesToContext(ctx, dep("dist-ladder", null));
  assertEquals(missingOf(ctx), ["dist-ladder"]);
});

Deno.test("optional_for_completeness: true: a blank score is never recorded", () => {
  const ctx = { incomplete_values: null };
  pushMissingDependenciesToContext(ctx, dep("dist-ladder", null, { optional_for_completeness: true }));
  assertEquals(ctx.incomplete_values, null);
});

Deno.test("optional_for_completeness: true: is_missing is never recorded", () => {
  const ctx = { incomplete_values: null };
  pushMissingDependenciesToContext(
    ctx,
    dep("bonus-reflections", 0, { is_missing: true, optional_for_completeness: true })
  );
  assertEquals(ctx.incomplete_values, null);
});

Deno.test("optional_for_completeness: true: nested missing of the optional column does not propagate", () => {
  const ctx = { incomplete_values: null };
  pushMissingDependenciesToContext(
    ctx,
    dep("band-distinction", 2, {
      optional_for_completeness: true,
      incomplete_values: { missing: { gradebook_columns: ["dist-red-team"] } }
    })
  );
  assertEquals(ctx.incomplete_values, null);
});

Deno.test("optional_for_completeness: mixed list records only the required blanks", () => {
  const ctx = { incomplete_values: null };
  pushMissingDependenciesToContext(ctx, [
    dep("pass-m1-accepted", 1),
    dep("pass-d2-requirements", null),
    dep("dist-ladder", null, { optional_for_completeness: true }),
    dep("dist-fire-led", null, { is_missing: true, optional_for_completeness: true })
  ]);
  assertEquals(missingOf(ctx), ["pass-d2-requirements"]);
});

Deno.test("pickPreferredGradebookValue keeps the optional flag from the base row when an override wins", () => {
  const base = { ...dep("x", 3, { optional_for_completeness: true }), score_override: 5 as number | null };
  const override = { ...dep("x", 3), score_override: null as number | null };
  const picked = pickPreferredGradebookValue(override, base);
  assertEquals(picked?.score, 5);
  assertEquals(picked?.optional_for_completeness, true);
});

Deno.test("excused score does not propagate a direct or nested missing dependency", () => {
  const ctx: { incomplete_values: null } = { incomplete_values: null };
  pushMissingDependenciesToContext(
    ctx,
    dep("excused", null, {
      is_excused: true,
      is_missing: true,
      incomplete_values: { missing: { gradebook_columns: ["child"] } }
    })
  );
  assertEquals(ctx.incomplete_values, null);
});
