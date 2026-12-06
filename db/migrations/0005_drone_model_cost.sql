-- Dedicated per-model base cost parameters table for dynamic drone-level cost and margin accounting.
-- migrate:step
CREATE TABLE IF NOT EXISTS drone_model_cost (
  model VARCHAR(64) PRIMARY KEY,
  purchase_price DECIMAL(12,2) NOT NULL,
  battery_price DECIMAL(10,2) NOT NULL,
  battery_cycles INT UNSIGNED NOT NULL DEFAULT 300,
  insurance_year DECIMAL(10,2) NOT NULL,
  pilot_year DECIMAL(10,2) NOT NULL,
  amort_years TINYINT UNSIGNED NOT NULL DEFAULT 5,
  battery_count TINYINT UNSIGNED NOT NULL DEFAULT 2,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- migrate:step
INSERT IGNORE INTO drone_model_cost
  (model, purchase_price, battery_price, battery_cycles, insurance_year, pilot_year, amort_years, battery_count)
VALUES
  ('DJI T100S', 49000.00, 5200.00, 300, 1000.00, 18000.00, 5, 2),
  ('DJI FlyCart 30', 125000.00, 7200.00, 300, 2200.00, 22000.00, 5, 2),
  ('XAG P150', 44000.00, 4800.00, 300, 900.00, 17000.00, 5, 2);
