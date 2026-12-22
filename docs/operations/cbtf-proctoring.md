# CBTF check-in desk: operations runbook

The design is in [`docs/cbtf-proctoring/`](../cbtf-proctoring/README.md). This page covers deployment secrets, setting up a desk, checking the card reader, and what to do during an outage.

## Edge-function secrets (OpenBao)

Two bundles carry the desk's credentials. `scripts/setup-openbao-edge-functions.sh` writes each one to its own KV path, and the edge-functions ExternalSecret copies them into the `pawtograder-edge-functions` Secret.

| Bundle        | Path                                 | Keys                                                                                                                                                                                                       |
| ------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sis`         | `apps/pawtograder/sis-<env>`         | `SIS_API_URL`, `SIS_AUTH_TOKEN`, `KHOURY_CARD_PROVIDER`, `KHOURY_CARD_API_URL`, `KHOURY_CARD_AUTH_TOKEN`, `KHOURY_CARD_ALLOW_STATIC`, `KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION`, `KHOURY_CARD_STATIC_CARDS` |
| `prairietest` | `apps/pawtograder/prairietest-<env>` | `PRAIRIETEST_PROVIDER`, `PRAIRIETEST_API_BASE_URL`, `PRAIRIETEST_API_TOKEN`, `PRAIRIETEST_ALLOWED_HOSTS`                                                                                                   |

- `KHOURY_CARD_PROVIDER` and `PRAIRIETEST_PROVIDER` take `http` or `fake`; `KHOURY_CARD_PROVIDER` also takes `static` (see [Testing with PrairieTest on staging](#testing-with-prairietest-on-staging)). An explicit value is used as given, and any other value is an error. Both fail closed: if either is unset, every `proctor-lookup-student` / `proctor-check-in` call returns 503 "The check-in desk is not configured on this server".
- The one exception is a local or CI E2E stack. A provider variable that is unset becomes `fake` only when all of these hold: `E2E_ENABLE=true`, `END_TO_END_SECRET` is set, `SUPABASE_URL` is a local stack's (`http://127.0.0.1`, `http://localhost`, or the Supabase CLI's `http://kong:8000`), and `SUPABASE_PUBLIC_URL` is unset. CI needs this because `deploy.yml` runs under `pull_request_target`, which uses the default branch's copy of the workflow: a PR that adds `KHOURY_CARD_PROVIDER=fake` / `PRAIRIETEST_PROVIDER=fake` to the `e2e-local` env does not get them until it merges. Staging and preview deployments also set `E2E_ENABLE=true`, but they reach Supabase at `http://pawtograder-kong:8000` and set `SUPABASE_PUBLIC_URL`, so an unset provider there still fails closed.
- `EDGE_FUNCTION_SECRET` must be set. It keys the card fingerprint, and it signs the 5-minute `verification_token` that `proctor-lookup-student` issues and `proctor-check-in` requires unless `CBTF_TOKEN_HMAC_SECRET` (`misc` bundle) is set, in which case that signs it instead. Without either, both functions return 503.
- Each proctor is limited per minute: 60 card-tap lookups, 20 manual lookups, and 20 staff lookups. Override with `CBTF_RATE_LIMIT_CARD_PER_MIN`, `CBTF_RATE_LIMIT_MANUAL_PER_MIN` and `CBTF_RATE_LIMIT_STAFF_LOOKUP_PER_MIN` (`misc` bundle). Over the limit the function answers 429 with `Retry-After: 60`, and the refusal is audited.
- Base URLs (`SIS_API_URL`, `KHOURY_CARD_API_URL`, `PRAIRIETEST_API_BASE_URL`, each center's `prairietest_base_url`) must be `https:` with no `user:password@`, query or fragment. Plain `http://localhost` or `http://127.0.0.1` is accepted only with `E2E_ENABLE=true`. A redirect from either upstream is treated as an error, never followed. A PrairieTest base URL must also name `us.prairietest.com`, `ca.prairietest.com`, or a host in `PRAIRIETEST_ALLOWED_HOSTS` (comma-separated); anything else fails before the token or a student identifier is sent. Loopback hosts pass only with `E2E_ENABLE=true`.
- With `KHOURY_CARD_PROVIDER=http`, the card lookup uses `SIS_API_URL` and `SIS_AUTH_TOKEN`. Set `KHOURY_CARD_API_URL` and `KHOURY_CARD_AUTH_TOKEN` only if the card endpoints live elsewhere or need a different token.
- `PRAIRIETEST_API_BASE_URL` overrides every center's `prairietest_base_url`. Leave it unset in production.
- A center whose `prairietest_token_key` is `FOO` reads `PRAIRIETEST_API_TOKEN_FOO` and does **not** fall back to the default token. That key is not in the `prairietest` bundle list, so add it to `BUNDLE_KEYS` in the script before provisioning it.
- `fake` serves deterministic fixtures. Use it for local dev, CI and staging without real credentials, never in production.

```bash
scripts/setup-openbao-edge-functions.sh --env production --bundle prairietest --from-file .secrets/prairietest-production.env
scripts/setup-openbao-edge-functions.sh --env production --bundle sis --from-file .secrets/sis-production.env
```

For local Supabase, put the same keys in `supabase/functions/.env` (see `supabase/functions/.example.env`).

## PrairieTest card-lookup API

PrairieTest's own check-in screen can call `prairietest-card-lookup` to turn a card swipe into a student's email, NUID and name. The spec, including what to send PrairieTest, is [`docs/cbtf-proctoring/prairietest-card-lookup-api.md`](../cbtf-proctoring/prairietest-card-lookup-api.md).

- The function uses the same Khoury Admin settings as the desk (`KHOURY_CARD_PROVIDER` and the `sis` bundle) and `EDGE_FUNCTION_SECRET` for card fingerprints. It does not use the `prairietest` bundle.
- Each token is limited to 120 lookups per minute. Override with `PRAIRIETEST_CARD_LOOKUP_RATE_LIMIT_PER_MIN` (`misc` bundle).
- A center admin issues and revokes tokens at `/proctor/<id>/settings` under **PrairieTest API tokens**. A token is shown once, when it is created. Send it to PrairieTest over a secure channel, and restrict it to PrairieTest's source networks if they give you a list. To rotate a token, create the new one, wait for PrairieTest to switch, then revoke the old one.
- A token returns student photos (`"include_photo": true`) only if **Allow photos in responses** was ticked when it was created; otherwise that request is a 403 `photo_not_permitted`. Leave it off unless PrairieTest will show photos at check-in. It cannot be changed on an existing token.
- Every call made with a valid token is logged in `testing_center_api_lookup_events` (outcome, card fingerprint, student, caller address, whether a photo was returned; never the photo). The desk's audit page does not show these rows yet; query the table, or read it as a center admin through the API.
- `allowed_cidrs` is checked against the first `X-Forwarded-For` entry. It holds only if the ingress in front of Kong overwrites that header with the TCP peer address, so treat the network restriction as a second check behind the token.

## Testing with PrairieTest on staging

Until Khoury's card API exists, staging can answer card lookups from a fixed list of test cards. Both `prairietest-card-lookup` and the desk's `proctor-lookup-student` then use that list, and the `fake` fixture cards stop answering.

1. In the staging `sis` bundle, set:

   - `KHOURY_CARD_PROVIDER=static`
   - `KHOURY_CARD_ALLOW_STATIC=true`, a second opt-in so a stray `static` alone fails closed.
   - `KHOURY_CARD_STATIC_CARDS`, a JSON object from card serial to student, at most 100 entries. Only `email` is required; `nuid`, `first_name`, `last_name`, `preferred_name` and `card_status` (`active`, `lost`, `inactive`, `expired`) are optional. A missing name is reported as "Test Student" and a missing `card_status` as `active`. A card has no photo unless its entry sets `"photo": "placeholder"`, which returns the Pawtograder logo (`_shared/cbtf/testPhoto.ts`) as a stand-in; no other `photo` value is accepted, so the list never carries a real photo.

   ```json
   {
     "1234567890": {
       "email": "test.student@northeastern.edu",
       "nuid": "001234567",
       "first_name": "Test",
       "last_name": "Student",
       "photo": "placeholder"
     },
     "1234567891": { "email": "lost.card@northeastern.edu", "card_status": "lost" }
   }
   ```

   Keep the JSON in its own file and point `KHOURY_CARD_STATIC_CARDS_FILE` at it from the env file. `kv put` replaces the whole bundle, so the env file must also carry the bundle's other keys:

   ```bash
   scripts/setup-openbao-edge-functions.sh --env staging --bundle sis --from-file .secrets/sis-staging.env
   ```

   ESO copies the change within its refresh interval (1 hour by default); see [`secrets-rotation.md`](./secrets-rotation.md) to force a sync and restart the edge functions.

2. The key is the serial after the center's card-reader normalization (**Settings → USB card reader**: prefix, suffix, surrounding whitespace and the reader's terminator removed). For a reader that sends `;1234567890?` with `;` and `?` configured, the key is `1234567890`.
3. Create the center (below) and give it the PrairieTest center ID PrairieTest uses for the test.
4. A center admin creates a token at `/proctor/<id>/settings` → **PrairieTest API tokens** and sends it to PrairieTest over a secure channel. To test photos, tick **Allow photos in responses** when creating it; a token's photo access cannot be changed later.
5. Check it:

   ```bash
   curl -sS https://api.staging.pawtograder.net/functions/v1/prairietest-card-lookup \
     -H "Authorization: Bearer $PAWTOGRADER_CARD_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"card_data":"1234567890"}'
   # {"uid":"test.student@northeastern.edu","uin":"001234567","name":"Test Student"}
   ```

   With a photo-enabled token, ask for the placeholder photo:

   ```bash
   curl -sS https://api.staging.pawtograder.net/functions/v1/prairietest-card-lookup \
     -H "Authorization: Bearer $PAWTOGRADER_CARD_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"card_data":"1234567890","include_photo":true}' | jq '.photo.mime_type, (.photo.base64 | length)'
   # "image/png"
   # 25440
   ```

   A token without photo access gets `403 photo_not_permitted` for the same request, and a card without `"photo": "placeholder"` answers `"photo": null`.

Safeguards: `static` is accepted only for `KHOURY_CARD_PROVIDER` (`PRAIRIETEST_PROVIDER=static` is an error), only with `KHOURY_CARD_ALLOW_STATIC=true`, and never when the edge runtime's `ENVIRONMENT` or `DEPLOY_KIND` is `production` (the chart sets both from `global.environment`) unless `KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION=true` is also set. That third opt-in exists for integration testing on production before Khoury's card API is live; while it is on, the check-in desk also resolves only the listed cards, and every isolate logs a warning when it first builds the provider. An invalid list fails closed with a 503, and its error names the entry's position, never a serial or an email. The list can hold real people's cards, so treat it as a secret and remove it once the real card API is live: switch to `http` (on production, `http` only, never `fake`) and unset `KHOURY_CARD_ALLOW_STATIC` and `KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION`.

## Creating a center

1. A platform admin opens **Admin → Testing Centers** (`/admin/testing-centers`) and creates the center: name, slug, time zone, PrairieTest center ID, and rooms (each room's ID is PrairieTest's `location_id`).
2. Under **Staff**, add at least one center admin by exact email or NUID. The person must have signed in to Pawtograder once.
3. Center admins add proctors and tune desk settings at `/proctor/<id>/settings`. They cannot change the PrairieTest binding or enable/disable the center.

Staff reach the desk from the **CBTF Proctoring** card on `/course`, or at `/proctor`.

## Desk workstation setup (two windows)

- **Window 1:** PrairieTest (session roster and controls).
- **Window 2:** Pawtograder at `/proctor/<id>`. The layout is built for a half-screen window of 480–720 px. It switches to two columns at 960 px and wider.
- Plug the USB card reader in as a keyboard (HID keyboard-wedge mode).
- The banner at the top of Window 2 shows the reader state:
  - **Green, CARD READER ARMED:** a tap will be captured.
  - **Blue, Scanner paused while typing:** focus is in a note or search field. Press Esc.
  - **Amber with a red frame, WINDOW UNFOCUSED:** the last click was in another window, so a tap would type into it. Click anywhere in Window 2 first.
- Use the room selector if the desk serves one room. Reservations for other rooms then show a wrong-room warning. Changing the room clears the open card; tap again for the new room.

The bug-report recorder is off on `/proctor/*`. Do not add these routes to `ROUTE_POLICY`. PostHog session recording and autocapture are off there too (`instrumentation-client.ts`, `ProctorPostHogGuard`, and a `ph-no-capture` wrapper in `app/proctor/layout.tsx`).

## Checking the card reader

1. Open the desk, click in Window 2, and confirm the banner is green.
2. Tap a test card. The verification card should appear. If nothing happens:
   - Open **Manual Lookup**, click in the **Card number** field, and tap again. If no characters appear, the reader is not in keyboard mode, or it is attached to another machine.
   - If characters appear but the tap is not recognized, compare them with **Settings → USB card reader**. Check the length range, the terminator (Enter or Tab), and any prefix/suffix the reader adds (for example `;` … `?`). A reader slower than the default 50 ms between keys needs a larger **Max inter-key gap**.
3. Tap the same card twice quickly. The second tap is ignored (debounce, default 3 s), and the reader's trailing Enter never confirms a check-in.

## Outages

| Symptom                                                                                                       | What proctors do                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Amber "PrairieTest unreachable" on lookup, or a red "check the student in directly in Window 1" after Confirm | Verify the photo in Window 2, then check the student in from PrairieTest (Window 1). Retrying Confirm reuses the same idempotency key, so PrairieTest cannot assign a second seat. |
| "Khoury Admin unreachable" or "Card not recognized"                                                           | Use **Manual Lookup** by NUID or email, inspect a physical photo ID, pick the verification reason, and tick the physical-ID box.                                                   |
| "The check-in desk is not configured on this server"                                                          | A provider variable or `EDGE_FUNCTION_SECRET` is missing. Check the `sis` and `prairietest` bundles and restart the edge functions.                                                |
| "The verification has expired" or "The room changed since the lookup" after Confirm                           | Tap the card again (or re-run Manual Lookup) for the selected room. A lookup is valid for 5 minutes, for the proctor who ran it and the room selected at the time.                 |
| Recent Check-Ins not updating on sibling desks ("Sync offline" badge)                                         | Check-ins still work. Use the refresh button on the list. Realtime reconnects on its own.                                                                                          |

Photos and raw card serials are never stored. To find out what happened at the desk, use the audit log at `/proctor/<id>/audit`, which lists every check-in, undo and rejected attempt with its outcome code.
