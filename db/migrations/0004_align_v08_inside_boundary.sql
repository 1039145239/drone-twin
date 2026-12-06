-- Align legacy out-of-bounds V08 (郑家边) village coordinates with seed_v2.sql so it sits inside geo.boundary.
-- migrate:step
UPDATE village
SET lon = 106.007800, lat = 31.480900
WHERE id = 'V08'
  AND lon = 106.008883
  AND lat = 31.482002;
