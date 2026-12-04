# Backup & Restore Assurance

This control answers a harder question than “are backups enabled?”: **can Voxel Veda prove that a recent backup exists and that a recent restore drill succeeded?**

## States

- `ready` — provider is healthy, the latest successful backup is inside the configured freshness window, and a successful restore drill is recent.
- `degraded` — backups appear usable, but restore evidence is missing or stale. This needs attention but is separated from an immediate backup failure.
- `blocked` — provider telemetry is unavailable/invalid, the backup is stale/missing, transport is insecure in production, or the latest restore drill explicitly failed.

## Provider response contract

`BACKUP_STATUS_URL` must return JSON similar to:

```json
{
  "status": "healthy",
  "latest_backup_at": "2026-09-17T04:00:00.000Z",
  "latest_restore_test_at": "2026-09-01T02:30:00.000Z",
  "latest_restore_test_result": "success"
}
```

Accepted healthy `status` values are `ok`, `healthy`, and `ready`. Timestamps must be ISO-8601 values. The token is sent only as a Bearer credential and is never included in the verifier result.
Include an explicit `latest_restore_test_result: "success"` with the recent restore timestamp. The verifier connects directly to the configured evidence URL and rejects redirects.

## Railway / production variables

Configure these as Railway environment variables/secrets, not source-controlled secrets:

```text
BACKUP_ASSURANCE_REQUIRED=false
BACKUP_STATUS_PROVIDER=configured
BACKUP_STATUS_URL=
BACKUP_STATUS_TOKEN=
BACKUP_STATUS_TIMEOUT_MS=5000
BACKUP_MAX_AGE_HOURS=26
RESTORE_TEST_MAX_AGE_DAYS=90
```

Keep `BACKUP_ASSURANCE_REQUIRED=false` until a real provider endpoint has been connected and verified. After the endpoint returns valid live evidence, set it to `true`. In production, the provider URL must use HTTPS.

## Run the checks

```bash
node scripts/backup-restore-assurance-test.js
node scripts/check-backup-restore-assurance.js
```

The live check exits non-zero when recovery is blocked. When `BACKUP_ASSURANCE_REQUIRED=true`, any non-ready state exits non-zero so it can be used as a deployment/release gate.

## Operational runbook

1. Identify the provider that owns the MySQL database used by the application. Record the schedule, retention policy, any provider limits, and the latest successful backup ID and snapshot time. A Railway app deployment and a database backup are separate records. Use Railway volume backup settings when the database runs on a Railway volume.
2. Compare backup frequency and restoration evidence with the recovery objectives shown by `/api/security/readiness/recovery/drill`. Record the provider's actual setting alongside the agreed objective.
3. Restore a selected snapshot into an authorized isolated database. Verify the source and target identities before restoring and run the verification application with outbound email, push and scheduled business actions disabled. Use access-controlled handling for restored production data.
4. Record when restore started and finished, which snapshot was restored, the latest confirmed data timestamp and actual elapsed time. Verify migration metadata, representative users, RFQs, invoices and inventory records, retained documents and audit history. Compare counts or source IDs privately and exercise authorized application reads. Store only aggregate evidence in the release record.
5. Publish the latest successful backup timestamp and the actual restore timestamp and result at the configured evidence URL. Run the verifier and enable `BACKUP_ASSURANCE_REQUIRED=true` only after both controls have verified evidence.
6. Repeat restore drills before `RESTORE_TEST_MAX_AGE_DAYS` expires and investigate `degraded` or `blocked` results.

## Runtime checks

The public `/api/health` route checks process liveness. The public `/api/ready` route reports application readiness and the active MySQL connection's transport verification. For a monitored dependency check, use `/api/security/readiness/monitoring` with an account or integration authorized for security readiness. It returns HTTP 503 when a required check fails. The response includes bounded read-only DB and scanner round trips, stalled job and dead-letter evidence, and the last startup storage check. Storage startup evidence has its own timestamp. Alert delivery and receipt require a separately configured owner destination.

Run `node scripts/check-database-tls.js` from the authorized app network context with the same MySQL host and normal database identity. If the provider requires a private CA, provide it via `DB_TLS_CA_FILE` or `DB_TLS_CA_BASE64`. This command opens one independent connection that demands a trusted certificate and matching hostname, checks the MySQL session cipher and reports only verification flags and a sanitized failure code. An authorized rollout can enable `DB_TLS_REQUIRED=true` with strict peer verification after the probe succeeds. Then confirm the active connection reports `tls_verified=true` at `/api/ready`.

## December 4, 2026 production evidence

- The live app revision was `0c73a2efc3d492c20efa2cffb982233902edee07`. The Railway production environment listed a single app replica, ClamAV, Redis and the legacy redirect, each with one replica. No service had a volume. Redis was the only managed database listed. App volume-backup lookup returned that the app has no volume. No isolated Railway restore target or `BACKUP_STATUS_URL` was visible. The external MySQL provider's backup schedule, retention and most recent successful backup require provider access. The November 14 manual backup belongs to the historical evidence record.
- The live readiness API reported an active database connection with `tls_requested=false`, `tls_active=false`, and `tls_verified=false`. The provider hostname and CA require a trusted read from the authorized runtime context before a production TLS change.
- Railway showed the `/api/health` service healthcheck, zero configured monitors, no webhooks or visible automations, and tracing disabled on the app. RailQL access was unavailable. Use the public readiness and protected monitoring endpoints with an approved collector and configure a named owner destination for application errors, latency and dependency or worker failures. Confirm a controlled alert reaches the named owner after authorization.
- The Railway ClamAV deployment reported `SUCCESS`. The scanner policy variables were present in a names-only view. Their values, a current ClamAV verdict for a production operation, and physical receipt of any test communication require separately authorized verification. A loopback test exercises clean, timeout and failure paths with a benign fixture. Provider acceptance of email or push means the provider accepted the submission. Check an authorized test inbox or device to attest receipt.
- A local synthetic MySQL 8.4.13 snapshot taken at `2026-12-04T16:01:34Z` imported in 85 ms. It restored RFQs, invoices, invoice payments, expenses and expense payments. The Dashboard returned HTTP 200 with the expected fixture totals. Separate tests with two local service instances observed Redis counters 1–10 and one MySQL background-job handler with the competing instance fenced out. These are local fixture results. A production-provider restore and production replica verification require approved isolated targets.

## Important boundary

This verifier validates telemetry and recovery evidence. It does **not** create backups itself and it must not be treated as proof until the backing provider and an actual isolated restore drill have been independently verified.
