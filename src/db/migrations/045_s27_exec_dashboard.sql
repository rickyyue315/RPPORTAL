-- 045_s27_exec_dashboard.sql
-- S27 全公司 SKU 組合與 GMROI 管理層儀表板（Plan B）：
--   1. portal_users 新增 'exec' 唯讀管理層角色（site_code 為 NULL，強制獨立個人密碼，不允許共用密碼）
--   2. s27_batches：每週上載批次與全量彙總快照（summary_json 永久留底作每週趨勢分析）
--   3. s27_sku_details：各週期 9,643 條 SKU 明細（支援歷史週期切換與多維篩選，按設定週數滾動留存）

ALTER TABLE portal_users DROP CONSTRAINT IF EXISTS portal_users_role_check;
ALTER TABLE portal_users ADD CONSTRAINT portal_users_role_check
  CHECK (role IN ('store', 'buyer', 'sct', 'om', 'exec'));

ALTER TABLE portal_users DROP CONSTRAINT IF EXISTS portal_users_check;
ALTER TABLE portal_users ADD CONSTRAINT portal_users_check
  CHECK (
    (role = 'store' AND site_code IS NOT NULL AND site_code <> '')
    OR (role IN ('buyer', 'sct', 'om', 'exec') AND site_code IS NULL)
  );

CREATE INDEX IF NOT EXISTS idx_portal_users_role_active_exec
  ON portal_users (active)
  WHERE role = 'exec';

CREATE TABLE IF NOT EXISTS s27_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_date DATE NOT NULL UNIQUE,
  period_label TEXT NOT NULL DEFAULT '',
  recent_3m_label TEXT NOT NULL DEFAULT '',
  source_filename TEXT NOT NULL DEFAULT '',
  total_sku INTEGER NOT NULL DEFAULT 0,
  active_sku INTEGER NOT NULL DEFAULT 0,
  ideal_min INTEGER NOT NULL DEFAULT 0,
  ideal_max INTEGER NOT NULL DEFAULT 0,
  cut_count INTEGER NOT NULL DEFAULT 0,
  ann_sales NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ann_gp NUMERIC(18, 2) NOT NULL DEFAULT 0,
  gp_pct NUMERIC(8, 4),
  stock_cost NUMERIC(18, 2) NOT NULL DEFAULT 0,
  gmroi NUMERIC(10, 4),
  shop_gmroi NUMERIC(10, 4),
  p1_count INTEGER NOT NULL DEFAULT 0,
  p2_count INTEGER NOT NULL DEFAULT 0,
  prob_stock NUMERIC(18, 2) NOT NULL DEFAULT 0,
  sick_core_count INTEGER NOT NULL DEFAULT 0,
  po_alert_sku INTEGER NOT NULL DEFAULT 0,
  po_alert_qty BIGINT NOT NULL DEFAULT 0,
  has_details BOOLEAN NOT NULL DEFAULT TRUE,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  uploaded_by TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_s27_batches_report_date
  ON s27_batches (report_date DESC);

CREATE TABLE IF NOT EXISTS s27_sku_details (
  id BIGSERIAL PRIMARY KEY,
  batch_id UUID NOT NULL REFERENCES s27_batches(id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  desc_text TEXT NOT NULL DEFAULT '',
  buyer TEXT NOT NULL DEFAULT '',
  is_pl BOOLEAN NOT NULL DEFAULT FALSE,
  mch1 TEXT NOT NULL DEFAULT '',
  mch2 TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT '',
  quadrant TEXT NOT NULL DEFAULT '',
  prob_level TEXT NOT NULL DEFAULT '',
  score NUMERIC(6, 2),
  main_prob TEXT NOT NULL DEFAULT '',
  alert_tag TEXT NOT NULL DEFAULT '',
  sales_12m NUMERIC(16, 2),
  gp_12m NUMERIC(16, 2),
  gp_pct NUMERIC(8, 4),
  stock_cost NUMERIC(16, 2),
  gmroi NUMERIC(10, 4),
  shop_gmroi NUMERIC(10, 4),
  po_qty INTEGER NOT NULL DEFAULT 0,
  blocked_qty INTEGER NOT NULL DEFAULT 0,
  turndays NUMERIC(10, 2),
  extra_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_s27_sku_batch_stock
  ON s27_sku_details (batch_id, stock_cost DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_s27_sku_batch_mch1
  ON s27_sku_details (batch_id, mch1);

CREATE INDEX IF NOT EXISTS idx_s27_sku_batch_prob
  ON s27_sku_details (batch_id, prob_level);

CREATE INDEX IF NOT EXISTS idx_s27_sku_batch_quadrant
  ON s27_sku_details (batch_id, quadrant);

CREATE INDEX IF NOT EXISTS idx_s27_sku_batch_sku
  ON s27_sku_details (batch_id, sku);
