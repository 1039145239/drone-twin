-- ============================================================
-- 无人机调度孪生 · schema v2
-- 依据：彭城坝圈地（3.65 km²）+ T100S + 四岗位
-- 执行：mysql -u root -p < db/schema_v2.sql
-- 说明：本脚本会重建下列表（演示库，数据以 seed_v2 为准）
-- ============================================================

SET NAMES utf8mb4;
USE drone_twin;

DROP TABLE IF EXISTS vertiport;
CREATE TABLE vertiport (
  id          VARCHAR(16)  NOT NULL PRIMARY KEY,
  name        VARCHAR(64)  NOT NULL,
  village_id  VARCHAR(16)  NULL,
  poi_type    VARCHAR(24)  NULL,
  ref_desc    VARCHAR(160) NULL,
  lon         DECIMAL(10,7) NOT NULL,
  lat         DECIMAL(9,7)  NOT NULL,
  alt_m       DECIMAL(7,2)  DEFAULT 0,
  margin_m    SMALLINT      NULL,
  role        ENUM('daily','standby') DEFAULT 'daily',
  verify_state ENUM('todo','ok','reject') DEFAULT 'todo',
  source      VARCHAR(16)   DEFAULT 'manual',
  capacity    TINYINT       DEFAULT 1,
  status      ENUM('open','busy','closed') DEFAULT 'open',
  extra       JSON          NULL,
  created_at  DATETIME(3)   DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_vp_role (role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

DROP TABLE IF EXISTS village;
CREATE TABLE village (
  id        VARCHAR(16) NOT NULL PRIMARY KEY,
  name      VARCHAR(64) NOT NULL,
  level     ENUM('community','admin','natural','landmark','mountain') DEFAULT 'admin',
  lon       DECIMAL(10,7) NULL,
  lat       DECIMAL(9,7)  NULL,
  visible   TINYINT(1) DEFAULT 1,
  parent    VARCHAR(64) NULL,
  note      VARCHAR(128) NULL,
  KEY idx_v_visible (visible)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

DROP TABLE IF EXISTS drone;
CREATE TABLE drone (
  id              VARCHAR(16)  NOT NULL PRIMARY KEY,
  model           VARCHAR(32)  DEFAULT 'T100S',
  status          ENUM('idle','loading','takeoff','enroute','hovering',
                       'landing','charging','standby','fault') DEFAULT 'idle',
  battery_pct     DECIMAL(5,1) DEFAULT 100.0,
  battery_cycles  SMALLINT     DEFAULT 0,
  payload_kg      DECIMAL(6,2) DEFAULT 0.00,
  payload_cap_kg  DECIMAL(6,2) DEFAULT 95.00,
  endurance_min   SMALLINT     DEFAULT 15,
  home_vertiport  VARCHAR(16)  NULL,
  current_task_id VARCHAR(24)  NULL,
  total_flights   INT          DEFAULT 0,
  extra           JSON         NULL,
  updated_at      DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_drone_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

DROP TABLE IF EXISTS zone;
CREATE TABLE zone (
  id          VARCHAR(16) NOT NULL PRIMARY KEY,
  name        VARCHAR(64) NOT NULL,
  kind        ENUM('no_fly','restricted','corridor','emergency') DEFAULT 'no_fly',
  geometry    JSON NULL,
  alt_min_m   INT DEFAULT 0,
  alt_max_m   INT DEFAULT 300,
  active_from DATETIME(3) NULL,
  active_to   DATETIME(3) NULL,
  extra       JSON NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 成本参数：一台机器一行，A 岗改这里
DROP TABLE IF EXISTS cost_param;
CREATE TABLE cost_param (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  model           VARCHAR(32) NOT NULL,
  purchase_price  DECIMAL(12,2) NOT NULL,
  amort_years     TINYINT NOT NULL,
  battery_count   TINYINT NOT NULL,
  battery_price   DECIMAL(10,2) NOT NULL,
  battery_cycles  SMALLINT NOT NULL,
  insurance_year  DECIMAL(10,2) NOT NULL,
  pilot_year      DECIMAL(10,2) NOT NULL,
  annual_trips    INT NOT NULL,
  revenue_trip    DECIMAL(10,2) NOT NULL,
  updated_at      DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_model (model)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 计价规则
DROP TABLE IF EXISTS pricing_rule;
CREATE TABLE pricing_rule (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(32) NOT NULL,
  base_price  DECIMAL(8,2) NOT NULL,
  base_kg     DECIMAL(6,2) NOT NULL,
  base_km     DECIMAL(6,2) NOT NULL,
  per_kg      DECIMAL(6,2) NOT NULL,
  per_km      DECIMAL(6,2) NOT NULL,
  cycle       ENUM('realtime','daily','weekly','monthly') DEFAULT 'monthly',
  is_active   TINYINT(1) DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 派单决策留痕
DROP TABLE IF EXISTS dispatch_decision;
CREATE TABLE dispatch_decision (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ts           DATETIME(3) NOT NULL,
  order_id     VARCHAR(24) NOT NULL,
  task_id      VARCHAR(24) NULL,
  chosen_drone VARCHAR(16) NOT NULL,
  candidates   JSON NOT NULL,
  elapsed_ms   INT NULL,
  rule_version VARCHAR(16) DEFAULT 'v1',
  reason       VARCHAR(255) NULL,
  KEY idx_dd_ts (ts),
  KEY idx_dd_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 遥测降采样（1 Hz）
DROP TABLE IF EXISTS telemetry_1s;
CREATE TABLE telemetry_1s (
  drone_id  VARCHAR(16) NOT NULL,
  ts        DATETIME(3) NOT NULL,
  lon       DECIMAL(10,7) NOT NULL,
  lat       DECIMAL(9,7)  NOT NULL,
  alt_m     SMALLINT NULL,
  speed_mps DECIMAL(4,1) NULL,
  battery   DECIMAL(5,1) NULL,
  status    VARCHAR(12) NULL,
  PRIMARY KEY (drone_id, ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
