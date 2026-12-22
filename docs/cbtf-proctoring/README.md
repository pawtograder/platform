# CBTF Proctoring & Check-In Stack Specification

Status: **Draft for review** · Target base branch: `staging`

This directory specifies a new Pawtograder feature stack for Computer-Based Testing Facility (CBTF) check-in integrated with **PrairieTest** and the **Khoury Admin (SIS) API**. Both external APIs will be implemented to the contracts in [`api-contracts.md`](./api-contracts.md).

## Operational model: Two-window proctor desk

Proctors run **two windows side by side** (split-screen on one monitor or across dual monitors):

- **Window 1 — PrairieTest** (`us.prairietest.com`): Authoritative session control room — full session roster, Start/Block session, session password, End/Re-open student exams, extending exam time, paper-exam PDFs/uploads, and cheating reports.
- **Window 2 — Pawtograder Check-In Desk** (`/proctor/[center_id]`): Purpose-built, split-screen-friendly **ID-Card Verification & Check-In Companion**:
  1. A student taps their institutional ID card (Husky Card) on a USB HID reader at the desk.
  2. Pawtograder captures the card serial number and calls the **Khoury Admin Card Lookup API** (extending `SIS_API_URL`) to retrieve the student's identity (`nuid` / `sis_user_id`, email, name, card status) and an ephemeral official photo.
  3. Pawtograder calls the **PrairieTest Reservation Lookup API** to confirm that the student is scheduled for an exam about to begin (or currently running) in this facility — matching on `user_uin` (NUID) first, with `user_uid` (email) fallback.
  4. The proctor visually verifies the student against the photo, reviews any room / time / accommodation / paper-exam alerts, and clicks **Confirm Identity & Check In**.
  5. Pawtograder fires an idempotent check-in hook to **PrairieTest**, renders whatever confirmation details PrairieTest returns (e.g., assigned seat, paper-exam warning, check-in timestamp), broadcasts the check-in to sibling Pawtograder desks in the center via Supabase Realtime, and writes a FERPA-safe audit record (never persisting photos or raw card serials).

> **Two-window USB HID focus rule:** A keyboard-wedge USB HID card reader types into whichever OS window has focus. Clicking in Window 1 (PrairieTest) disarms keyboard capture in Window 2 (Pawtograder) until focus returns. Window 2 therefore displays an unmissable green **Armed** vs. amber/red **Window Unfocused — Click here to arm card reader** banner at the top of the screen.

---

## Document index

| Document                                                               | Audience                                     | Purpose                                                                                                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`README.md`](./README.md) (this file)                                 | All stakeholders                             | Two-window operational model, PrairieTest baseline audit, and system architecture diagram.                                                                |
| [`prd.md`](./prd.md)                                                   | Product, CBTF ops, proctors, reviewers       | Goals, non-goals, facility roles, split-screen check-in UX, window-focus & HID safeguards, edge cases, privacy/FERPA, acceptance criteria.                |
| [`adr-architecture.md`](./adr-architecture.md)                         | Pawtograder engineers & reviewers            | Postgres schema, facility-scoped RBAC & RLS, `privacy.ts` classification, 4 Edge Functions, `http`/`fake` providers, HID wedge, Realtime.                 |
| [`api-contracts.md`](./api-contracts.md)                               | **Khoury Admin team** & **PrairieTest team** | Hand-off-ready HTTP/JSON specifications for both external APIs (2 Khoury Admin endpoints, 3 PrairieTest endpoints) with defensive parsing.                |
| [`prairietest-card-lookup-api.md`](./prairietest-card-lookup-api.md)   | **PrairieTest team** & Pawtograder engineers | The card-lookup API PrairieTest calls: bearer token, card data in, `uid`/`uin`/`name` (and an optional photo) out; plus tokens, audit log and operations. |
| [`../operations/cbtf-proctoring.md`](../operations/cbtf-proctoring.md) | Operators                                    | Provider modes, OpenBao secrets, Helm bundles, retention, and rollout checklist.                                                                          |

---

## Baseline audit: Why Pawtograder only needs a small PrairieTest API

We audited PrairieTest's official documentation (`https://us.prairietest.com/pt/docs/`):

- **What PrairieTest exposes today**:
  1. **LMS Exam Access Webhooks** (`/pt/docs/api/exam-access`, `api_version: "2023-07-18"`): PrairieTest → LMS signed `POST` webhooks (`deny_access` on session open, `allow_access` _after_ a student starts an exam). Not usable for pre-exam check-in.
  2. **Institution Card Reader Integration** (`/pt/docs/admin/card-reader-integration`): PrairieTest's own ID Reader UI calling an institution translation API. Does not show campus student photos.
- **What we do NOT need to duplicate in Pawtograder**: Because Window 1 (PrairieTest) is open right beside Pawtograder, we do **not** pull full session rosters, poll PrairieTest, or replicate session controls (Start/Block, End/Re-open, extend time, paper-exam PDFs, cheating reports) inside Pawtograder.
- **What we DO ask PrairieTest to expose (3 focused endpoints)**:
  1. `GET` imminent/today's reservations for a student (`uin` / `uid`) at `center_id`
  2. `POST` idempotent check-in hook for a reservation (returning updated status and any optional rich metadata such as assigned `seat`, `is_paper_exam`, `warnings`)
  3. `POST` pre-start undo check-in hook (optional; degrades cleanly if omitted)

Pawtograder parses PrairieTest's response defensively: required fields are minimal (`reservation.id`, `status`), and every optional operational detail (`seat`, `is_paper_exam`, `accommodations`, `time_extension_perc`, `proctor_instructions`, `warnings`) is displayed prominently whenever present and omitted cleanly if PrairieTest doesn't include it.

---

## High-level system architecture

```mermaid
flowchart LR
    subgraph Workstation["Proctor Workstation (Two Windows Side-by-Side)"]
        PTUI["Window 1: PrairieTest Web UI\nSession roster, Start/Block session,\nEnd/Re-open, Time extend, Password"]
        subgraph PGWin["Window 2: Pawtograder Check-In Desk (/proctor/[center_id])"]
            HID["USB HID ID Card Reader\n(keyboard wedge; focus-armed)"]
            UI["Split-Screen Verification & Check-In UI\nArming Banner + Photo Verify +\nSeat Banner + Recent Check-Ins"]
            HID -->|"Raw card serial + Enter\n(when Window 2 focused)"| UI
        end
    end

    subgraph PG["Pawtograder Platform (Next.js + Supabase)"]
        EF["4 Supabase Edge Functions\nproctor-lookup-student\nproctor-check-in\nproctor-undo-check-in\nproctor-staff-lookup"]
        DB[("Postgres + RLS\ntesting_centers\ntesting_center_staff\nproctor_check_in_events")]
        RT["Supabase Realtime\n(center-scoped broadcast)"]
        UI <-->|"Authenticated HTTPS\n(no-store for photos)"| EF
        UI <-->|"RLS SELECT (config & recent events)"| DB
        EF <--> DB
        EF -->|"Broadcast check-in delta"| RT
        RT -->|"Instant sibling-desk sync"| UI
    end

    subgraph External["External APIs (Built to Spec)"]
        SIS["Khoury Admin (SIS) API\nPOST /card-lookup/\nPOST /student-lookup/"]
        PT["PrairieTest Check-In API\nGET /reservations/lookup\nPOST /reservations/:id/check-in\nPOST /reservations/:id/undo-check-in"]
        EF -->|"Token SIS_AUTH_TOKEN\n(server-side only)"| SIS
        EF -->|"Private-Token\n(server-side only)"| PT
        PTUI <-->|"Live session UI"| PT
    end
```

### Non-negotiable design invariants

1. **Zero external credentials in the browser**: `SIS_AUTH_TOKEN` and PrairieTest API tokens live exclusively in Supabase Edge Function secrets (managed via OpenBao / External Secrets Operator).
2. **Zero persistent storage of student photos or raw card serials**: Student photos are proxied on demand with `Cache-Control: no-store`, held only in ephemeral React state during verification, and wiped immediately on check-in, cancel, tab hide, or idle timeout. Raw card serials are never persisted to Postgres, Sentry, PostHog, or logs.
3. **Facility-scoped least-privilege RBAC**: Proctors are authorized per testing center (`testing_center_staff`) independently of course enrollments (`user_roles`).
4. **Two-window focus safety**: Window 2 visibly signals armed vs. unfocused scanner state and guarantees a card reader's trailing `Enter` never confirms a previous student.
5. **Zero PrairieTest polling & fake providers from day one**: Pawtograder only calls PrairieTest on check-in/lookup actions (never polls in the background), and both external APIs have deterministic `fake` providers so the entire stack can be built and E2E-tested before either external endpoint is live.
