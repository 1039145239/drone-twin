-- ============================================================
-- 无人机调度孪生 · seed v2（真实点位：阆中彭城坝 · 12 机全量对齐）
-- 坐标 WGS84，P03 已修正入界，P10 为应急备降/中继
-- 注：admin_user / miniapp_user / farmer_plot 由服务启动自举函数幂等补全
-- ============================================================

SET NAMES utf8mb4;
USE drone_twin;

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

-- ---------- 机队 12 架 ----------
DELETE FROM drone;
INSERT INTO drone (id,model,status,battery_pct,battery_cycles,payload_kg,payload_cap_kg,endurance_min,home_vertiport,total_flights) VALUES
('D01','T100S','idle',100.0,186,0.00,5.00,15,'P04',0),
('D02','T100S','idle',100.0,160,0.00,5.00,15,'P04',0),
('D03','T100S','idle',100.0,140,0.00,5.00,15,'P05',0),
('D04','T100S','idle',100.0,120,0.00,5.00,15,'P07',0),
('D05','T100S','idle',100.0, 90,0.00,5.00,15,'P03',0),
('D06','T100S','idle',100.0, 80,0.00,5.00,15,'P06',0),
('D07','T100S','idle',100.0, 75,0.00,5.00,15,'P08',0),
('D08','T100S','idle',100.0, 60,0.00,5.00,15,'P09',0),
('D09','T100S','idle',100.0, 55,0.00,5.00,15,'P02',0),
('D10','T100S','idle',100.0, 40,0.00,5.00,15,'P01',0),
('D11','T100S','idle',100.0, 35,0.00,5.00,15,'P06',0),
('D12','T100S','idle',100.0, 20,0.00,5.00,15,'P05',0);

-- ---------- 运力准入档案 12 架 ----------
DELETE FROM drone_profile;
INSERT INTO drone_profile
  (drone_id,model,max_payload_kg,age_years,weekly_slots,ops_days,battery_cycles,insurance_expiry,last_maint,health_score,loss_score,ops_score,review_status,reject_reason,airspace_zone,radius_km,unit_cost,service_types,pilot_name,pilot_phone,home_port,preferred_routes,source)
VALUES
('D01','DJI T100S',     50.0,0.6,'全周 全天',             64, 63,'2027-06-30','2026-11-20',96.0, 4.5,95.0,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手01','138****8101','P04','全区骨干航线','seed'),
('D02','DJI T100S',     50.0,1.0,'全周 全天',             75, 77,'2027-06-30','2026-11-20',93.9, 6.3,93.1,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手02','138****8102','P04','全区骨干航线','seed'),
('D03','DJI T100S',     50.0,1.4,'全周 全天',             86, 71,'2027-06-30','2026-11-20',91.8, 8.1,91.2,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手03','138****8103','P04','全区骨干航线','seed'),
('D04','DJI T100S',     50.0,1.8,'周一至周日 07:00-19:00', 97, 74,'2027-06-30','2026-11-20',89.7, 9.9,89.3,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手04','138****8104','P04','全区骨干航线','seed'),
('D05','DJI T100S',     50.0,0.6,'周一至周日 07:00-19:00',108, 83,'2027-06-30','2026-11-20',87.6,11.7,95.0,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手05','138****8105','P04','全区骨干航线','seed'),
('D06','DJI T100S',     50.0,1.0,'周一至周日 07:00-19:00',119, 95,'2027-06-30','2026-11-20',96.0, 4.5,93.1,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手06','138****8106','P04','全区骨干航线','seed'),
('D07','DJI T100S',     50.0,1.4,'周一至周日 07:00-19:00',130, 99,'2027-06-30','2026-11-20',93.9, 6.3,91.2,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手07','138****8107','P04','全区骨干航线','seed'),
('D08','DJI T100S',     50.0,1.8,'周一至周日 07:00-19:00',141,108,'2027-06-30','2026-11-20',91.8, 8.1,89.3,'approved','','全区适飞走廊',3.8,24.0,'lift,spray,spread','彭城坝飞手08','138****8108','P04','全区骨干航线','seed'),
('D09','DJI FlyCart 30',30.0,0.6,'周一至周日 07:00-19:00',152,115,'2027-06-30','2026-11-20',89.7, 9.9,95.0,'approved','','全区适飞走廊',3.2,18.0,'lift',             '彭城坝飞手09','138****8109','P04','全区骨干航线','seed'),
('D10','DJI FlyCart 30',30.0,1.0,'周一至周日 07:00-19:00',163,127,'2027-06-30','2026-11-20',87.6,11.7,93.1,'approved','','全区适飞走廊',3.2,18.0,'lift',             '彭城坝飞手10','138****8110','P04','全区骨干航线','seed'),
('D11','DJI FlyCart 30',30.0,1.4,'周一至周日 07:00-19:00',174,135,'2027-06-30','2026-11-20',96.0, 4.5,91.2,'approved','','全区适飞走廊',3.2,18.0,'lift',             '彭城坝飞手11','138****8111','P04','全区骨干航线','seed'),
('D12','DJI FlyCart 30',30.0,1.8,'周一至周日 07:00-19:00',185,144,'2027-06-30','2026-11-20',93.9, 6.3,89.3,'approved','','全区适飞走廊',3.2,18.0,'lift',             '彭城坝飞手12','138****8112','P04','全区骨干航线','seed');

-- ---------- 成本参数（A 岗改这里） ----------
DELETE FROM cost_param;
INSERT INTO cost_param (model,purchase_price,amort_years,battery_count,battery_price,battery_cycles,insurance_year,pilot_year,annual_trips,revenue_trip)
VALUES ('T100S',68000,5,4,5700,300,1200,20000,365,260);

-- ---------- 计价规则 ----------
DELETE FROM pricing_rule;
INSERT INTO pricing_rule (name,base_price,base_kg,base_km,per_kg,per_km,cycle,is_active) VALUES
('kg+里程', 80.00,  5.00,  3.00, 5.00, 7.00, 'monthly', 0),
('拼载',    15.00,  5.00,  3.00, 2.00, 6.00, 'monthly', 1),
('加急',    90.00, 10.00,  5.00, 3.00, 8.00, 'monthly', 1),
('包机',   260.00, 95.00, 12.00, 0.00, 0.00, 'monthly', 1);

-- ---------- 配置 ----------
INSERT INTO config (`key`, value, note) VALUES
('brand.title', JSON_QUOTE('低空物流 调度孪生'), '大屏标题'),
('brand.subtitle', JSON_QUOTE('URBAN AIR MOBILITY · DISPATCH TWIN'), '大屏副标题'),
('dispatch.confirmation', JSON_OBJECT('autoConfirmOrders', true, 'defaultDispatchMode', 'auto'), NULL),
('fleet.size', JSON_EXTRACT('12','$'), '机队规模 = drone 表行数'),
('fleet.maxRender', JSON_EXTRACT('200','$'), '3D 场景最多渲染多少架（防止卡顿）'),
('geo.boundary', JSON_ARRAY(
   JSON_ARRAY(31.482112,106.003475),JSON_ARRAY(31.480099,106.012487),JSON_ARRAY(31.474243,106.021714),
   JSON_ARRAY(31.467838,106.022787),JSON_ARRAY(31.462713,106.015277),JSON_ARRAY(31.462347,106.007767),
   JSON_ARRAY(31.466922,106.002617),JSON_ARRAY(31.471498,105.997682),JSON_ARRAY(31.476988,105.997682)),
   '圈地边界 9 角，面积 3.655 km²'),
('geo.center', JSON_ARRAY(31.4720,106.0100), '场景投影原点'),
('geo.area_km2', JSON_EXTRACT('3.655','$'), '实测面积'),
('uav.model', JSON_QUOTE('T100S'), '机型'),
('uav.payload_cap_kg', JSON_EXTRACT('5','$'), '吊运基准载荷'),
('uav.endurance_min', JSON_EXTRACT('15','$'), '满载续航（待实测替换）'),
('uav.battery_sets', JSON_EXTRACT('2','$'), '电池组数'),
('uav.charge_min', JSON_EXTRACT('30','$'), '单组充满时长'),
('uav.max_trips_day', JSON_EXTRACT('8','$'), '单机日架次上限'),
('service.direct_km', JSON_EXTRACT('8','$'), '单机直达半径'),
('service.relay_km', JSON_EXTRACT('12','$'), '一次中继可达'),
('service.tiers', JSON_ARRAY(
   JSON_OBJECT('max_km',2.5,'promise_min',20),
   JSON_OBJECT('max_km',3.5,'promise_min',25),
   JSON_OBJECT('max_km',7.0,'promise_min',40)),
   '时效分档：2.5km内 20min / 3.5km内 25min / 中继 40min'),
('ops.timeout_warn_min', JSON_EXTRACT('5','$'), '超承诺 5 分钟黄色'),
('ops.timeout_alert_min', JSON_EXTRACT('10','$'), '超承诺 10 分钟红色'),
('scene.altitude', JSON_ARRAY(60,120), '巡航高度带（米）'),
('scene.terrainExaggeration', JSON_EXTRACT('1.8','$'), '地形垂直夸张倍数'),
('ui.colors', JSON_OBJECT('idle','#7a8699','alert','#ff4d5e','cruise','#25d0ff','loading','#8f7bff','approach','#ffb020','charging','#2be08a'), '无人机状态 → 颜色映射'),
('ui.thresholds', JSON_OBJECT('batteryLow',20,'batteryWarn',35,'delayWarnSec',300), '电量/延误告警阈值')
ON DUPLICATE KEY UPDATE value = VALUES(value), note = VALUES(note);

-- ---------- 清空运行流水表 ----------
DELETE FROM delivery_order;
DELETE FROM task;
DELETE FROM dispatch_decision;
DELETE FROM settlement;
DELETE FROM audit_log;
DELETE FROM event_log;
DELETE FROM miniapp_payment;
DELETE FROM miniapp_refund;
DELETE FROM telemetry;
DELETE FROM telemetry_1s;
DELETE FROM capacity_snapshot;

SELECT 'vertiport' AS t, COUNT(*) AS n FROM vertiport
UNION ALL SELECT 'village', COUNT(*) FROM village
UNION ALL SELECT 'drone', COUNT(*) FROM drone
UNION ALL SELECT 'drone_profile', COUNT(*) FROM drone_profile
UNION ALL SELECT 'zone', COUNT(*) FROM zone
UNION ALL SELECT 'cost_param', COUNT(*) FROM cost_param
UNION ALL SELECT 'pricing_rule', COUNT(*) FROM pricing_rule
UNION ALL SELECT 'config', COUNT(*) FROM config;
