const path = require('node:path');
const dotenv = require('dotenv');

const envPath = path.join(__dirname, '.env');
const envResult = dotenv.config({ path: envPath });
if (envResult.error && process.env.NODE_ENV !== 'production') {
  console.warn('.env file not loaded; using shell environment variables.');
}

const { validateSecurityEnvironment } = require('./config/security');
const startupEnvironmentReadiness = validateSecurityEnvironment();
const app = require('./app');
const pool = require('./config/db');
const { isEmailConfigured, verifyConnection, selectedEmailTransport } = require('./services/emailService');
const { emailTransportReadiness } = require('./services/emailTransportReadiness');
const { startEmailQueueWorker, stopEmailQueueWorker } = require('./services/emailQueueWorker');
const { verifyDatabaseConnection, refreshDatabaseAttestation } = require('./services/databaseRuntimeService');
const { recoverDatabaseCapacity } = require('./services/databaseCapacityRecoveryService');
const { runMigrations } = require('./services/migrationRunner');
const { runRetainedMigrations } = require('./services/retainedMigrationRunner');
const { allowedHosts } = require('./services/outboundRequestPolicy');
const { getRateLimitService } = require('./services/rateLimitService');
const { healthCheck: malwareHealthCheck, scannerConfig } = require('./services/malwareScannerService');
const { healthProbe: objectStorageHealthProbe } = require('./services/objectStorageService');
const { selfTestWebhookVerifier } = require('./services/webhookSecurityService');
const { verifyBackupRestoreProvider } = require('./config/backupRestoreAssurance');
const { backgroundJobService } = require('./services/backgroundJobService');
const {startWeeklyTimesheetScheduler,stopWeeklyTimesheetScheduler,getWeeklyTimesheetSchedule}=require('./services/weeklyTimesheetScheduler');
const {startTimesheetReviewNoticeWorker,stopTimesheetReviewNoticeWorker}=require('./services/timesheetReviewNoticeService');
const {startWorkflowSlaScheduler,stopWorkflowSlaScheduler}=require('./services/workflowEscalationService');
const {startProcurementImportWorker,stopProcurementImportWorker}=require('./services/procurementImportService');
const {startDeviceNoticeWorker,stopDeviceNoticeWorker}=require('./services/deviceNoticeService');
const {startPaymentReminderAutomation,stopPaymentReminderAutomation}=require('./services/paymentReminderAutomation');
const {ensureAutomationWhatsAppSchema,startAutomationWhatsApp,stopAutomationWhatsApp}=require('./services/automationWhatsAppOutbox');
const {listAutomationRecipients,seedInitialAutomationRecipients}=require('./services/automationNoticeAccess');
const { ensureSecuritySchema } = require('./services/securitySchema');
const { ensureSecurityOperationsSchema } = require('./services/securityOperationsSchema');
const { ensureOperationalTrustSchema } = require('./services/operationalTrustSchema');
const { ensureSecurityGovernanceSchema } = require('./services/securityGovernanceSchema');
const { ensureEmailQueueSchema } = require('./services/emailQueueSchema');
const {
  CONTROL_STATES,
  addWarning,
  detailedReadiness,
  markFailed,
  markReady,
  resetRuntimeState,
  setControl,
  setCriticalService,
  setMigrations,
  setPhase
} = require('./services/runtimeState');

const PORT = Number(process.env.PORT || 5001);
const HOST = '0.0.0.0';
let server = null;
let shuttingDown = false;

async function initializeCriticalSchemas() {
  // Observe the preserved original schema before any additive compatibility
  // changes. Historical migrations remain checksum-only; no tables are dropped.
  const inventory=await require('./services/originalSchemaInventory').inspectOriginalSchema(pool);
  console.log(`Original schema preflight: existing_tables=${inventory.existingTableCount} original_tables=${inventory.originalTableCount} compatible=${inventory.compatible?'yes':'no'} missing_tables=${inventory.missingTables.join(',')||'none'} missing_columns=${inventory.missingColumns.join(',')||'none'}`);
  const schemas = [
    ['security', 'Security schema ready.', () => ensureSecuritySchema()],
    ['security_operations', 'Security operations schema ready.', () => ensureSecurityOperationsSchema()],
    ['operational_trust', 'Operational trust schema ready.', () => ensureOperationalTrustSchema()],
    ['security_governance', 'Identity governance schema ready.', () => ensureSecurityGovernanceSchema()],
    ['email_queue', 'Email queue schema ready.', () => ensureEmailQueueSchema()]
  ];

  for (const [key, message, initialize] of schemas) {
    setCriticalService(`schema_${key}`, CONTROL_STATES.INITIALIZING);
    try {
      await initialize();
      setCriticalService(`schema_${key}`, CONTROL_STATES.OPERATIONAL);
      console.log(message);
    } catch (error) {
      setCriticalService(`schema_${key}`, CONTROL_STATES.FAILED, error.code || 'SCHEMA_INITIALIZATION_FAILED');
      error.code = error.code || 'CRITICAL_SCHEMA_INITIALIZATION_FAILED';
      throw error;
    }
  }
  const originals=[
    ['rfqSchema','ensureRfqSchema'],['hrAdministrationSchema','ensureHrAdministrationSchema'],
    ['workforceSchema','ensureWorkforceSchema'],['notificationSchema','ensureNotificationSchema'],
    ['trashSchema','ensureTrashSchema'],['workflowSchema','ensureWorkflowSchema'],
    ['procurementSchema','ensureProcurementSchema'],['procurementImportSchema','ensureProcurementImportSchema'],
    ['procurementReportService','ensureProcurementReportSchema'],['careersSchema','ensureCareersSchema'],
    ['employeeIdentitySchema','ensureEmployeeIdentitySchema'],['qmsSchema','ensureQmsSchema'],
    ['qmsAdvancedSchema','ensureQmsAdvancedSchema'],['qmsQualityGovernanceSchema','ensureQmsQualityGovernanceSchema'],
    ['qmsEnterpriseCompletionSchema','ensureQmsEnterpriseCompletionSchema']
  ];
  for(const [module,method] of originals)await require('./services/'+module)[method]();
  await require('./services/profilePhotoService').ensureProfilePhotoSchema();
  for(const [module,method] of [['invoice','ensureInvoiceColumns'],['customer','ensureCustomerTable'],['stock','ensureStockTable'],['material','ensureMaterialTable'],['supplier','ensureSupplierTables'],['meeting','ensureMeetingTable'],['task','ensureTaskTables'],['roster','ensureRosterTable'],['attendance','ensureAttendanceTables'],['expense','ensureExpenseTables'],['compliance','ensureComplianceTables'],['dashboard','ensureDashboardTables']])await require('./controllers/'+module+'Controller')[method]();
  await require('./services/documentDeliveryService').ensureDocumentDeliverySchema();
  await require('./services/weeklyTimesheetDeliverySchema').ensureWeeklyTimesheetDeliverySchema();
  await ensureAutomationWhatsAppSchema();
  const restored=await require('./services/originalSchemaInventory').inspectOriginalSchema(pool);
  if(!restored.compatible)throw Object.assign(new Error('Original application schema is incompatible; records were preserved.'),{code:'ORIGINAL_SCHEMA_INCOMPATIBLE',details:{missingTables:restored.missingTables,missingColumns:restored.missingColumns}});
  console.log(`Original schema verified: ${restored.originalTableCount} original base tables compatible; historical IDs, records and keys preserved.`);
}

function configured(keys) {
  return keys.every((key) => String(process.env[key] || '').trim());
}

async function initializeServices() {
  console.log('Provider assurance runtime checks: version=2026-09-21');
  const limiter = getRateLimitService();
  setControl('redis_limiter', CONTROL_STATES.INITIALIZING, 'Initializing configured rate-limit adapter');
  setCriticalService('rate_limiter', CONTROL_STATES.INITIALIZING);
  try {
    const limiterStatus = await limiter.initialize();
    const memoryInProduction = limiterStatus.provider === 'MEMORY' && process.env.NODE_ENV === 'production';
    const runtimeControlState = limiterStatus.distributed
      ? CONTROL_STATES.EXTERNALLY_VERIFIED
      : (memoryInProduction ? CONTROL_STATES.DEGRADED : CONTROL_STATES.OPERATIONAL);
    const detail = limiterStatus.distributed
      ? 'Redis adapter connected and completed a live PING/PONG provider health operation'
      : (memoryInProduction
        ? 'Memory limiter is active for a single replica; configure Redis before horizontal scaling'
        : 'Memory limiter is active for development or single-replica operation');
    setControl('redis_limiter', runtimeControlState, detail);
    setCriticalService('rate_limiter', limiterStatus.distributed ? CONTROL_STATES.OPERATIONAL : runtimeControlState, detail);
    console.log(`Rate limiter evidence: provider=${limiterStatus.provider} distributed=${limiterStatus.distributed ? 'yes' : 'no'} failure_policy=${limiterStatus.failure_policy} state=${runtimeControlState}`);
    if (memoryInProduction) addWarning('Rate limiting is process-local; keep one replica until a Redis provider is connected and health-verified');
  } catch (error) {
    setControl('redis_limiter', CONTROL_STATES.FAILED, error.code || 'RATE_LIMIT_INITIALIZATION_FAILED');
    setCriticalService('rate_limiter', CONTROL_STATES.FAILED, error.code || 'RATE_LIMIT_INITIALIZATION_FAILED');
    throw error;
  }

  const scannerConfigured = configured(['MALWARE_SCANNER_PROVIDER']);
  if (!scannerConfigured) {
    setControl('malware_scanner', CONTROL_STATES.NOT_CONFIGURED, 'No malware scanner provider configured');
  } else {
    setControl('malware_scanner', CONTROL_STATES.INITIALIZING, 'Verifying malware-scanner provider health');
    try {
      const scannerResult = await malwareHealthCheck(scannerConfig());
      if (!scannerResult?.ok) {
        const error = new Error('Malware scanner health operation failed');
        error.code = scannerResult?.code || 'MALWARE_SCANNER_HEALTH_FAILED';
        throw error;
      }
      setControl('malware_scanner', CONTROL_STATES.EXTERNALLY_VERIFIED, `Provider ${scannerResult.provider || process.env.MALWARE_SCANNER_PROVIDER} passed a live health operation`);
      console.log(`Malware scanner runtime evidence: ok=yes provider=${scannerResult.provider || process.env.MALWARE_SCANNER_PROVIDER}`);
    } catch (error) {
      setControl('malware_scanner', CONTROL_STATES.FAILED, error.code || 'MALWARE_SCANNER_HEALTH_FAILED');
      if (String(process.env.MALWARE_SCANNER_REQUIRED || '').toLowerCase() === 'true') throw error;
      addWarning('Malware scanner provider health could not be verified at runtime');
    }
  }

  console.log('Procurement OCR runtime capabilities',JSON.stringify(require('./services/procurementLocalOcrService').ocrCapability()));

  const backupMetadataConfigured = String(process.env.BACKUP_STATUS_PROVIDER || '').toLowerCase() === 'configured';
  const backupTelemetryConfigured = Boolean(String(process.env.BACKUP_STATUS_URL || '').trim());
  if (!backupMetadataConfigured || !backupTelemetryConfigured) {
    setControl('backup_provider', CONTROL_STATES.NOT_CONFIGURED,
      backupMetadataConfigured
        ? 'Backup provider metadata exists, but no BACKUP_STATUS_URL is configured for live evidence'
        : 'No backup provider adapter configured');
    addWarning('Database backup/restore evidence is not live-verified; configure BACKUP_STATUS_URL before claiming backup assurance');
  } else {
    setControl('backup_provider', CONTROL_STATES.INITIALIZING, 'Verifying live backup and restore evidence');
    const backupEvidence = await verifyBackupRestoreProvider(process.env);
    const backupState = backupEvidence.ready
      ? CONTROL_STATES.EXTERNALLY_VERIFIED
      : backupEvidence.state === 'degraded' ? CONTROL_STATES.DEGRADED : CONTROL_STATES.FAILED;
    setControl('backup_provider', backupState, backupEvidence.summary || 'Backup provider verification completed');
    console.log(`Backup restore evidence: state=${backupEvidence.state || 'unknown'} ready=${backupEvidence.ready ? 'yes' : 'no'}`);
    if (!backupEvidence.ready) addWarning(backupEvidence.summary || 'Backup/restore evidence is not currently verified');
  }

  const webhookConfigured = configured(['WEBHOOK_SIGNING_KEY']);
  if (!webhookConfigured) {
    setControl('webhook_signing', CONTROL_STATES.NOT_CONFIGURED, 'Webhook signing key not configured');
  } else {
    const webhookCheck = selfTestWebhookVerifier();
    setControl(
      'webhook_signing',
      webhookCheck.ok ? CONTROL_STATES.OPERATIONAL : CONTROL_STATES.FAILED,
      webhookCheck.ok ? webhookCheck.detail : `${webhookCheck.code}: ${webhookCheck.detail || 'Verifier self-test failed'}`
    );
    if (!webhookCheck.ok) addWarning('Signed webhook verifier failed its startup self-test; integration webhooks remain blocked');
  }

  setControl('outbound_request_policy', CONTROL_STATES.OPERATIONAL,
    `Deny-by-default outbound policy loaded with ${allowedHosts().size} allowlisted host(s)`);

  const canonicalConfigured = process.env.FORCE_CANONICAL_HOST === 'true';
  setControl('canonical_domain', canonicalConfigured ? CONTROL_STATES.CONFIGURED : CONTROL_STATES.NOT_CONFIGURED,
    canonicalConfigured ? 'Canonical redirect configured; external DNS/TLS evidence not verified by this process' : 'Canonical redirect disabled');

  const webauthnConfigured = configured(['WEBAUTHN_RP_ID', 'WEBAUTHN_ORIGIN']);
  setControl('webauthn', webauthnConfigured ? CONTROL_STATES.CONFIGURED : CONTROL_STATES.NOT_CONFIGURED,
    webauthnConfigured ? 'WebAuthn settings present; no live ceremony adapter verified' : 'WebAuthn not configured');

  const objectStorageConfigured = configured(['OBJECT_STORAGE_PROVIDER']) || configured(['S3_BUCKET', 'S3_ENDPOINT']);
  if (!objectStorageConfigured) {
    setControl('object_storage', CONTROL_STATES.NOT_CONFIGURED, 'Durable object storage not configured');
  } else {
    setControl('object_storage', CONTROL_STATES.INITIALIZING, 'Verifying durable object-storage provider');
    try {
      const storageResult = await objectStorageHealthProbe();
      setControl('object_storage', CONTROL_STATES.EXTERNALLY_VERIFIED, `Provider ${storageResult.provider || process.env.OBJECT_STORAGE_PROVIDER} passed a live write/read/delete health operation`);
      console.log(`Object storage runtime evidence: ok=yes provider=${storageResult.provider || process.env.OBJECT_STORAGE_PROVIDER}`);
    } catch (error) {
      setControl('object_storage', CONTROL_STATES.FAILED, error.code || 'OBJECT_STORAGE_HEALTH_FAILED');
      if (String(process.env.OBJECT_STORAGE_REQUIRED || '').toLowerCase() === 'true') throw error;
      addWarning('Object storage provider health could not be verified at runtime');
    }
  }

  if (!isEmailConfigured()) {
    setControl('smtp', CONTROL_STATES.NOT_CONFIGURED, 'Company email transport is not configured');
    return;
  }

  setControl('smtp', CONTROL_STATES.INITIALIZING, 'Verifying configured company email transport');
  try {
    const result=await verifyConnection();
    const evidence=emailTransportReadiness(result,selectedEmailTransport());
    setControl('smtp', evidence.state, evidence.detail);
    console.log(`Company email transport evidence: state=${evidence.state}; ${evidence.detail}`);
  } catch (error) {
    setControl('smtp', CONTROL_STATES.DEGRADED, error.code || 'SMTP_CONNECTION_FAILED');
    addWarning('Company email delivery is degraded; queued email remains available for controlled retry');
    console.warn('Company email transport verification failed; startup will continue with queued delivery degraded.');
  }
}

async function initializeWorkers() {
  setCriticalService('background_workers', CONTROL_STATES.INITIALIZING);
  const framework = await backgroundJobService.initialize();
  const weeklySchedule=getWeeklyTimesheetSchedule();
  const emailStarted=startEmailQueueWorker(),weeklyStarted=startWeeklyTimesheetScheduler(),workflowStarted=startWorkflowSlaScheduler();
  const importStarted=startProcurementImportWorker();
  const noticesStarted=startDeviceNoticeWorker();
  let paymentRemindersStarted = false;
  let whatsAppAlertsStarted = false;
  if (process.env.VV_OPERATIONS_AUTOMATION_ENABLED === 'true') {
    try {
      await seedInitialAutomationRecipients(pool);
      const [quotation, finance] = await Promise.all([
        listAutomationRecipients(pool, 'quotation_stock'), listAutomationRecipients(pool, 'payment_reminders')
      ]);
      console.log(`Operations automation group members: quotation_stock=${quotation.length} payment_reminders=${finance.length}.`);
    } catch (error) {
      addWarning('Operations automation recipients could not be initialized.');
      console.warn('Operations automation initialization failed:', error.code || error.name);
    }
    paymentRemindersStarted = startPaymentReminderAutomation();
    if (paymentRemindersStarted) console.log('Operations automation started: quotation stock checks and in-app payment reminders.');
    whatsAppAlertsStarted = startAutomationWhatsApp();
    if (process.env.VV_OPERATIONS_WHATSAPP_ENABLED === 'true' && !whatsAppAlertsStarted) {
      addWarning('Operations WhatsApp alerts are enabled but the sender or group configuration is incomplete.');
    }
  }
  setCriticalService('timesheet_review_notice_worker',CONTROL_STATES.DEGRADED,'Waiting for the first database run');
  const timesheetNoticesStarted=startTimesheetReviewNoticeWorker(healthy => {
    setCriticalService('timesheet_review_notice_worker',healthy?CONTROL_STATES.OPERATIONAL:CONTROL_STATES.DEGRADED,
      healthy?'Timesheet review and reminder database run completed':'Timesheet review or reminder database work will retry');
  });
  setCriticalService('procurement_import_worker',importStarted?CONTROL_STATES.OPERATIONAL:CONTROL_STATES.DEGRADED,
    'Durable source extraction registered with bounded parsers and fenced per-file leases; no automatic business-record confirmation');
  const started = [emailStarted,weeklyStarted,workflowStarted,importStarted,noticesStarted,timesheetNoticesStarted,paymentRemindersStarted,whatsAppAlertsStarted].filter(Boolean).length;
  setCriticalService('weekly_timesheet_worker',weeklyStarted?CONTROL_STATES.OPERATIONAL:CONTROL_STATES.DEGRADED,
    `Worked-only weekly timesheet email job ${weeklyStarted?'registered and scheduled':'disabled'}; registered recipient; ${weeklySchedule.timezone}; next due ${weeklySchedule.next_due_utc || 'none'}`);
  console.log('Weekly timesheet runtime configuration',JSON.stringify(weeklySchedule));
  setCriticalService('background_workers', CONTROL_STATES.OPERATIONAL,
    `${framework.registered_jobs} original application jobs registered with durable MySQL leases; ${started} schedulers enabled`);
  console.log(`Background worker framework ready: ${framework.registered_jobs} jobs registered, ${started} schedulers enabled with durable MySQL leases.`);
}

function listenApplication() {
  return new Promise((resolve, reject) => {
    server = app.listen(PORT, HOST);
    const startupError = (error) => reject(error);
    server.once('error', startupError);
    server.once('listening', () => {
      server.off('error', startupError);
      server.on('error', (error) => {
        markFailed(error, 'RUNTIME_HTTP_SERVER');
        console.error(`Runtime HTTP server failed: ${error.code || 'HTTP_SERVER_FAILED'}`);
        shutdown('HTTP_SERVER_ERROR', 1).catch(() => process.exit(1));
      });
      markReady();
      console.log(`Server ready on ${HOST}:${PORT}`);

      resolve(server);
    });
  });
}

async function bootstrap() {
  resetRuntimeState();
  console.log('Server bootstrap starting...');
  try {
    setPhase('VALIDATING_ENVIRONMENT');
    startupEnvironmentReadiness.warnings.forEach(addWarning);

    setPhase('CONNECTING_DATABASE');
    await verifyDatabaseConnection(pool);
    setCriticalService('database', CONTROL_STATES.OPERATIONAL);
    console.log('Database connection ready.');

    // Capacity recovery runs before migrations/schedulers so a full external
    // MySQL database cannot strand authentication or permitted customer email.
    await recoverDatabaseCapacity();

    setPhase('RUNNING_MIGRATIONS');
    setMigrations({ state: CONTROL_STATES.INITIALIZING });
    const migrationResult = await runMigrations({ pool, verifyOnly: true });
    const retainedMigrationResult = await runRetainedMigrations({ pool });
    const currentMigrationState = {
      schema_version: retainedMigrationResult.schema_version || migrationResult.schema_version,
      discovered: Number(migrationResult.discovered || 0) + Number(retainedMigrationResult.discovered || 0),
      applied: Number(retainedMigrationResult.applied || 0),
      baselined: Number(retainedMigrationResult.baselined || 0),
      skipped: Number(migrationResult.skipped || 0) + Number(retainedMigrationResult.skipped || 0)
    };
    setMigrations({ state: CONTROL_STATES.OPERATIONAL, ...currentMigrationState });
    setCriticalService('migrations', CONTROL_STATES.OPERATIONAL, currentMigrationState.schema_version || 'no migrations');
    console.log(`Migrations ready at ${migrationResult.schema_version || 'unversioned'} (${migrationResult.applied} applied, ${migrationResult.baselined || 0} baselined, ${migrationResult.skipped} verified).`);
    console.log(`Current original migrations: ${retainedMigrationResult.applied} applied, ${retainedMigrationResult.skipped} verified; request handlers use read-only register assertions.`);

    setPhase('INITIALIZING_CRITICAL_SCHEMAS');
    await initializeCriticalSchemas();
    await refreshDatabaseAttestation(pool);

    setPhase('INITIALIZING_SERVICES');
    await initializeServices();

    // Optional, explicitly authorised release verification uses an immutable
    // fixture and the configured company transport, never business recipients.
    try {
      const verification=await require('./services/releasePdfVerificationService').queueAuthorisedReleasePdf();
      if(verification.enabled)console.log(`Release PDF verification: request_id=${verification.request_id} generation_status=${verification.generation_status} email_queue_id=${verification.email_queue_id||'none'} email_status=${verification.email_status}; recipient receipt remains unverified.`);
      if(verification.evidence)console.log('Release PDF retained queue evidence',JSON.stringify(verification.evidence));
    } catch(error) {
      addWarning('Authorised release PDF verification is pending controlled retry: '+(error.code||'PDF_VERIFICATION_FAILED'));
      console.warn('Release PDF verification pending: '+(error.code||'PDF_VERIFICATION_FAILED'));
    }
    try {
      const verification=await require('./services/releaseResendVerificationService').queueAuthorisedResendVerification();
      if(verification.enabled)console.log('Release Resend retained queue evidence',JSON.stringify(verification));
    } catch(error) {
      addWarning('Authorised Resend release verification requires review: '+(error.code||'RELEASE_VERIFICATION_FAILED'));
      console.warn('Release Resend verification pending: '+(error.code||'RELEASE_VERIFICATION_FAILED'));
    }

    if (process.env.ENABLE_ADMIN_BOOTSTRAP === 'true') {
      await require('./utils/seedAdmin')();
    }

    setPhase('INITIALIZING_WORKERS');
    await initializeWorkers();

    setPhase('LISTENING');
    return await listenApplication();
  } catch (error) {
    const failedPhase = detailedReadiness().phase;
    markFailed(error, failedPhase);
    stopEmailQueueWorker();
    stopWeeklyTimesheetScheduler();
    await stopTimesheetReviewNoticeWorker();
    stopWorkflowSlaScheduler();
    await stopProcurementImportWorker();
    await stopDeviceNoticeWorker();
    await stopPaymentReminderAutomation();
    await stopAutomationWhatsApp();
    await getRateLimitService().close().catch(() => {});
    await pool.end().catch(() => {});
    const migrationContext = error?.details?.migration_id
      ? ` migration=${error.details.migration_id} cause=${error.details.cause_code || 'unknown'}`
      : '';
    console.error(`Startup failed during ${failedPhase}: ${error.code || 'STARTUP_FAILED'}${migrationContext}`);
    throw error;
  }
}

async function shutdown(signal = 'shutdown', exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received. Closing server.`);
  stopEmailQueueWorker();
  stopWeeklyTimesheetScheduler();
  await stopTimesheetReviewNoticeWorker();
  stopWorkflowSlaScheduler();
  await stopProcurementImportWorker();
  await stopDeviceNoticeWorker();
  await stopPaymentReminderAutomation();
  await stopAutomationWhatsApp();
  await getRateLimitService().close().catch(() => {});
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await pool.end().catch(() => {});
  if (require.main === module) process.exit(exitCode);
}

if (require.main === module) {
  bootstrap().catch(() => process.exit(1));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { bootstrap, initializeCriticalSchemas, initializeServices, initializeWorkers, shutdown };
