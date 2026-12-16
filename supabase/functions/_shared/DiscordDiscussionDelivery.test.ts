/**
 * Unit tests for the Discord worker's decisions about a discussion thread's message (#1010): its last
 * check before a send or update, and what happens to its message right after a send.
 *
 * Run from supabase/functions:  deno test --no-check _shared/DiscordDiscussionDelivery.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  discussionMessageAfterSend,
  discussionThreadChangedSince,
  discussionThreadStillPostable
} from "./DiscordDiscussionDelivery.ts";

const publicQuestion = { instructors_only: false, draft: false, parent: null };

Deno.test("discussionThreadStillPostable: a public, published question is delivered", () => {
  assertEquals(discussionThreadStillPostable(publicQuestion), true);
});

Deno.test("discussionThreadStillPostable: a thread made private is not", () => {
  assertEquals(discussionThreadStillPostable({ ...publicQuestion, instructors_only: true }), false);
});

Deno.test("discussionThreadStillPostable: a draft is not", () => {
  assertEquals(discussionThreadStillPostable({ ...publicQuestion, draft: true }), false);
});

Deno.test("discussionThreadStillPostable: a question merged into another thread is not", () => {
  assertEquals(discussionThreadStillPostable({ ...publicQuestion, parent: 42 }), false);
});

Deno.test("discussionThreadStillPostable: a deleted thread is not", () => {
  assertEquals(discussionThreadStillPostable(null), false);
  assertEquals(discussionThreadStillPostable(undefined), false);
});

Deno.test("a thread edited after its message was first queued counts as changed", () => {
  assertEquals(discussionThreadChangedSince("2026-11-24T10:00:05Z", "2026-11-24T10:00:00Z"), true);
});

Deno.test("a thread not changed since then doesn't", () => {
  assertEquals(discussionThreadChangedSince("2026-11-24T09:59:00Z", "2026-11-24T10:00:00Z"), false);
  assertEquals(discussionThreadChangedSince(null, "2026-11-24T10:00:00Z"), false);
  assertEquals(discussionThreadChangedSince("not a date", "2026-11-24T10:00:00Z"), false);
});

const queuedAt = "2026-11-24T10:00:00Z";

Deno.test("after a send: a public thread unchanged since it was queued keeps its message", () => {
  assertEquals(discussionMessageAfterSend({ postable: true, updated_at: queuedAt }, queuedAt), "keep");
});

Deno.test("after a send: a public thread edited while it was queued gets an update", () => {
  assertEquals(discussionMessageAfterSend({ postable: true, updated_at: "2026-11-24T10:00:05Z" }, queuedAt), "update");
});

Deno.test("after a send: a thread made private meanwhile, or a message not recorded as its own, is deleted", () => {
  assertEquals(discussionMessageAfterSend({ postable: false, updated_at: queuedAt }, queuedAt), "delete");
  assertEquals(discussionMessageAfterSend(null, queuedAt), "delete");
});
