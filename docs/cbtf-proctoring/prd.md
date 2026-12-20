# PRD: CBTF Proctoring & ID-Card Check-In System

Status: **Draft for review** · Companion docs: [`README.md`](./README.md), [`adr-architecture.md`](./adr-architecture.md), [`api-contracts.md`](./api-contracts.md), [`pr-stack-plan.md`](./pr-stack-plan.md)

## Problem

Running a high-throughput Computer-Based Testing Facility (CBTF) with PrairieTest requires proctors at the check-in desk to perform three tasks rapidly between back-to-back exam slots:

1. **Verify physical identity** against an official institutional photo (preventing impersonation / proxy exam-taking) — something PrairieTest cannot show because it does not hold campus ID photos.
2. **Confirm exam eligibility right now in this facility** — verifying that the student tapping their ID card actually has a reservation about to begin (or currently running) at this facility, and surfacing any exam/room/paper/accommodation details returned by PrairieTest.
3. **Check the student in to PrairieTest immediately** so they can sit down and start their exam as soon as the session opens, without manually searching names or retyping NUIDs.

Proctors operate with **two windows open side by side**:

- **Window 1 — PrairieTest** (`us.prairietest.com`): Full session roster, Start/Block session, session password, End/Re-open student exams, extend end time, paper-exam PDFs/uploads, and cheating reports.
- **Window 2 — Pawtograder Check-In Desk** (`/proctor/[center_id]`): A fast, split-screen-optimized ID-card tap, institutional photo verification, and PrairieTest check-in companion.

## Goals

- **Fast, split-screen check-in companion**: Designed to run comfortably at ~450–700 px width beside PrairieTest (or full-width on a second monitor). Student taps their Husky Card; within ~1 second the proctor sees the student's official photo, name, NUID, and matching reservation(s) for this facility, and completes check-in with one intentional click/shortcut.
- **Unmistakable two-window focus & HID safety**:
  - When the proctor switches focus to Window 1 (PrairieTest), Window 2 (Pawtograder) immediately displays an unmistakable **"Window Unfocused — Click here to arm card reader"** warning so the proctor never accidentally taps a card into PrairieTest.
  - Because USB HID readers emit a trailing `Enter`, tapping the next student's card (or double-tapping) must **never** accidentally confirm check-in for the student currently on screen.
- **Tolerant of minimal or rich PrairieTest replies**: Pawtograder works with the minimum check-in confirmation (`status: "checked_in"`) and automatically renders any richer fields PrairieTest includes (assigned seat, paper-exam banner, accommodations, time extension, proctor instructions, warnings).
- **Resilient manual fallback**: When a student forgets or damages their card, proctors can look up the student by NUID or institutional email, view their photo from Khoury Admin, select a manual ID verification reason, and check them in.
- **Least-privilege facility RBAC**: Proctors get access only to the testing center(s) they staff — never to Pawtograder admin pages or unrelated course gradebooks/submissions.
- **Strict FERPA / photo privacy**: Institutional student photos and raw card serial numbers are never stored in Pawtograder's database, file storage, browser cache, telemetry, or bug-reporter recordings.

## Non-goals (V1)

- **Duplicating PrairieTest's session roster or proctor controls**: Full session lists, session rosters, Start/Block session, session passwords, End/Re-open student exams, extending `access_end`, uploading paper-exam PDFs, deleting reservations, managing accommodations, and cheating reports all stay in Window 1 (PrairieTest).
- **Background polling of PrairieTest**: Pawtograder calls PrairieTest only on demand (student lookup, check-in, undo check-in).
- **Replacing PrairieTest's LMS Exam Access webhook (`allow_access`/`deny_access`)**: That webhook controls LMS exam access; this stack is exclusively for testing-center check-in.
- **Automated facial recognition**: Photo verification is strictly human-in-the-loop by the proctor.
- **Offline check-in queue**: Check-in requires live confirmation from PrairieTest so seats are not double-assigned and exam access is actually granted. If PrairieTest is unreachable, Pawtograder still displays the Khoury photo and alerts the proctor to click Check In directly in Window 1.

## Personas & Facility Roles

Proctoring authorization is **facility-scoped** and completely separate from course enrollments (`user_roles`):

| Role                                                            | Scope                      | Permissions                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Platform Admin** (`user_roles.role = 'admin'`)                | Global                     | Create/edit/archive testing centers, configure PrairieTest center bindings & token key names, assign `center_admin` and `proctor` staff, view all audit logs.                                                                                                 |
| **Center Admin** (`testing_center_staff.role = 'center_admin'`) | Assigned testing center(s) | All `proctor` permissions for their center, plus manage `proctor` staff assignments for their center, configure center desk preferences (check-in lead/late windows, room list, HID scanner format, photo idle timeout), and view center check-in audit logs. |
| **Proctor** (`testing_center_staff.role = 'proctor'`)           | Assigned testing center(s) | Open `/proctor/[center_id]` Check-In Desk, perform ID-card and manual check-ins, undo pre-start check-ins, view today's Recent Check-Ins feed, and attach brief operational notes to check-in events.                                                         |

## Definitions

- **Testing Center**: A configured facility record in Pawtograder mapped 1:1 to a PrairieTest testing center ID (`prairietest_center_id`).
- **Location**: A physical room inside a testing center (e.g., `WVH 102`, `WVH 108`), configured on the testing center for optional room-level filtering and wrong-room warnings.
- **Check-in Window**: Configurable per center (default: **30 minutes before** session start through **session end**, since PrairieTest allows late arrivals to be checked in after session start). Reservations inside this window are marked **Eligible Now**.
- **Check-In Desk (Window 2)**: The `/proctor/[center_id]` workspace designed to sit beside PrairieTest (Window 1).
- **Armed State**: Window 2 has browser focus (or an active WebHID handle) and is actively listening for card taps.

## V1 Scope

### In V1

1. **Facility & Staff Management (`/admin/testing-centers` & `/proctor/[center_id]/settings`)**

   - Platform admins create/edit testing centers (name, slug, timezone, `prairietest_center_id`, PrairieTest deep-link URL, optional room list `locations_config`, desk & HID settings).
   - Platform admins and `center_admin`s add/remove `testing_center_staff` (looking up existing Pawtograder users by exact email or NUID) with role `center_admin` or `proctor`.
   - Entry point on `/course`: users with any active `testing_center_staff` row see a **CBTF Proctoring** link/card (and `/proctor` auto-redirects to `/proctor/[center_id]` when assigned to a single center).

2. **Two-Window Check-In Desk (`/proctor/[center_id]`) — Split-Screen First**

   - **Top Arming & Status Strip (Always visible, full width of Window 2)**:
     - **Card Reader Arming Banner**:
       - **Armed (Green)**: `CARD READER ARMED — Tap student ID card` (Window 2 has focus and global wedge listener is active).
       - **Paused While Typing (Blue)**: `Scanner paused while typing in search/note field (press Esc to re-arm)`.
       - **Unfocused (High-contrast Amber/Red)**: `WINDOW UNFOCUSED — Click anywhere in Pawtograder before tapping a card` (triggered immediately on `window.blur` / `!document.hasFocus()` when the proctor switches to Window 1 PrairieTest).
     - Compact center header: Center name, optional Room/Location selector (for wrong-room warnings), and `Open PrairieTest ↗` deep-link button.
   - **Primary Pane — Instant Photo Verification & Check-In Card**:
     - **Idle state**: Clean "Ready for next card tap" prompt + 1-click **Manual Lookup (NUID / Email)** toggle.
     - **Active verification state** (after card tap or manual lookup):
       - Large official institutional **Student Photo** (ephemeral, never cached/stored) + Full Name (+ preferred name) + NUID + institutional email + Card status badge (`Active` vs. `Inactive / Lost / Expired`).
       - **Matched PrairieTest Reservation(s)** for this facility:
         - Course & Exam title, Session time & Room/Location (when returned).
         - Prominent amber/red **"PAPER EXAM — HAND PRINTED PACKET"** banner when `is_paper_exam === true`.
         - Accommodations badges (e.g., `RD`, `BB`), time extension (`+50%`), proctor instructions, and any pre-assigned seat — rendered whenever returned by PrairieTest.
         - Clear warning banners when:
           - Reservation is in a **different room** (`Wrong Room: Scheduled for WVH 108`).
           - Reservation is **outside the imminent window** (`Too Early: Starts at 2:00 PM`).
           - Session has **already started** (`Late Arrival — session started 8m ago; no automatic extra time`).
           - **Identity mismatch** (`BLOCKED: Khoury NUID/email conflicts with PrairieTest reservation`).
       - Optional short desk note input (max 500 chars; e.g., `"Used passport"`, `"Borrowed calculator"`).
       - Primary CTA: **Confirm Identity & Check In** (never auto-focused for raw `Enter` from the card scanner; confirmable by click or intentional shortcut `Ctrl+Enter` / `Alt+C`).
       - Secondary CTA: **Cancel / Clear (`Esc`)**.
     - **Post-Check-In Confirmation Banner**:
       - Shows a clear green **Checked In** confirmation, displaying any returned **Seat Number** in large high-contrast type (e.g., `SEAT B-14`), any **Paper Exam** reminder, and any `warnings` returned by PrairieTest.
       - Immediately **clears the student's photo**.
       - Includes a quick **Undo Check-In** action (when `can_undo_check_in` is true) and stays visible until dismissed or replaced by the next card tap.
   - **Secondary Pane — Live Recent Check-Ins Feed**:
     - Always powered locally by today's `proctor_check_in_events` for this center and synchronized in real time across sibling Pawtograder desks via Supabase Realtime (zero PrairieTest polling).
     - Displays student name/NUID, exam/course (if returned), assigned seat (if returned), check-in timestamp, proctor, method (`Card Tap` vs. `Manual`), and quick **Undo Check-In** button (for recent pre-start check-ins).

3. **Manual Fallback & Edge Cases**

   - **Forgotten / Damaged Card**: Proctor opens **Manual Lookup** (by NUID or email), fetches student photo from Khoury Admin (`POST /student-lookup/`) + PrairieTest reservation match, selects a required manual verification reason (`Government Photo ID`, `Digital Husky Card`, `Known Student / Staff Override`), and clicks **Confirm Identity & Check In**.
   - **Khoury Photo Unavailable / Khoury API Down**: If Khoury Admin returns `photo: null` or is unreachable, proctor can still run Manual Lookup by NUID/email against PrairieTest with an explicit **"Verified Physical Photo ID (Digital Photo Unavailable)"** checkbox logged to audit.
   - **PrairieTest API Down**: Clear degraded banner (`PrairieTest check-in API unreachable — check student in directly in Window 1`) while still showing the Khoury Admin photo so the proctor can verify identity in Window 2 and click Check In in Window 1.
   - **Multiple Matching Reservations**: Show the eligible/imminent reservation first with a clear radio selector if a student has multiple reservations today.
   - **Already Checked In / In Progress / Completed**: Disable Check In, display current status, existing seat assignment (if returned), and check-in time.
   - **Double-Tap / Next-Student Tap**:
     - Tapping the **same card** within debounce window (3s) is silently ignored — never confirms check-in.
     - Tapping a **different card** while an unconfirmed verification card is open clears the previous photo and loads the new student (or warns if an unsaved note was typed) — never submits the previous student.
   - **Check-In-Only Fallback (if PrairieTest reservation lookup is unavailable)**: If configured without pre-lookup, Pawtograder displays Khoury photo + NUID/email + a **"Confirmed student is on session roster in PrairieTest window"** confirmation checkbox before firing the check-in hook.

4. **Multi-Proctor Sync & Local Audit Trail**
   - Every successful check-in or undo broadcasts a lightweight non-PII delta on a center-scoped Supabase Realtime channel so multiple proctor desks in the same room stay synchronized immediately.
   - Every check-in attempt (success, rejected, error, undo) is logged to `proctor_check_in_events` with actor `user_id`, center ID, PrairieTest reservation/session IDs, student NUID/UID, verification method, manual reason, assigned seat, and outcome — **never storing photo bytes or raw card serials**.

## USB HID Card Reader & Two-Window Focus Requirements

1. **Unmistakable focus feedback**: In a two-window setup, the #1 operational failure mode is the proctor clicking in Window 1 (PrairieTest) and then having a student tap their card while Window 2 (Pawtograder) is unfocused.
   - `window` `focus` / `blur` listeners immediately toggle the top arming banner and border color of Window 2.
   - Clicking anywhere on Window 2 immediately re-arms capture without requiring clicking into a text box.
2. **Focus-independent capture within Window 2**: While Window 2 is focused, a global `window` keydown wedge captures rapid HID bursts (configurable inter-key interval ≤ 50 ms, length 6–64, ending in `Enter`/`Tab`) whenever focus is not inside a text input/textarea, calling `preventDefault()` + `stopPropagation()` so the trailing `Enter` never triggers a button click.
3. **Anti-accidental-confirm**: The **Confirm Identity & Check In** button never receives auto-focus and ignores raw `Enter` keypresses for 500 ms after any scan burst.
4. **Transport abstraction for optional WebHID**: `useHidCardScanner` isolates capture behind a clean `onScan(rawSerial)` contract so a future Chrome/Edge `navigator.hid` adapter can capture taps even while Window 1 has OS focus if hardware supports raw HID mode.
5. **No raw serial leakage**: Captured serials are sent strictly via `POST` JSON body to the Edge Function, never placed in URLs, never logged to `console`, Sentry, or PostHog, and cleared from React state immediately after lookup.

## Privacy, FERPA & Security Requirements

- **Ephemeral student photos**: Fetched server-side on demand with `Cache-Control: no-store, private`, held only in component memory, and cleared immediately on check-in, cancel, `visibilitychange` (tab hidden), or configurable idle timeout (default **60 seconds**). Moving focus to Window 1 (`window.blur`) intentionally does **not** clear an open unconfirmed photo so the proctor can glance at Window 1 side-by-side to double-check a reservation.
- **Bug Reporter / Session Replay exclusion**: `/proctor` and `/proctor/*` are explicitly excluded from Sentry Session Replay and Pawtograder's bug-reporter DOM recorder.
- **Accommodations sensitivity**: Accommodations and time-extension fields are classified as `grade` in `privacy.ts` per `lib/bugReport/PRIVACY_REVIEW.md`.
- **Identifier cross-check**: Match Khoury Admin NUID → PrairieTest `user_uin` first, email → `user_uid` second. If both are present and disagree, block check-in with an **Identity Mismatch** alert.

## Acceptance Criteria

- [ ] Platform admin can create a testing center mapped to a `prairietest_center_id` and assign `center_admin` and `proctor` staff.
- [ ] `center_admin` can add/remove `proctor` staff for their center, but cannot access other centers or `/admin`.
- [ ] `proctor` can open `/proctor/[center_id]`, which renders cleanly at split-screen width (`480px–720px`) alongside a PrairieTest window, and cannot access other centers or un-enrolled courses.
- [ ] Unassigned students, graders, and instructors are blocked (403/redirect) from `/proctor/*` and all `proctor-*` Edge Functions.
- [ ] Switching OS focus away from Window 2 (simulating a click into Window 1 PrairieTest) immediately switches the arming banner to an unmistakable unfocused warning; clicking back into Window 2 immediately re-arms the scanner.
- [ ] Tapping a valid card while Window 2 is armed fetches the student photo (Khoury Admin) and matching reservation (PrairieTest), displaying both cleanly within 1 second (excluding upstream latency).
- [ ] Trailing `Enter` from a card tap or double-tap NEVER confirms check-in.
- [ ] Clicking **Confirm Identity & Check In** sends an idempotent check-in hook to PrairieTest, displays confirmation plus any returned Seat Number / Paper Exam alert / warnings, clears the student's photo immediately, updates Recent Check-Ins across sibling proctor windows via Realtime, and writes a row to `proctor_check_in_events` without storing photo bytes or raw card serials.
- [ ] Pawtograder gracefully handles both minimal check-in responses (status only) and rich responses (seat, paper exam, accommodations, instructions, warnings).
- [ ] Manual lookup (by NUID or email) fetches the photo, requires selecting a manual-ID verification reason, and logs it to the audit trail.
- [ ] If PrairieTest API is down, Pawtograder still displays the Khoury Admin photo verification and directs the proctor to complete check-in in Window 1.
- [ ] Deterministic `fake` providers power full Jest, Deno, and Playwright E2E coverage in CI without real Khoury Admin or PrairieTest credentials.
