SET NAMES utf8mb4;
USE drone_twin;

-- ============================================================
-- 配置表：颜色、阈值、数量上限……全部可改，不用改代码
-- ============================================================
CREATE TABLE IF NOT EXISTS config (
  `key`        VARCHAR(64)  NOT NULL PRIMARY KEY,
  value        JSON         NOT NULL,
  note         VARCHAR(255) NULL,
  updated_at   DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO config (`key`, value, note) VALUES
('ui.colors', '{"cruise":"#25d0ff","approach":"#ffb020","alert":"#ff4d5e","idle":"#7a8699","charging":"#2be08a","loading":"#8f7bff"}', '无人机状态 → 颜色映射'),
('ui.thresholds', '{"batteryLow":20,"batteryWarn":35,"delayWarnSec":300}', '电量/延误告警阈值'),
('fleet.maxRender', '200', '3D 场景最多渲染多少架（防止卡顿）'),
('scene.altitude', '{"min":90,"max":170}', '巡航高度区间（米，离地）'),
('scene.terrainExaggeration', '1.8', '地形垂直夸张倍数'),
('brand.title', '"低空物流 调度孪生"', '大屏标题'),
('brand.subtitle', '"URBAN AIR MOBILITY · DISPATCH TWIN"', '大屏副标题')
ON DUPLICATE KEY UPDATE value = VALUES(value), note = VALUES(note);

-- ============================================================
-- 运力池快照：每隔一段时间记一次，用于画「运力趋势」
-- ============================================================
CREATE TABLE IF NOT EXISTS capacity_snapshot (
  ts           DATETIME(3) NOT NULL PRIMARY KEY,
  total_drones INT NOT NULL,
  idle_count   INT NOT NULL,
  flying_count INT NOT NULL,
  charging_cnt INT NOT NULL,
  avg_battery  DECIMAL(5,2) NULL,
  pending_orders INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT `key`, JSON_PRETTY(value) AS value, note FROM config;
