/**
 * In-memory stand-in for the admin Supabase client, covering only the calls RepoPush.ts and forgejo-repo-webhook make.
 * `eq` and `ilike` filters are applied to the rows, so a test can tell a provider-scoped lookup from
 * one that ignores the provider, and an escaped ILIKE pattern from a wildcard. A `select` that names its
 * columns returns only those (and the named embedded relations), so code that reads a column it forgot to
 * select sees it missing, as it would against PostgREST. Used by RepoPush.test.ts, PushDirectSubmission.test.ts
 * and forgejo-repo-webhook/webhook.test.ts.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

type Row = Record<string, unknown>;

export type FakeQuery = { table: string; filters: [string, unknown][] };

/** An `ilike` filter, as recorded in `FakeQuery.filters`. */
export type IlikeFilter = { ilike: string };
/** An `in` filter, as recorded in `FakeQuery.filters`. */
export type InFilter = { in: unknown[] };

/** Postgres ILIKE with its default escape character, `\`. */
function ilikeMatches(pattern: string, value: string): boolean {
  const literal = (c: string) => c.replace(/[.*+?^${}()|[\]\\/\-]/g, "\\$&");
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") source += literal(pattern[++i] ?? "");
    else if (c === "%") source += ".*";
    else if (c === "_") source += ".";
    else source += literal(c);
  }
  return new RegExp(`^${source}$`, "is").test(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Row)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function matches(row: Row, [column, value]: [string, unknown]): boolean {
  const ilike = (value as IlikeFilter | null)?.ilike;
  if (typeof ilike === "string") return ilikeMatches(ilike, String(row[column]));
  const inList = (value as InFilter | null)?.in;
  if (Array.isArray(inList)) return inList.includes(row[column]);
  const path = column.split("->>");
  if (path.length === 2) {
    const field = (row[path[0]] as Row | null | undefined)?.[path[1]];
    return field !== undefined && field !== null && String(field) === value;
  }
  const cell = row[column];
  if (cell && typeof cell === "object" && typeof value === "string") {
    try {
      return canonicalJson(cell) === canonicalJson(JSON.parse(value));
    } catch {
      return false;
    }
  }
  return cell === value;
}

/**
 * The keys a PostgREST select list returns: its top-level columns and embedded relation names. Null
 * (return the whole row) for `*` or a renamed column (`alias:column`), which this fake does not model.
 */
export function selectedKeys(columns: string | undefined): string[] | null {
  if (columns === undefined) return null;
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const c of columns) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  parts.push(current);
  const keys: string[] = [];
  for (const part of parts) {
    const name = part
      .trim()
      .replace(/[!(][\s\S]*$/, "")
      .trim();
    if (name === "*" || name.includes(":")) return null;
    if (name) keys.push(name);
  }
  return keys;
}

function project(row: Row, keys: string[] | null): Row {
  if (!keys) return row;
  return Object.fromEntries(keys.filter((k) => k in row).map((k) => [k, row[k]]));
}

export function fakeSupabase(
  tables: Record<string, Row[]>,
  opts: {
    insertError?: { code: string; message: string };
    uniqueKeys?: Record<string, (row: Row) => string | null>;
  } = {}
) {
  const queries: FakeQuery[] = [];
  const inserts: { table: string; row: Row }[] = [];
  const updates: { table: string; values: Row; filters: [string, unknown][] }[] = [];
  const upserts: { table: string; row: Row; options: unknown }[] = [];
  const client = {
    from(table: string) {
      const query: FakeQuery = { table, filters: [] };
      let updateValues: Row | null = null;
      let selected: string[] | null = null;
      const rows = () => (tables[table] ?? []).filter((row) => query.filters.every((filter) => matches(row, filter)));
      const chain = {
        select(columns?: string) {
          selected = selectedKeys(columns);
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        eq(column: string, value: unknown) {
          query.filters.push([column, value]);
          return chain;
        },
        is(column: string, value: unknown) {
          query.filters.push([column, value]);
          return chain;
        },
        ilike(column: string, pattern: string) {
          query.filters.push([column, { ilike: pattern } satisfies IlikeFilter]);
          return chain;
        },
        in(column: string, values: unknown[]) {
          query.filters.push([column, { in: values } satisfies InFilter]);
          return chain;
        },
        maybeSingle() {
          queries.push(query);
          const row = rows()[0];
          return Promise.resolve({ data: row ? project(row, selected) : null, error: null });
        },
        then(resolve: (result: { data: Row[] | null; error: null }) => unknown) {
          if (updateValues) {
            const values = updateValues;
            const matched = rows();
            for (const row of matched) Object.assign(row, values);
            updates.push({ table, values, filters: query.filters });
            return Promise.resolve({ data: matched, error: null }).then(resolve);
          }
          queries.push(query);
          return Promise.resolve({ data: rows().map((row) => project(row, selected)), error: null }).then(resolve);
        },
        update(values: Row) {
          updateValues = values;
          return chain;
        },
        upsert(row: Row, options?: unknown) {
          upserts.push({ table, row, options });
          return Promise.resolve({ error: null });
        },
        insert(row: Row) {
          if (opts.insertError) return Promise.resolve({ error: opts.insertError });
          const key = opts.uniqueKeys?.[table];
          const k = key?.(row);
          if (key && k !== null && k !== undefined && (tables[table] ?? []).some((r) => key(r) === k)) {
            return Promise.resolve({ error: { code: "23505", message: "duplicate key value" } });
          }
          inserts.push({ table, row });
          (tables[table] ??= []).push({ id: inserts.length, ...row });
          return Promise.resolve({ error: null });
        }
      };
      return chain;
    }
  };
  return { client: client as unknown as SupabaseClient<Database>, queries, inserts, updates, upserts };
}

/** A `repositories` row with the fields the push handler reads. */
export function repositoryRow(overrides: Row = {}): Database["public"]["Tables"]["repositories"]["Row"] {
  return {
    id: 1,
    class_id: 10,
    assignment_id: 100,
    assignment_group_id: null,
    profile_id: "student-profile",
    repository: "cs101/hw1-alex",
    git_provider: "github",
    is_github_ready: true,
    ...overrides
  } as unknown as Database["public"]["Tables"]["repositories"]["Row"];
}
