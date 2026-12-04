const pool = require('../config/db');
const { pruneSecurityEvents } = require('./securityEventRetentionService');

let schemaPromise;

async function tolerateDuplicate(sql) {
  try { await pool.query(sql); } catch (error) {
    if (!['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME', 'ER_TABLE_EXISTS_ERROR'].includes(error?.code)) throw error;
  }
}

async function createSecuritySchema() {
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN user_uuid CHAR(36) NULL');
  await tolerateDuplicate("ALTER TABLE users ADD COLUMN account_status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE'");
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN failed_login_count INT NOT NULL DEFAULT 0');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN locked_until DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN session_version INT NOT NULL DEFAULT 1');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN last_login_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN password_reset_required TINYINT(1) NOT NULL DEFAULT 0');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN last_password_reset_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN last_password_change_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN last_security_review_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN security_compromised_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0');
  await tolerateDuplicate('ALTER TABLE users ADD COLUMN last_mfa_update_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE users ADD UNIQUE INDEX uq_users_uuid (user_uuid)');
  await pool.query("UPDATE users SET user_uuid = UUID() WHERE user_uuid IS NULL OR user_uuid = ''");
  await pool.query("UPDATE users SET account_status = IF(active = 1, 'ACTIVE', 'DISABLED') WHERE account_status IS NULL OR account_status = ''");

  await pool.query(`CREATE TABLE IF NOT EXISTS auth_sessions (
    id CHAR(36) PRIMARY KEY,
    user_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    assurance_level TINYINT NOT NULL DEFAULT 1,
    session_version INT NOT NULL,
    ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(255) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,
    revoke_reason VARCHAR(100) NULL,
    INDEX idx_auth_sessions_user (user_id, revoked_at, expires_at)
  ) ENGINE=InnoDB`);
  await tolerateDuplicate('ALTER TABLE auth_sessions ADD COLUMN step_up_verified_at DATETIME NULL');
  await tolerateDuplicate('ALTER TABLE auth_sessions ADD COLUMN step_up_method VARCHAR(40) NULL');

  await pool.query(`CREATE TABLE IF NOT EXISTS security_events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    actor_id INT NULL,
    target_user_id INT NULL,
    event_type VARCHAR(80) NOT NULL,
    result VARCHAR(20) NOT NULL,
    request_id VARCHAR(80) NULL,
    session_id CHAR(36) NULL,
    ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(255) NULL,
    metadata_json JSON NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_security_event_time (event_type, created_at),
    INDEX idx_security_target_time (target_user_id, created_at)
  ) ENGINE=InnoDB`);
  // Prevent operational security telemetry from growing until it can take
  // authentication offline. Finance/audit ledgers are separate tables and are
  // not touched by this retention policy.
  await pruneSecurityEvents().catch((error) => {
    console.warn(`SECURITY_EVENT_RETENTION_STARTUP_WARNING code=${error?.code || 'UNKNOWN'}`);
  });

  await pool.query(`CREATE TABLE IF NOT EXISTS auth_action_tokens (
    id CHAR(36) PRIMARY KEY,
    user_id INT NOT NULL,
    token_type VARCHAR(30) NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    issued_session_version INT NULL,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    revoked_at DATETIME NULL,
    created_by INT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_auth_action_user (user_id, token_type, expires_at)
  ) ENGINE=InnoDB`);
  await tolerateDuplicate('ALTER TABLE auth_action_tokens ADD COLUMN issued_session_version INT NULL');

  await pool.query(`CREATE TABLE IF NOT EXISTS user_mfa_totp (
    user_id INT PRIMARY KEY,
    secret_ciphertext TEXT NULL,
    pending_secret_ciphertext TEXT NULL,
    pending_session_version INT NULL,
    pending_challenge_id CHAR(36) NULL,
    key_version VARCHAR(30) NOT NULL DEFAULT 'v1',
    last_used_step BIGINT NULL,
    verified_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  await tolerateDuplicate('ALTER TABLE user_mfa_totp ADD COLUMN pending_session_version INT NULL');
  await tolerateDuplicate('ALTER TABLE user_mfa_totp ADD COLUMN pending_challenge_id CHAR(36) NULL');

  await pool.query(`CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
    id CHAR(36) PRIMARY KEY,
    user_id INT NOT NULL,
    code_hash CHAR(64) NOT NULL,
    used_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_mfa_recovery_code (user_id, code_hash),
    INDEX idx_mfa_recovery_user (user_id, used_at)
  ) ENGINE=InnoDB`);

  await pool.query(`CREATE TABLE IF NOT EXISTS mfa_login_challenges (
    id CHAR(36) PRIMARY KEY,
    user_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    challenge_type VARCHAR(30) NOT NULL,
    issued_session_version INT NULL,
    attempts INT NOT NULL DEFAULT 0,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(255) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_mfa_challenge_user (user_id, expires_at, used_at)
  ) ENGINE=InnoDB`);
  await tolerateDuplicate('ALTER TABLE mfa_login_challenges ADD COLUMN issued_session_version INT NULL');

  await pool.query(`CREATE TABLE IF NOT EXISTS user_api_tokens (
    id CHAR(36) PRIMARY KEY, user_id INT NOT NULL, token_name VARCHAR(120) NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE, scopes_json JSON NOT NULL, expires_at DATETIME NULL,
    last_used_at DATETIME NULL, revoked_at DATETIME NULL, revoked_reason VARCHAR(100) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_api_tokens_user (user_id, revoked_at, expires_at)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS trusted_devices (
    id CHAR(36) PRIMARY KEY, user_id INT NOT NULL, token_hash CHAR(64) NOT NULL UNIQUE,
    device_label VARCHAR(160) NULL, user_agent VARCHAR(255) NULL, last_used_at DATETIME NULL,
    expires_at DATETIME NOT NULL, revoked_at DATETIME NULL, revoke_reason VARCHAR(100) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_trusted_devices_user (user_id, revoked_at, expires_at)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_security_actions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, actor_id INT NOT NULL, target_user_id INT NOT NULL,
    action_type VARCHAR(60) NOT NULL, previous_state VARCHAR(40) NULL, new_state VARCHAR(40) NULL,
    reason VARCHAR(500) NOT NULL, request_id VARCHAR(80) NULL, ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(255) NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_security_action_target (target_user_id, created_at),
    INDEX idx_user_security_action_actor (actor_id, created_at)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS privileged_access_reviews (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, reviewer_id INT NOT NULL,
    role_snapshot VARCHAR(40) NOT NULL, permissions_snapshot JSON NOT NULL,
    decision VARCHAR(20) NOT NULL, reason VARCHAR(500) NOT NULL,
    reviewed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_access_review_user (user_id, reviewed_at)
  ) ENGINE=InnoDB`);
}

async function ensureSecuritySchema() {
  if (!schemaPromise) schemaPromise = createSecuritySchema().catch((error) => { schemaPromise = null; throw error; });
  return schemaPromise;
}

module.exports = { ensureSecuritySchema };
