# Implementation Plan & Reviewer Walkthrough: CBTF Proctoring & Check-In

Status: **In progress** · Delivery: **Single PR targeting `staging`** (`feat/cbtf-proctoring`) · Companion docs: [`README.md`](./README.md), [`prd.md`](./prd.md), [`adr-architecture.md`](./adr-architecture.md), [`api-contracts.md`](./api-contracts.md)

This feature is delivered as **one cohesive pull request** targeting `staging` (matching the single-PR approach used for cohesive end-to-end features with ADR + walkthrough docs). To keep implementation clean and review straightforward, the code is organized into four distinct, independently testable layers below. All automated tests run deterministically against `fake` providers before either external API is deployed.

---

## Architecture & Implementation Phases

```mermaid
flowchart TD
    P1["Phase 1: Schema, Facility RBAC, RLS & Privacy\n(migration, helpers, privacy.ts, Zod schemas, RLS tests)"]
    P2["Phase 2: Provider Layer (http + fake) & 4 Edge Functions\n(proctor-lookup-student, check-in, undo, staff-lookup + Deno tests)"]
    P3["Phase 3: Admin, Staff Settings & Split-Screen Check-In Desk UI\n(/admin/testing-centers, /proctor/*, useHidCardScanner, photo verify)"]
    P4["Phase 4: Multi-Proctor Realtime, Audit UI, Ops & Playwright E2E\n(Realtime broadcast, /audit, OpenBao bundle, E2E suite)"]

    P1 --> P2 --> P3 --> P4
```

---

## Phase 1 — Database Schema, Facility RBAC, RLS & Privacy Classification

- **Migration**: `supabase/migrations/20261220120000_cbtf_proctoring.sql` (collision-checked against `staging` + all open PRs per `supabase/migrations/AGENTS.md`)
  - Enums: `testing_center_staff_role`, `proctor_check_in_method`, `proctor_check_in_action`.
  - Tables: `testing_centers` (including `locations_config`, `hid_config`, `photo_idle_clear_seconds`), `testing_center_staff`, `proctor_check_in_events` (append-only; powers both audit history and Recent Check-Ins; zero photo or raw-serial columns).
  - Functions:
    - `public.user_testing_center_ids(min_role public.testing_center_staff_role DEFAULT 'proctor')`
    - `public.update_testing_center_desk_settings(...)` (narrow `center_admin` settings updater)
    - Explicit `REVOKE ALL ... FROM PUBLIC, anon; GRANT EXECUTE ... TO authenticated;`
  - RLS policies on all 3 tables (platform admin + facility-scoped `center_admin` / `proctor`; zero access for students/unrelated course staff; no direct client writes to `proctor_check_in_events`).
- **Types, Privacy & Schemas**:
  - Regenerate `utils/supabase/SupabaseTypes.d.ts` and `supabase/functions/_shared/SupabaseTypes.d.ts`.
  - Update `scripts/bugReport/privacyOverrides.ts` and regenerate `lib/bugReport/privacy.ts` (`student_sis_user_id`, `student_uid`, `card_fingerprint` → `handle`; `student_display_name` → `name`; `proctor_note`, `manual_verification_reason` → `free_text`).
  - Keep `/proctor` and `/proctor/*` out of `ROUTE_POLICY` (allowlist-only bug reporter) and regenerate `lib/bugReport/generated/appRoutes.json`.
  - Add shared Zod schemas in `lib/cbtf/schemas.ts` (including lenient defensive schemas for optional PrairieTest check-in response fields).

---

## Phase 2 — Provider Adapters (`http` + `fake`) & 4 `proctor-*` Edge Functions

- **Shared Edge Function modules (`supabase/functions/_shared/cbtf/`)**:
  - `types.ts`: Canonical types for `KhouryCardStudent`, `PrairieTestReservation`, `CheckInResponse`, `ReservationMatchResult`.
  - `khouryCardProvider.ts`: Interface + `HttpKhouryCardProvider` (reusing `SIS_API_URL`/`SIS_AUTH_TOKEN`, 4s timeout, photo MIME/size validation, zero serial logging) + `FakeKhouryCardProvider` + fail-closed factory (`KHOURY_CARD_PROVIDER`).
  - `prairieTestProvider.ts`: Interface + `HttpPrairieTestProvider` (Lookup, idempotent Check-In with defensive optional-field parsing, Undo Check-In) + `FakePrairieTestProvider` (covering both rich replies with seats/accommodations/warnings AND minimal replies) + fail-closed factory (`PRAIRIETEST_PROVIDER`).
  - `matchReservation.ts`: Pure identifier linking (NUID primary, email fallback, identity-mismatch conflict guard, window/room classification).
  - `HandlerUtils.ts` addition: `assertUserIsTestingCenterStaff(testingCenterId, minRole, authHeader)`.
- **4 Edge Functions** (registered in `supabase/config.toml` and `supabase/functions/_shared/FunctionTypes.d.ts`):
  - `supabase/functions/proctor-lookup-student/index.ts` (`Cache-Control: no-store, private`; returns Khoury photo even if PrairieTest is temporarily unreachable)
  - `supabase/functions/proctor-check-in/index.ts` (idempotent PT hook + `proctor_check_in_events` insert + Realtime broadcast)
  - `supabase/functions/proctor-undo-check-in/index.ts` (pre-start PT undo + audit insert + Realtime broadcast)
  - `supabase/functions/proctor-staff-lookup/index.ts` (`center_admin+` exact email/NUID user lookup)
- **Client wrappers & privacy**:
  - Typed wrappers in `lib/edgeFunctions.ts` + `privacy.ts` entries (accommodations/time extensions as `grade`, photo/identifiers as `handle`).
- **Deno unit tests (`supabase/functions/_shared/cbtf/*.test.ts`)**:
  - `matchReservation.test.ts`, `khouryCardProvider.test.ts`, `prairieTestProvider.test.ts`.

---

## Phase 3 — Admin, Staff Settings & Split-Screen Check-In Desk UI

- **Admin & Staff Management**:
  - `app/admin/testing-centers/page.tsx` + `components/admin/TestingCentersManager.tsx`: CRUD for centers and staff (`center_admin` & `proctor`).
  - Update `app/admin/layout.tsx` and `app/admin/AdminDashboardContent.tsx` with **Testing Centers** link.
  - `app/proctor/layout.tsx` & `app/proctor/page.tsx`: Compact split-screen-friendly proctor chrome, center picker / single-center redirect.
  - `app/proctor/[center_id]/settings/page.tsx`: `center_admin`+ page for managing center `proctor` staff and desk/HID settings.
  - Update `app/course/page.tsx`: Show a **CBTF Proctoring** entry link for users with active `testing_center_staff` rows.
- **Two-Window Split-Screen Check-In Desk & HID Wedge**:
  - `hooks/useHidCardScanner.ts`: Global keyboard-wedge hook with **two-window focus awareness** (`armed` | `paused_input` | `window_unfocused`), burst timing, prefix/suffix stripping, duplicate-tap debounce, trailing-`Enter` suppression.
  - `components/proctor/ProctorCheckInDesk.tsx`: Split-screen-first layout (`480px–720px` stacked beside Window 1 PrairieTest; 2-column on wide monitors) with unmissable top **Card Reader Arming Banner**, room filter, `Open PrairieTest ↗` deep link, and live **Recent Check-Ins** feed.
  - `components/proctor/StudentVerificationCard.tsx`: Ephemeral student photo (cleared on check-in / `Esc` / `visibilitychange` hidden / idle timer; kept visible on `window.blur`), matched reservation(s), **PAPER EXAM NEEDED** alert, wrong-room / too-early / late-arrival / identity-mismatch / PrairieTest-unavailable callouts, anti-accidental-Enter **Confirm Identity & Check In** CTA, Manual Lookup with required reason, and post-check-in Seat Banner with Undo.
  - `app/proctor/[center_id]/page.tsx`: Server wrapper loading authorized `testing_centers` row and mounting `ProctorCheckInDesk`.
- **Jest unit & component tests**:
  - `tests/unit/useHidCardScanner.test.ts`
  - `tests/unit/cbtf-schemas.test.ts`

---

## Phase 4 — Multi-Proctor Realtime Sync, Audit Log UI, Ops & Playwright E2E

- **Realtime & Audit UI**:
  - Realtime subscription in `ProctorCheckInDesk.tsx` on `cbtf-center:${centerId}` updating Recent Check-Ins immediately across sibling desks.
  - `app/proctor/[center_id]/audit/page.tsx`: Filterable check-in audit log for the center.
- **Ops & deployment wiring**:
  - Update `scripts/setup-openbao-edge-functions.sh` to add `[prairietest]="PRAIRIETEST_PROVIDER PRAIRIETEST_API_BASE_URL PRAIRIETEST_API_TOKEN"` and extend `[sis]` with `KHOURY_CARD_PROVIDER KHOURY_CARD_API_URL KHOURY_CARD_AUTH_TOKEN`.
  - Document env vars in `supabase/functions/.example.env` and add `docs/operations/cbtf-proctoring.md`.
- **Playwright E2E suite (`tests/e2e/cbtf-proctoring.spec.ts`)**:
  - Split-screen (`640×900`) and full-screen verification.
  - RBAC enforcement (admin, `center_admin`, `proctor`, denied student/instructor).
  - Two-window focus test (`window.blur` → unfocused banner → click back → armed).
  - Card-tap happy path, anti-accidental-`Enter` & double-tap guard, ephemeral photo clearing, minimal vs. rich PrairieTest replies, Paper Exam alert, Wrong Room, Identity Mismatch, Manual Lookup with required reason, Undo Check-In, PrairieTest-unavailable fallback, and multi-context Realtime sync.
- **Full Verification Checklist**:
  - Migration version collision check (`supabase/migrations/AGENTS.md`)
  - `npm run check:function-grants` & `npm run check:delete-paths`
  - `npx tsc --noEmit`, `npm run lint`, `npm run lint:pii`, `npm run format`
  - `npm test` (including `privacyExhaustive.test.ts`, `routePolicy.test.ts`, `useHidCardScanner.test.ts`)
  - `npm run test:functions` (Deno)
  - Production-build Playwright E2E (`tests/e2e/cbtf-proctoring.spec.ts`)
