'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { collectMonitoring } = require('../services/operationsMonitoringService');
const controller = require('../controllers/readinessController');

const now = Date.parse('2026-12-04T04:00:00.000Z');
const at = (ms) => new Date(now - ms).toISOString();
const ready = {
  ready: true,
  deployment_sha: 'fixture-deployment',
  controls: { object_storage: { state: 'EXTERNALLY_VERIFIED', checked_at: at(2000), detail: 'private storage path' } },
  critical_service_details: { timesheet_review_notice_worker: { state: 'OPERATIONAL', checked_at: at(1000) } }
};
const env = {
  NODE_ENV: 'production', MALWARE_SCANNER_REQUIRED: 'true', MALWARE_SCANNER_PROVIDER: 'clamav',
  MALWARE_SCANNER_HOST: 'fixture-scanner.invalid', MALWARE_SCANNER_FAIL_CLOSED: 'false', OBJECT_STORAGE_REQUIRED: 'true'
};
const retry = { job_key: 'scheduled_fixture', enabled: true, lease_active: false, schedule_interval_ms: 900000,
  last_run: { status: 'RETRY', next_attempt_at: at(300000) } };
const dependencies = {
  now: () => now,
  env,
  runtime: () => ready,
  database: { query: async (options) => { assert.deepEqual(options, { sql: 'SELECT 1', timeout: 2000 }); } },
  scanner: async (options) => { assert.equal(options.timeoutMs, 2500); return { ok: true }; },
  jobs: { health: async () => ({ state: 'OPERATIONAL', jobs: [retry] }) }
};

async function main() {
  const healthy = await collectMonitoring(dependencies);
  assert.equal(healthy.ready, true);
  assert.equal(healthy.scanner_clean_verdict_required, true);
  assert.deepEqual(healthy.checks.map((check) => check.check), ['database', 'scanner', 'background_jobs']);
  for (const check of healthy.checks) assert(Number.isInteger(check.latency_ms) && check.latency_ms >= 0);
  assert.equal(healthy.storage_last_startup_check.checked_at, at(2000));
  assert.doesNotMatch(JSON.stringify(healthy), /fixture-scanner|private storage path/);

  const failures = await collectMonitoring({
    ...dependencies,
    database: { query: async () => { throw new Error('private DB identity'); } },
    scanner: async () => ({ ok: false, code: 'private scanner error' }),
    runtime: () => ({ ...ready, critical_service_details: { timesheet_review_notice_worker: { state: 'OPERATIONAL', checked_at: at(300000) } } }),
    jobs: { health: async () => ({ state: 'OPERATIONAL', jobs: [
      { ...retry, last_run: { ...retry.last_run, next_attempt_at: at(1200000) } },
      { job_key: 'abandoned_fixture', enabled: true, open_dead_letters: 2, last_run: { status: 'RUNNING', started_at: at(199000) } },
      { job_key: 'disabled_fixture', enabled: false, open_dead_letters: 10 }
    ] }) }
  });
  assert.equal(failures.ready, false);
  assert.deepEqual(failures.checks.slice(0, 2).map((check) => check.code), ['CHECK_UNAVAILABLE', 'SCANNER_PROBE_FAILED']);
  assert.deepEqual(failures.checks[2].jobs.map((issue) => issue.code), [
    'RETRY_OVERDUE', 'OPEN_DEAD_LETTER', 'ABANDONED_RUN', 'WORKER_HEARTBEAT_STALE'
  ]);
  assert.doesNotMatch(JSON.stringify(failures), /private DB identity|private scanner error|disabled_fixture/);

  let recovery;
  const previous = process.env.BACKUP_STATUS_URL;
  delete process.env.BACKUP_STATUS_URL;
  try {
    await controller.recovery({}, { setHeader() {}, json(value) { recovery = value; } });
  } finally {
    if (previous !== undefined) process.env.BACKUP_STATUS_URL = previous;
  }
  assert.equal(recovery.ready, false);
  assert.match(recovery.guidance[0].title, /database provider/);
  assert.match(recovery.guidance[0].detail, /database itself has a Railway volume/);
  const app = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '../routes/readinessRoutes.js'), 'utf8');
  assert.match(app, /app\.use\('\/api\/security\/readiness',auth,readinessRoutes\)/);
  assert.match(route, /router\.get\('\/monitoring', securityAccess, recoveryLimit, controller\.monitoring\)/);
  console.log('Protected operations monitoring passed: safe fresh DB and scanner status, schedule-aware worker alerts, storage evidence labels, and external-provider recovery guidance.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
