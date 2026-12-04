-- ============================================================
-- 无人机调度孪生 · seed v2（真实点位：阆中彭城坝）
-- 坐标 WGS84，P03 已修正入界，P10 为应急备降/中继
-- ============================================================

SET NAMES utf8mb4;
USE drone_twin;

CREATE TABLE IF NOT EXISTS config (
  `key`        VARCHAR(64)  NOT NULL PRIMARY KEY,
  value        JSON         NOT NULL,
  note         VARCHAR(255) NULL,
  updated_at   DATETIME(3)  DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 村名注记 ----------
DELETE FROM village;
INSERT INTO village (id, name, level, lon, lat, visible, parent, note) VALUES
('V01','彭城坝社区','community', 106.011000, 31.478500, 1, '彭城镇', '边界核心，P01–P03'),
('V02','五谷台村','admin',      106.009483, 31.469302, 1, '彭城镇', 'P05'),
('V03','圆觉寺村','admin',      106.005621, 31.466373, 1, '彭城镇', 'P06'),
('V04','界牌村','admin',        106.001759, 31.470400, 1, '彭城镇', 'P07'),
('V05','刘家庙村','admin',      105.999827, 31.476073, 1, '彭城镇', 'P08'),
('V06','徐垭村','admin',        106.003904, 31.481563, 1, '彭城镇', 'P09'),
('V07','王家山','mountain',     105.998111, 31.473328, 1, '彭城镇', 'P10 中继/备降'),
('V08','郑家边','natural',      106.007800, 31.480900, 1, '彭城坝社区', '彭城坝 2 组'),
('V09','彭城坝遗址台地','landmark', 106.009912, 31.479733, 1, '彭城坝社区', '商周遗址'),
('V10','东岳庙村','admin',      NULL, NULL, 0, '河溪街道', '圈外，不上屏');

-- ---------- 起降点 10 个 ----------
DELETE FROM vertiport;
INSERT INTO vertiport (id,name,village_id,poi_type,ref_desc,lon,lat,margin_m,role,verify_state,source,capacity) VALUES
('P01','彭城坝·砂石码头','V01','dock','码头漏斗+皮带机廊道北侧水泥空坪',106.012273,31.477354,257,'daily','ok','manual',1),
('P02','彭城坝·遗址台地','V01','heritage','G212 旁江岸一级台地、白墙连排房前晒坝',106.009912,31.479733,101,'daily','ok','manual',1),
('P03','彭城坝·蔬菜大棚','V01','greenhouse','大棚区入口水泥路尽头、管理房旁',106.016994,31.464188,26,'daily','ok','manual',1),
('P04','彭城镇场镇','V01','town','场镇十字街口西南侧平屋顶房前坝子',106.013346,31.464543,214,'daily','ok','manual',2),
('P05','五谷台村驿站','V02','village','彭城坝 6 组与五谷台相接村道旁晒坝',106.009483,31.469302,654,'daily','ok','manual',1),
('P06','圆觉寺村聚居点','V03','village','村聚居点中部水泥晒坝',106.005621,31.466373,163,'daily','ok','manual',1),
('P07','界牌村路口','V04','village','聚居点路口平坝',106.001759,31.470400,202,'daily','ok','manual',1),
('P08','刘家庙村空坪','V05','village','白墙房前空坪',105.999827,31.476073,204,'daily','ok','manual',1),
('P09','徐垭村垭口','V06','village','垭口路边平坝',106.003904,31.481563,49,'daily','ok','manual',1),
('P10','王家山中继台','V07','relay','山脊台地、梯田环抱的裸土平场',105.998111,31.473328,41,'standby','ok','manual',1);

-- ---------- 空域：机场跑道（圈外，不渲染，仅作规则） ----------
DELETE FROM zone;
INSERT INTO zone (id,name,kind,geometry,alt_min_m,alt_max_m,extra) VALUES
('Z01','阆中古城机场跑道','no_fly',
 JSON_ARRAY(JSON_ARRAY(31.492325,106.027177),JSON_ARRAY(31.512882,106.040650),
            JSON_ARRAY(31.512684,106.041064),JSON_ARRAY(31.492128,106.027591)),
 0, 300, JSON_OBJECT('visible', false, 'note','圈地以北 1924 m，画面不载入'));

-- ---------- 机队 4 架 T100S ----------
DELETE FROM drone;
INSERT INTO drone (id,model,status,battery_pct,battery_cycles,payload_kg,payload_cap_kg,endurance_min,home_vertiport,total_flights) VALUES
('D01','T100S','idle',      100.0,186,0,95,15,'P04',186),
('D02','T100S','charging',   72.0,160,0,95,15,'P04',160),
('D03','T100S','idle',       86.0,140,0,95,15,'P05',140),
('D04','T100S','idle',       95.0,120,0,95,15,'P07',120);

-- ---------- 成本参数（A 岗改这里） ----------
DELETE FROM cost_param;
INSERT INTO cost_param (model,purchase_price,amort_years,battery_count,battery_price,battery_cycles,insurance_year,pilot_year,annual_trips,revenue_trip)
VALUES ('T100S',68000,5,4,5700,300,1200,20000,42,260);

-- ---------- 计价规则 ----------
DELETE FROM pricing_rule;
INSERT INTO pricing_rule (name,base_price,base_kg,base_km,per_kg,per_km,cycle,is_active)
VALUES ('kg+里程',80,5,3,5,7,'monthly',1);

-- ---------- 配置 ----------
INSERT INTO config (`key`, value, note) VALUES
('geo.boundary', JSON_ARRAY(
   JSON_ARRAY(31.482112,106.003475),JSON_ARRAY(31.480099,106.012487),JSON_ARRAY(31.474243,106.021714),
   JSON_ARRAY(31.467838,106.022787),JSON_ARRAY(31.462713,106.015277),JSON_ARRAY(31.462347,106.007767),
   JSON_ARRAY(31.466922,106.002617),JSON_ARRAY(31.471498,105.997682),JSON_ARRAY(31.476988,105.997682)),
   '圈地边界 9 角，面积 3.655 km²'),
('geo.center', JSON_ARRAY(31.4720,106.0100), '场景投影原点'),
('geo.area_km2', JSON_EXTRACT('3.655','$'), '实测面积'),
('fleet.size', JSON_EXTRACT('4','$'), '机队规模 = drone 表行数（仅展示口径）'),
('uav.model', JSON_QUOTE('T100S'), '机型'),
('uav.payload_cap_kg', JSON_EXTRACT('95','$'), '吊运最大载荷'),
('uav.endurance_min', JSON_EXTRACT('15','$'), '满载续航（待实测替换）'),
('uav.battery_sets', JSON_EXTRACT('2','$'), '电池组数'),
('uav.charge_min', JSON_EXTRACT('30','$'), '单组充满时长'),
('uav.max_trips_day', JSON_EXTRACT('8','$'), '单机日架次上限'),
('service.direct_km', JSON_EXTRACT('3.5','$'), '单机直达半径'),
('service.relay_km', JSON_EXTRACT('7','$'), '一次中继可达'),
('service.tiers', JSON_ARRAY(
   JSON_OBJECT('max_km',2.5,'promise_min',20),
   JSON_OBJECT('max_km',3.5,'promise_min',25),
   JSON_OBJECT('max_km',7.0,'promise_min',40)),
   '时效分档：2.5km内 20min / 3.5km内 25min / 中继 40min'),
('ops.timeout_warn_min', JSON_EXTRACT('5','$'), '超承诺 5 分钟黄色'),
('ops.timeout_alert_min', JSON_EXTRACT('10','$'), '超承诺 10 分钟红色'),
('scene.altitude', JSON_ARRAY(60,120), '巡航高度带（米）')
ON DUPLICATE KEY UPDATE value = VALUES(value), note = VALUES(note);

DELETE FROM delivery_order;
DELETE FROM task;
DELETE FROM event_log;

SELECT 'vertiport' AS t, COUNT(*) AS n FROM vertiport
UNION ALL SELECT 'village', COUNT(*) FROM village
UNION ALL SELECT 'drone', COUNT(*) FROM drone
UNION ALL SELECT 'zone', COUNT(*) FROM zone
UNION ALL SELECT 'cost_param', COUNT(*) FROM cost_param
UNION ALL SELECT 'pricing_rule', COUNT(*) FROM pricing_rule;
