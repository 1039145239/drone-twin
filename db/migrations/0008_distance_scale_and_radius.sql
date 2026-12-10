-- 0008_distance_scale_and_radius.sql
-- 适配 8–10km 跨村航线距离参数：保持彭城坝真实 GPS 经纬度与 3D 地形不变，
-- 同步放宽历史默认小作业半径（<=6km）至 10.5km / 12.0km，避免全机队因超半径被淘汰。

-- migrate:step
UPDATE drone_profile
SET radius_km = CASE
  WHEN max_payload_kg >= 45 THEN 12.0
  ELSE 10.5
END
WHERE radius_km <= 6.0;
