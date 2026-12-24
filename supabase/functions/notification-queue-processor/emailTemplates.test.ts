import { assert, assertEquals } from "jsr:@std/assert@^1";
import { emailTemplates } from "./emailTemplates.ts";

// Every notification row is queued for email (new_notification_trigger), and getEmailTemplate in
// index.ts reports a Sentry exception and sends nothing when a type, or a type's action, has no
// template. The notification types and actions the app renders are declared in
// notification-teaser.tsx, so check each of them here.

// System notifications are never emailed (index.ts skips them).
const NOT_EMAILED = new Set(["system"]);
// Gaps that predate this test. Remove an entry when its template is added; do not add new ones.
const KNOWN_MISSING = new Set(["regrade_request/auto_resolved"]);

const teaserSource = await Deno.readTextFile(
  new URL("../../../components/notifications/notification-teaser.tsx", import.meta.url)
);

/** Each `export type XNotification = NotificationEnvelope & ...` with its type and actions. */
function declaredNotifications(source: string): Array<{ type: string; actions: string[] }> {
  const chunks = source.split(/^export type \w+Notification = NotificationEnvelope & /m).slice(1);
  return chunks.map((chunk) => {
    const declaration = chunk.split(/^(?:export |function |const )/m)[0];
    const type = declaration.match(/^\s*type: "(\w+)";/m)?.[1];
    if (!type) throw new Error(`Could not read the type of a notification declaration:\n${declaration.slice(0, 200)}`);
    const actions = [...declaration.matchAll(/^\s*action\??: ((?:"\w+"(?: \| )?)+);/gm)].flatMap((m) =>
      [...m[1].matchAll(/"(\w+)"/g)].map((a) => a[1])
    );
    return { type, actions };
  });
}

function template(type: string, action: string | null): unknown {
  const byType = (emailTemplates as Record<string, Record<string, unknown>>)[type];
  if (!byType) return undefined;
  if (action === null || "subject" in byType) return byType;
  return byType[action];
}

Deno.test("the teaser's notification declarations are readable", () => {
  const types = declaredNotifications(teaserSource).map((d) => d.type);
  assert(types.includes("submission_regraded"), `found ${types.join(", ")}`);
  assert(types.includes("regrade_request"), `found ${types.join(", ")}`);
});

Deno.test("every emailed notification type and action has a subject and a body", () => {
  const missing: string[] = [];
  for (const { type, actions } of declaredNotifications(teaserSource)) {
    if (NOT_EMAILED.has(type)) continue;
    for (const action of actions.length ? actions : [null]) {
      const key = action ? `${type}/${action}` : type;
      const t = template(type, action) as { subject?: unknown; body?: unknown } | undefined;
      const ok = typeof t?.subject === "string" && typeof t?.body === "string";
      if (!ok && !KNOWN_MISSING.has(key)) missing.push(key);
      if (ok && KNOWN_MISSING.has(key)) missing.push(`${key} (now has a template: remove it from KNOWN_MISSING)`);
    }
  }
  assertEquals(missing, []);
});

Deno.test("the submission_regraded email uses only variables its notification provides", () => {
  const t = emailTemplates.submission_regraded.promoted_after_extension;
  // Keys of the body apply_deadline_regrade writes, plus what buildEmailContent adds.
  const provided = new Set([
    "assignment_name",
    "old_score_text",
    "new_score_text",
    "regraded_by_name",
    "assignment_url",
    "course_url",
    "course_name"
  ]);
  const used = [...`${t.subject}\n${t.body}`.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  assertEquals(
    used.filter((v) => !provided.has(v)),
    []
  );
});
