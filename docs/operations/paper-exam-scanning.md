# Paper Exam Scanning

What to check when a paper exam batch looks stuck, and how to tell a batch that is working slowly
from one that has failed.

Paper exams are off by default. A course turns them on with the `exams` course flag ("Paper exams"
under Course Settings > Feature flags). The flag gates the pages themselves, not just the nav:
`ExamFeatureGate` renders a notice for a pasted URL, so a course that never opted in does not reach
a live upload form.

**Turning the flag off is not a complete rollback, and that is worth knowing before you reach for
it.** The gate is a render-time check in the UI. `enqueue_exam_process_batch` and
`enqueue_exam_finalize` check only that the caller is an instructor or grader for the batch's class
(`20261107120000_exam_grading.sql:972` and `:1051`); neither looks at the course's `exams` feature.
So after the flag is off, staff with an already-open Scans or Match Review page, and anyone calling
the RPC directly, can still queue worker jobs and spend the shared Gemini budget. It also does not
cancel work already queued, which drains on its own.

To actually stop work, turn the flag off **and** confirm the queue is empty (see
[Checking it by hand](#checking-it-by-hand)). Pushing the check down into the two RPCs is #1422.
Until that lands, the two-step above is the rollback.

Scanning is asynchronous. Staff upload a PDF, press Process, and everything after that happens in
the `exam-async-worker` edge function reading a PGMQ queue. Nothing about that is visible in the
browser except the batch's status, so almost every question in this document is answered by one of
two things: the batch row, or the worker's logs.

## The signal

**There are no Prometheus gauges for exams.** This is the honest difference between this playbook
and [Office Hours Queue Health](./office-hours-queue-health.md), which can point at
`pawtograder_office_hours_queues_red` and be done. Nothing scrapes exam state, so there is no alert
that fires before a human notices. See [What we do not have](#what-we-do-not-have) at the end.

What exists instead:

**The batch status**, on `exam_scan_batches.status`, one of `uploaded`, `ocr`, `matching`, `review`,
`finalizing`, `completed`, `error`. This is the primary signal and it is the one staff see. A batch
that failed carries the reason in `exam_scan_batches.error`, written by `setBatchError` before the
message is dead-lettered, so the Scans page shows staff what went wrong without anyone reading a
log.

**The worker's log lines**, all prefixed `[exam-async-worker]`, added by #1321:

| Line                                                 | Means                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `run start`                                          | An invocation began                                                                   |
| `read 0 message(s)`                                  | The queue was empty, so the run stopped. Printed only then                            |
| `handling <method> msg_id=.. batch=.. read_ct=..`    | Printed before the handler, so a message that kills the isolate still leaves its name |
| `retry N for <method> (batch B) in Ds: <error>`      | A transient failure requeued. **Not** an incident on its own                          |
| `rate-limit retry N for <method> (batch B) in Ds`    | The provider asked us to slow down                                                    |
| `run done: N message(s) attempted, F failed, in Xms` | An invocation finished                                                                |

`read_ct` is the one to watch. A climbing `read_ct` on the same `msg_id` is the shape of a poison
pill, and at 8 (`PGMQ_MAX_READ_CT`) the worker gives up on it.

**Lease lines**, added by #1158. `process_page` and `match` run under a claim, and every queue
disposition is checked against it, so a worker that lost its message changes nothing. Four lines
say that happened:

| Line                                                        | Means                                                      |
| ----------------------------------------------------------- | ---------------------------------------------------------- |
| `ack of msg N: another reader holds it now`                 | Finished the work, but another reader owns the message now |
| `requeue of msg N: another reader holds it now`             | Same, on the retry path                                    |
| `give-up of msg N: another reader holds it now; leaving...` | Same, on the give-up path; the holder disposes of it       |
| `... (msg N); stopping, leaving the message to its holder`  | Noticed mid-handler and stopped                            |

**None of these is an error.** They are the lease doing its job after a worker was slow or
restarted, and the message is being handled by whoever holds it now. A burst of them means workers
are overlapping, which is worth a look only if batches are also not advancing.

**Sentry**, where every event carries `function=exam-async-worker` plus `exam_method` and
`batch_id`, and, since #1293, an `attempt` tag saying which try gave up. Only give-ups are reported.
A transient failure that recovers on retry raises no event by design, because a 200-student finalize
makes roughly 1800 provider calls and capturing every recovery buried the failures that mattered.
If you want the retry rate, read the `retry` log lines, not Sentry.

## What normal looks like

A batch moves `uploaded` to `ocr` to `matching` to `review`, waits there for a human to confirm the
student matches, then goes `finalizing` to `completed`. **`review` is not a stall.** It is the
system waiting for staff, and a batch can sit there for days legitimately.

Retries are normal. The worker requeues a transient failure with exponential backoff,
`min(300, 10 * 2^n)` seconds, up to 5 attempts. A handful of `retry 1 for ...` lines in a run is the
backoff working. What is not normal is the same `batch=` appearing at `retry 4` and `retry 5`.

Slow is normal too, and worth calibrating before declaring an incident. On staging on 2026-11-11,
with the real provider, Process took about **2.5 seconds per page** and finalize about **7.5 seconds
per submission**. For a 200-student, 4-page exam that is roughly **35 minutes for Process alone**. A
batch that has been in `ocr` for twenty minutes is probably fine. One that has been there for three
hours is not.

The worker reads **one message at a time**, up to 250 per invocation, each read starting a 120
second visibility window. It used to read 5 at once, and #1158 changed that because a read starts
the clock on every message it returns: behind slow provider calls the four still waiting their turn
came back while queued, a second invocation ran them too, and an invocation that stopped stranded
all five for the whole window.

How fast a dead worker's message comes back now depends on the method. `process_page` and `match`
hold a renewable **30 second** lease while they run (`_shared/examWorkerLease.ts`), so a worker that
dies hands those back in about 30 seconds. `finalize` and `extract_template` are not leased and
still rely on the 120 second read window. **Nothing is lost when the worker dies** either way. It
just gets slower.

## Checking it by hand

Every batch not in a terminal state, oldest first:

```sql
select b.id, b.class_id, b.exam_id, b.status, b.total_pages, b.pages_per_exam,
       b.error, b.created_at, now() - b.created_at as age
from public.exam_scan_batches b
where b.status not in ('completed', 'review')
order by b.created_at;
```

`review` is excluded deliberately: it is waiting for a human, not for us. Add it back when you want
the whole picture.

How far one batch's pages have got:

```sql
select p.batch_id,
       count(*) as pages,
       count(p.ocr_data) as ocr_done,
       count(*) filter (where p.ocr_data is null) as ocr_pending
from public.exam_scan_pages p
where p.batch_id = :batch_id
group by p.batch_id;
```

Match state for a batch, which is what `review` is waiting on, and how much of finalize has
actually completed:

```sql
select match_status,
       count(*) as scanned,
       count(submission_id) as submissions,
       count(finalized_at) as finalized
from public.exam_scanned_submissions
where batch_id = :batch_id
group by match_status;
```

`unmatched` and `suggested` need a human. `confirmed` and `skipped` are done. `finalized_at` is the
single completion marker, set transactionally once the submission, its page files and the exam
artifact are all written, so `submissions > finalized` means a finalize started and did not finish.
Those are the rows `enqueue_exam_finalize` re-enqueues, but **nothing calls it automatically.** The
cron worker drains queued messages; it never creates new finalize messages. A row whose finalize
message is no longer queued stays unfinished until staff re-run `exams scans finalize` or the match
review action. Do not wait for a recovery that will not come.

**Start every give-up investigation here**, because dead-lettered messages are kept in a normal
table rather than only in the queue. The table is `service_role` only (`revoke all ... from anon,
authenticated`, migration `20261107120000_exam_grading.sql:380-383`), so this needs the service role
key or a direct database connection, not a signed-in client:

```sql
select created_at, method, error_type, error_message, retry_count,
       envelope->>'batch_id' as batch_id, debug_id
from public.exam_async_worker_dlq_messages
order by created_at desc
limit 50;
```

Almost every row corresponds to a batch that was also set to `error`. The exception is a batch
already in `completed`: `setBatchError` ends with `.neq('status', 'completed')` (`index.ts:187`), so
a late or duplicate finalize that read the row before it was stamped reaches the DLQ and Sentry
without changing the batch. A DLQ row pointing at a `completed` batch is that case, not corruption.
`envelope` holds the original message, so a reproduction does not need the queue.

`error_type` is the error's class name (`index.ts:148`), which identifies two of the four give-up
paths and not the other two. Read the row like this:

| Give-up path                | How to recognize it                                           |
| --------------------------- | ------------------------------------------------------------- |
| Rejected scan path          | `error_type` is `ScanPathRejectedError` or a subclass of it   |
| Rate-limit budget exhausted | `error_type` is `ProviderRateLimitError`, `retry_count` at 20 |
| Poison pill                 | `error_message` starts with `read_ct=`                        |
| Retry budget exhausted      | neither of the above, `retry_count` at 5                      |

The last two both store a plain `Error`: the poison-pill guard raises one itself, and the retry path
stores whatever the final attempt threw. So `error_message` and `retry_count` do the work there, not
`error_type`.

The queue itself lives in the `pgmq` schema, which is **not exposed over PostgREST**, so depth
cannot be read from the app or from a Supabase client. It needs a direct database connection:

```sql
select * from pgmq.metrics('exam_processing');
select * from pgmq.metrics('exam_processing_dlq');
```

For the worker logs, filter the edge function logs for `[exam-async-worker]`. Two queries worth
keeping:

- `[exam-async-worker] retry` over the last hour, to see whether transient failures are rising
- `[exam-async-worker] handling` filtered to one `batch=`, to follow a single batch through

### Checking the crops a grader will actually see

Everything above says how far a batch got. None of it says whether what came out the other end is
gradeable. A batch can reach `completed` with every page read and every student matched and still
put an unusable answer in front of a grader, because the crop is built from two things the queries
above never look at: the region box the instructor drew, and the page's pixel size. If either is
missing or wrong, the answer is cropped to the wrong place or drawn at the wrong shape, and the
batch still looks healthy. That is what #1089 was, and nothing in the status would have shown it.

The artifact holds enough to check this without opening the UI. Each finalized submission carries
one `exam_v1` row in `submission_artifacts`: `pages[]` has each page's storage key and its pixel
`width` and `height`, and `questions[]` has each answer's normalized `region` box and `ocr_text`.
A page whose pixel size the worker could not read is written as `width: 0, height: 0`
(`index.ts:856`), which is exactly the state that makes a crop stretch.

```sql
select *
from (
  select ss.exam_index,
         ss.submission_id,
         (sa.id is null)                          as artifact_missing,
         jsonb_array_length(sa.data->'pages')     as pages,
         jsonb_array_length(sa.data->'questions') as questions,
         (select count(*) from jsonb_array_elements(sa.data->'pages') p
           where coalesce((p->>'width')::numeric, 0) <= 0
              or coalesce((p->>'height')::numeric, 0) <= 0)             as pages_no_pixel_size,
         (select count(*) from jsonb_array_elements(sa.data->'questions') q
           where coalesce((q->'region'->>'width')::numeric, 0) <= 0
              or coalesce((q->'region'->>'height')::numeric, 0) <= 0)   as regions_degenerate,
         (select count(*) from jsonb_array_elements(sa.data->'questions') q
           where (q->'region'->>'x')::numeric + (q->'region'->>'width')::numeric  > 1.001
              or (q->'region'->>'y')::numeric + (q->'region'->>'height')::numeric > 1.001)
                                                                         as regions_off_page,
         (select count(*) from jsonb_array_elements(sa.data->'questions') q
           where not exists (select 1 from jsonb_array_elements(sa.data->'pages') p
                              where p->>'page_number' = q->>'page_number'))
                                                                         as questions_no_page,
         (select count(*) from jsonb_array_elements(sa.data->'questions') q
           where coalesce(q->>'ocr_text', '') = '')                      as answers_empty
  from public.exam_scanned_submissions ss
  left join public.submission_artifacts sa
         on sa.submission_id = ss.submission_id
        and sa.data->>'format' = 'exam_v1'
  where ss.batch_id = :batch_id
    and ss.finalized_at is not null
) r
order by artifact_missing desc,
         (coalesce(questions, 0) = 0) desc,
         (pages_no_pixel_size + regions_degenerate + regions_off_page + questions_no_page) desc,
         exam_index;
```

The ordering puts the worst row first, so on a healthy batch the first row is already clean and you
can stop reading. Every column except the last should be `0` or `false` for every row.

| Column                | What a nonzero value means                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `artifact_missing`    | `finalized_at` is stamped but no exam artifact exists. The grader opens the submission and sees nothing at all |
| `questions`           | `0` means the artifact was written with no answers. The grader sees the pages and no answer regions            |
| `pages_no_pixel_size` | A page stored as 0x0. Every crop on that page is drawn at the wrong shape. This is the #1089 condition         |
| `regions_degenerate`  | A region with zero width or height. The crop renders as a sliver or not at all                                 |
| `regions_off_page`    | A region whose box runs past the page edge. The crop is clipped, and the end of the answer is not on screen    |
| `questions_no_page`   | An answer pointing at a page the artifact does not carry. The crop has no image behind it                      |
| `answers_empty`       | No OCR text for that answer. **Not a fault on its own**: a blank answer is empty too. See #1400                |

`answers_empty` is deliberately left out of the ordering, because a student who answered nothing
produces it legitimately and a batch with a few is normal. It is worth looking at when it is high
across a whole batch, which usually means faint scans rather than empty papers.

## Smoke test

Run this after a deploy that touched the exam worker, and before turning the `exams` flag on for a
course that has not used it before. It is written to be run by somebody who has not worked on Paper
Exams: every step says where to click and what to expect, and nothing below needs knowledge of the
code.

**What you need first.** Staff access to a course on the environment you are testing, a PDF of a
short exam (two pages is enough), and the same PDF printed, filled in by hand and scanned back as a
second PDF, for two students. If you do not have scans, the test still catches most failures up to
the point marked **(needs scans)**, so run it that far rather than skipping it.

**Budget about 15 minutes**, most of it waiting. Measured on staging on 2026-11-11, Process takes
roughly 2.5 seconds per page and finalize roughly 7.5 seconds per submission, so a 2-page, 2-student
run is well under a minute of actual work. If a step has not finished in ten times the number below,
stop and go to [Triage](#triage).

1. **Turn the feature on.** Course Settings > Feature flags > **Paper exams**. The Exams item
   appears in the course nav. If it does not, the flag did not save; reload before investigating.
2. **Create the exam and upload the blank.** Exams > New, then upload the blank exam PDF. The pages
   should rasterize and appear as thumbnails within a few seconds. **Fail if** the pages never
   appear: that is the template extract path, not the scan path, and it fails on its own queue
   message.
3. **Draw regions.** Draw one name region, one student id region, and one answer region per
   question, each on the page the question is on. Save. **Fail if** Save returns an error; the
   message names the reason.
4. **(needs scans) Upload the scans.** Exams > Scans > upload the scanned PDF, set pages per exam to
   the number of pages in the blank, and press **Process**. The batch moves `uploaded` to `ocr`.
5. **Wait for `review`.** The batch should reach `review` in well under a minute for two students.
   **`review` is not a stall**: it means the system is now waiting for you. **Fail if** the batch is
   still in `ocr` after ten minutes, or if it goes to `error`.
6. **Confirm the matches.** Match Review shows each scanned exam with a detected name and SIS id.
   Confirm both. **Fail if** a detected name is blank for a paper where the student clearly wrote
   one: that is the identity region being drawn in the wrong place, not an OCR failure.
7. **Finalize.** The batch goes `finalizing` then `completed`. **Fail if** it stays in `finalizing`
   for more than a few minutes: see the `submissions > finalized` note under
   [Checking it by hand](#checking-it-by-hand).
8. **Open the grader view.** Go to the assignment's submissions and open one of the two students.
   This is the step the whole pipeline exists for, and the only one that catches a bad crop.

**It passes when all four of these are true on the grader view:**

- Every question you drew a region for is listed, under the name you gave it rather than a number
  like "Question 38".
- Each answer shows a crop of the handwriting, and the crop contains the answer and not the
  question text or the next answer.
- The crops are all at the same zoom, so two students' answers to the same question are the same
  size on screen.
- The OCR text beside each crop is the text in the crop, or `(no text detected)` where the student
  wrote nothing.

**If it passes but you want to be sure**, run the query in
[Checking the crops a grader will actually see](#checking-the-crops-a-grader-will-actually-see)
against the batch you just finalized. Every column except `answers_empty` should be `0` or `false`
for every row. That query checks the same four things mechanically, across every student rather
than the one you opened.

**Clean up.** Delete the test exam, and turn the `exams` flag back off if the course was not
already using it. Note that turning the flag off does not stop work already queued; see the warning
at the top of this document.

## Triage

**Batch in `error`.** Read `exam_scan_batches.error` first. It is the exception message from the
path that gave up and it usually names the problem outright. For the full context, including the
original message, find the matching row in `exam_async_worker_dlq_messages`. The batch is
recoverable: `error` is one of the two statuses the Scans page offers Process for, so staff can
retry once the cause is fixed. Re-running Process preserves matches that were already confirmed.

**Batch stuck in `ocr`.** Page OCR runs as separate queue messages, possibly across concurrent
invocations, and `match` must not start until all of them finish. So the match message re-queues
itself every 30 seconds, bounded at 30 attempts, which is about 15 minutes. Past that it throws,
but the error does not surface straight away: the OCR wait bumps `ocr_waits`, not `retry_count`, so
the throw lands on the transient path with `retry_count` still 0 and buys five more attempts at
`min(300, 10 * 2^n)` seconds, another 310s. **Budget about 20 minutes from the last OCR write to the
batch showing an error**, and expect it to sit in `ocr` for all of it. If the status has not
moved and no error has appeared, check `ocr_pending` with the query above; if pages are still
unread, find out whether the worker is running at all before anything else.

**"Batch N is still being processed (status X); create submissions once it is back in review".**
The trigger `trg_exam_scan_batch_refuse_finalize_before_review` (#1270, merged in #1319), which
refuses a move to `finalizing` from `uploaded`, `ocr` or `matching`. Finalize is only valid out of
`review`. This is the guard working, not a fault: something tried to finalize a batch that had gone
back into processing. Let the batch reach `review` again and finalize from there.

**"is matched to a different student than this finalize read; it will be retried".** Raised by
`exam_create_submission`. Since #1270 the worker tells the RPC which student it read
(`p_expected_profile_id`, `index.ts:803`) and the RPC refuses if the match has changed since. The
worker surfaces it as `exam_create_submission failed: ...`. Like the trigger above, this is a
guard doing its job: staff re-matched the paper while its finalize was in flight, and writing the submission under the
profile the worker read would have filed one student's pages against another student's work. It
throws a plain `Error`, so it goes to the transient path, and the retry reads the row again and
uses the new match. Do nothing unless the same submission reaches `retry_count` 5, which would mean
the match is being changed faster than a finalize can complete.

**Batch stuck in `uploaded`.** Nobody pressed Process, or the enqueue did not fire. Check the queue
depth. An empty queue with a batch in `uploaded` means no message was ever sent.

**`read_ct` climbing on one `msg_id`.** A poison pill: a message that fails the same way every time.
At 8 reads the worker dead-letters it and sets the batch to `error`, and the envelope lands in
`exam_async_worker_dlq_messages` where it can be replayed. If you catch it before then, the
`handling` log line names the `batch` and the `method`, which is enough to reproduce. Do not simply
delete the message: the batch would sit in a non-terminal status with nothing left to advance it.

One thing to know before counting retries: `replace()` (`requeue()` before #1158) sends a **fresh** PGMQ message, so `read_ct`
resets to 0 on every requeue. The poison-pill guard therefore only catches messages that fail
_before_ the handler requeues them. Budget exhaustion on the retry path is counted separately, by
`retry_count` in the envelope, which is why both limits exist.

**Rate-limit retries across many batches.** The Gemini and Vision quota is **one shared pool for the
whole course, about $10 a month, shared with CI**. When it is spent, both APIs switch off for
everyone, not just for exams. So a run full of `rate-limit retry` lines is a budget problem, not a
provider problem, and it affects other teams. Say so in `#fn-observability` rather than retrying
into the wall. The worker bounds these at 20 attempts before giving up.

**Transient retries across many batches, no rate limits.** This is the provider being unwell. The
backoff handles it and the batches will finish late rather than fail, unless one exhausts its 5
attempts. Watch the `retry` lines; if they stop climbing, do nothing.

**"did not finish within 60000ms" in the error.** A storage download that stalled. Since #1158
every scan and template download inside `process_page` and `match` carries
`LEASED_DOWNLOAD_TIMEOUT_MS` (60 seconds, `index.ts:60`), because a stalled download used to hold
both the lease and the message for their whole window while doing nothing, and the message only
came back once the window lapsed. It throws a plain `Error`, so it retries on the normal backoff
and the batch recovers by itself. One or two in a run is the timeout doing its job. The same page
timing out at `retry 4` and `retry 5` is a real problem: check the object's size in the
`exam-scans` bucket before blaming the provider, because a page much larger than a scan page should
be is the usual cause.

**"Refusing to read it" in the error.** A scan path guard (#1078). The worker checks that every
page's `image_path` names the class, exam and batch it is processing before reading any of them.
This rejects immediately rather than after five retries, because it will reject identically every
time. It means a page row points somewhere it should not, which is a data problem, not a transient
one. Do not retry it; find out how the path got written.

**No log lines at all.** The worker is not being invoked, and two separate things would have to have
failed. The scheduled path is the pg_cron job `invoke-exam-async-worker-every-minute`
(`20261107120000_exam_grading.sql:1181`), which runs every minute and calls
`invoke_exam_async_worker_background_task()`: it does nothing when the queue is empty, starts 5
workers when 10 or more messages are waiting, and 2 otherwise. The other path is not a trigger; the
two enqueue RPCs invoke the worker themselves after sending.

Check `cron.job_run_details` for that job first. If the job is running and the queue is not empty,
the problem is between the database and the function: confirm the edge function is deployed and that
`net.http_post` is reaching it.

**After a deploy, "did my change actually ship?"** Be careful here, because the obvious answer is
wrong. `helm upgrade --install` runs without `--atomic`
([release-images.yml:734](../../.github/workflows/release-images.yml#L734)), so when a post-upgrade
hook fails the workloads **are still deployed** and only the Helm release is marked `failed`. A red
deploy does not mean your code did not ship. This is what #1357 turned out to be: staging reported
failed deploys from 2026-11-20 while the code in them was live the whole time. Separately, the
"Recover stuck helm release" step matches only `pending-*` states, never `failed`, so a failed
release stays failed until someone intervenes.

## What we do not have

Stating these plainly so January inherits the list rather than discovering it.

- **No metrics.** No gauge for queue depth, batch age, retry rate or time-in-stage. Everything above
  is a manual query. Queue depth specifically needs a new RPC and a migration, because `pgmq` is not
  exposed over PostgREST.
- **No alert, and no column to build one on.** Nothing pages or posts when a batch sits in `error`,
  so the first person to know is whichever staff member reloads the Scans page. `exam_scan_batches`
  also records no stage-entry time, only `created_at`, so "this batch has been stuck for two hours"
  cannot be expressed in SQL today. #1423 covers the missing column, and is the blocker for
  [Suggested alert](#suggested-alert-not-shipped).
- **The `exams` flag is not enforced where the work is queued.** `enqueue_exam_process_batch` and
  `enqueue_exam_finalize` check staff role and not the course feature, so turning the flag off does
  not reliably stop new worker jobs or new spend. Raised by CodeRabbit on this PR, tracked as #1422.
- **No load test at the size we claim to support.** The largest real run is 4 students
  (staging, 2026-11-11) and the seeder caps at 60 papers and bypasses the worker entirely. #1337
  covers running 200 through the real pipeline, and the per-stage timings it produces should replace
  the extrapolated numbers in [What normal looks like](#what-normal-looks-like).
- **No visual regression coverage.** No exam spec calls `visualScreenshot`, so Argos cannot catch a
  layout break in the grader view or the template editor. Every Argos diff on an exam PR is in the
  gradebook or pseudonymous grading.
- **No Sentry access for the team.** Events are tagged and routed correctly, but nobody on Paper
  Exams can currently read them, so the `attempt` tag added in #1293 is not being used by anyone.

## Suggested alert (not shipped)

Not in the chart, because there is no metric to alert on yet. The first one worth publishing is a
batch sitting in a non-terminal, non-`review` status past the point where slow becomes stuck:

```sql
select count(*)
from public.exam_scan_batches
where status in ('uploaded', 'ocr', 'matching', 'finalizing')
  and created_at < now() - interval '2 hours';
```

**This query is wrong as written, and it cannot be written correctly today.** `exam_scan_batches`
has `created_at` and nothing else: no column records when a batch entered its current status. A
batch that sat in `review` for three days and then started finalize normally has a `created_at`
three days old, so this fires immediately on a healthy finalize. Measuring time in the active stage
needs a stage-entry timestamp that does not exist yet. That column is #1423, and it is the first
thing to add before anyone ships this alert.

Two hours rather than thirty minutes because a 200-paper Process legitimately takes about 35
minutes, and an alert that fires on a large exam running normally is an alert people learn to
ignore. `review` is excluded for the same reason it is excluded from the triage query: it is waiting
for a person, and there is no duration at which that becomes an incident.

Severity `info`. A stuck batch delays a grading session; it does not lose data, and the pages are
still in storage either way.
