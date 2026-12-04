'use strict';

const { performance } = require('node:perf_hooks');
const db = require('../config/db');
const { detailedReadiness, CONTROL_STATES } = require('./runtimeState');
const { healthCheck, scannerConfig, configured } = require('./malwareScannerService');
const { backgroundJobService } = require('./backgroundJobService');

const PROBE_LIMIT_MS = 3500;
const CACHE_MS = 30000;
const OVERDUE_MS = 120000;
let inFlight;
let cached;

async function sample(check, callback) {
  const start = performance.now();
  let timer;
  try {
    const value = await Promise.race([Promise.resolve().then(callback), new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, code: 'CHECK_TIMEOUT' }), PROBE_LIMIT_MS);
    })]);
    return { check, ok: value?.ok === true, code: value?.code ?? (value?.ok === true ? null : 'CHECK_FAILED'),
      latency_ms: Math.round(performance.now() - start), ...(value?.jobs ? { jobs: value.jobs } : {}) };
  } catch {
    return { check, ok: false, code: 'CHECK_UNAVAILABLE', latency_ms: Math.round(performance.now() - start) };
  } finally {
    clearTimeout(timer);
  }
}

function workerIssues(snapshot, now) {
  const issues = [];
  for (const job of snapshot.jobs) {
    if (!job.enabled) continue;
    const last = job.last_run;
    if (job.open_dead_letters > 0) issues.push({ job: job.job_key, code: 'OPEN_DEAD_LETTER', count: job.open_dead_letters });
    if (last?.status === 'RUNNING' && !job.lease_active && now - Date.parse(last.started_at) > OVERDUE_MS) {
      issues.push({ job: job.job_key, code: 'ABANDONED_RUN' });
    }
    if (last?.status === 'RETRY' && !job.lease_active && job.schedule_interval_ms &&
      now - Date.parse(last.next_attempt_at) > job.schedule_interval_ms + OVERDUE_MS) {
      issues.push({ job: job.job_key, code: 'RETRY_OVERDUE' });
    }
  }
  return issues;
}

async function collectMonitoring({
  database = db, scanner = healthCheck, jobs = backgroundJobService,
  runtime = detailedReadiness, env = process.env, now = Date.now
} = {}) {
  const snapshot = runtime();
  const config = scannerConfig(env);
  const scannerRequired = env.NODE_ENV === 'production' && String(env.MALWARE_SCANNER_REQUIRED).toLowerCase() === 'true';
  const checks = await Promise.all([
    sample('database', async () => {
      await database.query({ sql: 'SELECT 1', timeout: 2000 });
      return { ok: true };
    }),
    sample('scanner', async () => {
      if (!configured(config)) return { ok: !scannerRequired, code: 'SCANNER_UNCONFIGURED' };
      const result = await scanner({ ...config, timeoutMs: 2500 });
      return { ok: result.ok, code: 'SCANNER_PROBE_FAILED' };
    }),
    sample('background_jobs', async () => {
      const jobHealth = await jobs.health();
      const issues = workerIssues(jobHealth, now());
      const timesheet = snapshot.critical_service_details?.timesheet_review_notice_worker;
      if (timesheet && (timesheet.state !== CONTROL_STATES.OPERATIONAL || now() - Date.parse(timesheet.checked_at) > OVERDUE_MS)) {
        issues.push({ job: 'timesheet_review_notice_worker', code: 'WORKER_HEARTBEAT_STALE' });
      }
      return { ok: jobHealth.state === CONTROL_STATES.OPERATIONAL && issues.length === 0, jobs: issues };
    })
  ]);
  const storage = snapshot.controls.object_storage;
  const storageIssue = [CONTROL_STATES.FAILED, CONTROL_STATES.DEGRADED].includes(storage.state) ||
    (String(env.OBJECT_STORAGE_REQUIRED).toLowerCase() === 'true' && storage.state !== CONTROL_STATES.EXTERNALLY_VERIFIED);
  return {
    ready: snapshot.ready && checks.every((check) => check.ok) && !storageIssue,
    deployment_sha: snapshot.deployment_sha,
    checked_at: new Date(now()).toISOString(),
    checks,
    scanner_clean_verdict_required: scannerRequired || (configured(config) && config.failClosed),
    storage_last_startup_check: { state: storage.state, checked_at: storage.checked_at }
  };
}

function monitoringSnapshot() {
  if (cached && performance.now() - cached.at < CACHE_MS) return Promise.resolve(cached.value);
  if (!inFlight) inFlight = collectMonitoring().then((report) => {
    cached = { value: report, at: performance.now() };
    return report;
  }).finally(() => { inFlight = null; });
  return inFlight;
}

module.exports = { monitoringSnapshot, collectMonitoring };
