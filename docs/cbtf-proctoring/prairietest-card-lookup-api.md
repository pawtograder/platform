# PrairieTest Card-Lookup API

Status: **Implemented, ready for PrairieTest integration** · Companion docs: [`README.md`](./README.md), [`api-contracts.md`](./api-contracts.md), [`../operations/cbtf-proctoring.md`](../operations/cbtf-proctoring.md)

Part 1 is the specification we hand to the PrairieTest team. Part 2 records how Pawtograder implements and operates it.

PrairieTest's check-in screen reads a student's ID card and calls this API to learn who the card belongs to. Pawtograder answers with the student's institutional email (PrairieTest's `uid`), NUID (`uin`) and name, which it looks up in Khoury Admin's card directory. A token with photo access can also ask for the student's photo, so the check-in screen can show it. The API is in addition to Pawtograder's own proctor desk (`/proctor/<center>`); neither replaces the other.

---

## Part 1: Specification for PrairieTest

### Summary

|                |                                                                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Endpoint       | `POST https://api.<pawtograder host>/functions/v1/prairietest-card-lookup`                                                                   |
| Authentication | `Authorization: Bearer <token>`. One token per testing center, issued by that center's admin.                                                |
| Request        | `Content-Type: application/json`, body `{ "card_data": "<string as captured by the card reader>" }`, optionally with `"include_photo": true` |
| Success        | `200 OK`, body `{ "uid": "husky.j@northeastern.edu", "uin": "001234567", "name": "Janie Husky" }`, plus `"photo"` when asked for             |
| Errors         | JSON `{ "error": "<code>", "message": "<text for humans>" }` with the status codes below                                                     |
| Caching        | Every response carries `Cache-Control: no-store`. Do not cache answers.                                                                      |

Production host: `https://api.pawtograder.com`. Staging, for integration testing: `https://api.staging.pawtograder.net`. We send the token for each environment separately.

### Authentication

- Send the token as `Authorization: Bearer ptc_<40 lowercase hex characters>`. No other header is needed: no Supabase `apikey`, no cookie.
- A token belongs to one testing center. It can only look up cards; it reads and changes nothing else.
- A center admin can restrict a token to a list of source networks (CIDR). Tell us the addresses your servers call from if you want this.
- A token may ask for student photos only if it was created with photo access ("Allow photos in responses"). Ask for it when you request the token if your check-in screen will show photos.
- Tokens do not expire. We revoke a token by request, or when it may have leaked, and issue a new one. A revoked token gets `401` at once.
- Treat the token as a password: keep it in a secret store and never in client-side code. Anyone holding it can learn the identity behind a card.

### Request

```http
POST /functions/v1/prairietest-card-lookup HTTP/1.1
Host: api.pawtograder.com
Authorization: Bearer ptc_0123456789abcdef0123456789abcdef01234567
Content-Type: application/json

{ "card_data": ";001234567890?" }
```

- `card_data` (string, required, 1 to 256 characters): the characters the card reader produced, as captured. Send them unchanged. Pawtograder strips the reader's terminator (Enter or Tab), surrounding spaces, and any start/end sentinels the center has configured (for example `;` and `?`), then checks the length range configured for the center. Any other control character inside the data makes the request invalid.
- `include_photo` (boolean, optional, default `false`): `true` asks for the student's photo. Any other value than `true` or `false` is a `400`. With a token that lacks photo access, `true` is a `403 photo_not_permitted`, and no lookup is made.
- The body is at most 4 KB.

### Success response: `200 OK`

```json
{ "uid": "husky.j@northeastern.edu", "uin": "001234567", "name": "Janie Husky" }
```

| Field   | Type           | Meaning                                                                                                                       |
| ------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `uid`   | string         | The student's institutional email, lowercased. Always present on a `200`. Match it to PrairieTest's UID.                      |
| `uin`   | string or null | The 9-digit NUID with leading zeros. Null if the directory has no valid NUID for the student.                                 |
| `name`  | string or null | Display name: preferred first name (or first name), then last name.                                                           |
| `photo` | object or null | Only when the request sent `"include_photo": true`; otherwise the key is absent. `null` if the directory has no usable photo. |

`photo` is `{ "mime_type": "image/jpeg" | "image/png" | "image/webp", "base64": "<raw base64, no data: prefix>" }`. The decoded image is at most 512 KB. To display it, build `data:<mime_type>;base64,<base64>`.

```json
{
  "uid": "husky.j@northeastern.edu",
  "uin": "001234567",
  "name": "Janie Husky",
  "photo": { "mime_type": "image/png", "base64": "iVBORw0KGgoAAAANSUhEUgAA..." }
}
```

Photos are for display at check-in only, so the proctor can compare the student's face with the card holder. Do not store them, log them, or cache them, and drop them once the check-in is done. The response never contains the card data.

### Errors

| Status | `error`                | When                                                                                                                                         | What to do                                                               |
| ------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 400    | `bad_request`          | The body is not a JSON object, `card_data` is missing, not a string, longer than 256 characters, or does not match the center's card format. | Fix the request. A misread swipe also lands here; swipe again.           |
| 400    | `bad_request`          | `include_photo` is present but not `true` or `false`.                                                                                        | Send a boolean or omit the field.                                        |
| 401    | `unauthorized`         | Missing, malformed, unknown or revoked token, a call from outside the token's allowed networks, or a disabled testing center.                | Check the token. The response does not say which case applies.           |
| 403    | `photo_not_permitted`  | `include_photo` is `true` but the token was created without photo access. No lookup is made.                                                 | Omit `include_photo`, or ask the center admin for a photo-enabled token. |
| 404    | `card_not_found`       | No student is registered to this card.                                                                                                       | Check the student in by other means (photo ID).                          |
| 404    | `card_not_active`      | The card directory reports the card as lost, inactive or expired.                                                                            | Do not accept the card; check a photo ID.                                |
| 405    | `method_not_allowed`   | Any method other than `POST`.                                                                                                                | Use `POST`.                                                              |
| 429    | `rate_limited`         | More than 120 lookups with this token in the current minute (the limit is per token and can be raised).                                      | Wait for the `Retry-After` seconds (60).                                 |
| 503    | `upstream_unavailable` | Khoury Admin's card directory is down, slow (over 4 s), or not configured.                                                                   | Retry later; meanwhile check students in by photo ID.                    |
| 503    | `service_unavailable`  | Pawtograder could not check the token, the rate limit, or write its audit record.                                                            | Retry with backoff.                                                      |
| 500    | `internal_error`       | Anything else.                                                                                                                               | Retry once, then tell us.                                                |

Error bodies have the same shape, for example `{ "error": "card_not_found", "message": "No student is registered to this card." }`. Branch on `error`, not on `message`.

### Behavior PrairieTest can rely on

- Lookups are read-only and idempotent. Retrying a lookup is safe.
- The card directory call times out after 4 seconds and is retried once, so set your client timeout to at least 10 seconds.
- Every call made with a valid token is logged on our side with the time, the outcome, the calling address, a non-reversible fingerprint of the card, and whether a photo was returned. We never store the card data or the photo.

### Example with curl

```bash
curl -sS https://api.staging.pawtograder.net/functions/v1/prairietest-card-lookup \
  -H "Authorization: Bearer $PAWTOGRADER_CARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"card_data":";001234567890?"}'
```

Add `,"include_photo":true` to the body to get the photo (photo-enabled token only).

On staging the card directory may run in test mode. These fixture cards then answer: `CARD-ACTIVE-001` (Janie Husky, `husky.j@northeastern.edu`, `001234567`), `CARD-PAPER-002` (Sam Paper), `CARD-INACTIVE-007` (`card_not_active`), `CARD-KHOURYDOWN-010` (`upstream_unavailable`). Any other card is `card_not_found`.

---

## Part 2: Implementation and operations (internal)

### Components

| Piece                                                                                        | Role                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase/functions/prairietest-card-lookup/handler.ts`                                      | Request handling with injected dependencies; unit tested in `handler.test.ts`.                                                              |
| `supabase/functions/prairietest-card-lookup/index.ts`                                        | Wires the service-role client, the Khoury provider (`getKhouryCardProvider`), `cardFingerprint`, and Sentry. `verify_jwt = false`.          |
| `supabase/functions/_shared/cbtf/cardData.ts`                                                | `normalizeScannedSerial` (also used by the desk's `useHidCardScanner`) and `normalizeCardData`, so both paths reach Khoury with one serial. |
| `supabase/migrations/20261221030000_prairietest_card_lookup_api.sql`                         | Tables, RLS, and RPCs below.                                                                                                                |
| `supabase/migrations/20261221050000_prairietest_card_lookup_photos.sql`                      | Per-token `allow_photo`, `photo_returned` on the audit log, and the RPC changes for photos.                                                 |
| `components/proctor/ApiTokensManager.tsx`                                                    | "PrairieTest API tokens" card on `/proctor/<id>/settings`.                                                                                  |
| `tests/sql/prairietest-card-lookup-api.sql`, `tests/e2e/prairietest-card-lookup-api.spec.ts` | Database and end-to-end tests.                                                                                                              |

### Data model

- `testing_center_api_tokens`: `id` (uuid), `testing_center_id`, `label`, `token_hash` (hex SHA-256 of the token), `token_prefix` (first 12 characters, `ptc_` + 8 hex), `allowed_cidrs` (`cidr[]`, NULL for any address), `allow_photo` (may ask for photos; default false, set at creation), `created_by`, `created_at`, `last_used_at`, `revoked_at`, `revoked_by`. Center admins and platform admins read every column except `token_hash` through RLS (`user_testing_center_ids('center_admin')`). Clients cannot insert, update or delete rows directly.
- `testing_center_api_lookup_events`: one append-only row per call made with a known, unrevoked token: `token_id`, `testing_center_id`, `outcome` (`success` / `rejected` / `error`), `outcome_code`, `card_fingerprint`, `student_uid`, `student_sis_user_id`, `request_ip`, `photo_returned`, `created_at`. It uses the same `cbtf_audit_log_immutable()` triggers and `pawtograder.cbtf_retention_purge` purge switch as the desk's audit logs. Center admins and platform admins can read their center's rows.

### RPCs

| Function                                                                                        | Caller                       | Behavior                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_testing_center_api_token(p_testing_center_id, p_label, p_allowed_cidrs, p_allow_photo)` | center admin, platform admin | Generates `ptc_` + 40 hex (160 random bits), stores its hash, and returns `{ id, token, token_prefix }`. The plaintext is returned only here. At most 20 unrevoked tokens per center. `p_allow_photo` defaults to false.                 |
| `revoke_testing_center_api_token(p_token_id)`                                                   | center admin, platform admin | Sets `revoked_at` / `revoked_by`. True if this call revoked the token, false if it already was. Unknown ids and other centers' tokens raise the same 42501.                                                                              |
| `authenticate_testing_center_api_token(p_token_hash, p_request_ip)`                             | service role only            | The unrevoked token with this hash, whether `p_request_ip` is inside `allowed_cidrs`, whether the center is enabled, its `hid_config`, and the token's `allow_photo`. Bumps `last_used_at` (at most once a minute) for an accepted call. |

### Request processing

1. Method, then the token's shape (`ptc_` + 40 hex). A malformed token gets 401 without a database call.
2. `authenticate_testing_center_api_token` with the SHA-256 of the token and the caller address. Unknown or revoked: 401, not audited (there is no token to attach the row to; Sentry gets a warning). Outside `allowed_cidrs` or disabled center: 401, audited as `ip_not_allowed` / `center_disabled`.
3. Per-token rate limit through `consume_proctor_rate_limit` with the token id as the actor and endpoint `prairietest_card_lookup`. Over the limit: 429, audited.
4. Body (4 KB cap), `card_data` and `include_photo` validation: 400, audited as `bad_request`. Then `include_photo: true` with a token without `allow_photo`: 403, audited as `photo_not_permitted`, before the card data is used.
5. `normalizeCardData` with the center's `hid_config`: 400, audited as `invalid_card_data`.
6. Khoury Admin `card-lookup` through the same provider the desk uses (`KHOURY_CARD_PROVIDER`, fake on a local E2E stack). A miss is 404 (`card_not_found`, `invalid_serial`); a lost, inactive or expired card is 404 `card_not_active`; an outage is 503 (`upstream_*` outcome codes).
7. Success is audited as `found` with the student's email and NUID, and `photo_returned` set when the response carries a photo. The response is sent only after that row is written; a failed audit insert is 503.

The caller address is the first `X-Forwarded-For` entry, the same source the database's audit trigger uses. The ingress in front of Kong sets that header from the TCP peer, so `allowed_cidrs` is only as trustworthy as that ingress configuration. Treat it as defense in depth; the token is the credential.

### Privacy

- Card data is used for the Khoury call and the fingerprint, then dropped. It never reaches a log line, Sentry, or the database. Sentry events carry the event kind, the token id and the testing center id only.
- The photo Khoury returns is discarded unless the caller asked for it with a photo-enabled token. Photo bytes never reach a log line, Sentry, or the database; the audit row records only `photo_returned`. Responses carry `Cache-Control: no-store`.
- `student_uid`, `student_sis_user_id`, `card_fingerprint` and `request_ip` are classified as `handle` in `lib/bugReport/privacy.ts`; the token label is `free_text`.

### Operations

- Issuing a token: a center admin opens `/proctor/<id>/settings` → **PrairieTest API tokens**, enters a label and optionally the networks PrairieTest calls from, ticks **Allow photos in responses** only if PrairieTest will show photos at check-in, and clicks **Create token**. Photo access cannot be changed later; to change it, create a new token and revoke the old one. The token is shown once; copy it and send it to PrairieTest over a secure channel (not plain email). To rotate, create a new token, have PrairieTest switch, then revoke the old one.
- Rate limit: `PRAIRIETEST_CARD_LOOKUP_RATE_LIMIT_PER_MIN` (`misc` bundle, default 120 per token per minute).
- The function needs the same Khoury settings as the desk (`KHOURY_CARD_PROVIDER` and the `sis` bundle) and `EDGE_FUNCTION_SECRET` for fingerprints. See [`../operations/cbtf-proctoring.md`](../operations/cbtf-proctoring.md).
- Integration testing before Khoury's card API exists: on staging, `KHOURY_CARD_PROVIDER=static` with `KHOURY_CARD_ALLOW_STATIC=true` answers from the test cards in `KHOURY_CARD_STATIC_CARDS` (`_shared/cbtf/staticKhouryCardProvider.ts`). An entry with `"photo": "placeholder"` returns the Pawtograder logo as its photo (`_shared/cbtf/testPhoto.ts`), so `include_photo` can be tested without a real photo. It is refused in production unless `KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION=true` is also set. Setup and a curl check are in [Testing with PrairieTest on staging](../operations/cbtf-proctoring.md#testing-with-prairietest-on-staging).
- Audit: `testing_center_api_lookup_events`, readable by the center's admins. Not yet shown on `/proctor/<id>/audit`.
