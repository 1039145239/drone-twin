-- ============================================================
-- 无人机调度孪生 · schema v2（与运行期 25 张表完全对齐）
-- 依据：彭城坝圈地（3.65 km²）+ 12 机机队 + 四岗位 + 小程序
-- 执行：mysql -u root -p < db/schema_v2.sql
-- 说明：本脚本会重建下列表（演示库，基础数据以 seed_v2.sql 为准）
-- ============================================================

SET NAMES utf8mb4;
CREATE DATABASE IF NOT EXISTS drone_twin DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE drone_twin;

DROP TABLE IF EXISTS vertiport;
CREATE TABLE vertiport (
  id           VARCHAR(16)   NOT NULL PRIMARY KEY,
  name         VARCHAR(64)   NOT NULL,
  village_id   VARCHAR(16)   NULL,
  poi_type     VARCHAR(24)   NULL,
  ref_desc     VARCHAR(160)  NULL,
  lon          DECIMAL(10,7) NOT NULL,
  lat          DECIMAL(9,7)  NOT NULL,
  alt_m        DECIMAL(7,2)  DEFAULT 0.00,
  margin_m     SMALLINT      NULL,
  role         ENUM('daily','standby') DEFAULT 'daily',
  verify_state ENUM('todo','ok','reject') DEFAULT 'todo',
  source       VARCHAR(16)   DEFAULT 'manual',
  capacity     TINYINT       DEFAULT 1,
  status       ENUM('open','busy','closed') DEFAULT 'open',
  extra        JSON          NULL,
  created_at   DATETIME(3)   DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_vp_role (role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS village;
CREATE TABLE village (
  id      VARCHAR(16)  NOT NULL PRIMARY KEY,
  name    VARCHAR(64)  NOT NULL,
  level   ENUM('community','admin','natural','landmark','mountain') DEFAULT 'admin',
  lon     DECIMAL(10,7) NULL,
  lat     DECIMAL(9,7)  NULL,
  visible TINYINT(1)   DEFAULT 1,
  parent  VARCHAR(64)  NULL,
  note    VARCHAR(128) NULL,
  KEY idx_v_visible (visible)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS drone_profile;
CREATE TABLE drone_profile (
  drone_id         VARCHAR(16)  NOT NULL PRIMARY KEY,
  model            VARCHAR(32)  NOT NULL DEFAULT 'DJI T100S',
  max_payload_kg   DECIMAL(5,1) NOT NULL DEFAULT 50.0,
  age_years        DECIMAL(4,1) NOT NULL DEFAULT 1.2,
  weekly_slots     VARCHAR(48)  NOT NULL DEFAULT '周一至周日全天',
  ops_days         INT          NOT NULL DEFAULT 128,
  battery_cycles   INT          NOT NULL DEFAULT 86,
  insurance_expiry VARCHAR(16)  NOT NULL DEFAULT '2027-06-30',
  last_maint       VARCHAR(16)  NOT NULL DEFAULT '2026-11-18',
  health_score     DECIMAL(4,1) NOT NULL DEFAULT 94.5,
  loss_score       DECIMAL(4,1) NOT NULL DEFAULT 8.0,
  ops_score        DECIMAL(4,1) NOT NULL DEFAULT 93.0,
  review_status    VARCHAR(16)  NOT NULL DEFAULT 'approved',
  reject_reason    VARCHAR(120) DEFAULT '',
  airspace_zone    VARCHAR(32)  NOT NULL DEFAULT '全区适飞走廊',
  radius_km        DECIMAL(4,1) NOT NULL DEFAULT 3.5,
  unit_cost        DECIMAL(6,1) NOT NULL DEFAULT 22.0,
  service_types    VARCHAR(32)  NOT NULL DEFAULT 'lift,spray,spread',
  pilot_name       VARCHAR(32)  NOT NULL DEFAULT '',
  pilot_phone      VARCHAR(24)  NOT NULL DEFAULT '',
  home_port        VARCHAR(16)  NOT NULL DEFAULT 'P04',
  preferred_routes VARCHAR(96)  NOT NULL DEFAULT '全区骨干航线',
  source           VARCHAR(24)  NOT NULL DEFAULT 'seed'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS zone;
CREATE TABLE zone (
  id          VARCHAR(16) NOT NULL PRIMARY KEY,
  name        VARCHAR(64) NOT NULL,
  kind        ENUM('no_fly','restricted','corridor','emergency') DEFAULT 'no_fly',
  geometry    JSON        NULL,
  alt_min_m   INT         DEFAULT 0,
  alt_max_m   INT         DEFAULT 300,
  active_from DATETIME(3) NULL,
  active_to   DATETIME(3) NULL,
  extra       JSON        NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS config;
CREATE TABLE config (
  `key`      VARCHAR(64)  NOT NULL PRIMARY KEY,
  value      JSON         NOT NULL,
  note       VARCHAR(255) NULL,
  updated_at DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS cost_param;
CREATE TABLE cost_param (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  model          VARCHAR(32)   NOT NULL,
  purchase_price DECIMAL(12,2) NOT NULL,
  amort_years    TINYINT       NOT NULL,
  battery_count  TINYINT       NOT NULL,
  battery_price  DECIMAL(10,2) NOT NULL,
  battery_cycles SMALLINT      NOT NULL,
  insurance_year DECIMAL(10,2) NOT NULL,
  pilot_year     DECIMAL(10,2) NOT NULL,
  annual_trips   INT           NOT NULL,
  revenue_trip   DECIMAL(10,2) NOT NULL,
  updated_at     DATETIME(3)   DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_model (model)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS cost_param_history;
CREATE TABLE cost_param_history (
  id        BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ts        DATETIME(3)   NOT NULL,
  field     VARCHAR(32)   NOT NULL,
  old_value DECIMAL(12,2) NULL,
  new_value DECIMAL(12,2) NULL,
  actor     VARCHAR(32)   DEFAULT 'A',
  KEY idx_cph_ts (ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS pricing_rule;
CREATE TABLE pricing_rule (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(32)  NOT NULL,
  base_price DECIMAL(8,2) NOT NULL,
  base_kg    DECIMAL(6,2) NOT NULL,
  base_km    DECIMAL(6,2) NOT NULL,
  per_kg     DECIMAL(6,2) NOT NULL,
  per_km     DECIMAL(6,2) NOT NULL,
  cycle      ENUM('realtime','daily','weekly','monthly') DEFAULT 'monthly',
  is_active  TINYINT(1)   DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS delivery_order;
CREATE TABLE delivery_order (
  id             VARCHAR(24)  NOT NULL PRIMARY KEY,
  priority       ENUM('normal','urgent') DEFAULT 'normal',
  from_port      VARCHAR(16)  NOT NULL,
  to_port        VARCHAR(16)  NOT NULL,
  weight_kg      DECIMAL(6,2) DEFAULT 0.00,
  deadline       DATETIME(3)  NULL,
  status         ENUM('pending','assigned','in_flight','delivered','cancelled') DEFAULT 'pending',
  extra          JSON         NULL,
  created_at     DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3),
  confirm_status ENUM('unconfirmed','confirmed') NULL,
  dispatch_hold  TINYINT(1)   NULL,
  dispatch_mode  ENUM('auto','confirm_b') NULL,
  KEY idx_order_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS task;
CREATE TABLE task (
  id             VARCHAR(24) NOT NULL PRIMARY KEY,
  order_id       VARCHAR(24) NOT NULL,
  drone_id       VARCHAR(16) NOT NULL,
  status         ENUM('assigned','takeoff','enroute','arrived','returning','done','aborted') DEFAULT 'assigned',
  planned_route  JSON        NULL,
  actual_route   JSON        NULL,
  planned_depart DATETIME(3) NULL,
  planned_arrive DATETIME(3) NULL,
  actual_depart  DATETIME(3) NULL,
  actual_arrive  DATETIME(3) NULL,
  delay_sec      INT         DEFAULT 0,
  extra          JSON        NULL,
  KEY idx_task_drone (drone_id, status),
  KEY idx_task_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS dispatch_decision;
CREATE TABLE dispatch_decision (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ts           DATETIME(3)  NOT NULL,
  order_id     VARCHAR(24)  NOT NULL,
  task_id      VARCHAR(24)  NULL,
  chosen_drone VARCHAR(16)  NOT NULL,
  candidates   JSON         NOT NULL,
  elapsed_ms   INT          NULL,
  rule_version VARCHAR(16)  DEFAULT 'v1',
  reason       VARCHAR(255) NULL,
  KEY idx_dd_ts (ts),
  KEY idx_dd_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS settlement;
CREATE TABLE settlement (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ts          DATETIME(3)   NOT NULL,
  order_id    VARCHAR(24)   NOT NULL,
  weight_kg   DECIMAL(6,2)  NOT NULL,
  distance_km DECIMAL(6,2)  NOT NULL,
  amount      DECIMAL(10,2) NOT NULL,
  status      ENUM('pending','settled') DEFAULT 'settled',
  actor       VARCHAR(32)   NULL,
  batch_id    VARCHAR(64)   NULL,
  UNIQUE KEY uk_order (order_id),
  KEY idx_ts (ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS audit_log;
CREATE TABLE audit_log (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ts          DATETIME(3)  NOT NULL,
  actor       VARCHAR(32)  NOT NULL DEFAULT '系统',
  action_type VARCHAR(48)  NOT NULL,
  target_id   VARCHAR(64)  NULL,
  summary     VARCHAR(255) NOT NULL,
  batch_id    VARCHAR(64)  NULL,
  meta        JSON         NULL,
  KEY idx_al_ts (ts),
  KEY idx_al_action (action_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS event_log;
CREATE TABLE event_log (
  id       BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ts       DATETIME(3) NOT NULL,
  drone_id VARCHAR(16) NULL,
  task_id  VARCHAR(24) NULL,
  kind     VARCHAR(48) NOT NULL,
  severity TINYINT     DEFAULT 1,
  payload  JSON        NULL,
  KEY idx_event_ts (ts),
  KEY idx_event_kind (kind, ts),
  KEY idx_event_drone_ts (drone_id, ts, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS capacity_snapshot;
CREATE TABLE capacity_snapshot (
  ts             DATETIME(3)  NOT NULL PRIMARY KEY,
  total_drones   INT          NOT NULL,
  idle_count     INT          NOT NULL,
  flying_count   INT          NOT NULL,
  charging_cnt   INT          NOT NULL,
  avg_battery    DECIMAL(5,2) NULL,
  pending_orders INT          NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS telemetry;
CREATE TABLE telemetry (
  drone_id  VARCHAR(16)   NOT NULL,
  ts        DATETIME(3)   NOT NULL,
  lon       DECIMAL(10,7) NOT NULL,
  lat       DECIMAL(9,7)  NOT NULL,
  alt_m     DECIMAL(7,2)  NULL,
  heading   SMALLINT      NULL,
  speed_mps DECIMAL(5,2)  NULL,
  battery   DECIMAL(5,2)  NULL,
  PRIMARY KEY (drone_id, ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS telemetry_1s;
CREATE TABLE telemetry_1s (
  drone_id  VARCHAR(16)   NOT NULL,
  ts        DATETIME(3)   NOT NULL,
  lon       DECIMAL(10,7) NOT NULL,
  lat       DECIMAL(9,7)  NOT NULL,
  alt_m     SMALLINT      NULL,
  speed_mps DECIMAL(4,1)  NULL,
  battery   DECIMAL(5,1)  NULL,
  status    VARCHAR(12)   NULL,
  PRIMARY KEY (drone_id, ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS admin_user;
CREATE TABLE admin_user (
  id            VARCHAR(48)  NOT NULL PRIMARY KEY,
  username      VARCHAR(32)  NOT NULL,
  display_name  VARCHAR(32)  NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  permissions   JSON         NOT NULL,
  is_super      TINYINT(1)   NOT NULL DEFAULT 0,
  status        ENUM('active','disabled') NOT NULL DEFAULT 'active',
  created_at    TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS admin_session;
CREATE TABLE admin_session (
  token      VARCHAR(96) NOT NULL PRIMARY KEY,
  user_id    VARCHAR(48) NOT NULL,
  expires_at BIGINT      NOT NULL,
  created_at TIMESTAMP   NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_admin_sess_uid (user_id),
  KEY idx_admin_sess_exp (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS miniapp_user;
CREATE TABLE miniapp_user (
  id                 VARCHAR(36)  NOT NULL PRIMARY KEY,
  phone              VARCHAR(20)  NOT NULL,
  password_hash      VARCHAR(200) NOT NULL,
  name               VARCHAR(32)  NOT NULL,
  village_name       VARCHAR(64)  NOT NULL DEFAULT '彭城坝社区',
  role               ENUM('farmer','pilot','both') NOT NULL DEFAULT 'farmer',
  cert_status        ENUM('unverified','pending','approved','rejected') NOT NULL DEFAULT 'unverified',
  cert_real_name     VARCHAR(32)  NULL,
  cert_id_masked     VARCHAR(32)  NULL,
  cert_reject_reason VARCHAR(255) NULL,
  cert_submitted_at  DATETIME(3)  NULL,
  cert_reviewed_by   VARCHAR(32)  NULL,
  cert_reviewed_at   DATETIME(3)  NULL,
  wx_openid          VARCHAR(64)  NULL,
  created_at         DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at         DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY phone (phone),
  UNIQUE KEY wx_openid (wx_openid),
  KEY idx_mu_cert (cert_status, cert_submitted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS miniapp_session;
CREATE TABLE miniapp_session (
  token      VARCHAR(80) NOT NULL PRIMARY KEY,
  user_id    VARCHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  KEY idx_ms_user (user_id),
  KEY idx_ms_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS farmer_plot;
CREATE TABLE farmer_plot (
  id         VARCHAR(36)  NOT NULL PRIMARY KEY,
  user_id    VARCHAR(36)  NOT NULL,
  name       VARCHAR(64)  NOT NULL,
  port_id    VARCHAR(16)  NOT NULL DEFAULT 'P05',
  crop       VARCHAR(32)  NOT NULL DEFAULT '柑橘',
  acreage    DECIMAL(6,1) NOT NULL DEFAULT 10.0,
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_fp_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS miniapp_payment;
CREATE TABLE miniapp_payment (
  id           VARCHAR(40)   NOT NULL PRIMARY KEY,
  order_id     VARCHAR(24)   NOT NULL,
  amount       DECIMAL(10,2) NOT NULL,
  status       ENUM('pending','succeeded','cancelled') NOT NULL,
  created_at   DATETIME(3)   NOT NULL,
  succeeded_at DATETIME(3)   NULL,
  UNIQUE KEY order_id (order_id),
  KEY idx_mp_succeeded (succeeded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TABLE IF EXISTS miniapp_refund;
CREATE TABLE miniapp_refund (
  id           VARCHAR(40)   NOT NULL PRIMARY KEY,
  order_id     VARCHAR(24)   NOT NULL,
  payment_id   VARCHAR(40)   NULL,
  amount       DECIMAL(10,2) NOT NULL,
  status       ENUM('succeeded') NOT NULL,
  succeeded_at DATETIME(3)   NOT NULL,
  UNIQUE KEY order_id (order_id),
  KEY idx_mr_succeeded (succeeded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
