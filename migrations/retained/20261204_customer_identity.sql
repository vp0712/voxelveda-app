CREATE TABLE IF NOT EXISTS account_email_reservations (
  email_key BINARY(32) PRIMARY KEY,
  user_id INT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS customer_email_challenges (
  user_id INT PRIMARY KEY,
  email VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  token_hash BINARY(32) NOT NULL,
  session_version INT NOT NULL,
  issued_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS customer_email_verifications (
  user_id INT PRIMARY KEY,
  email VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  verified_at DATETIME NOT NULL,
  method VARCHAR(24) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS customer_account_links (
  user_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  verified_email VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  linked_at DATETIME NOT NULL,
  linked_by INT NOT NULL,
  UNIQUE KEY uq_customer_account_link (customer_id)
) ENGINE=InnoDB;
