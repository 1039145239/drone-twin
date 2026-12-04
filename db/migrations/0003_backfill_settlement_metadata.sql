-- Fill historical receipts only when one audit row matches both the order and time.
-- migrate:step
UPDATE settlement s
JOIN (
  SELECT receipt.id, MAX(a.actor) AS actor, MAX(a.batch_id) AS batch_id
  FROM settlement receipt
  JOIN audit_log a ON a.ts BETWEEN receipt.ts - INTERVAL 1 MINUTE AND receipt.ts + INTERVAL 1 MINUTE
    AND a.action_type IN ('settle_single','settle_batch')
    AND ((a.action_type = 'settle_single' AND a.target_id = receipt.order_id)
      OR JSON_CONTAINS(a.meta, JSON_QUOTE(receipt.order_id), '$.orderIds'))
    AND (a.action_type = 'settle_batch' OR a.meta->>'$.totalAmount' IS NULL
      OR CAST(a.meta->>'$.totalAmount' AS DECIMAL(10,2)) = receipt.amount)
  WHERE receipt.status = 'settled'
    AND (receipt.actor IS NULL OR receipt.batch_id IS NULL)
  GROUP BY receipt.id
  HAVING COUNT(*) = 1
) linked ON linked.id = s.id
SET s.actor = COALESCE(s.actor, linked.actor), s.batch_id = COALESCE(s.batch_id, linked.batch_id)
WHERE (s.actor IS NULL OR s.actor = linked.actor) AND (s.batch_id IS NULL OR s.batch_id = linked.batch_id);
