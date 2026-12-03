# Course Gemini API Key Operations

This troubleshooting guide covers what to check after deploying or promoting course Gemini API keys (#1126), and how
to investigate and fix a failed save or remove. The feature, its storage and its accepted limitations are described in
[Course Gemini API key](../course-gemini-api-key.md).

"Configured" here means stored. Nothing on this page checks a key with Google, and storing a key does not turn on
AI grading. Nothing reads the stored keys yet.

## After a deploy or promotion

1. **Flag state.** Confirm the proposed production flag state with the maintainer (see
   [Production flag state](#production-flag-state)).
2. **Deployment columns.** An operator with database access runs the [global query](#global-query): expect
   `migration_applied`, `rpc_grants_ok` and `owner_vault_privileges_ok` all `t`, and drift counts 0. At
   production promotion, expect `courses_setup_enabled` = 0 if the proposed flag state is approved.
3. **Smoke test.** Someone with an instructor account runs the [smoke test](#smoke-test) in a test course, on
   production right after promotion and on staging after any deploy that touches the feature.
4. **Dashboard.** Someone with Grafana access opens the [dashboard](#dashboard) for the smoke-test window and expects
   **Recorded failures** to show 0. **No telemetry** means no Postgres logs were observed, so the check is inconclusive.
   Neither result replaces the smoke test.

### Production flag state

| Flag                   | Proposed production state at promotion | Who changes it                                                                              |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| `gemini-api-key-setup` | Off for every class                    | An instructor of the course, under Course Settings → Feature flags ("Gemini API key setup") |

The proposed state is off for every class, pending maintainer approval. Nothing consumes course keys yet. The smoke
test temporarily enables setup in one test course. For flag behavior and rollback, see
[Key lifecycle](../course-gemini-api-key.md#key-lifecycle) and [Remediation](#remediation).

## Smoke test

It needs a browser and an instructor account in a test course that has no real key and that students don't depend
on. It needs no database or cluster access.

Use made-up values such as `smoke-test-not-a-real-key-1` and `smoke-test-not-a-real-key-2`. Never use a real
Gemini key, and don't paste the value into tickets or screenshots. Note the time (UTC) when you start.

1. Open the test course, then **Course Settings → Gemini API Key**. Expect Setup **Disabled** and Key **Not
   configured**. If it says "Configuration status is unavailable", stop: the page could not load the status.
2. Open **Course Settings → Feature flags**, turn on "Gemini API key setup", and go back to the Gemini API Key page.
   Expect **Enabled** and **Not configured**.
3. Enter the first made-up key and click **Save key**. Expect "Key saved. It has not been checked with Google…"
   and **Configured (not validated)**.
4. Enter the second made-up key and click **Replace key**. Expect "Key replaced…".
5. Turn the flag off and return to the page. Expect **Disabled**, still **Configured (not validated)**, and the key
   field and **Replace key** disabled. Turning setup off keeps the key.
6. Click **Remove key**, then confirm. Expect "Key removed from Pawtograder…" and **Not configured**.

If a step does not produce the expected result, record the step, message and time. If a synthetic key may have been
stored, refresh the status and use **Remove key** in the test course; removal works even with setup disabled.
Confirm **Not configured** and restore the flag to off. If cleanup fails or the status can't be confirmed, give the operator
the course id and say a made-up key may still be stored; don't mark the test passed. Then
[investigate](#investigating-a-reported-failure). When all six pass, leave the flag off. An operator can also run the
[per-course query](#per-course-query) for the test course: `configured` false, `mapping_rows` 0,
`secrets_named_for_course` 0.

## Investigating a reported failure

Start here when an instructor reports "The change could not be completed", or a smoke-test step fails.

1. Get the course id and the time of the attempt.
2. Open the [dashboard](#dashboard) for that namespace and a range around the time. **Recorded failures** counts every
   course in the namespace, so look in **Error logs** for a line with the reported course's class id near the time of
   the attempt. If there is one, go to [Diagnosis](#diagnosis). A failure for another course, or one at another time,
   is not this report's cause. **No telemetry**, or no point in **Failures over time** at that time, means no Postgres
   logs were observed then, so a missing line proves nothing.
3. Whatever the count shows, and even with no telemetry, search the same stream around the time of the attempt for
   `canceling statement due to statement timeout` (see [Failure log](#failure-log)). A timeout line names the function,
   not the course, so a match near that time fits the report but does not show which course timed out.
4. Run the [per-course query](#per-course-query) for the course, then the [global query](#global-query).

If neither a failure line nor a timeout is found, the cause is not established. The failure may have happened before
the database (check PostgREST and Kong for that time), in a database path that writes neither line, or while no logs
were collected. An HTTP 500 alone does not mean a failure, because PostgREST also answers 500 for "setup disabled".

The page's other messages are expected refusals, not failures: no permission, a blank or over-long key, setup
disabled, or "Another change to this course was in progress" (retry). "We couldn't confirm whether the change was
applied" means the response was missing or unrecognized; the page tries to refresh the status. A successful refresh shows
whether a key is currently configured, not whether an uncertain replacement succeeded. Check the status before
retrying; if the intended value must be established, repeat the replacement and verify its success response.

## Diagnosis

| Finding                                                            | Likely cause                                           | Remediation                                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Failure line `sqlstate 23505`                                      | Possible orphan Vault secret with the course's name    | Check for `secrets_named_for_course` 1, `mapping_rows` 0; escalate with findings                       |
| Failure line `sqlstate P0001` on a replace                         | Possible read-back failure after `vault.update_secret` | Escalate: Vault may not be decrypting (for example, after a restore onto a different root key)         |
| Failure line with any other SQLSTATE                               | Unexpected                                             | Escalate with the line                                                                                 |
| Timeout with `PL/pgSQL function public.…_course_gemini_key`        | The call ran past the role's `statement_timeout`       | Escalate with the time; lock waits end after 2 s as the "in progress" refusal instead                  |
| `rpc_grants_ok` `f`                                                | `EXECUTE` revoked from `authenticated`                 | Intended if the revoke that stops saves shipped; otherwise restore the grants with a forward migration |
| `owner_vault_privileges_ok` `f` ("Access denied", no failure line) | The functions' owner lost a Vault privilege            | Restore the owner's Vault grants                                                                       |
| `dangling_mappings`, `orphan_secrets` or `name_mismatches` > 0     | Mapping and Vault disagree                             | Escalate                                                                                               |

## Remediation

- **Storage drift and orphan secrets:** escalate, and don't delete Vault rows by hand. Deleting a mapping row already
  removes its secret through the cleanup trigger.
- **Stop new saves and replacements:** ship the forward-migration revoke in
  [Operations and rollback](../course-gemini-api-key.md#operations-and-rollback). Status and removal keep working;
  turning the flag off is not enough, because instructors can turn it back on.
- **After a restore, or any manual SQL on `vault.secrets` or `course_secrets`:** run the global query, then the smoke
  test. Its replace step writes a new value and the database reads it back through Vault, which shows that
  encryption and decryption work now. It does not show that keys stored before the restore can still be decrypted;
  nothing here checks that.
- **After any fix:** rerun the global query and the smoke test.

## Reference

### Dashboard

`Pawtograder · Course Gemini Key Failures`
([`charts/pawtograder/dashboards/course-gemini-key.json`](../../charts/pawtograder/dashboards/course-gemini-key.json))
reads existing Postgres logs from Loki. It is not deployed by the chart. Import it in Grafana under Dashboards →
New → Import, pick the Loki datasource, then choose the namespace. Auto-refresh is off until the query cost at
production log volume is known; refresh by hand.

| Panel              | Shows                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Recorded failures  | Failure lines in the range, in red. 0 (neutral) only when Postgres logs were observed in the range; **No telemetry** (orange) otherwise |
| Failures over time | One point per interval: above 0 for failures, 0 where logs were observed without failures, no point where no logs were observed         |
| Error logs         | The matching log lines, each with the operation, class id and SQLSTATE                                                                  |

0 does not mean BYOK works; only the smoke test exercises the workflow. A missing point means no Postgres logs were
observed in that point's lookback window, which can be a quiet period or a collection problem. A point near the edge
of the range can include logs from just before it.

### Failure log

When a save or remove fails in its catch-all handler, the database writes one `LOG` line, then the page shows "The
change could not be completed". The transaction rolls back, so no table records the failure:

```text
LOG:  set_course_gemini_key failed for class 1234: sqlstate 23505
```

Postgres logs to stderr under the chart's configuration, and the dashboard expects the Loki stream to carry the pod's
`component` label. Confirm the deployed labels and that logs arrive before relying on the dashboard. Without the
dashboard, run these in Grafana Explore with the Loki datasource. Replace `$NS` with the namespace here and in the
`kubectl` commands below; it is a placeholder, not a Grafana variable. Both counts use the
same window; change both together:

```logql
{namespace="$NS", component="postgres"} |= "course_gemini_key failed for class"
sum(count_over_time({namespace="$NS", component="postgres"} |= "course_gemini_key failed for class" [1d]))
sum(count_over_time({namespace="$NS", component="postgres"} [1d]))
```

The last query is a control. Empty means no Postgres logs were observed in the window, so an empty failure result
is inconclusive. Widen the window and check the labels; no logs alone doesn't mean collection failed. Non-empty means some
logs arrived, not that none were lost. Without Grafana,
`kubectl -n $NS logs <release>-postgres-0 -c postgres --since=24h | grep 'course_gemini_key failed for class'` reads
the current container only, so it misses anything before a restart.

Filter on that message rather than browsing: a slow `set_course_gemini_key` call can write the submitted key into
the same log ([accepted limitation](../course-gemini-api-key.md#postgresql-logging-accepted-limitation)), so don't
copy surrounding lines into tickets.

Timeouts: after `canceling statement due to statement timeout`, the `CONTEXT` lines name
`PL/pgSQL function public.set_course_gemini_key` or `public.remove_course_gemini_key` when the RPC timed out. The
catch-all handler does not see cancellations, so they never appear as failure lines.

### Global query

[`scripts/course-gemini-key-health.sql`](../../scripts/course-gemini-key-health.sql) returns one row. It reads
metadata only and never decrypts a secret. Run it as `supabase_admin`:

```bash
kubectl -n $NS exec -i <release>-postgres-0 -c postgres -- \
  env PGOPTIONS='-c default_transaction_read_only=on' \
  psql -U supabase_admin -d postgres -X -v ON_ERROR_STOP=1 -x -f - < scripts/course-gemini-key-health.sql
```

Studio's SQL editor also works (it connects as `postgres`, which can see both tables) but does not apply the
read-only setting, so paste the file unchanged.

| Column                                                                  | Normal                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observer`                                                              | The role the query ran as                                                                                                                                                                                         |
| `migration_applied`, `rpc_grants_ok`                                    | `t`, `t`. Without the migration the query fails with "relation … does not exist". `rpc_grants_ok` means `authenticated` holds `EXECUTE` on the three RPCs; it is `f` after the revoke that stops saves, by design |
| `owner_vault_privileges_ok`                                             | `t`. Otherwise the functions' owner lost a Vault privilege, and saves and removes answer "Access denied" with no failure log line. Always `t` when the owner is `supabase_admin`, as the chart migrates           |
| `dangling_mappings`                                                     | `0`. Otherwise a mapping points at a Vault secret that no longer exists, and that course reads "not configured"                                                                                                   |
| `orphan_secrets`                                                        | `0`. Otherwise a `course_gemini_api_key:<id>` secret has no mapping, and that course's next save fails with `23505`                                                                                               |
| `name_mismatches`                                                       | `0`. Otherwise a mapped secret was renamed outside the RPCs                                                                                                                                                       |
| `keys_configured`, `courses_setup_enabled`, `configured_while_disabled` | Any value; they describe usage                                                                                                                                                                                    |
| `last_change`                                                           | When a key was last saved or replaced                                                                                                                                                                             |

"insufficient visibility" means row-level security applies to the role you ran it as, so every count would have read 0. Rerun as `supabase_admin`, and don't treat a 0 from any other role as healthy.

### Per-course query

[`scripts/course-gemini-key-course.sql`](../../scripts/course-gemini-key-course.sql): set the course id on the line
marked `EDIT`, then run it the same way. Normally `configured` is true exactly when `mapping_rows` is 1, and
`secrets_named_for_course` equals `mapping_rows`. `secret_id_digest` shows whether a replace kept the same secret
without printing its id.

## Not covered

- Whether a stored key works with Google. Nothing calls Google with it yet.
- Whether keys stored before a restore still decrypt.
- An alert on failures. Revisit when grading reads course keys, because a failed save then matters before anyone
  reports it.
