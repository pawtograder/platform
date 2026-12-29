/**
 * #1015: the help request creation email digest filters its items per queue, with the decisions of
 * should_notify_help_request_creation_batch (the SQL rule create_help_request_notification also
 * uses; tests/sql/help-queue-notification-overrides.sql covers that rule). These tests pin the
 * digest's side: which (user, class, queue) triples it asks about, which items it keeps for each
 * answer, when a help request email is too old to send, and how a failed answer is read.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import {
  allowedDigestPairs,
  decisionFailureKind,
  digestDecisionPairs,
  filterDigestItems,
  HELP_REQUEST_EMAIL_MAX_AGE_MS,
  isHelpRequestEmailExpired
} from "@/supabase/functions/notification-queue-processor/helpRequestDigestFilter";
import { classifyArchiveResult } from "@/supabase/functions/notification-queue-processor/queueArchive";

type Item = { help_request_id: number; help_queue_id: number };

const instructor = "00000000-0000-4000-8000-000000000001";
const grader = "00000000-0000-4000-8000-000000000002";
const CLASS = 7;
const OTHER_CLASS = 8;
const LAB = 11;
const OFFICE_HOURS = 12;

const instructorItems: Item[] = [
  { help_request_id: 1, help_queue_id: LAB },
  { help_request_id: 2, help_queue_id: OFFICE_HOURS },
  { help_request_id: 3, help_queue_id: LAB }
];
const graderItems: Item[] = [{ help_request_id: 4, help_queue_id: LAB }];

const row = (user_id: string, help_queue_id: number, notify: boolean, class_id = CLASS) => ({
  user_id,
  class_id,
  help_queue_id,
  notify
});

describe("digestDecisionPairs", () => {
  it("asks once per (user, class, queue), as parallel arrays, and skips items without a queue", () => {
    const pairs = digestDecisionPairs([
      { user_id: instructor, class_id: CLASS, items: [...instructorItems, { help_request_id: 9, help_queue_id: 0 }] },
      { user_id: grader, class_id: CLASS, items: graderItems }
    ]);
    expect(pairs).toEqual({
      p_user_ids: [instructor, instructor, grader],
      p_class_ids: [CLASS, CLASS, CLASS],
      p_help_queue_ids: [LAB, OFFICE_HOURS, LAB]
    });
  });

  it("asks about the notification's class, so one user's digests in two classes are asked separately", () => {
    const inClass: Item[] = [{ help_request_id: 1, help_queue_id: LAB }];
    const inOtherClass: Item[] = [{ help_request_id: 5, help_queue_id: LAB }];
    const pairs = digestDecisionPairs([
      { user_id: instructor, class_id: CLASS, items: inClass },
      { user_id: instructor, class_id: OTHER_CLASS, items: inOtherClass }
    ]);
    expect(pairs.p_class_ids).toEqual([CLASS, OTHER_CLASS]);
  });
});

describe("filterDigestItems", () => {
  it("drops the queue a recipient turned off and keeps the others (override none on one queue)", () => {
    const allowed = allowedDigestPairs([
      row(instructor, LAB, false),
      row(instructor, OFFICE_HOURS, true),
      row(grader, LAB, true)
    ]);
    expect(filterDigestItems(instructor, CLASS, instructorItems, allowed).map((i) => i.help_request_id)).toEqual([2]);
    expect(filterDigestItems(grader, CLASS, graderItems, allowed).map((i) => i.help_request_id)).toEqual([4]);
  });

  it("keeps only the queue a recipient turned on (class-wide none, override all on one queue)", () => {
    const allowed = allowedDigestPairs([row(instructor, LAB, true), row(instructor, OFFICE_HOURS, false)]);
    expect(filterDigestItems(instructor, CLASS, instructorItems, allowed).map((i) => i.help_request_id)).toEqual([
      1, 3
    ]);
  });

  it("does not let one recipient's decision apply to another", () => {
    const allowed = allowedDigestPairs([row(grader, LAB, true)]);
    expect(filterDigestItems(instructor, CLASS, instructorItems, allowed)).toEqual([]);
  });

  it("does not let a decision for one class apply to a digest in another", () => {
    // The queue moved to another class (or the item names another class's queue): the batch
    // function answers for the notification's class only, and returns nothing for this pair.
    const allowed = allowedDigestPairs([row(instructor, LAB, true, OTHER_CLASS)]);
    expect(filterDigestItems(instructor, CLASS, instructorItems, allowed)).toEqual([]);
  });

  it("drops items whose pair the batch function did not return (the queue was deleted)", () => {
    const allowed = allowedDigestPairs([row(instructor, OFFICE_HOURS, true)]);
    expect(filterDigestItems(instructor, CLASS, instructorItems, allowed).map((i) => i.help_request_id)).toEqual([2]);
  });

  it("sends nothing when no decision allowed anything (e.g. an empty answer)", () => {
    expect(filterDigestItems(instructor, CLASS, instructorItems, allowedDigestPairs([]))).toEqual([]);
  });
});

describe("help request email expiry", () => {
  const now = Date.parse("2026-12-22T18:00:00Z");
  it("is two hours", () => {
    expect(HELP_REQUEST_EMAIL_MAX_AGE_MS).toBe(2 * 60 * 60 * 1000);
  });
  it("keeps a message enqueued less than two hours ago and drops an older one", () => {
    expect(isHelpRequestEmailExpired("2026-12-22T16:30:00Z", now)).toBe(false);
    expect(isHelpRequestEmailExpired("2026-12-22T15:59:59Z", now)).toBe(true);
  });
  it("is measured from when the email was queued, not from the first read", () => {
    // A backlog delays the first read past the cutoff: the email is dropped on that first read,
    // without any delivery attempt. (The in-app notification is unaffected.)
    const firstRead = Date.parse("2026-12-22T18:15:00Z");
    expect(isHelpRequestEmailExpired("2026-12-22T16:10:00Z", firstRead)).toBe(true);
  });
  it("treats an unreadable timestamp as expired rather than keeping it forever", () => {
    expect(isHelpRequestEmailExpired("not a date", now)).toBe(true);
  });
});

describe("decisionFailureKind", () => {
  it("reads PGRST202 (no such function) as the migration not being applied yet", () => {
    expect(decisionFailureKind({ code: "PGRST202", message: "Could not find the function" })).toBe("not_deployed");
  });
  it("reads anything else as transient", () => {
    expect(decisionFailureKind({ code: "57014", message: "canceling statement due to statement timeout" })).toBe(
      "transient"
    );
    expect(decisionFailureKind({ message: "fetch failed" })).toBe("transient");
  });
});

describe("classifyArchiveResult", () => {
  it("counts a message as archived only when pgmq returns true", () => {
    expect(classifyArchiveResult({ data: true, error: null })).toBe("archived");
  });
  it("reads false as a message that was no longer in the queue (archived or deleted elsewhere)", () => {
    expect(classifyArchiveResult({ data: false, error: null })).toBe("absent");
  });
  it("reads an error as a failed archive", () => {
    expect(classifyArchiveResult({ data: null, error: { message: "boom" } })).toBe("failed");
  });
});
