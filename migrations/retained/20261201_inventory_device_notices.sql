-- Separate explicit owner inventory consent and deliveries. Existing public
-- release, attendance and AI Team bindings and delivery enums are retained.
CREATE TABLE IF NOT EXISTS notice_inventory_bindings (
  installation_id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  binding_id CHAR(36) CHARACTER SET ascii NOT NULL,
  user_id INT NOT NULL,
  session_id CHAR(36) CHARACTER SET ascii NOT NULL,
  session_version INT NOT NULL,
  notification_floor_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  opted_in_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX notice_inventory_owner (user_id, session_id),
  UNIQUE KEY notice_inventory_binding (binding_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS notice_inventory_deliveries (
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
  INDEX notice_inventory_dispatch (status, next_attempt_at),
  INDEX notice_inventory_abandoned (status, claim_at)
) ENGINE=InnoDB;
