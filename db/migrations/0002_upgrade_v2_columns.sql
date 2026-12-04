-- Upgrade v2 installations created before the runtime extensions were folded into schema_v2.sql.
-- migrate:step missing-column delivery_order confirm_status
ALTER TABLE delivery_order ADD COLUMN confirm_status ENUM('unconfirmed','confirmed') NULL;

-- migrate:step missing-column delivery_order dispatch_hold
ALTER TABLE delivery_order ADD COLUMN dispatch_hold TINYINT(1) NULL;

-- migrate:step missing-column delivery_order dispatch_mode
ALTER TABLE delivery_order ADD COLUMN dispatch_mode ENUM('auto','confirm_b') NULL;

-- migrate:step missing-column settlement actor
ALTER TABLE settlement ADD COLUMN actor VARCHAR(32) NULL;

-- migrate:step missing-column settlement batch_id
ALTER TABLE settlement ADD COLUMN batch_id VARCHAR(64) NULL;

-- migrate:step missing-column drone_profile pilot_name
ALTER TABLE drone_profile ADD COLUMN pilot_name VARCHAR(32) NOT NULL DEFAULT '';

-- migrate:step missing-column drone_profile pilot_phone
ALTER TABLE drone_profile ADD COLUMN pilot_phone VARCHAR(24) NOT NULL DEFAULT '';

-- migrate:step missing-column drone_profile home_port
ALTER TABLE drone_profile ADD COLUMN home_port VARCHAR(16) NOT NULL DEFAULT 'P04';

-- migrate:step missing-column drone_profile preferred_routes
ALTER TABLE drone_profile ADD COLUMN preferred_routes VARCHAR(96) NOT NULL DEFAULT '全区骨干航线';

-- migrate:step missing-column drone_profile source
ALTER TABLE drone_profile ADD COLUMN source VARCHAR(24) NOT NULL DEFAULT 'seed';

-- migrate:step enum-column event_log kind
ALTER TABLE event_log MODIFY COLUMN kind VARCHAR(48) NOT NULL;

-- migrate:step missing-index event_log idx_event_drone_ts
ALTER TABLE event_log ADD INDEX idx_event_drone_ts (drone_id, ts, id);

-- migrate:step short-column miniapp_user password_hash 200
ALTER TABLE miniapp_user MODIFY COLUMN password_hash VARCHAR(200) NOT NULL;
