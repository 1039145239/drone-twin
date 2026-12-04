-- ============================================================
-- 无人机运营调度孪生 · 核心数据模型
-- 策略：核心四表（订单/无人机/任务/事件）稳定，
--       所有不确定字段一律进 extra JSON，加字段不用改表
-- ============================================================

SET NAMES utf8mb4;
USE drone_twin;

-- ---------- 起降点 ----------
CREATE TABLE IF NOT EXISTS vertiport (
  id          VARCHAR(16)   NOT NULL PRIMARY KEY,
  name        VARCHAR(64)   NOT NULL,
  lon         DECIMAL(10,7) NOT NULL,
  lat         DECIMAL(9,7)  NOT NULL,
  alt_m       DECIMAL(7,2)  DEFAULT 0,
  capacity    TINYINT       DEFAULT 4,
  status      ENUM('open','busy','closed') DEFAULT 'open',
  extra       JSON          NULL,
  created_at  DATETIME(3)   DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 无人机 ----------
CREATE TABLE IF NOT EXISTS drone (
  id              VARCHAR(16)  NOT NULL PRIMARY KEY,
  model           VARCHAR(32)  DEFAULT 'M350',
  status          ENUM('idle','loading','takeoff','enroute','hovering',
                       'landing','charging','fault') DEFAULT 'idle',
  battery_pct     DECIMAL(5,2) DEFAULT 100.00,
  payload_kg      DECIMAL(6,2) DEFAULT 0.00,
  home_vertiport  VARCHAR(16)  NULL,
  current_task_id VARCHAR(24)  NULL,
  extra           JSON         NULL,
  updated_at      DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_drone_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 订单 ----------
CREATE TABLE IF NOT EXISTS delivery_order (
  id          VARCHAR(24)  NOT NULL PRIMARY KEY,
  priority    ENUM('normal','urgent') DEFAULT 'normal',
  from_port   VARCHAR(16)  NOT NULL,
  to_port     VARCHAR(16)  NOT NULL,
  weight_kg   DECIMAL(6,2) DEFAULT 0.00,
  deadline    DATETIME(3)  NULL,
  status      ENUM('pending','assigned','in_flight','delivered','cancelled') DEFAULT 'pending',
  confirm_status ENUM('unconfirmed','confirmed') NULL,
  dispatch_hold TINYINT(1) NULL,
  dispatch_mode ENUM('auto','confirm_b') NULL,
  extra       JSON         NULL,
  created_at  DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_order_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 任务（订单 → 执行实例）----------
CREATE TABLE IF NOT EXISTS task (
  id             VARCHAR(24) NOT NULL PRIMARY KEY,
  order_id       VARCHAR(24) NOT NULL,
  drone_id       VARCHAR(16) NOT NULL,
  status         ENUM('assigned','takeoff','enroute','arrived',
                      'returning','done','aborted') DEFAULT 'assigned',
  planned_route  JSON NULL,
  actual_route   JSON NULL,
  planned_depart DATETIME(3) NULL,
  planned_arrive DATETIME(3) NULL,
  actual_depart  DATETIME(3) NULL,
  actual_arrive  DATETIME(3) NULL,
  delay_sec      INT DEFAULT 0,
  extra          JSON NULL,
  KEY idx_task_drone (drone_id, status),
  KEY idx_task_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 遥测（高频）----------
CREATE TABLE IF NOT EXISTS telemetry (
  drone_id  VARCHAR(16)   NOT NULL,
  ts        DATETIME(3)   NOT NULL,
  lon       DECIMAL(10,7) NOT NULL,
  lat       DECIMAL(9,7)  NOT NULL,
  alt_m     DECIMAL(7,2)  NULL,
  heading   SMALLINT      NULL,
  speed_mps DECIMAL(5,2)  NULL,
  battery   DECIMAL(5,2)  NULL,
  PRIMARY KEY (drone_id, ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 空域 ----------
CREATE TABLE IF NOT EXISTS zone (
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

-- ---------- 事件流 ----------
CREATE TABLE IF NOT EXISTS event_log (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ts         DATETIME(3) NOT NULL,
  drone_id   VARCHAR(16) NULL,
  task_id    VARCHAR(24) NULL,
  kind       VARCHAR(48) NOT NULL,
  severity   TINYINT DEFAULT 1,
  payload    JSON NULL,
  KEY idx_event_ts (ts),
  KEY idx_event_drone_ts (drone_id, ts, id),
  KEY idx_event_kind (kind, ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
