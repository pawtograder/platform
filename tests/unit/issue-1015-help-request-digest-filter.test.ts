/**
 * #1015: the help request creation email digest filters its items per queue, with the decisions of
 * should_notify_help_request_creation_batch (the SQL rule create_help_request_notification also
 * uses; tests/sql/help-queue-notification-overrides.sql covers that rule). These tests pin the
 * digest's side: which pairs it asks about, and which items it keeps for each answer.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import {
  allowedDigestPairs,
  digestDecisionPairs,
  filterDigestItems
} from "@/supabase/functions/notification-queue-processor/helpRequestDigestFilter";

type Item = { help_request_id: number; help_queue_id: number };

const instructor = "00000000-0000-4000-8000-000000000001";
const grader = "00000000-0000-4000-8000-000000000002";
const LAB = 11;
const OFFICE_HOURS = 12;

const instructorItems: Item[] = [
  { help_request_id: 1, help_queue_id: LAB },
  { help_request_id: 2, help_queue_id: OFFICE_HOURS },
  { help_request_id: 3, help_queue_id: LAB }
];
const graderItems: Item[] = [{ help_request_id: 4, help_queue_id: LAB }];

describe("digestDecisionPairs", () => {
  it("asks once per (user, queue) pair, as parallel arrays, and skips items without a queue", () => {
    const pairs = digestDecisionPairs([
      { user_id: instructor, items: [...instructorItems, { help_request_id: 9, help_queue_id: 0 }] },
      { user_id: grader, items: graderItems }
    ]);
    expect(pairs).toEqual({
      p_user_ids: [instructor, instructor, grader],
      p_help_queue_ids: [LAB, OFFICE_HOURS, LAB]
    });
  });
});

describe("filterDigestItems", () => {
  it("drops the queue a recipient turned off and keeps the others (override none on one queue)", () => {
    const allowed = allowedDigestPairs([
      { user_id: instructor, help_queue_id: LAB, notify: false },
      { user_id: instructor, help_queue_id: OFFICE_HOURS, notify: true },
      { user_id: grader, help_queue_id: LAB, notify: true }
    ]);
    expect(filterDigestItems(instructor, instructorItems, allowed).map((i) => i.help_request_id)).toEqual([2]);
    expect(filterDigestItems(grader, graderItems, allowed).map((i) => i.help_request_id)).toEqual([4]);
  });

  it("keeps only the queue a recipient turned on (class-wide none, override all on one queue)", () => {
    const allowed = allowedDigestPairs([
      { user_id: instructor, help_queue_id: LAB, notify: true },
      { user_id: instructor, help_queue_id: OFFICE_HOURS, notify: false }
    ]);
    expect(filterDigestItems(instructor, instructorItems, allowed).map((i) => i.help_request_id)).toEqual([1, 3]);
  });

  it("does not let one recipient's decision apply to another", () => {
    const allowed = allowedDigestPairs([{ user_id: grader, help_queue_id: LAB, notify: true }]);
    expect(filterDigestItems(instructor, instructorItems, allowed)).toEqual([]);
  });

  it("drops items whose pair the batch function did not return (the queue was deleted)", () => {
    const allowed = allowedDigestPairs([{ user_id: instructor, help_queue_id: OFFICE_HOURS, notify: true }]);
    expect(filterDigestItems(instructor, instructorItems, allowed).map((i) => i.help_request_id)).toEqual([2]);
  });

  it("sends every item when the decisions could not be fetched", () => {
    expect(filterDigestItems(instructor, instructorItems, null)).toEqual(instructorItems);
  });
});
