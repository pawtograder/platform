/**
 * Run from supabase/functions:  deno test _shared/prPendingVersions.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import { isSupersededPendingPrVersion } from "./prPendingVersions.ts";

const at = (minute: number) => `2026-12-26T12:${String(minute).padStart(2, "0")}:00.000Z`;

Deno.test("the newest pending version may be retried", () => {
  assertEquals(isSupersededPendingPrVersion({ id: 10, created_at: at(5) }, [{ id: 9, created_at: at(4) }]), false);
  assertEquals(isSupersededPendingPrVersion({ id: 10, created_at: at(5) }, []), false);
});

Deno.test("an older pending version may not", () => {
  assertEquals(isSupersededPendingPrVersion({ id: 9, created_at: at(4) }, [{ id: 10, created_at: at(5) }]), true);
});

Deno.test("created_at decides before id, and id breaks a tie", () => {
  assertEquals(isSupersededPendingPrVersion({ id: 12, created_at: at(4) }, [{ id: 11, created_at: at(5) }]), true);
  assertEquals(isSupersededPendingPrVersion({ id: 11, created_at: at(5) }, [{ id: 12, created_at: at(5) }]), true);
  assertEquals(isSupersededPendingPrVersion({ id: 12, created_at: at(5) }, [{ id: 11, created_at: at(5) }]), false);
});

Deno.test("the target itself in the list does not count", () => {
  assertEquals(isSupersededPendingPrVersion({ id: 10, created_at: at(5) }, [{ id: 10, created_at: at(5) }]), false);
});
