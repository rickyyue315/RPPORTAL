-- 044_shop_stock_data_category.sql
-- I14「By Shop」存貨報表新增分類（data_category）：
--   'p90d_0sales' = 90日0銷售（既有預設報表，包含全店存貨值與不良存貨）
--   'd_item'      = D item Value（Power BI 篩選 D item 後匯出的同格式 I14 報表）
--
-- 同一報表日期可同時存在一份 90日0銷售 與一份 D item Value 批次：
--   * 唯一鍵由 (report_date) 改為 (report_date, data_category)
--   * 既有批次自動填入 'p90d_0sales'，零資料流失
--   * D item 佔比 = D item 檔案的 Shop Stock Value (CM) / 同日 90日0銷售檔案的 Shop Stock Value (CM)

ALTER TABLE shop_stock_batches
  ADD COLUMN IF NOT EXISTS data_category TEXT NOT NULL DEFAULT 'p90d_0sales';

ALTER TABLE shop_stock_batches
  DROP CONSTRAINT IF EXISTS shop_stock_batches_data_category_check;

ALTER TABLE shop_stock_batches
  ADD CONSTRAINT shop_stock_batches_data_category_check
    CHECK (data_category IN ('p90d_0sales', 'd_item'));

ALTER TABLE shop_stock_batches
  DROP CONSTRAINT IF EXISTS shop_stock_batches_report_date_key;

ALTER TABLE shop_stock_batches
  DROP CONSTRAINT IF EXISTS shop_stock_batches_report_date_category_key;

ALTER TABLE shop_stock_batches
  ADD CONSTRAINT shop_stock_batches_report_date_category_key
    UNIQUE (report_date, data_category);

CREATE OR REPLACE VIEW v_shop_weekly_deadstock AS
SELECT
  s.batch_id,
  b.report_date,
  b.report_kind,
  b.week_label,
  s.site_code,
  s.shop,
  s.om,
  s.shop_nature,
  s.shop_type,

  s.sku_count_0sale,
  s.excess_qty_0sale,
  s.excess_value_0sale,
  s.sku_count_over2,
  s.excess_qty_over2,
  s.excess_value_over2,
  s.excess_value_total,
  s.shop_stock_qty_cm,
  s.shop_stock_value_cm,
  s.sold_qty_p90d,
  s.net_sales_p90d,

  CASE
    WHEN s.shop_stock_value_cm IS NULL OR s.shop_stock_value_cm <= 0 THEN NULL
    ELSE ROUND(s.excess_value_0sale / s.shop_stock_value_cm, 6)
  END AS deadstock_ratio,
  CASE
    WHEN s.shop_stock_value_cm IS NULL OR s.shop_stock_value_cm <= 0 THEN NULL
    ELSE ROUND(s.excess_value_over2 / s.shop_stock_value_cm, 6)
  END AS deadstock_ratio_over2,
  CASE
    WHEN s.shop_stock_value_cm IS NULL OR s.shop_stock_value_cm <= 0 THEN NULL
    ELSE ROUND(s.excess_value_total / s.shop_stock_value_cm, 6)
  END AS deadstock_ratio_total,

  (s.shop_stock_value_cm IS NULL) AS stock_value_missing,
  (s.shop_stock_value_cm IS NOT NULL AND s.shop_stock_value_cm <= 0) AS stock_value_invalid,
  (
    s.shop_stock_value_cm IS NOT NULL
    AND s.shop_stock_value_cm > 0
    AND s.excess_value_total IS NOT NULL
    AND (s.excess_value_total < 0 OR s.excess_value_total > s.shop_stock_value_cm)
  ) AS ratio_anomaly
FROM shop_stock_snapshots s
JOIN shop_stock_batches b ON b.id = s.batch_id
WHERE b.data_category = 'p90d_0sales';
