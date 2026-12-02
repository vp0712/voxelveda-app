const pool = require('../config/db');
const { ensureSecuritySchema } = require('../services/securitySchema');
const { ensureSecurityOperationsSchema } = require('../services/securityOperationsSchema');
const { ensureCoreAuditSchema } = require('../services/coreAuditSchema');
const { ensureOperationalTrustSchema } = require('../services/operationalTrustSchema');
const { ensureSecurityGovernanceSchema } = require('../services/securityGovernanceSchema');
const { redactSensitive } = require('../utils/securityRedaction');
const { CONTROL_STATES, controlSnapshot } = require('../services/runtimeState');
const { RETAINED_HIGH_RISK_EVENTS, retainedAuditScope, retainedEventScope } = require('../services/securityDataScope');

const PRIVILEGED_ROLES = ['super_admin', 'admin', 'finance_admin', 'accountant', 'hr'];
const HIGH_RISK_EVENTS = RETAINED_HIGH_RISK_EVENTS;

async function ensureSchemas() {
  await Promise.all([ensureSecuritySchema(), ensureSecurityOperationsSchema(), ensureOperationalTrustSchema(), ensureCoreAuditSchema(), ensureSecurityGovernanceSchema()]);
}

function safePage(query) {
  return { page: Math.max(1, Number.parseInt(query.page, 10) || 1), limit: Math.min(100, Math.max(10, Number.parseInt(query.limit, 10) || 25)) };
}

function issue(key, severity, title, detail, count = 1) {
  return { key, severity, title, detail, count };
}

async function collectIssues() {
  const issues = [];
  const auditScope = retainedAuditScope();
  const eventScope = retainedEventScope();
  const placeholders = PRIVILEGED_ROLES.map(() => '?').join(',');
  const [[noMfa]] = await pool.query(
    `SELECT COUNT(*) AS count FROM users WHERE active = 1 AND deleted_at IS NULL AND LOWER(role) IN (${placeholders}) AND mfa_enabled = 0`,
    PRIVILEGED_ROLES
  );
  if (Number(noMfa.count)) issues.push(issue('privileged-without-mfa', 'CRITICAL', 'Privileged users without MFA', 'Mandatory MFA enrolment is incomplete.', Number(noMfa.count)));

  const staleReviewDays = Math.min(365, Math.max(30, Number(process.env.STALE_ACCOUNT_REVIEW_DAYS || 60)));
  const staleHighRiskDays = Math.min(730, Math.max(staleReviewDays, Number(process.env.STALE_ACCOUNT_HIGH_RISK_DAYS || 90)));
  const [[stale]] = await pool.query(
    `SELECT COUNT(*) AS count FROM users WHERE active = 1 AND deleted_at IS NULL
     AND COALESCE(last_login_at, created_at) < DATE_SUB(NOW(), INTERVAL ? DAY)`, [staleHighRiskDays]
  );
  if (Number(stale.count)) issues.push(issue('stale-active-accounts', 'MEDIUM', 'Stale accounts remain active', 'Review accounts with no activity for more than 90 days.', Number(stale.count)));

  const [[inactiveSessions]] = await pool.query(
    `SELECT COUNT(*) AS count FROM auth_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.revoked_at IS NULL AND s.expires_at > NOW()
     AND COALESCE(s.last_seen_at, s.created_at) < DATE_SUB(NOW(), INTERVAL 24 HOUR)
     AND LOWER(u.role) IN (${placeholders})`, PRIVILEGED_ROLES
  );
  if (Number(inactiveSessions.count)) issues.push(issue('old-privileged-sessions', 'HIGH', 'Inactive privileged sessions', 'Review privileged sessions that have been inactive for more than 24 hours.', Number(inactiveSessions.count)));

  const [[failed]] = await pool.query(`SELECT COUNT(*) AS count FROM security_events WHERE ${eventScope.sql} AND event_type = 'LOGIN_FAILURE' AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`, eventScope.params);
  if (Number(failed.count) >= 10) issues.push(issue('repeated-login-failures', 'HIGH', 'Repeated failed logins', 'Investigate the elevated failed-login volume in the last 24 hours.', Number(failed.count)));

  const [[unscanned]] = await pool.query("SELECT COUNT(*) AS count FROM secure_documents WHERE deleted_at IS NULL AND scan_status = 'UNAVAILABLE' AND LOWER(module) IN ('profile','security')");
  const controls = controlSnapshot();
  if (![CONTROL_STATES.OPERATIONAL, CONTROL_STATES.EXTERNALLY_VERIFIED].includes(controls.malware_scanner.state) || Number(unscanned.count)) {
    issues.push(issue('malware-scanner-unavailable', 'MEDIUM', 'Malware scanner not configured', 'Uploaded files are type-validated but are not malware-scanned.', Math.max(1, Number(unscanned.count))));
  }

  const [[cspViolations]] = await pool.query("SELECT COUNT(*) AS count FROM security_policy_violations WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)");
  if (Number(cspViolations.count)) {
    issues.push(issue('csp-report-only-violations', Number(cspViolations.count) >= 25 ? 'HIGH' : 'MEDIUM',
      'Strict CSP readiness violations detected',
      'Review inline script and external-resource reports before promoting the report-only policy to enforcement.', Number(cspViolations.count)));
  }

  if (!process.env.ALLOWED_ORIGINS && !process.env.CORS_ORIGINS && !process.env.APP_ORIGIN) {
    issues.push(issue('cors-default-origins', 'LOW', 'Explicit production origins not configured', 'Set ALLOWED_ORIGINS so production trust boundaries are deployment-controlled.'));
  }
  const controlSeverity = {
    redis_limiter: 'HIGH', backup_provider: 'HIGH', database_tls: 'HIGH', database_least_privilege: 'HIGH',
    malware_scanner: 'MEDIUM', smtp: 'MEDIUM', webhook_signing: 'MEDIUM', object_storage: 'MEDIUM',
    canonical_domain: 'LOW', webauthn: 'LOW', outbound_request_policy: 'MEDIUM'
  };
  for (const [key, control] of Object.entries(controls)) {
    if (['malware_scanner', 'database_least_privilege'].includes(key)) continue;
    if ([CONTROL_STATES.OPERATIONAL, CONTROL_STATES.EXTERNALLY_VERIFIED].includes(control.state)) continue;
    issues.push(issue(
      `runtime-control-${key}`,
      control.state === CONTROL_STATES.FAILED ? 'CRITICAL' : controlSeverity[key] || 'MEDIUM',
      `Runtime control: ${key.replace(/_/g, ' ')}`,
      control.detail || `Current state is ${control.state}.`
    ));
  }
  const [[criticalIncidents]] = await pool.query("SELECT COUNT(*) AS count FROM security_incidents WHERE severity = 'CRITICAL' AND status NOT IN ('RESOLVED','CLOSED')");
  if (Number(criticalIncidents.count)) issues.push(issue('open-critical-incidents', 'CRITICAL', 'Critical security incidents remain open', 'Review containment and recovery evidence in the Incident Response register.', Number(criticalIncidents.count)));
  const [[unverifiedBackups]] = await pool.query("SELECT COUNT(*) AS count FROM backup_attestations WHERE status = 'VERIFIED' AND backup_completed_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)");
  if (!Number(unverifiedBackups.count)) issues.push(issue('backup-evidence-stale', 'HIGH', 'No recent verified backup evidence', 'Record provider-backed backup evidence and test restoration. Do not rely on an unverified status badge.'));
  const [[staleSecrets]] = await pool.query("SELECT COUNT(*) AS count FROM security_secret_inventory WHERE rotated_at IS NULL OR rotated_at < DATE_SUB(NOW(), INTERVAL rotate_after_days DAY)");
  if (Number(staleSecrets.count)) issues.push(issue('secret-rotation-overdue', 'HIGH', 'Security secret rotation reviews are overdue', 'Rotate through the deployment secret manager and record metadata only.', Number(staleSecrets.count)));
  const [[databasePosture]] = await pool.query("SELECT COUNT(*) count FROM database_security_attestations WHERE status='VERIFIED' AND tls_in_use=1 AND least_privilege_verified=1 AND expires_at>NOW()");
  if (!Number(databasePosture.count)) issues.push(issue('database-least-privilege-unattested', 'HIGH', 'Database least privilege is not currently attested', 'Verify the provider database identity, transport protection and minimum grants; record evidence without credentials.'));
  const [[activeBreakGlass]] = await pool.query("SELECT COUNT(*) count FROM break_glass_requests WHERE status='ACTIVE' AND expires_at>NOW()");
  if (Number(activeBreakGlass.count)) issues.push(issue('break-glass-active', 'CRITICAL', 'Emergency access is active', 'Confirm the incident remains active and revoke emergency access immediately when containment work ends.', Number(activeBreakGlass.count)));
  const [[activeImpersonation]] = await pool.query("SELECT COUNT(*) count FROM impersonation_contexts WHERE status='ACTIVE' AND ended_at IS NULL AND expires_at>NOW()");
  if (Number(activeImpersonation.count)) issues.push(issue('support-impersonation-active', 'MEDIUM', 'Read-only support impersonation is active', 'Confirm the support session is expected and allow its short expiry or end it.', Number(activeImpersonation.count)));
  const [[unchainedAudit]] = await pool.query(`SELECT COUNT(*) count FROM audit_logs WHERE ${auditScope.sql} AND integrity_hash IS NULL AND created_at>=DATE_SUB(NOW(),INTERVAL 24 HOUR)`, auditScope.params);
  if (Number(unchainedAudit.count)) issues.push(issue('audit-chain-coverage-gap', 'HIGH', 'Recent audit entries lack integrity hashes', 'Investigate legacy or bypass audit writers before relying on chain coverage.', Number(unchainedAudit.count)));
  return issues;
}

exports.dashboard = async (req, res, next) => {
  try {
    await ensureSchemas();
    const placeholders = PRIVILEGED_ROLES.map(() => '?').join(',');
    const eventScope = retainedEventScope();
    const rows = await Promise.all([
      pool.query("SELECT COUNT(*) AS count FROM users WHERE active = 1 AND deleted_at IS NULL AND account_status = 'ACTIVE'"),
      pool.query(`SELECT COUNT(*) AS count FROM users WHERE active = 1 AND deleted_at IS NULL AND LOWER(role) IN (${placeholders})`, PRIVILEGED_ROLES),
      pool.query('SELECT COUNT(*) AS total, SUM(mfa_enabled = 1) AS enabled FROM users WHERE active = 1 AND deleted_at IS NULL'),
      pool.query(`SELECT COUNT(*) AS count FROM security_events WHERE ${eventScope.sql} AND event_type = 'LOGIN_FAILURE' AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`, eventScope.params),
      pool.query("SELECT COUNT(*) AS count FROM users WHERE account_status = 'LOCKED' OR locked_until > NOW()"),
      pool.query('SELECT COUNT(*) AS count FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > NOW()'),
      pool.query('SELECT COUNT(*) AS count FROM users WHERE active = 1 AND deleted_at IS NULL AND COALESCE(last_login_at, created_at) < DATE_SUB(NOW(), INTERVAL ? DAY)', [Math.min(730, Math.max(60, Number(process.env.STALE_ACCOUNT_HIGH_RISK_DAYS || 90)))]),
      pool.query(`SELECT COUNT(*) AS count FROM security_events WHERE ${eventScope.sql} AND event_type IN (${HIGH_RISK_EVENTS.map(() => '?').join(',')}) AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`, [...eventScope.params, ...HIGH_RISK_EVENTS]),
      pool.query("SELECT COUNT(*) AS count FROM security_incidents WHERE status NOT IN ('RESOLVED','CLOSED')")
    ]);
    const issues = await collectIssues();
    const deductions = { CRITICAL: 20, HIGH: 10, MEDIUM: 5, LOW: 2, INFO: 0 };
    const score = Math.max(0, 100 - issues.reduce((sum, item) => sum + deductions[item.severity] * Math.min(item.count, 3), 0));
    const mfa = rows[2][0][0];
    res.json({
      generated_at: new Date().toISOString(),
      metrics: {
        active_users: Number(rows[0][0][0].count), privileged_users: Number(rows[1][0][0].count),
        mfa_coverage: Number(mfa.total) ? Math.round((Number(mfa.enabled || 0) / Number(mfa.total)) * 100) : 100,
        failed_logins_24h: Number(rows[3][0][0].count), locked_accounts: Number(rows[4][0][0].count),
        active_sessions: Number(rows[5][0][0].count), stale_accounts: Number(rows[6][0][0].count),
        high_risk_actions_24h: Number(rows[7][0][0].count), open_incidents: Number(rows[8][0][0].count), open_issues: issues.length
      },
      readiness: { score, label: score >= 90 ? 'Strong' : score >= 75 ? 'Needs attention' : 'Action required', disclaimer: 'Operational readiness indicator only; not a security certification.' },
      controls: controlSnapshot(),
      issues: issues.slice(0, 8)
    });
  } catch (error) { next(error); }
};

exports.issues = async (req, res, next) => {
  try { await ensureSchemas(); res.json({ issues: await collectIssues() }); } catch (error) { next(error); }
};

exports.events = async (req, res, next) => {
  try {
    await ensureSchemas();
    const { page, limit } = safePage(req.query);
    const scope = retainedEventScope('se');
    const filters = [scope.sql]; const params = [...scope.params];
    if (req.query.event_type) { filters.push('se.event_type = ?'); params.push(String(req.query.event_type).slice(0, 80)); }
    if (req.query.result) { filters.push('se.result = ?'); params.push(String(req.query.result).slice(0, 20)); }
    const where = filters.join(' AND ');
    const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM security_events se WHERE ${where}`, params);
    const [events] = await pool.query(
      `SELECT se.id, se.event_type, se.result, se.request_id, se.ip_address, se.user_agent, se.metadata_json,
              se.created_at, a.name AS actor_name, t.name AS target_name
       FROM security_events se LEFT JOIN users a ON a.id = se.actor_id LEFT JOIN users t ON t.id = se.target_user_id
       WHERE ${where} ORDER BY se.id DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]
    );
    res.json({ events: events.map((row) => ({ ...row, metadata_json: redactSensitive(row.metadata_json) })), page, limit, total: Number(count.total) });
  } catch (error) { next(error); }
};

exports.audit = async (req, res, next) => {
  try {
    await ensureSchemas();
    const { page, limit } = safePage(req.query);
    const scope = retainedAuditScope('al');
    const filters = [scope.sql]; const params = [...scope.params];
    if (req.query.module) { filters.push('al.module = ?'); params.push(String(req.query.module).slice(0, 80)); }
    if (req.query.action) { filters.push('al.action = ?'); params.push(String(req.query.action).slice(0, 120)); }
    const where = filters.join(' AND ');
    const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM audit_logs al WHERE ${where}`, params);
    const [logs] = await pool.query(
      `SELECT al.id, al.action, al.module, al.record_type, al.record_id, al.ip_address, al.created_at,
              u.name AS actor_name, u.email AS actor_email
       FROM audit_logs al LEFT JOIN users u ON u.id = al.actor_id
       WHERE ${where} ORDER BY al.id DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]
    );
    res.json({ logs, page, limit, total: Number(count.total) });
  } catch (error) { next(error); }
};

exports.privileged = async (req, res, next) => {
  try {
    await ensureSchemas();
    const placeholders = PRIVILEGED_ROLES.map(() => '?').join(',');
    const [users] = await pool.query(
      `SELECT u.id, u.user_uuid, u.name, u.email, u.role, u.account_status,
              u.mfa_enabled, u.last_login_at, u.last_security_review_at,
              (SELECT COUNT(*) FROM auth_sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > NOW()) AS active_sessions
       FROM users u WHERE u.deleted_at IS NULL AND LOWER(u.role) IN (${placeholders}) ORDER BY FIELD(LOWER(u.role), ${placeholders}), u.name`,
      [...PRIVILEGED_ROLES, ...PRIVILEGED_ROLES]
    );
    res.json({ users });
  } catch (error) { next(error); }
};
