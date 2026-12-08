-- Farmer pay-later credit limits, overdue risk control, and post-delivery billing tables.
-- migrate:step
CREATE TABLE IF NOT EXISTS farmer_credit_profile (
  user_id VARCHAR(64) PRIMARY KEY,
  credit_limit DECIMAL(10,2) NOT NULL DEFAULT 2000.00,
  credit_status ENUM('active','frozen','revoked') NOT NULL DEFAULT 'active',
  overdue_strikes INT UNSIGNED NOT NULL DEFAULT 0,
  revoked_reason VARCHAR(200) DEFAULT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- migrate:step
CREATE TABLE IF NOT EXISTS farmer_credit_bill (
  order_id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  due_at DATETIME NOT NULL,
  status ENUM('unpaid','paid','overdue') NOT NULL DEFAULT 'unpaid',
  reminder_count INT UNSIGNED NOT NULL DEFAULT 0,
  last_reminded_at DATETIME DEFAULT NULL,
  paid_at DATETIME DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bill_user_status (user_id, status, due_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
