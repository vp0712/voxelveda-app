CREATE TABLE IF NOT EXISTS google_account_identities (
  google_subject VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id INT NOT NULL UNIQUE,
  linked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS google_auth_flows (
  state_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  browser_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  intent ENUM('login','signup','link') NOT NULL,
  return_to VARCHAR(512) NOT NULL,
  verifier CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NULL,
  nonce CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NULL,
  user_id INT NULL,
  session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  session_version INT NULL,
  google_subject VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  google_email VARCHAR(180) NULL,
  google_name VARCHAR(120) NULL,
  authoritative_email TINYINT NOT NULL DEFAULT 0,
  claimed_at DATETIME NULL,
  expires_at DATETIME NOT NULL,
  INDEX idx_google_auth_flow_expiry(expires_at)
) ENGINE=InnoDB;
