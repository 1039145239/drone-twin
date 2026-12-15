-- Add configurable base annual sorties to drone_model_cost so A-role can configure starting annual sorties and stack live sorties on top.
-- migrate:step missing-column drone_model_cost annual_sorties
ALTER TABLE drone_model_cost
  ADD COLUMN annual_sorties INT UNSIGNED NOT NULL DEFAULT 0 AFTER battery_count;
