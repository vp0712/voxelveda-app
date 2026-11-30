-- Separate account-bound attendance consent; public release and AI Team
-- bindings, source notifications and historical delivery enums are retained.
CREATE TABLE IF NOT EXISTS notice_attendance_bindings (
  installation_id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  binding_id CHAR(36) CHARACTER SET ascii NOT NULL,
  user_id INT NOT NULL,
  session_id CHAR(36) CHARACTER SET ascii NOT NULL,
  session_version INT NOT NULL,
  notification_floor_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  opted_in_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX notice_attendance_owner (user_id, session_id),
  UNIQUE KEY notice_attendance_binding (binding_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS notice_attendance_deliveries (
  installation_id CHAR(36) CHARACTER SET ascii NOT NULL,
  notification_id BIGINT UNSIGNED NOT NULL,
  binding_id CHAR(36) CHARACTER SET ascii NOT NULL,
  status ENUM('queued','sending','accepted','failed','uncertain','skipped') NOT NULL DEFAULT 'queued',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  claim_id CHAR(36) CHARACTER SET ascii NULL,
  claim_at DATETIME(3) NULL,
  provider_code VARCHAR(64) NULL,
  PRIMARY KEY (installation_id, notification_id),
  INDEX notice_attendance_dispatch (status, next_attempt_at),
  INDEX notice_attendance_abandoned (status, claim_at)
) ENGINE=InnoDB;
