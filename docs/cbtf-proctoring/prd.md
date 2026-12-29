# PRD: CBTF Proctoring & ID-Card Check-In

Status: **Draft for review** · Companion docs: [`README.md`](./README.md) (two-window operating model, PrairieTest baseline, system diagram), [`adr-architecture.md`](./adr-architecture.md) (schema, RBAC, edge functions, HID capture, privacy), [`api-contracts.md`](./api-contracts.md) (Khoury Admin and PrairieTest endpoints)

## Problem

Between back-to-back exam slots, a CBTF check-in desk has to do three things quickly. The proctor verifies the student against an official photo, which PrairieTest does not hold. They confirm the student has a reservation at this facility that is about to start or already running, and see any room, paper-exam or accommodation details. Then they check the student in to PrairieTest so the student can sit down without anyone retyping an NUID. The proctor does this in Pawtograder (Window 2) beside PrairieTest (Window 1), as the README describes.

## Goals

- A student taps a Husky Card and within about a second the desk shows the official photo, name, NUID and matching reservation(s). One deliberate click or shortcut checks them in. The desk works at 450 to 720 px wide beside PrairieTest.
- The desk makes it obvious when Window 2 has lost focus, and a reader's trailing `Enter`, a double tap, or the next student's tap never confirms the student on screen.
- Minimal PrairieTest replies (status only) and rich ones (seat, paper exam, accommodations, instructions, warnings) both render cleanly.
- A forgotten or damaged card falls back to Manual Lookup by NUID or email, with a required verification reason.
- Proctors reach only the centers they staff, never `/admin` or course pages they are not enrolled in.
- Student photos and raw card serials are never stored in the database, browser storage, logs, telemetry or bug-report recordings.

## Non-goals (V1)

- Duplicating PrairieTest's session roster or proctor controls (Start/Block, End/Re-open, extend time, paper-exam PDFs, cheating reports). They stay in Window 1.
- Polling PrairieTest. Pawtograder calls it only for a lookup, a check-in or an undo.
- Replacing PrairieTest's LMS exam-access webhook.
- Automated facial recognition.
- An offline check-in queue. When PrairieTest is down, the desk still shows the Khoury photo and tells the proctor to check in from Window 1.

## Facility roles

Proctoring access is per testing center and independent of course enrollment (`user_roles`).

| Role                                                        | Scope              | Permissions                                                                                                                                                       |
| ----------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform admin (`user_roles.role = 'admin'`)                | All centers        | Create and edit centers, assign `center_admin` and `proctor` staff, view every audit log.                                                                         |
| Center admin (`testing_center_staff.role = 'center_admin'`) | Assigned center(s) | Everything a proctor can do, plus manage proctors, edit desk settings (check-in windows, rooms, HID format, photo idle timeout), and view the full audit history. |
| Proctor (`testing_center_staff.role = 'proctor'`)           | Assigned center(s) | Use the check-in desk, check in and undo pre-start check-ins, add desk notes, and view the last 24 hours of the center's audit log.                               |

## Desk behavior

The ADR covers the mechanics. The requirements are:

- An arming banner at the top: green when armed, blue while a text field has focus, amber/red with a window frame when Window 2 lost focus.
- After a tap or manual lookup, the card shows the photo, identity, card status, and each reservation here today, with banners for paper exam, wrong room, too early, late arrival and identity mismatch. Confirm is never auto-focused.
- After check-in, a confirmation banner shows the seat in large type, the paper-exam reminder and any PrairieTest warnings, and offers Undo. If the check-in finishes after the proctor has opened the next student, a dismissible strip keeps that student's seat and paper-exam flag on screen.
- Recent Check-Ins shows today's check-ins and undos for the center, synced across sibling desks through Realtime.
- Manual Lookup asks for the verification reason (`Government photo ID`, `Digital Husky Card`, `Known student / staff override`) before it runs the lookup.
- A student with no exam at this center today gets "Photo withheld" in place of the photo.
- Student PII on screen clears or hides when the desk is idle. The photo, the confirmation banner and the superseded strip clear after the center's idle timeout. Recent Check-Ins is masked after five minutes, or at once with Lock Screen, until the proctor unlocks it.

## Edge cases

- Khoury Admin has no photo or is down: the proctor must tick "I inspected a physical photo ID" before confirming.
- PrairieTest is down: the desk shows the Khoury photo and directs the proctor to Window 1.
- Several reservations today: the eligible one is preselected, and a radio list offers the others.
- Already checked in, in progress, completed, or missed: Confirm is disabled and the status is shown.
- The same card within the debounce window (3 s) is ignored. A different card replaces the open one, with a warning if a typed note is discarded.
- A card tapped while the proctor is typing in a text field is removed from the field and handled as a tap.

## Acceptance criteria

- [ ] A platform admin can create a center mapped to a `prairietest_center_id` and assign center admins and proctors.
- [ ] A center admin can add and remove proctors for their center but cannot reach other centers or `/admin`.
- [ ] A proctor can use `/proctor/[center_id]` at 480 to 720 px and cannot reach other centers or courses they are not in.
- [ ] Unassigned students, graders and instructors are refused by `/proctor/*` and every `proctor-*` edge function.
- [ ] Blurring Window 2 switches the banner to the unfocused warning at once; focusing it re-arms.
- [ ] A valid tap shows the photo and reservation; a reader's trailing `Enter` or a double tap never confirms.
- [ ] Confirm sends an idempotent check-in, shows the seat, paper-exam flag and warnings, clears the photo, updates sibling desks, and writes an audit row with no photo bytes or raw serial.
- [ ] Manual lookup requires a verification reason before the lookup, and the reason is recorded.
- [ ] Every lookup is audited (`lookup_ok` / `lookup_rejected`) with the proctor's name snapshot.
- [ ] With PrairieTest down, the desk still shows the Khoury photo and points to Window 1.
- [ ] Fake providers back the Jest, Deno and Playwright suites without real Khoury Admin or PrairieTest credentials.
