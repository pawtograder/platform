# External API Contracts: Khoury Admin Card Lookup & PrairieTest Check-In

Status: **Ready for external team implementation** · Companion docs: [`README.md`](./README.md), [`prd.md`](./prd.md), [`adr-architecture.md`](./adr-architecture.md)

This document specifies the two external HTTP APIs to be built for Pawtograder's CBTF Check-In Desk. Each section is standalone so it can be handed directly to its respective team.

---

## Part 1: Khoury Admin (SIS) Card Lookup API

**Owner**: Khoury Admin / SIS Engineering Team  
**Existing Pawtograder integration**: `supabase/functions/course-import-sis/index.ts` already calls `${SIS_API_URL}` using:

```http
Authorization: Token <SIS_AUTH_TOKEN>
```

for `GET /?semester=...&course=...` and `GET /roster/?semester=...&crn=...`.

### Transport & Security Requirements

1. **Use `POST` with JSON body (NOT `GET` query strings)** for card serial lookups so raw ID card serial numbers never leak into HTTP access logs, proxy logs, or traces.
2. **Authentication**: `Authorization: Token <SIS_AUTH_TOKEN>` (Pawtograder also supports an optional separate `KHOURY_CARD_AUTH_TOKEN` if Khoury Admin prefers a dedicated least-privilege token).
3. **No caching**: Responses containing student photos MUST include `Cache-Control: no-store, private`.
4. **Latency target**: p95 ≤ 400 ms (runs synchronously while a student stands at the check-in line).

---

### Endpoint 1.1 — Lookup Student by ID Card Serial

```http
POST ${SIS_API_URL}/card-lookup/
Authorization: Token <SIS_AUTH_TOKEN>
Content-Type: application/json
```

#### Request body

```json
{
  "card_serial": "0014829301",
  "reader_format": "raw"
}
```

| Field           | Type     | Required | Description                                                                                          |
| --------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `card_serial`   | `string` | Yes      | Normalized serial number emitted by the USB HID reader (trimmed; configured prefix/suffix stripped). |
| `reader_format` | `string` | No       | Optional hint if multiple card encodings exist (e.g., `"raw"`, `"mifare_hex"`, `"prox_dec"`).        |

#### Success response — `200 OK`

```json
{
  "nuid": "001234567",
  "email": "husky.j@northeastern.edu",
  "first_name": "Jane",
  "last_name": "Husky",
  "preferred_name": "Janie",
  "card_status": "active",
  "photo": {
    "content_type": "image/jpeg",
    "base64": "/9j/4AAQSkZJRgABAQAAAQ...",
    "updated_at": "2025-08-20T12:00:00Z"
  }
}
```

| Field                | Type                                            | Nullable | Description                                                                                                                                                                                                                          |
| -------------------- | ----------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nuid`               | `string`                                        | No       | Canonical 9-digit Northeastern NUID (leading zeros preserved as string).                                                                                                                                                             |
| `email`              | `string`                                        | No       | Institutional email (`@northeastern.edu`) used as PrairieTest `user_uid` fallback and mismatch cross-check.                                                                                                                          |
| `first_name`         | `string`                                        | No       | Official first name.                                                                                                                                                                                                                 |
| `last_name`          | `string`                                        | No       | Official last name.                                                                                                                                                                                                                  |
| `preferred_name`     | `string`                                        | Yes      | Preferred display name if set in SIS.                                                                                                                                                                                                |
| `card_status`        | `"active" \| "inactive" \| "lost" \| "expired"` | No       | Validity of the tapped physical card. Pawtograder warns the proctor if not `"active"`.                                                                                                                                               |
| `photo`              | `object`                                        | Yes      | Official ID photo (`null` if student has no photo on file). Recommended max 400×500 px JPEG/WebP (≤ 200 KB).                                                                                                                         |
| `photo.content_type` | `"image/jpeg" \| "image/png" \| "image/webp"`   | No       | Validated by Pawtograder before rendering.                                                                                                                                                                                           |
| `photo.base64`       | `string`                                        | No       | Raw base64-encoded image bytes (no `data:...` prefix). _(If Khoury Admin prefers a separate binary endpoint `GET /student-photo/?nuid=...`, Pawtograder's adapter can support it, though inline base64 saves 1 round-trip per tap.)_ |

#### Error responses

| HTTP Status   | `error_code`     | Meaning                                     | Pawtograder UX                                                 |
| ------------- | ---------------- | ------------------------------------------- | -------------------------------------------------------------- |
| `400`         | `invalid_serial` | Malformed card serial                       | "Unreadable card scan — re-tap or use Manual Lookup."          |
| `401` / `403` | `unauthorized`   | Invalid/expired token                       | Alert proctor + Sentry error (serial never logged).            |
| `404`         | `card_not_found` | Serial maps to no student                   | "Card not recognized — use Manual Lookup by NUID."             |
| `429`         | `rate_limited`   | Rate limit exceeded (`Retry-After` honored) | Transient retry message.                                       |
| `5xx`         | `upstream_error` | Khoury Admin unavailable                    | Degraded alert; allow manual check-in using physical photo ID. |

---

### Endpoint 1.2 — Manual Fallback Lookup by NUID or Email

Used when a student forgot or damaged their card so the proctor still verifies their official photo before checking them in.

```http
POST ${SIS_API_URL}/student-lookup/
Authorization: Token <SIS_AUTH_TOKEN>
Content-Type: application/json
```

Request body: `{ "nuid": "001234567" }` OR `{ "email": "husky.j@northeastern.edu" }`.  
Response (`200 OK`): Same schema as Endpoint 1.1 (`card_status` may be omitted or `null`).

---

## Part 2: PrairieTest Check-In API

> **Alternative design, not the one in use.** This part specifies the design in which Pawtograder calls PrairieTest. PrairieTest has instead opted to call Pawtograder: its own check-in screen reads the card and calls our card-lookup API, specified in [`prairietest-card-lookup-api.md`](./prairietest-card-lookup-api.md). The proctor desk code that calls these endpoints remains in place behind `PRAIRIETEST_PROVIDER`.

**Owner**: PrairieTest / PrairieLearn Engineering Team  
**Operational context**: Proctors keep **PrairieTest open in Window 1** for full session rosters and session controls (Start/Block session, End/Re-open, extend time, password, paper-exam PDFs, cheating reports). **Pawtograder runs in Window 2** strictly for ID-card photo verification and check-in, so this API stays minimal (**3 endpoints total; zero polling**).

### Authentication & Conventions

- **Header**: `Private-Token: <PRAIRIETEST_API_TOKEN>` (matching PrairieLearn's `/pl/api/v1/` convention) or `Authorization: Bearer <token>`.
- **Scope**: Service token scoped to a specific Testing Center (`center_id`), authorized strictly for check-in operations at that center.
- **Actor Attribution**: Mutating requests send `actor_uid` and `actor_name` (the authenticated Pawtograder proctor) so PrairieTest's activity log records who checked the student in.
- **Timestamps**: ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SSZ`).
- **Defensive optional fields**: Pawtograder requires only the minimal core fields marked **Required** below. Every **Optional** field (assigned `seat`, `is_paper_exam`, `accommodations`, `time_extension_perc`, `proctor_instructions`, `warnings`) is displayed prominently when returned and omitted gracefully if null/absent.

---

### Endpoint 2.1 — Lookup Student Reservations at Center

Called on card tap (or manual NUID/email lookup) to confirm whether the student is scheduled for an exam about to begin in this facility.

```http
GET /pt/api/v1/centers/{center_id}/reservations/lookup?uin=001234567&uid=husky.j@northeastern.edu&from=2026-12-17T00:00:00Z&to=2026-12-18T00:00:00Z
Private-Token: <PRAIRIETEST_API_TOKEN>
```

| Query Param   | Required                                  | Description                                                                                           |
| ------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `uin`         | At least one of `uin`/`uid`               | Student's SAML UIN (9-digit NUID). Primary match key.                                                 |
| `uid`         | At least one of `uin`/`uid`               | Student's UID (`user@northeastern.edu`). Fallback match key if `uin` is absent in PrairieTest.        |
| `from` / `to` | No (defaults to today in center timezone) | ISO 8601 UTC date window so Pawtograder can tell "scheduled later today" apart from "no reservation". |

#### Response — `200 OK`

```json
{
  "reservations": [
    {
      "id": "res_991823",
      "session_id": "sess_50219",
      "location_id": "loc_wvh_102",
      "location_name": "WVH 102",
      "session_start": "2026-12-17T15:00:00Z",
      "session_end": "2026-12-17T15:50:00Z",
      "session_status": "scheduled",
      "user_uid": "husky.j@northeastern.edu",
      "user_uin": "001234567",
      "user_name": "Jane Husky",
      "course_short_name": "CS 2510",
      "exam_uuid": "f76d939a-08a9-455b-b12d-72e48577e112",
      "exam_name": "Midterm 2",
      "status": "upcoming",
      "is_paper_exam": false,
      "checked_in_at": null,
      "allowed_duration_minutes": 75,
      "time_extension_perc": 50,
      "seat": null,
      "seat_group_name": "Quiet",
      "accommodations": [{ "abbreviation": "RD", "name": "Reduced distraction" }],
      "proctor_instructions": "Basic four-function calculator allowed; 2 sheets scratch paper.",
      "can_check_in": true,
      "can_undo_check_in": false,
      "prairietest_session_url": "https://us.prairietest.com/pt/center/12/session/50219"
    }
  ]
}
```

| Field                                                                                                                                                                                                    | Required?                   | Notes                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------- |
| `id`                                                                                                                                                                                                     | **Required**                | PrairieTest reservation ID passed to Endpoint 2.2.                                |
| `session_start`, `session_end`                                                                                                                                                                           | **Required**                | ISO 8601 UTC slot bounds used to check imminent/active eligibility.               |
| `status`                                                                                                                                                                                                 | **Required**                | `"upcoming"` \| `"checked_in"` \| `"in_progress"` \| `"completed"` \| `"missed"`. |
| `user_uid`, `user_uin`                                                                                                                                                                                   | **Required** (at least one) | Used by Pawtograder's identity-mismatch guard.                                    |
| `course_short_name`, `exam_name`                                                                                                                                                                         | **Recommended**             | Displayed on the verification card so the proctor confirms the right exam.        |
| `location_id`, `location_name`                                                                                                                                                                           | **Optional**                | Enables wrong-room warnings (`Scheduled for WVH 108`).                            |
| `is_paper_exam`                                                                                                                                                                                          | **Optional**                | When `true`, displays a prominent **"PAPER EXAM NEEDED"** alert.                  |
| `seat`, `seat_group_name`, `accommodations`, `time_extension_perc`, `proctor_instructions`, `allowed_duration_minutes`, `session_status`, `can_check_in`, `can_undo_check_in`, `prairietest_session_url` | **Optional**                | Displayed whenever returned; safely omitted if null/absent.                       |

---

### Endpoint 2.2 — Check In Student (Primary Check-In Hook)

Called when the proctor confirms the student's identity against the photo and clicks **Confirm Identity & Check In**.

```http
POST /pt/api/v1/centers/{center_id}/reservations/{reservation_id}/check-in
Private-Token: <PRAIRIETEST_API_TOKEN>
Idempotency-Key: <center_id>:<reservation_id>:<uuid>
Content-Type: application/json
```

#### Request body

```json
{
  "actor_uid": "proctor.a@northeastern.edu",
  "actor_name": "Alex Proctor",
  "verification_method": "card_tap"
}
```

#### Success response — `200 OK`

Minimal valid response (everything beyond `reservation.id` and `reservation.status` is optional and displayed whenever present):

```json
{
  "reservation": {
    "id": "res_991823",
    "session_id": "sess_50219",
    "status": "checked_in",
    "checked_in_at": "2026-12-17T14:52:10Z",
    "seat": "B-14",
    "is_paper_exam": false,
    "can_undo_check_in": true
  },
  "already_checked_in": false,
  "warnings": []
}
```

> **Idempotency guarantee**: Re-sending with the same `Idempotency-Key` (e.g., after a network timeout) returns `200 OK` with the existing check-in and same assigned `seat` without double-assigning seats. If another proctor already checked the student in under a different key, return `409 Conflict` with `error_code: "already_checked_in"` (and the current `reservation` object if available).

#### Error responses

| HTTP Status   | `error_code`                 | Meaning                                                                   |
| ------------- | ---------------------------- | ------------------------------------------------------------------------- |
| `404`         | `reservation_not_found`      | Reservation missing or deleted.                                           |
| `409`         | `already_checked_in`         | Already checked in (include current `reservation` / `seat` if available). |
| `409`         | `exam_already_started`       | Student already started or completed exam.                                |
| `409`         | `session_ended`              | Session has ended.                                                        |
| `409`         | `paper_exam_session_started` | Paper exam check-in rejected after session start.                         |
| `409`         | `no_active_seats_available`  | No free active seat in the student's required seat group.                 |
| `401` / `403` | `unauthorized` / `forbidden` | Invalid token or token not scoped to `center_id`.                         |

---

### Endpoint 2.3 — Undo Check-In (Pre-Start Only)

```http
POST /pt/api/v1/centers/{center_id}/reservations/{reservation_id}/undo-check-in
Private-Token: <PRAIRIETEST_API_TOKEN>
Idempotency-Key: <center_id>:<reservation_id>:undo:<uuid>
Content-Type: application/json
```

```json
{
  "actor_uid": "proctor.a@northeastern.edu",
  "reason": "Checked in wrong student"
}
```

- **Success (`200 OK`)**: `{ "reservation": { "id": "res_991823", "status": "upcoming", "seat": null, "checked_in_at": null } }`.
- **Conflict (`409 Conflict`, `error_code: "exam_already_started"`)**: Rejected once the student has started their exam.
- _(If PrairieTest does not implement Endpoint 2.3 initially, Pawtograder omits the Undo button and proctors undo check-in in Window 1.)_

---

## Implementation Checklist / Details to Confirm Before Go-Live

### Khoury Admin / SIS Team

1. Confirm exact `card_serial` format indexed by Campus Card DB (decimal vs. hex, byte order, leading zeros) vs. what the physical USB HID reader outputs.
2. Confirm inline `photo.base64` (preferred, 1 round-trip) vs. binary `GET /student-photo/?nuid=...`.
3. Confirm whether to reuse `SIS_AUTH_TOKEN` or issue a dedicated `KHOURY_CARD_AUTH_TOKEN`, and confirm rate limits for peak exam turnovers (~60–120 taps / 10 min).

### PrairieTest Team

1. Confirm token header format (`Private-Token` vs. `Authorization: Bearer`) and center-scoping rules.
2. Confirm which optional fields in Endpoints 2.1 and 2.2 (`seat`, `is_paper_exam`, `accommodations`, `time_extension_perc`, `proctor_instructions`) will be returned on day one, and whether Endpoint 2.3 (`undo-check-in`) is included.
3. Confirm whether Window 1 (PrairieTest's open session page) updates automatically when Endpoint 2.2 checks a student in, or requires a manual refresh.
4. Confirm whether `user_uin` is populated via SAML for all Northeastern students in PrairieTest (or if LTI-only students rely on `user_uid`).
