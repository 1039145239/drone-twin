-- 0009_compliance_gate_and_uom.sql
-- 新增「一闸门 + 五约束」所需的民航 UOM 实名登记与操控员持证字段，
-- 同步扩展机队默认服务类型支持植保巡田（patrol）与顺路下行普通包裹（downlink）。

-- migrate:step missing-column drone_profile uom_registered
ALTER TABLE drone_profile ADD COLUMN uom_registered TINYINT(1) NOT NULL DEFAULT 1;

-- migrate:step missing-column drone_profile uom_reg_no
ALTER TABLE drone_profile ADD COLUMN uom_reg_no VARCHAR(48) NOT NULL DEFAULT '';

-- migrate:step missing-column drone_profile pilot_certified
ALTER TABLE drone_profile ADD COLUMN pilot_certified TINYINT(1) NOT NULL DEFAULT 1;

-- migrate:step missing-column drone_profile pilot_cert_no
ALTER TABLE drone_profile ADD COLUMN pilot_cert_no VARCHAR(48) NOT NULL DEFAULT '';

-- migrate:step
UPDATE drone_profile
SET
  uom_registered = CASE WHEN drone_id = 'D12' THEN 0 ELSE 1 END,
  uom_reg_no = CASE
    WHEN drone_id = 'D12' THEN ''
    WHEN uom_reg_no = '' THEN CONCAT('UOM-SC-511381-', drone_id)
    ELSE uom_reg_no
  END,
  pilot_certified = CASE WHEN drone_id = 'D12' THEN 0 ELSE 1 END,
  pilot_cert_no = CASE
    WHEN drone_id = 'D12' THEN ''
    WHEN pilot_cert_no = '' THEN CONCAT('CAAC-VLOS-5113-', drone_id)
    ELSE pilot_cert_no
  END
WHERE drone_id IS NOT NULL;

-- migrate:step short-column drone_profile service_types 64
ALTER TABLE drone_profile MODIFY COLUMN service_types VARCHAR(64) NOT NULL DEFAULT 'lift,spray,spread,patrol,downlink';

-- migrate:step
UPDATE drone_profile
SET service_types = CASE
  WHEN service_types LIKE '%downlink%' AND service_types LIKE '%patrol%' THEN service_types
  WHEN service_types LIKE '%spray%' THEN 'lift,spray,spread,patrol,downlink'
  WHEN service_types = '' THEN 'lift,patrol,downlink'
  ELSE CONCAT(service_types, ',patrol,downlink')
END
WHERE service_types NOT LIKE '%downlink%' OR service_types NOT LIKE '%patrol%';
