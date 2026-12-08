-- Spread baseline fleet home ports evenly across Pengchengba vertiports P01-P09 instead of clustering at P04.
-- migrate:step
UPDATE drone
SET home_vertiport = CASE id
  WHEN 'D01' THEN 'P04'
  WHEN 'D02' THEN 'P04'
  WHEN 'D03' THEN 'P05'
  WHEN 'D04' THEN 'P07'
  WHEN 'D05' THEN 'P03'
  WHEN 'D06' THEN 'P06'
  WHEN 'D07' THEN 'P08'
  WHEN 'D08' THEN 'P09'
  WHEN 'D09' THEN 'P02'
  WHEN 'D10' THEN 'P01'
  WHEN 'D11' THEN 'P06'
  WHEN 'D12' THEN 'P05'
  ELSE home_vertiport
END
WHERE id IN ('D01','D02','D03','D04','D05','D06','D07','D08','D09','D10','D11','D12')
  AND (home_vertiport IS NULL OR home_vertiport = '' OR home_vertiport = 'P04');

-- migrate:step
UPDATE drone_profile dp
JOIN drone d ON d.id = dp.drone_id
SET dp.home_port = d.home_vertiport
WHERE dp.drone_id IN ('D01','D02','D03','D04','D05','D06','D07','D08','D09','D10','D11','D12')
  AND d.home_vertiport IS NOT NULL
  AND d.home_vertiport <> ''
  AND (dp.home_port IS NULL OR dp.home_port = '' OR dp.home_port = 'P04');
