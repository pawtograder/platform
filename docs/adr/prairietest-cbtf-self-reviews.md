# ADR: PrairieTest CBTF Proctored Self-Reviews and Unique Generated Exams

Status: proposed, December 2026.

## Context

Courses using the Computer-Based Testing Facility (CBTF) managed by PrairieTest want to run two proctored assessment workflows inside Pawtograder without building a separate exam engine:

1. **Proctored self-review of student work (Use Case 1).** Students complete a regular individual or group assignment, self-schedule a CBTF slot in PrairieTest, and arrive in the testing center to apply a hidden self-review rubric (`rubrics.hide_unless_assigned = true`) to their own frozen submission. Teammates in a group take the exam in different time slots and must never see each other's annotations. Staff grade each student's annotations via `rubric_check_references` on either the `grading-review` or `code-walk` rubric, and visibility of the self-review rubric remains hidden after `access_end` until that bound release rubric is released.
2. **Unique generated exams per student (Use Case 2).** Instructors generate a unique exam artifact per student (code/text/markdown and/or binary PDFs/images) along with per-criterion staff-only answer keys, and bulk-provision them via the Operator CLI onto a `repo_mode = 'none'` assignment. Both the provisioned submission/files/storage blobs and the self-review rubric stay hidden outside the student's active PrairieTest window until the bound release rubric is released. Staff see each submission's answer keys inline per rubric criterion while grading; students never see answer keys.

Existing Pawtograder primitives assumed one shared `submission_reviews` row per `(submission_id, rubric_id)`, static assignment-level self-review deadlines derived from assignment due dates, service-role SSR prefetch (`createClientWithCaching()`), 24-hour signed Storage URLs for binary previews, and unrestricted navigation across all courses for signed-in students. Each assumption breaks under CBTF proctoring.

---

## Decision 1: Per-course webhook configuration, Vault secrets, and global `deny_access` lockdown

**Webhook authentication is scoped per course, while `deny_access` lockdown is enforced globally.** Each course configures its own PrairieTest LMS webhook endpoint (`/functions/v1/prairietest-webhook/<webhook_token>`) and shared signing secret stored write-only in Supabase Vault via `course_secrets` (`manage_prairietest_exams` capability). Secret material and Vault IDs are never returned to clients. Requests are verified against `PrairieTest-Signature: t=<unix>,v1=<hex>` using HMAC-SHA256 over `${t}.${rawBody}` with timestamp tolerance and multi-`v1` support for secret rotation.

**Global CBTF lockdown prevents cross-course cheating.** PrairieTest emits `deny_access` events carrying testing-center CIDR blocks. Any non-staff user connecting from an active `deny_access` CIDR is restricted across _all_ of Pawtograder — in both Next.js middleware (`utils/supabase/middleware.ts` → `/cbtf-lockdown`) and Postgres RLS (`public.prairietest_is_ip_denied()`) — so a student taking an exam in Course A (or even in PrairieLearn) cannot navigate to prior code, discussions, or other courses in Pawtograder. Only submissions for which the student currently holds live `allow_access` (or a DAS override) are reachable. Staff (`instructor`/`grader` roles) bypass `deny_access` so proctors and TAs can inspect courses from CBTF machines.

**Client IP extraction matches `public.audit`.** Production probes on `public.audit` confirmed that Kubernetes ingress + Kong preserve the real client IP as the first comma-separated entry of `x-forwarded-for`. Both Postgres (`public.prairietest_request_ip()`) and Next.js (`getTrustedRequestIp()`) extract and validate the first IPv4/IPv6 entry of that header (stripping ports and `::ffff:` IPv4-mapped prefixes), with an override knob (`app.settings.prairietest_ip_header` / `PRAIRIETEST_IP_HEADER`). Invalid or missing headers fail closed for `allow_access`.

**Alternatives considered:**

- _Instance-wide single PrairieTest secret:_ Rejected because courses are managed independently by different instructors and departments with separate PrairieTest course instances and rotation schedules.
- _Course-scoped `deny_access`:_ Rejected because a student seated in the CBTF for Course A could still open Course B or a prior lab repository in Pawtograder.

---

## Decision 2: Durable attempt state machine, submission freeze, and global lock hierarchy

**One durable `prairietest_exam_attempts` row per `(assignment_id, student_profile_id)` tracks exam lifecycle.** Rather than deriving exam state solely from transient webhook rows, `prairietest_exam_attempts` records the bound `exam_uuid`, `submission_id`, `submission_review_id`, `review_assignment_id`, `effective_start`, `effective_end`, `state`, `completion_source`, `reopen_count`, and `last_applied_event_created_at`.

```mermaid
stateDiagram-v2
    [*] --> waiting_for_submission : allow_access / manual override (no active bindable submission)
    [*] --> active : allow_access / manual override (binds + freezes active submission)
    waiting_for_submission --> active : submission created/provisioned/ingested
    waiting_for_submission --> [*] : manual window removed (never started)
    active --> submitted : student clicks Complete Review (rubric validated)
    active --> expired : expiry cron after effective_end (bypasses completeness check)
    active --> revoked : proctor shortens window / deletes manual override
    submitted --> active : strictly newer allow_access or manual window_revision with future end (reopen_count++)
    expired --> active : strictly newer allow_access or manual window_revision with future end (reopen_count++)
    revoked --> active : strictly newer allow_access or manual window_revision with future end (reopen_count++)
```

**State transition invariants:**

| Transition                   | Trigger                                                                                                       | Effect on submission & review                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Check-in (submission exists) | `allow_access` or manual override                                                                             | Freezes active submission (`frozen_at = now()`, if `freeze_submission_on_exam_start = true`), creates isolated per-student `submission_reviews` + `review_assignments` (`deadline_source = 'prairietest'`, `due_date = effective_end`).                                                                                                    |
| Check-in (no submission)     | `allow_access` or manual override                                                                             | Inserts `waiting_for_submission`, emits Sentry error (student UID, CIDR/IP, `assignment_id`), displays CBTF waiting banner. Auto-binds via `AFTER INSERT OR UPDATE` trigger when a bindable submission arrives.                                                                                                                            |
| Post-freeze push             | Git push or upload while `frozen_at IS NOT NULL`                                                              | Stored as `is_active = false`; frozen submission stays active (`submissions_insert_hook_optimized` + `submission_promote_to_active` + deactivation trigger guard). Staff can explicitly call `unfreeze_submission()`, which never moves an already-bound attempt.                                                                          |
| Voluntary completion         | Student completes self-review                                                                                 | Runs normal rubric completeness validation; sets `completed_by = student`, `completion_source = 'student'`, `state = 'submitted'`.                                                                                                                                                                                                         |
| Natural expiry               | `expire_prairietest_exam_attempts()` cron                                                                     | Processes per-`class_id` keyset batches (satisfying `broadcast_submission_reviews_statement()` single-class invariant). Rechecks `effective_end <= now()` under row lock; sets `completed_by = NULL`, `completion_source = 'expired'`, `state = 'expired'`, bypassing rubric completeness validation so partial annotations are preserved. |
| Reopen / extension           | Strictly newer event (`created > last_applied_event_created_at`) or changed manual window (`window_revision`) | Extends `effective_end` & `review_assignments.due_date`; if `effective_end > now()` and state was `submitted`/`expired`/`revoked`, reopens the existing attempt (`reopen_count + 1`) preserving all prior annotations.                                                                                                                     |
| Unrelated override edit      | Editing DAS `reason`, `bypass_cidr`, or `override_cidr_blocks` only                                           | Does **not** bump `assignment_prairietest_overrides.window_revision`, so a later Reconcile never accidentally reopens a submitted exam.                                                                                                                                                                                                    |
| Incompatible exam relink     | Changing `exam_uuid` or unlinking + linking a new `exam_uuid`                                                 | Blocked whenever any attempt (including `waiting_for_submission`) exists for a different `exam_uuid` unless forced, preventing a replacement exam from inheriting prior annotations.                                                                                                                                                       |

**Single global lock order prevents deadlocks.** Every path that touches both submission activation and exam attempts acquires `submission_ordinal_counters` (`prairietest_lock_submitter_scope`) **before** the per-student attempt advisory lock (`pg_advisory_xact_lock('prairietest_attempt:...')`) and `prairietest_exam_attempts FOR UPDATE`. This unifies normal submission insertion, submission promotion, webhook/override synchronization, and CLI exam publication into one acyclic lock hierarchy.

---

## Decision 3: Per-student `submission_reviews` isolation and explicit release-rubric binding

**`submission_reviews.review_owner_profile_id` isolates group members on the same frozen submission.** Prior schema enforced `UNIQUE (submission_id, rubric_id)`. Replacing it with two partial unique indexes preserves existing shared reviews while enabling per-student self-reviews:

- `submission_reviews_shared_unique` on `(submission_id, rubric_id) WHERE review_owner_profile_id IS NULL` (grading reviews, code-walk reviews, legacy self-reviews).
- `submission_reviews_owned_unique` on `(submission_id, rubric_id, review_owner_profile_id) WHERE review_owner_profile_id IS NOT NULL` (PrairieTest per-student self-reviews).

**Realtime and RLS scope owned reviews strictly to their owner and staff.** A student can only read or annotate `submission_reviews`, `review_assignments`, and comment rows belonging to their own `review_owner_profile_id` (or shared reviews where `review_owner_profile_id IS NULL`). `broadcast_submission_reviews_statement()` routes owned-review updates to the staff channel and the specific owner's `user:<profile_id>` channel — never the whole group's channels.

**Explicit release rubric binding (`grading-review` or `code-walk`).** Each `assignment_prairietest_exams` row specifies `release_rubric_id`, constrained to a rubric on the same assignment with `review_round IN ('grading-review', 'code-walk')`. Once `access_end` passes, the student loses read access to the self-review rubric (and, in Use Case 2, the hidden submission/files/blobs) until a `submission_reviews` row on `release_rubric_id` for their submission is marked `released = true`.

**Staff review selection prevents silent cross-student mixups.** In `hooks/useSubmissionReview.tsx` and `hooks/useSubmission.tsx`, explicit URL selection (`selected_review_id` or `review_assignment_id`) is tracked separately from provider defaults. When multiple distinct student-owned reviews exist on a group submission, neither `useSubmissionReviewForRubric` nor `useDefaultWritableSubmissionReview` silently falls back to `matching[0]` / `writableReviews[0]`. In `RubricSidebar`, `rubric_check_references` feedback is grouped by `reviewOwnerProfileId` with completion badges, prioritizing the assigned student on `assign_to_student` parts.

---

## Decision 4: Unique generated exams, authenticated binary streaming proxy, and atomic CLI provisioning

**Binary exam files never use long-lived signed URLs.** `BinaryFilePreview` normally mints a 24-hour Supabase Storage signed URL, which would remain downloadable after `access_end`. For PrairieTest hidden exams (`hide_submission_until_exam_access = true`), binary previews and downloads route through `GET /api/submissions/[submission_id]/files/[file_id]` with `Cache-Control: private, no-store, max-age=0` and `Content-Security-Policy: default-src 'none'; sandbox`. The handler authenticates the caller with their session cookies + forwarded IP header, queries `submission_files` and downloads from Storage using the caller's client (enforcing live DB + Storage RLS on every request), and streams `blob.stream()` directly.

**Staff-only answer keys live in a dedicated table with deletion protection.** `submission_criterion_answer_keys (class_id, submission_id, rubric_criteria_id, content, metadata)` has strict staff-only RLS (zero student access before, during, or after release) and `rubric_criteria_id REFERENCES rubric_criteria(id) ON DELETE RESTRICT`. Attempting to delete a rubric criterion with imported answer keys raises `HINT = 'rubric_criteria_answer_keys_in_use'`; the rubric editor calls `preview_rubric_check_deletions` to show affected criterion names and key counts and requires explicit confirmation (`p_confirm_delete_answer_key_criteria_ids`) before deleting.

**Two-phase atomic CLI provisioning (`pawtograder submissions import-exam`).**

```mermaid
sequenceDiagram
    participant CLI as Operator CLI
    participant EF as cli Edge Function
    participant ST as Supabase Storage
    participant DB as PostgreSQL

    CLI->>CLI: Stream-inspect manifest files (SHA-256, code points, binary/MIME)
    CLI->>EF: submissions.exam.prepare (dry_run / replace / force)
    EF->>DB: Paginate roster, groups, active submissions, attempts, rubric criteria
    EF->>EF: Reject grouped students; compute canonical resolved_import_digest
    alt dry_run=false & create/replace
        EF->>ST: createSignedUploadUrl (upsert: false, UUID-prefixed key)
    end
    EF-->>CLI: Per-student plan + resolved_import_digest + signed URLs

    loop Bounded concurrency workers
        CLI->>CLI: Re-read file & verify SHA-256 == preflight digest
        CLI->>ST: PUT binary (x-upsert: false)
        CLI->>EF: submissions.exam.publish (resolved_import_digest, files, answer_keys)
        EF->>DB: publish_provisioned_exam_submission() [single txn]
        DB->>DB: Lock scope & attempt; verify storage.objects existence/size; insert submission + files + keys; demote prior active; bind waiting attempt
        DB-->>EF: {status: created|replaced|skip, submission_id}
        EF-->>CLI: Result
    end
```

**Publication failure matrix:**

| Failure point                                                                          | Database state         | Storage state                                                                                                            | CLI behavior & exit code                                                                                           |
| -------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Manifest / roster / group / rubric error in `prepare`                                  | Untouched              | Nothing uploaded                                                                                                         | Prints errors (or JSON), **exit 1**.                                                                               |
| File modified on disk between `prepare` and worker read                                | Untouched              | Fails before upload (or cleans up earlier Phase-1 blobs)                                                                 | Student marked `error`, **exit 1**.                                                                                |
| Binary PUT fails during Phase 1 (before `publish` called)                              | Untouched              | `cleanup_staging` removes unreferenced Phase-1 blobs for that student                                                    | Student marked `error`, prior active submission intact, **exit 1**.                                                |
| `publish` RPC rejects (missing blob, size mismatch, started attempt without `--force`) | Rolled back atomically | Retained for safe reconciliation (server `cleanup_staging` also refuses to delete any key present in `submission_files`) | Student marked `indeterminate`, **exit 1**; re-run `--dry-run` to reconcile.                                       |
| Transport timeout / lost HTTP response after `publish` sent                            | May have committed     | **Not deleted** (prevents racing an in-flight DB commit)                                                                 | Student marked `indeterminate`, **exit 1**; retrying with identical manifest returns `skip` on committed students. |
| Student already started attempt (`--replace` without `--force`)                        | Untouched              | Nothing uploaded                                                                                                         | Student recorded as `blocked_active_attempt` in `results` and summary; does not corrupt active attempt.            |

Unique generated exams reject students in `assignment_groups_members` in both `submissions.exam.prepare` and `publish_provisioned_exam_submission` (`HINT = 'group_provisioning_not_supported'`), guaranteeing 1:1 alignment between preflight planning and atomic publication.

---

## Decision 5: SSR bypass, monotonic server-anchored exam timer, and DAS overrides

**Students on PrairieTest exams skip service-role SSR prefetch.** `createClientWithCaching()` in `lib/ssrUtils.ts` executes with the service-role key even when `revalidate: 0`, which would bypass RLS and leak hidden rubrics or submissions in RSC payloads. `app/course/[course_id]/assignments/[assignment_id]/layout.tsx` and the submission layout detect PrairieTest-linked assignments for non-staff viewers and skip SSR prefetch, hydrating strictly through the student's authenticated Supabase client.

**Authoritative server-clock countdown (`PrairieTestExamBanner`).** The banner calls `get_student_prairietest_exam_state(assignment_id)` returning `server_now`, `enabled`, `has_active_access`, and the durable `attempt`. Elapsed time advances via monotonic `performance.now()` from request midpoint (immune to client clock skew). It renders explicit states (`scheduled`, `active` with 10m/5m/1m warnings, `waiting_for_submission`, `submitted`, `revoked`, `expired`, `unavailable`), fires boundary refreshes at both `effective_start` and `effective_end`, and polls every 15s (plus visibility/online/review-assignment updates) to converge after proctor extensions, reopens, and bulk-batch expiries, refreshing `rubrics`, `reviewAssignments`, `submissions`, `submission_reviews`, and Next.js route state.

**Flexible capability-gated DAS overrides.** `assignment_prairietest_overrides` supports CIDR bypass, alternate testing-room CIDR blocks, optional manual start/end windows (for DAS or webhook outage recovery), and staff-only reason notes wrapped in `<ReportBlock>` for PII safety. All course/assignment PrairieTest management routes and RPCs are gated by the `manage_prairietest_exams` capability (granted to instructors by default and delegable to Head TAs/proctors via custom course roles).

---

## Consequences

- **Positive:** Both CBTF workflows reuse Pawtograder's existing rubric editor, `rubric_check_references` grading UI, file/markdown/binary viewers, capability system, and Operator CLI without duplicating core grading models.
- **Trade-offs & follow-ups:**
  - `utils/supabase/middleware.ts` executes `get_cbtf_middleware_state` per signed-in request with a trusted IP; a short-lived network-range cache (M9) can be added as a targeted performance optimization after measuring production latency.
  - Assignment PrairieTest configuration lives on its dedicated management tab (`/manage/assignments/[id]/prairietest`); inline creation-form embedding (M8) and a dedicated minimal SSR exam loader (M10) remain optional follow-ups.
  - Real PrairieTest webhook delivery and CBTF network E2E will be exercised on the preview deployment after merging to staging.
