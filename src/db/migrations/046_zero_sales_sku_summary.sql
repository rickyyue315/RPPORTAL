-- 046_zero_sales_sku_summary.sql
-- 「90日零銷售」隨零銷售批次一併上載的 By SKU 全公司匯總（I14 報表的 By SKU 檢視）。
--
-- 目的：店舖在回覆零銷售 SKU 時，看到「全公司仲有幾多間舖有貨、幾多間 90 日都冇賣出、
-- 全公司合計仍然賣出幾多件」，即「唔係隻貨冇人要，係本舖賣唔到」。
--
-- 設計要點：
--   * 以 batch_id 綁死同一期數（同一次上載），不靠日期推導對齊；
--   * 每期約 9,600 個 SKU，人手不需要額外工序（同一個上載動作順手送多一個檔）；
--   * 數值欄一律可為 NULL：原表空白／缺欄一律留空，絕不當 0
--     （0 = 全公司真的零銷售，與「冇資料」是兩件事，店舖頁必須分得開）。

CREATE TABLE IF NOT EXISTS zero_sales_sku_summary (
  batch_id UUID NOT NULL REFERENCES zero_sales_batches(id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  desc_text TEXT NOT NULL DEFAULT '',
  buyer TEXT NOT NULL DEFAULT '',
  supply_source TEXT NOT NULL DEFAULT '',
  item_status TEXT NOT NULL DEFAULT '',
  -- No. of Shop Carry：有貨（RF 或 ND 有存貨）的店舖數
  carry_shops INTEGER,
  -- No. of Overstock Shop (P90D 0 Sales)：90 日零銷售且有過量存貨的店舖數
  zero_sale_shops INTEGER,
  -- Sold Qty (P90D)：全公司 90 日合計賣出件數
  sold_qty_p90d NUMERIC(14, 2),
  -- Shop Monthly Sold Qty (P90D)：店舖月均銷量（口徑同原表）
  monthly_sold NUMERIC(14, 2),
  shop_stock_qty NUMERIC(14, 2),
  wh_stock_qty NUMERIC(14, 2),
  total_stock_qty NUMERIC(14, 2),
  net_sales_p90d NUMERIC(16, 2),
  gp_p90d NUMERIC(16, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, sku)
);

-- 店舖頁逐行 join（batch_id + sku）走主鍵，唔需要額外索引；
-- 匯總卡／覆蓋率統計按 SKU 反查則用以下索引。
CREATE INDEX IF NOT EXISTS idx_zero_sales_sku_summary_sku
  ON zero_sales_sku_summary (sku);

-- 批次層記錄：本期有冇附上匯總、行數、檔名。0 行 = 該期冇上載（店舖頁就不顯示這一行）
ALTER TABLE zero_sales_batches ADD COLUMN IF NOT EXISTS sku_summary_rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE zero_sales_batches ADD COLUMN IF NOT EXISTS sku_summary_filename TEXT NOT NULL DEFAULT '';
